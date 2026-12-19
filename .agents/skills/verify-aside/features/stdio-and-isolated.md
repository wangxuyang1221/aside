# Stdio MCP and isolated mode

## Contract

[启动约定](../SKILL.md#startup-contract)列出三版协商和各包的发现集。验证器直接读取技能内的冻结定义，完整 Schema 与短声明的摘要由 contracts.json 固定。离线控制测试枚举标签联合、非法组合、生命周期、重放、关闭和布置结果。在线逐条核对 JSON、错误信号、严格回包和请求对应关系。

## Ownership and stop

- `isolated-intent-ownership` 使用 key 和 receipt 分别核查完整原调用、异参和无 expect 的结果。两个任务使用相同的操作键时，不带归属的查询必须拒绝歧义。
- `isolated-race-replay` 在同一前驱票上争用两个键。用已确认的原请求重读结果，核对 100 轮页面处理器与窗口早期可信事件计数。
- `isolated-fill-prefix` 在第一项输入后替换下一节点，核对成功前缀、失败位置、后缀和回执。离线控制同时核对 uncertainIndex 及其与 failedIndex 的互斥。
- `isolated-prompt-identity` 连续应答两个提示并试用过期 ID。选择、取消和清空分别检查文件列表。
- `isolated-context-boundaries` 核对同任务缺省共享、fresh、same 和命名 Context，终止该任务的浏览器后验证另一任务仍能点击。
- `isolated-stop-fence` 在回环响应被扣留期间停止任务，核对停止后的拒绝、已送出的操作和兄弟任务。
- `isolated-policy-and-files` 以真实 fd 3 覆盖分段 UTF-8、长度、非法策略、未关写端和专用可信宿主。

## Optional packages

`optional-config-verify-pdf` 核对包、真假断言、定位器及 PDF 页面。`optional-storage-restore` 向新空白 Context 恢复存储和 Cookie。`optional-network-scopes` 核对规则作用域、命中、撤销和离线恢复。`optional-trace` 与 `optional-video` 检查 ZIP 目录、解压追踪事件，并通过回环页解码 WebM 视频帧，重启录制后测试任务停止。视频编码不可用时只接受明确的 UNSUPPORTED 和无效果回包。完整解码质量另行验收。
