# Stdio MCP and isolated mode

## Contract

[启动约定](../SKILL.md#startup-contract)列出三版协商和各包的发现集。验证器直接读取技能内的冻结定义，完整 Schema 与短声明的摘要由 contracts.json 固定。离线控制测试枚举标签联合、非法组合、生命周期、重放、关闭和布置结果。在线逐条核对 JSON、错误信号、严格回包和请求对应关系。

## Ownership and stop

- `isolated-intent-ownership` 使用 key 和 receipt 分别核查完整原调用、异参和无 expect 的结果。两个任务使用相同的操作键时，不带归属的查询必须拒绝歧义。
- `isolated-race-replay` 在同一前驱票上排列第二次点击、填写、原键重放和异参冲突，改变成功回包前后的请求分布。100 种调度须恰好产生 100 对可信按下和点击，草稿保持为空。另在独立任务的移动和按下事件中各扣留 10 次响应，停止后不得派发下一步。
- `isolated-fill-prefix` 在第一项输入后替换下一节点，核对成功前缀、失败位置、后缀和回执。离线控制同时核对 uncertainIndex 及其与 failedIndex 的互斥。
- `isolated-prompt-identity` 连续应答两个提示并试用过期 ID。选择、取消和清空分别检查文件列表。
- `isolated-context-boundaries` 核对同任务缺省共享、fresh、same 和命名 Context，终止该任务的浏览器后验证另一任务仍能点击。
- `isolated-stop-fence` 在回环响应被扣留期间停止任务，核对停止后的拒绝、已送出的操作和兄弟任务。
- `isolated-policy-and-files` 以真实 fd 3 覆盖分段 UTF-8、长度、非法策略、未关写端和专用可信宿主。

## Optional packages

`optional-config-verify-pdf` 核对包、真假断言、定位器及 PDF 页面。`optional-storage-restore` 向新空白 Context 恢复存储和 Cookie。`optional-network-scopes` 核对规则作用域、命中、撤销和离线恢复。`optional-trace` 与 `optional-video` 先验证通过 URL 授权打开的保密页拒绝录制。默认追踪 ZIP 的目录与事件不得包含截图或快照。WebM 须具备视频轨和对应的非空帧块，并通过回环页解码，重启录制后测试任务停止。只有独立 Playwright 探测确认编码不可用时才接受无效果的 UNSUPPORTED 回包。
