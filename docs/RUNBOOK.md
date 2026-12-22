# 运行手册

## 隔离工作区验收

新工作区先执行 `npm.cmd ci`，再在仓库根目录顺序执行以下命令。记录每项退出码及测试通过数。

```powershell
orca plugin types .
npm.cmd run typecheck
npm.cmd run build
npm.cmd run check
npm.cmd test
```

## 从稳定主检出重载开发版

仅在已获准重载时操作。必须在 `C:\Users\SC990785\projects\project-queue` 执行，先核对当前提交，确认它就是要运行的版本。

```powershell
Set-Location -LiteralPath 'C:\Users\SC990785\projects\project-queue'
git status --short --branch
git rev-parse HEAD
```

按上一节顺序验收并生成 `dist/canvas.html`。在 Orca「设置 → 插件 → 开发目录」核对来源。首次登记选 `dev load`，已登记但文件变动未自动生效选 `dev reload`。收到权限变更提示时，按 CLI 回执核对权限并处理审批。

```powershell
# 首次登记
orca plugin dev load . --json
# 已登记，手动重载
orca plugin dev reload . --json
# 仅需重启 worker 时使用，下次命令或事件会启动它
orca plugin restart local.project-queue --json
```

## 双页签实拍

在稳定主检出对已运行的开发版取图。图像默认写入本地 `.orca/shots/`。

```powershell
orca plugin shot local.project-queue --panel project-queue --width 1280 --height 900 --json
orca plugin shot local.project-queue --panel task-canvas --width 1280 --height 900 --json
orca plugin logs --plugin local.project-queue --json
```

查看两张 PNG，并核对回执 `settled` 和 `errors`。队列核对单卡、背景说明和总账分列。画布核对左栏静默折叠、右栏两条单行交付，以及有实际数据时的节点详情和微调栏。需要覆盖特定数据状态时用本地测试夹具。严禁向真实 Home Chat 发送测试消息。

## 排障急救

| 症状 | 检查与处置 |
| --- | --- |
| 清理 worktree 后插件消失 | 在开发目录核对是否登记了临时 worker 路径。获准重载后从稳定主检出构建并重新登记。 |
| `worktree list` 耗时约 40 秒 | 先看日志中的工作区查询超时和缓存降级。插件预算为 4 秒，启动后应可用缓存或已有快照。按需单独计时复现 CLI 慢查，保持激活异步。 |
| `not found 项目经理` 或残留 `~/.orca/bots/bot-7` | 用 `orca bot list --json` 核对注册状态及插件 `managerBotName`。单 Bot 模式把旧配置清空，磁盘目录的存在不代表 Bot 仍注册。历史数据保留原位，需迁移时先核对归属。 |
| `message too large` | 核对面板走 `attachments.saveChunk`，每片 ≤160,000 个 Base64 字符，含 JSON 外壳的单帧 ≤256 KiB。可用本机绝对路径时直接引用。 |
| 后台会话重复或投递未确认 | 用 `orca bot chats --bot 项目 --json` 只读核对会话标题、关闭状态及是否带插件前缀，结合日志查回执。确认投递结果后再决定重试，避免重复唤醒。 |

## 每两周只读瘦身审计

- 核对两个页签的职责、项目列表及空状态，记录重复入口、过时文案与空壳组件的文件位置。
- 用插件日志核对激活错误、工作区查询超时、后台会话复用及转发回执。核对旧 Bot 引用是否仍由显式配置启用。
- 只核对本地附件、缓存及快照目录的归属、体积与更新时间，不打开业务正文、不改设置、不清理磁盘。
- 核对文档与当前协议、角色、上限及命令。记录候选改动及证据，后续维护再提交 ADR 与架构更新。
