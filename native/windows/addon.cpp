#define NAPI_VERSION 8
#include <node_api.h>
#include "cleanup.hpp"
#include "pipe.hpp"
#include "process.hpp"
#include "registration.hpp"

using namespace aside;
using Value = napi_value;

struct Call {
  napi_env env;
  Value args[6]{};
  Call(napi_env e, napi_callback_info info) : env(e) {
    size_t count = std::size(args);
    napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  }
  Text text(int i) {
    size_t size;
    require(napi_get_value_string_utf16(env, args[i], nullptr, 0, &size) == napi_ok && size <= 32767,
            "Expected a string");
    Text result(size, L'\0');
    require(napi_get_value_string_utf16(env, args[i], reinterpret_cast<char16_t*>(result.data()), size + 1,
            &size) == napi_ok && result.find(L'\0') == Text::npos, "Invalid string");
    return result;
  }
  bool flag(int i) {
    bool value;
    require(napi_get_value_bool(env, args[i], &value) == napi_ok, "Expected a boolean");
    return value;
  }
  Value number(int n) {
    Value out;
    napi_create_int32(env, n, &out);
    return out;
  }
  Value string(const Text& s) {
    Value out;
    napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(s.data()), s.size(), &out);
    return out;
  }
  template<class T> Value expose(T* resource) {
    Value out;
    auto dispose = [](napi_env, void* ptr, void*) { delete static_cast<T*>(ptr); };
    std::unique_ptr<T> guard(resource);
    require(napi_create_external(env, resource, dispose, nullptr, &out) == napi_ok, "Cannot allocate handle");
    guard.release();
    return out;
  }
  template<class T> T& handle() {
    void* ptr;
    require(napi_get_value_external(env, args[0], &ptr) == napi_ok && ptr, "Invalid native handle");
    return *static_cast<T*>(ptr);
  }
  Value version() { return number(1); }
  Value session() { return string(sid(true)); }
  Value lock() {
    Security security;
    auto mutex = checked(CreateMutexW(&security.attrs, FALSE, (L"Global\\Aside-" + sid()).c_str()),
                         "Cannot lock installation");
    DWORD status = WaitForSingleObject(mutex.get(), 5000);
    require(status == WAIT_OBJECT_0 || status == WAIT_ABANDONED, "Installation is busy");
    Value receiver, result = nullptr;
    napi_get_undefined(env, &receiver);
    napi_call_function(env, receiver, args[0], 0, nullptr, &result);
    ReleaseMutex(mutex.get());
    return result;
  }
  Value home() {
    Directory root(text(0), true, flag(1));
    return number(0);
  }
  Value registration() { return number(registerHost(text(0), text(1))); }
  Value policy() { checkPolicy(); return number(0); }
  // Keep the host's ancestor handles open. Reopen the leaf on every frame
  // so an atomic key replacement is immediately visible to all clients.
  Value pinHome() { return expose(new Directory(text(0), true)); }
  Value readKey() {
    auto dir = handle<Directory>().get();
    privateAccess(dir, true);
    auto key = child(dir, L"pair-v2", false, FILE_READ_DATA | READ_CONTROL);
    privateAccess(key.get(), false);
    return buffer(readFile(key.get()));
  }
  Value buffer(const std::vector<BYTE>& data) {
    Value out;
    require(napi_create_buffer_copy(env, data.size(), data.data(), nullptr, &out) == napi_ok, "Cannot read file");
    return out;
  }
  Value read() {
    fs::path path(text(0));
    bool state = flag(1);
    Directory parent(path.parent_path(), state);
    auto file = child(parent.get(), path.filename().native(), false, FILE_READ_DATA | (state ? READ_CONTROL : 0));
    if (state) privateAccess(file.get(), false);
    return buffer(readFile(file.get()));
  }
  Value exists() {
    fs::path path(text(0));
    Directory parent(path.parent_path());
    auto file = child(parent.get(), path.filename().native(), false, 0, FILE_OPEN, nullptr, true);
    return number(file != nullptr);
  }
  Value write() {
    fs::path path(text(0));
    bool state = flag(3);
    Directory parent(path.parent_path(), state);
    void* bytes;
    size_t length;
    require(napi_get_buffer_info(env, args[2], &bytes, &length) == napi_ok, "Expected file data");
    publish(parent.get(), text(1), path.filename().native(), bytes, length, state && flag(4));
    return number(0);
  }
  Value remove() {
    fs::path path(text(0));
    Directory parent(path.parent_path(), true);
    auto file = child(parent.get(), path.filename().native(), false, DELETE | READ_CONTROL);
    privateAccess(file.get(), false);
    erase(file.get());
    return number(0);
  }
  Value listen() { return expose(new Listener(text(0))); }
  Value accept() {
    auto connection = handle<Listener>().accept();
    if (connection) return expose(new Channel(std::make_shared<Handle>(std::move(connection))));
    Value none;
    napi_get_undefined(env, &none);
    return none;
  }
  Value close() { handle<Listener>().close(); return number(0); }
  Value connect() { return expose(new Channel(std::make_shared<Handle>(connectPipe(text(0))))); }
  Value transfer() {
    bool read;
    require(napi_get_value_bool(env, args[1], &read) == napi_ok, "Invalid pipe direction");
    auto io = std::make_unique<Transfer>(handle<Channel>(), read);
    require(io->pipe != nullptr, "Pipe closed");
    if (read) io->bytes.resize(65536);
    else {
      void* data;
      size_t size;
      require(napi_get_buffer_info(env, args[2], &data, &size) == napi_ok && size <= 17 * 1024 * 1024,
              "Invalid pipe transfer");
      auto start = static_cast<BYTE*>(data);
      io->bytes.assign(start, start + size);
    }
    io->start(env, args[3], string(L"Aside pipe"));
    io.release();
    return number(0);
  }
  Value disconnect() {
    auto& channel = handle<Channel>();
    if (channel) CancelIoEx(channel->get(), nullptr);
    channel.reset();
    return number(0);
  }
  Value recoverLease() { recover(text(0)); return number(0); }
  Value birth() { return string(created(GetCurrentProcess())); }
  Value contain() {
    uint32_t pid;
    require(napi_get_value_uint32(env, args[0], &pid) == napi_ok && pid > 0, "Invalid executor");
    return expose(new Worker(pid, text(1), text(2), text(3)));
  }
  Value stop() { handle<Worker>().job.reset(); return number(0); }
  Value status() { return number(handle<Worker>().status()); }
};
template<Value (Call::*method)()> Value perform(napi_env env, napi_callback_info info) {
  try {
    Call call(env, info);
    return (call.*method)();
  } catch (Error& e) {
    auto detail = std::string(e.message) + " (Windows " + std::to_string(e.code) + ")";
    bool collision = e.code == ERROR_ALREADY_EXISTS || e.code == ERROR_FILE_EXISTS;
    const bool busy = e.code == ERROR_PIPE_BUSY || e.code == ERROR_SHARING_VIOLATION || e.code == ERROR_DIR_NOT_EMPTY ||
        (method == &Call::recoverLease && e.code == ERROR_ACCESS_DENIED);
    napi_throw_error(env, collision ? "EEXIST" : busy ? "EBUSY" : nullptr, detail.c_str());
  } catch (...) {
    napi_throw_error(env, nullptr, "Windows platform operation failed");
  }
  return nullptr;
}
NAPI_MODULE_INIT() {
#define BIND(name) {#name, nullptr, perform<&Call::name>, nullptr, nullptr, nullptr, napi_default, nullptr}
  napi_property_descriptor api[] = {
    BIND(version), BIND(session), BIND(lock), BIND(home), BIND(registration), BIND(policy),
    BIND(pinHome), BIND(readKey), BIND(read), BIND(exists), BIND(write), BIND(remove), BIND(listen), BIND(accept),
    BIND(close), BIND(connect), BIND(transfer), BIND(disconnect),
    BIND(recoverLease), BIND(birth), BIND(contain), BIND(stop), BIND(status)
  };
  napi_define_properties(env, exports, std::size(api), api);
  return exports;
}
