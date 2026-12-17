# Installation and Staged Content

## Sub-features

- 安装后的 hook 允许安全的 `.env.example`、空文件和包含空格的文件名进入首个提交。根目录的 `docs/` 默认由忽略规则排除。
- 强制暂存根目录 `docs/` 的文件或 `.env.local` 后，hook 会拒绝提交。
- 暂存内容中的模拟 API 密钥、私钥材料以及 macOS、Linux 和 Windows 用户目录都会阻止提交。首个提交同样受保护。
- 检出目录使用专用 noreply 地址时，暂存文件、作者或提交者身份中出现全局 Git 配置的个人邮箱都会阻止提交。
- Git 提交采用暂存版本。工作区有模拟密钥但暂存版本干净时，提交内容与暂存版本一致。
- 扫描器无法完成检查时，提交失败且 HEAD 保持在原来的提交。

## How to get to it (user POV)

从检出目录运行 `sh scripts/install-hooks.sh`，然后通过 `git add` 暂存和 `git commit` 提交。

## Driving it with verify.mjs

运行 `node .agents/skills/verify-git-hooks/verify.mjs`。暂存场景检查退出状态和提交引用，并用 `git show` 读取正常提交的内容。带私钥材料的样本采用普通文件名，便于验证内容检查。

## Gotchas

测试首先提交正常的项目文件和 hook 本身，以覆盖配置误报。验证扫描器故障的场景通过临时 `PATH` 控制子进程退出码，其他场景均调用实际的 Gitleaks。

个人邮箱场景通过隔离的全局 Git 配置写入虚构地址，再核对使用 noreply 地址时实际提交保存的作者和提交者身份。
