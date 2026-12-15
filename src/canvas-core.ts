import type { KernelEvent, KernelLedger, KernelTask } from './kernel-client'
import type { CanvasAction, CanvasProject, CanvasState, CanvasTask, Project } from './protocol'
import { object, str } from './queue-core.ts'

const terminal = new Set(['done', 'cancelled', 'failed'])
const queued = new Set(['queued', 'rework_queued'])
const running = new Set(['claimed', 'running', 'verifying', 'reviewing', 'merging'])
const labels: Record<string, string> = {
  queued: '排队中', rework_queued: '等待返工', claimed: '派发中', running: '编码中',
  verifying: '验收中', reviewing: '审查中', merging: '合并中', ready_to_merge: '待合并',
  needs_decision: '待决策', paused: '已暂停', done: '已交付', failed: '失败', cancelled: '已取消'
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
const providerName = (name: string) => ({ codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude' } as Record<string, string>)[name] || name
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

type Trace = Pick<CanvasTask, 'branch' | 'headCommit' | 'provider' | 'model' | 'heartbeat' | 'events' | 'step'> &
  { started: number; verifying: number; reviewer: string; reviewModel: string }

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
      const t: Trace = this.traces.get(id) ?? { provider: '', model: '', branch: '', headCommit: '',
        reviewer: '', reviewModel: '', started: 0, verifying: 0, heartbeat: 0, events: [], step: 1 }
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
      t.headCommit = str(delivery.commit) || str(data.headCommit) || str(data.commit) || str(data.integratedHead) || t.headCommit
      if (kind === 'lease.heartbeat') t.heartbeat = at
      let text = kind === 'task.transitioned' ? '转为' + (labels[to] || '等待处理') : eventLabels[kind]
      if (!text) continue
      if (kind === 'task.dispatched') text += ' ' + (t.model || t.provider)
      if (kind === 'verify.review_dispatched') text += ' ' + (t.reviewModel || t.reviewer)
      // Repeated heartbeats must not crowd out dispatch and verification milestones.
      if (t.events[0]?.text === text) t.events.shift()
      t.events.unshift({ at, text })
      t.events.length = Math.min(t.events.length, 10)
    }
  }
}

export function actionsFor(status: string): CanvasAction[] {
  if (queued.has(status)) return ['pause', 'defer']
  if (status === 'paused') return ['resume']
  if (['claimed', 'running', 'verifying'].includes(status)) return ['pause']
  return []
}

export function isProbeTask(task: Pick<KernelTask, 'id' | 'title'>): boolean {
  const id = task.id.trim().toLowerCase()
  const title = task.title.trim()
  return id.startsWith('probe-') || /\bread-only\b/i.test(title) || /只读冒烟/.test(title)
}

export function describeTask(task: KernelTask, trace: Trace | undefined, now: number, decision: boolean): CanvasTask {
  const { status, id, title, projectId } = task
  const step = status === 'done' || status === 'merging' || status === 'ready_to_merge' ? 5
    : status === 'reviewing' || (status === 'verifying' && trace?.step === 4) ? 4
    : status === 'verifying' ? 3 : status === 'running' ? 2
    : queued.has(status) || status === 'claimed' ? 1 : trace?.step ?? 1
  const tone = decision || status === 'needs_decision' ? 'decision' : status === 'done' ? 'done'
    : terminal.has(status) ? 'failed' : running.has(status) ? 'running' : queued.has(status) ? 'queued' : 'paused'
  const label = tone === 'decision' ? '待决策' : step === 4 && tone === 'running' ? '审查中' : labels[status] || '等待处理'
  const provider = (step === 4 ? trace?.reviewer : trace?.provider) || ''
  const model = (step === 4 ? trace?.reviewModel : trace?.model) || ''
  const branch = trace?.branch || '', heartbeat = trace?.heartbeat || 0
  const end = terminal.has(status) || status === 'paused' ? task.updatedAt : now
  const elapsed = duration(end - (queued.has(status) ? task.createdAt : trace?.started || task.createdAt))
  let detail = label
  if (tone === 'decision') detail = '等待你在队列中处理决策卡'
  else if (tone === 'done') detail = time(end, now) + ' 已交付' + (branch ? '分支 ' + branch : '')
  else if (tone === 'failed') detail = time(end, now) + ' 任务' + label
  else if (tone === 'queued') detail = (status === 'rework_queued' ? '等待返工' : '等待调度') + '（已排队 ' + elapsed + '）'
  else if (tone === 'running') {
    if (step === 2) detail = (provider ? provider + ' ' : '') + '编码中' +
      (heartbeat ? '（心跳 ' + duration(now - heartbeat) + '前）' : '（已运行 ' + elapsed + '）')
    if (step === 3) detail = '离线验收中（已运行 ' + duration(now - (trace?.verifying || task.updatedAt)) + '）'
    if (step === 4) detail = (provider ? provider + ' ' : '') + '跨模型审查中'
  }
  const dependencies = task.dependsOn ?? task.spec?.dependsOn
  const predecessors = Array.isArray(dependencies) ? dependencies.filter(id => typeof id === 'string') : []
  if (predecessors.length && tone === 'queued') detail = '等待前序任务完成'
  const deliveredAt = tone === 'done' || tone === 'failed' ? time(end, now) : ''
  return { id, title, projectId, status, step, label, tone, detail, deliveredAt, elapsed, provider, model, branch,
    headCommit: trace?.headCommit || '', heartbeat, events: trace?.events.slice() ?? [],
    actions: actionsFor(status), predecessors }
}

export type CanvasStateOptions = { includeProbes?: boolean }

export function canvasState(
  ledger: KernelLedger,
  history: CanvasHistory,
  now: number,
  groups: Project[],
  options: CanvasStateOptions = {}
): CanvasState {
  const includeProbes = options.includeProbes === true
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const probeIds = new Set(ledger.tasks.filter(isProbeTask).map(t => t.id))
  const hiddenProbes = includeProbes ? 0 : probeIds.size
  const decisions = ledger.decisions.filter(d => d.status === 'open' && (includeProbes || !d.taskId || !probeIds.has(d.taskId)))
  const waiting = new Set(decisions.map(d => d.taskId))
  const totals = { running: 0, queued: 0, decisions: decisions.length, delivered: 0 }
  const projects = new Map<string, CanvasProject>()
  for (const row of ledger.projects) {
    const group = groups.find(p => p.kernelProjectIds?.includes(row.id))
    const id = group ? 'group/' + group.name : row.id
    const project: CanvasProject = projects.get(id) ?? { id, name: group?.name || row.name,
      members: [], active: false, running: 0, queued: 0, delivered: 0, decisions: 0, tasks: [] }
    projects.set(id, project)
    project.members.push({ id: row.id, name: row.name, environment: str(row.executionEnvironment) || str(row.execution_environment) || '执行端未知' })
    project.decisions += decisions.filter(d => d.projectId === row.id).length
    const tasks = ledger.tasks.filter(t => t.projectId === row.id && (includeProbes || !probeIds.has(t.id)))
    const live = tasks.filter(t => !terminal.has(t.status)).sort((a, b) =>
      Number(queued.has(a.status)) - Number(queued.has(b.status)) ||
      (queued.has(a.status) ? b.priority - a.priority || a.queueOrder - b.queueOrder : 0) || a.createdAt - b.createdAt)
    const closed = tasks.filter(t => terminal.has(t.status)).sort((a, b) => b.updatedAt - a.updatedAt)
    const done = closed.filter(t => t.status === 'done')
    const delivered = done.filter(t => t.updatedAt >= midnight).length
    const recent = (done.length ? done : closed).slice(0, 2)
    if (closed[0] && !recent.includes(closed[0])) recent.unshift(closed[0])
    for (const t of [...recent.reverse(), ...live]) {
      project.tasks.push(describeTask(t, history.traces.get(t.id), now, waiting.has(t.id)))
    }
    project.active ||= Boolean(live.length || delivered || project.decisions)
    project.delivered += delivered
    project.running += live.filter(t => running.has(t.status)).length
    project.queued += live.filter(t => queued.has(t.status)).length
  }
  for (const p of projects.values()) {
    totals.running += p.running
    totals.queued += p.queued
    totals.delivered += p.delivered
  }
  return { syncedAt: now, connected: true, totals, hiddenProbes, projects: [...projects.values()].sort((a, b) =>
    b.decisions - a.decisions || b.running - a.running || b.queued - a.queued || b.delivered - a.delivered) }
}
