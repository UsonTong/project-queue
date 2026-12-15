import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Background, Controls, Handle, MiniMap, Position, ReactFlow, useNodesState,
  type NodeChange, type NodeProps, type ReactFlowInstance } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import './canvas.css'
import type {
  CanvasAction, CanvasCheckItem, CanvasOpenQueueRequest, CanvasProject,
  CanvasSource, CanvasState, CanvasTask
} from './protocol'
import { swimlaneConnections } from './canvas-edges'
import { arrange, computeSafeViewport, type DeliveredNode, type FlowNode, type GroupNode,
  type OverflowNode, type TaskNode } from './canvas-layout'

const stages = ['派发', '编码', '验收', '审查', '交付']
const actionLabel: Record<CanvasAction, string> = { pause: '暂停', resume: '恢复', defer: '排到队尾', cancel: '取消任务' }
const sourceLabel: Record<CanvasSource, string> = { kernel: '内核', ut: 'UT', project: '项目' }
const kindLabel: Record<string, string> = { backend: '后端', frontend: '前端', general: '通用', test: '测试' }
const checkStatusText: Record<CanvasCheckItem['status'], string> = {
  passed: '通过', failed: '未通过', skipped: '未运行', unknown: '未知'
}
const clock = (at: number) => new Date(at).toTimeString().slice(0, 8)
const shortHash = (hash?: string) => hash ? (hash.length > 10 ? hash.slice(0, 8) : hash) : ''
const rpc = window.orca.plugin

type CanvasContextValue = {
  selectedId: string
  selectTask: (id: string) => void
  toggleExpand: (projectId: string) => void
  openDecision: (req?: CanvasOpenQueueRequest) => void
  setConcurrency: (projectId: string, maxConcurrency: number) => void
  concurrencyBusy: Record<string, boolean>
  online: boolean
}
const CanvasContext = createContext<CanvasContextValue>({
  selectedId: '',
  selectTask: () => {},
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
  terminal: 'M4 17l6-5-6-5 M12 19h8'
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
  if (t.source && t.source !== 'kernel') return t.detail || t.label
  if (t.status === 'paused') return '已暂挂 · 暂无需你操作'
  if (t.tone === 'running') {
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

function Group({ data: { project: p, headerWidth } }: NodeProps<GroupNode>) {
  const { setConcurrency, concurrencyBusy, online } = useContext(CanvasContext)
  const environments = [...new Set(p.members.map(m => m.environment))]
  const hasActive = p.running > 0 || p.decisions > 0 || p.tasks.some(t => t.backgroundHandled)
  const envTooltip = `${p.name}（执行环境：${environments.join(' / ')}）`
  const kernelId = p.kernelProjectId
  const curConc = p.maxConcurrency ?? 1
  const concOptions = curConc > 3 ? [1, 2, 3, curConc] : [1, 2, 3]
  const concDisabled = !online || (kernelId ? Boolean(concurrencyBusy[kernelId]) : true)

  return <div className={'lane ' + (hasActive ? 'laneActive' : 'laneQuiet')}>
    <div className="laneHead" style={{ width: headerWidth }} title={envTooltip}>
      <div className="laneTitle">
        <Icon name="project" size={15}/>
        <strong title={envTooltip}>{p.name}</strong>
      </div>
      <div className="laneStats">
        <span className={p.running ? 'stat running' : 'stat muted'}><i/>进行中 <b>{p.running}</b></span>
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
  const subNote = isBackground ? t.backgroundNote : (isBot && t.tone === 'running' && t.spec?.doneMeans ? t.spec.doneMeans : '')
  const rawModelText = t.model || t.provider || (isBot ? '' : isBackground ? '后台跟进中' : t.status === 'paused' ? '已暂挂' : '模型分配中')
  const modelText = rawModelText && rawModelText.trim().toLowerCase() !== srcText.trim().toLowerCase() ? rawModelText : ''
  return <article className={'card focus ' + t.tone + (isBackground ? ' isBackground' : '') + (active ? ' isSelected' : '')}>
    <Handle type="target" position={Position.Left}/>
    <div className="line">
      <Badge label={t.label} tone={t.tone}/>
      <small><Icon name="time" size={12}/>{t.elapsed}</small>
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
  act: (action: Operation, opts?: { decisionReq?: CanvasOpenQueueRequest; reason?: string }) => void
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

  return <aside className={t.tone + (t.backgroundHandled ? ' isBackground' : '')}>
    <div className="line">
      <div className="drawerBadges">
        <Badge label={t.label} tone={t.tone}/>
        <SourceChip source={t.source}/>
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

    <div className="actions drawerActions">
      {showDecideBtn && (
        <button className="primaryDecide" disabled={disabled} onClick={() => act('queue', { decisionReq: decideReq })}>
          去拍板 ↗
        </button>
      )}
      {canOpenWorkspace && (
        <button disabled={disabled} onClick={() => act('workspace')}>
          <Icon name="terminal" size={13}/>打开工作区/终端
        </button>
      )}
      <button disabled={disabled} onClick={() => act('chat')}>
        {t.source === 'ut' ? '打开 UT 对话 ↗' : '打开项目对话 ↗'}
      </button>
      {nonCancelActions.map(a => (
        <button key={a} disabled={disabled || offline} onClick={() => act(a)}>{actionLabel[a]}</button>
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
            onClick={() => { setConfirmCancel(false); act('cancel', { reason: '用户在任务画布手动取消' }) }}
          >确认取消</button>
          <button disabled={disabled} onClick={() => setConfirmCancel(false)}>再想想</button>
        </div>
      </div>
    )}

    <Steps task={t}/>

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
        ['最近心跳', t.heartbeat ? clock(t.heartbeat) : ''],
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
        ? { projectId: selected.id, mode: 'list', tasks: parsedTasks, sequential, kind }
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
                rows={6}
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

function App() {
  const [state, setState] = useState<CanvasState>()
  const [all, setAll] = useState(false)
  const [showProbes, setShowProbes] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [selected, select] = useState('')
  const [message, notify] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(false)
  const [dispatchOpen, setDispatchOpen] = useState(false)
  const [concurrencyBusy, setConcurrencyBusy] = useState<Record<string, boolean>>({})
  const [nodes, setNodes, rawOnNodesChange] = useNodesState<FlowNode>([])
  const [flow, setFlow] = useState<ReactFlowInstance<FlowNode>>()
  const mainRef = useRef<HTMLElement>(null)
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

  const projects = useMemo(() => state?.projects.filter(p => all || p.active) ?? [], [state, all])
  const edges = useMemo(() => projects.flatMap(p => swimlaneConnections(p, expanded.has(p.id))), [projects, expanded])
  const selectedProject = projects.find(p => p.tasks.some(t => t.id === selected))
  const task = selectedProject?.tasks.find(t => t.id === selected)

  const kernelOptions = useMemo<KernelOption[]>(() => {
    if (!state) return []
    const seen = new Set<string>()
    const list: KernelOption[] = []
    for (const p of state.projects) {
      if (p.id === 'lane/general' || p.id.startsWith('bot/') || p.id.startsWith('repo/')) continue
      for (const m of p.members) {
        if (m.environment.startsWith('Orca Bot') || seen.has(m.id)) continue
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
    if (!flow) return
    // Always apply fresh deterministic layout coordinates from arrange(); never retain dragged positions.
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
  }, [projects, expanded, all, includeProbes, flow, fitSafeViewport, setNodes, task])

  useEffect(() => {
    const el = mainRef.current
    if (!el || !flow || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (!userMovedRef.current && arrangedRef.current.length > 0) {
        fitSafeViewport(arrangedRef.current)
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [flow, fitSafeViewport])

  const setConcurrency = useCallback(async (projectId: string, maxConcurrency: number) => {
    if (concurrencyBusy[projectId]) return
    setConcurrencyBusy(prev => ({ ...prev, [projectId]: true }))
    // Optimistic update for instant feedback.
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

  const act = useCallback(async (action: Operation, opts?: { decisionReq?: CanvasOpenQueueRequest; reason?: string }) => {
    if (busy) return
    setBusy(true)
    try {
      let result: { message: string; opened?: boolean; detail?: string }
      if (action === 'queue') {
        result = await rpc.request('canvas.openQueue', opts?.decisionReq)
      } else if (action === 'chat') {
        result = await rpc.request('canvas.openChat', {
          projectId: task!.projectId,
          botName: task!.botName,
          chatId: task!.chatId
        })
      } else if (action === 'workspace') {
        result = await rpc.request('canvas.openWorkspace', {
          taskId: task!.id,
          projectId: task!.projectId,
          branch: task!.branch || undefined,
          dispatchId: task!.dispatchId || undefined,
          workspace: task!.workspace || undefined
        })
        if (!result.opened && result.detail && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(result.detail).catch(() => {})
        }
      } else {
        result = await rpc.request('canvas.taskAction', {
          taskId: task!.id,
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

  const openDecision = useCallback((decisionReq?: CanvasOpenQueueRequest) => {
    void act('queue', { decisionReq })
  }, [act])

  const totals = state?.totals
  const decisionCount = totals?.decisions ?? 0
  const idle = (state?.projects.length ?? 0) - projects.length
  const online = !!state?.connected && !failure
  const canToggleProbes = all && ((state?.hiddenProbes ?? 0) > 0 || showProbes)

  const contextValue = useMemo(
    () => ({ selectedId: selected, selectTask: select, toggleExpand, openDecision, setConcurrency, concurrencyBusy, online }),
    [selected, toggleExpand, openDecision, setConcurrency, concurrencyBusy, online]
  )

  return <CanvasContext.Provider value={contextValue}>
    <header>
      <div className="metrics">
        <span className="running"><i/>进行中 <b>{totals?.running ?? '–'}</b></span>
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
        <button onClick={() => { userMovedRef.current = false; fitSafeViewport(arrange(projects, expanded)) }}><Icon name="fit"/>适配视野</button>
        <button onClick={() => load(true)}><Icon name="refresh"/>立即刷新</button>
      </div>
      <div className={'sync ' + (online ? 'done' : 'decision')}><i/>{online ? '内核在线' : failure || state ? '内核离线' : '连接中'}
        {!!state?.syncedAt && <time title="上次同步">{clock(state.syncedAt)}</time>}</div>
    </header>
    <main ref={mainRef}>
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
      {(message || failure || (state?.error && projects.length > 0)) && <output>{message || (failure ? '同步失败，保留上次数据' : state?.error)}</output>}
      {task && selectedProject && <Drawer task={task} project={selectedProject} close={() => select('')} act={act} disabled={busy} offline={!online}/>}
      {dispatchOpen && kernelOptions.length > 0 && (
        <DispatchModal
          options={kernelOptions}
          defaultProjectId={selectedProject?.kernelProjectId || projects.find(p => p.kernelProjectId)?.kernelProjectId || kernelOptions[0].id}
          onClose={() => setDispatchOpen(false)}
          onSetConcurrency={(pid, n) => void setConcurrency(pid, n)}
          concurrencyBusy={concurrencyBusy}
          onDispatched={msg => { notify(msg); void load(true) }}
        />
      )}
    </main>
    {idle > 0 && <footer><button onClick={() => setAll(true)}>展开空闲项目（{idle}）⌃</button>
      <span>{state?.projects.filter(p => !p.active).map(p => p.name).join('　·　')}</span></footer>}
  </CanvasContext.Provider>
}
createRoot(document.getElementById('canvas')!).render(<App/>)
