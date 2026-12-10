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
  aggregate, counts, currentView, DEFAULT_GROUPS, deferItem, emptySources, localState,
  object, parseProjectConfig, rows, short, str
} from './queue-core.ts'
import type { ProjectConfig, ProjectGroup, Row, Sources } from './queue-core'
import type { Snapshot, QueueLocalState, AddTask, GrillItem, ProjectAction, Respond, SetArchived, SetStage, TabId } from './protocol'

type Execute = (args: string[]) => Promise<Row>
type ConfigLoader = (botName: string) => ProjectConfig
type StageSaver = (botName: string, projectName: string, stage: string) => void
type ArchiveSaver = (botName: string, projectName: string, archived: boolean) => void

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

async function loadSources(run: Execute, bot: string, previous: Sources) {
  const data = emptySources(), warnings: string[] = []
  let itemsComplete = true
  async function load(key: keyof Sources, label: string, args: string[]) {
    const found = new Map<number, Row>(), cursors = new Set<string>()
    let cursor = ''
    try {
      for (let page = 0; page < 5; page++) {
        const result = await run(cursor ? [...args, '--cursor', cursor] : args)
        if (!Array.isArray(result[key])) throw new Error('返回的数据缺少列表')
        if (key !== 'items') { data[key] = rows(result[key]); return }
        for (const row of rows(result.items)) found.set(Number(row.number), row)
        cursor = str(result.nextCursor)
        if (!cursor) { data.items = [...found.values()]; return }
        if (cursors.has(cursor)) throw new Error('分页位置重复')
        cursors.add(cursor)
      }
      throw new Error('已读取前 5 页，还有更多待办')
    } catch (error) {
      warnings.push(label + '没有读全：' + (error instanceof Error ? error.message : '请稍后刷新'))
      if (key === 'items') {
        itemsComplete = false
        for (const old of previous.items) if (!found.has(Number(old.number))) found.set(Number(old.number), old)
        data.items = [...found.values()]
      } else data[key] = previous[key]
    }
  }
  await Promise.all([
    load('repos', '仓库', ['repo', 'list', '--json']),
    load('items', '待办', ['bot', 'item', 'list', '--bot', bot, '--all', '--limit', '100', '--json']),
    load('chats', '负责人对话', ['bot', 'chats', '--bot', bot, '--json']),
    load('worktrees', '工作区', ['worktree', 'ps', '--since', '24h', '--limit', '100', '--json'])
  ])
  return { data, warnings, itemsComplete }
}

export function createWorker(
  run: Execute = execute,
  clock = Date.now,
  readConfig: ConfigLoader = loadProjectConfig,
  writeStage: StageSaver = saveProjectStage,
  writeArchived: ArchiveSaver = saveProjectArchived
) {
  const subscriptions: Disposable[] = []
  let poll: ReturnType<typeof setInterval> | undefined, debounce: ReturnType<typeof setTimeout> | undefined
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
    for (const subscription of subscriptions.splice(0)) subscription.dispose()
  }
  async function activate(orca: OrcaWorkerApi) {
    const mock = await orca.storage.get('__mockSnapshot')
    const simulated = mock != null
    const fixture = object(mock)
    const firstTab = await orca.storage.get('__initialTab')
    const initialTab: TabId = firstTab === 'projects' ? 'projects' : 'queue'
    const prefs = await orca.settings.get()
    let bot = str(prefs.botName) || '项目', staleDays = Math.min(30, Math.max(1, Number(prefs.staleDays) || 2))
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

    async function publish() {
      const { snapshot: next, state: cleaned } = aggregate(
        source, state, clock(),
        simulated ? path => Array.isArray(fixture.rules) && fixture.rules.includes(path) : existsSync,
        bot, itemsComplete, projectGroups, projectStages, staleDays, projectArchived
      )
      state = cleaned
      const record = { ...state, botName: bot }, encoded = JSON.stringify(record)
      next.initialTab = initialTab
      next.warnings = [...warnings]
      if (encoded !== lastStored) {
        try {
          await orca.storage.set(storageKey, record)
          lastStored = encoded
        } catch {
          next.warnings.push('队列状态暂未保存，当前窗口已记住你的操作，下次同步会重试。')
        }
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
      if (snapshot && JSON.stringify(next) === JSON.stringify(snapshot)) return snapshot
      next.revision = ++revision
      snapshot = next
      orca.panels.post('queue.updated', counts(next))
      return next
    }

    function refresh() {
      if (!refreshing) refreshing = serialize(async () => {
        if (simulated) {
          for (const key of Object.keys(source) as (keyof Sources)[]) source[key] = rows(fixture[key])
          projectGroups = DEFAULT_GROUPS
          projectStages = {}
          projectArchived = []
        } else {
          const loaded = await loadSources(run, bot, source)
          const cfg = readConfig(bot)
          source = loaded.data
          projectGroups = cfg.groups
          projectStages = cfg.stages || {}
          projectArchived = cfg.archived || []
          warnings = cfg.warning ? [...loaded.warnings, cfg.warning] : loaded.warnings
          itemsComplete = loaded.itemsComplete
        }
        return publish()
      }).finally(() => { refreshing = undefined })
      return refreshing
    }

    const background = () => { void refresh().catch(e => { if (!stopped) orca.log(String(e)) }) }
    function schedule(seconds: unknown) {
      clearInterval(poll)
      if (!simulated && !stopped) poll = setInterval(background, 1000 * Math.min(120, Math.max(5, Number(seconds) || 15)))
    }
    const cardFor = (number: number) => {
      const card = snapshot.activeQueue.find(c => c.number === number)
      if (!card) throw new Error('这条待办已更新，请查看当前队列')
      return card
    }
    const projectFor = (name: string) => {
      const project = snapshot.projects.find(p => p.name === name && p.repos.length)
      if (!project) throw new Error('找不到这个项目，请刷新项目列表')
      return project
    }
    async function send(chatId: string | null, message: string) {
      if (!chatId) throw new Error('没有找到负责人的对话，请刷新后重试')
      if (simulated) return
      const args = ['agent', 'send', 'orca_session_id:' + chatId.replace(/^(?:chat:)?orca_session_id:/, ''), message, '--json']
      try { await run(args) } catch (error) {
        if (object(error).code !== 'agent_unknown') throw error
        await run(['bot', 'chats', 'open', chatId, '--bot', bot, '--json'])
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
        const card = cardFor(input.itemNumber)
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

        await send(card.chatId || snapshot.homeChatId,
          '项目「' + card.projectName + '」的待办 #' + card.number + '「' + card.title + '」。问题：' + card.question +
          '\n主人的回复：' + response + '\n' + action +
          (isGrillStep ? '' : '当前任务完成后，请检查本项目排队列表，自动开始下一条明确任务。'))

        if (isGrillStep) {
          state.grilling[card.number] = {
            eventId: card.eventId,
            at: clock(),
            note: '已收到「' + short(response, 28) + '」，正在整理下一问或最终方案…'
          }
          delete state.tailOrder[card.number]
        } else {
          delete state.grilling[card.number]
          state.pendingHandled[card.number] = { eventId: card.eventId, at: clock(), summary: response }
        }
        return counts(await publish())
      })
    }

    function grillItem(input: GrillItem) {
      return serialize(async () => {
        const card = cardFor(input.itemNumber)
        if (card.eventId !== input.eventId || card.projectName !== input.projectName || card.title !== input.itemTitle)
          throw new Error('问题已更新，请先看看最新内容')
        await send(card.chatId || snapshot.homeChatId,
          '【决策卡 Grill me 盘清】项目「' + card.projectName + '」的待办 #' + card.number + '「' + card.title + '」。' +
          '原问题：' + card.question + '\n' +
          '主人对这道题目前拿不准怎么选，请你**保持待办 #' + card.number + ' 开启、不要关闭**，立刻切进 grill-me 逐题引导模式：' +
          '结合仓库现状与业务利弊，把这道大题拆成 1 个最容易回答的小选择题，原地更新待办 #' + card.number + '（status=needs-you，问题开头带「【盘一盘】」，附 2~3 个带简短理由的推荐选项，每次只问 1 题）。' +
          '2~3 轮盘清主人的真实意图后，原地推 1 张开头带「【盘清确认】」的一句话最终方案确认卡，主人点确认后立刻执行。')
        state.grilling[card.number] = {
          eventId: card.eventId,
          at: clock(),
          note: '正在结合仓库梳理第 1 个小问题（通常 10~30 秒）…'
        }
        delete state.tailOrder[card.number]
        return counts(await publish())
      })
    }

    function addTask(input: AddTask) {
      return serialize(async () => {
        const project = projectFor(input.projectName)
        const task = nonempty(input.taskText)
        const owner = project.primaryChatId
        await send(owner || snapshot.homeChatId, '项目「' + project.name + '」（仓库 ' + project.repos.map(r => r.name).join('、') +
          '）。' + (owner ? '' : '请先找到或创建这个项目的专属负责人子对话，将任务交给它。') +
          '请把以下任务加入该项目的排队列表（Planned）。空闲且需求明确时直接开始，正在忙时按顺序排队。\n主人的任务：' + task)
        return { message: '已将任务发给' + (owner ? '项目负责人' : '项目 Bot，请它安排负责人') }
      })
    }

    function grill(input: ProjectAction) {
      return serialize(async () => {
        const project = projectFor(input.projectName)
        const owner = project.primaryChatId
        await send(owner || snapshot.homeChatId,
          '【盘一盘需求 Grill】项目「' + project.name + '」（仓库 ' + project.repos.map(r => r.name).join('、') + '）。' +
          (owner ? '' : '请先找到或创建这个项目的专属负责人子对话，将此需求盘点交由它接手。') +
          '主人目前对这个项目下一步想干什么还比较模糊，请你先用只读方式快速摸清仓库现状、最近提交和未完事项（不要擅自改代码），' +
          '然后像 grill-me 一样建立待办单，通过「需要你（Needs you）」卡片每次只问 1 个最关键的选择题（问题开头带「【盘一盘】」，附 2~3 个带推荐标记的选项），' +
          '花 2~3 轮帮主人盘清方向后推一张「【盘清确认】」确认卡，确认后拆成清晰排队任务并更新 project-groups.json 中本项目的当前大阶段。')
        return { message: '已让负责人摸排「' + project.name + '」现状，第 1 题会直接进你的队列' }
      })
    }

    function reviewStatus(input: ProjectAction) {
      return serialize(async () => {
        const project = projectFor(input.projectName)
        const owner = project.primaryChatId
        await send(owner || snapshot.homeChatId,
          '【复盘现状·拉回掌控】项目「' + project.name + '」（仓库 ' + project.repos.map(r => r.name).join('、') + '）。' +
          (owner ? '' : '请先找到或创建这个项目的专属负责人子对话来接手复盘。') +
          '主人一段时间没盯这个项目，担心之前有些小任务被标了完成但实际大目标还没收尾。请你用只读方式快速核查仓库最新提交、未合并分支、本地未提交改动与近期待办，' +
          '把最新一句话进度写入 project-groups.json 的 stages，然后往「需要你（Needs you）」推送一张简洁的现状复盘卡，说清三件事：' +
          '1）上次实际做到哪一步；2）有没有其实没收尾的半成品或漏项；3）接下来最值得推进的 2~3 个方向选项（供主人一键选定入队）。')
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

    await refresh()
    if (stopped) return
    subscriptions.push(
      orca.panels.handle('queue.getState', input => currentView(snapshot, input)),
      orca.panels.handle('queue.refresh', async () => counts(await refresh())),
      orca.panels.handle('queue.defer', ({ itemNumber }) => serialize(async () => {
        cardFor(itemNumber)
        deferItem(state, itemNumber, clock())
        return counts(await publish())
      })),
      orca.panels.handle('queue.respond', respond),
      orca.panels.handle('queue.grillItem', grillItem),
      orca.panels.handle('queue.cancelGrill', ({ itemNumber }) => serialize(async () => {
        cardFor(itemNumber)
        delete state.grilling[itemNumber]
        return counts(await publish())
      })),
      orca.panels.handle('queue.addTask', addTask),
      orca.panels.handle('queue.grill', grill),
      orca.panels.handle('queue.reviewStatus', reviewStatus),
      orca.panels.handle('queue.setStage', setStage),
      orca.panels.handle('queue.setArchived', setArchived),
      orca.panels.handle('queue.openChat', ({ chatId }) => serialize(async () => {
        if (!source.chats.some(c => c.id === chatId && !c.closed)) throw new Error('对话已关闭或不在这个 Bot 中')
        if (!simulated) await run(['bot', 'chats', 'open', chatId, '--bot', bot, '--focus', '--json'])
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
            if (!simulated) {
              const loaded = await loadSources(run, bot, source)
              const cfg = readConfig(bot)
              source = loaded.data; projectGroups = cfg.groups; projectStages = cfg.stages || {}; projectArchived = cfg.archived || []
              warnings = cfg.warning ? [...loaded.warnings, cfg.warning] : loaded.warnings
              itemsComplete = loaded.itemsComplete
            }
            await publish()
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
