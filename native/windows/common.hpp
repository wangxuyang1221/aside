#pragma once
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <winternl.h>
#include <algorithm>
#include <array>
#include <filesystem>
#include <memory>
#include <string>
#include <vector>

namespace aside {
using Text = std::wstring;
namespace fs = std::filesystem;

struct Error {
  const char* message;
  DWORD code;
};
inline void require(bool ok, const char* message) {
  if (!ok) throw Error{message, GetLastError()};
}
struct Release {
  using pointer = HANDLE;
  void operator()(HANDLE h) const { CloseHandle(h); }
};
using Handle = std::unique_ptr<void, Release>;
inline Handle checked(HANDLE h, const char* message) {
  require(h && h != INVALID_HANDLE_VALUE, message);
  return Handle(h);
}
using Local = std::unique_ptr<void, decltype(&LocalFree)>;
inline Text sid(bool logon = false) {
  HANDLE raw;
  require(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw), "Cannot read user identity");
  Handle token(raw);
  auto kind = logon ? TokenLogonSid : TokenUser;
  DWORD size = 0;
  GetTokenInformation(raw, kind, nullptr, 0, &size);
  std::vector<BYTE> buf(size);
  require(GetTokenInformation(raw, kind, buf.data(), size, &size), "Cannot determine login session");
  auto id = logon ? reinterpret_cast<TOKEN_GROUPS*>(buf.data())->Groups[0].Sid
                  : reinterpret_cast<TOKEN_USER*>(buf.data())->User.Sid;
  LPWSTR str;
  require(ConvertSidToStringSidW(id, &str), "Invalid SID");
  Local guard(str, LocalFree);
  return str;
}
struct Security {
  Local value{nullptr, LocalFree};
  SECURITY_ATTRIBUTES attrs{};
  explicit Security(bool pipe = false) {
    auto account = sid();
    Text rules = L"O:" + account + L"D:P" + (pipe ? L"(A;;GA;;;" + sid(true) + L")"
                                               : L"(A;OICI;FA;;;SY)(A;OICI;FA;;;" + account + L")");
    PSECURITY_DESCRIPTOR descriptor;
    require(ConvertStringSecurityDescriptorToSecurityDescriptorW(rules.c_str(), SDDL_REVISION_1,
            &descriptor, nullptr), "Invalid access policy");
    value.reset(descriptor);
    attrs = {sizeof(attrs), descriptor, FALSE};
  }
};
inline void privateAccess(HANDLE h, bool root) {
  PSID owner;
  PACL acl;
  PSECURITY_DESCRIPTOR sd;
  require(GetSecurityInfo(h, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                          &owner, nullptr, &acl, nullptr, &sd) == ERROR_SUCCESS, "Cannot inspect state permissions");
  Local descriptor(sd, LocalFree);
  Security expected;
  PSID user;
  BOOL ignored;
  SECURITY_DESCRIPTOR_CONTROL control;
  DWORD revision;
  require(GetSecurityDescriptorOwner(expected.value.get(), &user, &ignored) && EqualSid(user, owner)
       && GetSecurityDescriptorControl(sd, &control, &revision) && (!root || (control & SE_DACL_PROTECTED))
       && acl && acl->AceCount == 2, "Aside requires a private user-owned NTFS directory");
  bool self = false, system = false;
  for (DWORD i = 0; i < acl->AceCount; ++i) {
    void* raw;
    require(GetAce(acl, i, &raw), "Cannot inspect state ACL");
    auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
    require(ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE && ace->Mask == FILE_ALL_ACCESS
        && !(ace->Header.AceFlags & INHERIT_ONLY_ACE), "Unsafe state ACL");
    self |= EqualSid(user, &ace->SidStart) != FALSE;
    system |= IsWellKnownSid(&ace->SidStart, WinLocalSystemSid) != FALSE;
  }
  require(self && system, "Unexpected access to private state");
}

inline Handle makeJob() {
  auto job = checked(CreateJobObjectW(nullptr, nullptr), "Cannot create executor job");
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION info{};
  info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  require(SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation, &info, sizeof(info)),
          "Cannot enforce process tree cleanup");
  return job;
}
inline Text created(HANDLE process) {
  FILETIME start, end, kernel, user;
  require(GetProcessTimes(process, &start, &end, &kernel, &user), "Cannot identify process");
  return std::to_wstring((static_cast<ULONGLONG>(start.dwHighDateTime) << 32) | start.dwLowDateTime);
}
inline Handle inherit(HANDLE source, DWORD rights = 0) {
  HANDLE result;
  require(DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(), &result, rights, TRUE,
                          rights ? 0 : DUPLICATE_SAME_ACCESS), "Cannot pass child handle");
  return Handle(result);
}
inline Text quote(const Text& path) {
  require(!path.empty() && path.find_first_of(L"\"\r\n") == Text::npos && path.back() != L'\\',
          "Invalid executable argument");
  return L"\"" + path + L"\"";
}
// Never inherit an unrelated client pipe, policy descriptor or job handle.
inline Handle launch(const Text& exe, Text args, std::vector<HANDLE> handles, HANDLE job = nullptr) {
  STARTUPINFOEXW si{};
  si.StartupInfo.cb = sizeof(si);
  if (job) {
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = handles[0];
    si.StartupInfo.hStdOutput = handles[1];
    si.StartupInfo.hStdError = handles[2];
  }
  SIZE_T size = 0;
  DWORD count = job ? 2 : 1;
  InitializeProcThreadAttributeList(nullptr, count, 0, &size);
  std::vector<BYTE> storage(size);
  si.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  require(InitializeProcThreadAttributeList(si.lpAttributeList, count, 0, &size), "Cannot set up child process");
  std::unique_ptr<_PROC_THREAD_ATTRIBUTE_LIST, decltype(&DeleteProcThreadAttributeList)>
      guard(si.lpAttributeList, DeleteProcThreadAttributeList);
  require(UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
          handles.data(), handles.size() * sizeof(HANDLE), nullptr, nullptr), "Cannot restrict inherited handles");
  if (job)
    require(UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
            &job, sizeof(job), nullptr, nullptr), "Cannot contain native host");
  PROCESS_INFORMATION pi{};
  auto line = quote(exe) + L" " + args;
  require(CreateProcessW(exe.c_str(), line.data(), nullptr, nullptr, TRUE,
          EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, nullptr, &si.StartupInfo, &pi),
          "Unable to start Aside child process");
  CloseHandle(pi.hThread);
  return Handle(pi.hProcess);
}
} // namespace aside
