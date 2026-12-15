import { Graph, layout } from '@dagrejs/dagre'
import type { Node } from '@xyflow/react'
import { taskId, connections } from './canvas-edges'
import type { CanvasProject, CanvasTask } from './protocol'

export type GroupNode = Node<{ project: CanvasProject }, 'project'>
export type TaskNode = Node<{ task: CanvasTask }, 'task'>
export type FlowNode = GroupNode | TaskNode
export const width = 348, height = 174, gap = 24
const pad = 16, header = 72
export const stride = width + pad * 2 + gap
export const groupId = (p: CanvasProject) => 'project:' + p.id

// Each project is a Dagre graph. Pack their bounding boxes in the shortest free column.
export function arrange(projects: CanvasProject[], columns: number) {
  const nodes: FlowNode[] = []
  const floor = Array<number>(columns).fill(0)
  for (const project of projects) {
    const graph = new Graph().setGraph({ rankdir: 'TB', ranksep: gap, nodesep: gap }).setDefaultEdgeLabel(() => ({}))
    for (const t of project.tasks) graph.setNode(taskId(t), { width, height })
    for (const edge of connections(project)) graph.setEdge(edge.source, edge.target)
    // Stack different repositories inside one group without drawing a dependency between them.
    project.tasks.forEach((task, i) => {
      const previous = project.tasks[i - 1]
      if (previous && previous.projectId !== task.projectId) graph.setEdge(taskId(previous), taskId(task))
    })
    if (project.tasks.length) layout(graph)
    const bounds = graph.graph()
    const w = (bounds.width || width) + pad * 2
    const h = (bounds.height || 36) + header + pad
    const span = Math.min(columns, Math.ceil(w / stride))
    const heights = floor.slice(0, columns - span + 1).map((_, i) => Math.max(...floor.slice(i, i + span)))
    const y = Math.min(...heights), col = heights.indexOf(y)
    floor.fill(y + h + gap, col, col + span)
    const id = groupId(project)
    nodes.push({ id, type: 'project', position: { x: col * stride, y }, width: w, height: h,
      data: { project }, draggable: false, selectable: false, focusable: false })
    for (const task of project.tasks) {
      const point = graph.node(taskId(task))
      nodes.push({ id: taskId(task), type: 'task', parentId: id, width, height, data: { task },
        ariaLabel: task.title, position: { x: pad + point.x - width / 2, y: header + point.y - height / 2 } })
    }
  }
  return nodes
}
