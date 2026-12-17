# Aside

Aside 让 Agent 通过一个 stdio MCP 服务在你日常使用的 Chrome 中工作。每个 Chrome Profile 首次配对一次，之后可以直接列出 Chrome 提供的全部窗口、标签组和标签页，直接操作正在看的原页，或在后台新开带有原登录态的页面。你可以同时使用同一页，也可以随时叫停。多个任务可以并行，每个任务都能把已有页和新页放进同一原生标签组。

## Quick start

需要 macOS、Chrome 125+、Node.js 22.13+ 和 pnpm 11。请在可信、位置固定的安装目录中运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js setup
```

1. 打开 `chrome://extensions`，启用开发者模式，加载安装目录中的 `extension/`。如果已经加载过，重新加载扩展并检查新增权限。
2. 点击 Chrome 工具栏里的月蚀图标，核对面板与终端中的六位数字。数字一致时，勾选 **My terminal shows the same code** 并点击 **Pair this Chrome profile**。数字不一致时，点击 **Codes don’t match?** 并重新运行 `setup`。核对码仅可使用一次，15 分钟后失效。每接入一个新 Profile，重新运行 `setup` 并核对一次。
3. 在需要使用 Aside 的本机 MCP 客户端注册服务。Codex CLI 可在安装目录运行以下命令。

```sh
codex mcp add aside -- "$(node -p 'process.execPath')" "$PWD/dist/cli.js" mcp
```

重新打开会话，检查 `/mcp` 和 `aside_status`。应能看到协议 3、41 个工具和已配对的 Profile。T3 Code 使用同一个 Codex 用户配置时，先检查其新会话能否看到同一安装标识，避免重复注册。其他 stdio 客户端使用 Node 可执行文件的绝对路径，两个参数分别是 `dist/cli.js` 的绝对路径和 `mcp`。Playwright MCP 作为内部依赖运行。

**配对授予整个 Profile 的访问权。** 本机可信客户端可以看到标题和网址，按需读取网页，并以你的登录身份操作网站。标题、网址中的查询参数和网页内容可能包含隐私，并可能发送给 Agent 服务商。只在信任本机程序和接入客户端时配对。网站内容应视为不可信数据。

## Try it

- “在我的 Chrome 后台新开网站，进入我的收藏，确认到达后把结果页留下。” 即使已经有多张同站标签页，Agent 也可以直接新开。登录墙、验证页和空收藏需要分别核实。
- “把已有的 Issue、文档和两张新查到的资料页放进绿色 Research 组，完成后保留整组。” 可把当前活动页直接放进已有的 Chrome 原生组，保留原标签、文档、组 ID 和已有成员。后续任务可向同一组续加。
- “在我开着的 B 站收藏页里找最近收藏的第一项，打开给我看。” Agent 借用原页，核对第一项的标题和真实链接，打开视频并展示一次。你可以同时输入、滚动、切走再切回。
- “用隔离模式打开这个网址。” 仅显式要求隔离时启动独立无头 Chromium。通过 `aside_open` 创建的隔离页各自使用临时配置，归还时关闭。可提前运行 `pnpm exec playwright-core install chromium --only-shell`，或为 MCP 设置 `ASIDE_CHROMIUM_EXECUTABLE`。只用隔离模式时可省略 Chrome 配对。

## Playwright tools

Aside 0.4 在同一个 MCP 服务中提供 `playwright_browser` 的 25 个标准工具。直接调用 `browser_snapshot({})`，就能在已配对 Profile 当前普通窗口的活动标签上开始。Chrome 在后台时使用上次聚焦的普通窗口。选定的原页会持续接收操作，直到你切换自动化目标或结束任务。

```js
await browser_snapshot({})
await browser_click({ target: 'button[type=submit]' })
await browser_take_screenshot({ filename: 'result.png' })
await browser_close({})
```

标准调用接受 Playwright 的原生引用、选择器及可选参数，返回原生文本、图片和文件链接。可以用 `browser_handle_dialog` 处理提示框，用 `browser_file_upload` 回应文件选择器，通过 `browser_network_requests` 的编号读取请求详情。文件路径按客户端工作区解析，自动命名的产物由 Playwright 管理，结束任务后可以继续打开。

在日用 Chrome 中，普通视口和屏内元素截图先读取当前视口，再在扩展内裁切和缩放，避免截图时网页短暂缩小。默认的 `scale: "css"` 按 CSS 像素输出，`scale: "device"` 保留设备像素。Playwright 仍会把离屏目标滚入视口。超长整页、`browser_resize` 启用的设备模拟、透明背景和无法可靠裁切的请求保留原生截图行为，仍可能闪烁。

已通过 `aside_claim` 或 `aside_open` 取得页面时，调用 `aside_select({task,page})` 即可在该页使用标准工具。切换自动化目标不会把日用 Chrome 拉到前台。带 `page` 的 v3 快照仍返回 JSON，写操作仍使用 `revision`、`target` 和 `op`。标准写操作后请重新获取 v3 快照。

`browser_tabs` 展示当前任务的页面。网站打开的普通弹出页可以从列表选中，随后继续操作其原始文档。新建日用标签会继承登录态。使用 `isolatedContext` 指定名称可创建临时隔离上下文，同名标签共享 Cookie 和本地存储。显式关闭自建页会移除该标签。要关闭借入的原页，先列出标签，再用该次列表的 `index` 指定它。固定、已移交或有待处理对话框的日用页受保护。`browser_close` 结束当前任务，归还借入原页，保留日用结果并回收隔离浏览器。

`browser_run_code_unsafe` 在本机执行调用方提供的 Playwright 代码，拥有本机代码执行权限。仅将此 stdio 服务交给受信任的本机客户端。日用页脚本使用当前页的连接，管理其他标签请使用 `browser_tabs`。每张受控日用页使用独立执行器，父进程和扩展负责执行叫停。

## Task lifecycle

日用任务默认使用普通窗口和指定的 Profile。未指定时使用保存的默认值或唯一配对项。多端时可在扩展面板的 **Profile** 页点击 **Make default**，也可运行 `node dist/cli.js default <profile>`。目标离线、需要选择 Profile 或没有普通窗口时会给出错误，调用方应告知用户。最小化窗口中建页可能导致窗口还原，Aside 优先选择可用的非最小化窗口，指定的目标窗已最小化时返回 `WINDOW_MINIMIZED`。

| Step | Tools | Behavior |
| --- | --- | --- |
| Discover | `aside_status` · `aside_find` · `aside_read` | `aside_find({v:3})` 合并所有已配对在线端。依次将 `next` 作为 `cursor` 传入，直至为空。检查 `coverage`、`counts` 和 `unstable`。用 `candidate` 读取主文档正文，长文可翻页。 |
| Start | `aside_begin` | 传 `v:3`，默认 `mode:"attached"`。传目录返回的 `groupRef` 续加已有组，或传 `name` 和可选的 `color` 创建新组。按需传 `profile` 和 `window`。每个任务只绑定一个 Profile 和分区。 |
| Add pages | `aside_open` · `aside_group` · `aside_claim` | 带 `task` 和 `url` 即可新开。已有页用 `candidate` 借入或仅编组。纯编组用 `action:"add"` 取得 `member`，要操作时再用它借入。同一页只能由一个任务占用。组支持 `remove` 和 `update`。 |
| Present / Stop | `aside_show` · `aside_stop` | `aside_show({task,op,member})` 展示指定标签一次。`aside_stop({task,op,member})` 明确叫停一页，省略 `member` 则停止整个任务。 |
| Observe | `browser_snapshot` · `browser_wait` | 给定 `page` 获取结构化树、`revision`、位置和内容缺口。等待条件 `expect` 可组合 `host`、`path`、`url`、`text` 和 `role`。 |
| Interact | `browser_click` · `browser_type` · `browser_hover` · `browser_select_option` · `browser_follow` · `browser_navigate` | 使用该页最新 `revision` 和树中实际节点的 `ref` 作为 `target`。输入另传 `text`。普通链接可指定 `where:"current"` 或 `"new"`。主动导航只需目标 `url`、页句柄、版本和操作号。每次写入后重新观察。 |
| Deliver | `aside_keep` · `aside_release` · `aside_finish` | 归还一个 `member` 或结束指定 `task`。检查回执中逐页处置，再从目录核对实际留存的页面和组。封存后、结束前仍可用 `aside_show` 展示结果。 |
| Recover | `aside_receipt` | 按 `task` 和 `op` 核对操作状态。回执用于核对派发情况，网站中的最终结果需要另行确认。 |

每个任务内改变页面或布局的调用均须提供唯一字符串 `op`。例如以下伪代码在同一窗口编组已有页和新页。实际调用应逐步检查返回值，处理失败时也要结束任务。

```js
const { task } = await aside_begin({ v: 3, name: 'Research', color: 'green', profile, window })
try {
  await aside_group({ task, op: 'issue', action: 'add', candidate: issue.candidate })
  await aside_group({ task, op: 'docs', action: 'add', candidate: docs.candidate })
  await aside_open({ task, op: 'first', url: firstUrl })
  await aside_open({ task, op: 'second', url: secondUrl })
  const { members } = await aside_status({ task })
  if (members.length === 4 && members.every(m => m.placement === 'grouped' && m.groupId === members[0].groupId))
    await aside_keep({ task, op: 'deliver', scope: 'group', includeBorrowed: true, expected: members.map(m => m.member) })
} finally {
  await aside_finish({ task, op: 'finish' })
}
```

## Ownership and safety

- **结果页** 默认保留。仅供临时检索的日用页在创建时传 `disposition:"temporary"`，正常结束且仍有明确归属时才会关闭。可用 `aside_keep({task,op,scope:"page",member})` 提升为结果页。整组交付传 `expected` 成员清单，显式传 `includeBorrowed:true` 会留下借入页的新布局。`aside_finish` 回读交付结果和无关组员。已有组的名称、颜色以及无关成员均保留。
- **借入页** 在任务结束或归还时保留，并按原组和相邻页尽量归位，用户手动调整后的布局和已观看页的滚动位置优先保留。默认按原窗编组，显式跨窗添加使用 `moveWindow:true`。销毁单成员源组或清空源窗须明确传 `permanent:true`。固定、分屏、折叠组等布局可能保持原位，检查 `placement` 与 `reason`。归还无法撤销实际编辑、跳转、提交或下载。
- **共同操作与叫停。** 看页面、点击、输入、拖动标签、切窗口或长时间观看都可继续。在扩展面板的 **Activity** 页点击标签旁的 **Stop** 可停止单页，点击 **Stop task** 可结束整个任务。Chrome 原生调试提示里的“取消”可能同时解绑该扩展正在控制的多张页。已经派发的操作按回执核实。异常失联时优先保留现场，可能留下临时页或工作组。
- **暂停与撤销。** 关闭面板右上角的开关可暂停当前 Profile。若有任务正在运行，点击 **Pause** 确认后这些任务会结束，重新打开开关只允许启动新任务。在 **Profile** 页选择 **Revoke all profiles**、勾选并确认，或运行 `node dist/cli.js revoke`，会使本安装的所有配对失效，离线端重新接入时也需重新配对。
- **浏览器限制** 会反映在目录中。占用、休眠、受限和内部页仍列出可得信息。Chrome 未提供的窗口或未配对的 Profile 无法统计。允许扩展在隐身模式运行后才能看到隐身页，可按需读取，布局需指定 `sessionKind:"incognito"`，不提供隐身页调试控制或新建。跨源框架可能出现读取缺口。Chrome 的调试提示、站点验证及权限限制仍然生效。
- **焦点与弹窗** 需要分别核实。现有页在原位操作，新开的结果页默认在后台。需要展示时调用 `aside_show`。Playwright 的网页焦点模拟可能触发已读等副作用。`browser_click` 采用官方 Playwright 点击语义。点击或跟随快照中的链接时会复核其身份、顺序和地址。网站脚本可能自行激活弹出页，请核对返回的标签编号和目录。v3 调用可通过目录单独借入弹出页。v3 返回 `DIALOG_PENDING` 时保留原页，等待用户处理。标准调用触发的提示框可用 `browser_handle_dialog` 回应。
- **错误处理** `BUSY` 表示另一任务持有该页，`USER_STOPPED` 表示明确叫停。`TARGET_CLOSED` 表示页已关闭。遇 `STALE_CANDIDATE` 或 `STALE_GROUP` 重新发现，遇 `STALE_REF` 重新取快照。每个操作号仅用于同一请求，参数冲突返回 `OP_CONFLICT`。出现 `OUTCOME_UNKNOWN` 时先核对现场，切勿重放。

## Upgrade and cleanup

从 0.3 升级时，同步更新 MCP、原生宿主和扩展，运行 `setup`、重载扩展并重开 MCP 会话。现有 v3 配对仍可使用。

从 0.2 升级，先结束任务，同时更新 MCP、原生宿主和同一 ID 的 Chrome 扩展。重新构建，运行 `setup` 后重载扩展，再重开 MCP 会话。已登记且授权可核实的 0.2 Profile 会自动换发 v3 授权，其余 Profile 在面板重新配对一次。`aside_find` 和 `aside_begin` 需要 `v:3`。要回退，先停止任务并撤销授权，成套恢复 0.2、运行 `setup`、重载扩展并重新配对。

安装器写入 Chrome 用户数据目录的 `NativeMessagingHosts/dev.aside.bridge.json`，仅允许固定扩展 ID。原生宿主由 Chrome 拉起，通过每个 Profile 独立的本地套接字通信。启动器和配对文件位于私有目录 `~/.aside`。能读取本机配对文件的同账号程序属于信任范围。更换 Node 或移动安装目录后重新运行 `setup`。正常归还会移除 Playwright 的临时日志，异常终止的遗留日志在后续启动时按进程记录回收。

卸载时先结束任务、撤销配对并移除扩展和 MCP 注册，再移除宿主注册文件及专属状态文件。测试可以同时设置独立的 `ASIDE_HOME` 和 `setup --user-data-dir <absolute-path>`，避免覆盖日常配置。

## Development

网页执行使用锁版的官方 Playwright MCP 与从官方源码派生的扩展会话。Native Messaging 负责配对和传输，网页动作由 Playwright 执行。[上游来源与派生改动](extension-src/README.md)

按 [Git hooks](.githooks/README.md) 启用本地隐私检查。运行 `pnpm check` 和 `pnpm test`。附着、隔离、强停回收与有头浏览器验证见 [Verify Aside](.agents/skills/verify-aside/SKILL.md)。
