export type TabId = 'queue' | 'projects'
export type CardKind = 'decide' | 'review' | 'grill' | 'grill_confirm'
export type ProjectStatus = 'needs_you' | 'running' | 'paused' | 'idle' | 'dormant'

export type QueueLocalState = {
  tailOrder: Record<string, number>
  pendingHandled: Record<string, { eventId: string; at: number; summary: string }>
  grilling: Record<string, { eventId: string; at: number; note: string }>
}

export type Reply = { label: string; detail: string; recommended: boolean }
export type ItemSummary = { number: number; title: string; at: number }

export type QueueCard = ItemSummary & {
  eventId: string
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
}

export type Project = {
  name: string
  status: ProjectStatus
  primaryChatId: string | null
  activeNeedsYouCount: number
  repos: { name: string; hasAgentsMd: boolean }[]
  runningItems: ItemSummary[]
  plannedItems: ItemSummary[]
  recentClosed: ItemSummary[]
  activeWorkers: { title: string; agent: string; workspace: string }[]
  stage: string
  lastActiveAt: number
  staleDays: number
  isStale: boolean
  archived: boolean
}

export type Snapshot = {
  botName: string
  activeQueue: QueueCard[]
  projects: Project[]
  warnings: string[]
  homeChatId: string | null
  initialTab: TabId
  revision: number
  staleThresholdDays: number
}

export type Respond = {
  itemNumber: number
  eventId: string
  chatId: string | null
  projectName: string
  itemTitle: string
  responseText: string
  isApproveComplete?: boolean
  isNotDone?: boolean
}

export type GrillItem = {
  itemNumber: number
  eventId: string
  chatId: string | null
  projectName: string
  itemTitle: string
}

export type AddTask = { projectName: string; repoName?: string; chatId?: string | null; taskText: string }
export type ProjectAction = { projectName: string; repoName?: string; chatId?: string | null }
export type SetStage = { projectName: string; stage: string }
export type SetArchived = { projectName: string; archived: boolean }

export type QueueUpdate = { revision: number; activeCount: number }
export type ViewRequest = { tab?: TabId; page?: number; query?: string; status?: string }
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
}

type Change<T> = { input: T; output: QueueUpdate }

declare module 'orca' {
  interface PluginRequests {
    'queue.getState': { input: ViewRequest | undefined; output: QueueView }
    'queue.refresh': { output: QueueUpdate }
    'queue.defer': Change<{ itemNumber: number }>
    'queue.respond': Change<Respond>
    'queue.grillItem': Change<GrillItem>
    'queue.cancelGrill': Change<{ itemNumber: number }>
    'queue.openChat': { input: { chatId: string }; output: { message: string } }
    'queue.addTask': { input: AddTask; output: { message: string } }
    'queue.grill': { input: ProjectAction; output: { message: string } }
    'queue.reviewStatus': { input: ProjectAction; output: { message: string } }
    'queue.setStage': { input: SetStage; output: QueueUpdate }
    'queue.setArchived': Change<SetArchived>
  }
  interface PluginPanelEvents {
    'queue.updated': QueueUpdate
  }
}
