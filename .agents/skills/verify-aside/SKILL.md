---
name: verify-aside
description: Verify Aside's stdio MCP server, isolated headless browser mode, and attached Chrome extension sharing flow. Run after changes to CLI setup, MCP tools, Playwright bridging, Native Messaging host, or extension tab ownership.
---

# Verify Aside

## Launch

先在仓库根目录构建产物：

```sh
pnpm build
```

默认运行轻量验证（覆盖 stdio 懒启动、隔离模式完整闭环、错页与旧引用防护及断连清理）：

```sh
node .agents/skills/verify-aside/verify.mjs
```

运行真实隔离 Chrome 与未打包扩展的附着模式验证（覆盖安装注册、未授权不可见、同名页精确操作、状态与位置归还、接管与失联撤销以及与隔离模式互不干扰）：

```sh
ASIDE_CHROMIUM_EXECUTABLE=/path/to/chromium node .agents/skills/verify-aside/verify.mjs --attached
```

同时运行全部模式：

```sh
ASIDE_CHROMIUM_EXECUTABLE=/path/to/chromium node .agents/skills/verify-aside/verify.mjs --all
```

需要观察真实窗口排查问题时，可附带 `--headed`。所有测试状态与临时浏览器配置都创建在 `/tmp` 下，并使用 `--use-mock-keychain` 与 `--password-store=basic`，不触碰日用 Chrome 配置。

## Doctor

运行环境与产物自检：

```sh
node .agents/skills/verify-aside/verify.mjs --doctor
```

附带 `--attached` 时会同时核对 Playwright 运行时与 `ASIDE_CHROMIUM_EXECUTABLE` 指向的测试浏览器可执行文件。输出显示所有依赖与构建入口就绪且退出状态为 `0`，即表示可运行验证。

## Drive

按[功能索引](features/README.md)核对覆盖场景：

- 默认模式直接通过 stdio JSON-RPC 驱动 `node dist/cli.js mcp`，仅访问脚本启动的本机回环合成页面，不依赖已打开的 Chrome。
- `--attached` 模式先运行 `node dist/cli.js setup --user-data-dir <临时用户数据目录>` 将 Native Messaging Host 注册到临时目录的 `NativeMessagingHosts`，再以 Playwright `launchPersistentContext` 启动隔离 Chromium 并加载仓库根目录的 `extension/`。扩展授权通过 service worker 顶层函数 `toggleShare(tab)` 触发与点击扩展图标一致的流程，不使用测试后门。

## Evidence

需要留存验证记录时，在仓库根目录执行以下命令。退出状态为 `0` 且每个场景均为 `ok` 才算通过。输出仅记录场景名、耗时、临时端口/进程清理确认及脱敏后的断言错误，不输出令牌或本机用户目录。

```sh
(
  set -o pipefail
  proof=$(mktemp /tmp/aside-verify-proof.XXXXXX) || exit 1
  printf 'Evidence: %s\n' "$proof"
  ASIDE_CHROMIUM_EXECUTABLE=/path/to/chromium node .agents/skills/verify-aside/verify.mjs --all 2>&1 | tee "$proof"
)
```

## Cleanup

正常结束、断言失败或收到中断信号时，脚本都会关闭临时浏览器上下文、终止本次启动的 MCP 与隔离浏览器子进程、关闭本机回环 HTTP 服务并核对端口释放，最后删除 `/tmp` 下的 `ASIDE_HOME` 与临时 Chrome 用户数据目录。保存在 `/tmp/aside-verify-proof.*` 的日志独立保留。

## Helpers

- [`verify.mjs`](verify.mjs) 执行默认轻量、附着扩展（`--attached`）、全量（`--all`）与环境检查（`--doctor`）。
