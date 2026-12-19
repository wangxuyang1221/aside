# Windows acceptance

## Reviewed scope

[windows-matrix.json](../features/windows-matrix.json) 是预期集合。每行通过 `cases` 关联 `suites` 中的执行模式和 `verify.mjs` 参数，继承顶层平台、预置条件和清理要求。单个用例可以支撑多项承诺。R 组的实验室复核通过 `lab[].id` 补充，自动化场景通过只说明完成了对应的自动化部分。维护公开能力时一起评审承诺、用例和变体。禁止用通过日志生成清单。

在仓库根运行 `node --test .agents/skills/verify-aside/ci/controls.test.mjs` 可独立检查映射与判定的正负样本。常规回归使用 [技能入口](../SKILL.md) 的四个独立命令，顺序为 `--doctor --all`、`--all`、`--parity`、`--journeys`。Windows 必须使用空登记的一次性账户。解包后只复制验证技能，在包外的对照树以锁文件安装开发依赖，通过 `ASIDE_REFERENCE_MCP` 指向其官方 CLI。严禁在待测包内补装依赖。

## Workflows

- [Verify Aside](../../../../.github/workflows/verify.yml) 在 PR 和 main 使用独立托管机。Windows 先检查 ZIP、两件 x64 二进制、接口版本、非法启动、图像合成与三种格式，再从新目录实跑。仅在 main 手动触发时保留原样候选 ZIP，Mac 同次拉取历史并增加 `--rollout`、`--benchmark`。按实际运行的摘要核对制品。
- Windows 验证先确认当前账户的 `LOCALAPPDATA` 位于本地固定 NTFS 卷且路径不经过重解析点。候选包与各套测试的临时目录在此分开创建，记录残留和登记检查结果后清理本次工作目录。摘要仍写入 `RUNNER_TEMP/aside-proof.json`。若在 `local-ntfs` 阶段失败，检查账户目录和卷格式。
- 候选 ZIP 通过环境变量把绝对路径传给 PowerShell 7 的 `ZipFile.ExtractToDirectory`，目标目录固定含中文和空格。`extract-mkdir`、`extract-zip`、`extract-agents-guard` 分别对应建目录、解包、拒绝包内自带的 `.agents`。`extract-copy-skill` 逐文件复制验证技能，核对目录、文件内容和两个入口，拒绝链接及多余目录。
- 从解包目录用绝对路径启动包检查和验证套件。`package-*` 标明子进程启动或最后开始的包内检查。`failure` 仅记录白名单内的异常类型、错误码或数字退出码。`package-launch` 没有任何检查标记时，仅从标准错误识别完整的 `MODULE_NOT_FOUND` 或 `ERR_MODULE_NOT_FOUND` 错误码行。
- [Weekly compatibility](../../../../.github/workflows/compatibility.yml) 对 Node 下限和当前 LTS 分别运行最新 CfT Stable、Beta。锁文件、工具目录或原生代码变更时也运行。首次异常需登记实际版本、负责人和复测日期。影响当前支持范围的异常计入发布阻断项。
- 回归摘要只记录版本、摘要、受审用例名、脱敏故障信息、计时和资源状态。原始回包、页面内容、配对码和用户目录禁止上传。失败后从摘要定位模式并用 `--case=<name>` 复现。首败须保留，修复后另开完整批次。

## Failure diagnostics

控制台的 `Case failure` 与摘要的 `suites[].diagnostics` 使用同一份过滤结果。按 `case` 和 `elapsedMs` 核对失败场景和耗时，再在同一提交中按 `frames` 从内到外查看验证器文件与行号。MCP 请求和轮询在开始时捕获调用栈，便于从通用助手追到具体场景。

`kind` 区分 `mcp-timeout`、`condition-timeout`、`playwright-timeout`、`assertion`、`product-error` 和 `other`。MCP 超时可附带方法、已知工具名和超时毫秒数，轮询超时可附带超时毫秒数。若断言包含产品错误，`code` 只保留已知错误码。无可识别调用帧或诊断缺失时，沿用原有失败判定。不要上传本地验证原始日志。

`parity-attached` 的 P21 失败时，`drag.phase` 记录页面观察结果。技能将未见事件、可信起拖、可信投递和观察不可用分别记为 `idle`、`started`、`delivered`、`unavailable`，其余值表示事件顺序、可信度、端点或载荷异常。`confirmed` 表示 `pointer` 成功返回。可选的 `cdp` 仅列出目标标签上的拖动命令和拦截事件名，按首次出现顺序去重。命令出现不能证明页面收到投递，未确认时不得重试。

以下字段只覆盖本次拖动的目标标签。空数组表示观察期间未见对应事件，字段缺失时不能据此判断事件未发生。

- `input` 按调用顺序保留前六次鼠标或取消命令，超出时追加 `more`。`hover/down/move/up/cancel/other` 分别表示空手移动、左键按下、持左键移动、左键释放、取消和其他鼠标输入。后缀 `sent/ok/error/throw` 分别表示 Chrome API 已返回 Promise 但采样时尚未完成、成功、拒绝和同步抛错。
- `dom` 只记录受信事件，按首次出现保留前八种阶段与目标组合。鼠标阶段沿用上述名称，`start/over/drop/end` 对应 HTML 拖放事件。后缀 `from/to/other` 标记起点、终点或其他元素。例如 `down.from` 后见到 `move.to` 表示页面收到在起点按下和持键移到终点的事件。
- `pending` 记录最早尚未回执的异步 `Runtime.callFunctionOn`。按锁版 Playwright 的调用特征区分元素状态检查 `stable`、安装命中检查 `setup`、结束命中检查 `stop`，其余归为 `runtime`。例如 `move.ok` 配合 `pending=stop` 可定位到移动回执后的命中检查。此字段只反映采样时的状态。

## Release review

1. 仓库维护者应在分支保护中要求双平台锁版回归，给 `windows-release-review` 环境限定 main 和独立审批人。审批人需要核对观察原件、签名清单及阻断项，尤其关注跨账户、焦点、停止与错误派发。工作流只读，不配置仓库权限、不签名、不发布。
2. 从同一 main 提交手动执行 Verify Aside。取得成功首轮的 run ID、Windows 压缩包 SHA-256、Mac 摘要中的 `artifact` 和验证器目录的 Git 树标识 `verifier`。在受信环境复核压缩包签名与哈希，按实验清单逐项运行。同一候选在 14 天留存期内汇总，更换提交或重打包须重新验收。
3. 在根目录按目标列出必需记录。预览允许 Server 2025 普通账户，正式支持需 Windows 11 普通账户。正式集合包含全部预览项。托管机、模拟桌面或既有分辨率不能代替缺失记录。

```sh
node --input-type=module -e 'import {labRequirements} from "./.agents/skills/verify-aside/ci/matrix.mjs"; console.table(labRequirements("supported"))'
```

4. 将受审摘要压成一行 JSON，作为 [Check release evidence](../../../../.github/workflows/release-checks.yml) 的 `lab` 输入。只传脱敏字段，审批人须能从每条独立 SHA-256 回查原始观察。门禁从 GitHub 单独读取同一批次的双平台报告并重算 ZIP 摘要，不执行下载的程序。缺项、跳过、取消、非首轮通过、重复或失效记录一律阻断。

## Lab record

顶层必填 `run`（字符串）、`tier`（`preview` 或 `supported`）、`commit`、`verifier`、`stable`（本次验收的 Chrome Stable 四段版本）、`blockers`（未解决缺陷列表）、`records`。每条记录包含以下字段。仅提供摘要不能证明观察真实，审批前单独查验按变体存放的原始证据。

| Fields | Meaning |
| --- | --- |
| `platform`, `browser`, `id`, `variant` | 与 `labRequirements` 逐字对应 |
| `artifact`, `receipt` | 对应平台的制品摘要、该变体的独立观察记录摘要，均为小写 SHA-256 |
| `system`, `arch`, `build`, `node`, `version` | `windows-11` 或 `server-2025` 的 x64，或 `macos` 的 arm64。系统构建数字、Node 补丁版、浏览器四段版本 |
| `account`, `session`, `uninstrumented` | `standard`、`interactive`，Windows Stable 还要求无探针与调试端口 |
| `first`, `result`, `exitCode`, `elapsedMs` | 首轮结论、最终结论、进程退出码、实际毫秒数。通过值为 `pass` |
| `portsReleased`, `lingering`, `registration`, `privateState` | 端口释放布尔值和进程、登记、状态残留计数 |
| `dpiPercent`, `zoomPercent`, `capture`, `positiveControl`, `uninterrupted`, `flicker`, `centerError` | 缩放变体额外记录实际缩放、捕获方式（`WGC` 或 `ScreenCaptureKit`）、阳性对照命中、连续采样、突变次数及中心误差（CSS px） |

计数和耗时都填实际测量值。以下变体还需提供相应的量化证据。

| Variant | Measurements |
| --- | --- |
| `alpha-upgrade-rollback` | `--rollout` 必须使用另一份受信 Windows 0.6.0-alpha 制品，将 `ASIDE_WINDOWS_BASELINE` 指向其独立解压目录，`baseline` 记录该制品的 SHA-256 |
| `second-account`, `same-account-other-logon` | 账户数 `accounts`，后者加同账户会话数 `logons` |
| `stop-latency`, `schedule-seeds` | 前者为 `samples`、`p95ms`，后者为 `seeds`、`invalidWrites` |
| `905s` | MCP 心跳次数 `heartbeats` |
| `h5-positive`, `h5-negative` | 样本数 `samples`，正例首轮及最终成功数 `initial`、`final`，负例误派发次数 `invalidWrites` |
| `parallel-500ms`, `blocked-5s` | `p95ms`，前者另填 `serialP95ms` |
| AB / BA | 各组 `samples`、`p95ms`、`peakMiB`、`baselineP95ms`、`baselinePeakMiB`。第一份合格 Windows 包以 `baseline` 为 `first-release` 代替两项历史基线值，冻结本次绝对值 |
