export type ViewMode = 'focus' | 'list'
export type TabId = 'queue' | 'projects' | 'add'
export type Preset = '2h' | 'tomorrow'
export type ProjectStatus = 'needs_you' | 'running' | 'paused' | 'idle' | 'dormant'
export type QueueLocalState = {
  tailOrder: Record<string, number>
  snoozedUntil: Record<string, number>
  pendingHandled: Record<string, { eventId: string; at: number; summary: string }>
  viewMode: ViewMode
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
  kind: 'review' | 'decide'
  kindLabel: string
  snoozedUntil: number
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
}
export type Snapshot = {
  botName: string
  viewMode: ViewMode
  activeQueue: QueueCard[]
  snoozedQueue: QueueCard[]
  projects: Project[]
  warnings: string[]
  homeChatId: string | null
  initialTab: TabId
  revision: number
  staleThresholdDays: number
}
export type Respond = {
  itemNumber: number; eventId: string; chatId: string | null; projectName: string
  itemTitle: string; responseText: string; isApproveComplete?: boolean; isNotDone?: boolean
}
export type AddTask = { projectName: string; repoName?: string; chatId?: string | null; taskText: string }
export type ProjectAction = { projectName: string; repoName?: string; chatId?: string | null }
export type SetStage = { projectName: string; stage: string }
export type QueueUpdate = { revision: number; activeCount: number; snoozedCount: number }
export type ViewRequest = { tab?: TabId; page?: number; snoozedPage?: number; query?: string; status?: string }
export type ProjectCounts = { total: number; needsYou: number; running: number; planned: number; stale: number; idle: number }
export type QueueView = Snapshot & QueueUpdate & {
  tab: TabId; page: number; snoozedPage: number; projectCount: number; projectCounts: ProjectCounts
}
type Change<T> = { input: T; output: QueueUpdate }
declare module 'orca' {
  interface PluginRequests {
    'queue.getState': { input: ViewRequest | undefined; output: QueueView }
    'queue.refresh': { output: QueueUpdate }
    'queue.setViewMode': Change<{ viewMode: ViewMode }>
    'queue.defer': Change<{ itemNumber: number }>
    'queue.snooze': Change<{ itemNumber: number; preset: Preset }>
    'queue.unsnooze': Change<{ itemNumber: number }>
    'queue.respond': Change<Respond>
    'queue.openChat': { input: { chatId: string }; output: { message: string } }
    'queue.addTask': { input: AddTask; output: { message: string } }
    'queue.grill': { input: ProjectAction; output: { message: string } }
    'queue.reviewStatus': { input: ProjectAction; output: { message: string } }
    'queue.setStage': { input: SetStage; output: QueueUpdate }
  }
  interface PluginPanelEvents {
    'queue.updated': QueueUpdate
  }
}
