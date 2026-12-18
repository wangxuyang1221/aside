#pragma once
#include "files.hpp"

namespace aside {
struct ProcessId {
  DWORD pid;
  ULONGLONG birth;
  static ProcessId of(HANDLE h) {
    return {GetProcessId(h), std::stoull(created(h))};
  }
  bool exited() const {
    Handle process(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
    if (!process) return GetLastError() == ERROR_INVALID_PARAMETER;
    return of(process.get()).birth != birth || WaitForSingleObject(process.get(), 0) == WAIT_OBJECT_0;
  }
};
struct Lease {
  FILE_ID_INFO directory;
  ProcessId parent, worker, helper;
};
inline FILE_ID_INFO fileId(HANDLE directory) {
  FILE_ID_INFO id{};
  require(GetFileInformationByHandleEx(directory, FileIdInfo, &id, sizeof(id)), "Cannot identify temporary directory");
  return id;
}
inline void clean(HANDLE home, const Text& name, const FILE_ID_INFO& expected) {
  auto current = child(home, name, true, DELETE | READ_CONTROL | FILE_LIST_DIRECTORY, FILE_OPEN, nullptr, true);
  if (!current) return;
  auto actual = fileId(current.get());
  require(!memcmp(&expected, &actual, sizeof(expected)), "Cleanup ownership changed");
  privateAccess(current.get(), true);
  clearTree(current.get());
  erase(current.get());
}
inline void recover(const fs::path& path) {
  auto name = path.filename().native();
  require(name.starts_with(L"aside-v4-page-") && name.size() > 50, "Unexpected lease name");
  Directory home(path.parent_path(), true);
  auto file = child(home.get(), L".lease-" + name, false, FILE_READ_DATA | READ_CONTROL | DELETE, FILE_OPEN, nullptr, true);
  if (!file) return;
  privateAccess(file.get(), false);
  auto bytes = readFile(file.get());
  require(bytes.size() == sizeof(Lease), "Invalid cleanup lease");
  Lease lease{};
  memcpy(&lease, bytes.data(), bytes.size());
  auto self = ProcessId::of(GetCurrentProcess());
  if (!lease.helper.exited() || !lease.worker.exited() ||
      (!(self.pid == lease.parent.pid && self.birth == lease.parent.birth) && !lease.parent.exited())) return;
  clean(home.get(), name, lease.directory);
  erase(file.get());
}
} // namespace aside
