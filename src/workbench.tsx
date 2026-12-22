import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { health, reportingFault } from './canvas-health'
import { AttachButton, AttachmentPreview, useAttachments } from './attachment-ui'
import type {
  AttachmentInput, CanvasAction, CanvasOpenQueueRequest, CanvasState, CanvasTask,
  CanvasTaskArtifactsResult, CanvasTaskLogsResult, CanvasTaskUsageResult,
  CanvasUsageAnalyticsResult, QueueCard, QueueView, UsageBreakdownRow
} from './protocol'
import {
  aggregateTaskStageShares, formatDurationMs, formatPct, formatTokens,
  formatTokensCompact, formatTokenSharePct, resolveTokenShare,
  usageStageColorClass, usageStageLabel, usageStatusMeta
} from './usage-format'
import {
  buildTaskStagePipeline, computeWorkbenchModelAlerts, defaultStageForTask,
  filterWorkbenchTasks, flattenWorkbenchTasks, isTaskAttention,
  summarizeTaskHeadline, type WorkbenchStageKey, type WorkbenchStageNode,
  type WorkbenchStatusFilter
} from './workbench-core'

const rpc = window.orca.plugin
const clock = (at: number) => new Date(at).toTimeString().slice(0, 8)
const cardIdentity = (c: QueueCard) => c.decisionId ? 'kernel:' + c.decisionId : `bot:${c.botName}:${c.number}:${c.eventId}`

const STAGE_STATE_ZH: Record<WorkbenchStageNode['state'], string> = {
  done: '已完成',
  active: '运行中',
  pending: '未开始',
  failed: '异常/未通过',
  stalled: '疑似卡住'
}

const CHECK_STATUS_ZH: Record<string, string> = {
  passed: '通过',
  failed: '未通过',
  skipped: '未运行',
  unknown: '未知'
}

const ACTION_LABEL: Record<CanvasAction, string> = {
  pause: '暂停',
  resume: '恢复',
  defer: '延后队尾',
  cancel: '取消任务'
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
  Boolean(t.dispatchId || t.terminalHandle || (t.sessionAddress && t.sessionAddress.startsWith('orca_session_id:')))

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function GlobalStageShareStrip({ analytics, loading }: { analytics?: CanvasUsageAnalyticsResult; loading: boolean }) {
  const rows: UsageBreakdownRow[] = analytics?.supported ? analytics.byStage : []
  const explicitTotal = analytics?.summary?.totalTokens ?? 0
  const denom = explicitTotal > 0 ? explicitTotal : rows.reduce((acc, r) => acc + Math.max(0, r.totalTokens || 0), 0)
  const orderedKeys = ['plan', 'coding', 'rework', 'verify', 'review', 'handoff']
  const sorted = [...rows].sort((a, b) => {
    const ai = orderedKeys.indexOf(a.key.toLowerCase())
    const bi = orderedKeys.indexOf(b.key.toLowerCase())
    if (ai >= 0 || bi >= 0) return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi)
    return b.totalTokens - a.totalTokens
  })
  const hasRealTokens = denom > 0 && sorted.some(r => resolveTokenShare(r.tokenShare, r.totalTokens, denom) > 0)

  return (
    <section className="wbTokenStrip" aria-label="全局各环节 Token 占比">
      <div className="wbTokenStripHead">
        <span className="wbTokenStripTitle">近 7 天各环节 Token 占比</span>
        {loading && !analytics ? (
          <span className="wbMuted">读取中…</span>
        ) : !hasRealTokens ? (
          <span className="wbMuted">暂无真实分步 Token 记录</span>
        ) : (
          <span className="wbMuted">总计 {formatTokensCompact(denom)} Token</span>
        )}
      </div>
      {hasRealTokens && (
        <>
          <div className="stageStackBar wbStackBar" role="img" aria-label="全局各环节 Token 占比堆叠条">
            {sorted.map(row => {
              const pct = resolveTokenShare(row.tokenShare, row.totalTokens, denom) * 100
              if (pct <= 0) return null
              const lbl = usageStageLabel(row.key, row.label)
              return (
                <i
                  key={row.key}
                  className={usageStageColorClass(row.key)}
                  style={{ width: `${pct}%` }}
                  title={`${lbl}：${pct.toFixed(1)}% · ${formatTokens(row.totalTokens)} Token · ${row.runs} 次`}
                />
              )
            })}
          </div>
          <div className="wbStageLegend">
            {sorted.map(row => (
              <span key={row.key} className="wbLegendItem" title={`${usageStageLabel(row.key, row.label)}：${formatTokens(row.totalTokens)} Token`}>
                <i className={'stageDot ' + usageStageColorClass(row.key)}/>
                <span>{usageStageLabel(row.key, row.label)}</span>
                <b>{formatTokenSharePct(row.tokenShare, row.totalTokens, denom)}</b>
                <small>{row.runs}次</small>
              </span>
            ))}
          </div>
        </>
      )}
    </section>
  )
}

function DecisionCardReply({
  card,
  busy,
  onRespond
}: {
  card: QueueCard
  busy: boolean
  onRespond: (card: QueueCard, text: string, attachments?: AttachmentInput[]) => Promise<boolean>
}) {
  const [draft, setDraft] = useState('')
  const att = useAttachments()
  const canSend = !busy && !att.uploading && (draft.trim().length > 0 || att.readyAttachments.length > 0)

  const submit = async () => {
    if (!canSend) return
    const ok = await onRespond(card, draft.trim(), att.readyAttachments.length ? att.readyAttachments : undefined)
    if (ok) {
      setDraft('')
      att.clear()
    }
  }

  return (
    <div
      className={'attComposer' + (att.dragging ? ' isDragOver' : '')}
      onPaste={att.handlePaste}
      onDragOver={att.handleDragOver}
      onDragLeave={att.handleDragLeave}
      onDrop={att.handleDrop}
    >
      <AttachmentPreview
        items={att.items}
        error={att.error}
        onRemove={att.remove}
        onDismissError={att.clearError}
      />
      <div className="wbDecisionReply">
        <AttachButton disabled={busy} onClick={att.openPicker} />
        <input {...att.fileInputProps} />
        <input
          type="text"
          className="wbInput"
          value={draft}
          disabled={busy}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && canSend) {
              e.preventDefault()
              void submit()
            }
          }}
          placeholder="或直接输入回复、Ctrl+V 粘图或拖入文件，回车发送…"
        />
        <button
          type="button"
          className="wbBtnPrimary"
          disabled={!canSend}
          onClick={() => void submit()}
        >{att.uploading ? '保存中…' : '回复'}</button>
      </div>
    </div>
  )
}

function DecisionStrip({
  queueView,
  expanded,
  onToggle,
  busy,
  onRespond,
  onOpenQueue
}: {
  queueView?: QueueView
  expanded: boolean
  onToggle: () => void
  busy: boolean
  onRespond: (card: QueueCard, text: string, attachments?: AttachmentInput[]) => Promise<boolean>
  onOpenQueue: (req?: CanvasOpenQueueRequest) => void
}) {
  const [showSunk, setShowSunk] = useState(false)
  const rawActive = queueView?.activeQueue ?? []
  const sunk = queueView?.sunkQueue ?? []
  const dupMap = queueView?.duplicateQueue ?? {}
  // Deduplicate visible cards per project inside the compact decision strip (newest first).
  const primary = (() => {
    const byProj = new Map<string, QueueCard>()
    for (const card of rawActive) {
      const pk = (card.projectId || card.projectName || 'unknown').toLowerCase()
      const existing = byProj.get(pk)
      if (!existing || card.at > existing.at) byProj.set(pk, card)
    }
    return [...byProj.values()]
  })()
  const count = primary.length

  if (count === 0 && sunk.length === 0) return null

  return (
    <section className={'wbDecisionBar' + (count > 0 ? ' hasUrgent' : '')} aria-label="待你拍板">
      <button type="button" className="wbDecisionHead" onClick={onToggle} aria-expanded={expanded}>
        <div className="wbDecisionHeadL">
          <span className={'wbDot ' + (count > 0 ? 'amber' : 'muted')}/>
          <strong>{count > 0 ? `待你拍板 ${count} 件` : `已沉降待办 ${sunk.length} 件`}</strong>
          {count > 0 && primary[0] && (
            <span className="wbDecisionPreview">
              {primary[0].projectName} · {primary[0].question || primary[0].title}
            </span>
          )}
        </div>
        <span className="wbDecisionToggle">{expanded ? '收起 ▴' : '展开原地拍板 ▾'}</span>
      </button>

      {expanded && (
        <div className="wbDecisionBody">
          {primary.map(card => {
            const id = cardIdentity(card)
            const dups = dupMap[id] ?? []
            return (
              <div key={id} className="wbDecisionCard">
                <div className="wbDecisionMeta">
                  <span className="wbProjTag">{card.projectName}</span>
                  <span className="wbKindTag">{card.kindLabel || '待决策'}</span>
                  <button
                    type="button"
                    className="wbLinkBtn"
                    onClick={() => onOpenQueue(card.decisionId ? { decisionId: card.decisionId } : { itemNumber: card.number, botName: card.botName })}
                  >在队列中打开 ↗</button>
                </div>
                <div className="wbDecisionQ">{card.question || card.title}</div>
                {card.summary && <p className="wbDecisionSum">{card.summary}</p>}
                <div className="wbDecisionOpts">
                  {card.replies.map((r, i) => (
                    <button
                      key={i}
                      type="button"
                      className={'wbOptBtn' + (r.recommended ? ' isRec' : '')}
                      disabled={busy}
                      title={r.detail || r.label}
                      onClick={() => void onRespond(card, r.answer || r.label)}
                    >
                      <span>{r.label}</span>
                      {r.recommended && <em>推荐</em>}
                    </button>
                  ))}
                </div>
                <DecisionCardReply card={card} busy={busy} onRespond={onRespond} />
                {dups.length > 0 && (
                  <details className="wbDupFold">
                    <summary>同项目另有 {dups.length} 条较旧待办已折叠</summary>
                    <ul>
                      {dups.map(d => (
                        <li key={cardIdentity(d)}>{d.question || d.title}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )
          })}

          {sunk.length > 0 && (
            <div className="wbSunkWrap">
              <button type="button" className="wbLinkBtn" onClick={() => setShowSunk(v => !v)}>
                {showSunk ? '收起' : '展开'}已沉降 / 稍后（超过 3 天 · {sunk.length} 条）
              </button>
              {showSunk && (
                <div className="wbSunkList">
                  {sunk.map(card => (
                    <div key={cardIdentity(card)} className="wbSunkItem">
                      <span>{card.projectName} · {card.question || card.title}</span>
                      <button
                        type="button"
                        className="wbLinkBtn"
                        onClick={() => onOpenQueue(card.decisionId ? { decisionId: card.decisionId } : { itemNumber: card.number, botName: card.botName })}
                      >查看</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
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
  onOpenQueue,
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
  onPinToTop: (task: CanvasTask) => Promise<void>
  onSteer: (taskId: string, text: string, opts: { interrupt?: boolean; projectId?: string; mode?: 'follow_up' | 'steer'; attachments?: AttachmentInput[] }) => Promise<boolean>
  cancelingMap: Record<string, boolean>
  pinBusyMap: Record<string, boolean>
  notify: (msg: string) => void
}) {
  const [statusFilter, setStatusFilter] = useState<WorkbenchStatusFilter>('all')
  const [projectFilter, setProjectFilter] = useState<string>('all')
  const [alertOpen, setAlertOpen] = useState(false)
  const [decisionOpen, setDecisionOpen] = useState(false)
  const [decisionBusy, setDecisionBusy] = useState(false)
  const [queueView, setQueueView] = useState<QueueView>()
  const [analytics, setAnalytics] = useState<{ loading: boolean; data?: CanvasUsageAnalyticsResult }>({ loading: false })
  const [usageCache, setUsageCache] = useState<Record<string, CanvasTaskUsageResult>>({})
  const usageInflight = useRef<Set<string>>(new Set())

  const [selectedTaskId, setSelectedTaskId] = useState<string>('')
  const [selectedStageKey, setSelectedStageKey] = useState<WorkbenchStageKey>('coding')

  const [artifactsState, setArtifactsState] = useState<{ taskId: string; loading: boolean; data?: CanvasTaskArtifactsResult }>({ taskId: '', loading: false })
  const [logsState, setLogsState] = useState<{ taskId: string; loading: boolean; data?: CanvasTaskLogsResult }>({ taskId: '', loading: false })
  const [steerText, setSteerText] = useState('')
  const [steerInterrupt, setSteerInterrupt] = useState(false)
  const [steerBusy, setSteerBusy] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const steerAtt = useAttachments()
  const canSendSteer = !steerBusy && !steerAtt.uploading && (steerText.trim().length > 0 || steerAtt.readyAttachments.length > 0)

  const loadQueue = useCallback(async () => {
    try {
      const next = await rpc.request('queue.getState', { tab: 'queue', includeHidden })
      setQueueView(next)
    } catch {
      // Quiet fallback when queue view cannot be fetched.
    }
  }, [includeHidden])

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
    void loadQueue()
    void loadAnalytics()
  }, [loadQueue, loadAnalytics, state?.syncedAt])

  const allEntries = useMemo(() => flattenWorkbenchTasks(state?.projects ?? []), [state?.projects])
  const filteredEntries = useMemo(
    () => filterWorkbenchTasks(allEntries, { status: statusFilter, projectId: projectFilter }),
    [allEntries, statusFilter, projectFilter]
  )

  const statusCounts = useMemo(() => {
    const projectScoped = projectFilter === 'all' ? allEntries : allEntries.filter(e => e.project.id === projectFilter)
    return {
      all: projectScoped.length,
      running: projectScoped.filter(e => e.task.tone === 'running' && !isTaskAttention(e.task)).length,
      attention: projectScoped.filter(e => isTaskAttention(e.task)).length,
      done: projectScoped.filter(e => e.task.tone === 'done').length
    }
  }, [allEntries, projectFilter])

  const modelAlerts = useMemo(
    () => computeWorkbenchModelAlerts(allEntries, state?.modelIssues, state?.modelWarnings),
    [allEntries, state?.modelIssues, state?.modelWarnings]
  )

  // Fetch real per-task usage for visible kernel tasks (cached, lazy, capped).
  useEffect(() => {
    const targets = filteredEntries
      .map(e => e.task)
      .filter(t => (!t.source || t.source === 'kernel') && !usageCache[t.id] && !usageInflight.current.has(t.id))
      .slice(0, 12)
    if (!targets.length) return
    for (const t of targets) {
      usageInflight.current.add(t.id)
      void rpc.request('canvas.getTaskUsage', { taskId: t.id })
        .then(res => setUsageCache(prev => ({ ...prev, [t.id]: res })))
        .catch(() => setUsageCache(prev => ({ ...prev, [t.id]: { supported: false, steps: [], anomalies: [] } })))
        .finally(() => { usageInflight.current.delete(t.id) })
    }
  }, [filteredEntries, usageCache])

  // Auto-select first task when list loads or current selection vanishes.
  useEffect(() => {
    if (!filteredEntries.length) {
      if (selectedTaskId) setSelectedTaskId('')
      return
    }
    if (!filteredEntries.some(e => e.task.id === selectedTaskId)) {
      const first = filteredEntries[0]
      setSelectedTaskId(first.task.id)
      setSelectedStageKey(defaultStageForTask(buildTaskStagePipeline(first.task, usageCache[first.task.id])))
    }
  }, [filteredEntries, selectedTaskId, usageCache])

  const selectedEntry = useMemo(
    () => filteredEntries.find(e => e.task.id === selectedTaskId) ?? allEntries.find(e => e.task.id === selectedTaskId) ?? null,
    [filteredEntries, allEntries, selectedTaskId]
  )

  const selectedPipeline = useMemo(
    () => selectedEntry ? buildTaskStagePipeline(selectedEntry.task, usageCache[selectedEntry.task.id]) : [],
    [selectedEntry, usageCache]
  )
  const selectedStage = useMemo(
    () => selectedPipeline.find(n => n.key === selectedStageKey) ?? selectedPipeline[0] ?? null,
    [selectedPipeline, selectedStageKey]
  )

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
      setLogsState({ taskId: task.id, loading: false, data: { lines: [], source: 'unavailable', message: '暂无记录', fetchedAt: Date.now() } })
    }
  }, [])

  useEffect(() => {
    setConfirmCancel(false)
    setSteerText('')
    steerAtt.clear()
    if (!selectedEntry) return
    void fetchArtifacts(selectedEntry.task)
    void fetchLogs(selectedEntry.task)
  }, [selectedEntry?.task.id, fetchArtifacts, fetchLogs])

  const handleSelectTask = (task: CanvasTask, stageKey?: WorkbenchStageKey) => {
    setSelectedTaskId(task.id)
    const pipe = buildTaskStagePipeline(task, usageCache[task.id])
    setSelectedStageKey(stageKey ?? defaultStageForTask(pipe))
  }

  const handleRespond = async (card: QueueCard, text: string, attachments?: AttachmentInput[]): Promise<boolean> => {
    setDecisionBusy(true)
    try {
      await rpc.request('queue.respond', {
        itemNumber: card.number,
        botName: card.botName,
        decisionId: card.decisionId,
        eventId: card.eventId,
        projectName: card.projectName,
        itemTitle: card.title,
        chatId: card.chatId,
        responseText: text,
        ...(attachments?.length ? { attachments } : {})
      })
      if (card.source === 'bot' && card.kind !== 'grill') {
        setQueueView(view => view && {
          ...view,
          activeQueue: view.activeQueue.filter(current =>
            current.botName !== card.botName || current.number !== card.number || current.eventId !== card.eventId)
        })
      }
      notify(card.source === 'kernel' ? '已答复内核决策卡' : '已发送回复')
      await loadQueue()
      onRefresh()
      return true
    } catch (err) {
      notify(err instanceof Error ? err.message : '回复失败，请重试')
      return false
    } finally {
      setDecisionBusy(false)
    }
  }

  const submitSteer = async () => {
    if (!selectedEntry || !canSendSteer) return
    setSteerBusy(true)
    try {
      const ok = await onSteer(selectedEntry.task.id, steerText.trim(), {
        interrupt: steerInterrupt,
        projectId: selectedEntry.task.projectId,
        mode: steerInterrupt ? 'steer' : 'follow_up',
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

  const hiddenProjects = state?.hiddenProjects ?? 0
  const projectOptions = useMemo(() => (state?.projects ?? []).map(p => ({ id: p.id, name: p.name })), [state?.projects])

  const selectedTaskUsage = selectedEntry ? usageCache[selectedEntry.task.id] : undefined
  const taskStageShares = useMemo(() => {
    if (!selectedTaskUsage?.supported || !selectedTaskUsage.steps.length) return []
    return aggregateTaskStageShares(selectedTaskUsage.steps, selectedTaskUsage.totals?.totalTokens)
  }, [selectedTaskUsage])

  const relatedFiles = useMemo(() => {
    if (!selectedEntry) return [] as { kind: string; label: string; detail?: string }[]
    const out: { kind: string; label: string; detail?: string }[] = []
    if (artifactsState.taskId === selectedEntry.task.id && artifactsState.data?.supported) {
      for (const art of artifactsState.data.artifacts) {
        out.push({
          kind: ARTIFACT_KIND_ZH[art.kind] || art.kind,
          label: art.uri || art.summary,
          detail: [art.uri ? art.summary : '', formatBytes(art.sizeBytes)].filter(Boolean).join(' · ') || undefined
        })
      }
    }
    for (const chk of selectedEntry.task.checks ?? []) {
      for (const p of chk.paths ?? []) {
        if (!out.some(item => item.label === p)) out.push({ kind: chk.label, label: p })
      }
    }
    for (const col of selectedEntry.project.collisions ?? []) {
      if (col.taskIds.includes(selectedEntry.task.id) && !out.some(item => item.label === col.file)) {
        out.push({ kind: '文件碰撞', label: col.file, detail: `涉及 ${col.taskIds.length} 个并发任务` })
      }
    }
    return out
  }, [selectedEntry, artifactsState])

  const selectedTimeline = useMemo(() => {
    if (!selectedEntry) return [] as { ts?: number; text: string; meta?: string }[]
    const items: { ts?: number; text: string; meta?: string }[] = []
    if (selectedStage?.steps.length) {
      for (const s of selectedStage.steps) {
        items.push({
          ts: s.startedAt || s.endedAt,
          text: `${selectedStage.label} · ${s.model || s.provider || '未知模型'} · ${usageStatusMeta(s.status).label}`,
          meta: [formatDurationMs(s.durationMs), s.totalTokens > 0 ? `${formatTokensCompact(s.totalTokens)} Token` : ''].filter(Boolean).join(' · ')
        })
      }
    }
    for (const ev of (selectedEntry.task.timeline?.length ? selectedEntry.task.timeline : selectedEntry.task.events)) {
      items.push({ ts: ev.at, text: ev.text })
    }
    return items
  }, [selectedEntry, selectedStage])

  const selectedFault = selectedEntry ? health(selectedEntry.task) : undefined
  const activeLogs = selectedEntry && logsState.taskId === selectedEntry.task.id ? logsState.data : undefined

  return (
    <div className="wbRoot">
      {/* Top compact command bar */}
      <header className="wbTopbar">
        <div className="wbTopbarL">
          <div className="wbStatusTabs" role="tablist" aria-label="任务状态筛选">
            {([
              ['all', '全部', statusCounts.all],
              ['running', '运行中', statusCounts.running],
              ['attention', '异常·需关注', statusCounts.attention],
              ['done', '已完成', statusCounts.done]
            ] as const).map(([key, lbl, cnt]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={statusFilter === key}
                className={'wbStatusBtn' + (statusFilter === key ? ' isActive' : '') + (key === 'attention' && cnt > 0 ? ' isWarn' : '')}
                onClick={() => setStatusFilter(key)}
              >
                <span>{lbl}</span>
                <b>{cnt}</b>
              </button>
            ))}
          </div>

          <select
            className="wbProjSelect"
            aria-label="项目筛选"
            value={projectFilter}
            onChange={e => setProjectFilter(e.target.value)}
          >
            <option value="all">全部项目（{projectOptions.length}）</option>
            {projectOptions.map(p => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>

          <label className="wbHiddenToggle" title="默认隐藏 (hidden)、Temp 临时仓、onboard-live / repo / e2e-sandbox 测试仓及冒烟探针">
            <input
              type="checkbox"
              checked={includeHidden}
              onChange={e => onToggleHidden(e.target.checked)}
            />
            <span>显示测试/隐藏仓{hiddenProjects > 0 ? ` (${hiddenProjects})` : ''}</span>
          </label>

          {modelAlerts.length > 0 && (
            <div className="wbModelAlertWrap">
              <button
                type="button"
                className="wbModelAlertBtn"
                onClick={() => setAlertOpen(v => !v)}
                aria-expanded={alertOpen}
                title={modelAlerts.map(a => `${a.model}: ${a.reason}`).join('\n')}
              >
                <span className="wbAlertLamp"/>
                <span>{modelAlerts[0].model} · {modelAlerts.length > 1 ? `${modelAlerts.length} 项模型告警` : modelAlerts[0].reason}</span>
              </button>
              {alertOpen && (
                <div className="wbAlertPopover" role="dialog" aria-label="模型告警明细">
                  <div className="wbAlertPopHead">
                    <strong>模型告警（{modelAlerts.length}）</strong>
                    <button type="button" className="wbLinkBtn" onClick={() => { setAlertOpen(false); onOpenModels() }}>去模型设置 ↗</button>
                  </div>
                  <ul>
                    {modelAlerts.map(a => (
                      <li key={a.key}>
                        <code>{a.model}</code>
                        <span>{a.reason}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="wbTopbarR">
          <span className={'wbConnDot ' + (online ? 'isOn' : 'isOff')} title={online ? '内核在线' : '内核离线或重连中'}/>
          <button type="button" className="wbToolBtn" onClick={onSwitchToDag}>依赖图视图</button>
          <button type="button" className="wbToolBtn" onClick={onOpenModels}>模型设置</button>
          <button type="button" className="wbToolBtn" onClick={() => { void loadQueue(); void loadAnalytics(); onRefresh() }}>刷新</button>
        </div>
      </header>

      {/* Compact Decision Strip (3-in-1) */}
      <DecisionStrip
        queueView={queueView}
        expanded={decisionOpen}
        onToggle={() => setDecisionOpen(v => !v)}
        busy={decisionBusy}
        onRespond={handleRespond}
        onOpenQueue={onOpenQueue}
      />

      {/* Global Stage Token Share Bar */}
      <GlobalStageShareStrip analytics={analytics.data} loading={analytics.loading}/>

      {/* Main Two-Column Workbench */}
      <div className="wbGrid">
        {/* Left Column: Task Pipeline Cards */}
        <section className="wbListCol" aria-label="任务环节流水线列表">
          {!filteredEntries.length ? (
            <div className="wbEmpty">
              {!state ? '正在同步真实任务数据…' : state.error || '当前筛选条件下没有任务'}
            </div>
          ) : (
            filteredEntries.map(({ task, project }) => {
              const isSelected = selectedEntry?.task.id === task.id
              const pipeline = buildTaskStagePipeline(task, usageCache[task.id])
              const faulted = reportingFault(task)
              const isDanger = task.tone === 'failed' || faulted || Boolean(task.stalled)
              const headline = summarizeTaskHeadline(task)
              return (
                <article
                  key={task.id}
                  className={'wbTaskCard' + (isSelected ? ' isSelected' : '') + (isDanger ? ' isDanger' : '')}
                  onClick={() => handleSelectTask(task)}
                >
                  <div className="wbTaskCardHead">
                    <div className="wbTaskMetaL">
                      <span className="wbProjTag">{project.name}</span>
                      <span className={'wbToneBadge tone-' + task.tone}>{task.label}</span>
                      <h3 title={task.title}>{task.title}</h3>
                    </div>
                    <span className="wbElapsed">{task.elapsed}</span>
                  </div>

                  {/* Clickable Stage Pipeline Chain */}
                  <div className="wbPipelineRow" role="group" aria-label={`${task.title} 环节流水线`}>
                    {pipeline.map((node, idx) => {
                      const isStageActive = isSelected && selectedStage?.key === node.key
                      return (
                        <div key={node.key} className="wbStageCell">
                          {idx > 0 && <span className="wbStageArrow" aria-hidden>›</span>}
                          <button
                            type="button"
                            className={'wbStageNode st-' + node.state + (isStageActive ? ' isFocus' : '')}
                            onClick={e => {
                              e.stopPropagation()
                              handleSelectTask(task, node.key)
                            }}
                            title={`${node.label}（${STAGE_STATE_ZH[node.state]}）${node.model ? ' · ' + node.model : ''}${node.tokenShare !== null ? ' · Token 占比 ' + node.tokenShareText : ''}`}
                          >
                            <div className="wbStageTop">
                              <span className={'wbStageDot st-' + node.state}/>
                              <strong>{node.label}</strong>
                              <span className="wbStageShare">{node.tokenShareText}</span>
                            </div>
                            <div className="wbStageSub">
                              <span>{node.model || node.provider || '—'}</span>
                              <span>
                                {node.durationText}
                                {node.runs > 0 ? ` · ${node.runs}次` : ''}
                              </span>
                            </div>
                          </button>
                        </div>
                      )
                    })}
                  </div>

                  <div className={'wbTaskHeadline' + (isDanger ? ' isDanger' : '')} title={headline}>
                    {headline}
                  </div>
                </article>
              )
            })
          )}
        </section>

        {/* Right Column: Stage Microscope */}
        <aside className="wbMicroCol" aria-label="环节现场显微镜">
          {!selectedEntry || !selectedStage ? (
            <div className="wbEmpty">点击左侧任意任务或环节节点查看现场明细</div>
          ) : (
            <div className="wbMicroBody">
              <div className="wbMicroHead">
                <div>
                  <div className="wbMicroCrumb">
                    <span>{selectedEntry.project.name}</span>
                    <span>/</span>
                    <strong>{selectedStage.label}（{selectedStage.roleLabel}）</strong>
                  </div>
                  <h2>{selectedEntry.task.title}</h2>
                </div>
                <span className={'wbToneBadge tone-' + selectedEntry.task.tone}>{selectedEntry.task.label}</span>
              </div>

              {/* Stage KPI Grid */}
              <div className="wbKpiGrid">
                <div className="wbKpi">
                  <span>状态</span>
                  <strong className={'wbStateTxt st-' + selectedStage.state}>{STAGE_STATE_ZH[selectedStage.state]}</strong>
                </div>
                <div className="wbKpi">
                  <span>实际模型</span>
                  <strong title={selectedStage.model || selectedStage.provider || '暂无记录'}>
                    {selectedStage.model || selectedStage.provider || '暂无记录'}
                  </strong>
                </div>
                <div className="wbKpi">
                  <span>本环节 Token 占比</span>
                  <strong>{selectedStage.tokenShare !== null ? selectedStage.tokenShareText : '暂无记录'}</strong>
                </div>
                <div className="wbKpi">
                  <span>耗时 / 次数</span>
                  <strong>
                    {selectedStage.durationText !== '—' ? selectedStage.durationText : '暂无记录'}
                    {selectedStage.runs > 0 ? ` · ${selectedStage.runs} 次` : ''}
                  </strong>
                </div>
              </div>

              {/* Stage Token Breakdown */}
              <section className="wbSection">
                <h4>本环节 Token 分项</h4>
                {selectedStage.totalTokens === null ? (
                  <p className="wbNoData">暂无记录</p>
                ) : (
                  <div className="wbTokenDetailRow">
                    <span>输入 <b>{formatTokens(selectedStage.inputTokens ?? 0)}</b></span>
                    <span>缓存读取 <b>{formatTokens(selectedStage.cacheReadTokens ?? 0)}</b></span>
                    <span>未缓存 <b>{formatTokens(selectedStage.uncachedInputTokens ?? 0)}</b></span>
                    <span>输出 <b>{formatTokens(selectedStage.outputTokens ?? 0)}</b></span>
                    <span>合计 <b>{formatTokens(selectedStage.totalTokens)}</b></span>
                    <span>缓存率 <b>{formatPct((selectedStage.inputTokens ?? 0) > 0 ? (selectedStage.cacheReadTokens ?? 0) / (selectedStage.inputTokens ?? 1) : undefined)}</b></span>
                  </div>
                )}
              </section>

              {/* Task Stage Distribution Bar */}
              <section className="wbSection">
                <h4>本任务各环节 Token 分布</h4>
                {!taskStageShares.length || !taskStageShares.some(s => s.share > 0) ? (
                  <p className="wbNoData">暂无记录</p>
                ) : (
                  <>
                    <div className="stageStackBar wbStackBar">
                      {taskStageShares.map(st => {
                        const pct = st.share * 100
                        if (pct <= 0) return null
                        return (
                          <i
                            key={st.key}
                            className={usageStageColorClass(st.key)}
                            style={{ width: `${pct}%` }}
                            title={`${st.label}：${pct.toFixed(1)}% · ${formatTokens(st.totalTokens)} Token`}
                          />
                        )
                      })}
                    </div>
                    <div className="wbStageLegend">
                      {taskStageShares.map(st => (
                        <span key={st.key} className="wbLegendItem">
                          <i className={'stageDot ' + usageStageColorClass(st.key)}/>
                          <span>{st.label}</span>
                          <b>{st.share > 0 ? `${(st.share * 100).toFixed(1)}%` : '0%'}</b>
                          <small>{st.runs}次</small>
                        </span>
                      ))}
                    </div>
                  </>
                )}
              </section>

              {/* Real Action Buttons */}
              <section className="wbSection">
                <h4>现场操作</h4>
                <div className="wbActions">
                  {selectedEntry.task.source !== 'session' && (
                    <button type="button" className="wbToolBtn" disabled={busy} onClick={() => onTaskAction('chat', selectedEntry.task)}>
                      跳对话 ↗
                    </button>
                  )}
                  {(selectedEntry.task.workspace || selectedEntry.task.branch || selectedEntry.task.dispatchId) && (
                    <button type="button" className="wbToolBtn" disabled={busy} onClick={() => onTaskAction('workspace', selectedEntry.task)}>
                      跳工作区 ↗
                    </button>
                  )}
                  {canPin(selectedEntry.task) && (
                    <button type="button" className="wbToolBtn" disabled={busy || !online || Boolean(pinBusyMap[selectedEntry.task.id])} onClick={() => void onPinToTop(selectedEntry.task)}>
                      {pinBusyMap[selectedEntry.task.id] ? '置顶中…' : '置顶'}
                    </button>
                  )}
                  {selectedEntry.task.actions.filter(a => a !== 'cancel').map(a => (
                    <button key={a} type="button" className="wbToolBtn" disabled={busy || !online} onClick={() => onTaskAction(a, selectedEntry.task)}>
                      {ACTION_LABEL[a]}
                    </button>
                  ))}
                  {canForceCancel(selectedEntry.task) && !confirmCancel && (
                    <button type="button" className="wbBtnDanger" disabled={busy || !online || Boolean(cancelingMap[selectedEntry.task.id])} onClick={() => setConfirmCancel(true)}>
                      {cancelingMap[selectedEntry.task.id] ? '取消中…' : '取消任务'}
                    </button>
                  )}
                  {confirmCancel && (
                    <span className="wbConfirmInline">
                      <button type="button" className="wbBtnDangerSolid" onClick={() => { setConfirmCancel(false); void onForceCancel(selectedEntry.task, '统一工作台手动取消') }}>确认取消</button>
                      <button type="button" className="wbToolBtn" onClick={() => setConfirmCancel(false)}>再想想</button>
                    </span>
                  )}
                </div>

                {canSteer(selectedEntry.task) && (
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
                    <div className="wbSteerRow">
                      <AttachButton disabled={steerBusy} onClick={steerAtt.openPicker} />
                      <input {...steerAtt.fileInputProps} />
                      <input
                        type="text"
                        className="wbInput"
                        value={steerText}
                        disabled={steerBusy}
                        onChange={e => setSteerText(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && canSendSteer) { e.preventDefault(); void submitSteer() } }}
                        placeholder="输入纠偏指令 Steer，或粘贴截图/拖入文件…"
                      />
                      <label className="wbInlineCheck">
                        <input type="checkbox" checked={steerInterrupt} onChange={e => setSteerInterrupt(e.target.checked)}/>
                        <span>打断</span>
                      </label>
                      <button type="button" className="wbBtnPrimary" disabled={!canSendSteer} onClick={() => void submitSteer()}>
                        {steerBusy ? '发送中…' : steerAtt.uploading ? '保存中…' : '发送纠偏'}
                      </button>
                    </div>
                  </div>
                )}
              </section>

              {/* Execution Steps Timeline */}
              <section className="wbSection">
                <h4>执行步骤时间线</h4>
                {!selectedTimeline.length ? (
                  <p className="wbNoData">暂无记录</p>
                ) : (
                  <ul className="wbTimeline">
                    {selectedTimeline.slice(0, 14).map((ev, i) => (
                      <li key={i}>
                        <time>{ev.ts ? clock(ev.ts) : '—'}</time>
                        <span>{ev.text}</span>
                        {ev.meta && <small>{ev.meta}</small>}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Changed Files / Artifacts */}
              <section className="wbSection">
                <h4>涉及/改动文件与产物</h4>
                {artifactsState.loading && artifactsState.taskId === selectedEntry.task.id ? (
                  <p className="wbNoData">读取中…</p>
                ) : !relatedFiles.length ? (
                  <p className="wbNoData">暂无记录</p>
                ) : (
                  <ul className="wbFileList">
                    {relatedFiles.map((f, i) => (
                      <li key={i}>
                        <span className="wbFileKind">{f.kind}</span>
                        <code title={f.label}>{f.label}</code>
                        {f.detail && <small>{f.detail}</small>}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Verification / Test Summary */}
              <section className="wbSection">
                <h4>验货 / 测试结果摘要</h4>
                {!selectedEntry.task.checks?.length && !selectedEntry.task.commandStats && !selectedEntry.task.review ? (
                  <p className="wbNoData">暂无记录</p>
                ) : (
                  <div className="wbVerifyBox">
                    {selectedEntry.task.commandStats && (
                      <div className="wbCmdRow">
                        <span>命令 <b>{selectedEntry.task.commandStats.total}</b></span>
                        <span>通过 <b>{selectedEntry.task.commandStats.passed}</b></span>
                        <span>失败 <b className={selectedEntry.task.commandStats.failed > 0 ? 'wbDangerTxt' : ''}>{selectedEntry.task.commandStats.failed}</b></span>
                        {selectedEntry.task.commandStats.testsExecuted > 0 && (
                          <span>单测 <b>{selectedEntry.task.commandStats.testsExecuted}</b></span>
                        )}
                      </div>
                    )}
                    {selectedEntry.task.checks && selectedEntry.task.checks.length > 0 && (
                      <ul className="wbCheckList">
                        {selectedEntry.task.checks.map(chk => (
                          <li key={chk.id} className={'chk-' + chk.status}>
                            <span>{chk.label}</span>
                            <b>{CHECK_STATUS_ZH[chk.status] || chk.status}</b>
                            {chk.detail && <small>{chk.detail}</small>}
                          </li>
                        ))}
                      </ul>
                    )}
                    {selectedEntry.task.review && (
                      <div className="wbReviewBox">
                        <div>
                          <span>跨模型审查</span>
                          {selectedEntry.task.review.reviewerProvider && <code>{selectedEntry.task.review.reviewerProvider}</code>}
                          <b>{selectedEntry.task.review.status === 'approved' ? '已批准' : selectedEntry.task.review.status === 'rejected' ? '未通过' : selectedEntry.task.review.status || '—'}</b>
                        </div>
                        {selectedEntry.task.review.summary && <p>{selectedEntry.task.review.summary}</p>}
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Latest Output / Error Log */}
              <section className="wbSection">
                <div className="wbSecHead">
                  <h4>最新输出 / 报错日志原文</h4>
                  <button type="button" className="wbLinkBtn" disabled={logsState.loading} onClick={() => void fetchLogs(selectedEntry.task)}>
                    {logsState.loading ? '读取中…' : '刷新日志'}
                  </button>
                </div>
                {selectedFault && !selectedFault.recoveredAt && (
                  <div className="wbFaultBanner">
                    <strong>{selectedFault.model} · {selectedFault.reason}</strong>
                    {selectedFault.progress?.text && <span>最后进度：{selectedFault.progress.text}</span>}
                  </div>
                )}
                {selectedEntry.task.decision?.contextMd && (
                  <pre className="wbLogPre">{selectedEntry.task.decision.contextMd}</pre>
                )}
                {logsState.loading && logsState.taskId === selectedEntry.task.id ? (
                  <p className="wbNoData">读取中…</p>
                ) : activeLogs?.lines.length ? (
                  <pre className="wbLogPre">{activeLogs.lines.join('\n')}</pre>
                ) : !selectedEntry.task.decision?.contextMd && !(selectedFault && !selectedFault.recoveredAt) ? (
                  <p className="wbNoData">暂无记录</p>
                ) : null}
              </section>
            </div>
          )}
        </aside>
      </div>
    </div>
  )
}
