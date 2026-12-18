#pragma once
#include "common.hpp"

namespace aside {
// Open one component relative to a live directory handle. No ancestor can be
// renamed while it is in this chain. Never follow a reparse point.
inline Handle child(HANDLE parent, const Text& name, bool dir, ACCESS_MASK access,
                    ULONG disposition = FILE_OPEN, Security* security = nullptr, bool optional = false,
                    bool cleaning = false) {
  require(!name.empty() && name != L"." && name != L".." && name.size() <= 255
       && name.find_first_of(L"\\/:") == Text::npos && name.back() != L'.' && name.back() != L' ',
       "Invalid path component");
  UNICODE_STRING leaf{};
  leaf.Length = leaf.MaximumLength = static_cast<USHORT>(name.size() * sizeof(wchar_t));
  leaf.Buffer = const_cast<PWSTR>(name.c_str());
  OBJECT_ATTRIBUTES oa{};
  InitializeObjectAttributes(&oa, &leaf, OBJ_CASE_INSENSITIVE, parent, security ? security->value.get() : nullptr);
  IO_STATUS_BLOCK result{};
  HANDLE raw = nullptr;
  constexpr ULONG noFollow = 0x00200000; // FILE_OPEN_REPARSE_POINT
  auto status = NtCreateFile(&raw, access | SYNCHRONIZE | FILE_READ_ATTRIBUTES, &oa, &result,
      nullptr, FILE_ATTRIBUTE_NORMAL, dir ? FILE_SHARE_READ | FILE_SHARE_WRITE :
          FILE_SHARE_READ | FILE_SHARE_DELETE | (cleaning ? FILE_SHARE_WRITE : 0),
      disposition, FILE_SYNCHRONOUS_IO_NONALERT | noFollow | (dir ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE),
      nullptr, 0);
  if (status < 0) {
    auto error = RtlNtStatusToDosError(status);
    if (optional && error == ERROR_FILE_NOT_FOUND) return {};
    throw Error{"Cannot open path component", error};
  }
  Handle handle(raw);
  BY_HANDLE_FILE_INFORMATION info{};
  require(GetFileInformationByHandle(raw, &info) && !(info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)
        && (dir || info.nNumberOfLinks == 1), "Links are not allowed here");
  if (cleaning) return handle;
  std::vector<wchar_t> full(32768);
  auto size = GetFinalPathNameByHandleW(raw, full.data(), static_cast<DWORD>(full.size()), 0);
  require(size && size < full.size() && CompareStringOrdinal(fs::path(full.data()).filename().c_str(), -1,
          name.c_str(), -1, TRUE) == CSTR_EQUAL, "Ambiguous short path");
  if (dir) {
    FILE_CASE_SENSITIVE_INFO flags{};
    require(GetFileInformationByHandleEx(raw, FileCaseSensitiveInfo, &flags, sizeof(flags)) && !flags.Flags,
            "Case-sensitive directory is unsupported");
  }
  return handle;
}
inline void checkAncestor(HANDLE dir) {
  PACL acl;
  PSECURITY_DESCRIPTOR sd;
  PSID owner;
  require(GetSecurityInfo(dir, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                          &owner, nullptr, &acl, nullptr, &sd) == ERROR_SUCCESS, "Cannot inspect parent");
  Local descriptor(sd, LocalFree);
  Security expected;
  PSID user;
  BOOL ignored;
  require(acl && GetSecurityDescriptorOwner(expected.value.get(), &user, &ignored), "Unprotected parent");
  auto trusted = [&](PSID s) {
    return EqualSid(user, s) || IsWellKnownSid(s, WinLocalSystemSid) || IsWellKnownSid(s, WinBuiltinAdministratorsSid);
  };
  require(trusted(owner), "Untrusted parent owner");
  for (DWORD i = 0; i < acl->AceCount; ++i) {
    void* raw;
    require(GetAce(acl, i, &raw), "Cannot inspect parent ACL");
    auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
    if (ace->Header.AceFlags & INHERIT_ONLY_ACE || ace->Header.AceType == ACCESS_DENIED_ACE_TYPE) continue;
    require(ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE && (trusted(&ace->SidStart) ||
            !(ace->Mask & (FILE_DELETE_CHILD | DELETE | WRITE_DAC | WRITE_OWNER | GENERIC_ALL))),
            "Another account can replace the state directory");
  }
}
struct Directory {
  std::vector<Handle> chain;
  HANDLE get() const { return chain.back().get(); }
  explicit Directory(const fs::path& path, bool state = false, bool create = false) {
    Text drive = path.root_path().native();
    require(drive.size() == 3 && drive[1] == L':' && drive[2] == L'\\' && GetDriveTypeW(drive.c_str()) == DRIVE_FIXED,
            "Choose a local NTFS directory");
    auto root = checked(CreateFileW(drive.c_str(), FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr), "Cannot open drive");
    wchar_t type[32]{};
    require(GetVolumeInformationByHandleW(root.get(), nullptr, 0, nullptr, nullptr, nullptr, type, 32)
        && Text(type) == L"NTFS", "Aside requires NTFS");
    chain.push_back(std::move(root));
    auto relative = path.relative_path();
    for (auto it = relative.begin(); it != relative.end(); ++it) {
      bool last = std::next(it) == relative.end();
      std::unique_ptr<Security> security;
      if (last && create) security = std::make_unique<Security>();
      chain.push_back(child(get(), it->native(), true, FILE_TRAVERSE | (state ? READ_CONTROL : 0),
                      last && create ? FILE_OPEN_IF : FILE_OPEN, security.get()));
      if (state && !last) checkAncestor(get());
    }
    if (state) {
      require(chain.size() > 1, "Choose a private state directory");
      privateAccess(get(), true);
    }
  }
};
inline std::vector<BYTE> readFile(HANDLE file) {
  LARGE_INTEGER size;
  require(GetFileSizeEx(file, &size) && size.QuadPart >= 0 && size.QuadPart <= 16 * 1024 * 1024,
          "Invalid file size");
  std::vector<BYTE> data(static_cast<size_t>(size.QuadPart));
  DWORD count;
  require(data.empty() || (ReadFile(file, data.data(), static_cast<DWORD>(data.size()), &count, nullptr)
       && count == data.size()), "Incomplete file");
  return data;
}
inline void erase(HANDLE h) {
  FILE_DISPOSITION_INFO info{TRUE};
  require(SetFileInformationByHandle(h, FileDispositionInfo, &info, sizeof(info)), "Cannot remove file");
}
inline void publish(HANDLE dir, const Text& temp, const Text& leaf, const void* data, size_t length, bool replace) {
  Security security;
  auto file = child(dir, temp, false, FILE_WRITE_DATA | DELETE, FILE_CREATE, &security);
  try {
    DWORD count;
    require(length <= MAXDWORD && (!length || (WriteFile(file.get(), data, static_cast<DWORD>(length), &count, nullptr)
        && count == length)) && FlushFileBuffers(file.get()), "Cannot write complete file");
    auto bytes = static_cast<DWORD>(leaf.size() * sizeof(wchar_t));
    std::vector<BYTE> buffer(sizeof(FILE_RENAME_INFO) + bytes);
    auto info = reinterpret_cast<FILE_RENAME_INFO*>(buffer.data());
    // Live hosts can still hold the old key open with FILE_SHARE_DELETE.
    // Replace only private state. User exports always use exclusive rename.
    constexpr DWORD replaceExisting = 0x1, posixSemantics = 0x2; // ntifs.h (WDK)
    info->Flags = replace ? replaceExisting | posixSemantics : 0;
    info->RootDirectory = dir;
    info->FileNameLength = bytes;
    memcpy(info->FileName, leaf.data(), bytes);
    // The Win32 wrapper rejects a non-null RootDirectory. Use the NT form
    // so that publication stays relative to the directory we actually opened.
    using SetInfo = NTSTATUS (NTAPI*)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);
    auto setInfo = reinterpret_cast<SetInfo>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtSetInformationFile"));
    require(setInfo != nullptr, "Missing NT file APIs");
    IO_STATUS_BLOCK result{};
    const auto rename = static_cast<FILE_INFORMATION_CLASS>(replace ? 65 : 10); // FileRenameInformationEx / FileRenameInformation
    for (int retry = 0;; retry++) {
      auto status = setInfo(file.get(), &result, info, static_cast<ULONG>(buffer.size()), rename);
      if (status >= 0) break;
      auto reason = RtlNtStatusToDosError(status);
      if (retry == 3 || (reason != ERROR_SHARING_VIOLATION && !(replace && reason == ERROR_ACCESS_DENIED)))
        throw Error{"Cannot publish file", reason};
      Sleep(10 << retry);
    }
  } catch (...) {
    erase(file.get());
    throw;
  }
}
} // namespace aside

namespace aside {
inline void clearTree(HANDLE dir, unsigned depth = 0) {
  require(depth < 128, "Excessive temporary directory nesting");
  std::vector<BYTE> buffer(32768);
  while (GetFileInformationByHandleEx(dir, FileIdBothDirectoryInfo, buffer.data(), static_cast<DWORD>(buffer.size()))) {
    auto entry = reinterpret_cast<FILE_ID_BOTH_DIR_INFO*>(buffer.data());
    for (;;) {
      Text name(entry->FileName, entry->FileNameLength / sizeof(wchar_t));
      if (name != L"." && name != L"..") {
        bool folder = entry->FileAttributes & FILE_ATTRIBUTE_DIRECTORY;
        auto h = child(dir, name, folder, DELETE | (folder ? FILE_LIST_DIRECTORY : 0), FILE_OPEN, nullptr, true, true);
        if (h) {
          if (folder) clearTree(h.get(), depth + 1);
          erase(h.get());
        }
      }
      if (!entry->NextEntryOffset) break;
      entry = reinterpret_cast<FILE_ID_BOTH_DIR_INFO*>(reinterpret_cast<BYTE*>(entry) + entry->NextEntryOffset);
    }
  }
  require(GetLastError() == ERROR_NO_MORE_FILES, "Incomplete temporary directory enumeration");
}
} // namespace aside
