# Stdio MCP and Isolated Mode

## Sub-features

- 通过 `node dist/cli.js mcp` 启动 stdio 服务并执行 `initialize` 与 `tools/list`，列出全部 21 个 v3 工具（`aside_status`、`aside_find`、`aside_read`、`aside_begin`、`aside_group`、`aside_claim`、`aside_open`、`aside_show`、`aside_stop`、`aside_keep`、`aside_receipt`、`aside_release`、`aside_finish`、`browser_snapshot`、`browser_wait`、`browser_click`、`browser_type`、`browser_select_option`、`browser_hover`、`browser_follow`、`browser_navigate`），期间不启动任何浏览器进程。
- 所有成功和失败响应均在 `content[0].text` 返回可解析 JSON。失败响应返回 `isError: true` 且包含非空 `code` 字段。
- 未连接已配对 Chrome 时调用 `aside_find({ v: 3 })` 不拉起浏览器，返回空行目录或带错误码的 JSON 失败响应。
- 旧协议调用（无版本 `aside_find({})`、`aside_find({ v: 1 })`、`aside_find({ v: 2 })`、无版本或 v2 的 `aside_begin`、无任务 `aside_open({ url, mode: 'isolated' })`、无任务 `aside_open({ url })`、无参 `aside_finish({})`）均返回 `isError: true` 与 `code: "UPGRADE_REQUIRED"`，且不拉起任何浏览器。旧式 `aside_release({ page })` 同样返回带错误码的 JSON 错误。
- 显式调用 `aside_begin({ v: 3, mode: 'isolated' })` 返回 `{ task }`，随后经由带唯一 `op` 的 `aside_open({ task, op, url })` 打开独立无头页，拒绝日用专属操作（`disposition: "result"`、`aside_show`、`aside_keep`、`aside_group`），支持 `aside_status({ task })` 与 `aside_receipt({ task, op })` 查询。
- `browser_*` 工具按需接收 `page`、`revision`、`target`、`op` 及必要的 `text` / `values` / `url` / `where` / `expect` / `timeout`，不传任务句柄。`browser_snapshot` 返回 `{ snapshot, tree, revision, location, gaps }` 且 `snapshot` 含 `[ref=...]` 标注。
- 两张同标题同地址隔离页之间混用 `revision` 或 `target`、或传入伪造选择器均被拒绝且不触发点击。已消费的 `revision` 复用时返回 `STALE_REF` 且不造成重复点击。
- SPA `history.pushState` 路由切换与 HTTP 302 重定向均使旧 `revision`/`target` 失效（返回 `STALE_REF`），`browser_wait({ page, expect: { text }, timeout })` 与新快照可核实最新 `location` 并继续通过 `browser_follow`、`browser_navigate` 与 `browser_click` 交互。
- `isolated-stop-during-follow` 在显式隔离模式下延迟新页重定向后的 HTTP 响应。仅停止源成员，确认源页失效后放行响应。跟随操作与同一 `op` 重试均不得交付新句柄，任务结束前须已回收源页和未交付结果页的浏览器进程。
- `browser_wait({ page, expect: { role }, timeout })` 按结构化节点匹配。页面纯文本含 `"- button "` 不得伪造 `button` 角色并触发超时错误，且可匹配真实的无名结构化节点（如 `main`、`list` 及延迟挂载的 `status`）。
- 调用 `aside_release({ task, member, op })` 与 `aside_finish({ task, op })`（返回 `{ pages: [...] }`）后旧 `page` 立即失效，隔离浏览器进程随之退出。MCP 客户端正常断连（stdin EOF）或被强停（`SIGKILL`）后同样自动回收隔离 Chromium 及全部衍生子进程，不留孤儿进程。

## How to get to it (user POV)

在 Codex CLI、T3 Code 或兼容 stdio MCP 的客户端中配置 `node dist/cli.js mcp`，并按需指定 `ASIDE_HOME` 与 `ASIDE_CHROMIUM_EXECUTABLE`。无需预先打开 Chrome，即可通过 `aside_begin({ v: 3, mode: 'isolated' })` 显式启动独立无头浏览器任务并按任务句柄管理页面。

## Driving it with verify.mjs

运行 `node .agents/skills/verify-aside/verify.mjs`（或在指定测试浏览器时传入 `ASIDE_CHROMIUM_EXECUTABLE`）。脚本在 `127.0.0.1` 随机空闲端口启动合成页面服务，使用 `/tmp` 下的独立 `ASIDE_HOME` 拉起 MCP 子进程，通过 stdio JSON-RPC 逐项验证工具清单、旧协议拒绝、隔离任务闭环、重定向/SPA、引用防护与进程回收。

## Gotchas

- `browser_snapshot` 返回的 `revision` 仅对单次写入有效，执行写入或导航后必须重新获取快照再执行下一次操作。
- 若环境未安装默认 Playwright 浏览器，应通过 `ASIDE_CHROMIUM_EXECUTABLE` 传入 Chrome for Testing 或兼容 Chromium 可执行文件路径。
