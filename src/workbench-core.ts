import type {
  CanvasProject, CanvasTask, CanvasTaskUsageResult, CanvasUsageAnalyticsResult, ModelIssue, TaskUsageStep
} from './protocol'
import { health, reportingFault } from './canvas-health.ts'
import { formatTokensCompact, normalizeUsageStageKey, resolveTokenShare } from './usage-format.ts'

function shortText(s: string, n: number): string {
  const chars = [...s]
  return chars.length <= n ? s : chars.slice(0, n - 1).join('').trimEnd() + '…'
}

function compactDuration(ms: number, withSeconds = false): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return seconds + 's'
  const mins = Math.floor(seconds / 60)
  const remSec = seconds % 60
  if (mins < 60) return withSeconds && remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMin = mins % 60
  return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`
}

export const DELIVERY_WINDOW_MS = 48 * 3600_000
export const STALE_SESSION_MS = 24 * 3600_000
export const MAX_RECENT_DELIVERIES = 5
export const DEFAULT_VISIBLE_DELIVERIES = 2

export type WorkbenchStageKey = 'plan' | 'coding' | 'rework' | 'verify' | 'review' | 'handoff'
export type WorkbenchStageState = 'done' | 'active' | 'pending' | 'failed' | 'stalled'
export type WorkbenchStatusFilter = 'all' | 'running' | 'attention' | 'done'

export type WorkbenchStageNode = {
  key: WorkbenchStageKey
  label: string
  roleLabel: string
  state: WorkbenchStageState
  model: string
  provider: string
  durationMs: number | null
  durationText: string
  runs: number
  totalTokens: number | null
  inputTokens: number | null
  cacheReadTokens: number | null
  uncachedInputTokens: number | null
  outputTokens: number | null
  tokenShare: number | null
  tokenShareText: string
  steps: TaskUsageStep[]
}

export type WorkbenchTaskEntry = {
  task: CanvasTask
  project: CanvasProject
}

export type WorkbenchModelAlert = {
  key: string
  model: string
  reason: string
  source: 'fault' | 'config' | 'warning'
  taskId?: string
  taskTitle?: string
}

const STAGE_META: Record<WorkbenchStageKey, { label: string; roleLabel: string }> = {
  plan: { label: '规划', roleLabel: '规划师' },
  coding: { label: '编码', roleLabel: '编码实施' },
  rework: { label: '返工', roleLabel: '返工修复' },
  verify: { label: '验货', roleLabel: '离线验货' },
  review: { label: '审查', roleLabel: '跨模型审查' },
  handoff: { label: '换家', roleLabel: '跨家接力' }
}

const STEP_FAILURE_RE = /fail|reject|error|timeout/i

function mapStepGroupState(steps: TaskUsageStep[]): WorkbenchStageState | null {
  if (!steps.length) return null
  if (steps.some(s => String(s.status || '').toLowerCase() === 'running')) return 'active'
  const last = steps[steps.length - 1]
  if (STEP_FAILURE_RE.test(String(last.status || ''))) return 'failed'
  return 'done'
}

export function buildTaskStagePipeline(task: CanvasTask, usage?: CanvasTaskUsageResult): WorkbenchStageNode[] {
  const steps = usage?.supported ? usage.steps : []
  const byStage = new Map<WorkbenchStageKey, TaskUsageStep[]>()
  for (const s of steps) {
    const canon = normalizeUsageStageKey(s.stage)
    const key: WorkbenchStageKey | null =
      canon === 'plan' || canon === 'coding' || canon === 'rework' || canon === 'verify' || canon === 'review' || canon === 'handoff'
        ? canon
        : null
    if (!key) continue
    const list = byStage.get(key) ?? []
    list.push(s)
    byStage.set(key, list)
  }

  const hasRework = (byStage.get('rework')?.length ?? 0) > 0 || (typeof task.reworkCount === 'number' && task.reworkCount > 0)
  const hasHandoff = (byStage.get('handoff')?.length ?? 0) > 0
  const keys: WorkbenchStageKey[] = ['plan', 'coding']
  if (hasRework) keys.push('rework')
  keys.push('verify', 'review')
  if (hasHandoff) keys.push('handoff')

  const taskTotalTokens = (() => {
    const explicit = usage?.totals?.totalTokens
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return explicit
    const sum = steps.reduce((acc, s) => acc + Math.max(0, s.totalTokens || 0), 0)
    return sum > 0 ? sum : 0
  })()

  const timingMap = new Map((task.stageTimings ?? []).map(st => [st.key, st]))
  const isFailedTask = task.tone === 'failed'
  const failedChecks = Boolean(task.checks?.some(c => c.status === 'failed'))
  const reviewRejected = task.review?.status === 'rejected' || task.review?.status === 'failed'

  return keys.map(key => {
    const meta = STAGE_META[key]
    const stageSteps = byStage.get(key) ?? []
    const stepState = mapStepGroupState(stageSteps)

    let state: WorkbenchStageState = 'pending'
    let durationMs: number | null = null
    let durationText = '—'

    const timing = key === 'coding' ? timingMap.get('coding')
      : key === 'verify' ? timingMap.get('verify')
      : key === 'review' ? timingMap.get('review')
      : key === 'plan' ? timingMap.get('dispatch')
      : undefined

    if (stepState) {
      state = stepState
    } else if (key === 'plan') {
      if (timing) state = timing.state === 'stalled' ? 'stalled' : timing.state
      else if (task.step >= 2 || task.tone === 'done') state = 'done'
      else if (task.tone === 'running') state = 'active'
    } else if (key === 'coding') {
      if (timing) state = timing.state === 'stalled' ? 'stalled' : timing.state
      else if (task.step >= 3 || task.tone === 'done') state = 'done'
      else if (task.step === 2 && task.tone === 'running') state = task.stalled ? 'stalled' : 'active'
      else if (isFailedTask && task.step === 2) state = 'failed'
    } else if (key === 'rework') {
      if (task.status === 'rework_queued') state = 'active'
      else if ((task.reworkCount ?? 0) > 0) state = isFailedTask ? 'failed' : 'done'
    } else if (key === 'verify') {
      if (failedChecks) state = 'failed'
      else if (timing) state = timing.state === 'stalled' ? 'stalled' : timing.state
      else if (task.step >= 4 || task.tone === 'done') state = 'done'
      else if (task.step === 3 && task.tone === 'running') state = task.stalled ? 'stalled' : 'active'
    } else if (key === 'review') {
      if (reviewRejected) state = 'failed'
      else if (timing) state = timing.state === 'stalled' ? 'stalled' : timing.state
      else if (task.step >= 5 || task.tone === 'done') state = 'done'
      else if (task.step === 4 && task.tone === 'running') state = task.stalled ? 'stalled' : 'active'
    } else if (key === 'handoff') {
      state = 'done'
    }

    if (stageSteps.length > 0) {
      const sumMs = stageSteps.reduce((acc, s) => acc + (typeof s.durationMs === 'number' && Number.isFinite(s.durationMs) ? s.durationMs : 0), 0)
      if (sumMs > 0) {
        durationMs = sumMs
        durationText = compactDuration(sumMs, sumMs < 3_600_000)
      }
    }
    if (durationMs === null && timing?.durationMs !== undefined && timing.durationMs > 0) {
      durationMs = timing.durationMs
      durationText = timing.durationText || compactDuration(timing.durationMs, timing.durationMs < 3_600_000)
    } else if (durationText === '—' && timing?.durationText) {
      durationText = timing.durationText
    }

    // Real model / provider attribution — never invent a model name.
    const stepModel = [...stageSteps].reverse().find(s => Boolean(s.model))?.model || ''
    const stepProvider = [...stageSteps].reverse().find(s => Boolean(s.provider))?.provider || ''
    let model = stepModel
    let provider = stepProvider
    if (!model && !provider) {
      if (key === 'review' && task.review?.reviewerProvider) {
        provider = task.review.reviewerProvider
      } else if (key === 'coding' && (task.model || task.provider)) {
        model = task.model || ''
        provider = task.provider || ''
      } else if (key === 'review' && task.step === 4 && (task.model || task.provider)) {
        model = task.model || ''
        provider = task.provider || ''
      }
    }

    const hasUsageSteps = stageSteps.length > 0
    const inputTokens = hasUsageSteps ? stageSteps.reduce((a, s) => a + Math.max(0, s.inputTokens || 0), 0) : null
    const cacheReadTokens = hasUsageSteps ? stageSteps.reduce((a, s) => a + Math.max(0, s.cacheReadTokens || 0), 0) : null
    const uncachedInputTokens = hasUsageSteps ? stageSteps.reduce((a, s) => a + Math.max(0, s.uncachedInputTokens || 0), 0) : null
    const outputTokens = hasUsageSteps ? stageSteps.reduce((a, s) => a + Math.max(0, s.outputTokens || 0), 0) : null
    const totalTokens = hasUsageSteps ? stageSteps.reduce((a, s) => a + Math.max(0, s.totalTokens || 0), 0) : null

    const tokenShare = hasUsageSteps && taskTotalTokens > 0 && totalTokens !== null
      ? resolveTokenShare(undefined, totalTokens, taskTotalTokens)
      : null
    const tokenShareText = tokenShare === null ? '—' : tokenShare <= 0 ? '0%' : `${(tokenShare * 100).toFixed(1)}%`

    return {
      key,
      label: meta.label,
      roleLabel: meta.roleLabel,
      state,
      model,
      provider,
      durationMs,
      durationText,
      runs: stageSteps.length,
      totalTokens,
      inputTokens,
      cacheReadTokens,
      uncachedInputTokens,
      outputTokens,
      tokenShare,
      tokenShareText,
      steps: stageSteps
    }
  })
}

export function defaultStageForTask(pipeline: WorkbenchStageNode[]): WorkbenchStageKey {
  const priority: WorkbenchStageState[] = ['failed', 'stalled', 'active']
  for (const state of priority) {
    const hit = pipeline.find(n => n.state === state)
    if (hit) return hit.key
  }
  for (let i = pipeline.length - 1; i >= 0; i--) {
    if (pipeline[i].state === 'done') return pipeline[i].key
  }
  return 'coding'
}

export function isTaskAttention(task: CanvasTask): boolean {
  return task.tone === 'decision' || task.tone === 'failed' || Boolean(task.stalled) || reportingFault(task)
}

export function taskSortWeight(task: CanvasTask): number {
  if (reportingFault(task)) return 0
  if (task.tone === 'decision') return 1
  if (task.stalled) return 2
  if (task.tone === 'failed') return 3
  if (task.tone === 'running') return 4
  if (task.tone === 'queued') return 5
  if (task.tone === 'paused') return 6
  return 7
}

export function flattenWorkbenchTasks(projects: CanvasProject[]): WorkbenchTaskEntry[] {
  const entries: WorkbenchTaskEntry[] = []
  for (const project of projects) {
    for (const task of project.tasks) {
      entries.push({ task, project })
    }
  }
  return entries.sort((a, b) =>
    taskSortWeight(a.task) - taskSortWeight(b.task) ||
    (b.task.lastActivityAt ?? 0) - (a.task.lastActivityAt ?? 0)
  )
}

export function filterWorkbenchTasks(
  entries: WorkbenchTaskEntry[],
  opts: { status: WorkbenchStatusFilter; projectId: string }
): WorkbenchTaskEntry[] {
  return entries.filter(({ task, project }) => {
    if (opts.projectId && opts.projectId !== 'all' && project.id !== opts.projectId) return false
    if (opts.status === 'all') return true
    if (opts.status === 'running') return task.tone === 'running' && !isTaskAttention(task)
    if (opts.status === 'attention') return isTaskAttention(task)
    if (opts.status === 'done') return task.tone === 'done'
    return true
  })
}

export function computeWorkbenchModelAlerts(
  entries: WorkbenchTaskEntry[],
  modelIssues: ModelIssue[] = [],
  modelWarnings: string[] = []
): WorkbenchModelAlert[] {
  const alerts: WorkbenchModelAlert[] = []
  const seen = new Set<string>()
  const push = (alert: WorkbenchModelAlert) => {
    if (seen.has(alert.key)) return
    seen.add(alert.key)
    alerts.push(alert)
  }

  for (const { task } of entries) {
    if (!reportingFault(task)) continue
    const h = health(task)
    if (!h) continue
    push({
      key: `fault:${task.id}:${h.model}:${h.reason}`,
      model: h.model || task.model || task.provider || '未知模型',
      reason: h.reason || '模型回报异常',
      source: 'fault',
      taskId: task.id,
      taskTitle: task.title
    })
  }

  for (const issue of modelIssues) {
    const reason = issue.reason === 'effort'
      ? `不支持强度 ${issue.effort}`
      : issue.reason === 'model'
        ? '目录中已无此模型'
        : `缺少 Agent ${issue.agent}`
    push({
      key: `config:${issue.slot}:${issue.model}:${issue.effort}`,
      model: issue.model || issue.agent || '未知模型',
      reason: `${issue.label}：${reason}`,
      source: 'config'
    })
  }

  for (const warn of modelWarnings) {
    const trimmed = warn.trim()
    if (!trimmed) continue
    const modelHit = trimmed.match(/\b(gemini-[a-z0-9._-]+|gpt-[a-z0-9._-]+|claude-[a-z0-9._-]+|grok-[a-z0-9._-]+)\b/i)?.[1] || '模型配置'
    push({
      key: `warn:${trimmed}`,
      model: modelHit,
      reason: shortText(trimmed, 80),
      source: 'warning'
    })
  }

  return alerts
}

export function summarizeTaskHeadline(task: CanvasTask): string {
  const h = health(task)
  if (h && !h.recoveredAt) return `${h.model || '模型'}：${h.reason}`
  if (task.tone === 'decision') return task.decision?.reason || task.detail || '等待你拍板下一步方案'
  if (task.tone === 'failed') {
    const failedCheck = task.checks?.find(c => c.status === 'failed')
    if (failedCheck) return `${failedCheck.label}未通过${failedCheck.detail ? '：' + shortText(failedCheck.detail, 56) : ''}`
    if (task.review?.status === 'rejected') return '跨模型审查未通过：' + shortText(task.review.summary || '请点开查看详情', 56)
    return task.detail || '任务执行失败'
  }
  if (task.stalled) return `超过 ${Math.max(1, Math.floor((task.stalledSec ?? 0) / 60))} 分钟无新输出，疑似卡住`
  if (task.microActions?.length) return shortText(task.microActions[0].text, 72)
  if (task.detail) return shortText(task.detail, 72)
  return task.label || '等待处理'
}

/* ── v4 Project-Centric Dynamic Workflow Canvas Engine ── */

/** Contract A.1: Strictly strip UT personal todos and needs_you / decision cards from task-canvas. */
export function isCanvasNoiseTask(task: Pick<CanvasTask, 'source' | 'status' | 'tone'>): boolean {
  if (task.source === 'ut') return true
  if (task.tone === 'decision') return true
  if (task.status === 'needs_you' || task.status === 'needs_decision') return true
  return false
}

export function normalizeSessionTitle(raw: string): string {
  return raw
    .replace(/^\s*(?:\[[^\]]{1,40}\]|【[^】]{1,40}】)\s*/g, '')
    .toLowerCase()
    .replace(/[\s:：·•\-_—/\\.,，。；;、()（）[\]【】"'`]+/g, '')
    .trim()
}

function titleBigrams(norm: string): Set<string> {
  const out = new Set<string>()
  if (norm.length < 2) {
    if (norm) out.add(norm)
    return out
  }
  for (let i = 0; i < norm.length - 1; i++) out.add(norm.slice(i, i + 2))
  return out
}

function titlesOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizeSessionTitle(aRaw)
  const b = normalizeSessionTitle(bRaw)
  if (!a || !b) return false
  if (a === b) return true
  if (Math.min(a.length, b.length) >= 4 && (a.includes(b) || b.includes(a))) return true
  // Compare bigram overlap so `[慧印万佳] V20 修订` matches `V20 修订：新增模板水印管理页`.
  const ba = titleBigrams(a)
  const bb = titleBigrams(b)
  let shared = 0
  for (const gram of ba) if (bb.has(gram)) shared++
  const minSize = Math.min(ba.size, bb.size)
  if (minSize >= 3 && shared / minSize >= 0.6) return true
  return false
}

function isStaleIdleSession(task: CanvasTask, now: number): boolean {
  if (task.source !== 'session') return false
  if (task.tone === 'running') return false
  const isIdle = task.status === 'idle' || task.tone === 'paused'
  if (!isIdle) return false
  const ts = task.lastActivityAt ?? task.heartbeat ?? 0
  if (ts <= 0) return false
  return now - ts >= STALE_SESSION_MS
}

/** Contract B.2: Strip noise + drop stale/duplicate session worktrees within a project. */
export function dedupeProjectTasks(tasks: CanvasTask[], now: number): CanvasTask[] {
  const clean = tasks.filter(t => !isCanvasNoiseTask(t))
  const nonSessions = clean.filter(t => t.source !== 'session')
  const sessions = clean.filter(t => t.source === 'session')

  const keptSessions: CanvasTask[] = []
  // Prefer running sessions first, then most recently active.
  const sortedSessions = [...sessions].sort((a, b) =>
    Number(b.tone === 'running') - Number(a.tone === 'running') ||
    (b.lastActivityAt ?? b.heartbeat ?? 0) - (a.lastActivityAt ?? a.heartbeat ?? 0)
  )
  for (const sess of sortedSessions) {
    if (isStaleIdleSession(sess, now)) continue
    if (nonSessions.some(other => other.tone !== 'done' && titlesOverlap(sess.title, other.title))) continue
    if (nonSessions.some(other => titlesOverlap(sess.title, other.title) && normalizeSessionTitle(sess.title).length >= 4 && normalizeSessionTitle(sess.title) === normalizeSessionTitle(other.title))) continue
    if (keptSessions.some(existing => titlesOverlap(sess.title, existing.title))) continue
    keptSessions.push(sess)
  }
  return [...nonSessions, ...keptSessions]
}

export type DeliveryItem = {
  id: string
  timeLabel: string
  title: string
  summary: string
  tag: '已交付'
  timestamp: number
  task: CanvasTask
}

function formatDeliveryTime(ts: number, now: number): string {
  if (ts <= 0) return '已完成'
  const startOfToday = new Date(now).setHours(0, 0, 0, 0)
  const startOfYesterday = startOfToday - 86_400_000
  const date = new Date(ts)
  const hhmm = date.toTimeString().slice(0, 5)
  if (ts >= startOfToday) return hhmm
  if (ts >= startOfYesterday) return '昨日'
  const days = Math.max(2, Math.floor((startOfToday - ts) / 86_400_000) + 1)
  if (days <= 7) return `${days}天前`
  return `${date.getMonth() + 1}/${date.getDate()}`
}

function summarizeDeliveryResult(task: CanvasTask): string {
  if (task.review?.status === 'approved') return '已合入并通过跨模型审查'
  if (task.commandStats && task.commandStats.total > 0 && task.commandStats.failed === 0) {
    return task.commandStats.testsExecuted > 0
      ? `离线验收通过（${task.commandStats.testsExecuted} 项单测）`
      : `离线验收命令 ${task.commandStats.passed}/${task.commandStats.total} 通过`
  }
  if (task.spec?.doneMeans) return shortText(task.spec.doneMeans.replace(/\s+/g, ' '), 44)
  if (task.branch) return `已交付分支 ${task.branch}`
  const micro = task.microActions?.[0]?.text
  if (micro && !micro.includes(task.title) && !/已交付/.test(micro)) return shortText(micro, 44)
  return ''
}

/** Contract C.2: Split completed milestones into recent 48h (max 5) vs older archive. */
export function splitDeliveryHistory(
  tasks: CanvasTask[],
  historyTasks: CanvasTask[] = [],
  now: number = Date.now()
): { recent: DeliveryItem[]; older: DeliveryItem[] } {
  const seen = new Set<string>()
  const done: CanvasTask[] = []
  for (const t of [...tasks, ...historyTasks]) {
    if (isCanvasNoiseTask(t)) continue
    if (t.tone !== 'done') continue
    if (seen.has(t.id)) continue
    seen.add(t.id)
    done.push(t)
  }
  done.sort((a, b) => {
    const ta = a.deliveredAtMs ?? a.lastActivityAt ?? a.heartbeat ?? 0
    const tb = b.deliveredAtMs ?? b.lastActivityAt ?? b.heartbeat ?? 0
    return tb - ta
  })
  const cutoff = now - DELIVERY_WINDOW_MS
  const recent: DeliveryItem[] = []
  const older: DeliveryItem[] = []
  for (const task of done) {
    const timestamp = task.deliveredAtMs ?? task.lastActivityAt ?? task.heartbeat ?? 0
    const item: DeliveryItem = {
      id: task.id,
      timeLabel: formatDeliveryTime(timestamp, now) || task.deliveredAt || '已完成',
      title: task.title,
      summary: summarizeDeliveryResult(task),
      tag: '已交付',
      timestamp,
      task
    }
    if (timestamp >= cutoff && recent.length < MAX_RECENT_DELIVERIES) {
      recent.push(item)
    } else {
      older.push(item)
    }
  }
  return { recent, older }
}

/** Pick deliveries shown in the compact top rail (default max 2, expandable to all recent / older archive / collapsed). */
export function selectVisibleDeliveries(
  recent: DeliveryItem[],
  older: DeliveryItem[],
  opts: { showAllRecent?: boolean; showOlder?: boolean; collapsed?: boolean } = {}
): DeliveryItem[] {
  if (opts.collapsed) return []
  if (opts.showOlder) return [...recent, ...older]
  if (opts.showAllRecent) return recent
  return recent.slice(0, DEFAULT_VISIBLE_DELIVERIES)
}

const TIMELINE_CLOCK_PREFIX_RE = /^(?:\d{1,2}:\d{2}(?::\d{2})?\s+|(?:\d{4}[-/])?\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\s+)/
const TIMELINE_CANON_MAP: Record<string, string> = {
  '转为失败': '任务失败',
  '转为已交付': '已交付',
  '转为已取消': '已取消',
  '转为已暂停': '任务暂停'
}

/** Strip leading timestamp and normalize equivalent event/transition labels for deduplication. */
export function normalizeTimelineText(line: string): string {
  const stripped = line.trim().replace(TIMELINE_CLOCK_PREFIX_RE, '').replace(/\s+/g, ' ').trim()
  return TIMELINE_CANON_MAP[stripped] || stripped
}

/** Deduplicate timeline lines by normalized text, preserving the timestamped entry when both appear. */
export function dedupeTimelineLines(lines: string[]): string[] {
  const out: string[] = []
  const idxByNorm = new Map<string, number>()
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const norm = normalizeTimelineText(trimmed)
    if (!norm) continue
    const hasClock = TIMELINE_CLOCK_PREFIX_RE.test(trimmed)
    const prevIdx = idxByNorm.get(norm)
    if (prevIdx !== undefined) {
      if (!TIMELINE_CLOCK_PREFIX_RE.test(out[prevIdx]) && hasClock) {
        out[prevIdx] = trimmed
      }
      continue
    }
    idxByNorm.set(norm, out.length)
    out.push(trimmed)
  }
  return out
}

export type WorkflowNodeTone = 'done' | 'running' | 'warn' | 'upcoming'

export type WorkflowNode = {
  id: string
  taskId: string
  stage: string
  badge: string
  badgeTone: 'done' | 'run' | 'warn' | 'wait'
  cls: WorkflowNodeTone
  title: string
  detail: string
  model: string
  elapsed: string
  task: CanvasTask
  stageKey?: WorkbenchStageKey
  logs: string[]
  isSynthetic?: boolean
  isChild?: boolean
}

export type ProjectWorkflow = {
  id: string
  title: string
  flowType: 'fanout' | 'linear'
  planNode?: WorkflowNode
  children?: WorkflowNode[]
  joinNode?: WorkflowNode
  linearNodes?: WorkflowNode[]
  primaryTask: CanvasTask
  memberTaskIds: string[]
}

const CHILD_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const stageNumbers = ['①', '②', '③', '④', '⑤', '⑥']

function taskLogsFromCanvas(task: CanvasTask): string[] {
  const raw: string[] = []
  for (const ev of (task.timeline?.length ? task.timeline : task.events).slice(0, 8)) {
    const clock = ev.at ? new Date(ev.at).toTimeString().slice(0, 5) + ' ' : ''
    raw.push(clock + ev.text)
  }
  for (const m of task.microActions ?? []) {
    raw.push(m.text)
  }
  return dedupeTimelineLines(raw)
}

function modelLabelFor(task: CanvasTask, stageModel?: string, stageProvider?: string): string {
  const m = stageModel || task.model || stageProvider || task.provider || ''
  return m === '本地会话' ? '本地会话' : m
}

function stageBadge(state: WorkbenchStageState, task?: CanvasTask): { badge: string; badgeTone: WorkflowNode['badgeTone']; cls: WorkflowNodeTone } {
  if (state === 'done') return { badge: '已完成', badgeTone: 'done', cls: 'done' }
  if (state === 'failed') return { badge: '异常', badgeTone: 'warn', cls: 'warn' }
  if (state === 'stalled') return { badge: '疑似卡住', badgeTone: 'warn', cls: 'warn' }
  if (state === 'active') {
    if (task && reportingFault(task)) return { badge: '模型预警', badgeTone: 'warn', cls: 'warn' }
    if (task?.stalled) return { badge: '疑似卡住', badgeTone: 'warn', cls: 'warn' }
    return { badge: '进行中', badgeTone: 'run', cls: 'running' }
  }
  return { badge: '待进入', badgeTone: 'wait', cls: 'upcoming' }
}

function buildChildWorkflowNode(child: CanvasTask, idx: number, usage?: CanvasTaskUsageResult): WorkflowNode {
  const fault = reportingFault(child)
  const fInfo = fault ? health(child) : undefined
  const letter = CHILD_LETTERS[idx] || String(idx + 1)
  const stage = `子代理 ${letter}`
  const isDone = child.tone === 'done'
  const isWarn = child.tone === 'failed' || Boolean(child.stalled) || fault
  const isRun = child.tone === 'running' && !isWarn

  const badge = isDone ? '已就绪 ✓'
    : fault ? '模型预警'
    : child.stalled ? '疑似卡住'
    : child.tone === 'failed' ? '失败'
    : child.step === 3 ? '验货中'
    : child.step === 4 ? '审查中'
    : isRun ? '编码中'
    : child.tone === 'paused' ? '已暂停'
    : '等调度'
  const badgeTone: WorkflowNode['badgeTone'] = isDone ? 'done' : isWarn ? 'warn' : isRun ? 'run' : 'wait'
  const cls: WorkflowNodeTone = isDone ? 'done' : isWarn ? 'warn' : isRun ? 'running' : 'upcoming'

  const pipe = usage?.supported ? buildTaskStagePipeline(child, usage) : []
  const activeStage = pipe.find(s => s.state === 'active' || s.state === 'failed') ?? pipe.filter(s => s.state === 'done').at(-1)
  const detail = fault && fInfo
    ? `${fInfo.model || '模型'} · ${fInfo.reason}`
    : child.stalled
      ? `超过 ${Math.max(1, Math.floor((child.stalledSec ?? 0) / 60))} 分钟无新输出`
      : child.microActions?.[0]?.text || child.detail || ''

  return {
    id: `child:${child.id}`,
    taskId: child.id,
    stage,
    badge,
    badgeTone,
    cls,
    title: child.title,
    detail: shortText(detail, 64),
    model: modelLabelFor(child, activeStage?.model, activeStage?.provider),
    elapsed: child.stalled && child.stalledSec ? `${child.elapsed}（停滞${Math.max(1, Math.floor(child.stalledSec / 60))}m）` : child.elapsed,
    task: child,
    stageKey: activeStage?.key ?? (child.step === 3 ? 'verify' : child.step === 4 ? 'review' : 'coding'),
    logs: taskLogsFromCanvas(child),
    isChild: true
  }
}

function buildLinearWorkflowNodes(task: CanvasTask, usage?: CanvasTaskUsageResult): WorkflowNode[] {
  // For session / bot tasks, render compact real execution cards rather than empty kernel stage boxes.
  if (task.source === 'session' || task.source === 'project') {
    const fault = reportingFault(task)
    const isDone = task.tone === 'done'
    const isWarn = task.tone === 'failed' || Boolean(task.stalled) || fault
    const isRun = task.tone === 'running' && !isWarn
    const badge = isDone ? '已完成' : fault ? '模型预警' : task.stalled ? '疑似卡住' : isRun ? '进行中' : task.tone === 'paused' ? '已暂停' : '挂起待办'
    const badgeTone: WorkflowNode['badgeTone'] = isDone ? 'done' : isWarn ? 'warn' : isRun ? 'run' : 'wait'
    const cls: WorkflowNodeTone = isDone ? 'done' : isWarn ? 'warn' : isRun ? 'running' : 'upcoming'
    const detail = task.microActions?.[0]?.text || task.detail || task.spec?.doneMeans || ''
    return [{
      id: `node:${task.id}:main`,
      taskId: task.id,
      stage: task.source === 'session' ? '① 本地会话' : '① 项目推进',
      badge,
      badgeTone,
      cls,
      title: task.title,
      detail: shortText(detail, 72),
      model: modelLabelFor(task),
      elapsed: task.stalled && task.stalledSec ? `${task.elapsed}（停滞${Math.max(1, Math.floor(task.stalledSec / 60))}m）` : task.elapsed,
      task,
      stageKey: 'coding',
      logs: taskLogsFromCanvas(task)
    }]
  }

  // Kernel task: dynamically render ONLY steps that actually ran/are active + at most 1 upcoming next step.
  const pipeline = buildTaskStagePipeline(task, usage)
  const nodes: WorkflowNode[] = []
  let includedUpcoming = false

  for (const stage of pipeline) {
    const hasActivity = stage.state !== 'pending' || stage.runs > 0
    if (hasActivity) {
      const { badge, badgeTone, cls } = stageBadge(stage.state, stage.state === 'active' ? task : undefined)
      const stageDetail = (() => {
        if (stage.state === 'active' && reportingFault(task)) {
          const h = health(task)
          return `${h?.model || '模型'} · ${h?.reason || '回报异常'}`
        }
        if (stage.state === 'active' && task.stalled) {
          return `连续 ${Math.max(1, Math.floor((task.stalledSec ?? 0) / 60))} 分钟无新输出`
        }
        if (stage.key === 'verify' && task.commandStats) {
          return `离线命令 ${task.commandStats.passed}/${task.commandStats.total} 通过` + (task.commandStats.testsExecuted > 0 ? `（${task.commandStats.testsExecuted} 单测）` : '')
        }
        if (stage.key === 'review' && task.review?.summary) {
          return shortText(task.review.summary.replace(/\s+/g, ' '), 56)
        }
        if (stage.state === 'active' && task.microActions?.[0]?.text) {
          return shortText(task.microActions[0].text, 56)
        }
        if (stage.runs > 0 && stage.tokenShareText !== '—') {
          return `${stage.runs} 次 · Token 占比 ${stage.tokenShareText}`
        }
        if (stage.state === 'done' && task.detail && stage.key === 'coding') {
          return shortText(task.detail, 56)
        }
        return ''
      })()
      const idx = nodes.length
      nodes.push({
        id: `node:${task.id}:${stage.key}`,
        taskId: task.id,
        stage: `${stageNumbers[idx] || idx + 1} ${stage.label}`,
        badge,
        badgeTone,
        cls,
        title: stage.key === 'coding' ? task.title : `${stage.roleLabel}`,
        detail: stageDetail,
        model: modelLabelFor(task, stage.model, stage.provider),
        elapsed: stage.durationText !== '—' ? stage.durationText : (stage.state === 'active' ? task.elapsed : ''),
        task,
        stageKey: stage.key,
        logs: taskLogsFromCanvas(task)
      })
    } else if (!includedUpcoming && nodes.length > 0 && task.tone !== 'done' && task.tone !== 'failed') {
      includedUpcoming = true
      const idx = nodes.length
      nodes.push({
        id: `node:${task.id}:${stage.key}`,
        taskId: task.id,
        stage: `${stageNumbers[idx] || idx + 1} ${stage.label}`,
        badge: '待进入',
        badgeTone: 'wait',
        cls: 'upcoming',
        title: stage.roleLabel,
        detail: `等待前序步骤完成后自动进入`,
        model: stage.model || stage.provider || '',
        elapsed: '待开始',
        task,
        stageKey: stage.key,
        logs: []
      })
    }
  }

  // Fallback for a freshly queued task with zero started stages.
  if (nodes.length === 0) {
    nodes.push({
      id: `node:${task.id}:queued`,
      taskId: task.id,
      stage: '① 等调度',
      badge: task.status === 'rework_queued' ? '待返工' : task.status === 'paused' ? '已暂停' : '等调度',
      badgeTone: 'wait',
      cls: 'upcoming',
      title: task.title,
      detail: task.blockedBy?.length ? `等待前置 ${task.blockedBy.length} 单完成` : task.detail,
      model: modelLabelFor(task),
      elapsed: task.elapsed,
      task,
      stageKey: 'plan',
      logs: taskLogsFromCanvas(task)
    })
  }
  return nodes
}

function taskDeps(task: CanvasTask): string[] {
  return [...new Set([...(task.blockedBy ?? []), ...(task.predecessors ?? [])])]
}

function workflowSortPriority(w: ProjectWorkflow): number {
  const hasWarn = [w.planNode, ...(w.children ?? []), w.joinNode, ...(w.linearNodes ?? [])]
    .some(n => n?.cls === 'warn')
  if (hasWarn) return 0
  if (w.flowType === 'fanout') return 1
  if (w.primaryTask.tone === 'running') return 2
  if (w.primaryTask.tone === 'failed') return 3
  if (w.primaryTask.tone === 'paused') return 4
  if (w.primaryTask.tone === 'queued') return 5
  return 6
}

/**
 * Contract C.3: Assemble dynamic workflows from tasks + parentTaskId/fanoutDepth/blockedBy/predecessors.
 * Groups parent -> parallel children -> joinNode automatically; renders linear tasks with only real steps.
 */
export function buildProjectWorkflows(
  _project: CanvasProject,
  liveTasks: CanvasTask[],
  allKnownTasks: CanvasTask[],
  usageByTask: Record<string, CanvasTaskUsageResult | undefined> = {}
): { workflows: ProjectWorkflow[]; nextHint: string } {
  const byId = new Map<string, CanvasTask>()
  for (const t of allKnownTasks) if (!isCanvasNoiseTask(t)) byId.set(t.id, t)
  for (const t of liveTasks) byId.set(t.id, t)

  const used = new Set<string>()
  const workflows: ProjectWorkflow[] = []

  // Pass 1: Explicit parentTaskId fanout groups (including done children if parent or sibling is still active!).
  const byParent = new Map<string, CanvasTask[]>()
  for (const t of byId.values()) {
    if (!t.parentTaskId) continue
    const list = byParent.get(t.parentTaskId) ?? []
    list.push(t)
    byParent.set(t.parentTaskId, list)
  }

  for (const [parentId, rawChildren] of byParent) {
    const parentTask = byId.get(parentId)
    const activeTouch = rawChildren.some(c => c.tone !== 'done') || (parentTask && parentTask.tone !== 'done')
    if (!activeTouch) continue

    // Separate a join task if one of the children depends on >= 2 sibling children.
    const rawIds = new Set(rawChildren.map(c => c.id))
    let joinTask: CanvasTask | undefined
    const fanoutChildren: CanvasTask[] = []
    for (const c of rawChildren) {
      const siblingDeps = taskDeps(c).filter(d => d !== c.id && rawIds.has(d))
      if (siblingDeps.length >= 2 && !joinTask) {
        joinTask = c
      } else {
        fanoutChildren.push(c)
      }
    }
    // Also search outside rawChildren for any task whose blockedBy/predecessors points to >= 2 children.
    if (!joinTask) {
      const childIds = new Set(fanoutChildren.map(c => c.id))
      for (const candidate of byId.values()) {
        if (candidate.id === parentId || childIds.has(candidate.id) || used.has(candidate.id)) continue
        const hits = taskDeps(candidate).filter(d => childIds.has(d))
        if (hits.length >= 2) {
          joinTask = candidate
          break
        }
      }
    }

    const isFanout = fanoutChildren.length >= 2 || (Boolean(parentTask) && fanoutChildren.some(c => (c.fanoutDepth ?? 0) > 0))
    if (!isFanout) continue

    const doneCount = fanoutChildren.filter(c => c.tone === 'done').length
    const total = fanoutChildren.length
    const planTask = parentTask ?? fanoutChildren[0]
    const planNode: WorkflowNode = parentTask
      ? {
          id: `plan:${parentTask.id}`,
          taskId: parentTask.id,
          stage: '① 规划拆单',
          badge: parentTask.tone === 'done' ? '已完成' : parentTask.tone === 'running' ? '拆单中' : parentTask.label,
          badgeTone: parentTask.tone === 'done' ? 'done' : parentTask.tone === 'running' ? 'run' : 'wait',
          cls: parentTask.tone === 'done' ? 'done' : parentTask.tone === 'running' ? 'running' : 'upcoming',
          title: parentTask.title,
          detail: `拆成 ${total} 路独立施工${joinTask ? ' + 1 合龙' : ''}`,
          model: modelLabelFor(parentTask),
          elapsed: parentTask.elapsed,
          task: parentTask,
          stageKey: 'plan',
          logs: taskLogsFromCanvas(parentTask)
        }
      : {
          id: `plan:synth:${parentId}`,
          taskId: planTask.id,
          stage: '① 规划拆单',
          badge: '已拆单',
          badgeTone: 'done',
          cls: 'done',
          title: `并行扇出 ${total} 路子任务`,
          detail: `共享父任务 ${parentId.slice(0, 8)}`,
          model: '',
          elapsed: '',
          task: planTask,
          stageKey: 'plan',
          logs: [],
          isSynthetic: true
        }

    const childNodes = fanoutChildren.map((c, i) => buildChildWorkflowNode(c, i, usageByTask[c.id]))
    const joinNode: WorkflowNode | undefined = joinTask ? (() => {
      const remaining = total - doneCount
      const isJoinDone = joinTask.tone === 'done'
      const isJoinRun = joinTask.tone === 'running'
      const isJoinWarn = joinTask.tone === 'failed' || Boolean(joinTask.stalled) || reportingFault(joinTask)
      const badge = isJoinDone ? '已合龙'
        : isJoinWarn ? (joinTask.stalled ? '疑似卡住' : '异常')
        : isJoinRun ? '合龙中'
        : remaining > 0 ? `等 ${doneCount}/${total} 完成` : '待触发'
      const badgeTone: WorkflowNode['badgeTone'] = isJoinDone ? 'done' : isJoinWarn ? 'warn' : isJoinRun ? 'run' : 'wait'
      const cls: WorkflowNodeTone = isJoinDone ? 'done' : isJoinWarn ? 'warn' : isJoinRun ? 'running' : 'upcoming'
      return {
        id: `join:${joinTask.id}`,
        taskId: joinTask.id,
        stage: '④ 合龙验货',
        badge,
        badgeTone,
        cls,
        title: joinTask.title,
        detail: `${doneCount} / ${total} 子任务已完成` + (remaining > 0 ? '，待收口后自动触发' : ''),
        model: modelLabelFor(joinTask),
        elapsed: isJoinRun || isJoinDone ? joinTask.elapsed : '等待触发',
        task: joinTask,
        stageKey: isJoinRun ? 'verify' : 'review',
        logs: taskLogsFromCanvas(joinTask).length
          ? taskLogsFromCanvas(joinTask)
          : [`依赖前置：${childNodes.map(cn => `${cn.stage}（${cn.cls === 'done' ? '✓' : cn.badge}）`).join('、')}`]
      }
    })() : undefined

    if (parentTask) used.add(parentTask.id)
    for (const c of fanoutChildren) used.add(c.id)
    if (joinTask) used.add(joinTask.id)

    workflows.push({
      id: `wf:fanout:${parentId}`,
      title: parentTask?.title || joinTask?.title || `并行任务组（${total} 路）`,
      flowType: 'fanout',
      planNode,
      children: childNodes,
      ...(joinNode ? { joinNode } : {}),
      primaryTask: parentTask ?? joinTask ?? fanoutChildren[0],
      memberTaskIds: [
        ...(parentTask ? [parentTask.id] : []),
        ...fanoutChildren.map(c => c.id),
        ...(joinTask ? [joinTask.id] : [])
      ]
    })
  }

  // Pass 2: Implicit fanout where a join task's blockedBy/predecessors points to >= 2 unconsumed tasks.
  for (const candidate of liveTasks) {
    if (used.has(candidate.id)) continue
    const depTasks = taskDeps(candidate)
      .filter(id => id !== candidate.id && !used.has(id) && byId.has(id))
      .map(id => byId.get(id)!)
    if (depTasks.length < 2) continue
    // Only form implicit fanout if at least one dep is non-done or candidate is still queued/running.
    if (candidate.tone === 'done' && depTasks.every(d => d.tone === 'done')) continue

    const doneCount = depTasks.filter(d => d.tone === 'done').length
    const total = depTasks.length
    const childNodes = depTasks.map((c, i) => buildChildWorkflowNode(c, i, usageByTask[c.id]))
    const isJoinRun = candidate.tone === 'running'
    const isJoinWarn = candidate.tone === 'failed' || Boolean(candidate.stalled) || reportingFault(candidate)
    const joinNode: WorkflowNode = {
      id: `join:${candidate.id}`,
      taskId: candidate.id,
      stage: '合龙验货',
      badge: isJoinWarn ? '异常' : isJoinRun ? '合龙中' : doneCount < total ? `等 ${doneCount}/${total} 完成` : '待触发',
      badgeTone: isJoinWarn ? 'warn' : isJoinRun ? 'run' : 'wait',
      cls: isJoinWarn ? 'warn' : isJoinRun ? 'running' : 'upcoming',
      title: candidate.title,
      detail: `${doneCount} / ${total} 前置任务已完成`,
      model: modelLabelFor(candidate),
      elapsed: isJoinRun ? candidate.elapsed : '等待触发',
      task: candidate,
      stageKey: isJoinRun ? 'verify' : 'review',
      logs: taskLogsFromCanvas(candidate).length
        ? taskLogsFromCanvas(candidate)
        : [`依赖前置：${childNodes.map(cn => `${cn.stage}（${cn.cls === 'done' ? '✓' : cn.badge}）`).join('、')}`]
    }
    const planNode: WorkflowNode = {
      id: `plan:join:${candidate.id}`,
      taskId: depTasks[0].id,
      stage: '① 并行拆单',
      badge: '并行中',
      badgeTone: 'done',
      cls: 'done',
      title: `拆成 ${total} 路并行子任务`,
      detail: `汇总至：${shortText(candidate.title, 36)}`,
      model: '',
      elapsed: '',
      task: depTasks[0],
      stageKey: 'plan',
      logs: [],
      isSynthetic: true
    }

    for (const d of depTasks) used.add(d.id)
    used.add(candidate.id)
    workflows.push({
      id: `wf:implicit:${candidate.id}`,
      title: candidate.title,
      flowType: 'fanout',
      planNode,
      children: childNodes,
      joinNode,
      primaryTask: candidate,
      memberTaskIds: [...depTasks.map(d => d.id), candidate.id]
    })
  }

  // Pass 3: Remaining active tasks (running / failed / paused) become linear workflows.
  const leftoverQueued: CanvasTask[] = []
  const leftoverPlanned: CanvasTask[] = []
  for (const t of liveTasks) {
    if (used.has(t.id)) continue
    if (t.tone === 'done') continue
    if (t.tone === 'queued' && (t.source === 'project' || t.status === 'planned')) {
      leftoverPlanned.push(t)
      continue
    }
    if (t.tone === 'queued') {
      leftoverQueued.push(t)
      continue
    }
    used.add(t.id)
    workflows.push({
      id: `wf:linear:${t.id}`,
      title: t.title,
      flowType: 'linear',
      linearNodes: buildLinearWorkflowNodes(t, usageByTask[t.id]),
      primaryTask: t,
      memberTaskIds: [t.id]
    })
  }

  // If project has NO active/fanout workflow at all, promote the first queued task so user can still inspect it.
  if (workflows.length === 0 && leftoverQueued.length > 0) {
    const first = leftoverQueued.shift()!
    workflows.push({
      id: `wf:linear:${first.id}`,
      title: first.title,
      flowType: 'linear',
      linearNodes: buildLinearWorkflowNodes(first, usageByTask[first.id]),
      primaryTask: first,
      memberTaskIds: [first.id]
    })
  }

  workflows.sort((a, b) => workflowSortPriority(a) - workflowSortPriority(b))

  const hintParts: string[] = []
  if (leftoverQueued.length > 0) {
    hintParts.push(`等调度 ${leftoverQueued.length} 项：${leftoverQueued.slice(0, 2).map(t => shortText(t.title, 26)).join('、')}${leftoverQueued.length > 2 ? '…' : ''}`)
  }
  if (leftoverPlanned.length > 0) {
    hintParts.push(`挂起待办（不占并发）${leftoverPlanned.length} 项：${leftoverPlanned.slice(0, 2).map(t => shortText(t.title, 26)).join('、')}${leftoverPlanned.length > 2 ? '…' : ''}`)
  }
  const nextHint = hintParts.join(' · ')
  return { workflows, nextHint }
}

export type GlobalModelAlert = {
  key: string
  projectId: string
  projectName: string
  taskId?: string
  taskTitle?: string
  model: string
  reason: string
  lastProgressText?: string
  lastProgressAt?: number
  severity: 'warn' | 'error'
}

export type ProjectHealthInfo = {
  ok: boolean
  severity: 'ok' | 'warn' | 'error'
  text: string
  alerts: GlobalModelAlert[]
}

export type ProjectWorkspaceItem = {
  id: string
  name: string
  project: CanvasProject
  bucket: 'active' | 'quiet'
  status: 'warn' | 'fanout' | 'running' | 'failed' | 'paused' | 'quiet'
  dotClass: 'dot-live' | 'dot-purple' | 'dot-warn' | 'dot-idle'
  pill: string
  pillClass: string
  sub: string
  health: ProjectHealthInfo
  tokenText: string
  tokenTotal: number
  recentDelivered: DeliveryItem[]
  olderDelivered: DeliveryItem[]
  workflows: ProjectWorkflow[]
  nextHint: string
  activeTaskCount: number
  fanoutChildCount: number
}

function buildTokenChipText(project: CanvasProject, analytics?: CanvasUsageAnalyticsResult): { tokenText: string; tokenTotal: number } {
  if (!analytics?.supported || !analytics.byProject.length) return { tokenText: '', tokenTotal: 0 }
  const memberIds = new Set([project.id, project.kernelProjectId, ...project.members.map(m => m.id)].filter(Boolean).map(v => String(v).toLowerCase()))
  const matched = analytics.byProject.filter(r => memberIds.has(r.key.toLowerCase()) || (r.label && memberIds.has(r.label.toLowerCase())))
  const total = matched.reduce((acc, r) => acc + Math.max(0, r.totalTokens || 0), 0)
  if (total <= 0) return { tokenText: '', tokenTotal: 0 }
  const globalTotal = analytics.summary?.totalTokens || analytics.byProject.reduce((acc, r) => acc + Math.max(0, r.totalTokens || 0), 0)
  const share = globalTotal > 0 ? resolveTokenShare(undefined, total, globalTotal) : 0
  const shareText = share > 0 ? ` · 占比 ${(share * 100).toFixed(1)}%` : ''
  // Strictly NO cost or price fields — only real Token count and tokenShare.
  return { tokenText: `近 7 天 ${formatTokensCompact(total)} Token${shareText}`, tokenTotal: total }
}

function stampShort(at?: number): string {
  if (!at || at <= 0) return ''
  return new Date(at).toTimeString().slice(0, 5)
}

function computeProjectHealth(
  project: CanvasProject,
  tasks: CanvasTask[]
): ProjectHealthInfo {
  const alerts: GlobalModelAlert[] = []
  for (const t of tasks) {
    if (reportingFault(t)) {
      const h = health(t)
      if (h) {
        alerts.push({
          key: `fault:${t.id}:${h.model}:${h.reason}`,
          projectId: project.id,
          projectName: project.name,
          taskId: t.id,
          taskTitle: t.title,
          model: h.model || t.model || t.provider || '未知模型',
          reason: h.reason || '模型调用异常',
          ...(h.progress?.text ? { lastProgressText: h.progress.text } : {}),
          ...(h.progress?.at ? { lastProgressAt: h.progress.at } : {}),
          severity: 'error'
        })
      }
    } else if (t.stalled && t.tone === 'running') {
      const stalledMin = Math.max(1, Math.floor((t.stalledSec ?? 0) / 60))
      alerts.push({
        key: `stalled:${t.id}`,
        projectId: project.id,
        projectName: project.name,
        taskId: t.id,
        taskTitle: t.title,
        model: t.model || t.provider || '执行模型',
        reason: `连续 ${stalledMin} 分钟无新输出`,
        ...(t.microActions?.[0]?.text ? { lastProgressText: shortText(t.microActions[0].text, 36) } : {}),
        ...(t.lastActivityAt ? { lastProgressAt: t.lastActivityAt } : {}),
        severity: 'warn'
      })
    }
  }
  if (!alerts.length) {
    const models = [...new Set(tasks.filter(t => t.tone === 'running').map(t => t.model || t.provider).filter(Boolean))]
    return {
      ok: true,
      severity: 'ok',
      text: models.length ? `模型健康 · ${models.slice(0, 2).join(' / ')} 正常` : '全部模型健康',
      alerts: []
    }
  }
  const top = alerts[0]
  const severity = alerts.some(a => a.severity === 'error') ? 'error' : 'warn'
  const progressPart = top.lastProgressText || top.lastProgressAt
    ? `（最后进度 ${[top.lastProgressText, stampShort(top.lastProgressAt)].filter(Boolean).join(' ')}）`
    : ''
  const text = `${severity === 'error' ? '模型故障' : '模型提醒'}：${top.model} ${top.reason}${top.taskTitle ? ` · 影响「${shortText(top.taskTitle, 20)}」` : ''}${progressPart}`
  return { ok: false, severity, text, alerts }
}

export function buildProjectWorkspaces(
  projects: CanvasProject[],
  opts: {
    now?: number
    usageByTask?: Record<string, CanvasTaskUsageResult | undefined>
    usageAnalytics?: CanvasUsageAnalyticsResult
    modelIssues?: ModelIssue[]
    modelWarnings?: string[]
  } = {}
): {
  activeProjects: ProjectWorkspaceItem[]
  quietProjects: ProjectWorkspaceItem[]
  globalAlerts: GlobalModelAlert[]
  activeCount: number
} {
  const now = opts.now ?? Date.now()
  const usageByTask = opts.usageByTask ?? {}
  const activeProjects: ProjectWorkspaceItem[] = []
  const quietProjects: ProjectWorkspaceItem[] = []
  const globalAlerts: GlobalModelAlert[] = []

  for (const project of projects) {
    const dedupedTasks = dedupeProjectTasks(project.tasks, now)
    const { recent: recentDelivered, older: olderDelivered } = splitDeliveryHistory(dedupedTasks, project.historyTasks, now)
    const allKnown = [...dedupedTasks, ...(project.historyTasks ?? []).filter(t => !isCanvasNoiseTask(t))]
    const liveTasks = dedupedTasks.filter(t => t.tone !== 'done' && t.status !== 'cancelled')
    const { workflows, nextHint } = buildProjectWorkflows(project, liveTasks, allKnown, usageByTask)

    const runningTasks = liveTasks.filter(t => t.tone === 'running')
    const recentlyMoved = (t: CanvasTask) => now - (t.lastActivityAt ?? t.heartbeat ?? 0) <= DELIVERY_WINDOW_MS
    const failedTasks = liveTasks.filter(t => t.tone === 'failed' &&
      (recentlyMoved(t) || (t.source && t.source !== 'kernel')))
    const pausedKernelTasks = liveTasks.filter(t =>
      t.tone === 'paused' && (!t.source || t.source === 'kernel') && recentlyMoved(t))
    const hasTrueRunning = runningTasks.length > 0
    const fanoutWf = workflows.find(w => w.flowType === 'fanout')
    const fanoutChildCount = fanoutWf?.children?.length ?? 0
    const hasActiveFanout = Boolean(fanoutWf) && (
      hasTrueRunning ||
      (fanoutWf?.children ?? []).some(c => c.cls === 'running') ||
      fanoutWf?.planNode?.cls === 'running'
    )
    const healthInfo = computeProjectHealth(project, liveTasks)
    const { tokenText, tokenTotal } = buildTokenChipText(project, opts.usageAnalytics)

    const hasLiveWarn = !healthInfo.ok && hasTrueRunning
    const hasFailed = failedTasks.length > 0
    const hasPaused = pausedKernelTasks.length > 0
    const isActive = hasTrueRunning || hasActiveFanout || hasFailed || hasPaused

    const status: ProjectWorkspaceItem['status'] = hasLiveWarn ? 'warn'
      : hasActiveFanout ? 'fanout'
      : hasTrueRunning ? 'running'
      : hasFailed ? 'failed'
      : hasPaused ? 'paused'
      : 'quiet'

    const dotClass: ProjectWorkspaceItem['dotClass'] = status === 'warn' || status === 'failed' ? 'dot-warn'
      : status === 'fanout' ? 'dot-purple'
      : status === 'running' ? 'dot-live'
      : 'dot-idle'

    const pill = status === 'warn' ? '预警'
      : status === 'failed' ? '失败'
      : status === 'paused' ? '已暂停'
      : status === 'fanout' ? `${fanoutChildCount}路并行`
      : status === 'running' ? String(Math.max(1, runningTasks.length))
      : (recentDelivered.length > 0 ? String(recentDelivered.length) : '')

    const pillClass = status === 'warn' || status === 'failed' ? 'warn'
      : status === 'fanout' || status === 'running' ? 'live'
      : ''

    const sub = status === 'warn'
      ? `${healthInfo.alerts[0]?.model || '模型'} · ${healthInfo.alerts[0]?.reason || '需关注'}`
      : status === 'fanout'
        ? `扇出并行 · ${fanoutChildCount} 个子智能体`
        : status === 'running'
          ? (runningTasks[0]?.source === 'session' ? '本地会话推进中' : '单线施工中')
          : status === 'failed'
            ? (hasPaused ? '已暂停 / 失败' : '失败')
            : status === 'paused'
              ? '已暂停'
              : recentDelivered.length > 0
                ? `近 48h 已交付 ${recentDelivered.length} 项`
                : olderDelivered.length > 0
                  ? `历史交付 ${olderDelivered.length} 项`
                  : liveTasks.length > 0
                    ? `${liveTasks.length} 项待推进`
                    : '近期无新活'

    const item: ProjectWorkspaceItem = {
      id: project.id,
      name: project.name,
      project,
      bucket: isActive ? 'active' : 'quiet',
      status,
      dotClass,
      pill,
      pillClass,
      sub,
      health: healthInfo,
      tokenText,
      tokenTotal,
      recentDelivered,
      olderDelivered,
      workflows,
      nextHint,
      activeTaskCount: runningTasks.length + (fanoutWf ? fanoutChildCount : 0),
      fanoutChildCount
    }

    if (isActive) {
      activeProjects.push(item)
      if (hasTrueRunning || hasActiveFanout) {
        globalAlerts.push(...healthInfo.alerts)
      }
    } else {
      quietProjects.push(item)
    }
  }

  for (const issue of opts.modelIssues ?? []) {
    const reason = issue.reason === 'effort'
      ? `不支持强度 ${issue.effort}`
      : issue.reason === 'model'
        ? '目录中已无此模型'
        : `缺少 Agent ${issue.agent}`
    globalAlerts.push({
      key: `config:${issue.slot}:${issue.model}:${issue.effort}`,
      projectId: '',
      projectName: '模型配置',
      model: issue.model || issue.agent || '未知模型',
      reason: `${issue.label}：${reason}`,
      severity: 'warn'
    })
  }

  for (const warn of opts.modelWarnings ?? []) {
    const trimmed = warn.trim()
    if (!trimmed) continue
    const modelHit = trimmed.match(/\b(gemini-[a-z0-9._-]+|gpt-[a-z0-9._-]+|claude-[a-z0-9._-]+|grok-[a-z0-9._-]+)\b/i)?.[1] || '模型配置'
    globalAlerts.push({
      key: `warn:${trimmed}`,
      projectId: '',
      projectName: '模型配置',
      model: modelHit,
      reason: shortText(trimmed, 80),
      severity: 'warn'
    })
  }

  const rank: Record<ProjectWorkspaceItem['status'], number> = { warn: 0, fanout: 1, running: 2, failed: 3, paused: 4, quiet: 5 }
  activeProjects.sort((a, b) => rank[a.status] - rank[b.status] || b.activeTaskCount - a.activeTaskCount)
  quietProjects.sort((a, b) => {
    const ta = a.recentDelivered[0]?.timestamp ?? a.olderDelivered[0]?.timestamp ?? 0
    const tb = b.recentDelivered[0]?.timestamp ?? b.olderDelivered[0]?.timestamp ?? 0
    return tb - ta
  })

  const liveRunningCount = activeProjects.filter(p => p.status === 'warn' || p.status === 'fanout' || p.status === 'running').length

  return {
    activeProjects,
    quietProjects,
    globalAlerts,
    activeCount: liveRunningCount
  }
}

export function getWorkflowAllNodes(wf?: ProjectWorkflow | null): WorkflowNode[] {
  if (!wf) return []
  if (wf.flowType === 'fanout') {
    return [
      ...(wf.planNode ? [wf.planNode] : []),
      ...(wf.children ?? []),
      ...(wf.joinNode ? [wf.joinNode] : [])
    ]
  }
  return wf.linearNodes ?? []
}
