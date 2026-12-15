// @ts-ignore Node built-in
import { readFile } from 'node:fs/promises'
// @ts-ignore Node built-in
import { homedir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'

export const DEFAULT_KERNEL_CONFIG = '~/.config/agent-kernel/client.json'

export type KernelHealth = { status: string; now: string; activeTasks: number; pendingDecisions: number }
export type KernelProject = {
  id: string; name: string; repoPath: string; status: string; createdAt: number; updatedAt: number
  autopilotEnabled?: boolean
}
export type KernelEvent = {
  seq: number; eventId: string; ts: number; entityId: string; taskId: string | null
  eventType: string; payload: unknown; fencingToken?: number | null
}
export type KernelTaskDelivery = {
  branch?: string | null
  commit?: string | null
  prUrl?: string | null
  summary?: string | null
}
export type KernelTask = {
  id: string; projectId: string; title: string; status: string; priority: number; queueOrder: number
  createdAt: number; updatedAt: number; verdict?: string | null
  startedAt?: number | null
  completedAt?: number | null
  reworkCount?: number | null
  deliveryBranch?: string | null
  deliveryCommit?: string | null
  delivery?: KernelTaskDelivery | null
  dependsOn?: string[] | null
  blockedBy?: string[] | null
  summary?: string | null
  currentAction?: string | null
  blockerReason?: string | null
  error?: string | null
  spec?: { description?: string | null } | null
}
export type KernelDecision = {
  id: string; projectId: string; taskId: string | null; kind: string; title: string; contextMd: string
  question: string; options: unknown; recommendedOption: string | null; status: string
  answerText: string | null; answeredAt: number | null; createdAt: number
}
export type KernelLedger = { projects: KernelProject[]; tasks: KernelTask[]; decisions: KernelDecision[] }
type TaskInput = { projectId: string; title: string; spec: { description: string }; priority?: number }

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

const DECISION_LIMIT = 1000

export class KernelClient {
  private constructor(readonly url: string, private readonly request: (path: string, body?: object) => Promise<unknown>) {}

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

    return new KernelClient(origin.toLowerCase().includes(token.toLowerCase()) ? '' : origin, async (path, body) => {
      let response: Response
      try {
        response = await fetcher(origin + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(2500)
        })
      } catch {
        throw new Error('暂时连不上编排内核')
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new KernelHttpError(response.status)
      }
      try { return await response.json() }
      catch { throw new Error('内核返回的数据格式异常') }
    })
  }

  async health() {
    const result = record<KernelHealth>(await this.request('/health'), ['status', 'now'], ['activeTasks', 'pendingDecisions'])
    if (result.status !== 'ok') throw new Error('编排内核暂未就绪')
    return result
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

  async deferTask(id: string) {
    return record<{ queueOrder: number; deferCount: number }>(
      await this.request('/api/tasks/' + encodeURIComponent(id) + '/defer', {}), [], ['queueOrder', 'deferCount'])
  }
}
