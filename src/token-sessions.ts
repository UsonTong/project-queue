import { isBotHomeWorktree, isManagerBotWorktree } from './canvas-core.ts'
import { object, rows, str, type Row } from './queue-core.ts'
import type { Binding } from './token-usage.ts'

export type SessionSource = { file: string; workers: () => Promise<Row[]> }
type Meta = { id: string; session: string; workspace: string; fast: number }
type Target = { workspace: string; address?: string; dispatch?: string; task?: string }

// Only structured local endpoints identify a session. Terminal handles and workspace names do not.
export function sessionTargets(trees: Row[], workers: Row[]) {
  const targets = new Map<string, Target[]>()
  const workspaces = new Set<string>()
  function add(id: string, target: Target) {
    if (!id || !target.workspace) return
    const entries = targets.get(id) ?? []
    entries.push(target)
    targets.set(id, entries)
  }
  for (const tree of trees) {
    // Hidden workspaces may have exact kernel dispatch evidence, but never a direct card.
    const hidden = isBotHomeWorktree(tree) || isManagerBotWorktree(tree)
    const workspace = str(tree.worktreeId)
    if (!workspace) continue
    workspaces.add(workspace)
    for (const agent of rows(tree.agents)) {
      const id = str(agent.orcaSessionId)
      add(id, { workspace, address: hidden ? undefined : str(agent.address) || 'orca_session_id:' + id })
    }
  }
  for (const worker of workers) {
    const resource = object(worker.resource)
    const workspace = str(resource.worktreeId)
    const endpoint = str(resource.endpointIncarnation)
    if (!endpoint.startsWith('structured:') || !workspaces.has(workspace)) continue
    add(endpoint.slice('structured:'.length), { workspace, task: str(worker.taskId), dispatch: str(worker.dispatchId) })
  }
  return targets
}

export async function sessionBindings(file: string, trees: Row[], workers: Row[]): Promise<Binding[]> {
  const targets = sessionTargets(trees, workers)
  if (!targets.size) return []
  // @ts-ignore Node built-in
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    // Project only provider metadata in SQLite. No record JSON crosses the database boundary.
    const metadata: Meta[] = db.prepare(`
      SELECT DISTINCT r.session_id AS id, h.value->>'$.handle.threadId' AS session,
        r.record_json->>'$.location.workspaceId' AS workspace,
        (r.record_json->>'$.options.serviceTier') IN ('priority','fast') AS fast
      FROM agent_session_records r, json_each(r.record_json,'$.providerHandleChain') h
      WHERE r.session_id IN (SELECT value FROM json_each(?))
        AND json_valid(r.record_json) AND h.type='object'
        AND h.value->>'$.handle.provider'='codex'
        AND json_type(h.value,'$.handle.threadId')='text'
      LIMIT 4097
    `).all(JSON.stringify([...targets.keys()].slice(0, 512)))
    if (metadata.length > 4096 || targets.size > 512) throw Error('会话映射超限')
    const bindings: Binding[] = []
    const seen = new Set<string>()
    for (const m of metadata) {
      if (!m.session) continue
      for (const target of targets.get(m.id) ?? []) {
        if (m.workspace && target.workspace !== m.workspace) continue
        const key = JSON.stringify([m.session, m.id, target.address, target.dispatch, target.task])
        if (seen.has(key)) continue
        seen.add(key)
        bindings.push({ session: m.session, address: target.address, dispatch: target.dispatch,
          task: target.task, fastSetting: m.fast === 1, origin: m.id })
      }
    }
    return bindings
  } finally { db.close() }
}
