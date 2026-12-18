#pragma once
#include "common.hpp"

namespace aside {
inline Handle descriptor(Handle h, bool server) {
  ULONG remote;
  DWORD local;
  require(ProcessIdToSessionId(GetCurrentProcessId(), &local) &&
         (server ? GetNamedPipeClientSessionId(h.get(), &remote) : GetNamedPipeServerSessionId(h.get(), &remote))
         && local == remote, "Unexpected pipe session");
  return h;
}
struct Listener {
  Text path;
  Handle pipe;
  Handle event;
  OVERLAPPED wait{};
  explicit Listener(Text name) : path(std::move(name)), event(checked(CreateEventW(nullptr, TRUE, FALSE, nullptr),
                                                                      "Cannot wait for local connection")) {
    listen(true);
  }
  void listen(bool first) {
    Security acl(true);
    pipe = checked(CreateNamedPipeW(path.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED |
                   (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0), PIPE_TYPE_BYTE | PIPE_READMODE_BYTE |
                   PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0,
                   &acl.attrs), "Cannot claim this profile for the current login");
    ResetEvent(event.get());
    wait = {};
    wait.hEvent = event.get();
    if (!ConnectNamedPipe(pipe.get(), &wait)) {
      auto reason = GetLastError();
      // A client may also have closed between CreateNamedPipe and Connect.
      // Wake accept() to rotate that instance without giving up the name.
      if (reason == ERROR_PIPE_CONNECTED || reason == ERROR_NO_DATA) SetEvent(event.get());
      else require(reason == ERROR_IO_PENDING, "Cannot accept local connections");
    }
  }
  Handle accept() {
    if (WaitForSingleObject(event.get(), 0) != WAIT_OBJECT_0) return {};
    auto connected = std::move(pipe);
    // Keep the old instance alive until the next one exists.
    listen(false);
    try { return descriptor(std::move(connected), true); }
    catch (Error&) { return {}; }
  }
  void close() {
    if (!pipe) return;
    CancelIoEx(pipe.get(), &wait);
    DWORD ignored;
    GetOverlappedResult(pipe.get(), &wait, &ignored, TRUE);
    pipe.reset();
  }
  ~Listener() { close(); }
};
inline Handle connectPipe(const Text& path) {
  auto client = checked(CreateFileW(path.c_str(), FILE_READ_DATA | FILE_WRITE_DATA | SYNCHRONIZE | FILE_READ_ATTRIBUTES,
          0, nullptr, OPEN_EXISTING, FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
          nullptr), "PROFILE_OFFLINE");
  return descriptor(std::move(client), false);
}
} // namespace aside

namespace aside {
// Node's CRT cannot adopt an fd from a separately linked CRT. Complete the
// overlapped operation on a Windows wait thread and deliver one result on JS.
// Duplex permits at most one pending read and one pending write per connection.
using Channel = std::shared_ptr<Handle>;
struct Transfer {
  Channel pipe;
  OVERLAPPED io{};
  std::vector<BYTE> bytes;
  Handle event;
  PTP_WAIT wait = nullptr;
  napi_threadsafe_function completion{};
  bool reading;
  explicit Transfer(Channel stream, bool read) : pipe(std::move(stream)), reading(read) {
    event = checked(CreateEventW(nullptr, TRUE, FALSE, nullptr), "Cannot create pipe event");
    io.hEvent = event.get();
    wait = CreateThreadpoolWait(wake, this, nullptr);
    require(wait != nullptr, "Cannot register pipe operation");
  }
  ~Transfer() {
    SetThreadpoolWait(wait, nullptr, nullptr);
    WaitForThreadpoolWaitCallbacks(wait, TRUE);
    CloseThreadpoolWait(wait);
    if (completion) {
      CancelIoEx(pipe->get(), &io);
      DWORD ignored;
      GetOverlappedResult(pipe->get(), &io, &ignored, TRUE);
    }
  }
  static void CALLBACK wake(PTP_CALLBACK_INSTANCE, PVOID context, PTP_WAIT, TP_WAIT_RESULT) {
    auto self = static_cast<Transfer*>(context);
    if (napi_call_threadsafe_function(self->completion, nullptr, napi_tsfn_nonblocking) != napi_closing)
      napi_release_threadsafe_function(self->completion, napi_tsfn_release);
  }
  static void deliver(napi_env env, napi_value callback, void* context, void*) {
    if (!env || !callback) return;
    auto self = static_cast<Transfer*>(context);
    DWORD count;
    napi_value result, receiver;
    napi_get_undefined(env, &receiver);
    if (!GetOverlappedResult(self->pipe->get(), &self->io, &count, FALSE) || !count ||
        (!self->reading && count != self->bytes.size()))
      napi_get_null(env, &result);
    else if (self->reading)
      napi_create_buffer_copy(env, count, self->bytes.data(), nullptr, &result);
    else napi_get_boolean(env, true, &result);
    napi_call_function(env, receiver, callback, 1, &result, nullptr);
  }
  void start(napi_env env, napi_value callback, napi_value label) {
    auto dispose = [](napi_env, void* ptr, void*) { delete static_cast<Transfer*>(ptr); };
    require(napi_create_threadsafe_function(env, callback, nullptr, label, 1, 1, this, dispose, this,
            deliver, &completion) == napi_ok, "Cannot start pipe transfer");
    DWORD count;
    auto size = static_cast<DWORD>(bytes.size());
    auto done = reading ? ReadFile(pipe->get(), bytes.data(), size, &count, &io)
                        : WriteFile(pipe->get(), bytes.data(), size, &count, &io);
    if (!done && GetLastError() != ERROR_IO_PENDING) SetEvent(event.get());
    SetThreadpoolWait(wait, event.get(), nullptr);
  }
};
} // namespace aside
