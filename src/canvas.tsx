import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Background, Controls, Handle, MiniMap, Position, ReactFlow, useNodesState,
  type NodeChange, type NodeProps, type ReactFlowInstance } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import './canvas.css'
import type {
  CanvasAction, CanvasCheckItem, CanvasOpenQueueRequest, CanvasProject,
  CanvasSource, CanvasStageItem, CanvasState, CanvasTask, CanvasTaskLogsResult, VerifyProfile
} from './protocol'
import { partitionProject, swimlaneConnections } from './canvas-edges'
import { arrange, computeSafeViewport, type DeliveredNode, type FlowNode, type GroupNode,
  type OverflowNode, type TaskNode } from './canvas-layout'

const stages = ['派发', '编码', '验收', '审查', '交付']
const actionLabel: Record<CanvasAction, string> = { pause: '暂停', resume: '恢复', defer: '延后队尾', cancel: '取消任务' }
const sourceLabel: Record<CanvasSource, string> = { kernel: '内核', ut: 'UT', project: '项目', session: '临时会话' }
const kindLabel: Record<string, string> = { backend: '后端', frontend: '前端', general: '通用', test: '测试' }
const checkStatusText: Record<CanvasCheckItem['status'], string> = {
  passed: '通过', failed: '未通过', skipped: '未运行', unknown: '未知'
}
const clock = (at: number) => new Date(at).toTimeString().slice(0, 8)
const shortHash = (hash?: string) => hash ? (hash.length > 10 ? hash.slice(0, 8) : hash) : ''
const rpc = window.orca.plugin

function formatAgo(sec?: number): string {
  const s = Math.max(0, Math.floor(sec ?? 0))
  if (s < 60) return `${s}秒`
  const m = Math.floor(s / 60)
  const rem = s % 60
  if (m < 60) return rem > 0 ? `${m}分${rem}秒` : `${m}分`
  const h = Math.floor(m / 60)
  return `${h}小时${m % 60}分`
}

function compactStageSummary(t: CanvasTask): string {
  if (!t.stageTimings?.length) return ''
  const parts = t.stageTimings
    .filter(s => s.key !== 'deliver' && (s.state === 'done' || s.state === 'active' || s.state === 'stalled') && s.durationText)
    .map(s => `${s.label} ${s.durationText}`)
  return parts.join(' → ')
}

function canSteerTask(t: CanvasTask): boolean {
  if (t.source === 'kernel' && t.status === 'verifying') return true
  if (t.dispatchId) return true
  if (t.terminalHandle) return true
  if (t.sessionAddress && t.sessionAddress.startsWith('orca_session_id:')) return true
  if (t.botName && t.botName !== '项目经理' && t.chatId) return true
  return false
}

type CanvasContextValue = {
  selectedId: string
  selectTask: (id: string) => void
  enterProject: (projectId: string) => void
  toggleExpand: (projectId: string) => void
  openDecision: (req?: CanvasOpenQueueRequest) => void
  setConcurrency: (projectId: string, maxConcurrency: number) => void
  concurrencyBusy: Record<string, boolean>
  online: boolean
}
const CanvasContext = createContext<CanvasContextValue>({
  selectedId: '',
  selectTask: () => {},
  enterProject: () => {},
  toggleExpand: () => {},
  openDecision: () => {},
  setConcurrency: () => {},
  concurrencyBusy: {},
  online: false
})

const icons = {
  fit: 'M3 9V4h5 M16 4h5v5 M21 15v5h-5 M8 20H3v-5 M9 9h6v6H9z',
  refresh: 'M20 10a8 8 0 1 0-1 7 M20 4v6h-6',
  project: 'M3 6a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z',
  close: 'M5 5l14 14 M19 5 5 19',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2',
  check: 'M5 13l4 4L19 7',
  plus: 'M12 5v14 M5 12h14',
  terminal: 'M4 17l6-5-6-5 M12 19h8',
  back: 'M19 12H5 M12 19l-7-7 7-7',
  bolt: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z'
}
function Icon({ name, size = 14 }: { name: keyof typeof icons; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={icons[name]} /></svg>
}

function taskTitle(t: CanvasTask) {
  return t.id.startsWith('probe-') && t.title === 'Read-only pilot smoke probe'
    ? t.projectId + ' 只读冒烟测试' : t.title
}

function liveActivityText(t: CanvasTask) {
  if (t.tone === 'decision') return t.decision?.reason || t.detail || '需要你确认下一步方案'
  if (t.backgroundHandled) return '后台处理中 · 无需你操作'
  if (t.source && t.source !== 'kernel') return t.subWorkerTitle || t.detail || t.label
  if (t.status === 'paused') return '已暂挂 · 暂无需你操作'
  if (t.tone === 'running') {
    const summary = compactStageSummary(t)
    if (summary) return summary
    if (t.step === 2) {
      const prefix = t.provider ? t.provider + ' 正在编码' : '正在编码'
      const tail = t.detail.match(/（(.+)）/)?.[1] || ('已运行 ' + t.elapsed)
      return prefix + ' · ' + tail
    }
    if (t.step === 3) {
      const tail = t.detail.match(/（(.+)）/)?.[1]
      return '离线验收执行中' + (tail ? ' · ' + tail : '')
    }
    if (t.step === 4) return (t.provider ? t.provider + ' 正在跨模型审查' : '正在跨模型审查')
    if (t.step === 5) return '正在合并交付 · 已运行 ' + t.elapsed
    return '内核已领取，准备派发'
  }
  return t.detail
}

function Steps({ task }: { task: CanvasTask }) {
  return <div className="steps">{stages.map((s, i) => {
    const reached = i < task.step
    const current = i + 1 === task.step
    return <span key={s} className={reached ? 'reached' : ''} aria-current={current ? 'step' : undefined}>
      <b className="bar"/><em>{s}</em>
    </span>
  })}</div>
}

function Badge({ label, tone }: { label: string; tone: CanvasTask['tone'] }) {
  return <span className={'badge ' + tone}><i/>{label}</span>
}

function SourceChip({ source }: { source?: CanvasSource }) {
  const s: CanvasSource = source || 'kernel'
  return <span className={'sourceChip src-' + s}>{sourceLabel[s]}</span>
}

function HeartbeatPill({ task, compact = false }: { task: CanvasTask; compact?: boolean }) {
  if (task.tone !== 'running') return null
  const ago = formatAgo(task.stalledSec)
  if (task.stalled) {
    return (
      <span className="hbPill hbWarn" title="运行或验货持续超过 3 分钟无新输出，请查看日志或发送 Steer">
        <span className="pulseDot pWarn"/>
        {compact ? `⚠ ${ago}无输出` : `⚠ ${ago}前无新输出 · 疑似长命令或卡住`}
      </span>
    )
  }
  if (task.lastActivityAt) {
    return (
      <span className="hbPill hbOk" title={`最近活跃：${clock(task.lastActivityAt)}`}>
        <span className="pulseDot pLive"/>
        {compact ? `${ago}前活跃` : `活跃 · ${ago}前有动作`}
      </span>
    )
  }
  return null
}

function Group({ data: { project: p, headerWidth } }: NodeProps<GroupNode>) {
  const { setConcurrency, concurrencyBusy, online, enterProject } = useContext(CanvasContext)
  const environments = [...new Set(p.members.map(m => m.environment))]
  const hasActive = p.running > 0 || p.decisions > 0 || p.tasks.some(t => t.backgroundHandled)
  const envTooltip = `${p.name}（点击进入单项目指挥舱 · 执行环境：${environments.join(' / ')}）`
  const kernelId = p.kernelProjectId
  const curConc = p.maxConcurrency ?? 1
  const concOptions = curConc > 3 ? [1, 2, 3, curConc] : [1, 2, 3]
  const concDisabled = !online || (kernelId ? Boolean(concurrencyBusy[kernelId]) : true)

  return <div className={'lane ' + (hasActive ? 'laneActive' : 'laneQuiet')}>
    <div
      className="laneHead laneHeadClickable nopan nodrag"
      style={{ width: headerWidth }}
      title={envTooltip}
      onClick={e => { e.stopPropagation(); enterProject(p.id) }}
    >
      <div className="laneTitle">
        <Icon name={p.isAdhocGroup ? 'bolt' : 'project'} size={15}/>
        <strong title={envTooltip}>{p.name}</strong>
      </div>
      <div className="laneStats">
        <span className={p.running ? 'stat running' : 'stat muted'}><i/>进行中 <b>{p.running}</b></span>
        {!!p.stalledCount && <span className="stat decision"><i/>疑似卡住 <b>{p.stalledCount}</b></span>}
        {!!p.decisions && <span className="stat decision"><i/>等你拍板 <b>{p.decisions}</b></span>}
        <span className={p.queued ? 'stat queued' : 'stat muted'}><i/>排队 <b>{p.queued}</b></span>
        <span className={p.delivered ? 'stat done' : 'stat muted'}><i/>今日交付 <b>{p.delivered}</b></span>
      </div>
      {kernelId && (
        <div
          className="concurrencyBar nopan nodrag"
          onMouseDown={e => e.stopPropagation()}
          onClick={e => e.stopPropagation()}
          title="热调项目最大并发执行数（即时生效）"
        >
          <span className="concLabel">并发</span>
          <div className="concGroup" role="group" aria-label={`${p.name} 并发数`}>
            {concOptions.map(n => (
              <button
                key={n}
                type="button"
                className="concBtn nopan nodrag"
                aria-pressed={curConc === n}
                disabled={concDisabled}
                onClick={e => {
                  e.stopPropagation()
                  if (curConc !== n) setConcurrency(kernelId, n)
                }}
              >{n}</button>
            ))}
          </div>
        </div>
      )}
    </div>
    <div className="laneTrack">
      {!p.tasks.length && <div className="emptyLane">暂无进行中或近期任务</div>}
    </div>
  </div>
}

function Delivered({ data: { project, tasks } }: NodeProps<DeliveredNode>) {
  const { selectedId, selectTask } = useContext(CanvasContext)
  const count = project.delivered > 0 ? project.delivered : tasks.length
  const heading = project.delivered > 0 ? `今日已交付 ${count} 单` : `最近已完成 ${count} 单`
  return <div className="deliveredCard done">
    <div className="deliveredHead">
      <Icon name="check" size={13}/>
      <span>{heading}</span>
    </div>
    <div className="deliveredList">
      {tasks.map(t => (
        <button
          key={t.id}
          type="button"
          className={'deliveredRow nopan nodrag' + (selectedId === t.id ? ' active' : '')}
          title={taskTitle(t)}
          onClick={e => { e.stopPropagation(); selectTask(t.id) }}
        >
          <time>{t.deliveredAt || t.elapsed}</time>
          <span>{taskTitle(t)}</span>
        </button>
      ))}
    </div>
    <Handle type="source" position={Position.Right}/>
  </div>
}

function Task({ data: { task: t, tier, fullHeight, queueIndex, showRepo } }: NodeProps<TaskNode>) {
  const { selectedId, openDecision } = useContext(CanvasContext)
  const active = selectedId === t.id
  const srcText = sourceLabel[t.source || 'kernel']

  if (tier === 'compact') {
    const compactLabel = queueIndex
      ? (t.status === 'rework_queued' ? `返工 #${queueIndex}` : t.source && t.source !== 'kernel' ? `${t.label} #${queueIndex}` : `排队 #${queueIndex}`)
      : t.label
    if (fullHeight) {
      const summaryText = t.backgroundNote || (t.source && t.source !== 'kernel' ? (t.detail || t.spec?.doneMeans || '') : t.detail)
      const rawModel = t.model || t.provider || ''
      const modelChipText = rawModel && rawModel.trim().toLowerCase() !== srcText.trim().toLowerCase() ? rawModel : ''
      return <article className={'card compact compactFull ' + t.tone + (active ? ' isSelected' : '')}>
        <Handle type="target" position={Position.Left}/>
        <div className="line compactHead">
          <Badge label={compactLabel} tone={t.tone}/>
          <small><Icon name="time" size={12}/>{t.elapsed}</small>
        </div>
        <h3 className="compactFullTitle" title={t.title}>{taskTitle(t)}</h3>
        {summaryText && <p className="compactSummary" title={summaryText}>{summaryText}</p>}
        <div className="line focusFoot">
          <div className="footMeta">
            <SourceChip source={t.source}/>
            {t.source === 'kernel' && t.verifyProfile === 'fast' && <span className="profileTag fast">轻量</span>}
            {modelChipText && <code className="modelChip">{modelChipText}</code>}
            {showRepo && <small className="repoTag">{t.projectId}</small>}
          </div>
        </div>
        <Handle type="source" position={Position.Right}/>
      </article>
    }
    return <article className={'card compact compactHalf ' + t.tone + (active ? ' isSelected' : '')}>
      <Handle type="target" position={Position.Left}/>
      <div className="line compactHead">
        <Badge label={compactLabel} tone={t.tone}/>
        <div className="compactMeta">
          <SourceChip source={t.source}/>
          <small>{t.elapsed}</small>
        </div>
      </div>
      <h3 className="compactTitle" title={t.title}>{taskTitle(t)}</h3>
      <Handle type="source" position={Position.Right}/>
    </article>
  }

  const isDecision = t.tone === 'decision'
  const isBackground = t.backgroundHandled === true
  const isBot = Boolean(t.source && t.source !== 'kernel')
  const headline = liveActivityText(t)
  const subNote = isBackground ? t.backgroundNote : (isBot && t.tone === 'running' ? (t.microActions?.[0]?.text || t.spec?.doneMeans || '') : '')
  const rawModelText = t.model || t.provider || (isBot ? '' : isBackground ? '后台跟进中' : t.status === 'paused' ? '已暂挂' : '模型分配中')
  const modelText = rawModelText && rawModelText.trim().toLowerCase() !== srcText.trim().toLowerCase() ? rawModelText : ''
  return <article className={'card focus ' + t.tone + (t.stalled ? ' isStalled' : '') + (isBackground ? ' isBackground' : '') + (active ? ' isSelected' : '')}>
    <Handle type="target" position={Position.Left}/>
    <div className="line">
      <Badge label={t.label} tone={t.tone}/>
      {t.tone === 'running' && t.lastActivityAt
        ? <HeartbeatPill task={t} compact/>
        : <small><Icon name="time" size={12}/>{t.elapsed}</small>}
    </div>
    <h3 className="focusTitle" title={t.title}>{taskTitle(t)}</h3>
    <div className={'liveBox' + (isDecision || subNote ? ' multiline' : '')} title={subNote ? `${headline}：${subNote}` : headline}>
      <i/>
      <div className="liveText">
        <span>{headline}</span>
        {subNote && <p className="liveSub">{subNote}</p>}
      </div>
    </div>
    <Steps task={t}/>
    <div className="line focusFoot">
      <div className="footMeta">
        <SourceChip source={t.source}/>
        {t.source === 'kernel' && t.verifyProfile === 'fast' && <span className="profileTag fast">轻量</span>}
        {modelText && <code className="modelChip">{modelText}</code>}
        {showRepo && <small className="repoTag">{t.projectId}</small>}
      </div>
      {isDecision && (
        <button
          type="button"
          className="decideBtn nopan nodrag"
          onClick={e => {
            e.stopPropagation()
            openDecision(isBot
              ? { itemNumber: t.itemNumber, botName: t.botName }
              : { decisionId: t.decision?.id })
          }}
        >
          去拍板 ↗
        </button>
      )}
    </div>
    <Handle type="source" position={Position.Right}/>
  </article>
}

function Overflow({ data: { projectId, hiddenCount, expanded } }: NodeProps<OverflowNode>) {
  const { toggleExpand } = useContext(CanvasContext)
  return <button
    type="button"
    className="overflowCard nopan nodrag"
    onClick={e => { e.stopPropagation(); toggleExpand(projectId) }}
  >
    <strong>{expanded ? '收起多余排队 ▴' : `+ 还有 ${hiddenCount} 条排队`}</strong>
    <span>{expanded ? '恢复显示前 3 条' : '点击展开全部 ▾'}</span>
  </button>
}

const nodeTypes = { project: Group, delivered: Delivered, task: Task, overflow: Overflow }
const aria = {
  'controls.zoomIn.ariaLabel': '放大', 'controls.zoomOut.ariaLabel': '缩小', 'controls.fitView.ariaLabel': '适配视野',
  'controls.ariaLabel': '画布控制', 'minimap.ariaLabel': '缩略图', 'handle.ariaLabel': '连接点',
  'node.a11yDescription.default': '按回车键查看任务详情。', 'edge.a11yDescription.default': '任务流转',
  'node.a11yDescription.ariaLiveMessage': ({ x, y }: { x: number; y: number }) => '位置 ' + x + '，' + y
}

type Operation = CanvasAction | 'chat' | 'queue' | 'workspace'

function Drawer({ task: t, project, close, act, disabled, offline }: {
  task: CanvasTask
  project: CanvasProject
  close: () => void
  act: (action: Operation, opts?: { decisionReq?: CanvasOpenQueueRequest; reason?: string; targetTask?: CanvasTask }) => void
  disabled: boolean
  offline: boolean
}) {
  const [confirmCancel, setConfirmCancel] = useState(false)
  useEffect(() => { setConfirmCancel(false) }, [t.id])

  const member = project.members.find(m => m.id === t.projectId) ?? project.members[0]
  const isDecision = t.tone === 'decision'
  const isBot = Boolean(t.source && t.source !== 'kernel')
  const showDecideBtn = isDecision || (!isBot && project.decisions > 0)
  const canOpenWorkspace = Boolean(t.dispatchId || t.branch || t.workspace)
  const canCancel = t.actions.includes('cancel')
  const nonCancelActions = t.actions.filter(a => a !== 'cancel')
  const timeline = t.timeline?.length ? t.timeline : t.events
  const hasSpecSection = Boolean(
    t.spec?.goal || t.spec?.doneMeans || t.spec?.description ||
    t.spec?.acceptance?.length || t.spec?.constraints?.length || t.workers?.length
  )
  const hasChecksSection = Boolean(t.checks?.length || t.commandStats)

  const decideReq: CanvasOpenQueueRequest = isBot
    ? { itemNumber: t.itemNumber, botName: t.botName }
    : t.decision?.id ? { decisionId: t.decision.id } : undefined

  return <aside className={'detailDrawer ' + t.tone + (t.backgroundHandled ? ' isBackground' : '')}>
    <div className="line">
      <div className="drawerBadges">
        <Badge label={t.label} tone={t.tone}/>
        <SourceChip source={t.source}/>
        {t.source === 'kernel' && (
          <span className={'profileTag ' + (t.verifyProfile === 'fast' ? 'fast' : 'std')}>
            {t.verifyProfile === 'fast' ? '轻量快速' : '标准重甲'}
          </span>
        )}
        {t.spec?.kind && <span className="kindTag">{kindLabel[t.spec.kind] || t.spec.kind}</span>}
      </div>
      <button onClick={close} aria-label="关闭详情"><Icon name="close"/></button>
    </div>
    <h2 title={t.title}>{taskTitle(t)}</h2>
    <p className="drawerSub">
      {member?.name || project.name} · 已用时 {t.elapsed}
      {t.itemNumber ? ` · #${t.itemNumber}` : ''}
      {typeof t.reworkCount === 'number' && t.reworkCount > 0 ? ` · 返工 ${t.reworkCount}${t.maxRework ? '/' + t.maxRework : ''} 轮` : ''}
    </p>

    <div className="liveBox drawerLive multiline">
      <i/>
      <div className="liveText">
        <span>{liveActivityText(t)}</span>
        {t.backgroundNote && <p className="liveSub">{t.backgroundNote}</p>}
      </div>
    </div>

    {t.reworkGuide && (
      <div className="reworkBanner">
        <strong>已挂下轮返工指引：</strong>
        <span>{t.reworkGuide.text}</span>
      </div>
    )}

    <div className="actions drawerActions">
      {showDecideBtn && (
        <button className="primaryDecide" disabled={disabled} onClick={() => act('queue', { decisionReq: decideReq, targetTask: t })}>
          去拍板 ↗
        </button>
      )}
      {canOpenWorkspace && (
        <button disabled={disabled} onClick={() => act('workspace', { targetTask: t })}>
          <Icon name="terminal" size={13}/>打开工作区/终端
        </button>
      )}
      {t.source !== 'session' && (
        <button disabled={disabled} onClick={() => act('chat', { targetTask: t })}>
          {t.source === 'ut' ? '打开 UT 对话 ↗' : '打开项目对话 ↗'}
        </button>
      )}
      {nonCancelActions.map(a => (
        <button key={a} disabled={disabled || offline} onClick={() => act(a, { targetTask: t })}>{actionLabel[a]}</button>
      ))}
      {canCancel && !confirmCancel && (
        <button className="dangerBtn" disabled={disabled || offline} onClick={() => setConfirmCancel(true)}>
          取消任务
        </button>
      )}
    </div>

    {confirmCancel && (
      <div className="confirmCancelBox" role="alertdialog" aria-label="确认取消任务">
        <span>确认取消该任务？取消后将立即停止调度。</span>
        <div className="confirmCancelActs">
          <button
            className="dangerSolid"
            disabled={disabled || offline}
            onClick={() => { setConfirmCancel(false); act('cancel', { reason: '用户在任务画布手动取消', targetTask: t }) }}
          >确认取消</button>
          <button disabled={disabled} onClick={() => setConfirmCancel(false)}>再想想</button>
        </div>
      </div>
    )}

    <Steps task={t}/>

    {t.stageTimings && t.stageTimings.length > 0 && (
      <div className="stageChips drawerStages">
        {t.stageTimings.map((st, idx) => (
          <span key={st.key} className={'stChip st-' + st.state}>
            {idx + 1}. {st.label} {st.durationText || '—'}
          </span>
        ))}
      </div>
    )}

    {t.decision && (
      <section className="drawerCardBox decisionCardBox">
        <h4>{isDecision ? '待拍板详情' : '关联原决策卡（后台处理中）'}</h4>
        <p className="decisionQuestion">{t.decision.question || t.decision.reason}</p>
        {t.decision.options.length > 0 && (
          <div className="decisionOpts">
            {t.decision.options.map((opt, i) => <span key={i} className="decisionOpt">{opt}</span>)}
          </div>
        )}
      </section>
    )}

    {hasSpecSection && (
      <section className="drawerCardBox">
        <h4>{isBot ? '待办目标与完工标准' : '目标与验收清单'}</h4>
        {t.spec?.goal && (
          <div className="specBlock">
            <span className="specLabel">目标</span>
            <p className="specText">{t.spec.goal}</p>
          </div>
        )}
        {t.spec?.doneMeans && (
          <div className="specBlock">
            <span className="specLabel">完工标准</span>
            <p className="specText">{t.spec.doneMeans}</p>
          </div>
        )}
        {t.spec?.description && (
          <div className="specBlock">
            <span className="specLabel">详细说明</span>
            <p className="specText">{t.spec.description}</p>
          </div>
        )}
        {t.spec?.acceptance && t.spec.acceptance.length > 0 && (
          <div className="specBlock">
            <span className="specLabel">验收标准（{t.spec.acceptance.length}）</span>
            <ul className="specList">
              {t.spec.acceptance.map((item, i) => <li key={i}>{item}</li>)}
            </ul>
          </div>
        )}
        {t.spec?.constraints && t.spec.constraints.length > 0 && (
          <div className="specBlock">
            <span className="specLabel specWarnLabel">红线约束（{t.spec.constraints.length}）</span>
            <ul className="specList constraintList">
              {t.spec.constraints.map((item, i) => <li key={i}>{item}</li>)}
            </ul>
          </div>
        )}
        {t.workers && t.workers.length > 0 && (
          <div className="specBlock">
            <span className="specLabel">关联 Worker（{t.workers.length}）</span>
            <div className="workerList">
              {t.workers.map((w, i) => (
                <div key={i} className="workerRow">
                  <span className={'workerState ' + (w.state === 'working' ? 'running' : 'done')}>
                    {w.state === 'working' ? '执行中' : w.state === 'completed' ? '已完成' : w.state}
                  </span>
                  <span className="workerAgent">{w.agent}</span>
                  {w.dispatchId && <code className="workerId">{w.dispatchId}</code>}
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    )}

    {hasChecksSection && (
      <section className="drawerCardBox">
        <h4>验货关口与离线测试</h4>
        {t.checks && t.checks.length > 0 && (
          <ul className="checkList">
            {t.checks.map(chk => (
              <li key={chk.id} className={'checkRow chk-' + chk.status}>
                <div className="checkHead">
                  <span className="checkName">{chk.label}</span>
                  <span className={'checkBadge chk-' + chk.status}>{checkStatusText[chk.status]}</span>
                </div>
                {chk.detail && <p className="checkDetail">{chk.detail}</p>}
                {chk.paths && chk.paths.length > 0 && (
                  <p className="checkPaths">{chk.paths.join(' · ')}</p>
                )}
              </li>
            ))}
          </ul>
        )}
        {t.commandStats && (
          <div className="cmdSummary">
            <div className="cmdMetrics">
              <span>执行命令 <b>{t.commandStats.total}</b></span>
              <span>通过 <b>{t.commandStats.passed}</b></span>
              {t.commandStats.failed > 0 && <span className="cmdFail">失败 <b>{t.commandStats.failed}</b></span>}
              {t.commandStats.testsExecuted > 0 && <span>单测 <b>{t.commandStats.testsExecuted}</b> 条</span>}
            </div>
            {t.commandStats.items.length > 0 && (
              <details className="cmdDetails">
                <summary>查看命令明细（{t.commandStats.items.length}）</summary>
                <ul className="cmdList">
                  {t.commandStats.items.map((c, i) => (
                    <li key={i} className={c.ok ? 'cmdOk' : 'cmdErr'}>
                      <code>{c.command}</code>
                      <span>{c.timedOut ? '超时' : c.ok ? (c.testsExecuted ? `${c.testsExecuted} 测` : '通过') : `退出 ${c.exitCode ?? '?'}`}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
      </section>
    )}

    {t.review && (
      <section className="drawerCardBox">
        <div className="reviewHead">
          <h4>跨模型审查意见</h4>
          <div className="reviewMeta">
            {t.review.reviewerProvider && <code className="modelChip">{t.review.reviewerProvider}</code>}
            {t.review.status && (
              <span className={'checkBadge ' + (t.review.status === 'approved' ? 'chk-passed' : t.review.status === 'rejected' ? 'chk-failed' : 'chk-skipped')}>
                {t.review.status === 'approved' ? '已批准' : t.review.status === 'rejected' ? '未通过' : t.review.status}
              </span>
            )}
          </div>
        </div>
        {t.review.summary
          ? <p className="reviewText">{t.review.summary}</p>
          : <p className="drawerSub">审查员未附带文字意见</p>}
      </section>
    )}

    <h4>过程时间线{timeline.length ? `（${timeline.length}）` : ''}</h4>
    {timeline.length
      ? timeline.map((event, i) => <div className="event" key={i}><time title={new Date(event.at).toLocaleString('zh-CN')}>{clock(event.at)}</time><span>{event.text}</span></div>)
      : <p className="drawerSub">尚无动态记录</p>}

    <details className="techDetails">
      <summary>技术详情（执行环境、分支与编号）</summary>
      <dl>{[
        ['执行环境', t.environment || member?.environment || ''],
        ['当前模型', [t.provider, t.model].filter(Boolean).join(' · ')],
        ['分支', t.branch],
        ['基线提交', shortHash(t.baseCommit), t.baseCommit],
        ['最新提交', shortHash(t.headCommit), t.headCommit],
        ['派发编号', t.dispatchId || ''],
        ['工作区', t.workspace || ''],
        ['最近活跃', t.lastActivityAt ? clock(t.lastActivityAt) : (t.heartbeat ? clock(t.heartbeat) : '')],
        ['任务编号', t.id]
      ].map(([name, value, full]) => <div key={name}><dt>{name}</dt><dd title={full || value || undefined}>{value || '暂无'}</dd></div>)}</dl>
    </details>
  </aside>
}

type KernelOption = { id: string; name: string; maxConcurrency: number }

function parseBatchLines(raw: string): { title: string; goal?: string }[] {
  return raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const cleaned = line.replace(/^\s*(?:[-*•]|\d+[.)、])\s+/, '').trim()
      const idx = cleaned.indexOf('|')
      if (idx > 0) {
        const title = cleaned.slice(0, idx).trim()
        const goal = cleaned.slice(idx + 1).trim()
        return title ? { title, ...(goal ? { goal } : {}) } : null
      }
      return cleaned ? { title: cleaned } : null
    })
    .filter((v): v is { title: string; goal?: string } => Boolean(v))
}

function DispatchModal({
  options,
  defaultProjectId,
  onClose,
  onSetConcurrency,
  concurrencyBusy,
  onDispatched
}: {
  options: KernelOption[]
  defaultProjectId: string
  onClose: () => void
  onSetConcurrency: (projectId: string, maxConcurrency: number) => void
  concurrencyBusy: Record<string, boolean>
  onDispatched: (message: string) => void
}) {
  const [projectId, setProjectId] = useState(defaultProjectId || options[0]?.id || '')
  const [mode, setMode] = useState<'list' | 'request'>('list')
  const [listText, setListText] = useState('')
  const [sequential, setSequential] = useState(false)
  const [kind, setKind] = useState<'auto' | 'backend' | 'frontend'>('auto')
  const [verifyProfile, setVerifyProfile] = useState<VerifyProfile>('standard')
  const [prompt, setPrompt] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, submitting])

  const selected = options.find(o => o.id === projectId) ?? options[0]
  const parsedTasks = useMemo(() => parseBatchLines(listText), [listText])
  const curConc = selected?.maxConcurrency ?? 1
  const concValues = curConc > 3 ? [1, 2, 3, curConc] : [1, 2, 3]
  const canSubmit = Boolean(selected) && !submitting && (mode === 'list' ? parsedTasks.length > 0 : prompt.trim().length > 0)

  const submit = async () => {
    if (!canSubmit || !selected) return
    setSubmitting(true)
    setError('')
    try {
      const res = await rpc.request('canvas.batchDispatch', mode === 'list'
        ? { projectId: selected.id, mode: 'list', tasks: parsedTasks, sequential, kind, verifyProfile }
        : { projectId: selected.id, mode: 'request', prompt: prompt.trim() }
      )
      onDispatched(res.message)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '批量派活失败，请核对内核连接后重试')
    } finally {
      setSubmitting(false)
    }
  }

  return <div className="modalBackdrop" onClick={() => { if (!submitting) onClose() }}>
    <div className="modalCard" role="dialog" aria-modal="true" aria-label="批量派活" onClick={e => e.stopPropagation()}>
      <div className="modalHead">
        <h3>+ 批量派活</h3>
        <button type="button" disabled={submitting} onClick={onClose} aria-label="关闭弹窗"><Icon name="close"/></button>
      </div>

      <div className="modalBody">
        <div className="fieldRow">
          <label className="fieldLabel" htmlFor="dispatch-project">目标项目</label>
          <div className="projectPickRow">
            <select
              id="dispatch-project"
              className="modalSelect"
              value={selected?.id || ''}
              disabled={submitting}
              onChange={e => setProjectId(e.target.value)}
            >
              {options.map(opt => <option key={opt.id} value={opt.id}>{opt.name}</option>)}
            </select>
            {selected && (
              <div className="modalConc">
                <span>并发</span>
                <div className="concGroup">
                  {concValues.map(n => (
                    <button
                      key={n}
                      type="button"
                      className="concBtn"
                      aria-pressed={curConc === n}
                      disabled={submitting || Boolean(concurrencyBusy[selected.id])}
                      onClick={() => { if (curConc !== n) onSetConcurrency(selected.id, n) }}
                    >{n}</button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="modalTabs" role="tablist" aria-label="派活方式">
          <button type="button" role="tab" aria-selected={mode === 'list'} disabled={submitting} onClick={() => setMode('list')}>
            批量任务列表
          </button>
          <button type="button" role="tab" aria-selected={mode === 'request'} disabled={submitting} onClick={() => setMode('request')}>
            整段需求 AI 拆单
          </button>
        </div>

        {mode === 'list' ? (
          <>
            <div className="fieldRow">
              <label className="fieldLabel" htmlFor="dispatch-lines">每行一条任务（支持「标题」或「标题 | 目标说明」）</label>
              <textarea
                id="dispatch-lines"
                className="modalTextarea"
                rows={5}
                disabled={submitting}
                value={listText}
                onChange={e => setListText(e.target.value)}
                placeholder={'补齐登录页表单校验 | 覆盖空值、手机号与验证码错误态\n优化导出按钮加载反馈\n补齐订单状态流转单测'}
              />
            </div>

            <div className="dispatchOptions">
              <div className="optGroup">
                <span className="fieldLabel">执行顺序</span>
                <div className="pillSwitch">
                  <button type="button" aria-pressed={!sequential} disabled={submitting} onClick={() => setSequential(false)}>
                    全部并行（互不依赖）
                  </button>
                  <button type="button" aria-pressed={sequential} disabled={submitting} onClick={() => setSequential(true)}>
                    按顺序串行（自动连前序依赖）
                  </button>
                </div>
              </div>
              <div className="optGroup">
                <span className="fieldLabel">任务类型</span>
                <div className="pillSwitch">
                  {([['auto', '自动/通用'], ['backend', '后端'], ['frontend', '前端']] as const).map(([val, lbl]) => (
                    <button key={val} type="button" aria-pressed={kind === val} disabled={submitting} onClick={() => setKind(val)}>
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
              <div className="optGroup">
                <span className="fieldLabel">验证档位</span>
                <div className="pillSwitch">
                  <button type="button" aria-pressed={verifyProfile === 'standard'} disabled={submitting} onClick={() => setVerifyProfile('standard')}>
                    标准重甲 (standard)
                  </button>
                  <button type="button" aria-pressed={verifyProfile === 'fast'} disabled={submitting} onClick={() => setVerifyProfile('fast')}>
                    轻量快速 (fast)
                  </button>
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="fieldRow">
            <label className="fieldLabel" htmlFor="dispatch-prompt">输入完整需求，交给内核规划师自动拆解并行单</label>
            <textarea
              id="dispatch-prompt"
              className="modalTextarea"
              rows={7}
              disabled={submitting}
              value={prompt}
              onChange={e => setPrompt(e.target.value)}
              placeholder="描述本次要完成的业务目标、关键页面/接口与验收要求，内核规划师会自动拆成可并行执行的子任务并入队…"
            />
          </div>
        )}

        {error && <p className="modalError" role="alert">{error}</p>}
      </div>

      <div className="modalFoot">
        <span className="modalHint">
          {mode === 'list'
            ? (parsedTasks.length > 0 ? `将入队 ${parsedTasks.length} 条${sequential ? '串行' : '并行'}任务` : '请输入至少一条任务')
            : '提交后由内核规划师自动拆单并唤醒调度'}
        </span>
        <div className="modalBtns">
          <button type="button" disabled={submitting} onClick={onClose}>取消</button>
          <button type="button" className="modalPrimary" disabled={!canSubmit} onClick={() => void submit()}>
            {submitting ? '正在提交…' : mode === 'list' ? '批量入队' : '提交拆单'}
          </button>
        </div>
      </div>
    </div>
  </div>
}

function StageStripCompact({ timings }: { timings: CanvasStageItem[] }) {
  return (
    <div className="pipeStageStrip">
      {timings.map(st => (
        <div key={st.key} className={'pipeSt pst-' + st.state} title={`${st.label}${st.durationText ? '：' + st.durationText : ''}`}>
          <span>{st.label}</span>
          <b>{st.durationText || '—'}</b>
        </div>
      ))}
    </div>
  )
}

function SingleProjectCockpit({
  project,
  online,
  busy,
  concurrencyBusy,
  onBack,
  onSelectTask,
  onSetConcurrency,
  onOpenDispatch,
  onAct,
  onQuickAdd,
  onSteer,
  onFetchLogs,
  notify
}: {
  project: CanvasProject
  online: boolean
  busy: boolean
  concurrencyBusy: Record<string, boolean>
  onBack: () => void
  onSelectTask: (id: string) => void
  onSetConcurrency: (projectId: string, maxConcurrency: number) => void
  onOpenDispatch: () => void
  onAct: (action: Operation, opts?: { decisionReq?: CanvasOpenQueueRequest; reason?: string; targetTask?: CanvasTask }) => void
  onQuickAdd: (projectId: string, title: string, verifyProfile: VerifyProfile) => Promise<void>
  onSteer: (taskId: string, text: string, opts: { interrupt?: boolean; mode?: 'steer' | 'rework_guide' | 'clear_rework_guide' | 'stop_verify' }) => Promise<void>
  onFetchLogs: (task: CanvasTask) => Promise<CanvasTaskLogsResult>
  notify: (msg: string) => void
}) {
  const [quickOpen, setQuickOpen] = useState(false)
  const [quickTitle, setQuickTitle] = useState('')
  const [quickProfile, setQuickProfile] = useState<VerifyProfile>('standard')
  const [quickBusy, setQuickBusy] = useState(false)

  const [steerInputs, setSteerInputs] = useState<Record<string, string>>({})
  const [interruptMap, setInterruptMap] = useState<Record<string, boolean>>({})
  const [steerBusy, setSteerBusy] = useState<Record<string, boolean>>({})
  const [logsState, setLogsState] = useState<Record<string, { open: boolean; loading: boolean; data?: CanvasTaskLogsResult }>>({})
  const [cancelConfirmId, setCancelConfirmId] = useState<string>('')

  useEffect(() => {
    setQuickOpen(false)
    setCancelConfirmId('')
  }, [project.id])

  const buckets = useMemo(() => partitionProject(project, true), [project])
  const runningTasks = useMemo(() => project.tasks.filter(t => t.tone === 'running'), [project.tasks])
  const queueTasks = useMemo(() => project.tasks.filter(t =>
    t.tone === 'decision' || t.tone === 'queued' || t.tone === 'paused'
  ), [project.tasks])
  const doneTasks = useMemo(() => [...project.tasks.filter(t => t.tone === 'done' || t.tone === 'failed')].reverse(), [project.tasks])

  const kernelId = project.kernelProjectId
  const curConc = project.maxConcurrency ?? 1
  const concOptions = curConc > 3 ? [1, 2, 3, curConc] : [1, 2, 3]
  const concDisabled = !online || (kernelId ? Boolean(concurrencyBusy[kernelId]) : true)

  const submitQuickAdd = async () => {
    if (!kernelId || !quickTitle.trim() || quickBusy) return
    setQuickBusy(true)
    try {
      await onQuickAdd(kernelId, quickTitle.trim(), quickProfile)
      setQuickTitle('')
      setQuickOpen(false)
    } finally {
      setQuickBusy(false)
    }
  }

  const toggleLogs = async (t: CanvasTask, forceRefresh = false) => {
    const cur = logsState[t.id]
    if (cur?.open && !forceRefresh) {
      setLogsState(prev => ({ ...prev, [t.id]: { ...cur, open: false } }))
      return
    }
    setLogsState(prev => ({ ...prev, [t.id]: { open: true, loading: true, data: cur?.data } }))
    try {
      const data = await onFetchLogs(t)
      setLogsState(prev => ({ ...prev, [t.id]: { open: true, loading: false, data } }))
    } catch {
      setLogsState(prev => ({
        ...prev,
        [t.id]: { open: true, loading: false, data: { lines: [], source: 'unavailable', message: '暂无法读取日志，请点「跳工作区」查看。', fetchedAt: Date.now() } }
      }))
    }
  }

  const submitSteer = async (t: CanvasTask, mode: 'steer' | 'rework_guide' | 'clear_rework_guide' | 'stop_verify' = 'steer') => {
    if (steerBusy[t.id]) return
    const text = (steerInputs[t.id] || '').trim()
    if ((mode === 'steer' || mode === 'rework_guide') && !text) {
      notify('请先输入纠偏或指引内容')
      return
    }
    setSteerBusy(prev => ({ ...prev, [t.id]: true }))
    try {
      await onSteer(t.id, text, { interrupt: Boolean(interruptMap[t.id]), mode })
      if (mode === 'steer' || mode === 'rework_guide') {
        setSteerInputs(prev => ({ ...prev, [t.id]: '' }))
      }
    } finally {
      setSteerBusy(prev => {
        const next = { ...prev }
        delete next[t.id]
        return next
      })
    }
  }

  return (
    <div className="singleCockpit">
      {/* Cockpit Topbar */}
      <div className="cockpitTopbar">
        <div className="ctLeft">
          <Icon name={project.isAdhocGroup ? 'bolt' : 'project'} size={16}/>
          <h2>{project.name}</h2>
          <span className="ctTag">单项目指挥舱</span>
          {project.running > 0 && <span className="pill pillLive">{project.running} 个运行中</span>}
          {(project.stalledCount ?? 0) > 0 && <span className="pill pillWarn">⚠ {project.stalledCount} 个疑似卡住</span>}
          {project.decisions > 0 && <span className="pill pillWarn">{project.decisions} 条待拍板</span>}
          {project.queued > 0 && <span className="pill">排队 {project.queued}</span>}
          {kernelId && (
            <div className="ctConc" title="热调项目最大并发执行数（即时生效）">
              <span className="concLabel">并发</span>
              <div className="concGroup" role="group" aria-label={`${project.name} 并发数`}>
                {concOptions.map(n => (
                  <button
                    key={n}
                    type="button"
                    className="concBtn"
                    aria-pressed={curConc === n}
                    disabled={concDisabled}
                    onClick={() => { if (curConc !== n) onSetConcurrency(kernelId, n) }}
                  >{n}</button>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="ctActions">
          {kernelId && (
            <>
              <button
                type="button"
                className="btnPrimary"
                disabled={!online}
                onClick={() => setQuickOpen(v => !v)}
              >+ 临时插队任务</button>
              <button
                type="button"
                className="btnGhost"
                disabled={!online}
                onClick={onOpenDispatch}
              >+ 批量派活</button>
            </>
          )}
          <button type="button" className="btnGhost" onClick={onBack}>
            <Icon name="back" size={13}/>返回全部总览
          </button>
        </div>
      </div>

      {/* Inline Quick-Add Adhoc Task Bar */}
      {quickOpen && kernelId && (
        <div className="quickAddBar">
          <input
            type="text"
            className="steerInput"
            value={quickTitle}
            disabled={quickBusy}
            onChange={e => setQuickTitle(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submitQuickAdd() }}
            placeholder="输入临时插队任务（自动设高优先级排入队头，如：把登录页报错文案统一改成中文）…"
          />
          <div className="pillSwitch" role="group" aria-label="验证档位">
            <button type="button" aria-pressed={quickProfile === 'standard'} disabled={quickBusy} onClick={() => setQuickProfile('standard')}>
              标准重甲
            </button>
            <button type="button" aria-pressed={quickProfile === 'fast'} disabled={quickBusy} onClick={() => setQuickProfile('fast')}>
              轻量快速
            </button>
          </div>
          <button type="button" className="btnPrimary" disabled={quickBusy || !quickTitle.trim()} onClick={() => void submitQuickAdd()}>
            {quickBusy ? '插队中…' : '插入队头'}
          </button>
          <button type="button" className="btnGhost" disabled={quickBusy} onClick={() => setQuickOpen(false)}>取消</button>
        </div>
      )}

      {/* Upper Visual Pipeline Canvas (Locked, Non-draggable, Zero Overlap) */}
      {!project.isAdhocGroup && (
        <section className="singlePipelineBox">
          <div className="boxHead">
            <span>实时流水线画布（看得清每个环节耗了多久、当前停在哪一格）</span>
            <span>今日已交付 {project.delivered} 单</span>
          </div>
          <div className="pipeFlow">
            {buckets.done.length > 0 && (
              <>
                <div className="pipeCard pipeDone">
                  <div className="pipeCardHead">
                    <span className="pill pillLive">今日已交付 {project.delivered || buckets.done.length} 单</span>
                  </div>
                  {buckets.done.slice(0, 3).map(t => (
                    <button key={t.id} type="button" className="pipeMiniLink" onClick={() => onSelectTask(t.id)}>
                      <time>{t.deliveredAt || t.elapsed}</time>
                      <span>{taskTitle(t)}</span>
                    </button>
                  ))}
                </div>
                <div className="pipeArrow" aria-hidden>→</div>
              </>
            )}

            {buckets.focus.length > 0 ? (
              buckets.focus.map((t, idx) => (
                <div key={t.id} className="pipeSlot">
                  {idx > 0 && <div className="pipeArrow" aria-hidden>·</div>}
                  <div
                    className={'pipeCard ' + (t.stalled ? 'pipeWarn' : t.tone === 'decision' ? 'pipeWarn' : 'pipeLive')}
                    onClick={() => onSelectTask(t.id)}
                  >
                    <div className="pipeCardHead">
                      <div className="pipeHeadTags">
                        <SourceChip source={t.source}/>
                        <Badge label={t.label} tone={t.tone}/>
                      </div>
                      <HeartbeatPill task={t} compact/>
                    </div>
                    <div className="pipeTitle" title={t.title}>{taskTitle(t)}</div>
                    {t.stageTimings
                      ? <StageStripCompact timings={t.stageTimings}/>
                      : <div className="pipeNote">已运行 {t.elapsed}{t.provider ? ` · ${t.provider}` : ''}</div>}
                  </div>
                </div>
              ))
            ) : (
              <div className="pipeCard pipeEmpty">
                <div className="pipeCardHead"><span className="pill">当前空闲</span></div>
                <div className="pipeNote">暂无正在执行的任务</div>
              </div>
            )}

            {buckets.backlog.length > 0 && (
              <>
                <div className="pipeArrow" aria-hidden>→</div>
                <div className="pipeCard" onClick={() => onSelectTask(buckets.backlog[0].id)}>
                  <div className="pipeCardHead">
                    <span className="pill">后续排队 {buckets.backlog.length} 条</span>
                  </div>
                  <div className="pipeTitle">{taskTitle(buckets.backlog[0])}</div>
                  <div className="pipeNote">
                    {buckets.backlog.length > 1 ? `+ 还有 ${buckets.backlog.length - 1} 条在下方队列可操作` : '下一条即将接棒'}
                  </div>
                </div>
              </>
            )}
          </div>
        </section>
      )}

      {/* Lower Full-Source Queue Stream (3 Sections) */}
      <section className="cockpitStream">
        {/* Section 1: Running Tasks */}
        <div className="secBar">
          <span>一、正在执行（含临时插队任务 · {runningTasks.length}）· 实时心跳 / 分段耗时 / Steer 纠偏</span>
          <span>每 4.5 秒静默同步，不耗 AI 额度</span>
        </div>

        {runningTasks.length === 0 ? (
          <div className="streamEmpty">当前没有正在执行的任务</div>
        ) : (
          runningTasks.map(t => {
            const logSt = logsState[t.id]
            const isVerifying = t.source === 'kernel' && t.status === 'verifying'
            const reachable = canSteerTask(t)
            const isSteerBusy = Boolean(steerBusy[t.id])
            const interrupt = Boolean(interruptMap[t.id])
            return (
              <article key={t.id} className={'activeTaskCard ' + (t.stalled ? 'isStalled' : 'isRunning')}>
                <div className="tcHead">
                  <div className="tcTags">
                    <SourceChip source={t.source}/>
                    {t.source === 'kernel' && (
                      <span className={'profileTag ' + (t.verifyProfile === 'fast' ? 'fast' : 'std')}>
                        {t.verifyProfile === 'fast' ? '轻量快速' : '标准重甲'}
                      </span>
                    )}
                    <Badge label={t.label} tone={t.tone}/>
                    {(t.provider || t.model) && (
                      <code className="modelChip">{[t.provider, t.model].filter(Boolean).join(' · ')}</code>
                    )}
                    <HeartbeatPill task={t}/>
                  </div>
                  <div className="tcBtns">
                    <button type="button" className="btnSm" onClick={() => void toggleLogs(t)}>
                      {logSt?.open ? '收起实时尾日志' : '展开最近 30 行日志'}
                    </button>
                    {(t.workspace || t.branch || t.dispatchId) && (
                      <button type="button" className="btnSm" disabled={busy} onClick={() => onAct('workspace', { targetTask: t })}>
                        跳工作区 ↗
                      </button>
                    )}
                    <button type="button" className="btnSm" onClick={() => onSelectTask(t.id)}>详情</button>
                  </div>
                </div>

                <h3 className="tcTitle" onClick={() => onSelectTask(t.id)}>{taskTitle(t)}</h3>
                {t.subWorkerTitle && (
                  <div className="subWorkerLine">
                    <span className="pill pillPurple">活跃子工作区</span>
                    <span>{t.subWorkerTitle}</span>
                  </div>
                )}

                {/* Stage timings (Kernel: real 5-step breakdown; Non-kernel: factual runtime only) */}
                {t.stageTimings ? (
                  <div className="stageChips">
                    {t.stageTimings.map((st, idx) => (
                      <span key={st.key} className={'stChip st-' + st.state}>
                        {idx + 1}. {st.label} {st.durationText || '—'}
                      </span>
                    ))}
                  </div>
                ) : (
                  <div className="stageChips">
                    <span className="stChip st-active">已运行 {t.elapsed}</span>
                    {t.branch && <span className="stChip">分支 {t.branch}</span>}
                    {t.environment && <span className="stChip">{t.environment}</span>}
                  </div>
                )}

                {/* Recent 1~3 Micro-Actions */}
                {t.microActions && t.microActions.length > 0 && (
                  <div className="microBox">
                    {t.microActions.map((m, i) => (
                      <div key={i} className="microItem">
                        <time className="microTs">{m.at ? clock(m.at) : '--:--:--'}</time>
                        <span>{m.text}</span>
                      </div>
                    ))}
                  </div>
                )}

                {/* On-demand 30-line tail logs */}
                {logSt?.open && (
                  <div className="tailLogBox">
                    <div className="tailLogHead">
                      <span>
                        {logSt.loading ? '正在按需读取最近 30 行尾日志…'
                          : logSt.data?.source === 'worker' ? '实时 Worker 尾日志（最近 30 行）'
                          : logSt.data?.source === 'terminal' ? '实时终端尾日志（最近 30 行）'
                          : logSt.data?.message || '日志摘要'}
                      </span>
                      <button type="button" className="btnXs" disabled={logSt.loading} onClick={() => void toggleLogs(t, true)}>
                        刷新日志
                      </button>
                    </div>
                    {!logSt.loading && (
                      logSt.data?.lines.length
                        ? <pre className="tailLogPre">{logSt.data.lines.join('\n')}</pre>
                        : <p className="tailLogEmpty">{logSt.data?.message || '暂未采集到输出'}</p>
                    )}
                  </div>
                )}

                {/* Stage-Adaptive Steer Bar */}
                {isVerifying ? (
                  <div className="verifySteerBox">
                    <div className="verifySteerHead">
                      <strong>当前已在自动验货阶段：</strong>
                      <span>内核验货持租锁，外部暂不支持强停；可先挂为下轮返工指引，验货未过拍板时一键带入。</span>
                    </div>
                    {t.reworkGuide && (
                      <div className="reworkBanner">
                        <span><strong>已挂指引：</strong>{t.reworkGuide.text}</span>
                        <button
                          type="button"
                          className="btnXs"
                          disabled={isSteerBusy}
                          onClick={() => void submitSteer(t, 'clear_rework_guide')}
                        >清除</button>
                      </div>
                    )}
                    <div className="steerRow">
                      <input
                        type="text"
                        className="steerInput"
                        value={steerInputs[t.id] || ''}
                        disabled={isSteerBusy}
                        onChange={e => setSteerInputs(prev => ({ ...prev, [t.id]: e.target.value }))}
                        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submitSteer(t, 'rework_guide') }}
                        placeholder="输入下轮返工指引（例：如果单测失败，优先修空态校验不要改接口签名）…"
                      />
                      <button
                        type="button"
                        className="btnPrimary"
                        disabled={isSteerBusy || !(steerInputs[t.id] || '').trim()}
                        onClick={() => void submitSteer(t, 'rework_guide')}
                      >{isSteerBusy ? '保存中…' : '挂为下轮返工指引'}</button>
                      <button
                        type="button"
                        className="btnDangerSm"
                        disabled
                        title="内核验货持租锁，外部 HTTP 接口暂不支持安全强停；请挂为下轮返工指引"
                      >立刻停验重改（内核暂不支持）</button>
                    </div>
                  </div>
                ) : (
                  <div className="steerRow">
                    <input
                      type="text"
                      className="steerInput"
                      value={steerInputs[t.id] || ''}
                      disabled={!reachable || isSteerBusy}
                      onChange={e => setSteerInputs(prev => ({ ...prev, [t.id]: e.target.value }))}
                      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && reachable) void submitSteer(t, 'steer') }}
                      placeholder={reachable
                        ? '给当前执行端发一条 Steer 纠偏指令（默认温和插话，不打断当前步骤）…'
                        : '当前任务无活跃派发/终端句柄，暂不可直接 Steer'}
                    />
                    <label className={'modeToggle' + (!reachable ? ' disabled' : '')}>
                      <input
                        type="checkbox"
                        checked={interrupt}
                        disabled={!reachable || isSteerBusy}
                        onChange={e => setInterruptMap(prev => ({ ...prev, [t.id]: e.target.checked }))}
                      />
                      <span>⚡ 立刻打断改向</span>
                    </label>
                    <button
                      type="button"
                      className="btnPrimary"
                      disabled={!reachable || isSteerBusy || !(steerInputs[t.id] || '').trim()}
                      onClick={() => void submitSteer(t, 'steer')}
                    >{isSteerBusy ? '发送中…' : interrupt ? '打断并 Steer' : '温和插话 Steer'}</button>
                  </div>
                )}
              </article>
            )
          })
        )}

        {/* Section 2: Needs Decision / Queued / Paused / Idle Sessions */}
        <div className="secBar">
          <span>二、等你拍板 / 后续排队 / 已暂停（{queueTasks.length} 条）</span>
          <span>仅展示内核真实支持的调度操控</span>
        </div>

        {queueTasks.length === 0 ? (
          <div className="streamEmpty">暂无待拍板、排队或已暂停任务</div>
        ) : (
          <div className="queueRows">
            {queueTasks.map(t => {
              const isDecision = t.tone === 'decision'
              const isBot = Boolean(t.source && t.source !== 'kernel')
              const isIdleSession = t.source === 'session' && t.tone === 'paused'
              const canCancel = t.actions.includes('cancel')
              const otherActs = t.actions.filter(a => a !== 'cancel')
              const decideReq: CanvasOpenQueueRequest = isBot
                ? { itemNumber: t.itemNumber, botName: t.botName }
                : t.decision?.id ? { decisionId: t.decision.id } : undefined
              const reachableSession = isIdleSession && canSteerTask(t)
              return (
                <div key={t.id} className={'qRow' + (isDecision ? ' qDecision' : '')}>
                  <div className="qRowMain">
                    <div className="qLeft">
                      <div className="qTitleLine">
                        <SourceChip source={t.source}/>
                        <Badge label={t.label} tone={t.tone}/>
                        {t.source === 'kernel' && t.verifyProfile === 'fast' && <span className="profileTag fast">轻量</span>}
                        {typeof t.priority === 'number' && t.priority > 0 && <span className="pill pillPurple">高优 {t.priority}</span>}
                        <button type="button" className="qTitleBtn" onClick={() => onSelectTask(t.id)}>{taskTitle(t)}</button>
                      </div>
                      <div className="qMetaLine">
                        <span>{t.detail}</span>
                        {t.reworkGuide && <span className="pill pillWarn">已挂返工指引：{t.reworkGuide.text}</span>}
                      </div>
                    </div>
                    <div className="qActs">
                      {isDecision && (
                        <button type="button" className="decideBtn" disabled={busy} onClick={() => onAct('queue', { decisionReq: decideReq, targetTask: t })}>
                          去拍板 ↗
                        </button>
                      )}
                      {isIdleSession && (t.workspace || t.sessionAddress) && (
                        <button type="button" className="btnSm" disabled={busy} onClick={() => onAct('workspace', { targetTask: t })}>
                          跳对话 ↗
                        </button>
                      )}
                      {otherActs.map(a => (
                        <button key={a} type="button" className="btnSm" disabled={busy || !online} onClick={() => onAct(a, { targetTask: t })}>
                          {actionLabel[a]}
                        </button>
                      ))}
                      {canCancel && cancelConfirmId !== t.id && (
                        <button type="button" className="btnDangerSm" disabled={busy || !online} onClick={() => setCancelConfirmId(t.id)}>
                          取消
                        </button>
                      )}
                      {cancelConfirmId === t.id && (
                        <span className="inlineConfirm">
                          <button
                            type="button"
                            className="dangerSolidSm"
                            disabled={busy || !online}
                            onClick={() => { setCancelConfirmId(''); onAct('cancel', { reason: '用户在单项目指挥舱手动取消', targetTask: t }) }}
                          >确认取消</button>
                          <button type="button" className="btnSm" onClick={() => setCancelConfirmId('')}>再想想</button>
                        </span>
                      )}
                    </div>
                  </div>
                  {reachableSession && (
                    <div className="steerRow">
                      <input
                        type="text"
                        className="steerInput"
                        value={steerInputs[t.id] || ''}
                        disabled={Boolean(steerBusy[t.id])}
                        onChange={e => setSteerInputs(prev => ({ ...prev, [t.id]: e.target.value }))}
                        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submitSteer(t, 'steer') }}
                        placeholder="直接给这个空闲临时会话追发一条指令…"
                      />
                      <button
                        type="button"
                        className="btnPrimary"
                        disabled={Boolean(steerBusy[t.id]) || !(steerInputs[t.id] || '').trim()}
                        onClick={() => void submitSteer(t, 'steer')}
                      >{steerBusy[t.id] ? '发送中…' : '发送消息'}</button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {/* Section 3: Delivered / Recently Completed */}
        <div className="secBar">
          <span>三、今日 / 最近已完成（{doneTasks.length} 条 · 今日累计交付 {project.delivered} 单）</span>
          <span>点击任意条目查看完整验货证据</span>
        </div>

        {doneTasks.length === 0 ? (
          <div className="streamEmpty">暂无近期完成记录</div>
        ) : (
          <div className="doneRows">
            {doneTasks.map(t => (
              <button key={t.id} type="button" className="doneRowBtn" onClick={() => onSelectTask(t.id)}>
                <div className="doneRowLeft">
                  <Badge label={t.label} tone={t.tone}/>
                  <SourceChip source={t.source}/>
                  <span className="doneRowTitle">{taskTitle(t)}</span>
                </div>
                <div className="doneRowMeta">
                  {t.branch && <code>{t.branch}</code>}
                  <time>{t.deliveredAt || t.elapsed}</time>
                </div>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

function App() {
  const [state, setState] = useState<CanvasState>()
  const [all, setAll] = useState(false)
  const [showProbes, setShowProbes] = useState(false)
  const [activeProjId, setActiveProjId] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [selected, select] = useState('')
  const [message, notify] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(false)
  const [dispatchOpen, setDispatchOpen] = useState(false)
  const [concurrencyBusy, setConcurrencyBusy] = useState<Record<string, boolean>>({})
  const [nodes, setNodes, rawOnNodesChange] = useNodesState<FlowNode>([])
  const [flow, setFlow] = useState<ReactFlowInstance<FlowNode>>()
  const mainRef = useRef<HTMLDivElement>(null)
  const arrangedRef = useRef<FlowNode[]>([])
  const userMovedRef = useRef(false)
  const generation = useRef(0)
  const syncing = useRef(false)
  const includeProbes = all && showProbes
  const includeProbesRef = useRef(includeProbes)
  includeProbesRef.current = includeProbes

  // Hard lock: drop any position/selection mutation so cards can never drift or overlap.
  const onNodesChange = useCallback((changes: NodeChange<FlowNode>[]) => {
    const safe = changes.filter(c => c.type !== 'position' && c.type !== 'select' && c.type !== 'remove')
    if (safe.length) rawOnNodesChange(safe)
  }, [rawOnNodesChange])

  const load = useCallback(async (force = false, probesOverride?: boolean) => {
    const probes = probesOverride ?? includeProbesRef.current
    if (syncing.current && !force && probesOverride === undefined) return
    syncing.current = true
    const n = ++generation.current
    try {
      const next = await rpc.request(force ? 'canvas.refresh' : 'canvas.getState', { includeProbes: probes })
      if (n !== generation.current) return
      setState(next)
      setFailure(false)
      if (force) notify(next.error || '已同步最新任务')
    } catch {
      if (n === generation.current) setFailure(true)
    } finally {
      if (n === generation.current) syncing.current = false
    }
  }, [])

  useEffect(() => {
    let visible = true
    let timer: number
    const poll = () => {
      clearTimeout(timer)
      void load()
      timer = window.setTimeout(poll, visible && !document.hidden ? 4500 : 30000)
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (visible !== entry.isIntersecting) {
        visible = entry.isIntersecting
        poll()
      }
    })
    observer.observe(document.body)
    document.addEventListener('visibilitychange', poll)
    poll()
    return () => { observer.disconnect(); clearTimeout(timer); document.removeEventListener('visibilitychange', poll) }
  }, [load])

  const prevProbes = useRef(includeProbes)
  useEffect(() => {
    if (prevProbes.current !== includeProbes) {
      prevProbes.current = includeProbes
      void load(false, includeProbes)
    }
  }, [includeProbes, load])

  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(() => notify(''), 3500)
    return () => clearTimeout(timer)
  }, [message])

  useEffect(() => {
    const sub = rpc.on('canvas.focusProject', payload => {
      const nextId = payload?.projectId || null
      setActiveProjId(nextId)
      select('')
      if (!nextId) userMovedRef.current = false
    })
    return () => { sub?.dispose?.() }
  }, [])

  const projects = useMemo(() => state?.projects.filter(p => all || p.active) ?? [], [state, all])
  const railBusiness = useMemo(() => projects.filter(p => !p.isAdhocGroup), [projects])
  const railAdhoc = useMemo(() => state?.projects.find(p => p.isAdhocGroup), [state])
  const focusedProject = useMemo(() =>
    activeProjId ? state?.projects.find(p => p.id === activeProjId) ?? null : null,
  [activeProjId, state])

  useEffect(() => {
    if (activeProjId && state && !state.projects.some(p => p.id === activeProjId)) {
      setActiveProjId(null)
    }
  }, [activeProjId, state])

  const edges = useMemo(() => projects.flatMap(p => swimlaneConnections(p, expanded.has(p.id))), [projects, expanded])
  const selectedProject = state?.projects.find(p => p.tasks.some(t => t.id === selected))
  const task = selectedProject?.tasks.find(t => t.id === selected)

  const kernelOptions = useMemo<KernelOption[]>(() => {
    if (!state) return []
    const seen = new Set<string>()
    const list: KernelOption[] = []
    for (const p of state.projects) {
      if (p.id === 'lane/general' || p.id === 'lane/adhoc' || p.id.startsWith('bot/') || p.id.startsWith('repo/')) continue
      for (const m of p.members) {
        if (m.environment.startsWith('Orca Bot') || m.environment.startsWith('本机') || seen.has(m.id)) continue
        seen.add(m.id)
        list.push({ id: m.id, name: m.name, maxConcurrency: m.maxConcurrency ?? p.maxConcurrency ?? 1 })
      }
    }
    return list.sort((a, b) => a.name.localeCompare(b.name))
  }, [state])

  const toggleExpand = useCallback((projectId: string) => {
    setExpanded(current => {
      const next = new Set(current)
      if (next.has(projectId)) next.delete(projectId)
      else next.add(projectId)
      return next
    })
  }, [])

  const enterProject = useCallback((projectId: string) => {
    setActiveProjId(projectId)
    select('')
  }, [])

  const fitSafeViewport = useCallback((arranged: FlowNode[]) => {
    if (!flow || !arranged.length) return
    const rect = mainRef.current?.getBoundingClientRect()
    const vw = rect?.width || window.innerWidth
    const vh = rect?.height || Math.max(300, window.innerHeight - 90)
    void flow.setViewport(computeSafeViewport(arranged, vw, vh))
  }, [flow])

  const hadNodes = useRef(false)
  const prevFilter = useRef({ all, includeProbes })

  useLayoutEffect(() => {
    if (!flow || activeProjId !== null) return
    const nextArranged = arrange(projects, expanded)
    arrangedRef.current = nextArranged
    setNodes(nextArranged)
    const filterChanged = prevFilter.current.all !== all || prevFilter.current.includeProbes !== includeProbes
    const firstLoad = !hadNodes.current && nextArranged.length > 0
    if (filterChanged) userMovedRef.current = false
    if (firstLoad || filterChanged || !userMovedRef.current) {
      fitSafeViewport(nextArranged)
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (!userMovedRef.current && arrangedRef.current.length > 0) fitSafeViewport(arrangedRef.current)
        })
      }
    }
    hadNodes.current = nextArranged.length > 0
    prevFilter.current = { all, includeProbes }
    if (!task) select('')
  }, [projects, expanded, all, includeProbes, activeProjId, flow, fitSafeViewport, setNodes, task])

  useEffect(() => {
    const el = mainRef.current
    if (!el || !flow || activeProjId !== null || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (!userMovedRef.current && arrangedRef.current.length > 0) {
        fitSafeViewport(arrangedRef.current)
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [flow, activeProjId, fitSafeViewport])

  const setConcurrency = useCallback(async (projectId: string, maxConcurrency: number) => {
    if (concurrencyBusy[projectId]) return
    setConcurrencyBusy(prev => ({ ...prev, [projectId]: true }))
    setState(prev => prev ? {
      ...prev,
      projects: prev.projects.map(p => ({
        ...p,
        maxConcurrency: p.kernelProjectId === projectId ? maxConcurrency : p.maxConcurrency,
        members: p.members.map(m => m.id === projectId ? { ...m, maxConcurrency } : m)
      }))
    } : prev)
    try {
      const res = await rpc.request('canvas.setConcurrency', { projectId, maxConcurrency })
      await load(true)
      notify(res.message)
    } catch (err) {
      await load(true)
      notify(err instanceof Error ? err.message : '并发调整失败，请重试')
    } finally {
      setConcurrencyBusy(prev => {
        const next = { ...prev }
        delete next[projectId]
        return next
      })
    }
  }, [concurrencyBusy, load])

  const act = useCallback(async (action: Operation, opts?: { decisionReq?: CanvasOpenQueueRequest; reason?: string; targetTask?: CanvasTask }) => {
    if (busy) return
    const t = opts?.targetTask ?? task
    setBusy(true)
    try {
      let result: { message: string; opened?: boolean; detail?: string }
      if (action === 'queue') {
        result = await rpc.request('canvas.openQueue', opts?.decisionReq)
      } else if (action === 'chat') {
        result = await rpc.request('canvas.openChat', {
          projectId: t!.projectId,
          botName: t!.botName,
          chatId: t!.chatId
        })
      } else if (action === 'workspace') {
        result = await rpc.request('canvas.openWorkspace', {
          taskId: t!.id,
          projectId: t!.projectId,
          branch: t!.branch || undefined,
          dispatchId: t!.dispatchId || undefined,
          workspace: t!.workspace || undefined
        })
        if (!result.opened && result.detail && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(result.detail).catch(() => {})
        }
      } else {
        result = await rpc.request('canvas.taskAction', {
          taskId: t!.id,
          action,
          ...(opts?.reason ? { reason: opts.reason } : {})
        })
      }
      if (action !== 'queue' && action !== 'workspace') await load(true)
      notify(result.message)
    } catch (err) {
      notify(err instanceof Error ? err.message : '操作未完成，请核对任务状态和内核连接')
      void load()
    } finally { setBusy(false) }
  }, [busy, load, task])

  const handleQuickAdd = useCallback(async (projectId: string, title: string, verifyProfile: VerifyProfile) => {
    try {
      const res = await rpc.request('canvas.quickAdd', { projectId, title, verifyProfile, urgent: true })
      notify(res.message)
      await load(true)
    } catch (err) {
      notify(err instanceof Error ? err.message : '临时插队失败，请核对内核连接')
      throw err
    }
  }, [load])

  const handleSteer = useCallback(async (
    taskId: string,
    text: string,
    opts: { interrupt?: boolean; mode?: 'steer' | 'rework_guide' | 'clear_rework_guide' | 'stop_verify' }
  ) => {
    try {
      const res = await rpc.request('canvas.steerTask', {
        taskId,
        text,
        interrupt: opts.interrupt,
        mode: opts.mode
      })
      notify(res.message)
      if (opts.mode === 'rework_guide' || opts.mode === 'clear_rework_guide') {
        await load(true)
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Steer 发送失败，请核对执行通道')
    }
  }, [load])

  const handleFetchLogs = useCallback(async (t: CanvasTask): Promise<CanvasTaskLogsResult> => {
    return rpc.request('canvas.taskLogs', {
      taskId: t.id,
      dispatchId: t.dispatchId || undefined,
      terminalHandle: t.terminalHandle || undefined,
      workspace: t.workspace || undefined
    })
  }, [])

  const openDecision = useCallback((decisionReq?: CanvasOpenQueueRequest) => {
    void act('queue', { decisionReq })
  }, [act])

  const totals = state?.totals
  const decisionCount = totals?.decisions ?? 0
  const stalledTotal = totals?.stalled ?? 0
  const idle = (state?.projects.length ?? 0) - projects.length
  const online = !!state?.connected && !failure
  const canToggleProbes = all && ((state?.hiddenProbes ?? 0) > 0 || showProbes)

  const contextValue = useMemo(
    () => ({ selectedId: selected, selectTask: select, enterProject, toggleExpand, openDecision, setConcurrency, concurrencyBusy, online }),
    [selected, enterProject, toggleExpand, openDecision, setConcurrency, concurrencyBusy, online]
  )

  return <CanvasContext.Provider value={contextValue}>
    <header>
      <div className="metrics">
        <span className="running"><i/>进行中 <b>{totals?.running ?? '–'}</b></span>
        {stalledTotal > 0 && (
          <span className="decision"><i/>疑似卡住 <b>{stalledTotal}</b></span>
        )}
        <button
          className={decisionCount > 0 ? 'decision decisionActive' : 'decisionQuiet'}
          onClick={() => openDecision()}
          title={decisionCount > 0 ? '打开队列处理待拍板事项' : '打开项目待处理队列'}
        >
          <i/>等你拍板 <b>{totals?.decisions ?? '–'}</b>
        </button>
        <span className="queued"><i/>排队 <b>{totals?.queued ?? '–'}</b></span>
        <span className="done"><i/>今日已交付 <b>{totals?.delivered ?? '–'}</b></span>
      </div>
      <div className="tools">
        <div className="switch">{['活跃项目', '全部项目'].map((name, i) =>
          <button key={name} aria-pressed={all === !!i} onClick={() => {
            const nextAll = !!i
            setAll(nextAll)
            if (!nextAll) setShowProbes(false)
          }}>{name}</button>)}</div>
        {canToggleProbes && (
          <button
            className="probeToggle"
            aria-pressed={showProbes}
            onClick={() => setShowProbes(v => !v)}
            title="默认隐藏系统只读冒烟探测任务，可在此临时展开"
          >含系统冒烟</button>
        )}
        <button
          className="dispatchBtn"
          disabled={!online || !kernelOptions.length}
          onClick={() => setDispatchOpen(true)}
          title="批量下发并行/串行任务或交给内核规划师自动拆单"
        ><Icon name="plus" size={13}/>批量派活</button>
        {activeProjId === null && (
          <button onClick={() => { userMovedRef.current = false; fitSafeViewport(arrange(projects, expanded)) }}><Icon name="fit"/>适配视野</button>
        )}
        <button onClick={() => load(true)}><Icon name="refresh"/>立即刷新</button>
      </div>
      <div className={'sync ' + (online ? 'done' : 'decision')}><i/>{online ? '内核在线' : failure || state ? '内核离线' : '连接中'}
        {!!state?.syncedAt && <time title="上次同步">{clock(state.syncedAt)}</time>}</div>
    </header>

    <div className="cockpitShell">
      {/* Left Project Navigation Rail */}
      <nav className="projectRail" aria-label="项目导航">
        <div className="railHead">
          <span>项目导航</span>
          <span className="railVer">v0.10</span>
        </div>
        <button
          type="button"
          className={'railBtn' + (activeProjId === null ? ' active' : '')}
          onClick={() => { setActiveProjId(null); userMovedRef.current = false }}
        >
          <div className="railTop">
            <span>全部项目总览</span>
            <span className="pill">{(totals?.running ?? 0) + (totals?.decisions ?? 0)} 活</span>
          </div>
          <div className="railMeta">横向泳道画布总览</div>
        </button>

        <div className="railList">
          {railBusiness.map(p => {
            const pulseCls = (p.stalledCount ?? 0) > 0 || p.decisions > 0 ? 'pWarn' : p.running > 0 ? 'pLive' : 'pIdle'
            const metaParts = [
              p.running > 0 ? `运行 ${p.running}` : '',
              p.decisions > 0 ? `拍板 ${p.decisions}` : '',
              p.queued > 0 ? `排队 ${p.queued}` : ''
            ].filter(Boolean)
            return (
              <button
                key={p.id}
                type="button"
                className={'railBtn' + (activeProjId === p.id ? ' active' : '')}
                onClick={() => enterProject(p.id)}
              >
                <div className="railTop">
                  <span className="railName" title={p.name}>{p.name}</span>
                  <span className={'pulseDot ' + pulseCls}/>
                </div>
                <div className="railMeta">
                  <span>{metaParts.length ? metaParts.join(' · ') : (p.delivered > 0 ? `今日交付 ${p.delivered}` : '空闲')}</span>
                  {p.kernelProjectId && <span>并发 {p.maxConcurrency ?? 1}</span>}
                </div>
              </button>
            )
          })}
        </div>

        {railAdhoc && (
          <div className="railAdhocWrap">
            <button
              type="button"
              className={'railBtn' + (activeProjId === railAdhoc.id ? ' active' : '')}
              onClick={() => enterProject(railAdhoc.id)}
            >
              <div className="railTop">
                <span className="railName">⚡ {railAdhoc.name}</span>
                <span className={'pulseDot ' + (railAdhoc.running > 0 ? 'pLive' : 'pIdle')}/>
              </div>
              <div className="railMeta">
                <span>临时会话 {railAdhoc.tasks.length}</span>
              </div>
            </button>
          </div>
        )}
      </nav>

      {/* Right Main Area: Overview Canvas OR Single-Project Cockpit */}
      <main ref={mainRef}>
        {focusedProject ? (
          <SingleProjectCockpit
            project={focusedProject}
            online={online}
            busy={busy}
            concurrencyBusy={concurrencyBusy}
            onBack={() => { setActiveProjId(null); userMovedRef.current = false }}
            onSelectTask={select}
            onSetConcurrency={(pid, n) => void setConcurrency(pid, n)}
            onOpenDispatch={() => setDispatchOpen(true)}
            onAct={(action, opts) => void act(action, opts)}
            onQuickAdd={handleQuickAdd}
            onSteer={handleSteer}
            onFetchLogs={handleFetchLogs}
            notify={notify}
          />
        ) : (
          <>
            <ReactFlow<FlowNode>
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              defaultViewport={{ x: 16, y: 16, zoom: 0.7 }}
              onNodesChange={onNodesChange}
              onInit={setFlow}
              onMoveStart={event => { if (event) userMovedRef.current = true }}
              onNodeClick={(_, node) => {
                if (node.type === 'task') select(node.data.task.id)
                else if (node.type === 'overflow') toggleExpand(node.data.projectId)
                else select('')
              }}
              onPaneClick={() => select('')}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable={false}
              panOnDrag={true}
              edgesFocusable={false}
              deleteKeyCode={null}
              minZoom={0.2}
              maxZoom={1.8}
              ariaLabelConfig={aria}
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={24} size={1} color="var(--dots)"/>
              <Controls position="bottom-right" showInteractive={false} orientation="horizontal" style={{ right: 126, bottom: 10 }}/>
              <MiniMap<FlowNode>
                position="bottom-right"
                pannable
                zoomable
                style={{ width: 106, height: 62, right: 10, bottom: 10 }}
                bgColor="color-mix(in srgb, var(--surface) 84%, transparent)"
                maskColor="color-mix(in srgb, var(--base) 68%, transparent)"
                maskStrokeColor="var(--sub)"
                maskStrokeWidth={1.5}
                nodeColor={n => n.type === 'task'
                  ? 'var(--map-' + n.data.task.tone + ')'
                  : n.type === 'delivered' ? 'var(--map-done)'
                  : n.type === 'overflow' ? 'var(--map-queued)'
                  : 'var(--line)'}
              />
            </ReactFlow>
            {!projects.length && <div className="blank">{failure ? '同步失败，请重试' : !state ? '正在同步内核任务…' : state.error || '暂无活跃业务任务'}</div>}
          </>
        )}

        {(message || failure || (state?.error && projects.length > 0)) && <output>{message || (failure ? '同步失败，保留上次数据' : state?.error)}</output>}
        {task && selectedProject && <Drawer task={task} project={selectedProject} close={() => select('')} act={act} disabled={busy} offline={!online}/>}
        {dispatchOpen && kernelOptions.length > 0 && (
          <DispatchModal
            options={kernelOptions}
            defaultProjectId={focusedProject?.kernelProjectId || selectedProject?.kernelProjectId || projects.find(p => p.kernelProjectId)?.kernelProjectId || kernelOptions[0].id}
            onClose={() => setDispatchOpen(false)}
            onSetConcurrency={(pid, n) => void setConcurrency(pid, n)}
            concurrencyBusy={concurrencyBusy}
            onDispatched={msg => { notify(msg); void load(true) }}
          />
        )}
      </main>
    </div>

    {idle > 0 && activeProjId === null && <footer><button onClick={() => setAll(true)}>展开空闲项目（{idle}）⌃</button>
      <span>{state?.projects.filter(p => !p.active).map(p => p.name).join('　·　')}</span></footer>}
  </CanvasContext.Provider>
}
createRoot(document.getElementById('canvas')!).render(<App/>)
