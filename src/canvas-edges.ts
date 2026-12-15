import type { Edge } from '@xyflow/react'
import type { CanvasProject, CanvasTask } from './protocol'

export const taskId = (t: CanvasTask) => 'task:' + t.id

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
