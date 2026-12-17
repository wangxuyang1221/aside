# Attached Chrome Sharing

## Sub-features

- `node dist/cli.js setup --user-data-dir <临时用户数据目录>` 在该目录的 `NativeMessagingHosts` 下写入原生消息宿主清单，且全程只使用 `/tmp` 下的临时 `ASIDE_HOME` 与临时 Chrome 配置。
- 未经用户在扩展中授权的标签页对 `aside_find` 完全不可见；在目标页触发扩展图标流程 `toggleShare(tab)` 后方可被发现，再次触发即撤销授权并从候选列表消失，已签发的旧 `candidate` 随即失效。
- 用户在前台标签页触发 `toggleShare(tab)` 分享后尚未切走时，`aside_find` 将其报告为 `active: true`、`busy: false`，此时调用 `aside_claim` 返回 `USER_ACTIVE` 且不消耗本次分享；用户切回工作页后无须再次点击图标，`aside_find` 仍可见该页且 `active: false`、`busy: false`，随后可用新 `candidate` 成功借用、操作并归还。
- 后台存在两张完全同标题、同 URL 的已授权标签页时，`aside_find` 返回带独立 `candidate` 与精确 `index`、`windowId`、`busy`、`active` 字段的候选；分别借用后，对其中一页执行 `browser_type` 与 `browser_click` 只影响目标页，另一张同名页保持未触碰状态。
- 借用同名页期间，跨页混用 `revision`/`target` 或复用写入前的旧 `revision` 均返回 `isError: true` 且不会对任一页产生点击或输入副作用。
- 借用并操作后台页后调用 `aside_release`，原页面保留同一文档实例（无重载）、未提交或已编辑的表单草稿、主文档滚动位置以及窗口内的原始标签索引；前台工作页全程保持活动状态，不被抢占。
- 借用期间若用户主动切回该标签页（用户接管），或在扩展中再次触发 `toggleShare(tab)`（主动撤销），原借用立即失效，后续读写请求返回 `isError: true` 且不触发页面动作，原标签文档保持完整。
- 持有借用的 MCP 进程被强行终止（失联）后，扩展与宿主自动撤销该会话租约，恢复标签位置并解除占用，文档与草稿不受破坏，新会话可重新正常发现或再次授权借用。
- 在附着 Chrome 运行期间调用 `aside_open({ url, mode: 'isolated' })` 启动独立无头 Chromium，不会在附着 Chrome 中新建标签页，释放隔离页也不会影响附着 Chrome 的现有标签页。

## How to get to it (user POV)

先通过 `aside setup` 注册本机 Native Messaging Host 并在 Chrome 加载 Aside 扩展。用户切换到希望交给 Agent 的页面，点击扩展图标授权后切回自己的工作标签页；Agent 经由 `aside_find`、`aside_claim`、`browser_snapshot`、`browser_click`、`browser_type` 在后台完成操作，最后通过 `aside_release` 或 `aside_finish` 归还。用户随时可以切回页面接管或再次点击扩展图标撤销。

## Driving it with verify.mjs

运行 `ASIDE_CHROMIUM_EXECUTABLE=/path/to/chromium node .agents/skills/verify-aside/verify.mjs --attached`。脚本通过 Playwright `launchPersistentContext` 在临时用户目录中启动隔离 Chromium 并加载仓库下的 `extension/`，用 `serviceWorker.evaluate` 调用扩展 service worker 顶层函数 `toggleShare(tab)` 模拟点击扩展图标，同时直接读取浏览器端文档标记、草稿值、滚动位置和 `chrome.tabs` 布局进行独立断言。

## Gotchas

- 隔离浏览器必须以 `--use-mock-keychain` 和 `--password-store=basic` 启动，避免触发系统钥匙串弹窗或读写本机凭据库。
- 浏览器启动后，扩展建立 Native Messaging 通道与宿主绑定本地套接字是异步完成的；脚本会轮询 `aside_find` 等待通道就绪，而不是写死固定等待时间。
- 模拟用户授权时，脚本先激活目标标签页再调用 `toggleShare(tab)`；需要验证前台拒绝时先保持该页活动并调用 `aside_claim` 确认返回 `USER_ACTIVE`，再切回前台工作页继续后台借用。
