import type { Edge } from '@xyflow/react'
import type { CanvasProject, CanvasTask } from './protocol'

export const QUEUE_COLLAPSE_LIMIT = 3

export const taskId = (t: CanvasTask) => 'task:' + t.id
export const deliveredId = (p: CanvasProject) => 'delivered:' + p.id
export const overflowId = (p: CanvasProject) => 'overflow:' + p.id

export type LaneBuckets = {
  done: CanvasTask[]
  failed: CanvasTask[]
  focus: CanvasTask[]
  backlog: CanvasTask[]
  visibleBacklog: CanvasTask[]
  hiddenCount: number
  hasOverflow: boolean
}

export function isFocusTask(task: CanvasTask): boolean {
  return task.tone === 'running'
    || task.tone === 'decision'
    || task.backgroundHandled === true
    || (task.tone === 'paused' && Boolean(task.decision))
}

export function partitionProject(project: CanvasProject, expanded = false): LaneBuckets {
  const done: CanvasTask[] = []
  const failed: CanvasTask[] = []
  const focus: CanvasTask[] = []
  const backlog: CanvasTask[] = []
  for (const task of project.tasks) {
    if (task.tone === 'done') done.push(task)
    else if (task.tone === 'failed') failed.push(task)
    else if (isFocusTask(task)) focus.push(task)
    else backlog.push(task)
  }
  // Display newest delivery on top inside the compact summary card.
  done.reverse()
  const hasOverflow = backlog.length > QUEUE_COLLAPSE_LIMIT
  const visibleBacklog = hasOverflow && !expanded ? backlog.slice(0, QUEUE_COLLAPSE_LIMIT) : backlog
  const hiddenCount = hasOverflow && !expanded ? backlog.length - QUEUE_COLLAPSE_LIMIT : 0
  return { done, failed, focus, backlog, visibleBacklog, hiddenCount, hasOverflow }
}

// Preserve raw task-level dependency graph for unit tests and DAG queries.
export function connections(project: CanvasProject) {
  const edges: Edge[] = []
  const tasks = new Map(project.tasks.map(t => [t.id, t]))
  const previous = new Map<string, CanvasTask>()
  for (const task of project.tasks) {
    const last = previous.get(task.projectId)
    const from = task.predecessors.length ? task.predecessors : last ? [last.id] : []
    for (const id of new Set(from)) {
      const source = tasks.get(id)
      if (!source || id === task.id || source.projectId !== task.projectId) continue
      const delivered = source.tone === 'done'
      const animated = !delivered && (source.tone === 'running' || task.tone === 'running')
      edges.push({ id: JSON.stringify([source.id, task.id]), source: taskId(source), target: taskId(task),
        animated, zIndex: 2, style: { strokeWidth: 2, stroke: delivered ? 'var(--green)' : animated ? 'var(--blue)' : 'var(--sub)' } })
    }
    previous.set(task.projectId, task)
  }
  return edges
}

// Horizontal swimlane flow edges: Delivered -> Focus -> Queued (strictly within matching projectId).
export function swimlaneConnections(project: CanvasProject, expanded = false): Edge[] {
  const { done, focus, visibleBacklog } = partitionProject(project, expanded)
  const edges: Edge[] = []
  const seen = new Set<string>()
  const add = (source: string, target: string, tone: 'done' | 'running' | 'queued') => {
    const key = source + '->' + target
    if (source === target || seen.has(key)) return
    seen.add(key)
    const animated = tone === 'running'
    edges.push({
      id: key,
      source,
      target,
      type: 'smoothstep',
      animated,
      zIndex: 2,
      style: {
        strokeWidth: animated ? 2 : 1.75,
        stroke: tone === 'done' ? 'var(--green)' : animated ? 'var(--blue)' : 'var(--sub)'
      }
    })
  }

  const doneRepos = new Set(done.map(t => t.projectId))
  const visibleIds = new Set([...focus.map(t => t.id), ...visibleBacklog.map(t => t.id)])

  // 1. Delivered summary -> first focus card of each matching repo (or first backlog card if no focus).
  if (done.length > 0) {
    const source = deliveredId(project)
    const linkedFocusRepos = new Set<string>()
    for (const task of focus) {
      if (doneRepos.has(task.projectId) && !linkedFocusRepos.has(task.projectId)) {
        add(source, taskId(task), 'done')
        linkedFocusRepos.add(task.projectId)
      }
    }
    const linkedBacklogRepos = new Set<string>()
    for (const task of visibleBacklog) {
      if (doneRepos.has(task.projectId) && !linkedFocusRepos.has(task.projectId) && !linkedBacklogRepos.has(task.projectId)) {
        add(source, taskId(task), 'done')
        linkedBacklogRepos.add(task.projectId)
      }
    }
  }

  // 2. Focus -> first visible backlog card of the same repo (animated flow).
  const lastFocusByRepo = new Map<string, CanvasTask>()
  for (const task of focus) lastFocusByRepo.set(task.projectId, task)

  const linkedBacklogByRepo = new Set<string>()
  for (const task of visibleBacklog) {
    const explicit = task.predecessors.filter(id => visibleIds.has(id) && id !== task.id)
    if (explicit.length) {
      for (const predId of explicit) {
        const pred = focus.find(t => t.id === predId) ?? visibleBacklog.find(t => t.id === predId)
        if (pred && pred.projectId === task.projectId) {
          add(taskId(pred), taskId(task), pred.tone === 'running' ? 'running' : 'queued')
        }
      }
      linkedBacklogByRepo.add(task.projectId)
      continue
    }
    const active = lastFocusByRepo.get(task.projectId)
    if (active && !linkedBacklogByRepo.has(task.projectId)) {
      add(taskId(active), taskId(task), active.tone === 'running' ? 'running' : 'queued')
      linkedBacklogByRepo.add(task.projectId)
    }
  }

  return edges
}
