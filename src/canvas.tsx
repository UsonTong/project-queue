import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Background, Controls, Handle, MiniMap, Position, ReactFlow, useNodesState,
  type NodeProps, type ReactFlowInstance } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import './canvas.css'
import type { CanvasAction, CanvasProject, CanvasState, CanvasTask } from './protocol'
import { connections, taskId } from './canvas-edges'
import { arrange, gap, groupId, stride, type FlowNode, type GroupNode, type TaskNode } from './canvas-layout'

const stages = ['派发', '编码', '验收', '审查', '交付']
const actionLabel = { pause: '暂停', resume: '恢复', defer: '排到队尾' }
const clock = (at: number) => new Date(at).toTimeString().slice(0, 8)
const rpc = window.orca.plugin
const icons = {
  align: 'M3 4h7v6H3z M14 4h7v6h-7z M3 14h7v6H3z M14 14h7v6h-7z',
  fit: 'M3 9V4h5 M16 4h5v5 M21 15v5h-5 M8 20H3v-5 M9 9h6v6H9z',
  refresh: 'M20 10a8 8 0 1 0-1 7 M20 4v6h-6',
  project: 'M3 6a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z',
  close: 'M5 5l14 14 M19 5 5 19',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2'
}
function Icon({ name }: { name: keyof typeof icons }) {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={icons[name]} /></svg>
}
function Steps({ task }: { task: CanvasTask }) {
  return <div className="steps">{stages.map((s, i) =>
    <span key={s} className={i < task.step ? 'reached' : ''} aria-current={i + 1 === task.step ? 'step' : undefined}>{s}</span>)}</div>
}
function Group({ data: { project: p } }: NodeProps<GroupNode>) {
  const environments = [...new Set(p.members.map(m => m.environment))]
  return <div className="group">
    <div className="groupName"><Icon name="project"/><strong title={p.name}>{p.name}</strong><code>{environments.join(' / ')}</code></div>
    <div className="summary">进行中 <b>{p.running}</b>　排队 <b>{p.queued}</b>　今日已交付 <b>{p.delivered}</b>
      {!!p.decisions && <span>　待决策 {p.decisions}</span>}</div>
    {!p.tasks.length && <div className="emptyGroup">暂无任务</div>}
  </div>
}
function Badge({ task }: { task: CanvasTask }) {
  return <span className="badge"><i/>{task.label}</span>
}
function taskTitle(t: CanvasTask) {
  return t.id.startsWith('probe-') && t.title === 'Read-only pilot smoke probe'
    ? t.projectId + ' 只读冒烟测试' : t.title
}
function Task({ data: { task: t } }: NodeProps<TaskNode>) {
  return <article className={t.tone}>
    <Handle type="target" position={Position.Top}/>
    <div className="line"><Badge task={t}/><small><Icon name="time"/>{t.elapsed}</small></div>
    <h3 title={t.title}>{taskTitle(t)}</h3>
    <div className="detail" title={t.detail}>{t.detail}</div>
    <Steps task={t}/>
    <div className="line"><code>{t.model || t.provider || (t.tone === 'queued' ? '模型待分配' : '未记录模型')}</code><small>#{t.id.slice(0, 8)}</small></div>
    <Handle type="source" position={Position.Bottom}/>
  </article>
}
const nodeTypes = { project: Group, task: Task }
const aria = {
  'controls.zoomIn.ariaLabel': '放大', 'controls.zoomOut.ariaLabel': '缩小', 'controls.fitView.ariaLabel': '适配视野',
  'controls.ariaLabel': '画布控制', 'minimap.ariaLabel': '缩略图', 'handle.ariaLabel': '连接点',
  'node.a11yDescription.default': '按回车键查看任务，使用方向键移动。', 'edge.a11yDescription.default': '任务流转',
  'node.a11yDescription.ariaLiveMessage': ({ x, y }: { x: number; y: number }) => '移动至 ' + x + '，' + y
}
type Operation = CanvasAction | 'chat' | 'queue'
function Drawer({ task: t, project, close, act, disabled, offline }: {
  task: CanvasTask; project: CanvasProject; close: () => void; act: (action: Operation) => void; disabled: boolean; offline: boolean
}) {
  const member = project.members.find(m => m.id === t.projectId)!
  return <aside className={t.tone}>
    <div className="line"><Badge task={t}/><button onClick={close} aria-label="关闭详情"><Icon name="close"/></button></div>
    <h2 title={t.title}>{taskTitle(t)}</h2><p>{member.name} · {member.environment}</p>
    <Steps task={t}/><div className="dynamic">{t.detail}</div>
    <dl>{[['当前模型', [t.provider, t.model].filter(Boolean).join(' · ')], ['分支', t.branch],
      ['提交', t.headCommit], ['耗时', t.elapsed], ['最近心跳', t.heartbeat ? clock(t.heartbeat) : ''], ['任务编号', t.id]]
      .map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value || '暂无'}</dd></div>)}</dl>
    <div className="actions">
      {t.actions.map(a => <button key={a} disabled={disabled || offline} onClick={() => act(a)}>{actionLabel[a]}</button>)}
      {(t.tone === 'decision' || project.decisions > 0) && <button disabled={disabled} onClick={() => act('queue')}>去队列处理决策卡</button>}
      <button disabled={disabled} onClick={() => act('chat')}>打开项目对话 ↗</button>
    </div>
    <h4>最近事件</h4>
    {t.events.length ? t.events.map((event, i) => <div className="event" key={i}><time title={new Date(event.at).toLocaleString('zh-CN')}>{clock(event.at)}</time>{event.text}</div>) : <p>尚无事件记录</p>}
  </aside>
}

function App() {
  const [state, setState] = useState<CanvasState>()
  const [all, setAll] = useState(false)
  const [selected, select] = useState('')
  const [message, notify] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(false)
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>([])
  const [flow, setFlow] = useState<ReactFlowInstance<FlowNode>>()
  const generation = useRef(0)
  const syncing = useRef(false)
  const load = useCallback(async (force = false) => {
    if (syncing.current && !force) return
    syncing.current = true
    const n = ++generation.current
    try {
      const next = await rpc.request(force ? 'canvas.refresh' : 'canvas.getState')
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
  useEffect(() => {
    const timer = window.setTimeout(() => notify(''), 3500)
    return () => clearTimeout(timer)
  }, [message])
  const projects = useMemo(() => state?.projects.filter(p => all || p.active) ?? [], [state, all])
  const edges = useMemo(() => projects.flatMap(connections), [projects])
  const selectedProject = projects.find(p => p.tasks.some(t => t.id === selected))
  const task = selectedProject?.tasks.find(t => t.id === selected)
  const previous = useRef(new Set<string>())
  const filter = useRef(all)
  function align(reset: boolean) {
    const columns = Math.min(projects.length || 1, Math.max(1, Math.floor(window.innerWidth / 370)))
    const zoom = Math.min(1, (window.innerWidth - 26) / (columns * stride - gap))
    setNodes(arrange(projects, columns))
    if (reset) void flow?.setViewport({ x: (window.innerWidth - (columns * stride - gap) * zoom) / 2, y: 18, zoom })
  }
  useLayoutEffect(() => {
    if (!flow) return
    const groups = new Map(projects.map(p => [groupId(p), p]))
    const tasks = new Map(projects.flatMap(p => p.tasks.map(t => [taskId(t), t] as const)))
    const ids = new Set([...groups.keys(), ...tasks.keys()])
    const reset = !previous.current.size || filter.current !== all
    if (reset || [...ids].some(id => !previous.current.has(id))) align(reset)
    else setNodes(current => current.filter(n => ids.has(n.id)).map(n => n.type === 'task'
      ? { ...n, data: { task: tasks.get(n.id)! } } : { ...n, data: { project: groups.get(n.id)! } }))
    previous.current = ids
    filter.current = all
    if (!task) select('')
  }, [projects, flow])
  async function act(action: Operation) {
    if (busy) return
    setBusy(true)
    try {
      const result = action === 'queue' ? await rpc.request('canvas.openQueue')
        : action === 'chat' ? await rpc.request('canvas.openChat', { projectId: task!.projectId })
        : await rpc.request('canvas.taskAction', { taskId: task!.id, action })
      await load(true)
      notify(result.message)
    } catch {
      notify('操作未完成，请核对任务状态和内核连接')
      void load()
    } finally { setBusy(false) }
  }
  const totals = state?.totals
  const idle = (state?.projects.length ?? 0) - projects.length
  const online = !!state?.connected && !failure
  return <>
    <header>
      <div className="metrics">
        <span className="running"><i/>运行/验收 <b>{totals?.running ?? '–'}</b></span>
        <span className="queued"><i/>排队 <b>{totals?.queued ?? '–'}</b></span>
        <button className="decision" onClick={() => act('queue')} title="去队列处理决策卡"><i/>待决策 <b>{totals?.decisions ?? '–'}</b></button>
        <span className="done"><i/>今日已交付 <b>{totals?.delivered ?? '–'}</b></span>
      </div>
      <div className="tools">
        <div className="switch">{['活跃项目', '全部项目'].map((name, i) =>
          <button key={name} aria-pressed={all === !!i} onClick={() => setAll(!!i)}>{name}</button>)}</div>
        <button onClick={() => align(true)}><Icon name="align"/>自动对齐</button>
        <button onClick={() => flow?.fitView({ padding: 0.07, duration: 280 })}><Icon name="fit"/>适配视野</button>
        <button onClick={() => load(true)}><Icon name="refresh"/>立即刷新</button>
      </div>
      <div className={'sync ' + (online ? 'done' : 'decision')}><i/>{online ? '内核在线' : failure || state ? '内核离线' : '连接中'}
        {!!state?.syncedAt && <time title="上次同步">{clock(state.syncedAt)}</time>}</div>
    </header>
    <main>
      <ReactFlow<FlowNode> nodes={nodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={onNodesChange}
        onInit={setFlow}
        onNodeClick={(_, node) => select(node.type === 'task' ? node.data.task.id : '')}
        onPaneClick={() => select('')} nodesConnectable={false} edgesFocusable={false} deleteKeyCode={null}
        minZoom={0.04} maxZoom={2} ariaLabelConfig={aria} proOptions={{ hideAttribution: true }}>
        <Background gap={20} size={1.1} color="var(--dots)"/>
        <Controls showInteractive={false} orientation="horizontal"/>
        <MiniMap<FlowNode> pannable zoomable style={{ width: 124, height: 82 }}
          bgColor="var(--surface)" maskColor="color-mix(in srgb, var(--base) 68%, transparent)"
          maskStrokeColor="var(--sub)" maskStrokeWidth={2} nodeColor={n => n.type === 'task' ? 'var(--map-' + n.data.task.tone + ')' : 'var(--line)'}/>
      </ReactFlow>
      {!projects.length && <div className="blank">{failure ? '同步失败，请重试' : !state ? '正在同步内核任务…' : state.error || '暂无活跃任务'}</div>}
      {(message || failure || (state?.error && projects.length > 0)) && <output>{message || (failure ? '同步失败，保留上次数据' : state?.error)}</output>}
      {task && selectedProject && <Drawer task={task} project={selectedProject} close={() => select('')} act={act} disabled={busy} offline={!online}/>}
    </main>
    {idle > 0 && <footer><button onClick={() => setAll(true)}>展开空闲项目（{idle}）⌃</button>
      <span>{state?.projects.filter(p => !p.active).map(p => p.name).join('　·　')}</span></footer>}
  </>
}
createRoot(document.getElementById('canvas')!).render(<App/>)
