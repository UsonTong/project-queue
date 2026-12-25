import { tokenReader } from './token-reader.ts'
import { stripCostFieldsFromExport } from './usage-format.ts'
import type { PluginPanelEvents, PluginRequests, PluginRequestInput, PluginRequestOutput } from 'orca/host'
import type { OrcaWorkerApi, Disposable, PanelRequestContext } from 'orca/worker'
// Orca supplies the Node runtime. Its generated author typings omit Node modules.
// @ts-ignore Node built-in
import { execFile } from 'node:child_process'
// @ts-ignore Node built-in
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { homedir, tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { dirname, join } from 'node:path'
// @ts-ignore Node built-in
import { env, execPath, platform } from 'node:process'
import {
  aggregate, belongsTo, botCardPrefix, cardKey, counts, currentView, DEFAULT_GROUPS, defaultModelConfig, deferItem, emptySources,
  homeChatFor, isBotMissingError, isProjectHiddenOrTest, itemKey, localState, object, organizeQueueCards, parseModelConfig, parseProjectConfig, rows, short, str
} from './queue-core.ts'
import type { ProjectConfig, ProjectGroup, Row, Sources } from './queue-core'
import type { Snapshot, QueueLocalState, AddTask, BotLayerInfo, CanvasPolicy, DataSourceMode, GrillItem, KernelStatus, LayerEngine, ModelCatalog, ModelConfig, Project, ProjectAction, Respond, SchedulerLimits, SetArchived, SetStage, StallMode, StallReport, TabId } from './protocol'
import type { QueueCard, QueueUpdate } from './protocol'
import {
  botLaunchFrom, describeEngine, emptyCatalog, fallbackCatalog, fetchOrcaCatalog, findModelIssues,
  parseCachedCatalog
} from './model-catalog.ts'
import type { BotLaunch } from './model-catalog'
import { DEFAULT_KERNEL_CONFIG, KernelClient, KernelHttpError } from './kernel-client.ts'
import { CanvasHistory, canvasState, isBotHomeWorktree, stripAnsi } from './canvas-core.ts'
import { createCanvasSnapshotTransport } from './canvas-snapshot.ts'
import type { CanvasCollision, CanvasReworkGuide, CanvasState, LaneLimits, VerifyProfile, WorkflowMode, WorkspaceKind } from './protocol'
import type { KernelLedger } from './kernel-client'
import type { ForwardStats } from './protocol'
import { buildBackgroundRepairHandoff, buildBotCardHandoffs, checkForwardChannel, confirmForward, forwardErrorCode, forwardKernelEvents, KERNEL_TARGET, type ForwardStorage } from './kernel-forward.ts'
import { emptyStallReport, STALL_INTERVAL, sweepStalls } from './stall-watch.ts'
import { BACKGROUND_CHAT_TITLE, createBackgroundChatSender, createHomeChatSender } from './background-chat.ts'
import {
  appendAttachments, createAttachmentUploads, DEFAULT_ATTACHMENTS_ROOT, defaultTitleFromAttachments,
  normalizeAttachments, resolveTextOrAttachments, saveAttachment
} from './attachments.ts'

type Execute = (args: string[]) => Promise<Row>
type ConfigLoader = (botName: string) => ProjectConfig
type StageSaver = (botName: string, projectName: string, stage: string) => void
type ArchiveSaver = (botName: string, projectName: string, archived: boolean) => void
type ModelConfigResult = { config: ModelConfig; warning?: string }
type CatalogLoader = (cached: ModelCatalog | null) => Promise<ModelCatalog>
type BotLaunchLoader = (botName: string) => Promise<BotLaunch | null>
type KernelWsLike = {
  addEventListener?: (type: string, listener: (event?: unknown) => void) => void
  onopen?: ((event?: unknown) => void) | null
  onmessage?: ((event?: unknown) => void) | null
  onerror?: ((event?: unknown) => void) | null
  onclose?: ((event?: unknown) => void) | null
  close: () => void
}
type WorkerConfig = {
  usageReader?: (runBackground: Execute) => ReturnType<typeof tokenReader>
  botMetaLoader?: (botName: string) => BotLayerInfo
  modelConfigLoader?: (botName: string) => ModelConfigResult
  modelConfigSaver?: (botName: string, config: ModelConfig) => void
  kernelFetch?: typeof fetch
  wsFactory?: (url: string) => KernelWsLike
  catalogLoader?: CatalogLoader
  botLaunchLoader?: BotLaunchLoader
  usageReportDir?: string
  worktreeTimeoutMs?: number
  attachmentsRoot?: string
}
const DEFAULT_USAGE_REPORT_DIR = 'C:\\Users\\SC990785\\Documents\\UT\\归档\\token-reports'
const WORKTREE_QUERY_TIMEOUT_MS = 4000
const VISIBLE_CLI_TTL_MS = 60_000
const HIDDEN_CLI_TTL_MS = 180_000
const REPO_CACHE_TTL_MS = 5 * 60_000
const HISTORY_CACHE_TTL_MS = 10 * 60_000
const PANEL_VISIBILITY_LEASE_MS = 75_000
const WS_RETRY_BASE_MS = 1000
const WS_RETRY_MAX_MS = 30000
const WS_EVENT_DEBOUNCE_MS = 150
const CATALOG_CACHE_KEY = 'modelCatalogCache'
const CATALOG_TTL_MS = 5 * 60 * 1000
const STALL_JOURNAL_KEY = 'stallWatchJournal'
const KERNEL_REPOS_KEY = 'stallWatchKernelRepos'
const REWORK_GUIDES_KEY = 'canvasReworkGuides'
function frontBotName(value: unknown) {
  const name = str(value)
  return !name || name === '项目经理' ? '项目' : name
}
function managerBotSetting(value: unknown) {
  if (value === undefined || value === null) return ''
  return str(value)
}
const stallMode = (value: unknown): StallMode => value === 'active' || value === 'dry-run' ? value : 'off'

function commandError(raw: unknown, fallback: string) {
  const detail = object(object(raw).error)
  return Object.assign(new Error(str(detail.message) || fallback), { code: str(detail.code) })
}

function findBotDir(botName: string, botsRoot = join(homedir(), '.orca', 'bots')): string {
  if (!existsSync(botsRoot)) return ''
  let fallback = ''
  for (const entry of readdirSync(botsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(botsRoot, entry.name)
    const metaPath = join(dir, 'bot.json')
    if (existsSync(metaPath)) {
      try {
        const meta = object(JSON.parse(readFileSync(metaPath, 'utf8')))
        if (str(meta.name) === botName) return dir
      } catch { /* skip unreadable bot.json */ }
    }
    if (!fallback && entry.name.toLowerCase() === botName.toLowerCase()) fallback = dir
  }
  return fallback
}

export function loadBotMeta(botName: string, botsRoot = join(homedir(), '.orca', 'bots')): BotLayerInfo {
  try {
    const dir = findBotDir(botName, botsRoot)
    if (dir) {
      const meta = object(JSON.parse(readFileSync(join(dir, 'bot.json'), 'utf8')))
      if (str(meta.name) === botName) return { name: botName, exists: true, agent: str(meta.agent) }
    }
  } catch { /* An unreadable Bot is unavailable for routing. */ }
  return { name: botName, exists: false, agent: '' }
}

export function loadModelConfig(botName: string, botsRoot = join(homedir(), '.orca', 'bots')): ModelConfigResult {
  try {
    const dir = findBotDir(botName, botsRoot)
    if (dir) {
      const file = join(dir, 'model-config.json')
      if (existsSync(file)) {
        return { config: parseModelConfig(JSON.parse(readFileSync(file, 'utf8'))) }
      }
    }
    return { config: defaultModelConfig() }
  } catch (error) {
    return {
      config: defaultModelConfig(),
      warning: 'model-config.json 读取失败，已暂用默认模型配置：' + errorText(error)
    }
  }
}

export function saveModelConfig(botName: string, config: ModelConfig, botsRoot = join(homedir(), '.orca', 'bots')) {
  const dir = findBotDir(botName, botsRoot)
  if (!dir) throw new Error('未找到前台 Bot 目录，无法保存模型配置')
  writeFileSync(join(dir, 'model-config.json'), JSON.stringify(config, null, 2) + '\n', 'utf8')
}

const errorText = (error: unknown) => error instanceof Error ? error.message : '请稍后刷新'

function readRawConfig(file: string): Record<string, unknown> {
  let raw: Record<string, unknown> = { groups: DEFAULT_GROUPS, stages: {}, archived: [] }
  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = { ...parsed }
  }
  if (!Array.isArray(raw.groups)) raw.groups = DEFAULT_GROUPS
  if (!raw.stages || typeof raw.stages !== 'object' || Array.isArray(raw.stages)) raw.stages = {}
  if (!Array.isArray(raw.archived)) raw.archived = []
  return raw
}

export function loadProjectConfig(botName: string, botsRoot = join(homedir(), '.orca', 'bots')): ProjectConfig {
  try {
    const botDir = findBotDir(botName, botsRoot)
    if (!botDir) return { groups: DEFAULT_GROUPS, stages: {}, archived: [] }
    const file = join(botDir, 'project-groups.json')
    if (!existsSync(file)) return { groups: DEFAULT_GROUPS, stages: {}, archived: [] }
    return parseProjectConfig(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    return {
      groups: DEFAULT_GROUPS,
      stages: {},
      archived: [],
      warning: 'project-groups.json 读取失败（' + (error instanceof Error ? error.message : '格式错误') + '），已暂用默认归组'
    }
  }
}

export function loadProjectGroups(botName: string, botsRoot = join(homedir(), '.orca', 'bots')): { groups: ProjectGroup[]; warning?: string } {
  const cfg = loadProjectConfig(botName, botsRoot)
  return { groups: cfg.groups, warning: cfg.warning }
}

export function saveProjectStage(botName: string, projectName: string, stage: string, botsRoot = join(homedir(), '.orca', 'bots')): void {
  const botDir = findBotDir(botName, botsRoot)
  if (!botDir) throw new Error('未找到 Bot 目录，无法保存阶段备忘')
  const file = join(botDir, 'project-groups.json')
  const raw = readRawConfig(file)
  const stages: Record<string, string> = {}
  for (const [k, v] of Object.entries(object(raw.stages))) {
    const key = str(k), val = str(v)
    if (key && val) stages[key] = val
  }
  const nextStage = str(stage)
  if (nextStage) stages[projectName] = nextStage
  else delete stages[projectName]
  raw.stages = stages
  writeFileSync(file, JSON.stringify(raw, null, 2) + '\n', 'utf8')
}

export function saveProjectArchived(botName: string, projectName: string, archived: boolean, botsRoot = join(homedir(), '.orca', 'bots')): void {
  const botDir = findBotDir(botName, botsRoot)
  if (!botDir) throw new Error('未找到 Bot 目录，无法更新归档状态')
  const file = join(botDir, 'project-groups.json')
  const raw = readRawConfig(file)
  const target = projectName.toLowerCase()
  const existing = (Array.isArray(raw.archived) ? raw.archived : [])
    .map(v => str(v))
    .filter(v => v && v.toLowerCase() !== target)
  if (archived) existing.push(projectName)
  raw.archived = existing
  writeFileSync(file, JSON.stringify(raw, null, 2) + '\n', 'utf8')
}

export function resolveOrcaCli(
  environment: Record<string, string | undefined> = env,
  hostExecPath: string = execPath,
  osPlatform: string = platform,
  hasFile: (file: string) => boolean = existsSync
): string {
  const override = str(environment.ORCA_CLI_COMMAND)
  if (override) return override
  if (osPlatform === 'win32') {
    const bundled = join(dirname(hostExecPath), 'resources', 'bin', 'orca.exe')
    if (hasFile(bundled)) return bundled
    const entries = (environment.PATH || environment.Path || '').split(';').map(item => item.trim()).filter(Boolean)
    for (const dir of entries) {
      if (hasFile(join(dir, 'resources', 'bin', 'orca.exe'))) continue
      const candidate = join(dir, 'orca.exe')
      if (hasFile(candidate)) return candidate
    }
  }
  return 'orca'
}

const executeWithin = (timeout: number): Execute => args => new Promise((resolve, reject) => {
  const childEnv = { ...env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  execFile(resolveOrcaCli(), args, { cwd: tmpdir(), env: childEnv, windowsHide: true, shell: false, encoding: 'utf8', timeout, maxBuffer: 12 * 1024 * 1024 },
    (failure: Error | null, stdout: string) => {
      let raw
      try { raw = JSON.parse(stdout) } catch {
        return reject(Object.assign(failure || new Error('Orca 没有返回有效数据'), { uncertain: true }))
      }
      if (failure || raw.ok !== true) return reject(commandError(raw, failure?.message || 'Orca 未能完成请求'))
      resolve(object(raw.result))
    })
})
export const execute: Execute = executeWithin(30000)

/** Orca's agent and model catalog, read the way Orca's own picker gets it. A provider's first
 *  listing can take a while, so each call may wait up to 90 seconds. */
export const loadOrcaCatalog: CatalogLoader = cached => fetchOrcaCatalog(executeWithin(90000), cached)

export function orcaDataDir(environment: Record<string, string | undefined> = env, osPlatform: string = platform, home = homedir()) {
  if (osPlatform === 'win32') return join(environment.APPDATA || join(home, 'AppData', 'Roaming'), 'orca')
  if (osPlatform === 'darwin') return join(home, 'Library', 'Application Support', 'orca')
  return join(environment.XDG_CONFIG_HOME || join(home, '.config'), 'orca')
}

/** Reads, without writing, the model and effort Orca keeps for a bot in the active profile. */
export async function loadBotLaunch(botName: string, botsRoot = join(homedir(), '.orca', 'bots'), dataDir = orcaDataDir()): Promise<BotLaunch | null> {
  const dir = findBotDir(botName, botsRoot)
  let botId = ''
  if (dir) {
    try { botId = str(object(JSON.parse(readFileSync(join(dir, 'bot.json'), 'utf8'))).id) } catch { /* fallback to name match */ }
  }
  let profile = 'local-default'
  try { profile = str(object(JSON.parse(readFileSync(join(dataDir, 'orca-profile-index.json'), 'utf8'))).activeProfileId) || profile } catch { /* default profile */ }
  const file = join(dataDir, 'profiles', profile, 'profile-state.db')
  if (!existsSync(file)) throw new Error('找不到 Orca 的配置数据')
  // @ts-ignore Node built-in
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const row = db.prepare("SELECT payload FROM profile_state_documents WHERE domain = 'bots'").get()
    if (!row) throw new Error('Orca 配置里没有 Bot 列表')
    return botLaunchFrom(JSON.parse(String(row.payload)), botId, botName)
  } finally { db.close() }
}

function limitCli(executeCommand: Execute): (args: string[], lowPriority?: boolean) => Promise<Row> {
  let active = 0
  const waiting: (() => void)[] = [], background: (() => void)[] = []
  return async (args, lowPriority = false) => {
    if (active < 2) active++
    else await new Promise<void>(resolve => { (lowPriority ? background : waiting).push(resolve) })
    try { return await executeCommand(args) }
    finally {
      const next = waiting.shift() ?? background.shift()
      if (next) next()
      else active--
    }
  }
}

function queryCache<T>(clock: () => number) {
  const entries = new Map<string, { at: number; pending: boolean; result: Promise<T> }>()
  return (key: string, ttl: number, force: boolean, load: () => Promise<T>): Promise<T> => {
    const now = clock()
    const entry = entries.get(key)
    if (entry && (entry.pending || !force && now - entry.at < ttl)) return entry.result
    for (const [name, cached] of entries) {
      if (!cached.pending && now - cached.at >= HISTORY_CACHE_TTL_MS) entries.delete(name)
    }
    const next = { at: now, pending: true, result: Promise.resolve().then(load).finally(() => {
      next.at = clock()
      next.pending = false
    }) }
    entries.set(key, next)
    return next.result
  }
}

const REPO_LIST = ['repo', 'list', '--json']
const WORKTREE_PS = ['worktree', 'ps', '--since', '24h', '--limit', '100', '--json']
const closedBotItem = (row: Row) => ['done', 'closed', 'canceled', 'cancelled'].includes(str(row.status))
const nextCursor = (result: Row) => str(result.nextCursor) || str(object(result.page).nextCursor)
const hasMore = (result: Row) => Boolean(nextCursor(result)) || object(result.page).hasMore === true

async function readItemHistory(run: Execute, args: string[]) {
  const items: Row[] = [], cursors = new Set<string>()
  let cursor = ''
  try {
    do {
      const result = await run(cursor ? [...args, '--cursor', cursor] : args)
      if (!Array.isArray(result.items)) throw new Error('返回的数据缺少列表')
      items.push(...rows(result.items))
      cursor = nextCursor(result)
      if (cursors.has(cursor) || !cursor && hasMore(result)) throw new Error('待办历史分页未完成')
      if (cursor) cursors.add(cursor)
    } while (cursor)
    return { items }
  } catch (error) {
    return { items, error }
  }
}

function completionBody(item: Row, owner: string, number: number, title: string) {
  const links = rows(item.links)
  const report = links.filter(link => link.kind === 'dispatch' && link.state === 'completed' && str(object(link.report).subject))
    .sort((a, b) => (Number(b.settledAt) || 0) - (Number(a.settledAt) || 0))[0]
  const subject = str(object(report?.report).subject)
  const pr = links.filter(link => link.kind === 'pr').map(link => str(object(link.pr).url)).find(Boolean)
    || str(object(report?.pr).url)
  const note = str(item.closeNote)
  return [
    '已完工待办：' + owner + ' #' + number + '「' + title + '」',
    note && '关闭说明：' + note,
    subject && '施工回执：' + subject,
    pr && 'PR：' + pr
  ].filter(Boolean).join('\n')
}

const sourceMode = (value: unknown): DataSourceMode => value === 'kernel' || value === 'bots' ? value : 'hybrid'

// The panel bridge validates the structured value before it reaches the panel.
// Apply JSON serialization rules at the boundary without changing worker state.
function panelJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value) ?? 'null')
}

export function createWorker(
  executeCommand: Execute = execute,
  clock = Date.now,
  readConfig: ConfigLoader = loadProjectConfig,
  writeStage: StageSaver = saveProjectStage,
  writeArchived: ArchiveSaver = saveProjectArchived,
  { usageReader, botMetaLoader = loadBotMeta, modelConfigLoader = loadModelConfig, modelConfigSaver = saveModelConfig, kernelFetch,
    wsFactory, catalogLoader = loadOrcaCatalog, botLaunchLoader = loadBotLaunch, usageReportDir = DEFAULT_USAGE_REPORT_DIR,
    worktreeTimeoutMs = WORKTREE_QUERY_TIMEOUT_MS, attachmentsRoot = DEFAULT_ATTACHMENTS_ROOT }: WorkerConfig = {}
) {
  const run = limitCli(executeCommand)
  const cliCache = queryCache<Row>(clock)
  const historyCache = queryCache<Awaited<ReturnType<typeof readItemHistory>>>(clock)
  const queryCli = (args: string[], ttl: number, force = false) =>
    cliCache(JSON.stringify(args), ttl, force, () => run(args, true))
  const workerInventory = (args: string[]) => queryCli(args, STALL_INTERVAL)
  const readUsage = usageReader?.(args => args[0] === 'repo' ? queryCli(args, REPO_CACHE_TTL_MS) : workerInventory(args))
  // Polling and stall scans can occupy both read slots for an entire panel RPC.
  const deliver = limitCli(executeCommand)
  const attachmentUploads = createAttachmentUploads({ rootDir: attachmentsRoot })
  const subscriptions: Disposable[] = []
  let poll: ReturnType<typeof setInterval> | undefined
  let stallPoll: ReturnType<typeof setInterval> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  let afterAction: ReturnType<typeof setTimeout> | undefined
  let stopped = false, chain: Promise<unknown> = Promise.resolve()
  let initialRefresh: Promise<unknown> = Promise.resolve()
  function serialize<T>(fn: () => Promise<T>) {
    const next = chain.then(() => { if (stopped) throw new Error('队列已关闭'); return fn() })
    chain = next.catch(() => {})
    return next
  }
  function deactivate() {
    stopped = true
    clearTimeout(debounce)
    clearTimeout(afterAction)
    clearInterval(poll)
    clearInterval(stallPoll)
    attachmentUploads.dispose()
    for (const subscription of subscriptions.splice(0)) subscription.dispose()
  }
  async function activate(orca: OrcaWorkerApi) {
    const sendBackground = createBackgroundChatSender(args => deliver(args), {
      read: name => orca.storage.get('queueBackgroundChat:' + name),
      write: (name, id) => orca.storage.set('queueBackgroundChat:' + name, id)
    })
    const sendHome = createHomeChatSender(
      args => deliver(args),
      name => name === bot ? (snapshot?.homeChatId || homeChatFor(source.chats, bot, bot)) : null
    )
    function handlePanel<K extends keyof PluginRequests>(name: K, handler: (
      input: PluginRequestInput<K>, context: PanelRequestContext
    ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>) {
      return orca.panels.handle(name, async (input, context) => panelJson(await handler(input, context)))
    }

    function postPanel<K extends keyof PluginPanelEvents>(event: K, payload: PluginPanelEvents[K]) {
      orca.panels.post(event, panelJson(payload))
    }

    function postCanvasUpdated(reason: string, policy?: CanvasPolicy) {
      if (stopped) return
      try { postPanel('canvas.updated', { reason, at: clock(), ...(policy ? { policy } : {}) }) }
      catch (error) { if (!stopped) orca.log('画布更新推送失败：' + errorText(error)) }
    }

    let kernelWs: KernelWsLike | undefined
    let kernelWsUrl = ''
    let kernelWsRetryMs = WS_RETRY_BASE_MS
    let kernelWsTimer: ReturnType<typeof setTimeout> | undefined
    let kernelWsDebounce: ReturnType<typeof setTimeout> | undefined

    function resolveWsFactory(): ((url: string) => KernelWsLike) | undefined {
      if (wsFactory) return wsFactory
      if (kernelFetch) return undefined
      const Ctor = (globalThis as { WebSocket?: new (url: string) => KernelWsLike }).WebSocket
      return typeof Ctor === 'function' ? url => new Ctor(url) : undefined
    }

    function stopKernelWs() {
      clearTimeout(kernelWsTimer)
      clearTimeout(kernelWsDebounce)
      kernelWsTimer = kernelWsDebounce = undefined
      kernelWsUrl = ''
      kernelWsRetryMs = WS_RETRY_BASE_MS
      const prev = kernelWs
      kernelWs = undefined
      if (prev) {
        try { prev.close() } catch { /* ignore close error */ }
      }
    }

    function scheduleKernelWsReconnect(targetUrl: string) {
      if (stopped || simulated || mode === 'bots' || !targetUrl || targetUrl !== kernelWsUrl) return
      clearTimeout(kernelWsTimer)
      const delay = kernelWsRetryMs
      kernelWsRetryMs = Math.min(WS_RETRY_MAX_MS, kernelWsRetryMs * 2)
      kernelWsTimer = setTimeout(() => {
        kernelWsTimer = undefined
        if (!stopped && !simulated && mode !== 'bots' && targetUrl === kernelWsUrl) {
          openKernelWs(targetUrl)
        }
      }, delay)
      const maybeTimer = kernelWsTimer as { unref?: () => void }
      maybeTimer.unref?.()
    }

    function openKernelWs(targetUrl: string) {
      const makeWs = resolveWsFactory()
      if (!makeWs || stopped || simulated || mode === 'bots' || !targetUrl) return
      const prev = kernelWs
      if (prev) {
        kernelWs = undefined
        try { prev.close() } catch { /* ignore */ }
      }
      let ws: KernelWsLike
      try {
        ws = makeWs(targetUrl)
      } catch {
        scheduleKernelWsReconnect(targetUrl)
        return
      }
      kernelWs = ws
      const onOpen = () => {
        if (kernelWs !== ws) return
        kernelWsRetryMs = WS_RETRY_BASE_MS
      }
      const onMessage = (event?: unknown) => {
        if (kernelWs !== ws || stopped) return
        const raw = typeof event === 'string' ? event : str(object(event).data)
        if (raw) {
          try {
            const parsed = object(JSON.parse(raw))
            const kind = str(parsed.type) || str(parsed.eventType)
            if (kind === 'ping' || kind === 'pong') return
          } catch { /* non-JSON message still triggers refresh */ }
        }
        clearTimeout(kernelWsDebounce)
        kernelWsDebounce = setTimeout(() => {
          kernelWsDebounce = undefined
          if (stopped || mode === 'bots') return
          canvas = undefined
          reading = undefined
          postCanvasUpdated('kernel.ws')
          clearTimeout(debounce)
          debounce = setTimeout(background, 50)
        }, WS_EVENT_DEBOUNCE_MS)
        const maybeTimer = kernelWsDebounce as { unref?: () => void }
        maybeTimer.unref?.()
      }
      const onCloseOrError = () => {
        if (kernelWs !== ws) return
        kernelWs = undefined
        scheduleKernelWsReconnect(targetUrl)
      }
      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('open', onOpen)
        ws.addEventListener('message', onMessage)
        ws.addEventListener('error', onCloseOrError)
        ws.addEventListener('close', onCloseOrError)
      } else {
        ws.onopen = onOpen
        ws.onmessage = onMessage
        ws.onerror = onCloseOrError
        ws.onclose = onCloseOrError
      }
    }

    function ensureKernelWs(client: KernelClient) {
      if (stopped || simulated || mode === 'bots') return
      const targetUrl = client.wsUrl()
      if (!targetUrl || !resolveWsFactory()) return
      if (kernelWsUrl === targetUrl && (kernelWs || kernelWsTimer)) return
      stopKernelWs()
      kernelWsUrl = targetUrl
      openKernelWs(targetUrl)
    }
    subscriptions.push({ dispose: stopKernelWs })

    const mock = await orca.storage.get('__mockSnapshot')
    const simulated = mock != null
    const fixture = object(mock)
    const firstTab = await orca.storage.get('__initialTab')
    const initialTab: TabId = firstTab === 'projects' || firstTab === 'models' ? firstTab : 'queue'
    const prefs = await orca.settings.get()
    let bot = frontBotName(prefs.botName), staleDays = Math.min(30, Math.max(1, Number(prefs.staleDays) || 2))
    let managerBot = managerBotSetting(prefs.managerBotName)
    let mode = simulated ? 'bots' : sourceMode(prefs.dataSourceMode)
    let watchMode = simulated ? 'off' : stallMode(prefs.stallWatchMode)
    let stallReport = emptyStallReport(watchMode), stallScan: Promise<void> | undefined
    const cachedKernelRepos = await orca.storage.get(KERNEL_REPOS_KEY)
    let kernelRepos = Array.isArray(cachedKernelRepos) ? cachedKernelRepos.map(str).filter(Boolean) : []
    const rawReworkGuides = object(await orca.storage.get(REWORK_GUIDES_KEY))
    const reworkGuides: Record<string, CanvasReworkGuide> = {}
    for (const [taskId, entry] of Object.entries(rawReworkGuides)) {
      const data = object(entry)
      const text = str(data.text)
      const updatedAt = typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt) ? data.updatedAt : 0
      if (taskId && text) reworkGuides[taskId] = { text, updatedAt }
    }
    async function persistReworkGuides() {
      await orca.storage.set(REWORK_GUIDES_KEY, reworkGuides)
    }
    let kernelConfigPath = str(prefs.kernelConfigPath) || DEFAULT_KERNEL_CONFIG
    let kernelStatus: KernelStatus | undefined, kernelClient: KernelClient | undefined, ledger: KernelLedger | undefined
    const queueHistory = new CanvasHistory()
    let kernelWrites = 0
    let forwardStats: ForwardStats | undefined, forwarding: Promise<void> | undefined
    let forwardCheck: string | undefined
    let forwardKey = ''
    let truncated = false
    const cardNumbers = new Map<string, number>()
    function kernelNumber(id: string) {
      if (!cardNumbers.has(id)) cardNumbers.set(id, -1 - cardNumbers.size)
      return cardNumbers.get(id)!
    }
    let botLayers: BotLayerInfo[] = [unavailable(bot)]
    const absentManagers = new Set<string>()
    const managerSeenMeta = new Map<string, boolean>()
    let modelConfig = defaultModelConfig(), modelWarning = ''
    let catalog: ModelCatalog = emptyCatalog(), catalogCheckedAt = 0, catalogSync: Promise<void> | undefined
    let launches: { launch: BotLaunch | null; error: string }[] = []
    let revision = 0, warnings: string[] = [], itemsComplete = simulated
    let projectGroups: ProjectGroup[] = DEFAULT_GROUPS
    let projectStages: Record<string, string> = {}
    let projectArchived: string[] = []
    let source = emptySources()
    let focusedDecisionId = ''
    const bgRepairInFlight = new Set<string>()
    let state: QueueLocalState, snapshot: Snapshot
    let refreshing: Promise<Snapshot> | undefined
    let backgroundRefreshing: Promise<Snapshot> | undefined
    let refreshesHistory = false
    const visiblePanels = new Map<string, number>()
    let configuredCliInterval = VISIBLE_CLI_TTL_MS
    const cliTtl = () => {
      const now = clock()
      for (const [id, expires] of visiblePanels) if (expires <= now) visiblePanels.delete(id)
      return Math.max(configuredCliInterval, visiblePanels.size ? VISIBLE_CLI_TTL_MS : HIDDEN_CLI_TTL_MS)
    }
    const storageKey = 'queueState'
    const archiveKey = (name: string) => 'queueState:' + name
    const stored = await orca.storage.get(storageKey)
    const previousBot = str(object(stored).botName)
    if (previousBot && previousBot !== bot && stored) await orca.storage.set(archiveKey(previousBot), stored)
    state = localState(previousBot && previousBot !== bot ? await orca.storage.get(archiveKey(bot)) : stored)
    let lastStored = JSON.stringify(stored), lastBadge = ''

    function unavailable(name: string): BotLayerInfo { return { name, exists: false, agent: '' } }
    const separateManager = () => botLayers[1]?.exists && managerBot && managerBot !== bot ? managerBot : null

    async function persistState() {
      const record = { ...state, botName: bot }, encoded = JSON.stringify(record)
      if (encoded !== lastStored) {
        await orca.storage.set(storageKey, record)
        lastStored = encoded
      }
    }

    // Keep host writes ordered independently of slow reads. Only the current
    // revision can gain a warning when a delayed write fails.
    let writes = Promise.resolve()
    function enqueueWrite(write: () => Promise<void>) {
      const next = writes.then(write)
      writes = next.catch(() => {})
      return next
    }

    function commit(next: Snapshot, force = false) {
      next.revision = revision
      if (!force && snapshot && JSON.stringify(next) === JSON.stringify(snapshot)) return snapshot
      next.revision = ++revision
      snapshot = next
      try { postPanel('queue.updated', counts(next)) }
      catch (error) { if (!stopped) orca.log('队列更新推送失败：' + errorText(error)) }
      return next
    }

    const rules = new Map<string, boolean>()
    function hasRules(path: string) {
      if (!rules.has(path)) rules.set(path, existsSync(path))
      return rules.get(path)!
    }

    function kernelTaskEvents(): Map<string, { at: number; text: string }[]> | undefined {
      if (!ledger) return undefined
      const map = new Map<string, { at: number; text: string }[]>()
      for (const d of ledger.decisions) {
        if (d.status !== 'open' || typeof d.taskId !== 'string') continue
        const trace = queueHistory.traces.get(d.taskId)
        if (trace?.events.length) map.set(d.taskId, trace.events)
      }
      return map.size ? map : undefined
    }

    function publish(force = false) {
      const { snapshot: next, state: cleaned } = aggregate(
        source, state, clock(),
        simulated ? path => Array.isArray(fixture.rules) && fixture.rules.includes(path) : hasRules,
        bot, itemsComplete, projectGroups, projectStages, staleDays, projectArchived,
        { botLayers, modelConfig, useBots: mode !== 'kernel',
          watchdogRunning: !simulated && mode !== 'kernel' && itemsComplete && state.doneSeeded === true,
          kernel: ledger && { ledger, numberFor: kernelNumber, complete: kernelStatus?.connected === true && !truncated, taskEvents: kernelTaskEvents() } }
      )
      state = cleaned
      next.initialTab = initialTab
      next.warnings = modelWarning ? [...warnings, modelWarning] : [...warnings]
      next.modelCatalog = catalog
      next.stallReport = stallReport
      next.modelIssues = findModelIssues(modelConfig, catalog)
      next.layerEngines = botLayers.map((layer, i): LayerEngine => {
        const read = launches[i]
        if (!layer.exists) return describeEngine(layer.name, layer.agent, null, '待创建', catalog)
        return describeEngine(layer.name, layer.agent, read?.launch ?? null, read ? read.error : '正在读取', catalog)
      })
      if (kernelStatus) {
        next.kernelStatus = { ...kernelStatus }
        if (forwardCheck) next.forwardCheck = forwardCheck
        if (forwardStats) {
          next.forwardStats = { ...forwardStats, running: kernelStatus.connected && forwardStats.running }
          if (forwardStats.error) next.warnings.push(forwardStats.error)
        }
        if (mode === 'kernel' && !kernelStatus.connected && kernelStatus.error) next.warnings.push(kernelStatus.error)
        if (truncated) next.warnings.push('内核的决策列表已达返回上限，处理当前卡片后会继续同步。')
      }
      for (const card of next.activeQueue) {
        if (card.taskId && reworkGuides[card.taskId]) {
          card.reworkGuide = reworkGuides[card.taskId]
        }
      }
      if (focusedDecisionId) {
        const focusedIndex = next.activeQueue.findIndex(c =>
          c.decisionId === focusedDecisionId ||
          (c.source === 'bot' && ('bot:' + c.botName + ':' + c.number) === focusedDecisionId)
        )
        if (focusedIndex > 0) {
          const [card] = next.activeQueue.splice(focusedIndex, 1)
          next.activeQueue.unshift(card)
        } else if (focusedIndex < 0 && kernelStatus?.connected) {
          focusedDecisionId = ''
        }
      }
      const current = commit(next, force)
      return enqueueWrite(() => syncHost(current)).then(() => snapshot)
    }

    async function dispatchBackgroundRepairs(cards: QueueCard[]) {
      if (simulated || stopped || !cards.length) return
      state.bgRepairDispatched ??= {}
      let changed = false
      // Kernel cards send one handoff to bot:UT; Bot cards send one per target (own Bot + bot:UT copy),
      // each deduplicated by card identity + item version + target.
      const jobs = cards.flatMap(card => card.source === 'bot'
        ? buildBotCardHandoffs(card).map(handoff => ({ card, id: handoff.key, handoff }))
        : card.decisionId ? [{ card, id: card.decisionId, handoff: buildBackgroundRepairHandoff(card) }] : [])
      for (const { card, id, handoff } of jobs) {
        if (stopped) break
        if (bgRepairInFlight.has(id)) continue
        const existing = state.bgRepairDispatched[id]
        if (existing && (card.source === 'bot' || existing.state === 'sent' || existing.state === 'reserved' || existing.attempts >= 3)) {
          continue
        }
        const now = clock()
        const receipt = {
          decisionId: id,
          ...(card.taskId ? { taskId: card.taskId } : {}),
          at: now,
          state: 'reserved' as 'reserved' | 'sent' | 'failed',
          attempts: (existing?.attempts ?? 0) + 1
        }
        bgRepairInFlight.add(id)
        state.bgRepairDispatched[id] = receipt
        try {
          await enqueueWrite(persistState)
          const result = await sendBackground(handoff)
          if (card.source === 'bot' && !str(result.messageId)) {
            throw Object.assign(new Error('缺少发送回执'), { uncertain: true, code: 'missing_receipt' })
          }
          receipt.state = 'sent'
          receipt.at = clock()
          changed = true
          orca.log((card.source === 'bot' ? 'Bot 技术提问已转交 → ' : card.backgroundKind ? '内核技术提问已分流代答 → ' : '内核环境故障已自动分流 → ') + handoff.target + '（' + id + '）')
        } catch (error) {
          const code = forwardErrorCode(error)
          if (!object(error).uncertain && !['runtime_timeout', 'runtime_unavailable', 'operation_unknown'].includes(code)) {
            receipt.state = 'failed'
          }
          if (card.source === 'bot') changed = true
          state.bgRepairDispatched[id] = { ...receipt, errorCode: code }
          orca.log((card.source === 'bot' ? 'Bot 待办技术提问分流发送失败（' : '内核环境故障分流发送失败（') + id + '）：' + code)
        } finally {
          bgRepairInFlight.delete(id)
        }
        try { await enqueueWrite(persistState) } catch { /* publish retries storage writes */ }
      }
      // Keep dedup journal bounded while preserving all open cards and recent 200 entries.
      const entries = Object.entries(state.bgRepairDispatched)
      if (entries.length > 200) {
        const activeIds = new Set(jobs.map(j => j.id))
        // Failed bot cards are visible in the active queue, outside the current dispatch jobs.
        const failed = snapshot.activeQueue.filter(c => c.source === 'bot' && c.backgroundLabel).map(botCardPrefix)
        const kept = entries
          .sort((a, b) => b[1].at - a[1].at)
          .filter(([id], idx) => idx < 200 || activeIds.has(id) || failed.some(prefix => id.startsWith(prefix)))
        state.bgRepairDispatched = Object.fromEntries(kept)
      }
      if (changed && !stopped) {
        await publish()
      }
    }

    async function syncHost(current: Snapshot) {
      if (current !== snapshot) return
      const next = { ...current, warnings: [...current.warnings] }
      try {
        await persistState()
      } catch {
        next.warnings.push('队列状态暂未保存，当前窗口已记住你的操作，下次同步会重试。')
      }
      const hiddenProjectNames = new Set(next.projects.filter(p => isProjectHiddenOrTest(p)).map(p => p.name))
      const organized = organizeQueueCards(next.activeQueue, clock(), { includeHidden: false, hiddenProjectNames })
      const active = organized.alive.length
      const actionableWarnings = next.warnings.filter(w => !w.includes('工作区没有读全'))
      const hasWarnings = actionableWarnings.length > 0 || Boolean(next.forwardStats?.alerts.length)
      const badge = {
        id: 'queue-status',
        icon: active ? 'bell' as const : hasWarnings ? 'warning' as const : 'check' as const,
        text: active ? '待处理 ' + active : hasWarnings ? '同步异常' : '已清空',
        tone: active ? 'warning' as const : hasWarnings ? 'warning' as const : 'success' as const
      }
      if (badge.text !== lastBadge) {
        try {
          await orca.host.call('statusBar.update', badge)
          lastBadge = badge.text
        } catch {
          next.warnings.push('底栏暂未更新，下次同步会重试。')
        }
      }
      if (current === snapshot && next.warnings.length !== current.warnings.length) commit(next)
    }

    async function checkDone() {
      if (!itemsComplete) return
      const done = source.items.filter(item => item.status === 'done')
      state.reportedDone ??= {}
      const keyOf = (item: Row) => belongsTo(item, bot) + ':' + Number(item.number)
      if (state.doneSeeded !== true) {
        const now = clock()
        for (const item of done) if (validNumber(item)) state.reportedDone[keyOf(item)] = now
        state.doneSeeded = true
        return
      }
      const home = homeChatFor(source.chats, bot, bot)
      const manager = separateManager()
      for (const item of done) {
        if (stopped) return
        const key = keyOf(item), owner = belongsTo(item, bot), chatId = str(object(item.chat).id)
        if (!validNumber(item) || Object.hasOwn(state.reportedDone, key)) continue
        if (owner !== manager && !(owner === bot && chatId && chatId !== home)) continue
        if (/已回传|完工回传/.test(str(item.closeNote))) {
          state.reportedDone[key] = clock()
          continue
        }
        const number = Number(item.number), title = str(item.title) || '项目待办 ' + number
        try {
          await sendBackground({ target: 'bot:' + bot, subject: '[完工兜底回传] ' + title,
            body: completionBody(item, owner, number, title) })
        } catch (error) {
          warnings.push(owner + ' #' + number + ' 完工兜底回传失败，下次同步会重试：' + errorText(error))
          continue
        }
        state.reportedDone[key] = clock()
        state.watchdogTriggeredCount = (state.watchdogTriggeredCount ?? 0) + 1
        try { await enqueueWrite(persistState) } catch { /* publish retries and reports storage failures. */ }
      }
    }

    function validNumber(item: Row) {
      return Number.isSafeInteger(Number(item.number)) && Number(item.number) > 0
    }

    function loadLayerConfig() {
      if (simulated) {
        const frontMeta = rows(fixture.botLayers).find(row => row.name === bot)
        const frontLayer = frontMeta ? { name: bot, exists: frontMeta.exists === true, agent: str(frontMeta.agent) } : unavailable(bot)
        const mgrMeta = managerBot && managerBot !== bot ? rows(fixture.botLayers).find(row => row.name === managerBot) : undefined
        const mgrLayer = mgrMeta && mgrMeta.exists === true ? { name: managerBot, exists: true, agent: str(mgrMeta.agent) } : null
        botLayers = mgrLayer ? [frontLayer, mgrLayer] : [frontLayer]
        return
      }
      const frontLayer = botMetaLoader(bot)
      const candidateManager = managerBot && managerBot !== bot ? managerBot : ''
      if (!candidateManager) {
        botLayers = [frontLayer]
      } else {
        const meta = botMetaLoader(candidateManager)
        const previouslyExisted = managerSeenMeta.get(candidateManager)
        managerSeenMeta.set(candidateManager, meta.exists)
        if (previouslyExisted === false && meta.exists) absentManagers.delete(candidateManager)
        botLayers = meta.exists && !absentManagers.has(candidateManager) ? [frontLayer, meta] : [frontLayer]
      }
      const loaded = modelConfigLoader(bot)
      modelConfig = loaded.config
      modelWarning = loaded.warning ?? ''
    }

    function applyProjectGroupsConfig(baseWarnings: string[] = warnings) {
      const cfg = readConfig(bot)
      projectGroups = cfg.groups
      projectStages = cfg.stages || {}
      projectArchived = cfg.archived || []
      const cleaned = baseWarnings.filter(w => !w.includes('project-groups.json'))
      warnings = cfg.warning ? [...cleaned, cfg.warning] : cleaned
      return cfg
    }

    async function readBotItems(name: string, previous: Row[], force: boolean, forceHistory: boolean) {
      const args = ['bot', 'item', 'list', '--bot', name, '--limit', '100', '--json']
      const historyArgs = [...args, '--all']
      const active = await queryCli(args, cliTtl(), force).then(result => {
        if (!Array.isArray(result.items)) throw new Error('返回的数据缺少列表')
        return { items: rows(result.items), incomplete: hasMore(result), error: undefined }
      }).catch(error => ({ items: [], incomplete: true, error }))
      if (isBotMissingError(active.error)) throw active.error
      const archived = await historyCache(name, HISTORY_CACHE_TTL_MS, forceHistory,
        () => readItemHistory(args => run(args, true), historyArgs))
      const items = new Map<number, Row>()
      if (archived.error || active.incomplete) {
        for (const row of previous) {
          if (closedBotItem(row) ? archived.error : active.incomplete) items.set(Number(row.number), row)
        }
      }
      for (const row of archived.items) {
        if (closedBotItem(row) || active.incomplete && (forceHistory || !previous.length)) items.set(Number(row.number), row)
      }
      for (const row of active.items) items.set(Number(row.number), row)
      return {
        items: [...items.values()].map(row => ({ ...row, __botName: name })),
        warnings: [
          ...(active.error ? ['活跃待办读取失败：' + errorText(active.error)] : []),
          ...(active.incomplete && !active.error ? ['活跃待办超过 100 条，可刷新历史以补全'] : []),
          ...(archived.error ? ['待办历史没有读全：' + errorText(archived.error)] : [])
        ],
        complete: !active.incomplete && !archived.error
      }
    }

    const botSyncs = new Map<string, Promise<void>>()
    function loadBotData(force = false, forceHistory = false): Promise<void> {
      if (simulated) {
        for (const key of Object.keys(source) as (keyof Sources)[]) source[key] = rows(fixture[key])
        return Promise.resolve()
      }
      const front = bot
      const manager = separateManager()
      const key = JSON.stringify([front, manager])
      const existing = botSyncs.get(key)
      if (existing) return existing
      const previous = source
      const pending = (async () => {
        const notices: string[] = []
        let complete = true, managerMissing = false
        async function list(field: 'repos' | 'chats', label: string, args: string[], ttl: number, force = false) {
          try {
            const result = await queryCli(args, ttl, force)
            if (!Array.isArray(result[field])) throw new Error('返回的数据缺少列表')
            return rows(result[field])
          } catch (error) {
            notices.push(label + '没有读全：' + errorText(error))
            return previous[field]
          }
        }
        const [repos, worktrees, chats, items] = await Promise.all([
          list('repos', '仓库', REPO_LIST, REPO_CACHE_TTL_MS),
          fetchWorktrees(force),
          list('chats', '负责人对话', ['bot', 'chats', '--bot', front, '--json'], cliTtl(), force),
          Promise.all((manager ? [front, manager] : [front]).map(async name => {
            const previousItems = previous.items.filter(row => belongsTo(row, front) === name)
            try {
              const result = await readBotItems(name, previousItems, force, forceHistory)
              notices.push(...result.warnings.map(warning => name + ' · ' + warning))
              complete &&= result.complete
              return result.items
            } catch (error) {
              if (name === manager && isBotMissingError(error)) {
                managerMissing = true
                return []
              }
              notices.push(name + ' · 待办没有读全：' + errorText(error))
              complete = false
              return previousItems
            }
          }))
        ])
        if (stopped || front !== bot || manager !== separateManager() || mode === 'kernel') return
        if (managerMissing && manager) {
          absentManagers.add(manager)
          botLayers = botLayers.slice(0, 1)
        }
        source = { repos, worktrees, chats, items: items.flat() }
        applyProjectGroupsConfig(notices)
        itemsComplete = complete
        await checkDone()
      })().finally(() => { botSyncs.delete(key) })
      botSyncs.set(key, pending)
      return pending
    }

    function journalStorage(key: string): ForwardStorage {
      return {
        read: () => orca.storage.get(key),
        write: record => orca.storage.set(key, record)
      }
    }

    function scanEvents(client: KernelClient, data: Awaited<ReturnType<KernelClient['readLedger']>>) {
      if (stopped || forwarding) return
      const path = kernelConfigPath
      const active = () => !stopped && mode !== 'bots' && path === kernelConfigPath
      const key = 'kernelEventJournal:' + client.url
      forwardKey = key
      forwarding = forwardKernelEvents({
        client, active, clock, now: data.health.now, snapshot: data,
        run: args => run(args, true), sendBackground, sendHome, log: message => orca.log(message),
        onEvents: events => {
          const prevSize = queueHistory.traces.size
          const prevCursor = queueHistory.cursor
          queueHistory.append(events)
          if (queueHistory.cursor !== prevCursor || queueHistory.traces.size !== prevSize) {
            if (active() && ledger?.decisions.some(d => d.status === 'open')) {
              void serialize(() => publish()).catch(error => { if (!stopped) orca.log(errorText(error)) })
            }
          }
        },
        storage: journalStorage(key)
      }).catch(error => ({
        running: false, sent: forwardStats?.sent ?? 0, alerts: forwardStats?.alerts ?? [],
        error: '内核事件转发暂时中断（' + forwardErrorCode(error) + '），请检查内核连接、' + KERNEL_TARGET + ' 的后台对话与本地回执。下次同步会重试。'
      })).then((stats: ForwardStats) => {
        if (!active()) return
        if (JSON.stringify(stats) === JSON.stringify(forwardStats)) return
        if (stats.error) orca.log(stats.error)
        else if (!forwardStats?.running) orca.log('内核事件转发已启动 → ' + KERNEL_TARGET + '（里程碑直推主聊，中间波次记入' + BACKGROUND_CHAT_TITLE + '），累计已转发 ' + stats.sent + ' 条')
        forwardStats = stats
        // Manual confirmations hold the UI queue while waiting for this writer.
        void serialize(() => publish()).catch(error => { if (!stopped) orca.log(errorText(error)) })
      }).finally(() => { forwarding = undefined })
      void forwarding.catch(error => { if (!stopped) orca.log(errorText(error)) })
    }

    async function loadKernelData() {
      const beforeRead = kernelWrites
      if (!forwardCheck) {
        forwardCheck = '进行中'
        void checkForwardChannel(args => queryCli(args, cliTtl())).then(result => {
          if (stopped) return
          forwardCheck = result
          orca.log('转发通道自检 → bot:UT ' + result)
          return serialize(() => publish())
        }).catch(error => { if (!stopped) orca.log(forwardErrorCode(error)) })
      }
      let client: KernelClient | undefined
      try {
        client = await KernelClient.fromFile(kernelConfigPath, kernelFetch)
        const result = await client.readLedger()
        // A response or deferral committed while this older read was in flight.
        // The action schedules a fresh read after this one settles.
        if (beforeRead !== kernelWrites) return
        const { activeTasks, pendingDecisions, schedulerLimits, verifyLimits, expressLimits } = result.health
        kernelClient = client
        kernelStatus = {
          mode, connected: true, url: client.url, activeTasks, pendingDecisions,
          ...(schedulerLimits && { schedulerLimits }), ...(verifyLimits && { verifyLimits }), ...(expressLimits && { expressLimits })
        }
        ledger = result.ledger
        truncated = result.truncated
        ensureKernelWs(client)
        scanEvents(client, result)
        if (watchMode !== 'off') {
          const repoPaths = [...new Set(ledger.projects.map(project => project.repoPath).filter(Boolean))].sort()
          if (JSON.stringify(repoPaths) !== JSON.stringify(kernelRepos)) {
            kernelRepos = repoPaths
            try { await orca.storage.set(KERNEL_REPOS_KEY, repoPaths) }
            catch { orca.log('停工巡检未能保存内核仓库索引') }
          }
        }
      } catch (error) {
        if (beforeRead !== kernelWrites) return
        kernelClient = undefined
        kernelStatus = { mode, connected: false, url: client?.url ?? '', activeTasks: 0, pendingDecisions: 0, error: errorText(error) }
        ledger = undefined
        truncated = false
      }
    }

    async function loadLaunches() {
      if (simulated) {
        launches = botLayers.map(layer => {
          const launch = object(object(fixture.botLaunches)[layer.name])
          return Object.keys(launch).length
            ? { launch: { model: str(launch.model), effort: str(launch.effort) }, error: '' }
            : { launch: null, error: '读不到当前模型' }
        })
        return
      }
      launches = await Promise.all(botLayers.map(async (layer, i) => {
        if (!layer.exists) return { launch: null, error: '' }
        try {
          const launch = await botLaunchLoader(layer.name)
          if (i > 0 && !launch && botLaunchLoader === loadBotLaunch) {
            absentManagers.add(layer.name)
            botLayers = botLayers.slice(0, 1)
          }
          return { launch, error: launch ? '' : 'Orca 里找不到这个 Bot' }
        } catch (error) {
          return { launch: null, error: '读不到当前模型：' + errorText(error) }
        }
      }))
    }

    function syncCatalog(force = false) {
      if (catalogSync) return catalogSync
      if (!force && catalogCheckedAt && clock() - catalogCheckedAt < CATALOG_TTL_MS) return Promise.resolve()
      catalogSync = (async () => {
        if (simulated) {
          const sample = parseCachedCatalog(fixture.modelCatalog)
          catalog = sample ? { ...sample, synced: true } : emptyCatalog('示例数据没有模型目录')
        } else {
          const cached = parseCachedCatalog(await orca.storage.get(CATALOG_CACHE_KEY))
          if (!catalogCheckedAt && cached) catalog = { ...cached, synced: false, syncing: true }
          try {
            catalog = await catalogLoader(cached)
            await orca.storage.set(CATALOG_CACHE_KEY, { agents: catalog.agents, fetchedAt: catalog.fetchedAt })
          } catch (error) {
            catalog = fallbackCatalog(cached, errorText(error))
          }
        }
        catalogCheckedAt = clock()
        if (!stopped) await serialize(() => publish())
      })().catch(e => { if (!stopped) orca.log('模型目录同步失败：' + String(e)) }).finally(() => { catalogSync = undefined })
      return catalogSync
    }

    async function publishRefresh() {
      const current = await publish()
      await dispatchBackgroundRepairs(current.backgroundRepair ?? [])
      return snapshot
    }

    const botPublications = new WeakMap<Promise<void>, Promise<Snapshot | undefined>>()
    async function refreshState(force = false, forceHistory = false, waitBot = true) {
      loadLayerConfig()
      if (mode === 'kernel' && !simulated) applyProjectGroupsConfig()
      const botRead = mode === 'kernel' ? undefined : loadBotData(force, forceHistory)
      let botPublished = botRead && botPublications.get(botRead)
      if (!waitBot && botRead && !botPublished) {
        botPublished = botRead.then(() => {
          if (!stopped) return serialize(publishRefresh)
        }).catch(e => {
          if (!stopped) orca.log(errorText(e))
          return undefined
        })
        botPublications.set(botRead, botPublished)
      }
      await Promise.all([mode === 'bots' ? undefined : loadKernelData(), loadLaunches()])
      rules.clear()
      void syncCatalog()
      if (waitBot && botRead) {
        await botRead
      }
      return { current: await publishRefresh(), botPublished }
    }

    function refresh(reason: 'automatic' | 'action' | 'manual' = 'automatic', waitForInitialBot = false): Promise<Snapshot> {
      if (reason === 'automatic' && backgroundRefreshing) return backgroundRefreshing
      if (reason === 'automatic') {
        const kicked = serialize(() => refreshState(false, false, simulated))
        backgroundRefreshing = kicked.then(({ current }) => current).finally(() => { backgroundRefreshing = undefined })
        return waitForInitialBot
          ? backgroundRefreshing.then(() => kicked).then(async ({ current, botPublished }) => await botPublished || current)
          : backgroundRefreshing
      }
      if (refreshing && reason === 'manual' && !refreshesHistory) {
        return refreshing.then(() => refresh(reason), () => refresh(reason))
      }
      if (!refreshing) {
        refreshesHistory = reason === 'manual'
        refreshing = serialize(() => refreshState(true, refreshesHistory, simulated))
          .then(async ({ current, botPublished }) => await botPublished || current)
          .finally(() => { refreshing = undefined })
      }
      return refreshing
    }

    const pathKey = (path: string) => path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
    function isKernelWorkspace(workspace: string) {
      if (!workspace) return false
      const [repoId, location = repoId] = workspace.split('::')
      const path = pathKey(location)
      const repo = source.repos.find(repo => repo.id === repoId)
      const known = [...kernelRepos, ...(ledger?.projects.map(project => project.repoPath) ?? [])]
      return known.some(root => {
        const key = pathKey(root), name = key.split('/').at(-1)
        return key && (path === key || path.startsWith(key + '/') || pathKey(str(repo?.path)) === key ||
          Boolean(name && path.includes('/workspaces/' + name + '/')))
      })
    }

    function scanStalls() {
      if (stopped || watchMode === 'off' || stallScan) return
      const sampledMode = watchMode
      const projectName = (id: string, workspace: string) => {
        const project = snapshot.projects.find(p => p.runningItems.some(item => item.dispatchIds?.includes(id)))
        const repo = source.repos.find(repo => str(repo.id) === workspace.split('::')[0])
        return project?.name || str(repo?.name) || workspace.replaceAll('\\', '/').match(/\/workspaces\/([^/]+)\//)?.[1] || ''
      }
      stallScan = sweepStalls({
        run: args => args[1] === 'worker-list'
          ? args.includes('--run') ? queryCli(args, 0) : workerInventory(args)
          : run(args, true),
        sendBackground, clock, mode: sampledMode, active: () => !stopped && watchMode === 'active',
        botForSession: async address => {
          const id = address.slice('orca_session_id:'.length)
          for (const name of new Set([bot, KERNEL_TARGET.slice(4)])) {
            try {
              const result = await queryCli(['bot', 'chats', '--bot', name, '--json'], cliTtl())
              if (!Array.isArray(result.chats)) throw new Error('无法核对停工通知的 Bot 对话')
              if (rows(result.chats).some(chat => str(chat.id) === id)) return 'bot:' + name
            } catch (error) {
              if (!isBotMissingError(error)) throw error
            }
          }
          return ''
        },
        kernelWorkspace: isKernelWorkspace, projectName, fallback: bot,
        storage: { read: () => orca.storage.get(STALL_JOURNAL_KEY), write: record => orca.storage.set(STALL_JOURNAL_KEY, record) }
      }).then(report => {
        if (watchMode === sampledMode) stallReport = report
      }).catch(error => {
        if (watchMode === sampledMode) stallReport = { ...stallReport, checkedAt: clock(), errors: stallReport.errors + 1 }
        if (!stopped) orca.log('停工巡检失败：' + errorText(error))
      }).then(() => {
        if (!stopped) return serialize(() => publish()).then(() => {})
      }).finally(() => { stallScan = undefined; if (watchMode !== sampledMode) scanStalls() })
      void stallScan.catch(error => { if (!stopped) orca.log(errorText(error)) })
    }

    const background = () => { void refresh().catch(e => { if (!stopped) orca.log(String(e)) }) }
    function refreshAfterAction() {
      if (simulated || stopped) return
      clearTimeout(afterAction)
      afterAction = setTimeout(() => {
        // An overlapping poll may have sampled the queue before delivery.
        if (refreshing || botSyncs.size) {
          void Promise.allSettled([refreshing, ...botSyncs.values()]).then(refreshAfterAction)
        }
        else void refresh('action').catch(e => { if (!stopped) orca.log(String(e)) })
      }, 250)
    }
    function publishAction() {
      // publish commits and posts synchronously. Storage and the badge can lag.
      void publish().catch(e => { if (!stopped) orca.log(String(e)) })
      refreshAfterAction()
      return counts(snapshot)
    }
    const inFlight = new Map<string, Promise<unknown>>()
    let switchingSource = false
    async function interact<T>(key: string, action: () => Promise<T>) {
      if (stopped || switchingSource) throw new Error('队列正在切换，请稍后重试')
      if (inFlight.has(key)) throw new Error('正在处理这条请求，请勿重复提交')
      const operation = Promise.resolve().then(action)
      inFlight.set(key, operation)
      try { return await operation }
      finally { inFlight.delete(key) }
    }
    function changeSetting(key: string, change: () => Promise<void>) {
      return serialize(async () => {
        if (!['dataSourceMode', 'kernelConfigPath', 'botName', 'managerBotName'].includes(key)) return change()
        // Finish deliveries against their original Bot and ledger before switching.
        switchingSource = true
        try {
          await Promise.allSettled(inFlight.values())
          await Promise.allSettled(botSyncs.values())
          await writes
          await change()
        } finally { switchingSource = false }
      })
    }
    function schedule(seconds: unknown) {
      clearInterval(poll)
      if (simulated || stopped) return
      const interval = Math.min(300, Math.max(5, Number(seconds) || 60))
      configuredCliInterval = 1000 * interval
      poll = setInterval(background, 1000 * Math.min(15, interval))
    }
    function onCard({ itemNumber, botName, decisionId }: PluginRequestInput<'queue.defer'>,
      action: (card: QueueCard) => Promise<QueueUpdate>) {
      const matches = snapshot.activeQueue.filter(c => c.number === itemNumber && (!botName || c.botName === botName) &&
        (decisionId === undefined || c.decisionId === decisionId))
      if (matches.length !== 1) throw new Error('这条待办已更新，请查看当前队列')
      const card = matches[0]
      return interact(cardKey(card, bot), () => action(card))
    }
    const reportReminder = () => separateManager()
      ? '\n落地完成后在待办中记录结果。若需回传给 bot:' + bot + '，请发到「队列后台执行」子聊天并在关闭待办时写明「已回传后台」。'
      : ''
    const projectFor = ({ projectName, projectId, source: targetSource }: ProjectAction, requireRepo = true) => {
      const matches = snapshot.projects.filter(p => p.name === projectName &&
        (projectId === undefined || p.projectId === projectId) && (!targetSource || p.source === targetSource) &&
        (!requireRepo || p.repos.length || p.source === 'kernel'))
      if (matches.length !== 1) throw new Error('找不到唯一的项目，请刷新项目列表')
      return matches[0]
    }
    const botProjectName = (project: Project) => {
      if (project.source !== 'kernel') return project.name
      if (project.botProjectName) return project.botProjectName
      throw new Error('此操作需要关联的 Bot 项目')
    }
    function writableKernel() {
      if (!kernelClient || !ledger || !kernelStatus?.connected) throw new Error('内核暂未连接，请刷新后重试')
      return { client: kernelClient, data: ledger, status: kernelStatus }
    }
    async function sendCard(card: QueueCard, message: string) {
      const item = card.number
      await send(card.botName, '队列卡片 #' + item + ' · ' + card.projectName, message +
        '\n请在当前后台子聊天用 orca bot item set ' + item + ' / orca bot item comment ' + item +
        ' 更新原待办，并按需直接通知对应 worker。请勿将本投递转交主会话。')
    }
    async function send(owner: string, subject: string, body: string) {
      if (!simulated) await sendBackground({ target: 'bot:' + owner, subject, body })
    }
    async function frontChat() {
      if (snapshot.homeChatId) return snapshot.homeChatId
      if (simulated) throw new Error('没有找到前台 Bot 的主聊天')
      const result = await deliver(['bot', 'chats', '--bot', bot, '--json'])
      const id = homeChatFor(rows(result.chats), bot, bot)
      if (!id) throw new Error('没有找到前台 Bot 的主聊天')
      return id
    }
    function nonempty(value: unknown) {
      const text = str(value)
      if (!text) throw new Error('请先填写内容')
      return text
    }

    function respond(input: Respond) {
      return onCard(input, async card => {
        if (card.eventId !== input.eventId || card.projectName !== input.projectName || card.title !== input.itemTitle)
          throw new Error('问题已更新，请先看看最新内容')
        const { text, attachments, combined } = resolveTextOrAttachments(input.responseText, input.attachments)
        const summaryLabel = text || defaultTitleFromAttachments(attachments)
        if (card.decisionId !== undefined) {
          const { client } = writableKernel()
          await client.answerDecision(card.decisionId, combined)
          kernelWrites++
          if (ledger?.decisions.some(decision => decision.id === card.decisionId) && kernelStatus) {
            ledger.decisions = ledger.decisions.filter(decision => decision.id !== card.decisionId)
            kernelStatus.pendingDecisions = Math.max(0, kernelStatus.pendingDecisions - 1)
          }
          if (card.decisionId === focusedDecisionId) focusedDecisionId = ''
          if (card.taskId && reworkGuides[card.taskId]) {
            delete reworkGuides[card.taskId]
            void enqueueWrite(persistReworkGuides)
          }
          delete state.tailOrder[cardKey(card, bot)]
          for (const item of source.items.filter(item => item.decisionId === card.decisionId && validNumber(item))) {
            state.pendingHandled[itemKey(Number(item.number), belongsTo(item, bot), bot)] = {
              eventId: str(item.lastEventId), at: clock(), summary: summaryLabel
            }
          }
          return publishAction()
        }
        const complete = input.isApproveComplete === true && card.kind === 'review' && card.decisionCount === 1
        const isGrillStep = card.kind === 'grill' && !input.isNotDone && !complete
        const isGrillConfirm = card.kind === 'grill_confirm' && !input.isNotDone

        const action = input.isNotDone
          ? '主人认为这条其实还没有彻底做完，请保持待办开启、不要关闭，核对未收尾的缺口并继续跟进，有分叉时继续推选择题。'
          : isGrillStep
            ? '这是 Grill me 逐题盘清过程中的回答。请保持待办 #' + card.number + ' 开启、不要关闭：若想法已完全清晰，请原地更新待办 #' + card.number + ' 推一张以「【盘清确认】」开头的一句话最终方案确认卡（附推荐按钮「确认，立刻开始执行」）；若还有一个关键未明点，请原地继续推下一道以「【盘一盘】」开头的小选择题（每次只问 1 题）。'
            : isGrillConfirm
              ? '主人已确认最终盘清方案，请立刻开始执行，执行完成后按规则验收或收尾，并顺手更新 project-groups.json 中本项目的当前大阶段。'
              : complete
                ? '主人已确认满意，请关闭这条待办，同时把 project-groups.json 中本项目的当前大阶段更新为最新状态。'
                : '请按这条回复处理当前问题，若还有其他问题请继续请主人选择。'

        await sendCard(card,
          '项目「' + card.projectName + '」的待办 #' + card.number + '「' + card.title + '」。问题：' + (card.techDetails?.rawQuestion || card.question) +
          '\n主人的回复：' + combined + '\n' + action +
          (isGrillStep ? '' : '当前任务完成后，请检查本项目排队列表，自动开始下一条明确任务。') +
          (!input.isNotDone && (complete || isGrillConfirm) ? reportReminder() : ''))

        const key = itemKey(card.number, card.botName, bot)
        if (isGrillStep) {
          state.grilling[key] = {
            eventId: card.eventId,
            at: clock(),
            note: text
              ? '已收到「' + short(text, 28) + '」，正在整理下一问或最终方案…'
              : '已收到 ' + attachments.length + ' 个附件，正在整理下一问或最终方案…'
          }
          delete state.tailOrder[key]
        } else {
          delete state.grilling[key]
          state.pendingHandled[key] = { eventId: card.eventId, at: clock(), summary: summaryLabel }
        }
        return publishAction()
      })
    }

    function grillItem(input: GrillItem) {
      return onCard(input, async card => {
        if (card.eventId !== input.eventId || card.projectName !== input.projectName || card.title !== input.itemTitle)
          throw new Error('问题已更新，请先看看最新内容')
        if (card.decisionId !== undefined) {
          await send(bot, '决策卡 Grill Me · ' + card.projectName, '【决策卡 Grill me 盘清】内核项目「' + card.projectName +
            '」，项目 ID：' + card.projectId + '，决策 ID：' + card.decisionId + '。\n原问题：' + card.question +
            '\n背景：' + card.summary + '\n请结合现状在当前对话里每次问一个最关键的问题，帮助主人明确取舍。' +
            '保留原决策卡，等主人明确确认后再提交最终答复。')
          refreshAfterAction()
          return counts(snapshot)
        }
        await sendCard(card,
          '【决策卡 Grill me 盘清】项目「' + card.projectName + '」的待办 #' + card.number + '「' + card.title + '」。' +
          '原问题：' + (card.techDetails?.rawQuestion || card.question) + '\n' +
          '主人对这道题目前拿不准怎么选，请你**保持待办 #' + card.number + ' 开启、不要关闭**，立刻切进 grill-me 逐题引导模式：' +
          '结合仓库现状与业务利弊，把这道大题拆成 1 个最容易回答的小选择题，原地更新待办 #' + card.number + '（status=needs-you，问题开头带「【盘一盘】」，附 2~3 个带简短理由的推荐选项，每次只问 1 题）。' +
          '2~3 轮盘清主人的真实意图后，原地推 1 张开头带「【盘清确认】」的一句话最终方案确认卡，主人点确认后立刻执行。')
        const key = itemKey(card.number, card.botName, bot)
        state.grilling[key] = {
          eventId: card.eventId,
          at: clock(),
          note: '正在结合仓库梳理第 1 个小问题（通常 10~30 秒）…'
        }
        delete state.tailOrder[key]
        return publishAction()
      })
    }

    function addTask(input: AddTask) {
      return serialize(async () => {
        const project = projectFor(input)
        const { text, attachments, combined } = resolveTextOrAttachments(input.taskText, input.attachments)
        if (project.projectId !== undefined) {
          const { client, data } = writableKernel()
          const rawTitle = text || defaultTitleFromAttachments(attachments)
          const title = rawTitle.length <= 500 ? rawTitle : rawTitle.slice(0, 499).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'
          const saved = await client.addTask({ projectId: project.projectId, title, spec: { description: combined } })
          data.tasks = [...data.tasks.filter(task => task.id !== saved.id), saved]
          await publish()
          return { message: '已加入内核任务队列' }
        }
        await send(project.primaryBotName, '新任务 · ' + project.name, '项目「' + project.name + '」（仓库 ' + project.repos.map(r => r.name).join('、') +
          '）。请在此后台对话安排执行。' +
          '请把以下任务加入该项目的排队列表（Planned）。空闲且需求明确时直接开始，正在忙时按顺序排队。\n主人的任务：' + combined + reportReminder())
        return { message: '已将任务提交到 ' + project.primaryBotName + ' 的「' + BACKGROUND_CHAT_TITLE + '」' }
      })
    }

    function grill(input: ProjectAction) {
      const project = projectFor(input)
      return interact('grill/' + (project.projectId ?? project.name), async () => {
        if (project.projectId !== undefined) {
          await send(bot, '需求 Grill Me · ' + project.name, '【盘一盘需求 Grill】内核项目「' + project.name + '」，项目 ID：' + project.projectId +
            '，仓库：' + project.repos.map(r => r.name).join('、') +
            '。请先只读了解仓库和内核账本，在当前对话里一次问一个最关键的问题，等主人确认方案后再把任务加入内核。')
          refreshAfterAction()
          return { message: '已发起盘点，请在「' + BACKGROUND_CHAT_TITLE + '」继续' }
        }
        await send(project.primaryBotName, '需求 Grill Me · ' + project.name,
          '【盘一盘需求 Grill】项目「' + project.name + '」（仓库 ' + project.repos.map(r => r.name).join('、') + '）。' +
          '主人目前对这个项目下一步想干什么还比较模糊，请你先用只读方式快速摸清仓库现状、最近提交和未完事项（不要擅自改代码），' +
          '然后像 grill-me 一样建立待办单，通过「需要你（Needs you）」卡片每次只问 1 个最关键的选择题（问题开头带「【盘一盘】」，附 2~3 个带推荐标记的选项），' +
          '花 2~3 轮帮主人盘清方向后推一张「【盘清确认】」确认卡，确认后拆成清晰排队任务并更新 project-groups.json 中本项目的当前大阶段。' + reportReminder())
        refreshAfterAction()
        return { message: '已让负责人摸排「' + project.name + '」现状，第 1 题会直接进你的队列' }
      })
    }

    function reviewStatus(input: ProjectAction) {
      return serialize(async () => {
        const project = projectFor(input)
        const name = botProjectName(project)
        await send(project.primaryBotName, '复盘现状 · ' + name,
          '【复盘现状·拉回掌控】项目「' + name + '」（仓库 ' + project.repos.map(r => r.name).join('、') + '）。' +
          '主人一段时间没盯这个项目，担心之前有些小任务被标了完成但实际大目标还没收尾。请你用只读方式快速核查仓库最新提交、未合并分支、本地未提交改动与近期待办，' +
          '把最新一句话进度写入 project-groups.json 的 stages，然后往「需要你（Needs you）」推送一张简洁的现状复盘卡，说清三件事：' +
          '1）上次实际做到哪一步；2）有没有其实没收尾的半成品或漏项；3）接下来最值得推进的 2~3 个方向选项（供主人一键选定入队）。' + reportReminder())
        return { message: '已派负责人复盘「' + project.name + '」，复盘卡稍后会进你的队列' }
      })
    }

    function setStage(input: SetStage) {
      return serialize(async () => {
        const name = botProjectName(projectFor(input, false))
        const nextStage = str(input.stage)
        if (!simulated) writeStage(bot, name, nextStage)
        if (nextStage) projectStages = { ...projectStages, [name]: nextStage }
        else {
          const rest = { ...projectStages }
          delete rest[name]
          projectStages = rest
        }
        const upd = counts(await publish())
        postCanvasUpdated('project-groups')
        return upd
      })
    }

    function setArchived(input: SetArchived) {
      return serialize(async () => {
        const project = projectFor(input, false)
        if (project.ledgerArchived) throw new Error('请在内核中恢复这个已归档项目')
        const name = botProjectName(project)
        const archived = input.archived === true
        if (!simulated) writeArchived(bot, name, archived)
        const target = name.toLowerCase()
        projectArchived = projectArchived.filter(n => n.toLowerCase() !== target)
        if (archived) projectArchived = [...projectArchived, name]
        const upd = counts(await publish())
        postCanvasUpdated('project-groups')
        return upd
      })
    }

    function updateModels(input: unknown) {
      return serialize(async () => {
        const parsed = parseModelConfig(input)
        if (!simulated) modelConfigSaver(bot, parsed)
        modelConfig = parsed
        modelWarning = ''
        const upd = counts(await publish(true))
        postCanvasUpdated('model-config')
        if (!simulated && mode !== 'bots') {
          void resolveCanvasClient()
            .then(client => client?.triggerAutopilot())
            .catch(error => {
              if (error instanceof KernelHttpError && error.status === 404) return
              if (!stopped) orca.log('唤醒内核调度跳过：' + errorText(error))
            })
        }
        return upd
      })
    }

    // The canvas owns its HTTP reads and cursor. Both panels share CLI queries.
    const UT_BOT = 'UT'
    let history = new CanvasHistory()
    const canvasTransport = createCanvasSnapshotTransport(clock)
    let canvas: CanvasState | undefined, reading: Promise<CanvasState> | undefined
    let readingForced = false
    let canvasClient: KernelClient | undefined
    let canvasLedger: KernelLedger | undefined
    let canvasLimits: SchedulerLimits | undefined
    let canvasLaneLimits: LaneLimits = {}
    let canvasCollisions: CanvasCollision[] = []
    let canvasError: string | undefined
    let canvasIncludeProbes = false
    let canvasIncludeHidden = false
    let utItemsCache: Row[] = []
    let utItemsFetchedAt = -Infinity
    let utItemsLoading: Promise<Row[]> | undefined
    let canvasWorktreesCache: Row[] | undefined
    let cachedUsage: Awaited<ReturnType<NonNullable<typeof readUsage>>>
    let usageLoading: Promise<void> | undefined
    function invalidateCanvas() {
      canvas = reading = canvasClient = canvasLedger = canvasLimits = canvasError = undefined
      canvasLaneLimits = {}
      canvasCollisions = []
      history = new CanvasHistory()
    }
    async function fetchWorktrees(force = false): Promise<Row[]> {
      if (simulated) return source.worktrees
      const cached = () => canvasWorktreesCache ?? source.worktrees
      const inflight = queryCli(WORKTREE_PS, cliTtl(), force).then(result => {
        if (Array.isArray(result.worktrees) && result.worktrees !== canvasWorktreesRaw) {
          canvasWorktreesRaw = result.worktrees
          canvasWorktreesCache = rows(result.worktrees)
        }
        return cached()
      }).catch(cached)
      if (!(worktreeTimeoutMs > 0)) return inflight
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<Row[]>(resolve => {
        timer = setTimeout(() => resolve(cached()), worktreeTimeoutMs)
        const maybeTimer = timer as { unref?: () => void }
        maybeTimer.unref?.()
      })
      try {
        return await Promise.race([inflight, timedOut])
      } finally {
        clearTimeout(timer)
      }
    }
    let canvasWorktreesRaw: unknown
    async function loadCanvasUtItems(force = false): Promise<Row[]> {
      if (simulated || mode === 'kernel') return utItemsCache
      if (!botMetaLoader(UT_BOT).exists) return []
      const now = clock()
      if (utItemsLoading) return utItemsLoading
      if (!force && now - utItemsFetchedAt < cliTtl()) return utItemsCache
      utItemsFetchedAt = now
      utItemsLoading = (async () => {
        try {
          const result = await readBotItems(UT_BOT, utItemsCache, force, force)
          utItemsCache = result.items
        } catch {
          // Keep previous cache on transient CLI errors; never block or break canvas.
        }
        return utItemsCache
      })().finally(() => { utItemsLoading = undefined })
      return utItemsLoading
    }
    async function withUsage(result: CanvasState | Promise<CanvasState>, force = false) {
      const state = await result
      if (!readUsage) return state
      const trees = canvasWorktreesCache ?? source.worktrees
      if (!usageLoading) {
        usageLoading = readUsage(state.projects, trees, clock(), history.dispatches, source.repos, force)
          .then(usage => { cachedUsage = usage })
          .catch(error => { if (!stopped) orca.log('用量读取失败：' + errorText(error)) })
          .finally(() => { usageLoading = undefined })
      }
      if (force) await usageLoading
      return { ...state, usage: cachedUsage }
    }
    function buildCanvas(
      data: KernelLedger,
      at: number,
      includeProbes: boolean,
      error?: string,
      collisions: CanvasCollision[] = canvasCollisions,
      limits: SchedulerLimits | undefined = canvasLimits,
      includeHidden = false
    ): CanvasState {
      const frontItems = source.items.filter(item => belongsTo(item, bot) === bot)
      const activeWorktrees = canvasWorktreesCache ?? source.worktrees
      const next = canvasState(data, history, at, snapshot.projects, {
        includeProbes,
        includeHidden,
        botItems: [...frontItems, ...utItemsCache],
        frontBotName: bot,
        utBotName: UT_BOT,
        repos: source.repos,
        worktrees: activeWorktrees,
        reworkGuides,
        collisions
      })
      if (error) next.error = error
      if (limits) next.schedulerLimits = limits
      const issues = findModelIssues(modelConfig, catalog)
      if (issues.length) next.modelIssues = issues
      if (modelWarning) next.modelWarnings = [modelWarning]
      canvasIncludeProbes = includeProbes
      canvasIncludeHidden = includeHidden
      canvas = { ...next, ...canvasLaneLimits }
      return canvas
    }
    function offlineCanvas(error: string): CanvasState {
      return { projects: [], syncedAt: 0, totals: { running: 0, queued: 0, decisions: 0, delivered: 0 },
        ...canvas, connected: false, error }
    }
    async function readCanvas(events: CanvasHistory, includeProbes: boolean, forceUt = false, includeHidden = false) {
      if (mode === 'bots') return offlineCanvas('当前仅使用机器人数据，请在设置中启用内核')
      const version = kernelWrites
      try {
        const client = await KernelClient.fromFile(kernelConfigPath, kernelFetch)
        async function readEvents() {
          if (!events.cursor) {
            const saved = object(await orca.storage.get('kernelEventJournal:' + client.url))
            if (typeof saved.cursor === 'number') events.cursor = Math.max(0, saved.cursor - 4000)
          }
          for (let i = 0; i < 5; i++) {
            const page = await client.pollEvents(events.cursor)
            events.append(page)
            if (page.length < 1000) break
          }
        }
        if (mode === 'kernel' && !simulated) {
          applyProjectGroupsConfig()
          if (forceUt && ledger) await publish()
        }
        const cliReads = Promise.all([loadCanvasUtItems(forceUt), fetchWorktrees(forceUt && mode === 'kernel')])
          .catch(error => { if (!stopped) orca.log('画布 Orca 查询失败：' + errorText(error)) })
        const [data, eventError, collisions] = await Promise.all([
          client.readLedger(),
          readEvents().catch(() => '事件同步延迟'),
          client.listCollisions().catch(() => [] as CanvasCollision[])
        ])
        if (forceUt) await cliReads
        const limits = data.health.schedulerLimits ?? (await client.readSchedulerLimits())
        if (history !== events || version !== kernelWrites || stopped) return canvas ?? offlineCanvas('正在重新同步')
        canvasClient = client
        canvasLedger = data.ledger
        canvasLimits = limits
        const { verifyLimits, expressLimits } = data.health
        canvasLaneLimits = { ...(verifyLimits && { verifyLimits }), ...(expressLimits && { expressLimits }) }
        canvasCollisions = collisions
        canvasError = data.truncated ? '决策卡列表已达上限' : eventError || undefined
        ensureKernelWs(client)
        return buildCanvas(data.ledger, clock(), includeProbes, canvasError, collisions, limits, includeHidden)
      } catch (error) {
        if (events === history && version === kernelWrites) {
          canvasClient = undefined
          canvas = offlineCanvas(errorText(error))
        }
        return canvas ?? offlineCanvas('等待同步')
      }
    }
    function refreshCanvas(includeProbes = false, forceUt = false, includeHidden = false): Promise<CanvasState> {
      if (reading && forceUt && !readingForced) {
        return reading.then(() => refreshCanvas(includeProbes, forceUt, includeHidden))
      }
      if (!reading) {
        readingForced = forceUt
        const pending = readCanvas(history, includeProbes, forceUt, includeHidden).finally(() => { if (reading === pending) reading = undefined })
        reading = pending
      }
      return reading.then(result => canvasLedger && (canvasIncludeProbes !== includeProbes || canvasIncludeHidden !== includeHidden)
        ? buildCanvas(canvasLedger, result.syncedAt || clock(), includeProbes, canvasError, canvasCollisions, canvasLimits, includeHidden) : result)
    }
    function taskAction({ taskId, action, reason }: PluginRequestInput<'canvas.taskAction'>) {
      return interact('canvas/' + taskId, async () => {
        const task = canvas?.projects.flatMap(p => p.tasks).find(t => t.id === taskId)
        const client = canvasClient
        if (!client || mode === 'bots' || !task?.actions.includes(action)) throw new Error('任务状态已变化，请刷新后重试')
        if (action === 'defer') await client.deferTask(task.id)
        else if (action === 'cancel') await client.cancelTask(task.id, str(reason) || '用户在任务画布手动取消')
        else await client.setPaused(task.id, action === 'pause')
        kernelWrites++
        reading = undefined
        canvas = undefined
        canvasLedger = undefined
        refreshAfterAction()
        return {
          message: action === 'defer' ? '已排到队尾'
            : action === 'cancel' ? '已取消任务'
            : action === 'pause' ? '已暂停任务'
            : '已恢复任务'
        }
      })
    }
    function setConcurrency({ projectId, maxConcurrency }: PluginRequestInput<'canvas.setConcurrency'>) {
      const targetId = str(projectId)
      const value = Math.floor(Number(maxConcurrency))
      if (!targetId) throw new Error('请选择目标项目')
      if (!Number.isSafeInteger(value) || value < 1 || value > 8) throw new Error('并发数必须为 1 到 8 之间的整数')
      return interact('canvas/concurrency/' + targetId, async () => {
        const client = canvasClient ?? (mode === 'bots' ? undefined : await KernelClient.fromFile(kernelConfigPath, kernelFetch))
        if (!client || mode === 'bots') throw new Error('内核暂未连接，请刷新后重试')
        const res = await client.setConcurrency(targetId, value)
        for (const list of [canvasLedger?.projects, ledger?.projects]) {
          const hit = list?.find(p => p.id === targetId)
          if (hit) hit.maxConcurrency = res.maxConcurrency
        }
        const name = canvasLedger?.projects.find(p => p.id === targetId)?.name
          || ledger?.projects.find(p => p.id === targetId)?.name || targetId
        kernelWrites++
        reading = undefined
        canvas = undefined
        refreshAfterAction()
        postCanvasUpdated('concurrency')
        return { ...res, message: `已将 ${name} 并发调为 ${res.maxConcurrency}（即时生效）` }
      })
    }
    function batchDispatch(input: PluginRequestInput<'canvas.batchDispatch'>) {
      const projectId = str(input.projectId)
      if (!projectId) throw new Error('请先选择目标项目')
      return interact('canvas/dispatch/' + projectId, async () => {
        const client = canvasClient ?? (mode === 'bots' ? undefined : await KernelClient.fromFile(kernelConfigPath, kernelFetch))
        if (!client || mode === 'bots') throw new Error('内核暂未连接，请刷新后重试')
        const attachments = normalizeAttachments(input.attachments)
        if (input.mode === 'request') {
          const { combined: prompt } = resolveTextOrAttachments(input.prompt, attachments)
          const res = await client.submitRequest({ projectId, prompt, mode: 'auto' })
          kernelWrites++
          reading = undefined
          canvas = undefined
          canvasLedger = undefined
          refreshAfterAction()
          const count = res.taskIds.length
          return {
            count,
            taskIds: res.taskIds,
            message: count > 0 ? `已交给内核规划师自动拆解并入队 ${count} 条任务` : '已提交给内核规划师自动拆单入队'
          }
        }
        const rawTasks = Array.isArray(input.tasks) ? input.tasks : []
        const items = rawTasks
          .map(t => ({ title: str(t?.title), goal: str(t?.goal) }))
          .filter(t => t.title.length > 0)
        if (!items.length) {
          if (attachments.length > 0) {
            items.push({ title: defaultTitleFromAttachments(attachments), goal: '' })
          } else {
            throw new Error('请至少输入一条任务或添加附件')
          }
        }
        const sequential = input.sequential === true
        const kind = str(input.kind)
        const workflowMode: WorkflowMode | undefined = input.workflowMode === 'v0_direct' || input.workflowMode === 'v1_standard' || input.workflowMode === 'v2_guarded'
          ? input.workflowMode : undefined
        const verifyProfile: VerifyProfile | undefined = workflowMode
          ? (workflowMode === 'v0_direct' ? 'fast' : 'standard')
          : input.verifyProfile === 'fast' ? 'fast' : input.verifyProfile === 'standard' ? 'standard' : undefined
        const workspaceKind: WorkspaceKind | undefined = input.workspaceKind
          ?? (projectId === 'adhoc' ? 'scratch' : undefined)
        const joinTaskTitle = str(input.joinTaskTitle)
        const trimTitle = (raw: string) => raw.length <= 500 ? raw : raw.slice(0, 499).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'

        // Use V2 atomic DAG fanout when joinTaskTitle is specified (parallel) or adhoc batch with multiple tasks.
        if (!sequential && joinTaskTitle) {
          const fanoutItems = items.map(item => {
            const title = trimTitle(item.title)
            const goal = appendAttachments(item.goal || title, attachments)
            return {
              title,
              ...(workflowMode ? { workflowMode } : {}),
              ...(workspaceKind ? { workspaceKind } : {}),
              ...(verifyProfile ? { verifyProfile } : {}),
              spec: {
                goal,
                description: goal,
                ...(kind && kind !== 'auto' ? { kind } : {}),
                ...(verifyProfile ? { verifyProfile } : {}),
                ...(workflowMode ? { workflowMode } : {}),
                ...(workspaceKind ? { workspaceKind } : {})
              }
            }
          })
          const joinTitle = trimTitle(joinTaskTitle)
          const joinGoal = appendAttachments(joinTitle, attachments)
          const joinTask = {
            title: joinTitle,
            ...(workflowMode ? { workflowMode } : {}),
            ...(workspaceKind ? { workspaceKind } : {}),
            ...(verifyProfile ? { verifyProfile } : {}),
            spec: {
              goal: joinGoal,
              description: joinGoal,
              ...(kind && kind !== 'auto' ? { kind } : {}),
              ...(verifyProfile ? { verifyProfile } : {}),
              ...(workflowMode ? { workflowMode } : {}),
              ...(workspaceKind ? { workspaceKind } : {})
            }
          }
          try {
            const res = await client.fanoutWorkflow({ projectId, tasks: fanoutItems, joinTask })
            kernelWrites++
            reading = undefined
            canvas = undefined
            canvasLedger = undefined
            refreshAfterAction()
            const allIds = res.joinTaskId ? [...res.taskIds, res.joinTaskId] : res.taskIds
            return {
              count: allIds.length,
              taskIds: res.taskIds,
              joinTaskId: res.joinTaskId,
              batchId: res.batchId,
              message: `已原子扇出 ${res.taskIds.length} 条并行任务 + 1 条汇聚任务`
            }
          } catch (error) {
            // Gracefully degrade on legacy V1 kernel 404 by falling back to addTask + dependsOn join task.
            if (!(error instanceof KernelHttpError) || error.status !== 404) throw error
            const createdIds: string[] = []
            for (const item of fanoutItems) {
              const saved = await client.addTask({
                projectId,
                title: item.title,
                ...(verifyProfile ? { verifyProfile } : {}),
                ...(workflowMode ? { workflowMode } : {}),
                ...(workspaceKind ? { workspaceKind } : {}),
                spec: item.spec
              })
              createdIds.push(saved.id)
              if (ledger) ledger.tasks = [...ledger.tasks.filter(t => t.id !== saved.id), saved]
            }
            const joinSaved = await client.addTask({
              projectId,
              title: joinTitle,
              ...(verifyProfile ? { verifyProfile } : {}),
              ...(workflowMode ? { workflowMode } : {}),
              ...(workspaceKind ? { workspaceKind } : {}),
              spec: { ...joinTask.spec, dependsOn: createdIds }
            })
            if (ledger) ledger.tasks = [...ledger.tasks.filter(t => t.id !== joinSaved.id), joinSaved]
            kernelWrites++
            reading = undefined
            canvas = undefined
            canvasLedger = undefined
            refreshAfterAction()
            return {
              count: createdIds.length + 1,
              taskIds: createdIds,
              joinTaskId: joinSaved.id,
              degraded: true,
              message: `已兼容入队 ${createdIds.length} 条并行任务 + 1 条汇聚任务（需切流至编排器 V2 启用原子扇出）`
            }
          }
        }

        const createdIds: string[] = []
        let prevId = ''
        for (let i = 0; i < items.length; i++) {
          const item = items[i]
          const title = trimTitle(item.title)
          const goal = appendAttachments(item.goal || title, attachments)
          try {
            const saved = await client.addTask({
              projectId,
              title,
              ...(verifyProfile ? { verifyProfile } : {}),
              ...(workflowMode ? { workflowMode } : {}),
              ...(workspaceKind ? { workspaceKind } : {}),
              spec: {
                goal,
                description: goal,
                ...(kind && kind !== 'auto' ? { kind } : {}),
                ...(verifyProfile ? { verifyProfile } : {}),
                ...(workflowMode ? { workflowMode } : {}),
                ...(workspaceKind ? { workspaceKind } : {}),
                ...(sequential && prevId ? { dependsOn: [prevId] } : {})
              }
            })
            createdIds.push(saved.id)
            prevId = saved.id
            if (ledger) ledger.tasks = [...ledger.tasks.filter(t => t.id !== saved.id), saved]
          } catch (error) {
            if (createdIds.length > 0) {
              kernelWrites++
              reading = undefined
              canvas = undefined
              canvasLedger = undefined
              refreshAfterAction()
              throw new Error(`已入队 ${createdIds.length}/${items.length} 条，第 ${i + 1} 条失败：${errorText(error)}`)
            }
            throw error
          }
        }
        let joinTaskId: string | null = null
        if (sequential && joinTaskTitle && prevId) {
          const joinTitle = trimTitle(joinTaskTitle)
          const joinGoal = appendAttachments(joinTitle, attachments)
          const joinSaved = await client.addTask({
            projectId,
            title: joinTitle,
            ...(verifyProfile ? { verifyProfile } : {}),
            ...(workflowMode ? { workflowMode } : {}),
            ...(workspaceKind ? { workspaceKind } : {}),
            spec: {
              goal: joinGoal,
              description: joinGoal,
              ...(kind && kind !== 'auto' ? { kind } : {}),
              ...(verifyProfile ? { verifyProfile } : {}),
              ...(workflowMode ? { workflowMode } : {}),
              ...(workspaceKind ? { workspaceKind } : {}),
              dependsOn: [prevId]
            }
          })
          joinTaskId = joinSaved.id
          if (ledger) ledger.tasks = [...ledger.tasks.filter(t => t.id !== joinSaved.id), joinSaved]
        }
        kernelWrites++
        reading = undefined
        canvas = undefined
        canvasLedger = undefined
        refreshAfterAction()
        return {
          count: createdIds.length + (joinTaskId ? 1 : 0),
          taskIds: createdIds,
          ...(joinTaskId ? { joinTaskId } : {}),
          message: joinTaskId
            ? `已批量入队 ${createdIds.length} 条串行任务 + 1 条汇聚任务`
            : `已批量入队 ${createdIds.length} 条${sequential ? '串行' : '并行'}任务`
        }
      })
    }
    function quickAdd(input: PluginRequestInput<'canvas.quickAdd'>) {
      const projectId = str(input.projectId)
      if (!projectId) throw new Error('请先选择目标项目')
      const { text, attachments, combined } = resolveTextOrAttachments(input.title, input.attachments)
      const titleRaw = text || defaultTitleFromAttachments(attachments)
      const verifyProfile: VerifyProfile = input.verifyProfile === 'fast' ? 'fast' : 'standard'
      const urgent = input.urgent !== false
      return interact('canvas/quickAdd/' + projectId, async () => {
        const client = canvasClient ?? (mode === 'bots' ? undefined : await KernelClient.fromFile(kernelConfigPath, kernelFetch))
        if (!client || mode === 'bots') throw new Error('内核暂未连接，请刷新后重试')
        const existingTasks = (canvasLedger?.tasks ?? ledger?.tasks ?? []).filter(t =>
          t.projectId === projectId && ['queued', 'rework_queued'].includes(t.status))
        const maxPrio = existingTasks.reduce((max, t) => Math.max(max, Number(t.priority) || 0), 0)
        const priority = urgent ? Math.max(10, maxPrio + 1) : 0
        const title = titleRaw.length <= 500 ? titleRaw : titleRaw.slice(0, 499).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'
        const saved = await client.addTask({
          projectId,
          title,
          priority,
          verifyProfile,
          spec: { goal: combined, description: combined, verifyProfile }
        })
        if (ledger) ledger.tasks = [...ledger.tasks.filter(t => t.id !== saved.id), saved]
        kernelWrites++
        reading = undefined
        canvas = undefined
        canvasLedger = undefined
        refreshAfterAction()
        const profileLabel = verifyProfile === 'fast' ? '轻量快速' : '标准重甲'
        return {
          taskId: saved.id,
          priority: saved.priority,
          verifyProfile,
          message: `已插入队头（${profileLabel}，优先级 ${saved.priority}）`
        }
      })
    }

    function extractTailLines(raw: Row, maxLines = 30): string[] {
      const collected: string[] = []
      const pushLines = (text: string) => {
        for (const line of stripAnsi(text).split('\n')) {
          const trimmed = line.trimEnd()
          if (trimmed.trim()) collected.push(trimmed)
        }
      }
      const transcript = object(raw.transcript)
      const messages = rows(transcript.messages)
      for (const msg of messages) {
        const role = str(msg.role)
        if (!['assistant', 'system', 'tool'].includes(role)) continue
        const blocks = rows(msg.blocks)
        if (blocks.length) {
          for (const block of blocks) {
            if (block.type === 'text' && str(block.text)) pushLines(str(block.text))
            else if (block.type === 'tool-result' && str(block.output)) pushLines(str(block.output))
            else if (block.type === 'tool-use' && str(block.name)) pushLines(`[工具] ${str(block.name)}`)
          }
        } else if (str(msg.text) || str(msg.content)) {
          pushLines(str(msg.text) || str(msg.content))
        }
      }
      const term = object(raw.terminal)
      if (Array.isArray(term.tail)) {
        for (const entry of term.tail) {
          const t = typeof entry === 'string' ? entry : str(object(entry).text) || str(object(entry).content)
          if (t) pushLines(t)
        }
      }
      if (Array.isArray(term.lines)) {
        for (const entry of term.lines) {
          const t = typeof entry === 'string' ? entry : str(object(entry).text) || str(object(entry).content)
          if (t) pushLines(t)
        }
      }
      for (const key of ['text', 'output', 'content'] as const) {
        if (str(term[key])) pushLines(str(term[key]))
      }
      if (!collected.length && str(raw.output)) pushLines(str(raw.output))
      return collected.slice(-maxLines)
    }

    function isProtectedBotWorkspace(workspaceId: string): boolean {
      if (!workspaceId) return false
      if (/^folder:/i.test(workspaceId)) return true
      const activeWorktrees = canvasWorktreesCache ?? source.worktrees
      const hit = activeWorktrees.find(w => str(w.worktreeId) === workspaceId || str(w.id) === workspaceId)
      if (hit && isBotHomeWorktree(hit)) return true
      return /[\\/]\.orca[\\/]bots(?:[\\/]|$)/i.test(workspaceId)
    }

    async function taskLogs(input: PluginRequestInput<'canvas.taskLogs'>) {
      const fetchedAt = clock()
      const taskId = str(input.taskId)
      const task = canvas?.projects.flatMap(p => p.tasks).find(t => t.id === taskId)
      const dispatchId = task?.dispatchId || str(input.dispatchId)
      const workspace = task?.workspace || str(input.workspace)
      const protectedBotHome = isProtectedBotWorkspace(workspace)
      let terminalHandle = !protectedBotHome ? (task?.terminalHandle || str(input.terminalHandle)) : ''

      if (dispatchId && !simulated) {
        try {
          const raw = await deliver(['orchestration', 'worker-read', '--dispatch', dispatchId, '--limit', '120', '--json'])
          const lines = extractTailLines(raw, 30)
          if (lines.length) return { lines, source: 'worker' as const, fetchedAt }
        } catch {
          // Degrade safely to terminal or event summary.
        }
      }

      if (!terminalHandle && workspace && !protectedBotHome && !simulated && task?.source === 'session') {
        try {
          const selector = workspace.includes('::') ? 'id:' + workspace : 'name:' + workspace
          const listed = await deliver(['terminal', 'list', '--worktree', selector, '--limit', '5', '--json'])
          const terms = rows(listed.terminals)
          const live = terms.find(t => str(t.status).toLowerCase() === 'running') ?? terms[0]
          terminalHandle = str(live?.handle)
        } catch {
          // Ignore if worktree has no live terminals.
        }
      }

      if (terminalHandle && !protectedBotHome && !simulated) {
        try {
          const raw = await deliver(['terminal', 'read', '--terminal', terminalHandle, '--limit', '120', '--json'])
          const lines = extractTailLines(raw, 30)
          if (lines.length) return { lines, source: 'terminal' as const, fetchedAt }
        } catch {
          // Degrade safely to event summary.
        }
      }

      // Assemble factual fallback summary from kernel verification commands, checks, and recent events.
      const fallback: string[] = []
      if (task?.commandStats?.items.length) {
        for (const cmd of task.commandStats.items) {
          const statusTxt = cmd.timedOut ? '超时' : cmd.ok ? (cmd.testsExecuted ? `通过 (${cmd.testsExecuted} 测)` : '通过') : `失败 (exit=${cmd.exitCode ?? '?'})`
          fallback.push(`$ ${cmd.command} -> ${statusTxt}`)
        }
      }
      if (task?.checks?.length) {
        for (const chk of task.checks) {
          fallback.push(`[关口:${chk.label}] ${chk.status}${chk.detail ? ' - ' + chk.detail : ''}`)
        }
      }
      const eventSource = task?.timeline?.length ? task.timeline : task?.events ?? []
      for (const ev of [...eventSource].reverse()) {
        const ts = ev.at ? new Date(ev.at).toTimeString().slice(0, 8) : '--:--:--'
        fallback.push(`[${ts}] ${ev.text}`)
      }
      if (!fallback.length && task?.microActions?.length) {
        for (const m of [...task.microActions].reverse()) {
          const ts = m.at ? new Date(m.at).toTimeString().slice(0, 8) : '--:--:--'
          fallback.push(`[${ts}] ${m.text}`)
        }
      }
      if (fallback.length) {
        return {
          lines: fallback.slice(-30),
          source: 'events' as const,
          message: '当前展示内核事件与验货输出摘要（无独立实时终端流）',
          fetchedAt
        }
      }
      return {
        lines: [],
        source: 'unavailable' as const,
        message: '暂未采集到实时终端输出，可点击「跳工作区」直接查看。',
        fetchedAt
      }
    }

    async function resolveCanvasClient(): Promise<KernelClient | undefined> {
      if (mode === 'bots') return undefined
      if (canvasClient) return canvasClient
      if (kernelClient) return kernelClient
      try {
        return await KernelClient.fromFile(kernelConfigPath, kernelFetch)
      } catch {
        return undefined
      }
    }

    async function getPolicy() {
      if (mode === 'bots') return { supported: false, message: '当前仅使用机器人数据，策略需在内核模式启用' }
      const client = await resolveCanvasClient()
      if (!client) return { supported: false, message: '编排内核暂未连接' }
      try {
        const policy = await client.getPolicy()
        return { supported: true, policy }
      } catch (error) {
        if (error instanceof KernelHttpError && error.status === 404) {
          return { supported: false, message: '需切流至编排器 V2 启用' }
        }
        throw error
      }
    }

    function updatePolicy(input: PluginRequestInput<'canvas.updatePolicy'>) {
      return interact('canvas/policy', async () => {
        if (mode === 'bots') throw new Error('当前仅使用机器人数据，无法修改内核策略')
        const client = await resolveCanvasClient()
        if (!client) throw new Error('内核暂未连接，请刷新后重试')
        const patch: PluginRequestInput<'canvas.updatePolicy'> = {}
        if (input.trustMode !== undefined) {
          if (!['trusted-fast', 'balanced', 'strict-unattended'].includes(input.trustMode)) {
            throw new Error('不支持的信任档位')
          }
          patch.trustMode = input.trustMode
        }
        if (input.defaultProjectConcurrency !== undefined) {
          const conc = Math.floor(Number(input.defaultProjectConcurrency))
          if (!Number.isSafeInteger(conc) || conc < 1 || conc > 6) {
            throw new Error('默认并发数必须为 1 到 6 之间的整数')
          }
          patch.defaultProjectConcurrency = conc
        }
        if (input.targets !== undefined) patch.targets = input.targets
        if (input.riskPaths !== undefined) {
          patch.riskPaths = [...new Set(input.riskPaths.map(p => str(p)).filter(Boolean))]
        }
        if (input.reason !== undefined && str(input.reason)) patch.reason = str(input.reason)
        try {
          const policy = await client.updatePolicy(patch)
          postCanvasUpdated('policy', policy)
          return { supported: true, policy, message: '权限策略已更新并即时生效' }
        } catch (error) {
          if (error instanceof KernelHttpError && error.status === 404) {
            return { supported: false, message: '需切流至编排器 V2 启用' }
          }
          throw error
        }
      })
    }

    async function taskSignals(input: PluginRequestInput<'canvas.taskSignals'>) {
      const taskId = str(input.taskId)
      if (!taskId) return { supported: false, signals: [], message: '缺少任务编号' }
      const task = canvas?.projects.flatMap(p => p.tasks).find(t => t.id === taskId)
      if (task && task.source && task.source !== 'kernel') {
        return { supported: false, signals: [], message: '非内核任务暂不记录内核信号' }
      }
      const client = await resolveCanvasClient()
      if (!client) return { supported: false, signals: [], message: '内核暂未连接' }
      try {
        const signals = await client.listTaskSignals(taskId)
        signals.sort((a, b) => b.createdAt - a.createdAt)
        return { supported: true, signals }
      } catch (error) {
        if (error instanceof KernelHttpError && error.status === 404) {
          return { supported: false, signals: [], message: '需切流至编排器 V2 启用' }
        }
        throw error
      }
    }

    function cancelTask(input: PluginRequestInput<'canvas.cancelTask'>) {
      const taskId = str(input.taskId)
      if (!taskId) throw new Error('缺少目标任务标识')
      return interact('canvas/cancel/' + taskId, async () => {
        const client = await resolveCanvasClient()
        if (!client || mode === 'bots') throw new Error('内核暂未连接，请刷新后重试')
        const reason = str(input.reason) || '用户在指挥舱手动强停'
        try {
          const res = await client.cancelTask(taskId, reason)
          kernelWrites++
          reading = undefined
          canvas = undefined
          canvasLedger = undefined
          refreshAfterAction()
          const sec = (res.elapsedMs / 1000).toFixed(1)
          const parts = [
            '已强停',
            '进程组已清',
            res.lockReleased ? '锁已释放' : '锁待人工复核',
            res.worktreePreserved ? '现场已保留' : '现场已清理',
            sec + 's'
          ]
          return { ...res, message: parts.join(' · ') }
        } catch (error) {
          if (error instanceof KernelHttpError && (error.status === 404 || error.status === 409)) {
            throw new Error(error.status === 409
              ? '当前运行的是旧版 V1 内核，运行态一键强停需切流至编排器 V2 启用'
              : '未找到该任务或接口需切流至编排器 V2 启用')
          }
          throw error
        }
      })
    }

    function reprioritizeTask(input: PluginRequestInput<'canvas.reprioritizeTask'>) {
      const taskId = str(input.taskId)
      if (!taskId) throw new Error('缺少目标任务标识')
      return interact('canvas/reprioritize/' + taskId, async () => {
        const client = await resolveCanvasClient()
        if (!client || mode === 'bots') throw new Error('内核暂未连接，请刷新后重试')
        const { lane } = input
        if (lane !== undefined && (!(await client.health()).expressLimits || (lane !== 'normal' && lane !== 'express'))) {
          throw new Error('当前内核未启用急诊通道')
        }
        const payload = {
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(lane !== undefined ? { lane } : {}),
          ...(lane === 'express' && input.demoteActiveExpress === true && { demoteActiveExpress: true }),
          ...(input.pinToTop !== undefined ? { pinToTop: input.pinToTop } : lane !== 'normal' ? { pinToTop: true } : {})
        }
        try {
          const res = await client.reprioritizeTask(taskId, payload)
          kernelWrites++
          reading = undefined
          canvas = undefined
          canvasLedger = undefined
          refreshAfterAction()
          return {
            ...res,
            message: lane === 'express' ? '已急诊置顶' : lane === 'normal' ? '已取消急诊'
              : res.position === 1 ? '已置顶至队列第 1 位' : `已调整至队列第 ${res.position} 位`
          }
        } catch (error) {
          if (error instanceof KernelHttpError && error.expressConflict) {
            return { ...error.expressConflict, message: '急诊槽已被占用' }
          }
          if (error instanceof KernelHttpError && error.status === 404) {
            throw new Error('排队置顶需切流至编排器 V2 启用')
          }
          throw error
        }
      })
    }

    async function projectRules(input: PluginRequestInput<'canvas.projectRules'>) {
      const projectId = str(input.projectId)
      if (!projectId) return { supported: false, rules: [], message: '缺少项目标识' }
      const client = await resolveCanvasClient()
      if (!client) return { supported: false, rules: [], message: '内核暂未连接' }
      try {
        const rules = await client.listProjectRules(projectId)
        rules.sort((a, b) => b.createdAt - a.createdAt)
        return { supported: true, rules }
      } catch (error) {
        if (error instanceof KernelHttpError && error.status === 404) {
          return { supported: false, rules: [], message: '需切流至编排器 V2 启用' }
        }
        throw error
      }
    }

    function addProjectRule(input: PluginRequestInput<'canvas.addProjectRule'>) {
      const projectId = str(input.projectId)
      if (!projectId) throw new Error('缺少项目标识')
      const ruleText = nonempty(input.rule)
      return interact('canvas/rule/' + projectId, async () => {
        const client = await resolveCanvasClient()
        if (!client || mode === 'bots') throw new Error('内核暂未连接，请刷新后重试')
        try {
          const saved = await client.addProjectRule(projectId, {
            rule: ruleText,
            ...(input.taskId ? { taskId: str(input.taskId) } : {}),
            source: 'cockpit'
          })
          return { supported: true, rule: saved, message: '已沉淀为项目短规则' }
        } catch (error) {
          if (error instanceof KernelHttpError && error.status === 404) {
            return { supported: false, message: '需切流至编排器 V2 启用' }
          }
          throw error
        }
      })
    }

    async function taskArtifacts(input: PluginRequestInput<'canvas.taskArtifacts'>) {
      const taskId = str(input.taskId)
      if (!taskId) return { supported: false, artifacts: [], message: '缺少任务编号' }
      const task = canvas?.projects.flatMap(p => p.tasks).find(t => t.id === taskId)
      if (task && task.source && task.source !== 'kernel') {
        return { supported: false, artifacts: [], message: '非内核任务无结构化交付产物' }
      }
      const client = await resolveCanvasClient()
      if (!client) return { supported: false, artifacts: [], message: '内核暂未连接' }
      try {
        const artifacts = await client.listTaskArtifacts(taskId)
        artifacts.sort((a, b) => b.createdAt - a.createdAt)
        return { supported: true, artifacts }
      } catch (error) {
        if (error instanceof KernelHttpError && error.status === 404) {
          return { supported: false, artifacts: [], message: '需切流至编排器 V2 启用' }
        }
        throw error
      }
    }

    function resolveUsageTimeRange(input?: { range?: string; since?: number | string; until?: number | string }) {
      if (input?.since !== undefined && input.since !== '') {
        return { since: input.since, ...(input.until !== undefined && input.until !== '' ? { until: input.until } : {}) }
      }
      const now = clock()
      const range = input?.range
      if (range === 'today') {
        const start = new Date(now)
        start.setHours(0, 0, 0, 0)
        return { since: start.getTime() }
      }
      if (range === '7d') return { since: now - 7 * 86400000 }
      if (range === '30d') return { since: now - 30 * 86400000 }
      return {}
    }

    function formatReportTimestamp(ts: number): string {
      const d = new Date(ts)
      const p = (n: number) => String(n).padStart(2, '0')
      return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
    }

    function countExportRows(format: 'csv' | 'json', content: string): number {
      const cleaned = content.replace(/^\uFEFF/, '').trim()
      if (!cleaned) return 0
      if (format === 'csv') {
        const lines = cleaned.split(/\r?\n/).filter(line => line.trim().length > 0)
        return Math.max(0, lines.length - 1)
      }
      try {
        const parsed = JSON.parse(cleaned)
        if (Array.isArray(parsed)) return parsed.length
        const obj = object(parsed)
        for (const key of ['steps', 'rows', 'items', 'records', 'entries'] as const) {
          if (Array.isArray(obj[key])) return obj[key].length
        }
        return Object.keys(obj).length ? 1 : 0
      } catch {
        return 0
      }
    }

    async function getTaskUsage(input: PluginRequestInput<'canvas.getTaskUsage'>) {
      const taskId = str(input.taskId)
      if (!taskId) return { supported: false, steps: [], anomalies: [], message: '缺少任务编号' }
      const task = canvas?.projects.flatMap(p => p.tasks).find(t => t.id === taskId)
      if (task && task.source && task.source !== 'kernel') {
        return { supported: false, steps: [], anomalies: [], message: '非内核任务暂无分步 Token 用量' }
      }
      const client = await resolveCanvasClient()
      if (!client) return { supported: false, steps: [], anomalies: [], message: '内核暂未连接' }
      try {
        const usage = await client.getTaskUsage(taskId)
        return { supported: true, ...usage }
      } catch (error) {
        if (error instanceof KernelHttpError && error.status === 404) {
          return { supported: false, steps: [], anomalies: [], message: '当前内核暂未启用分步 Token 账本' }
        }
        if (error instanceof Error && /连不上|配置/.test(error.message)) {
          return { supported: false, steps: [], anomalies: [], message: error.message }
        }
        throw error
      }
    }

    async function getUsageAnalytics(input?: PluginRequestInput<'canvas.getUsageAnalytics'>) {
      if (mode === 'bots') {
        return {
          supported: false, byStage: [], byRole: [], byModel: [], byProject: [], topTasks: [], anomalies: [],
          message: '当前仅使用机器人数据，Token 用量分析需在内核模式启用'
        }
      }
      const client = await resolveCanvasClient()
      if (!client) {
        return {
          supported: false, byStage: [], byRole: [], byModel: [], byProject: [], topTasks: [], anomalies: [],
          message: '内核暂未连接'
        }
      }
      const timeRange = resolveUsageTimeRange(input)
      try {
        const data = await client.getUsageAnalytics({
          ...timeRange,
          ...(input?.projectId ? { projectId: str(input.projectId) } : {}),
          ...(input?.stage ? { stage: str(input.stage) } : {}),
          ...(input?.role ? { role: str(input.role) } : {}),
          ...(input?.model ? { model: str(input.model) } : {}),
          ...(input?.recalc ? { recalc: true } : {})
        })
        return { supported: true, ...data }
      } catch (error) {
        if (error instanceof KernelHttpError && error.status === 404) {
          return {
            supported: false, byStage: [], byRole: [], byModel: [], byProject: [], topTasks: [], anomalies: [],
            message: '当前内核暂未启用 Token 用量分析'
          }
        }
        if (error instanceof Error && /连不上|配置/.test(error.message)) {
          return {
            supported: false, byStage: [], byRole: [], byModel: [], byProject: [], topTasks: [], anomalies: [],
            message: error.message
          }
        }
        throw error
      }
    }

    function exportUsage(input: PluginRequestInput<'canvas.exportUsage'>) {
      const format: 'csv' | 'json' = input.format === 'json' ? 'json' : 'csv'
      return interact('canvas/exportUsage/' + format, async () => {
        if (mode === 'bots') {
          return { supported: false, format, message: '当前仅使用机器人数据，导出需在内核模式启用' }
        }
        const client = await resolveCanvasClient()
        if (!client) return { supported: false, format, message: '内核暂未连接，暂无法导出' }
        const timeRange = resolveUsageTimeRange(input)
        try {
          let content = await client.exportUsage({
            format,
            ...timeRange,
            ...(input.projectId ? { projectId: str(input.projectId) } : {})
          })
          content = stripCostFieldsFromExport(format, content)
          if (format === 'csv' && !content.startsWith('\uFEFF')) content = '\uFEFF' + content
          const rowCount = countExportRows(format, content)
          const filename = `token-usage-${formatReportTimestamp(clock())}.${format}`
          const targetPath = join(usageReportDir, filename)
          mkdirSync(usageReportDir, { recursive: true })
          writeFileSync(targetPath, content, 'utf8')
          const includeContent = content.length <= 5 * 1024 * 1024
          return {
            supported: true,
            format,
            path: targetPath,
            filename,
            rows: rowCount,
            ...(includeContent ? { content } : {}),
            message: `已导出 ${rowCount} 行至 ${targetPath}`
          }
        } catch (error) {
          if (error instanceof KernelHttpError && error.status === 404) {
            return { supported: false, format, message: '当前内核暂未启用用量导出接口' }
          }
          if (error instanceof Error && /连不上|配置/.test(error.message)) {
            return { supported: false, format, message: error.message }
          }
          throw error
        }
      })
    }

    function steerTask(input: PluginRequestInput<'canvas.steerTask'>) {
      const taskId = str(input.taskId)
      if (!taskId) throw new Error('缺少目标任务标识')
      const modeOpt = input.mode || 'steer'
      const interruptVerify = input.interruptVerify === true || modeOpt === 'stop_verify'
      const saveAsRule = input.saveAsRule === true
      return interact('canvas/steer/' + taskId, async () => {
        if (modeOpt === 'clear_rework_guide') {
          delete reworkGuides[taskId]
          await enqueueWrite(persistReworkGuides)
          canvas = undefined
          void publish().catch(() => {})
          return { message: '已清除下轮返工指引', mode: 'clear_rework_guide', savedGuide: null }
        }
        const task = canvas?.projects.flatMap(p => p.tasks).find(t => t.id === taskId)
        const ledgerTask = canvasLedger?.tasks.find(t => t.id === taskId) ?? ledger?.tasks.find(t => t.id === taskId)
        const isKernelTask = task ? (!task.source || task.source === 'kernel') : Boolean(ledgerTask)
        const ruleProjectId = str(input.projectId) || task?.projectId || ledgerTask?.projectId || ''

        const maybeSaveRule = async (client: KernelClient | undefined, ruleText: string) => {
          if (!saveAsRule || !ruleText.trim() || !ruleProjectId || !client) return {}
          try {
            await client.addProjectRule(ruleProjectId, { rule: ruleText.trim(), taskId, source: 'steer' })
            return { ruleSaved: true, ruleMessage: '已同步沉淀为项目短规则' }
          } catch {
            // Never fail the primary Steer action when rule persistence returns 404 or transient error.
            return { ruleSaved: false, ruleMessage: '短规则沉淀暂未生效（需切流至编排器 V2 启用）' }
          }
        }

        const attachments = normalizeAttachments(input.attachments)

        // Local rework guide (explicit modeOpt === 'rework_guide' or verifying/reviewing without interruptVerify)
        if (modeOpt === 'rework_guide') {
          const { text, combined } = resolveTextOrAttachments(input.text, attachments)
          const savedGuide: CanvasReworkGuide = { text: short(combined, 4000), updatedAt: clock() }
          reworkGuides[taskId] = savedGuide
          await enqueueWrite(persistReworkGuides)
          canvas = undefined
          void publish().catch(() => {})
          const ruleRes = await maybeSaveRule(isKernelTask ? await resolveCanvasClient() : undefined, text)
          return {
            message: ruleRes.ruleSaved
              ? '已挂为下轮返工指引，并已沉淀为项目短规则'
              : '已挂为下轮返工指引（若本次验货未过，拍板时可一键带入）',
            mode: 'rework_guide',
            savedGuide,
            ...ruleRes
          }
        }

        // V2 Kernel Steer & Stop-Verify path (direct POST /api/tasks/:id/steer, graceful fallback on V1 404)
        if (isKernelTask && mode !== 'bots') {
          const client = await resolveCanvasClient()
          if (interruptVerify) {
            const rawText = str(input.text)
            const msgText = attachments.length
              ? appendAttachments(rawText || '立即停验并置顶返工', attachments)
              : (rawText || '立即停验并置顶返工')
            if (client) {
              try {
                const res = await client.steerTask(taskId, { message: msgText, mode: 'steer', interruptVerify: true })
                const ruleRes = await maybeSaveRule(client, rawText)
                kernelWrites++
                reading = undefined
                canvas = undefined
                canvasLedger = undefined
                refreshAfterAction()
                return {
                  message: ruleRes.ruleSaved
                    ? '已立刻停验并置顶进入返工队列，并已沉淀为项目短规则'
                    : '已立刻停验并置顶进入返工队列',
                  mode: 'stop_verify',
                  signalId: res.signalId,
                  interruptVerify: true,
                  ...ruleRes
                }
              } catch (error) {
                if (error instanceof KernelHttpError && error.status === 404) {
                  throw new Error('当前内核为旧版 V1，暂不支持安全强停验货（需切流至编排器 V2 启用）；请改用「挂为下轮返工指引」')
                }
                throw error
              }
            }
            throw new Error('当前内核验货持租锁，外部接口暂不支持安全强停；请改用「挂为下轮返工指引」')
          }

          const { text, combined } = resolveTextOrAttachments(input.text, attachments)
          if (task && (task.status === 'verifying' || task.status === 'reviewing') && !interruptVerify && input.mode === undefined) {
            const savedGuide: CanvasReworkGuide = { text: short(combined, 4000), updatedAt: clock() }
            reworkGuides[taskId] = savedGuide
            await enqueueWrite(persistReworkGuides)
            canvas = undefined
            void publish().catch(() => {})
            const ruleRes = await maybeSaveRule(client, text)
            return {
              message: ruleRes.ruleSaved
                ? '已挂为下轮返工指引，并已沉淀为项目短规则'
                : '已挂为下轮返工指引（若本次验货未过，拍板时可一键带入）',
              mode: 'rework_guide',
              savedGuide,
              ...ruleRes
            }
          }

          const kernelMode: 'follow_up' | 'steer' = modeOpt === 'follow_up'
            ? 'follow_up'
            : input.interrupt === true ? 'steer' : 'follow_up'
          if (client) {
            try {
              const res = await client.steerTask(taskId, { message: combined, mode: kernelMode, interruptVerify: false })
              const ruleRes = await maybeSaveRule(client, text)
              const baseMsg = kernelMode === 'steer'
                ? '已发送【立刻打断改向】Steer 信号'
                : '已发送【温和插话（不打断）】Steer 信号'
              return {
                message: ruleRes.ruleSaved ? `${baseMsg}，并已沉淀为项目短规则` : baseMsg,
                mode: kernelMode,
                signalId: res.signalId,
                interruptVerify: false,
                ...ruleRes
              }
            } catch (error) {
              // V1 kernel 404 -> gracefully fall back to dispatchId / terminal channel below.
              if (!(error instanceof KernelHttpError) || error.status !== 404) throw error
            }
          }
        }

        const { combined: text } = resolveTextOrAttachments(input.text, attachments)
        if (!task) throw new Error('任务状态已变化，请刷新后重试')
        const interrupt = input.interrupt === true

        // 1. Live dispatchId (legacy V1 kernel fallback or Bot Worker)
        if (task.dispatchId) {
          const args = [
            'orchestration', 'send',
            '--to', 'dispatch:' + task.dispatchId,
            ...(interrupt ? ['--interrupt'] : ['--delivery', 'queue']),
            '--subject', '主人中途 Steer 纠偏',
            '--body', text,
            '--json'
          ]
          if (!simulated) await deliver(args)
          return {
            message: interrupt ? '已发送【立刻打断改向】Steer 指令' : '已发送【温和插话（不打断）】Steer 指令',
            mode: interrupt ? 'interrupt' : 'queue',
            degraded: isKernelTask || undefined
          }
        }

        if (task.botName) {
          const projectName = canvas?.projects.find(project => project.id === task.projectId)?.name || task.projectId
          const item = task.itemNumber
          await send(task.botName, '主人中途 Steer 纠偏 · ' + task.title,
            '项目「' + projectName + '」的任务「' + task.title + '」' + (item ? '，待办 #' + item : '') + '。\n' + text +
            '\n请直接通知对应 worker。' + (item ? '请用 orca bot item comment ' + item + ' 记录纠偏要求。' : ''))
          return { message: '已向「' + BACKGROUND_CHAT_TITLE + '」发送 Steer 纠偏指引', mode: 'bot_chat' }
        }

        // 2. Standalone local session with terminal handle (strictly never type into Bot home terminals)
        const protectedBotHome = isProtectedBotWorkspace(task.workspace || '')
        if (task.terminalHandle && !protectedBotHome) {
          const args = [
            'terminal', 'send',
            '--terminal', task.terminalHandle,
            '--text', text,
            '--enter',
            ...(interrupt ? ['--interrupt'] : []),
            '--json'
          ]
          if (!simulated) await deliver(args)
          return {
            message: interrupt ? '已向终端发送【立刻打断】Steer 指令' : '已向终端发送 Steer 指令',
            mode: interrupt ? 'terminal_interrupt' : 'terminal'
          }
        }

        // 3. Standalone local structured agent session (orca_session_id:...)
        if (task.sessionAddress && task.sessionAddress.startsWith('orca_session_id:') && !protectedBotHome) {
          const args = ['agent', 'send', task.sessionAddress, text, ...(interrupt ? ['--now'] : []), '--json']
          if (!simulated) await deliver(args)
          return {
            message: interrupt ? '已向会话发送【立刻打断改向】指令' : '已向活跃会话发送纠偏指令',
            mode: interrupt ? 'agent_now' : 'agent'
          }
        }

        throw new Error('该任务当前没有可触达的活跃通道（无 dispatchId、终端句柄或关联对话）')
      })
    }

    function openWorkspace(input: PluginRequestInput<'canvas.openWorkspace'>) {
      return interact('canvas/workspace/' + input.taskId, async () => {
        const branch = str(input.branch)
        const dispatchId = str(input.dispatchId)
        const workspace = str(input.workspace)
        const activeWorktrees = canvasWorktreesCache ?? source.worktrees
        const matchedTree = activeWorktrees.find(tree => {
          const id = str(tree.id) || str(tree.worktreeId)
          const treeBranch = str(tree.branch)
          const treeName = str(tree.displayName)
          return (workspace && (id === workspace || treeName === workspace)) ||
            (branch && treeBranch === branch)
        })
        const selector = matchedTree
          ? (str(matchedTree.id) ? 'id:' + str(matchedTree.id) : str(matchedTree.branch) ? 'branch:' + str(matchedTree.branch) : '')
          : workspace && workspace.includes('::') ? 'id:' + workspace
          : branch ? 'branch:' + branch : ''
        const detail = [branch && ('分支 ' + branch), dispatchId && ('派发 ' + dispatchId), workspace && ('工作区 ' + workspace)].filter(Boolean).join(' · ')
        if (selector && !simulated) {
          try {
            await deliver(['worktree', 'activate', '--worktree', selector, '--json'])
            return { opened: true, ...(detail ? { detail } : {}), message: '已打开任务工作区' }
          } catch {
            // Safe degradation for remote/WSL worktrees or already-cleaned worktrees.
          }
        }
        if (simulated && selector) {
          return { opened: true, ...(detail ? { detail } : {}), message: '已打开任务工作区' }
        }
        return {
          opened: false,
          ...(detail ? { detail } : {}),
          message: detail ? `暂无法直接唤起本地工作区（${detail}）` : '该任务暂无可唤起的本地工作区'
        }
      })
    }
    async function openQueue(input?: PluginRequestInput<'canvas.openQueue'>): Promise<{ message: string; opened: boolean; focused: boolean }> {
      const targetId = str(input?.decisionId)
      const itemNumber = typeof input?.itemNumber === 'number' && Number.isSafeInteger(input.itemNumber) && input.itemNumber > 0 ? input.itemNumber : 0
      const targetBot = str(input?.botName)

      // UT needs_you items live in bot:UT rather than bot:项目's queue — open bot:UT directly.
      if (targetBot === UT_BOT && !targetId) {
        if (!simulated) {
          try {
            const res = await deliver(['bot', 'chats', '--bot', UT_BOT, '--json'])
            const utHome = homeChatFor(rows(res.chats), UT_BOT, UT_BOT)
            if (utHome) {
              await deliver(['bot', 'chats', 'open', utHome, '--bot', UT_BOT, '--focus', '--json'])
              return { message: '已打开个人对话处理待拍板事项', opened: true, focused: true }
            }
          } catch { /* fall back to opening queue panel */ }
        }
      }

      let focused = false
      const focusKey = targetId || (itemNumber && targetBot ? 'bot:' + targetBot + ':' + itemNumber : '')
      if (focusKey) {
        focusedDecisionId = focusKey
        if (targetId) {
          delete state.tailOrder['kernel/' + targetId]
          if (snapshot.backgroundRepair?.some(c => c.decisionId === targetId)) {
            state.takenOverDecisions ??= {}
            state.takenOverDecisions[targetId] = clock()
          }
        }
        else if (itemNumber && targetBot) delete state.tailOrder[itemKey(itemNumber, targetBot, bot)]
        const existsInQueue = snapshot.activeQueue.some(c =>
          (targetId && c.decisionId === targetId) ||
          (itemNumber && c.source === 'bot' && c.number === itemNumber && (!targetBot || c.botName === targetBot))
        ) || Boolean(targetId && snapshot.backgroundRepair?.some(c => c.decisionId === targetId))
        focused = true
        if (existsInQueue) {
          await publish(true)
        } else {
          refreshAfterAction()
        }
      }
      const targetTab = input?.tab === 'models' || input?.tab === 'projects' || input?.tab === 'queue' ? input.tab : undefined
      try {
        postPanel('queue.focus', {
          ...(targetId ? { decisionId: targetId } : {}),
          ...(targetTab ? { tab: targetTab } : {})
        })
      }
      catch (error) { if (!stopped) orca.log('队列聚焦推送失败：' + errorText(error)) }

      let opened = true
      if (!simulated) {
        try {
          await deliver(['plugin', 'open', 'local.project-queue', '--panel', 'project-queue', '--json'])
        } catch (error) {
          opened = false
          if (!stopped) orca.log('跨面板打开队列降级：' + errorText(error))
        }
      }
      const message = opened
        ? (focusKey ? '已定位该决策卡，可直接在队列拍板' : '已打开项目待处理队列')
        : (focusKey ? '已定位该决策卡，请点顶栏「项目待处理队列」直接拍板' : '已切好队列视图，请点顶栏「项目待处理队列」查看')
      return { message, opened, focused }
    }

    loadLayerConfig()
    if (!simulated) applyProjectGroupsConfig()
    const { snapshot: initialSnapshot } = aggregate(
      source, state, clock(),
      simulated ? path => Array.isArray(fixture.rules) && fixture.rules.includes(path) : hasRules,
      bot, itemsComplete, projectGroups, projectStages, staleDays, projectArchived,
      { botLayers, modelConfig, useBots: mode !== 'kernel', watchdogRunning: false }
    )
    initialSnapshot.initialTab = initialTab
    initialSnapshot.warnings = modelWarning ? [modelWarning] : []
    initialSnapshot.modelCatalog = catalog
    initialSnapshot.stallReport = stallReport
    initialSnapshot.modelIssues = findModelIssues(modelConfig, catalog)
    initialSnapshot.layerEngines = botLayers.map((layer): LayerEngine =>
      !layer.exists ? describeEngine(layer.name, layer.agent, null, '待创建', catalog)
        : describeEngine(layer.name, layer.agent, null, '正在读取', catalog)
    )
    initialSnapshot.revision = 0
    snapshot = initialSnapshot

    if (stopped) return
    subscriptions.push(
      handlePanel('attachments.save', input => saveAttachment(input, { rootDir: attachmentsRoot })),
      handlePanel('attachments.saveChunk', attachmentUploads.saveChunk),
      handlePanel('attachments.cancelUpload', input => ({ cancelled: attachmentUploads.cancel(input?.uploadId) })),
      handlePanel('polling.visibility', (input, { panel }) => {
        if (input?.visible === true) visiblePanels.set(panel.id, clock() + PANEL_VISIBILITY_LEASE_MS)
        else visiblePanels.delete(panel.id)
        return null
      }),
      handlePanel('canvas.getState', async input => {
        const includeProbes = input?.includeProbes === true
        const includeHidden = input?.includeHidden === true
        if (canvas && clock() - canvas.syncedAt < 3000) {
          return canvasTransport.send(await withUsage((canvasIncludeProbes === includeProbes && canvasIncludeHidden === includeHidden) || !canvasLedger
            ? canvas : buildCanvas(canvasLedger, canvas.syncedAt, includeProbes, canvasError, canvasCollisions, canvasLimits, includeHidden)))
        }
        return canvasTransport.send(await withUsage(refreshCanvas(includeProbes, false, includeHidden)))
      }),
      handlePanel('canvas.refresh', async input => {
        const force = input?.forceUsage !== false
        const includeProbes = input?.includeProbes === true
        const includeHidden = input?.includeHidden === true
        const refreshBots = force && !simulated && mode !== 'kernel'
        const [result] = await Promise.all([
          refreshCanvas(includeProbes, force, includeHidden),
          refreshBots ? refresh('manual') : undefined
        ])
        return canvasTransport.send(await withUsage(refreshBots && result.connected && canvasLedger
          ? buildCanvas(canvasLedger, result.syncedAt, includeProbes, canvasError, canvasCollisions, canvasLimits, includeHidden)
          : result, force))
      }),
      handlePanel('canvas.stateChunk', canvasTransport.read),
      handlePanel('canvas.taskAction', taskAction),
      handlePanel('canvas.setConcurrency', setConcurrency),
      handlePanel('canvas.batchDispatch', batchDispatch),
      handlePanel('canvas.quickAdd', quickAdd),
      handlePanel('canvas.taskLogs', taskLogs),
      handlePanel('canvas.steerTask', steerTask),
      handlePanel('canvas.cancelTask', cancelTask),
      handlePanel('canvas.reprioritizeTask', reprioritizeTask),
      handlePanel('canvas.taskSignals', taskSignals),
      handlePanel('canvas.getPolicy', () => getPolicy()),
      handlePanel('canvas.updatePolicy', updatePolicy),
      handlePanel('canvas.projectRules', projectRules),
      handlePanel('canvas.addProjectRule', addProjectRule),
      handlePanel('canvas.taskArtifacts', taskArtifacts),
      handlePanel('canvas.getTaskUsage', getTaskUsage),
      handlePanel('canvas.getUsageAnalytics', input => getUsageAnalytics(input)),
      handlePanel('canvas.exportUsage', exportUsage),
      handlePanel('canvas.openWorkspace', openWorkspace),
      handlePanel('canvas.openQueue', input => openQueue(input)),
      handlePanel('canvas.focusProject', input => {
        const projectId = input?.projectId ? str(input.projectId) : null
        try { postPanel('canvas.focusProject', { projectId }) } catch { /* panel may be closed */ }
        return { projectId }
      }),
      handlePanel('queue.clearReworkGuide', ({ taskId }) => serialize(async () => {
        const id = str(taskId)
        if (id && reworkGuides[id]) {
          delete reworkGuides[id]
          await enqueueWrite(persistReworkGuides)
          canvas = undefined
        }
        return counts(await publish(true))
      })),
      handlePanel('queue.takeoverRepair', ({ decisionId }) => serialize(async () => {
        const id = str(decisionId)
        const hit = id ? snapshot.backgroundRepair?.find(c => c.decisionId === id) : undefined
        if (!hit) {
          throw new Error('该后台排障项已更新或已结案，请刷新查看')
        }
        state.takenOverDecisions ??= {}
        state.takenOverDecisions[id] = clock()
        if (hit.source === 'kernel') {
          focusedDecisionId = id
          delete state.tailOrder['kernel/' + id]
        } else {
          // Bot card — the owner may still answer it through the normal channel.
          focusedDecisionId = 'bot:' + hit.botName + ':' + hit.number
          delete state.tailOrder[itemKey(hit.number, hit.botName, bot)]
        }
        return publishAction()
      })),
      handlePanel('canvas.openChat', ({ projectId, botName: targetBot, chatId: targetChatId }) => interact('canvas/chat', async () => {
        const owner = str(targetBot) === UT_BOT ? UT_BOT : bot
        if (owner === UT_BOT) {
          let chat = str(targetChatId)
          if (!chat && !simulated) {
            const res = await deliver(['bot', 'chats', '--bot', UT_BOT, '--json'])
            chat = homeChatFor(rows(res.chats), UT_BOT, UT_BOT) || ''
          }
          if (!simulated && chat) await deliver(['bot', 'chats', 'open', chat, '--bot', UT_BOT, '--focus', '--json'])
          return { message: '已打开个人对话' }
        }
        const project = snapshot.projects.find(p => p.projectId === projectId || p.kernelProjectIds?.includes(projectId) || p.name === projectId)
        const target = str(targetChatId) || project?.primaryChatId || await frontChat()
        if (!simulated) await deliver(['bot', 'chats', 'open', target, '--bot', bot, '--focus', '--json'])
        return { message: '已打开项目对话' }
      })),
      handlePanel('queue.getState', input => currentView(snapshot, input)),
      handlePanel('queue.refresh', async () => counts(await refresh('manual'))),
      handlePanel('queue.confirmForward', ({ eventId }) => serialize(async () => {
        await forwarding
        if (!forwardKey || !forwardStats || !eventId) throw new Error('请先同步内核事件')
        const updated = await confirmForward(journalStorage(forwardKey), eventId, clock())
        forwardStats = { ...forwardStats, alerts: updated.alerts }
        return counts(await publish())
      })),
      handlePanel('queue.stallReport', async () => { await stallScan; return stallReport }),
      handlePanel('queue.defer', input => onCard(input, async card => {
        if (card.taskId !== undefined) {
          const { client, data } = writableKernel()
          const task = data.tasks.find(task => task.id === card.taskId)
          if (task && ['queued', 'rework_queued'].includes(task.status)) {
            try {
              const { queueOrder } = await client.deferTask(task.id)
              kernelWrites++
              const current = ledger?.tasks.find(t => t.id === task.id)
              if (current) current.queueOrder = queueOrder
            } catch (error) {
              // The scheduler may claim the task after this snapshot. The card can still be skipped.
              if (!(error instanceof KernelHttpError) || error.status !== 409) throw error
            }
          }
        }
        if (card.decisionId && card.decisionId === focusedDecisionId) focusedDecisionId = ''
        deferItem(state, cardKey(card, bot), clock())
        return publishAction()
      })),
      handlePanel('queue.respond', respond),
      handlePanel('queue.grillItem', grillItem),
      handlePanel('queue.cancelGrill', input => onCard(input, async card => {
        delete state.grilling[cardKey(card, bot)]
        return publishAction()
      })),
      handlePanel('queue.addTask', addTask),
      handlePanel('queue.grill', grill),
      handlePanel('queue.reviewStatus', reviewStatus),
      handlePanel('queue.setStage', setStage),
      handlePanel('queue.setArchived', setArchived),
      handlePanel('queue.saveModelConfig', updateModels),
      handlePanel('queue.resetModelConfig', () => updateModels(defaultModelConfig())),
      handlePanel('queue.syncCatalog', async () => {
        await syncCatalog(true)
        return counts(snapshot)
      }),
      handlePanel('queue.openChat', ({ chatId, botName, source: targetSource }) => serialize(async () => {
        if (targetSource === 'kernel' || (botName === separateManager() && source.items.some(item =>
          belongsTo(item, bot) === botName && chatId && str(object(item.chat).id) === chatId))) {
          const target = await frontChat()
          if (!simulated) await run(['bot', 'chats', 'open', target, '--bot', bot, '--focus', '--json'])
          return { message: '已打开前台 Bot 对话' }
        }
        const matches = source.chats.filter(c => c.id === chatId && !c.closed && (!botName || belongsTo(c, bot) === botName))
        if (!chatId || matches.length !== 1) throw new Error('对话已关闭或不在这个 Bot 中')
        if (!simulated) await run(['bot', 'chats', 'open', chatId, '--bot', belongsTo(matches[0], bot), '--focus', '--json'])
        return { message: '已打开项目对话' }
      })),
      orca.commands.register('project-queue.open', async () => (await openQueue()).message),
      orca.commands.register('project-queue.refresh', async () => {
        const updated = await refresh('manual')
        return '待处理 ' + updated.activeQueue.length + ' 条'
      }),
      orca.events.on('agent.status.changed', () => {
        if (simulated) return
        clearTimeout(debounce)
        debounce = setTimeout(background, 1500)
      }),
      orca.settings.onDidChange(({ key }) => {
        if (key === 'stallWatchMode' && !simulated) {
          void orca.settings.get(key).then(value => {
            watchMode = stallMode(value)
            stallReport = { ...stallReport, mode: watchMode, stalled: watchMode === 'off' ? [] : stallReport.stalled }
            scanStalls()
            return serialize(() => publish()).then(res => {
              postCanvasUpdated('settings:' + key)
              return res
            })
          }).catch(error => { if (!stopped) orca.log(String(error)) })
          return
        }
        void changeSetting(key, async () => {
          if (!simulated && (key === 'dataSourceMode' || key === 'kernelConfigPath')) {
            invalidateCanvas()
            stopKernelWs()
            const previous = mode
            if (key === 'dataSourceMode') mode = sourceMode(await orca.settings.get(key))
            else {
              kernelConfigPath = str(await orca.settings.get(key)) || DEFAULT_KERNEL_CONFIG
              forwardStats = undefined
              if (mode === 'bots') {
                postCanvasUpdated('settings:' + key)
                return
              }
            }
            if (mode === 'bots') {
              kernelStatus = undefined
              forwardStats = undefined
              kernelClient = undefined
              ledger = undefined
              truncated = false
            }
            if (mode === 'kernel' && previous !== mode) {
              source = emptySources()
              itemsComplete = false
              warnings = []
            }
            await refreshState(true)
            postCanvasUpdated('settings:' + key)
          }
          if (key === 'refreshSeconds') {
            schedule(await orca.settings.get(key))
            postCanvasUpdated('settings:' + key)
          }
          if (key === 'staleDays') {
            staleDays = Math.min(30, Math.max(1, Number(await orca.settings.get(key)) || 2))
            await publish()
            postCanvasUpdated('settings:' + key)
          }
          if (key === 'botName') {
            const nextBot = frontBotName(await orca.settings.get(key))
            if (bot === nextBot) return
            await orca.storage.set(archiveKey(bot), state)
            bot = nextBot
            state = localState(await orca.storage.get(archiveKey(bot)))
            source = emptySources()
            itemsComplete = false
            await refreshState(true)
            postCanvasUpdated('settings:' + key)
          }
          if (key === 'managerBotName') {
            const nextManager = managerBotSetting(await orca.settings.get(key))
            if (managerBot === nextManager) return
            absentManagers.delete(nextManager)
            managerBot = nextManager
            await refreshState(true)
            postCanvasUpdated('settings:' + key)
          }
        }).catch(e => orca.log(String(e)))
      })
    )
    schedule(prefs.refreshSeconds)
    if (simulated) {
      initialRefresh = refresh('automatic', true)
      await initialRefresh
    } else {
      initialRefresh = refresh('automatic', true)
      void initialRefresh.catch(error => { if (!stopped) orca.log('初始同步失败：' + errorText(error)) })
      stallPoll = setInterval(scanStalls, STALL_INTERVAL)
      scanStalls()
    }
  }
  return { default: activate, deactivate, whenInitialRefreshDone: () => initialRefresh.catch(() => {}) }
}

let live: ReturnType<typeof createWorker> | undefined
export default function activate(orca: OrcaWorkerApi) {
  const usageCommand = executeWithin(2500)
  const worktreeCommand = executeWithin(WORKTREE_QUERY_TIMEOUT_MS)
  const local: Execute = args => (args[0] === 'orchestration' && args[1] === 'worker-list' && !args.includes('--run'))
    ? usageCommand(args)
    : args[0] === 'worktree' && (args[1] === 'ps' || args[1] === 'list')
    ? worktreeCommand(args)
    : execute(args)
  live = createWorker(local, Date.now, loadProjectConfig, saveProjectStage, saveProjectArchived, {
    usageReader: run => tokenReader(join(homedir(), '.cc-switch', 'cc-switch.db'), join(homedir(), '.orca', 'project-queue-usage.json'), {
      file: join(orcaDataDir(), 'agent-session-domain.db'),
      repos: async () => rows((await run(REPO_LIST)).repos),
      workers: async () => rows((await run([
        'orchestration', 'worker-list', '--limit', '100', '--json', '--full'
      ])).workers)
    })
  })
  return live.default(orca)
}
export function deactivate() { live?.deactivate(); live = undefined }
