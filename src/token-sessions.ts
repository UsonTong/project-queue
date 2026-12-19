import { isBotHomeWorktree, isManagerBotWorktree } from './canvas-core.ts'
import { object, rows, str, type Row } from './queue-core.ts'
import type { Binding } from './token-usage.ts'

export type SessionSource = { file: string; workers: () => Promise<Row[]>; repos?: () => Promise<Row[]> }
type Meta = { id: string; session: string; workspace: string; fast: number }
type Target = Pick<Binding, 'address' | 'dispatch' | 'task' | 'from' | 'until' | 'reused'> & { workspace: string }

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
const gitId = new RegExp('^(' + uuid + ')::.+$', 'i')
const folderId = new RegExp('^folder:' + uuid + '$', 'i')
const time = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

export function sessionTargets(trees: Row[], workers: Row[]) {
  const targets = new Map<string, Target[]>()
  function add(id: string, target: Target) {
    if (!id || !target.workspace) return
    const entries = targets.get(id) ?? []
    entries.push(target)
    targets.set(id, entries)
  }
  for (const tree of trees) {
    const hidden = isBotHomeWorktree(tree) || isManagerBotWorktree(tree)
    for (const agent of rows(tree.agents)) {
      const id = str(agent.orcaSessionId)
      add(id, { workspace: str(tree.worktreeId), address: hidden ? undefined : str(agent.address) || 'orca_session_id:' + id })
    }
  }
  for (const worker of workers) {
    const resource = object(worker.resource)
    const endpoint = str(resource.endpointIncarnation)
    if (!endpoint.startsWith('structured:')) continue
    const prior = Array.isArray(resource.priorOwnerDispatchIds) ? resource.priorOwnerDispatchIds : []
    add(endpoint.slice('structured:'.length), { workspace: str(resource.worktreeId),
      task: str(worker.taskId), dispatch: str(worker.dispatchId), reused: prior.length > 0,
      from: time(worker.dispatchedAt), until: time(worker.completedAt) })
  }
  return targets
}

export async function sessionBindings(file: string, trees: Row[], workers: Row[], threads?: string[], repos: Row[] = []): Promise<Binding[]> {
  const targets = sessionTargets(trees, workers)
  const wanted = [...new Set(threads ?? targets.keys())].filter(Boolean)
  if (!wanted.length) return []
  const directory = new Map<string, number | null>()
  repos.forEach((r, i) => {
    const id = str(r.id).toLowerCase()
    directory.set(id, directory.has(id) ? null : i)
  })
  // @ts-ignore Node built-in
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    // Bound work before SQLite expands the unindexed provider chains.
    db.exec('BEGIN')
    if (wanted.length > 4096 || db.prepare('SELECT 1 FROM agent_session_records LIMIT 1 OFFSET 4096').get()
      || db.prepare('SELECT sum(length(CAST(record_json AS BLOB))) AS bytes FROM agent_session_records').get().bytes > 16777216)
      throw Error('会话映射超限')
    const metadata: Meta[] = db.prepare(`
      SELECT DISTINCT r.session_id AS id, h.value->>'$.handle.threadId' AS session,
        r.record_json->>'$.location.workspaceId' AS workspace,
        (r.record_json->>'$.options.serviceTier') IN ('priority','fast') AS fast
      FROM agent_session_records r, json_each(r.record_json,'$.providerHandleChain') h
      WHERE json_valid(r.record_json) AND h.type='object'
        AND h.value->>'$.handle.provider'='codex'
        AND json_type(h.value,'$.handle.threadId')='text'
        AND ${threads ? "h.value->>'$.handle.threadId'" : 'r.session_id'} IN (SELECT value FROM json_each(?))
      LIMIT 4097
    `).all(JSON.stringify(wanted))
    if (metadata.length > 4096) throw Error('会话映射超限')
    const bindings: Binding[] = []
    const seen = new Set<string>()
    for (const m of metadata) {
      if (!m.session) continue
      const workspace = str(m.workspace)
      const repo = gitId.exec(workspace)?.[1]?.toLowerCase()
      const slot = repo ? directory.get(repo) : undefined
      const project = typeof slot === 'number' && repos[slot].kind === 'git' ? slot : undefined
      const scoped = folderId.test(workspace) || (repo && slot !== null)
      const base = { session: m.session, fastSetting: m.fast === 1, origin: m.id,
        workspace: scoped ? workspace : undefined, project }
      const before = bindings.length
      for (const target of targets.get(m.id) ?? []) {
        if (workspace && target.workspace !== workspace) continue
        const key = JSON.stringify([m.session, m.id, target])
        if (seen.has(key)) continue
        seen.add(key)
        bindings.push({ ...base, address: target.address, dispatch: target.dispatch, task: target.task,
          from: target.from, until: target.until, reused: target.reused, official: !!target.task })
      }
      if (threads && before === bindings.length && scoped) bindings.push(base)
    }
    return bindings
  } finally { db.close() }
}
