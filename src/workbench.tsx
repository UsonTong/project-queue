import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { health, reportingFault } from './canvas-health'
import { ExpressAction, ExpressBadge, LaneBadges, type Reprioritize } from './lane-ui'
import { OutboxAlertBanner } from './outbox-alert-banner'
import type { ReactNode } from 'react'
import { AttachButton, AttachmentPreview, useAttachments } from './attachment-ui'
import type {
  AttachmentInput, CanvasAction, CanvasOpenQueueRequest, CanvasState, CanvasTask,
  CanvasTaskArtifactsResult, CanvasTaskLogsResult, CanvasTaskUsageResult,
  CanvasUsageAnalyticsResult
} from './protocol'
import {
  formatDurationMs, formatPct, formatTokens, formatTokensCompact, usageStatusMeta
} from './usage-format'
import {
  buildProjectWorkspaces, buildTaskStagePipeline, dedupeTimelineLines, DEFAULT_VISIBLE_DELIVERIES,
  getWorkflowAllNodes, selectVisibleDeliveries,
  type DeliveryItem, type ProjectWorkflow, type ProjectWorkspaceItem, type WorkflowNode
} from './workbench-core'

const rpc = window.orca.plugin
const clock = (at: number) => new Date(at).toTimeString().slice(0, 8)

const CHECK_STATUS_ZH: Record<string, string> = {
  passed: '通过',
  failed: '未通过',
  skipped: '未运行',
  unknown: '未知'
}

const ARTIFACT_KIND_ZH: Record<string, string> = {
  plan: '规划方案',
  diff: '代码差异',
  test_report: '测试报告',
  review_verdict: '审查结论',
  handoff_checkpoint: '跨家接力断点',
  preview_url: '预览链接',
  report: '交付报告',
  log: '运行日志'
}

const TERMINAL_STATUSES = new Set(['done', 'cancelled', 'failed'])
const canForceCancel = (t: CanvasTask) => (!t.source || t.source === 'kernel') && !TERMINAL_STATUSES.has(t.status)
const canPin = (t: CanvasTask) => (!t.source || t.source === 'kernel') && ['queued', 'rework_queued', 'paused'].includes(t.status)
const canSteer = (t: CanvasTask) =>
  ((!t.source || t.source === 'kernel') && ['claimed', 'running', 'verifying', 'reviewing', 'merging'].includes(t.status)) ||
  Boolean(t.dispatchId || t.terminalHandle || (t.sessionAddress && t.sessionAddress.startsWith('orca_session_id:')) || (t.botName && t.botName !== '项目经理' && t.chatId))

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function defaultNodeForWorkflow(wf?: ProjectWorkflow | null): WorkflowNode | null {
  const nodes = getWorkflowAllNodes(wf)
  if (!nodes.length) return null
  return nodes.find(n => n.cls === 'warn')
    ?? nodes.find(n => n.cls === 'running')
    ?? nodes.find(n => n.isChild)
    ?? nodes[0]
}

function WorkflowNodeCard({
  node,
  selected,
  onSelect,
  action
}: {
  node: WorkflowNode
  selected: boolean
  onSelect: (node: WorkflowNode) => void
  action?: ReactNode
}) {
  return (
    <div className={`wf-node ${node.cls}${selected ? ' selected' : ''}`} data-node={node.id}>
      <button type="button" className="wf-node-select" onClick={() => onSelect(node)}>
      <div className="node-top">
        <span className="node-stage">{node.stage}</span>
        <span className="laneLabels"><span className={`node-badge nb-${node.badgeTone}`}>{node.badge}</span><ExpressBadge task={node.task}/></span>
      </div>
      <div className="node-title" title={node.title}>{node.title}</div>
      {node.detail && <div className="node-detail" title={node.detail}>{node.detail}</div>}
      {(node.model || node.elapsed) && (
        <div className="node-foot">
          <span>{node.model || '—'}</span>
          <span>{node.elapsed}</span>
        </div>
      )}
      </button>
      {action}
    </div>
  )
}

export function WorkbenchView({
  state,
  online,
  busy,
  includeHidden,
  onToggleHidden,
  onSwitchToDag,
  onOpenModels,
  onRefresh,
  onOpenQueue: _onOpenQueue,
  onTaskAction,
  onForceCancel,
  onPinToTop,
  onSteer,
  cancelingMap,
  pinBusyMap,
  notify
}: {
  state?: CanvasState
  online: boolean
  busy: boolean
  includeHidden: boolean
  onToggleHidden: (next: boolean) => void
  onSwitchToDag: () => void
  onOpenModels: () => void
  onRefresh: () => void
  onOpenQueue: (req?: CanvasOpenQueueRequest) => void
  onTaskAction: (action: CanvasAction | 'chat' | 'workspace', task: CanvasTask) => void
  onForceCancel: (task: CanvasTask, reason?: string) => Promise<void>
  onPinToTop: Reprioritize
  onSteer: (taskId: string, text: string, opts: { interrupt?: boolean; projectId?: string; mode?: 'follow_up' | 'steer'; attachments?: AttachmentInput[] }) => Promise<boolean>
  cancelingMap: Record<string, boolean>
  pinBusyMap: Record<string, boolean>
  notify: (msg: string) => void
}) {
  const [selectedProjId, setSelectedProjId] = useState<string>('overview')
  const [quietExpanded, setQuietExpanded] = useState(false)
  const [recentExpandedByProj, setRecentExpandedByProj] = useState<Record<string, boolean>>({})
  const [olderExpandedByProj, setOlderExpandedByProj] = useState<Record<string, boolean>>({})
  const [deliveryCollapsedByProj, setDeliveryCollapsedByProj] = useState<Record<string, boolean>>({})
  const [activeWfByProj, setActiveWfByProj] = useState<Record<string, string>>({})
  const [selectedNodeId, setSelectedNodeId] = useState<string>('')
  const [selectedDeliveryTask, setSelectedDeliveryTask] = useState<DeliveryItem | null>(null)
  const [userPickedProj, setUserPickedProj] = useState(false)

  const [analytics, setAnalytics] = useState<{ loading: boolean; data?: CanvasUsageAnalyticsResult }>({ loading: false })
  const [usageCache, setUsageCache] = useState<Record<string, CanvasTaskUsageResult>>({})
  const usageInflight = useRef<Set<string>>(new Set())

  const [artifactsState, setArtifactsState] = useState<{ taskId: string; loading: boolean; data?: CanvasTaskArtifactsResult }>({ taskId: '', loading: false })
  const [logsState, setLogsState] = useState<{ taskId: string; loading: boolean; data?: CanvasTaskLogsResult }>({ taskId: '', loading: false })
  const [steerText, setSteerText] = useState('')
  const [steerBusy, setSteerBusy] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const steerAtt = useAttachments()
  const canSendSteer = !steerBusy && !steerAtt.uploading && (steerText.trim().length > 0 || steerAtt.readyAttachments.length > 0)

  const loadAnalytics = useCallback(async () => {
    setAnalytics(prev => ({ loading: true, data: prev.data }))
    try {
      const data = await rpc.request('canvas.getUsageAnalytics', { range: '7d' })
      setAnalytics({ loading: false, data })
    } catch {
      setAnalytics({
        loading: false,
        data: { supported: false, byStage: [], byRole: [], byModel: [], byProject: [], topTasks: [], anomalies: [] }
      })
    }
  }, [])

  useEffect(() => {
    void loadAnalytics()
  }, [loadAnalytics, state?.syncedAt])

  const workspaces = useMemo(() => buildProjectWorkspaces(state?.projects ?? [], {
    now: state?.syncedAt || Date.now(),
    usageByTask: usageCache,
    usageAnalytics: analytics.data,
    modelIssues: state?.modelIssues,
    modelWarnings: state?.modelWarnings
  }), [state?.projects, state?.syncedAt, state?.modelIssues, state?.modelWarnings, usageCache, analytics.data])

  const allProjects = useMemo(
    () => [...workspaces.activeProjects, ...workspaces.quietProjects],
    [workspaces.activeProjects, workspaces.quietProjects]
  )

  // Default to the first active project (or overview if multiple/none) once data arrives.
  useEffect(() => {
    if (!allProjects.length) return
    if (selectedProjId === 'overview') {
      if (!userPickedProj && workspaces.activeProjects.length > 0) {
        const first = workspaces.activeProjects[0]
        setSelectedProjId(first.id)
        const defNode = defaultNodeForWorkflow(first.workflows[0])
        if (defNode) setSelectedNodeId(defNode.id)
      }
      return
    }
    if (!allProjects.some(p => p.id === selectedProjId)) {
      const fallback = workspaces.activeProjects[0]
      if (fallback) {
        setSelectedProjId(fallback.id)
        const defNode = defaultNodeForWorkflow(fallback.workflows[0])
        if (defNode) setSelectedNodeId(defNode.id)
      } else {
        setSelectedProjId('overview')
      }
    }
  }, [allProjects, workspaces.activeProjects, selectedProjId, userPickedProj])

  const activeProj: ProjectWorkspaceItem | null = useMemo(
    () => selectedProjId === 'overview' ? null : allProjects.find(p => p.id === selectedProjId) ?? null,
    [selectedProjId, allProjects]
  )

  const activeWorkflow: ProjectWorkflow | null = useMemo(() => {
    if (!activeProj || !activeProj.workflows.length) return null
    const chosenId = activeWfByProj[activeProj.id]
    return activeProj.workflows.find(w => w.id === chosenId) ?? activeProj.workflows[0]
  }, [activeProj, activeWfByProj])

  // Lazy-fetch real per-task usage for the active project's visible workflow tasks.
  useEffect(() => {
    if (!activeProj) return
    const candidates = [
      ...activeProj.workflows.flatMap(w => getWorkflowAllNodes(w).map(n => n.task)),
      ...(selectedDeliveryTask ? [selectedDeliveryTask.task] : [])
    ]
    const seen = new Set<string>()
    const targets: CanvasTask[] = []
    for (const t of candidates) {
      if (seen.has(t.id)) continue
      seen.add(t.id)
      if ((!t.source || t.source === 'kernel') && !usageCache[t.id] && !usageInflight.current.has(t.id)) {
        targets.push(t)
      }
    }
    if (!targets.length) return
    for (const t of targets.slice(0, 12)) {
      usageInflight.current.add(t.id)
      void rpc.request('canvas.getTaskUsage', { taskId: t.id })
        .then(res => setUsageCache(prev => ({ ...prev, [t.id]: res })))
        .catch(() => setUsageCache(prev => ({ ...prev, [t.id]: { supported: false, steps: [], anomalies: [] } })))
        .finally(() => { usageInflight.current.delete(t.id) })
    }
  }, [activeProj, selectedDeliveryTask, usageCache])

  const selectedNode: WorkflowNode | null = useMemo(() => {
    if (selectedDeliveryTask) return null
    const nodes = getWorkflowAllNodes(activeWorkflow)
    if (!nodes.length) return null
    return nodes.find(n => n.id === selectedNodeId) ?? defaultNodeForWorkflow(activeWorkflow)
  }, [activeWorkflow, selectedNodeId, selectedDeliveryTask])

  const detailTask: CanvasTask | null = selectedDeliveryTask?.task ?? selectedNode?.task ?? null

  const fetchArtifacts = useCallback(async (task: CanvasTask) => {
    if (task.source && task.source !== 'kernel') {
      setArtifactsState({ taskId: task.id, loading: false, data: { supported: false, artifacts: [] } })
      return
    }
    setArtifactsState({ taskId: task.id, loading: true })
    try {
      const data = await rpc.request('canvas.taskArtifacts', { taskId: task.id })
      setArtifactsState({ taskId: task.id, loading: false, data })
    } catch {
      setArtifactsState({ taskId: task.id, loading: false, data: { supported: false, artifacts: [] } })
    }
  }, [])

  const fetchLogs = useCallback(async (task: CanvasTask) => {
    setLogsState({ taskId: task.id, loading: true })
    try {
      const data = await rpc.request('canvas.taskLogs', {
        taskId: task.id,
        dispatchId: task.dispatchId || undefined,
        terminalHandle: task.terminalHandle || undefined,
        workspace: task.workspace || undefined
      })
      setLogsState({ taskId: task.id, loading: false, data })
    } catch {
      setLogsState({ taskId: task.id, loading: false, data: { lines: [], source: 'unavailable', fetchedAt: Date.now() } })
    }
  }, [])

  useEffect(() => {
    setConfirmCancel(false)
    setSteerText('')
    steerAtt.clear()
    if (!detailTask) return
    void fetchArtifacts(detailTask)
    void fetchLogs(detailTask)
  }, [detailTask?.id, fetchArtifacts, fetchLogs])

  const selectProject = (id: string) => {
    setUserPickedProj(true)
    setSelectedProjId(id)
    setSelectedDeliveryTask(null)
    if (id !== 'overview') {
      const p = allProjects.find(x => x.id === id)
      const wf = p?.workflows[0]
      const defNode = defaultNodeForWorkflow(wf)
      setSelectedNodeId(defNode?.id || '')
    } else {
      setSelectedNodeId('')
    }
  }

  const selectWorkflowNode = (node: WorkflowNode) => {
    setSelectedDeliveryTask(null)
    setSelectedNodeId(node.id)
  }

  const renderNode = (node: WorkflowNode, showAction = true) => (
    <WorkflowNodeCard key={node.id} node={node} selected={!selectedDeliveryTask && selectedNode?.id === node.id} onSelect={selectWorkflowNode}
      action={showAction && <ExpressAction task={node.task} supported={!!state?.expressLimits}
        disabled={busy || !online || Boolean(pinBusyMap[node.taskId])} onChange={onPinToTop} className="act-btn laneNodeAction"/>}/>
  )

  const submitSteer = async (interrupt = false) => {
    if (!detailTask) return
    if (interrupt && !steerText.trim() && !steerAtt.readyAttachments.length) {
      setSteerBusy(true)
      try {
        const ok = await onSteer(detailTask.id, '请中断当前停滞步骤并基于现有进度重新执行', {
          interrupt: true,
          projectId: detailTask.projectId,
          mode: 'steer'
        })
        if (ok) notify('已发送打断重跑指令')
      } finally {
        setSteerBusy(false)
      }
      return
    }
    if (!canSendSteer) return
    setSteerBusy(true)
    try {
      const ok = await onSteer(detailTask.id, steerText.trim(), {
        interrupt,
        projectId: detailTask.projectId,
        mode: interrupt ? 'steer' : 'follow_up',
        ...(steerAtt.readyAttachments.length ? { attachments: steerAtt.readyAttachments } : {})
      })
      if (ok) {
        setSteerText('')
        steerAtt.clear()
      }
    } finally {
      setSteerBusy(false)
    }
  }

  const selectedStageUsage = useMemo(() => {
    if (!detailTask) return null
    const usage = usageCache[detailTask.id]
    if (!usage?.supported || !usage.steps.length) return null
    if (selectedNode?.stageKey) {
      const pipe = buildTaskStagePipeline(detailTask, usage)
      const hit = pipe.find(s => s.key === selectedNode.stageKey)
      if (hit && hit.totalTokens && hit.totalTokens > 0) return hit
    }
    const tot = usage.totals
    if (!tot || tot.totalTokens <= 0) return null
    return {
      inputTokens: tot.inputTokens,
      cacheReadTokens: tot.cacheReadTokens,
      uncachedInputTokens: tot.uncachedInputTokens,
      outputTokens: tot.outputTokens,
      totalTokens: tot.totalTokens
    }
  }, [detailTask, selectedNode?.stageKey, usageCache])

  const detailLogs = useMemo(() => {
    if (!detailTask) return [] as string[]
    const raw: string[] = []
    if (selectedNode?.logs.length) {
      for (const l of selectedNode.logs) raw.push(l)
    }
    const usage = usageCache[detailTask.id]
    if (usage?.supported && selectedNode?.stageKey) {
      const stageSteps = buildTaskStagePipeline(detailTask, usage).find(s => s.key === selectedNode.stageKey)?.steps ?? []
      for (const s of stageSteps) {
        const meta = [formatDurationMs(s.durationMs), s.totalTokens > 0 ? `${formatTokensCompact(s.totalTokens)} Token` : ''].filter(Boolean).join(' · ')
        raw.push(`${s.startedAt ? clock(s.startedAt) + ' ' : ''}${s.model || s.provider || '模型'} · ${usageStatusMeta(s.status).label}${meta ? `（${meta}）` : ''}`)
      }
    }
    if (!raw.length) {
      for (const ev of (detailTask.timeline?.length ? detailTask.timeline : detailTask.events).slice(0, 10)) {
        raw.push(`${ev.at ? new Date(ev.at).toTimeString().slice(0, 5) + ' ' : ''}${ev.text}`)
      }
    }
    return dedupeTimelineLines(raw).slice(0, 12)
  }, [detailTask, selectedNode, usageCache])

  const relatedFiles = useMemo(() => {
    if (!detailTask || !activeProj) return [] as { kind: string; label: string; detail?: string }[]
    const out: { kind: string; label: string; detail?: string }[] = []
    if (artifactsState.taskId === detailTask.id && artifactsState.data?.supported) {
      for (const art of artifactsState.data.artifacts) {
        out.push({
          kind: ARTIFACT_KIND_ZH[art.kind] || art.kind,
          label: art.uri || art.summary,
          detail: [art.uri ? art.summary : '', formatBytes(art.sizeBytes)].filter(Boolean).join(' · ') || undefined
        })
      }
    }
    for (const chk of detailTask.checks ?? []) {
      for (const p of chk.paths ?? []) {
        if (!out.some(item => item.label === p)) out.push({ kind: chk.label, label: p })
      }
    }
    for (const col of activeProj.project.collisions ?? []) {
      if (col.taskIds.includes(detailTask.id) && !out.some(item => item.label === col.file)) {
        out.push({ kind: '文件碰撞', label: col.file, detail: `涉及 ${col.taskIds.length} 个并发任务` })
      }
    }
    return out
  }, [detailTask, activeProj, artifactsState])

  const activeLogs = detailTask && logsState.taskId === detailTask.id ? logsState.data : undefined
  const activeFault = detailTask && reportingFault(detailTask) ? health(detailTask) : undefined
  const hasVerifyData = Boolean(detailTask && (detailTask.checks?.length || detailTask.commandStats || detailTask.review))
  const hasLogData = Boolean((activeFault && !activeFault.recoveredAt) || activeLogs?.lines.length)
  const hasTokenData = Boolean(selectedStageUsage && (selectedStageUsage.totalTokens ?? 0) > 0)
  const hiddenProjects = state?.hiddenProjects ?? 0
  const recentExpanded = activeProj ? Boolean(recentExpandedByProj[activeProj.id]) : false
  const olderExpanded = activeProj ? Boolean(olderExpandedByProj[activeProj.id]) : false
  const deliveryCollapsed = activeProj ? Boolean(deliveryCollapsedByProj[activeProj.id]) : false
  const visibleDeliveries = activeProj
    ? selectVisibleDeliveries(activeProj.recentDelivered, activeProj.olderDelivered, {
        showAllRecent: recentExpanded,
        showOlder: olderExpanded,
        collapsed: deliveryCollapsed
      })
    : []
  const hasMoreRecent = Boolean(activeProj && activeProj.recentDelivered.length > DEFAULT_VISIBLE_DELIVERIES)

  const topTools = (
    <div className="wf-top-tools">
      <span className={`wbConnDot ${online ? 'isOn' : 'isOff'}`} title={online ? '内核在线' : '内核离线或重连中'} />
      <button type="button" className="link-btn" onClick={onSwitchToDag}>依赖图视图</button>
      <button type="button" className="link-btn" onClick={onOpenModels}>模型设置</button>
      <button type="button" className="link-btn" onClick={() => { void loadAnalytics(); onRefresh() }}>刷新</button>
    </div>
  )

  return (
    <div className="wf-v4-root">
      <OutboxAlertBanner alert={state?.outboxAlert} onReplayed={onRefresh} notify={notify} />
      <div className="wf-v4-shell">
        {/* Left Sidebar: Project Directory */}
        <aside className="wf-sidebar" aria-label="项目导航目录">
          <div className="sb-list">
            <button
              type="button"
              className={`sb-item${selectedProjId === 'overview' ? ' active' : ''}`}
              onClick={() => selectProject('overview')}
            >
              <div className="sb-row">
                <span className="sb-title-inline">
                  <i className={workspaces.globalAlerts.length ? 'dot-warn' : 'dot-live'} />
                  <span className="sb-name">全盘在跑总览</span>
                </span>
                <span className={`count-pill${workspaces.globalAlerts.length ? ' warn' : ' live'}`}>
                  {workspaces.activeCount}
                </span>
              </div>
              <div className="sb-sub">
                {workspaces.activeCount > 0 ? `此刻 ${workspaces.activeCount} 个项目在施工` : '当前无在跑施工'}
              </div>
            </button>
          </div>

          {workspaces.activeProjects.length > 0 && (
            <>
              <div className="sb-divider" />
              <div className="sb-group-title">
                <span>正在施工的项目</span>
                <span>{workspaces.activeProjects.length}</span>
              </div>
              <div className="sb-list">
                {workspaces.activeProjects.map(p => (
                  <button
                    key={p.id}
                    type="button"
                    className={`sb-item${selectedProjId === p.id ? ' active' : ''}`}
                    onClick={() => selectProject(p.id)}
                  >
                    <div className="sb-row">
                      <span className="sb-title-inline">
                        <i className={p.dotClass} />
                        <span className="sb-name">{p.name}</span>
                      </span>
                      {p.pill && <span className={`count-pill${p.pillClass ? ' ' + p.pillClass : ''}`}>{p.pill}</span>}
                    </div>
                    <div className="sb-sub">{p.sub}</div>
                  </button>
                ))}
              </div>
            </>
          )}

          {workspaces.quietProjects.length > 0 && (
            <>
              <div className="sb-divider" />
              <button
                type="button"
                className="sb-group-toggle"
                aria-expanded={quietExpanded}
                onClick={() => setQuietExpanded(v => !v)}
              >
                <span>{quietExpanded ? '▾' : '▸'} 静默 / 近期无新活</span>
                <span>{workspaces.quietProjects.length}</span>
              </button>
              {quietExpanded ? (
                <div className="sb-list">
                  {workspaces.quietProjects.map(p => (
                    <button
                      key={p.id}
                      type="button"
                      className={`sb-item${selectedProjId === p.id ? ' active' : ''}`}
                      onClick={() => selectProject(p.id)}
                    >
                      <div className="sb-row">
                        <span className="sb-title-inline">
                          <i className="dot-idle" />
                          <span className="sb-name">{p.name}</span>
                        </span>
                        {p.pill && <span className="count-pill">{p.pill}</span>}
                      </div>
                      <div className="sb-sub">{p.sub}</div>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="sb-footer-note">
                  已默认折叠 {workspaces.quietProjects.length} 个静默项目，点击标题可展开历史脉络。
                </div>
              )}
            </>
          )}

          <div className="sb-divider" />
          <div className="sb-meta-foot">
            <label className="wbHiddenToggle" title="默认隐藏 (hidden)、Temp 临时仓、测试仓及冒烟探针">
              <input
                type="checkbox"
                checked={includeHidden}
                onChange={e => onToggleHidden(e.target.checked)}
              />
              <span>显示隐藏/测试仓{hiddenProjects > 0 ? ` (${hiddenProjects})` : ''}</span>
            </label>
            <div className="sb-hint">待拍板事项请在「项目待处理队列」处理。</div>
            {Boolean(state?.omittedHistory) && <div className="sb-hint">已省略 {state?.omittedHistory} 条更早历史记录</div>}
          </div>
        </aside>

        {/* Right Workspace */}
        <main className="wf-workspace" aria-label="项目工作流主画布">
          {!state ? (
            <div className="wbEmpty">正在同步项目工作流…</div>
          ) : selectedProjId === 'overview' || !activeProj ? (
            <>
              <div className="proj-header">
                <div className="ph-left">
                  <div className="ph-title-row">
                    <h2 className="ph-title">
                      全盘在跑总览（此刻 {workspaces.activeCount} 个项目在施工）
                    </h2>
                    {online && <LaneBadges limits={state}/>}
                  </div>
                  <div className="ph-meta">
                    {workspaces.activeCount > 0
                      ? '点击任意项目卡，进入该项目的完整动态工作流画布与节点微调'
                      : state.error || '当前无活跃施工项目，可在左侧展开静默项目查看历史脉络'}
                  </div>
                </div>
                {topTools}
              </div>

              {workspaces.globalAlerts.length > 0 && (
                <div className="wf-alert-banner" role="alert">
                  <strong>
                    模型健康汇总警报（{workspaces.globalAlerts.length} 项）
                  </strong>
                  <div className="wf-alert-list">
                    {workspaces.globalAlerts.map(a => (
                      <button
                        key={a.key}
                        type="button"
                        className={`wf-alert-item sev-${a.severity}`}
                        onClick={() => a.projectId ? selectProject(a.projectId) : onOpenModels()}
                      >
                        <span className="wf-alert-proj">{a.projectName}</span>
                        <code>{a.model}</code>
                        <span>{a.reason}{a.taskTitle ? ` · ${a.taskTitle}` : ''}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {workspaces.activeProjects.length > 0 && (
                <div className="overview-grid">
                  {workspaces.activeProjects.map(p => (
                    <button
                      key={p.id}
                      type="button"
                      className="ov-card"
                      onClick={() => selectProject(p.id)}
                    >
                      <div className="sb-row">
                        <span className="sb-title-inline">
                          <i className={p.dotClass} />
                          <strong>{p.name}</strong>
                        </span>
                        {p.pill && <span className={`count-pill${p.pillClass ? ' ' + p.pillClass : ''}`}>{p.pill}</span>}
                      </div>
                      <div className="ov-title">{p.workflows[0]?.title || p.sub}</div>
                      <div className={`ov-health${p.health.ok ? '' : ' is-warn'}`}>{p.health.text}</div>
                      <div className="ov-foot">
                        <span>
                          {p.recentDelivered.length > 0
                            ? `近 48h 已交付 ${p.recentDelivered.length} 项`
                            : p.sub}
                        </span>
                        <span>进入工作流 →</span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              {/* Project Header + Model Health Lamp + Compact Real Token Chip */}
              <div className="proj-header">
                <div className="ph-left">
                  <div className="ph-title-row">
                    <h2 className="ph-title">{activeProj.name}</h2>
                    {online && <LaneBadges limits={state} projectIds={activeProj.project.members.map(p => p.id)}/>}
                    {activeProj.tokenText && (
                      <span className="token-chip">{activeProj.tokenText}</span>
                    )}
                    <span className={`health-pill ${activeProj.health.ok ? 'health-ok' : activeProj.health.severity === 'error' ? 'health-err' : 'health-warn'}`}>
                      {activeProj.health.text}
                    </span>
                  </div>
                  {activeWorkflow && (
                    <div className="ph-meta">当前主线：{activeWorkflow.title}</div>
                  )}
                </div>
                {topTools}
              </div>

              {/* Upper Section: Recent 48h Delivery Milestones (compact single-line, default 2 items) */}
              {activeProj.recentDelivered.length > 0 && (
                <section
                  className={`wf-section ${deliveryCollapsed ? 'wf-section-compact' : 'wf-section-delivery'}`}
                  aria-label="近期交付脉络"
                >
                  <div className={`sec-head${deliveryCollapsed ? ' sec-head-flush' : ''}`}>
                    <span className="sec-label">
                      近期交付脉络（近 48h {activeProj.recentDelivered.length} 项{!deliveryCollapsed && !olderExpanded && !recentExpanded && hasMoreRecent ? ` · 显示最近 ${DEFAULT_VISIBLE_DELIVERIES} 条` : ''}）
                    </span>
                    <div className="sec-actions">
                      {!deliveryCollapsed && !olderExpanded && hasMoreRecent && (
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => setRecentExpandedByProj(prev => ({
                            ...prev,
                            [activeProj.id]: !prev[activeProj.id]
                          }))}
                        >
                          {recentExpanded ? `收起至 ${DEFAULT_VISIBLE_DELIVERIES} 条` : `展开全部 ${activeProj.recentDelivered.length} 条`}
                        </button>
                      )}
                      {!deliveryCollapsed && activeProj.olderDelivered.length > 0 && (
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => setOlderExpandedByProj(prev => ({
                            ...prev,
                            [activeProj.id]: !prev[activeProj.id]
                          }))}
                        >
                          {olderExpanded ? '收起更早历史' : `查看更早历史（${activeProj.olderDelivered.length}）`}
                        </button>
                      )}
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => setDeliveryCollapsedByProj(prev => ({
                          ...prev,
                          [activeProj.id]: !prev[activeProj.id]
                        }))}
                      >
                        {deliveryCollapsed ? '展开' : '收起'}
                      </button>
                    </div>
                  </div>
                  {!deliveryCollapsed && visibleDeliveries.length > 0 && (
                    <div className={`history-rail${(recentExpanded || olderExpanded) ? ' is-expanded' : ''}`}>
                      {visibleDeliveries.map(r => (
                        <button
                          key={r.id}
                          type="button"
                          title={`${r.title}${r.summary ? ' · ' + r.summary : ''}`}
                          className={`hist-item${selectedDeliveryTask?.id === r.id ? ' selected' : ''}`}
                          onClick={() => {
                            setSelectedDeliveryTask(r)
                            setSelectedNodeId('')
                          }}
                        >
                          <span className="hist-time">{r.timeLabel}</span>
                          <div className="hist-main">
                            <span className="hist-title">{r.title}</span>
                            {r.summary && <span className="hist-res">· {r.summary}</span>}
                          </div>
                          <span className="hist-tag">{r.tag}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {/* When project has ONLY older history (>48h) and 0 recent 48h deliveries */}
              {activeProj.recentDelivered.length === 0 && activeProj.olderDelivered.length > 0 && (
                <section className="wf-section wf-section-compact" aria-label="历史交付归档">
                  <div className={`sec-head${(!olderExpanded || deliveryCollapsed) ? ' sec-head-flush' : ''}`}>
                    <span className="sec-label">近 48 小时无新交付</span>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => setOlderExpandedByProj(prev => ({
                        ...prev,
                        [activeProj.id]: !prev[activeProj.id]
                      }))}
                    >
                      {olderExpanded ? '收起更早历史' : `查看更早历史（${activeProj.olderDelivered.length}）`}
                    </button>
                  </div>
                  {olderExpanded && visibleDeliveries.length > 0 && (
                    <div className="history-rail is-expanded">
                      {visibleDeliveries.map(r => (
                        <button
                          key={r.id}
                          type="button"
                          title={`${r.title}${r.summary ? ' · ' + r.summary : ''}`}
                          className={`hist-item${selectedDeliveryTask?.id === r.id ? ' selected' : ''}`}
                          onClick={() => {
                            setSelectedDeliveryTask(r)
                            setSelectedNodeId('')
                          }}
                        >
                          <span className="hist-time">{r.timeLabel}</span>
                          <div className="hist-main">
                            <span className="hist-title">{r.title}</span>
                            {r.summary && <span className="hist-res">· {r.summary}</span>}
                          </div>
                          <span className="hist-tag">{r.tag}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {/* Middle Section: Live Dynamic Workflow Canvas */}
              {activeWorkflow && (
                <section className="wf-section" aria-label="当前执行工作流">
                  <div className="sec-head">
                    <span className="sec-label">当前执行工作流（点任意节点或子智能体查看细节与微调）</span>
                    {activeProj.workflows.length > 1 ? (
                      <div className="wf-switcher">
                        {activeProj.workflows.map((wf, idx) => (
                          <button
                            key={wf.id}
                            type="button"
                            className={`link-btn${activeWorkflow.id === wf.id ? ' active' : ''}`}
                            onClick={() => {
                              setActiveWfByProj(prev => ({ ...prev, [activeProj.id]: wf.id }))
                              setSelectedDeliveryTask(null)
                              const def = defaultNodeForWorkflow(wf)
                              setSelectedNodeId(def?.id || '')
                            }}
                          >
                            {wf.flowType === 'fanout' ? '扇出 ' : '主线 '}{idx + 1}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <span className="sec-note">按真实执行形态生长：单线走单线，扇出自动分叉合龙</span>
                    )}
                  </div>

                  <div className="wf-canvas">
                    {activeWorkflow.flowType === 'fanout' ? (
                      <div className="wf-flow wf-flow-fanout">
                        {activeWorkflow.planNode && (
                          <>
                            {renderNode(activeWorkflow.planNode)}
                            <div className={`wf-arrow ${activeWorkflow.planNode.cls === 'done' ? 'done' : 'active'}`} />
                          </>
                        )}
                        <div className="fanout-col">
                          <div className="fanout-label">
                            🌿 子智能体并行扇出（{activeWorkflow.children?.length ?? 0} 路同时施工）
                          </div>
                          {(activeWorkflow.children ?? []).map(child => renderNode(child))}
                        </div>
                        {activeWorkflow.joinNode && (
                          <>
                            <div className={`wf-arrow ${activeWorkflow.joinNode.cls === 'done' ? 'done' : 'active'}`} />
                            {renderNode(activeWorkflow.joinNode)}
                          </>
                        )}
                      </div>
                    ) : (
                      <div className="wf-flow wf-flow-linear">
                        {(activeWorkflow.linearNodes ?? []).map((n, i, arr) => (
                          <Fragment key={n.id}>
                            {renderNode(n, n.id === defaultNodeForWorkflow(activeWorkflow)?.id)}
                            {i < arr.length - 1 && (
                              <div className={`wf-arrow ${n.cls === 'done' ? 'done' : 'active'}`} />
                            )}
                          </Fragment>
                        ))}
                      </div>
                    )}
                  </div>

                  {activeProj.nextHint && (
                    <div className="next-strip">
                      <span>⏭ <strong>{activeProj.nextHint}</strong></span>
                    </div>
                  )}
                </section>
              )}

              {/* Bottom Section: Zero-Shell Selected Node Detail & Lightweight Steer */}
              {detailTask && (
                <section className="detail-panel" aria-label="选中节点详情与微调">
                  <div className="dp-head">
                    <div className="dp-title-wrap">
                      <div className="dp-sub">
                        {[
                          activeProj.name,
                          selectedDeliveryTask ? '已交付里程碑' : selectedNode?.stage,
                          selectedNode?.model || detailTask.model || detailTask.provider,
                          selectedNode?.elapsed || detailTask.elapsed
                        ].filter(Boolean).join(' · ')}
                      </div>
                      <div className="dp-title">{selectedDeliveryTask?.title || selectedNode?.title || detailTask.title}</div>
                    </div>

                    <div className="dp-actions">
                      {(detailTask.stalled || selectedNode?.cls === 'warn' || reportingFault(detailTask)) && canSteer(detailTask) && (
                        <button
                          type="button"
                          className="act-btn danger"
                          disabled={busy || steerBusy}
                          onClick={() => void submitSteer(true)}
                        >
                          打断重跑
                        </button>
                      )}
                      {canPin(detailTask) && (
                        <button
                          type="button"
                          className="act-btn"
                          disabled={busy || !online || Boolean(pinBusyMap[detailTask.id])}
                          onClick={() => void onPinToTop(detailTask)}
                        >
                          {pinBusyMap[detailTask.id] ? '置顶中…' : '置顶'}
                        </button>
                      )}
                      {detailTask.actions.filter(a => a !== 'cancel').map(a => (
                        <button
                          key={a}
                          type="button"
                          className="act-btn"
                          disabled={busy || !online}
                          onClick={() => onTaskAction(a, detailTask)}
                        >
                          {a === 'pause' ? '暂停' : a === 'resume' ? '恢复' : '延后'}
                        </button>
                      ))}
                      {canForceCancel(detailTask) && !confirmCancel && (
                        <button
                          type="button"
                          className="act-btn"
                          disabled={busy || !online || Boolean(cancelingMap[detailTask.id])}
                          onClick={() => setConfirmCancel(true)}
                        >
                          {cancelingMap[detailTask.id] ? '取消中…' : '停止'}
                        </button>
                      )}
                      {confirmCancel && (
                        <span className="wbConfirmInline">
                          <button type="button" className="wbBtnDangerSolid" onClick={() => { setConfirmCancel(false); void onForceCancel(detailTask, '项目画布手动停止') }}>确认停止</button>
                          <button type="button" className="act-btn" onClick={() => setConfirmCancel(false)}>取消</button>
                        </span>
                      )}
                      {detailTask.source !== 'session' && (
                        <button type="button" className="act-btn" disabled={busy} onClick={() => onTaskAction('chat', detailTask)}>
                          跳对话 ↗
                        </button>
                      )}
                      {(detailTask.workspace || detailTask.branch || detailTask.dispatchId) && (
                        <button type="button" className="act-btn" disabled={busy} onClick={() => onTaskAction('workspace', detailTask)}>
                          跳工作区 ↗
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Lightweight Steer Composer directly below header action bar so it stays visible without scrolling */}
                  {canSteer(detailTask) && (
                    <div
                      className={'attComposer' + (steerAtt.dragging ? ' isDragOver' : '')}
                      onPaste={steerAtt.handlePaste}
                      onDragOver={steerAtt.handleDragOver}
                      onDragLeave={steerAtt.handleDragLeave}
                      onDrop={steerAtt.handleDrop}
                    >
                      <AttachmentPreview
                        items={steerAtt.items}
                        error={steerAtt.error}
                        onRemove={steerAtt.remove}
                        onDismissError={steerAtt.clearError}
                      />
                      <div className="steer-bar">
                        <AttachButton disabled={steerBusy} onClick={steerAtt.openPicker} />
                        <input {...steerAtt.fileInputProps} />
                        <input
                          type="text"
                          className="steer-input"
                          value={steerText}
                          disabled={steerBusy}
                          onChange={e => setSteerText(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing && canSendSteer) {
                              e.preventDefault()
                              void submitSteer(false)
                            }
                          }}
                          placeholder={`对「${selectedNode?.stage || detailTask.title}」微调一句，或 Ctrl+V 贴截图/拖入文件…`}
                        />
                        <button
                          type="button"
                          className="steer-send"
                          disabled={!canSendSteer}
                          onClick={() => void submitSteer(false)}
                        >
                          {steerBusy ? '发送中…' : steerAtt.uploading ? '保存中…' : '发微调'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Zero-shell grid: every box renders ONLY when real data exists, with bounded independent scroll */}
                  {(detailLogs.length > 0 || hasTokenData || relatedFiles.length > 0 || hasVerifyData || hasLogData) && (
                    <div className="dp-grid">
                      {detailLogs.length > 0 && (
                        <div className="dp-box">
                          <div className="dp-box-k">真实执行细节与时间线</div>
                          <ul className="dp-list">
                            {detailLogs.map((l, i) => <li key={i}>{l}</li>)}
                          </ul>
                        </div>
                      )}

                      {hasTokenData && selectedStageUsage && (
                        <div className="dp-box">
                          <div className="dp-box-k">Token 分项</div>
                          <div className="dp-token-row">
                            <span>输入 <b>{formatTokens(selectedStageUsage.inputTokens ?? 0)}</b></span>
                            <span>缓存读取 <b>{formatTokens(selectedStageUsage.cacheReadTokens ?? 0)}</b></span>
                            <span>输出 <b>{formatTokens(selectedStageUsage.outputTokens ?? 0)}</b></span>
                            <span>合计 <b>{formatTokens(selectedStageUsage.totalTokens ?? 0)}</b></span>
                            <span>缓存率 <b>{formatPct((selectedStageUsage.inputTokens ?? 0) > 0 ? (selectedStageUsage.cacheReadTokens ?? 0) / (selectedStageUsage.inputTokens ?? 1) : undefined)}</b></span>
                          </div>
                        </div>
                      )}

                      {relatedFiles.length > 0 && (
                        <div className="dp-box">
                          <div className="dp-box-k">涉及改动文件（{relatedFiles.length}）</div>
                          <ul className="dp-list">
                            {relatedFiles.map((f, i) => (
                              <li key={i} className="mono" title={f.label}>
                                {f.label}{f.detail ? `（${f.detail}）` : ''}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {hasVerifyData && (
                        <div className="dp-box">
                          <div className="dp-box-k">验货 / 测试摘要</div>
                          <div className="wbVerifyBox">
                            {detailTask.commandStats && (
                              <div className="wbCmdRow">
                                <span>命令 <b>{detailTask.commandStats.total}</b></span>
                                <span>通过 <b>{detailTask.commandStats.passed}</b></span>
                                <span>失败 <b className={detailTask.commandStats.failed > 0 ? 'wbDangerTxt' : ''}>{detailTask.commandStats.failed}</b></span>
                                {detailTask.commandStats.testsExecuted > 0 && (
                                  <span>单测 <b>{detailTask.commandStats.testsExecuted}</b></span>
                                )}
                              </div>
                            )}
                            {detailTask.checks && detailTask.checks.length > 0 && (
                              <ul className="wbCheckList">
                                {detailTask.checks.map(chk => (
                                  <li key={chk.id} className={'chk-' + chk.status}>
                                    <span>{chk.label}</span>
                                    <b>{CHECK_STATUS_ZH[chk.status] || chk.status}</b>
                                    {chk.detail && <small>{chk.detail}</small>}
                                  </li>
                                ))}
                              </ul>
                            )}
                            {detailTask.review && (
                              <div className="wbReviewBox">
                                <div>
                                  <span>跨模型审查</span>
                                  {detailTask.review.reviewerProvider && <code>{detailTask.review.reviewerProvider}</code>}
                                  <b>{detailTask.review.status === 'approved' ? '已批准' : detailTask.review.status === 'rejected' ? '未通过' : detailTask.review.status}</b>
                                </div>
                                {detailTask.review.summary && <p>{detailTask.review.summary}</p>}
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {hasLogData && (
                        <div className="dp-box dp-box-wide">
                          <div className="dp-box-k-row">
                            <span className="dp-box-k">报错 / 输出日志原文</span>
                            <button type="button" className="link-btn" disabled={logsState.loading} onClick={() => void fetchLogs(detailTask)}>
                              {logsState.loading ? '读取中…' : '刷新日志'}
                            </button>
                          </div>
                          {activeFault && !activeFault.recoveredAt && (
                            <div className="wbFaultBanner">
                              <strong>{activeFault.model} · {activeFault.reason}</strong>
                              {activeFault.progress?.text && <span>最后可信进度：{activeFault.progress.text}</span>}
                            </div>
                          )}
                          {activeLogs?.lines.length ? (
                            <pre className="wbLogPre">{activeLogs.lines.join('\n')}</pre>
                          ) : null}
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  )
}
