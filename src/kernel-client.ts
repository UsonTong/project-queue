// @ts-ignore Node built-in
import { readFile } from 'node:fs/promises'
// @ts-ignore Node built-in
import { homedir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
import type { ExpressLimits, ExpressSlotBusy, LaneLimits, TaskLane, VerifyLimits } from './protocol'

export const DEFAULT_KERNEL_CONFIG = '~/.config/agent-kernel/client.json'

export type KernelSchedulerLimits = {
  activeCoding: number
  maxGlobalCoding: number
  pendingReviewCount: number
  maxPendingReview: number
  backpressurePaused: boolean
}
export type KernelOutboxSummary = {
  enabled: boolean
  pendingCount: number
  sendingCount: number
  deadCount: number
  oldestPendingAgeMs: number
  lastError: string | null
  lastErrorCode: string | null
  lastSuccessAt: string | null
}
export type KernelOutboxStatus = 'pending' | 'sending' | 'sent' | 'superseded' | 'dead'
export type KernelOutboxItem = {
  id: number
  eventId: string
  entityKey: string
  eventType: string
  target: string
  channel: string
  status: KernelOutboxStatus
  attempts: number
  maxAttempts: number
  nextAttemptAt: string
  lastError: string | null
  lastErrorCode: string | null
  createdAt: string
  taskId: string | null
  projectId: string | null
  decisionId: string | null
  title: string | null
}
export type KernelOutboxResponse = {
  summary?: KernelOutboxSummary
  items: KernelOutboxItem[]
}
export type KernelOutboxReplayResult = {
  ok: boolean
  replayed: number
  ids: number[]
}
export type KernelHealth = LaneLimits & {
  status: string
  now: string
  activeTasks: number
  pendingDecisions: number
  schedulerLimits?: KernelSchedulerLimits
  outbox?: KernelOutboxSummary
}
export type KernelProject = {
  id: string; name: string; repoPath: string; status: string; createdAt: number; updatedAt: number
  maxConcurrency?: number
  max_concurrency?: number
  autopilotEnabled?: boolean
  executionEnvironment?: string
  execution_environment?: string
}
export type KernelEvent = {
  seq: number; eventId: string; ts: number; entityId: string; taskId: string | null
  eventType: string; payload: unknown; fencingToken?: number | null
}
export type KernelVerdictCheck = {
  id: string; status: string; detail?: string; paths?: string[]
}
export type KernelVerdictCommand = {
  file?: string; args?: string[]; exitCode?: number | null; timedOut?: boolean
  testRun?: { executed?: number; passed?: number; failed?: number; skipped?: number } | null
}
export type KernelVerdictReview = {
  status?: string; authorProvider?: string; reviewerProvider?: string; summary?: string
}
export type KernelVerdictEvidence = {
  baseCommit?: string; headCommit?: string; branch?: string; dispatchId?: string
  checks?: KernelVerdictCheck[]
  commands?: KernelVerdictCommand[]
  review?: KernelVerdictReview | null
}
export type KernelWorkflowMode = 'v0_direct' | 'v1_standard' | 'v2_guarded'
export type KernelWorkspaceKind = 'git-worktree' | 'scratch' | 'host' | 'wsl-sandbox'

export type KernelTaskSpec = {
  kind?: string
  goal?: string
  description?: string
  acceptance?: string[]
  constraints?: string[]
  dependsOn?: string[]
  parentTaskId?: string
  fanoutDepth?: number
  provider?: string
  verifyProfile?: 'standard' | 'fast'
  lane?: TaskLane
  waveRole?: string
  wave_role?: string
  batchId?: string
  batch_id?: string
  workflowMode?: KernelWorkflowMode
  workspaceKind?: KernelWorkspaceKind
}
export type KernelTask = {
  id: string; projectId: string; title: string; status: string; priority: number; queueOrder: number
  createdAt: number; updatedAt: number; verdict?: string | null
  reworkCount?: number; maxRework?: number; deferCount?: number
  dependsOn?: string[]; blockedBy?: string[]; dagStatus?: string
  parentTaskId?: string | null; parent_task_id?: string | null; fanoutParentId?: string | null
  fanoutDepth?: number | null; fanout_depth?: number | null
  lane?: TaskLane
  waveRole?: string
  wave_role?: string
  batchId?: string | null
  batch_id?: string | null
  workflowMode?: KernelWorkflowMode
  spec?: KernelTaskSpec
  verdictEvidence?: KernelVerdictEvidence | null
  executionHealth?: {
    health?: string
    failureClass?: string | null
    httpStatus?: number | null
    lastProgress?: string | null
    lastProgressAt?: number | null
  } | null
}
export type KernelDecision = {
  id: string; projectId: string; taskId: string | null; kind: string; title: string; contextMd: string
  question: string; options: unknown; recommendedOption: string | null; status: string
  answerText: string | null; answeredAt: number | null; createdAt: number
}
export type KernelEdge = {
  from?: string
  to?: string
  fromTaskId?: string
  toTaskId?: string
  from_task_id?: string
  to_task_id?: string
  source?: string
  target?: string
  upstreamTaskId?: string
  downstreamTaskId?: string
  batchId?: string
  batch_id?: string
  status?: string
}
export type KernelLedger = {
  projects: KernelProject[]
  tasks: KernelTask[]
  decisions: KernelDecision[]
  edges?: KernelEdge[]
}
export type TaskInput = {
  projectId: string
  title: string
  spec: {
    description?: string
    kind?: string
    goal?: string
    acceptance?: string[]
    constraints?: string[]
    dependsOn?: string[]
    verifyProfile?: 'standard' | 'fast'
    workflowMode?: KernelWorkflowMode
    workspaceKind?: KernelWorkspaceKind
  }
  verifyProfile?: 'standard' | 'fast'
  workflowMode?: KernelWorkflowMode
  workspaceKind?: KernelWorkspaceKind
  priority?: number
  maxRework?: number
}
export type KernelConcurrencyResult = {
  projectId: string
  previousMaxConcurrency: number
  maxConcurrency: number
}
export type KernelRequestInput = {
  projectId: string
  prompt: string
  mode?: 'auto' | 'grill'
}
export type KernelTrustMode = 'trusted-fast' | 'balanced' | 'strict-unattended'
export type KernelPolicyPreviewTarget = {
  allowDeploy: boolean
  allowedHosts: string[]
  protectedPorts: number[]
  protectedServices: string[]
}
export type KernelPolicyProductionTarget = {
  allowDeploy: boolean
  requireHumanApproval: boolean
}
export type KernelPolicy = {
  version: number
  trustMode: KernelTrustMode
  defaultProjectConcurrency: number
  targets: {
    preview: KernelPolicyPreviewTarget
    production: KernelPolicyProductionTarget
  }
  hardDeny: string[]
  riskPaths: string[]
  projectRiskPaths: Record<string, string[]>
  sessionGrants: unknown[]
}
export type KernelPolicyPatch = {
  trustMode?: KernelTrustMode
  defaultProjectConcurrency?: number
  targets?: {
    preview?: Partial<KernelPolicyPreviewTarget>
    production?: Partial<KernelPolicyProductionTarget>
  }
  riskPaths?: string[]
  reason?: string
}
export type KernelTaskSignal = {
  id: string
  taskId: string
  kind: string
  payload: unknown
  status: string
  createdAt: number
  deliveredAt: number | null
  result: unknown
}
export type KernelCancelResult = {
  id: string
  status: 'cancelled'
  terminatedPids: number[]
  lockReleased: boolean
  indexLockCleaned: boolean
  worktreePreserved: boolean
  elapsedMs: number
}
export type KernelSteerPayload = {
  message: string
  mode?: 'follow_up' | 'steer'
  interruptVerify?: boolean
}
export type KernelSteerResult = {
  signalId?: string
  taskId?: string
  mode?: string
  interruptVerify?: boolean
  status?: string
  result?: unknown
}
export type KernelReprioritizePayload = {
  priority?: number
  pinToTop?: boolean
  lane?: TaskLane
  demoteActiveExpress?: boolean
}
export type KernelReprioritizeResult = {
  taskId: string
  position: number
  priority: number
  queueOrder: number
}
export type KernelFanoutTaskItem = {
  title: string
  projectId?: string
  priority?: number
  maxRework?: number
  workflowMode?: KernelWorkflowMode
  workspaceKind?: KernelWorkspaceKind
  verifyProfile?: 'standard' | 'fast'
  spec?: {
    goal?: string
    description?: string
    kind?: string
    dependsOn?: string[]
    verifyProfile?: 'standard' | 'fast'
    workflowMode?: KernelWorkflowMode
    workspaceKind?: KernelWorkspaceKind
  }
}
export type KernelFanoutInput = {
  projectId?: string
  batchId?: string
  tasks: KernelFanoutTaskItem[]
  joinTask?: KernelFanoutTaskItem | null
}
export type KernelFanoutResult = {
  batchId: string
  projectId: string
  taskIds: string[]
  joinTaskId: string | null
  edges: unknown[]
}
export type KernelCollision = {
  projectId: string
  file: string
  taskIds: string[]
  taskTitles?: string[]
  detectedAt?: number
}
export type KernelProjectRule = {
  id: string
  projectId: string
  rule: string
  source?: string
  taskId?: string
  createdAt: number
}
export type KernelTaskArtifact = {
  id: string
  taskId: string
  kind: string
  summary: string
  uri: string
  sizeBytes: number
  createdAt: number
}

export type KernelTaskUsageStep = {
  id?: string
  seq?: number
  stage: string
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
  source: string
  startedAt?: number
  endedAt?: number
  anomalies?: string[]
}

export type KernelTaskUsageTotals = {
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

export type KernelUsageAnomaly = {
  code?: string
  level?: string
  stepId?: string
  message: string
}

export type KernelTaskUsage = {
  taskId: string
  steps: KernelTaskUsageStep[]
  totals: KernelTaskUsageTotals
  anomalies: KernelUsageAnomaly[]
}

export type KernelUsageBreakdownRow = {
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

export type KernelUsageTopTaskRow = {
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

export type KernelUsageAnalyticsSummary = {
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

export type KernelUsageAnalyticsParams = {
  since?: string | number
  until?: string | number
  projectId?: string
  stage?: string
  role?: string
  model?: string
  recalc?: boolean
}

export type KernelUsageAnalytics = {
  summary: KernelUsageAnalyticsSummary
  byStage: KernelUsageBreakdownRow[]
  byRole: KernelUsageBreakdownRow[]
  byModel: KernelUsageBreakdownRow[]
  byProject: KernelUsageBreakdownRow[]
  topTasks: KernelUsageTopTaskRow[]
  anomalies: KernelUsageAnomaly[]
}

export class KernelHttpError extends Error {
  constructor(readonly status: number, readonly expressConflict?: ExpressSlotBusy) {
    super('内核请求未完成（HTTP ' + status + '）')
  }
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function record<T>(value: unknown, strings: string[], numbers: string[]): T {
  const data = fields(value)
  if (strings.some(key => typeof data[key] !== 'string') || numbers.some(key => !Number.isFinite(data[key])))
    throw new Error('内核返回的数据格式异常')
  return data as T
}

function list<T>(value: unknown, key: string, parse: (row: unknown) => T): T[] {
  const entries = Array.isArray(value) ? value : fields(value)[key]
  if (!Array.isArray(entries)) throw new Error('内核返回的数据格式异常')
  return entries.map(parse)
}

function parseTask(row: unknown): KernelTask {
  const task = record<KernelTask>(row, ['id', 'projectId', 'title', 'status'],
    ['priority', 'queueOrder', 'createdAt', 'updatedAt'])
  const raw = fields(row)
  if (typeof raw.spec !== 'string' && (raw.spec != null || raw.spec_json === undefined)) return task
  let spec: unknown = raw.spec ?? raw.spec_json
  if (typeof spec === 'string') {
    try { spec = JSON.parse(spec) }
    catch { spec = undefined }
  }
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) return { ...task, spec }
  const { spec: _invalidSpec, ...rest } = task
  return rest
}

function slotCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function parseVerifyLimits(value: unknown): VerifyLimits | undefined {
  const raw = fields(value)
  const global = slotCount(raw.global)
  const perProject = slotCount(raw.perProject)
  const perProjectHeavy = slotCount(raw.perProjectHeavy)
  const perProjectFast = slotCount(raw.perProjectFast)
  if (global === undefined || perProject === undefined) return undefined
  return { global, perProject,
    ...(perProjectHeavy !== undefined && { perProjectHeavy }),
    ...(perProjectFast !== undefined && { perProjectFast }) }
}

function parseExpressLimits(value: unknown): ExpressLimits | undefined {
  const raw = fields(value)
  const global = slotCount(raw.global ?? raw.maxGlobal)
  const perProject = slotCount(raw.perProject ?? raw.maxPerProject)
  const activeGlobal = slotCount(raw.activeGlobal ?? raw.active)
  if (global === undefined || perProject === undefined || activeGlobal === undefined) return undefined
  const activeByProject = Object.fromEntries(Object.entries(fields(raw.activeByProject))
    .filter((entry): entry is [string, number] => (slotCount(entry[1]) ?? 0) > 0))
  return { global, perProject, activeGlobal, activeByProject }
}

function parseExpressConflict(value: unknown, token: string): ExpressSlotBusy | undefined {
  const raw = fields(value)
  const error = fields(raw.error)
  if (![raw.code, raw.error, error.code].includes('express_slot_busy')) return undefined
  const tasks = raw.activeExpressTasks ?? error.activeExpressTasks ?? fields(raw.details ?? error.details).activeExpressTasks
  const activeExpressTasks: ExpressSlotBusy['activeExpressTasks'] = []
  for (const task of Array.isArray(tasks) ? tasks.slice(0, 32) : []) {
    const row = fields(task)
    const id = row.taskId ?? row.id
    if (typeof id !== 'string' || !id || id.includes(token)) continue
    const title = typeof row.title === 'string' ? row.title.replaceAll(token, '[已隐藏]').slice(0, 240) : ''
    activeExpressTasks.push({ taskId: id.slice(0, 200), ...(title && { title }) })
  }
  return { code: 'express_slot_busy', activeExpressTasks }
}

const TRUST_MODES = new Set<KernelTrustMode>(['trusted-fast', 'balanced', 'strict-unattended'])

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function numberList(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((item): item is number => typeof item === 'number' && Number.isFinite(item)) : []
}

function parsePolicy(value: unknown): KernelPolicy {
  const raw = fields(value)
  const trustMode = raw.trustMode
  const defaultProjectConcurrency = raw.defaultProjectConcurrency
  if (typeof trustMode !== 'string' || !TRUST_MODES.has(trustMode as KernelTrustMode) ||
    typeof defaultProjectConcurrency !== 'number' || !Number.isFinite(defaultProjectConcurrency)) {
    throw new Error('内核返回的策略格式异常')
  }
  const targets = fields(raw.targets)
  const preview = fields(targets.preview)
  const production = fields(targets.production)
  const rawProjectRisk = fields(raw.projectRiskPaths)
  const projectRiskPaths: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(rawProjectRisk)) {
    projectRiskPaths[k] = stringList(v)
  }
  return {
    version: typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 1,
    trustMode: trustMode as KernelTrustMode,
    defaultProjectConcurrency: Math.floor(defaultProjectConcurrency),
    targets: {
      preview: {
        allowDeploy: preview.allowDeploy === true,
        allowedHosts: stringList(preview.allowedHosts),
        protectedPorts: numberList(preview.protectedPorts),
        protectedServices: stringList(preview.protectedServices)
      },
      production: {
        allowDeploy: production.allowDeploy === true,
        requireHumanApproval: production.requireHumanApproval !== false
      }
    },
    hardDeny: stringList(raw.hardDeny),
    riskPaths: stringList(raw.riskPaths),
    projectRiskPaths,
    sessionGrants: Array.isArray(raw.sessionGrants) ? raw.sessionGrants : []
  }
}

function nullableStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function parseOutboxSummary(value: unknown): KernelOutboxSummary | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  return {
    enabled: raw.enabled === true,
    pendingCount: nonNegInt(raw.pendingCount),
    sendingCount: nonNegInt(raw.sendingCount),
    deadCount: nonNegInt(raw.deadCount),
    oldestPendingAgeMs: nonNegInt(raw.oldestPendingAgeMs),
    lastError: nullableStr(raw.lastError),
    lastErrorCode: nullableStr(raw.lastErrorCode),
    lastSuccessAt: nullableStr(raw.lastSuccessAt)
  }
}

const OUTBOX_STATUSES = new Set<KernelOutboxStatus>(['pending', 'sending', 'sent', 'superseded', 'dead'])

function parseOutboxItem(row: unknown): KernelOutboxItem | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null
  const raw = row as Record<string, unknown>
  const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : 0
  if (!id) return null
  const statusRaw = typeof raw.status === 'string' ? raw.status : ''
  const status: KernelOutboxStatus = OUTBOX_STATUSES.has(statusRaw as KernelOutboxStatus)
    ? (statusRaw as KernelOutboxStatus)
    : 'pending'
  return {
    id,
    eventId: strVal(raw.eventId),
    entityKey: strVal(raw.entityKey),
    eventType: strVal(raw.eventType),
    target: strVal(raw.target),
    channel: strVal(raw.channel),
    status,
    attempts: nonNegInt(raw.attempts),
    maxAttempts: Math.max(1, nonNegInt(raw.maxAttempts) || 1),
    nextAttemptAt: strVal(raw.nextAttemptAt),
    lastError: nullableStr(raw.lastError),
    lastErrorCode: nullableStr(raw.lastErrorCode),
    createdAt: strVal(raw.createdAt),
    taskId: nullableStr(raw.taskId),
    projectId: nullableStr(raw.projectId),
    decisionId: nullableStr(raw.decisionId),
    title: nullableStr(raw.title)
  }
}

function parseOutboxReplay(value: unknown): KernelOutboxReplayResult {
  const raw = fields(value)
  return {
    ok: raw.ok !== false,
    replayed: nonNegInt(raw.replayed),
    ids: numberList(raw.ids).filter(id => Number.isSafeInteger(id) && id > 0)
  }
}

function parseSchedulerLimits(value: unknown): KernelSchedulerLimits | undefined {
  const raw = fields(value)
  const activeCoding = raw.activeCoding
  const maxGlobalCoding = raw.maxGlobalCoding
  const pendingReviewCount = raw.pendingReviewCount
  const maxPendingReview = raw.maxPendingReview
  if (
    typeof activeCoding !== 'number' || !Number.isFinite(activeCoding) ||
    typeof maxGlobalCoding !== 'number' || !Number.isFinite(maxGlobalCoding) ||
    typeof pendingReviewCount !== 'number' || !Number.isFinite(pendingReviewCount) ||
    typeof maxPendingReview !== 'number' || !Number.isFinite(maxPendingReview)
  ) return undefined
  return {
    activeCoding: Math.max(0, Math.floor(activeCoding)),
    maxGlobalCoding: Math.max(0, Math.floor(maxGlobalCoding)),
    pendingReviewCount: Math.max(0, Math.floor(pendingReviewCount)),
    maxPendingReview: Math.max(0, Math.floor(maxPendingReview)),
    backpressurePaused: typeof raw.backpressurePaused === 'boolean'
      ? raw.backpressurePaused
      : pendingReviewCount >= maxPendingReview
  }
}

function parseSignal(row: unknown): KernelTaskSignal {
  const raw = record<Record<string, unknown>>(row, ['id', 'taskId', 'kind', 'status'], ['createdAt'])
  return {
    id: raw.id as string,
    taskId: raw.taskId as string,
    kind: raw.kind as string,
    payload: raw.payload ?? null,
    status: raw.status as string,
    createdAt: raw.createdAt as number,
    deliveredAt: typeof raw.deliveredAt === 'number' && Number.isFinite(raw.deliveredAt) ? raw.deliveredAt : null,
    result: raw.result ?? null
  }
}

function parseCollision(row: unknown): KernelCollision | null {
  const raw = fields(row)
  const file = typeof raw.file === 'string' ? raw.file
    : typeof raw.filePath === 'string' ? raw.filePath
    : typeof raw.path === 'string' ? raw.path : ''
  if (!file) return null
  const projectId = typeof raw.projectId === 'string' ? raw.projectId : ''
  const rawTasks = Array.isArray(raw.taskIds) ? raw.taskIds : Array.isArray(raw.tasks) ? raw.tasks : []
  const taskIds: string[] = []
  const taskTitles: string[] = []
  for (const item of rawTasks) {
    if (typeof item === 'string' && item) {
      taskIds.push(item)
    } else if (item && typeof item === 'object') {
      const obj = fields(item)
      const id = typeof obj.taskId === 'string' ? obj.taskId : typeof obj.id === 'string' ? obj.id : ''
      if (id) taskIds.push(id)
      if (typeof obj.title === 'string' && obj.title) taskTitles.push(obj.title)
    }
  }
  const explicitTitles = stringList(raw.taskTitles)
  const titles = explicitTitles.length ? explicitTitles : taskTitles
  const detectedAt = typeof raw.detectedAt === 'number' && Number.isFinite(raw.detectedAt) ? raw.detectedAt : undefined
  return {
    projectId,
    file,
    taskIds,
    ...(titles.length ? { taskTitles: titles } : {}),
    ...(detectedAt !== undefined ? { detectedAt } : {})
  }
}

function parseProjectRule(row: unknown, fallbackProjectId: string, index: number): KernelProjectRule | null {
  if (typeof row === 'string') {
    const trimmed = row.trim()
    return trimmed ? { id: `rule-${index}`, projectId: fallbackProjectId, rule: trimmed, createdAt: 0 } : null
  }
  const outer = fields(row)
  const raw = outer.rule && typeof outer.rule === 'object' && !Array.isArray(outer.rule) ? fields(outer.rule) : outer
  const ruleText = typeof raw.ruleText === 'string' ? raw.ruleText
    : typeof raw.rule_text === 'string' ? raw.rule_text
    : typeof raw.rule === 'string' ? raw.rule
    : typeof raw.text === 'string' ? raw.text
    : typeof raw.content === 'string' ? raw.content
    : typeof raw.summary === 'string' ? raw.summary : ''
  const trimmed = ruleText.trim()
  if (!trimmed) return null
  const taskId = typeof raw.sourceTaskId === 'string' && raw.sourceTaskId ? raw.sourceTaskId
    : typeof raw.source_task_id === 'string' && raw.source_task_id ? raw.source_task_id
    : typeof raw.taskId === 'string' && raw.taskId ? raw.taskId : ''
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `rule-${index}`,
    projectId: typeof raw.projectId === 'string' && raw.projectId ? raw.projectId : fallbackProjectId,
    rule: trimmed,
    ...(typeof raw.source === 'string' && raw.source ? { source: raw.source } : {}),
    ...(taskId ? { taskId } : {}),
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0
  }
}

function parseArtifact(row: unknown): KernelTaskArtifact {
  const raw = record<Record<string, unknown>>(row, ['id', 'taskId', 'kind', 'summary', 'uri'], ['createdAt'])
  return {
    id: raw.id as string,
    taskId: raw.taskId as string,
    kind: raw.kind as string,
    summary: raw.summary as string,
    uri: raw.uri as string,
    sizeBytes: typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes) ? raw.sizeBytes : 0,
    createdAt: raw.createdAt as number
  }
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function optNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function strVal(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function parseUsageAnomaly(row: unknown): KernelUsageAnomaly | null {
  if (typeof row === 'string') {
    const text = row.trim()
    return text ? { message: text } : null
  }
  const raw = fields(row)
  const message = strVal(raw.message) || strVal(raw.detail) || strVal(raw.label) || strVal(raw.reason) || strVal(raw.code)
  if (!message) return null
  return {
    ...(strVal(raw.code) ? { code: strVal(raw.code) } : {}),
    ...(strVal(raw.level) ? { level: strVal(raw.level) } : {}),
    ...(strVal(raw.stepId) || strVal(raw.step_id) ? { stepId: strVal(raw.stepId) || strVal(raw.step_id) } : {}),
    message
  }
}

function parseTaskUsageStep(row: unknown, idx: number): KernelTaskUsageStep {
  const raw = fields(row)
  const tokens = fields(raw.tokens)
  const inputTokens = Math.max(0, num(raw.inputTokens ?? raw.input_tokens ?? tokens.input ?? tokens.inputTokens))
  const cacheReadTokens = Math.max(0, num(raw.cacheReadTokens ?? raw.cache_read_tokens ?? raw.cachedTokens ?? tokens.cacheRead ?? tokens.cached))
  const uncachedInputTokens = Math.max(
    0,
    optNum(raw.uncachedInputTokens ?? raw.uncached_input_tokens ?? tokens.uncached ?? tokens.uncachedInput) ??
      Math.max(0, inputTokens - cacheReadTokens)
  )
  const outputTokens = Math.max(0, num(raw.outputTokens ?? raw.output_tokens ?? tokens.output ?? tokens.outputTokens))
  const totalTokens = Math.max(
    0,
    optNum(raw.totalTokens ?? raw.total_tokens ?? tokens.total) ?? (inputTokens + outputTokens)
  )
  const cacheHitRate = optNum(raw.cacheHitRate ?? raw.cache_hit_rate) ??
    (inputTokens > 0 ? cacheReadTokens / inputTokens : 0)
  const rawAnomalies = Array.isArray(raw.anomalies)
    ? raw.anomalies.map(item => typeof item === 'string' ? item : strVal(fields(item).message) || strVal(fields(item).code)).filter(Boolean)
    : undefined
  const id = strVal(raw.id) || strVal(raw.stepId) || strVal(raw.step_id) || undefined
  const stage = strVal(raw.stage) || strVal(raw.phase) || 'unknown'
  const stageLabel = strVal(raw.stageLabel) || strVal(raw.stage_label) || undefined
  const role = strVal(raw.role) || undefined
  const model = strVal(raw.model) || undefined
  const provider = strVal(raw.provider) || undefined
  const effort = strVal(raw.effort) || undefined
  const status = strVal(raw.status) || strVal(raw.outcome) || undefined
  const source = strVal(raw.source) || strVal(raw.usageSource) || strVal(raw.usage_source) || 'unknown'
  return {
    ...(id ? { id } : {}),
    seq: optNum(raw.seq ?? raw.index) ?? (idx + 1),
    stage,
    ...(stageLabel ? { stageLabel } : {}),
    ...(optNum(raw.round ?? raw.attempt) !== undefined ? { round: optNum(raw.round ?? raw.attempt) } : {}),
    ...(optNum(raw.totalRounds ?? raw.total_rounds) !== undefined ? { totalRounds: optNum(raw.totalRounds ?? raw.total_rounds) } : {}),
    ...(role ? { role } : {}),
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    ...(effort ? { effort } : {}),
    ...(status ? { status } : {}),
    ...(optNum(raw.durationMs ?? raw.duration_ms) !== undefined ? { durationMs: Math.max(0, num(raw.durationMs ?? raw.duration_ms)) } : {}),
    ...(optNum(raw.toolCalls ?? raw.tool_calls) !== undefined ? { toolCalls: Math.max(0, num(raw.toolCalls ?? raw.tool_calls)) } : {}),
    ...(optNum(raw.commandCalls ?? raw.command_calls ?? raw.commands) !== undefined ? { commandCalls: Math.max(0, num(raw.commandCalls ?? raw.command_calls ?? raw.commands)) } : {}),
    inputTokens,
    cacheReadTokens,
    uncachedInputTokens,
    outputTokens,
    totalTokens,
    cacheHitRate,
    ...(optNum(raw.tokenShare ?? raw.token_share) !== undefined ? { tokenShare: optNum(raw.tokenShare ?? raw.token_share) } : {}),
    source,
    ...(optNum(raw.startedAt ?? raw.started_at) !== undefined ? { startedAt: optNum(raw.startedAt ?? raw.started_at) } : {}),
    ...(optNum(raw.endedAt ?? raw.ended_at) !== undefined ? { endedAt: optNum(raw.endedAt ?? raw.ended_at) } : {}),
    ...(rawAnomalies?.length ? { anomalies: rawAnomalies } : {})
  }
}

function parseTaskUsage(value: unknown, fallbackTaskId: string): KernelTaskUsage {
  const raw = fields(value)
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : Array.isArray(raw.items) ? raw.items : []
  const steps = rawSteps.map(parseTaskUsageStep)
  const t = fields(raw.totals ?? raw.summary)
  const sumInput = steps.reduce((acc, s) => acc + s.inputTokens, 0)
  const sumCache = steps.reduce((acc, s) => acc + s.cacheReadTokens, 0)
  const sumUncached = steps.reduce((acc, s) => acc + s.uncachedInputTokens, 0)
  const sumOutput = steps.reduce((acc, s) => acc + s.outputTokens, 0)
  const sumTotal = steps.reduce((acc, s) => acc + s.totalTokens, 0)
  const inputTokens = Math.max(0, optNum(t.inputTokens ?? t.input_tokens) ?? sumInput)
  const cacheReadTokens = Math.max(0, optNum(t.cacheReadTokens ?? t.cache_read_tokens ?? t.cachedTokens) ?? sumCache)
  const uncachedInputTokens = Math.max(0, optNum(t.uncachedInputTokens ?? t.uncached_input_tokens) ?? sumUncached)
  const outputTokens = Math.max(0, optNum(t.outputTokens ?? t.output_tokens) ?? sumOutput)
  const totalTokens = Math.max(0, optNum(t.totalTokens ?? t.total_tokens) ?? sumTotal)
  const anomaliesRaw = Array.isArray(raw.anomalies) ? raw.anomalies : []
  return {
    taskId: strVal(raw.taskId ?? raw.task_id) || fallbackTaskId,
    steps,
    totals: {
      steps: Math.max(0, optNum(t.steps ?? t.stepCount ?? t.runs) ?? steps.length),
      reworkCount: Math.max(0, optNum(t.reworkCount ?? t.rework_count ?? t.reworks) ?? steps.filter(s => s.stage === 'rework').length),
      durationMs: Math.max(0, optNum(t.durationMs ?? t.duration_ms) ?? steps.reduce((acc, s) => acc + (s.durationMs ?? 0), 0)),
      toolCalls: Math.max(0, optNum(t.toolCalls ?? t.tool_calls) ?? steps.reduce((acc, s) => acc + (s.toolCalls ?? 0), 0)),
      commandCalls: Math.max(0, optNum(t.commandCalls ?? t.command_calls) ?? steps.reduce((acc, s) => acc + (s.commandCalls ?? 0), 0)),
      inputTokens,
      cacheReadTokens,
      uncachedInputTokens,
      outputTokens,
      totalTokens,
      cacheHitRate: optNum(t.cacheHitRate ?? t.cache_hit_rate) ?? (inputTokens > 0 ? cacheReadTokens / inputTokens : 0)
    },
    anomalies: anomaliesRaw.map(parseUsageAnomaly).filter((a): a is KernelUsageAnomaly => a !== null)
  }
}

function parseBreakdownRow(row: unknown): KernelUsageBreakdownRow {
  const raw = fields(row)
  const inputTokens = Math.max(0, num(raw.inputTokens ?? raw.input_tokens))
  const cacheReadTokens = Math.max(0, num(raw.cacheReadTokens ?? raw.cache_read_tokens ?? raw.cachedTokens))
  const uncachedInputTokens = optNum(raw.uncachedInputTokens ?? raw.uncached_input_tokens)
  const outputTokens = Math.max(0, num(raw.outputTokens ?? raw.output_tokens))
  const totalTokens = Math.max(0, optNum(raw.totalTokens ?? raw.total_tokens) ?? (inputTokens + outputTokens))
  const runs = Math.max(0, optNum(raw.runs ?? raw.count ?? raw.steps) ?? 0)
  const totalDurationMs = optNum(raw.totalDurationMs ?? raw.total_duration_ms)
  const avgDurationMs = Math.max(
    0,
    optNum(raw.avgDurationMs ?? raw.avg_duration_ms) ?? (runs > 0 && totalDurationMs !== undefined ? totalDurationMs / runs : 0)
  )
  return {
    key: strVal(raw.key ?? raw.stage ?? raw.role ?? raw.model ?? raw.projectId ?? raw.id) || 'unknown',
    ...(strVal(raw.label ?? raw.name) ? { label: strVal(raw.label ?? raw.name) } : {}),
    runs,
    failures: Math.max(0, optNum(raw.failures ?? raw.failed ?? raw.failureCount) ?? 0),
    ...(optNum(raw.rejects ?? raw.rejected ?? raw.rejectCount) !== undefined ? { rejects: Math.max(0, num(raw.rejects ?? raw.rejected ?? raw.rejectCount)) } : {}),
    avgDurationMs,
    ...(totalDurationMs !== undefined ? { totalDurationMs: Math.max(0, totalDurationMs) } : {}),
    inputTokens,
    cacheReadTokens,
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens: Math.max(0, uncachedInputTokens) } : {}),
    outputTokens,
    totalTokens,
    cacheHitRate: optNum(raw.cacheHitRate ?? raw.cache_hit_rate) ?? (inputTokens > 0 ? cacheReadTokens / inputTokens : 0),
    ...(optNum(raw.tokenShare ?? raw.token_share) !== undefined ? { tokenShare: optNum(raw.tokenShare ?? raw.token_share) } : {})
  }
}

function parseTopTaskRow(row: unknown): KernelUsageTopTaskRow {
  const raw = fields(row)
  return {
    taskId: strVal(raw.taskId ?? raw.task_id ?? raw.id),
    ...(strVal(raw.title ?? raw.taskTitle) ? { title: strVal(raw.title ?? raw.taskTitle) } : {}),
    ...(strVal(raw.projectId ?? raw.project_id) ? { projectId: strVal(raw.projectId ?? raw.project_id) } : {}),
    ...(strVal(raw.projectName ?? raw.project_name) ? { projectName: strVal(raw.projectName ?? raw.project_name) } : {}),
    runs: Math.max(0, optNum(raw.runs ?? raw.steps ?? raw.count) ?? 0),
    ...(optNum(raw.reworkCount ?? raw.rework_count) !== undefined ? { reworkCount: Math.max(0, num(raw.reworkCount ?? raw.rework_count)) } : {}),
    totalTokens: Math.max(0, num(raw.totalTokens ?? raw.total_tokens)),
    ...(optNum(raw.cacheHitRate ?? raw.cache_hit_rate) !== undefined ? { cacheHitRate: optNum(raw.cacheHitRate ?? raw.cache_hit_rate) } : {}),
    ...(optNum(raw.tokenShare ?? raw.token_share) !== undefined ? { tokenShare: optNum(raw.tokenShare ?? raw.token_share) } : {})
  }
}

function parseUsageAnalytics(value: unknown): KernelUsageAnalytics {
  const raw = fields(value)
  const s = fields(raw.summary ?? raw.totals)
  const inputTokens = Math.max(0, num(s.inputTokens ?? s.input_tokens))
  const cacheReadTokens = Math.max(0, num(s.cacheReadTokens ?? s.cache_read_tokens ?? s.cachedTokens))
  const uncachedInputTokens = Math.max(0, optNum(s.uncachedInputTokens ?? s.uncached_input_tokens) ?? Math.max(0, inputTokens - cacheReadTokens))
  const outputTokens = Math.max(0, num(s.outputTokens ?? s.output_tokens))
  const totalTokens = Math.max(0, optNum(s.totalTokens ?? s.total_tokens) ?? (inputTokens + outputTokens))
  const arrayOrEmpty = (v: unknown) => Array.isArray(v) ? v : []
  return {
    summary: {
      runs: Math.max(0, optNum(s.runs ?? s.steps ?? s.count) ?? 0),
      ...(optNum(s.tasks ?? s.taskCount) !== undefined ? { tasks: Math.max(0, num(s.tasks ?? s.taskCount)) } : {}),
      failures: Math.max(0, optNum(s.failures ?? s.failed ?? s.failureCount) ?? 0),
      ...(optNum(s.reworkCount ?? s.rework_count) !== undefined ? { reworkCount: Math.max(0, num(s.reworkCount ?? s.rework_count)) } : {}),
      inputTokens,
      cacheReadTokens,
      uncachedInputTokens,
      outputTokens,
      totalTokens,
      cacheHitRate: optNum(s.cacheHitRate ?? s.cache_hit_rate) ?? (inputTokens > 0 ? cacheReadTokens / inputTokens : 0)
    },
    byStage: arrayOrEmpty(raw.byStage ?? raw.by_stage).map(parseBreakdownRow),
    byRole: arrayOrEmpty(raw.byRole ?? raw.by_role).map(parseBreakdownRow),
    byModel: arrayOrEmpty(raw.byModel ?? raw.by_model).map(parseBreakdownRow),
    byProject: arrayOrEmpty(raw.byProject ?? raw.by_project).map(parseBreakdownRow),
    topTasks: arrayOrEmpty(raw.topTasks ?? raw.top_tasks).map(parseTopTaskRow).filter(r => r.taskId),
    anomalies: arrayOrEmpty(raw.anomalies).map(parseUsageAnomaly).filter((a): a is KernelUsageAnomaly => a !== null)
  }
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT'
  body?: object
  timeoutMs?: number
}

const DECISION_LIMIT = 1000

export class KernelClient {
  private statusUnavailable = false
  private constructor(
    readonly url: string,
    private readonly request: (path: string, body?: object, opts?: RequestOptions) => Promise<unknown>,
    private readonly requestText: (path: string, opts?: RequestOptions) => Promise<string>,
    private readonly eventWsUrl = ''
  ) {}

  static async fromFile(configPath = DEFAULT_KERNEL_CONFIG, fetcher: typeof fetch = fetch): Promise<KernelClient> {
    let raw: string
    try {
      const filename = /^~[/\\]/.test(configPath) ? join(homedir(), configPath.slice(2)) : configPath
      raw = await readFile(filename, 'utf8')
    } catch {
      throw new Error('暂未读取到内核客户端配置')
    }

    let origin: string, token: string
    try {
      const config = fields(JSON.parse(raw.replace(/^\uFEFF/, '')))
      if (typeof config.url !== 'string' || typeof config.token !== 'string' || !/^[!-~]+$/.test(config.token) || config.token.includes(','))
        throw new Error()
      const address = new URL(config.url)
      if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password ||
        address.pathname !== '/' || address.search || address.hash) throw new Error()
      origin = address.origin
      token = config.token
    } catch {
      throw new Error('内核客户端配置格式无效')
    }

    const rawFetch = async (path: string, body?: object, opts?: RequestOptions): Promise<Response> => {
      const payload = opts?.body !== undefined ? opts.body : body
      const method = opts?.method ?? (payload !== undefined ? 'POST' : 'GET')
      const timeoutMs = opts?.timeoutMs ?? 2500
      let response: Response
      try {
        response = await fetcher(origin + path, {
          method,
          headers: { Authorization: 'Bearer ' + token, ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}) },
          body: payload !== undefined ? JSON.stringify(payload) : undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs)
        })
      } catch {
        throw new Error('暂时连不上编排内核')
      }
      if (!response.ok) {
        if (response.status === 409 && path.endsWith('/reprioritize') && body && 'lane' in body && body.lane === 'express') {
          const conflict = parseExpressConflict(await response.json().catch(() => null), token)
          throw new KernelHttpError(response.status, conflict)
        }
        await response.body?.cancel().catch(() => {})
        throw new KernelHttpError(response.status)
      }
      return response
    }

    const wsOrigin = origin.replace(/^http/i, 'ws')
    const eventWsUrl = `${wsOrigin}/ws?token=${encodeURIComponent(token)}`
    return new KernelClient(
      origin.toLowerCase().includes(token.toLowerCase()) ? '' : origin,
      async (path, body, opts) => {
        const response = await rawFetch(path, body, opts)
        if (response.status === 204) return null
        try { return await response.json() }
        catch { throw new Error('内核返回的数据格式异常') }
      },
      async (path, opts) => {
        const response = await rawFetch(path, undefined, opts)
        try { return await response.text() }
        catch { throw new Error('内核返回的导出文本异常') }
      },
      eventWsUrl
    )
  }

  wsUrl() {
    return this.eventWsUrl
  }

  async health() {
    let raw: Record<string, unknown>
    try {
      raw = fields(await this.request('/health'))
    } catch (error) {
      if (error instanceof KernelHttpError && error.status === 404) {
        raw = fields(await this.request('/api/health'))
      } else {
        throw error
      }
    }
    const result = record<KernelHealth>(raw, ['status', 'now'], ['activeTasks', 'pendingDecisions'])
    if (result.status !== 'ok') throw new Error('编排内核暂未就绪')
    const schedulerLimits = parseSchedulerLimits(raw.schedulerLimits)
    const verifyLimits = parseVerifyLimits(raw.verifyLimits)
    const expressLimits = parseExpressLimits(raw.expressLimits)
    const outbox = parseOutboxSummary(raw.outbox)
    return {
      status: result.status,
      now: result.now,
      activeTasks: result.activeTasks,
      pendingDecisions: result.pendingDecisions,
      ...(schedulerLimits && { schedulerLimits }),
      ...(verifyLimits && { verifyLimits }),
      ...(expressLimits && { expressLimits }),
      ...(outbox && { outbox })
    }
  }

  async listOutbox(params: { status?: string; limit?: number } = {}): Promise<KernelOutboxResponse | null> {
    const status = params.status?.trim() || 'pending,sending,dead'
    const limit = Math.max(1, Math.min(20, Math.floor(params.limit ?? 5)))
    const query = new URLSearchParams({ status, limit: String(limit) })
    try {
      const raw = fields(await this.request('/api/outbox?' + query.toString()))
      const summary = parseOutboxSummary(raw.summary)
      const rawItems = Array.isArray(raw.items) ? raw.items : []
      const items = rawItems.map(parseOutboxItem).filter((item): item is KernelOutboxItem => item !== null)
      return { ...(summary ? { summary } : {}), items }
    } catch (error) {
      if (error instanceof KernelHttpError && error.status === 404) return null
      throw error
    }
  }

  async replayDeadOutbox(): Promise<KernelOutboxReplayResult> {
    return parseOutboxReplay(await this.request('/api/outbox/replay-dead', {}))
  }

  async replayOutboxItem(id: number): Promise<KernelOutboxReplayResult> {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('无效的通知编号')
    return parseOutboxReplay(await this.request('/api/outbox/' + encodeURIComponent(String(id)) + '/replay', {}))
  }

  async readSchedulerLimits(): Promise<KernelSchedulerLimits | undefined> {
    if (this.statusUnavailable) return undefined
    try {
      const raw = fields(await this.request('/api/status'))
      return parseSchedulerLimits(raw.schedulerLimits ?? raw)
    } catch (error) {
      if (error instanceof KernelHttpError && error.status === 404) this.statusUnavailable = true
      return undefined
    }
  }

  async triggerAutopilot(): Promise<boolean> {
    try {
      await this.request('/api/autopilot/trigger', {})
      return true
    } catch (error) {
      if (error instanceof KernelHttpError && error.status === 404) return false
      throw error
    }
  }

  async listProjects() {
    return list(await this.request('/api/projects'), 'projects', row =>
      record<KernelProject>(row, ['id', 'name', 'repoPath', 'status'], ['createdAt', 'updatedAt']))
  }

  async listTasks() {
    return list(await this.request('/api/tasks'), 'tasks', parseTask)
  }

  async pollEvents(afterSeq: number, limit = 1000) {
    const query = new URLSearchParams({ afterSeq: String(afterSeq), limit: String(limit) })
    let previous = afterSeq
    return list(await this.request('/api/events?' + query), 'events', row => {
      const event = record<KernelEvent>(row, ['eventId', 'eventType', 'entityId'], ['seq', 'ts'])
      if (!Number.isSafeInteger(event.seq) || event.seq <= previous || !event.eventId)
        throw new Error('内核事件游标异常')
      previous = event.seq
      return event
    })
  }

  async listDecisions(projectId?: string) {
    const query = new URLSearchParams({ limit: String(DECISION_LIMIT) })
    if (projectId !== undefined) query.set('projectId', projectId)
    return list(await this.request('/api/decisions?' + query), 'decisions', row =>
      record<KernelDecision>(row, ['id', 'projectId', 'kind', 'title', 'contextMd', 'question', 'status'], ['createdAt']))
  }

  async readLedger() {
    const [health, projects, tasks, decisions] = await Promise.all([
      this.health(), this.listProjects(), this.listTasks(), this.listDecisions()
    ])
    // The API caps each result at 1,000 open decisions. Try each project when the global list fills.
    let openDecisions = decisions
    if (decisions.length === DECISION_LIMIT && health.pendingDecisions > decisions.length) {
      openDecisions = []
      for (let start = 0; start < projects.length; start += 4) {
        const batch = await Promise.all(projects.slice(start, start + 4).map(project => this.listDecisions(project.id)))
        openDecisions.push(...batch.flat())
      }
    }
    return { health, ledger: { projects, tasks, decisions: openDecisions },
      truncated: openDecisions.length < health.pendingDecisions && openDecisions.length >= DECISION_LIMIT }
  }

  async answerDecision(id: string, answer: string) {
    await this.request('/api/decisions/' + encodeURIComponent(id) + '/answer', { answer })
  }

  async addTask(task: TaskInput) {
    return parseTask(await this.request('/api/tasks', task))
  }

  async submitRequest(input: KernelRequestInput) {
    const raw = fields(await this.request('/api/requests', {
      projectId: input.projectId,
      prompt: input.prompt,
      mode: input.mode ?? 'auto'
    }))
    const taskIds = Array.isArray(raw.taskIds) ? raw.taskIds.filter((v): v is string => typeof v === 'string')
      : Array.isArray(raw.tasks) ? raw.tasks.map(t => fields(t).id).filter((v): v is string => typeof v === 'string')
      : []
    const requestId = typeof raw.id === 'string' ? raw.id : typeof raw.requestId === 'string' ? raw.requestId : ''
    return { requestId, taskIds }
  }

  async setConcurrency(projectId: string, maxConcurrency: number) {
    const value = Math.floor(maxConcurrency)
    if (!Number.isSafeInteger(value) || value < 1 || value > 8) {
      throw new Error('并发数必须为 1 到 8 之间的整数')
    }
    return record<KernelConcurrencyResult>(
      await this.request('/api/projects/' + encodeURIComponent(projectId) + '/concurrency', { maxConcurrency: value }),
      ['projectId'],
      ['previousMaxConcurrency', 'maxConcurrency']
    )
  }

  async setPaused(id: string, paused: boolean) {
    await this.request('/api/tasks/' + encodeURIComponent(id) + (paused ? '/pause' : '/resume'), {})
  }

  async getPolicy(): Promise<KernelPolicy> {
    return parsePolicy(await this.request('/api/policy'))
  }

  async updatePolicy(patch: KernelPolicyPatch): Promise<KernelPolicy> {
    return parsePolicy(await this.request('/api/policy', undefined, { method: 'PUT', body: patch }))
  }

  async listTaskSignals(taskId: string): Promise<KernelTaskSignal[]> {
    return list(await this.request('/api/tasks/' + encodeURIComponent(taskId) + '/signals'), 'signals', parseSignal)
  }

  async cancelTask(id: string, reason?: string): Promise<KernelCancelResult> {
    const trimmed = typeof reason === 'string' ? reason.trim() : ''
    const body = trimmed ? { reason: trimmed } : {}
    const raw = fields(await this.request('/api/tasks/' + encodeURIComponent(id) + '/cancel', body, { timeoutMs: 12000 }))
    return {
      id: typeof raw.id === 'string' ? raw.id : id,
      status: 'cancelled',
      terminatedPids: numberList(raw.terminatedPids),
      lockReleased: raw.lockReleased !== false,
      indexLockCleaned: raw.indexLockCleaned !== false,
      worktreePreserved: raw.worktreePreserved !== false,
      elapsedMs: typeof raw.elapsedMs === 'number' && Number.isFinite(raw.elapsedMs) ? Math.max(0, raw.elapsedMs) : 0
    }
  }

  async steerTask(taskId: string, payload: KernelSteerPayload): Promise<KernelSteerResult> {
    const message = payload.message.trim()
    if (!message) throw new Error('请先填写纠偏内容')
    const body: Record<string, unknown> = { message }
    if (payload.mode) body.mode = payload.mode
    if (payload.interruptVerify !== undefined) body.interruptVerify = payload.interruptVerify
    const raw = fields(await this.request('/api/tasks/' + encodeURIComponent(taskId) + '/steer', body, { timeoutMs: 10000 }))
    return {
      signalId: typeof raw.signalId === 'string' ? raw.signalId : typeof raw.id === 'string' ? raw.id : undefined,
      taskId: typeof raw.taskId === 'string' ? raw.taskId : taskId,
      mode: typeof raw.mode === 'string' ? raw.mode : payload.mode,
      interruptVerify: typeof raw.interruptVerify === 'boolean' ? raw.interruptVerify : payload.interruptVerify,
      status: typeof raw.status === 'string' ? raw.status : undefined,
      result: raw.result
    }
  }

  async reprioritizeTask(taskId: string, payload: KernelReprioritizePayload): Promise<KernelReprioritizeResult> {
    const body: Record<string, unknown> = {}
    if (payload.priority !== undefined) body.priority = payload.priority
    if (payload.pinToTop !== undefined) body.pinToTop = payload.pinToTop
    if (payload.lane !== undefined) body.lane = payload.lane
    if (payload.demoteActiveExpress !== undefined) body.demoteActiveExpress = payload.demoteActiveExpress
    const raw = record<KernelReprioritizeResult>(
      await this.request('/api/tasks/' + encodeURIComponent(taskId) + '/reprioritize', body),
      ['taskId'],
      ['position', 'priority', 'queueOrder']
    )
    return raw
  }

  async deferTask(id: string) {
    return record<{ queueOrder: number; deferCount: number }>(
      await this.request('/api/tasks/' + encodeURIComponent(id) + '/defer', {}), [], ['queueOrder', 'deferCount'])
  }

  async fanoutWorkflow(input: KernelFanoutInput): Promise<KernelFanoutResult> {
    const raw = fields(await this.request('/api/workflows/fanout', input, { timeoutMs: 8000 }))
    return {
      batchId: typeof raw.batchId === 'string' ? raw.batchId : '',
      projectId: typeof raw.projectId === 'string' ? raw.projectId : (input.projectId || 'adhoc'),
      taskIds: stringList(raw.taskIds),
      joinTaskId: typeof raw.joinTaskId === 'string' ? raw.joinTaskId : null,
      edges: Array.isArray(raw.edges) ? raw.edges : []
    }
  }

  async listCollisions(projectId?: string): Promise<KernelCollision[]> {
    const query = projectId ? '?' + new URLSearchParams({ projectId }) : ''
    const raw = await this.request('/api/collisions' + query)
    const entries = Array.isArray(raw) ? raw
      : Array.isArray(fields(raw).collisions) ? fields(raw).collisions as unknown[]
      : Array.isArray(fields(raw).items) ? fields(raw).items as unknown[]
      : []
    return entries.map(parseCollision).filter((c): c is KernelCollision => c !== null)
  }

  async listProjectRules(projectId: string): Promise<KernelProjectRule[]> {
    const raw = await this.request('/api/projects/' + encodeURIComponent(projectId) + '/rules')
    const entries = Array.isArray(raw) ? raw
      : Array.isArray(fields(raw).rules) ? fields(raw).rules as unknown[]
      : []
    return entries.map((row, idx) => parseProjectRule(row, projectId, idx)).filter((r): r is KernelProjectRule => r !== null)
  }

  async addProjectRule(projectId: string, input: { rule: string; taskId?: string; source?: string }): Promise<KernelProjectRule> {
    const rule = input.rule.trim()
    if (!rule) throw new Error('规则内容不能为空')
    const body: Record<string, unknown> = { rule }
    if (input.taskId) body.sourceTaskId = input.taskId
    if (input.source) body.source = input.source
    const raw = await this.request('/api/projects/' + encodeURIComponent(projectId) + '/rules', body)
    return parseProjectRule(raw, projectId, 0) ?? {
      id: 'rule-saved',
      projectId,
      rule,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.source ? { source: input.source } : {}),
      createdAt: Date.now()
    }
  }

  async listTaskArtifacts(taskId: string): Promise<KernelTaskArtifact[]> {
    return list(await this.request('/api/tasks/' + encodeURIComponent(taskId) + '/artifacts'), 'artifacts', parseArtifact)
  }

  async getTaskUsage(taskId: string): Promise<KernelTaskUsage> {
    const raw = await this.request('/api/tasks/' + encodeURIComponent(taskId) + '/usage', undefined, { timeoutMs: 5000 })
    return parseTaskUsage(raw, taskId)
  }

  async getUsageAnalytics(params: KernelUsageAnalyticsParams = {}): Promise<KernelUsageAnalytics> {
    const query = new URLSearchParams()
    if (params.since !== undefined && params.since !== '') query.set('since', String(params.since))
    if (params.until !== undefined && params.until !== '') query.set('until', String(params.until))
    if (params.projectId) query.set('projectId', params.projectId)
    if (params.stage) query.set('stage', params.stage)
    if (params.role) query.set('role', params.role)
    if (params.model) query.set('model', params.model)
    if (params.recalc) query.set('recalc', '1')
    const qs = query.toString()
    const raw = await this.request('/api/analytics/usage' + (qs ? '?' + qs : ''), undefined, { timeoutMs: 8000 })
    return parseUsageAnalytics(raw)
  }

  async exportUsage(params: { format: 'csv' | 'json'; since?: string | number; until?: string | number; projectId?: string }): Promise<string> {
    const query = new URLSearchParams({ format: params.format })
    if (params.since !== undefined && params.since !== '') query.set('since', String(params.since))
    if (params.until !== undefined && params.until !== '') query.set('until', String(params.until))
    if (params.projectId) query.set('projectId', params.projectId)
    return this.requestText('/api/analytics/usage/export?' + query.toString(), { timeoutMs: 15000 })
  }
}
