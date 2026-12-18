#pragma once
#include "files.hpp"

namespace aside {
struct Worker {
  Handle job, helper;
  Worker(DWORD pid, const Text& born, const Text& exe, const Text& path) {
    auto worker = checked(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA |
        PROCESS_TERMINATE | SYNCHRONIZE, FALSE, pid), "Cannot open executor");
    require(created(worker.get()) == born && WaitForSingleObject(worker.get(), 0) == WAIT_TIMEOUT,
            "Executor identity changed");
    job = makeJob();
    require(AssignProcessToJobObject(job.get(), worker.get()), "Cannot contain executor");
    auto owner = inherit(GetCurrentProcess(), SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION);
    auto member = inherit(worker.get(), SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION);
    auto event = checked(CreateEventW(nullptr, TRUE, FALSE, nullptr), "Cannot wait for cleanup");
    auto signal = inherit(event.get(), EVENT_MODIFY_STATE);
    auto number = [](const Handle& h) { return std::to_wstring(reinterpret_cast<uintptr_t>(h.get())); };
    auto args = L"--cleanup " + number(owner) + L" " + number(member) + L" " + number(signal) + L" " + quote(path);
    helper = launch(exe, args, {owner.get(), member.get(), signal.get()});
    HANDLE startup[] = {event.get(), helper.get()};
    require(WaitForMultipleObjects(2, startup, FALSE, 5000) == WAIT_OBJECT_0, "Cleanup helper unavailable");
  }
  int status() {
    DWORD status;
    require(GetExitCodeProcess(helper.get(), &status), "Cannot verify cleanup");
    if (status == STILL_ACTIVE) return -1;
    return static_cast<int>(status);
  }
};
} // namespace aside
