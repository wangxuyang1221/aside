// Independent test-window capture. Build in an x64 VS Native Tools shell.
#include <windows.h>
#include <d3d11.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <cstdio>
#include <vector>
#include <cmath>
#include <cstdint>

using namespace winrt;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace winrt::Windows::Graphics::DirectX::Direct3D11;

static int64_t epoch() {
  FILETIME now;
  LARGE_INTEGER ticks, frequency;
  QueryPerformanceFrequency(&frequency);
  QueryPerformanceCounter(&ticks);
  GetSystemTimePreciseAsFileTime(&now);
  return int64_t((uint64_t(now.dwHighDateTime) << 32) | now.dwLowDateTime) / 10000
      - 11644473600000LL - int64_t(1000.0 * ticks.QuadPart / frequency.QuadPart);
}

int main(int argc, char** argv) try {
  if (argc != 3) return 1;
  init_apartment(apartment_type::multi_threaded);
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  const auto hwnd = reinterpret_cast<HWND>(std::stoull(argv[1]));
  const auto pid = std::stoul(argv[2]);
  const auto dpi = GetDpiForWindow(hwnd);
  if (!dpi || !GraphicsCaptureSession::IsSupported()) return 2;
  auto interop = get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
  GraphicsCaptureItem item{nullptr};
  check_hresult(interop->CreateForWindow(hwnd, guid_of<GraphicsCaptureItem>(), put_abi(item)));
  com_ptr<ID3D11Device> dev;
  com_ptr<ID3D11DeviceContext> context;
  check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
      nullptr, 0, D3D11_SDK_VERSION, dev.put(), nullptr, context.put()));
  com_ptr<::IInspectable> inspectable;
  check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dev.as<IDXGIDevice>().get(), inspectable.put()));
  auto pool = Direct3D11CaptureFramePool::CreateFreeThreaded(inspectable.as<IDirect3DDevice>(),
      DirectXPixelFormat::B8G8R8A8UIntNormalized, 6, item.Size());
  auto session = pool.CreateCaptureSession(item);
  session.IsCursorCaptureEnabled(false);
  session.StartCapture();
  const auto offset = epoch();
  com_ptr<ID3D11Texture2D> temp;
  std::vector<int> previous;
  const auto size = item.Size();
  const int cols = int(size.Width * 96.0 / dpi) / 4;
  const int rows = int(size.Height * 96.0 / dpi) / 4;
  if (cols < 175 || rows < 125) return 3;
  while (GetFileAttributesW(L"stop") == INVALID_FILE_ATTRIBUTES) {
    DWORD owner = 0;
    GetWindowThreadProcessId(hwnd, &owner);
    if (owner != pid || IsIconic(hwnd) || !IsWindowVisible(hwnd) || dpi != GetDpiForWindow(hwnd)) return 4;
    auto frame = pool.TryGetNextFrame();
    if (!frame) { Sleep(1); continue; }
    const auto time = frame.SystemRelativeTime().count() / 10000 + offset;
    if (frame.ContentSize().Width != size.Width || frame.ContentSize().Height != size.Height) return 5;
    auto access = frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
    com_ptr<ID3D11Texture2D> texture;
    check_hresult(access->GetInterface(__uuidof(ID3D11Texture2D), texture.put_void()));
    if (!temp) {
      D3D11_TEXTURE2D_DESC desc;
      texture->GetDesc(&desc);
      desc.Usage = D3D11_USAGE_STAGING;
      desc.BindFlags = desc.MiscFlags = 0;
      desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
      check_hresult(dev->CreateTexture2D(&desc, nullptr, temp.put()));
    }
    context->CopyResource(temp.get(), texture.get());
    D3D11_MAPPED_SUBRESOURCE data;
    check_hresult(context->Map(temp.get(), 0, D3D11_MAP_READ, 0, &data));
    std::vector<int> current;
    current.reserve(cols * rows);
    int changed = 0;
    for (int y = 0; y < rows; ++y) {
      auto row = static_cast<const BYTE*>(data.pData) + y * 4 * dpi / 96 * data.RowPitch;
      for (int x = 0; x < cols; ++x) {
        const int green = row[(x * 4 * dpi / 96) * 4 + 1];
        if (!previous.empty() && std::abs(previous[current.size()] - green) > 24) ++changed;
        current.push_back(green);
      }
    }
    context->Unmap(temp.get(), 0);
    previous.swap(current);
    std::printf("%lld %.5f %d %d %u\n", time, changed * 100.0 / (cols * rows), size.Width, size.Height, dpi);
    std::fflush(stdout);
  }
  session.Close();
  pool.Close();
  return 0;
} catch (const hresult_error& e) {
  std::fprintf(stderr, "Window capture HRESULT %08X\n", unsigned(e.code().value));
  return 6;
}
