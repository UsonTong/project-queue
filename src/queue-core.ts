import type { ItemSummary, Preset, Project, QueueCard, QueueLocalState, Reply, QueueView, ViewRequest, Snapshot } from './protocol'

export type Row = Record<string, unknown>
export type Sources = { repos: Row[]; items: Row[]; chats: Row[]; worktrees: Row[] }
export const emptySources = (): Sources => ({ repos: [], items: [], chats: [], worktrees: [] })
export const object = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
export const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(object) : []
export const str = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0
const activity = (r: Row) => Math.max(time(r.updatedAt), time(r.lastActivityAt), time(r.closedAt))
const short = (s: string, n: number) => [...s].length <= n ? s : [...s].slice(0, n - 1).join('').trimEnd() + '…'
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
  const question = first ? plain(str(first.question)) : lines[questionLine] || short(lines[0] || title, 120)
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
  const review = /满意|验收|试用|做好|标为完成|已上线|已修复|已更新|预览/.test(
    [title, question, ...replies.map(r => r.label + r.detail)].join(' '))
  if (!replies.length) replies.push({ label: review ? '满意，标为完成' : '按推荐方案继续', recommended: true, detail: '' })
  const context = str(q.gist) || lines.slice(0, Math.max(0, questionLine)).join(' ') || description
  return { question, replies, decisionCount: Math.max(1, decisions.length), summary: brief(context),
    kind: review ? 'review' as const : 'decide' as const, kindLabel: review ? '新功能做好，等你点满意' : '等你选方案' }
}

export function localState(value?: unknown): QueueLocalState {
  const data = object(value)
  const numbers = (map: unknown) => Object.fromEntries(Object.entries(object(map)).filter(([id, v]) => /^\d+$/.test(id) && time(v) > 0)) as Record<string, number>
  const pendingHandled: QueueLocalState['pendingHandled'] = {}
  for (const [id, value] of Object.entries(object(data.pendingHandled))) {
    const p = object(value)
    if (/^\d+$/.test(id) && time(p.at) > 0 && typeof p.eventId === 'string')
      pendingHandled[id] = { eventId: p.eventId, at: time(p.at), summary: brief(str(p.summary)) }
  }
  return { viewMode: data.viewMode === 'list' ? 'list' : 'focus', tailOrder: numbers(data.tailOrder),
    snoozedUntil: numbers(data.snoozedUntil), pendingHandled }
}

export function deferItem(state: QueueLocalState, number: number, now: number) {
  state.tailOrder[number] = Math.max(now, 1 + Math.max(0, ...Object.values(state.tailOrder)))
}
export function until(preset: Preset, now: number) {
  if (preset === '2h') return now + 7200000
  const day = new Date(now)
  day.setDate(day.getDate() + 1)
  day.setHours(9, 0, 0, 0)
  return day.getTime()
}

export type ProjectGroup = { name: string; members: string[]; terms: string[] }
export type ProjectConfig = { groups: ProjectGroup[]; stages: Record<string, string>; warning?: string }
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
  if (!Array.isArray(list)) {
    return { groups: DEFAULT_GROUPS, stages, warning: 'project-groups.json 缺少 groups 数组，已暂用默认归组' }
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
  return { groups: parsed, stages }
}
function newProject(name: string): Project {
  return {
    name, repos: [], primaryChatId: null, status: 'dormant', activeNeedsYouCount: 0,
    activeWorkers: [], runningItems: [], plannedItems: [], recentClosed: [],
    stage: '', lastActiveAt: 0, staleDays: -1, isStale: false
  }
}
const needsYou = (r: Row) => r.status === 'needs_you' || r.status === 'needs-you'
export function aggregate(
  data: Sources, previous: QueueLocalState, now: number, pathExists: (path: string) => boolean,
  botName = '项目', itemsComplete = true, projectGroups: ProjectGroup[] = DEFAULT_GROUPS,
  stages: Record<string, string> = {}, staleThresholdDays = 2
) {
  const state = localState(previous)
  const projects = new Map<string, Project>()
  const terms = new Map<string, Project>()
  const repos = new Map<string, Project>()
  const trees = new Map<string, Project>()
  const chats = new Map<string, Project>()
  const knownChats = new Set<string>()
  const getProject = (name: string) => {
    if (!projects.has(name)) projects.set(name, newProject(name))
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
      if (agent.state === 'working' || a.status === 'working') p.activeWorkers.push({
        title: str(agent.taskTitle) || str(a.title) || '正在处理项目任务', agent: str(agent.agentType) || '负责人',
        workspace: str(tree.displayName) || str(tree.branch) })
    }
  }
  const homeChatId = str(data.chats.find(c => c.home && !c.closed)?.id) || null
  for (const chat of [...data.chats].sort((a, b) => activity(b) - activity(a))) {
    const id = str(chat.id)
    if (chat.home || chat.closed || !id) continue
    knownChats.add(id)
    const p = match(chat.title)
    if (p) { chats.set(id, p); p.primaryChatId ??= id; p.lastActiveAt = Math.max(p.lastActiveAt, activity(chat)) }
  }
  const activeQueue: QueueCard[] = [], snoozedQueue: QueueCard[] = []
  const live = new Set<string>(), waiting = new Set<Project>(), hasNeeds = new Set<Project>()
  for (const item of data.items) {
    const chat = object(item.chat)
    let p: Project | undefined
    for (const link of rows(item.links)) {
      const pr = object(link.pr)
      const tree = str(pr.worktreeId) || str(link.worktreeId)
      p = trees.get(tree) || match(pr.url, tree)
      if (p) break
    }
    p ??= chats.get(str(chat.id)) || match(item.title, chat.title) || getProject('其他 / 未归类')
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
    live.add(String(number))
    hasNeeds.add(p)
    const eventId = str(item.lastEventId)
    const pending = state.pendingHandled[number]
    if (pending && pending.eventId === eventId && now - pending.at < 600000) continue
    delete state.pendingHandled[number]
    const until = state.snoozedUntil[number] || 0
    if (until <= now) delete state.snoozedUntil[number]
    const card: QueueCard = { number, title, eventId, projectName: p.name,
      chatId: knownChats.has(str(chat.id)) ? str(chat.id) : p.primaryChatId,
      at: time(object(item.question).at) || time(item.createdAt) || info.at,
      snoozedUntil: state.snoozedUntil[number] || 0, ...parseQuestion(item.question, title, str(item.description)) }
    if (card.snoozedUntil) snoozedQueue.push(card)
    else { activeQueue.push(card); p.activeNeedsYouCount++ }
  }
  // A failed page cannot establish that an absent item was closed.
  if (itemsComplete) for (const map of [state.pendingHandled, state.tailOrder, state.snoozedUntil]) {
    for (const id of Object.keys(map)) if (!live.has(id)) delete map[id]
  }
  activeQueue.sort((a, b) => {
    const x = state.tailOrder[a.number] || 0, y = state.tailOrder[b.number] || 0
    return Number(!!x) - Number(!!y) || x - y || a.at - b.at || a.number - b.number
  })
  snoozedQueue.sort((a, b) => a.snoozedUntil - b.snoozedUntil || a.number - b.number)
  const threshold = Math.max(1, Math.min(30, Math.floor(staleThresholdDays) || 2))
  const stageLookup = new Map<string, string>()
  for (const [k, v] of Object.entries(stages)) stageLookup.set(k.toLowerCase(), v)
  for (const p of projects.values()) {
    p.status = hasNeeds.has(p) ? 'needs_you' : p.activeWorkers.length || p.runningItems.length ? 'running'
      : waiting.has(p) || p.plannedItems.length ? 'paused' : p.recentClosed.length ? 'idle' : 'dormant'
    p.plannedItems.sort((a, b) => a.at - b.at || a.number - b.number)
    p.runningItems.sort((a, b) => b.at - a.at)
    p.recentClosed.sort((a, b) => b.at - a.at)
    p.recentClosed = p.recentClosed.slice(0, 5)
    p.stage = stageLookup.get(p.name.toLowerCase()) ||
      p.repos.map(r => stageLookup.get(r.name.toLowerCase())).find(Boolean) || ''
    const inactive = p.status === 'idle' || p.status === 'dormant'
    if (p.lastActiveAt > 0) {
      p.staleDays = Math.max(0, Math.floor((now - p.lastActiveAt) / 86400000))
      p.isStale = inactive && now - p.lastActiveAt >= threshold * 86400000
    } else {
      p.staleDays = -1
      p.isStale = inactive && p.repos.length > 0
    }
  }
  const rank = ['needs_you', 'running', 'paused', 'idle', 'dormant']
  const snapshot: Snapshot = { botName, viewMode: state.viewMode, activeQueue, snoozedQueue, homeChatId,
    projects: [...projects.values()].sort((a, b) => rank.indexOf(a.status) - rank.indexOf(b.status) || Number(b.isStale) - Number(a.isStale) || a.name.localeCompare(b.name)),
    warnings: [], initialTab: 'queue', revision: 0, staleThresholdDays: threshold }
  return { state, snapshot }
}

export const PAGE_SIZE = 20
export function counts(s: Snapshot) {
  return { revision: s.revision, activeCount: s.activeQueue.length, snoozedCount: s.snoozedQueue.length }
}
function pageIndex(index: number | undefined, length: number) {
  const last = Math.max(0, Math.ceil(length / PAGE_SIZE) - 1)
  return Number.isSafeInteger(index) ? Math.min(last, Math.max(0, index!)) : 0
}
export function currentView(s: Snapshot, input: ViewRequest = {}): QueueView {
  const tab = input.tab ?? s.initialTab
  const query = str(input.query).toLowerCase(), status = input.status
  const projects = tab === 'queue' ? [] : s.projects.filter(p => {
    if (tab === 'add') return p.repos.length > 0
    const matches = !query || [p.name, ...p.repos.map(r => r.name)].some(name => name.toLowerCase().includes(query))
    if (!matches || !status || status === 'all') return matches
    if (status === 'planned') return p.plannedItems.length > 0
    if (status === 'stale') return p.isStale
    if (status === 'idle') return p.status === 'idle' || p.status === 'dormant'
    return p.status === status
  })
  const list = s.viewMode === 'list'
  const page = tab === 'queue' && !list ? 0 : pageIndex(input.page, tab === 'queue' ? s.activeQueue.length : projects.length)
  const snoozedPage = pageIndex(input.snoozedPage, s.snoozedQueue.length)
  const slice = <T>(items: T[], i: number) => items.slice(i * PAGE_SIZE, (i + 1) * PAGE_SIZE)
  const visibleProjects = slice(projects, page)
  const projectCounts = {
    total: s.projects.length,
    needsYou: s.projects.filter(p => p.status === 'needs_you').length,
    running: s.projects.filter(p => p.status === 'running').length,
    planned: s.projects.filter(p => p.plannedItems.length > 0).length,
    stale: s.projects.filter(p => p.isStale).length,
    idle: s.projects.filter(p => p.status === 'idle' || p.status === 'dormant').length
  }
  return { ...s, ...counts(s), tab, page, snoozedPage, projectCount: projects.length, projectCounts,
    activeQueue: tab !== 'queue' ? [] : list ? slice(s.activeQueue, page) : s.activeQueue.slice(0, 2),
    snoozedQueue: tab !== 'queue' ? [] : slice(s.snoozedQueue, snoozedPage),
    projects: tab === 'add' ? visibleProjects.map(p => ({ ...newProject(p.name), primaryChatId: p.primaryChatId, repos: p.repos.slice(0, 1) })) : visibleProjects }
}
