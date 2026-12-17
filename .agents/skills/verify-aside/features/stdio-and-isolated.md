# Stdio MCP and isolated mode

在仓库根目录运行 `node .agents/skills/verify-aside/verify.mjs`。使用已安装的 Playwright headless shell 或显式指定 `ASIDE_CHROMIUM_EXECUTABLE`。所有页面、Profile、项目根和安装目录均为临时夹具。

## Contract

- `stdio-tools-and-legacy-reject` 分别协商 2025-11-25、2025-06-18、2024-11-05。核对初始化说明、20 工具的名称、参数、嵌套类型、顺序及现代协议的返回契约。检查离线查询、全部 41 个退役名称、旧参数和混合参数不启动 Chrome，不留下任务。
- [contract.mjs](../contract.mjs) 固定规范目录中 `{instructions,tools}` 的 SHA-256。对每层对象按键名排序，保留数组顺序，再用紧凑 JSON 编码。修改协议时先审查独立规范和迁移影响，禁止把待测构建的摘要直接当成期望。
- 每次真实 v4 调用都通过 MCP SDK 的 AJV 校验器核对返回结构、错误信号和首块 JSON。成功时额外检查输入符合声明。现代 MCP 的 `structuredContent` 应和首块完全一致，成功截图必须附图。未知方法或退役名称用原始 JSON-RPC 验证拒绝。

## Isolation and input

- `isolated-lifecycle-and-ref-guards` 通过 `begin({mode:"isolated"})` 与 `bind({op,source:{kind:"new",task,url}})` 新建两张同名同址页。交叉组合 view 和 ref、伪装成 ref 的选择器、消费过的 view 均不能触发点击。逐项核对写入、计数、查询回执、成员归还与任务结束。隔离页拒绝日用展示、分组和交付参数。
- `isolated-context-boundaries` 用合成登录态验证默认 fresh、同任务 shared、指定同上下文、跨任务隔离和最后一页释放后复用同名空间。
- `isolated-redirect-and-spa` 覆盖 pushState、HTTP 302、链接跟随和地址导航。写入必须依据新观察，旧引用不得跨文档。
- `isolated-wait-structured-role` 在页面只有字面量 `- button ` 时等待 button 必须超时，真实 main、list 和延迟出现的 status 则应通过。

## Ordering and cleanup

- `isolated-race-replay` 每轮同时发送同一意图的两种键序和另一个竞争写。核对仅一个操作号成功、同号换参冲突、回执结算。回环服务计数和最终页面点击数均须为 100。单独复现可用 `ASIDE_RACE_SEED=42 node .agents/skills/verify-aside/verify.mjs --case=isolated-race-replay`，仅单轮通过不等价于完整验证。
- `isolated-parallel-and-cancel` 挂住第一页真实导航，发送同页导出并确认排队，按 MCP 请求 ID 取消。第二页须能独立点击。放行后检查第一项导航完成、导出回执为 CANCELLED 且没有产生文件。
- `isolated-dialog-fill` 和 `isolated-dialog-evaluate` 在首字段写入或脚本执行时触发弹框。接受弹框后，第二字段须保持为空，脚本结果不得发布为文件。
- `isolated-large-evaluate` 和 `isolated-large-trace` 显式导出超过 32 KiB 的脚本结果与响应正文。核对返回文件名、实际字节数、完整内容和 `settled/done` 回执。
- `isolated-stop-during-follow` 在新页重定向后延迟 HTTP 响应，停止源页后再放行。跟随操作和重放都不可交付新句柄。任务结束前须回收隔离浏览器进程。
- `isolated-stop-during-sync-code` 和 `isolated-sigkill-during-sync-code` 通过私有管道仅对目标会话启用本机脚本，观察脚本实际点击夹具后同步等待 6 秒。从停止成员或强停父进程起 4 秒内，目标 Chromium 及子进程应全部退出。强停时另查执行器，独立会话需能用原快照继续点击。
- `isolated-disconnect-cleanup` 比较正常 EOF 和 SIGKILL 后真实进程树的退出状态。

## Privacy

- `isolated-sensitive-input` 在临时页面和独立 fd 中配置一次性合成值。拒绝错误字段、来源、提交地址、过期授权、未知别名、明文输入和耗尽后重放。通过页面输入计数和仅在回环服务端核对的值确认成功。授权填入后禁止读取控制台和网络记录，页面通过 `pushState` 跳转后仍须拒绝脚本和诊断导出。
- `isolated-grant-duplicate` 在授权选择器匹配两个普通文本框时拒绝写入。只剩一个匹配项时授权成功，再加入第二项后，内联与导出的快照仍须遮蔽原值，同时保留无关字段的可读值。
- `isolated-url-grant-bind` 和 `isolated-url-grant-navigate` 分别核对新建页和已有页收到合成网址授权。与字段授权一样，即使已启用本机执行也须拒绝脚本、诊断读取和导出。绑定内换文档后仍拒绝页内脚本及跨导航网络查询。保存的快照和 MCP 输出、错误流不得泄露合成值。
- `isolated-policy-and-files` 检查默认拒绝本机脚本、回环点击为零、MCP 项目根外及符号链接路径写入失败、已有文件保留、自动生成文件内容和权限正确。
