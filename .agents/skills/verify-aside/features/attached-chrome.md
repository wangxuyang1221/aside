# Attached Chrome

## Sub-features

- `node dist/cli.js setup --user-data-dir <临时用户数据目录>` 在临时目录的 `NativeMessagingHosts` 写入仅允许固定扩展来源的宿主清单，并输出一次性配对核对码。未完成配对前，`aside_find({ v: 2 })` 不会暴露该 Profile 的任何标签页。
- 打开扩展的 `popup.html`，核对页面展示的核对码与 `aside setup` 输出一致后点击 `Pair this Chrome profile` 完成一次性配对；之后无需任何逐页分享动作。附着状态下旧式无任务 `aside_open({ url })` 仍返回 `UPGRADE_REQUIRED` 且不在 Chrome 中新建标签。
- `aside_find({ v: 2 })` 返回 `{ rows, windows, groups, counts, coverage, scan, next }`，每行 `TabRow` 包含 `tabId`、`windowId`、`index`、`title`、`url`、`active`、`groupId`、`busy`、`candidate`、`profile`。全量遍历以小页长（`limit: 2`）强制翻页至少 3 页并断言非末页 `next` 非空，涵盖多窗口、同标题同地址重复页、固定页、已分组/折叠页、活动页与受限内部页（如 `chrome://version`），按真实 `tabId` 对账零漏重；实际执行重复游标一致校验、`query` 过滤同时保留未筛选总数。
- 已有登录态（如 Profile Cookie）下，即使已存在多张同站标签页，`aside_begin({})` + `aside_open({ task, op, url })` 也能在后台直接新开结果页并沿用登录态，不干扰前台工作页和已有同站页；通过 `browser_hover`、`browser_follow`、`browser_wait` 经重定向到达个人收藏页后，`aside_finish({ task, op })` 返回 `{ pages: [...] }`，默认 `result` 页留存且未激活、解除 `busy`，`disposition: "temporary"` 页被自动关闭，经 `aside_keep({ task, op, scope: "page", member })` 提升的页转为留存。
- 研究任务 `aside_begin({ name: "Research", color: "green", profile, window })` 支持用 `aside_group({ task, op, action: "add", candidate })` 以纯布局占用编入已有页（无需先附着调试器），用 `aside_claim({ task, op, member })` 按需升级读写，并与并行 `aside_open` 新开的两张调研页归入 Chrome 同一原生 `groupId`；支持 `update` 改名改色、`remove` 移出不关页并归还纯布局占用、重新加入以及固定页 `inPlace` 保护。经 `aside_keep({ task, op, scope: "group", includeBorrowed: true })` 交付后四页保留在组内；未调用 `aside_keep` 的工作组在 `aside_finish` 后归还借入页并让新结果页脱离工作组原窗留存。
- 两条独立 MCP 连接共用同一已配对 Profile 时，第二条连接可在 `aside_find({ v: 2 })` 看到另一连接持有的纯布局页与控制页均为 `busy: true`，尝试 `aside_claim` 或 `aside_group(add)` 均返回 `BUSY`，但可在同一窗口建立自己的原生组；原连接 `aside_release` 与 `aside_finish` 后，借入页保持原文档实例、未保存草稿、主文档滚动位置与原始标签索引，且前台工作页不丢焦点；持有租约的连接被强行终止（`SIGKILL`）后自动释放占用且不破坏文档与草稿。
- 用户让权与活动页边界按 Chrome 独立的 `chrome.windows.get` 与 `chrome.tabs.get` 真值校准（不以产品返回值决定预期）：先仅在测试浏览器内尝试 `chrome.windows.update({ focused: true })`；默认无头模式必须观测到真值 `focused: true` 以严格覆盖聚焦前台活动页场景（只读 `aside_read` 不返回写引用，`aside_claim` 返回 `USER_ACTIVE`，切回工作页后可正常借用与归还）；有头模式下若真值 `focused: true` 仍严格要求 `USER_ACTIVE`，若系统未让独立测试窗口前置（真值 `focused: false` 且 `active: true`），则明确报告失焦活动页并验证允许原地控制、不得激活或改变窗口状态且正常归还。此外还覆盖借用期间用户激活目标页立即失效并阻止后续写入，以及在 `popup.html` 点击 `Stop page` / `Stop task` 立即终止占用、解除 `busy` 且保留页面完整。
- 附着 Chrome（启用 `--site-per-process`）内的同标题重复页、SPA `pushState` 以及经 `browser_follow` 和真实 `browser_click` 点击普通跨文档链接触发的 HTTP 302 重定向均执行跨页引用拦截与旧 `revision` 失效（`STALE_REF`），并在新文档提交后保持任务页绑定；新文档包含真实跨站子 iframe（`127.0.0.1` 嵌套 `localhost`），重拍快照后可分别点击顶层按钮与子 iframe 内唯一按钮，并独立核实子帧状态与回环请求生效。
- 独立测试页经真实点击建立 user activation 并注册 `beforeunload` 拦截后，附着模式下调用 `browser_navigate` 返回 `DIALOG_PENDING` 且不代答浏览器真实离页弹窗；测试端手动 dismiss 后原文档与未保存草稿完整保留，`aside_finish` 亦不关闭或破坏页面，且不干扰前台工作页。
- 附着 Chrome 已登录并在线时，显式 `aside_begin({ mode: "isolated" })` 启动独立无头 Chromium，不在附着 Chrome 新建标签、不继承日用登录 Cookie，且结束时清理独立进程不干扰附着窗口。

## How to get to it (user POV)

先通过 `aside setup` 注册本机 Native Messaging Host 并在 Chrome 加载 Aside 扩展。首次配对时打开扩展面板 `popup.html`，核对安装器与面板显示的同一核对码并点击 `Pair this Chrome profile` 确认一次。之后 Agent 即可经由 18 个 v2 MCP 工具发现全部窗口与标签页、在后台新开登录结果页或组织混合原生组，用户可随时切换标签或通过扩展面板让权终止。

## Driving it with verify.mjs

运行 `ASIDE_CHROMIUM_EXECUTABLE=/path/to/chromium node .agents/skills/verify-aside/verify.mjs --attached`。脚本通过 Playwright `launchPersistentContext` 在 `/tmp` 临时用户目录中启动隔离 Chrome for Testing 并加载 `extension/`，全程不调用扩展私有函数，通过 `popup.html` 完成一次性配对与面板让权操作，同时使用标准 `chrome.windows`、`chrome.tabs`、`chrome.tabGroups` 与页面文档状态进行独立真值断言。

## Gotchas

- 隔离浏览器必须以 `--use-mock-keychain` 和 `--password-store=basic` 启动，避免触发系统钥匙串弹窗或读写本机凭据库。
- 首次配对期间若 Native Messaging Host 仍在启动，`popup.html` 可能短暂显示连接状态；脚本会在超时范围内轮询并在必要时刷新面板，直到核对码与 `Pair this Chrome profile` 按钮就绪。
- 有头模式（`--headed`）下，macOS 可能拒绝让后台启动的独立 Chrome for Testing 窗口抢占系统前台，即使在测试浏览器内调用 `chrome.windows.update({ focused: true })`，窗口真值 `focused` 仍可能为 `false`。`attached-user-yield` 仅依据 Chrome 独立真值分支校验失焦活动页的原地控制与不激活窗口约束，而默认无头 `--attached` / `--all` 强制要求 `focused: true` 以确保前台 `USER_ACTIVE` 路径必被覆盖。
