---
name: verify-aside
description: Verify Aside v4 through real stdio MCP and temporary Chrome profiles. Covers the Playwright MCP compatibility contract, screenshot fidelity and window flicker, shared foreground control, non-activating background actions, explicit presentation and stop, native group delivery and continuation, isolated mode, cross-site navigation, draft safety, pairing, version migration and process cleanup.
---

# Verify Aside

在仓库根目录运行。脚本使用独立的 `ASIDE_HOME`、临时 Chrome 用户目录和本机回环页面。附着测试需要支持加载未打包扩展的 Chrome for Testing 或 Chromium。仅凭已经安装的日用 Chrome 无法完成这些测试。

## Launch

```sh
pnpm build
export ASIDE_CHROMIUM_EXECUTABLE="/absolute/path/to/chrome"
node .agents/skills/verify-aside/verify.mjs --doctor --all
node .agents/skills/verify-aside/verify.mjs --all
node .agents/skills/verify-aside/verify.mjs --parity
```

| Mode | Coverage |
| --- | --- |
| 无参数 | 真实 stdio、20 工具与三版 MCP 协商、旧协议拒绝、隔离、授权、并发、取消与进程回收 |
| `--attached` | 一次配对、发现、原页协作、原生组、停止与在途写、跨站导航、草稿和双 Profile |
| `--attached-core` / `--attached-extra` | 分别运行 verify.mjs 中的附着场景和 attached.mjs 中的扩展场景 |
| `--all` | 上述两套常规测试 |
| `--parity` | 官方 MCP 对照组与 Aside 隔离、附着两种模式，核对 25 项标准工具行为 |
| `--journeys` | 多层框架与终端、远端画面操作和重复采样 |
| `--screenshots` | 单独在 macOS 或 Windows 的交互桌面采集窗口，核对闪烁、像素、尺寸和文件 |
| `--attached --headed` | 桌面真实聚焦、共同输入、展示、编组及其余附着场景 |
| `--watch` | 单独启动有头窗口，播放本地视频并保持至少 905 秒无 MCP 调用 |
| `--rollout` | macOS 走 0.4.0 升级、worker 重载、撤销和回退。Windows 用两个独立 v4 构建验证同 ID 切换、暂停、默认端和离线撤销 |
| `--benchmark` | AB/BA 各两种连接配置，每项 30 轮、三页并发，输出首快照 P95 与相对空闲的内存峰值增量。Mac 采 RSS，Windows 采工作集 |
| `--benchmark-smoke` | 每版一轮，只检查基准测试能否执行 |
| `--case=attached-existing-group-and-continuation` | 按日志中的场景全名单独重跑，名称未匹配时失败 |

`--doctor` 检查构建产物和规范目录指纹，以异常回包自检后启动独立 stdio 进程并比对真实发现结果。搭配附着模式时还会检查浏览器、扩展清单和派生模块。它不会配对。macOS 的切换和性能测试需要本地拥有基线提交 `bf8547d` 及已安装的项目依赖，也可用 `ASIDE_V3_ROOT` 指向独立构建好的 0.4.0 根目录。

## Windows

**仅在新建的一次性 Windows 账户或全新 runner 里运行附着场景。** 同一账户只运行一个验证进程，保留 Chrome 沙箱、UAC 和 Defender。用 x64 Node 22.13+、本地 NTFS 和完整的 Chrome for Testing。在已核验的解压包根目录放置同一提交的 `.agents/skills/verify-aside`。参考 MCP 使用已按锁文件安装的独立源码树，检查 `ASIDE_REFERENCE_MCP` 的绝对路径。Windows 常规观察器用系统 .NET Framework 的 x64 编译器在临时目录构建。

```powershell
$suite = '.agents/skills/verify-aside/verify.mjs'
$env:ASIDE_CHROMIUM_EXECUTABLE = 'C:\fixtures\chrome-win64\chrome.exe'
$env:ASIDE_REFERENCE_MCP = 'C:\source\node_modules\@playwright\mcp\cli.js'
node --test .agents/skills/verify-aside/controls.test.mjs
if ($LASTEXITCODE) { throw 'Invalid controls' }
node $suite --doctor --all
if ($LASTEXITCODE) { throw 'Invalid preflight' }
# Set only in the disposable account after checking the host registry is empty.
$env:ASIDE_DISPOSABLE_WINDOWS = '1'
foreach ($mode in '--case=windows-setup-guard','--all','--parity','--journeys') {
  node $suite $mode
  if ($LASTEXITCODE) { throw "Failed $mode" }
}
```

- **登记与配对**。先从 HKCU/HKLM 的 32/64 位视图核实整键缺失。外来值、空键、权限不明均中止。仅 `windows-setup-guard` 单独验证拒绝伪隔离参数。真实附着只运行 `node dist/cli.js setup`，临时 Profile 目录仅传给 Chrome。验证器比对来源、实际宿主摘要、客户端配置、DACL 和只读 `doctor`。两个 Profile 共用同一安装根，检查两个真实宿主及登录 SID 限定的管道。切换安装根前关闭浏览器和客户端，仅调用产品 `uninstall` 清理登记，再独立回读四个视图和私有目录。崩溃后从外层复查，保留失败，不手工删注册表。
- **协议和文件**。用 `--case=attached-complete-discovery` 复跑真实宿主二进制帧及浏览器配对。用 `--case=isolated-policy-and-files` 复跑私有管道三种大小、跨段字符、无效输入、写端未关、动态根、链接、占锁和并发导出。普通账户测 junction 和硬链接。另在有符号链接能力的环境设置 `ASIDE_VERIFY_SYMLINKS=1` 后复跑。独占文件句柄只能证明占锁行为，Defender 实际干预须独立记录。
- **进程**。用 `--case=isolated-stop-during-sync-code`、`--case=isolated-sigkill-during-sync-code`、`--case=isolated-helper-first-during-sync-code` 分别复跑阻塞中止、父进程强停、助手先死。按进程句柄、创建时间、工作集、执行器目录和系统监听表确认 4 秒内目标退出及兄弟任务可点击。同次采样出现重复 PID 时判失败。跨次采样发现 PID 复用时先确认旧进程已退出，等待和清理期间固定核对 PID 与创建时间。观察失效、清理前残留、兜底强杀均判失败。另测外层 Job 与入组前后故障。
- **代际**。在 `ASIDE_WINDOWS_BASELINE` 指定另一份可区分、已核验的 v4 包绝对根目录，单独运行 `--rollout`、`--benchmark`。前者覆盖扩展暂存中断、重启、兼容切换及回退。登记提交时断电、外部更改、混装和跨登录会话须另取证。无基线时性能测试只采绝对值，完整模式以非零退出，待冻结首个合格包后再比较。并发 500 ms 与阻塞 5 秒的 P95 单独验收。

### Interactive desktop

Windows 有头场景在独占、未锁定、未提权的普通账户桌面串行执行。先用 `--attached --headed`，单独用 `--case=attached-windows-minimized --headed` 复现最小化。系统钩子记录窗口激活、最小化和可见控制台事件，结合 Chrome 活动标签、输入焦点、前台 PID 和 HWND 判定。长测用 `--watch`，保持本机清醒至少 905 秒。

截图需 x64 VS Native Tools 命令行、Windows SDK 和支持 Windows Graphics Capture 的 GPU。逐档设置系统缩放 100%、125%、150%、200%，把 `ASIDE_EXPECT_DPI` 依次设为实际的 96、120、144、192，每档单独运行 `--screenshots`。脚本对同一 HWND 测 100% 和 110% 网页缩放，记录 DPI、DPR、尺寸、采样间隙和点击误差。DPR 为 1 时另加 0.5 倍缩放阳性。采样中断、阳性未命中、时间轴异常、RDP 断开或用户切走均不得签收。仅保留合成页面和数值证据。

按[清单](features/windows-matrix.json)逐项补齐账户隔离、策略、升级中断、跨屏旧图拒绝、输入法与快捷键、隐身及真实客户端等证据。Stable 最终验收另用普通账户、工具栏面板和正式包，不注入探针，不开调试端口。不得用 CfT、Server、协议夹具或一次通过替代缺失的适用变体。

## Drive

查看[功能索引](features/README.md)选择场景。Aside 任务由 `node dist/cli.js mcp` 的 stdio JSON-RPC 驱动。浏览器侧独立读取标签、窗口、原生组、文档、输入、滚动、点击计数及视频进度。使用扩展面板核对一次性配对码、暂停、恢复和撤销。仅在临时浏览器的 Chrome API 边界记录调用，并为指定故障场景延迟真实异步回包。

有头场景会请求把本次启动的 Chrome for Testing 窗口置于前台。macOS 上额外核对系统前台进程 PID。若无法真正聚焦，前台场景失败。运行长测时应保持电脑唤醒，允许用户切走。每分钟记录一次桌面、窗口与网页状态，不借助 MCP 心跳维持租约。

截图改动另跑 `node .agents/skills/verify-aside/verify.mjs --doctor --screenshots` 检查附着构建，再运行 `node .agents/skills/verify-aside/verify.mjs --screenshots`。需要 macOS 14+、Swift 编译器、已获屏幕录制权限的终端和 2× Retina 显示器。测试时保留测试窗口在前台，避免并行启动其他浏览器。独立运行 `--parity` 复核整页、模拟视口和隔离模式。

## Evidence

```sh
(
  set -o pipefail
  proof=$(mktemp -d /tmp/aside-proof.XXXXXX) || exit 1
  printf 'Evidence directory %s\n' "$proof"
  suite=.agents/skills/verify-aside/verify.mjs
  node "$suite" --all 2>&1 | tee "$proof/all.log" || exit 1
  ASIDE_PARITY_TRACE=1 node "$suite" --parity 2>&1 | tee "$proof/parity.log" || exit 1
  node "$suite" --journeys 2>&1 | tee "$proof/journeys.log" || exit 1
  node "$suite" --attached --headed 2>&1 | tee "$proof/headed.log" || exit 1
  node "$suite" --rollout 2>&1 | tee "$proof/rollout.log" || exit 1
  node "$suite" --watch 2>&1 | tee "$proof/watch.log"
)
```

设置 `ASIDE_PANEL_EVIDENCE` 为已有的临时目录后，分别运行 `--case=attached-panel-page-task-and-pause` 和 `--case=attached-two-profiles-and-revoke`，可留存真实扩展页面的深色 2× 截图。用同一环境变量运行 `--rollout` 可留存升级提示界面。

每个执行的场景必须为 `ok`，进程退出码为零，日志确认回环端口已释放且 `lingering=0`。常规验证不自动包含 Playwright 对照测试、旅程、长测、代际切换及性能对照。复测性能时单独运行 `--benchmark`，避免其他浏览器测试影响采样。

仅使用一次性合成数据。通过私有继承管道传入本次测试所需的本机脚本许可或合成授权，不使用日用配置与账号。不得把临时访问票据和原始回包提交到仓库。

## Cleanup

macOS 默认使用 `/tmp`，可用 `ASIDE_VERIFY_TEMP` 指定已有的短路径独立目录。Windows 使用系统临时根，私有状态末级目录由产品创建。浏览器使用独立用户目录、模拟钥匙串与基本密码存储。测试结束、断言失败或接到中断信号后，脚本关闭上下文与回环服务，核对端口释放，回收本次 MCP、Native Host、浏览器及其子进程并删除临时状态。上述证据目录单独保留。

## Helpers

- [verify.mjs](verify.mjs) 管理 stdio、回环夹具、配对、常规回归和清理。
- [contract.mjs](contract.mjs) 校验规范指纹、输入、结构化返回、首块 JSON 和错误信号。
- [reliability.mjs](reliability.mjs) 驱动并发、取消、私有授权、工作区和隔离边界。
- [journeys.mjs](journeys.mjs) 驱动多层框架和远端桌面合成旅程。
- [parity.mjs](parity.mjs) 对照[工具契约](contracts.json)与官方回包，验证显式目标、引用、跨调用状态和产物。
- [attached.mjs](attached.mjs) 验证 v4 原页、原生组、停止、播放和多端行为。
- [screenshots.mjs](screenshots.mjs) 驱动附着截图，用 [window.swift](window.swift) 独立采集测试窗口。
- [rollout.mjs](rollout.mjs) 执行真实代际切换与性能复测。
- [windows.mjs](windows.mjs) 和 [Observer.cs](Observer.cs) 独立观察 Windows 登记、权限、进程、端口和窗口。[window.cpp](window.cpp) 仅采集测试 HWND。
- [native-wire.mjs](native-wire.mjs) 直接驱动已登记的宿主。[windows-rollout.mjs](windows-rollout.mjs) 执行 Windows 双版本场景。
