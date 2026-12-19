import type { CanvasProject } from './protocol'
import { rows, str, type Row } from './queue-core.ts'

export const day = 86400000
export type RequestUsage = {
  id: string; session: string; at: number; input: number; output: number; cached: number; tier?: string
}
export type Binding = {
  session: string; task?: string; dispatch?: string; address?: string; fastSetting?: boolean
  from?: number; until?: number; origin?: string
}
export type Limits = { budget?: number; context?: number; growth?: number }
function counters() {
  return { today: 0, rolling: 0, input: 0, cached: 0, recent: 0, previous: 0,
    fast: 0, setting: 0, unknown: 0, long: 0, alerts: [] as string[] }
}
type Stats = ReturnType<typeof counters>
export type Usage = {
  at: number; partial: boolean; mappingLimited?: boolean; total: Stats; unassigned: Stats
  projects: { id: string; stats: Stats; tasks: { id: string; stats: Stats }[] }[]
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

export function summarize(projects: CanvasProject[], bindings: Binding[], requests: RequestUsage[],
  now: number, limits: Limits = {}, partial = false, dispatches?: Map<string, Set<string>>): Usage {
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const total = counters(), unassigned = counters()
  const groups = projects.map(p => ({ id: p.id, stats: counters(),
    tasks: p.tasks.map(t => ({ id: t.id, stats: counters() })) }))
  type Owner = { project: Stats; task: Stats }
  const index = new Map<string, Owner | null>()
  projects.forEach((p, i) => p.tasks.forEach((t, j) => {
    const owner = { project: groups[i].stats, task: groups[i].tasks[j].stats }
    function add(prefix: string, id?: string) {
      if (!id) return
      const key = prefix + id
      index.set(key, index.has(key) && index.get(key) !== owner ? null : owner)
    }
    add('t', t.id)
    add('d', t.dispatchId)
    if (t.source === 'kernel') dispatches?.get(t.id)?.forEach(id => add('d', id))
    t.workers?.forEach(w => add('d', w.dispatchId))
    // Kernel worktree selection can use prompt fragments. Require task or dispatch evidence there.
    if (t.source === 'session' || !t.source) add('a', t.sessionAddress)
  }))
  const links = new Map<string, Binding[]>()
  for (const b of bindings) {
    if (!b.session) continue
    const list = links.get(b.session) ?? []
    // Bound pathological session reuse without choosing an arbitrary owner.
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
    const candidates = new Set<Owner | null>()
    const direct = new Set<Owner | null>()
    const origins = new Set<string>()
    const claims = new Set<string>()
    let missingClaim = false, setting = false
    const matches = links.get(r.session) ?? []
    if (matches.length > 32) partial = true
    for (const b of matches.length > 32 ? [] : matches) {
      if (r.at < (b.from ?? 0) || r.at >= (b.until ?? Infinity)) continue
      if (b.origin) origins.add(b.origin)
      if (b.origin && (b.task || b.dispatch)) {
        claims.add(b.task || b.dispatch!)
        if (!index.has('t' + b.task) && !index.has('d' + b.dispatch)) missingClaim = true
      }
      setting ||= b.fastSetting === true
      for (const key of ['t' + (b.task || ''), 'd' + (b.dispatch || ''), 'a' + (b.address || '')]) {
        if (index.has(key)) {
          const matches = key.startsWith('a') && b.origin ? direct : candidates
          matches.add(index.get(key)!)
        }
      }
    }
    // Exact task/dispatch evidence supersedes the workspace's direct-session mirror.
    const resolved = candidates.size ? candidates : direct
    const reused = origins.size > 1 || (claims.size > 1 && missingClaim)
    const owner = !reused && resolved.size === 1 ? resolved.values().next().value : null
    const tokens = r.input + r.output
    for (const c of owner ? [total, owner.project, owner.task] : [total, unassigned]) {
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
    return c.today || c.rolling
  }
  finish(total)
  finish(unassigned)
  for (const p of groups) p.tasks = p.tasks.filter(t => finish(t.stats))
  return { at: now, partial, total, unassigned, projects: groups.filter(p => finish(p.stats)) }
}
