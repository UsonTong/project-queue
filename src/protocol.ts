export type TabId = 'queue' | 'projects' | 'canvas' | 'models'
export type CardKind = 'decide' | 'review' | 'grill' | 'grill_confirm'
export type ProjectStatus = 'needs_you' | 'running' | 'paused' | 'idle' | 'dormant'
export type DataSource = 'kernel' | 'bot'
export type DataSourceMode = 'hybrid' | 'kernel' | 'bots'
export type KernelStatus = {
  mode: DataSourceMode
  connected: boolean
  url: string
  activeTasks: number
  pendingDecisions: number
  error?: string
}

export type QueueLocalState = {
  tailOrder: Record<string, number>
  pendingHandled: Record<string, { eventId: string; at: number; summary: string }>
  grilling: Record<string, { eventId: string; at: number; note: string }>
  doneSeeded?: boolean
  reportedDone?: Record<string, number>
  watchdogTriggeredCount?: number
}

export type Reply = { label: string; detail: string; recommended: boolean }
export type ItemSummary = { number: number; title: string; at: number; source?: DataSource; status?: string; botName?: string; dispatchIds?: string[] }

export type QueueCard = ItemSummary & {
  eventId: string
  botName: string
  projectName: string
  chatId: string | null
  question: string
  summary: string
  replies: Reply[]
  decisionCount: number
  kind: CardKind
  kindLabel: string
  grillWaiting: boolean
  grillNote: string
  decisionId?: string
  projectId?: string
  taskId?: string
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
  botProjectName?: string
  ledgerArchived?: boolean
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
export type ForwardStats = {
  running: boolean; sent: number; alerts: { eventId: string; message: string }[]; error?: string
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
  forwardStats?: ForwardStats
  forwardCheck?: string
  stallReport?: StallReport
  activeQueue: QueueCard[]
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

export type Respond = ItemReference & {
  eventId: string
  chatId: string | null
  projectName: string
  itemTitle: string
  responseText: string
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
export type AddTask = ProjectAction & { taskText: string }
export type SetStage = ProjectReference & { stage: string }
export type SetArchived = ProjectReference & { archived: boolean }

export type CanvasStage = 'queued' | 'running' | 'verifying' | 'decision' | 'paused' | 'done' | 'failed' | 'cancelled'
export type CanvasTone = 'blue' | 'violet' | 'amber' | 'red' | 'green' | 'gray'
export type CanvasNodeKind = 'task' | 'decision' | 'bot_item' | 'worker'
export type CanvasEdgeKind = 'sequence' | 'blocks'

export type CanvasFocusTarget = {
  decisionId?: string
  itemNumber?: number
  botName?: string
  taskId?: string
}

export type CanvasChatTarget = {
  chatId?: string
  botName?: string
  source?: DataSource
}

export type CanvasDeliverySummary = {
  branch?: string
  commit?: string
}

export type CanvasNode = {
  id: string
  laneId: string
  kind: CanvasNodeKind
  source: DataSource
  title: string
  shortTitle: string
  rawStatus: string
  stage: CanvasStage
  stageLabel: string
  tone: CanvasTone
  actionText: string
  summary: string
  blocked: boolean
  priority?: number
  queueOrder?: number
  reworkCount?: number
  elapsedMs?: number
  elapsedLabel?: string
  startedAt?: number
  updatedAt: number
  delivery?: CanvasDeliverySummary
  agent?: string
  workspace?: string
  taskId?: string
  decisionId?: string
  itemNumber?: number
  botName?: string
  focusTarget?: CanvasFocusTarget
  chatTarget?: CanvasChatTarget
}

export type CanvasEdge = {
  id: string
  laneId: string
  from: string
  to: string
  kind: CanvasEdgeKind
  label: string
}

export type CanvasLane = {
  id: string
  projectName: string
  projectId?: string
  source: DataSource
  mixed?: boolean
  category: 'active' | 'idle'
  status: ProjectStatus
  stageNote?: string
  repos: string[]
  hasBlocked: boolean
  decisionCount: number
  runningCount: number
  queuedCount: number
  blockedCount: number
  doneCount: number
  lastActiveAt: number
  chatTarget?: CanvasChatTarget
  nodes: CanvasNode[]
  edges: CanvasEdge[]
}

export type CanvasSummary = {
  totalLanes: number
  activeLanes: number
  idleLanes: number
  blockedLanes: number
  totalNodes: number
  runningNodes: number
  verifyingNodes: number
  decisionNodes: number
  blockedNodes: number
  queuedNodes: number
  doneNodes: number
}

export type CanvasView = {
  generatedAt: number
  lastSyncedAt: number
  stale: boolean
  syncError?: string
  warnings: string[]
  summary: CanvasSummary
  lanes: CanvasLane[]
}

export type QueueUpdate = { revision: number; activeCount: number }
export type ViewRequest = {
  tab?: TabId
  page?: number
  query?: string
  status?: string
  focusDecisionId?: string
  focusItemNumber?: number
  focusBotName?: string
  focusTaskId?: string
}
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
  canvas?: CanvasView
}

type Change<T> = { input: T; output: QueueUpdate }

declare module 'orca' {
  interface PluginRequests {
    'queue.getState': { input: ViewRequest | undefined; output: QueueView }
    'queue.refresh': { output: QueueUpdate }
    'queue.confirmForward': Change<{ eventId: string }>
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
  }
}
