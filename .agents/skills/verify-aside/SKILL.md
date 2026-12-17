---
name: verify-aside
description: Verify Aside v2's 18-tool stdio MCP server, explicit isolated headless mode, legacy protocol rejection, one-time Chrome profile pairing, full inventory discovery, background result pages, mixed native tab groups, cross-connection mutual exclusion, user yielding, redirect/SPA/click-navigation ref guards, and beforeunload draft protection. Run after changes to CLI setup, MCP tools, Playwright bridging, Native Messaging host, or extension ownership and layout.
---

# Verify Aside

## Launch

先在仓库根目录构建产物：

```sh
pnpm build
```

默认运行轻量验证（覆盖 18 工具清单与懒启动、旧协议 `UPGRADE_REQUIRED` 拒绝、显式隔离模式读写与归还、重定向/SPA 与错引用/旧引用防护及断连/强停（`SIGKILL`）进程清理）：

```sh
node .agents/skills/verify-aside/verify.mjs
```

运行真实隔离 Chrome 与未打包扩展的附着模式验证（覆盖安装注册与 `popup.html` 一次性配对核对码、无分享完整发现、沿用登录态后台新开结果页、混合原生分组与纯布局占用、跨连接互斥与归还、前台/激活/面板用户让权、重定向/SPA/普通链接点击跳转与错引用、`beforeunload` 草稿保护以及显式隔离独立性）：

```sh
ASIDE_CHROMIUM_EXECUTABLE=/path/to/chromium node .agents/skills/verify-aside/verify.mjs --attached
```

同时运行全部模式：

```sh
ASIDE_CHROMIUM_EXECUTABLE=/path/to/chromium node .agents/skills/verify-aside/verify.mjs --all
```

需要观察真实窗口排查问题时，可附带 `--headed`。所有测试状态与临时浏览器配置都创建在 `/tmp` 下，并使用 `--use-mock-keychain` 与 `--password-store=basic`，不触碰日用 Chrome 配置或真实钥匙串。

## Doctor

运行环境与产物自检：

```sh
node .agents/skills/verify-aside/verify.mjs --doctor
```

附带 `--attached` 或 `--all` 时会同时核对 Playwright 运行时、未打包扩展清单与 `ASIDE_CHROMIUM_EXECUTABLE` 指向的测试浏览器可执行文件。输出显示所有必需项为 `ok` 且退出状态为 `0`，即表示可运行验证。

## Drive

按[功能索引](features/README.md)核对覆盖场景：

- 默认模式直接通过 stdio JSON-RPC 驱动 `node dist/cli.js mcp`，仅访问脚本在 `127.0.0.1` 启动的本机回环合成页面，不依赖已打开的 Chrome。
- `--attached` 模式先运行 `node dist/cli.js setup --user-data-dir <临时用户数据目录>` 注册临时 `NativeMessagingHosts` 并解析一次性配对核对码，再以 Playwright `launchPersistentContext` 启动隔离 Chromium 加载仓库根目录的 `extension/`。测试打开扩展的 `popup.html` 核对一致的配对码并点击 `Pair this Chrome profile` 完成一次性配对，之后不再执行逐页分享动作；用户让权通过切换标签或点击 `popup.html` 中的 `Stop page` / `Stop task` 触发，不依赖任何扩展私有接口。

## Evidence

需要留存验证记录时，在仓库根目录执行以下命令。退出状态为 `0` 且每个场景均为 `ok` 才算通过。输出仅记录回环端口、场景名、耗时、临时进程清理确认及脱敏后的断言错误，不输出配对码、令牌或本机用户目录。

```sh
(
  set -o pipefail
  proof=$(mktemp /tmp/aside-verify-proof.XXXXXX) || exit 1
  printf 'Evidence: %s\n' "$proof"
  ASIDE_CHROMIUM_EXECUTABLE=/path/to/chromium node .agents/skills/verify-aside/verify.mjs --all 2>&1 | tee "$proof"
)
```

## Cleanup

正常结束、断言失败或收到中断信号时，脚本都会关闭临时浏览器上下文、终止本次启动的 MCP、Native Messaging Host 与隔离浏览器子进程、关闭本机回环 HTTP 服务并核对端口释放，最后删除 `/tmp` 下的临时 `ASIDE_HOME` 与 Chrome 用户数据目录。保存在 `/tmp/aside-verify-proof.*` 的日志独立保留。

## Helpers

- [`verify.mjs`](verify.mjs) 执行默认轻量、附着扩展（`--attached`）、全量（`--all`）、有头观察（`--headed`）与环境检查（`--doctor`）。
