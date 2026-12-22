# 现行架构

基线为 `master @ 40c039f`（2026-12-22，v1.0.5）。Orca 插件 `local.project-queue` 是无头多 Agent 编排的可视化控制面。默认由 `bot:项目` 与 `agent-kernel` V2 独立闭环运转。

```mermaid
flowchart LR
    Q["项目待处理队列<br/>Needs you、总账、Grill Me"]
    C["任务画布 v4<br/>项目总览、工作流、节点微调"]
    W["worker.ts<br/>protocol.ts 面板 RPC"]
    K["kernel-client.ts<br/>agent-kernel V2 · 127.0.0.1:7420"]
    B["background-chat.ts<br/>bot:项目 · 专用后台子会话"]
    A["attachments.ts<br/>本地路径 / bot-3/attachments/"]
    M["model-catalog.ts<br/>Orca 模型目录 / bot-3/model-config.json"]
    Q <-->|"拍板、派活、总账"| W
    C <-->|"快照、详情、微调"| W
    W <-->|"HTTP 任务、决策、事件、用量"| K
    W <-->|"对话发现与定向投递"| B
    W <-->|"路径引用或分片落盘"| A
    W <-->|"实时目录与角色配置"| M
```

## 双页签

| 页签 | 用户动线 |
| --- | --- |
| **项目待处理队列**（[`panel.html`](../src/panel.html) / [`queue-core.ts`](../src/queue-core.ts)） | 默认只处理队头一张 Needs you 拍板卡，答复或跳过才推进。需要澄清时用 Grill Me。卡内背景说明和可展开的中文来龙去脉保留决策上下文。总账分列「等调度」（已入调度队列）和「挂起待办」（不占执行并发）。 |
| **任务画布 v4**（[`workbench.tsx`](../src/workbench.tsx) / [`workbench-core.ts`](../src/workbench-core.ts)） | 工作台过滤 UT 个人待办与待拍板卡片。左栏是「全盘在跑总览」「正在施工的项目」和默认折叠的静默区。只剩超过 48 小时无新活动的内核失败或暂停任务时，项目自动归入静默区，仍可展开查看。 |

**画布右栏**按单项目显示近 48 小时交付脉络，默认最多两条，每条一行。执行区按真实任务组装动态工作流，单任务用单线，有并行任务时利用 `parentTaskId`、`blockedBy` 与前驱关系呈现子智能体扇出与合龙。点击有数据的节点查看详情，省去空壳区块，微调操作栏置顶。用量只显示真实 Token 与 `tokenShare`。

## 数据与通信

- [`kernel-client.ts`](../src/kernel-client.ts) 从 `~/.config/agent-kernel/client.json` 读取地址与凭据。本机部署使用 `127.0.0.1:7420`。数据源默认 `hybrid`，也支持 `kernel` 和 `bots`。旧「项目经理」待办数据源须显式配置。
- [`background-chat.ts`](../src/background-chat.ts) 按 Bot 串行发现、创建并复用「队列后台执行」专用子会话。后台投递用 `--chat`，禁传 `--item`。启动通道自检只读取会话列表。
- [`attachments.ts`](../src/attachments.ts) 校验本地绝对路径后直接引用，零拷贝。有内容的上传经 `attachments.saveChunk` 传输，每片最多 160,000 个 Base64 字符，组装后写入 `~/.orca/bots/bot-3/attachments/`。
- [`model-catalog.ts`](../src/model-catalog.ts) 实时读取 `orca agent models`，目录读取失败时用缓存降级。角色和项目覆写由 worker 保存在前台 Bot 的 `model-config.json`，本机对应 `~/.orca/bots/bot-3/model-config.json`。

主流程的边界是项目执行与人工决策。此基线的 worker 仍保留 UT 通道只读探测、技术卡代答与故障分流，以及在混合/Bot 模式读取 UT 待办的兼容路径。技术分流的投递与回执见 [`kernel-forward.ts`](../src/kernel-forward.ts) 和 [`worker.ts`](../src/worker.ts)，UT 个人待办在工作台投影时过滤。
