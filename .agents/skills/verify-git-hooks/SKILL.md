---
name: verify-git-hooks
description: Verify Aside's versioned Git hooks through installation, staging, commits, and local pushes. Run after changes to hook setup or credential and local path protection.
---

# Verify Git Hooks

## Launch

在仓库根目录运行 `node .agents/skills/verify-git-hooks/verify.mjs`。验证需要 Node.js、Git 和可从 `PATH` 找到的 Gitleaks。脚本在 `/tmp` 为每个场景创建独立的检出目录，用 `sh scripts/install-hooks.sh` 安装当前工作区里的 hook，并实际执行 Git 命令。

## Doctor

运行 `node .agents/skills/verify-git-hooks/verify.mjs --doctor`。看到 Git、Node.js 和 Gitleaks 的版本即表明程序都可执行且安装文件齐全。

## Drive

按[功能索引](features/README.md)核对场景。正常场景从 `git add`、`git commit`、`git push` 进入。待推历史含敏感数据的场景，仅在准备模拟提交时对单条 Git 命令禁用 hook。之后使用已安装的 hook 运行实际推送，并检查本地裸仓库的引用。

## Evidence

需要留档时，在仓库根目录执行以下命令。退出状态 `0` 且每项均为 `ok` 才算通过。推送场景核对裸仓库引用，提交场景核对 HEAD 和提交内容。日志只记录场景、脱敏后的失败原因与退出状态。模拟密钥和用户目录在临时仓库中使用。

```sh
(
  set -o pipefail
  proof=$(mktemp /tmp/aside-git-hooks-proof.XXXXXX) || exit 1
  printf 'Evidence: %s\n' "$proof"
  node .agents/skills/verify-git-hooks/verify.mjs 2>&1 | tee "$proof"
)
```

## Cleanup

正常退出或验证失败时，脚本会删除自己的临时仓库、用户配置目录和扫描器替身。Git 只允许 `file` 协议，本地裸仓库无需服务进程。保存在 `/tmp/aside-git-hooks-proof.*` 的日志独立保留。

## Helpers

- [`verify.mjs`](verify.mjs) 运行全部 Git 场景。`--doctor` 检查验证依赖。
