# 画布用量

构建后随任务画布启用，点击顶栏「今日用量」展开。只读，不执行调度。回滚时撤销本次提交并重新构建，按原流程加载旧插件。不会创建配置、数据库或后台作业。

## 数据与归属

使用 trusted-worker 已有 Node 能力，只读打开用户目录下的 `.cc-switch/cc-switch.db`。只取 `proxy_request_logs` 中 `data_source = 'codex_session'` 的请求 ID、会话 ID、时间、输入、输出、缓存读取和可选计价层。按请求 ID 去重。按 [CC Switch 导入逻辑](https://github.com/farion1231/cc-switch/blob/main/src-tauri/src/services/session_usage_codex.rs) 使用含缓存的输入和含推理的输出。旧版统计语义可能不同。代理记录、聊天、认证及花费字段不参与。数字不代表余额或可用额度。

先使用画布已有的本地 worktree ps（24 小时、100 个工作区）。若 agents 已提供 Codex 线程字段，可直接关联。没有这些字段时，用 orcaSessionId 和官方 orchestration worker-list（本地首屏，limit 100、full）中 structured 类型的端点查询 Orca 会话域库。Windows 路径为 %APPDATA%/orca/agent-session-domain.db。只读连接按 session_id 限定 agent_session_records，SQL 仅投影 providerHandleChain 中 Codex 的 threadId、工作区标识和 options.serviceTier 的 Fast 布尔值。会话记录、对话与标识不写日志，面板只收到按画布项目和任务汇总的统计。

工作区 ID 必须与已有位置元数据 一致。线程链重复项只计一次。精确的任务 ID 或派发 ID 优先于直接会话镜像，内核事件保留历次派发映射。只有直接会话卡可用地址匹配。隐藏工作区需要精确任务或派发证据。分支、目录名、提示片段、终端句柄和工作区共用均不能单独证明内核归属。共享线程、多个冲突任务或重派记录中有不同任务无法核实时显示未归属。官方接口只反映当前可见范围，未出现在本页的已关闭会话可能无法定位。

## 可选设置

用户目录下的 `.orca/project-queue-usage.json` 可提供已核实的映射与阈值，最多 256 KiB。示例如下。

```json
{
  "budget": 500000,
  "context": 100000,
  "growth": 50000,
  "bindings": [
    {"session":"Codex线程ID","task":"画布任务ID","from":1797609600000,"until":1797613200000},
    {"session":"另一线程ID","dispatch":"派发ID","fastSetting":true}
  ]
}
```

时间为毫秒，含起点、不含终点。复用会话时应为每次任务明确时段。也可用 address 指定直接会话地址。无配置时不启用软预算。正数预算分别与全局、项目、任务和未归属的本地当日总数比较。近一小时达到 growth（默认 5 万）且至少为前一小时两倍时告警。单次输入达到 context（默认 10 万）或标记 long_context 时告警。近 24 小时缓存率为缓存读取之和除以输入之和。Fast 已标只认 fast 或 priority，仅设置包含会话 serviceTier 为 priority 或 fast、fastMode 或 fastSetting，其他为未知。

## 边界

每分钟最多刷新一次，跨本地日重算。按 rowid 增量读，每 15 分钟重新取最近 10 万行号范围内最多 2 万条请求，覆盖回填及原位修改。截断或同一会话超过 32 条映射会标为部分记录。汇总可能落后于 CC Switch 同步。无法打开、字段不兼容、配置解析失败或缺少 node:sqlite 时显示不可用。仅机器人模式沿用原画布限制。会话库缺失或官方派发接口失败会显示会话映射受限，仍保留 CC Switch 总量。每次至多查询 512 个会话和 4096 条去重映射，超限降级。官方派发查询复用后台 CLI 队列，执行超时 2.5 秒。
