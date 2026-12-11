import type { OrcaWorkerApi, Disposable } from 'orca/worker'
// Orca supplies the Node runtime. Its generated author typings omit Node modules.
// @ts-ignore Node built-in
import { execFile } from 'node:child_process'
// @ts-ignore Node built-in
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { homedir, tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { dirname, join } from 'node:path'
// @ts-ignore Node built-in
import { env, execPath, platform } from 'node:process'
import {
  aggregate, belongsTo, counts, currentView, DEFAULT_GROUPS, defaultModelConfig, deferItem, emptySources,
  homeChatFor, itemKey, localState, object, parseModelConfig, parseProjectConfig, rows, short, str
} from './queue-core.ts'
import type { ProjectConfig, ProjectGroup, Row, Sources } from './queue-core'
import type { Snapshot, QueueLocalState, AddTask, BotLayerInfo, GrillItem, ModelConfig, Project, ProjectAction, Respond, SetArchived, SetStage, TabId } from './protocol'

type Execute = (args: string[]) => Promise<Row>
type ConfigLoader = (botName: string) => ProjectConfig
type StageSaver = (botName: string, projectName: string, stage: string) => void
type ArchiveSaver = (botName: string, projectName: string, archived: boolean) => void
type ModelConfigResult = { config: ModelConfig; warning?: string }
type WorkerConfig = {
  botMetaLoader?: (botName: string) => BotLayerInfo
  modelConfigLoader?: (botName: string) => ModelConfigResult
  modelConfigSaver?: (botName: string, config: ModelConfig) => void
}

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
      if (existsSync(file)) return { config: parseModelConfig(JSON.parse(readFileSync(file, 'utf8'))) }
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

export const execute: Execute = args => new Promise((resolve, reject) => {
  const childEnv = { ...env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  execFile(resolveOrcaCli(), args, { cwd: tmpdir(), env: childEnv, windowsHide: true, shell: false, encoding: 'utf8', timeout: 15000, maxBuffer: 12 * 1024 * 1024 },
    (failure: Error | null, stdout: string) => {
      let raw
      try { raw = JSON.parse(stdout) } catch { return reject(failure || new Error('Orca 没有返回有效数据')) }
      if (failure || raw.ok !== true) return reject(commandError(raw, failure?.message || 'Orca 未能完成请求'))
      resolve(object(raw.result))
    })
})

async function loadSources(run: Execute, frontBot: string, managerBot: string | null, previous: Sources) {
  const warnings: string[] = []
  let itemsComplete = true
  async function load(key: keyof Sources, label: string, args: string[], bot?: string): Promise<Row[]> {
    const found = new Map<number, Row>(), cursors = new Set<string>()
    const tag = (row: Row) => bot ? { ...row, __botName: bot } : row
    const previousRows = previous[key].filter(row => !bot || belongsTo(row, frontBot) === bot)
    let cursor = ''
    try {
      for (let page = 0; page < 5; page++) {
        const result = await run(cursor ? [...args, '--cursor', cursor] : args)
        if (!Array.isArray(result[key])) throw new Error('返回的数据缺少列表')
        if (key !== 'items') return rows(result[key]).map(tag)
        for (const row of rows(result.items)) found.set(Number(row.number), tag(row))
        cursor = str(result.nextCursor)
        if (!cursor) return [...found.values()]
        if (cursors.has(cursor)) throw new Error('分页位置重复')
        cursors.add(cursor)
      }
      throw new Error('已读取前 5 页，还有更多待办')
    } catch (error) {
      warnings.push(label + '没有读全：' + errorText(error))
      if (key !== 'items') return previousRows
      itemsComplete = false
      for (const old of previousRows) if (!found.has(Number(old.number))) found.set(Number(old.number), old)
      return [...found.values()]
    }
  }
  const bots = managerBot ? [frontBot, managerBot] : [frontBot]
  const [repos, worktrees, botSources] = await Promise.all([
    load('repos', '仓库', ['repo', 'list', '--json']),
    load('worktrees', '工作区', ['worktree', 'ps', '--since', '24h', '--limit', '100', '--json']),
    Promise.all(bots.map(async bot => {
      const prefix = managerBot ? bot + ' · ' : ''
      const [items, chats] = await Promise.all([
        load('items', prefix + '待办', ['bot', 'item', 'list', '--bot', bot, '--all', '--limit', '100', '--json'], bot),
        load('chats', prefix + '负责人对话', ['bot', 'chats', '--bot', bot, '--json'], bot)
      ])
      return { items, chats }
    }))
  ])
  const data: Sources = { repos, worktrees, items: botSources.flatMap(s => s.items), chats: botSources.flatMap(s => s.chats) }
  return { data, warnings, itemsComplete }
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

export function createWorker(
  run: Execute = execute,
  clock = Date.now,
  readConfig: ConfigLoader = loadProjectConfig,
  writeStage: StageSaver = saveProjectStage,
  writeArchived: ArchiveSaver = saveProjectArchived,
  { botMetaLoader = loadBotMeta, modelConfigLoader = loadModelConfig, modelConfigSaver = saveModelConfig }: WorkerConfig = {}
) {
  const subscriptions: Disposable[] = []
  let poll: ReturnType<typeof setInterval> | undefined, configPoll: ReturnType<typeof setInterval> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  let stopped = false, chain: Promise<unknown> = Promise.resolve()
  function serialize<T>(fn: () => Promise<T>) {
    const next = chain.then(() => { if (stopped) throw new Error('队列已关闭'); return fn() })
    chain = next.catch(() => {})
    return next
  }
  function deactivate() {
    stopped = true
    clearTimeout(debounce)
    clearInterval(poll)
    clearInterval(configPoll)
    for (const subscription of subscriptions.splice(0)) subscription.dispose()
  }
  async function activate(orca: OrcaWorkerApi) {
    const mock = await orca.storage.get('__mockSnapshot')
    const simulated = mock != null
    const fixture = object(mock)
    const firstTab = await orca.storage.get('__initialTab')
    const initialTab: TabId = firstTab === 'projects' || firstTab === 'models' ? firstTab : 'queue'
    const prefs = await orca.settings.get()
    let bot = str(prefs.botName) || '项目', staleDays = Math.min(30, Math.max(1, Number(prefs.staleDays) || 2))
    let managerBot = str(prefs.managerBotName) || '项目经理'
    let botLayers = [unavailable(bot), unavailable(managerBot)]
    let modelConfig = defaultModelConfig(), modelWarning = ''
    let revision = 0, warnings: string[] = [], itemsComplete = true
    let projectGroups: ProjectGroup[] = DEFAULT_GROUPS
    let projectStages: Record<string, string> = {}
    let projectArchived: string[] = []
    let source = emptySources()
    let state: QueueLocalState, snapshot: Snapshot
    let refreshing: Promise<Snapshot> | undefined
    const storageKey = 'queueState'
    const archiveKey = (name: string) => 'queueState:' + name
    const stored = await orca.storage.get(storageKey)
    const previousBot = str(object(stored).botName)
    if (previousBot && previousBot !== bot && stored) await orca.storage.set(archiveKey(previousBot), stored)
    state = localState(previousBot && previousBot !== bot ? await orca.storage.get(archiveKey(bot)) : stored)
    let lastStored = JSON.stringify(stored), lastBadge = ''

    function unavailable(name: string): BotLayerInfo { return { name, exists: false, agent: '' } }
    const separateManager = () => botLayers[1].exists && managerBot !== bot ? managerBot : null

    async function persistState() {
      const record = { ...state, botName: bot }, encoded = JSON.stringify(record)
      if (encoded !== lastStored) {
        await orca.storage.set(storageKey, record)
        lastStored = encoded
      }
    }

    async function publish(force = false) {
      const { snapshot: next, state: cleaned } = aggregate(
        source, state, clock(),
        simulated ? path => Array.isArray(fixture.rules) && fixture.rules.includes(path) : existsSync,
        bot, itemsComplete, projectGroups, projectStages, staleDays, projectArchived,
        { botLayers, modelConfig, watchdogRunning: !simulated && itemsComplete && state.doneSeeded === true }
      )
      state = cleaned
      next.initialTab = initialTab
      next.warnings = modelWarning ? [...warnings, modelWarning] : [...warnings]
      try {
        await persistState()
      } catch {
        next.warnings.push('队列状态暂未保存，当前窗口已记住你的操作，下次同步会重试。')
      }
      const active = next.activeQueue.length
      const hasWarnings = next.warnings.length > 0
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
      next.revision = revision
      if (!force && snapshot && JSON.stringify(next) === JSON.stringify(snapshot)) return snapshot
      next.revision = ++revision
      snapshot = next
      orca.panels.post('queue.updated', counts(next))
      return next
    }

    async function checkDone() {
      if (!itemsComplete) return
      const done = source.items.filter(item => item.status === 'done')
      const reported = state.reportedDone ??= {}
      const keyOf = (item: Row) => belongsTo(item, bot) + ':' + Number(item.number)
      if (state.doneSeeded !== true) {
        const now = clock()
        for (const item of done) if (validNumber(item)) reported[keyOf(item)] = now
        state.doneSeeded = true
        return
      }
      const home = homeChatFor(source.chats, bot, bot)
      const manager = separateManager()
      for (const item of done) {
        const key = keyOf(item), owner = belongsTo(item, bot), chatId = str(object(item.chat).id)
        if (!validNumber(item) || Object.hasOwn(reported, key)) continue
        if (owner !== manager && !(owner === bot && chatId && chatId !== home)) continue
        if (/已回传|完工回传/.test(str(item.closeNote))) {
          reported[key] = clock()
          continue
        }
        const number = Number(item.number), title = str(item.title) || '项目待办 ' + number
        try {
          await run(['orchestration', 'send', '--to', 'bot:' + bot, '--type', 'handoff',
            '--subject', '[完工兜底回传] ' + title, '--body', completionBody(item, owner, number, title), '--json'])
        } catch (error) {
          warnings.push(owner + ' #' + number + ' 完工兜底回传失败，下次同步会重试：' + errorText(error))
          continue
        }
        reported[key] = clock()
        state.watchdogTriggeredCount = (state.watchdogTriggeredCount ?? 0) + 1
        try { await persistState() } catch { /* publish retries and reports storage failures. */ }
      }
    }

    function validNumber(item: Row) {
      return Number.isSafeInteger(Number(item.number)) && Number(item.number) > 0
    }

    function loadLayerConfig() {
      if (simulated) {
        botLayers = [bot, managerBot].map(name => {
          const meta = rows(fixture.botLayers).find(row => row.name === name)
          return meta ? { name, exists: meta.exists === true, agent: str(meta.agent) } : unavailable(name)
        })
        return
      }
      const frontLayer = botMetaLoader(bot)
      botLayers = [frontLayer, managerBot === bot ? frontLayer : botMetaLoader(managerBot)]
      const loaded = modelConfigLoader(bot)
      modelConfig = loaded.config
      modelWarning = loaded.warning ?? ''
    }

    async function loadData() {
      if (simulated) {
        for (const key of Object.keys(source) as (keyof Sources)[]) source[key] = rows(fixture[key])
        return
      }
      const loaded = await loadSources(run, bot, separateManager(), source)
      const cfg = readConfig(bot)
      source = loaded.data
      projectGroups = cfg.groups
      projectStages = cfg.stages || {}
      projectArchived = cfg.archived || []
      warnings = cfg.warning ? [...loaded.warnings, cfg.warning] : loaded.warnings
      itemsComplete = loaded.itemsComplete
      await checkDone()
    }

    async function refreshState() {
      loadLayerConfig()
      await loadData()
      return publish()
    }

    function refresh() {
      if (!refreshing) refreshing = serialize(refreshState).finally(() => { refreshing = undefined })
      return refreshing
    }

    const background = () => { void refresh().catch(e => { if (!stopped) orca.log(String(e)) }) }
    function schedule(seconds: unknown) {
      clearInterval(poll)
      clearInterval(configPoll)
      if (simulated || stopped) return
      const interval = Math.min(120, Math.max(5, Number(seconds) || 15))
      poll = setInterval(background, 1000 * interval)
      if (interval > 15) configPoll = setInterval(() => {
        void serialize(async () => {
          const previousManager = separateManager()
          loadLayerConfig()
          if (previousManager !== separateManager()) await loadData()
          await publish()
        }).catch(e => { if (!stopped) orca.log(String(e)) })
      }, 15000)
    }
    const cardFor = (number: number, botName?: string) => {
      const matches = snapshot.activeQueue.filter(c => c.number === number && (!botName || c.botName === botName))
      if (matches.length !== 1) throw new Error('这条待办已更新，请查看当前队列')
      return matches[0]
    }
    const homeFor = (owner: string) => owner === bot ? snapshot.homeChatId : snapshot.managerHomeChatId
    const projectTarget = (project: Project) => ({ owner: project.primaryBotName, chatId: project.primaryChatId })
    const reportReminder = () => separateManager()
      ? '\n落地完成后，务必向 bot:' + bot + ' 主聊天发送 [完工回传]，并在关闭待办时写明「已回传主聊天」。'
      : ''
    const projectFor = (name: string) => {
      const project = snapshot.projects.find(p => p.name === name && p.repos.length)
      if (!project) throw new Error('找不到这个项目，请刷新项目列表')
      return project
    }
    async function send(owner: string, chatId: string | null, message: string) {
      if (!chatId) throw new Error('没有找到负责人的对话，请刷新后重试')
      if (simulated) return
      const args = ['agent', 'send', 'orca_session_id:' + chatId.replace(/^(?:chat:)?orca_session_id:/, ''), message, '--json']
      try { await run(args) } catch (error) {
        if (object(error).code !== 'agent_unknown') throw error
        await run(['bot', 'chats', 'open', chatId, '--bot', owner, '--json'])
        await run(args)
      }
    }
    function nonempty(value: unknown) {
      const text = str(value)
      if (!text) throw new Error('请先填写内容')
      return text
    }

    function respond(input: Respond) {
      return serialize(async () => {
        const card = cardFor(input.itemNumber, input.botName)
        if (card.eventId !== input.eventId || card.projectName !== input.projectName || card.title !== input.itemTitle)
          throw new Error('问题已更新，请先看看最新内容')
        const response = nonempty(input.responseText)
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

        await send(card.botName, card.chatId || homeFor(card.botName),
          '项目「' + card.projectName + '」的待办 #' + card.number + '「' + card.title + '」。问题：' + card.question +
          '\n主人的回复：' + response + '\n' + action +
          (isGrillStep ? '' : '当前任务完成后，请检查本项目排队列表，自动开始下一条明确任务。') +
          (!input.isNotDone && (complete || isGrillConfirm) ? reportReminder() : ''))

        const key = itemKey(card.number, card.botName, bot)
        if (isGrillStep) {
          state.grilling[key] = {
            eventId: card.eventId,
            at: clock(),
            note: '已收到「' + short(response, 28) + '」，正在整理下一问或最终方案…'
          }
          delete state.tailOrder[key]
        } else {
          delete state.grilling[key]
          state.pendingHandled[key] = { eventId: card.eventId, at: clock(), summary: response }
        }
        return counts(await publish())
      })
    }

    function grillItem(input: GrillItem) {
      return serialize(async () => {
        const card = cardFor(input.itemNumber, input.botName)
        if (card.eventId !== input.eventId || card.projectName !== input.projectName || card.title !== input.itemTitle)
          throw new Error('问题已更新，请先看看最新内容')
        await send(card.botName, card.chatId || homeFor(card.botName),
          '【决策卡 Grill me 盘清】项目「' + card.projectName + '」的待办 #' + card.number + '「' + card.title + '」。' +
          '原问题：' + card.question + '\n' +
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
        return counts(await publish())
      })
    }

    function addTask(input: AddTask) {
      return serialize(async () => {
        const project = projectFor(input.projectName)
        const task = nonempty(input.taskText)
        const { owner, chatId } = projectTarget(project)
        await send(owner, chatId || homeFor(owner), '项目「' + project.name + '」（仓库 ' + project.repos.map(r => r.name).join('、') +
          '）。' + (chatId ? '' : '请先找到或创建这个项目的专属负责人子对话，将任务交给它。') +
          '请把以下任务加入该项目的排队列表（Planned）。空闲且需求明确时直接开始，正在忙时按顺序排队。\n主人的任务：' + task + reportReminder())
        return { message: '已将任务发给' + (chatId ? '项目负责人' : owner + ' Bot，请它安排负责人') }
      })
    }

    function grill(input: ProjectAction) {
      return serialize(async () => {
        const project = projectFor(input.projectName)
        const { owner, chatId } = projectTarget(project)
        await send(owner, chatId || homeFor(owner),
          '【盘一盘需求 Grill】项目「' + project.name + '」（仓库 ' + project.repos.map(r => r.name).join('、') + '）。' +
          (chatId ? '' : '请先找到或创建这个项目的专属负责人子对话，将此需求盘点交由它接手。') +
          '主人目前对这个项目下一步想干什么还比较模糊，请你先用只读方式快速摸清仓库现状、最近提交和未完事项（不要擅自改代码），' +
          '然后像 grill-me 一样建立待办单，通过「需要你（Needs you）」卡片每次只问 1 个最关键的选择题（问题开头带「【盘一盘】」，附 2~3 个带推荐标记的选项），' +
          '花 2~3 轮帮主人盘清方向后推一张「【盘清确认】」确认卡，确认后拆成清晰排队任务并更新 project-groups.json 中本项目的当前大阶段。' + reportReminder())
        return { message: '已让负责人摸排「' + project.name + '」现状，第 1 题会直接进你的队列' }
      })
    }

    function reviewStatus(input: ProjectAction) {
      return serialize(async () => {
        const project = projectFor(input.projectName)
        const { owner, chatId } = projectTarget(project)
        await send(owner, chatId || homeFor(owner),
          '【复盘现状·拉回掌控】项目「' + project.name + '」（仓库 ' + project.repos.map(r => r.name).join('、') + '）。' +
          (chatId ? '' : '请先找到或创建这个项目的专属负责人子对话来接手复盘。') +
          '主人一段时间没盯这个项目，担心之前有些小任务被标了完成但实际大目标还没收尾。请你用只读方式快速核查仓库最新提交、未合并分支、本地未提交改动与近期待办，' +
          '把最新一句话进度写入 project-groups.json 的 stages，然后往「需要你（Needs you）」推送一张简洁的现状复盘卡，说清三件事：' +
          '1）上次实际做到哪一步；2）有没有其实没收尾的半成品或漏项；3）接下来最值得推进的 2~3 个方向选项（供主人一键选定入队）。' + reportReminder())
        return { message: '已派负责人复盘「' + project.name + '」，复盘卡稍后会进你的队列' }
      })
    }

    function setStage(input: SetStage) {
      return serialize(async () => {
        const project = snapshot.projects.find(p => p.name === input.projectName)
        if (!project) throw new Error('找不到这个项目')
        const nextStage = str(input.stage)
        if (!simulated) writeStage(bot, project.name, nextStage)
        if (nextStage) projectStages = { ...projectStages, [project.name]: nextStage }
        else {
          const rest = { ...projectStages }
          delete rest[project.name]
          projectStages = rest
        }
        return counts(await publish())
      })
    }

    function setArchived(input: SetArchived) {
      return serialize(async () => {
        const project = snapshot.projects.find(p => p.name === input.projectName)
        if (!project) throw new Error('找不到这个项目')
        const archived = input.archived === true
        if (!simulated) writeArchived(bot, project.name, archived)
        const target = project.name.toLowerCase()
        projectArchived = projectArchived.filter(n => n.toLowerCase() !== target)
        if (archived) projectArchived = [...projectArchived, project.name]
        return counts(await publish())
      })
    }

    function updateModels(input: unknown) {
      return serialize(async () => {
        const config = parseModelConfig(input)
        if (!simulated) modelConfigSaver(bot, config)
        modelConfig = config
        modelWarning = ''
        return counts(await publish(true))
      })
    }

    await refresh()
    if (stopped) return
    subscriptions.push(
      orca.panels.handle('queue.getState', input => currentView(snapshot, input)),
      orca.panels.handle('queue.refresh', async () => counts(await refresh())),
      orca.panels.handle('queue.defer', ({ itemNumber, botName }) => serialize(async () => {
        const card = cardFor(itemNumber, botName)
        deferItem(state, itemKey(card.number, card.botName, bot), clock())
        return counts(await publish())
      })),
      orca.panels.handle('queue.respond', respond),
      orca.panels.handle('queue.grillItem', grillItem),
      orca.panels.handle('queue.cancelGrill', ({ itemNumber, botName }) => serialize(async () => {
        const card = cardFor(itemNumber, botName)
        delete state.grilling[itemKey(card.number, card.botName, bot)]
        return counts(await publish())
      })),
      orca.panels.handle('queue.addTask', addTask),
      orca.panels.handle('queue.grill', grill),
      orca.panels.handle('queue.reviewStatus', reviewStatus),
      orca.panels.handle('queue.setStage', setStage),
      orca.panels.handle('queue.setArchived', setArchived),
      orca.panels.handle('queue.saveModelConfig', updateModels),
      orca.panels.handle('queue.resetModelConfig', () => updateModels(defaultModelConfig())),
      orca.panels.handle('queue.openChat', ({ chatId, botName }) => serialize(async () => {
        const matches = source.chats.filter(c => c.id === chatId && !c.closed && (!botName || belongsTo(c, bot) === botName))
        if (matches.length !== 1) throw new Error('对话已关闭或不在这个 Bot 中')
        if (!simulated) await run(['bot', 'chats', 'open', chatId, '--bot', belongsTo(matches[0], bot), '--focus', '--json'])
        return { message: '已打开项目对话' }
      })),
      orca.commands.register('project-queue.open', async () => {
        if (!simulated) await run(['plugin', 'open', 'local.project-queue', '--panel', 'project-queue', '--json'])
        return '已打开项目待处理队列'
      }),
      orca.commands.register('project-queue.refresh', async () => {
        const updated = await refresh()
        return '待处理 ' + updated.activeQueue.length + ' 条'
      }),
      orca.events.on('agent.status.changed', () => {
        if (simulated) return
        clearTimeout(debounce)
        debounce = setTimeout(background, 1500)
      }),
      orca.settings.onDidChange(({ key }) => {
        void serialize(async () => {
          if (key === 'refreshSeconds') schedule(await orca.settings.get(key))
          if (key === 'staleDays') {
            staleDays = Math.min(30, Math.max(1, Number(await orca.settings.get(key)) || 2))
            await publish()
          }
          if (key === 'botName') {
            const nextBot = str(await orca.settings.get(key)) || '项目'
            if (bot === nextBot) return
            await orca.storage.set(archiveKey(bot), state)
            bot = nextBot
            state = localState(await orca.storage.get(archiveKey(bot)))
            source = emptySources()
            await refreshState()
          }
          if (key === 'managerBotName') {
            const nextManager = str(await orca.settings.get(key)) || '项目经理'
            if (managerBot === nextManager) return
            managerBot = nextManager
            await refreshState()
          }
        }).catch(e => orca.log(String(e)))
      })
    )
    schedule(prefs.refreshSeconds)
  }
  return { default: activate, deactivate }
}

let live: ReturnType<typeof createWorker> | undefined
export default function activate(orca: OrcaWorkerApi) {
  live = createWorker()
  return live.default(orca)
}
export function deactivate() { live?.deactivate(); live = undefined }
