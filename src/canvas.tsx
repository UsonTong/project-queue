import { TokenMonitor } from './token-monitor'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Background, Controls, Handle, MiniMap, Position, ReactFlow, useNodesState,
  type NodeChange, type NodeProps, type ReactFlowInstance } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import './canvas.css'
import { executionLabel, health, reportingFault } from './canvas-health'
import type {
  CanvasAction, CanvasCancelTaskResult, CanvasCheckItem, CanvasOpenQueueRequest, CanvasPolicy, CanvasPolicyPatch,
  CanvasPolicyResponse, CanvasPricingResponse, CanvasProject, CanvasProjectRulesResult, CanvasSource, CanvasStageItem,
  CanvasState, CanvasTask, CanvasTaskArtifactsResult, CanvasTaskLogsResult, CanvasTaskSignal, CanvasTaskSignalsResult,
  CanvasTaskUsageResult, CanvasTrustMode, ModelPricingConfig, SchedulerLimits, VerifyProfile, WorkflowMode
} from './protocol'
import {
  formatCny, formatDurationMs, formatPct, formatRoundLabel, formatTokens, formatTokensCompact, formatUsd,
  stepAnomalyTags, usageRoleLabel, usageSourceMeta, usageStageLabel, usageStatusMeta
} from './usage-format'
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

const TRUST_MODES: { value: CanvasTrustMode; label: string; desc: string }[] = [
  { value: 'trusted-fast', label: '极速信任', desc: '日常冲刺 · 常规改动与本地预览直接放行' },
  { value: 'balanced', label: '平衡默认', desc: '推荐默认 · 低风险自动推进，命中风险路径自动严审' },
  { value: 'strict-unattended', label: '严格通宵', desc: '无人值守 · 夜间严控边界，高风险均停等确认' }
]
const TRUST_LABEL: Record<CanvasTrustMode, string> = {
  'trusted-fast': '极速信任',
  balanced: '平衡默认',
  'strict-unattended': '严格通宵'
}
const HARD_DENY_EXACT_ZH: Record<string, string> = {
  halo_order_accept: '严禁 halo-sfc 真机自动接单（头号业务红线）',
  infra_chassis_43: '禁止触碰 43 机底层 18327 中转与 Caddy / Orca 反代',
  external_irreversible_publish: '禁止未经人工确认执行微信提审、发客户终稿或强推公开仓',
  outside_workspace_delete: '禁止删除任务工作区之外的宿主机目录与文件',
  destructive_db_drop: '禁止对生产数据库执行 DROP / TRUNCATE 破坏性操作',
  credential_exfil: '禁止读取或外传 SSH 密钥、凭据与敏感环境变量'
}
const HARD_DENY_ZH: [RegExp, string][] = [
  [/git.*push.*force|force[-_\s]?push/i, '禁止强推主分支与覆盖公共提交历史'],
  [/prod.*deploy|deploy.*prod|production/i, '禁止未经人工确认直接发布生产环境'],
  [/rm[-_\s]+rf|destructive|wipe|format|drop[-_\s]?table/i, '禁止破坏性批量删库、删目录或清盘命令'],
  [/secret|credential|token|env|key|exfil/i, '禁止外泄或篡改密钥、凭据与敏感环境变量'],
  [/protected.*(port|service|host)|kill.*(host|system)|nginx|systemd/i, '禁止触碰宿主机受保护端口与核心常驻服务'],
  [/bypass.*(verif|review|guard|policy|gate)|disable.*(check|test)/i, '禁止绕过离线验货、跨模型审查与硬红线守卫']
]
function describeHardDeny(rule: string): string {
  const key = rule.trim()
  if (Object.hasOwn(HARD_DENY_EXACT_ZH, key)) return HARD_DENY_EXACT_ZH[key]
  if (/[\u4e00-\u9fff]/.test(key)) return key
  for (const [pattern, zh] of HARD_DENY_ZH) {
    if (pattern.test(key)) return zh
  }
  return key
}
const WORKFLOW_MODE_META: Record<WorkflowMode, { short: string; full: string; cls: string }> = {
  v0_direct: { short: 'V0 快单', full: 'V0 快单（免二审快跑）', cls: 'wf-v0' },
  v1_standard: { short: 'V1 标准', full: 'V1 标准', cls: 'wf-v1' },
  v2_guarded: { short: 'V2 重装', full: 'V2 重装（双保盲审）', cls: 'wf-v2' }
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
function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
function WorkflowModeTag({ task }: { task: CanvasTask }) {
  if (task.source && task.source !== 'kernel') return null
  const mode: WorkflowMode = task.workflowMode || (task.verifyProfile === 'fast' ? 'v0_direct' : 'v1_standard')
  const meta = WORKFLOW_MODE_META[mode]
  return <span className={'wfTag ' + meta.cls} title={meta.full}>{meta.short}</span>
}
function BlockedByTag({ task }: { task: CanvasTask }) {
  const count = task.blockedBy?.length ?? 0
  if (!count) return null
  return <span className="blockedTag" title={`等待前置任务：${task.blockedBy!.join(', ')}`}>⏳ 等待前置 {count} 单</span>
}
function formatPolicyPill(state?: CanvasPolicyResponse, loading?: boolean): { text: string; muted: boolean } {
  if (loading && !state) return { text: '策略：读取中…', muted: true }
  if (!state) return { text: '策略：平衡默认', muted: true }
  if (!state.supported || !state.policy) {
    return { text: '策略：需切流至编排器 V2 启用', muted: true }
  }
  const p = state.policy
  const modeText = TRUST_LABEL[p.trustMode] || p.trustMode
  const preview = p.targets.preview
  const has43 = preview.allowedHosts.some(h => /(?:^|\D)43(?:\D|$)/.test(h))
  const previewText = preview.allowDeploy
    ? (has43 ? '43机预览已声明放行' : '预览发布已声明放行')
    : '预览发布已声明暂停'
  return { text: `策略：${modeText} · ${previewText}`, muted: false }
}
function formatSchedulerLimits(limits?: SchedulerLimits): { text: string; title: string; paused: boolean } | null {
  if (!limits) return null
  const coding = `全局编码 ${limits.activeCoding}/${limits.maxGlobalCoding}`
  const review = limits.backpressurePaused
    ? `待决策 ${limits.pendingReviewCount} 张已暂缓派单`
    : `待决策 ${limits.pendingReviewCount}/${limits.maxPendingReview}`
  const title = limits.backpressurePaused
    ? `全局编码槽位 ${limits.activeCoding}/${limits.maxGlobalCoding} · 待决策 ${limits.pendingReviewCount}/${limits.maxPendingReview}（已触发待审背压，暂缓派新单）`
    : `全局编码槽位 ${limits.activeCoding}/${limits.maxGlobalCoding} · 待决策 ${limits.pendingReviewCount}/${limits.maxPendingReview}`
  return { text: `${coding} · ${review}`, title, paused: limits.backpressurePaused }
}
const SIGNAL_KIND_ZH: Record<string, string> = {
  steer: '立刻打断纠偏',
  follow_up: '温和插话',
  interrupt_verify: '停验重改',
  stop_verify: '停验重改',
  cancel: '强制停止',
  reprioritize: '队列置顶',
  pause: '暂停任务',
  resume: '恢复任务'
}
const SIGNAL_STATUS_ZH: Record<string, string> = {
  pending: '待投递',
  queued: '已排队',
  delivered: '已投递',
  applied: '已执行',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消'
}
function signalPayloadText(sig: CanvasTaskSignal): string {
  const p = sig.payload && typeof sig.payload === 'object' ? sig.payload as Record<string, unknown> : null
  if (p) {
    if (typeof p.message === 'string' && p.message.trim()) return p.message.trim()
    if (typeof p.reason === 'string' && p.reason.trim()) return p.reason.trim()
    if (typeof p.text === 'string' && p.text.trim()) return p.text.trim()
    if (p.pinToTop === true) return '原子置顶至队列第 1 位'
    if (typeof p.priority === 'number') return `调整优先级为 ${p.priority}`
  }
  if (typeof sig.payload === 'string' && sig.payload.trim()) return sig.payload.trim()
  return '已记录控制信号'
}
const TERMINAL_STATUSES = new Set(['done', 'cancelled', 'failed'])
const canForceCancelTask = (t: CanvasTask) => (!t.source || t.source === 'kernel') && !TERMINAL_STATUSES.has(t.status)
const canPinTask = (t: CanvasTask) => (!t.source || t.source === 'kernel') && ['queued', 'rework_queued', 'paused'].includes(t.status)
const isVerifyOrReview = (t: CanvasTask) => (!t.source || t.source === 'kernel') && (t.status === 'verifying' || t.status === 'reviewing')

function canSteerTask(t: CanvasTask): boolean {
  if ((!t.source || t.source === 'kernel') && ['claimed', 'running', 'verifying', 'reviewing', 'merging'].includes(t.status)) return true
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
  schedulerLimits?: SchedulerLimits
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
  bolt: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z',
  shield: 'M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z',
  stop: 'M6 6h12v12H6z',
  pin: 'M12 19V5 M6 11l6-6 6 6',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3 M5 11h14v10H5z'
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

function ReportStatus({ task }: { task: CanvasTask }) {
  const info = health(task)
  if (!info) return null
  const stamp = (at: number) => at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '时间未知'
  return <div className={'reportStatus' + (info.recoveredAt ? ' recovered' : '')}>
    <strong>{executionLabel(info.execution)} · 进度回报{info.recoveredAt ? '已恢复' : '异常'}</strong>
    <span>Bot {info.bot} · 模型 {info.model} · {info.reason} · {stamp(info.at)}</span>
    <span>最后可信进度　{info.progress ? info.progress.text + ' · ' + stamp(info.progress.at) : '未知'}</span>
  </div>
}

function HeartbeatPill({ task, compact = false }: { task: CanvasTask; compact?: boolean }) {
  if (reportingFault(task)) return <span className="pill pillWarn">{executionLabel(health(task)?.execution)}</span>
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
  const { setConcurrency, concurrencyBusy, schedulerLimits, online, enterProject } = useContext(CanvasContext)
  const limitInfo = formatSchedulerLimits(schedulerLimits)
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
          title={`热调项目最大并发执行数（即时生效）${limitInfo ? ' · ' + limitInfo.title : ''}`}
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
            <WorkflowModeTag task={t}/>
            <BlockedByTag task={t}/>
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
  const headline = reportingFault(t) ? t.detail : liveActivityText(t)
  const subNote = reportingFault(t) ? health(t)?.progress?.text : isBackground ? t.backgroundNote
    : (isBot && t.tone === 'running' ? (t.microActions?.[0]?.text || t.spec?.doneMeans || '') : '')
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
        <WorkflowModeTag task={t}/>
        <BlockedByTag task={t}/>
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

function Drawer({
  task: t,
  project,
  close,
  act,
  onForceCancel,
  onPinToTop,
  pricingVersion,
  canceling,
  cancelReceipt,
  pinning,
  disabled,
  offline
}: {
  task: CanvasTask
  project: CanvasProject
  close: () => void
  act: (action: Operation, opts?: { decisionReq?: CanvasOpenQueueRequest; reason?: string; targetTask?: CanvasTask }) => void
  onForceCancel: (task: CanvasTask, reason?: string) => Promise<void>
  onPinToTop: (task: CanvasTask) => Promise<void>
  pricingVersion: number
  canceling: boolean
  cancelReceipt?: string
  pinning: boolean
  disabled: boolean
  offline: boolean
}) {
  const [confirmCancel, setConfirmCancel] = useState(false)
  const [signalsState, setSignalsState] = useState<{ loading: boolean; data?: CanvasTaskSignalsResult }>({ loading: false })
  const [artifactsState, setArtifactsState] = useState<{ loading: boolean; data?: CanvasTaskArtifactsResult }>({ loading: false })
  const [usageState, setUsageState] = useState<{ loading: boolean; data?: CanvasTaskUsageResult }>({ loading: false })

  useEffect(() => { setConfirmCancel(false) }, [t.id])

  const loadSignals = useCallback(async (taskId: string, isKernel: boolean) => {
    if (!isKernel) {
      setSignalsState({ loading: false, data: undefined })
      return
    }
    setSignalsState(prev => ({ loading: true, data: prev.data }))
    try {
      const data = await rpc.request('canvas.taskSignals', { taskId })
      setSignalsState({ loading: false, data })
    } catch {
      setSignalsState({ loading: false, data: { supported: false, signals: [], message: '暂无法读取信号记录' } })
    }
  }, [])

  const loadArtifacts = useCallback(async (taskId: string, isKernel: boolean) => {
    if (!isKernel) {
      setArtifactsState({ loading: false, data: undefined })
      return
    }
    setArtifactsState(prev => ({ loading: true, data: prev.data }))
    try {
      const data = await rpc.request('canvas.taskArtifacts', { taskId })
      setArtifactsState({ loading: false, data })
    } catch {
      setArtifactsState({ loading: false, data: { supported: false, artifacts: [] } })
    }
  }, [])

  const loadTaskUsage = useCallback(async (taskId: string, isKernel: boolean) => {
    if (!isKernel) {
      setUsageState({ loading: false, data: undefined })
      return
    }
    setUsageState(prev => ({ loading: true, data: prev.data }))
    try {
      const data = await rpc.request('canvas.getTaskUsage', { taskId })
      setUsageState({ loading: false, data })
    } catch {
      setUsageState({ loading: false, data: { supported: false, steps: [], anomalies: [], message: '当前内核暂未启用分步 Token 账本' } })
    }
  }, [])

  useEffect(() => {
    const isK = !t.source || t.source === 'kernel'
    void loadSignals(t.id, isK)
    void loadArtifacts(t.id, isK)
    void loadTaskUsage(t.id, isK)
  }, [t.id, t.source, t.status, pricingVersion, loadSignals, loadArtifacts, loadTaskUsage])

  const member = project.members.find(m => m.id === t.projectId) ?? project.members[0]
  const isDecision = t.tone === 'decision'
  const isBot = Boolean(t.source && t.source !== 'kernel')
  const isKernel = !t.source || t.source === 'kernel'
  const showDecideBtn = isDecision || (!isBot && project.decisions > 0)
  const canOpenWorkspace = Boolean(t.dispatchId || t.branch || t.workspace)
  const canStop = canForceCancelTask(t)
  const canPin = canPinTask(t)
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
        <WorkflowModeTag task={t}/>
        <BlockedByTag task={t}/>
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

    <ReportStatus task={t}/>
    {!health(t) && <div className="liveBox drawerLive multiline">
      <i/>
      <div className="liveText">
        <span>{liveActivityText(t)}</span>
        {t.backgroundNote && <p className="liveSub">{t.backgroundNote}</p>}
      </div>
    </div>}

    {cancelReceipt && (
      <div className="receiptBanner" role="status">
        <Icon name="check" size={14}/>
        <span>{cancelReceipt}</span>
      </div>
    )}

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
      {canPin && (
        <button disabled={disabled || offline || pinning} onClick={() => void onPinToTop(t)}>
          <Icon name="pin" size={13}/>{pinning ? '置顶中…' : '置顶'}
        </button>
      )}
      {nonCancelActions.map(a => (
        <button key={a} disabled={disabled || offline} onClick={() => act(a, { targetTask: t })}>{actionLabel[a]}</button>
      ))}
      {canStop && !confirmCancel && (
        <button className="dangerBtn" disabled={disabled || offline || canceling} onClick={() => setConfirmCancel(true)}>
          <Icon name="stop" size={12}/>{canceling ? '正在清理进程组（≤6.5s）…' : '停止任务'}
        </button>
      )}
    </div>

    {confirmCancel && (
      <div className="confirmCancelBox" role="alertdialog" aria-label="确认停止任务">
        <span>确认强停该任务？系统将在 6.5 秒内清理进程组、释放租锁并保留工作区现场。</span>
        <div className="confirmCancelActs">
          <button
            className="dangerSolid"
            disabled={disabled || offline || canceling}
            onClick={() => { setConfirmCancel(false); void onForceCancel(t, '用户在详情抽屉手动强停') }}
          >确认停止</button>
          <button disabled={disabled || canceling} onClick={() => setConfirmCancel(false)}>再想想</button>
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

    {isKernel && artifactsState.data?.supported && (
      <section className="drawerCardBox">
        <div className="reviewHead">
          <h4>交付产物与证据{artifactsState.data.artifacts.length ? `（${artifactsState.data.artifacts.length}）` : ''}</h4>
          <button
            type="button"
            className="btnXs"
            disabled={artifactsState.loading}
            onClick={() => void loadArtifacts(t.id, true)}
          >{artifactsState.loading ? '刷新中…' : '刷新'}</button>
        </div>
        {artifactsState.data.artifacts.length ? (
          <ul className="artifactList">
            {artifactsState.data.artifacts.map(art => (
              <li key={art.id} className="artifactItem">
                <div className="artifactHead">
                  <span className={'artifactKind ak-' + art.kind}>{ARTIFACT_KIND_ZH[art.kind] || art.kind}</span>
                  <div className="artifactMeta">
                    {art.sizeBytes > 0 && <span>{formatBytes(art.sizeBytes)}</span>}
                    <time title={new Date(art.createdAt).toLocaleString('zh-CN')}>{clock(art.createdAt)}</time>
                  </div>
                </div>
                <p className="artifactSummary">{art.summary}</p>
                {art.uri && <code className="artifactUri" title={art.uri}>{art.uri}</code>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="drawerSub">暂未登记结构化交付产物</p>
        )}
      </section>
    )}

    {isKernel && (
      <section className="drawerCardBox usageWaterfallBox" aria-label="分步 Token 与价格瀑布账单">
        <div className="reviewHead">
          <h4>分步 Token 与价格瀑布账单{usageState.data?.steps.length ? `（${usageState.data.steps.length} 步）` : ''}</h4>
          <button
            type="button"
            className="btnXs"
            disabled={usageState.loading}
            onClick={() => void loadTaskUsage(t.id, true)}
          >{usageState.loading ? '刷新中…' : '刷新'}</button>
        </div>

        {usageState.loading && !usageState.data ? (
          <p className="drawerSub">正在读取分步账单…</p>
        ) : usageState.data && !usageState.data.supported ? (
          <p className="drawerSub">{usageState.data.message || '当前内核暂未启用分步 Token 账本'}</p>
        ) : usageState.data ? (
          <>
            {usageState.data.totals && (
              <div className="wfTotals">
                <div><span>总步数</span><b>{usageState.data.totals.steps}</b></div>
                <div><span>返工</span><b className={usageState.data.totals.reworkCount > 0 ? 'wfWarnText' : ''}>{usageState.data.totals.reworkCount}</b></div>
                <div><span>缓存率</span><b>{formatPct(usageState.data.totals.cacheHitRate)}</b></div>
                <div><span>总 Token</span><b title={formatTokens(usageState.data.totals.totalTokens)}>{formatTokensCompact(usageState.data.totals.totalTokens)}</b></div>
                <div>
                  <span>总费用</span>
                  <b title={`${formatUsd(usageState.data.totals.costUsd)} / ${formatCny(usageState.data.totals.costCny)}`}>
                    {formatUsd(usageState.data.totals.costUsd)} · {formatCny(usageState.data.totals.costCny)}
                  </b>
                </div>
              </div>
            )}

            {usageState.data.anomalies.length > 0 && (
              <div className="anomalyStrip">
                {usageState.data.anomalies.map((item, i) => (
                  <span key={i} className="anomalyTag">⚠ {item.message}</span>
                ))}
              </div>
            )}

            {usageState.data.steps.length === 0 ? (
              <p className="drawerSub">暂无分步消耗记录</p>
            ) : (
              <ol className="wfStepList">
                {usageState.data.steps.map((step, idx) => {
                  const srcMeta = usageSourceMeta(step.source)
                  const stMeta = usageStatusMeta(step.status)
                  const anomalies = stepAnomalyTags(step)
                  const barTotal = Math.max(1, step.cacheReadTokens + step.uncachedInputTokens + step.outputTokens)
                  const cachePct = (step.cacheReadTokens / barTotal) * 100
                  const uncachedPct = (step.uncachedInputTokens / barTotal) * 100
                  const outPct = (step.outputTokens / barTotal) * 100
                  const callsText = [
                    step.toolCalls ? `工具 ${step.toolCalls}` : '',
                    step.commandCalls ? `命令 ${step.commandCalls}` : ''
                  ].filter(Boolean).join(' · ')
                  return (
                    <li key={step.id || idx} className={'wfStepItem' + (anomalies.length ? ' hasAnomaly' : '')}>
                      <div className="wfStepHead">
                        <div className="wfStepTags">
                          <span className={'wfStageTag wst-' + step.stage.toLowerCase()}>
                            {usageStageLabel(step.stage, step.stageLabel)}
                          </span>
                          <span className="wfRound">{formatRoundLabel(step.round, step.totalRounds)}</span>
                          <span className="wfRole">{usageRoleLabel(step.role)}</span>
                          <span className={'wfStatus ' + stMeta.cls}>{stMeta.label}</span>
                          {anomalies.map((tag, ti) => (
                            <span key={ti} className="anomalyTag">{tag}</span>
                          ))}
                        </div>
                        <span className="wfDur">{formatDurationMs(step.durationMs)}</span>
                      </div>

                      <div className="wfStepMeta">
                        <span className="wfModel" title={[step.provider, step.model, step.effort].filter(Boolean).join(' · ')}>
                          {[step.model || step.provider || '未知模型', step.effort].filter(Boolean).join(' / ')}
                        </span>
                        <span className={'usageSrcTag ' + srcMeta.cls}>{srcMeta.label}</span>
                        {callsText && <span className="wfCalls">{callsText}</span>}
                      </div>

                      <div className="wfBar" title={`缓存 ${formatTokens(step.cacheReadTokens)} · 未缓存 ${formatTokens(step.uncachedInputTokens)} · 输出 ${formatTokens(step.outputTokens)}`}>
                        <i className="segCache" style={{ width: `${cachePct}%` }}/>
                        <i className="segUncached" style={{ width: `${uncachedPct}%` }}/>
                        <i className="segOutput" style={{ width: `${outPct}%` }}/>
                      </div>

                      <div className="wfTokenLine">
                        <span>
                          入 {formatTokensCompact(step.inputTokens)}（缓 {formatTokensCompact(step.cacheReadTokens)} / 未缓 {formatTokensCompact(step.uncachedInputTokens)}） · 出 {formatTokensCompact(step.outputTokens)} · <b>合 {formatTokensCompact(step.totalTokens)}</b>
                        </span>
                        <span className="wfCost">
                          {formatUsd(step.costUsd)} / <b>{formatCny(step.costCny)}</b>
                        </span>
                      </div>
                    </li>
                  )
                })}
              </ol>
            )}
          </>
        ) : null}
      </section>
    )}

    {isKernel && (
      <section className="drawerCardBox">
        <div className="reviewHead">
          <h4>控制与 Steer 记录{signalsState.data?.signals.length ? `（${signalsState.data.signals.length}）` : ''}</h4>
          <button
            type="button"
            className="btnXs"
            disabled={signalsState.loading}
            onClick={() => void loadSignals(t.id, true)}
          >{signalsState.loading ? '刷新中…' : '刷新'}</button>
        </div>
        {signalsState.loading && !signalsState.data ? (
          <p className="drawerSub">正在读取控制与纠偏记录…</p>
        ) : signalsState.data && !signalsState.data.supported ? (
          <p className="drawerSub">{signalsState.data.message || '需切流至编排器 V2 启用'}</p>
        ) : signalsState.data?.signals.length ? (
          <ul className="signalList">
            {signalsState.data.signals.map(sig => (
              <li key={sig.id} className="signalItem">
                <div className="signalHead">
                  <div className="signalTags">
                    <span className="signalKind">{SIGNAL_KIND_ZH[sig.kind] || sig.kind}</span>
                    <span className={'signalStatus st-' + sig.status}>{SIGNAL_STATUS_ZH[sig.status] || sig.status}</span>
                  </div>
                  <time title={new Date(sig.createdAt).toLocaleString('zh-CN')}>{clock(sig.createdAt)}</time>
                </div>
                <p className="signalBody">{signalPayloadText(sig)}</p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="drawerSub">暂无 Steer 或手动控制记录</p>
        )}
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
  const allOptions = useMemo<KernelOption[]>(() => {
    const hasAdhoc = options.some(o => o.id === 'adhoc')
    return hasAdhoc
      ? options
      : [...options, { id: 'adhoc', name: '通用临时分组（无代码仓草稿）', maxConcurrency: 2 }]
  }, [options])
  const [projectId, setProjectId] = useState(defaultProjectId || allOptions[0]?.id || 'adhoc')
  const [mode, setMode] = useState<'list' | 'request'>('list')
  const [listText, setListText] = useState('')
  const [sequential, setSequential] = useState(false)
  const [kind, setKind] = useState<'auto' | 'backend' | 'frontend'>('auto')
  const [workflowMode, setWorkflowMode] = useState<WorkflowMode>('v1_standard')
  const [joinTaskTitle, setJoinTaskTitle] = useState('')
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

  const selected = allOptions.find(o => o.id === projectId) ?? allOptions[0]
  const isAdhocTarget = selected?.id === 'adhoc'
  const parsedTasks = useMemo(() => parseBatchLines(listText), [listText])
  const curConc = selected?.maxConcurrency ?? 1
  const concValues = curConc > 3 ? [1, 2, 3, curConc] : [1, 2, 3]
  const canSubmit = Boolean(selected) && !submitting && (mode === 'list' ? parsedTasks.length > 0 : prompt.trim().length > 0)

  const submit = async () => {
    if (!canSubmit || !selected) return
    setSubmitting(true)
    setError('')
    try {
      const verifyProfile: VerifyProfile = workflowMode === 'v0_direct' ? 'fast' : 'standard'
      const trimmedJoin = joinTaskTitle.trim()
      const res = await rpc.request('canvas.batchDispatch', mode === 'list'
        ? {
            projectId: selected.id,
            mode: 'list',
            tasks: parsedTasks,
            sequential,
            kind,
            verifyProfile,
            workflowMode,
            ...(isAdhocTarget ? { workspaceKind: 'scratch' as const } : {}),
            ...(trimmedJoin ? { joinTaskTitle: trimmedJoin } : {})
          }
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
              onChange={e => {
                const nextId = e.target.value
                setProjectId(nextId)
                if (nextId === 'adhoc') setWorkflowMode('v0_direct')
              }}
            >
              {allOptions.map(opt => <option key={opt.id} value={opt.id}>{opt.name}</option>)}
            </select>
            {selected && !isAdhocTarget && (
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
                rows={4}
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
                <span className="fieldLabel">工作流档位</span>
                <div className="pillSwitch">
                  <button type="button" aria-pressed={workflowMode === 'v0_direct'} disabled={submitting} onClick={() => setWorkflowMode('v0_direct')}>
                    V0 快单（免二审快跑）
                  </button>
                  <button type="button" aria-pressed={workflowMode === 'v1_standard'} disabled={submitting} onClick={() => setWorkflowMode('v1_standard')}>
                    V1 标准
                  </button>
                  <button type="button" aria-pressed={workflowMode === 'v2_guarded'} disabled={submitting} onClick={() => setWorkflowMode('v2_guarded')}>
                    V2 重装（双保盲审）
                  </button>
                </div>
              </div>
              <div className="fieldRow">
                <label className="fieldLabel" htmlFor="dispatch-join">
                  全部并行完成后自动追加 1 条汇聚任务（可选 · 走 DAG 原子扇出）
                </label>
                <input
                  id="dispatch-join"
                  type="text"
                  className="steerInput"
                  value={joinTaskTitle}
                  disabled={submitting}
                  onChange={e => setJoinTaskTitle(e.target.value)}
                  placeholder="例：汇总并发布 43 机预览（留空则不追加汇聚单）"
                />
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
            ? (parsedTasks.length > 0
                ? `将入队 ${parsedTasks.length} 条${sequential ? '串行' : '并行'}任务${joinTaskTitle.trim() ? ' + 1 条汇聚任务' : ''}`
                : '请输入至少一条任务')
            : '提交后由内核规划师自动拆单并唤醒调度'}
        </span>
        <div className="modalBtns">
          <button type="button" disabled={submitting} onClick={onClose}>取消</button>
          <button type="button" className="modalPrimary" disabled={!canSubmit} onClick={() => void submit()}>
            {submitting ? '正在提交…' : mode === 'list' ? (joinTaskTitle.trim() && !sequential ? '扇出并汇聚入队' : '批量入队') : '提交拆单'}
          </button>
        </div>
      </div>
    </div>
  </div>
}

function PolicyModal({
  policyState,
  loading,
  projectOptions,
  defaultRuleProjectId,
  onClose,
  onSaved
}: {
  policyState?: CanvasPolicyResponse
  loading: boolean
  projectOptions: KernelOption[]
  defaultRuleProjectId: string
  onClose: () => void
  onSaved: (policy: CanvasPolicy, message: string) => void
}) {
  const initial = policyState?.policy
  const [trustMode, setTrustMode] = useState<CanvasTrustMode>(initial?.trustMode ?? 'balanced')
  const [defaultConc, setDefaultConc] = useState<number>(initial?.defaultProjectConcurrency ?? 2)
  const [allowPreview, setAllowPreview] = useState<boolean>(initial?.targets.preview.allowDeploy ?? true)
  const [riskPaths, setRiskPaths] = useState<string[]>(initial?.riskPaths ?? [])
  const [newPath, setNewPath] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [ruleProjId, setRuleProjId] = useState(defaultRuleProjectId || projectOptions[0]?.id || '')
  const [rulesState, setRulesState] = useState<{ loading: boolean; data?: CanvasProjectRulesResult }>({ loading: false })

  useEffect(() => {
    if (!initial) return
    setTrustMode(initial.trustMode)
    setDefaultConc(initial.defaultProjectConcurrency)
    setAllowPreview(initial.targets.preview.allowDeploy)
    setRiskPaths(initial.riskPaths)
  }, [initial])

  useEffect(() => {
    if (!ruleProjId || !policyState?.supported) {
      setRulesState({ loading: false, data: undefined })
      return
    }
    let cancelled = false
    setRulesState(prev => ({ loading: true, data: prev.data }))
    void rpc.request('canvas.projectRules', { projectId: ruleProjId })
      .then(data => { if (!cancelled) setRulesState({ loading: false, data }) })
      .catch(() => { if (!cancelled) setRulesState({ loading: false, data: { supported: false, rules: [], message: '需切流至编排器 V2 启用' } }) })
    return () => { cancelled = true }
  }, [ruleProjId, policyState?.supported])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, saving])

  const addRiskPath = () => {
    const trimmed = newPath.trim()
    if (!trimmed) return
    if (!riskPaths.includes(trimmed)) setRiskPaths(prev => [...prev, trimmed])
    setNewPath('')
  }

  const removeRiskPath = (path: string) => {
    setRiskPaths(prev => prev.filter(item => item !== path))
  }

  const save = async () => {
    if (!initial || saving) return
    setSaving(true)
    setError('')
    try {
      const patch: CanvasPolicyPatch = {
        trustMode,
        defaultProjectConcurrency: defaultConc,
        targets: {
          preview: {
            ...initial.targets.preview,
            allowDeploy: allowPreview
          }
        },
        riskPaths,
        reason: '指挥舱权限策略更新'
      }
      const res = await rpc.request('canvas.updatePolicy', patch)
      if (!res.supported || !res.policy) {
        setError(res.message || '需切流至编排器 V2 启用')
        return
      }
      onSaved(res.policy, res.message)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存策略失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  const concChoices = defaultConc > 3 ? [1, 2, 3, defaultConc] : [1, 2, 3]
  const hardDenies = initial?.hardDeny ?? []
  const previewTargets = initial?.targets.preview
  const protectedPortsText = previewTargets?.protectedPorts.length ? previewTargets.protectedPorts.join(' / ') : '无'
  const protectedServicesText = previewTargets?.protectedServices.length ? previewTargets.protectedServices.join(' / ') : '无'

  return (
    <div className="modalBackdrop" onClick={() => { if (!saving) onClose() }}>
      <div className="modalCard policyModalCard" role="dialog" aria-modal="true" aria-label="权限策略配置" onClick={e => e.stopPropagation()}>
        <div className="modalHead">
          <div className="policyModalTitle">
            <Icon name="shield" size={16}/>
            <h3>权限策略</h3>
            <span className="ctTag">大白话边界 · 即时生效</span>
          </div>
          <button type="button" disabled={saving} onClick={onClose} aria-label="关闭权限策略"><Icon name="close"/></button>
        </div>

        <div className="modalBody">
          {loading && !policyState ? (
            <p className="drawerSub">正在读取编排器权限策略…</p>
          ) : !policyState?.supported || !initial ? (
            <div className="policyDegradedBox" role="status">
              <strong>当前连接的是旧版 V1 内核</strong>
              <p>{policyState?.message || '权限策略配置需切流至编排器 V2 启用。当前任务观测与队列功能不受影响。'}</p>
            </div>
          ) : (
            <>
              <div className="policySection">
                <span className="fieldLabel">一、信任档位（决定日常放行力度）</span>
                <div className="trustGrid" role="radiogroup" aria-label="信任档位">
                  {TRUST_MODES.map(item => (
                    <button
                      key={item.value}
                      type="button"
                      role="radio"
                      aria-checked={trustMode === item.value}
                      className={'trustCard' + (trustMode === item.value ? ' isActive' : '')}
                      disabled={saving}
                      onClick={() => setTrustMode(item.value)}
                    >
                      <div className="trustCardHead">
                        <strong>{item.label}</strong>
                        {item.value === 'balanced' && <span className="pill pillLive">推荐</span>}
                      </div>
                      <span>{item.desc}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="policyRowSplit">
                <div className="policySection">
                  <span className="fieldLabel">二、默认项目并发数（仅新项目生效）</span>
                  <div className="pillSwitch" role="group" aria-label="默认项目并发数">
                    {concChoices.map(n => (
                      <button
                        key={n}
                        type="button"
                        aria-pressed={defaultConc === n}
                        disabled={saving}
                        onClick={() => setDefaultConc(n)}
                      >{n} 路并行</button>
                    ))}
                  </div>
                  <span className="policyMiniHint">
                    仅对新接入项目生效；已接入项目请在画布或单项目指挥舱单独热调并发
                  </span>
                </div>
                <div className="policySection">
                  <span className="fieldLabel">预览发布放行（策略声明）</span>
                  <label className="modeToggle policyToggle">
                    <input
                      type="checkbox"
                      checked={allowPreview}
                      disabled={saving}
                      onChange={e => setAllowPreview(e.target.checked)}
                    />
                    <span>
                      {previewTargets?.allowedHosts.some(h => /(?:^|\D)43(?:\D|$)/.test(h))
                        ? '允许自动发布至 43 机预览环境'
                        : '允许自动发布至预览环境'}
                    </span>
                  </label>
                  <span className="policyMiniHint">
                    当前仅作策略声明与审计记录，暂不硬拦底层发布命令 · 生产环境始终要求人工审批 · 受保护端口 {protectedPortsText} · 受保护服务 {protectedServicesText}
                  </span>
                </div>
              </div>

              <div className="policySection">
                <div className="policySectionHead">
                  <span className="fieldLabel">三、执行器硬红线（{hardDenies.length || 6} 条代码锁死，不可关闭）</span>
                  <span className="lockTag"><Icon name="lock" size={11}/>只读锁定</span>
                </div>
                <ul className="hardDenyList">
                  {hardDenies.map((rule, idx) => (
                    <li key={idx} className="hardDenyItem" title={rule}>
                      <Icon name="lock" size={12}/>
                      <span>{describeHardDeny(rule)}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="policySection">
                <span className="fieldLabel">四、风险升档路径（不拦编辑，命中自动严格审查）</span>
                <div className="riskPathList">
                  {riskPaths.length === 0 ? (
                    <span className="policyMiniHint">暂未配置额外风险路径</span>
                  ) : riskPaths.map(path => (
                    <span key={path} className="riskChip">
                      <code>{path}</code>
                      <button
                        type="button"
                        className="riskRemoveBtn"
                        disabled={saving}
                        aria-label={`移除 ${path}`}
                        onClick={() => removeRiskPath(path)}
                      >×</button>
                    </span>
                  ))}
                </div>
                <div className="riskAddRow">
                  <input
                    type="text"
                    className="steerInput"
                    value={newPath}
                    disabled={saving}
                    onChange={e => setNewPath(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addRiskPath() } }}
                    placeholder="添加路径规则（例：src/auth/**、migrations/**、docker-compose*.yml）"
                  />
                  <button type="button" className="btnGhost" disabled={saving || !newPath.trim()} onClick={addRiskPath}>
                    + 添加路径
                  </button>
                </div>
              </div>

              {projectOptions.length > 0 && (
                <div className="policySection">
                  <div className="policySectionHead">
                    <span className="fieldLabel">五、项目已沉淀短规则（来自纠偏与退回反哺）</span>
                    <select
                      className="ruleProjSelect"
                      aria-label="选择查看短规则的项目"
                      value={ruleProjId}
                      onChange={e => setRuleProjId(e.target.value)}
                    >
                      {projectOptions.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </div>
                  {rulesState.loading && !rulesState.data ? (
                    <span className="policyMiniHint">正在读取项目短规则…</span>
                  ) : rulesState.data && !rulesState.data.supported ? (
                    <span className="policyMiniHint">{rulesState.data.message || '需切流至编排器 V2 启用'}</span>
                  ) : rulesState.data?.rules.length ? (
                    <ul className="projectRuleList">
                      {rulesState.data.rules.map(r => (
                        <li key={r.id} className="projectRuleItem">
                          <span>{r.rule}</span>
                          {r.createdAt > 0 && <time>{clock(r.createdAt)}</time>}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <span className="policyMiniHint">该项目暂未沉淀短规则（可在单项目指挥舱发 Steer 时一键勾选沉淀）</span>
                  )}
                </div>
              )}

              {error && <p className="modalError" role="alert">{error}</p>}
            </>
          )}
        </div>

        <div className="modalFoot">
          <span className="modalHint">
            {policyState?.supported ? '修改立即同步至编排器 V2 内核策略表' : '切流至编排器 V2 后即可启用策略热配'}
          </span>
          <div className="modalBtns">
            <button type="button" disabled={saving} onClick={onClose}>{policyState?.supported ? '取消' : '我知道了'}</button>
            {policyState?.supported && initial && (
              <button type="button" className="modalPrimary" disabled={saving} onClick={() => void save()}>
                {saving ? '保存中…' : '保存并生效'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

type EditablePricingRow = {
  model: string
  inputPer1M: string
  cacheReadPer1M: string
  outputPer1M: string
  multiplier: string
  note: string
}

function PricingModal({
  onClose,
  onSaved
}: {
  onClose: () => void
  onSaved: (message: string) => void
}) {
  const [state, setState] = useState<{ loading: boolean; data?: CanvasPricingResponse }>({ loading: true })
  const [usdToCny, setUsdToCny] = useState('7.25')
  const [defaultMultiplier, setDefaultMultiplier] = useState('1')
  const [rows, setRows] = useState<EditablePricingRow[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    void rpc.request('canvas.getPricing', undefined)
      .then(data => {
        if (cancelled) return
        setState({ loading: false, data })
        if (data.supported && data.pricing) {
          setUsdToCny(String(data.pricing.usdToCny))
          setDefaultMultiplier(String(data.pricing.defaultMultiplier))
          setRows(Object.entries(data.pricing.models).map(([model, e]) => ({
            model,
            inputPer1M: String(e.inputPer1M),
            cacheReadPer1M: String(e.cacheReadPer1M),
            outputPer1M: String(e.outputPer1M),
            multiplier: e.multiplier !== undefined ? String(e.multiplier) : '',
            note: e.note || ''
          })))
        }
      })
      .catch(() => {
        if (!cancelled) setState({ loading: false, data: { supported: false, message: '当前内核暂未启用单价管理接口' } })
      })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, saving])

  const updateRow = (index: number, field: keyof EditablePricingRow, value: string) => {
    setRows(prev => prev.map((r, i) => i === index ? { ...r, [field]: value } : r))
  }

  const addRow = () => {
    setRows(prev => [...prev, { model: '', inputPer1M: '0', cacheReadPer1M: '0', outputPer1M: '0', multiplier: '', note: '' }])
  }

  const removeRow = (index: number) => {
    setRows(prev => prev.filter((_, i) => i !== index))
  }

  const save = async () => {
    if (!state.data?.pricing || saving) return
    setError('')
    const rate = Number(usdToCny)
    const defMult = Number(defaultMultiplier)
    if (!Number.isFinite(rate) || rate <= 0 || rate > 100) {
      setError('汇率 usdToCny 必须是 0 到 100 之间的正数')
      return
    }
    if (!Number.isFinite(defMult) || defMult <= 0 || defMult > 20) {
      setError('默认折扣倍数必须是 0 到 20 之间的正数')
      return
    }
    const models: ModelPricingConfig['models'] = {}
    for (const row of rows) {
      const name = row.model.trim()
      if (!name) { setError('存在空的模型名称，请补全或删除该行'); return }
      if (Object.hasOwn(models, name)) { setError(`模型名称重复：${name}`); return }
      const inputPer1M = Number(row.inputPer1M)
      const cacheReadPer1M = Number(row.cacheReadPer1M)
      const outputPer1M = Number(row.outputPer1M)
      if (![inputPer1M, cacheReadPer1M, outputPer1M].every(v => Number.isFinite(v) && v >= 0)) {
        setError(`模型 ${name} 的单价必须为非负数`)
        return
      }
      const entry: ModelPricingConfig['models'][string] = { inputPer1M, cacheReadPer1M, outputPer1M }
      if (row.multiplier.trim()) {
        const mult = Number(row.multiplier)
        if (!Number.isFinite(mult) || mult <= 0 || mult > 20) {
          setError(`模型 ${name} 的折扣倍数必须是 0 到 20 之间的正数`)
          return
        }
        entry.multiplier = mult
      }
      if (row.note.trim()) entry.note = row.note.trim()
      models[name] = entry
    }
    setSaving(true)
    try {
      const res = await rpc.request('canvas.savePricing', {
        version: state.data.pricing.version,
        usdToCny: rate,
        defaultMultiplier: defMult,
        models
      })
      if (!res.supported) {
        setError(res.message || '当前内核暂未启用单价管理接口')
        return
      }
      onSaved(res.message)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存单价失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modalBackdrop" onClick={() => { if (!saving) onClose() }}>
      <div className="modalCard pricingModalCard" role="dialog" aria-modal="true" aria-label="模型单价设置" onClick={e => e.stopPropagation()}>
        <div className="modalHead">
          <div className="policyModalTitle">
            <h3>模型单价设置</h3>
            <span className="ctTag">USD / 1M Tokens · 保存后实时重算历史费用</span>
          </div>
          <button type="button" disabled={saving} onClick={onClose} aria-label="关闭单价设置"><Icon name="close"/></button>
        </div>

        <div className="modalBody">
          {state.loading ? (
            <p className="drawerSub">正在读取 model-pricing.json…</p>
          ) : !state.data?.supported || !state.data.pricing ? (
            <div className="policyDegradedBox" role="status">
              <strong>当前内核暂未启用单价管理</strong>
              <p>{state.data?.message || '升级编排内核后可在线编辑汇率与各模型每百万 Token 单价并实时重算全部历史费用。'}</p>
            </div>
          ) : (
            <>
              <div className="pricingGlobals">
                <label className="fieldRow">
                  <span className="fieldLabel">汇率 (USD → CNY)</span>
                  <input
                    type="number"
                    step="0.01"
                    className="steerInput"
                    value={usdToCny}
                    disabled={saving}
                    onChange={e => setUsdToCny(e.target.value)}
                  />
                </label>
                <label className="fieldRow">
                  <span className="fieldLabel">默认折扣倍数</span>
                  <input
                    type="number"
                    step="0.05"
                    className="steerInput"
                    value={defaultMultiplier}
                    disabled={saving}
                    onChange={e => setDefaultMultiplier(e.target.value)}
                  />
                </label>
              </div>

              <div className="pricingTableWrap">
                <div className="pricingRow pricingHead">
                  <span>模型名</span>
                  <span>输入/1M</span>
                  <span>缓存/1M</span>
                  <span>输出/1M</span>
                  <span>倍数</span>
                  <span>备注</span>
                  <span/>
                </div>
                {rows.map((row, i) => (
                  <div key={i} className="pricingRow">
                    <input
                      type="text"
                      className="priceInput"
                      placeholder="模型 ID"
                      value={row.model}
                      disabled={saving}
                      onChange={e => updateRow(i, 'model', e.target.value)}
                    />
                    <input
                      type="number"
                      step="0.01"
                      className="priceInput numInput"
                      value={row.inputPer1M}
                      disabled={saving}
                      onChange={e => updateRow(i, 'inputPer1M', e.target.value)}
                    />
                    <input
                      type="number"
                      step="0.01"
                      className="priceInput numInput"
                      value={row.cacheReadPer1M}
                      disabled={saving}
                      onChange={e => updateRow(i, 'cacheReadPer1M', e.target.value)}
                    />
                    <input
                      type="number"
                      step="0.01"
                      className="priceInput numInput"
                      value={row.outputPer1M}
                      disabled={saving}
                      onChange={e => updateRow(i, 'outputPer1M', e.target.value)}
                    />
                    <input
                      type="number"
                      step="0.05"
                      placeholder="默认"
                      className="priceInput numInput"
                      value={row.multiplier}
                      disabled={saving}
                      onChange={e => updateRow(i, 'multiplier', e.target.value)}
                    />
                    <input
                      type="text"
                      className="priceInput"
                      placeholder="可选备注"
                      value={row.note}
                      disabled={saving}
                      onChange={e => updateRow(i, 'note', e.target.value)}
                    />
                    <button
                      type="button"
                      className="riskRemoveBtn"
                      disabled={saving}
                      aria-label={`删除模型 ${row.model || i + 1}`}
                      onClick={() => removeRow(i)}
                    >×</button>
                  </div>
                ))}
              </div>
              <button type="button" className="btnGhost" style={{ alignSelf: 'flex-start' }} disabled={saving} onClick={addRow}>
                + 新增模型单价
              </button>

              {error && <p className="modalError" role="alert">{error}</p>}
            </>
          )}
        </div>

        <div className="modalFoot">
          <span className="modalHint">
            {state.data?.supported ? `配置版本 v${state.data.pricing?.version ?? 1} · 保存即调用 PUT /api/pricing` : '当前 CC Switch 四层核对不受影响'}
          </span>
          <div className="modalBtns">
            <button type="button" disabled={saving} onClick={onClose}>{state.data?.supported ? '取消' : '我知道了'}</button>
            {state.data?.supported && state.data.pricing && (
              <button type="button" className="modalPrimary" disabled={saving} onClick={() => void save()}>
                {saving ? '保存并重算中…' : '保存并重算费用'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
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
  schedulerLimits,
  cancelingMap,
  cancelReceipts,
  latestReceipt,
  onDismissReceipt,
  pinBusyMap,
  onBack,
  onSelectTask,
  onSetConcurrency,
  onOpenDispatch,
  onAct,
  onForceCancel,
  onPinToTop,
  onQuickAdd,
  onSteer,
  onFetchLogs,
  notify
}: {
  project: CanvasProject
  online: boolean
  busy: boolean
  concurrencyBusy: Record<string, boolean>
  schedulerLimits?: SchedulerLimits
  cancelingMap: Record<string, boolean>
  cancelReceipts: Record<string, string>
  latestReceipt: { taskTitle: string; message: string } | null
  onDismissReceipt: () => void
  pinBusyMap: Record<string, boolean>
  onBack: () => void
  onSelectTask: (id: string) => void
  onSetConcurrency: (projectId: string, maxConcurrency: number) => void
  onOpenDispatch: () => void
  onAct: (action: Operation, opts?: { decisionReq?: CanvasOpenQueueRequest; reason?: string; targetTask?: CanvasTask }) => void
  onForceCancel: (task: CanvasTask, reason?: string) => Promise<void>
  onPinToTop: (task: CanvasTask) => Promise<void>
  onQuickAdd: (projectId: string, title: string, verifyProfile: VerifyProfile) => Promise<void>
  onSteer: (taskId: string, text: string, opts: { interrupt?: boolean; interruptVerify?: boolean; saveAsRule?: boolean; projectId?: string; mode?: 'follow_up' | 'steer' | 'rework_guide' | 'clear_rework_guide' | 'stop_verify' }) => Promise<void>
  onFetchLogs: (task: CanvasTask) => Promise<CanvasTaskLogsResult>
  notify: (msg: string) => void
}) {
  const [quickOpen, setQuickOpen] = useState(false)
  const [quickTitle, setQuickTitle] = useState('')
  const [quickProfile, setQuickProfile] = useState<VerifyProfile>('standard')
  const [quickBusy, setQuickBusy] = useState(false)

  const [steerInputs, setSteerInputs] = useState<Record<string, string>>({})
  const [interruptMap, setInterruptMap] = useState<Record<string, boolean>>({})
  const [interruptVerifyMap, setInterruptVerifyMap] = useState<Record<string, boolean>>({})
  const [saveRuleMap, setSaveRuleMap] = useState<Record<string, boolean>>({})
  const [steerBusy, setSteerBusy] = useState<Record<string, boolean>>({})
  const [logsState, setLogsState] = useState<Record<string, { open: boolean; loading: boolean; data?: CanvasTaskLogsResult }>>({})
  const [cancelConfirmId, setCancelConfirmId] = useState<string>('')
  const [collisionsExpanded, setCollisionsExpanded] = useState(false)

  useEffect(() => {
    setQuickOpen(false)
    setCancelConfirmId('')
    setCollisionsExpanded(false)
  }, [project.id])

  const projectCollisions = project.collisions ?? []
  const collidedTaskIds = useMemo(() => new Set(projectCollisions.flatMap(c => c.taskIds)), [projectCollisions])
  const taskTitleById = useMemo(() => new Map(project.tasks.map(t => [t.id, taskTitle(t)])), [project.tasks])

  const buckets = useMemo(() => partitionProject(project, true), [project])
  const attentionDecisions = useMemo(() => project.tasks.filter(t => t.tone === 'decision'), [project.tasks])
  const attentionStalled = useMemo(() => project.tasks.filter(t => t.tone === 'running' && (t.stalled || reportingFault(t))), [project.tasks])
  const healthyRunningTasks = useMemo(() => project.tasks.filter(t => t.tone === 'running' && !t.stalled && !reportingFault(t)), [project.tasks])
  const queueTasks = useMemo(() => project.tasks.filter(t => t.tone === 'queued' || t.tone === 'paused'), [project.tasks])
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

  const submitSteer = async (
    t: CanvasTask,
    mode: 'follow_up' | 'steer' | 'rework_guide' | 'clear_rework_guide' | 'stop_verify' = 'follow_up',
    interruptVerify = false
  ) => {
    if (steerBusy[t.id]) return
    const text = (steerInputs[t.id] || '').trim()
    if (!interruptVerify && mode !== 'clear_rework_guide' && mode !== 'stop_verify' && !text) {
      notify('请先输入纠偏或指引内容')
      return
    }
    setSteerBusy(prev => ({ ...prev, [t.id]: true }))
    try {
      const saveAsRule = (!t.source || t.source === 'kernel') && Boolean(saveRuleMap[t.id])
      await onSteer(t.id, text, {
        interrupt: mode === 'steer' || Boolean(interruptMap[t.id]),
        interruptVerify,
        saveAsRule,
        projectId: t.projectId,
        mode
      })
      if (mode !== 'clear_rework_guide') {
        setSteerInputs(prev => ({ ...prev, [t.id]: '' }))
      }
      if (interruptVerify) {
        setInterruptVerifyMap(prev => ({ ...prev, [t.id]: false }))
      }
      if (saveAsRule) {
        setSaveRuleMap(prev => ({ ...prev, [t.id]: false }))
      }
    } finally {
      setSteerBusy(prev => {
        const next = { ...prev }
        delete next[t.id]
        return next
      })
    }
  }

  const renderRunningCard = (t: CanvasTask) => {
    const logSt = logsState[t.id]
    const inVerifyStage = isVerifyOrReview(t)
    const reachable = canSteerTask(t)
    const isSteerBusy = Boolean(steerBusy[t.id])
    const interrupt = Boolean(interruptMap[t.id])
    const stopVerifyChecked = Boolean(interruptVerifyMap[t.id])
    const canStop = canForceCancelTask(t)
    const isCanceling = Boolean(cancelingMap[t.id])
    const receipt = cancelReceipts[t.id]
    const hasCollision = collidedTaskIds.has(t.id)
    const isKernel = !t.source || t.source === 'kernel'
    const saveAsRule = Boolean(saveRuleMap[t.id])

    return (
      <article key={t.id} className={'activeTaskCard ' + (t.stalled ? 'isStalled' : 'isHealthy') + (hasCollision ? ' isCollided' : '')}>
        <div className="tcHead">
          <div className="tcTags">
            <SourceChip source={t.source}/>
            <WorkflowModeTag task={t}/>
            <Badge label={t.label} tone={t.tone}/>
            {hasCollision && <span className="collisionChip" title="该任务与其他并发任务改动了相同文件">⚠️ 文件碰撞</span>}
            {(t.provider || t.model) && (
              <code className="modelChip">{[t.provider, t.model].filter(Boolean).join(' · ')}</code>
            )}
            <HeartbeatPill task={t}/>
          </div>
          <div className="tcBtns">
            {canStop && cancelConfirmId !== t.id && (
              <button
                type="button"
                className="btnDangerSm"
                disabled={busy || !online || isCanceling}
                onClick={() => setCancelConfirmId(t.id)}
              >
                <Icon name="stop" size={11}/>
                {isCanceling ? '正在清理进程组（≤6.5s）…' : '停止任务'}
              </button>
            )}
            {canStop && cancelConfirmId === t.id && (
              <span className="inlineConfirm">
                <button
                  type="button"
                  className="dangerSolidSm"
                  disabled={busy || !online || isCanceling}
                  onClick={() => { setCancelConfirmId(''); void onForceCancel(t, '用户在指挥舱强停运行中任务') }}
                >确认强停</button>
                <button type="button" className="btnSm" onClick={() => setCancelConfirmId('')}>再想想</button>
              </span>
            )}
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
        {receipt && (
          <div className="receiptBanner" role="status">
            <Icon name="check" size={13}/>
            <span>{receipt}</span>
          </div>
        )}
        <ReportStatus task={t}/>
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

        {/* Collapsed Micro-Actions (consecutive read-only tool actions merged + latest 1 thought sentence) */}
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
        {inVerifyStage ? (
          <div className="verifySteerBox">
            <div className="verifySteerHead">
              <strong>当前处于{t.status === 'reviewing' ? '跨模型审查' : '自动验货'}阶段：</strong>
              <span>默认挂入下轮返工；勾选「⚡ 立刻停验重改」可立即中止本轮验货并置顶返工。</span>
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
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    void submitSteer(t, stopVerifyChecked ? 'steer' : 'rework_guide', stopVerifyChecked)
                  }
                }}
                placeholder={stopVerifyChecked
                  ? '填写停验返工指令（可留空直接停验并置顶进返工队列）…'
                  : '输入下轮返工指引（例：若单测失败，优先修空态校验不要改接口签名）…'}
              />
              <label className="modeToggle">
                <input
                  type="checkbox"
                  checked={stopVerifyChecked}
                  disabled={isSteerBusy || !online}
                  onChange={e => setInterruptVerifyMap(prev => ({ ...prev, [t.id]: e.target.checked }))}
                />
                <span>⚡ 立刻停验重改</span>
              </label>
              <label className="modeToggle" title="发送后同步沉淀为本项目短规则，供后续任务自动参考">
                <input
                  type="checkbox"
                  checked={saveAsRule}
                  disabled={isSteerBusy || !online}
                  onChange={e => setSaveRuleMap(prev => ({ ...prev, [t.id]: e.target.checked }))}
                />
                <span>同时沉淀为项目短规则</span>
              </label>
              <button
                type="button"
                className={stopVerifyChecked ? 'dangerSolidSm btnVerifyStop' : 'btnPrimary'}
                disabled={isSteerBusy || (!stopVerifyChecked && !(steerInputs[t.id] || '').trim()) || (stopVerifyChecked && !online)}
                onClick={() => void submitSteer(t, stopVerifyChecked ? 'steer' : 'rework_guide', stopVerifyChecked)}
              >
                {isSteerBusy
                  ? (stopVerifyChecked ? '正在停验…' : '保存中…')
                  : stopVerifyChecked ? '⚡ 立刻停验并返工' : '挂为下轮返工指引'}
              </button>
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
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && reachable) {
                  void submitSteer(t, interrupt ? 'steer' : 'follow_up', false)
                }
              }}
              placeholder={reachable
                ? '给当前执行端发一条纠偏指令（默认温和插话，不打断当前步骤）…'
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
            {isKernel && (
              <label className={'modeToggle' + (!reachable ? ' disabled' : '')} title="发送后同步沉淀为本项目短规则，供后续任务自动参考">
                <input
                  type="checkbox"
                  checked={saveAsRule}
                  disabled={!reachable || isSteerBusy || !online}
                  onChange={e => setSaveRuleMap(prev => ({ ...prev, [t.id]: e.target.checked }))}
                />
                <span>同时沉淀为项目短规则</span>
              </label>
            )}
            <button
              type="button"
              className="btnPrimary"
              disabled={!reachable || isSteerBusy || !(steerInputs[t.id] || '').trim()}
              onClick={() => void submitSteer(t, interrupt ? 'steer' : 'follow_up', false)}
            >{isSteerBusy ? '发送中…' : interrupt ? '打断并 Steer' : '温和插话 Steer'}</button>
          </div>
        )}
      </article>
    )
  }

  const attentionCount = attentionDecisions.length + attentionStalled.length

  return (
    <div className="singleCockpit">
      {/* Cockpit Topbar */}
      <div className="cockpitTopbar">
        <div className="ctLeft">
          <Icon name={project.isAdhocGroup ? 'bolt' : 'project'} size={16}/>
          <h2>{project.name}</h2>
          <span className="ctTag">单项目指挥舱</span>
          {project.running > 0 && <span className="pill pillLive">{project.running} 个运行中</span>}
          {(project.stalledCount ?? 0) > 0 && <span className="pill pillWarn">⚠ {project.stalledCount} 个异常卡顿</span>}
          {project.decisions > 0 && <span className="pill pillWarn">{project.decisions} 条等你拍板</span>}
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
          {(() => {
            const limitInfo = formatSchedulerLimits(schedulerLimits)
            return limitInfo ? (
              <span className={'limitChip' + (limitInfo.paused ? ' isPaused' : '')} title={limitInfo.title}>
                {limitInfo.text}
              </span>
            ) : null
          })()}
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

      {/* Cross-Worktree File Collision Warning Banner */}
      {projectCollisions.length > 0 && (
        <div className="collisionBanner" role="alert">
          <div className="collisionBannerHead">
            <div className="collisionBannerTitle">
              <strong>
                ⚠️ 文件碰撞：{new Set(projectCollisions[0].taskIds).size} 个并发任务同时修改了 <code>{projectCollisions[0].file}</code>
                {projectCollisions.length > 1 ? ` 等 ${projectCollisions.length} 个文件` : ''}
              </strong>
              <span className="collisionHint">建议协调改向或错峰合并，避免后续冲突</span>
            </div>
            <button type="button" className="btnXs" onClick={() => setCollisionsExpanded(v => !v)}>
              {collisionsExpanded ? '收起清单 ▴' : `展开碰撞清单（${projectCollisions.length}）▾`}
            </button>
          </div>
          {collisionsExpanded && (
            <ul className="collisionList">
              {projectCollisions.map((col, idx) => (
                <li key={col.file + idx} className="collisionItem">
                  <code>{col.file}</code>
                  <span>
                    涉及 {col.taskIds.length} 个任务：
                    {col.taskIds.map((id, i) => col.taskTitles?.[i] || taskTitleById.get(id) || id).join('、')}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Deterministic green cancel receipt banner */}
      {latestReceipt && (
        <div className="receiptBanner receiptBannerTop" role="status">
          <div className="receiptContent">
            <Icon name="check" size={14}/>
            <strong>{latestReceipt.taskTitle}</strong>
            <span>{latestReceipt.message}</span>
          </div>
          <button type="button" className="btnXs" onClick={onDismissReceipt}>知道了</button>
        </div>
      )}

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

      {/* Lower Mission Control Stream (Strict Visual Layering) */}
      <section className="cockpitStream">
        {/* Layer 1: Attention Top (Needs Decision + Stalled) */}
        {attentionCount > 0 && (
          <div className="layerBlock layerAttention">
            <div className="secBar secBarWarn">
              <span>优先处理 · 等你拍板 / 异常卡顿 / 回报异常（{attentionCount}）</span>
              <span>高优置顶 · 可直接拍板、纠偏或一键强停</span>
            </div>
            {attentionDecisions.map(t => {
              const isBot = Boolean(t.source && t.source !== 'kernel')
              const canStop = canForceCancelTask(t)
              const isCanceling = Boolean(cancelingMap[t.id])
              const decideReq: CanvasOpenQueueRequest = isBot
                ? { itemNumber: t.itemNumber, botName: t.botName }
                : t.decision?.id ? { decisionId: t.decision.id } : undefined
              return (
                <div key={t.id} className="qRow qDecision">
                  <div className="qRowMain">
                    <div className="qLeft">
                      <div className="qTitleLine">
                        <SourceChip source={t.source}/>
                        <Badge label={t.label} tone={t.tone}/>
                        {t.source === 'kernel' && t.verifyProfile === 'fast' && <span className="profileTag fast">轻量</span>}
                        <button type="button" className="qTitleBtn" onClick={() => onSelectTask(t.id)}>{taskTitle(t)}</button>
                      </div>
                      <div className="qMetaLine">
                        <span>{t.detail}</span>
                        {t.reworkGuide && <span className="pill pillWarn">已挂返工指引：{t.reworkGuide.text}</span>}
                      </div>
                    </div>
                    <div className="qActs">
                      <button type="button" className="decideBtn" disabled={busy} onClick={() => onAct('queue', { decisionReq: decideReq, targetTask: t })}>
                        去拍板 ↗
                      </button>
                      {canStop && cancelConfirmId !== t.id && (
                        <button type="button" className="btnDangerSm" disabled={busy || !online || isCanceling} onClick={() => setCancelConfirmId(t.id)}>
                          {isCanceling ? '清理中…' : '停止任务'}
                        </button>
                      )}
                      {canStop && cancelConfirmId === t.id && (
                        <span className="inlineConfirm">
                          <button
                            type="button"
                            className="dangerSolidSm"
                            disabled={busy || !online || isCanceling}
                            onClick={() => { setCancelConfirmId(''); void onForceCancel(t, '用户在指挥舱强停待决策任务') }}
                          >确认强停</button>
                          <button type="button" className="btnSm" onClick={() => setCancelConfirmId('')}>再想想</button>
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
            {attentionStalled.map(renderRunningCard)}
          </div>
        )}

        {/* Layer 2: Healthy Running (Calm, Low-Noise) */}
        <div className="layerBlock layerHealthy">
          <div className="secBar">
            <span>健康运行中（{healthyRunningTasks.length}）· 实时心跳 / 分段耗时 / Steer 纠偏 / 一键强停</span>
            <span>每 4.5 秒静默同步 · 连续只读检索自动折叠</span>
          </div>
          {healthyRunningTasks.length === 0 ? (
            <div className="streamEmpty">
              {attentionStalled.length > 0 ? '当前无健康运行中任务（异常卡顿任务已置顶至上方）' : '当前没有正在执行的任务'}
            </div>
          ) : healthyRunningTasks.map(renderRunningCard)}
        </div>

        {/* Layer 3: Queued / Paused / Idle Sessions */}
        <div className="layerBlock">
          <div className="secBar">
            <span>后续排队 / 已暂停（{queueTasks.length} 条）</span>
            <span>支持一键置顶、暂停恢复与强停清理</span>
          </div>

          {queueTasks.length === 0 ? (
            <div className="streamEmpty">暂无排队或已暂停任务</div>
          ) : (
            <div className="queueRows">
              {queueTasks.map((t, idx) => {
                const isIdleSession = t.source === 'session' && t.tone === 'paused'
                const canStop = canForceCancelTask(t)
                const canPin = canPinTask(t)
                const isPinning = Boolean(pinBusyMap[t.id])
                const isCanceling = Boolean(cancelingMap[t.id])
                const otherActs = t.actions.filter(a => a !== 'cancel')
                const reachableSession = isIdleSession && canSteerTask(t)
                return (
                  <div key={t.id} className="qRow">
                    <div className="qRowMain">
                      <div className="qLeft">
                        <div className="qTitleLine">
                          <SourceChip source={t.source}/>
                          <WorkflowModeTag task={t}/>
                          <Badge label={t.label} tone={t.tone}/>
                          <BlockedByTag task={t}/>
                          {typeof t.priority === 'number' && t.priority > 0 && <span className="pill pillPurple">高优 {t.priority}</span>}
                          <button type="button" className="qTitleBtn" onClick={() => onSelectTask(t.id)}>{taskTitle(t)}</button>
                        </div>
                        <div className="qMetaLine">
                          <span>{t.detail}</span>
                          {t.reworkGuide && <span className="pill pillWarn">已挂返工指引：{t.reworkGuide.text}</span>}
                        </div>
                      </div>
                      <div className="qActs">
                        {isIdleSession && (t.workspace || t.sessionAddress) && (
                          <button type="button" className="btnSm" disabled={busy} onClick={() => onAct('workspace', { targetTask: t })}>
                            跳对话 ↗
                          </button>
                        )}
                        {canPin && (
                          <button
                            type="button"
                            className="btnPinSm"
                            disabled={busy || !online || isPinning}
                            title={idx === 0 ? '已在当前列表首位，仍可原子刷新置顶优先级' : '立即原子置顶至队列第 1 位'}
                            onClick={() => void onPinToTop(t)}
                          >
                            <Icon name="pin" size={11}/>{isPinning ? '置顶中…' : '置顶'}
                          </button>
                        )}
                        {otherActs.map(a => (
                          <button key={a} type="button" className="btnSm" disabled={busy || !online} onClick={() => onAct(a, { targetTask: t })}>
                            {actionLabel[a]}
                          </button>
                        ))}
                        {canStop && cancelConfirmId !== t.id && (
                          <button type="button" className="btnDangerSm" disabled={busy || !online || isCanceling} onClick={() => setCancelConfirmId(t.id)}>
                            {isCanceling ? '清理中…' : '停止任务'}
                          </button>
                        )}
                        {canStop && cancelConfirmId === t.id && (
                          <span className="inlineConfirm">
                            <button
                              type="button"
                              className="dangerSolidSm"
                              disabled={busy || !online || isCanceling}
                              onClick={() => { setCancelConfirmId(''); void onForceCancel(t, '用户在指挥舱强停排队任务') }}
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
                          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submitSteer(t, 'steer', false) }}
                          placeholder="直接给这个空闲临时会话追发一条指令…"
                        />
                        <button
                          type="button"
                          className="btnPrimary"
                          disabled={Boolean(steerBusy[t.id]) || !(steerInputs[t.id] || '').trim()}
                          onClick={() => void submitSteer(t, 'steer', false)}
                        >{steerBusy[t.id] ? '发送中…' : '发送消息'}</button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Layer 4: Verified Delivered (Bottom Archive) */}
        <div className="layerBlock layerArchive">
          <div className="secBar">
            <span>今日已验证交付 · 归档（{doneTasks.length} 条 · 今日累计交付 {project.delivered} 单）</span>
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
        </div>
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
  const [policyOpen, setPolicyOpen] = useState(false)
  const [pricingOpen, setPricingOpen] = useState(false)
  const [pricingVersion, setPricingVersion] = useState(0)
  const [policyState, setPolicyState] = useState<CanvasPolicyResponse>()
  const [policyLoading, setPolicyLoading] = useState(false)
  const [cancelingMap, setCancelingMap] = useState<Record<string, boolean>>({})
  const [cancelReceipts, setCancelReceipts] = useState<Record<string, string>>({})
  const [latestReceipt, setLatestReceipt] = useState<{ taskTitle: string; message: string } | null>(null)
  const [pinBusyMap, setPinBusyMap] = useState<Record<string, boolean>>({})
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

  const loadPolicy = useCallback(async () => {
    setPolicyLoading(true)
    try {
      const res = await rpc.request('canvas.getPolicy', undefined)
      setPolicyState(res)
    } catch {
      setPolicyState({ supported: false, message: '需切流至编排器 V2 启用' })
    } finally {
      setPolicyLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadPolicy()
  }, [loadPolicy])

  const load = useCallback(async (force = false, probesOverride?: boolean, silent = false, forceUsage?: boolean) => {
    const probes = probesOverride ?? includeProbesRef.current
    if (syncing.current && !force && probesOverride === undefined) return
    syncing.current = true
    const n = ++generation.current
    try {
      const req: { includeProbes: boolean; forceUsage?: boolean } = { includeProbes: probes }
      if (forceUsage !== undefined) req.forceUsage = forceUsage
      const next = await rpc.request(force ? 'canvas.refresh' : 'canvas.getState', req)
      if (n !== generation.current) return
      setState(next)
      setFailure(false)
      if (force && !silent) notify(next.error || '已同步最新任务')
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

  useEffect(() => {
    const sub = rpc.on('canvas.updated', payload => {
      if (payload?.policy) {
        setPolicyState({ supported: true, policy: payload.policy })
      } else {
        void loadPolicy()
      }
      if (payload?.reason === 'pricing') {
        setPricingVersion(v => v + 1)
      }
      void load(true, undefined, true, false)
    })
    return () => { sub?.dispose?.() }
  }, [load, loadPolicy])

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
    opts: { interrupt?: boolean; interruptVerify?: boolean; saveAsRule?: boolean; projectId?: string; mode?: 'follow_up' | 'steer' | 'rework_guide' | 'clear_rework_guide' | 'stop_verify' }
  ) => {
    try {
      const res = await rpc.request('canvas.steerTask', {
        taskId,
        text,
        interrupt: opts.interrupt,
        interruptVerify: opts.interruptVerify,
        saveAsRule: opts.saveAsRule,
        projectId: opts.projectId,
        mode: opts.mode
      })
      notify(res.message)
      if (opts.mode === 'rework_guide' || opts.mode === 'clear_rework_guide' || opts.interruptVerify || opts.mode === 'stop_verify') {
        await load(true)
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Steer 发送失败，请核对执行通道')
    }
  }, [load])

  const handleForceCancel = useCallback(async (t: CanvasTask, reason?: string) => {
    if (cancelingMap[t.id]) return
    setCancelingMap(prev => ({ ...prev, [t.id]: true }))
    notify('正在清理进程组（≤6.5s）…')
    try {
      const res: CanvasCancelTaskResult = await rpc.request('canvas.cancelTask', {
        taskId: t.id,
        reason: reason || '用户在指挥舱手动强停'
      })
      setCancelReceipts(prev => ({ ...prev, [t.id]: res.message }))
      setLatestReceipt({ taskTitle: taskTitle(t), message: res.message })
      notify(res.message)
      await load(true)
    } catch (err) {
      notify(err instanceof Error ? err.message : '强停未完成，请核对内核连接')
    } finally {
      setCancelingMap(prev => {
        const next = { ...prev }
        delete next[t.id]
        return next
      })
    }
  }, [cancelingMap, load])

  const handlePinToTop = useCallback(async (t: CanvasTask) => {
    if (pinBusyMap[t.id]) return
    setPinBusyMap(prev => ({ ...prev, [t.id]: true }))
    try {
      const res = await rpc.request('canvas.reprioritizeTask', { taskId: t.id, pinToTop: true })
      notify(res.message)
      await load(true)
    } catch (err) {
      notify(err instanceof Error ? err.message : '队列置顶失败，请核对内核版本')
    } finally {
      setPinBusyMap(prev => {
        const next = { ...prev }
        delete next[t.id]
        return next
      })
    }
  }, [pinBusyMap, load])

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

  const faults = projects.filter(p => !activeProjId || p.id === activeProjId)
    .flatMap(p => p.tasks.filter(reportingFault).map(t => ({ p, t })))
  const totals = state?.totals
  const decisionCount = totals?.decisions ?? 0
  const stalledTotal = totals?.stalled ?? 0
  const idle = (state?.projects.length ?? 0) - projects.length
  const online = !!state?.connected && !failure
  const canToggleProbes = all && ((state?.hiddenProbes ?? 0) > 0 || showProbes)

  const contextValue = useMemo(
    () => ({ selectedId: selected, selectTask: select, enterProject, toggleExpand, openDecision, setConcurrency, concurrencyBusy, schedulerLimits: state?.schedulerLimits, online }),
    [selected, enterProject, toggleExpand, openDecision, setConcurrency, concurrencyBusy, state?.schedulerLimits, online]
  )
  const limitInfo = formatSchedulerLimits(state?.schedulerLimits)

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
        {limitInfo && (
          <span className={'limitChip' + (limitInfo.paused ? ' isPaused' : '')} title={limitInfo.title}>
            {limitInfo.text}
          </span>
        )}
      </div>
      <div className="tools">
        <TokenMonitor
          state={state}
          pricingVersion={pricingVersion}
          onOpenPricing={() => setPricingOpen(true)}
          onSelectTask={taskId => select(taskId)}
          notify={notify}
        />
        <button
          type="button"
          className={'policyPill' + (formatPolicyPill(policyState, policyLoading).muted ? ' isMuted' : '')}
          onClick={() => { setPolicyOpen(true); void loadPolicy() }}
          title="查看或切换编排器信任档位、默认并发（仅新项目生效）、硬红线与风险升档路径；预览发布开关当前为策略声明"
        >
          <Icon name="shield" size={13}/>
          <span>{formatPolicyPill(policyState, policyLoading).text}</span>
        </button>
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
          disabled={!online}
          onClick={() => setDispatchOpen(true)}
          title="批量下发并行/串行/扇出汇聚任务，支持 V0/V1/V2 档位与无仓临时分组"
        ><Icon name="plus" size={13}/>批量派活</button>
        {activeProjId === null && (
          <button onClick={() => { userMovedRef.current = false; fitSafeViewport(arrange(projects, expanded)) }}><Icon name="fit"/>适配视野</button>
        )}
        <button onClick={() => load(true)}><Icon name="refresh"/>立即刷新</button>
      </div>
      <div className={'sync ' + (online ? 'done' : 'decision')}><i/>{online ? '内核在线' : failure || state ? '内核离线' : '连接中'}
        {!!state?.syncedAt && <time title="上次同步">{clock(state.syncedAt)}</time>}</div>
    </header>

    {faults.length > 0 && (
      <section className="reportList" aria-label="模型故障">
        {faults.map(({ p, t }) =>
          <button key={t.id} onClick={() => select(t.id)}>
            <b>{taskTitle(t).includes(p.name) ? taskTitle(t) : p.name + ' · ' + taskTitle(t)}</b>
            <ReportStatus task={t}/>
          </button>
        )}
      </section>
    )}
    <div className="cockpitShell">
      {/* Left Project Navigation Rail */}
      <nav className="projectRail" aria-label="项目导航">
        <div className="railHead">
          <span>项目导航</span>
          <span className="railVer">v1.0</span>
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
            const faultCount = p.tasks.filter(reportingFault).length
            const pulseCls = faultCount || (p.stalledCount ?? 0) > 0 || p.decisions > 0 ? 'pWarn' : p.running > 0 ? 'pLive' : 'pIdle'
            const metaParts = [
              faultCount ? `回报异常 ${faultCount}` : '',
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
      <main ref={mainRef} className={task && focusedProject ? 'withDrawer' : ''}>
        {focusedProject ? (
          <SingleProjectCockpit
            project={focusedProject}
            online={online}
            busy={busy}
            concurrencyBusy={concurrencyBusy}
            schedulerLimits={state?.schedulerLimits}
            cancelingMap={cancelingMap}
            cancelReceipts={cancelReceipts}
            latestReceipt={latestReceipt}
            onDismissReceipt={() => setLatestReceipt(null)}
            pinBusyMap={pinBusyMap}
            onBack={() => { setActiveProjId(null); userMovedRef.current = false }}
            onSelectTask={select}
            onSetConcurrency={(pid, n) => void setConcurrency(pid, n)}
            onOpenDispatch={() => setDispatchOpen(true)}
            onAct={(action, opts) => void act(action, opts)}
            onForceCancel={handleForceCancel}
            onPinToTop={handlePinToTop}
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
        {task && selectedProject && (
          <Drawer
            task={task}
            project={selectedProject}
            close={() => select('')}
            act={act}
            onForceCancel={handleForceCancel}
            onPinToTop={handlePinToTop}
            pricingVersion={pricingVersion}
            canceling={Boolean(cancelingMap[task.id])}
            cancelReceipt={cancelReceipts[task.id]}
            pinning={Boolean(pinBusyMap[task.id])}
            disabled={busy}
            offline={!online}
          />
        )}
        {pricingOpen && (
          <PricingModal
            onClose={() => setPricingOpen(false)}
            onSaved={msg => {
              setPricingVersion(v => v + 1)
              notify(msg)
              void load(true, undefined, true, false)
            }}
          />
        )}
        {dispatchOpen && (
          <DispatchModal
            options={kernelOptions}
            defaultProjectId={focusedProject?.kernelProjectId || selectedProject?.kernelProjectId || projects.find(p => p.kernelProjectId)?.kernelProjectId || kernelOptions[0]?.id || 'adhoc'}
            onClose={() => setDispatchOpen(false)}
            onSetConcurrency={(pid, n) => void setConcurrency(pid, n)}
            concurrencyBusy={concurrencyBusy}
            onDispatched={msg => { notify(msg); void load(true) }}
          />
        )}
        {policyOpen && (
          <PolicyModal
            policyState={policyState}
            loading={policyLoading}
            projectOptions={kernelOptions}
            defaultRuleProjectId={focusedProject?.kernelProjectId || selectedProject?.kernelProjectId || kernelOptions[0]?.id || ''}
            onClose={() => setPolicyOpen(false)}
            onSaved={(policy, msg) => {
              setPolicyState({ supported: true, policy })
              notify(msg)
            }}
          />
        )}
      </main>
    </div>

    {idle > 0 && activeProjId === null && <footer><button onClick={() => setAll(true)}>展开空闲项目（{idle}）⌃</button>
      <span>{state?.projects.filter(p => !p.active).map(p => p.name).join('　·　')}</span></footer>}
  </CanvasContext.Provider>
}
createRoot(document.getElementById('canvas')!).render(<App/>)
