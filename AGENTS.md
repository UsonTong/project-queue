# project-queue 接手指南

`project-queue`（Orca 插件 `local.project-queue`）是无头多 Agent 编排产品的可视化控制面。默认由单前台 `bot:项目` 与 `agent-kernel` V2 独立闭环运转，UT 个人待办不进入产品工作流。

- **项目待处理队列**（`src/panel.html`）逐条推进 Needs you 拍板，维护项目总账，提供 Grill Me、背景说明与中文来龙去脉。
- **任务画布 v4**（`src/workbench.tsx` + `src/canvas.tsx`）按项目呈现执行、交付、依赖与节点微调。待拍板卡片统一在队列处理。

先看[架构](docs/ARCHITECTURE.md)，再查[决策账本](docs/DECISIONS.md)和[运行手册](docs/RUNBOOK.md)。

## 源码入口

| 文件 | 职责 |
| --- | --- |
| [src/worker.ts](src/worker.ts) | 插件生命周期、同步、面板请求与操作路由 |
| [src/protocol.ts](src/protocol.ts) | 面板与 worker 的类型和 RPC 契约 |
| [src/queue-core.ts](src/queue-core.ts) | 归并项目总账、拍板卡片与队列状态 |
| [src/workbench-core.ts](src/workbench-core.ts) | 项目分组、交付脉络与动态工作流 |
| [src/workbench.tsx](src/workbench.tsx) | 工作台左右栏、节点详情与微调交互 |
| [src/canvas.tsx](src/canvas.tsx) | 画布入口、数据刷新与操作接线 |
| [src/canvas-core.ts](src/canvas-core.ts) | 内核任务与 Orca 执行数据的画布归一化 |
| [src/attachments.ts](src/attachments.ts) | 本地路径引用与分片附件落盘 |
| [src/background-chat.ts](src/background-chat.ts) | 专用后台子会话发现、创建与复用 |
| [src/panel.html](src/panel.html) | 队列、总账与模型设置界面 |
| [src/canvas.css](src/canvas.css) | 画布与工作台布局和样式 |

## 串行验收

新工作区先运行 `npm.cmd ci`。在仓库根目录依次执行并确认每项退出码为 0。

```powershell
orca plugin types .
npm.cmd run typecheck
npm.cmd run build
npm.cmd run check
npm.cmd test
```

## 六条铁律

1. **必须且只能从稳定主检出 `C:\Users\SC990785\projects\project-queue` 执行开发版 load、reload 或 restart。** 临时 worker worktree 清理后路径会消失，插件也会随之失效。
2. **发往 `bot:项目` 的所有后台投递必须用 `--chat` 指定专用后台子会话，严禁传 `--item`。** 待办编号放进正文，避免污染主会话。
3. **严禁向真实 Home Chat 发送任何测试消息。**
4. **插件沙箱单帧 JSON RPC 上限为 256 KiB。** 大附件必须经 `attachments.saveChunk` 上传，每片至多 160 KB，代码按 160,000 个 Base64 字符计。
5. **推送前必核 `UsonTong/project-queue` 为 `PRIVATE`，并确认待推送内容零密钥泄漏。**
6. **改动交互架构、协议或红线，同一提交必须向 `docs/DECISIONS.md` 补一条五行 ADR，并更新 `docs/ARCHITECTURE.md`。**
