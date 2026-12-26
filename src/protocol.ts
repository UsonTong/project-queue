export type TabId = 'queue' | 'projects' | 'models'
export type CardKind = 'decide' | 'review' | 'grill' | 'grill_confirm'
export type ProjectStatus = 'needs_you' | 'running' | 'paused' | 'idle' | 'dormant'
export type DataSource = 'kernel' | 'bot'
export type DataSourceMode = 'hybrid' | 'kernel' | 'bots'
export type SchedulerLimits = {
  activeCoding: number
  maxGlobalCoding: number
  pendingReviewCount: number
  maxPendingReview: number
  backpressurePaused: boolean
}
export type TaskLane = 'normal' | 'express'
export type VerifyLimits = { global: number; perProject: number; perProjectHeavy?: number; perProjectFast?: number }
export type ExpressLimits = { perProject: number; global: number; activeGlobal: number; activeByProject: Record<string, number> }
export type LaneLimits = { verifyLimits?: VerifyLimits; expressLimits?: ExpressLimits }
export type KernelStatus = LaneLimits & {
  mode: DataSourceMode
  connected: boolean
  url: string
  activeTasks: number
  pendingDecisions: number
  error?: string
  schedulerLimits?: SchedulerLimits
}

export type BackgroundRepairReceipt = {
  decisionId: string
  taskId?: string
  at: number
  state: 'reserved' | 'sent' | 'failed'
  attempts: number
  errorCode?: string
}

export type QueueLocalState = {
  tailOrder: Record<string, number>
  pendingHandled: Record<string, { eventId: string; at: number; summary: string }>
  grilling: Record<string, { eventId: string; at: number; note: string }>
  doneSeeded?: boolean
  reportedDone?: Record<string, number>
  watchdogTriggeredCount?: number
  takenOverDecisions?: Record<string, number>
  bgRepairDispatched?: Record<string, BackgroundRepairReceipt>
}

export type Reply = { label: string; detail: string; recommended: boolean; answer?: string }
export type ItemSummary = { number: number; title: string; at: number; source?: DataSource; status?: string; dispatchIds?: string[]; taskId?: string; lane?: 'express' }

export type QueueTimelineStep = {
  timeLabel: string
  text: string
}

export type QueueContextSummary = {
  goal: string
  blocker: string
  timeline: QueueTimelineStep[]
}

export type QueueTechDetails = {
  branch?: string
  commit?: string
  dispatchId?: string
  agent?: string
  taskId?: string
  rawQuestion?: string
  raw: string
}

export type QueueCard = ItemSummary & {
  eventId: string
  botName: string
  projectName: string
  chatId: string | null
  question: string
  summary: string
  contextSummary?: QueueContextSummary
  techDetails?: QueueTechDetails
  replies: Reply[]
  decisionCount: number
  kind: CardKind
  kindLabel: string
  grillWaiting: boolean
  grillNote: string
  decisionId?: string
  projectId?: string
  taskId?: string
  reworkGuide?: CanvasReworkGuide
  envFaultKind?: string
  envFaultLabel?: string
  reworkCount?: number
  backgroundRepairEscalated?: boolean
  backgroundRepairDispatchedAt?: number
  /** v1.0.3: non-env cards diverted to background triage (worker_question / no options / technical text). */
  backgroundKind?: 'worker_question' | 'no_options' | 'technical'
  backgroundLabel?: string
}

export type Project = {
  name: string
  status: ProjectStatus
  primaryChatId: string | null
  primaryBotName: string
  activeNeedsYouCount: number
  repos: { name: string; hasAgentsMd: boolean }[]
  runningItems: ItemSummary[]
  plannedItems: ItemSummary[]
  waitingItems?: ItemSummary[]
  recentClosed: ItemSummary[]
  activeWorkers: { title: string; agent: string; workspace: string }[]
  stage: string
  lastActiveAt: number
  staleDays: number
  isStale: boolean
  archived: boolean
  source?: DataSource
  projectId?: string
  kernelProjectIds?: string[]
  botProjectName?: string
  ledgerArchived?: boolean
  isHiddenOrTest?: boolean
}

export type ModelSpec = { agent: string; model: string; effort: string }
export type CouncilMember = ModelSpec & { id: string; role: string }
export type ProjectModelOverride = { backend?: ModelSpec; frontend?: ModelSpec; planner?: ModelSpec }
export type ModelConfig = {
  version: 1
  roles: { backend: ModelSpec; frontend: ModelSpec; planner?: ModelSpec; council: CouncilMember[] }
  projectOverrides: Record<string, ProjectModelOverride>
}
export type BotLayerInfo = { name: string; exists: boolean; agent: string }
export type WatchdogStats = { running: boolean; triggeredCount: number }
export const OUTBOX_PENDING_ALERT_MS = 60_000
export const OUTBOX_ALERT_MAX_ITEMS = 5
export type OutboxAlertItem = {
  id: number
  eventType: string
  status: 'pending' | 'sending' | 'dead'
  attempts: number
  maxAttempts: number
  title: string
  lastError: string | null
  lastErrorCode: string | null
  createdAt: string
}
export type OutboxAlert = {
  enabled: boolean
  shouldAlert: boolean
  pendingCount: number
  sendingCount: number
  deadCount: number
  oldestPendingAgeMs: number
  lastError: string | null
  lastErrorCode: string | null
  lastSuccessAt: string | null
  items: OutboxAlertItem[]
}
export type OutboxReplayResult = {
  ok: boolean
  replayed: number
  ids: number[]
  outboxAlert: OutboxAlert
  message: string
}
export type StallMode = 'dry-run' | 'active' | 'off'
export type StallKind = 'quota' | 'interruption' | 'idle' | 'exited' | 'expired'
export type StallAction = 'continue' | 'handoff'
export type StallReceipt = { at: number; state: 'reserved' | 'sent' | 'failed'; to: string }
export type StallExpiry = { reason: 'closed-item'; bot: string; number: number | null; status: string } |
  { reason: 'newer-dispatch'; dispatchId: string }
export type StalledDispatch = {
  dispatchId: string
  runId: string
  project: string
  title: string
  kind: StallKind
  expiry?: StallExpiry
  lastLine: string
  recovery: string
  kernel: boolean
  action: StallAction | null
  recipient: string
  resumes: StallReceipt[]
  notification: StallReceipt | null
}
export type StallReport = {
  mode: StallMode
  checkedAt: number
  runs: number
  waiting: string[]
  stalled: StalledDispatch[]
  errors: number
}

/** One reasoning level a model offers, ordered and worded the way Orca's picker shows it. */
export type CatalogEffort = { value: string; label: string; name: string }
/** `legacy` models sit under Orca's "More models" toggle. */
export type CatalogModel = { id: string; label: string; isDefault: boolean; efforts: CatalogEffort[]; defaultEffort?: string; legacy?: boolean }
export type CatalogAgent = { id: string; name: string; isDefault: boolean; models: CatalogModel[] }
/** Orca's agent and model catalog. `synced` is false when it came from the plugin's cache. */
export type ModelCatalog = { agents: CatalogAgent[]; synced: boolean; fetchedAt: number; error?: string; syncing?: boolean }
export type ModelIssue = ModelSpec & { slot: string; label: string; reason: 'agent' | 'model' | 'effort' }
/** A bot's current engine; `default` means the bot has no model of its own and follows Orca's default. */
export type LayerEngine = {
  name: string
  agent: string
  model: string
  modelLabel: string
  effort: string
  effortLabel: string
  state: 'set' | 'default' | 'unknown'
  error?: string
}

export type Snapshot = {
  botName: string
  managerBotName: string
  managerBotExists: boolean
  managerHomeChatId: string | null
  botLayers: BotLayerInfo[]
  modelConfig: ModelConfig
  watchdogStats: WatchdogStats
  outboxAlert?: OutboxAlert
  stallReport?: StallReport
  activeQueue: QueueCard[]
  backgroundRepair?: QueueCard[]
  projects: Project[]
  warnings: string[]
  homeChatId: string | null
  initialTab: TabId
  revision: number
  staleThresholdDays: number
  kernelStatus?: KernelStatus
  modelCatalog?: ModelCatalog
  modelIssues?: ModelIssue[]
  layerEngines?: LayerEngine[]
}

type ItemReference = { itemNumber: number; botName?: string; decisionId?: string }

export type AttachmentInput = {
  name: string
  path: string
  mimeType?: string
  size?: number
}

export type AttachmentSaveRequest = {
  localPath?: string
  dataBase64?: string
  name?: string
  mimeType?: string
}

export const ATTACHMENT_CHUNK_BASE64_CHARS = 24_000
export const MIN_ATTACHMENT_CHUNK_BASE64_CHARS = 4_000

export type AttachmentChunkRequest = {
  uploadId: string
  chunkIndex: number
  totalChunks: number
  sizeBytes: number
  dataBase64: string
  name?: string
  mimeType?: string
}

export type AttachmentSaveResult = {
  name: string
  path: string
  mimeType: string
  size: number
  isImage: boolean
}

export type Respond = ItemReference & {
  eventId: string
  chatId: string | null
  projectName: string
  itemTitle: string
  responseText: string
  attachments?: AttachmentInput[]
  isApproveComplete?: boolean
  isNotDone?: boolean
}

export type GrillItem = ItemReference & {
  eventId: string
  chatId: string | null
  projectName: string
  itemTitle: string
}

type ProjectReference = { projectName: string; projectId?: string; source?: DataSource }
export type ProjectAction = ProjectReference & { repoName?: string; chatId?: string | null }
export type AddTask = ProjectAction & { taskText: string; attachments?: AttachmentInput[] }
export type SetStage = ProjectReference & { stage: string }
export type SetArchived = ProjectReference & { archived: boolean }

export type QueueUpdate = { revision: number; activeCount: number }
export type ViewRequest = { tab?: TabId; page?: number; query?: string; status?: string; includeHidden?: boolean }
export type ProjectCounts = {
  total: number
  needsYou: number
  running: number
  planned: number
  stale: number
  idle: number
  archived: number
}

export type QueueView = Snapshot & QueueUpdate & {
  tab: TabId
  page: number
  projectCount: number
  projectCounts: ProjectCounts
  archivedProjects: Project[]
  backgroundRepair: QueueCard[]
  backgroundRepairCount: number
  sunkQueue?: QueueCard[]
  duplicateQueue?: Record<string, QueueCard[]>
  hiddenProjectsCount?: number
  hiddenQueueCount?: number
}

type Change<T> = { input: T; output: QueueUpdate }

export type CanvasAction = 'pause' | 'resume' | 'defer' | 'cancel'
export type CanvasSource = 'kernel' | 'ut' | 'project' | 'session'
export type VerifyProfile = 'standard' | 'fast'
export type WorkflowMode = 'v0_direct' | 'v1_standard' | 'v2_guarded'
export type WorkspaceKind = 'git-worktree' | 'scratch' | 'host' | 'wsl-sandbox'
export type CanvasCollision = {
  projectId: string
  file: string
  taskIds: string[]
  taskTitles?: string[]
  detectedAt?: number
}
export type CanvasProjectRule = {
  id: string
  projectId: string
  rule: string
  source?: string
  taskId?: string
  createdAt: number
}
export type CanvasTaskArtifact = {
  id: string
  taskId: string
  kind: string
  summary: string
  uri: string
  sizeBytes: number
  createdAt: number
}
export type CanvasStageKey = 'dispatch' | 'coding' | 'verify' | 'review' | 'deliver'
export type CanvasStageItem = {
  key: CanvasStageKey
  label: string
  state: 'done' | 'active' | 'pending' | 'stalled'
  durationText?: string
  durationMs?: number
}
export type CanvasMicroAction = {
  at: number
  text: string
}
export type CanvasReworkGuide = {
  text: string
  updatedAt: number
}
export type CanvasDecisionInfo = {
  id: string
  title: string
  question: string
  reason: string
  contextMd?: string
  options: string[]
}
export type CanvasCheckItem = {
  id: string
  label: string
  status: 'passed' | 'failed' | 'skipped' | 'unknown'
  detail: string
  paths?: string[]
}
export type CanvasCommandItem = {
  command: string
  ok: boolean
  exitCode: number | null
  timedOut: boolean
  testsExecuted: number
}
export type CanvasCommandStats = {
  total: number
  passed: number
  failed: number
  timedOut: number
  testsExecuted: number
  items: CanvasCommandItem[]
}
export type CanvasReviewInfo = {
  status: string
  authorProvider: string
  reviewerProvider: string
  summary: string
}
export type CanvasTaskSpec = {
  kind?: string
  goal?: string
  description?: string
  doneMeans?: string
  acceptance?: string[]
  constraints?: string[]
}
export type CanvasWorkerSummary = {
  dispatchId?: string
  agent: string
  state: string
  title?: string
  workspace?: string
}
export type CanvasTask = {
  id: string
  projectId: string
  title: string
  status: string
  step: 1 | 2 | 3 | 4 | 5
  label: string
  tone: 'running' | 'queued' | 'decision' | 'paused' | 'done' | 'failed'
  detail: string
  source?: CanvasSource
  itemNumber?: number
  botName?: string
  chatId?: string
  backgroundNote?: string
  backgroundHandled?: boolean
  decision?: CanvasDecisionInfo
  deliveredAt?: string
  deliveredAtMs?: number
  elapsed: string
  provider: string
  model: string
  branch: string
  baseCommit?: string
  headCommit: string
  dispatchId?: string
  workspace?: string
  environment?: string
  reworkCount?: number
  maxRework?: number
  spec?: CanvasTaskSpec
  verifyProfile?: VerifyProfile
  lane?: 'express'
  workflowMode?: WorkflowMode
  priority?: number
  parentTaskId?: string
  fanoutDepth?: number
  blockedBy?: string[]
  checks?: CanvasCheckItem[]
  commandStats?: CanvasCommandStats
  review?: CanvasReviewInfo
  workers?: CanvasWorkerSummary[]
  heartbeat: number
  lastActivityAt?: number
  stalled?: boolean
  stalledSec?: number
  stageTimings?: CanvasStageItem[]
  microActions?: CanvasMicroAction[]
  sessionAddress?: string
  terminalHandle?: string
  subWorkerTitle?: string
  isAdhoc?: boolean
  reworkGuide?: CanvasReworkGuide
  events: { at: number; text: string }[]
  timeline?: { at: number; text: string }[]
  actions: CanvasAction[]
  predecessors: string[]
}
export type CanvasProjectMember = {
  id: string
  name: string
  environment: string
  maxConcurrency?: number
}
export type CanvasProject = {
  id: string
  name: string
  kernelProjectId?: string
  maxConcurrency?: number
  members: CanvasProjectMember[]
  active: boolean
  running: number
  queued: number
  delivered: number
  decisions: number
  stalledCount?: number
  isAdhocGroup?: boolean
  collisions?: CanvasCollision[]
  tasks: CanvasTask[]
  historyTasks?: CanvasTask[]
  omittedHistory?: number
}
export type CanvasState = LaneLimits & {
  connected: boolean
  syncedAt: number
  error?: string
  projects: CanvasProject[]
  totals: { running: number; queued: number; delivered: number; decisions: number; stalled?: number }
  hiddenProbes?: number
  hiddenProjects?: number
  schedulerLimits?: SchedulerLimits
  outboxAlert?: OutboxAlert
  modelIssues?: ModelIssue[]
  modelWarnings?: string[]
  omittedHistory?: number
  compactDetails?: boolean
  snapshotId?: number
}

export type CanvasStateRequest = { includeProbes?: boolean; includeHidden?: boolean; forceUsage?: boolean } | undefined
export type CanvasStateChunkRequest = { snapshotId: number; offset: number }
export type CanvasStateChunk = { text: string; nextOffset?: number }
export type CanvasUpdatedEvent = { reason: string; at: number; policy?: CanvasPolicy }
export type CanvasOpenQueueRequest = { decisionId?: string; itemNumber?: number; botName?: string; tab?: TabId } | undefined
export type CanvasSetConcurrencyRequest = { projectId: string; maxConcurrency: number }
export type CanvasSetConcurrencyResult = { projectId: string; previousMaxConcurrency: number; maxConcurrency: number; message: string }
export type CanvasBatchDispatchRequest = {
  projectId: string
  mode: 'list' | 'request'
  tasks?: { title: string; goal?: string }[]
  sequential?: boolean
  kind?: string
  verifyProfile?: VerifyProfile
  workflowMode?: WorkflowMode
  workspaceKind?: WorkspaceKind
  joinTaskTitle?: string
  prompt?: string
  attachments?: AttachmentInput[]
}
export type CanvasBatchDispatchResult = {
  count: number
  taskIds: string[]
  joinTaskId?: string | null
  batchId?: string
  degraded?: boolean
  message: string
}
export type CanvasQuickAddRequest = {
  projectId: string
  title: string
  verifyProfile?: VerifyProfile
  urgent?: boolean
  attachments?: AttachmentInput[]
}
export type CanvasQuickAddResult = { taskId: string; priority: number; verifyProfile: VerifyProfile; message: string }
export type CanvasTaskLogsRequest = {
  taskId: string
  dispatchId?: string
  terminalHandle?: string
  workspace?: string
}
export type CanvasTaskLogsResult = {
  lines: string[]
  source: 'worker' | 'terminal' | 'events' | 'unavailable'
  message?: string
  fetchedAt: number
}
export type CanvasTrustMode = 'trusted-fast' | 'balanced' | 'strict-unattended'
export type CanvasPolicy = {
  version: number
  trustMode: CanvasTrustMode
  defaultProjectConcurrency: number
  targets: {
    preview: {
      allowDeploy: boolean
      allowedHosts: string[]
      protectedPorts: number[]
      protectedServices: string[]
    }
    production: {
      allowDeploy: boolean
      requireHumanApproval: boolean
    }
  }
  hardDeny: string[]
  riskPaths: string[]
  projectRiskPaths: Record<string, string[]>
  sessionGrants: unknown[]
}
export type CanvasPolicyPatch = {
  trustMode?: CanvasTrustMode
  defaultProjectConcurrency?: number
  targets?: {
    preview?: Partial<CanvasPolicy['targets']['preview']>
    production?: Partial<CanvasPolicy['targets']['production']>
  }
  riskPaths?: string[]
  reason?: string
}
export type CanvasPolicyResponse = {
  supported: boolean
  policy?: CanvasPolicy
  message?: string
}
export type CanvasUpdatePolicyResponse = {
  supported: boolean
  policy?: CanvasPolicy
  message: string
}
export type CanvasTaskSignal = {
  id: string
  taskId: string
  kind: string
  payload: unknown
  status: string
  createdAt: number
  deliveredAt: number | null
  result: unknown
}
export type CanvasTaskSignalsRequest = { taskId: string }
export type CanvasTaskSignalsResult = {
  supported: boolean
  signals: CanvasTaskSignal[]
  message?: string
}
export type CanvasCancelTaskRequest = {
  taskId: string
  reason?: string
}
export type CanvasCancelTaskResult = {
  id: string
  status: 'cancelled'
  terminatedPids: number[]
  lockReleased: boolean
  indexLockCleaned: boolean
  worktreePreserved: boolean
  elapsedMs: number
  message: string
}
export type CanvasReprioritizeTaskRequest = {
  taskId: string
  priority?: number
  pinToTop?: boolean
  lane?: TaskLane
  demoteActiveExpress?: boolean
}
export type ExpressSlotBusy = { code: 'express_slot_busy'; activeExpressTasks: { taskId: string; title?: string }[] }
export type CanvasReprioritizeTaskResult = {
  code?: never
  taskId: string
  position: number
  priority: number
  queueOrder: number
  message: string
} | (ExpressSlotBusy & { message: string })
export type CanvasSteerTaskRequest = {
  taskId: string
  text: string
  attachments?: AttachmentInput[]
  interrupt?: boolean
  interruptVerify?: boolean
  saveAsRule?: boolean
  projectId?: string
  mode?: 'follow_up' | 'steer' | 'rework_guide' | 'clear_rework_guide' | 'stop_verify'
}
export type CanvasSteerTaskResult = {
  message: string
  mode: string
  signalId?: string
  interruptVerify?: boolean
  degraded?: boolean
  ruleSaved?: boolean
  ruleMessage?: string
  savedGuide?: CanvasReworkGuide | null
}
export type CanvasProjectRulesRequest = { projectId: string }
export type CanvasProjectRulesResult = {
  supported: boolean
  rules: CanvasProjectRule[]
  message?: string
}
export type CanvasAddProjectRuleRequest = {
  projectId: string
  rule: string
  taskId?: string
}
export type CanvasAddProjectRuleResult = {
  supported: boolean
  rule?: CanvasProjectRule
  message: string
}
export type CanvasTaskArtifactsRequest = { taskId: string }
export type CanvasTaskArtifactsResult = {
  supported: boolean
  artifacts: CanvasTaskArtifact[]
  message?: string
}
export type CanvasOpenWorkspaceRequest = {
  taskId: string
  projectId: string
  branch?: string
  dispatchId?: string
  workspace?: string
}
export type CanvasOpenWorkspaceResult = { message: string; opened: boolean; detail?: string }

export type UsageSource = 'native' | 'cc_switch' | 'cc-switch' | 'estimated' | 'unknown' | string
export type UsageStageKey = 'plan' | 'coding' | 'verify' | 'review' | 'rework' | 'handoff' | string

export type TaskUsageStep = {
  id?: string
  seq?: number
  stage: UsageStageKey
  stageLabel?: string
  round?: number
  totalRounds?: number
  role?: string
  model?: string
  provider?: string
  effort?: string
  status?: string
  durationMs?: number
  toolCalls?: number
  commandCalls?: number
  inputTokens: number
  cacheReadTokens: number
  uncachedInputTokens: number
  outputTokens: number
  totalTokens: number
  cacheHitRate?: number
  tokenShare?: number
  source: UsageSource
  startedAt?: number
  endedAt?: number
  anomalies?: string[]
}

export type TaskUsageTotals = {
  steps: number
  reworkCount: number
  durationMs: number
  toolCalls: number
  commandCalls: number
  inputTokens: number
  cacheReadTokens: number
  uncachedInputTokens: number
  outputTokens: number
  totalTokens: number
  cacheHitRate: number
}

export type TaskUsageAnomaly = {
  code?: string
  level?: 'warn' | 'error' | 'info' | string
  stepId?: string
  message: string
}

export type CanvasTaskUsageRequest = { taskId: string }
export type CanvasTaskUsageResult = {
  supported: boolean
  taskId?: string
  steps: TaskUsageStep[]
  totals?: TaskUsageTotals
  anomalies: TaskUsageAnomaly[]
  message?: string
}

export type UsageBreakdownRow = {
  key: string
  label?: string
  runs: number
  failures: number
  rejects?: number
  avgDurationMs: number
  totalDurationMs?: number
  inputTokens: number
  cacheReadTokens: number
  uncachedInputTokens?: number
  outputTokens: number
  totalTokens: number
  cacheHitRate: number
  tokenShare?: number
}

export type UsageTopTaskRow = {
  taskId: string
  title?: string
  projectId?: string
  projectName?: string
  runs: number
  reworkCount?: number
  totalTokens: number
  cacheHitRate?: number
  tokenShare?: number
}

export type UsageAnalyticsSummary = {
  runs: number
  tasks?: number
  failures: number
  reworkCount?: number
  inputTokens: number
  cacheReadTokens: number
  uncachedInputTokens: number
  outputTokens: number
  totalTokens: number
  cacheHitRate: number
}

export type CanvasUsageRange = 'today' | '7d' | '30d' | 'all'
export type CanvasUsageAnalyticsRequest = {
  range?: CanvasUsageRange
  since?: number | string
  until?: number | string
  projectId?: string
  stage?: string
  role?: string
  model?: string
  recalc?: boolean
}
export type CanvasUsageAnalyticsResult = {
  supported: boolean
  summary?: UsageAnalyticsSummary
  byStage: UsageBreakdownRow[]
  byRole: UsageBreakdownRow[]
  byModel: UsageBreakdownRow[]
  byProject: UsageBreakdownRow[]
  topTasks: UsageTopTaskRow[]
  anomalies: TaskUsageAnomaly[]
  message?: string
}

export type CanvasExportUsageRequest = {
  format: 'csv' | 'json'
  range?: CanvasUsageRange
  since?: number | string
  until?: number | string
  projectId?: string
}
export type CanvasExportUsageResult = {
  supported: boolean
  format: 'csv' | 'json'
  path?: string
  filename?: string
  rows?: number
  content?: string
  message: string
}

declare module 'orca' {
  interface PluginRequests {
    'polling.visibility': { input: { visible: boolean }; output: null }
    'attachments.save': { input: AttachmentSaveRequest; output: AttachmentSaveResult }
    'attachments.saveChunk': { input: AttachmentChunkRequest; output: { attachment?: AttachmentSaveResult } }
    'attachments.cancelUpload': { input: { uploadId: string }; output: { cancelled: boolean } }
    'canvas.getState': { input: CanvasStateRequest; output: CanvasState }
    'canvas.refresh': { input: CanvasStateRequest; output: CanvasState }
    'canvas.stateChunk': { input: CanvasStateChunkRequest; output: CanvasStateChunk }
    'canvas.taskAction': { input: { taskId: string; action: CanvasAction; reason?: string }; output: { message: string } }
    'canvas.setConcurrency': { input: CanvasSetConcurrencyRequest; output: CanvasSetConcurrencyResult }
    'canvas.batchDispatch': { input: CanvasBatchDispatchRequest; output: CanvasBatchDispatchResult }
    'canvas.quickAdd': { input: CanvasQuickAddRequest; output: CanvasQuickAddResult }
    'canvas.taskLogs': { input: CanvasTaskLogsRequest; output: CanvasTaskLogsResult }
    'canvas.steerTask': { input: CanvasSteerTaskRequest; output: CanvasSteerTaskResult }
    'canvas.cancelTask': { input: CanvasCancelTaskRequest; output: CanvasCancelTaskResult }
    'canvas.reprioritizeTask': { input: CanvasReprioritizeTaskRequest; output: CanvasReprioritizeTaskResult }
    'canvas.taskSignals': { input: CanvasTaskSignalsRequest; output: CanvasTaskSignalsResult }
    'canvas.getPolicy': { input: undefined; output: CanvasPolicyResponse }
    'canvas.updatePolicy': { input: CanvasPolicyPatch; output: CanvasUpdatePolicyResponse }
    'canvas.projectRules': { input: CanvasProjectRulesRequest; output: CanvasProjectRulesResult }
    'canvas.addProjectRule': { input: CanvasAddProjectRuleRequest; output: CanvasAddProjectRuleResult }
    'canvas.taskArtifacts': { input: CanvasTaskArtifactsRequest; output: CanvasTaskArtifactsResult }
    'canvas.getTaskUsage': { input: CanvasTaskUsageRequest; output: CanvasTaskUsageResult }
    'canvas.getUsageAnalytics': { input: CanvasUsageAnalyticsRequest | undefined; output: CanvasUsageAnalyticsResult }
    'canvas.exportUsage': { input: CanvasExportUsageRequest; output: CanvasExportUsageResult }
    'canvas.openWorkspace': { input: CanvasOpenWorkspaceRequest; output: CanvasOpenWorkspaceResult }
    'canvas.openChat': { input: { projectId: string; botName?: string; chatId?: string }; output: { message: string } }
    'canvas.openQueue': { input: CanvasOpenQueueRequest; output: { message: string; opened?: boolean; focused?: boolean } }
    'canvas.focusProject': { input: { projectId: string | null }; output: { projectId: string | null } }
    'queue.clearReworkGuide': { input: { taskId: string }; output: QueueUpdate }
    'queue.takeoverRepair': Change<{ decisionId: string }>
    'queue.getState': { input: ViewRequest | undefined; output: QueueView }
    'queue.refresh': { output: QueueUpdate }
    'outbox.replayDead': { input: undefined; output: OutboxReplayResult }
    'outbox.replayItem': { input: { id: number }; output: OutboxReplayResult }
    'queue.stallReport': { output: StallReport }
    'queue.defer': Change<ItemReference>
    'queue.respond': Change<Respond>
    'queue.grillItem': Change<GrillItem>
    'queue.cancelGrill': Change<ItemReference>
    'queue.openChat': { input: { chatId?: string; botName?: string; source?: DataSource }; output: { message: string } }
    'queue.addTask': { input: AddTask; output: { message: string } }
    'queue.grill': { input: ProjectAction; output: { message: string } }
    'queue.reviewStatus': { input: ProjectAction; output: { message: string } }
    'queue.setStage': { input: SetStage; output: QueueUpdate }
    'queue.setArchived': Change<SetArchived>
    'queue.saveModelConfig': Change<ModelConfig>
    'queue.resetModelConfig': { output: QueueUpdate }
    'queue.syncCatalog': { output: QueueUpdate }
  }
  interface PluginPanelEvents {
    'queue.updated': QueueUpdate
    'queue.focus': { decisionId?: string; tab?: TabId }
    'canvas.focusProject': { projectId: string | null }
    'canvas.updated': CanvasUpdatedEvent
  }
}
