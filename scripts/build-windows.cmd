@echo off
setlocal
if not defined VS_ROOT (
  echo Install Visual Studio 2022 or later with the x64 C++ build tools and a Windows SDK.
  exit /b 1
)
call "%VS_ROOT%\VC\Auxiliary\Build\vcvarsall.bat" x64 || exit /b 1
echo Building for x64 with MSVC %VCToolsVersion% and Windows SDK %WindowsSDKVersion%
set "SDK=node_modules\.cache\aside"
set "FLAGS=/nologo /std:c++20 /EHsc /W4 /O2 /MT /utf-8 /guard:cf /permissive- /DUNICODE /D_UNICODE /DNOMINMAX /DWIN32_LEAN_AND_MEAN /Fo%SDK%\"
cl %FLAGS% native\windows\host.cpp advapi32.lib ntdll.lib shell32.lib /link /guard:cf /subsystem:windows /out:dist\aside-host.exe || exit /b 1
cl %FLAGS% /LD /I%SDK%\include\node native\windows\addon.cpp %SDK%\node.lib advapi32.lib ntdll.lib shell32.lib /link /guard:cf /implib:%SDK%\aside.lib /out:dist\aside-win.node || exit /b 1
