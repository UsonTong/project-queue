// @ts-ignore Node built-in
import { readFile } from 'node:fs/promises'
// @ts-ignore Node built-in
import { homedir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'

export const DEFAULT_KERNEL_CONFIG = '~/.config/agent-kernel/client.json'

export type KernelSchedulerLimits = {
  activeCoding: number
  maxGlobalCoding: number
  pendingReviewCount: number
  maxPendingReview: number
  backpressurePaused: boolean
}
export type KernelHealth = {
  status: string
  now: string
  activeTasks: number
  pendingDecisions: number
  schedulerLimits?: KernelSchedulerLimits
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
  provider?: string
  verifyProfile?: 'standard' | 'fast'
  workflowMode?: KernelWorkflowMode
  workspaceKind?: KernelWorkspaceKind
}
export type KernelTask = {
  id: string; projectId: string; title: string; status: string; priority: number; queueOrder: number
  createdAt: number; updatedAt: number; verdict?: string | null
  reworkCount?: number; maxRework?: number; deferCount?: number
  dependsOn?: string[]; blockedBy?: string[]; dagStatus?: string
  workflowMode?: KernelWorkflowMode
  spec?: KernelTaskSpec
  verdictEvidence?: KernelVerdictEvidence | null
}
export type KernelDecision = {
  id: string; projectId: string; taskId: string | null; kind: string; title: string; contextMd: string
  question: string; options: unknown; recommendedOption: string | null; status: string
  answerText: string | null; answeredAt: number | null; createdAt: number
}
export type KernelLedger = { projects: KernelProject[]; tasks: KernelTask[]; decisions: KernelDecision[] }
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

export class KernelHttpError extends Error {
  constructor(readonly status: number) {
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

const parseTask = (row: unknown) => record<KernelTask>(row, ['id', 'projectId', 'title', 'status'],
  ['priority', 'queueOrder', 'createdAt', 'updatedAt'])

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

    const wsOrigin = origin.replace(/^http/i, 'ws')
    const eventWsUrl = `${wsOrigin}/ws?token=${encodeURIComponent(token)}`
    return new KernelClient(origin.toLowerCase().includes(token.toLowerCase()) ? '' : origin, async (path, body, opts) => {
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
        await response.body?.cancel().catch(() => {})
        throw new KernelHttpError(response.status)
      }
      if (response.status === 204) return null
      try { return await response.json() }
      catch { throw new Error('内核返回的数据格式异常') }
    }, eventWsUrl)
  }

  wsUrl() {
    return this.eventWsUrl
  }

  async health() {
    const raw = fields(await this.request('/health'))
    const result = record<KernelHealth>(raw, ['status', 'now'], ['activeTasks', 'pendingDecisions'])
    if (result.status !== 'ok') throw new Error('编排内核暂未就绪')
    const schedulerLimits = parseSchedulerLimits(raw.schedulerLimits)
    return schedulerLimits ? { ...result, schedulerLimits } : result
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
}
