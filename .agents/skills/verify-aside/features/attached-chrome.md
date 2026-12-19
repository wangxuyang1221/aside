# Attached Chrome

## Ownership and input

`attached-complete-discovery` 驱动临时 Profile 的安装和面板配对。按 tabId 对照原生清单，分页发现后依次 read、attach。核对文档随机标记、后台点击、释放与显式 show。`attached-dynamic-occlusion` 在 pointermove 时覆盖目标，通过窗口早期可信事件检测额外派发和虚假的无效果报告。

`attached-edit-guards` 用 ref、CSS、role、label、testId 和可编辑文本分别验证输入保护，另测删除到空、过期 review 和人工归还限制。`attached-replace-and-focus` 检查授权后的 replaceRef 只能使用一次，焦点变化后不得向其他接收点输入。

## Stop and review

- `attached-stop-in-flight` 扣留已完成的鼠标移动回包，分别通过 MCP 和扩展面板停止。核对 Chrome 输入命令、原文档、页面事件和未决回执。
- `attached-cross-connection-and-review` 让两个 stdio 客户端争用同一页。人工编辑后切回桌面标签，重新观察并复核，确认草稿保留。已停或结果未知时复核不得恢复写入。
- `attached-two-profiles-and-revoke` 独立配对两个临时 Profile，关闭其中一个的访问开关，确认另一个仍可写入。最后从扩展面板撤销全部配对。

## Closure and delivery

`attached-same-document-close` 先取 proof，再在同文档写入草稿，要求 close、finish、release 保留内容。`attached-beforeunload-late-close` 由独立观察者拒绝离开提示，再从浏览器关闭原页，要求原操作及回执保持 unknown。

`attached-native-delivery` 将两个成果和一个外来标签放入同一原生组，分别在 deliver 和 finish 后回读原生成员、窗口、颜色、名称和调试器状态。`attached-popup-origin` 在操作后独立创建弹窗，禁止从时间相邻推定因果。

## Desktop capture

独占、未锁定的桌面单独运行 `--screenshots`。macOS 14+ 需要 Swift、屏幕录制授权和 2× Retina。Windows 使用 x64 VS Native Tools、Windows SDK 和支持 WGC 的 GPU，按 100%、125%、150%、200% 缩放将 ASIDE_EXPECT_DPI 设为实际 96、120、144、192。测试同一窗口 100% 和 110% 网页缩放，核对采样中断、阳性对照、闪烁、像素、导出字节和点击误差。原生 Playwright 截图由独立观察者完成。

## Sensitive drafts and reconciliation

- `attached-sensitive-draft` 从浏览器端在嵌套框架输入随机草稿并选中。每次重新检查后分别尝试覆盖、插入、退格、删除和提交。要求 `USER_EDITED`、零副作用、草稿原样保留，检查结果和错误均不得包含测试值。
- `attached-screenshot-recovery` 核对截图越界与脚本输出超限，再让脚本修改页面并抛出异常。通过原文档确认变更已经发生。用 outcome 查询结算结果，验证 `next=reconcile`。在 1,024 字节预算下通过 status 取得 `inspectPage`，只允许 tree、text、exists 和同页续读。写入及 review 必须失败，导航或停止后旧票失效。
- `attached-frame-inspection` 在附着模式复查分页、缓存、缺口和并发读取。另用十个延迟挂载的子框架在首次树采集后才提供内容。单次 when 和 find 必须看到补采的前八个按钮，其余两个框架分别标注缺口。用第三号按钮的引用查询并点击，独立核对焦点所在框架。

## Ordered append

- `attached-ordered-append` 直接用 Chrome 创建已有一个成员的原生组，覆盖候选标签位于左侧、右侧、两侧及跨窗口的布局。只调用一次 tabs 和一次 group 完成追加。通过 Chrome API 核对原成员、组属性、指定顺序和已释放的任务。跨窗漏传 moveWindow 时检查索引提示，并用原票换键重试。两个候选共同清空源组或源窗口时分别要求 LAST_MEMBER 和 LAST_WINDOW_TAB。
- `attached-append-interruption` 在 Chrome 实际完成第一或第二次分组后丢弃确认。对照实时标签顺序检查已完成、未知和未尝试项。已移动项不得被恢复，同键重放不得新增调用，异参查询不得透露批次。
