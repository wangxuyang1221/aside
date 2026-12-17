# Commit Messages

## Sub-features

- 暂存文件内容干净时，提交消息中的模拟密钥和本地用户目录仍会阻止提交。
- 拒绝提交消息时，HEAD 保留在原来的提交，错误输出经过脱敏。

## How to get to it (user POV)

在已安装 hook 的检出目录使用 `git commit`，并填写提交消息。

## Driving it with verify.mjs

运行 `node .agents/skills/verify-git-hooks/verify.mjs`，查看 `Commit messages` 两项结果。脚本用 `git commit --file=-` 从标准输入传入消息，并在提交被拒绝后验证 HEAD。

## Gotchas

测试数据由脚本生成。识别细节可能包含路径或密钥，场景只输出脱敏断言。
