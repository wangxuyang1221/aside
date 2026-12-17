# Attached Chrome

## Setup and inventory

执行 `node .agents/skills/verify-aside/verify.mjs --attached`。脚本在临时用户数据目录注册 `NativeMessagingHosts`，核对清单只允许待测扩展 ID，加载未打包扩展。通过 `popup.html` 比对安装器和面板中的一次性核对码。

v4 配对面板首次打开时，无需展开或滚动即可看到本机 Agent 可用已登录的账号操作页面，页面内容可能发送给 Agent 服务商。勾选面板与终端的码一致后才能点击 **Pair this Chrome profile**，选择码不匹配后需重新确认。仅勾选时，`tabs` 仍不得列出该 Profile 的页面。点击配对后应显示进度，成功后新 CLI 直接接续，同一 Profile 不需要逐页确认。设置 `ASIDE_PANEL_EVIDENCE` 可留存勾选前的 `pairing-review.png` 和勾选后的 `pairing.png`。

- `attached-complete-discovery` 在真实 Chrome 中建立多窗口、重复标题和地址、固定页、折叠组及 `chrome://version`。使用 `tabs({limit:2})` 遍历至少三页，按 `tabId` 与 Chrome 对账，验证窗口、分组、能力和重复页的独立候选。插入新页改变分页边界后，旧游标仍返回原扫描结果。查询过滤应保留未过滤总数。
- `attached-read-frozen-pages` 核实目录裁去合成查询串和片段。读取含画布和视频的完整长文，在首次读取后修改页面，旧游标仍应返回原正文，错误标签不可使用该游标。检查无调试附着、无剩余任务、前台不变。
- `attached-two-profiles-and-revoke` 在两个独立临时浏览器中配对同一安装。分别检查两个私有 socket 的权限、跨 Profile 候选拒绝及同地址原页的独立点击计数。通过 Profile 页的 **Make default** 设置默认 Profile，重开面板并实际发起未指定 Profile 的任务以核对路由。撤销前必须勾选确认，返回后重新进入需重新勾选。撤销后显示未连接，两个旧句柄均不得写入。
- `attached-explicit-isolation` 给附着 Profile 写入合成登录 Cookie，再使用 `mode:"isolated"`，检查独立页面仍未登录，附着浏览器标签数、工作页选择和进程状态保持正确。

## Shared foreground and presentation

- `attached-direct-show` 直接展示指定目录页，检查聚焦、窗口大小、组、草稿、创建次数和调试器事件。切回工作页后重试原操作号只能读回旧结果。
- `attached-show-user-interruption` 延迟激活回包，用户先行切回工作页时应返回部分生效并停止追焦。
- `attached-acquire-failure` 在布局成员升级时注入附着失败。检查失败阶段、回执、原位布局与未附着状态，随后重新取得控制。
- `attached-shared-foreground` 先核对 Chrome 普通窗口确实聚焦、目标标签确实选中。使用 `read` 只读后，`bind` 必须能借到原 `tabId`。人在页面输入，Agent 从快照复读后填写同一字段并选择控件，人再次修改。切走后 Agent 继续点击原页，重复同一 `op` 只回读一次结果，换参复用时返回 `OP_CONFLICT`。切回后人和 Agent 各点击一次。最终检查同一文档、三次点击、人最后的输入和滚动位置，结束后该扩展不再附着。
- `attached-open-logged-in-result` 保留两张同站原页，在后台新开使用现有登录态的结果页。用悬停和链接跟随经过重定向进入本人收藏。正常结束保留默认结果页与已提升的临时页，只关闭明确的临时检索页。
- `attached-favorites-reorder-and-show-once` 借用已登录的活动首页，通过真实菜单进入本人收藏页。列表明确标注按收藏时间倒序，夹具含广告与推荐。分别为 `navigate` 和 `pointer` 获取独立快照，再在原节点上交换两项的标题和地址。两次使用旧首项引用都必须返回 `STALE_REF`，原页地址与文档不变，且建页数为零。重拍后核实新首项，只在后台打开一个结果，检查视频标题与地址。显式 `show` 后核对选中标签及窗口焦点，点击播放后读取真实媒体状态。切回原页再重试同一展示操作，不得再次切页。结束时保留源页和播放中的结果页。
- `attached-popup-and-native-click` 要求站点脚本收到可信点击。核对 Chrome 实际创建的唯一弹页与回执中的 ID，弹页不得自动获得控制权，单独借用后才能点击。

## Screenshot fidelity and window flicker

`--screenshots` 单独运行 `screenshots-attached`。临时 Chrome 使用原生窗口和网站缩放，分别在 100% 与 110% 下滚动 1000 CSS 像素。通过真实 stdio 获取默认 CSS 视口、指定文件名的 device 视口、贴右边缘的屏内元素和脚本 Page、Locator、ElementHandle 截图。核对 PNG、JPEG、WebP、自动文件和内联字节、视口四角、元素四角和中心、滚动与几何。元素按文档坐标向外取整后换算像素，视口按网页实测 CSS 尺寸和设备尺寸核对。设备图和 CSS 裁切图点击中心偏差应 ≤1 CSS px。另测离屏元素和脚本 clip 的可用性，允许原生滚动和画面变化。

ScreenCaptureKit 按测试 PID 采集独立窗口。每隔 4 个逻辑像素采样，相邻帧绿色通道差值大于 24 的采样点占比超过 7% 时判为大幅变化。每次调用前 8 ms 到返回后 150 ms 内，独立 CDP 会话发送的旧式 clip 必须命中，普通快照、原生无裁剪截图和所有受测截图必须无命中。原生无裁剪图还须与网页实测的设备像素尺寸一致。采集丢失或阳性对照未命中时不能判通过。此阈值只适用于静态夹具上的全局缩放，不衡量局部动效。

采集开始前要求系统前台为测试 Chrome。每档结束时核对原窗口仍选中该标签且页面可见，另记系统前台状态。用户切走应用后，独立窗口流仍跟随测试窗口，不重新抢焦。日志中的 `evidence=` 指向单独保留的 `/tmp/aside-screenshots-*`。按 `trials.jsonl` 的毫秒时间与 `frames.txt` 对齐，查看首帧及变化超过 2% 的 PPM 缩略图，对照按缩放和调用命名的截图。

## Native groups and delivery

- `attached-existing-group-and-continuation` 预建仅有后台 Issues 原页 I 的原生组 G，另有活动首页 H。只通过 MCP 发现并传入 G 的 `ref`。先加入 I，收到 `alreadyGrouped`，再加入 H。逐一核对 `tabId`、`groupId`、`active`。以 `includeBorrowed:true` 和成员票组成的 `expected` 封存交付。核对组 ID、名称、颜色、原文档和草稿、H 仍选中，以及从发现到结束的建页和 debugger 附着次数均为零。另一任务在 G 中持有无关页，新的 stdio 会话重找 G 并续加结果页。封存和结束均应列出无关成员，持有者仍能写入。
- `attached-mixed-group-and-layout` 覆盖从零建组、纯布局占用升级为控制、两页并行新开、改名改色、移出与重新加入、固定页保持原位，以及不交付时的借入页归还和结果页留存。
- `attached-partial-seal` 与 `attached-partial-finish` 分别在封存前和封存后手动移出承诺页。前者应返回 `DELIVERY_MISMATCH` 和逐页原因，后者应报告 `delivered:false` 和实际布局。两者均保留用户调整。
- `attached-existing-group-boundaries` 覆盖单成员源组保护、默认拒绝跨窗合并、禁止清空另一窗口及已销毁组的过期 `ref`。`attached-manual-move-keeps-control` 在控制期间手动移组，验证原页仍可点击，结束时保持用户选择的组。

## Stop, failure and cleanup

- `attached-shared-pending-action` 从真正聚焦的原页开始。观察到点击等待后，人在原页填写草稿，测试端选中已有工作标签，再启用按钮。原页应继续完成一次点击。再次等待期间改变原页的 SPA 路由，旧写入须返回 `STALE_REF`，输入派发与新增点击均为零。重拍后原页只新增一次点击，结束时保留原文档和草稿。全程只允许测试端发起的这一次切页，允许用户切出 Chrome，禁止重新激活窗口或标签。
- `attached-unknown-navigation-finish` 挂起临时页的真实导航响应直到返回 `OUTCOME_UNKNOWN`。同一 `op` 重试应返回相同错误，导航总派发次数为一。响应仍挂起时结束任务，按原 `tabId` 核对 Chrome 和逐页回执。结果未知的临时页须保留并标明 `handed-back`、`effect:"unknown"`，同任务另一张临时页须关闭，普通结果页须保留。
- `attached-stop-inflight-retry` 使用禁用按钮产生真实的 Playwright 等待，观察到实际命令且请求尚未返回后停止该页。回执后再启用按钮、重复旧操作和尝试重新借用，检查没有新的写指令或点击。兄弟页可以继续，停止任务后也失效。
- `attached-stop-during-attach` 在借页时延迟调试附着回包并停止任务，核对原页留存且调试连接已释放。
- `attached-stop-during-getAll`、`attached-stop-during-create`、`attached-stop-during-follow-ready` 和 `attached-stop-during-follow-attach` 在 `navigate({to:{kind:"link",where:"new",…},…})` 期间分别延迟窗口查询、建页、新页主文档核验和新页调试附着的真实回包。停止源页，观察到源页调试器解绑后才放行回包。检查停止后没有新的建页、编组、附着或写入，已派发的附着完成后须解绑。已经创建的结果页保留且不再占用，错误、同一操作重试和 `receipt` 都须指明它的真实 `tabId`，不得交付可用句柄。
- `attached-stop-after-follow-delivery` 在新页已成功交付后停止源页。原句柄失效，已交付的独立成员仍可点击，页面计数应为一次。
- `attached-panel-page-task-and-pause` 在 Activity 页分别停止单页与整项任务，以原页和兄弟页的点击核实生效范围。活动任务暂停前，可取消并继续操作原页，也可确认并阻止后续写入。新任务的暂停确认应清除先前的停止提示。恢复后任务列表为空，原句柄失效。空闲 Profile 可直接暂停及恢复。检查 Chrome 能解码工具栏图标的 16 和 32 像素资源。
- `attached-concurrent-same-page` 同时从两条独立连接争用同一页。仅一方成功，另一方看到持有者并收到 `BUSY`。原持有者释放后能重新借用。`attached-cross-connection-mutex-and-return` 另测纯布局和控制互斥、同窗独立组、索引及滚动归还、客户端 `SIGKILL` 后旧作用域回执可查、旧写入不可恢复且原页可重新借用。
- `attached-closed-and-stale-candidate` 在同一 URL 重载后拒绝旧候选。真实关页返回 `TARGET_CLOSED`，不得创建替代页或写入邻页。
- `attached-redirect-spa-and-ref-guards` 覆盖同标题错页引用、SPA、普通链接点击、HTTP 302 和真实跨站子帧。通过子帧状态、回环请求计数和父页状态三方核验。
- `attached-beforeunload-draft-protection` 通过真实输入与点击建立用户激活。仅延迟目标页 `chrome.tabs.update` 的回包，核实真实导航只派发一次。导航须在 5 秒内报告 `DIALOG_PENDING`，离页确认仍打开时，同任务另一页的原句柄须在 5 秒内读到快照。测试端选择留在原页后放行回包，核对 `end` 释放两页控制权、关闭临时页并保留原页的 URL、文档和草稿。

## Independent observations

以 `chrome.windows`、`chrome.tabs`、`chrome.tabGroups` 和页面 DOM 作为真值。Playwright 观察会话也可能让全局调试目标显示为已附着，因此另行记录 Aside worker 的 `chrome.debugger` 调用，并用该扩展发出的只读目标查询检查其是否真正持有调试权限。真实借页场景检查 Chrome 命令栈经过 `ClientSession` 和 `OwnedTab`，检查旧分派器是否出现。测试不调用产品内部任务函数。

使用 `--headed` 时，脚本仅尝试激活本次启动的测试浏览器进程。区分系统前台、窗口聚焦、选中标签、网页的 `document.hasFocus()` 和输入焦点。后台网页可能因焦点模拟报告自身已聚焦，是否发生抢焦应依据窗口、标签及激活事件判断。
