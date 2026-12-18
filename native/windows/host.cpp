#include "cleanup.hpp"
#include <shellapi.h>

using namespace aside;

static HANDLE inherited(const wchar_t* value) {
  return reinterpret_cast<HANDLE>(std::stoull(value));
}
// This process owns the directory from creation until the executor and its
// descendants have released their handles. Only remove the original NTFS file ID.
static int cleanup(wchar_t** argv) {
  Handle parent(inherited(argv[2])), worker(inherited(argv[3])), ready(inherited(argv[4]));
  fs::path path(argv[5]);
  auto name = path.filename().native();
  require(name.starts_with(L"aside-v4-page-"), "Unexpected cleanup root");
  Directory home(path.parent_path(), true);
  Security security;
  auto directory = child(home.get(), name, true, READ_CONTROL | FILE_LIST_DIRECTORY, FILE_CREATE, &security);
  privateAccess(directory.get(), true);
  Lease lease{};
  lease.directory = fileId(directory.get());
  lease.parent = ProcessId::of(parent.get());
  lease.worker = ProcessId::of(worker.get());
  lease.helper = ProcessId::of(GetCurrentProcess());
  const auto record = L".lease-" + name;
  publish(home.get(), record + L".tmp", record, &lease, sizeof(lease), false);
  require(SetEvent(ready.get()), "Cannot acknowledge cleanup");
  HANDLE signals[] = {parent.get(), worker.get()};
  WaitForMultipleObjects(2, signals, FALSE, INFINITE);
  if (WaitForSingleObject(worker.get(), 4000) != WAIT_OBJECT_0) return 2;
  directory.reset();
  // A slow close can miss the interactive stop deadline. Keep cleaning for
  // the rest of the disconnect window, even if the MCP is already gone.
  const auto deadline = GetTickCount64() + 7500;
  for (unsigned delay = 10;; delay = std::min(100u, delay * 2)) {
    try {
      clean(home.get(), name, lease.directory);
      auto file = child(home.get(), record, false, DELETE | READ_CONTROL);
      privateAccess(file.get(), false);
      erase(file.get());
      return 0;
    } catch (Error& e) {
      if (GetTickCount64() >= deadline || (e.code != ERROR_SHARING_VIOLATION &&
          e.code != ERROR_ACCESS_DENIED && e.code != ERROR_DIR_NOT_EMPTY)) return 3;
      Sleep(delay);
    }
  }
}
static int bridge(int argc, wchar_t** argv) {
  if (argc != 2 && argc != 3) return 1;
  if (argc == 3) {
    Text flag = argv[2];
    constexpr auto prefix = L"--parent-window=";
    if (!flag.starts_with(prefix) || flag.size() <= wcslen(prefix) || flag.size() > wcslen(prefix) + 20
        || flag.find_first_not_of(L"0123456789", wcslen(prefix)) != Text::npos) return 1;
  }
  wchar_t path[32768];
  auto n = GetModuleFileNameW(nullptr, path, 32768);
  require(n && n < 32768, "Invalid host path");
  fs::path config(path);
  config.replace_extension(L".config");
  Directory home(config.parent_path(), true);
  auto file = child(home.get(), config.filename().native(), false, FILE_READ_DATA | READ_CONTROL);
  privateAccess(file.get(), false);
  auto bytes = readFile(file.get());
  require(bytes.size() % 2 == 0, "Invalid host configuration");
  Text settings(reinterpret_cast<wchar_t*>(bytes.data()), bytes.size() / 2);
  auto first = settings.find(L'\n'), last = settings.rfind(L'\n');
  require(first != Text::npos && first < last && settings.substr(last + 1) == argv[1],
          "Unexpected extension origin");
  Text node = settings.substr(0, first), cli = settings.substr(first + 1, last - first - 1);
  require(fs::path(node).is_absolute() && fs::path(cli).is_absolute(), "Invalid host configuration");
  require(SetEnvironmentVariableW(L"ASIDE_HOME", config.parent_path().parent_path().c_str()), "Cannot set state location");
  SetEnvironmentVariableW(L"NODE_OPTIONS", nullptr);
  SetEnvironmentVariableW(L"ASIDE_POLICY_FD", nullptr);
  auto job = makeJob();
  Handle process;
  {
    auto in = inherit(GetStdHandle(STD_INPUT_HANDLE)), out = inherit(GetStdHandle(STD_OUTPUT_HANDLE));
    auto null = checked(CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                       nullptr, OPEN_EXISTING, 0, nullptr), "Cannot redirect diagnostics");
    auto err = inherit(null.get());
    process = launch(node, quote(cli) + L" native-host " + quote(argv[1]), {in.get(), out.get(), err.get()}, job.get());
  }
  CloseHandle(GetStdHandle(STD_INPUT_HANDLE));
  CloseHandle(GetStdHandle(STD_OUTPUT_HANDLE));
  DWORD status;
  return WaitForSingleObject(process.get(), INFINITE) == WAIT_OBJECT_0 && GetExitCodeProcess(process.get(), &status)
      ? static_cast<int>(status) : 1;
}
int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
  try {
    int argc;
    auto argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    Local args(argv, LocalFree);
    if (!argv) return 1;
    if (argc == 6 && Text(argv[1]) == L"--cleanup") return cleanup(argv);
    return bridge(argc, argv);
  } catch (...) {
    return 1;
  }
}
