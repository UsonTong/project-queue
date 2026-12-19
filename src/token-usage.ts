import type { CanvasProject } from './protocol'
import { rows, str, type Row } from './queue-core.ts'

export const day = 86400000
export type RequestUsage = {
  id: string; session: string; at: number; input: number; output: number; cached: number; tier?: string
}
export type Binding = {
  session: string; task?: string; dispatch?: string; address?: string; fastSetting?: boolean
  from?: number; until?: number; origin?: string; workspace?: string; project?: number
  official?: boolean; reused?: boolean
}
export type Limits = { budget?: number; context?: number; growth?: number }
function counters() {
  return { today: 0, rolling: 0, input: 0, cached: 0, recent: 0, previous: 0,
    fast: 0, setting: 0, unknown: 0, long: 0, alerts: [] as string[] }
}
type Stats = ReturnType<typeof counters>
type Group = { id: string; label?: string; stats: Stats; tasks: { id: string; label?: string; stats: Stats }[] }
export type Usage = {
  at: number; partial: boolean; mappingLimited?: boolean; total: Stats; unassigned: Stats
  matched: Stats; projectOnly: Stats; workspaceOnly: Stats; projects: Group[]
}
export type UsageState = { usage?: Usage }

export function agentBindings(trees: Row[]): Binding[] {
  return trees.flatMap(tree => rows(tree.agents).filter(a => !a.agentType || a.agentType === 'codex').map(agent => ({
    session: str(agent.codexThreadId) || str(agent.providerSessionId) || str(agent.codexSessionId),
    address: str(agent.address) || (agent.orcaSessionId ? 'orca_session_id:' + str(agent.orcaSessionId) : ''),
    dispatch: str(agent.dispatchId), task: str(agent.taskId),
    fastSetting: agent.fastMode === true
  })).filter(b => b.session))
}

type Owner = { id: string; lane?: number }
function taskIndex(projects: CanvasProject[], dispatches?: Map<string, Set<string>>) {
  const index = new Map<string, Owner | null>()
  function add(key: string, owner: Owner) {
    const existing = index.get(key)
    index.set(key, existing === undefined || existing?.id === owner.id && existing.lane === owner.lane ? owner : null)
  }
  projects.forEach((p, lane) => p.tasks.forEach(t => {
    const owner = { id: t.id, lane }
    add('t' + t.id, owner)
    if (t.dispatchId) add('d' + t.dispatchId, owner)
    t.workers?.forEach(w => { if (w.dispatchId) add('d' + w.dispatchId, owner) })
    if (t.sessionAddress && (t.source === 'session' || !t.source)) add('a' + t.sessionAddress, owner)
  }))
  dispatches?.forEach((ids, id) => {
    const owner = index.get('t' + id)
    if (owner === null) return
    const task = owner ?? { id }
    ids.forEach(dispatch => add('d' + dispatch, task))
  })
  return index
}

function resolve(list: Binding[], at: number, index: Map<string, Owner | null>) {
  const tasks = new Map<string, Owner>()
  const direct = new Set<Owner | null>()
  const origins = new Set<string>(), locations = new Set<string>()
  let ambiguous = false, blocked = false, setting = false, project: number | undefined
  for (const b of list) {
    if (b.workspace) {
      locations.add(b.workspace)
      project = b.project
    }
    if (b.origin) origins.add(b.origin)
    setting ||= b.fastSetting === true
    if (at < (b.from ?? 0) || at >= (b.until ?? Infinity)) {
      if (b.official) blocked = true
      continue
    }
    if (b.reused && !(b.from && b.until)) ambiguous = true
    const byTask = b.task ? index.get('t' + b.task) : undefined
    const byDispatch = b.dispatch ? index.get('d' + b.dispatch) : undefined
    if (byTask === null || byDispatch === null) ambiguous = true
    for (const owner of [byTask, byDispatch]) if (owner) tasks.set(owner.id, owner)
    if (!byTask && !byDispatch && b.task && b.official) tasks.set(b.task, { id: b.task })
    if (b.address && index.has('a' + b.address)) direct.add(index.get('a' + b.address)!)
  }
  // Only explicit half-open intervals separate reused sessions. Never infer time from activity.
  const conflict = origins.size > 1 || locations.size > 1
  const selected = tasks.size === 1 ? tasks.values().next().value :
    !tasks.size && !blocked && direct.size === 1 ? direct.values().next().value : undefined
  return { owner: conflict || ambiguous ? undefined : selected, setting: setting && !conflict,
    project: conflict ? undefined : project, workspace: !conflict && locations.size === 1 }
}

export function summarize(projects: CanvasProject[], bindings: Binding[], requests: RequestUsage[],
  now: number, limits: Limits = {}, partial = false, dispatches?: Map<string, Set<string>>, repos: Row[] = []): Usage {
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const total = counters(), unassigned = counters(), matched = counters(), projectOnly = counters(), workspaceOnly = counters()
  const groups = new Map<string, Group>()
  const taskStats = new Map<string, Stats>()
  const index = taskIndex(projects, dispatches)
  const links = new Map<string, Binding[]>()
  const cache = new Map<string, ReturnType<typeof resolve>>()
  for (const b of bindings) {
    if (!b.session) continue
    const list = links.get(b.session) ?? []
    if (list.length <= 32) list.push(b)
    links.set(b.session, list)
  }
  const seen = new Set<string>()
  const positive = (n: number | undefined, fallback: number) =>
    typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : fallback
  const threshold = positive(limits.context, 100000)
  for (const r of requests) {
    if (!r.id || seen.has(r.id) || r.at > now || r.at < Math.min(midnight, now - day)) continue
    if (![r.at, r.input, r.output, r.cached].every(n => Number.isSafeInteger(n) && n >= 0)
      || r.cached > r.input) { partial = true; continue }
    seen.add(r.id)
    let hit = cache.get(r.session)
    if (!hit) {
      const list = links.get(r.session) ?? []
      if (list.length > 32) partial = true
      hit = resolve(list.length > 32 ? [] : list, r.at, index)
      if (!list.some(b => b.from != null || b.until != null)) cache.set(r.session, hit)
    }
    const { owner, project, workspace, setting } = hit
    const buckets = [total, owner ? matched : project != null ? projectOnly : workspace ? workspaceOnly : unassigned]
    if (owner || project != null) {
      const key = project != null ? 'repo' + project : owner?.lane != null ? 'lane' + owner.lane : 'other'
      let group = groups.get(key)
      if (!group) {
        const name = project != null ? str(repos[project]?.displayName) : ''
        const safe = /^[\p{L}\p{N} ._-]{1,36}$/u.test(name) && !/[A-Za-z0-9_-]{28,}/.test(name)
        const label = project != null ? safe ? name : '项目 ' + (project + 1) :
          owner?.lane != null ? '画布项目 ' + (owner.lane + 1) : '派发任务 · 项目待确认'
        group = { id: key, label, stats: counters(), tasks: [] }
        groups.set(key, group)
      }
      buckets.push(group.stats)
      if (owner) {
        const taskKey = key + '/' + owner.id
        let stats = taskStats.get(taskKey)
        if (!stats) {
          stats = counters()
          taskStats.set(taskKey, stats)
          const number = group.tasks.length + 1
          const label = (owner.lane == null ? '派发任务 ' : '画布任务 ') + number
          group.tasks.push({ id: owner.lane == null ? 'hidden' + number : owner.id, label, stats })
        }
        buckets.push(stats)
      }
    }
    const tokens = r.input + r.output
    for (const c of buckets) {
      if (r.at >= midnight) c.today += tokens
      if (r.at < now - day) continue
      c.rolling += tokens
      c.input += r.input
      c.cached += r.cached
      if (r.at > now - 3600000) c.recent += tokens
      else if (r.at > now - 7200000) c.previous += tokens
      if (r.tier?.split(',').some(t => t === 'fast' || t === 'priority')) c.fast++
      else if (setting) c.setting++
      else c.unknown++
      if (r.input >= threshold || r.tier?.includes('long_context')) c.long++
    }
  }
  function finish(c: Stats) {
    if (c.today >= positive(limits.budget, Infinity)) c.alerts.push('达今日软预算')
    if (c.recent >= positive(limits.growth, 50000) && c.recent >= c.previous * 2) c.alerts.push('近一小时激增')
    if (c.long) c.alerts.push('长上下文 ×' + c.long)
  }
  for (const c of [total, matched, projectOnly, workspaceOnly, unassigned]) finish(c)
  for (const p of groups.values()) {
    finish(p.stats)
    for (const t of p.tasks) finish(t.stats)
  }
  return { at: now, partial, total, matched, projectOnly, workspaceOnly, unassigned,
    projects: [...groups.values()].sort((a, b) => b.stats.today - a.stats.today || b.stats.rolling - a.stats.rolling) }
}
