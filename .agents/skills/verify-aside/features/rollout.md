# Rollout and Measurement

## Long viewing

在独占交互桌面运行 `--watch`。从真实点击启动本机合成媒体，保持至少 905 秒无 MCP 心跳，由观察者采样播放时间，再点击、核对计数并结束任务。

## Upgrade and rollback

macOS 使用历史提交 bf8547d 生成 0.4.0 基线，也可通过 ASIDE_V3_ROOT 提供已构建的绝对路径。仅在临时目录切换扩展，核对旧宿主拒绝、暂停、分阶段中断、重载、旧凭据拒绝、撤销和回退后重新配对。Windows 使用 ASIDE_WINDOWS_BASELINE 指定另一份经过独立验证的 0.6.0-alpha 构建，检查同 ID 切换、暂停、默认端与撤销。仅在一次性 Windows 账户执行。

## Performance comparison

单独运行 `--benchmark`，AB/BA 各以一条及三条连接测量三页并发，从附着到首次 inspect 的耗时和相对空闲的内存增量，每项 30 轮。macOS 采 RSS，Windows 采工作集。`--benchmark-smoke` 仅检查能否执行。缺基线的绝对值不能算通过完整对照。
