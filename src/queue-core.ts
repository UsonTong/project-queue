import type { BotLayerInfo, CardKind, ItemSummary, ModelConfig, ModelSpec, Project, ProjectModelOverride, QueueCard, QueueLocalState, Reply, QueueView, ViewRequest, Snapshot } from './protocol'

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
    return label ? [{ label, detail: plain(str(data.detail)), recommended: data.recommended === true || label !== text }] : []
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
    replies.push({
      label: kind === 'grill_confirm' ? '确认，立刻开始执行' : kind === 'review' ? '满意，标为完成' : '按推荐方案继续',
      recommended: true,
      detail: ''
    })
  }
  const context = str(q.gist) || lines.slice(0, Math.max(0, questionLine)).join(' ') || description
  return { question, replies, decisionCount: Math.max(1, decisions.length), summary: brief(context), kind, kindLabel }
}

export function localState(value?: unknown): QueueLocalState {
  const data = object(value)
  const queueKey = /^(?:.+:)?\d+$/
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
  return {
    tailOrder: numbers(data.tailOrder), pendingHandled, grilling,
    doneSeeded: data.doneSeeded === true, reportedDone,
    watchdogTriggeredCount: Math.max(0, Math.floor(time(data.watchdogTriggeredCount)))
  }
}

export const belongsTo = (r: Row, frontBot: string) => str(r.__botName) || frontBot
export const itemKey = (number: number, botName: string, frontBot: string) =>
  botName === frontBot ? String(number) : botName + ':' + number

export function deferItem(state: QueueLocalState, key: string | number, now: number) {
  state.tailOrder[key] = Math.max(now, 1 + Math.max(0, ...Object.values(state.tailOrder)))
}

export function defaultModelConfig(): ModelConfig {
  const backend = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }
  const frontend = { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }
  return {
    version: 1,
    roles: { backend, frontend, council: [
      { id: 'chair', role: '主裁与架构', ...frontend },
      { id: 'coder', role: '工程实施派', ...backend },
      { id: 'redteam', role: '红队与情报', agent: 'grok', model: 'grok-4.7', effort: 'default' }
    ] },
    projectOverrides: {}
  }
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
    if (!str(name) || (!project.backend && !project.frontend)) throw new Error('项目覆写需要项目名称和至少一个角色配置')
    return [name, project]
  }))
  return {
    version: 1,
    roles: { backend: parseSpec(roles.backend, '后端实施'), frontend: parseSpec(roles.frontend, '前端与调研'), council },
    projectOverrides
  }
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

function newProject(name: string, primaryBotName: string): Project {
  return {
    name, repos: [], primaryChatId: null, primaryBotName, status: 'dormant', activeNeedsYouCount: 0,
    activeWorkers: [], runningItems: [], plannedItems: [], recentClosed: [],
    stage: '', lastActiveAt: 0, staleDays: -1, isStale: false, archived: false
  }
}

const needsYou = (r: Row) => r.status === 'needs_you' || r.status === 'needs-you'
export const homeChatFor = (chats: Row[], targetBot: string, frontBot: string) =>
  str(chats.find(c => c.home && !c.closed && belongsTo(c, frontBot) === targetBot)?.id) || null

export function aggregate(
  data: Sources, previous: QueueLocalState, now: number, pathExists: (path: string) => boolean,
  botName = '项目', itemsComplete = true, projectGroups: ProjectGroup[] = DEFAULT_GROUPS,
  stages: Record<string, string> = {}, staleThresholdDays = 2, archived: string[] = [],
  layers: { botLayers?: BotLayerInfo[]; modelConfig?: ModelConfig; watchdogRunning?: boolean } = {}
) {
  const state = localState(previous)
  const botLayers = layers.botLayers ?? [
    { name: botName, exists: false, agent: '' }, { name: '项目经理', exists: false, agent: '' }
  ]
  const { name: managerBotName, exists: managerBotExists } = botLayers[1]
  const defaultOwner = managerBotExists ? managerBotName : botName
  const projects = new Map<string, Project>()
  const terms = new Map<string, Project>()
  const repos = new Map<string, Project>()
  const trees = new Map<string, Project>()
  const chats = new Map<string, Project>()
  const knownChats = new Set<string>()
  const projectChats = new Map<Project, Map<string, string>>()
  const chatKey = (owner: string, id: string) => JSON.stringify([owner, id])
  const getProject = (name: string) => {
    if (!projects.has(name)) projects.set(name, newProject(name, defaultOwner))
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
    project.repos.push({ name, hasAgentsMd: pathExists(path + '/AGENTS.md') })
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
    if (byBot.has(botName) && !byBot.has(defaultOwner)) project.primaryBotName = botName
    project.primaryChatId = byBot.get(project.primaryBotName) ?? null
  }

  const activeQueue: QueueCard[] = []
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
    if (item.status === 'in_progress') p.runningItems.push(info)
    if (item.status === 'planned') p.plannedItems.push({ ...info, at: time(item.createdAt) || info.at })
    if (item.status === 'waiting') waiting.add(p)
    if (['done', 'canceled', 'cancelled'].includes(str(item.status))) p.recentClosed.push({ ...info, at: time(item.closedAt) || info.at })
    if (!needsYou(item)) continue
    const key = itemKey(number, owner, botName)
    live.add(key)
    hasNeeds.add(p)
    const eventId = str(item.lastEventId)

    const pending = state.pendingHandled[key]
    if (pending && pending.eventId === eventId && now - pending.at < 600000) continue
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
    const card: QueueCard = {
      number, title, eventId, projectName: p.name, botName: owner,
      chatId: knownChats.has(ownerChatKey) ? chatId : projectChats.get(p)?.get(owner) ?? null,
      at: time(object(item.question).at) || time(item.createdAt) || info.at,
      grillWaiting: Boolean(grillState),
      grillNote: grillState?.note || '',
      ...parseQuestion(item.question, title, str(item.description))
    }
    activeQueue.push(card)
    p.activeNeedsYouCount++
  }

  if (itemsComplete) for (const map of [state.pendingHandled, state.tailOrder, state.grilling]) {
    for (const id of Object.keys(map)) if (!live.has(id)) delete map[id]
  }

  const isLiveGrill = (c: QueueCard) => !c.grillWaiting && (c.kind === 'grill' || c.kind === 'grill_confirm')
  activeQueue.sort((a, b) => {
    const x = state.tailOrder[itemKey(a.number, a.botName, botName)] || 0
    const y = state.tailOrder[itemKey(b.number, b.botName, botName)] || 0
    return Number(!!x) - Number(!!y) || x - y || Number(!isLiveGrill(a)) - Number(!isLiveGrill(b)) || a.at - b.at || a.number - b.number
  })

  const threshold = Math.max(1, Math.min(30, Math.floor(staleThresholdDays) || 2))
  const stageLookup = new Map<string, string>()
  for (const [k, v] of Object.entries(stages)) stageLookup.set(k.toLowerCase(), v)
  const archivedLookup = new Set(archived.map(s => s.toLowerCase()))

  for (const p of projects.values()) {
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
  const rank = ['needs_you', 'running', 'paused', 'idle', 'dormant']
  const snapshot: Snapshot = {
    botName, managerBotName, managerBotExists, managerHomeChatId, botLayers, activeQueue, homeChatId,
    modelConfig: layers.modelConfig ?? defaultModelConfig(),
    watchdogStats: { running: layers.watchdogRunning === true, triggeredCount: state.watchdogTriggeredCount ?? 0 },
    projects: [...projects.values()].sort((a, b) => rank.indexOf(a.status) - rank.indexOf(b.status) || Number(b.isStale) - Number(a.isStale) || a.name.localeCompare(b.name)),
    warnings: [], initialTab: 'queue', revision: 0, staleThresholdDays: threshold
  }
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

export function currentView(s: Snapshot, input: ViewRequest = {}): QueueView {
  const autoTab: TabId = s.initialTab === 'models' ? 'models' : s.activeQueue.length > 0 ? 'queue' : 'projects'
  const tab: TabId = input.tab === 'projects' || input.tab === 'queue' || input.tab === 'models' ? input.tab : autoTab
  const query = str(input.query).toLowerCase(), status = input.status
  const activeAll = s.projects.filter(p => !p.archived)
  const archivedAll = s.projects.filter(p => p.archived)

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
  const page = tab === 'projects' ? pageIndex(input.page, filteredActive.length) : 0
  const visibleProjects = tab === 'models' ? s.projects : filteredActive.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)

  const projectCounts = {
    total: activeAll.length,
    needsYou: activeAll.filter(p => p.status === 'needs_you').length,
    running: activeAll.filter(p => p.status === 'running').length,
    planned: activeAll.filter(p => p.plannedItems.length > 0).length,
    stale: activeAll.filter(p => p.isStale).length,
    idle: activeAll.filter(p => p.status === 'idle' || p.status === 'dormant').length,
    archived: archivedAll.length
  }

  return {
    ...s,
    ...counts(s),
    tab,
    page,
    projectCount: filteredActive.length,
    projectCounts,
    activeQueue: tab === 'queue' ? s.activeQueue.slice(0, 2) : [],
    projects: visibleProjects,
    archivedProjects: filteredArchived
  }
}
