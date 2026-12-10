import type { OrcaWorkerApi, Disposable } from 'orca/worker'
// Orca supplies the Node runtime. Its generated author typings omit Node modules.
// @ts-ignore Node built-in
import { execFile } from 'node:child_process'
// @ts-ignore Node built-in
import { existsSync, readdirSync, readFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { homedir, tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { dirname, join } from 'node:path'
// @ts-ignore Node built-in
import { env, execPath, platform } from 'node:process'
import { aggregate, counts, currentView, DEFAULT_GROUPS, deferItem, emptySources, localState, object, parseProjectGroups, rows, str, until } from './queue-core.ts'
import type { ProjectGroup, Row, Sources } from './queue-core'
import type { Snapshot, QueueLocalState, AddTask, Respond, Preset, TabId, ViewMode } from './protocol'

type Execute = (args: string[]) => Promise<Row>
type GroupLoader = (botName: string) => { groups: ProjectGroup[]; warning?: string }
function commandError(raw: unknown, fallback: string) {
  const detail = object(object(raw).error)
  return Object.assign(new Error(str(detail.message) || fallback), { code: str(detail.code) })
}

export function loadProjectGroups(botName: string, botsRoot = join(homedir(), '.orca', 'bots')): { groups: ProjectGroup[]; warning?: string } {
  try {
    if (!existsSync(botsRoot)) return { groups: DEFAULT_GROUPS }
    let botDir = ''
    for (const entry of readdirSync(botsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(botsRoot, entry.name)
      const metaPath = join(dir, 'bot.json')
      if (existsSync(metaPath)) {
        try {
          const meta = object(JSON.parse(readFileSync(metaPath, 'utf8')))
          if (str(meta.name) === botName) { botDir = dir; break }
        } catch { /* skip unreadable bot.json */ }
      }
      if (!botDir && entry.name.toLowerCase() === botName.toLowerCase()) botDir = dir
    }
    if (!botDir) return { groups: DEFAULT_GROUPS }
    const file = join(botDir, 'project-groups.json')
    if (!existsSync(file)) return { groups: DEFAULT_GROUPS }
    return parseProjectGroups(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    return { groups: DEFAULT_GROUPS, warning: 'project-groups.json 读取失败（' + (error instanceof Error ? error.message : '格式错误') + '），已暂用默认归组' }
  }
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

export function createWorker(run: Execute = execute, clock = Date.now, readGroups: GroupLoader = loadProjectGroups) {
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
    const initialTab: TabId = firstTab === 'projects' || firstTab === 'add' ? firstTab : 'queue'
    const prefs = await orca.settings.get()
    let bot = str(prefs.botName) || '项目', revision = 0, warnings: string[] = [], itemsComplete = true
    let projectGroups: ProjectGroup[] = DEFAULT_GROUPS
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
      const { snapshot: next, state: cleaned } = aggregate(source, state, clock(),
        simulated ? path => Array.isArray(fixture.rules) && fixture.rules.includes(path) : existsSync, bot, itemsComplete, projectGroups)
      state = cleaned
      const record = { ...state, botName: bot }, encoded = JSON.stringify(record)
      next.initialTab = initialTab
      next.warnings = [...warnings]
      if (encoded !== lastStored) {
        try {
          await orca.storage.set(storageKey, record)
          lastStored = encoded
        } catch {
          // A reply may already have reached its owner. Keep it handled in memory
          // and retry the local save on the next refresh.
          next.warnings.push('队列状态暂未保存，当前窗口已记住你的操作，下次同步会重试。')
        }
      }
      const active = next.activeQueue.length, snoozed = next.snoozedQueue.length
      const hasWarnings = next.warnings.length > 0
      const badge = {
        id: 'queue-status',
        icon: active ? 'bell' as const : hasWarnings ? 'warning' as const : 'check' as const,
        text: active ? '待处理 ' + active : hasWarnings ? '同步异常' : snoozed ? '已清空 · ' + snoozed + ' 搁置' : '已清空',
        tone: active ? 'warning' as const : hasWarnings ? 'warning' as const : snoozed ? 'neutral' as const : 'success' as const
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
        } else {
          const loaded = await loadSources(run, bot, source)
          const groupCfg = readGroups(bot)
          source = loaded.data
          projectGroups = groupCfg.groups
          warnings = groupCfg.warning ? [...loaded.warnings, groupCfg.warning] : loaded.warnings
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
      const card = [...snapshot.activeQueue, ...snapshot.snoozedQueue].find(c => c.number === number)
      if (!card) throw new Error('这条待办已更新，请查看当前队列')
      return card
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
        const action = complete ? '主人已确认满意，请关闭这条待办。' :
          '请按这条回复处理当前问题，若还有其他问题请继续请主人选择。'
        await send(card.chatId || snapshot.homeChatId,
          '项目「' + card.projectName + '」的待办 #' + card.number + '「' + card.title + '」。问题：' + card.question +
          '\n主人的回复：' + response + '\n' + action + '当前任务完成后，请检查本项目排队列表，自动开始下一条明确任务。')
        state.pendingHandled[card.number] = { eventId: card.eventId, at: clock(), summary: response }
        delete state.snoozedUntil[card.number]
        return counts(await publish())
      })
    }
    function addTask(input: AddTask) {
      return serialize(async () => {
        const project = snapshot.projects.find(p => p.name === input.projectName && p.repos.length)
        if (!project) throw new Error('找不到这个项目，请刷新项目列表')
        const task = nonempty(input.taskText)
        const owner = project.primaryChatId
        await send(owner || snapshot.homeChatId, '项目「' + project.name + '」（仓库 ' + project.repos.map(r => r.name).join('、') +
          '）。' + (owner ? '' : '请先找到或创建这个项目的专属负责人子对话，将任务交给它。') +
          '请把以下任务加入该项目的排队列表（Planned）。空闲且需求明确时直接开始，正在忙时按顺序排队。\n主人的任务：' + task)
        return { message: '已将任务发给' + (owner ? '项目负责人' : '项目 Bot，请它安排负责人') }
      })
    }
    await refresh()
    if (stopped) return
    subscriptions.push(
      orca.panels.handle('queue.getState', input => currentView(snapshot, input)),
      orca.panels.handle('queue.refresh', async () => counts(await refresh())),
      orca.panels.handle('queue.setViewMode', ({ viewMode }: { viewMode: ViewMode }) => serialize(async () => {
        if (viewMode !== 'focus' && viewMode !== 'list') throw new Error('视图选项无效')
        state.viewMode = viewMode
        return counts(await publish())
      })),
      orca.panels.handle('queue.defer', ({ itemNumber }) => serialize(async () => {
        cardFor(itemNumber)
        deferItem(state, itemNumber, clock())
        return counts(await publish())
      })),
      orca.panels.handle('queue.snooze', ({ itemNumber, preset }: { itemNumber: number; preset: Preset }) => serialize(async () => {
        cardFor(itemNumber)
        if (preset !== '2h' && preset !== 'tomorrow') throw new Error('请选择搁置时长')
        state.snoozedUntil[itemNumber] = until(preset, clock())
        return counts(await publish())
      })),
      orca.panels.handle('queue.unsnooze', ({ itemNumber }) => serialize(async () => {
        cardFor(itemNumber)
        delete state.snoozedUntil[itemNumber]
        return counts(await publish())
      })),
      orca.panels.handle('queue.respond', respond),
      orca.panels.handle('queue.addTask', addTask),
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
        return '待处理 ' + updated.activeQueue.length + ' 条，已搁置 ' + updated.snoozedQueue.length + ' 条'
      }),
      orca.events.on('agent.status.changed', () => {
        if (simulated) return
        clearTimeout(debounce)
        debounce = setTimeout(background, 1500)
      }),
      orca.settings.onDidChange(({ key }) => {
        void serialize(async () => {
          if (key === 'refreshSeconds') schedule(await orca.settings.get(key))
          if (key === 'botName') {
            const nextBot = str(await orca.settings.get(key)) || '项目'
            if (bot === nextBot) return
            await orca.storage.set(archiveKey(bot), state)
            bot = nextBot
            state = localState(await orca.storage.get(archiveKey(bot)))
            source = emptySources()
            if (!simulated) {
              const loaded = await loadSources(run, bot, source)
              const groupCfg = readGroups(bot)
              source = loaded.data; projectGroups = groupCfg.groups
              warnings = groupCfg.warning ? [...loaded.warnings, groupCfg.warning] : loaded.warnings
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
