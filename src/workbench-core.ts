import type {
  CanvasProject, CanvasTask, CanvasTaskUsageResult, ModelIssue, TaskUsageStep
} from './protocol'
import { health, reportingFault } from './canvas-health.ts'
import { normalizeUsageStageKey, resolveTokenShare } from './usage-format.ts'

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
