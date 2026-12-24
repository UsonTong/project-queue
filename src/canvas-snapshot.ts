// @ts-ignore Node built-in
import { Buffer } from 'node:buffer'
import { CANVAS_RECENT_FAILURE_MS } from './canvas-core.ts'
import { reportingFault } from './canvas-health.ts'
import type { CanvasState, CanvasStateChunk, CanvasStateChunkRequest, CanvasTask } from './protocol.ts'
import type { UsageState } from './token-usage.ts'

export const CANVAS_STATE_BYTE_LIMIT = 200_000
const HISTORY_WINDOW_MS = 7 * 24 * 3600_000
const HISTORY_PER_PROJECT = 8
const SNAPSHOT_TTL_MS = 120_000
const MAX_PENDING_SNAPSHOTS = 8
const MAX_FRAME_OBJECTS = 8_000

type Snapshot = CanvasState & UsageState
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

export function canvasJsonBytes(json: string) {
  return Buffer.byteLength(json, 'utf8')
}

function fitsFrame(json: string) {
  if (canvasJsonBytes(json) >= CANVAS_STATE_BYTE_LIMIT) return false
  // Orca also meters the structured-clone representation. Allow for array slots,
  // object keys and numbers even when their JSON representation is shorter.
  let bytes = 0
  let objects = 0
  const entries: { value: Json; depth: number }[] = [{ value: JSON.parse(json) as Json, depth: 0 }]
  for (let entry = entries.pop(); entry; entry = entries.pop()) {
    const { value, depth } = entry
    if (value === null || typeof value === 'boolean') bytes++
    else if (typeof value === 'number') bytes += 8
    else if (typeof value === 'string') bytes += canvasJsonBytes(value)
    else {
      if (++objects >= MAX_FRAME_OBJECTS || depth >= 90) return false
      if (Array.isArray(value)) {
        bytes += 8 + value.length * 4
        for (const item of value) entries.push({ value: item, depth: depth + 1 })
      } else {
        for (const [key, item] of Object.entries(value)) {
          bytes += 4 + canvasJsonBytes(key)
          entries.push({ value: item, depth: depth + 1 })
        }
      }
    }
    if (bytes >= CANVAS_STATE_BYTE_LIMIT) return false
  }
  return true
}

function clip(text: string, limit: number): string
function clip(text: string | undefined, limit: number): string | undefined
function clip(text: string | undefined, limit: number) {
  if (!text || text.length <= limit) return text
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

function compactTask(task: CanvasTask, minimal = false): CanvasTask {
  const { spec, checks, commandStats, review, timeline, events, microActions, decision, workers, reworkGuide, ...rest } = task
  const limit = minimal ? 120 : 320
  const notes = timeline?.length ? timeline : events
  return {
    ...rest,
    title: clip(task.title, 320),
    detail: clip(task.detail, 320),
    backgroundNote: clip(task.backgroundNote, limit),
    subWorkerTitle: clip(task.subWorkerTitle, limit),
    ...(decision && { decision: {
      id: decision.id,
      title: clip(decision.title, limit),
      question: clip(decision.question, limit),
      reason: clip(decision.reason, limit),
      options: minimal ? [] : decision.options.slice(0, 6).map(item => clip(item, limit))
    } }),
    ...(spec && { spec: {
      kind: clip(spec.kind, limit),
      doneMeans: clip(spec.doneMeans, limit),
      ...(!minimal && {
        goal: clip(spec.goal, limit),
        description: clip(spec.description, limit),
        acceptance: spec.acceptance?.slice(0, 4).map(item => clip(item, limit)),
        constraints: spec.constraints?.slice(0, 4).map(item => clip(item, limit))
      })
    } }),
    ...(!minimal && checks && { checks: checks.slice(0, 8).map(check => ({
      ...check, label: clip(check.label, limit), detail: clip(check.detail, limit),
      paths: check.paths?.slice(0, 4).map(path => clip(path, limit))
    })) }),
    ...(commandStats && { commandStats: {
      ...commandStats,
      items: minimal ? [] : commandStats.items.slice(0, 4).map(item => ({ ...item, command: clip(item.command, limit) }))
    } }),
    ...(review && { review: { ...review, summary: clip(review.summary, limit) } }),
    ...(workers && { workers: workers.map(worker => ({ ...worker, title: clip(worker.title, limit) })) }),
    ...(reworkGuide && { reworkGuide: { ...reworkGuide, text: clip(reworkGuide.text, limit) } }),
    ...(microActions && { microActions: microActions.slice(0, minimal ? 1 : 3).map(note => ({ ...note, text: clip(note.text, limit) })) }),
    events: notes.slice(0, minimal ? 1 : 6).map(note => ({ ...note, text: clip(note.text, limit) }))
  }
}

function historyTime(task: CanvasTask) {
  return task.deliveredAtMs ?? task.lastActivityAt ?? task.heartbeat
}

function protectedTaskIds(state: CanvasState) {
  const tasks = new Map(state.projects.flatMap(project => [...project.tasks, ...(project.historyTasks ?? [])])
    .map(task => [task.id, task]))
  const childrenByParent = new Map<string, string[]>()
  for (const task of tasks.values()) {
    if (!task.parentTaskId) continue
    const children = childrenByParent.get(task.parentTaskId) ?? []
    children.push(task.id)
    childrenByParent.set(task.parentTaskId, children)
  }
  const required = [...tasks.values()].filter(task =>
    !!task.decision || reportingFault(task) ||
    (task.tone !== 'done' && task.status !== 'cancelled' && task.status !== 'failed') ||
    (task.tone === 'failed' && task.status !== 'cancelled' &&
      state.syncedAt - (task.lastActivityAt ?? historyTime(task)) <= CANVAS_RECENT_FAILURE_MS))
  const ids = new Set(required.map(task => task.id))
  for (const task of required) {
    for (const id of [task.parentTaskId, ...(childrenByParent.get(task.id) ?? []), ...task.predecessors, ...(task.blockedBy ?? [])]) {
      if (!id || ids.has(id)) continue
      const dependency = tasks.get(id)
      if (!dependency) continue
      ids.add(id)
      required.push(dependency)
    }
  }
  return ids
}

function projectSnapshot(state: Snapshot, required: Set<string>, historyLimit: number, minimal = false): Snapshot {
  let omittedHistory = 0
  const projects = state.projects.map(project => {
    const all = [...project.tasks, ...(project.historyTasks ?? [])]
    const history = all.filter(task => !required.has(task.id))
    const kept = new Set(history.filter(task => historyTime(task) >= state.syncedAt - HISTORY_WINDOW_MS)
      .sort((a, b) => historyTime(b) - historyTime(a) || (a.id < b.id ? -1 : Number(a.id !== b.id)))
      .slice(0, historyLimit).map(task => task.id))
    const retain = (task: CanvasTask) => required.has(task.id) || kept.has(task.id)
    const omitted = (project.omittedHistory ?? 0) + history.length - kept.size
    omittedHistory += omitted
    const summarize = (task: CanvasTask) => compactTask(task, minimal || !required.has(task.id))
    return {
      ...project,
      tasks: project.tasks.filter(retain).map(summarize),
      historyTasks: project.historyTasks?.filter(retain).map(summarize),
      omittedHistory: omitted || undefined
    }
  })
  return { ...state, projects, error: clip(state.error, 320), modelWarnings: state.modelWarnings?.map(warning => clip(warning, 320)),
    omittedHistory: omittedHistory || undefined, compactDetails: minimal || undefined }
}

export function createCanvasSnapshotTransport(clock: () => number) {
  const pending = new Map<number, { json: string; expiresAt: number }>()
  let nextId = 0

  function send(state: Snapshot): Snapshot {
    const required = protectedTaskIds(state)
    for (const [historyLimit, minimal] of [[HISTORY_PER_PROJECT, false], [0, false], [0, true]] as const) {
      const projected = projectSnapshot(state, required, historyLimit, minimal)
      const json = JSON.stringify(projected)
      if (fitsFrame(json)) return projected
      if (minimal) {
        // Required nodes and edges can themselves exceed a frame. Read one immutable snapshot across calls.
        const snapshotId = ++nextId
        const now = clock()
        for (const [id, snapshot] of pending) if (snapshot.expiresAt <= now) pending.delete(id)
        if (pending.size >= MAX_PENDING_SNAPSHOTS) {
          const oldest = pending.keys().next()
          if (!oldest.done) pending.delete(oldest.value)
        }
        pending.set(snapshotId, { json, expiresAt: now + SNAPSHOT_TTL_MS })
        const { connected, syncedAt, totals, omittedHistory, compactDetails } = projected
        return { connected, syncedAt, totals, omittedHistory, compactDetails, projects: [], snapshotId }
      }
    }
    throw new Error('无法生成画布快照')
  }

  function read({ snapshotId, offset }: CanvasStateChunkRequest): CanvasStateChunk {
    const snapshot = pending.get(snapshotId)
    if (!snapshot || snapshot.expiresAt <= clock()) throw new Error('画布快照已过期，请重新同步')
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= snapshot.json.length) throw new Error('画布快照位置无效')
    // Account for JSON escaping of the chunk string and reserve room for the offset and response envelope.
    const textBudget = CANVAS_STATE_BYTE_LIMIT - 128
    let lo = Math.min(offset + Math.floor((textBudget - 2) / 6), snapshot.json.length)
    let hi = Math.min(offset + textBudget, snapshot.json.length)
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (canvasJsonBytes(JSON.stringify(snapshot.json.slice(offset, mid))) <= textBudget) lo = mid
      else hi = mid - 1
    }
    return { text: snapshot.json.slice(offset, lo), ...(lo < snapshot.json.length ? { nextOffset: lo } : {}) }
  }

  return { send, read }
}
