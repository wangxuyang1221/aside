# Aside

Aside 让 Agent 通过一个 stdio MCP 服务在你日常使用的 Chrome 中工作。每个 Chrome Profile 首次配对一次，之后可以直接列出 Chrome 提供的全部窗口、标签组和标签页，借用已有页，或在后台新开带有原登录态的页面。多个任务可以并行，每个任务都能把已有页和新页放进同一原生标签组。

## Quick start

需要 macOS、Chrome 125+、Node.js 22.13+ 和 pnpm 11。请在可信、位置固定的安装目录中运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js setup
```

1. 打开 `chrome://extensions`，启用开发者模式，加载安装目录中的 `extension/`。如果已经加载过，重新加载扩展并检查新增权限。
2. 打开 Aside 扩展面板，核对面板与终端中的六位数字。确认相同后点击 **Pair this Chrome profile**。核对码仅可使用一次，15 分钟后失效。每接入一个新 Profile，重新运行 `setup` 并核对一次。
3. 在需要使用 Aside 的本机 MCP 客户端注册服务。Codex CLI 可在安装目录运行以下命令。

```sh
codex mcp add aside -- "$(node -p 'process.execPath')" "$PWD/dist/cli.js" mcp
```

重新打开会话，检查 `/mcp` 和 `aside_status`。应能看到协议 2、18 个工具和已配对的 Profile。T3 Code 使用同一个 Codex 用户配置时，先检查其新会话能否看到同一安装标识，避免重复注册。其他 stdio 客户端使用 Node 可执行文件的绝对路径，两个参数分别是 `dist/cli.js` 的绝对路径和 `mcp`。Playwright MCP 作为内部依赖运行。

**配对授予整个 Profile 的访问权。** 本机可信客户端可以看到标题和网址，按需读取网页，并以你的登录身份操作网站。标题、网址中的查询参数和网页内容可能包含隐私，并可能发送给 Agent 服务商。只在信任本机程序和接入客户端时配对。网站内容应视为不可信数据。

## Try it

- “在我的 Chrome 后台新开网站，进入我的收藏，确认到达后把结果页留下。” 即使已经有多张同站标签页，Agent 也可以直接新开。登录墙、验证页和空收藏需要分别核实。
- “把已有的 Issue、文档和两张新查到的资料页放进绿色 Research 组，完成后保留整组。” 一个窗口内可混合编组。跨窗口时各自在原窗口建组。
- “读一下我正在看的页面，给我总结。” 前台页可以按需读取正文。要移动或操作它，等用户自然切换到别处后再借用。
- “用隔离模式打开这个网址。” 仅显式要求隔离时启动独立无头 Chromium。每个页面使用全新的临时配置，归还时关闭。可提前运行 `pnpm exec playwright-core install chromium --only-shell`，或为 MCP 设置 `ASIDE_CHROMIUM_EXECUTABLE`。只用隔离模式时可省略 Chrome 配对。

## Task lifecycle

日用任务默认使用普通窗口和指定的 Profile。未指定时使用保存的默认值或唯一配对项。多端时可点面板的 **Make default**，也可运行 `node dist/cli.js default <profile>`。目标离线、需要选择 Profile 或没有普通窗口时会给出错误，调用方应告知用户。最小化窗口中建页可能导致窗口还原，Aside 优先选择可用的非最小化窗口，指定的目标窗已最小化时返回 `WINDOW_MINIMIZED`。

| Step | Tools | Behavior |
| --- | --- | --- |
| Discover | `aside_status` · `aside_find` · `aside_read` | `aside_find({v:2})` 合并所有已配对在线端。依次将 `next` 作为 `cursor` 传入，直至为空。检查 `coverage`、`counts` 和 `unstable`。用 `candidate` 读取主文档正文，长文可翻页。 |
| Start | `aside_begin` | 默认 `mode:"attached"`。指定 `name` 和可选的 `color` 启用任务组，按需传 `profile` 和 `window`。每个任务只绑定一个 Profile 和分区。 |
| Add pages | `aside_open` · `aside_group` · `aside_claim` | 带 `task` 和 `url` 即可新开。已有页用 `candidate` 借入或仅编组。纯编组用 `action:"add"` 取得 `member`，要操作时再用它借入。同一页只能由一个任务占用。组支持 `remove` 和 `update`。 |
| Observe | `browser_snapshot` · `browser_wait` | 给定 `page` 获取结构化树、`revision`、位置和内容缺口。等待条件 `expect` 可组合 `host`、`path`、`url`、`text` 和 `role`。 |
| Interact | `browser_click` · `browser_type` · `browser_hover` · `browser_follow` · `browser_navigate` | 使用该页最新 `revision` 和树中实际节点的 `ref` 作为 `target`。输入另传 `text`。普通链接可指定 `where:"current"` 或 `"new"`。主动导航只需目标 `url`、页句柄、版本和操作号。每次写入后重新观察。 |
| Deliver | `aside_keep` · `aside_release` · `aside_finish` | 归还一个 `member` 或结束指定 `task`。检查回执中逐页处置，再从目录核对实际留存的页面和组。 |
| Recover | `aside_receipt` | 按 `task` 和 `op` 核对操作状态。回执用于核对派发情况，网站中的最终结果需要另行确认。 |

每个任务内改变页面或布局的调用均须提供唯一字符串 `op`。例如以下伪代码在同一窗口编组已有页和新页。实际调用应逐步检查返回值，处理失败时也要结束任务。

```js
const { task } = await aside_begin({ name: 'Research', color: 'green', profile, window })
try {
  await aside_group({ task, op: 'issue', action: 'add', candidate: issue.candidate })
  await aside_group({ task, op: 'docs', action: 'add', candidate: docs.candidate })
  await aside_open({ task, op: 'first', url: firstUrl })
  await aside_open({ task, op: 'second', url: secondUrl })
  const { members } = await aside_status({ task })
  if (members.length === 4 && members.every(m => m.placement === 'grouped' && m.groupId === members[0].groupId))
    await aside_keep({ task, op: 'deliver', scope: 'group', includeBorrowed: true })
} finally {
  await aside_finish({ task, op: 'finish' })
}
```

## Ownership and safety

- **结果页** 默认保留。仅供临时检索的日用页在创建时传 `disposition:"temporary"`，正常结束且仍有明确归属时才会关闭。可用 `aside_keep({task,op,scope:"page",member})` 提升为结果页。整组交付会保留组内新页，显式传 `includeBorrowed:true` 才会保留借入页的新布局。交付后仅可核验和归还。
- **借入页** 始终保留。正常结束时按原组和相邻页尽量归位，文档未更换时尝试恢复主滚动位置。固定、分屏、折叠组和原组唯一成员等可能保持原位，检查 `placement` 与 `reason`。归还无法撤销实际编辑、跳转、提交或下载。
- **用户接管** 时让权。激活工作页、将它拖出工作组或取消调试可停止控制。面板可用 **Stop page**、**Stop task**、**Pause this profile** 或 **Revoke all profiles**。异常失联时优先保留现场，可能留下临时页或工作组。也可运行 `node dist/cli.js revoke` 使本安装的所有配对失效，离线端重新接入时需重新配对。
- **浏览器限制** 会反映在目录中。占用、休眠、受限和内部页仍列出可得信息。Chrome 未提供的窗口或未配对的 Profile 无法统计。允许扩展在隐身模式运行后才能看到隐身页，可按需读取，布局需指定 `sessionKind:"incognito"`，不提供隐身页调试控制或新建。跨源框架可能出现读取缺口。Chrome 的调试提示、站点验证及权限限制仍然生效。
- **焦点与弹窗** 需要分别核实。Aside 在后台创建和操作页面。Playwright 的网页焦点模拟可能触发已读等副作用。优先用 `browser_follow` 跟随普通链接。网站脚本可能自行激活弹出页，收到 `FOCUS_RISK` 后请停止操作，核对返回的标签编号和目录。网站新开的页需单独借用。遇 `DIALOG_PENDING` 时等待用户处理，避免丢失草稿。
- **错误处理** 遇 `USER_ACTIVE` 或 `BUSY` 等待让权。遇 `STALE` 重新发现，遇 `STALE_REF` 重新取快照。每个操作号仅用于同一请求，参数冲突返回 `OP_CONFLICT`。出现 `OUTCOME_UNKNOWN` 时先核对现场，切勿重放。

## Upgrade and cleanup

从 0.1 升级时，先结束任务，再同时更新 MCP、原生宿主和 Chrome 扩展。重新构建、运行 `setup`、重载扩展并核对配对码。既有 MCP 配置若指向同一固定路径，重开会话即可。旧式发现、无任务的打开和结束调用会返回 `UPGRADE_REQUIRED`。

安装器写入 Chrome 用户数据目录的 `NativeMessagingHosts/dev.aside.bridge.json`，仅允许固定扩展 ID。原生宿主由 Chrome 拉起，通过每个 Profile 独立的本地套接字通信。启动器和配对文件位于私有目录 `~/.aside`。能读取本机配对文件的同账号程序属于信任范围。更换 Node 或移动安装目录后重新运行 `setup`。正常归还会移除 Playwright 的临时日志，异常终止的遗留日志在后续启动时按进程记录回收。

卸载时先结束任务、撤销配对并移除扩展和 MCP 注册，再移除宿主注册文件及专属状态文件。测试可以同时设置独立的 `ASIDE_HOME` 和 `setup --user-data-dir <absolute-path>`，避免覆盖日常配置。

## Development

按 [Git hooks](.githooks/README.md) 启用本地隐私检查。运行 `pnpm check` 和 `pnpm test`。附着、隔离、强停回收与有头浏览器验证见 [Verify Aside](.agents/skills/verify-aside/SKILL.md)。
