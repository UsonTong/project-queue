# 画布用量

构建后随任务画布启用，点击顶栏「今日用量」展开。只读，不执行调度。回滚时撤销本次提交并重新构建，按原流程加载旧插件。不会创建配置、数据库或后台作业。

## 数据与归属

使用 trusted-worker 已有 Node 能力，只读打开用户目录下的 `.cc-switch/cc-switch.db`。只取 `proxy_request_logs` 中 `data_source = 'codex_session'` 的请求 ID、会话 ID、时间、输入、输出、缓存读取和可选计价层。按请求 ID 去重。按 [CC Switch 导入逻辑](https://github.com/farion1231/cc-switch/blob/main/src-tauri/src/services/session_usage_codex.rs) 使用含缓存的输入和含推理的输出。旧版统计语义可能不同。代理记录、聊天、认证及花费字段不参与。数字不代表余额或可用额度。

按当日和近 24 小时请求的实际线程反查用户本机 Orca 会话域库（Windows 位于 %APPDATA%/orca/agent-session-domain.db）。只读事务在 SQL 内筛选 providerHandleChain 的 Codex threadId，仅返回匹配线程、会话及位置标识和当前快速层设置。不会读取聊天文件或把原始会话 JSON 传出数据库。用 worktree ps 和本地 orchestration worker-list（首屏 limit 100，full）的 structured 端点关联任务。项目复用官方 repo list，内核模式缺少清单时补取。不上报或持久化请求和会话明细。

四行合计等于全部请求，各时间窗分别核对。

- 任务已匹配。精确的任务或派发（含内核历史重派）优先于直接会话卡。不可见的结构化 worker 也能匹配。任务编号仅在本次汇总中区分行，隐藏任务不传标题和原始标识。
- 仅项目。workspaceId 为 UUID::工作区形式，且 UUID 在官方清单唯一对应 Git 仓库。项目明细含该项目任务和仅项目部分，不能再与上方分类相加。
- 仅 Bot 或工作区。明确的 folder:UUID，或有工作区标识但无可核实 Git 项目。不能仅凭 folder 判断具体 Bot。
- 未知。无来源、标识不合法或多会话冲突。分支、路径片段和聊天文字均不用于认领。

同线程重复链节去重。任务区间含开始、不含结束。精确时间以毫秒计，官方列表经常缺少时段，不用最后活动时间推断边界。多个任务冲突或端点有前任且时段不完整时降至已确定的项目或工作区。共享线程对应多个会话或位置时保留未知。已关闭任务超出首屏时可能只有项目汇总。当前设置无法证明历史请求已启用 Fast。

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

时间为毫秒，含起点、不含终点。复用会话时应为每次任务明确时段。也可用 address 指定直接会话地址。无配置时不启用软预算。正数预算分别与全局、四个分类、项目和任务的本地当日总数比较。近一小时达到 growth（默认 5 万）且至少为前一小时两倍时告警。单次输入达到 context（默认 10 万）或标记 long_context 时告警。近 24 小时缓存率为缓存读取之和除以输入之和。Fast 已标只认 fast 或 priority，仅设置包含会话 serviceTier 为 priority 或 fast、fastMode 或 fastSetting，其他为未知。

## 边界

每分钟最多刷新一次，跨本地日重算。按 rowid 增量读，每 15 分钟重新取最近 10 万行号范围内最多 2 万条请求，覆盖回填及原位修改。截断或同一会话超过 32 条映射会标为部分记录。汇总可能落后于 CC Switch 同步。无法打开、字段不兼容、配置解析失败或缺少 node:sqlite 时显示不可用。仅机器人模式沿用原画布限制。会话库缺失或官方派发接口失败会显示会话映射受限，仍保留 CC Switch 总量。会话库没有嵌套线程索引，每次最多处理 4096 条会话记录、16 MiB 元数据、4096 个目标线程和 4096 条去重映射，超限降级。派发和补取项目清单的查询复用后台 CLI 队列，执行超时 2.5 秒。
