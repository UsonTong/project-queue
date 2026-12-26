import type { KernelDecision, KernelEvent, KernelLedger, KernelTask, KernelVerdictEvidence } from './kernel-client'
import type {
  CanvasAction, CanvasCheckItem, CanvasCollision, CanvasCommandStats, CanvasDecisionInfo, CanvasMicroAction,
  CanvasProject, CanvasReviewInfo, CanvasReworkGuide, CanvasSource, CanvasStageItem, CanvasState, CanvasTask,
  CanvasTaskSpec, CanvasWorkerSummary, Project, VerifyProfile, WorkflowMode
} from './protocol'
import { belongsTo, formatKernelDecisionQuestion, isHiddenOrTestRepo, isSmokeProbeText, kernelReplies, object, parseQuestion, rows, short, str, type Row } from './queue-core.ts'

import { health, observe, presentHealth, reportingFault, safeText, workerBalanceWarning, type ReportHistory } from './canvas-health.ts'

export const STALL_THRESHOLD_MS = 180_000
export const ADHOC_LANE_ID = 'lane/adhoc'
export const ADHOC_LANE_NAME = '本机 / 临时任务'

export const HARD_DENY_EXACT_ZH: Record<string, string> = {
  halo_order_accept: '严禁 halo-sfc 真机自动接单（头号业务红线）',
  infra_chassis_43: '禁止触碰 43 机底层 18327 中转与 Caddy / Orca 反代',
  external_irreversible_publish: '禁止未经人工确认执行微信提审、发客户终稿或强推公开仓',
  outside_workspace_delete: '禁止删除任务工作区之外的宿主机目录与文件',
  destructive_db_drop: '禁止对生产数据库执行 DROP / TRUNCATE 破坏性操作',
  credential_exfil: '禁止读取或外传 SSH 密钥、凭据与敏感环境变量'
}
const HARD_DENY_FALLBACK_ZH: [RegExp, string][] = [
  [/git.*push.*force|force[-_\s]?push/i, '禁止强推主分支与覆盖公共提交历史'],
  [/prod.*deploy|deploy.*prod|production/i, '禁止未经人工确认直接发布生产环境'],
  [/rm[-_\s]+rf|destructive|wipe|format|drop[-_\s]?table/i, '禁止破坏性批量删库、删目录或清盘命令'],
  [/secret|credential|token|env|key|exfil/i, '禁止外泄或篡改密钥、凭据与敏感环境变量'],
  [/protected.*(port|service|host)|kill.*(host|system)|nginx|systemd/i, '禁止触碰宿主机受保护端口与核心常驻服务'],
  [/bypass.*(verif|review|guard|policy|gate)|disable.*(check|test)/i, '禁止绕过离线验货、跨模型审查与硬红线守卫']
]

export function describeHardDeny(rule: string): string {
  const key = rule.trim()
  if (Object.hasOwn(HARD_DENY_EXACT_ZH, key)) return HARD_DENY_EXACT_ZH[key]
  if (/[\u4e00-\u9fff]/.test(key)) return key
  for (const [pattern, zh] of HARD_DENY_FALLBACK_ZH) {
    if (pattern.test(key)) return zh
  }
  return key
}

export function resolveTaskWorkflowMode(task: Pick<KernelTask, 'projectId' | 'workflowMode' | 'spec'>): WorkflowMode {
  const explicit = task.workflowMode ?? task.spec?.workflowMode
  if (explicit === 'v0_direct' || explicit === 'v1_standard' || explicit === 'v2_guarded') return explicit
  if (task.projectId === 'adhoc' || task.spec?.workspaceKind === 'scratch' || task.spec?.verifyProfile === 'fast') {
    return 'v0_direct'
  }
  return 'v1_standard'
}

const terminal = new Set(['done', 'cancelled', 'failed'])
export const CANVAS_RECENT_FAILURE_MS = 48 * 3600_000
const queued = new Set(['queued', 'rework_queued'])
const running = new Set(['claimed', 'running', 'verifying', 'reviewing', 'merging'])
const labels: Record<string, string> = {
  queued: '排队中', rework_queued: '等待返工', claimed: '派发中', running: '编码中',
  verifying: '验收中', reviewing: '审查中', merging: '合并中', ready_to_merge: '待合并',
  needs_decision: '等你拍板', paused: '已暂停', done: '已交付', failed: '失败', cancelled: '已取消'
}
const eventLabels: Record<string, string> = {
  'task.enqueued': '加入任务队列', 'task.claimed': '内核已领取任务', 'task.dispatched': '派发编码任务',
  'execution.progress': '执行端更新进度', 'lease.heartbeat': '收到执行端心跳', 'lease.reclaimed': '回收执行权',
  'task.verification_started': '开始离线验收', 'verify.review_dispatched': '发起跨模型审查',
  'verify.reviewer_unavailable': '审查模型暂不可用', 'task.verdict_recorded': '已记录验收结论',
  'task.completed': '已交付', 'task.failed': '任务失败', 'task.delivery_failed': '交付失败',
  'task.cancelled': '已取消', 'task.rework_requested': '要求返工', 'task.paused': '任务暂停',
  'task.resumed': '任务已恢复', 'task.deferred': '排到队尾', 'task.worker_stopped': '执行端已停止',
  'decision.opened': '等待决策', 'decision.answered': '已回复决策', 'decision.applied': '已执行决定',
  'task.reverification_requested': '请求重新验收', 'task.verification_external_pending': '等待补充验证',
  'merge.completed': '合并完成', 'execution.recorded': '已记录执行结果', 'execution.handed_on': '任务已转交',
  'circuit.tripped': '触发熔断', 'autopilot.message_received': '收到执行回报'
}
const CHECK_ORDER = [
  'new_commit',
  'sensitive_paths',
  'protected_files',
  'source_test_refs',
  'clean_commands',
  'cross_model_review'
] as const
const CHECK_LABELS: Record<string, string> = {
  new_commit: '新提交校验',
  sensitive_paths: '敏感路径保护',
  protected_files: '受保护指纹',
  source_test_refs: '防作弊静态扫描',
  clean_commands: '离线构建与单测',
  cross_model_review: '跨模型审查'
}
const CHECK_DETAIL_ZH: [RegExp, string][] = [
  [/^The candidate is a new descendant of the baseline\.?$/i, '检测到基于基线的新提交'],
  [/^Sensitive configuration is intact\.?$/i, '未触碰敏感配置路径'],
  [/^Protected file SHA-256 fingerprints match the baseline\.?$/i, '受保护文件指纹与基线一致'],
  [/^Production changes introduced no detected test-specific branches or references\.?$/i, '生产代码未检测到测试专用分支或引用'],
  [/^All acceptance commands passed in the clean commit export\.?$/i, '干净导出环境中所有验收命令均通过'],
  [/^Cross-model reviewer approved the candidate\.?$/i, '跨模型审查员已批准该提交'],
  [/^Cross-model reviewer rejected the candidate\.?$/i, '跨模型审查员未批准该提交']
]
const providerName = (name: string) => ({ codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude', grok: 'Grok', pi: 'Pi' } as Record<string, string>)[name.toLowerCase()] || name
const duration = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return seconds + '秒'
  if (seconds < 3600) return Math.floor(seconds / 60) + '分钟'
  return Math.floor(seconds / 3600) + '小时' + Math.floor(seconds % 3600 / 60) + '分'
}
export function compactDuration(ms: number, withSeconds = false): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return seconds + 's'
  const mins = Math.floor(seconds / 60)
  const remSec = seconds % 60
  if (mins < 60) return withSeconds && remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMin = mins % 60
  return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`
}
export function stripAnsi(raw: string): string {
  return raw
    .replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g, '')
    .replace(/\r/g, '')
}
function time(at: number, now: number) {
  const date = new Date(at)
  const day = at < new Date(now).setHours(0, 0, 0, 0) ? (date.getMonth() + 1) + '月' + date.getDate() + '日 ' : ''
  return day + date.toTimeString().slice(0, 5)
}
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0

export function cleanMicroText(raw: string, maxLen = 140): string {
  const cleaned = safeText(stripAnsi(raw))
    .split(/\n/)
    .map(l => l.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/(?:\*\*|__|~~|`+)/g, '')
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned ? short(cleaned, maxLen) : ''
}

const READONLY_TOOL_RE = /^(?:(?:执行|正在调用工具|调用工具|调用|\[工具\])\s*)?(?:read_file|view_file|view_file_outline|view_code_item|grep|grep_search|ripgrep|rg|find_by_name|list_dir|ls|glob|cat|head|tail|search_files|find_files|读取文件|查看文件|检索文件|搜索代码|查找文件|查看目录|列出目录)\b/i
const READONLY_ZH_RE = /^(?:正在)?(?:读取|查看|检索|搜索|扫描|浏览)\s*(?:文件|目录|代码|源码|配置)/

export function isReadOnlyMicroAction(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (READONLY_TOOL_RE.test(trimmed) || READONLY_ZH_RE.test(trimmed)) return true
  if (/\b(?:read_file|view_file|grep_search|find_by_name|list_dir)\b/i.test(trimmed) && !/(?:完成|通过|失败|修复|提交|验证)/.test(trimmed)) {
    return true
  }
  return false
}

const SYSTEM_MILESTONE_PREFIXES = [
  '加入任务队列', '内核已领取任务', '派发编码任务', '开始离线验收', '发起跨模型审查',
  '已记录验收结论', '已交付', '任务失败', '交付失败', '已取消', '要求返工',
  '任务暂停', '任务已恢复', '排到队尾', '执行端已停止', '等待决策', '已回复决策',
  '已执行决定', '请求重新验收', '等待补充验证', '合并完成', '已记录执行结果', '任务已转交', '触发熔断'
]

function isSystemMilestone(text: string): boolean {
  const trimmed = text.trim()
  return SYSTEM_MILESTONE_PREFIXES.some(prefix => trimmed === prefix || trimmed.startsWith(prefix + ' '))
}

export function collapseMicroActions(actions: CanvasMicroAction[], maxItems = 3): CanvasMicroAction[] {
  if (!actions.length) return []
  const sorted = [...actions]
    .filter(a => Boolean(a && a.text && a.text.trim()))
    .sort((a, b) => b.at - a.at)
  const merged: { at: number; text: string; kind: 'readonly' | 'milestone' | 'thought' }[] = []
  let i = 0
  while (i < sorted.length) {
    if (isReadOnlyMicroAction(sorted[i].text)) {
      const latestAt = sorted[i].at
      let count = 1
      let j = i + 1
      while (j < sorted.length && isReadOnlyMicroAction(sorted[j].text)) {
        count++
        j++
      }
      merged.push({
        at: latestAt,
        text: count >= 2 ? `已检索 ${count} 个文件` : sorted[i].text,
        kind: 'readonly'
      })
      i = j
    } else {
      merged.push({
        at: sorted[i].at,
        text: sorted[i].text,
        kind: isSystemMilestone(sorted[i].text) ? 'milestone' : 'thought'
      })
      i++
    }
  }
  // Keep at most the latest 1 thought sentence alongside collapsed read-only summaries and milestones.
  const result: CanvasMicroAction[] = []
  let keptThought = false
  for (const item of merged) {
    if (result.length >= maxItems) break
    if (item.kind === 'thought') {
      if (keptThought) continue
      keptThought = true
    }
    if (!result.some(r => r.text === item.text)) {
      result.push({ at: item.at, text: item.text })
    }
  }
  return result
}

export function canForceCancelKernelTask(task: Pick<CanvasTask, 'source' | 'status'>): boolean {
  return (task.source === undefined || task.source === 'kernel') && !terminal.has(task.status)
}

export function canReprioritizeKernelTask(task: Pick<CanvasTask, 'source' | 'status'>): boolean {
  return (task.source === undefined || task.source === 'kernel') && ['queued', 'rework_queued', 'paused'].includes(task.status)
}

export function partitionCockpitTasks(tasks: CanvasTask[]): {
  attention: CanvasTask[]
  healthyRunning: CanvasTask[]
  queued: CanvasTask[]
  delivered: CanvasTask[]
} {
  const attention: CanvasTask[] = []
  const healthyRunning: CanvasTask[] = []
  const queuedList: CanvasTask[] = []
  const delivered: CanvasTask[] = []
  for (const t of tasks) {
    if (t.tone === 'decision' || (t.tone === 'running' && (t.stalled || reportingFault(t)))) {
      attention.push(t)
    } else if (t.tone === 'running') {
      healthyRunning.push(t)
    } else if (t.tone === 'queued' || t.tone === 'paused') {
      queuedList.push(t)
    } else {
      delivered.push(t)
    }
  }
  attention.sort((a, b) => Number(b.tone === 'decision') - Number(a.tone === 'decision') || (b.stalledSec ?? 0) - (a.stalledSec ?? 0))
  delivered.reverse()
  return { attention, healthyRunning, queued: queuedList, delivered }
}

export function isBotHomeWorktree(tree: Row): boolean {
  const kind = str(tree.workspaceKind).toLowerCase()
  const repo = str(tree.repo).toLowerCase()
  const path = str(tree.path)
  const display = str(tree.displayName).toLowerCase()
  if (/[\\/]\.orca[\\/]bots(?:[\\/]|$)/i.test(path)) return true
  if (kind === 'folder-workspace' && (repo === 'bots' || ['ut', '项目', '项目经理'].includes(display))) return true
  if (repo === 'bots' && ['ut', '项目', '项目经理'].includes(display)) return true
  return false
}

export function isManagerBotWorktree(tree: Row): boolean {
  return str(tree.bot) === '项目经理'
}

type Trace = Pick<CanvasTask, 'branch' | 'headCommit' | 'provider' | 'model' | 'heartbeat' | 'events' | 'step'> & {
  claimedAt: number
  started: number
  verifying: number
  reviewing: number
  verdictAt: number
  lastEventAt: number
  reviewer: string
  reviewModel: string
  baseCommit: string
  dispatchId: string
  timeline: { at: number; text: string }[]
  progressNotes: CanvasMicroAction[]
  reports: ReportHistory
}

// Keep just the fields rendered by the panel. Raw events can contain whole logs and review reports.
export class CanvasHistory {
  cursor = 0
  traces = new Map<string, Trace>()
  reports = new Map<string, ReportHistory>()

  append(events: KernelEvent[]) {
    for (const event of events) {
      if (event.seq <= this.cursor) continue
      this.cursor = event.seq
      const kind = event.eventType, at = event.ts, data = object(event.payload)
      const id = event.taskId || str(data.taskId) || (kind.startsWith('task.') ? event.entityId : '')
      if (!id) continue
      const t: Trace = this.traces.get(id) ?? {
        reports: this.reports.get(id) ?? {}, provider: '', model: '', branch: '', baseCommit: '', headCommit: '', dispatchId: '',
        reviewer: '', reviewModel: '', claimedAt: 0, started: 0, verifying: 0, reviewing: 0, verdictAt: 0,
        lastEventAt: 0, heartbeat: 0, events: [], timeline: [], progressNotes: [], step: 1
      }
      this.traces.set(id, t)
      const delivery = object(data.delivery)
      const report = kind === 'execution.progress' || kind === 'autopilot.message_received'
      const raw = str(data.message) || str(data.summary) || str(data.detail) || str(data.note) || str(data.step) || str(data.text)
      const error = str(data.error) || str(object(data.error).message) || str(data.reason)
      if (kind === 'task.dispatched') t.reports = {}
      if (kind === 'execution.exited') t.reports.exitedAt = at
      const workerWarning = workerBalanceWarning(error || raw) && (report || /^(?:worker|execution)\./.test(kind))
      if (report || error || workerWarning || kind.includes('model')) {
        observe(t.reports, error || raw, at, str(data.botName) || str(data.bot), str(data.model),
          workerWarning || kind.includes('model') || !!(error && data.model), report && !error)
      }
      const to = str(data.toStatus)
      if (at > t.lastEventAt) t.lastEventAt = at
      if (kind === 'task.claimed' || to === 'claimed') {
        t.claimedAt = at
      }
      if (kind === 'task.dispatched' || to === 'running') {
        t.step = 2
        t.started = at
        t.heartbeat = t.verifying = t.reviewing = t.verdictAt = 0
        t.reviewer = t.reviewModel = t.headCommit = ''
        if (kind === 'task.dispatched') t.model = t.provider = t.branch = ''
      }
      if (kind === 'task.verification_started' || to === 'verifying') {
        t.verifying = at
        t.reviewing = t.verdictAt = 0
        t.step = 3
      }
      if (kind === 'verify.review_dispatched' || to === 'reviewing') {
        t.step = 4
        t.reviewing = at
        t.reviewer = providerName(str(data.reviewer) || str(data.provider)) || t.reviewer
        t.reviewModel = str(data.model) || t.reviewModel
      } else {
        t.provider = providerName(str(data.provider)) || t.provider
        if (!report && !error && !kind.includes('model')) t.model = safeText(str(data.model)) || t.model
      }
      if (kind === 'task.verdict_recorded' || kind === 'task.completed' || kind === 'task.failed' ||
        to === 'ready_to_merge' || to === 'merging' || to === 'done') {
        if (!t.verdictAt || at > t.verdictAt) t.verdictAt = at
      }
      if (kind === 'task.delivery_failed' || to === 'merging') t.step = 5
      t.branch = str(delivery.branch) || str(data.branch) || t.branch
      t.baseCommit = str(delivery.baseCommit) || str(data.baseCommit) || t.baseCommit
      t.headCommit = str(delivery.commit) || str(data.headCommit) || str(data.commit) || str(data.integratedHead) || t.headCommit
      t.dispatchId = str(delivery.dispatchId) || str(data.dispatchId) || t.dispatchId
      if (t.dispatchId) {
        const ids = this.dispatches.get(id) ?? new Set<string>()
        ids.add(t.dispatchId)
        this.dispatches.set(id, ids)
      }
      if (kind === 'lease.heartbeat') t.heartbeat = at
      let text = kind === 'task.transitioned' ? '转为' + (labels[to] || '等待处理') : eventLabels[kind]
      if (!text) continue
      if (kind === 'task.dispatched') text += ' ' + (t.model || t.provider)
      if (kind === 'verify.review_dispatched') text += ' ' + (t.reviewModel || t.reviewer)
      // Capture rich micro-action detail when payload carries progress/summary text.
      const richRaw = report ? raw : ''
      if (kind !== 'lease.heartbeat') {
        const noteText = cleanMicroText(richRaw || text, 130)
        if (noteText) {
          if (!isReadOnlyMicroAction(noteText)) {
            const existingIdx = t.progressNotes.findIndex(n => n.text === noteText)
            if (existingIdx >= 0) t.progressNotes.splice(existingIdx, 1)
          }
          t.progressNotes.unshift({ at, text: noteText })
          if (t.progressNotes.length > 16) t.progressNotes.length = 16
        }
      }
      // Existing compact event ring (capped at 10).
      if (t.events[0]?.text === text) t.events.shift()
      t.events.unshift({ at, text })
      t.events.length = Math.min(t.events.length, 10)
      // Rich drawer timeline (up to 20 meaningful milestones, folding heartbeats so they never spam).
      if (kind === 'lease.heartbeat') {
        const hbIndex = t.timeline.findIndex(item => item.text === text)
        if (hbIndex >= 0) t.timeline.splice(hbIndex, 1)
        t.timeline.unshift({ at, text })
      } else {
        const nonHbTop = t.timeline.find(item => item.text !== eventLabels['lease.heartbeat'])
        if (nonHbTop && nonHbTop.text === text) {
          nonHbTop.at = at
        } else {
          t.timeline.unshift({ at, text })
        }
      }
      if (t.timeline.length > 20) t.timeline.length = 20
    }
  }

  readonly dispatches = new Map<string, Set<string>>()
}

export function actionsFor(status: string): CanvasAction[] {
  if (terminal.has(status)) return []
  if (status === 'queued') return ['pause', 'defer', 'cancel']
  if (status === 'rework_queued') return ['pause', 'defer']
  if (status === 'paused') return ['resume', 'cancel']
  if (status === 'needs_decision') return ['pause', 'cancel']
  if (status === 'ready_to_merge') return ['pause']
  // Leased statuses (claimed, running, verifying, reviewing, merging) hold an autopilot lease;
  // external HTTP pause/cancel are rejected with 409 by agent-kernel state machine.
  return []
}

export function isProbeTask(task: Pick<KernelTask, 'id' | 'title'>): boolean {
  const id = task.id.trim().toLowerCase()
  const title = task.title.trim()
  return id.startsWith('probe-') || /\bread-only\b/i.test(title) || /只读冒烟/.test(title)
}

function stripNoise(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line &&
      !/^\s*at\s+[\w$.<>[\]]+\s*\(/.test(line) &&
      !/^\s*(?:Traceback|File\s+"[^"]+",\s*line\s+\d+|(?:Type|Reference|Syntax|Range|Assertion)?Error:)/.test(line) &&
      !/^[-*]\s*source_test_refs\s*:/i.test(line))
  let text = lines.join(' ')
  text = text
    .replace(/^\[[^\]]{1,48}\]\s*/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(?:\*\*|__|~~|`+)/g, '')
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/g, '')
    // Strip internal worker dispatch boilerplate, branch / commit hashes / UUIDs / file paths
    .replace(/任务\s*(?:`?(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|task_[a-z0-9_-]+|[a-z0-9][a-z0-9._-]{3,})`?\s*)?的\s*worker(?:\s*[（(][^）)\r\n]*[)）])?\s*(?:请求(?:人工)?(?:处理|协助|介入|确认)|提问|上报(?:异常|告警))?[。！!：:，,]?\s*/gi, '')
    .replace(/[（(]?\s*\bdispatch\s*[:：]?\s*`?ctx_[a-z0-9_-]+`?\s*[)）]?[，,、;；]?/gi, '')
    .replace(/\bctx_[a-z0-9_-]{6,}\b/gi, '')
    .replace(/\bstructworker_[a-z0-9_-]+\b/gi, '')
    .replace(/(?:分支|branch)\s*[:：]?\s*[a-z0-9._-]+\/[a-z0-9._/-]*\s*[，,、;；]?/gi, '')
    .replace(/(?:分支\s*)?(?:ak|kernel)[/-][0-9a-z._/-]{4,}\s*[，,、]?/gi, '')
    .replace(/(?:提交|commit)\s*[0-9a-f]{7,40}(?:\.{2,3}[0-9a-f]{7,40})?\b\s*[，,、]?/gi, '')
    .replace(/\b[0-9a-f]{7,40}\.{2,3}[0-9a-f]{7,40}\b/gi, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b[0-9a-f]{16,40}\b/gi, '')
    .replace(/['"]?[A-Za-z]:\\[^\s'"`),;，。]+['"]?/g, '')
    .replace(/(?:[A-Za-z]:)?(?:\/|\\)[\w./\\-]+\.[a-zA-Z0-9]{1,8}(?::\d+(?::\d+)?)?/g, '')
    .replace(/\b(?:apps|packages|src|lib|test|tests|dist|node_modules)\/[\w./-]+(?::\d+(?::\d+)?)?/gi, '')
    .replace(/[（(]\s*[，,、;；:：.\-]*\s*[)）]/g, '')
    .replace(/\s*[，,、;；]\s*(?=[，,、;；。！？?!]|$)/g, '')
    .replace(/^[，,、;；:：\s-]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text
}

const hasChinese = (text: string) => /[\u4e00-\u9fff]/.test(text)

export function summarizeDecisionReason(decision: Pick<KernelDecision, 'title' | 'question' | 'contextMd'>): string {
  const formattedQ = formatKernelDecisionQuestion(str(decision.question))
  if (formattedQ.translated && formattedQ.question) return short(formattedQ.question, 60)
  const question = stripNoise(formattedQ.question)
  const title = stripNoise(str(decision.title))
  const titlePrefix = title.split(/[：:]/)[0]?.trim() || title
  if (question && hasChinese(question) && [...question].length >= 6) {
    if ([...question].length <= 14 && titlePrefix && hasChinese(titlePrefix) && !question.includes(titlePrefix)) {
      return short(titlePrefix + '：' + question, 60)
    }
    return short(question, 60)
  }
  if (title && hasChinese(title)) return short(title, 60)
  const context = stripNoise(str(decision.contextMd))
  if (context && hasChinese(context)) {
    const firstSentence = context.split(/[。！？]/)[0]?.trim() || context
    return short(firstSentence, 60)
  }
  const fallback = question || title || context
  return fallback ? short(fallback, 60) : '需要你确认下一步方案'
}

export function summarizeWaitingNote(raw: string): string {
  const cleaned = stripNoise(raw)
    .replace(/[（(]\s*(?:msg_)?[0-9a-f]{6,16}\s*[)）]/gi, '')
    .replace(/[；;][^；;。]*(?:唤醒|兜底提醒|兜底|提醒|回查)[^。]*。?$/g, '')
    .replace(/[（(][^）)]*(?:无新回复|无新动作|回查|提醒|兜底)[^）)]*[)）]/g, '')
    .replace(/[（(]\s*[)）]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[，,、;；]+$/, '')
    .trim()
  return cleaned ? short(cleaned, 56) : ''
}

function decisionSummary(decision: KernelDecision): CanvasDecisionInfo {
  const options = kernelReplies(decision.options, decision.recommendedOption).map(r => r.label)
  const formattedQ = formatKernelDecisionQuestion(decision.question)
  return {
    id: decision.id,
    title: stripNoise(decision.title) || decision.title,
    question: formattedQ.question,
    reason: summarizeDecisionReason(decision),
    ...(str(decision.contextMd) ? { contextMd: str(decision.contextMd) } : {}),
    options
  }
}

function translateCheckDetail(detail: string): string {
  const trimmed = detail.trim()
  if (!trimmed) return ''
  for (const [pattern, zh] of CHECK_DETAIL_ZH) {
    if (pattern.test(trimmed)) return zh
  }
  return short(trimmed.replace(/\s+/g, ' '), 160)
}

export function sanitizeReviewSummary(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line &&
      !/^REVIEW_DECISION\s*=\s*(?:APPROVE|REJECT)\b/i.test(line) &&
      !/^[-*]\s*Reviewer\s*:\s*[\w.-]+$/i.test(line))
    .map(line => line
      .replace(/\bREVIEW_DECISION\s*=\s*(?:APPROVE|REJECT)\b/gi, '')
      .replace(/^[-*]\s*Reviewer\s*:\s*/i, '')
      .trim())
    .filter(Boolean)
  const text = lines.join('\n').trim()
  return text ? short(text, 1600) : ''
}

export function parseVerdictEvidence(evidence: KernelVerdictEvidence | null | undefined): {
  baseCommit?: string
  headCommit?: string
  branch?: string
  dispatchId?: string
  checks?: CanvasCheckItem[]
  commandStats?: CanvasCommandStats
  review?: CanvasReviewInfo
} {
  if (!evidence || typeof evidence !== 'object') return {}
  const baseCommit = str(evidence.baseCommit) || undefined
  const headCommit = str(evidence.headCommit) || undefined
  const branch = str(evidence.branch) || undefined
  const dispatchId = str(evidence.dispatchId) || undefined

  let checks: CanvasCheckItem[] | undefined
  if (Array.isArray(evidence.checks) && evidence.checks.length > 0) {
    const byId = new Map<string, CanvasCheckItem>()
    const extra: CanvasCheckItem[] = []
    for (const raw of evidence.checks) {
      const id = str(raw?.id)
      if (!id) continue
      const statusRaw = str(raw.status).toLowerCase()
      const status: CanvasCheckItem['status'] = ['passed', 'ok', 'approved', 'pass'].includes(statusRaw) ? 'passed'
        : ['failed', 'fail', 'rejected', 'error'].includes(statusRaw) ? 'failed'
        : ['skipped', 'not_run', 'pending', 'na'].includes(statusRaw) ? 'skipped' : 'unknown'
      const paths = Array.isArray(raw.paths) ? raw.paths.map(str).filter(Boolean).slice(0, 5) : []
      const item: CanvasCheckItem = {
        id,
        label: CHECK_LABELS[id] || id,
        status,
        detail: translateCheckDetail(str(raw.detail)),
        ...(paths.length ? { paths } : {})
      }
      if (Object.hasOwn(CHECK_LABELS, id)) byId.set(id, item)
      else extra.push(item)
    }
    const ordered: CanvasCheckItem[] = []
    for (const id of CHECK_ORDER) {
      const hit = byId.get(id)
      if (hit) ordered.push(hit)
    }
    ordered.push(...extra)
    if (ordered.length) checks = ordered
  }

  let commandStats: CanvasCommandStats | undefined
  if (Array.isArray(evidence.commands) && evidence.commands.length > 0) {
    let passed = 0, failed = 0, timedOut = 0, testsExecuted = 0
    const items: CanvasCommandStats['items'] = []
    for (const cmd of evidence.commands) {
      const exitCode = typeof cmd?.exitCode === 'number' && Number.isFinite(cmd.exitCode) ? cmd.exitCode : null
      const isTimeout = cmd?.timedOut === true
      const ok = exitCode === 0 && !isTimeout
      if (ok) passed++
      else failed++
      if (isTimeout) timedOut++
      const executed = Math.max(0, Math.floor(num(cmd?.testRun?.executed)))
      testsExecuted += executed
      if (items.length < 12) {
        const bin = str(cmd?.file).split(/[/\\]/).pop() || str(cmd?.file) || 'cmd'
        const args = Array.isArray(cmd?.args) ? cmd.args.map(str).filter(Boolean).slice(0, 5) : []
        items.push({
          command: short([bin, ...args].join(' '), 96),
          ok,
          exitCode,
          timedOut: isTimeout,
          testsExecuted: executed
        })
      }
    }
    commandStats = { total: evidence.commands.length, passed, failed, timedOut, testsExecuted, items }
  }

  let review: CanvasReviewInfo | undefined
  if (evidence.review && typeof evidence.review === 'object') {
    const summary = sanitizeReviewSummary(str(evidence.review.summary))
    const reviewerProvider = providerName(str(evidence.review.reviewerProvider))
    const authorProvider = providerName(str(evidence.review.authorProvider))
    const status = str(evidence.review.status).toLowerCase()
    if (summary || reviewerProvider || status) {
      review = { status, authorProvider, reviewerProvider, summary }
    }
  }

  return { baseCommit, headCommit, branch, dispatchId, checks, commandStats, review }
}

function parseTaskSpec(spec: KernelTask['spec']): CanvasTaskSpec | undefined {
  if (!spec || typeof spec !== 'object') return undefined
  const kind = str(spec.kind) || undefined
  const goalRaw = str(spec.goal) || str(spec.description)
  const goal = goalRaw ? short(goalRaw, 1800) : undefined
  const acceptance = Array.isArray(spec.acceptance)
    ? spec.acceptance.map(v => short(str(v), 500)).filter(Boolean).slice(0, 12)
    : []
  const constraints = Array.isArray(spec.constraints)
    ? spec.constraints.map(v => short(str(v), 500)).filter(Boolean).slice(0, 10)
    : []
  if (!kind && !goal && !acceptance.length && !constraints.length) return undefined
  return {
    ...(kind ? { kind } : {}),
    ...(goal ? { goal } : {}),
    ...(acceptance.length ? { acceptance } : {}),
    ...(constraints.length ? { constraints } : {})
  }
}

function botItemWaitText(item: Row): string {
  return safeText(str(item.waitingNote) || str(object(item.wait).text) || str(item.note))
}

function mentionsTaskPrefix(haystack: string, taskId: string): boolean {
  const trimmed = taskId.trim().toLowerCase()
  if (trimmed.length < 8) return false
  const prefix = trimmed.slice(0, 8)
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![0-9a-z])${escaped}(?![0-9a-z])`, 'i').test(haystack)
}

function projectAliases(row: { id: string; name: string }, group?: Project): string[] {
  const raw = [
    row.id, row.name, group?.name, group?.botProjectName,
    ...(group?.repos.map(r => r.name) ?? []),
    ...(group?.kernelProjectIds ?? [])
  ]
  return [...new Set(raw.map(v => str(v).toLowerCase()).filter(v => v.length >= 2))]
}

function hasBotNeedsYouForProject(aliases: string[], needsYouItems: Row[], projectDecisionIds: Set<string>): boolean {
  for (const item of needsYouItems) {
    const decisionId = str(item.decisionId)
    if (decisionId && projectDecisionIds.has(decisionId)) return true
    const hay = [str(item.title), str(object(item.chat).title), str(item.projectName)].join(' ').toLowerCase()
    if (hay && aliases.some(alias => hay.includes(alias))) return true
  }
  return false
}

type ParsedWorktree = {
  raw: Row
  worktreeId: string
  repo: string
  displayName: string
  branch: string
  path: string
  bot: string
  status: string
  isWorking: boolean
  isIdleLive: boolean
  isArchived: boolean
  lastActivityAt: number
  createdAt: number
  provider: string
  sessionAddress: string
  terminalHandle: string
  title: string
  microActions: CanvasMicroAction[]
  promptText: string
}

function isMonitoringOnlyAgent(agent: Row): boolean {
  const mainState = str(object(agent.mainAgent).state).toLowerCase()
  const actStatus = str(object(agent.activity).status).toLowerCase()
  return mainState === 'done' && actStatus === 'monitoring'
}

function parseWorktree(tree: Row): ParsedWorktree {
  const worktreeId = str(tree.worktreeId) || str(tree.id)
  const repo = str(tree.repo)
  const displayName = str(tree.displayName)
  const branch = str(tree.branch).replace(/^refs\/heads\//, '')
  const path = str(tree.path)
  const bot = str(tree.bot)
  const status = str(tree.status).toLowerCase()
  const agents = rows(tree.agents)
  const workingAgents = agents.filter(a => str(a.state).toLowerCase() === 'working' && !isMonitoringOnlyAgent(a))
  const sortedAgents = [...agents].sort((a, b) => Math.max(num(b.updatedAt), num(object(b.mainAgent).stateStartedAt)) - Math.max(num(a.updatedAt), num(object(a.mainAgent).stateStartedAt)))
  const primaryAgent = workingAgents[0] ?? sortedAgents[0]
  const terminals = rows(tree.terminals)
  const liveTerminal = terminals.find(t => str(t.status).toLowerCase() === 'running') ?? terminals[0]
  const terminalHandle = str(liveTerminal?.handle) || str(tree.terminalHandle)
  const liveTerminalCount = Math.max(num(tree.liveTerminalCount), terminals.filter(t => str(t.status).toLowerCase() === 'running').length)
  const isWorking = workingAgents.length > 0 || (status === 'working' && !agents.some(isMonitoringOnlyAgent))
  const agentState = str(primaryAgent?.state).toLowerCase()
  const isIdleLive = !isWorking && (liveTerminalCount > 0 || agentState === 'idle' || agentState === 'waiting')
  const lastActivityAt = Math.max(
    num(tree.lastOutputAt),
    num(tree.lastActivityAt),
    ...agents.map(a => Math.max(num(a.updatedAt), num(object(a.mainAgent).stateStartedAt)))
  )
  const createdAt = num(tree.createdAt) || lastActivityAt
  const provider = providerName(str(primaryAgent?.agentType))
  const sessionAddress = str(primaryAgent?.address) || (str(primaryAgent?.orcaSessionId) ? 'orca_session_id:' + str(primaryAgent?.orcaSessionId) : '')
  const rawTitle = str(primaryAgent?.taskTitle) || str(primaryAgent?.conversationName) || str(primaryAgent?.displayName) || displayName || branch || '临时会话'
  const title = cleanMicroText(rawTitle, 90) || displayName || '临时会话'
  const promptText = [str(primaryAgent?.prompt), rawTitle, branch, displayName].filter(Boolean).join(' ')

  const microActions: CanvasMicroAction[] = []
  const pushMicro = (at: number, raw: string) => {
    const text = cleanMicroText(raw, 130)
    if (!text || microActions.some(m => m.text === text)) return
    microActions.push({ at: at || lastActivityAt, text })
  }
  if (primaryAgent) {
    const aAt = Math.max(num(primaryAgent.updatedAt), lastActivityAt)
    const lastMsg = str(primaryAgent.lastAssistantMessage)
    if (lastMsg) pushMicro(aAt, lastMsg)
    const tool = str(primaryAgent.toolName)
    const toolIn = str(primaryAgent.toolInput)
    if (isWorking && tool) {
      pushMicro(aAt, toolIn ? `执行 ${tool}：${short(toolIn, 80)}` : `正在调用工具 ${tool}`)
    }
  }
  const previewLines = stripAnsi(str(tree.preview)).split('\n').map(l => l.trim()).filter(Boolean)
  for (const line of previewLines.slice(-2).reverse()) {
    pushMicro(num(tree.lastOutputAt) || lastActivityAt, line)
  }

  return {
    raw: tree,
    worktreeId,
    repo,
    displayName,
    branch,
    path,
    bot,
    status,
    isWorking,
    isIdleLive,
    isArchived: tree.isArchived === true,
    lastActivityAt,
    createdAt,
    provider,
    sessionAddress,
    terminalHandle,
    title,
    microActions: microActions.slice(0, 3),
    promptText
  }
}

export type DescribeTaskOptions = {
  backgroundHandled?: boolean
  backgroundNote?: string
  environment?: string
  matchedWorktree?: ParsedWorktree
  reworkGuide?: CanvasReworkGuide
}

function computeKernelStageTimings(
  task: KernelTask,
  trace: Trace | undefined,
  step: CanvasTask['step'],
  tone: CanvasTask['tone'],
  stalled: boolean,
  deliveredAt: string,
  now: number
): CanvasStageItem[] {
  const isTerminal = terminal.has(task.status)
  const claimedAt = trace?.claimedAt || 0
  const started = trace?.started || 0
  const verifying = trace?.verifying || 0
  const reviewing = trace?.reviewing || 0
  const verdictAt = trace?.verdictAt || 0

  const stageEntry = (
    key: CanvasStageItem['key'],
    label: string,
    state: CanvasStageItem['state'],
    ms?: number,
    customText?: string
  ): CanvasStageItem => {
    const validMs = typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : undefined
    return {
      key,
      label,
      state,
      ...(validMs !== undefined ? { durationMs: validMs, durationText: compactDuration(validMs, state !== 'pending' && validMs < 3600_000) } : {}),
      ...(customText ? { durationText: customText } : {})
    }
  }

  // 1. 派发 (claimed -> dispatched)
  let dispatchItem: CanvasStageItem
  if (claimedAt && started && started >= claimedAt) {
    dispatchItem = stageEntry('dispatch', '派发', 'done', started - claimedAt)
  } else if (task.status === 'claimed') {
    dispatchItem = stageEntry('dispatch', '派发', stalled ? 'stalled' : 'active', Math.max(0, now - (claimedAt || task.updatedAt)))
  } else if (step >= 2 || started > 0) {
    dispatchItem = stageEntry('dispatch', '派发', 'done')
  } else {
    dispatchItem = stageEntry('dispatch', '派发', 'pending')
  }

  // 2. 编码 (dispatched -> verification_started / now)
  let codingItem: CanvasStageItem
  if (started > 0) {
    if (verifying >= started) {
      codingItem = stageEntry('coding', '编码', 'done', verifying - started)
    } else if (task.status === 'running') {
      codingItem = stageEntry('coding', '编码', stalled ? 'stalled' : 'active', Math.max(0, now - started))
    } else if (step >= 3 || isTerminal || task.status === 'needs_decision') {
      const endTs = verdictAt >= started ? verdictAt : task.updatedAt >= started ? task.updatedAt : started
      codingItem = stageEntry('coding', '编码', 'done', endTs - started)
    } else {
      codingItem = stageEntry('coding', '编码', 'pending')
    }
  } else if (task.status === 'running') {
    codingItem = stageEntry('coding', '编码', stalled ? 'stalled' : 'active', Math.max(0, now - task.updatedAt))
  } else if (step >= 3) {
    codingItem = stageEntry('coding', '编码', 'done')
  } else {
    codingItem = stageEntry('coding', '编码', 'pending')
  }

  // 3. 验货 (verification_started -> review_dispatched / verdict / now)
  let verifyItem: CanvasStageItem
  if (verifying > 0) {
    if (reviewing >= verifying) {
      verifyItem = stageEntry('verify', '验货', 'done', reviewing - verifying)
    } else if (verdictAt >= verifying) {
      verifyItem = stageEntry('verify', '验货', 'done', verdictAt - verifying)
    } else if (task.status === 'verifying' && step === 3) {
      verifyItem = stageEntry('verify', '验货', stalled ? 'stalled' : 'active', Math.max(0, now - verifying))
    } else if (step >= 4 || task.status === 'done' || task.status === 'needs_decision') {
      verifyItem = stageEntry('verify', '验货', 'done', Math.max(0, task.updatedAt - verifying))
    } else {
      verifyItem = stageEntry('verify', '验货', 'pending')
    }
  } else if (task.status === 'verifying' && step === 3) {
    verifyItem = stageEntry('verify', '验货', stalled ? 'stalled' : 'active', Math.max(0, now - task.updatedAt))
  } else if (step >= 4) {
    verifyItem = stageEntry('verify', '验货', 'done')
  } else {
    verifyItem = stageEntry('verify', '验货', 'pending')
  }

  // 4. 审查 (review_dispatched -> verdict / now)
  let reviewItem: CanvasStageItem
  if (reviewing > 0) {
    if (verdictAt >= reviewing) {
      reviewItem = stageEntry('review', '审查', 'done', verdictAt - reviewing)
    } else if (step === 4 && tone === 'running') {
      reviewItem = stageEntry('review', '审查', stalled ? 'stalled' : 'active', Math.max(0, now - reviewing))
    } else if (step >= 5 || task.status === 'done' || task.status === 'needs_decision') {
      reviewItem = stageEntry('review', '审查', 'done', Math.max(0, task.updatedAt - reviewing))
    } else {
      reviewItem = stageEntry('review', '审查', 'pending')
    }
  } else if (step === 4 && tone === 'running') {
    reviewItem = stageEntry('review', '审查', stalled ? 'stalled' : 'active', Math.max(0, now - task.updatedAt))
  } else if (step >= 5) {
    reviewItem = stageEntry('review', '审查', 'done')
  } else {
    reviewItem = stageEntry('review', '审查', 'pending')
  }

  // 5. 交付
  let deliverItem: CanvasStageItem
  if (task.status === 'done') {
    deliverItem = stageEntry('deliver', '交付', 'done', undefined, deliveredAt || undefined)
  } else if (task.status === 'merging' || task.status === 'ready_to_merge') {
    deliverItem = stageEntry('deliver', '交付', stalled ? 'stalled' : 'active')
  } else {
    deliverItem = stageEntry('deliver', '交付', 'pending')
  }

  return [dispatchItem, codingItem, verifyItem, reviewItem, deliverItem]
}

function kernelParent(task: KernelTask) {
  return str(task.parentTaskId ?? task.parent_task_id ?? task.fanoutParentId ?? task.spec?.parentTaskId).trim()
}

export function describeTask(
  task: KernelTask,
  trace: Trace | undefined,
  now: number,
  decisionInput: boolean | KernelDecision | undefined,
  options: DescribeTaskOptions = {}
): CanvasTask {
  const { status, id, title, projectId } = task
  const decisionObj = decisionInput && typeof decisionInput === 'object' ? decisionInput : undefined
  const hasDecision = Boolean(decisionInput)
  const decisionInfo = decisionObj ? decisionSummary(decisionObj) : undefined
  const step = status === 'done' || status === 'merging' || status === 'ready_to_merge' ? 5
    : status === 'reviewing' || (status === 'verifying' && trace?.step === 4) ? 4
    : status === 'verifying' ? 3 : status === 'running' ? 2
    : queued.has(status) || status === 'claimed' ? 1 : trace?.step ?? 1

  const isPaused = status === 'paused'
  const isTerminal = terminal.has(status)
  const backgroundHandled = !isPaused && !isTerminal && options.backgroundHandled === true
  const needsOwnerDecision = !isPaused && !isTerminal && !backgroundHandled && (hasDecision || status === 'needs_decision')

  const tone: CanvasTask['tone'] = needsOwnerDecision ? 'decision'
    : status === 'done' ? 'done'
    : isTerminal ? 'failed'
    : isPaused || backgroundHandled ? 'paused'
    : running.has(status) ? 'running'
    : queued.has(status) ? 'queued'
    : 'paused'

  const label = tone === 'decision' ? '等你拍板'
    : backgroundHandled ? '后台处理中'
    : isPaused ? '已暂停'
    : step === 4 && tone === 'running' ? '审查中'
    : labels[status] || '等待处理'

  const evidence = parseVerdictEvidence(task.verdictEvidence)
  const spec = parseTaskSpec(task.spec)
  const verifyProfile: VerifyProfile = task.spec?.verifyProfile === 'fast' ? 'fast' : 'standard'
  const workflowMode = resolveTaskWorkflowMode(task)
  const blockedBy = Array.isArray(task.blockedBy) ? task.blockedBy.filter((b): b is string => typeof b === 'string' && b.trim().length > 0) : []
  const parentTaskId = kernelParent(task)
  const rawDepth = task.fanoutDepth ?? task.fanout_depth ?? task.spec?.fanoutDepth
  const fanoutDepth = typeof rawDepth === 'number' && Number.isFinite(rawDepth) && rawDepth >= 0 ? Math.floor(rawDepth) : undefined
  const wt = options.matchedWorktree
  const provider = (step === 4 ? (trace?.reviewer || evidence.review?.reviewerProvider) : (trace?.provider || wt?.provider || providerName(str(task.spec?.provider)))) || ''
  const model = (step === 4 ? trace?.reviewModel : trace?.model) || ''
  const branch = trace?.branch || evidence.branch || wt?.branch || ''
  const baseCommit = trace?.baseCommit || evidence.baseCommit || ''
  const headCommit = trace?.headCommit || evidence.headCommit || ''
  const dispatchId = trace?.dispatchId || evidence.dispatchId || ''
  const heartbeat = trace?.heartbeat || 0
  const lastActivityAt = Math.max(heartbeat, trace?.lastEventAt || 0, wt?.lastActivityAt || 0, task.updatedAt || 0)
  const stalledSec = lastActivityAt > 0 ? Math.max(0, Math.floor((now - lastActivityAt) / 1000)) : 0
  const stalled = tone === 'running' && lastActivityAt > 0 && (now - lastActivityAt >= STALL_THRESHOLD_MS)
  const end = isTerminal || isPaused ? task.updatedAt : now
  const elapsed = duration(end - (queued.has(status) ? task.createdAt : trace?.started || task.createdAt))
  const backgroundNote = backgroundHandled ? (options.backgroundNote || '') : undefined

  let detail = label
  if (tone === 'decision') {
    detail = decisionInfo?.reason || '需要你确认下一步方案'
  } else if (backgroundHandled) {
    detail = '后台处理中 · 无需你操作'
  } else if (isPaused) {
    detail = '已暂挂 · 暂无需你操作'
  } else if (tone === 'done') {
    detail = time(end, now) + ' 已交付' + (branch ? '分支 ' + branch : '')
  } else if (tone === 'failed') {
    detail = time(end, now) + ' 任务' + label
  } else if (tone === 'queued') {
    detail = (status === 'rework_queued' ? '等待返工' : '等待调度') + '（已排队 ' + elapsed + '）'
  } else if (tone === 'running') {
    if (step === 2) detail = (provider ? provider + ' ' : '') + '编码中' +
      (heartbeat ? '（心跳 ' + duration(now - heartbeat) + '前）' : '（已运行 ' + elapsed + '）')
    if (step === 3) detail = '离线验收中（已运行 ' + duration(now - (trace?.verifying || task.updatedAt)) + '）'
    if (step === 4) detail = (provider ? provider + ' ' : '') + '跨模型审查中'
    if (step === 5) detail = '正在合并交付（已运行 ' + elapsed + '）'
    if (step === 1) detail = '内核已领取，准备派发'
  }
  const dependencies = task.dependsOn ?? task.spec?.dependsOn
  const predecessors = Array.isArray(dependencies) ? dependencies.filter(dep => typeof dep === 'string') : []
  if (blockedBy.length && tone === 'queued') detail = `等待前置 ${blockedBy.length} 单完成`
  else if (predecessors.length && tone === 'queued') detail = '等待前序任务完成'
  const deliveredAt = tone === 'done' || tone === 'failed' ? time(end, now) : ''
  const events = trace?.events.slice() ?? []
  const timeline = trace?.timeline.slice() ?? []
  const stageTimings = computeKernelStageTimings(task, trace, step, tone, stalled, deliveredAt, now)

  const microActions: CanvasMicroAction[] = []
  const pushMicro = (m: CanvasMicroAction) => {
    if (!m.text) return
    if (!isReadOnlyMicroAction(m.text) && microActions.some(x => x.text === m.text)) return
    microActions.push(m)
  }
  for (const m of wt?.microActions ?? []) pushMicro(m)
  for (const m of trace?.progressNotes ?? []) pushMicro(m)
  if (microActions.length === 0 && events.length > 0) {
    for (const ev of events.filter(e => e.text !== eventLabels['lease.heartbeat']).slice(0, 3)) {
      pushMicro(ev)
    }
  }
  const collapsedMicro = collapseMicroActions(microActions, 3)

  return {
    id, title, projectId, status, step, label, tone, detail,
    source: 'kernel',
    ...(!isTerminal && task.spec?.lane === 'express' && { lane: 'express' as const }),
    verifyProfile,
    workflowMode,
    priority: task.priority,
    ...(parentTaskId ? { parentTaskId } : {}),
    ...(fanoutDepth !== undefined ? { fanoutDepth } : {}),
    ...(blockedBy.length ? { blockedBy } : {}),
    ...(backgroundNote ? { backgroundNote } : {}),
    ...(backgroundHandled ? { backgroundHandled: true } : {}),
    ...(decisionInfo ? { decision: decisionInfo } : {}),
    deliveredAt,
    ...(tone === 'done' || tone === 'failed' ? { deliveredAtMs: end } : {}),
    elapsed, provider, model, branch,
    ...(baseCommit ? { baseCommit } : {}),
    headCommit,
    ...(dispatchId ? { dispatchId } : {}),
    ...(wt?.worktreeId ? { workspace: wt.worktreeId } : {}),
    ...(wt?.sessionAddress ? { sessionAddress: wt.sessionAddress } : {}),
    ...(wt?.terminalHandle ? { terminalHandle: wt.terminalHandle } : {}),
    ...(options.environment ? { environment: options.environment } : {}),
    ...(typeof task.reworkCount === 'number' ? { reworkCount: task.reworkCount } : {}),
    ...(typeof task.maxRework === 'number' ? { maxRework: task.maxRework } : {}),
    ...(spec ? { spec } : {}),
    ...(evidence.checks ? { checks: evidence.checks } : {}),
    ...(evidence.commandStats ? { commandStats: evidence.commandStats } : {}),
    ...(evidence.review ? { review: evidence.review } : {}),
    heartbeat,
    ...(lastActivityAt > 0 ? { lastActivityAt, stalledSec } : {}),
    ...(stalled ? { stalled: true } : {}),
    stageTimings,
    ...(collapsedMicro.length ? { microActions: collapsedMicro } : {}),
    ...(options.reworkGuide ? { reworkGuide: options.reworkGuide } : {}),
    events,
    ...(timeline.length ? { timeline } : {}),
    actions: actionsFor(status), predecessors
  }
}

function botItemIdentity(item: Row, owner: string): string {
  return str(item.uid) || (owner + ':' + String(item.number ?? str(item.title)))
}

function botCanvasTaskId(item: Row, source: CanvasSource) {
  const number = Number(item.number)
  return `bot:${source}:${Number.isSafeInteger(number) && number > 0
    ? number : str(item.uid) || safeText(str(item.title)) || '待办事项'}`
}

function botStatusOf(item: Row): string {
  const s = str(item.status).toLowerCase()
  return s === 'needs-you' ? 'needs_you' : s
}

function botItemTimestamp(item: Row): number {
  return Math.max(num(item.updatedAt), num(item.lastActivityAt), num(item.closedAt), num(item.createdAt))
}

function extractBotWorkers(item: Row): CanvasWorkerSummary[] {
  const workers: CanvasWorkerSummary[] = []
  for (const link of rows(item.links)) {
    if (link.kind !== 'dispatch') continue
    const state = str(link.state) || 'working'
    const agent = providerName(str(link.agent) || 'Worker')
    const dispatchId = str(link.latest) || str(link.ref) || undefined
    const title = safeText(str(link.title)) || undefined
    const workspace = str(object(link.pr).worktreeId) || str(link.worktreeId) || undefined
    workers.push({ agent, state, ...(dispatchId ? { dispatchId } : {}), ...(title ? { title } : {}), ...(workspace ? { workspace } : {}) })
  }
  return workers
}

function describeBotItem(
  item: Row,
  owner: string,
  source: CanvasSource,
  laneProjectId: string,
  now: number,
  matchedWorktree?: ParsedWorktree
): CanvasTask {
  const status = botStatusOf(item)
  const number = Number(item.number)
  const validNum = Number.isSafeInteger(number) && number > 0 ? number : undefined
  const title = safeText(str(item.title)) || (validNum ? `${owner} #${validNum}` : '待办事项')
  const id = botCanvasTaskId(item, source)
  const createdAt = num(item.createdAt) || botItemTimestamp(item) || now
  const updatedAt = botItemTimestamp(item) || createdAt
  const closedAt = num(item.closedAt) || updatedAt
  const doneMeans = str(item.doneMeans)
  const description = safeText(str(item.description))
  const closeNote = safeText(str(item.closeNote))
  const waitRaw = botItemWaitText(item)
  const waitSummary = summarizeWaitingNote(waitRaw)
  const workers = extractBotWorkers(item)
  const activeWorkers = workers.filter(w => w.state === 'working' || w.state === 'running')
  const latestDispatch = activeWorkers[0] ?? workers[0]
  const provider = latestDispatch?.agent || matchedWorktree?.provider || ''
  const chatId = str(object(item.chat).id) || undefined
  const events: { at: number; text: string }[] = []
  if (createdAt) events.push({ at: createdAt, text: `${owner} 创建待办` })
  for (const link of rows(item.links)) {
    if (link.kind !== 'dispatch') continue
    const at = num(link.settledAt) || num(link.startedAt) || updatedAt
    const agent = providerName(str(link.agent) || 'Worker')
    const stateText = str(link.state) === 'completed' ? '已完成' : str(link.state) === 'working' ? '执行中' : str(link.state) || '已派发'
    const subject = safeText(str(object(link.report).subject))
    events.push({ at, text: `${agent} ${stateText}${subject ? '：' + short(subject, 48) : ''}` })
  }
  if (status === 'waiting' && waitSummary) {
    events.push({ at: num(object(item.wait).at) || updatedAt, text: '等待外部：' + waitSummary })
  }
  if (status === 'done') {
    events.push({ at: closedAt, text: closeNote ? '已完成：' + short(closeNote, 56) : '已标记完成' })
  }
  events.sort((a, b) => b.at - a.at)
  const trimmedEvents = events.slice(0, 20)

  let tone: CanvasTask['tone'] = 'paused'
  let label = '等待外部'
  let step: CanvasTask['step'] = 2
  let detail = waitSummary || '等待外部进展'
  let decision: CanvasDecisionInfo | undefined

  if (status === 'in_progress') {
    tone = 'running'
    label = '进行中'
    step = 2
    if (activeWorkers.length) {
      detail = `${activeWorkers.length} 个 Worker 执行中（${activeWorkers.map(w => w.agent).join(' / ')}）`
    } else if (matchedWorktree?.isWorking) {
      detail = `${matchedWorktree.provider || 'Worker'} 在 ${matchedWorktree.displayName || '工作区'} 推进中`
    } else if (doneMeans) {
      detail = short(doneMeans, 60)
    } else {
      detail = `${owner} 推进中`
    }
  } else if (status === 'needs_you') {
    tone = 'decision'
    label = '等你拍板'
    step = 3
    const parsed = parseQuestion(item.question, title, description)
    detail = short(parsed.question || title, 60)
    decision = {
      id: str(item.decisionId) || `bot:${owner}:${validNum ?? id}`,
      title: stripNoise(title) || title,
      question: parsed.question,
      reason: short(parsed.question, 60),
      ...(parsed.summary ? { contextMd: parsed.summary } : {}),
      options: parsed.replies.map(r => r.label)
    }
  } else if (status === 'planned') {
    tone = 'queued'
    label = '已立项'
    step = 1
    detail = doneMeans ? short(doneMeans, 56) : '已立项，待启动'
  } else if (status === 'done') {
    tone = 'done'
    label = '已交付'
    step = 5
    detail = time(closedAt, now) + ' 已完成'
  }

  const end = status === 'done' ? closedAt : now
  const elapsed = duration(end - (status === 'in_progress' ? (num(rows(item.links).find(l => l.kind === 'dispatch' && l.state === 'working')?.startedAt) || matchedWorktree?.createdAt || createdAt) : createdAt))
  const spec: CanvasTaskSpec | undefined = (doneMeans || description || closeNote || waitRaw) ? {
    ...(doneMeans ? { doneMeans: short(doneMeans, 1600) } : {}),
    ...(description ? { description: short(description, 1600) } : {}),
    ...(!description && waitRaw ? { description: short(waitRaw, 1200) } : {}),
    ...(!description && !waitRaw && closeNote ? { description: short(closeNote, 800) } : {})
  } : undefined

  const lastActivityAt = Math.max(matchedWorktree?.lastActivityAt || 0, updatedAt)
  const stalledSec = lastActivityAt > 0 ? Math.max(0, Math.floor((now - lastActivityAt) / 1000)) : 0
  const stalled = tone === 'running' && lastActivityAt > 0 && (now - lastActivityAt >= STALL_THRESHOLD_MS)
  const subWorkerTitle = matchedWorktree && (matchedWorktree.title !== title)
    ? `${matchedWorktree.displayName ? matchedWorktree.displayName + ' · ' : ''}${matchedWorktree.title}`
    : undefined

  const microActions: CanvasMicroAction[] = []
  const pushMicro = (m: CanvasMicroAction) => {
    if (!m.text) return
    if (!isReadOnlyMicroAction(m.text) && microActions.some(x => x.text === m.text)) return
    microActions.push(m)
  }
  for (const m of matchedWorktree?.microActions ?? []) pushMicro(m)
  for (const link of rows(item.links)) {
    if (link.kind !== 'dispatch') continue
    const lastSaid = str(link.lastSaid) || str(object(link.report).subject)
    if (lastSaid) pushMicro({ at: num(link.settledAt) || num(link.startedAt) || updatedAt, text: cleanMicroText(lastSaid, 130) })
  }
  for (const ev of trimmedEvents) {
    if (microActions.length >= 6) break
    pushMicro(ev)
  }
  const collapsedBotMicro = collapseMicroActions(microActions, 3)

  const workspace = latestDispatch?.workspace || matchedWorktree?.worktreeId || undefined
  return {
    id,
    projectId: laneProjectId,
    title,
    status,
    step,
    label,
    tone,
    detail,
    source,
    ...(validNum ? { itemNumber: validNum } : {}),
    botName: owner,
    ...(chatId ? { chatId } : {}),
    ...(status === 'waiting' && waitSummary ? { backgroundNote: waitSummary } : {}),
    ...(decision ? { decision } : {}),
    deliveredAt: status === 'done' ? time(closedAt, now) : '',
    ...(status === 'done' ? { deliveredAtMs: closedAt } : {}),
    elapsed,
    provider,
    model: activeWorkers.length ? `${activeWorkers.length} Worker` : (matchedWorktree?.isWorking ? '子工作区活跃' : ''),
    branch: matchedWorktree?.branch || '',
    headCommit: '',
    ...(latestDispatch?.dispatchId ? { dispatchId: latestDispatch.dispatchId } : {}),
    ...(workspace ? { workspace } : {}),
    ...(matchedWorktree?.sessionAddress ? { sessionAddress: matchedWorktree.sessionAddress } : {}),
    ...(matchedWorktree?.terminalHandle ? { terminalHandle: matchedWorktree.terminalHandle } : {}),
    ...(subWorkerTitle ? { subWorkerTitle } : {}),
    environment: `Orca Bot (${owner})`,
    ...(spec ? { spec } : {}),
    ...(workers.length ? { workers } : {}),
    heartbeat: matchedWorktree?.lastActivityAt || 0,
    ...(lastActivityAt > 0 ? { lastActivityAt, stalledSec } : {}),
    ...(stalled ? { stalled: true } : {}),
    ...(collapsedBotMicro.length ? { microActions: collapsedBotMicro } : {}),
    events: trimmedEvents.slice(0, 10),
    timeline: trimmedEvents,
    actions: [],
    predecessors: []
  }
}

function describeSessionWorktree(wt: ParsedWorktree, laneProjectId: string, now: number): CanvasTask {
  const isRunning = wt.isWorking
  const isIdle = !isRunning && wt.isIdleLive
  const tone: CanvasTask['tone'] = isRunning ? 'running' : isIdle ? 'paused' : 'done'
  const label = isRunning ? '临时会话' : isIdle ? '空闲待命' : '已完成'
  const status = isRunning ? 'running' : isIdle ? 'idle' : 'done'
  const step: CanvasTask['step'] = tone === 'done' ? 5 : 2
  const lastActivityAt = wt.lastActivityAt || wt.createdAt || now
  const stalledSec = lastActivityAt > 0 ? Math.max(0, Math.floor((now - lastActivityAt) / 1000)) : 0
  const stalled = isRunning && lastActivityAt > 0 && (now - lastActivityAt >= STALL_THRESHOLD_MS)
  const end = tone === 'done' ? lastActivityAt : now
  const elapsed = duration(Math.max(0, end - (wt.createdAt || lastActivityAt)))
  const deliveredAt = tone === 'done' ? time(lastActivityAt, now) : ''
  const firstMicro = wt.microActions[0]?.text
  const detail = isRunning
    ? (firstMicro || `${wt.provider || '本地'} 临时会话运行中（${compactDuration(now - lastActivityAt)}前活跃）`)
    : isIdle
      ? (firstMicro || `最后活跃于 ${duration(now - lastActivityAt)}前，等待追问`)
      : (firstMicro || `${deliveredAt} 结束`)

  const events = wt.microActions.length
    ? wt.microActions.map(m => ({ at: m.at, text: m.text }))
    : [{ at: lastActivityAt, text: detail }]

  return {
    id: `session:${wt.worktreeId}`,
    projectId: laneProjectId,
    title: wt.title,
    status,
    step,
    label,
    tone,
    detail,
    source: 'session',
    isAdhoc: true,
    deliveredAt,
    ...(tone === 'done' ? { deliveredAtMs: lastActivityAt } : {}),
    elapsed,
    provider: wt.provider || '本地会话',
    model: wt.displayName || '',
    branch: wt.branch,
    headCommit: '',
    workspace: wt.worktreeId,
    ...(wt.sessionAddress ? { sessionAddress: wt.sessionAddress } : {}),
    ...(wt.terminalHandle ? { terminalHandle: wt.terminalHandle } : {}),
    environment: wt.repo ? `本机工作区 (${wt.repo})` : '本机临时工作区',
    heartbeat: lastActivityAt,
    lastActivityAt,
    stalledSec,
    ...(stalled ? { stalled: true } : {}),
    ...(wt.microActions.length ? { microActions: wt.microActions } : {}),
    events,
    timeline: events,
    actions: [],
    predecessors: []
  }
}

export type CanvasStateOptions = {
  includeProbes?: boolean
  includeHidden?: boolean
  botItems?: Row[]
  frontBotName?: string
  utBotName?: string
  repos?: Row[]
  worktrees?: Row[]
  reworkGuides?: Record<string, CanvasReworkGuide>
  collisions?: CanvasCollision[]
}

const GENERAL_LANE_ID = 'lane/general'
const GENERAL_LANE_NAME = '通用事务'

function buildLaneMatcher(projects: Map<string, CanvasProject>, groups: Project[], repos: Row[]) {
  type Target = { id: string; name: string; repoName?: string }
  const aliasMap = new Map<string, Target>()
  const register = (alias: string, target: Target) => {
    const key = alias.trim().toLowerCase()
    if (key.length < 2) return
    if (!aliasMap.has(key)) aliasMap.set(key, target)
  }

  for (const p of projects.values()) {
    const target: Target = { id: p.id, name: p.name }
    register(p.id, target)
    register(p.name, target)
    for (const m of p.members) {
      register(m.id, target)
      register(m.name, target)
    }
  }
  for (const g of groups) {
    const existing = [...projects.values()].find(p =>
      p.name === g.name ||
      (g.projectId && (p.id === g.projectId || p.members.some(m => m.id === g.projectId))) ||
      (g.kernelProjectIds?.some(id => p.members.some(m => m.id === id)))
    )
    const target: Target = existing
      ? { id: existing.id, name: existing.name }
      : { id: 'bot/' + (g.repos[0]?.name || g.name), name: g.name, repoName: g.repos[0]?.name }
    register(g.name, target)
    if (g.botProjectName) register(g.botProjectName, target)
    for (const r of g.repos) register(r.name, target)
  }
  for (const repo of repos) {
    if (repo.kind !== 'git') continue
    const path = str(repo.path).replace(/[/\\]+$/, '')
    const leaf = path.split(/[/\\]/).pop() || ''
    const display = str(repo.displayName) || leaf
    if (!leaf) continue
    const existing = aliasMap.get(leaf.toLowerCase()) || aliasMap.get(display.toLowerCase())
    const target: Target = existing ?? { id: 'repo/' + leaf, name: display, repoName: leaf }
    register(leaf, target)
    register(display, target)
  }

  // Safe well-known domain shorthands tied to registered repos.
  const kernelTarget = aliasMap.get('agent-kernel')
  if (kernelTarget) {
    register('编排内核', kernelTarget)
    register('无头编排内核', kernelTarget)
  }
  const haloTarget = aliasMap.get('halo-sfc')
  if (haloTarget) {
    register('halo ', haloTarget)
    register('halo真机', haloTarget)
    register('halo 顺风车', haloTarget)
  }
  const aigcTarget = aliasMap.get('aigc-canvas-studio')
  if (aigcTarget) {
    register('云灵ai', aigcTarget)
    register('云灵', aigcTarget)
  }

  const sorted = [...aliasMap.entries()].sort(([a], [b]) => b.length - a.length || a.localeCompare(b))
  const search = (text: string): Target | undefined => {
    if (!text) return undefined
    for (const [alias, target] of sorted) {
      if (text.includes(alias)) return target
    }
    return undefined
  }
  return (item: Row): Target | undefined => {
    const primary = [
      str(item.title),
      str(item.projectName),
      str(object(item.chat).title),
      ...rows(item.links).flatMap(l => [str(l.title), str(l.worktreeId), str(object(l.pr).worktreeId), str(object(l.pr).url)])
    ].filter(Boolean).join(' ').toLowerCase()
    const hit = search(primary)
    if (hit) return hit
    const secondary = [
      str(item.doneMeans),
      str(item.description),
      botItemWaitText(item)
    ].filter(Boolean).join(' ').toLowerCase()
    return search(secondary)
  }
}

function readBotReports(h: ReportHistory, item: Row, owner: string) {
  const wait = object(item.wait)
  const dispatches = rows(item.links).filter(l => l.kind === 'dispatch')
  for (const link of dispatches) {
    const report = object(link.report)
    const last = str(link.lastSaid)
    const message = str(report.body) || str(report.subject)
    const canReport = !['exited', 'failed', 'stopped'].includes(str(link.state))
    observe(h, last, num(link.lastSaidAt), owner, str(link.model), workerBalanceWarning(last), canReport)
    observe(h, message, num(report.at) || num(link.settledAt), owner, str(report.model) || str(link.model),
      workerBalanceWarning(message), canReport)
  }
  const latest = dispatches.sort((a, b) => num(b.startedAt) - num(a.startedAt))[0]
  if (latest && ['exited', 'failed', 'stopped'].includes(str(latest.state))) h.exitedAt = num(latest.settledAt) || -1
  else if (latest) delete h.exitedAt
  const note = botItemWaitText(item)
  observe(h, note, num(wait.at) || num(item.noteAt), owner, str(wait.model) || str(item.model),
    !!wait.model && workerBalanceWarning(note), /进度|完成|回报|上报/.test(note))
}

function readWorktreeReports(h: ReportHistory, wt: ParsedWorktree) {
  for (const a of rows(wt.raw.agents)) {
    const message = str(a.lastAssistantMessage)
    observe(h, message, num(a.updatedAt), wt.bot, str(a.model), workerBalanceWarning(message),
      wt.status !== 'exited' && !['exited', 'failed'].includes(str(a.state)))
  }
  const line = stripAnsi(str(wt.raw.preview)).trim().split('\n').at(-1)
  if (line) observe(h, line, num(wt.raw.lastOutputAt), wt.bot, '', workerBalanceWarning(line) && rows(wt.raw.agents).length > 0, false)
  if (wt.status === 'exited') h.exitedAt = wt.lastActivityAt || -1
  else if (wt.isWorking) delete h.exitedAt
}

function kernelModelFault(task: KernelTask) {
  const signal = task.executionHealth
  if (signal?.health !== 'model_failure') return ''
  if (signal.failureClass === 'insufficient_balance') return '额度不足'
  if (signal.httpStatus === 401 || signal.failureClass === 'auth_invalid') return '鉴权失败'
  if (signal.httpStatus === 429 || signal.failureClass === 'rate_limited') return '请求受限'
  if (signal.httpStatus === 502) return '服务不可用'
  return '模型调用失败'
}

function mergeKernelReport(task: KernelTask, reports: ReportHistory, bot: string, model: string): ReportHistory {
  const next = { ...reports }
  const signal = task.executionHealth
  const at = num(signal?.lastProgressAt)
  const progress = safeText(str(signal?.lastProgress)).slice(0, 130)
  if (at && progress && at > (next.progress?.at ?? 0)) next.progress = { at, text: progress }
  const reason = kernelModelFault(task)
  if (reason && (!next.fault || next.recoveredAt)) {
    next.fault = { bot, model: model || '未知', reason, at: 0 }
    delete next.recoveredAt
  }
  if (next.fault) next.fault = {
    ...next.fault,
    bot: next.fault.bot === '未知' ? bot : next.fault.bot,
    model: next.fault.model === '未知' ? model || '未知' : next.fault.model
  }
  if (signal?.health === 'exited' || signal?.health === 'missing') next.exitedAt = next.exitedAt || -1
  return next
}

export function canvasState(
  ledger: KernelLedger,
  history: CanvasHistory,
  now: number,
  groups: Project[],
  options: CanvasStateOptions = {}
): CanvasState {
  const includeProbes = options.includeProbes === true
  const includeHidden = options.includeHidden === true
  const frontBot = options.frontBotName || '项目'
  const utBot = options.utBotName || ''
  // Strictly ingest frontBot (and optional custom personal bot if explicitly passed); never legacy manager bot.
  const allowedBotItems = (options.botItems ?? []).filter(item => {
    const owner = belongsTo(item, frontBot)
    if (owner !== frontBot && (!utBot || owner !== utBot)) return false
    if (!includeHidden && !includeProbes && isSmokeProbeText(str(item.title))) return false
    return true
  })
  const frontBotItems = allowedBotItems.filter(item => belongsTo(item, frontBot) === frontBot)
  const waitingBotItems = allowedBotItems.filter(item => botStatusOf(item) === 'waiting')
  const needsYouFrontItems = frontBotItems.filter(item => botStatusOf(item) === 'needs_you')

  const reworkGuides = options.reworkGuides ?? {}
  const eligibleWorktrees = (options.worktrees ?? [])
    .filter(w => {
      if (isBotHomeWorktree(w) || isManagerBotWorktree(w)) return false
      if (!includeHidden && isHiddenOrTestRepo({
        id: str(w.repoId),
        name: str(w.repo),
        displayName: str(w.displayName),
        path: str(w.path),
        hidden: w.hidden === true,
        isHidden: w.isHidden === true
      })) return false
      return true
    })
    .map(parseWorktree)
    .filter(w => Boolean(w.worktreeId))
  const consumedWorktrees = new Set<string>()
  const matchKernelWorktree = (t: KernelTask, trace: Trace | undefined): ParsedWorktree | undefined => {
    const branch = trace?.branch || str(t.verdictEvidence?.branch)
    const idPrefix = t.id.trim().toLowerCase().slice(0, 8)
    const hit = eligibleWorktrees.find(w =>
      !consumedWorktrees.has(w.worktreeId) && (
        (branch && w.branch && w.branch.toLowerCase() === branch.toLowerCase()) ||
        (idPrefix.length >= 8 && w.promptText.toLowerCase().includes(idPrefix))
      )
    )
    if (hit) consumedWorktrees.add(hit.worktreeId)
    return hit
  }

  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const probeIds = new Set(ledger.tasks.filter(isProbeTask).map(t => t.id))
  const hiddenProbes = includeProbes ? 0 : probeIds.size
  const openDecisions = ledger.decisions.filter(d => d.status === 'open' && (includeProbes || !d.taskId || !probeIds.has(d.taskId)))
  const openDecisionIds = new Set(openDecisions.map(d => d.id))
  const decisionByTask = new Map<string, KernelDecision>()
  for (const d of openDecisions) {
    if (d.taskId && !decisionByTask.has(d.taskId)) decisionByTask.set(d.taskId, d)
  }

  const consumedBotItems = new Set<string>()
  const visibleKernelTaskIds = new Set<string>()
  const activeKernelTaskIds = new Set<string>()
  const eligibleTasks = ledger.tasks.filter(t => includeProbes || !probeIds.has(t.id))
  const protectedTasks = new Set<string>()
  const tasksById = new Map(eligibleTasks.map(t => [t.id, t]))
  const childrenByParent = new Map<string, string[]>()
  const dependenciesToVisit: KernelTask[] = []
  for (const t of eligibleTasks) {
    const parent = kernelParent(t)
    if (parent) {
      const children = childrenByParent.get(parent) ?? []
      children.push(t.id)
      childrenByParent.set(parent, children)
    }
    if (!terminal.has(t.status)) activeKernelTaskIds.add(t.id)
    const trace = history.traces.get(t.id)
    const reports = trace?.reports ?? history.reports.get(t.id)
    if (!terminal.has(t.status) || decisionByTask.has(t.id) ||
      (t.status === 'failed' && now - Math.max(t.updatedAt, trace?.lastEventAt ?? 0) <= CANVAS_RECENT_FAILURE_MS) ||
      (reports?.fault && !reports.recoveredAt) || kernelModelFault(t)) {
      protectedTasks.add(t.id)
      dependenciesToVisit.push(t)
    }
  }
  for (const task of dependenciesToVisit) {
    const parent = kernelParent(task)
    const blockedBy: unknown = task.blockedBy
    const predecessors = task.dependsOn ?? task.spec?.dependsOn
    const refs = [parent, ...(childrenByParent.get(task.id) ?? []),
      ...(Array.isArray(blockedBy) ? blockedBy : []),
      ...(Array.isArray(predecessors) ? predecessors : [])]
    for (const id of refs) {
      if (typeof id !== 'string' || protectedTasks.has(id)) continue
      const target = tasksById.get(id)
      if (!target) continue
      protectedTasks.add(id)
      dependenciesToVisit.push(target)
    }
  }

  const totals = { running: 0, queued: 0, decisions: 0, delivered: 0 }
  const projects = new Map<string, CanvasProject>()
  const projectHasKernelDecision = new Set<string>()
  let hiddenProjects = 0
  const hiddenKernelProjectIds = new Set<string>()
  if (!includeHidden) {
    for (const row of ledger.projects) {
      if (isHiddenOrTestRepo({ id: row.id, name: row.name, path: row.repoPath, status: row.status })) {
        hiddenKernelProjectIds.add(row.id)
      }
    }
    for (const repo of options.repos ?? []) {
      const path = str(repo.path).replace(/\\/g, '/')
      const leaf = path.replace(/\/+$/, '').split('/').pop() || ''
      if (isHiddenOrTestRepo({
        id: str(repo.id),
        name: leaf,
        displayName: str(repo.displayName),
        path,
        hidden: repo.hidden === true,
        isHidden: repo.isHidden === true,
        status: str(repo.status)
      })) {
        if (leaf) hiddenKernelProjectIds.add(leaf.toLowerCase())
      }
    }
  }

  for (const row of ledger.projects) {
    if (!includeHidden && hiddenKernelProjectIds.has(row.id)) {
      hiddenProjects++
      continue
    }
    const group = groups.find(p => p.kernelProjectIds?.includes(row.id) || p.projectId === row.id)
    const id = group && group.kernelProjectIds?.length ? 'group/' + group.name : row.id
    const project: CanvasProject = projects.get(id) ?? {
      id, name: group?.name || row.name,
      members: [], active: false, running: 0, queued: 0, delivered: 0, decisions: 0, tasks: []
    }
    projects.set(id, project)
    const env = str(row.executionEnvironment) || str(row.execution_environment) || '执行端未知'
    const rawConc = row.maxConcurrency ?? row.max_concurrency
    const maxConcurrency = typeof rawConc === 'number' && Number.isFinite(rawConc) && rawConc >= 1 ? Math.floor(rawConc) : undefined
    project.members.push({ id: row.id, name: row.name, environment: env, ...(maxConcurrency !== undefined ? { maxConcurrency } : {}) })

    const rowDecisions = openDecisions.filter(d => d.projectId === row.id)
    const rowDecisionIds = new Set(rowDecisions.map(d => d.id))
    const aliases = projectAliases(row, group)
    const hasBotNeedsYou = hasBotNeedsYouForProject(aliases, needsYouFrontItems, rowDecisionIds)

    const tasks = ledger.tasks.filter(t => t.projectId === row.id && (includeProbes || !probeIds.has(t.id)))
    const taskIds = new Set(tasks.map(t => t.id))
    const live = tasks.filter(t => !terminal.has(t.status)).sort((a, b) =>
      Number(queued.has(a.status)) - Number(queued.has(b.status)) ||
      (queued.has(a.status) ? b.priority - a.priority || a.queueOrder - b.queueOrder : 0) || a.createdAt - b.createdAt)
    const closed = tasks.filter(t => terminal.has(t.status)).sort((a, b) => b.updatedAt - a.updatedAt)
    const done = closed.filter(t => t.status === 'done')
    const delivered = done.filter(t => t.updatedAt >= midnight).length
    const recentIds = new Set((done.length ? done : closed).slice(0, 2).map(t => t.id))
    if (closed[0]) recentIds.add(closed[0].id)
    const visibleClosed = closed.filter(t => recentIds.has(t.id) || protectedTasks.has(t.id))

    let rowOwnerDecisions = rowDecisions.filter(d => !d.taskId || !taskIds.has(d.taskId) ||
      terminal.has(tasksById.get(d.taskId)?.status ?? '')).length
    for (const t of [...visibleClosed.reverse(), ...live]) {
      visibleKernelTaskIds.add(t.id)
      const openDecision = decisionByTask.get(t.id)
      const wantsDecision = !terminal.has(t.status) && t.status !== 'paused' && (Boolean(openDecision) || t.status === 'needs_decision')
      let backgroundHandled = false
      let backgroundNote = ''
      if (wantsDecision && !hasBotNeedsYou) {
        const matchedWait = waitingBotItems.find(item => {
          const waitText = botItemWaitText(item)
          const hay = [waitText, str(item.title)].filter(Boolean).join(' ')
          return hay && mentionsTaskPrefix(hay, t.id)
        })
        if (matchedWait) {
          backgroundHandled = true
          backgroundNote = summarizeWaitingNote(botItemWaitText(matchedWait) || str(matchedWait.title))
          consumedBotItems.add(botItemIdentity(matchedWait, belongsTo(matchedWait, frontBot)))
        }
      }
      const matchedWt = !terminal.has(t.status) ? matchKernelWorktree(t, history.traces.get(t.id)) : undefined
      const described = describeTask(t, history.traces.get(t.id), now, openDecision, {
        backgroundHandled,
        backgroundNote,
        environment: env,
        matchedWorktree: matchedWt,
        reworkGuide: reworkGuides[t.id]
      })
      const trace = history.traces.get(t.id)
      const reports = trace?.reports ?? history.reports.get(t.id) ?? {}
      history.reports.set(t.id, reports)
      if (matchedWt) readWorktreeReports(reports, matchedWt)
      for (const item of waitingBotItems) {
        if (mentionsTaskPrefix(botItemWaitText(item) + ' ' + str(item.title), t.id)) {
          readBotReports(reports, item, belongsTo(item, frontBot))
        }
      }
      const recentHeartbeat = !!(reports.fault?.at && trace?.heartbeat && trace.heartbeat > reports.fault.at &&
        now - trace.heartbeat < STALL_THRESHOLD_MS)
      const enriched = mergeKernelReport(t, reports, frontBot, described.model || trace?.model || '')
      presentHealth(described, enriched, matchedWt?.isWorking || recentHeartbeat)
      if (enriched.progress && enriched.progress.at > (described.microActions?.[0]?.at ?? 0)) {
        described.microActions = [enriched.progress, ...(described.microActions ?? [])].slice(0, 3)
      }
      if (described.tone === 'decision') {
        rowOwnerDecisions += Math.max(1, rowDecisions.filter(d => d.taskId === t.id).length)
        projectHasKernelDecision.add(project.id)
      }
      project.tasks.push(described)
    }

    project.decisions += rowOwnerDecisions
    project.active ||= Boolean(live.length || delivered || project.decisions)
    project.delivered += delivered
    const visibleClosedIds = new Set(visibleClosed.map(t => t.id))
    const historyOnly = closed.filter(t => !visibleClosedIds.has(t.id))
    if (historyOnly.length > 0) {
      const existingHistory = project.historyTasks ?? []
      const describedClosed = historyOnly.slice(0, 50).map(ct => describeTask(ct, history.traces.get(ct.id), now, undefined, { environment: env }))
      project.historyTasks = [...existingHistory, ...describedClosed]
      project.omittedHistory = (project.omittedHistory ?? 0) + historyOnly.length - describedClosed.length
    }
    project.running += live.filter(t => running.has(t.status)).length
    project.queued += live.filter(t => queued.has(t.status)).length
  }

  // Expose direct concurrency & kernelProjectId on single-repo kernel projects.
  for (const project of projects.values()) {
    if (project.members.length === 1) {
      project.kernelProjectId = project.members[0].id
      if (project.members[0].maxConcurrency !== undefined) {
        project.maxConcurrency = project.members[0].maxConcurrency
      }
    }
  }

  // All-source Bot item aggregation with strict deduplication.
  const matchLane = buildLaneMatcher(projects, groups, options.repos ?? [])
  const dedupeKernelIds = new Set([...activeKernelTaskIds, ...visibleKernelTaskIds])
  const ensureLane = (target: { id: string; name: string; repoName?: string }): CanvasProject => {
    const existing = projects.get(target.id)
    if (existing) return existing
    const lane: CanvasProject = {
      id: target.id,
      name: target.name,
      members: [{ id: target.repoName || target.id, name: target.name, environment: 'Orca Bot' }],
      active: false, running: 0, queued: 0, delivered: 0, decisions: 0, tasks: []
    }
    projects.set(target.id, lane)
    return lane
  }

  const botDoneByLane = new Map<string, { target: { id: string; name: string; repoName?: string }; item: Row; owner: string; source: CanvasSource; closedAt: number }[]>()
  const botHistoryByLane = new Map<string, { target: { id: string; name: string; repoName?: string }; item: Row; owner: string; source: CanvasSource; closedAt: number }[]>()
  for (const item of allowedBotItems) {
    const owner = belongsTo(item, frontBot)
    const source: CanvasSource = utBot && owner === utBot ? 'ut' : 'project'
    const key = botItemIdentity(item, owner)
    if (consumedBotItems.has(key)) continue
    const status = botStatusOf(item)
    if (!['in_progress', 'needs_you', 'planned', 'waiting', 'done'].includes(status)) continue

    if (status === 'done') {
      const closedAt = num(item.closedAt) || num(item.updatedAt)
      const target = matchLane(item)
      if (!target) continue
      const histList = botHistoryByLane.get(target.id) ?? []
      histList.push({ target, item, owner, source, closedAt })
      botHistoryByLane.set(target.id, histList)
      if (closedAt >= midnight) {
        const list = botDoneByLane.get(target.id) ?? []
        list.push({ target, item, owner, source, closedAt })
        botDoneByLane.set(target.id, list)
      }
      continue
    }

    if (status === 'waiting') {
      const hay = [botItemWaitText(item), str(item.title)].filter(Boolean).join(' ')
      const referencesKernel = hay && [...dedupeKernelIds].some(tid => mentionsTaskPrefix(hay, tid))
      if (referencesKernel) {
        consumedBotItems.add(key)
        continue
      }
    }

    if (status === 'needs_you') {
      const decisionId = str(item.decisionId)
      if (decisionId && openDecisionIds.has(decisionId)) continue
    }

    const matched = matchLane(item)
    const target = matched ?? { id: GENERAL_LANE_ID, name: GENERAL_LANE_NAME }
    if (!includeHidden && isHiddenOrTestRepo({ id: target.id, name: target.name })) {
      hiddenProjects++
      continue
    }

    // Minimal mirror needs_you (no question/description/doneMeans) on a lane that already has a kernel decision.
    if (status === 'needs_you' && projectHasKernelDecision.has(target.id) &&
      !item.question && !str(item.description) && !str(item.doneMeans)) {
      continue
    }

    const lane = ensureLane(target)
    const itemLinks = rows(item.links)
    const linkedWs = itemLinks.flatMap(l => [str(l.worktreeId), str(object(l.pr).worktreeId)]).filter(Boolean)
    const laneAliasSet = new Set([lane.id, lane.name, ...lane.members.flatMap(m => [m.id, m.name])].map(s => s.toLowerCase()))
    let matchedWt = linkedWs.length
      ? eligibleWorktrees.find(w => !consumedWorktrees.has(w.worktreeId) && linkedWs.some(ws => w.worktreeId === ws || w.displayName === ws))
      : undefined
    if (!matchedWt && status === 'in_progress') {
      matchedWt = eligibleWorktrees.find(w =>
        !consumedWorktrees.has(w.worktreeId) &&
        w.isWorking &&
        (!w.bot || w.bot === owner) &&
        w.repo && laneAliasSet.has(w.repo.toLowerCase())
      )
    }
    if (matchedWt) consumedWorktrees.add(matchedWt.worktreeId)
    const described = describeBotItem(item, owner, source, lane.members[0]?.id || lane.id, now, matchedWt)
    const reports = history.reports.get(key) ?? {}
    history.reports.set(key, reports)
    const linked = matchedWt && linkedWs.includes(matchedWt.worktreeId) ? matchedWt : undefined
    if (linked) readWorktreeReports(reports, linked)
    readBotReports(reports, item, owner)
    const resumedDispatch = rows(item.links).some(link => link.kind === 'dispatch' &&
      ['working', 'running'].includes(str(link.state)) && reports.fault?.at && num(link.startedAt) > reports.fault.at)
    presentHealth(described, reports, linked?.isWorking || resumedDispatch)
    lane.tasks.push(described)
    lane.active = true
    if (described.tone === 'running') lane.running++
    else if (described.tone === 'decision') lane.decisions++
    else if (described.tone === 'queued') lane.queued++
  }

  // Standalone adhoc local sessions from worktree ps (non-bot-home, non-项目经理, unconsumed).
  const dayAgo = now - 24 * 3600_000
  const adhocTarget = { id: ADHOC_LANE_ID, name: ADHOC_LANE_NAME }
  for (const wt of eligibleWorktrees) {
    if (consumedWorktrees.has(wt.worktreeId)) continue
    if (wt.isArchived && !wt.isWorking) continue
    const hasSignal = wt.isWorking || wt.isIdleLive || wt.microActions.length > 0 || Boolean(wt.sessionAddress)
    if (!hasSignal) continue
    if (!wt.isWorking && wt.lastActivityAt > 0 && wt.lastActivityAt < dayAgo) continue

    const isHomeRepo = !wt.repo || wt.repo.toLowerCase() === 'home' || str(wt.raw.workspaceKind).toLowerCase() !== 'git'
    const repoMatch = !isHomeRepo
      ? matchLane({ title: wt.repo, projectName: wt.repo, links: [{ worktreeId: wt.worktreeId }] })
      : undefined
    const target = repoMatch ?? adhocTarget
    const lane = ensureLane(target)
    if (target.id === ADHOC_LANE_ID) lane.isAdhocGroup = true
    const described = describeSessionWorktree(wt, lane.members[0]?.id || lane.id, now)
    const reports = history.reports.get(described.id) ?? {}
    history.reports.set(described.id, reports)
    readWorktreeReports(reports, wt)
    presentHealth(described, reports, wt.isWorking)
    lane.tasks.push(described)
    lane.active = true
    if (described.tone === 'running') lane.running++
    else if (described.tone === 'done' && wt.lastActivityAt >= midnight) lane.delivered++
  }

  for (const [, entries] of botDoneByLane) {
    if (!entries.length) continue
    const lane = ensureLane(entries[0].target)
    entries.sort((a, b) => b.closedAt - a.closedAt)
    lane.delivered += entries.length
    lane.active = true
    const existingDone = lane.tasks.filter(t => t.tone === 'done').length
    const room = Math.max(0, 2 - existingDone)
    for (const entry of entries.slice(0, room).reverse()) {
      lane.tasks.unshift(describeBotItem(entry.item, entry.owner, entry.source, lane.members[0]?.id || lane.id, now))
    }
  }
  for (const [laneId, entries] of botHistoryByLane) {
    const lane = projects.get(laneId)
    if (!lane || !entries.length) continue
    entries.sort((a, b) => b.closedAt - a.closedAt)
    const shown = new Set(lane.tasks.map(t => t.id))
    const historyOnly = entries.filter(entry => !shown.has(botCanvasTaskId(entry.item, entry.source)))
    const hist = historyOnly.slice(0, 50).map(entry =>
      describeBotItem(entry.item, entry.owner, entry.source, lane.members[0]?.id || lane.id, now))
    lane.historyTasks = [...(lane.historyTasks ?? []), ...hist]
    lane.omittedHistory = (lane.omittedHistory ?? 0) + historyOnly.length - hist.length
  }

  const allCollisions = (options.collisions ?? []).filter(c => Boolean(c.file && c.taskIds.length >= 2))
  let totalStalled = 0
  for (const p of projects.values()) {
    const uncertain = p.tasks.filter(t => t.tone === 'running' && reportingFault(t) && health(t)?.execution !== '执行中')
    p.running = Math.max(0, p.running - uncertain.length)
    const stalledCount = p.tasks.filter(t => t.stalled).length
    if (stalledCount > 0) p.stalledCount = stalledCount
    const memberIds = new Set([p.id, p.kernelProjectId, ...p.members.map(m => m.id)].filter(Boolean))
    const projTaskIds = new Set(p.tasks.map(t => t.id))
    const projCollisions = allCollisions.filter(c =>
      (c.projectId && memberIds.has(c.projectId)) || c.taskIds.some(tid => projTaskIds.has(tid))
    )
    if (projCollisions.length > 0) p.collisions = projCollisions
    totalStalled += stalledCount
    totals.running += p.running
    totals.queued += p.queued
    totals.decisions += p.decisions
    totals.delivered += p.delivered
  }
  const finalTotals = totalStalled > 0 ? { ...totals, stalled: totalStalled } : totals
  return {
    syncedAt: now,
    connected: true,
    totals: finalTotals,
    hiddenProbes,
    hiddenProjects,
    projects: [...projects.values()].sort((a, b) =>
      Number(a.id === GENERAL_LANE_ID) - Number(b.id === GENERAL_LANE_ID) ||
      Number(a.id === ADHOC_LANE_ID) - Number(b.id === ADHOC_LANE_ID) ||
      b.decisions - a.decisions || (b.stalledCount ?? 0) - (a.stalledCount ?? 0) || b.running - a.running || b.queued - a.queued || b.delivered - a.delivered
    )
  }
}
