import type { Node, Viewport } from '@xyflow/react'
import { deliveredId, overflowId, partitionProject, taskId } from './canvas-edges'
import type { CanvasProject, CanvasTask } from './protocol'

export type TaskTier = 'focus' | 'compact'

export type GroupNode = Node<{ project: CanvasProject; headerWidth: number }, 'project'>
export type DeliveredNode = Node<{ project: CanvasProject; tasks: CanvasTask[] }, 'delivered'>
export type TaskNode = Node<{ task: CanvasTask; tier: TaskTier; fullHeight?: boolean; queueIndex?: number; showRepo?: boolean }, 'task'>
export type OverflowNode = Node<{ projectId: string; hiddenCount: number; expanded: boolean; fullHeight?: boolean }, 'overflow'>
export type FlowNode = GroupNode | DeliveredNode | TaskNode | OverflowNode

export const LANE_HEADER_W = 184
export const LANE_PAD_X = 14
export const LANE_PAD_Y = 12
export const LANE_GAP = 12
export const ZONE_GAP = 32
export const CARD_GAP_X = 12
export const CARD_GAP_Y = 12

// Strict uniform grid: every card column is 300px wide and 168px tall.
// Stacked 2-row compact columns split 168px exactly: 78 + 12 + 78 = 168.
export const CARD_W = 300
export const CARD_H = 168
export const FOCUS_W = CARD_W
export const FOCUS_H = CARD_H
export const COMPACT_W = CARD_W
export const COMPACT_H = 78
export const DELIVERED_W = CARD_W
export const DELIVERED_SOLO_W = CARD_W
export const DELIVERED_H_1 = CARD_H
export const DELIVERED_H_2 = CARD_H
export const EMPTY_LANE_W = LANE_HEADER_W + LANE_PAD_X * 2 + CARD_W
export const EMPTY_LANE_H = CARD_H + LANE_PAD_Y * 2

export const groupId = (p: CanvasProject) => 'project:' + p.id

// Horizontal project swimlanes stacked vertically on a strict 300x168 uniform grid:
// [Left: Project Header] | [Failed -> Delivered Summary] -> [Active Focus Cards] -> [Backlog Columns + Overflow]
export function arrange(projects: CanvasProject[], expanded: ReadonlySet<string> = new Set()): FlowNode[] {
  const nodes: FlowNode[] = []
  let laneY = 0

  for (const project of projects) {
    const isExpanded = expanded.has(project.id)
    const { done, failed, focus, visibleBacklog, hiddenCount, hasOverflow } = partitionProject(project, isExpanded)
    const showRepo = project.members.length > 1
    const hasLeft = done.length > 0 || failed.length > 0
    const hasFocus = focus.length > 0
    const rightEntries: ({ kind: 'task'; task: CanvasTask; index: number } | { kind: 'overflow' })[] = [
      ...visibleBacklog.map((task, index) => ({ kind: 'task' as const, task, index })),
      ...(hasOverflow ? [{ kind: 'overflow' as const }] : [])
    ]
    const hasRight = rightEntries.length > 0
    const hasContent = hasLeft || hasFocus || hasRight

    // Every swimlane shares the exact same 168px slot height so all rows align flush top-to-bottom.
    const contentH = CARD_H
    const laneH = contentH + LANE_PAD_Y * 2

    const parent = groupId(project)
    const children: FlowNode[] = []
    let cursorX = LANE_HEADER_W + LANE_PAD_X
    let zones = 0
    const advanceZone = () => {
      if (zones > 0) cursorX += ZONE_GAP
      zones++
    }

    // Helper: lay out a sequence of items into 300px columns of 168px total height.
    // Pairs stack 78 + 12 + 78 = 168; a solo/orphan item fills the full 300x168 slot.
    const placeColumnar = <T,>(
      items: T[],
      buildNode: (item: T, x: number, y: number, height: number, fullHeight: boolean) => FlowNode
    ) => {
      const cols = Math.ceil(items.length / 2)
      for (let col = 0; col < cols; col++) {
        const first = items[col * 2]
        const second = items[col * 2 + 1]
        const x = cursorX + col * (CARD_W + CARD_GAP_X)
        if (second === undefined) {
          children.push(buildNode(first, x, LANE_PAD_Y, CARD_H, true))
        } else {
          children.push(buildNode(first, x, LANE_PAD_Y, COMPACT_H, false))
          children.push(buildNode(second, x, LANE_PAD_Y + COMPACT_H + CARD_GAP_Y, COMPACT_H, false))
        }
      }
      cursorX += cols * CARD_W + Math.max(0, cols - 1) * CARD_GAP_X
    }

    // Zone 1: Failed cards leftmost, Delivered summary rightmost (immediately adjacent to Focus zone
    // so Delivered -> Focus edges cross only the pure 32px ZONE_GAP and never cross a failed card).
    if (hasLeft) {
      advanceZone()
      if (failed.length > 0) {
        placeColumnar(failed, (task, x, y, height, fullHeight) => ({
          id: taskId(task),
          type: 'task',
          parentId: parent,
          width: CARD_W,
          height,
          position: { x, y },
          data: { task, tier: 'compact', fullHeight, showRepo },
          draggable: false,
          selectable: false,
          ariaLabel: task.title
        }))
      }
      if (done.length > 0) {
        if (failed.length > 0) cursorX += CARD_GAP_X
        children.push({
          id: deliveredId(project),
          type: 'delivered',
          parentId: parent,
          width: CARD_W,
          height: CARD_H,
          position: { x: cursorX, y: LANE_PAD_Y },
          data: { project, tasks: done },
          draggable: false,
          selectable: false,
          ariaLabel: `${project.name} 已交付汇总`
        })
        cursorX += CARD_W
      }
    }

    // Zone 2: Center Focus cards (300 x 168 uniform slots)
    if (hasFocus) {
      advanceZone()
      focus.forEach((task, index) => {
        children.push({
          id: taskId(task),
          type: 'task',
          parentId: parent,
          width: CARD_W,
          height: CARD_H,
          position: { x: cursorX + index * (CARD_W + CARD_GAP_X), y: LANE_PAD_Y },
          data: { task, tier: 'focus', fullHeight: true, showRepo },
          draggable: false,
          selectable: false,
          ariaLabel: task.title
        })
      })
      cursorX += focus.length * CARD_W + Math.max(0, focus.length - 1) * CARD_GAP_X
    }

    // Zone 3: Right Backlog / Waiting columns + Overflow pill (each column 300 x 168)
    if (hasRight) {
      advanceZone()
      placeColumnar(rightEntries, (entry, x, y, height, fullHeight) => {
        if (entry.kind === 'overflow') {
          return {
            id: overflowId(project),
            type: 'overflow',
            parentId: parent,
            width: CARD_W,
            height,
            position: { x, y },
            data: { projectId: project.id, hiddenCount, expanded: isExpanded, fullHeight },
            draggable: false,
            selectable: false,
            ariaLabel: isExpanded ? '收起多余排队' : `展开其余 ${hiddenCount} 条排队`
          }
        }
        const { task, index } = entry
        return {
          id: taskId(task),
          type: 'task',
          parentId: parent,
          width: CARD_W,
          height,
          position: { x, y },
          data: {
            task,
            tier: 'compact',
            fullHeight,
            queueIndex: task.tone === 'queued' ? index + 1 : undefined,
            showRepo
          },
          draggable: false,
          selectable: false,
          ariaLabel: task.title
        }
      })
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

// Compute a deterministic initial/aligned viewport that always keeps left swimlane headers
// (project names & concurrency buttons) 100% visible (x >= left) and clears bottom-right controls.
export function computeSafeViewport(
  nodes: FlowNode[],
  viewportWidth: number,
  viewportHeight: number,
  margins: SafeMargins = {}
): Viewport {
  const lanes = nodes.filter(n => n.type === 'project')
  if (!lanes.length || viewportWidth <= 0 || viewportHeight <= 0) return { x: 16, y: 16, zoom: 1 }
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
  const centeredX = left + Math.max(0, (availW - contentW * zoom) / 2) - minX * zoom
  const x = Math.max(left, centeredX)
  const y = Math.max(top, top + Math.max(0, Math.min(18, (availH - contentH * zoom) / 2)) - minY * zoom)
  return { x: Math.round(x), y: Math.round(y), zoom: Number(zoom.toFixed(4)) }
}
