import type { KernelDecision, KernelEvent, KernelLedger, KernelTask, KernelVerdictEvidence } from './kernel-client'
import type {
  CanvasAction, CanvasCheckItem, CanvasCommandStats, CanvasDecisionInfo, CanvasProject,
  CanvasReviewInfo, CanvasSource, CanvasState, CanvasTask, CanvasTaskSpec, CanvasWorkerSummary, Project
} from './protocol'
import { belongsTo, kernelReplies, object, parseQuestion, rows, short, str, type Row } from './queue-core.ts'

const terminal = new Set(['done', 'cancelled', 'failed'])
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
function time(at: number, now: number) {
  const date = new Date(at)
  const day = at < new Date(now).setHours(0, 0, 0, 0) ? (date.getMonth() + 1) + '月' + date.getDate() + '日 ' : ''
  return day + date.toTimeString().slice(0, 5)
}
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0

type Trace = Pick<CanvasTask, 'branch' | 'headCommit' | 'provider' | 'model' | 'heartbeat' | 'events' | 'step'> & {
  started: number
  verifying: number
  reviewer: string
  reviewModel: string
  baseCommit: string
  dispatchId: string
  timeline: { at: number; text: string }[]
}

// Keep just the fields rendered by the panel. Raw events can contain whole logs and review reports.
export class CanvasHistory {
  cursor = 0
  traces = new Map<string, Trace>()

  append(events: KernelEvent[]) {
    for (const event of events) {
      if (event.seq <= this.cursor) continue
      this.cursor = event.seq
      const kind = event.eventType, at = event.ts, data = object(event.payload)
      const id = event.taskId || str(data.taskId) || (kind.startsWith('task.') ? event.entityId : '')
      if (!id) continue
      const t: Trace = this.traces.get(id) ?? {
        provider: '', model: '', branch: '', baseCommit: '', headCommit: '', dispatchId: '',
        reviewer: '', reviewModel: '', started: 0, verifying: 0, heartbeat: 0, events: [], timeline: [], step: 1
      }
      this.traces.set(id, t)
      const delivery = object(data.delivery)
      const to = str(data.toStatus)
      if (kind === 'task.dispatched' || to === 'running') {
        t.step = 2
        t.started = at
        t.heartbeat = t.verifying = 0
        t.reviewer = t.reviewModel = t.headCommit = ''
        if (kind === 'task.dispatched') t.model = t.provider = t.branch = ''
      }
      if (kind === 'task.verification_started' || to === 'verifying') {
        t.verifying = at
        t.step = 3
      }
      if (kind === 'verify.review_dispatched') {
        t.step = 4
        t.reviewer = providerName(str(data.reviewer) || str(data.provider))
        t.reviewModel = str(data.model)
      } else {
        t.provider = providerName(str(data.provider)) || t.provider
        t.model = str(data.model) || t.model
      }
      if (kind === 'task.delivery_failed' || to === 'merging') t.step = 5
      t.branch = str(delivery.branch) || str(data.branch) || t.branch
      t.baseCommit = str(delivery.baseCommit) || str(data.baseCommit) || t.baseCommit
      t.headCommit = str(delivery.commit) || str(data.headCommit) || str(data.commit) || str(data.integratedHead) || t.headCommit
      t.dispatchId = str(delivery.dispatchId) || str(data.dispatchId) || t.dispatchId
      if (kind === 'lease.heartbeat') t.heartbeat = at
      let text = kind === 'task.transitioned' ? '转为' + (labels[to] || '等待处理') : eventLabels[kind]
      if (!text) continue
      if (kind === 'task.dispatched') text += ' ' + (t.model || t.provider)
      if (kind === 'verify.review_dispatched') text += ' ' + (t.reviewModel || t.reviewer)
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
}

export function actionsFor(status: string): CanvasAction[] {
  if (terminal.has(status)) return []
  if (queued.has(status)) return ['pause', 'defer', 'cancel']
  if (status === 'paused') return ['resume', 'cancel']
  if (['claimed', 'running', 'verifying'].includes(status)) return ['pause', 'cancel']
  return ['cancel']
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
    // Strip branch / commit hashes / UUIDs / file paths
    .replace(/(?:分支\s*)?(?:ak|kernel)[/-][0-9a-f-]{8,}(?:-\d+)?/gi, '')
    .replace(/(?:提交|commit)\s*[0-9a-f]{12,40}\b/gi, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b[0-9a-f]{16,40}\b/gi, '')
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
  const question = stripNoise(str(decision.question))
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
  return {
    id: decision.id,
    title: stripNoise(decision.title) || decision.title,
    question: str(decision.question),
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
  return str(item.waitingNote) || str(object(item.wait).text) || str(item.note)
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

export type DescribeTaskOptions = {
  backgroundHandled?: boolean
  backgroundNote?: string
  environment?: string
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
  const provider = (step === 4 ? (trace?.reviewer || evidence.review?.reviewerProvider) : (trace?.provider || providerName(str(task.spec?.provider)))) || ''
  const model = (step === 4 ? trace?.reviewModel : trace?.model) || ''
  const branch = trace?.branch || evidence.branch || ''
  const baseCommit = trace?.baseCommit || evidence.baseCommit || ''
  const headCommit = trace?.headCommit || evidence.headCommit || ''
  const dispatchId = trace?.dispatchId || evidence.dispatchId || ''
  const heartbeat = trace?.heartbeat || 0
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
  if (predecessors.length && tone === 'queued') detail = '等待前序任务完成'
  const deliveredAt = tone === 'done' || tone === 'failed' ? time(end, now) : ''
  const events = trace?.events.slice() ?? []
  const timeline = trace?.timeline.slice() ?? []
  return {
    id, title, projectId, status, step, label, tone, detail,
    source: 'kernel',
    ...(backgroundNote ? { backgroundNote } : {}),
    ...(backgroundHandled ? { backgroundHandled: true } : {}),
    ...(decisionInfo ? { decision: decisionInfo } : {}),
    deliveredAt, elapsed, provider, model, branch,
    ...(baseCommit ? { baseCommit } : {}),
    headCommit,
    ...(dispatchId ? { dispatchId } : {}),
    ...(options.environment ? { environment: options.environment } : {}),
    ...(typeof task.reworkCount === 'number' ? { reworkCount: task.reworkCount } : {}),
    ...(typeof task.maxRework === 'number' ? { maxRework: task.maxRework } : {}),
    ...(spec ? { spec } : {}),
    ...(evidence.checks ? { checks: evidence.checks } : {}),
    ...(evidence.commandStats ? { commandStats: evidence.commandStats } : {}),
    ...(evidence.review ? { review: evidence.review } : {}),
    heartbeat, events,
    ...(timeline.length ? { timeline } : {}),
    actions: actionsFor(status), predecessors
  }
}

function botItemIdentity(item: Row, owner: string): string {
  return str(item.uid) || (owner + ':' + String(item.number ?? str(item.title)))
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
    const title = str(link.title) || undefined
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
  now: number
): CanvasTask {
  const status = botStatusOf(item)
  const number = Number(item.number)
  const validNum = Number.isSafeInteger(number) && number > 0 ? number : undefined
  const title = str(item.title) || (validNum ? `${owner} #${validNum}` : '待办事项')
  const id = `bot:${source}:${validNum ?? (str(item.uid) || title)}`
  const createdAt = num(item.createdAt) || botItemTimestamp(item) || now
  const updatedAt = botItemTimestamp(item) || createdAt
  const closedAt = num(item.closedAt) || updatedAt
  const doneMeans = str(item.doneMeans)
  const description = str(item.description)
  const closeNote = str(item.closeNote)
  const waitRaw = botItemWaitText(item)
  const waitSummary = summarizeWaitingNote(waitRaw)
  const workers = extractBotWorkers(item)
  const activeWorkers = workers.filter(w => w.state === 'working' || w.state === 'running')
  const latestDispatch = activeWorkers[0] ?? workers[0]
  const provider = latestDispatch?.agent || (source === 'ut' ? 'UT' : '项目')
  const chatId = str(object(item.chat).id) || undefined
  const events: { at: number; text: string }[] = []
  if (createdAt) events.push({ at: createdAt, text: `${owner} 创建待办` })
  for (const link of rows(item.links)) {
    if (link.kind !== 'dispatch') continue
    const at = num(link.settledAt) || num(link.startedAt) || updatedAt
    const agent = providerName(str(link.agent) || 'Worker')
    const stateText = str(link.state) === 'completed' ? '已完成' : str(link.state) === 'working' ? '执行中' : str(link.state) || '已派发'
    const subject = str(object(link.report).subject)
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
  const elapsed = duration(end - (status === 'in_progress' ? (num(rows(item.links).find(l => l.kind === 'dispatch' && l.state === 'working')?.startedAt) || createdAt) : createdAt))
  const spec: CanvasTaskSpec | undefined = (doneMeans || description || closeNote || waitRaw) ? {
    ...(doneMeans ? { doneMeans: short(doneMeans, 1600) } : {}),
    ...(description ? { description: short(description, 1600) } : {}),
    ...(!description && waitRaw ? { description: short(waitRaw, 1200) } : {}),
    ...(!description && !waitRaw && closeNote ? { description: short(closeNote, 800) } : {})
  } : undefined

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
    elapsed,
    provider,
    model: activeWorkers.length ? `${activeWorkers.length} Worker` : '',
    branch: '',
    headCommit: '',
    ...(latestDispatch?.dispatchId ? { dispatchId: latestDispatch.dispatchId } : {}),
    ...(latestDispatch?.workspace ? { workspace: latestDispatch.workspace } : {}),
    environment: `Orca Bot (${owner})`,
    ...(spec ? { spec } : {}),
    ...(workers.length ? { workers } : {}),
    heartbeat: 0,
    events: trimmedEvents.slice(0, 10),
    timeline: trimmedEvents,
    actions: [],
    predecessors: []
  }
}

export type CanvasStateOptions = {
  includeProbes?: boolean
  botItems?: Row[]
  frontBotName?: string
  utBotName?: string
  repos?: Row[]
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

export function canvasState(
  ledger: KernelLedger,
  history: CanvasHistory,
  now: number,
  groups: Project[],
  options: CanvasStateOptions = {}
): CanvasState {
  const includeProbes = options.includeProbes === true
  const frontBot = options.frontBotName || '项目'
  const utBot = options.utBotName || 'UT'
  // Strictly ingest ONLY frontBot ('项目') and utBot ('UT'); never '项目经理'.
  const allowedBotItems = (options.botItems ?? []).filter(item => {
    const owner = belongsTo(item, frontBot)
    return owner === frontBot || owner === utBot
  })
  const frontBotItems = allowedBotItems.filter(item => belongsTo(item, frontBot) === frontBot)
  const waitingBotItems = allowedBotItems.filter(item => botStatusOf(item) === 'waiting')
  const needsYouFrontItems = frontBotItems.filter(item => botStatusOf(item) === 'needs_you')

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
  for (const t of ledger.tasks) {
    if (!includeProbes && probeIds.has(t.id)) continue
    if (!terminal.has(t.status)) activeKernelTaskIds.add(t.id)
  }

  const totals = { running: 0, queued: 0, decisions: 0, delivered: 0 }
  const projects = new Map<string, CanvasProject>()
  const projectHasKernelDecision = new Set<string>()

  for (const row of ledger.projects) {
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
    const recent = (done.length ? done : closed).slice(0, 2)
    if (closed[0] && !recent.includes(closed[0])) recent.unshift(closed[0])

    let rowOwnerDecisions = rowDecisions.filter(d => !d.taskId || !taskIds.has(d.taskId)).length
    for (const t of [...recent.reverse(), ...live]) {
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
      const described = describeTask(t, history.traces.get(t.id), now, openDecision, { backgroundHandled, backgroundNote, environment: env })
      if (described.tone === 'decision') {
        rowOwnerDecisions += Math.max(1, rowDecisions.filter(d => d.taskId === t.id).length)
        projectHasKernelDecision.add(project.id)
      }
      project.tasks.push(described)
    }

    project.decisions += rowOwnerDecisions
    project.active ||= Boolean(live.length || delivered || project.decisions)
    project.delivered += delivered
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

  // All-source Bot item aggregation (bot:项目 + bot:UT) with strict deduplication.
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
  for (const item of allowedBotItems) {
    const owner = belongsTo(item, frontBot)
    const source: CanvasSource = owner === utBot ? 'ut' : 'project'
    const key = botItemIdentity(item, owner)
    if (consumedBotItems.has(key)) continue
    const status = botStatusOf(item)
    if (!['in_progress', 'needs_you', 'planned', 'waiting', 'done'].includes(status)) continue

    if (status === 'done') {
      const closedAt = num(item.closedAt) || num(item.updatedAt)
      if (closedAt < midnight) continue
      const target = matchLane(item)
      if (!target) continue
      const list = botDoneByLane.get(target.id) ?? []
      list.push({ target, item, owner, source, closedAt })
      botDoneByLane.set(target.id, list)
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

    // Minimal mirror needs_you (no question/description/doneMeans) on a lane that already has a kernel decision.
    if (status === 'needs_you' && projectHasKernelDecision.has(target.id) &&
      !item.question && !str(item.description) && !str(item.doneMeans)) {
      continue
    }

    const lane = ensureLane(target)
    const described = describeBotItem(item, owner, source, lane.members[0]?.id || lane.id, now)
    lane.tasks.push(described)
    lane.active = true
    if (described.tone === 'running') lane.running++
    else if (described.tone === 'decision') lane.decisions++
    else if (described.tone === 'queued') lane.queued++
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

  for (const p of projects.values()) {
    totals.running += p.running
    totals.queued += p.queued
    totals.decisions += p.decisions
    totals.delivered += p.delivered
  }
  return {
    syncedAt: now,
    connected: true,
    totals,
    hiddenProbes,
    projects: [...projects.values()].sort((a, b) =>
      b.decisions - a.decisions || b.running - a.running || b.queued - a.queued || b.delivered - a.delivered ||
      Number(a.id === GENERAL_LANE_ID) - Number(b.id === GENERAL_LANE_ID)
    )
  }
}
