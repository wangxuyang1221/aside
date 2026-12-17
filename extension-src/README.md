# Playwright Extension Upstream

Aside 的网页控制使用 Microsoft Playwright Extension 0.7.0 的会话实现，固定于 `1ae6ed1bd1fd83d54a8b39f1b9a37447871f91a2`，采用 Apache-2.0 许可证。运行时使用 `playwright-core 1.66.0-alpha-2026-12-10`，能力对照使用 `@playwright/mcp 0.0.87`。构建时将 TypeScript 编译到可加载扩展的 `playwright/` 目录。[上游源码](https://github.com/microsoft/playwright/tree/1ae6ed1bd1fd83d54a8b39f1b9a37447871f91a2/packages/extension/src) · [许可证](playwright/LICENSE)

| File | Local changes |
| --- | --- |
| `clientSession.ts` | 保留官方单根附着、CDP 分派及子会话映射。允许同一根目标下的子帧和专属 Worker 会话，加入逐条命令的作用域校验，禁用通道内隐式建页和关页，将根附着错误交还调用方。通过策略与会话检查后，根页命令可交由 [Aside](../extension/session.js) 处理视口截图。 |
| `ownedTab.ts` | 跟踪正在附着的调用。解绑、取消及 worker 重启时只清理本扩展记录的页面。把意外断开通知给拥有该页的任务。 |
| `tabRegistry.ts` | 标签由任务逐页分配。站点弹出页的 opener 和原生组的成员关系都只作发现线索。 |
| `cdpPolicy.ts`、`channel.ts`、`chromeListeners.ts`、`types.ts` | 沿用上游策略、接口和监听器。模块引用使用带扩展名的 ES module 路径。 |

Aside 的 Native Messaging 适配器实现上游 `ClientChannel`。任务持有页面身份及动作代次，每个日用受控页使用独立的 `ClientSession`，通过 CDP 连接到只包含该根页的 Playwright 执行器。目录与纯编组直接使用 Chrome 布局 API。上游更新时按上表核对差异，重新运行前台原页、双会话、显式停止、子帧、离页提示和原生组验收。[会话适配器](../extension/session.js) · [验证入口](../.agents/skills/verify-aside/SKILL.md)
