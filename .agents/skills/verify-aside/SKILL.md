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
| `--screenshots` | 按需运行 macOS 有头窗口采集，核对附着截图的闪烁、像素、尺寸和文件 |
| `--attached --headed` | 桌面真实聚焦、共同输入、展示、编组及其余附着场景 |
| `--watch` | 单独启动有头窗口，播放本地视频并保持至少 905 秒无 MCP 调用 |
| `--rollout` | 同一临时 Profile 的 0.4.0 升级、worker 重载、撤销、回退和缺少历史登记时的重新配对 |
| `--benchmark` | v3 与 v4 各两批，每批 30 轮、单连接和三连接各三页并发，输出首快照 P95 与相对空闲的 RSS 增量 |
| `--benchmark-smoke` | 每版一轮，只检查基准测试能否执行 |
| `--case=attached-existing-group-and-continuation` | 按日志中的场景全名单独重跑，名称未匹配时失败 |

`--doctor` 检查构建产物和规范目录指纹，以异常回包自检后启动独立 stdio 进程并比对真实发现结果。搭配附着模式时还会检查浏览器、扩展清单和派生模块。切换和性能测试需要本地拥有基线提交 `bf8547d` 及已安装的项目依赖，也可用 `ASIDE_V3_ROOT` 指向独立构建好的 0.4.0 根目录。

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

临时状态均位于 `/tmp`。浏览器使用独立用户目录、模拟钥匙串与基本密码存储。测试结束、断言失败或接到中断信号后，脚本关闭上下文与回环服务，核对端口释放，回收本次 MCP、Native Host、浏览器及其子进程并删除临时状态。上述证据目录单独保留。

## Helpers

- [verify.mjs](verify.mjs) 管理 stdio、回环夹具、配对、常规回归和清理。
- [contract.mjs](contract.mjs) 校验规范指纹、输入、结构化返回、首块 JSON 和错误信号。
- [reliability.mjs](reliability.mjs) 驱动并发、取消、私有授权、工作区和隔离边界。
- [journeys.mjs](journeys.mjs) 驱动多层框架和远端桌面合成旅程。
- [parity.mjs](parity.mjs) 对照[工具契约](contracts.json)与官方回包，验证显式目标、引用、跨调用状态和产物。
- [attached.mjs](attached.mjs) 验证 v4 原页、原生组、停止、播放和多端行为。
- [screenshots.mjs](screenshots.mjs) 驱动附着截图，用 [window.swift](window.swift) 独立采集测试窗口。
- [rollout.mjs](rollout.mjs) 执行真实代际切换与性能复测。
