import type { BackgroundRepairReceipt, BotLayerInfo, CardKind, ItemSummary, ModelConfig, ModelSpec, Project, ProjectModelOverride, QueueCard, QueueContextSummary, QueueLocalState, QueueTechDetails, QueueTimelineStep, Reply, QueueView, StallReport, StalledDispatch, TabId, ViewRequest, Snapshot } from './protocol'
// @ts-ignore Node built-in
import { createHash } from 'node:crypto'
import type { KernelDecision, KernelLedger, KernelTask } from './kernel-client'
import { zhSystemTerms } from './display-zh'
import { applyReviewRecommendation, buildReviewBlocker, extractReviewFindings, reviewGoal, humanizeLines, OWNER_RESERVED_RE, triageBotCard, triageOwnerCard } from './review-card'

export type Row = Record<string, unknown>
export type Sources = { repos: Row[]; items: Row[]; chats: Row[]; worktrees: Row[] }
export const emptySources = (): Sources => ({ repos: [], items: [], chats: [], worktrees: [] })
export const object = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
export const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(object) : []
export const str = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0
const activity = (r: Row) => Math.max(time(r.updatedAt), time(r.lastActivityAt), time(r.closedAt))
export const short = (s: string, n: number) => [...s].length <= n ? s : [...s].slice(0, n - 1).join('').trimEnd() + '…'
const plain = (s: string) => s.replace(/^\s*(?:#{1,6}\s+|>\s*)+/gm, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  .replace(/(?:\*\*|__|~~|\x60+)/g, '').trim()
const brief = (s: string) => short(plain(s).replace(/^\s*[-*+]\s+/gm, '').replace(/\s+/g, ' '), 120)

function hasInlineOptionDescription(label: string): boolean {
  return /[：:]\s*\S{3,}|[（(][^）)]{4,}[)）]/.test(label)
}

export function inferOptionConsequence(label: string, existingDetail = ''): string {
  const cleanExisting = str(existingDetail)
  if (cleanExisting) return cleanExisting
  const trimmed = str(label)
  if (!trimmed || hasInlineOptionDescription(trimmed)) return ''
  if (/重跑审查|重新验收|重跑验收|复验/.test(trimmed)) return '不改代码，只重新跑一遍验收与审查'
  if (/再派一轮返工|退回返工|派.*返工|返工重做|继续返工/.test(trimmed)) return '保留现有代码继续改，修完自动重验，不推倒重来'
  if (/结案为失败|标记失败|终止任务|取消任务|放弃此任务/.test(trimmed)) return '终止这个任务，不合并也不影响线上'
  if (/放行|批准|同意并继续|允许继续|按推荐方案继续|确认，立刻开始执行/.test(trimmed)) return '按推荐方案继续往下执行'
  if (/暂停|先搁置|暂缓/.test(trimmed)) return '先停在当前节点，后续随时可恢复'
  if (/重试拉起|重新派单|重新启动/.test(trimmed)) return '保持原任务要求，重新拉起后台执行端继续推进'
  if (/满意，标为完成|确认完成|验收通过/.test(trimmed)) return '确认结果达标，关闭该待办并归档完成'
  return ''
}

export function parseQuestion(value: unknown, title: string, description = '') {
  const q = object(value)
  const decisions = rows(q.decisions).filter(d => str(d.question))
  const lines = (typeof value === 'string' ? value : str(q.text) || str(q.question)).split(/\r?\n/).map(plain).filter(Boolean)
  let questionLine = -1
  lines.forEach((line, i) => { if (!line.startsWith('- ') && /[?？]$/.test(line)) questionLine = i })
  const first = decisions[0]
  const rawQuestion = first ? plain(str(first.question)) : lines[questionLine] || short(lines[0] || title, 120)
  let options: unknown[] = []
  if (first) options = Array.isArray(first.replies) ? first.replies : []
  else if (Array.isArray(q.options)) options = q.options
  else if (Array.isArray(q.choices)) options = q.choices
  else {
    for (const line of lines.slice((questionLine < 0 ? 0 : questionLine) + 1)) {
      if (!line.startsWith('- ')) break
      options.push(line.slice(2))
    }
  }
  const replies: Reply[] = options.flatMap(option => {
    const data = object(option)
    const text = plain(typeof option === 'string' ? option : str(data.label) || str(data.text))
    const label = text.replace(/\s*[(（](?:推荐|recommended)[)）]\s*$/i, '').trim()
    const rawDetail = plain(str(data.detail) || str(data.description))
    return label ? [{ label, detail: inferOptionConsequence(label, rawDetail), recommended: data.recommended === true || label !== text }] : []
  })
  const probe = [title, rawQuestion].join(' ')
  const grillConfirm = /【盘清确认】|盘清确认|最终方案确认/.test(probe)
  const grillStep = !grillConfirm && /【盘一盘】|Grill\s*me|盘一盘/i.test(probe)
  const review = !grillConfirm && !grillStep && /满意|验收|试用|做好|标为完成|已上线|已修复|已更新|预览/.test(
    [title, rawQuestion, ...replies.map(r => r.label + r.detail)].join(' '))
  const kind: CardKind = grillConfirm ? 'grill_confirm' : grillStep ? 'grill' : review ? 'review' : 'decide'
  const kindLabel = kind === 'grill_confirm' ? '盘清确认' : kind === 'grill' ? 'Grill me 盘点中' : kind === 'review' ? '等你验收' : '等你决策'
  const question = rawQuestion.replace(/^(?:【(?:盘一盘|盘清确认)】\s*)+/, '').trim() || rawQuestion
  if (!replies.length) {
    const fallbackLabel = kind === 'grill_confirm' ? '确认，立刻开始执行' : kind === 'review' ? '满意，标为完成' : '按推荐方案继续'
    replies.push({
      label: fallbackLabel,
      recommended: true,
      detail: inferOptionConsequence(fallbackLabel)
    })
  }
  const context = str(q.gist) || lines.slice(0, Math.max(0, questionLine)).join(' ') || description
  return { question, replies, decisionCount: Math.max(1, decisions.length), summary: brief(context), kind, kindLabel }
}

export function localState(value?: unknown): QueueLocalState {
  const data = object(value)
  const queueKey = /^(?:(?:.+:)?\d+|kernel\/[\s\S]+)$/
  const numbers = (map: unknown) => Object.fromEntries(Object.entries(object(map)).filter(([id, v]) => queueKey.test(id) && time(v) > 0)) as Record<string, number>
  const pendingHandled: QueueLocalState['pendingHandled'] = {}
  for (const [id, v] of Object.entries(object(data.pendingHandled))) {
    const p = object(v)
    if (queueKey.test(id) && time(p.at) > 0 && typeof p.eventId === 'string')
      pendingHandled[id] = { eventId: p.eventId, at: time(p.at), summary: brief(str(p.summary)) }
  }
  const grilling: QueueLocalState['grilling'] = {}
  for (const [id, v] of Object.entries(object(data.grilling))) {
    const g = object(v)
    if (queueKey.test(id) && time(g.at) > 0 && typeof g.eventId === 'string')
      grilling[id] = { eventId: g.eventId, at: time(g.at), note: brief(str(g.note)) }
  }
  const reportedDone = Object.fromEntries(Object.entries(object(data.reportedDone)).filter(
    ([id, at]) => /^.+:\d+$/.test(id) && typeof at === 'number' && Number.isFinite(at) && at >= 0
  )) as Record<string, number>
  const takenOverDecisions = Object.fromEntries(Object.entries(object(data.takenOverDecisions)).filter(
    ([id, at]) => Boolean(str(id)) && time(at) > 0
  )) as Record<string, number>
  const bgRepairDispatched: Record<string, BackgroundRepairReceipt> = {}
  for (const [id, v] of Object.entries(object(data.bgRepairDispatched))) {
    const r = object(v)
    const stateVal = r.state === 'reserved' || r.state === 'sent' || r.state === 'failed' ? r.state : null
    if (str(id) && stateVal && time(r.at) > 0) {
      bgRepairDispatched[id] = {
        decisionId: str(r.decisionId) || id,
        ...(str(r.taskId) ? { taskId: str(r.taskId) } : {}),
        at: time(r.at),
        state: stateVal,
        attempts: Math.max(1, Math.floor(time(r.attempts) || 1)),
        ...(str(r.errorCode) ? { errorCode: str(r.errorCode) } : {})
      }
    }
  }
  return {
    tailOrder: numbers(data.tailOrder), pendingHandled, grilling,
    doneSeeded: data.doneSeeded === true, reportedDone,
    watchdogTriggeredCount: Math.max(0, Math.floor(time(data.watchdogTriggeredCount))),
    takenOverDecisions,
    bgRepairDispatched
  }
}

export const belongsTo = (r: Row, frontBot: string) => str(r.__botName) || frontBot
export const itemKey = (number: number, botName: string, frontBot: string) =>
  botName === frontBot ? String(number) : botName + ':' + number

export const cardKey = (card: QueueCard, frontBot: string) =>
  card.decisionId !== undefined ? 'kernel/' + card.decisionId : itemKey(card.number, card.botName, frontBot)

export function deferItem(state: QueueLocalState, key: string | number, now: number) {
  state.tailOrder[key] = Math.max(now, 1 + Math.max(0, ...Object.values(state.tailOrder)))
}

export function defaultModelConfig(): ModelConfig {
  const backend = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }
  const frontend = { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }
  return {
    version: 1,
    roles: { backend, frontend, planner: { ...frontend }, council: [
      { id: 'chair', role: '主裁与架构', ...frontend },
      { id: 'coder', role: '工程实施派', ...backend },
      { id: 'redteam', role: '红队与情报', agent: 'grok', model: 'grok-4.7', effort: 'default' }
    ] },
    projectOverrides: {}
  }
}

export function effectivePlannerSpec(config: ModelConfig, projectName?: string): ModelSpec {
  const override = projectName ? config.projectOverrides[projectName]?.planner : undefined
  return override ?? config.roles.planner ?? config.roles.frontend
}

export function parseModelConfig(raw: unknown): ModelConfig {
  const root = object(raw), roles = object(root.roles)
  if (root.version !== 1 || !root.projectOverrides || typeof root.projectOverrides !== 'object' || Array.isArray(root.projectOverrides))
    throw new Error('模型配置必须包含版本 1 和项目覆写对象')
  const parseSpec = (value: unknown, label: string): ModelSpec => {
    const spec = object(value)
    const agent = str(spec.agent), model = str(spec.model), effort = str(spec.effort)
    if (!agent || !model || !effort) throw new Error(label + '的 Agent、Model 和 Effort 均需填写')
    return { agent, model, effort }
  }
  if (!Array.isArray(roles.council) || roles.council.length !== 3) throw new Error('议会需要 3 个席位')
  const council = rows(roles.council).map(value => {
    const id = str(value.id), role = str(value.role)
    if (!id || !role) throw new Error('议会席位缺少 ID 或角色')
    return { id, role, ...parseSpec(value, role) }
  })
  if (new Set(council.map(c => c.id)).size !== council.length) throw new Error('议会席位 ID 重复')
  const projectOverrides = Object.fromEntries(Object.entries(object(root.projectOverrides)).map(([name, value]) => {
    const overrides = object(value)
    const project: ProjectModelOverride = {}
    if (overrides.backend !== undefined) project.backend = parseSpec(overrides.backend, name + ' · 后端实施')
    if (overrides.frontend !== undefined) project.frontend = parseSpec(overrides.frontend, name + ' · 前端与调研')
    if (Object.hasOwn(overrides, 'planner')) project.planner = parseSpec(overrides.planner, name + ' · 规划师（Planner）')
    if (!str(name) || (!project.backend && !project.frontend && !project.planner)) throw new Error('项目覆写需要项目名称和至少一个角色配置')
    return [name, project]
  }))
  const parsedRoles: ModelConfig['roles'] = {
    backend: parseSpec(roles.backend, '后端实施'),
    frontend: parseSpec(roles.frontend, '前端与调研'),
    council
  }
  if (Object.hasOwn(roles, 'planner')) parsedRoles.planner = parseSpec(roles.planner, '规划师（Planner）')
  return { version: 1, roles: parsedRoles, projectOverrides }
}

export type ProjectGroup = { name: string; members: string[]; terms: string[] }
export type ProjectConfig = { groups: ProjectGroup[]; stages: Record<string, string>; archived: string[]; warning?: string }
export const DEFAULT_GROUPS: ProjectGroup[] = [
  { name: '小灵 ERP（erp-ai-assistant）', members: ['erp-ai-assistant'], terms: ['erp-ai-assistant', '小灵erp', '小灵 erp', 'aierp', 'ai-native erp'] },
  { name: '慧印万佳在线设计平台', members: ['huiyinwanjia', 'huiyinwanjia-design', 'psd-signage-preview'], terms: ['huiyinwanjia', '慧印万佳', 'psd-signage-preview'] }
]

export function parseProjectGroups(raw: unknown): { groups: ProjectGroup[]; warning?: string } {
  const parsed = parseProjectConfig(raw)
  return { groups: parsed.groups, warning: parsed.warning }
}

export function parseProjectConfig(raw: unknown): ProjectConfig {
  const root = object(raw)
  const list = Array.isArray(raw) ? raw : root.groups
  const rawStages = object(root.stages)
  const stages: Record<string, string> = {}
  for (const [k, v] of Object.entries(rawStages)) {
    const key = str(k), val = str(v)
    if (key && val) stages[key] = short(val.replace(/\s+/g, ' '), 120)
  }
  const archived = Array.isArray(root.archived)
    ? [...new Set(root.archived.map(v => str(v)).filter(Boolean))]
    : []
  if (!Array.isArray(list)) {
    return { groups: DEFAULT_GROUPS, stages, archived, warning: 'project-groups.json 缺少 groups 数组，已暂用默认归组' }
  }
  const parsed: ProjectGroup[] = []
  for (const entry of list) {
    const item = object(entry)
    const name = str(item.name)
    const members = Array.isArray(item.members) ? item.members.map(m => str(m).toLowerCase()).filter(Boolean) : []
    if (!name || !members.length) continue
    const extra = Array.isArray(item.terms) ? item.terms.map(t => str(t).toLowerCase()).filter(Boolean) : []
    const terms = [...new Set([name.toLowerCase(), ...members, ...extra])]
    parsed.push({ name, members: [...new Set(members)], terms })
  }
  return { groups: parsed, stages, archived }
}

const TEST_REPO_NAMES = new Set(['onboard-live', 'repo', 'e2e-sandbox', 'proj-e2e-sandbox', 'onboard-e2e'])
const CLOSED_STATUSES = new Set(['done', 'cancelled', 'canceled', 'closed'])
export const SUNK_AFTER_MS = 3 * 86_400_000

export function isSmokeProbeText(text: string): boolean {
  const trimmed = str(text)
  if (!trimmed) return false
  return /\bread-only pilot smoke probe\b/i.test(trimmed) || /^只读冒烟/.test(trimmed)
}

export function isSmokeProbeTask(id: string, title: string): boolean {
  const normId = str(id).toLowerCase()
  const normTitle = str(title)
  return normId.startsWith('probe-') || /\bread-only\b/i.test(normTitle) || /只读冒烟/.test(normTitle)
}

export function isHiddenOrTestRepo(info: {
  id?: string
  name?: string
  displayName?: string
  path?: string
  hidden?: boolean
  isHidden?: boolean
  status?: string
}): boolean {
  if (info.hidden === true || info.isHidden === true || str(info.status).toLowerCase() === 'hidden') return true
  const path = str(info.path).replace(/\\/g, '/')
  if (/\/temp(?:\/|$)/i.test(path)) return true
  const pathLeaf = path ? (path.replace(/\/+$/, '').split('/').pop() || '').toLowerCase() : ''
  if (pathLeaf && TEST_REPO_NAMES.has(pathLeaf)) return true
  const labels = [info.id, info.name, info.displayName].map(str).filter(Boolean)
  for (const raw of labels) {
    if (/\(hidden\)/i.test(raw)) return true
    if (TEST_REPO_NAMES.has(raw.toLowerCase())) return true
  }
  return false
}

export function isProjectHiddenOrTest(project: Pick<Project, 'name' | 'projectId' | 'repos' | 'isHiddenOrTest' | 'runningItems' | 'plannedItems' | 'recentClosed' | 'stage'>): boolean {
  if (project.isHiddenOrTest) return true
  if (isHiddenOrTestRepo({ id: project.projectId, name: project.name })) return true
  if (project.repos.length > 0 && project.repos.every(r => isHiddenOrTestRepo({ name: r.name }))) return true
  // Filter projects whose sole record/title is just the smoke probe.
  const allItems = [...project.runningItems, ...project.plannedItems, ...project.recentClosed]
  if (allItems.length > 0 && allItems.every(i => isSmokeProbeText(i.title)) && !project.stage) return true
  if (project.stage && isSmokeProbeText(project.stage) && allItems.every(i => isSmokeProbeText(i.title))) return true
  return false
}

const DEAD_CARD_MARKER_RE = /(?:已结案|已过期\s*[·:：]\s*.*已结案|(?:^|[\s·:：\[（(])(?:done|cancelled|canceled)(?:$|[\s·\]）)]))/i

export function isDeadStalledDispatch(d: StalledDispatch): boolean {
  if (d.kind === 'expired') return true
  if (d.expiry?.reason === 'closed-item') return true
  if (/已结案|已过期/.test(d.title) || /已结案|已过期/.test(d.lastLine)) return true
  if (/^(?:\[?(?:done|cancelled|canceled)\]?)$/i.test(d.title.trim())) return true
  return false
}

export function filterActiveStalls(report: StallReport | undefined): StallReport | undefined {
  if (!report) return undefined
  const active = report.stalled.filter(d => !isDeadStalledDispatch(d))
  if (active.length === report.stalled.length) return report
  return { ...report, stalled: active }
}

export function isDeadQueueCard(card: Pick<QueueCard, 'status' | 'title' | 'question' | 'summary'>): boolean {
  if (card.status && CLOSED_STATUSES.has(card.status.toLowerCase())) return true
  const title = str(card.title)
  const summary = str(card.summary)
  const question = str(card.question)
  if (/已结案/.test(title) || /已结案/.test(question)) return true
  if (/已过期\s*[·:：]/.test(title) || /已过期\s*[·:：]/.test(summary)) return true
  if (DEAD_CARD_MARKER_RE.test(title) && !/[?？]/.test(question)) return true
  return false
}

export function isSmokeProbeCard(card: Pick<QueueCard, 'title' | 'question' | 'summary' | 'taskId'>): boolean {
  if (card.taskId && card.taskId.toLowerCase().startsWith('probe-')) return true
  return isSmokeProbeText(card.title) || isSmokeProbeText(card.summary) || isSmokeProbeText(card.question)
}

export function queueCardIdentity(card: QueueCard): string {
  return card.decisionId ? 'kernel:' + card.decisionId : `bot:${card.botName}:${card.number}:${card.eventId}`
}

export type OrganizedQueue = {
  alive: QueueCard[]
  primary: QueueCard[]
  sunk: QueueCard[]
  duplicateByPrimary: Record<string, QueueCard[]>
  hiddenCount: number
  deadCount: number
}

export function organizeQueueCards(
  cards: QueueCard[],
  now: number,
  options: { includeHidden?: boolean; hiddenProjectNames?: Set<string>; staleMs?: number } = {}
): OrganizedQueue {
  const includeHidden = options.includeHidden === true
  const hiddenProjects = options.hiddenProjectNames ?? new Set<string>()
  const staleMs = options.staleMs ?? SUNK_AFTER_MS
  let hiddenCount = 0
  let deadCount = 0
  const freshAlive: QueueCard[] = []
  const sunk: QueueCard[] = []
  for (const card of cards) {
    if (isDeadQueueCard(card)) {
      deadCount++
      continue
    }
    const isHiddenProj = (card.projectName && hiddenProjects.has(card.projectName)) ||
      isHiddenOrTestRepo({ id: card.projectId, name: card.projectName })
    if (!includeHidden && (isHiddenProj || isSmokeProbeCard(card))) {
      hiddenCount++
      continue
    }
    const isUrgent = card.kind === 'grill_confirm' || card.backgroundRepairEscalated === true || card.grillWaiting === true
    const comparableTime = !(now >= 1_000_000_000_000 && card.at < 1_000_000_000_000)
    const isOld = comparableTime && card.at > 0 && now > card.at && (now - card.at) > staleMs
    if (!isUrgent && isOld) sunk.push(card)
    else freshAlive.push(card)
  }

  // Group fresh alive cards by project; keep the newest card as the visible head and fold older duplicates.
  const byProject = new Map<string, QueueCard[]>()
  const projectOrder: string[] = []
  for (const card of freshAlive) {
    const pKey = (card.projectId || card.projectName || 'unknown').toLowerCase()
    if (!byProject.has(pKey)) {
      byProject.set(pKey, [])
      projectOrder.push(pKey)
    }
    byProject.get(pKey)!.push(card)
  }

  const primary: QueueCard[] = []
  const duplicateByPrimary: Record<string, QueueCard[]> = {}
  for (const pKey of projectOrder) {
    const group = byProject.get(pKey)!
    if (group.length === 1) {
      primary.push(group[0])
      continue
    }
    const sorted = [...group].sort((a, b) =>
      b.at - a.at || queueCardIdentity(b).localeCompare(queueCardIdentity(a)))
    const head = sorted[0]
    primary.push(head)
    duplicateByPrimary[queueCardIdentity(head)] = sorted.slice(1)
  }

  return { alive: freshAlive, primary, sunk, duplicateByPrimary, hiddenCount, deadCount }
}

function newProject(name: string, primaryBotName: string): Project {
  return {
    name, repos: [], primaryChatId: null, primaryBotName, status: 'dormant', activeNeedsYouCount: 0,
    activeWorkers: [], runningItems: [], plannedItems: [], recentClosed: [],
    stage: '', lastActiveAt: 0, staleDays: -1, isStale: false, archived: false
  }
}

const projectRank: Project['status'][] = ['needs_you', 'running', 'paused', 'idle', 'dormant']
const byProjectStatus = (a: Project, b: Project) => projectRank.indexOf(a.status) - projectRank.indexOf(b.status)
const repoKey = (path: string) => {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized
}

const kernelKinds: Record<CardKind, string> = {
  decide: '等你决策', review: '等你验收', grill: 'Grill me 盘点中', grill_confirm: '盘清确认'
}

export function kernelReplies(options: unknown, recommendedOption: string | null): Reply[] {
  if (!Array.isArray(options)) return []
  return options.flatMap(option => {
    const row = object(option)
    const label = typeof option === 'string' ? option : str(row.label) || str(row.text) || str(row.value)
    const rawDetail = str(row.detail) || str(row.description)
    return label ? [{ label, detail: inferOptionConsequence(label, rawDetail),
      recommended: row.recommended === true || (recommendedOption != null &&
        [label, row.id, row.value].includes(recommendedOption)) }] : []
  })
}

export type KernelEnvFaultClassification = {
  isEnvFault: boolean
  faultKind: string
  faultLabel: string
  reworkCount: number
  shouldDivert: boolean
  circuitTripped: boolean
}

const ENV_FAULT_KIND_LABELS: Record<string, string> = {
  verification_environment_failed: '验收环境失败',
  verification_env_failed: '验收环境失败',
  dispatch_failed: '派单启动失败',
  start_failed: '派单启动失败',
  environment_failed: '环境初始化失败',
  env_init_failed: '环境初始化失败',
  workspace_failed: '工作区创建失败',
  workspace_create_failed: '工作区创建失败',
  worktree_failed: '工作区创建失败',
  worker_no_progress: '后台执行停滞',
  worker_start_failed: '执行端启动失败',
  worker_runtime_error: '执行端运行中断',
  worker_runtime_alert: '系统运行告警'
}

const NON_ENV_REVIEW_OR_BUSINESS_RE = /(?:cross_model_review|AGENTS\.md|红线|跨模型审查|代码审查|安全审查|hard_deny|protected_files|sensitive_paths|source_test_refs|业务决策|方案选型|需求确认)/i

const ORCA_RUNTIME_NO_PROGRESS_RE = /\bhas made no progress\b|\bstuck on a tool\b|It is still running;\s*nothing was stopped/i
const ORCA_RUNTIME_START_FAILED_RE = /\bcouldn't start\b|\bcould not start\b|\bstartFailed\b|dispatch preamble was not delivered/i
const ORCA_RUNTIME_ERROR_RE = /\bstopped on an error\b|lost track of its models/i
const ORCA_RUNTIME_GENERIC_RE = /\bWorker\s+structworker_[a-z0-9_-]+|\bstructworker_[a-z0-9_-]+/i
const SYSTEM_ENGLISH_MARKER_RE = /\b(?:structworker_[a-z0-9_-]*|task_[0-9a-f]{6,}|ctx_[0-9a-f]{6,}|dispatch\b|ENOENT|EACCES|EPERM|ETIMEDOUT|ECONNREFUSED|spawn\b|exit code|exited (?:with|without)|has made no progress|stopped on an error|couldn't start|could not start|startFailed|stuck on a tool|nothing was stopped|preamble was not delivered|lost track of its models)\b|Error:|Exception:/i

function detectOrcaRuntimeAlert(text: string): string {
  if (!text) return ''
  if (ORCA_RUNTIME_NO_PROGRESS_RE.test(text)) return 'worker_no_progress'
  if (ORCA_RUNTIME_START_FAILED_RE.test(text)) return 'worker_start_failed'
  if (ORCA_RUNTIME_ERROR_RE.test(text)) return 'worker_runtime_error'
  if (ORCA_RUNTIME_GENERIC_RE.test(text)) return 'worker_runtime_alert'
  return ''
}

export function extractDecisionReworkCount(decision: KernelDecision, task?: KernelTask): number {
  if (typeof task?.reworkCount === 'number' && Number.isFinite(task.reworkCount) && task.reworkCount >= 0) {
    return Math.floor(task.reworkCount)
  }
  const extra = object(decision)
  for (const key of ['reworkCount', 'rework_count', 'retryCount', 'retry_count', 'attempts'] as const) {
    const val = extra[key]
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return Math.floor(val)
  }
  const probe = [str(decision.contextMd), str(decision.title), str(decision.question)].join('\n')
  const zhMatch = probe.match(/(?:返工次数保持|已返工|已重试)\s*(\d+)|第\s*(\d+)\s*(?:轮|次)/)
  if (zhMatch) return Math.max(0, parseInt(zhMatch[1] || zhMatch[2], 10) || 0)
  const enMatch = probe.match(/\b(?:reworkCount|rework_count|retryCount|retry_count|attempts)\s*[:=]\s*(\d+)\b/i)
  if (enMatch) return Math.max(0, parseInt(enMatch[1], 10) || 0)
  return 0
}

export function classifyKernelEnvFault(decision: KernelDecision, task?: KernelTask): KernelEnvFaultClassification {
  const extra = object(decision)
  const reworkCount = extractDecisionReworkCount(decision, task)
  const rawTokens = [str(decision.kind), str(extra.reason), str(extra.category), str(extra.errorCode)]
    .map(v => v.toLowerCase())
    .filter(Boolean)

  for (const token of rawTokens) {
    if (Object.hasOwn(ENV_FAULT_KIND_LABELS, token)) {
      return {
        isEnvFault: true,
        faultKind: token,
        faultLabel: ENV_FAULT_KIND_LABELS[token],
        reworkCount,
        shouldDivert: reworkCount <= 2,
        circuitTripped: reworkCount >= 3
      }
    }
  }

  const runtimeProbe = [str(decision.question), str(decision.contextMd)].join('\n')
  const runtimeFaultKind = detectOrcaRuntimeAlert(runtimeProbe)
  const isWorkerEscalation = rawTokens.includes('worker_escalation')
  if (isWorkerEscalation) {
    if (runtimeFaultKind) {
      return {
        isEnvFault: true,
        faultKind: runtimeFaultKind,
        faultLabel: ENV_FAULT_KIND_LABELS[runtimeFaultKind] || '系统运行告警',
        reworkCount,
        shouldDivert: reworkCount <= 2,
        circuitTripped: reworkCount >= 3
      }
    }
    return { isEnvFault: false, faultKind: '', faultLabel: '', reworkCount, shouldDivert: false, circuitTripped: false }
  }

  const titleAndQ = [str(decision.title), str(decision.question)].join('\n')
  const fullText = [titleAndQ, str(decision.contextMd)].join('\n')

  if (NON_ENV_REVIEW_OR_BUSINESS_RE.test(fullText)) {
    return { isEnvFault: false, faultKind: '', faultLabel: '', reworkCount, shouldDivert: false, circuitTripped: false }
  }

  let faultKind = runtimeFaultKind
  if (!faultKind) {
    if (/验收环境失败|验收环境异常|离线验收环境失败|\bverification_environment_failed\b|\bverification_env_failed\b/i.test(fullText)) {
      faultKind = 'verification_environment_failed'
    } else if (/派单启动失败|派单失败|启动执行端失败|\bdispatch_failed\b|\bstart_failed\b/i.test(fullText)) {
      faultKind = 'dispatch_failed'
    } else if (/工作区创建失败|工作区初始化失败|\bworkspace_failed\b|\bworkspace_create_failed\b|\bworktree_failed\b/i.test(fullText)) {
      faultKind = 'workspace_failed'
    } else if (/环境初始化失败|\benvironment_failed\b|\benv_init_failed\b/i.test(fullText)) {
      faultKind = 'environment_failed'
    } else if (/Acceptance command could not complete/i.test(fullText) &&
      /(?:ENOENT|EACCES|EPERM|realpath|spawn|not recognized|command not found)/i.test(fullText)) {
      faultKind = 'verification_environment_failed'
    }
  }

  if (!faultKind) {
    return { isEnvFault: false, faultKind: '', faultLabel: '', reworkCount, shouldDivert: false, circuitTripped: false }
  }

  return {
    isEnvFault: true,
    faultKind,
    faultLabel: ENV_FAULT_KIND_LABELS[faultKind] || '环境故障',
    reworkCount,
    shouldDivert: reworkCount <= 2,
    circuitTripped: reworkCount >= 3
  }
}

export function formatKernelDecisionQuestion(raw: string): { question: string; rawQuestion?: string; translated: boolean } {
  const trimmed = str(raw)
  if (!trimmed) return { question: '', translated: false }

  if (/\bhas made no progress\b/i.test(trimmed)) {
    const mins = trimmed.match(/\bfor\s+(\d+)\s*(?:min|mins|minute|minutes)\b/i)?.[1]
    return {
      question: `后台执行超过 ${mins || '10'} 分钟暂无新输出，正在核查是否卡住`,
      rawQuestion: trimmed,
      translated: true
    }
  }
  if (ORCA_RUNTIME_START_FAILED_RE.test(trimmed)) {
    return {
      question: '后台执行端启动失败，需重试拉起',
      rawQuestion: trimmed,
      translated: true
    }
  }
  if (ORCA_RUNTIME_ERROR_RE.test(trimmed)) {
    return {
      question: '后台执行端运行中断，需排查原因',
      rawQuestion: trimmed,
      translated: true
    }
  }
  if (/\bstuck on a tool\b|It is still running;\s*nothing was stopped/i.test(trimmed)) {
    return {
      question: '后台执行疑似卡住，正在核查运行状态',
      rawQuestion: trimmed,
      translated: true
    }
  }
  const withoutQuoted = trimmed.replace(/"[^"\r\n]*"/g, ' ')
  const latinCount = (withoutQuoted.match(/[A-Za-z]/g) || []).length
  const zhCount = (withoutQuoted.match(/[\u4e00-\u9fff]/g) || []).length
  const isPureEnglishAlert = latinCount >= 24 && zhCount <= 2 && latinCount > zhCount * 6
  if (isPureEnglishAlert && SYSTEM_ENGLISH_MARKER_RE.test(trimmed)) {
    return {
      question: '后台任务触发系统运行异常，详情见技术细节',
      rawQuestion: trimmed,
      translated: true
    }
  }
  return { question: trimmed, translated: false }
}

const WORKER_BOILERPLATE_RE = /任务\s*(?:`?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|task_[a-z0-9_-]+|[a-z0-9][a-z0-9._-]{3,})`?\s*)?的\s*worker(?:\s*[（(]([^）)\r\n]*)[)）])?\s*(?:请求(?:人工)?(?:处理|协助|介入|确认)|提问|上报(?:异常|告警))?[。！!：:，,]?\s*/gi

function extractWorkerDispatchMeta(text: string): { taskId?: string; agent?: string; dispatchId?: string; matchedBoilerplate: boolean } {
  let taskId = ''
  let agent = ''
  let dispatchId = ''
  let matchedBoilerplate = false
  WORKER_BOILERPLATE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = WORKER_BOILERPLATE_RE.exec(text)) !== null) {
    matchedBoilerplate = true
    if (!taskId && match[1]) taskId = match[1].trim()
    const paren = str(match[2])
    if (paren) {
      const ctxMatch = paren.match(/\bdispatch\s*[:：]?\s*`?(ctx_[a-z0-9_-]+)`?\b/i) || paren.match(/\b(ctx_[a-z0-9_-]{6,})\b/i)
      if (!dispatchId && ctxMatch) dispatchId = ctxMatch[1]
      if (!agent) {
        for (const part of paren.split(/[，,;；]/)) {
          const token = part.trim()
          if (token && !/dispatch|\bctx_/i.test(token) && /^[a-z0-9._-]{2,32}$/i.test(token)) {
            agent = token
            break
          }
        }
      }
    }
  }
  WORKER_BOILERPLATE_RE.lastIndex = 0
  if (!dispatchId) {
    const fallbackCtx = text.match(/\bdispatch\s*[:：]?\s*`?(ctx_[a-z0-9_-]+)`?\b/i) || text.match(/\b(ctx_[a-z0-9_-]{6,})\b/i)
    if (fallbackCtx) dispatchId = fallbackCtx[1]
  }
  return {
    ...(taskId ? { taskId } : {}),
    ...(agent ? { agent } : {}),
    ...(dispatchId ? { dispatchId } : {}),
    matchedBoilerplate
  }
}

function extractMissingLeafName(text: string): string {
  const pathMatch = text.match(/['"]([A-Za-z]:\\[^'"]+|\/[^'"]+)['"]/) ||
    text.match(/\b([A-Za-z]:\\[^\s)'"`,;]+|\/(?:Users|home|srv|var|tmp|opt|workspace|workspaces)\/[^\s)'"`,;]+)/)
  if (!pathMatch) return ''
  const parts = pathMatch[1].replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean)
  const leaf = parts.at(-1) || ''
  if (!leaf || /^agent-kernel-verify-/i.test(leaf) || leaf.length > 32) return ''
  return /^[a-z0-9._-]+$/i.test(leaf) ? leaf : ''
}

function translateEnvErrorLine(line: string): { text: string; specific: boolean } | null {
  if (/Acceptance command could not complete/i.test(line) || /\b(?:ENOENT|EACCES|EPERM)\b/.test(line)) {
    if (/ENOENT|no such file or directory/i.test(line)) {
      const leaf = extractMissingLeafName(line)
      return {
        text: leaf
          ? `离线验收环境缺少 ${leaf} 目录，导致构建脚本无法启动。`
          : '离线验收环境缺少所需目录或文件，导致构建脚本无法启动。',
        specific: true
      }
    }
    if (/EACCES|EPERM|permission denied/i.test(line)) {
      return { text: '离线验收环境权限不足，导致构建脚本无法启动。', specific: true }
    }
    if (/not recognized|command not found/i.test(line)) {
      return { text: '离线验收环境缺少所需命令或工具链，导致验证无法启动。', specific: true }
    }
    return { text: '离线验收命令未能正常完成。', specific: false }
  }
  if (/^\s*(?:[-*•·]\s*)?Command\s+`?[^`\r\n]+`?\s+(?:exited|timed out|failed)/i.test(line) ||
    /\bexited without a code\b|\bexited with code\s+\d+\b/i.test(line)) {
    if (/timed out/i.test(line)) return { text: '离线验收命令执行超时，未能完成验证。', specific: false }
    if (/exited without a code/i.test(line)) return { text: '离线构建或验收命令异常中断，未能正常完成。', specific: false }
    return { text: '离线构建或验收命令执行失败，未通过验收。', specific: false }
  }
  if (/\bhas made no progress\b/i.test(line)) {
    const mins = line.match(/\bfor\s+(\d+)\s*(?:min|mins|minute|minutes)\b/i)?.[1]
    return {
      text: mins
        ? `后台执行超过 ${mins} 分钟暂无新输出，正在核查是否卡住。`
        : '后台执行端长时间暂无新输出，正在核查是否卡住。',
      specific: true
    }
  }
  if (ORCA_RUNTIME_START_FAILED_RE.test(line)) {
    return { text: '后台执行端启动失败，需重试拉起。', specific: true }
  }
  if (ORCA_RUNTIME_ERROR_RE.test(line)) {
    return { text: '后台执行端运行中断，需排查原因。', specific: true }
  }
  if (/\bstuck on a tool\b|It is still running;\s*nothing was stopped/i.test(line)) {
    return { text: '后台执行疑似卡住，正在核查运行状态。', specific: true }
  }
  if (/\b(?:dispatch_failed|start_failed)\b|failed to spawn|unable to start worker/i.test(line)) {
    return { text: '执行端派单启动失败，后台环境未能拉起任务。', specific: true }
  }
  if (/\b(?:workspace_failed|worktree_failed)\b|git worktree add/i.test(line)) {
    return { text: '任务工作区创建失败，执行环境尚未就绪。', specific: true }
  }
  if (/\b(?:ECONNREFUSED|ETIMEDOUT|ENOTFOUND|fetch failed)\b/i.test(line)) {
    return { text: '后台服务或网络连接异常，导致验收流程未能继续。', specific: true }
  }
  return null
}

function stripTechnicalArtifacts(line: string): string {
  return line
    // Remove internal worker dispatch boilerplate BEFORE UUID stripping so "任务 的 worker" can never appear
    .replace(WORKER_BOILERPLATE_RE, '')
    .replace(/[（(]?\s*\bdispatch\s*[:：]?\s*`?ctx_[a-z0-9_-]+`?\s*[)）]?[，,、;；]?/gi, '')
    .replace(/`?\bctx_[a-z0-9_-]{6,}\b`?[，,、;；]?/gi, '')
    .replace(/`?\bstructworker_[a-z0-9_-]+\b`?[，,、;；]?/gi, '')
    .replace(/`?\btask_[0-9a-f]{6,}\b`?[，,、;；]?/gi, '')
    // Remove full branch clauses first (including owner/branch like `UsonTong/ak-xxx` or pre-truncated `分支 \`UsonTong/`)
    .replace(/^(?:[-*•·]\s*)?(?:分支|branch)\s*[:：]?\s*`[^`\r\n]*`?\s*[，,、。;；]?\s*/gi, '')
    .replace(/(?:分支|branch)\s*[:：]?\s*`[^`\r\n]+`\s*[，,、;；]?/gi, '')
    .replace(/(?:分支|branch)\s*[:：]?\s*`?[a-z0-9._-]+\/[a-z0-9._/-]*`?\s*[，,、;；]?/gi, '')
    .replace(/(?:分支|branch)\s*[:：]?\s*`?(?:ak|kernel)[/-][^\s`，,。;；`]+`?\s*[，,、;；]?/gi, '')
    .replace(/`?[a-z0-9._-]+\/(?:ak|kernel|feat|fix|chore|hotfix|task)[/-][^\s`，,。;；`]+`?\s*[，,、]?/gi, '')
    .replace(/`?(?:ak|kernel)[/-][0-9a-z._/-]{4,}`?\s*[，,、]?/gi, '')
    // Remove commit hashes, commit ranges (e.g. a7fef90..164216b), and UUIDs
    .replace(/(?:提交|commit)\s*[:：]?\s*`?[0-9a-f]{7,40}(?:\.{2,3}[0-9a-f]{7,40})?`?\s*[，,、;；]?/gi, '')
    .replace(/`?\b[0-9a-f]{7,40}\.{2,3}[0-9a-f]{7,40}\b`?\s*[，,、;；]?/gi, '')
    .replace(/`?\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`?/gi, '')
    .replace(/`?\b[0-9a-f]{24,40}\b`?/gi, '')
    // Remove Windows & Linux absolute paths
    .replace(/['"`]?[A-Za-z]:\\[^\s'"`),;，。]+['"`]?/g, '')
    .replace(/['"`]?[A-Za-z]:\/[^\s'"`),;，。]+['"`]?/g, '')
    .replace(/(?:^|[\s('"`])\/(?:Users|home|srv|var|tmp|opt|etc|mnt|root|app|workspace|workspaces)\/[^\s'"`),;，。]+['"`]?/g, ' ')
    // Remove raw command invocations and low-level error tokens
    .replace(/\bCommand\s+`[^`\r\n]+`(?:\s+exited[^，。\r\n]*)?/gi, '')
    .replace(/\bAcceptance command could not complete\b(?:\s*\([^)]*\))?/gi, '')
    .replace(/\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ETIMEDOUT|EISDIR|ENOTDIR|realpath)\b[:：]?/gi, '')
    .replace(/\bexited (?:without a code|with code \d+)\b/gi, '')
    .replace(/\b(?:gradlew\.bat|mvnw\.cmd|npm\.cmd|pnpm\.cmd|yarn\.cmd)\b[^\r\n，。]*/gi, '')
    .replace(/\bREVIEW_DECISION\s*=\s*(?:REJECT|APPROVE)\b\s*/gi, '')
    .replace(/(?:^|\s)[-*•]?\s*Reviewer\s*:\s*[\w.-]*/gi, ' ')
    .replace(/[（(]\s*[，,、;；:：.\-]*\s*[)）]/g, '')
    .replace(/`+/g, '')
    .replace(/：\s*$/g, '')
    .replace(/^[，,、;；\s]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function formatKernelDecisionContext(
  raw: string,
  opts: { circuitTripped?: boolean; envFaultLabel?: string; reworkCount?: number; taskId?: string } = {}
): { summary: string; techDetails?: QueueTechDetails } {
  const trimmed = str(raw)
  if (!trimmed) {
    if (opts.circuitTripped) {
      return { summary: '后台已自动尝试排障仍未通过，建议暂停排查或结案。' }
    }
    return { summary: '' }
  }

  const branchMatch =
    trimmed.match(/(?:分支|branch)\s*[:：]?\s*`([^`\r\n]+)`/i) ||
    trimmed.match(/(?:分支|branch)\s*[:：]?\s*([a-z0-9._-]+\/[a-z0-9._/-]+|(?:ak|kernel)[/-][0-9a-z._/-]{4,})/i) ||
    trimmed.match(/`?((?:[a-z0-9._-]+\/)?(?:ak|kernel)[/-][0-9a-z._/-]{4,})`?/i)
  const commitMatch =
    trimmed.match(/(?:提交|commit)\s*[:：]?\s*`?([0-9a-f]{7,40}(?:\.{2,3}[0-9a-f]{7,40})?)`?\b/i) ||
    trimmed.match(/`?\b([0-9a-f]{7,40}\.{2,3}[0-9a-f]{7,40})\b`?/i)
  const branch = branchMatch?.[1]
  const commit = commitMatch?.[1]
  const dispatchMeta = extractWorkerDispatchMeta(trimmed)
  const dispatchId = dispatchMeta.dispatchId
  const agent = dispatchMeta.agent
  const taskId = dispatchMeta.taskId || (dispatchMeta.matchedBoilerplate || dispatchId ? str(opts.taskId) : '')

  const reasonLines: string[] = []
  let pendingGatePrefix = ''
  let statusLine = ''
  let hasSpecificEnvReason = false
  let genericEnvReason = ''
  let strippedAny = Boolean(branch || commit || dispatchId || agent || dispatchMeta.matchedBoilerplate || opts.circuitTripped)

  const pushReason = (text: string) => {
    const clean = text.trim()
    if (!clean || clean === '·') return
    if (!reasonLines.includes(clean)) reasonLines.push(clean)
  }

  for (const rawLine of trimmed.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line) continue
    const before = line

    // Drop standalone machine decision tokens or bare reviewer metadata lines.
    if (/^(?:[-*•·]\s*)?REVIEW_DECISION\s*=\s*(?:REJECT|APPROVE)\b.*$/i.test(line)) {
      strippedAny = true
      continue
    }
    if (/^(?:[-*•·]\s*)?Reviewer\s*:\s*[\w.-]+\s*$/i.test(line)) {
      strippedAny = true
      continue
    }

    // Check for translatable English infrastructure/acceptance errors BEFORE general stripping.
    const envTranslated = translateEnvErrorLine(line)
    if (envTranslated) {
      strippedAny = true
      if (envTranslated.specific) {
        hasSpecificEnvReason = true
        pushReason(envTranslated.text)
      } else if (!genericEnvReason) {
        genericEnvReason = envTranslated.text
      }
      continue
    }

    // Translate common kernel English gate prefixes into plain Chinese.
    let gatePrefix = ''
    if (/^(?:[-*•·]\s*)?cross_model_review\s*:/i.test(line)) {
      gatePrefix = '跨模型审查未通过'
      line = line
        .replace(/^(?:[-*•·]\s*)?cross_model_review\s*:\s*Cross-model reviewer rejected the candidate\.?\s*/i, '')
        .replace(/^(?:[-*•·]\s*)?cross_model_review\s*:\s*/i, '')
      strippedAny = true
    } else if (/^(?:[-*•·]\s*)?source_test_refs\s*:/i.test(line)) {
      gatePrefix = '防作弊静态检查未通过'
      line = line.replace(/^(?:[-*•·]\s*)?source_test_refs\s*:\s*/i, '')
      strippedAny = true
    } else if (/^(?:[-*•·]\s*)?clean_commands\s*:/i.test(line)) {
      gatePrefix = '离线构建或测试未通过'
      line = line.replace(/^(?:[-*•·]\s*)?clean_commands\s*:\s*/i, '')
      strippedAny = true
    } else if (/^(?:[-*•·]\s*)?protected_files\s*:/i.test(line)) {
      gatePrefix = '受保护测试或配置被改动'
      line = line.replace(/^(?:[-*•·]\s*)?protected_files\s*:\s*/i, '')
      strippedAny = true
    } else if (/^(?:[-*•·]\s*)?sensitive_paths\s*:/i.test(line)) {
      gatePrefix = '敏感路径保护未通过'
      line = line.replace(/^(?:[-*•·]\s*)?sensitive_paths\s*:\s*/i, '')
      strippedAny = true
    } else if (/^(?:[-*•·]\s*)?new_commit\s*:/i.test(line)) {
      gatePrefix = '未检测到有效新提交'
      line = line.replace(/^(?:[-*•·]\s*)?new_commit\s*:\s*/i, '')
      strippedAny = true
    }

    line = stripTechnicalArtifacts(line)
    if (line !== before) strippedAny = true

    // Capture rework/round status lines separately so they always render cleanly on the bottom line.
    if (!gatePrefix && /^(?:已返工|返工次数保持|已重试)\s*\d+/.test(line)) {
      statusLine = line
      continue
    }

    // Suppress pure non-Chinese technical noise lines (stack traces, raw English logs, commands).
    const hasZh = /[\u4e00-\u9fff]/.test(line)
    if (line && !hasZh) {
      strippedAny = true
      line = ''
    }

    if (gatePrefix) {
      if (line) {
        pushReason(gatePrefix + '：' + line)
        pendingGatePrefix = ''
      } else {
        if (pendingGatePrefix) pushReason(pendingGatePrefix)
        pendingGatePrefix = gatePrefix
      }
      continue
    }

    if (line) {
      if (pendingGatePrefix) {
        pushReason(pendingGatePrefix + '：' + line)
        pendingGatePrefix = ''
      } else {
        pushReason(line)
      }
    }
  }

  if (pendingGatePrefix) pushReason(pendingGatePrefix)
  if (!hasSpecificEnvReason && genericEnvReason) pushReason(genericEnvReason)

  // Enforce concise 2~3 lines of plain Chinese in the main card body.
  const rawLineCount = trimmed.split(/\r?\n/).filter(l => l.trim()).length
  if (!strippedAny && rawLineCount <= 3) {
    return { summary: trimmed }
  }
  strippedAny = true

  const outLines: string[] = []
  const footerLine = opts.circuitTripped
    ? '后台已自动尝试排障仍未通过，建议暂停排查或结案。'
    : statusLine
  const maxReasonLines = footerLine ? 2 : 3

  if (reasonLines.length <= maxReasonLines) {
    for (const r of reasonLines) outLines.push(short(r, 160))
  } else {
    outLines.push(short(reasonLines[0], 160))
    if (maxReasonLines >= 2) {
      outLines.push(short(reasonLines.slice(1).join('；'), 220))
    }
  }
  if (footerLine) outLines.push(footerLine)

  const summary = outLines.filter(Boolean).slice(0, 3).join('\n').trim()
  const techDetails: QueueTechDetails = {
    ...(branch ? { branch } : {}),
    ...(commit ? { commit } : {}),
    ...(dispatchId ? { dispatchId } : {}),
    ...(agent ? { agent } : {}),
    ...(taskId ? { taskId } : {}),
    raw: trimmed
  }
  return { summary: summary || '请结合下方技术细节确认下一步处理方式。', techDetails }
}

const DECISION_TITLE_PREFIX_RE = /^(?:(?:验收环境失败|验收失败|验收被推翻|验收未验证|验收未通过|复验未通过|跨模型审查未通过|跨模型审查拒绝|审查未通过|审查拒绝|派单启动失败|派单失败|工作区创建失败|环境初始化失败|worker\s*提问|待决策|等待决策|返工已达上限|自动排障已熔断)(?:[，,、][^：:]{0,18})?\s*[：:]\s*)+/i

export function cleanGoalTitle(raw: string): string {
  const withoutTag = str(raw).replace(/^\[[^\]]{1,48}\]\s*/, '').trim()
  const withoutPrefix = withoutTag.replace(DECISION_TITLE_PREFIX_RE, '').trim() || withoutTag
  const cleaned = stripTechnicalArtifacts(plain(withoutPrefix)).replace(/\s+/g, ' ').trim()
  return short(cleaned || withoutPrefix, 80)
}

function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n)
}

function formatTimelineTime(ts: number, now: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  const ref = new Date(now || Date.now())
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (d.getFullYear() === ref.getFullYear() && d.getMonth() === ref.getMonth() && d.getDate() === ref.getDate()) {
    return hm
  }
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
}

function sanitizeTimelineText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^(?:REVIEW_DECISION|Reviewer\s*:)/i.test(trimmed)) return ''
  // Convert pure-English worker receipt subjects into concise Chinese status labels.
  const receiptMatch = trimmed.match(/^(?:执行回执|后台回执|worker\s*回执)\s*[：:]\s*(.+)$/i)
  if (receiptMatch) {
    const body = stripTechnicalArtifacts(plain(receiptMatch[1])).replace(/\s+/g, ' ').trim()
    if (!body || !/[\u4e00-\u9fff]/.test(body)) return '后台执行完成（详见中文进展）'
    return short(`后台完成：${body}`, 200)
  }
  const cleaned = stripTechnicalArtifacts(plain(trimmed)).replace(/\s+/g, ' ').trim()
  if (!cleaned || !/[\u4e00-\u9fff]/.test(cleaned)) return ''
  return short(cleaned, 200)
}

function compactTimeline(rawSteps: { at: number; text: string }[], now: number, maxItems = 5): QueueTimelineStep[] {
  const cleaned: { at: number; text: string }[] = []
  for (const step of [...rawSteps].sort((a, b) => a.at - b.at)) {
    const text = sanitizeTimelineText(step.text)
    if (!text) continue
    if (cleaned.length && cleaned[cleaned.length - 1].text === text) continue
    cleaned.push({ at: step.at, text })
  }
  if (!cleaned.length) return []
  const picked = cleaned.length <= maxItems
    ? cleaned
    : [cleaned[0], ...cleaned.slice(-(maxItems - 1))]
  return picked.map(step => ({
    timeLabel: formatTimelineTime(step.at, now),
    text: step.text
  }))
}

function buildKernelContextSummary(
  decision: KernelDecision,
  task: KernelTask | undefined,
  formattedQ: { question: string },
  formattedCtx: { summary: string },
  env: KernelEnvFaultClassification | undefined,
  taskEvents: { at: number; text: string }[] | undefined,
  now: number
): QueueContextSummary {
  const titleGoal = cleanGoalTitle(str(task?.title) || str(decision.title))
  const specFirst = str(task?.spec?.goal).split(/[。！？\r\n]/)[0] || ''
  const specGoal = specFirst ? cleanGoalTitle(specFirst) : ''
  let goal = titleGoal || specGoal || cleanGoalTitle(decision.title)
  if (titleGoal && specGoal && [...titleGoal].length < 14 && !titleGoal.includes(specGoal)) {
    goal = short(`${titleGoal}：${specGoal}`, 80)
  }

  const reworkCount = env?.reworkCount ?? (typeof task?.reworkCount === 'number' ? task.reworkCount : 0)
  let blocker = str(formattedCtx.summary)
  if (reworkCount > 0 && blocker && !/(?:返工|轮|次)/.test(blocker)) {
    const roundSuffix = task?.maxRework ? `（已返工 ${reworkCount}/${task.maxRework} 轮）` : `（已返工 ${reworkCount} 轮）`
    blocker = `${blocker}${roundSuffix}`
  }

  const steps: { at: number; text: string }[] = []
  if (taskEvents?.length) {
    for (const ev of taskEvents) {
      if (ev && str(ev.text)) steps.push({ at: time(ev.at), text: ev.text })
    }
    const lastText = steps.at(-1)?.text || ''
    if (decision.createdAt && !/(?:等待决策|触发待处理|待处理)/.test(lastText)) {
      steps.push({ at: decision.createdAt, text: '触发待处理：' + short(formattedQ.question, 34) })
    }
  } else {
    if (task?.createdAt) steps.push({ at: task.createdAt, text: '创建任务并入队' })
    const author = str(task?.verdictEvidence?.review?.authorProvider)
    if (author) {
      steps.push({ at: task?.updatedAt || task?.createdAt || 0, text: `执行端（${author}）完成本轮实现提交` })
    } else if (reworkCount > 0) {
      steps.push({ at: task?.updatedAt || task?.createdAt || 0, text: `已推进 ${reworkCount} 轮返工修改` })
    }
    const checks = task?.verdictEvidence?.checks ?? []
    const failedChecks = checks.filter(c => c.status === 'failed')
    const review = task?.verdictEvidence?.review
    if (review?.status === 'rejected' || review?.status === 'failed') {
      const reviewer = str(review.reviewerProvider)
      steps.push({ at: task?.updatedAt || decision.createdAt, text: reviewer ? `跨模型审查（${reviewer}）未通过` : '跨模型审查未通过' })
    } else if (failedChecks.length) {
      steps.push({ at: task?.updatedAt || decision.createdAt, text: `离线验收未通过（${failedChecks.length} 项检查失败）` })
    } else if (task?.verdictEvidence?.commands?.length) {
      steps.push({ at: task?.updatedAt || decision.createdAt, text: '已执行离线构建与单测验收' })
    }
    if (decision.createdAt) {
      steps.push({ at: decision.createdAt, text: '触发待处理：' + short(formattedQ.question, 34) })
    }
  }

  return {
    goal: goal || '完成当前内核任务',
    blocker,
    timeline: compactTimeline(steps, now, 5)
  }
}

function cleanContextPrefix(raw: string): string {
  return raw
    .replace(/^(?:目标|需求|背景)\s*[：:]\s*(?:按|参考|依据|基于)?\s*[^\s，。；;]{0,64}\.md\s*(?:的|中)?\s*(?:P\d+(?:\s*[/、,]\s*P\d+)*)?\s*/gi, '')
    .replace(/^(?:按|参考|依据|基于)\s*[^\s，。；;]{0,64}\.md\s*(?:的|中)?\s*(?:P\d+(?:\s*[/、,]\s*P\d+)*)?\s*/gi, '')
    .replace(/\b[A-Za-z0-9_.-]+\.md\b/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildBotContextSummary(
  item: Row,
  title: string,
  parsed: ReturnType<typeof parseQuestion>,
  now: number
): QueueContextSummary {
  const baseTitle = cleanContextPrefix(cleanGoalTitle(title)) || cleanGoalTitle(title)
  const doneMeansRaw = cleanContextPrefix(stripTechnicalArtifacts(plain(str(item.doneMeans))))
  const doneSentence = (doneMeansRaw.split(/[。！？\r\n]/)[0] || '').trim()
  // Keep goal concise without jamming raw doneMeans in parentheses and chopping the end.
  const goal = baseTitle || doneSentence || title

  const rawBlocker = parsed.summary || str(item.description)
  const cleanBlocker = cleanContextPrefix(stripTechnicalArtifacts(plain(rawBlocker))).replace(/\s+/g, ' ').trim()
  const fallbackDone = !cleanBlocker && doneSentence && !baseTitle.includes(doneSentence) && doneSentence !== parsed.question
    ? doneSentence
    : ''
  const blocker = cleanBlocker ? short(cleanBlocker, 400) : fallbackDone ? short(fallbackDone, 400) : ''

  const steps: { at: number; text: string }[] = []
  for (const key of ['history', 'events', 'comments', 'updates', 'notes'] as const) {
    for (const entry of rows(item[key])) {
      const text = str(entry.text) || str(entry.body) || str(entry.message) || str(entry.summary) || str(entry.note)
      if (!text) continue
      const role = str(entry.role) || str(entry.author) || str(entry.by)
      const decorated = role && /[\u4e00-\u9fff]/.test(role) && !text.startsWith(role) ? `${role}：${text}` : text
      const at = time(entry.at) || time(entry.createdAt) || time(entry.ts) || time(entry.time)
      steps.push({ at, text: decorated })
    }
  }
  for (const link of rows(item.links)) {
    if (link.kind === 'dispatch') {
      const report = object(link.report)
      const subject = str(report.subject)
      const agent = str(link.agent)
      const failed = ['failed', 'error', 'exited'].includes(str(link.state).toLowerCase())
      const at = time(link.updatedAt) || time(link.settledAt) || time(link.at) || time(item.updatedAt)
      if (subject) {
        const cleanSub = stripTechnicalArtifacts(plain(subject)).replace(/\s+/g, ' ').trim()
        if (cleanSub && /[\u4e00-\u9fff]/.test(cleanSub)) {
          steps.push({ at, text: `${agent ? agent + '：' : '后台完成：'}${cleanSub}` })
        } else {
          steps.push({ at, text: failed ? '后台执行异常（详见中文进展）' : '后台执行完成（详见中文进展）' })
        }
      } else if (agent) {
        steps.push({ at, text: `已派发后台执行（${agent}）` })
      }
    } else if (link.kind === 'pr') {
      const pr = object(link.pr)
      const prTitle = str(pr.title)
      const at = time(pr.updatedAt) || time(link.at) || time(item.updatedAt)
      if (prTitle) {
        steps.push({ at, text: /[\u4e00-\u9fff]/.test(prTitle) ? `已关联代码合并请求：${prTitle}` : '已关联代码合并请求（PR）' })
      }
    }
  }
  const meaningfulSteps = steps.filter(s => {
    const clean = sanitizeTimelineText(s.text)
    return Boolean(clean && clean !== '创建待办')
  })
  const hasRealHistory = meaningfulSteps.length > 0
  if (hasRealHistory && time(item.createdAt) > 0) {
    steps.unshift({ at: time(item.createdAt), text: '创建待办' })
  }
  const qAt = time(object(item.question).at)
  if (hasRealHistory && qAt > 0) {
    steps.push({ at: qAt, text: '等待主人确认：' + short(parsed.question, 64) })
  }
  const timeline = hasRealHistory ? compactTimeline(steps, now, 6) : []

  return {
    goal: goal || title,
    blocker,
    timeline: timeline.length >= 2 ? timeline : []
  }
}

/** v1.0.3: plain-language view for verification_failed (review rejection / acceptance failure) cards. */
function reviewRejectionView(
  decision: KernelDecision,
  task: KernelTask | undefined,
  env: KernelEnvFaultClassification | undefined,
  replies: Reply[]
): { goal: string; blocker: string; replies: Reply[] } | null {
  if (str(decision.kind) !== 'verification_failed') return null
  const raw = str(decision.contextMd)
  const findings = extractReviewFindings(raw)
  if (findings.cause === 'unknown') return null
  const reworkCount = env?.reworkCount ?? extractDecisionReworkCount(decision, task)
  const maxMatch = raw.match(/上限\s*(\d+)/)
  const maxRework = typeof task?.maxRework === 'number' ? task.maxRework : maxMatch ? Number(maxMatch[1]) : 0
  const roundNote = reworkCount > 0 ? (maxRework ? `（已返工 ${reworkCount}/${maxRework} 轮）` : `（已返工 ${reworkCount} 轮）`) : ''
  const blocker = buildReviewBlocker(findings, roundNote)
  if (!blocker) return null
  return {
    goal: reviewGoal(cleanGoalTitle(str(task?.title) || str(decision.title)), str(task?.spec?.goal)),
    blocker,
    replies: applyReviewRecommendation(replies, findings)
  }
}

function kernelQuestion(
  decision: KernelDecision,
  env?: KernelEnvFaultClassification,
  task?: KernelTask,
  taskEvents?: { at: number; text: string }[],
  now = 0
) {
  const replies = kernelReplies(decision.options, decision.recommendedOption)
  const kind = Object.hasOwn(kernelKinds, decision.kind) ? decision.kind as CardKind : 'decide'
  const formattedQ = formatKernelDecisionQuestion(decision.question)
  const formatted = formatKernelDecisionContext(decision.contextMd, {
    circuitTripped: env?.circuitTripped,
    envFaultLabel: env?.faultLabel,
    reworkCount: env?.reworkCount,
    taskId: typeof decision.taskId === 'string' ? decision.taskId : undefined
  })
  let techDetails = formatted.techDetails
  if (formattedQ.rawQuestion) {
    const existingRaw = techDetails?.raw || str(decision.contextMd)
    const combinedRaw = existingRaw
      ? (existingRaw.includes(formattedQ.rawQuestion) ? existingRaw : `${formattedQ.rawQuestion}\n\n${existingRaw}`)
      : formattedQ.rawQuestion
    techDetails = {
      ...(techDetails ?? { raw: combinedRaw }),
      ...(typeof decision.taskId === 'string' && decision.taskId && !techDetails?.taskId ? { taskId: decision.taskId } : {}),
      rawQuestion: formattedQ.rawQuestion,
      raw: combinedRaw
    }
  }
  const contextSummary = buildKernelContextSummary(decision, task, formattedQ, formatted, env, taskEvents, now)
  let summary = formatted.summary
  let finalReplies = replies
  const review = reviewRejectionView(decision, task, env, replies)
  if (review) {
    contextSummary.goal = review.goal || contextSummary.goal
    contextSummary.blocker = review.blocker
    summary = review.blocker
    finalReplies = review.replies
    if (!techDetails) techDetails = { raw: str(decision.contextMd) }
  }
  return {
    kind, kindLabel: kernelKinds[kind], replies: finalReplies, question: formattedQ.question,
    summary,
    contextSummary,
    ...(techDetails ? { techDetails } : {})
  }
}

/** Translate only the display fields. Keep the original option label for the reply channel. */
function localizeCard(card: QueueCard, now: number, decision?: KernelDecision) {
  const refYear = now > 0 ? new Date(now).getFullYear() : undefined
  const originals = new Set<string>()
  const zh = (text: string) => {
    const translated = zhSystemTerms(text, refYear)
    if (translated !== text) originals.add(text)
    return translated
  }
  const rawQuestion = card.question
  card.question = zh(card.question)
  card.summary = zh(card.summary)
  if (card.contextSummary) {
    card.contextSummary.goal = zh(card.contextSummary.goal)
    card.contextSummary.blocker = zh(card.contextSummary.blocker)
    card.contextSummary.timeline = card.contextSummary.timeline.map(step => ({ ...step, text: zh(step.text) }))
  }
  card.replies = card.replies.map(reply => {
    const label = zh(reply.label)
    const detail = zh(reply.detail)
    if (label === reply.label) return detail === reply.detail ? reply : { ...reply, detail }
    return { ...reply, label, detail, answer: reply.answer || reply.label }
  })
  if (decision && card.question !== rawQuestion) {
    const original = card.techDetails?.rawQuestion || str(decision.question) || rawQuestion
    const raw = card.techDetails?.raw || str(decision.contextMd)
    card.techDetails = {
      ...card.techDetails, rawQuestion: original,
      raw: raw.includes(original) ? raw : `${original}\n\n${raw}`.trim()
    }
  } else if (!decision && originals.size && !card.techDetails) {
    card.techDetails = { ...(card.question !== rawQuestion ? { rawQuestion } : {}), raw: [...originals].join('\n') }
  }
}

const BOT_CARD_PREFIX = 'botcard:'
const sortBackground = (cards: QueueCard[]) => cards.sort((a, b) =>
  b.at - a.at || (a.decisionId ?? '').localeCompare(b.decisionId ?? ''))
export const BOT_UT_TARGET = 'bot:UT'
export const botHandoffTargets = (owner: string) => owner === 'UT' ? [BOT_UT_TARGET] : ['bot:' + owner, BOT_UT_TARGET]
export const botHandoffKey = (backgroundKey: string, target: string) => `${backgroundKey}|${target}`

export function botCardPrefix(card: QueueCard) {
  return BOT_CARD_PREFIX + JSON.stringify([card.botName, card.number]).slice(0, -1) + ','
}

function botCardKey(item: Row, card: QueueCard) {
  // Updates to unrelated events must not resend a question. Avoid storing the original text in logs.
  const version = typeof item.version === 'number' ? String(item.version) :
    str(item.version) || createHash('sha256').update(JSON.stringify([
      card.title, card.question, card.replies.map(r => [r.label, r.detail])
    ])).digest('hex')
  return botCardPrefix(card) + JSON.stringify(version) + ']'
}

type KernelSource = {
  ledger: KernelLedger
  numberFor: (id: string) => number
  complete: boolean
  taskEvents?: Map<string, { at: number; text: string }[]>
}

function mergeKernel(
  snapshot: Snapshot, state: QueueLocalState, { ledger, numberFor, complete, taskEvents }: KernelSource, now: number,
  pathExists: (path: string) => boolean, botPaths: Map<string, Set<Project>>,
  projectGroups: ProjectGroup[] = DEFAULT_GROUPS,
  stages: Record<string, string> = {},
  archived: string[] = []
) {
  const stageLookup = new Map<string, string>()
  for (const [k, v] of Object.entries(stages)) stageLookup.set(k.toLowerCase(), v)
  const archivedLookup = new Set(archived.map(s => s.toLowerCase()))
  const kernelProjects = new Map<string, Project>()
  const merged = new Map<Project, Project>()
  const pathCounts = new Map<string, number>()
  for (const project of ledger.projects) {
    const key = repoKey(project.repoPath)
    pathCounts.set(key, (pathCounts.get(key) ?? 0) + 1)
  }
  // Reserve exact paths before considering mirrors. Each repository (including
  // a member of a group) may match at most one kernel row, in either direction.
  const matches = new Map<string, Project>()
  const leaf = (value: string) => repoKey(value).split('/').at(-1)!.trim().normalize('NFC').toLowerCase()
  const aliases = new Map<string, string[]>()
  for (const [path, bots] of botPaths) {
    if (pathCounts.has(path) || bots.size !== 1 || !leaf(path)) continue
    const name = leaf(path)
    aliases.set(name, [...(aliases.get(name) ?? []), path])
  }
  const claims = new Map<string, string[]>()
  for (const row of ledger.projects) {
    const key = repoKey(row.repoPath)
    if (key && pathCounts.get(key) !== 1) continue
    const exact = botPaths.get(key)
    if (exact) {
      if (exact.size === 1) matches.set(row.id, [...exact][0])
      continue
    }
    const paths = new Set([leaf(row.id), leaf(key)].flatMap(name => aliases.get(name) ?? []))
    if (paths.size !== 1) continue
    const path = [...paths][0]
    claims.set(path, [...(claims.get(path) ?? []), row.id])
  }
  for (const [path, ids] of claims) {
    if (ids.length === 1) matches.set(ids[0], [...botPaths.get(path)!][0])
  }
  // Pre-match unmatched kernel rows against project-groups.json so kernel-only mode keeps Chinese aliases and grouping.
  const groupMatches = new Map<string, ProjectGroup>()
  const groupRows = new Map<ProjectGroup, typeof ledger.projects>()
  for (const row of ledger.projects) {
    if (matches.has(row.id)) continue
    const rowLabels = [row.id, row.name, leaf(row.repoPath)].map(s => s.trim().toLowerCase()).filter(Boolean)
    const group = projectGroups.find(g => g.members.some(member => rowLabels.includes(member)))
    if (!group) continue
    groupMatches.set(row.id, group)
    groupRows.set(group, [...(groupRows.get(group) ?? []), row])
  }
  const groupedProjects = new Map<ProjectGroup, Project>()
  const botStatuses = new Map<Project, Project['status']>()
  for (const row of ledger.projects) {
    if (kernelProjects.has(row.id)) continue
    const path = row.repoPath.replace(/[/\\]+$/, '')
    const repoName = path ? (path.split(/[/\\]/).pop() || path) : ''
    const matched = matches.get(row.id)
    if (matched && matched.repos.length > 1) {
      // Keep group-level actions routed to the Bot, never to an arbitrary member.
      if (!matched.kernelProjectIds) {
        botStatuses.set(matched, matched.status)
        matched.kernelProjectIds = []
      }
      matched.kernelProjectIds.push(row.id)
      matched.lastActiveAt = Math.max(matched.lastActiveAt, row.createdAt, row.updatedAt)
      kernelProjects.set(row.id, matched)
      continue
    }
    const group = !matched ? groupMatches.get(row.id) : undefined
    const membersInGroup = group ? (groupRows.get(group) ?? [row]) : []
    if (group && membersInGroup.length > 1) {
      let grouped = groupedProjects.get(group)
      if (!grouped) {
        grouped = {
          ...newProject(group.name, snapshot.botName),
          source: 'kernel',
          kernelProjectIds: [],
          repos: [],
          lastActiveAt: 0,
          archived: false,
          ledgerArchived: true
        }
        groupedProjects.set(group, grouped)
      }
      if (!grouped.kernelProjectIds!.includes(row.id)) grouped.kernelProjectIds!.push(row.id)
      if (repoName && !grouped.repos.some(r => r.name === repoName)) {
        grouped.repos.push({ name: repoName, hasAgentsMd: pathExists(path + '/AGENTS.md') })
      }
      grouped.lastActiveAt = Math.max(grouped.lastActiveAt, row.createdAt, row.updatedAt)
      grouped.ledgerArchived = grouped.ledgerArchived && row.status === 'archived'
      if (!grouped.stage) {
        grouped.stage = stageLookup.get(group.name.toLowerCase()) ||
          stageLookup.get(row.id.toLowerCase()) ||
          stageLookup.get(row.name.toLowerCase()) ||
          (repoName ? stageLookup.get(repoName.toLowerCase()) || '' : '')
      }
      grouped.archived = grouped.ledgerArchived ||
        archivedLookup.has(group.name.toLowerCase()) ||
        archivedLookup.has(row.id.toLowerCase()) ||
        archivedLookup.has(row.name.toLowerCase()) ||
        grouped.repos.some(r => archivedLookup.has(r.name.toLowerCase())) ||
        grouped.archived
      kernelProjects.set(row.id, grouped)
      continue
    }
    const displayName = group?.name || row.name
    const matchedRepos = matched?.repos ?? (path ? [{ name: repoName, hasAgentsMd: pathExists(path + '/AGENTS.md') }] : [])
    const projectStage = matched?.stage ||
      stageLookup.get(displayName.toLowerCase()) ||
      stageLookup.get(row.id.toLowerCase()) ||
      stageLookup.get(row.name.toLowerCase()) ||
      matchedRepos.map(r => stageLookup.get(r.name.toLowerCase())).find(Boolean) || ''
    const projectArchived = row.status === 'archived' ||
      matched?.archived === true ||
      archivedLookup.has(displayName.toLowerCase()) ||
      archivedLookup.has(row.id.toLowerCase()) ||
      archivedLookup.has(row.name.toLowerCase()) ||
      matchedRepos.some(r => archivedLookup.has(r.name.toLowerCase()))
    const projectHiddenOrTest = matched?.isHiddenOrTest === true || isHiddenOrTestRepo({
      id: row.id,
      name: row.name,
      displayName,
      path: row.repoPath,
      status: row.status
    })
    const project: Project = {
      ...(matched ?? newProject(displayName, snapshot.botName)), name: displayName, source: 'kernel', projectId: row.id,
      runningItems: [...(matched?.runningItems ?? [])], plannedItems: [...(matched?.plannedItems ?? [])],
      recentClosed: [...(matched?.recentClosed ?? [])],
      repos: matchedRepos,
      stage: projectStage,
      lastActiveAt: Math.max(row.createdAt, row.updatedAt, matched?.lastActiveAt ?? 0),
      archived: projectArchived,
      ledgerArchived: row.status === 'archived',
      ...(projectHiddenOrTest ? { isHiddenOrTest: true } : {})
    }
    kernelProjects.set(row.id, project)
    if (matched) {
      project.botProjectName = matched.name
      merged.set(matched, project)
      botStatuses.set(project, matched.status)
    }
  }

  const decisionIds = new Set<string>(), taskIds = new Set<string>()
  const taskById = new Map(ledger.tasks.map(t => [t.id, t]))
  const backgroundRepair: QueueCard[] = []
  for (const decision of ledger.decisions) {
    const project = kernelProjects.get(decision.projectId)
    if (!project || decision.status !== 'open' || decisionIds.has(decision.id)) continue
    decisionIds.add(decision.id)
    project.lastActiveAt = Math.max(project.lastActiveAt, decision.createdAt)
    const linkedTask = typeof decision.taskId === 'string' ? taskById.get(decision.taskId) : undefined
    const env = classifyKernelEnvFault(decision, linkedTask)
    const takenOver = Boolean(state.takenOverDecisions?.[decision.id])
    const dispatched = state.bgRepairDispatched?.[decision.id]
    const card: QueueCard = {
      source: 'kernel', decisionId: decision.id, projectId: decision.projectId,
      ...(typeof decision.taskId === 'string' ? { taskId: decision.taskId } : {}),
      number: numberFor(decision.id), eventId: decision.id, botName: snapshot.botName,
      title: decision.title, projectName: project.name, chatId: snapshot.homeChatId, at: decision.createdAt,
      decisionCount: 1, grillWaiting: false, grillNote: '',
      ...(env.isEnvFault ? { envFaultKind: env.faultKind, envFaultLabel: env.faultLabel, reworkCount: env.reworkCount } : {}),
      ...(env.circuitTripped ? { backgroundRepairEscalated: true } : {}),
      ...(dispatched?.state === 'sent' ? { backgroundRepairDispatchedAt: dispatched.at } : {}),
      ...kernelQuestion(decision, env, linkedTask, typeof decision.taskId === 'string' ? taskEvents?.get(decision.taskId) : undefined, now)
    }
    // v1.0.3 addendum: env faults keep their own round/circuit rules; every other kernel card must be
    // plain language with ≥2 options to reach the owner, otherwise it goes to bot:UT in the background.
    const ownerReserved = OWNER_RESERVED_RE.test([decision.title, decision.question, decision.contextMd].map(str).join('\n'))
    const triage = env.isEnvFault ? undefined : triageOwnerCard({
      kind: str(decision.kind), options: card.replies.length, ownerReserved,
      headline: card.question, blocker: card.contextSummary?.blocker || card.summary || ''
    })
    if (triage && !triage.divert && ownerReserved && str(decision.kind) !== 'verification_failed') {
      card.question = humanizeLines(card.question)
      card.summary = humanizeLines(card.summary)
      if (card.contextSummary) card.contextSummary.blocker = humanizeLines(card.contextSummary.blocker)
    }
    if (triage?.divert) {
      card.backgroundKind = triage.kind as NonNullable<QueueCard['backgroundKind']>
      card.backgroundLabel = triage.label
    }
    localizeCard(card, now, decision)
    if ((env.shouldDivert || triage?.divert) && !takenOver) {
      backgroundRepair.push(card)
    } else {
      project.activeNeedsYouCount++
      snapshot.activeQueue.push(card)
    }
  }
  snapshot.backgroundRepair = sortBackground([...(snapshot.backgroundRepair ?? []), ...backgroundRepair])
  if (complete) {
    for (const id of Object.keys(state.tailOrder)) {
      if (id.startsWith('kernel/') && !decisionIds.has(id.slice(7))) delete state.tailOrder[id]
    }
    if (state.takenOverDecisions) {
      for (const id of Object.keys(state.takenOverDecisions)) {
        if (!id.startsWith(BOT_CARD_PREFIX) && !decisionIds.has(id)) delete state.takenOverDecisions[id]
      }
    }
  }
  const tasks = [...ledger.tasks].sort((a, b) =>
    b.priority - a.priority || a.queueOrder - b.queueOrder || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  for (const [index, task] of tasks.entries()) {
    const project = kernelProjects.get(task.projectId)
    if (!project || taskIds.has(task.id)) continue
    taskIds.add(task.id)
    const item: ItemSummary = {
      source: 'kernel', number: index + 1, title: task.title, status: task.status,
      at: Math.max(task.createdAt, task.updatedAt),
      ...(!['done', 'failed', 'cancelled'].includes(task.status) && {
        ...(task.status === 'queued' || task.spec?.lane === 'express' ? { taskId: task.id } : {}),
        ...(task.spec?.lane === 'express' && { lane: 'express' as const })
      })
    }
    project.lastActiveAt = Math.max(project.lastActiveAt, item.at)
    if (['claimed', 'running', 'verifying', 'reviewing', 'merging'].includes(task.status)) project.runningItems.push(item)
    else if (['queued', 'rework_queued'].includes(task.status)) project.plannedItems.push(item)
    else if (['done', 'failed', 'cancelled'].includes(task.status)) project.recentClosed.push(item)
    else (project.waitingItems ??= []).push(item)
  }

  for (const project of new Set(kernelProjects.values())) {
    project.status = project.activeNeedsYouCount ? 'needs_you'
      : project.runningItems.length || project.activeWorkers.length ? 'running'
      : project.plannedItems.length || project.waitingItems?.length ? 'paused' : 'dormant'
    const botStatus = botStatuses.get(project)
    if (botStatus && projectRank.indexOf(botStatus) < projectRank.indexOf(project.status))
      project.status = botStatus
    if (project.status === 'dormant' && project.recentClosed.length) project.status = 'idle'
    project.runningItems.sort((a, b) => b.at - a.at)
    project.recentClosed = project.recentClosed.sort((a, b) => b.at - a.at).slice(0, 5)
    project.staleDays = project.lastActiveAt > 0 ? Math.max(0, Math.floor((now - project.lastActiveAt) / 86400000)) : -1
    project.isStale = !project.archived && (project.status === 'idle' || project.status === 'dormant') &&
      (project.staleDays < 0 || project.staleDays >= snapshot.staleThresholdDays)
  }
  snapshot.projects = [...new Set([...snapshot.projects.filter(project => !merged.has(project)), ...kernelProjects.values()])]
}

const needsYou = (r: Row) => r.status === 'needs_you' || r.status === 'needs-you'
export const homeChatFor = (chats: Row[], targetBot: string, frontBot: string) =>
  str(chats.find(c => c.home && !c.closed && belongsTo(c, frontBot) === targetBot)?.id) || null

export function isBotMissingError(error: unknown): boolean {
  const detail = object(error)
  const code = str(detail.code).toLowerCase()
  if (['bot_not_found', 'unknown_bot', 'bot_unknown', 'bot_missing', 'not_found'].includes(code)) return true
  const msg = error instanceof Error ? error.message : str(error)
  return /\b(?:bot(?:\s+['"`]?[^'"`\n]{0,40}['"`]?)?\s+(?:not\s+found|does\s+not\s+exist|missing)|(?:unknown|no\s+such|cannot\s+find|could\s+not\s+find)\s+bot)\b/i.test(msg)
    || /(?:未找到|找不到|不存在|已删除).{0,16}(?:bot|机器人|项目经理)|(?:bot|机器人).{0,16}(?:未找到|找不到|不存在|已删除)/i.test(msg)
}

export function aggregate(
  data: Sources, previous: QueueLocalState, now: number, pathExists: (path: string) => boolean,
  botName = '项目', itemsComplete = true, projectGroups: ProjectGroup[] = DEFAULT_GROUPS,
  stages: Record<string, string> = {}, staleThresholdDays = 2, archived: string[] = [],
  layers: { botLayers?: BotLayerInfo[]; modelConfig?: ModelConfig; watchdogRunning?: boolean;
    kernel?: KernelSource; useBots?: boolean } = {}
) {
  const state = localState(previous)
  const botLayers = layers.botLayers ?? [{ name: botName, exists: false, agent: '' }]
  const managerLayer = botLayers[1]
  const managerBotName = managerLayer?.name ?? ''
  const managerBotExists = managerLayer?.exists === true
  const projects = new Map<string, Project>()
  const terms = new Map<string, Project>()
  const repos = new Map<string, Project>()
  const botPaths = new Map<string, Set<Project>>()
  const trees = new Map<string, Project>()
  const chats = new Map<string, Project>()
  const knownChats = new Set<string>()
  const projectChats = new Map<Project, Map<string, string>>()
  const ledgerProjects = new Set(layers.kernel?.ledger.projects.map(project => project.id))
  const ledgerDecisions = new Set(layers.kernel?.ledger.decisions
    .filter(decision => decision.status === 'open' && ledgerProjects.has(decision.projectId)).map(decision => decision.id))
  const chatKey = (owner: string, id: string) => JSON.stringify([owner, id])
  const getProject = (name: string) => {
    if (!projects.has(name)) projects.set(name, newProject(name, botName))
    return projects.get(name)!
  }
  for (const repo of data.repos) {
    if (repo.kind !== 'git' || !str(repo.path)) continue
    const path = str(repo.path).replace(/[/\\]+$/, '')
    const name = path.split(/[/\\]/).pop() || path
    const display = str(repo.displayName) || name
    const labels = [name.toLowerCase(), display.toLowerCase()]
    const group = projectGroups.find(g => g.members.some(member => labels.includes(member)))
    const project = getProject(group?.name || display)
    if (isHiddenOrTestRepo({
      id: str(repo.id),
      name,
      displayName: str(repo.displayName),
      path,
      hidden: repo.hidden === true,
      isHidden: repo.isHidden === true,
      status: str(repo.status)
    })) {
      project.isHiddenOrTest = true
    }
    project.repos.push({ name, hasAgentsMd: pathExists(path + '/AGENTS.md') })
    const key = repoKey(path), samePath = botPaths.get(key) ?? new Set<Project>()
    samePath.add(project)
    botPaths.set(key, samePath)
    if (str(repo.id)) repos.set(str(repo.id), project)
    for (const term of [...labels, ...(group?.terms ?? [])]) terms.set(term, project)
  }
  const aliases = [...terms.keys()].sort((a, b) => b.length - a.length || a.localeCompare(b))
  function match(...values: unknown[]) {
    for (const v of values) {
      const text = str(v).toLowerCase()
      const term = terms.has(text) ? text : aliases.find(alias => text.includes(alias))
      if (term) return terms.get(term)
    }
  }
  for (const tree of data.worktrees) {
    if (tree.workspaceKind !== 'git') continue
    const p = repos.get(str(tree.repoId)) || match(tree.repo)
    if (!p) continue
    p.lastActiveAt = Math.max(p.lastActiveAt, activity(tree))
    for (const id of [str(tree.id), str(tree.worktreeId)]) if (id) trees.set(id, p)
    for (const agent of rows(tree.agents)) {
      const a = object(agent.activity)
      const main = object(agent.mainAgent)
      const monitoringDone = main.state === 'done' && a.status === 'monitoring'
      if (!monitoringDone && (agent.state === 'working' || a.status === 'working')) p.activeWorkers.push({
        title: str(agent.taskTitle) || str(a.title) || '正在处理项目任务', agent: str(agent.agentType) || '负责人',
        workspace: str(tree.displayName) || str(tree.branch)
      })
    }
  }
  const homeChatId = homeChatFor(data.chats, botName, botName)
  const managerHomeChatId = managerBotExists ? homeChatFor(data.chats, managerBotName, botName) : null
  for (const chat of [...data.chats].sort((a, b) => activity(b) - activity(a))) {
    const id = str(chat.id)
    if (chat.home || chat.closed || !id) continue
    const owner = belongsTo(chat, botName), key = chatKey(owner, id)
    knownChats.add(key)
    const p = match(chat.title)
    if (!p) continue
    chats.set(key, p)
    const byBot = projectChats.get(p) ?? new Map<string, string>()
    if (!byBot.has(owner)) byBot.set(owner, id)
    projectChats.set(p, byBot)
    p.lastActiveAt = Math.max(p.lastActiveAt, activity(chat))
  }
  for (const [project, byBot] of projectChats) {
    project.primaryChatId = byBot.get(project.primaryBotName) ?? null
  }

  const activeQueue: QueueCard[] = []
  const botBackground: QueueCard[] = []
  const liveTakeovers = new Set<string>()
  const live = new Set<string>(), waiting = new Set<Project>(), hasNeeds = new Set<Project>()
  for (const item of data.items) {
    const chat = object(item.chat)
    const owner = belongsTo(item, botName), chatId = str(chat.id)
    const ownerChatKey = chatKey(owner, chatId)
    let p: Project | undefined
    for (const link of rows(item.links)) {
      const pr = object(link.pr)
      const tree = str(pr.worktreeId) || str(link.worktreeId)
      p = trees.get(tree) || match(pr.url, tree)
      if (p) break
    }
    p ??= chats.get(ownerChatKey) || match(item.title, chat.title) || getProject('其他 / 未归类')
    const number = Number(item.number)
    if (!Number.isSafeInteger(number) || number <= 0) continue
    const title = str(item.title) || '项目待办 ' + number
    const info: ItemSummary = { number, title, at: activity(item) }
    p.lastActiveAt = Math.max(p.lastActiveAt, info.at)
    if (item.status === 'in_progress') {
      const dispatchIds = rows(item.links).filter(link => link.kind === 'dispatch').map(link => str(link.latest) || str(link.ref)).filter(Boolean)
      p.runningItems.push(dispatchIds.length ? { ...info, dispatchIds } : info)
    }
    if (item.status === 'planned') p.plannedItems.push({ ...info, at: time(item.createdAt) || info.at })
    if (item.status === 'waiting') waiting.add(p)
    if (['done', 'canceled', 'cancelled'].includes(str(item.status))) p.recentClosed.push({ ...info, at: time(item.closedAt) || info.at })
    if (!needsYou(item)) continue
    const key = itemKey(number, owner, botName)
    live.add(key)
    if (ledgerDecisions.has(str(item.decisionId))) continue
    const eventId = str(item.lastEventId)

    const pending = state.pendingHandled[key]
    if (pending && pending.eventId === eventId && now - pending.at < 600000) { hasNeeds.add(p); continue }
    delete state.pendingHandled[key]

    const grill = state.grilling[key]
    if (grill) {
      if (grill.eventId !== eventId) {
        // Fresh Grill question arrived: clear waiting state and return card straight to head of queue!
        delete state.grilling[key]
        delete state.tailOrder[key]
      } else if (now - grill.at >= 300000) {
        delete state.grilling[key]
      }
    }
    const grillState = state.grilling[key]
    const parsed = parseQuestion(item.question, title, str(item.description))
    const contextSummary = buildBotContextSummary(item, title, parsed, now)
    const card: QueueCard = {
      number, title, eventId, projectName: p.name, botName: owner, source: 'bot',
      chatId: chatId && (owner !== botName || knownChats.has(ownerChatKey)) ? chatId : projectChats.get(p)?.get(owner) ?? null,
      at: time(object(item.question).at) || time(item.createdAt) || info.at,
      grillWaiting: Boolean(grillState),
      grillNote: grillState?.note || '',
      ...parsed,
      contextSummary
    }
    // Classify before translating or shortening the original question and context.
    const q = object(item.question)
    const rawQuestion = str(item.question) || str(q.text) || str(q.question) || card.question
    const goal = str(item.doneMeans) || contextSummary.goal
    const blocker = str(q.gist) || card.summary || str(item.description)
    // Do not classify synthesized reply consequences as part of the owner's request.
    const options = [q.options, q.choices, ...rows(q.decisions).map(d => d.replies)]
      .flatMap(v => Array.isArray(v) ? v : [])
      .flatMap(v => typeof v === 'string' ? [v] : [object(v).label, object(v).text, object(v).detail, object(v).description].map(str))
    if (card.kind === 'decide' && card.decisionCount === 1 && !card.grillWaiting && triageBotCard([
      title, card.question, rawQuestion, str(q.question), goal, blocker, str(item.description), ...options
    ])) {
      const backgroundKey = botCardKey(item, card)
      liveTakeovers.add(backgroundKey)
      card.techDetails = {
        rawQuestion: card.question,
        raw: [`标题：${title}`, `问题：${rawQuestion}`, goal && goal !== title && `前因：${goal}`,
          blocker && `卡点：${blocker}`,
          ...card.replies.filter(r => !rawQuestion.includes(r.label) || r.detail)
            .map(r => `选项：${r.label}${r.detail ? '（' + r.detail + '）' : ''}`)].filter(Boolean).join('\n')
      }
      if (!state.takenOverDecisions?.[backgroundKey]) {
        const targets = botHandoffTargets(owner)
        const receipts = targets.map(target => state.bgRepairDispatched?.[botHandoffKey(backgroundKey, target)])
        const problem = receipts.findIndex(r => r && r.state !== 'sent')
        if (problem < 0) {
          // Only background cards use the existing takeover identifier. Active bot replies never carry it.
          card.backgroundKind = 'technical'
          card.backgroundLabel = '技术提问'
          card.decisionId = backgroundKey
          if (receipts.every(r => r?.state === 'sent')) card.backgroundRepairDispatchedAt = Math.max(...receipts.map(r => r!.at))
          botBackground.push(card)
          continue
        }
        const reason = receipts[problem]?.state === 'failed' ? '发送失败' : '未确认送达'
        card.backgroundLabel = targets[problem].slice(4) + '：' + reason + '，请先核对对话再处理。'
      }
    }
    localizeCard(card, now)
    hasNeeds.add(p)
    activeQueue.push(card)
    p.activeNeedsYouCount++
  }

  if (itemsComplete && layers.useBots !== false) {
    for (const map of [state.pendingHandled, state.tailOrder, state.grilling]) {
      for (const id of Object.keys(map)) if (!id.startsWith('kernel/') && !live.has(id)) delete map[id]
    }
    // A takeover applies only to this version. Keep recent send receipts through temporary disappearance.
    for (const id of Object.keys(state.takenOverDecisions ?? {})) {
      if (id.startsWith(BOT_CARD_PREFIX) && !liveTakeovers.has(id)) delete state.takenOverDecisions![id]
    }
  }

  const threshold = Math.max(1, Math.min(30, Math.floor(staleThresholdDays) || 2))
  const stageLookup = new Map<string, string>()
  for (const [k, v] of Object.entries(stages)) stageLookup.set(k.toLowerCase(), v)
  const archivedLookup = new Set(archived.map(s => s.toLowerCase()))

  for (const p of projects.values()) {
    p.source = 'bot'
    p.status = hasNeeds.has(p) ? 'needs_you' : p.activeWorkers.length || p.runningItems.length ? 'running'
      : waiting.has(p) || p.plannedItems.length ? 'paused' : p.recentClosed.length ? 'idle' : 'dormant'
    p.plannedItems.sort((a, b) => a.at - b.at || a.number - b.number)
    p.runningItems.sort((a, b) => b.at - a.at)
    p.recentClosed.sort((a, b) => b.at - a.at)
    p.recentClosed = p.recentClosed.slice(0, 5)
    p.stage = stageLookup.get(p.name.toLowerCase()) ||
      p.repos.map(r => stageLookup.get(r.name.toLowerCase())).find(Boolean) || ''
    p.archived = archivedLookup.has(p.name.toLowerCase()) ||
      p.repos.some(r => archivedLookup.has(r.name.toLowerCase()))
    const inactive = p.status === 'idle' || p.status === 'dormant'
    if (p.archived) {
      p.staleDays = p.lastActiveAt > 0 ? Math.max(0, Math.floor((now - p.lastActiveAt) / 86400000)) : -1
      p.isStale = false
    } else if (p.lastActiveAt > 0) {
      p.staleDays = Math.max(0, Math.floor((now - p.lastActiveAt) / 86400000))
      p.isStale = inactive && now - p.lastActiveAt >= threshold * 86400000
    } else {
      p.staleDays = -1
      p.isStale = inactive && p.repos.length > 0
    }
  }
  const snapshot: Snapshot = {
    botName, managerBotName, managerBotExists, managerHomeChatId, botLayers, activeQueue, backgroundRepair: sortBackground(botBackground), homeChatId,
    modelConfig: layers.modelConfig ?? defaultModelConfig(),
    watchdogStats: { running: layers.watchdogRunning === true, triggeredCount: state.watchdogTriggeredCount ?? 0 },
    projects: [...projects.values()],
    warnings: [], initialTab: 'queue', revision: 0, staleThresholdDays: threshold
  }
  if (layers.kernel) mergeKernel(snapshot, state, layers.kernel, now, pathExists, botPaths, projectGroups, stages, archived)
  const isLiveGrill = (c: QueueCard) => c.source !== 'kernel' && !c.grillWaiting && (c.kind === 'grill' || c.kind === 'grill_confirm')
  snapshot.activeQueue.sort((a, b) => {
    const x = state.tailOrder[cardKey(a, botName)] || 0
    const y = state.tailOrder[cardKey(b, botName)] || 0
    return Number(!!x) - Number(!!y) || x - y || Number(!isLiveGrill(a)) - Number(!isLiveGrill(b)) ||
      a.at - b.at || (a.decisionId !== undefined && b.decisionId !== undefined ? a.decisionId.localeCompare(b.decisionId) : a.number - b.number)
  })
  snapshot.projects.sort((a, b) => byProjectStatus(a, b) || Number(b.isStale) - Number(a.isStale) || a.name.localeCompare(b.name))
  return { state, snapshot }
}

export const PAGE_SIZE = 20
export function counts(s: Snapshot) {
  return { revision: s.revision, activeCount: s.activeQueue.length }
}
function pageIndex(index: number | undefined, length: number) {
  const last = Math.max(0, Math.ceil(length / PAGE_SIZE) - 1)
  return Number.isSafeInteger(index) ? Math.min(last, Math.max(0, index!)) : 0
}

export function currentView(s: Snapshot, input?: ViewRequest | null): QueueView {
  const req = input && typeof input === 'object' ? input : {}
  const includeHidden = req.includeHidden === true
  const hiddenProjects = s.projects.filter(p => isProjectHiddenOrTest(p))
  const hiddenProjectNames = new Set(hiddenProjects.map(p => p.name))
  const visibleProjectPool = includeHidden ? s.projects : s.projects.filter(p => !isProjectHiddenOrTest(p))
  const organized = organizeQueueCards(s.activeQueue, Date.now(), { includeHidden, hiddenProjectNames })
  const autoTab: TabId = s.initialTab === 'models' ? 'models' : organized.alive.length > 0 ? 'queue' : 'projects'
  const tab: TabId = req.tab === 'projects' || req.tab === 'queue' || req.tab === 'models' ? req.tab : autoTab
  const query = str(req.query).toLowerCase(), status = req.status
  const activeAll = visibleProjectPool.filter(p => !p.archived)
  const archivedAll = visibleProjectPool.filter(p => p.archived)

  const matchQuery = (p: Project) =>
    !query || [p.name, p.stage, ...p.repos.map(r => r.name)].some(name => name.toLowerCase().includes(query))

  const filteredActive = tab !== 'projects' ? [] : activeAll.filter(p => {
    if (!matchQuery(p)) return false
    if (!status || status === 'all') return true
    if (status === 'planned') return p.plannedItems.length > 0
    if (status === 'stale') return p.isStale
    if (status === 'idle') return p.status === 'idle' || p.status === 'dormant'
    return p.status === status
  })
  const filteredArchived = tab === 'projects' ? archivedAll.filter(matchQuery) : []
  const page = tab === 'projects' ? pageIndex(req.page, filteredActive.length) : 0
  const visibleProjects = tab === 'models' ? visibleProjectPool : filteredActive.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)

  const projectCounts = {
    total: activeAll.length,
    needsYou: activeAll.filter(p => p.status === 'needs_you').length,
    running: activeAll.filter(p => p.status === 'running').length,
    planned: activeAll.filter(p => p.plannedItems.length > 0).length,
    stale: activeAll.filter(p => p.isStale).length,
    idle: activeAll.filter(p => p.status === 'idle' || p.status === 'dormant').length,
    archived: archivedAll.length
  }

  const bgRepair = s.backgroundRepair ?? []

  return {
    ...s,
    ...counts(s),
    activeCount: organized.alive.length,
    ...(s.stallReport ? { stallReport: filterActiveStalls(s.stallReport) } : {}),
    tab,
    page,
    projectCount: filteredActive.length,
    projectCounts,
    activeQueue: tab === 'queue' ? organized.alive.slice(0, 2) : [],
    sunkQueue: tab === 'queue' ? organized.sunk : [],
    duplicateQueue: tab === 'queue' ? organized.duplicateByPrimary : {},
    hiddenProjectsCount: hiddenProjects.length,
    hiddenQueueCount: organized.hiddenCount,
    backgroundRepair: bgRepair,
    backgroundRepairCount: bgRepair.length,
    projects: visibleProjects,
    archivedProjects: filteredArchived
  }
}
