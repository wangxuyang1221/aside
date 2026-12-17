# Outgoing History

## Sub-features

- 干净的新分支可以推送并更新远端引用，多文件改动和空文件随之发布。
- 当待推历史中的早期提交消息含有本地用户目录时，现有远端分支保留原引用。
- 当待推历史的早期提交含有模拟密钥时，即使最新版本已删掉相关文件，新分支仍无法推送。
- 注释标签的消息含有模拟密钥时，推送失败。重新创建干净的标签后可推送。

## How to get to it (user POV)

在已安装 hook 的检出目录使用 `git push` 推送分支。

## Driving it with verify.mjs

运行 `node .agents/skills/verify-git-hooks/verify.mjs`，查看 `A clean push`、`A prior private commit message`、`An earlier credential` 和 `An annotated tag`。脚本准备待推的提交历史和注释标签，用 `git push` 发起推送，再直接读取本地裸仓库的引用。

## Gotchas

每个场景用各自的临时检出目录和裸仓库。历史中带敏感信息的提交只在测试准备阶段创建，后面的推送会运行真实 hook。
