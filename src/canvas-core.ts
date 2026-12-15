import type { KernelDecision, KernelEvent, KernelLedger, KernelTask } from './kernel-client'
import type { CanvasAction, CanvasDecisionInfo, CanvasProject, CanvasState, CanvasTask, Project } from './protocol'
import { belongsTo, kernelReplies, object, short, str, type Row } from './queue-core.ts'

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
    .replace(/[；;][^；;。]*(?:唤醒|兜底提醒|提醒|回查)[^。]*。?$/g, '')
    .replace(/[（(][^）)]*(?:无新回复|无新动作|回查|提醒)[^）)]*[)）]/g, '')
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

  const provider = (step === 4 ? trace?.reviewer : trace?.provider) || ''
  const model = (step === 4 ? trace?.reviewModel : trace?.model) || ''
  const branch = trace?.branch || '', heartbeat = trace?.heartbeat || 0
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
  return {
    id, title, projectId, status, step, label, tone, detail,
    ...(backgroundNote ? { backgroundNote } : {}),
    ...(backgroundHandled ? { backgroundHandled: true } : {}),
    ...(decisionInfo ? { decision: decisionInfo } : {}),
    deliveredAt, elapsed, provider, model, branch,
    headCommit: trace?.headCommit || '', heartbeat, events: trace?.events.slice() ?? [],
    actions: actionsFor(status), predecessors
  }
}

export type CanvasStateOptions = {
  includeProbes?: boolean
  botItems?: Row[]
  frontBotName?: string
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
  const botItems = (options.botItems ?? []).filter(item => belongsTo(item, frontBot) === frontBot)
  const waitingBotItems = botItems.filter(item => str(item.status) === 'waiting')
  const needsYouBotItems = botItems.filter(item => {
    const s = str(item.status)
    return s === 'needs_you' || s === 'needs-you'
  })

  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const probeIds = new Set(ledger.tasks.filter(isProbeTask).map(t => t.id))
  const hiddenProbes = includeProbes ? 0 : probeIds.size
  const openDecisions = ledger.decisions.filter(d => d.status === 'open' && (includeProbes || !d.taskId || !probeIds.has(d.taskId)))
  const decisionByTask = new Map<string, KernelDecision>()
  for (const d of openDecisions) {
    if (d.taskId && !decisionByTask.has(d.taskId)) decisionByTask.set(d.taskId, d)
  }

  const totals = { running: 0, queued: 0, decisions: 0, delivered: 0 }
  const projects = new Map<string, CanvasProject>()
  for (const row of ledger.projects) {
    const group = groups.find(p => p.kernelProjectIds?.includes(row.id) || p.projectId === row.id)
    const id = group && group.kernelProjectIds?.length ? 'group/' + group.name : row.id
    const project: CanvasProject = projects.get(id) ?? { id, name: group?.name || row.name,
      members: [], active: false, running: 0, queued: 0, delivered: 0, decisions: 0, tasks: [] }
    projects.set(id, project)
    project.members.push({ id: row.id, name: row.name, environment: str(row.executionEnvironment) || str(row.execution_environment) || '执行端未知' })

    const rowDecisions = openDecisions.filter(d => d.projectId === row.id)
    const rowDecisionIds = new Set(rowDecisions.map(d => d.id))
    const aliases = projectAliases(row, group)
    const hasBotNeedsYou = hasBotNeedsYouForProject(aliases, needsYouBotItems, rowDecisionIds)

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
        }
      }
      const described = describeTask(t, history.traces.get(t.id), now, openDecision, { backgroundHandled, backgroundNote })
      if (described.tone === 'decision') rowOwnerDecisions += Math.max(1, rowDecisions.filter(d => d.taskId === t.id).length)
      project.tasks.push(described)
    }

    project.decisions += rowOwnerDecisions
    project.active ||= Boolean(live.length || delivered || project.decisions)
    project.delivered += delivered
    project.running += live.filter(t => running.has(t.status)).length
    project.queued += live.filter(t => queued.has(t.status)).length
  }
  for (const p of projects.values()) {
    totals.running += p.running
    totals.queued += p.queued
    totals.decisions += p.decisions
    totals.delivered += p.delivered
  }
  return { syncedAt: now, connected: true, totals, hiddenProbes, projects: [...projects.values()].sort((a, b) =>
    b.decisions - a.decisions || b.running - a.running || b.queued - a.queued || b.delivered - a.delivered) }
}
