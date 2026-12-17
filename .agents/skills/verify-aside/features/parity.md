# Playwright compatibility

## Reference

[历史工具契约](../contracts.json) 取自 `@playwright/mcp@0.0.86` 和 Aside 0.3.0 的真实 stdio 发现，按名称保留输入形状。使用锁定的官方 Playwright MCP 做行为对照，另核对当前版目录及退役名称。更新基线时分开采集已知版本，审查变更后再替换。

## Run

运行 `node .agents/skills/verify-aside/verify.mjs --parity`，或按名称用 `--case=parity-attached` 等复跑。需要指定 `ASIDE_CHROMIUM_EXECUTABLE`。设置 `ASIDE_PARITY_TRACE=1` 可保留原始合成入参和结果，含图像字节。只对临时配对、本机合成页面使用。

- `parity-catalog` 对照规范性 20 工具目录，发现期间不启动浏览器。
- `parity-upstream` 启动仓库锁定的官方 Playwright MCP，传入 `--isolated --headless` 和浏览器路径。可设置 `ASIDE_REFERENCE_MCP` 为受信版本的官方 `cli.js` 绝对路径。
- `parity-isolated` 与 `parity-attached` 对照同一批行为。前者显式创建隔离任务，后者配对后借用真实后台原页，用独立观察核对文档、事件、输入、焦点和并行任务。分别在两页进行操作，始终显式传入该页的 tab 或 view。脚本等待期间停止成员，检查原页不会出现迟到写入。`parity-isolated` 还验证弹页导航期间原页可输入，弹页自关后立即绑定须被拒绝且原页仍可输入，重复查询 `status` 或写入兄弟页不影响有效的 `closeProof`，但目标页已换文档、输入尚未完成或提示框待处理时须拒绝用旧证明关闭。
- `parity-popup` 点击网页的 `window.open` 按钮，通过原始文档标识、创建事件、标签 ID 和输入内容核对真实弹页。网站可能自行激活弹窗，与后台焦点检查分开。
- `parity-context-stop` 在附着任务中新建命名隔离页，停止任务后须在 stdio 仍在线时回收该浏览器，保留日用借页与其他任务。
- `parity-indexed-close` 核对指定目标的短期关闭证明。变更成员后沿用旧证明不得误关邻页，刷新状态后可显式关闭指定页。

## Assertions

按页面可观察结果对照 25 项官方行为。核对结构、引用、选择器、双击、修饰键、右键、悬停、拖动和表单控件事件。显式处理提示框、选择或取消多文件上传、拖入 MIME 数据和文件。按请求编号核对头和正文，验证控制台过滤与等待。

检查模拟和重置、截图字节、视口和整页尺寸。客户端通过 `roots/list` 提供独立于进程目录的临时根，核对输出文件位置和结束后的内容，项目外测试文件也位于临时目录。本机脚本仅运行测试自带代码。

## Journeys

`--journeys` 单独执行 `journey-ssh`、`journey-h5` 与 `journey-h5-samples`。使用合成授权与本机页面，分别核对多层框架和终端输入、远端画面观察和定位、重复采样。逐步判断请求错误、回执与页面后置条件。确定性驱动的调用数及耗时不能代替真实宿主上的模型测试。
