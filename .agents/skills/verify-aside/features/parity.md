# Playwright compatibility

## Reference

`--parity` 使用独立的官方 stdio 进程驱动 25 个锁版工具。核对输入声明、实际投递、导航、提示、文件、网络和浏览器退出。ASIDE_REFERENCE_MCP 可指定已安装的官方 CLI。仅临时诊断时开启 ASIDE_PARITY_TRACE，原始数据留在本机。

## Candidate

- catalog 对照标准 31 项发现。isolated 和 attached 通过真实页面核对表单、点击、拖放、滚轮、平衡路径和媒体模拟。
- inspect 对照树、条件、筛选、正文、exists、diff、游标与导航。files 检查链接、新页、截图、独占发布、越界拒绝和下载文件。
- logs 从独立水位跟踪控制台与网络，用请求 ID 核对正文。script-error 检查已执行脚本异常后的效果和所有权。

## Journeys

`--journeys` 使用配对的临时 Chrome。journey-ssh 以多层跨源框架、错误表单、单次合成授权、弹窗和终端输入核对身份。journey-h5 与 journey-h5-samples 核对远端画面、截图坐标、区域变化和反例采样。DOM、窗口和像素由页面外独立观察。

## Direct login

`journey-direct-login` 在临时 Chrome 中借用含两层嵌套框架和空白同级框架的页面。根据同一次 inspect 返回的引用，批量直填随机密码、验证码和付款字段，仅最后一项提交。通过 when 和 find 确认回执，再从页面外核对真实字段内容、提交次数和归还状态。
