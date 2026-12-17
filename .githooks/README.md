# Git hooks

## Setup

每个新克隆需要单独启用一次。安装 Node.js 20+ 和 Gitleaks 8.30.1 或兼容版本，确保运行 Git 的终端或编辑器能找到两者。macOS 可用 `brew install gitleaks`。在仓库根目录执行以下命令。

```sh
sh scripts/install-hooks.sh
git config --local --get core.hooksPath
```

安装脚本把当前仓库的 `core.hooksPath` 设为 `.githooks`。提交前检查 `git var GIT_AUTHOR_IDENT` 和 `git var GIT_COMMITTER_IDENT`。如需隐藏邮箱，可在 [GitHub 邮箱设置](https://github.com/settings/emails) 复制自己的 noreply 地址，再用 `git config --local user.email` 配置。安装脚本不会修改提交身份。

## Checks

- 提交和自动合并检查暂存区中新增或改动的文件及提交身份。提交消息由 `commit-msg` 单独检查。全局邮箱与仓库专用邮箱不同时，检查内容中是否出现全局个人邮箱。
- 推送前检查目标引用、注释标签、待推提交信息和各次变更的完整文件。新分支或本地缺少远端旧提交时检查全部可达历史。首次推送较大分支可能耗时更长。
- 检查在本地执行。Gitleaks 内置规则搭配项目规则识别常见凭据、私钥与用户绝对路径。根目录 `docs/`、实际环境文件和私钥文件即使被强制暂存也会被拦截。示例配置可使用 `.env.example` 和空值。
- 遇到命中时，清除敏感内容并重新暂存。已经写入本地历史的内容要在推送前从相关提交中移除。若凭据已外泄，先撤销或轮换。扫描器故障会阻止操作，修复依赖后重试。

## Limits

本地钩子可以被绕过。扫描聚焦可识别的文本，无法覆盖所有密钥格式、截图、压缩文件或任意编码。Git 单次读取超过 64 MiB 时会停止并提示检查。独立验证见 [Verify Git Hooks](../.agents/skills/verify-git-hooks/SKILL.md)。
