# Stdio MCP and Isolated Mode

## Sub-features

- 通过 `node dist/cli.js mcp` 启动 stdio 服务并执行 `initialize` 与 `tools/list`，列出 `aside_find`、`aside_claim`、`aside_open`、`browser_snapshot`、`browser_click`、`browser_type`、`aside_release` 和 `aside_finish`，期间不启动任何浏览器进程。
- 未连接已配对 Chrome 时调用 `aside_find({})`，返回空列表或带错误码的 `isError: true` 响应，同样不拉起浏览器。
- 调用 `aside_open({ url, mode: 'isolated' })` 启动独立无头 Chromium 并返回 `{ page }`，随后可通过 `browser_snapshot`、`browser_type` 和 `browser_click` 完成输入与点击，并在复读快照中观察到更新后的内容与计数。
- 所有正常工具响应均在 `content[0].text` 返回可解析的 JSON；拒绝或失败响应均返回 `isError: true` 且 `content[0].text` 包含非空错误码。
- 同时打开两张同标题同地址的隔离页时，跨页混用另一页的 `revision` 或 `target` 会被拒绝且不触发目标点击；每次写入后旧 `revision` 立即失效，重复提交不会造成重复点击。
- 调用 `aside_release({ page })` 或 `aside_finish({})` 后，旧 `page` 句柄立即失效，隔离浏览器进程随之退出。
- MCP 客户端异常断开或进程被终止时，该会话启动的隔离 Chromium 子进程被自动回收，不残留孤儿进程。

## How to get to it (user POV)

在 T3 Code 或兼容 stdio MCP 的客户端中配置 `node dist/cli.js mcp`，并按需指定 `ASIDE_HOME` 与 `ASIDE_CHROMIUM_EXECUTABLE`。无需预先打开 Chrome，即可通过 `aside_open` 在独立无头页面中浏览与操作，并在结束后调用 `aside_release` 或 `aside_finish` 释放资源。

## Driving it with verify.mjs

运行 `node .agents/skills/verify-aside/verify.mjs`（或在指定测试浏览器时传入 `ASIDE_CHROMIUM_EXECUTABLE`）。脚本在 `127.0.0.1` 随机空闲端口启动合成页面服务，使用 `/tmp` 下的独立 `ASIDE_HOME` 拉起 MCP 子进程，通过 stdio JSON-RPC 逐项验证响应结构、DOM 变更与子进程回收。

## Gotchas

- `browser_snapshot` 返回的 `revision` 仅对单次写入有效，执行 `browser_type` 或 `browser_click` 后必须重新获取快照再进行下一次写操作。
- 若环境未安装默认 Playwright 浏览器，应通过 `ASIDE_CHROMIUM_EXECUTABLE` 传入测试 Chromium 可执行文件路径。
