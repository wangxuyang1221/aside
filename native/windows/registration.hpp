#pragma once
#include "common.hpp"

namespace aside {
using Key = std::unique_ptr<HKEY__, decltype(&RegCloseKey)>;
constexpr auto registrationKey = L"Software\\Google\\Chrome\\NativeMessagingHosts\\dev.aside.bridge";
inline Key registered(const Text& manifest, bool write) {
  Key owned(nullptr, RegCloseKey);
  for (auto hive : {HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE}) {
    for (auto view : {KEY_WOW64_32KEY, KEY_WOW64_64KEY}) {
      HKEY raw;
      auto status = RegOpenKeyExW(hive, registrationKey, 0,
          KEY_QUERY_VALUE | view | (write && hive == HKEY_CURRENT_USER ? DELETE : 0), &raw);
      if (status == ERROR_FILE_NOT_FOUND) continue;
      require(status == ERROR_SUCCESS, "Cannot inspect Chrome host registration");
      Key key(raw, RegCloseKey);
      DWORD type, bytes = static_cast<DWORD>((manifest.size() + 1) * sizeof(wchar_t));
      std::vector<BYTE> data(bytes);
      DWORD keys, values;
      require(hive == HKEY_CURRENT_USER &&
              RegQueryInfoKeyW(raw, nullptr, nullptr, nullptr, &keys, nullptr, nullptr, &values, nullptr,
                               nullptr, nullptr, nullptr) == ERROR_SUCCESS && !keys && values == 1 &&
              RegQueryValueExW(raw, nullptr, nullptr, &type, data.data(), &bytes) == ERROR_SUCCESS
              && type == REG_SZ && bytes == data.size() && !memcmp(manifest.c_str(), data.data(), bytes),
              "A different Chrome host registration already exists. Nothing was changed.");
      owned = std::move(key);
    }
  }
  return owned;
}
inline bool registerHost(const Text& manifest, const Text& operation) {
  auto key = registered(manifest, operation == L"remove");
  if (operation == L"add" && !key) {
    HKEY raw;
    DWORD result;
    require(RegCreateKeyExW(HKEY_CURRENT_USER, registrationKey, 0, nullptr, 0, KEY_SET_VALUE | DELETE | KEY_WOW64_32KEY,
                            nullptr, &raw, &result) == ERROR_SUCCESS, "Cannot register native host");
    Key created(raw, RegCloseKey);
    require(result == REG_CREATED_NEW_KEY, "Chrome host registration changed");
    require(RegSetValueExW(raw, nullptr, 0, REG_SZ, reinterpret_cast<const BYTE*>(manifest.c_str()),
            static_cast<DWORD>((manifest.size() + 1) * sizeof(wchar_t))) == ERROR_SUCCESS, "Cannot set native host");
    require(registered(manifest, false) != nullptr, "Chrome host registration was not saved");
    return true;
  }
  if (operation == L"remove" && key) {
    // Delete by the open handle. Reopening the name could delete a replacement.
    using DeleteKey = NTSTATUS (NTAPI*)(HANDLE);
    auto remove = reinterpret_cast<DeleteKey>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtDeleteKey"));
    require(remove && remove(key.get()) >= 0, "Cannot remove Chrome host registration");
    key.reset();
    require(!registered(manifest, false), "Chrome host registration remains");
    return false;
  }
  return key != nullptr;
}
inline void checkPolicy() {
  for (auto hive : {HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER}) {
    constexpr auto policy = L"Software\\Policies\\Google\\Chrome";
    DWORD value, bytes = sizeof(value);
    auto result = RegGetValueW(hive, policy, L"NativeMessagingUserLevelHosts", RRF_RT_REG_DWORD,
                               nullptr, &value, &bytes);
    require(result == ERROR_FILE_NOT_FOUND || (result == ERROR_SUCCESS && value),
            "Chrome policy does not allow per-user native hosts");
    auto listed = [&](const Text& list, bool star) {
      HKEY raw;
      auto status = RegOpenKeyExW(hive, (Text(policy) + L"\\" + list).c_str(), 0, KEY_QUERY_VALUE, &raw);
      if (status == ERROR_FILE_NOT_FOUND) return false;
      require(status == ERROR_SUCCESS, "Cannot inspect Chrome policy");
      Key guard(raw, RegCloseKey);
      for (DWORD i = 0;; ++i) {
        wchar_t name[256], host[256]{};
        DWORD n = 256, len = sizeof(host) - sizeof(wchar_t), type;
        auto rc = RegEnumValueW(raw, i, name, &n, nullptr, &type, reinterpret_cast<BYTE*>(host), &len);
        if (rc == ERROR_NO_MORE_ITEMS) return false;
        require(rc == ERROR_SUCCESS && type == REG_SZ, "Invalid Chrome policy");
        if (Text(host) == L"dev.aside.bridge" || (star && Text(host) == L"*")) return true;
      }
    };
    require(!listed(L"NativeMessagingBlocklist", true) || listed(L"NativeMessagingAllowlist", false),
            "Native messaging is blocked by Chrome policy");
  }
}
} // namespace aside
