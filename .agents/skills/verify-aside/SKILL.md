---
name: verify-aside
description: Verify Aside 0.6.0-alpha over stdio MCP using temporary Chrome profiles, strict tool schemas, independent browser observations, release controls and macOS or Windows cleanup checks.
---

# Verify Aside

在仓库根目录运行。仅用合成回环站点、独立的 `ASIDE_HOME` 和一次性浏览器目录。附着需要支持加载未打包扩展的 Chrome for Testing 或 Chromium。请保留原始首轮结果。

## Launch

```sh
pnpm build
export ASIDE_CHROMIUM_EXECUTABLE="/absolute/path/to/chrome"
suite=.agents/skills/verify-aside
node --test "$suite/ci/controls.test.mjs"
node --test "$suite/controls.test.mjs"
node "$suite/verify.mjs" --doctor --all
node "$suite/verify.mjs" --all
node "$suite/verify.mjs" --parity
node "$suite/verify.mjs" --journeys
```

| Mode | Coverage |
| --- | --- |
| `--doctor --all` | 本地契约负控、构建、浏览器及真实 stdio 标准目录，不配对 |
| 无参数 | 三版协商、启动包、授权、隔离任务、重放、提示、停止及全部可选包 |
| `--attached` | 原页配对、身份、共同编辑、关闭、交付和弹窗。加 `--headed` 检查前台进程 |
| `--attached-core` / `--attached-extra` | 分别执行附着登记表的前四项和其余项 |
| `--all` | 无参数与附着两组 |
| `--parity` | 锁版官方 MCP 的 25 工具对照，Aside 隔离与附着交互、文件、诊断和脚本错误 |
| `--journeys` | 多层框架、终端输入、远端画面、重复采样 |
| `--case=isolated-race-replay` | 精确重跑单个场景，找不到即失败。可另设 `ASIDE_RACE_SEED=1` 到 `100` 排查单轮 |
| `--watch` / `--screenshots` | 独占交互桌面，分别检查 905 秒无 MCP 心跳播放和窗口采样 |
| `--rollout` / `--benchmark` | 单独验证升级回退或三页并行基准。`--benchmark-smoke` 只跑一轮 |

## Startup contract

启动命令始终为 `node dist/cli.js mcp`，下列设置由验证器按连接注入。它会先清除继承的包、信任和私有策略变量。每个连接独立读取启动设置，配置在运行中保持固定。

| Environment | Contract |
| --- | --- |
| 未指定包 | 标准 31 项，按 [contracts.json](contracts.json) 的包和 [oracle/source.mjs](oracle/source.mjs) 的声明顺序发现 |
| `ASIDE_PRESET=minimal` | 仅 18 项 core |
| `ASIDE_ENABLE=pdf,test,config,storage,network,debug` | 在标准目录上增加 14 项，合计 45 项。debug 包提供 trace 和 video |
| `ASIDE_SETTINGS` | UTF-8 JSON 文件绝对路径。验证器独立用下方 v6 文件启动并核对 config 的 waitMs |
| `ASIDE_TRUSTED_HOST=1` | 专用连接，同时经 fd 3 授予 runLocal，标准目录增加 run_local。普通连接和全部可选包都不注册它 |
| `ASIDE_POLICY_FD=3` | 继承的独立管道，一次写入 UTF-8 JSON 后关闭。按场景提供 roots、runLocal 或合成 grants。单字段替换用下方独立策略 |
| `ASIDE_HOME` | 独立状态目录。文件场景另通过 MCP roots/list 提供同一临时工作区 |

```json
{"version":6,"enable":["pdf","test","config","storage","network","debug"],"waitMs":4321}
```

`debug`、`record` 两个研究工具在所有连接中均不可调用。设置文件不能授予 trusted 或 research。校验器使用内置完整 Schema、策略、后置条件和历史判据，发现只接受短输出声明。协商 2025-11-25 和 2025-06-18 时首块紧凑 JSON 与 structuredContent 必须相等。2024-11-05 使用旧版工具声明，允许仅有文本和必要内容块。

单字段替换单独启动一个已配对的客户端。通过 fd 3 提供 `{"replace":[{"profile":"<profile>","origin":"<loopback origin>","selector":"#initial"}]}`，只为该合成字段签发一次性 replaceRef。普通连接读取值、猜测令牌或复用令牌都不得获得覆盖权。

## Windows

仅在一次性账户或全新托管机运行附着场景。使用 x64 Node 22.13+、本地 NTFS、完整 CfT，保留沙箱、UAC 和 Defender。确认 HKCU 与 HKLM 的 32/64 位 Native Messaging 登记都不存在，再设 `ASIDE_DISPOSABLE_WINDOWS=1`。普通账户一次只运行一个验证进程。候选 ZIP 解包后复制同一提交的验证技能，设置 `ASIDE_REFERENCE_MCP` 指向独立锁版源码树的官方 CLI 绝对路径。观察器由系统 .NET Framework x64 编译器构建。

```powershell
$suite = '.agents/skills/verify-aside/verify.mjs'
$env:ASIDE_CHROMIUM_EXECUTABLE = 'C:\fixtures\chrome-win64\chrome.exe'
$env:ASIDE_REFERENCE_MCP = 'C:\source\node_modules\@playwright\mcp\cli.js'
node $suite --doctor --all
if ($LASTEXITCODE) { throw 'Invalid preflight' }
# Only after checking all registry views in the disposable account.
$env:ASIDE_DISPOSABLE_WINDOWS = '1'
foreach ($mode in '--case=windows-setup-guard','--all','--parity','--journeys') {
  node $suite $mode
  if ($LASTEXITCODE) { throw "Failed $mode" }
}
```

真实安装只运行产品 setup。关闭客户端与浏览器后，调用产品 uninstall，独立确认登记和私有状态已清理。观察失败或需要兜底强停均保留失败结果。不得手动删注册表。

## Evidence and cleanup

按[功能索引](features/README.md)选择场景，[验收矩阵](features/windows-matrix.json)规定每个 CI 模式的完整用例集合。所有场景必须成功、退出码为零、回环端口释放、进程残留为零。单轮调度不能替代完整的 100 轮。仅使用合成数据，禁止提交票据、原始回包或临时 Profile。

macOS 临时根默认为 /tmp，可用 ASIDE_VERIFY_TEMP 指向已有的短路径目录。Windows 使用系统临时根。退出时关闭浏览器、stdio 进程、Native Host 和回环服务并删除临时状态。窗口采样证据单独保留。实验室变体、双平台发布摘要与人工签收见 [CI](ci/README.md)。
