import { useEffect, useRef } from 'react'
import type { CanvasTask, ExpressSlotBusy, LaneLimits, TaskLane } from './protocol'

export function LaneBadges({ limits, projectIds }: { limits?: LaneLimits; projectIds?: string[] }) {
  const express = limits?.expressLimits
  const verify = limits?.verifyLimits
  const occupied = express && (projectIds?.length
    ? projectIds.reduce((sum, id) => sum + (Object.hasOwn(express.activeByProject, id) ? express.activeByProject[id] : 0), 0)
    : express.activeGlobal)
  const capacity = express && (projectIds?.length
    ? Math.min(express.global, express.perProject * projectIds.length) : express.global)
  return <>
    {express && <span className={'laneChip' + (occupied ? ' laneHot' : '')} title={projectIds?.length ? '本项目急诊占用' : '全局急诊占用'}>
      ⚡ 急诊 {occupied}/{capacity}
    </span>}
    {verify?.perProjectFast !== undefined && verify.perProjectHeavy !== undefined &&
      <span className="laneChip" title={`每项目验货槽位上限 · 全局共 ${verify.global} 槽`}>
        快验 {verify.perProjectFast} · 重验 {verify.perProjectHeavy}
      </span>}
  </>
}

export function ExpressBadge({ task }: { task: CanvasTask }) {
  return task.lane === 'express' ? <span className="laneChip laneHot">⚡ 急诊</span> : null
}

export type Reprioritize = (task: CanvasTask, lane?: TaskLane, demoteActiveExpress?: boolean) => Promise<void>

export function ExpressAction({ task, supported, disabled, onChange, className }: {
  task: CanvasTask; supported: boolean; disabled: boolean; onChange: Reprioritize; className?: string
}) {
  if (!supported || task.source !== 'kernel' || (task.lane !== 'express' && task.status !== 'queued')) return null
  const cancel = task.lane === 'express'
  return <button type="button" className={className} disabled={disabled} onClick={() => void onChange(task, cancel ? 'normal' : 'express')}>
    {cancel ? '取消急诊' : '⚡ 急诊置顶'}
  </button>
}

export function ExpressConfirm({ conflict, task, onClose, onConfirm }: {
  conflict: ExpressSlotBusy; task: CanvasTask; onClose: () => void; onConfirm: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} className="laneDialog" aria-label="急诊槽已被占用" onCancel={onClose}>
    <h3>急诊槽已被占用</h3>
    {!!conflict.activeExpressTasks.length && <ul>
      {conflict.activeExpressTasks.map(t => <li key={t.taskId}>{t.title || t.taskId}</li>)}
    </ul>}
    <p>原任务只会降回普通通道，运行中的任务会继续执行。「{task.title}」将进入急诊槽。</p>
    <div className="laneDialogActions">
      <button type="button" autoFocus onClick={onClose}>取消</button>
      <button type="button" onClick={onConfirm}>降级旧急诊并置顶当前</button>
    </div>
  </dialog>
}
