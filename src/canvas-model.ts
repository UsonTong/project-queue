import type { KernelDecision, KernelLedger, KernelTask } from './kernel-client'
import type {
  CanvasChatTarget,
  CanvasDeliverySummary,
  CanvasEdge,
  CanvasEdgeKind,
  CanvasFocusTarget,
  CanvasLane,
  CanvasNode,
  CanvasStage,
  CanvasSummary,
  CanvasTone,
  CanvasView,
  DataSource,
  ItemSummary,
  Project,
  ProjectStatus,
  QueueCard,
  Snapshot
} from './protocol'
import type { Row, Sources } from './queue-core'

export type BuildCanvasInput = {
  snapshot: Snapshot
  ledger?: KernelLedger
  source?: Sources
  now: number
  botName?: string
  stale?: boolean
  syncError?: string
  warnings?: string[]
  lastSyncedAt?: number
}

const asObject = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
const asString = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const asTime = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
const clip = (text: string, maxLen: number): string => {
  const chars = [...text]
  return chars.length <= maxLen ? text : chars.slice(0, Math.max(1, maxLen - 1)).join('').trimEnd() + '…'
}

export function sanitizeCanvasText(raw: unknown, maxLen = 120): string {
  let text = typeof raw === 'string' ? raw : ''
  if (!text.trim()) return ''
  // Strip private key blocks before collapsing whitespace.
  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[已脱敏]')
  // Strip markdown formatting.
  text = text
    .replace(/```[\s\S]*?```/g, ' [代码片段已省略] ')
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(?:\*\*|__|~~|`+)/g, '')
  // Redact credentials, bearer tokens, API keys, JWTs, and URL passwords.
  text = text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [已脱敏]')
    .replace(
      /\b(token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|pwd|authorization|cookie)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[已脱敏]'
    )
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/g, '[已脱敏]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[已脱敏]')
    .replace(/(\bhttps?:\/\/)[^/\s@]+:[^/\s@]+@/gi, '$1[已脱敏]@')
    .replace(/\s+/g, ' ')
    .trim()
  return clip(text, maxLen)
}

export function formatCanvasDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 60_000) return Math.max(1, Math.floor(ms / 1000)) + '秒'
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return minutes + '分钟'
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  if (hours < 24) return remMin ? `${hours}小时${remMin}分` : `${hours}小时`
  const days = Math.floor(hours / 24)
  const remHr = hours % 24
  return remHr ? `${days}天${remHr}小时` : `${days}天`
}

type StageInfo = { stage: CanvasStage; stageLabel: string; tone: CanvasTone; actionText: string; blocked: boolean }

const DEFAULT_STAGE: StageInfo = { stage: 'paused', stageLabel: '已暂停', tone: 'amber', actionText: '任务暂停或等待推进', blocked: true }

const STAGE_BY_STATUS: Record<string, StageInfo> = {
  queued: { stage: 'queued', stageLabel: '排队中', tone: 'gray', actionText: '在队列中等待调度', blocked: false },
  rework_queued: { stage: 'queued', stageLabel: '排队中', tone: 'gray', actionText: '返工重排中，等待再次执行', blocked: false },
  claimed: { stage: 'running', stageLabel: '开发中', tone: 'blue', actionText: '已被执行器领取，即将开始', blocked: false },
  running: { stage: 'running', stageLabel: '开发中', tone: 'blue', actionText: '正在执行开发任务', blocked: false },
  verifying: { stage: 'verifying', stageLabel: '验收审查中', tone: 'violet', actionText: '正在自动验收与审查', blocked: false },
  merging: { stage: 'verifying', stageLabel: '验收审查中', tone: 'violet', actionText: '验收通过，正在合并交付', blocked: false },
  ready_to_merge: { stage: 'verifying', stageLabel: '验收审查中', tone: 'violet', actionText: '验收通过，等待合并交付', blocked: false },
  needs_decision: { stage: 'decision', stageLabel: '待决策', tone: 'amber', actionText: '等待主人拍板后继续', blocked: true },
  waiting_decision: { stage: 'decision', stageLabel: '待决策', tone: 'amber', actionText: '等待主人拍板后继续', blocked: true },
  needs_you: { stage: 'decision', stageLabel: '待决策', tone: 'amber', actionText: '等待主人拍板后继续', blocked: true },
  paused: { stage: 'paused', stageLabel: '已暂停', tone: 'amber', actionText: '任务已暂停，等待恢复', blocked: true },
  waiting: { stage: 'paused', stageLabel: '已暂停', tone: 'amber', actionText: '任务已暂停，等待恢复', blocked: true },
  done: { stage: 'done', stageLabel: '已交付', tone: 'green', actionText: '已完成并交付', blocked: false },
  completed: { stage: 'done', stageLabel: '已交付', tone: 'green', actionText: '已完成并交付', blocked: false },
  failed: { stage: 'failed', stageLabel: '已失败', tone: 'red', actionText: '执行失败，需要排查处理', blocked: true },
  cancelled: { stage: 'cancelled', stageLabel: '已取消', tone: 'gray', actionText: '任务已取消', blocked: false },
  canceled: { stage: 'cancelled', stageLabel: '已取消', tone: 'gray', actionText: '任务已取消', blocked: false }
}

const BOT_BUCKET_STAGE: Record<'running' | 'planned' | 'waiting', StageInfo> = {
  running: { stage: 'running', stageLabel: '开发中', tone: 'blue', actionText: '负责人正在推进中', blocked: false },
  planned: { stage: 'queued', stageLabel: '排队中', tone: 'gray', actionText: '已排入项目队列，等待开工', blocked: false },
  waiting: { stage: 'paused', stageLabel: '已暂停', tone: 'amber', actionText: '当前暂停或等待外部条件', blocked: true }
}

const BUCKET_DEFAULT_STATUS: Record<'running' | 'planned' | 'waiting' | 'closed', string> = {
  running: 'in_progress',
  planned: 'planned',
  waiting: 'waiting',
  closed: 'done'
}

const TERMINAL_STAGES = new Set<CanvasStage>(['done', 'failed', 'cancelled'])
const CLOSED_STAGES = new Set<CanvasStage>(['done', 'cancelled'])
const RUNNING_STAGES = new Set<CanvasStage>(['running', 'verifying'])
const BLOCKING_STAGES = new Set<CanvasStage>(['paused', 'failed'])
const ACTIVE_PROJECT_STATUSES = new Set<ProjectStatus>(['needs_you', 'running', 'paused'])

export function mapKernelTaskStage(status: string): StageInfo {
  return Object.hasOwn(STAGE_BY_STATUS, status) ? STAGE_BY_STATUS[status] : DEFAULT_STAGE
}

function readStringIds(value: unknown): string[] {
  if (typeof value === 'string') {
    const clean = value.trim()
    return clean ? [clean] : []
  }
  if (!Array.isArray(value)) return []
  const ids: string[] = []
  for (const entry of value) {
    const id = asString(entry)
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

function readTaskDelivery(raw: Row): CanvasDeliverySummary | undefined {
  const deliveryObj = asObject(raw.delivery)
  const branchRaw = asString(raw.deliveryBranch) || asString(deliveryObj.branch)
  const commitRaw = asString(raw.deliveryCommit) || asString(deliveryObj.commit)
  const branch = branchRaw ? sanitizeCanvasText(branchRaw, 64) : ''
  const commitClean = commitRaw ? sanitizeCanvasText(commitRaw, 40) : ''
  const commit = commitClean.match(/^[0-9a-f]{13,}$/i) ? commitClean.slice(0, 10) : clip(commitClean, 20)
  if (!branch && !commit) return undefined
  const result: CanvasDeliverySummary = {}
  if (branch) result.branch = branch
  if (commit) result.commit = commit
  return result
}

function readReworkCount(raw: Row): number | undefined {
  const val = raw.reworkCount
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return Math.floor(val)
  return undefined
}

function computeElapsed(startedAt: number, endedAt: number): { elapsedMs?: number; elapsedLabel?: string } {
  if (startedAt <= 0 || endedAt < startedAt) return {}
  const elapsedMs = Math.max(0, Math.floor(endedAt - startedAt))
  const elapsedLabel = formatCanvasDuration(elapsedMs)
  return elapsedLabel ? { elapsedMs, elapsedLabel } : {}
}

function projectChatTarget(project: Project, snapshot: Snapshot): CanvasChatTarget | undefined {
  if (project.primaryChatId) {
    return { chatId: project.primaryChatId, botName: project.primaryBotName }
  }
  if (project.source === 'kernel') {
    return { source: 'kernel' }
  }
  if (snapshot.homeChatId) {
    return { chatId: snapshot.homeChatId, botName: snapshot.botName }
  }
  return undefined
}

function focusTargetForCard(card: QueueCard): CanvasFocusTarget {
  if (card.decisionId !== undefined) {
    const target: CanvasFocusTarget = { decisionId: card.decisionId }
    if (card.taskId) target.taskId = card.taskId
    return target
  }
  return { itemNumber: card.number, botName: card.botName }
}

const STAGE_RANK: Record<CanvasStage, number> = {
  decision: 0,
  paused: 1,
  failed: 1,
  running: 2,
  verifying: 3,
  queued: 4,
  done: 5,
  cancelled: 5
}

function orderLaneNodes(nodes: CanvasNode[], edges: CanvasEdge[]): CanvasNode[] {
  if (nodes.length <= 1) return nodes
  const byId = new Map<string, CanvasNode>()
  const indexMap = new Map<string, number>()
  const inDegree = new Map<string, number>()
  const outgoing = new Map<string, string[]>()

  nodes.forEach((node, idx) => {
    byId.set(node.id, node)
    indexMap.set(node.id, idx)
    inDegree.set(node.id, 0)
    outgoing.set(node.id, [])
  })

  for (const edge of edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to) || edge.from === edge.to) continue
    outgoing.get(edge.from)!.push(edge.to)
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1)
  }

  const compareIds = (a: string, b: string) => {
    const na = byId.get(a)!
    const nb = byId.get(b)!
    return (
      STAGE_RANK[na.stage] - STAGE_RANK[nb.stage] ||
      (indexMap.get(a) ?? 0) - (indexMap.get(b) ?? 0)
    )
  }

  const ready = nodes.filter(n => (inDegree.get(n.id) ?? 0) === 0).map(n => n.id).sort(compareIds)
  const ordered: CanvasNode[] = []
  const visited = new Set<string>()

  while (ready.length > 0) {
    const id = ready.shift()!
    if (visited.has(id)) continue
    visited.add(id)
    ordered.push(byId.get(id)!)
    for (const next of outgoing.get(id) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1
      inDegree.set(next, deg)
      if (deg === 0 && !visited.has(next)) {
        ready.push(next)
        ready.sort(compareIds)
      }
    }
  }

  // Safely append any cycle members in deterministic order.
  if (ordered.length < nodes.length) {
    const remaining = nodes.filter(n => !visited.has(n.id)).map(n => n.id).sort(compareIds)
    for (const id of remaining) ordered.push(byId.get(id)!)
  }
  return ordered
}

function dedupWarnings(values: string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of values) {
    const clean = sanitizeCanvasText(raw, 180)
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      result.push(clean)
    }
  }
  return result
}

function buildKernelDecisionNode(
  decision: KernelDecision,
  laneId: string,
  now: number,
  chatTarget: CanvasChatTarget | undefined
): CanvasNode {
  const title = sanitizeCanvasText(decision.title || decision.question || '待决策事项', 180) || '待决策事项'
  const actionText = sanitizeCanvasText(decision.question || '等待主人拍板后继续', 90) || '等待主人拍板后继续'
  const summary = sanitizeCanvasText(decision.contextMd || decision.question, 120)
  const startedAt = asTime(decision.createdAt)
  const elapsed = computeElapsed(startedAt, now)
  const focusTarget: CanvasFocusTarget = { decisionId: decision.id }
  if (typeof decision.taskId === 'string' && decision.taskId) focusTarget.taskId = decision.taskId

  const node: CanvasNode = {
    id: 'decision:' + decision.id,
    laneId,
    kind: 'decision',
    source: 'kernel',
    title,
    shortTitle: clip(title, 42),
    rawStatus: decision.status,
    stage: 'decision',
    stageLabel: '待决策',
    tone: 'amber',
    actionText,
    summary,
    blocked: true,
    updatedAt: startedAt,
    decisionId: decision.id,
    focusTarget
  }
  if (typeof decision.taskId === 'string' && decision.taskId) node.taskId = decision.taskId
  if (startedAt > 0) node.startedAt = startedAt
  if (elapsed.elapsedMs !== undefined) node.elapsedMs = elapsed.elapsedMs
  if (elapsed.elapsedLabel) node.elapsedLabel = elapsed.elapsedLabel
  if (chatTarget) node.chatTarget = chatTarget
  return node
}

function buildKernelTaskNode(
  task: KernelTask,
  laneId: string,
  now: number,
  chatTarget: CanvasChatTarget | undefined
): { node: CanvasNode; deps: string[] } {
  const raw = asObject(task)
  const info = mapKernelTaskStage(task.status)
  const title = sanitizeCanvasText(task.title || task.id, 180) || task.id
  const delivery = readTaskDelivery(raw)
  const reworkCount = readReworkCount(raw)
  const deps = [...new Set([...readStringIds(raw.dependsOn), ...readStringIds(raw.blockedBy)])]
  const startedAt = asTime(raw.startedAt) || asTime(task.createdAt)
  const updatedAt = Math.max(asTime(task.createdAt), asTime(task.updatedAt))
  const isTerminal = TERMINAL_STAGES.has(info.stage)
  const endedAt = isTerminal ? (asTime(raw.completedAt) || updatedAt || now) : now
  const elapsed = computeElapsed(startedAt, endedAt)

  const currentAction = sanitizeCanvasText(raw.currentAction, 90)
  const blockerReason = sanitizeCanvasText(raw.blockerReason || raw.error, 90)
  let actionText = info.actionText
  if (RUNNING_STAGES.has(info.stage) && currentAction) {
    actionText = currentAction
  } else if (BLOCKING_STAGES.has(info.stage) && blockerReason) {
    actionText = blockerReason
  } else if (info.stage === 'done' && delivery?.branch) {
    actionText = clip('已交付至 ' + delivery.branch, 90)
  }

  const taskDesc = asString(asObject(raw.spec).description)
  const deliverySummary = asString(asObject(raw.delivery).summary)
  const summarySource = asString(raw.summary) || asString(raw.blockerReason) || asString(raw.error) || deliverySummary || taskDesc || asString(task.verdict)
  const summary = sanitizeCanvasText(summarySource, 120)

  const node: CanvasNode = {
    id: 'task:' + task.id,
    laneId,
    kind: 'task',
    source: 'kernel',
    title,
    shortTitle: clip(title, 42),
    rawStatus: task.status,
    stage: info.stage,
    stageLabel: info.stageLabel,
    tone: info.tone,
    actionText,
    summary,
    blocked: info.blocked,
    priority: task.priority,
    queueOrder: task.queueOrder,
    updatedAt,
    taskId: task.id
  }
  if (reworkCount !== undefined) node.reworkCount = reworkCount
  if (startedAt > 0) node.startedAt = startedAt
  if (elapsed.elapsedMs !== undefined) node.elapsedMs = elapsed.elapsedMs
  if (elapsed.elapsedLabel) node.elapsedLabel = elapsed.elapsedLabel
  if (delivery) node.delivery = delivery
  if (chatTarget) node.chatTarget = chatTarget
  return { node, deps }
}

function buildQueueCardNode(
  card: QueueCard,
  laneId: string,
  now: number,
  fallbackChat: CanvasChatTarget | undefined
): CanvasNode {
  const title = sanitizeCanvasText(card.title || card.question || '待处理事项', 180) || '待处理事项'
  const actionRaw = card.grillWaiting
    ? (card.grillNote || 'Grill me 正在整理下一问')
    : (card.question || '等待主人拍板')
  const actionText = sanitizeCanvasText(actionRaw, 90) || '等待主人拍板'
  const summary = sanitizeCanvasText(card.summary || card.question, 120)
  const startedAt = asTime(card.at)
  const elapsed = computeElapsed(startedAt, now)
  const chatTarget: CanvasChatTarget | undefined = card.chatId
    ? { chatId: card.chatId, botName: card.botName }
    : card.source === 'kernel'
      ? { source: 'kernel' }
      : fallbackChat

  const node: CanvasNode = {
    id: card.decisionId ? 'decision:' + card.decisionId : `bot-card:${card.botName}:${card.number}`,
    laneId,
    kind: 'decision',
    source: card.source ?? 'bot',
    title,
    shortTitle: clip(title, 42),
    rawStatus: card.source === 'kernel' ? 'open' : 'needs_you',
    stage: 'decision',
    stageLabel: '待决策',
    tone: 'amber',
    actionText,
    summary,
    blocked: true,
    updatedAt: startedAt,
    focusTarget: focusTargetForCard(card)
  }
  if (card.decisionId) node.decisionId = card.decisionId
  if (card.taskId) node.taskId = card.taskId
  if (card.source !== 'kernel') {
    node.itemNumber = card.number
    node.botName = card.botName
  }
  if (startedAt > 0) node.startedAt = startedAt
  if (elapsed.elapsedMs !== undefined) node.elapsedMs = elapsed.elapsedMs
  if (elapsed.elapsedLabel) node.elapsedLabel = elapsed.elapsedLabel
  if (chatTarget) node.chatTarget = chatTarget
  return node
}

function buildSummaryItemNode(
  item: ItemSummary,
  bucket: 'running' | 'planned' | 'waiting' | 'closed',
  laneId: string,
  now: number,
  chatTarget: CanvasChatTarget | undefined,
  rawItem: Row | undefined
): CanvasNode {
  const source: DataSource = item.source === 'kernel' ? 'kernel' : 'bot'
  const rawStatus = item.status || BUCKET_DEFAULT_STATUS[bucket]
  const info: StageInfo = source === 'kernel' && item.status
    ? mapKernelTaskStage(item.status)
    : bucket === 'closed'
      ? mapKernelTaskStage(rawStatus)
      : BOT_BUCKET_STAGE[bucket]

  const title = sanitizeCanvasText(item.title || `待办 #${item.number}`, 180) || `待办 #${item.number}`
  const summary = sanitizeCanvasText(rawItem ? (asString(rawItem.description) || asString(rawItem.closeNote)) : '', 120)
  const startedAt = asTime(rawItem?.createdAt) || asTime(item.at)
  const updatedAt = asTime(item.at)
  const isTerminal = TERMINAL_STAGES.has(info.stage)
  const endedAt = isTerminal ? (asTime(rawItem?.closedAt) || updatedAt || now) : now
  const elapsed = computeElapsed(startedAt, endedAt)

  const ownerTag = source === 'bot' && item.botName ? item.botName + ':' : ''
  const node: CanvasNode = {
    id: `${source}-item:${laneId}:${bucket}:${ownerTag}${item.number}`,
    laneId,
    kind: source === 'kernel' ? 'task' : 'bot_item',
    source,
    title,
    shortTitle: clip(title, 42),
    rawStatus,
    stage: info.stage,
    stageLabel: info.stageLabel,
    tone: info.tone,
    actionText: info.actionText,
    summary,
    blocked: info.blocked,
    updatedAt
  }
  if (source === 'bot' && item.number > 0) node.itemNumber = item.number
  if (source === 'bot' && item.botName) node.botName = item.botName
  if (startedAt > 0) node.startedAt = startedAt
  if (elapsed.elapsedMs !== undefined) node.elapsedMs = elapsed.elapsedMs
  if (elapsed.elapsedLabel) node.elapsedLabel = elapsed.elapsedLabel
  if (chatTarget) node.chatTarget = chatTarget
  return node
}

function buildWorkerNode(
  worker: Project['activeWorkers'][number],
  index: number,
  laneId: string,
  lastActiveAt: number,
  chatTarget: CanvasChatTarget | undefined
): CanvasNode {
  const title = sanitizeCanvasText(worker.title || '正在处理项目任务', 180) || '正在处理项目任务'
  const agent = sanitizeCanvasText(worker.agent || '负责人', 32) || '负责人'
  const workspace = sanitizeCanvasText(worker.workspace || '', 64)
  const actionText = clip(agent + (workspace ? ' · ' + workspace : '') + ' 正在运行', 90)
  const summary = workspace ? clip('工作区：' + workspace, 120) : '活跃 Worker 正在执行任务'

  const node: CanvasNode = {
    id: `worker:${laneId}:${index}`,
    laneId,
    kind: 'worker',
    source: 'bot',
    title,
    shortTitle: clip(title, 42),
    rawStatus: 'working',
    stage: 'running',
    stageLabel: '开发中',
    tone: 'blue',
    actionText,
    summary,
    blocked: false,
    updatedAt: lastActiveAt,
    agent
  }
  if (workspace) node.workspace = workspace
  if (chatTarget) node.chatTarget = chatTarget
  return node
}

function buildLaneEdges(
  laneId: string,
  nodes: CanvasNode[],
  taskDeps: Map<string, string[]>
): CanvasEdge[] {
  const edges: CanvasEdge[] = []
  const edgeKeys = new Set<string>()
  const nodeByTaskId = new Map<string, CanvasNode>()
  const nodeByDecisionId = new Map<string, CanvasNode>()
  const nodeById = new Map<string, CanvasNode>()

  for (const node of nodes) {
    nodeById.set(node.id, node)
    if (node.kind === 'task' && node.taskId) nodeByTaskId.set(node.taskId, node)
    if (node.kind === 'decision' && node.decisionId) nodeByDecisionId.set(node.decisionId, node)
  }

  const addEdge = (from: string, to: string, kind: CanvasEdgeKind, label: string) => {
    if (!from || !to || from === to) return
    const key = `${from}->${to}:${kind}`
    if (edgeKeys.has(key)) return
    edgeKeys.add(key)
    edges.push({ id: `edge:${laneId}:${edges.length + 1}`, laneId, from, to, kind, label })
  }

  const hasEdgeBetween = (from: string, to: string) =>
    edgeKeys.has(`${from}->${to}:blocks`) || edgeKeys.has(`${from}->${to}:sequence`)

  // 1. Open decision cards blocking their associated task.
  const linkedDecisionIds = new Set<string>()
  for (const node of nodes) {
    if (node.kind !== 'decision' || !node.taskId) continue
    const target = nodeByTaskId.get(node.taskId)
    if (!target) continue
    linkedDecisionIds.add(node.id)
    addEdge(node.id, target.id, 'blocks', '等待拍板')
    if (!CLOSED_STAGES.has(target.stage)) {
      target.blocked = true
      target.actionText = clip('被待决策卡阻塞：' + node.shortTitle, 90)
      if (!target.focusTarget && node.focusTarget) target.focusTarget = node.focusTarget
    }
  }

  // 2. Explicit dependsOn / blockedBy edges.
  for (const [nodeId, deps] of taskDeps) {
    const target = nodeById.get(nodeId)
    if (!target) continue
    for (const depId of deps) {
      const upstream = nodeByTaskId.get(depId) || nodeByDecisionId.get(depId) || nodeById.get(depId)
      if (!upstream || upstream.id === target.id) continue
      const upstreamOpen = !CLOSED_STAGES.has(upstream.stage)
      const targetOpen = !CLOSED_STAGES.has(target.stage)
      if (upstreamOpen && targetOpen) {
        addEdge(upstream.id, target.id, 'blocks', '前置依赖未完成')
        target.blocked = true
        if (!target.focusTarget && upstream.focusTarget) target.focusTarget = upstream.focusTarget
      } else {
        addEdge(upstream.id, target.id, 'sequence', '前置依赖')
      }
    }
  }

  // 3. Queue order sequence edges and downstream queue blocking derivation.
  const queuedNodes = nodes.filter(n => n.stage === 'queued')
  for (let i = 0; i < queuedNodes.length - 1; i++) {
    const cur = queuedNodes[i], next = queuedNodes[i + 1]
    if (!hasEdgeBetween(cur.id, next.id)) {
      addEdge(cur.id, next.id, 'sequence', '队列顺序')
    }
  }

  if (queuedNodes.length > 0) {
    const firstQueued = queuedNodes[0]
    const upstreamBlockers = nodes.filter(n => {
      if (n.id === firstQueued.id) return false
      if (BLOCKING_STAGES.has(n.stage)) return true
      if (RUNNING_STAGES.has(n.stage) && n.blocked) return true
      if (n.kind === 'decision' && !linkedDecisionIds.has(n.id)) return true
      return false
    })

    if (upstreamBlockers.length > 0) {
      for (const blocker of upstreamBlockers) {
        if (!hasEdgeBetween(blocker.id, firstQueued.id)) {
          addEdge(
            blocker.id,
            firstQueued.id,
            'blocks',
            blocker.kind === 'decision' ? '待决策阻塞排队' : '上游阻塞排队'
          )
        }
        firstQueued.blocked = true
        if (!firstQueued.focusTarget && blocker.focusTarget) firstQueued.focusTarget = blocker.focusTarget
      }
    } else {
      const activeHead = nodes.find(n => RUNNING_STAGES.has(n.stage) && n.kind === 'task')
        || nodes.find(n => RUNNING_STAGES.has(n.stage))
      if (activeHead && !hasEdgeBetween(activeHead.id, firstQueued.id)) {
        addEdge(activeHead.id, firstQueued.id, 'sequence', '完成后继续')
      }
    }
  }

  return edges
}

function buildSummary(lanes: CanvasLane[]): CanvasSummary {
  let activeLanes = 0, idleLanes = 0, blockedLanes = 0, totalNodes = 0, blockedNodes = 0
  const byStage: Record<CanvasStage, number> = {
    queued: 0, running: 0, verifying: 0, decision: 0, paused: 0, done: 0, failed: 0, cancelled: 0
  }
  for (const lane of lanes) {
    if (lane.category === 'active') activeLanes++
    else idleLanes++
    if (lane.hasBlocked) blockedLanes++
    totalNodes += lane.nodes.length
    for (const node of lane.nodes) {
      byStage[node.stage]++
      if (node.blocked) blockedNodes++
    }
  }
  return {
    totalLanes: lanes.length,
    activeLanes,
    idleLanes,
    blockedLanes,
    totalNodes,
    runningNodes: byStage.running,
    verifyingNodes: byStage.verifying,
    decisionNodes: byStage.decision,
    blockedNodes,
    queuedNodes: byStage.queued,
    doneNodes: byStage.done
  }
}

export function buildCanvasView(input: BuildCanvasInput): CanvasView {
  const { snapshot, ledger, source, now } = input
  const defaultBot = input.botName || snapshot.botName
  const rawItemKey = (bot: string, num: number) => `${bot}\0${num}`
  const rawItemsByOwner = new Map<string, Row>()
  const rawItemsByNumCount = new Map<number, number>()
  const rawItemsByNum = new Map<number, Row>()
  for (const row of source?.items ?? []) {
    const num = Number(row.number)
    if (!Number.isSafeInteger(num) || num <= 0) continue
    const owner = asString(row.__botName) || defaultBot
    const key = rawItemKey(owner, num)
    if (!rawItemsByOwner.has(key)) rawItemsByOwner.set(key, row)
    rawItemsByNumCount.set(num, (rawItemsByNumCount.get(num) ?? 0) + 1)
    if (!rawItemsByNum.has(num)) rawItemsByNum.set(num, row)
  }
  const findRawItem = (item: ItemSummary): Row | undefined => {
    if (item.source === 'kernel') return undefined
    if (item.botName) return rawItemsByOwner.get(rawItemKey(item.botName, item.number))
    return rawItemsByNumCount.get(item.number) === 1 ? rawItemsByNum.get(item.number) : undefined
  }

  const lanes: CanvasLane[] = []

  for (const project of snapshot.projects) {
    const laneId = project.projectId ? 'kernel:' + project.projectId : 'bot:' + project.name
    const chatTarget = projectChatTarget(project, snapshot)
    const nodes: CanvasNode[] = []
    const taskDeps = new Map<string, string[]>()
    const seenNodeIds = new Set<string>()
    const pushNode = (node: CanvasNode) => {
      if (seenNodeIds.has(node.id)) return
      seenNodeIds.add(node.id)
      nodes.push(node)
    }

    // 1. Kernel tasks and open decisions (when raw ledger is present).
    if (project.projectId && ledger) {
      const openDecisions = ledger.decisions
        .filter(d => d.projectId === project.projectId && d.status === 'open')
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      for (const decision of openDecisions) {
        pushNode(buildKernelDecisionNode(decision, laneId, now, chatTarget))
      }

      const projectTasks = ledger.tasks
        .filter(t => t.projectId === project.projectId)
        .sort((a, b) => b.priority - a.priority || a.queueOrder - b.queueOrder || a.createdAt - b.createdAt || a.id.localeCompare(b.id))

      const activeTasks: KernelTask[] = []
      const closedTasks: KernelTask[] = []
      const referencedIds = new Set<string>()
      for (const task of projectTasks) {
        const raw = asObject(task)
        const stage = mapKernelTaskStage(task.status).stage
        if (CLOSED_STAGES.has(stage)) {
          closedTasks.push(task)
        } else {
          activeTasks.push(task)
          for (const dep of [...readStringIds(raw.dependsOn), ...readStringIds(raw.blockedBy)]) {
            referencedIds.add(dep)
          }
        }
      }
      const recentClosed = [...closedTasks]
        .sort((a, b) => Math.max(b.updatedAt, b.createdAt) - Math.max(a.updatedAt, a.createdAt))
        .slice(0, 5)
      const keptClosedIds = new Set(recentClosed.map(t => t.id))
      for (const task of closedTasks) {
        if (referencedIds.has(task.id) && !keptClosedIds.has(task.id)) {
          recentClosed.push(task)
          keptClosedIds.add(task.id)
        }
      }

      for (const task of [...activeTasks, ...recentClosed]) {
        const { node, deps } = buildKernelTaskNode(task, laneId, now, chatTarget)
        if (!seenNodeIds.has(node.id)) {
          pushNode(node)
          if (deps.length) taskDeps.set(node.id, deps)
        }
      }
    }

    // 2. Queue cards (Bot cards strictly matched by Bot project identity; kernel cards by projectId when ledger is absent).
    const cards = snapshot.activeQueue.filter(card => {
      if (card.source === 'kernel') {
        if (ledger) return false
        if (project.source !== 'kernel') return false
        return project.projectId !== undefined ? card.projectId === project.projectId : card.projectName === project.name
      }
      if (project.source === 'kernel') {
        return Boolean(project.botProjectName && card.projectName === project.botProjectName)
      }
      return card.projectName === project.name
    })
    for (const card of cards) {
      pushNode(buildQueueCardNode(card, laneId, now, chatTarget))
    }

    // 3. Project item summaries (Bot items always; kernel items only when ledger wasn't supplied).
    const shouldIncludeItem = (item: ItemSummary) => !(project.projectId && ledger && item.source === 'kernel')
    for (const item of project.runningItems) {
      if (shouldIncludeItem(item)) {
        pushNode(buildSummaryItemNode(item, 'running', laneId, now, chatTarget, findRawItem(item)))
      }
    }
    for (const item of project.plannedItems) {
      if (shouldIncludeItem(item)) {
        pushNode(buildSummaryItemNode(item, 'planned', laneId, now, chatTarget, findRawItem(item)))
      }
    }
    for (const item of project.waitingItems ?? []) {
      if (shouldIncludeItem(item)) {
        pushNode(buildSummaryItemNode(item, 'waiting', laneId, now, chatTarget, findRawItem(item)))
      }
    }
    for (const item of project.recentClosed) {
      if (shouldIncludeItem(item)) {
        pushNode(buildSummaryItemNode(item, 'closed', laneId, now, chatTarget, findRawItem(item)))
      }
    }

    // 4. Active Workers.
    project.activeWorkers.forEach((worker, idx) => {
      pushNode(buildWorkerNode(worker, idx, laneId, project.lastActiveAt, chatTarget))
    })

    // 5. Build lane edges and topologically order nodes left-to-right.
    const edges = buildLaneEdges(laneId, nodes, taskDeps)
    const orderedNodes = orderLaneNodes(nodes, edges)

    const decisionCount = orderedNodes.filter(n => n.stage === 'decision').length
    const runningCount = orderedNodes.filter(n => RUNNING_STAGES.has(n.stage)).length
    const queuedCount = orderedNodes.filter(n => n.stage === 'queued').length
    const blockedCount = orderedNodes.filter(n => n.blocked).length
    const doneCount = orderedNodes.filter(n => n.stage === 'done').length
    const hasBlocked = blockedCount > 0 || edges.some(e => e.kind === 'blocks')
    const hasWork = decisionCount > 0 || runningCount > 0 || queuedCount > 0 ||
      orderedNodes.some(n => BLOCKING_STAGES.has(n.stage))

    // Hide archived projects that have no remaining active/blocked work.
    if (project.archived && !hasWork) continue

    const category: 'active' | 'idle' = hasWork ||
      (!project.archived && ACTIVE_PROJECT_STATUSES.has(project.status))
      ? 'active' : 'idle'

    const stageNote = sanitizeCanvasText(project.stage, 120)
    const lane: CanvasLane = {
      id: laneId,
      projectName: sanitizeCanvasText(project.name, 100) || project.name,
      source: project.source ?? 'bot',
      category,
      status: project.status,
      repos: project.repos.map(r => r.name),
      hasBlocked,
      decisionCount,
      runningCount,
      queuedCount,
      blockedCount,
      doneCount,
      lastActiveAt: project.lastActiveAt,
      nodes: orderedNodes,
      edges
    }
    if (project.projectId) lane.projectId = project.projectId
    if (project.source === 'kernel' && project.botProjectName) lane.mixed = true
    if (stageNote) lane.stageNote = stageNote
    if (chatTarget) lane.chatTarget = chatTarget
    lanes.push(lane)
  }

  lanes.sort((a, b) => {
    if (a.category !== b.category) return a.category === 'active' ? -1 : 1
    if (a.category === 'active') {
      const aUrgent = Number(a.hasBlocked || a.decisionCount > 0)
      const bUrgent = Number(b.hasBlocked || b.decisionCount > 0)
      if (aUrgent !== bUrgent) return bUrgent - aUrgent
      if (a.decisionCount !== b.decisionCount) return b.decisionCount - a.decisionCount
      if (a.runningCount !== b.runningCount) return b.runningCount - a.runningCount
      if (a.queuedCount !== b.queuedCount) return b.queuedCount - a.queuedCount
    }
    return b.lastActiveAt - a.lastActiveAt || a.projectName.localeCompare(b.projectName)
  })

  const warnings = dedupWarnings(input.warnings ?? snapshot.warnings ?? [])
  const syncError = input.syncError ? sanitizeCanvasText(input.syncError, 160) : ''
  const canvas: CanvasView = {
    generatedAt: now,
    lastSyncedAt: input.lastSyncedAt ?? now,
    stale: input.stale === true,
    warnings,
    summary: buildSummary(lanes),
    lanes
  }
  if (syncError) canvas.syncError = syncError
  return canvas
}

export function preserveCanvasOnFailure(
  fresh: CanvasView,
  previous: CanvasView | undefined,
  syncError: string,
  warnings: string[],
  now: number
): CanvasView {
  const cleanError = sanitizeCanvasText(syncError || '数据同步未完成，请稍后刷新重试', 160) || '数据同步未完成'
  const base = previous && previous.lanes.length > 0 ? previous : fresh
  const mergedWarnings = dedupWarnings(
    [...warnings, ...(previous && previous.lanes.length > 0 ? [] : fresh.warnings)]
  )
  return {
    generatedAt: now,
    lastSyncedAt: previous && previous.lanes.length > 0 ? previous.lastSyncedAt : (fresh.lanes.length > 0 ? fresh.lastSyncedAt : 0),
    stale: true,
    syncError: cleanError,
    warnings: mergedWarnings,
    summary: base.summary,
    lanes: base.lanes
  }
}

export function canvasFingerprint(view: CanvasView | undefined): string {
  if (!view) return ''
  return JSON.stringify({
    stale: view.stale,
    syncError: view.syncError ?? '',
    warnings: view.warnings,
    summary: view.summary,
    lanes: view.lanes.map(lane => ({
      ...lane,
      nodes: lane.nodes.map(({ elapsedMs: _ms, elapsedLabel: _lbl, ...rest }) => rest)
    }))
  })
}
