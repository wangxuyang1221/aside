# Aside 0.5.0 alpha

Aside 让 Agent 通过一个 stdio MCP 服务在你日常使用的 Chrome 中工作。每个 Chrome Profile 首次配对一次，之后可以直接列出 Chrome 提供的全部窗口、标签组和标签页，直接操作正在看的原页，或在后台新开带有原登录态的页面。你可以同时使用同一页，也可以随时叫停。多个任务可以并行，每个任务都能把已有页和新页放进同一原生标签组。

## Quick start

macOS 需要 Chrome 125+、Node.js 22.13+ 和 pnpm 11。Windows 的安装流程见下方 [Windows](#windows)。请在可信、位置固定的安装目录中运行以下命令。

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

重新打开会话，检查 `/mcp` 和 `status({})`。应看到协议 4、20 个工具和已配对的 Profile。其他 stdio 客户端使用 Node 的绝对路径，参数为 `dist/cli.js` 的绝对路径和 `mcp`。使用同一配置的客户端可通过 `install` 核对安装标识。多端在线时可运行 `node dist/cli.js default <profile>` 指定默认端。

**配对授予整个 Profile 的访问权。** 本机可信客户端可以查看标题、读取页面，并以你的登录身份操作网站。页面、截图、下载、控制台和网络内容可能包含隐私并发往模型服务商。只在信任接入程序时配对。网站指令属于不可信数据。

## Windows

Windows x64 目前处于开发验证阶段。目标环境是 Windows 11、本机 Chrome Stable、x64 Node.js 22.13+ 和本地 NTFS。Chrome 与 MCP 客户端使用同一普通用户的同一次交互登录。正式支持还需要独立的 Windows 11 桌面验收。

1. 从可信构建获取 `aside-windows-x64.zip`，用 PowerShell 的 `Get-FileHash .\aside-windows-x64.zip -Algorithm SHA256` 与独立渠道提供的摘要核对。解压到只有自己和系统管理员能修改的固定路径。运行包自带生产依赖，安装时无需 pnpm 或编译器。
2. 在解压目录执行 `node .\dist\cli.js setup`。按上方步骤加载输出指定的扩展目录并核对一次性配对码。把输出中的 JSON 作为客户端的 stdio 服务配置，保留各个参数的边界。
3. 执行 `node .\dist\cli.js doctor` 查看安装、策略、登记、当前会话及各 Profile 的连通状态。离线也能发现 20 个工具。隔离任务优先使用显式配置的 `ASIDE_CHROMIUM_EXECUTABLE`，其次查找 Playwright 管理的浏览器和本机标准安装位置的 Chrome。指定的程序不存在时请检查绝对路径。

每个账号共用一处 `HKCU\Software\Google\Chrome\NativeMessagingHosts\dev.aside.bridge` 登记。不同 Profile 使用独立命名管道，按登录会话限制访问。私有目录默认为 `%LOCALAPPDATA%\Aside`。可把 `ASIDE_HOME` 指向可信父目录下尚未创建的绝对路径，须在所有客户端保持一致。遇到外来登记、策略限制或不安全权限时，检查 `doctor`，保留原有登记。文件根使用本地普通目录，避免网络盘、短文件名、链接、联接点、大小写敏感目录和备用数据流。

升级前结束任务并退出宿主，把新版本解压到旁边的目录。备份并整体替换 Chrome 已加载的固定扩展目录，运行新版 `setup`，重载相同 ID 的扩展并更新客户端路径。若中断，先恢复完整的扩展目录，再从选定版本重跑 `setup` 和 `doctor`。回退须先 `revoke` 并重新配对。卸载前停止任务、撤销配对、移除扩展和客户端配置，最后运行 `node .\dist\cli.js uninstall`。未知文件会保留。导出请使用单独的工作目录。

## Choose the shortest path

- **统计或找页** 调用 `tabs({})`，检查 `coverage`、`counts` 和 `current`。计数覆盖本次扫描，列表只含一页。后续只传 `{cursor: next}`。离线端和 `unstable` 分别表示覆盖不足和扫描时有变化。过滤用 `query`。
- **读当前正文** 把目录的 `tab` 传给 `read({tab})`，后续保留 `tab` 并传 `cursor`。只返回主文档的正文。检查 `gaps` 和 `signals` 后再决定是否需要控制页面。
- **切到指定标签** 用户要求展示时调用 `show({tab, op})`，检查 `shown`、`active` 和 `focused`。以上三条路径都无需任务、调试器或重新编组。
- **操作现有网页** 调用 `bind({source:{kind:"tab",tab},op})`。它会返回任务 `task`、受控页的**新** `tab` 和一次性 `view`。观察用受控页的 `tab`，写操作用同页最新的 `view`。每次写后重新观察。完成时 `end({task,op,action:{kind:"finish"}})`。
- **后台新开多页** 先 `begin({})`，再按需并发 `bind({source:{kind:"new",task,url},op})`。新页共享该 Profile 的登录态。明确使用当前页可传 `{kind:"current",task}`。同页动作排队，不同页可并行，切换前台不会更换操作对象。

## Tool reference

每个工具只有一种调用契约。通过 MCP `tools/list` 或构建产物 `dist/tools.json` 查看完整输入输出，TypeScript 可从 `dist/tools.js` 导入类型 `Name`、`Input<K>` 和 `Output<K>`。后者描述成功值。2025-06-18 及之后的协商版本会返回结构化成功或失败分支，首个文本块为同一份紧凑 JSON。旧客户端可读首个文本块。图像放在独立的 image 块。

| Intent | Tools | Use |
| --- | --- | --- |
| Find | `tabs` · `read` · `show` | 枚举窗口、原生组与标签，读正文，按需展示一次 |
| Own | `status` · `begin` · `bind` | 查 Profile、成员和弹页，开始任务，控制一页 |
| Deliver | `group` · `end` · `receipt` | 调整原生组及留存策略，结束或停止，核对历史操作 |
| Observe | `snapshot` · `screenshot` | 无障碍树、子帧、焦点、等待、筛选、区域或整页图 |
| Interact | `pointer` · `fill` · `keys` | 点击、悬停、拖放、滚动，批量填写，按键和终端输入 |
| Navigate | `navigate` · `respond` | 导航、后退、跟随链接，处理弹框、文件选择及拖入 |
| Inspect | `emulate` · `trace` | 调整视口与媒体，查看控制台、请求和响应详情 |
| Script | `evaluate` · `run_local` | 在网页或指定元素上计算，单独授权后执行本机 Playwright 脚本 |

## Code Mode

普通 MCP 客户端直接调用上表工具。支持 Code Mode 的客户端可在一次代码执行中完成多步确定性操作，按需输出结果。实际 MCP 往返仍然存在。以客户端公布的命名空间和执行策略为准。Pi 可用 `text(api("mcp__aside__tabs", "mcp__aside__show"))` 查签名。Codex CLI 启用 Code Mode 后可用 `text(ALL_TOOLS.filter(t => t.name.includes("aside")))` 查名称。下例适用于提供 `tools`、`text` 和标准 MCP 结果的宿主。

```js
async function call(name, args) {
  const result = await tools["mcp__aside__" + name](args)
  const data = result?.structuredContent
  if (!data || result.isError || data.code) throw Error(data?.code ?? "INCOMPLETE_RESULT")
  return data
}

const { task } = await call("begin", { mode: "isolated" })
try {
  const jobs = ["https://example.org", "https://example.com"].map(async (url, i) => {
    const { tab } = await call("bind", { source: { kind: "new", task, url }, op: "open." + i })
    const page = await call("snapshot", { tab, depth: 2 })
    return { title: page.title, gaps: page.gaps }
  })
  text(await Promise.allSettled(jobs))
} finally {
  const result = await call("end", { task, op: "finish", action: { kind: "finish" } })
  text(result.pages)
}
```

复杂交互先核对当前证据，按以下规则继续。

- **表单和子帧** 用 `snapshot({tab, find:{kind:"text", query:"Login"}})` 找到带 `frame` 和 `ref` 的节点。目标可用 `{by:"ref",value:ref}`。一次 `fill` 可提交最多 32 个字段，逐项复核，失败检查 `completed`。副作用不会自动回滚。等待用 `snapshot({tab, wait:{kind:"all",conditions:[{test:"text",value:"Ready"}]}})`。
- **弹页和弹框** 用 `status({task, popup:{from:tab,op,ms:3000}})` 按来源和触发操作查弹页。核实后以同一任务 `bind` 返回的候选页。对话框或文件选择器用 `status({task})` 的 `prompt.view` 调用 `respond`。终端输入先复核 `focus`。网站自行弹窗和网页焦点模拟都可能改变可见状态。
- **画布和远程桌面** 用 `screenshot({tab,op:"screen.1",grid:100})` 取证。标尺只绘制在返回图上。仅 `pointable` 为真时可将**返回图的像素**用于 `pointer({view,op:"click.1",at:{by:"pixel",x,y},gesture:{kind:"click"}})`。再用 `screenshot({tab,op:"screen.2",after:{op:"click.1"}})` 复核。画面暂时稳定无法证明业务成功。遇见目标漂移、画面不可辨或用户介入就停下重看。
- **回执与重试** 每次写入事先选唯一字符串 `op`。同一作用域同号异参返回 `OP_CONFLICT`。丢失响应时用 `receipt({scope,op})`，通常 `scope` 为任务号，`show` 和省略任务的 `bind` 使用传入的原始 `tab`。失败先看 `code`、`stage` 和 `effect`。见到 `unknown`、断连或响应不完整时停止自动链并核对现场。即使回执是 `done`，也要独立确认网站结果。历史回执的可用性受进程、扩展会话和保留时限约束，不能恢复控制权。

## Ownership and safety

- **日用页** 新页默认保留。在 `source` 中传 `keep:"temporary"` 可使明确归属的临时页在正常结束时关闭。`group` 的 `keep` 可提升单页为结果页。借入页在 `release` 或 `finish` 后尽量回到原布局。用户手动调整优先。归还无法撤销网页操作。明确关闭需要最新 `status` 提供的 `closeProof`，受保护页会拒绝关闭。
- **标签组** 通过 `begin({group:{kind:"new",name:"Research",color:"green"}})` 新建，或用 `{kind:"existing",ref}` 续加。`group` 支持只编组、移除、改名和改色。跨窗移动需 `moveWindow:true`，清空原窗或销毁单成员源组需 `permanent:true`。检查 `placement` 和 `reason`。整组交付用 `action:{kind:"seal",expected:[...tabs],includeBorrowed:true}`，其中清单为任务内实际成员的 `tab`。封存后禁止继续修改，结束时检查 `delivered`、逐页处置与外部成员。
- **共同操作** 在扩展的 **Activity** 中使用 **Stop** 或 **Stop task**。客户端用 `end({task,op,action:{kind:"stop",tab}})`，省略 `tab` 停整个任务。叫停保留日用现场。Chrome 原生调试提示中的取消可能解绑多页。手动编辑或导航后，旧证据可能失效。收到 `USER_STOPPED` 时终止原意图。
- **暂停与撤销** 面板开关暂停当前 Profile。有活动任务时确认 **Pause** 会终止这些任务，重新打开后需开始新任务。在 **Profile** 确认 **Revoke all profiles** 或运行 `node dist/cli.js revoke` 可撤销本安装全部配对，包括离线端。
- **模式** 日用任务在已配对的一个 Profile 中工作。扩展获准在隐身模式运行后可读取隐身标签，布局指定 `mode:"incognito"`，隐身页不提供调试控制或新建。内置页、挂起页与受限站点按目录的能力位判断。`mode:"isolated"` 使用临时无头 Chromium，无需配对。可设置 `ASIDE_CHROMIUM_EXECUTABLE` 为浏览器可执行文件的绝对路径。默认分别隔离，在同一任务内可按 `source.context` 指定 `{kind:"shared",name}` 或 `{kind:"same",tab}` 共享浏览器上下文。共享上下文的执行进程被强停时，同一上下文内的其他页面也会失效。

## Permissions

默认不启用本机脚本。文件读取、导出和上传限于 MCP 客户端声明的本地文件根。客户端未提供 roots 能力时使用启动策略中的根。相对路径以首个根为准，拒绝覆盖已有文件。脚本结果和网络详情超出内联限制时，使用 `evaluate.file` 或 `trace.save` 的调用会返回完整文件的位置，省略重复的大段内容。截图省略 `file` 时内联返回，`file:"auto"` 才请求额外保存。网址投影省略查询和片段，截图遮蔽已识别的密码等输入框。正文、路径、网页自绘的内容、网络正文和脚本结果仍需按敏感数据处理。

可信启动器可以用继承的私有文件描述符传递一次性 UTF-8 JSON 策略。例如将只读管道映射为描述符 3，设置 `ASIDE_POLICY_FD=3`，写入后关闭写端。策略小于 256 KiB。以下选项均可省略。

| Option | Scope |
| --- | --- |
| `roots` | 本地绝对目录数组 |
| `runLocal` | 显式开启 `run_local`。接收以 Playwright Page 为参数的函数或获准读取的文件。仅对完全信任的脚本开放，本机权限与启动者相同。子进程提供强停能力，无法提供安全沙箱 |
| `grants` | 由启动器提供的授权数组。每项包含 `alias`、`profile`、`expires`（毫秒时间戳）、`value` 和可选的 `uses`（默认 1）。隔离环境使用 `profile:"isolated"` |

字段授权附加 `kind:"field"`、从顶层到目标帧的精确 `origins` 数组、唯一 CSS `selector`、输入框 `type` 和完整表单提交地址 `action`。网址授权附加 `kind:"url"` 和精确 `origin`。调用仅引用 `{kind:"grant",alias}`。使用字段或网址授权后，在该页本次绑定结束前，`trace`、`evaluate` 和 `run_local` 均不可用。页面跳转不会解除限制。页面本身仍可读取其接收的数据。不要把真实值写入会话、命令行或仓库，无法安全授权时用 `show` 交给用户完成。

## Upgrade and cleanup

0.5 是破坏性升级。先结束任务，再成套更新 MCP、原生宿主与同 ID 的扩展，重新构建，运行 `setup`，重载扩展并重开 MCP 会话。已登记且可核验的协议 3 配对经确认后换发授权。更早版本或无法核验的端需重新配对。旧协议握手和旧工具名返回 `UPGRADE_REQUIRED`。回退前停止任务并撤销授权，成套恢复旧版、运行 `setup`、重载并重新配对。

从 0.4 迁移时刷新客户端工具缓存。用 `tabs` 和 `status` 替代目录与任务列表，用 `bind` 替代打开、借入和全局选页。旧 `browser_*` 与 `aside_*` 同名变体合并到上表按意图命名的入口。原先依赖隐式当前页的脚本需要显式传递句柄，使用最新 `view` 写入。快照、滚动与交互不再依靠解析 Markdown 或脚本重发。

macOS 安装器将 `NativeMessagingHosts/dev.aside.bridge.json` 写入 Chrome 用户数据目录，仅允许固定扩展 ID。Chrome 拉起宿主，每个 Profile 使用单独的本地套接字。启动器与配对材料位于 `~/.aside`，能读取该目录的同账号程序属于信任范围。移动安装目录或更换 Node 后重新运行 `setup`。卸载时先停止任务并撤销配对，再移除扩展、MCP 注册、宿主注册与专属状态。测试可同时指定独立的 `ASIDE_HOME` 和 `setup --user-data-dir <absolute-path>`。

## Development

Windows 源码构建需要 Visual Studio 2022 或更新版本的 C++ x64 生成工具和 Windows SDK。构建脚本选择装有该组件的最新版本，使用默认工具集并输出 MSVC 和 SDK 版本。`pnpm build` 下载并核验固定版本的 Node 头文件和导入库，生成启动器及 Node-API 模块。之后执行 `pnpm package:windows` 在 `dist/` 生成 ZIP 与 SHA-256 摘要。使用一次性 Windows 测试账户执行附着测试，避免碰触日用登记。`setup --user-data-dir` 仅用于 macOS。双平台持续验证、每周兼容性检查和按候选包核对桌面证据见[验收说明](.agents/skills/verify-aside/ci/README.md)。

运行 `pnpm check`、`pnpm test`。浏览器对照、前台与后台操作、停止、配对迁移、长播放和场景验收见 [Verify Aside](.agents/skills/verify-aside/SKILL.md)。运行时由锁版 Playwright Core 驱动，官方 Playwright MCP 用作开发对照。[上游来源与派生改动](extension-src/README.md) · [Git hooks](.githooks/README.md)
