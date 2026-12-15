import type { Node, Viewport } from '@xyflow/react'
import { deliveredId, overflowId, partitionProject, taskId } from './canvas-edges'
import type { CanvasProject, CanvasTask } from './protocol'

export type TaskTier = 'focus' | 'compact'

export type GroupNode = Node<{ project: CanvasProject; headerWidth: number }, 'project'>
export type DeliveredNode = Node<{ project: CanvasProject; tasks: CanvasTask[] }, 'delivered'>
export type TaskNode = Node<{ task: CanvasTask; tier: TaskTier; queueIndex?: number; showRepo?: boolean }, 'task'>
export type OverflowNode = Node<{ projectId: string; hiddenCount: number; expanded: boolean }, 'overflow'>
export type FlowNode = GroupNode | DeliveredNode | TaskNode | OverflowNode

export const LANE_HEADER_W = 184
export const LANE_PAD_X = 14
export const LANE_PAD_Y = 12
export const LANE_GAP = 12
export const ZONE_GAP = 32
export const CARD_GAP_X = 10
export const CARD_GAP_Y = 12

export const FOCUS_W = 356
export const FOCUS_H = 204
export const COMPACT_W = 246
export const COMPACT_H = 96 // 2 rows: 96 + 12 + 96 = 204 === FOCUS_H
export const DELIVERED_W = 238
export const DELIVERED_SOLO_W = 356
export const DELIVERED_H_1 = 96
export const DELIVERED_H_2 = 148
export const EMPTY_LANE_W = 420
export const EMPTY_LANE_H = 108

export const groupId = (p: CanvasProject) => 'project:' + p.id

// Horizontal project swimlanes stacked vertically:
// [Left: Project Header] | [Delivered Summary] -> [Active Focus Cards] -> [Compact Backlog 2-row Grid + Overflow]
export function arrange(projects: CanvasProject[], expanded: ReadonlySet<string> = new Set()): FlowNode[] {
  const nodes: FlowNode[] = []
  let laneY = 0

  for (const project of projects) {
    const isExpanded = expanded.has(project.id)
    const { done, failed, focus, visibleBacklog, hiddenCount, hasOverflow } = partitionProject(project, isExpanded)
    const showRepo = project.members.length > 1
    const hasLeft = done.length > 0 || failed.length > 0
    const hasFocus = focus.length > 0
    const rightItems = visibleBacklog.length + (hasOverflow ? 1 : 0)
    const hasRight = rightItems > 0

    // Measure each horizontal zone so shorter zones vertically center cleanly.
    const soloDelivered = done.length > 0 && !failed.length && !hasFocus && !hasRight
    const deliveredW = soloDelivered ? DELIVERED_SOLO_W : DELIVERED_W
    const deliveredH = done.length === 1 ? DELIVERED_H_1 : DELIVERED_H_2
    const failedCols = failed.length > 0 ? Math.ceil(failed.length / 2) : 0
    const failedH = failed.length >= 2 ? COMPACT_H * 2 + CARD_GAP_Y : failed.length === 1 ? COMPACT_H : 0
    const leftH = Math.max(done.length > 0 ? deliveredH : 0, failedH)

    const focusH = hasFocus ? FOCUS_H : 0
    const rightRows = Math.min(2, rightItems)
    const rightCols = rightItems > 0 ? Math.ceil(rightItems / 2) : 0
    const rightH = rightRows === 2 ? COMPACT_H * 2 + CARD_GAP_Y : rightRows === 1 ? COMPACT_H : 0

    const hasContent = hasLeft || hasFocus || hasRight
    const minContentH = project.kernelProjectId ? 132 : 96
    const contentH = hasContent ? Math.max(leftH, focusH, rightH, minContentH) : Math.max(EMPTY_LANE_H - LANE_PAD_Y * 2, minContentH)
    const laneH = contentH + LANE_PAD_Y * 2

    const parent = groupId(project)
    const children: FlowNode[] = []
    let cursorX = LANE_HEADER_W + LANE_PAD_X
    let zones = 0
    const advanceZone = () => {
      if (zones > 0) cursorX += ZONE_GAP
      zones++
    }

    // Zone 1: Left closed / delivered summary
    if (hasLeft) {
      advanceZone()
      if (done.length > 0) {
        const y = LANE_PAD_Y + Math.round((contentH - deliveredH) / 2)
        children.push({
          id: deliveredId(project),
          type: 'delivered',
          parentId: parent,
          width: deliveredW,
          height: deliveredH,
          position: { x: cursorX, y },
          data: { project, tasks: done },
          draggable: false,
          selectable: false,
          ariaLabel: `${project.name} 已交付汇总`
        })
        cursorX += deliveredW
      }
      if (failed.length > 0) {
        if (done.length > 0) cursorX += CARD_GAP_X
        const startY = LANE_PAD_Y + Math.round((contentH - failedH) / 2)
        failed.forEach((task, index) => {
          const col = Math.floor(index / 2)
          const row = index % 2
          children.push({
            id: taskId(task),
            type: 'task',
            parentId: parent,
            width: COMPACT_W,
            height: COMPACT_H,
            position: { x: cursorX + col * (COMPACT_W + CARD_GAP_X), y: startY + row * (COMPACT_H + CARD_GAP_Y) },
            data: { task, tier: 'compact', showRepo },
            draggable: false,
            selectable: false,
            ariaLabel: task.title
          })
        })
        cursorX += failedCols * COMPACT_W + Math.max(0, failedCols - 1) * CARD_GAP_X
      }
    }

    // Zone 2: Center A-tier focus cards (running / verifying / reviewing / decision / background)
    if (hasFocus) {
      advanceZone()
      const y = LANE_PAD_Y + Math.round((contentH - FOCUS_H) / 2)
      focus.forEach((task, index) => {
        children.push({
          id: taskId(task),
          type: 'task',
          parentId: parent,
          width: FOCUS_W,
          height: FOCUS_H,
          position: { x: cursorX + index * (FOCUS_W + CARD_GAP_X), y },
          data: { task, tier: 'focus', showRepo },
          draggable: false,
          selectable: false,
          ariaLabel: task.title
        })
      })
      cursorX += focus.length * FOCUS_W + Math.max(0, focus.length - 1) * CARD_GAP_X
    }

    // Zone 3: Right B-tier compact backlog (2-row columns + overflow toggle pill when > 3)
    if (hasRight) {
      advanceZone()
      const startY = LANE_PAD_Y + Math.round((contentH - rightH) / 2)
      visibleBacklog.forEach((task, index) => {
        const col = Math.floor(index / 2)
        const row = index % 2
        children.push({
          id: taskId(task),
          type: 'task',
          parentId: parent,
          width: COMPACT_W,
          height: COMPACT_H,
          position: { x: cursorX + col * (COMPACT_W + CARD_GAP_X), y: startY + row * (COMPACT_H + CARD_GAP_Y) },
          data: { task, tier: 'compact', queueIndex: task.tone === 'queued' ? index + 1 : undefined, showRepo },
          draggable: false,
          selectable: false,
          ariaLabel: task.title
        })
      })
      if (hasOverflow) {
        const slot = visibleBacklog.length
        const col = Math.floor(slot / 2)
        const row = slot % 2
        children.push({
          id: overflowId(project),
          type: 'overflow',
          parentId: parent,
          width: COMPACT_W,
          height: COMPACT_H,
          position: { x: cursorX + col * (COMPACT_W + CARD_GAP_X), y: startY + row * (COMPACT_H + CARD_GAP_Y) },
          data: { projectId: project.id, hiddenCount, expanded: isExpanded },
          draggable: false,
          selectable: false,
          ariaLabel: isExpanded ? '收起多余排队' : `展开其余 ${hiddenCount} 条排队`
        })
      }
      cursorX += rightCols * COMPACT_W + Math.max(0, rightCols - 1) * CARD_GAP_X
    }

    const laneW = hasContent ? cursorX + LANE_PAD_X : EMPTY_LANE_W
    nodes.push({
      id: parent,
      type: 'project',
      position: { x: 0, y: laneY },
      width: laneW,
      height: laneH,
      data: { project, headerWidth: LANE_HEADER_W },
      draggable: false,
      selectable: false,
      focusable: false
    })
    nodes.push(...children)
    laneY += laneH + LANE_GAP
  }

  return nodes
}

export type SafeMargins = { top?: number; right?: number; bottom?: number; left?: number; maxZoom?: number }

// Compute a deterministic initial/aligned viewport that leaves clear breathing room
// and guarantees zero overlap with bottom-right controls and MiniMap.
export function computeSafeViewport(
  nodes: FlowNode[],
  viewportWidth: number,
  viewportHeight: number,
  margins: SafeMargins = {}
): Viewport {
  const lanes = nodes.filter(n => n.type === 'project')
  if (!lanes.length || viewportWidth <= 0 || viewportHeight <= 0) return { x: 20, y: 18, zoom: 1 }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const lane of lanes) {
    minX = Math.min(minX, lane.position.x)
    minY = Math.min(minY, lane.position.y)
    maxX = Math.max(maxX, lane.position.x + (lane.width ?? 0))
    maxY = Math.max(maxY, lane.position.y + (lane.height ?? 0))
  }
  const contentW = Math.max(1, maxX - minX)
  const contentH = Math.max(1, maxY - minY)
  const top = margins.top ?? 16
  const left = margins.left ?? 20
  const right = margins.right ?? 20
  const bottom = margins.bottom ?? 86
  const maxZoom = margins.maxZoom ?? 1
  const availW = Math.max(120, viewportWidth - left - right)
  const availH = Math.max(120, viewportHeight - top - bottom)
  const zoom = Math.max(0.2, Math.min(maxZoom, availW / contentW, availH / contentH))
  const x = left + Math.max(0, (availW - contentW * zoom) / 2) - minX * zoom
  const y = top + Math.max(0, Math.min(18, (availH - contentH * zoom) / 2)) - minY * zoom
  return { x: Math.round(x), y: Math.round(y), zoom: Number(zoom.toFixed(4)) }
}
