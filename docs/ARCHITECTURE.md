# 现行架构

Orca 插件 `local.project-queue` 是无头多 Agent 编排的可视化控制面。默认由 `bot:项目` 与 `agent-kernel` V2 独立闭环运转。

```mermaid
flowchart LR
    Q["项目待处理队列<br/>Needs you、总账、Grill Me"]
    C["任务画布 v4<br/>项目总览、工作流、节点微调"]
    W["worker.ts<br/>protocol.ts 面板 RPC · orca-bin.ts"]
    K["kernel-client.ts<br/>agent-kernel V2 · 127.0.0.1:7420"]
    B["background-chat.ts<br/>bot:项目 · 专用后台子会话"]
    A["attachments.ts<br/>本地路径 / bot-3/attachments/"]
    M["model-catalog.ts<br/>Orca 模型目录 / bot-3/model-config.json"]
    Q <-->|"拍板、派活、总账、Outbox 重推"| W
    C <-->|"快照、详情、微调、Outbox 重推"| W
    W <-->|"HTTP 任务、决策、Outbox、用量"| K
    W <-->|"对话发现与定向投递"| B
    W <-->|"路径引用或分片落盘"| A
    W <-->|"实时目录与角色配置"| M
```

## 双页签

| 页签 | 用户动线 |
| --- | --- |
| **项目待处理队列**（[`panel.html`](../src/panel.html) / [`queue-core.ts`](../src/queue-core.ts)） | 默认只处理队头一张 Needs you 拍板卡，答复或跳过才推进。需要澄清时用 Grill Me。卡内背景说明和可展开的中文来龙去脉保留决策上下文。总账分列「等调度」（已入调度队列）和「挂起待办」（不占执行并发）。 |
| **任务画布 v4**（[`workbench.tsx`](../src/workbench.tsx) / [`workbench-core.ts`](../src/workbench-core.ts)） | 工作台过滤个人待办与待拍板卡片。左栏是「全盘在跑总览」「正在施工的项目」和默认折叠的静默区。只剩超过 48 小时无新活动的内核失败或暂停任务时，项目自动归入静默区，仍可展开查看。 |

**画布右栏**按单项目显示近 48 小时交付脉络，默认最多两条，每条一行。执行区按真实任务组装动态工作流，单任务用单线，有并行任务时利用 `parentTaskId`、`blockedBy` 与前驱关系呈现子智能体扇出与合龙。点击有数据的节点查看详情，省去空壳区块，微调操作栏置顶。用量只显示真实 Token 与 `tokenShare`。

## 数据与通信

- [`kernel-client.ts`](../src/kernel-client.ts) 从 `~/.config/agent-kernel/client.json` 读取地址与凭据。本机部署使用 `127.0.0.1:7420`。数据源默认 `hybrid`，也支持 `kernel` 和 `bots`。旧「项目经理」待办数据源须显式配置。
- v1.0.6 起，队列的内核 WebSocket 推送和最多 15 秒一次的 HTTP 兜底与 CLI 缓存独立。画布保留自己的 HTTP 快照读取。插件设置默认 60 秒，Orca 活跃待办、Bot 对话和工作区查询在任一面板可见时至少间隔 60 秒，双面板不可见时至少间隔 180 秒。面板定期上报可见状态，关闭后租约自动过期。
- v1.0.7 起，画布 RPC 区分必要节点与交付历史。保留活跃、待拍板、48 小时内失败、回报故障及所依赖的节点，先统计再裁剪历史。每项目最多保留 7 天内的 8 条非必要历史。快照按 UTF-8 严格低于 200,000 字节并核对 Orca 结构化消息开销。超预算时先移除非必要历史，再收紧详情。必要数据超出单帧时，面板通过 `canvas.stateChunk` 读取同一份快照，完整组装后更新画布。
- v1.0.8 起，队列总账与任务画布标记急诊任务，从 `/health` 展示急诊占用和每项目快验、重验槽位上限。排队任务可一键急诊置顶。急诊槽繁忙时显示占用任务，确认后由内核在一次请求中降级旧任务并接纳新任务，已运行的任务继续执行。取消急诊只切回普通通道。旧内核缺少对应字段时隐去相关入口或徽章。画布仅追加精简的槽位数据和急诊标记，并继续走原有快照预算和分帧流程。
- v1.0.10 起（落地内核 ADR-19），异步任务完工/失败/熔断/待拍板的可靠主聊直推完全下沉至常驻 `agent-kernel` 守护进程的 SQLite Transactional Outbox。插件彻底删除脆弱的跨进程 CLI 事件转发器并清零个人 Bot 耦合，旧 `storage.json` 中残留的 `kernelEventJournal:*` 等历史键只安全忽略不读写。插件专注状态投影、异常告警与人工重推：[`kernel-client.ts`](../src/kernel-client.ts) 从 `/health`（及 404 回退 `/api/health`）读取可选 `outbox` 摘要，仅当 `deadCount > 0 || oldestPendingAgeMs >= 60_000` 时按需拉取 `GET /api/outbox?status=pending,sending,dead&limit=5`（健康时零额外请求），并在 `queue.getState` / `canvas.getState` 中附带精简 `outboxAlert`；通过 `outbox.replayDead` 与 `outbox.replayItem` 转发 `POST /api/outbox/replay-dead` 与 `POST /api/outbox/:id/replay`，由双面板顶栏 [`outbox-alert-banner.tsx`](../src/outbox-alert-banner.tsx) 与 `panel.html` 在异常时展示红条与一键重推（健康时完全隐藏不占空间）。
- v1.0.10 起，[`orca-bin.ts`](../src/orca-bin.ts) 统一提供 `resolveOrcaBin()`（按 `ORCA_BIN` → `KERNEL_ORCA_BIN` → Windows `%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe|.cmd` → 宿主目录/PATH → `'orca'` 解析），执行前校验可执行文件与安全工作目录并精确区分 `ENOENT_BINARY` 与 `ENOENT_CWD`，所有 CLI、分流与停工巡检失败均以 `error` 级日志输出。
- 单次活跃查询最多取 100 条。逐页历史读取共享 10 分钟缓存，仓库注册表共享 5 分钟缓存。手动刷新及展开归档立即重新读取活跃和历史待办，提交答复或派活后立即安排活跃待办刷新。完工兜底回传随历史同步发现新结案项，自动同步时最多等到下一次历史刷新。
- 同一 CLI 查询在进行中由调用方共用。停工巡检每 5 分钟独立运行，按页读取全局 worker 清单，其首页可供画布用量复用。巡检需要执行动作时按 Run 重新核对派发。
- [`background-chat.ts`](../src/background-chat.ts) 按 Bot 串行发现、创建并复用「队列后台执行」专用子会话。后台投递用 `--chat`，禁传 `--item`。启动通道自检只读取会话列表。
- [`attachments.ts`](../src/attachments.ts) 校验本地绝对路径后直接引用，零拷贝。有内容的上传经 `attachments.saveChunk` 传输，每片最多 160,000 个 Base64 字符，组装后写入 `~/.orca/bots/bot-3/attachments/`。
- [`model-catalog.ts`](../src/model-catalog.ts) 实时读取 `orca agent models`，目录读取失败时用缓存降级。角色和项目覆写由 worker 保存在前台 Bot 的 `model-config.json`，本机对应 `~/.orca/bots/bot-3/model-config.json`。

主流程的边界是项目执行与人工决策。通知必达由 `agent-kernel` SQLite Outbox 保障，插件仅负责状态投影、顶栏异常红条告警、人工重推、后台技术分流（统一路由至前台 Bot 后台子会话，见 [`background-handoff.ts`](../src/background-handoff.ts)）与停工巡检。
