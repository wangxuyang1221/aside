# Playwright compatibility

## Reference

[工具契约](../contracts.json) 取自两次真实 stdio `tools/list`。基线为 `@playwright/mcp@0.0.86`（Playwright `1.66.0-alpha-2026-11-18`）和 Aside 0.3.0。文件以工具名索引 `inputSchema`，去掉 `description` 与 `$schema`。更新基线时分别从两个已知版本重新采集，审查差异后再替换，避免把待测版本的返回值当成期望。

`parity-catalog` 检查 25 个 Playwright 工具与 21 个 v3 工具的并集。两者重合 6 个，另有 `aside_select`，应得到 41 个不同名称。检查参数、嵌套字段、类型、枚举和默认值；新增必填字段会破坏原调用。发现工具期间不得启动浏览器。

## Run

在仓库根目录完成构建，设置 `ASIDE_CHROMIUM_EXECUTABLE` 后执行 `node .agents/skills/verify-aside/verify.mjs --parity`。用 `--case=parity-attached` 等单独复跑。可设置 `ASIDE_PARITY_TRACE=1` 记录原始工具入参和返回内容，包含截图数据。始终使用临时工作目录、配对和本机合成页面。

- `parity-upstream` 启动仓库锁定的官方 Playwright MCP，传入 `--isolated --headless` 与测试浏览器路径。可将 `ASIDE_REFERENCE_MCP` 设为另一受信版本的官方 `cli.js` 绝对路径，复测原始基线。
- `parity-isolated` 通过 `aside_begin` 与 `aside_open` 打开独立页面。
- `parity-attached` 通过一次性配对接入临时 Chrome。新客户端先用无参快照和选择器在当前页操作。再借入后台原页，独立核对文档标识、输入、活动标签和 Chrome 事件，确保发现无副作用，选页和操作不抢前台。
- 两种 Aside 模式都用 `aside_select({task,page})` 在已取得的页面间切换。v3 JSON 写入拒绝伪造选择器与已消费的版本，原生写入后旧版本也必须失效。脚本在等待本地 HTTP 响应时，`aside_stop` 必须能在响应放行前完成。脚本与后续调用均应返回 `USER_STOPPED`，原页不得出现延迟写入。
- `parity-popup` 在临时 Chrome 中点击网页的 `window.open` 按钮，用标准 `browser_tabs` 列出并选取弹页。通过原始文档标识、唯一建页事件、标签 ID 和输入内容核对原页，结束会话后保留网站弹页。网页可自行激活弹窗，因此该场景与后台焦点检查分开运行。官方对照组与隔离任务也执行同一点击和选页流程。
- `parity-context-stop` 在附着任务中新建命名隔离页。停止整项任务后必须在 stdio 仍在线时回收该浏览器进程，同时保留 Chrome 借入页和其他任务。
- `parity-indexed-close` 验证尚未列出的索引不能关闭借入页。借入两张临时标签并列出索引，归还第一张后，用旧索引关闭应返回 `TAB_NOT_FOUND`，不能误关移到该位置的第二张。刷新列表后再明确传入索引，第二张应从 Chrome 消失。

## Assertions

三条路径共享普通 Playwright 参数和返回内容断言。用快照的框、深度和子树，搜索得到的原生引用，带修饰键的双击、右键、悬停、拖动和五种表单控件检查同一页面的真实事件及值。显式接受或取消提示框、选择或取消多文件上传、拖入 MIME 数据与文件，并读取文件内容。按请求列表返回的编号读取头和正文，核对控制台过滤与等待结果。

校验视口大小、媒体覆盖与重置、MCP 图片字节和磁盘截图。视口截图按视口尺寸核对，整页截图按文档实际滚动尺寸核对。客户端通过 `roots/list` 提供独立于进程工作目录的临时项目目录，核对快照、网络记录、脚本及执行结果的实际位置。会话结束后再次读取默认和指定名称的截图及响应正文。项目外的测试文件也位于临时目录，写入请求应被拒绝。`browser_run_code_unsafe` 只运行测试自带的本地页面操作。

用导航、后退、列出、有无 URL 的新建、切换和关闭标签验证实际页面和原始文档。省略索引关闭借入页应返回 `TAB_PROTECTED`，明确关闭的新建页必须从 Chrome 消失。命名上下文按名称共享或隔离 Cookie 与本地存储。结束自动化会话后，隔离进程退出，日用借入页、结果页及另一任务保持可用。
