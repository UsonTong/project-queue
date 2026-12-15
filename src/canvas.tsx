import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Background, Controls, Handle, MiniMap, Position, ReactFlow, useNodesState,
  type NodeChange, type NodeProps, type ReactFlowInstance } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import './canvas.css'
import type { CanvasAction, CanvasProject, CanvasState, CanvasTask } from './protocol'
import { swimlaneConnections } from './canvas-edges'
import { arrange, computeSafeViewport, type DeliveredNode, type FlowNode, type GroupNode,
  type OverflowNode, type TaskNode } from './canvas-layout'

const stages = ['派发', '编码', '验收', '审查', '交付']
const actionLabel: Record<CanvasAction, string> = { pause: '暂停', resume: '恢复', defer: '排到队尾' }
const clock = (at: number) => new Date(at).toTimeString().slice(0, 8)
const rpc = window.orca.plugin

type CanvasContextValue = {
  selectedId: string
  selectTask: (id: string) => void
  toggleExpand: (projectId: string) => void
  openDecision: (decisionId?: string) => void
}
const CanvasContext = createContext<CanvasContextValue>({
  selectedId: '',
  selectTask: () => {},
  toggleExpand: () => {},
  openDecision: () => {}
})

const icons = {
  fit: 'M3 9V4h5 M16 4h5v5 M21 15v5h-5 M8 20H3v-5 M9 9h6v6H9z',
  refresh: 'M20 10a8 8 0 1 0-1 7 M20 4v6h-6',
  project: 'M3 6a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z',
  close: 'M5 5l14 14 M19 5 5 19',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2',
  check: 'M5 13l4 4L19 7'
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

function Group({ data: { project: p, headerWidth } }: NodeProps<GroupNode>) {
  const environments = [...new Set(p.members.map(m => m.environment))]
  const hasActive = p.running > 0 || p.decisions > 0 || p.tasks.some(t => t.backgroundHandled)
  const envTooltip = `${p.name}（执行环境：${environments.join(' / ')}）`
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

function Task({ data: { task: t, tier, queueIndex, showRepo } }: NodeProps<TaskNode>) {
  const { selectedId, openDecision } = useContext(CanvasContext)
  const active = selectedId === t.id

  if (tier === 'compact') {
    const compactLabel = queueIndex
      ? (t.status === 'rework_queued' ? `返工 #${queueIndex}` : `排队 #${queueIndex}`)
      : t.label
    return <article className={'card compact ' + t.tone + (active ? ' isSelected' : '')}>
      <Handle type="target" position={Position.Left}/>
      <div className="line compactHead">
        <Badge label={compactLabel} tone={t.tone}/>
        <small>{t.elapsed}</small>
      </div>
      <h3 className="compactTitle" title={t.title}>{taskTitle(t)}</h3>
      <Handle type="source" position={Position.Right}/>
    </article>
  }

  const isDecision = t.tone === 'decision'
  const isBackground = t.backgroundHandled === true
  const headline = liveActivityText(t)
  const subNote = isBackground ? t.backgroundNote : ''
  const modelText = t.model || t.provider || (isBackground ? '后台跟进中' : t.status === 'paused' ? '已暂挂' : '模型分配中')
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
        <code className="modelChip">{modelText}</code>
        {showRepo && <small className="repoTag">{t.projectId}</small>}
      </div>
      {isDecision && (
        <button
          type="button"
          className="decideBtn nopan nodrag"
          onClick={e => { e.stopPropagation(); openDecision(t.decision?.id) }}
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

type Operation = CanvasAction | 'chat' | 'queue'
function Drawer({ task: t, project, close, act, disabled, offline }: {
  task: CanvasTask; project: CanvasProject; close: () => void; act: (action: Operation, decisionId?: string) => void; disabled: boolean; offline: boolean
}) {
  const member = project.members.find(m => m.id === t.projectId) ?? project.members[0]
  const isDecision = t.tone === 'decision'
  const showDecideBtn = isDecision || project.decisions > 0
  return <aside className={t.tone + (t.backgroundHandled ? ' isBackground' : '')}>
    <div className="line">
      <Badge label={t.label} tone={t.tone}/>
      <button onClick={close} aria-label="关闭详情"><Icon name="close"/></button>
    </div>
    <h2 title={t.title}>{taskTitle(t)}</h2>
    <p className="drawerSub">{member.name} · 已用时 {t.elapsed}</p>

    <div className="liveBox drawerLive multiline">
      <i/>
      <div className="liveText">
        <span>{liveActivityText(t)}</span>
        {t.backgroundNote && <p className="liveSub">{t.backgroundNote}</p>}
      </div>
    </div>

    <div className="actions drawerActions">
      {showDecideBtn && (
        <button className="primaryDecide" disabled={disabled} onClick={() => act('queue', t.decision?.id)}>
          去拍板 ↗
        </button>
      )}
      <button disabled={disabled} onClick={() => act('chat')}>打开项目对话 ↗</button>
      {t.actions.map(a => (
        <button key={a} disabled={disabled || offline} onClick={() => act(a)}>{actionLabel[a]}</button>
      ))}
    </div>

    <Steps task={t}/>

    {t.decision && (
      <section className="decisionCardBox">
        <h4>{isDecision ? '待拍板详情' : '关联原决策卡（后台处理中）'}</h4>
        <p className="decisionQuestion">{t.decision.question || t.decision.reason}</p>
        {t.decision.options.length > 0 && (
          <div className="decisionOpts">
            {t.decision.options.map((opt, i) => <span key={i} className="decisionOpt">{opt}</span>)}
          </div>
        )}
      </section>
    )}

    <h4>最近动态</h4>
    {t.events.length
      ? t.events.map((event, i) => <div className="event" key={i}><time title={new Date(event.at).toLocaleString('zh-CN')}>{clock(event.at)}</time><span>{event.text}</span></div>)
      : <p className="drawerSub">尚无动态记录</p>}

    <details className="techDetails">
      <summary>技术详情（执行环境、分支与编号）</summary>
      <dl>{[
        ['执行环境', member.environment],
        ['当前模型', [t.provider, t.model].filter(Boolean).join(' · ')],
        ['分支', t.branch],
        ['提交', t.headCommit],
        ['最近心跳', t.heartbeat ? clock(t.heartbeat) : ''],
        ['任务编号', t.id]
      ].map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value || '暂无'}</dd></div>)}</dl>
    </details>
  </aside>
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
  const [nodes, setNodes, rawOnNodesChange] = useNodesState<FlowNode>([])
  const [flow, setFlow] = useState<ReactFlowInstance<FlowNode>>()
  const mainRef = useRef<HTMLElement>(null)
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

  const toggleExpand = useCallback((projectId: string) => {
    setExpanded(current => {
      const next = new Set(current)
      if (next.has(projectId)) next.delete(projectId)
      else next.add(projectId)
      return next
    })
  }, [])

  const fitSafeViewport = useCallback((arranged: FlowNode[]) => {
    if (!flow) return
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
    setNodes(nextArranged)
    const filterChanged = prevFilter.current.all !== all || prevFilter.current.includeProbes !== includeProbes
    const firstLoad = !hadNodes.current && nextArranged.length > 0
    if (firstLoad || filterChanged) {
      fitSafeViewport(nextArranged)
    }
    hadNodes.current = nextArranged.length > 0
    prevFilter.current = { all, includeProbes }
    if (!task) select('')
  }, [projects, expanded, all, includeProbes, flow, fitSafeViewport, setNodes, task])

  const act = useCallback(async (action: Operation, decisionId?: string) => {
    if (busy) return
    setBusy(true)
    try {
      const result = action === 'queue'
        ? await rpc.request('canvas.openQueue', decisionId ? { decisionId } : undefined)
        : action === 'chat'
          ? await rpc.request('canvas.openChat', { projectId: task!.projectId })
          : await rpc.request('canvas.taskAction', { taskId: task!.id, action })
      if (action !== 'queue') await load(true)
      notify(result.message)
    } catch {
      notify('操作未完成，请核对任务状态和内核连接')
      void load()
    } finally { setBusy(false) }
  }, [busy, load, task])

  const openDecision = useCallback((decisionId?: string) => {
    void act('queue', decisionId)
  }, [act])

  const contextValue = useMemo(
    () => ({ selectedId: selected, selectTask: select, toggleExpand, openDecision }),
    [selected, toggleExpand, openDecision]
  )
  const totals = state?.totals
  const decisionCount = totals?.decisions ?? 0
  const idle = (state?.projects.length ?? 0) - projects.length
  const online = !!state?.connected && !failure
  const canToggleProbes = all && ((state?.hiddenProbes ?? 0) > 0 || showProbes)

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
        <button onClick={() => fitSafeViewport(arrange(projects, expanded))}><Icon name="fit"/>适配视野</button>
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
        onNodesChange={onNodesChange}
        onInit={setFlow}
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
    </main>
    {idle > 0 && <footer><button onClick={() => setAll(true)}>展开空闲项目（{idle}）⌃</button>
      <span>{state?.projects.filter(p => !p.active).map(p => p.name).join('　·　')}</span></footer>}
  </CanvasContext.Provider>
}
createRoot(document.getElementById('canvas')!).render(<App/>)
