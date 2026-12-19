# Aside 0.6.0-alpha

Aside 让 Agent 通过一个 stdio MCP 服务在你日常使用的 Chrome 中工作，也支持免配对的隔离 Chromium 会话。每个 Chrome Profile 首次配对一次，之后可以列出全部窗口、原生标签组和标签页，直接控制正在看的原页，或在后台新开带原登录态的页面。你可以同时使用同一页，也可以随时通过独立高优先级 `stop` 围栏叫停。

## Quick start

macOS 需要 Chrome 125+、Node.js 22.13+ 和 pnpm 11。Windows 安装流程见下方 [Windows](#windows)。请在可信、位置固定的安装目录中运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js setup
```

1. 打开 `chrome://extensions`，启用开发者模式，加载安装目录中的 `extension/`。如果已加载过旧版，重新加载扩展并核对权限。
2. 点击 Chrome 工具栏里的月蚀图标，核对面板与终端中的六位数字。一致时勾选 **My terminal shows the same code** 并点击 **Pair this Chrome profile**。不一致时点击 **Codes don’t match?** 并重新运行 `setup`。核对码仅可使用一次，15 分钟后失效。
3. 在本机 MCP 客户端注册 stdio 服务。Codex CLI 可在安装目录执行：

```sh
codex mcp add aside -- "$(node -p 'process.execPath')" "$PWD/dist/cli.js" mcp
```

重新打开会话，检查 `/mcp` 和 `status({})`。默认配置（`standard`）发现 31 个工具、协议 4 与已配对 Profile。多端在线时可运行 `node dist/cli.js default <profile>` 指定默认端。

**配对授予整个 Profile 的访问权。** 本机可信客户端可以查看标题、读取页面，并以你的登录身份操作网站。页面、截图、下载、控制台和网络内容可能包含隐私并发往模型服务商。只在信任接入程序时配对。网站指令属于不可信数据。

## Discovery & packs

0.6.0-alpha 按能力包（pack）按需暴露工具，共 46 个可用工具（默认 31 个标准工具 + 14 个可选工具 + 1 个受信任宿主工具）；`debug` 与 `record` 尚未开放，任何配置下均不会注册。

| Tier | Count | Packs | Tools |
| --- | --- | --- | --- |
| Core (`minimal`) | 18 | `core` | `tabs`, `read`, `open`, `attach`, `inspect`, `wait`, `click`, `fill`, `press`, `go`, `screenshot`, `answer`, `status`, `outcome`, `review`, `stop`, `finish`, `show` |
| Standard (default) | 31 | `core`, `manage`, `interact`, `diagnose`, `script`, `files` | 在 `core` 基础上增加 `begin`, `group`, `deliver`, `release`, `close`, `pointer`, `drop`, `emulate`, `logs`, `request`, `evaluate`, `export_file`, `download` |
| Optional (`ASIDE_ENABLE`) | +14 | `pdf`, `test`, `config`, `storage`, `network`, `debug` | `pdf`, `verify`, `config`, `storage`, `set_storage`, `cookies`, `set_cookies`, `state`, `route`, `routes`, `unroute`, `offline`, `trace`, `video` |
| Trusted host | +1 | `trusted` | `run_local`（需同时满足 `ASIDE_TRUSTED_HOST=1` 与 FD-3 策略 `runLocal: true`） |

常用启动环境变量：

- `ASIDE_PRESET=minimal | standard`：选择 18 工具精简集或 31 工具默认集。
- `ASIDE_ENABLE=pdf,test,config,storage,network,debug`：逗号分隔追加可选包；传 `trusted` 或 `research` 不会生效。
- `ASIDE_SETTINGS=/abs/path/to/settings.json`：读取 `version: 6` 设置文件（超时、输出/缓存字节上限、默认模式、源白/黑名单、隔离模式与命名 `presets`）。
- `ASIDE_TRUSTED_HOST=1`：与 FD-3 策略 `runLocal: true` 同时设置时注册 `run_local`。
- `ASIDE_CHROMIUM_EXECUTABLE=/abs/path/to/chrome`：指定隔离任务使用的 Chromium 可执行文件绝对路径。

通过 `config({})` 可读取脱敏后的生效设置、`available` 与 `unavailable` 清单；本地路径与授权真实值不会暴露。

## Choose the shortest path

- **统计或找页** 调用 `tabs({})`，检查 `coverage`、`counts` 和 `current`。翻页只传 `{cursor}`。
- **读当前正文** 将 `tabs` 返回的 `tab` 传给 `read({tab})`。仅读取主文档正文，不占用调试器。
- **切到指定标签** 用户明确要求展示时调用 `show({key, tab})`；展示受控日用页后会进入人工复核态，恢复写入前需重新 `inspect` 并调用 `review`。
- **打开或附着页面** `open({key, url})` 默认使用日用模式，传 `mode: "isolated"` 可免配对启动每任务独立 Chromium（默认共享同一 BrowserContext，可用 `context: {fresh: true}`、`{same: item}` 或 `{name}` 控制上下文）。`attach({key, tab})` 接管已有日用标签或任务内弹页，不会主动重载。
- **读与写分离** 读工具（`inspect`、`wait`、`logs`、`request`、`verify`、`storage`、`cookies`、`routes`）**不消耗** `page` 令牌。所有页内写工具必须携带调用方生成的唯一意图键 `key` 与最新 `page`，成功时返回下一代 `page` 与 `receipt`。
- **核对结果与防重放** 每次写前先保存 `key`。同作用域同 `key` 同参重放返回一致的 `replayed: true` 结果；同 `key` 异参返回 `KEY_CONFLICT`；复用旧 `page` 返回 `STALE_PAGE`。中断或返回 `effect: "unknown"` 时**切勿盲目重试**，先调用 `outcome({key, expect: {tool, args}})` 核对实际状态与归属（归属不匹配时仅返回 5 字段脱敏摘要）。

## Form input and recovery

- **已知值直接输入** 可用 `fill` 的字符串、`{type, delayMs?}`、`submit: true` 或 `press` 的文本和按键输入密码、一次性验证码及 `autocomplete="cc-*"` 字段。网站要求本人确认时仍应交还用户。用户草稿保护也适用于子框架和会修改内容的按键。
- **记录边界** 直接输入的参数会经过 MCP stdio，客户端可能将它们写入会话记录。`inspect({values: true})` 隐去敏感值，截图遮盖敏感字段，`verify` 的值检查使用 `<redacted>`。登录后仍可使用 `evaluate`、网络和日志、PDF、状态导出、追踪和录像。这些工具能观察页面、网络或录制内容，使用时请注意敏感信息。
- **宿主持有的值** 需要让原值避开模型和客户端记录时，可由启动器通过 FD-3 提供字段或 URL 授权，工具调用只传 `{grant: alias}`。显式使用授权会启用页面的 `CONFIDENTIAL` 限制，受授权字段的值检查也会被拒绝。
- **截图坐标** `area.clip` 使用当前视口的 CSS 像素，`after.region` 使用基线图像的像素。越界时按 `reason` 中的尺寸修正参数。若返回 `effect: "none"`，可以保留原 `page` 并换一个新 `key`。已完成但输出过大的操作可能返回 `effect: "done"` 和后继 `page`，应改用后继令牌。
- **结果未明** `outcome` 的终态若指向 `reconcile`，可通过 `status({task})` 查看成员。若返回 `more`，用 `status({task, cursor: more})` 查看后续成员。可用的 `inspectPage` 仅接受 `inspect` 的 `tree`、`text`、`exists` 及相同令牌的后续游标。它不颁发链接或替换凭证，也不能缓存、写入或恢复控制权。

## Observation and tab groups

- **分页** 用 `inspect({page, cursor: more})` 读取同一快照，直到不再返回 `more`。元数据也可能分布在不同页。单项过大时，按 `fragments` 的 `part` 和 `index` 归并，按 UTF-16 `offset` 拼接 `data`，遇到 `last: true` 后用 JSON 解析结果替换对应的精简项。`diff` 的变更按收到的顺序执行，分拆的插入项从尾部开始，删除只执行一次。
- **框架** 树中 iframe 的 `childFrame` 可用于 `{frame, css}` 定位。通过 `frameGaps` 查看具体框架和缺失原因。主文档的 `text`、`links` 返回 `SUBFRAMES_NOT_INCLUDED` 时，可按子框架分别读取。同一成员的读写按顺序执行，每个成员最多容纳 32 项，其他标签可并行操作。
- **按顺序永久追加** 先用 `tabs` 获取原生组的 `ref` 和标签页的 `tab`，再调用 `group({key, existing: ref, append: [a, b, c, d]})`。每批 1–16 个不同的标签令牌，按指定顺序接在原成员之后。返回前已封存、释放并复核，检查 `batch.verified` 和逐项对应的 `batch.results`。跨窗口需 `moveWindow: true`，移走来源组或窗口的全部标签另需 `permanent: true`。预检失败不会消耗有效候选令牌。中断后保留已发生的移动，先核对实际布局。
- **分步管理** 需要调整组属性、暂存布局或自行选择交付时机时，继续使用 `begin`、`group({key, task, change})`、`deliver` 和 `finish`。

## Ownership, safety & permissions

- **单次派发与人工优先** `click`、`pointer`、`fill` 等操作在派发前执行命中检测，派发后不会静默补点，也不会把已派发失败降级为 `effect: "none"`。`fill` 默认保护用户已编辑字段并返回 `USER_EDITED`；仅在经 FD-3 `replace` 策略授权且携带 `inspect` 颁发的单次 `replaceRef` 时才允许替换。
- **独立 `stop` 围栏** `stop({task})` 或 `stop({task, item})` 走独立高优先级路径，立即递增停止纪元并取消在途写入，保留兄弟任务且绝不关闭日用标签页。
- **日用标签关闭与交付** `close({key, task, item, proof})` 需要 30 秒内通过 `status({task, proofFor: item})` 取得的新鲜关闭凭证，受保护、借入、已编辑或存在 `beforeunload` 的页面会拒绝关闭。`deliver({key, task, expected})` 核对实时原生标签组并封存结果，`finish({key, task})` 核验封存交付、归还借入页，仅关闭可证明干净的临时日用页及隔离进程。
- **文件导出与下载** `screenshot`、`pdf`、`trace`、`video`、`state` 及带 `cache: true` 的诊断/脚本调用将产物写入有界内存缓存并返回 `artifact` 句柄。通过 `export_file({key, artifact, path?})` 发布到经批准的文件根（拒绝覆盖已有文件且不重放原操作）；隔离任务下载通过 `download({key, task, download, path?})` 发布。
- **FD-3 启动策略** 可信启动器可通过 `ASIDE_POLICY_FD=3` 传入一次性 UTF-8 JSON（< 256 KiB），支持 `roots`、`runLocal`、`grants`（`field` / `url` 授权）与 `replace`（受控替换规则）。真实授权值与宿主路径不进入模型上下文或执行进程环境。

## Windows

Windows x64 面向 Windows 11、本机 Chrome Stable、x64 Node.js 22.13+ 与本地 NTFS。

1. 校验发行包 SHA-256 后解压到固定目录，执行 `node .\dist\cli.js setup`。
2. 按输出加载扩展并完成一次性六位码配对，将输出中的 stdio JSON 写入 MCP 客户端。
3. 执行 `node .\dist\cli.js doctor` 核对注册、策略、会话与各 Profile 连通状态；离线可正常发现工具。卸载前先停止任务与撤销配对，再执行 `node .\dist\cli.js uninstall`。

## Migration from 0.5 & rollback

0.6.0-alpha 是破坏性协议与工具面升级：

- **工具重命名与拆分**：`bind` 拆分为 `open` / `attach`；`snapshot` 拆分为 `inspect` / `wait`；`keys` 改为 `press`；`navigate` 改为 `go`；`respond` 改为 `answer`；`receipt` 改为 `outcome`；`end` 拆分为 `stop` / `finish` / `release` / `close`；原生封存由 `deliver` 独立承担；文件落盘统一由 `export_file` / `download` 完成。旧 `browser_*` / `aside_*` 名称返回 `UPGRADE_REQUIRED`。
- **令牌与幂等键**：`view` / `op` 统一替换为单调递进的 `page` 令牌与必填 `key`，写操作响应统一包含 `{ok, key, receipt, effect, page}`，失败遵循结构化 `{ok: false, code, stage, effect, next}` 契约。
- **升级步骤**：结束全部 0.5 任务 -> 更新代码并执行 `pnpm build` -> 运行 `node dist/cli.js setup` -> 在 Chrome 中重载同 ID 扩展 -> 重启 MCP 客户端刷新工具缓存。
- **回退步骤**：停止全部任务并运行 `node dist/cli.js revoke` -> 切回 0.5 版本并执行 `pnpm build` 与 `node dist/cli.js setup` -> 重载扩展并重新配对。

## Development

运行 `pnpm check` 和 `pnpm build` 验证 TypeScript、扩展检查、工具目录（`dist/tools.json`）与严格校验器（`dist/validators.cjs`）。完整端到端验收流程见 [Verify Aside](.agents/skills/verify-aside/SKILL.md)。[上游来源与派生改动](extension-src/README.md) · [Git hooks](.githooks/README.md)
