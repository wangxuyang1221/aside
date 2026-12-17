# Aside

Aside 让 Agent 通过一个 stdio MCP 入口使用 Playwright。它能借用你在 Chrome 中主动分享的后台标签页，也能打开独立的无头 Chromium。借用保留原页的登录状态和草稿，隔离页从空白浏览器配置开始。

## Setup

首版面向 macOS 和 Chrome。需要 Node.js 22.13+、pnpm 11 和固定位置的本地检出目录。

```sh
pnpm install --frozen-lockfile
pnpm build
```

两种模式可以分别安装。

- **Isolated** — 执行 `pnpm exec playwright-core install chromium --only-shell`。也可以给 MCP 服务配置 `ASIDE_CHROMIUM_EXECUTABLE`，指向兼容的 Chromium 可执行文件。只用隔离模式时可跳过扩展安装。
- **Attached** — 在仓库根目录执行 `node dist/cli.js setup`。打开 `chrome://extensions`，启用开发者模式，在一个 Chrome 配置中加载本仓库的 `extension/` 目录。固定 Aside 图标。已加载扩展时请重载。

安装命令在用户级 Chrome 的 `NativeMessagingHosts` 目录注册 `dev.aside.bridge`，将启动器和配对密钥写入权限为 0700 的 `~/.aside`。注册只允许该扩展 ID。更换 Node.js 或移动检出目录后重新构建并执行安装命令。只在一个 Chrome 配置中启用扩展。

## Connect an agent

在 T3 Code 或其他 MCP 客户端添加名为 `aside` 的 stdio 服务。下面两条命令分别打印需要填入的命令路径和入口脚本路径。

```sh
node -p 'process.execPath'
node -p 'require("node:path").resolve("dist/cli.js")'
```

将第一行作为可执行文件，第二行和 `mcp` 作为两个独立参数。使用命令行时等价于 `node dist/cli.js mcp`。新建会话后检查是否能列出八个工具。原版 Playwright MCP 作为内部依赖运行，无需额外配置扩展令牌。

## Borrow a tab

1. 打开一张已加载完成的普通 HTTP(S) 页面。点 Aside 图标，看到 **ON** 后切换到其他标签页。再次点图标可取消分享。**N/A** 表示页面暂不支持，**!** 表示需要检查本机注册。
2. 在对话中说“用 Aside 查看我分享的项目页面，读出主标题后归还”。Agent 通过 `aside_find` 按标题搜索，使用短期候选句柄调用 `aside_claim`。窗口和位置可辅助区分同名页面。
3. 未分组的普通页进入本连接的标签组。固定页和原有分组内的页面保持原位。主动切到借入页、取消调试或发生导航会终止借用。归还后需要重新分享。

每次分享对应一个文档和一次借用，仅支持无子框架的页面。Chrome 的调试提示会保留。Playwright 会模拟网页焦点，站点可能感知为正在浏览，解绑后网页报告的焦点也可能滞后。归还会尝试恢复滚动位置和标签布局，**不会撤销编辑、提交、下载等页面操作**。

## Open an isolated page

可以直接说“用 Aside 隔离模式打开指定网址并读取标题”。Agent 调用 `aside_open`，传入 `url` 和 `mode: "isolated"`。每个句柄独享一个临时无头 Chromium，归还时关闭。Chrome 离线时仍能使用。隔离范围为浏览器配置，网页仍可发出网络请求。

## Tool contract

- `browser_snapshot(page)` 返回可访问性快照和 `revision`。将当前快照中的元素引用作为 `target`。
- `browser_click(page, revision, target)` 与 `browser_type(page, revision, target, text)` 使用一次性引用。每次操作后重新取得快照。工具只支持这一组页面操作。
- `aside_release(page)` 归还单页，任务结束时调用 `aside_finish()` 清理本连接持有的所有页。
- `PROFILE_OFFLINE` 表示没有连到扩展。刚分享后遇到 `USER_ACTIVE`，切到其他标签页，再用 `aside_find` 获取新候选即可。`BUSY` 表示已有其他借用。`STALE` 和 `STALE_REF` 分别要求重新查找页面或获取快照。`OUTCOME_UNKNOWN` 表示写入可能已经生效，先人工核对，避免重复执行。

## Trust and cleanup

请只从可信检出目录运行 Aside。能读取本机配对文件的进程属于同一信任范围。所有连到该配置的本机 MCP 会话都可能发现分享页的标题和站点，先借用的会话获得操作权。快照内容会传给调用方。切勿分享含敏感信息的页面。扩展使用 Chrome 的调试、标签、分组和导航权限，浏览器权限本身比一次性分享范围更广。

卸载时先关闭 MCP 服务并移除扩展，再移除 Chrome 用户数据目录下的 `NativeMessagingHosts/dev.aside.bridge.json` 和专用状态目录里的 `native-host`、`pair` 与残留套接字。测试时可用 `setup --user-data-dir <绝对路径>` 指定 Chrome 用户数据目录，并给安装命令和 MCP 服务设置同一独立的 `ASIDE_HOME` 绝对路径。

## Development

开发前按 [Git hooks](.githooks/README.md) 启用本地隐私检查。运行 `pnpm check` 和 `pnpm test`。附着模式的真实浏览器验证需要 Chrome for Testing，详见[验证说明](.agents/skills/verify-aside/SKILL.md)。
