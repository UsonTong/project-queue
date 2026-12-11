// @ts-ignore Node built-in
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { aggregate, currentView, DEFAULT_GROUPS, defaultModelConfig, deferItem, emptySources, localState, parseProjectConfig, parseProjectGroups, parseQuestion } from './queue-core'
import type { Row } from './queue-core'
import { createWorker, loadBotMeta, loadModelConfig, loadProjectConfig, loadProjectGroups, resolveOrcaCli, saveModelConfig, saveProjectArchived, saveProjectStage } from './worker'
import { fixture, scenarios } from './test-fixture'

type WorkerArgs = Parameters<typeof createWorker>
type TestWorkerOptions = NonNullable<WorkerArgs[5]> & {
  clock?: WorkerArgs[1]
  readConfig?: WorkerArgs[2]
  writeStage?: WorkerArgs[3]
  writeArchived?: WorkerArgs[4]
}

const dualBotMeta: NonNullable<TestWorkerOptions['botMetaLoader']> = name => ({
  name, exists: name === '项目' || name === '项目经理', agent: name === '项目' ? 'antigravity' : 'claude'
})

function createTestWorker(run: NonNullable<WorkerArgs[0]>, {
  clock, readConfig = () => ({ groups: DEFAULT_GROUPS, stages: {}, archived: [] }),
  writeStage = () => { throw new Error('测试需要注入阶段写入器') },
  writeArchived = () => { throw new Error('测试需要注入归档写入器') },
  botMetaLoader = name => ({ name, exists: name === '项目', agent: 'antigravity' }),
  modelConfigLoader = () => ({ config: defaultModelConfig() }),
  modelConfigSaver = () => { throw new Error('测试需要注入模型配置写入器') }
}: TestWorkerOptions = {}) {
  return createWorker(run, clock, readConfig, writeStage, writeArchived, { botMetaLoader, modelConfigLoader, modelConfigSaver })
}

test('识别决策、验收、Grill 盘点与盘清确认四类卡片并提取推荐项', () => {
  const q = parseQuestion({ gist: '**' + '背景'.repeat(100) + '**', decisions: [
    {}, { question: '第一问？', replies: [{ label: '同意', recommended: true, detail: '可撤回' }, {}] },
    { question: '第二问？' }] }, '预算')
  assert.equal(q.decisionCount, 2)
  assert.equal(q.kind, 'decide')
  assert.equal(q.question, '第一问？')
  assert.equal(q.summary.length, 120)
  assert.deepEqual(q.replies, [{ label: '同意', recommended: true, detail: '可撤回' }])

  const fallback = parseQuestion('之前的问题？\n补充的背景\n**现在怎么选？**\n- 打开预览 (recommended)\n- 继续修改', '主题')
  assert.equal(fallback.kind, 'review')
  assert.equal(fallback.question, '现在怎么选？')
  assert.equal(fallback.replies[0].recommended, true)

  const g1 = parseQuestion('【盘一盘】这周最急着用导出的是谁？\n- 财务对账 (recommended)\n- 管理层看表', '导出范围')
  assert.equal(g1.kind, 'grill')
  assert.equal(g1.question, '这周最急着用导出的是谁？')

  const g2 = parseQuestion('【盘清确认】先上全字段 Excel 订单对账导出，直接执行吗？', '导出确认')
  assert.equal(g2.kind, 'grill_confirm')
  assert.equal(g2.question, '先上全字段 Excel 订单对账导出，直接执行吗？')
  assert.equal(g2.replies[0].label, '确认，立刻开始执行')
})

test('只匹配 Git 工作区与已打开的子对话，并汇总关联仓库、排队和最近五条', () => {
  const sample = { ...fixture, repos: [...fixture.repos, { kind: 'folder', path: '/sample/ignore' }],
    chats: [...fixture.chats, { id: 'closed', title: '小灵 ERP', closed: true }],
    worktrees: [...fixture.worktrees, { workspaceKind: 'folder', repoId: 'erp', agents: [{ state: 'working' }] }],
    items: [...fixture.items, { number: 900, title: '无归属', status: 'waiting' },
      ...Array.from({ length: 7 }, (_, i) => ({ number: 100 + i, title: '完成' + i, closedAt: i + 1,
        status: 'done', links: [{ pr: { worktreeId: 'tree' } }] }))] }
  const { snapshot } = aggregate(sample, localState(), Date.now(), p => fixture.rules.includes(p))
  const design = snapshot.projects.find(p => p.name === '慧印万佳在线设计平台')!
  const erp = snapshot.projects.find(p => p.name.startsWith('小灵'))!
  assert.equal(design.activeWorkers.length, 1)
  assert.equal(erp.activeWorkers.length, 0)
  assert.deepEqual(design.repos.map(r => r.hasAgentsMd), [true, false])
  assert.deepEqual(design.recentClosed.map(i => i.number), [106, 105, 104, 103, 102])
  assert.deepEqual(erp.plannedItems.map(i => i.number), [25, 26])
  assert.equal(erp.primaryChatId, 'c-erp')
  assert.equal(snapshot.projects.find(p => p.name === '其他 / 未归类')?.status, 'paused')
  assert.equal(snapshot.projects.find(p => p.name === '工作笔记')?.status, 'dormant')
})

test('纯单卡强制流：移到队尾、超时恢复、新问题立即现身与陈旧键清理', () => {
  const now = Date.now(), state = localState()
  deferItem(state, 21, now); deferItem(state, 22, now); deferItem(state, 21, now)
  state.tailOrder[99] = now
  state.pendingHandled[24] = { at: now, eventId: 'e24', summary: '继续' }
  const build = (t: number) => aggregate(fixture, state, t, () => false)
  assert.deepEqual(build(now).snapshot.activeQueue.map(c => c.number), [23, 22, 21])
  assert.equal(build(now).state.tailOrder[99], undefined)
  assert.equal(build(now + 600000).snapshot.activeQueue.some(c => c.number === 24), true)
  state.pendingHandled[24].eventId = 'previous'
  assert.equal(build(now).snapshot.activeQueue.some(c => c.number === 24), true)
})

test('无 tab 参数时有待处理强制进入队列，清空后自动返回项目总账', () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ ...fixture.items[0], number: i + 1, createdAt: i + 1 }))
  const s = aggregate({ ...fixture, items }, localState(), Date.now(), () => false, '项目', true, DEFAULT_GROUPS, {}, 2, ['工作笔记']).snapshot
  const autoQ = currentView(s)
  assert.equal(autoQ.tab, 'queue')
  assert.equal(autoQ.activeCount, 50)
  assert.equal(autoQ.activeQueue.length, 2)

  const emptyS = aggregate({ ...fixture, items: fixture.items.filter(i => i.status !== 'needs_you') }, localState(), Date.now(), () => false, '项目', true, DEFAULT_GROUPS, {}, 2, ['工作笔记']).snapshot
  const autoP = currentView(emptyS)
  assert.equal(autoP.tab, 'projects')
  assert.equal(autoP.activeCount, 0)
  assert.equal(autoP.projectCounts.archived, 1)
  assert.equal(autoP.archivedProjects.map(p => p.name).join(','), '工作笔记')
  assert.equal(autoP.projects.some(p => p.name === '工作笔记'), false)
  assert.equal(currentView(s, { tab: 'projects', query: 'psd-' }).projects.length, 1)
})

test('离线场景单卡操作、底栏和重启持久化都不启动外部命令', async () => {
  let calls = 0
  const stub = async () => { calls++; throw new Error('离线场景调用了 CLI') }
  const host = mockHost(scenarios.focus)
  let w = await mountWorker(createTestWorker(stub), { host })
  try {
    assert.equal((await w.request('queue.getState')).activeCount, 4)
    await w.request('queue.defer', { itemNumber: 21 })
    await w.deactivate()
    w = await mountWorker(createTestWorker(stub), { host })
    const s = await w.request('queue.getState')
    assert.equal(s.activeQueue[0].number, 22)
    await w.request('queue.openChat', { chatId: 'c-erp' })
    await w.request('queue.addTask', { projectName: '工作笔记', taskText: '测试' })
    assert.match(await w.command('project-queue.refresh') as string, /待处理 4/)
    await w.command('project-queue.open')
    while ((await w.request('queue.getState')).activeCount > 0) {
      const c = (await w.request('queue.getState')).activeQueue[0]
      await w.request('queue.respond', { itemNumber: c.number, itemTitle: c.title, eventId: c.eventId,
        projectName: c.projectName, chatId: c.chatId, responseText: '继续' })
    }
    assert.equal((await w.request('queue.getState')).activeCount, 0)
    assert.deepEqual(w.host.callsOf('statusBar.update').at(-1), { id: 'queue-status', text: '已清空', icon: 'check', tone: 'success' })
    assert.deepEqual(Object.keys(w.posts.at(-1)!.payload as object).sort(), ['activeCount', 'revision'])
    assert.equal(calls, 0)
    assert.deepEqual(w.refusals, [])
  } finally { await w.deactivate() }
})

test('注入命令执行器检查分页、重复提交、静默重开重试与负责人路由', async () => {
  let eventId = 'first', failSend = false, failPage = false, unknown = true
  const calls: string[][] = []
  const run = async (args: string[]): Promise<Row> => {
    calls.push(args)
    if (args[0] === 'repo') return { repos: fixture.repos }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'item') {
      if (!args.includes('--cursor')) return { items: [{ ...fixture.items[1], lastEventId: eventId }], nextCursor: 'p2' }
      if (failPage) throw new Error('读取中断')
      return { items: [{ number: 90, title: '工作笔记归档', status: 'needs_you', lastEventId: 'e90' }] }
    }
    if (args[1] === 'chats' && args[2] !== 'open') return { chats: fixture.chats }
    if (args[0] === 'agent') {
      if (failSend) throw new Error('发送失败')
      if (unknown) { unknown = false; throw Object.assign(new Error('对话尚未打开'), { code: 'agent_unknown' }) }
    }
    return {}
  }
  const w = await mountWorker(createTestWorker(run))
  try {
    assert.equal((await w.request('queue.getState')).activeCount, 2)
    const c = (await w.request('queue.getState')).activeQueue.find(c => c.number === 22)!
    const answer = { itemNumber: 22, eventId: c.eventId, chatId: c.chatId, projectName: c.projectName,
      itemTitle: c.title, responseText: '满意，标为完成', isApproveComplete: true }
    const results = await Promise.allSettled([w.request('queue.respond', answer), w.request('queue.respond', answer)])
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected'])
    const sends = calls.filter(a => a[0] === 'agent')
    assert.equal(sends.length, 2)
    assert.equal(sends[0][2], 'orca_session_id:c-design')
    assert.match(sends[0][3], /#22[\s\S]*关闭这条待办[\s\S]*下一条/)
    assert.ok(calls.some(a => a.join(' ') === 'bot chats open c-design --bot 项目 --json'))
    eventId = 'new-question'
    await w.request('queue.refresh')
    await assert.rejects(w.request('queue.respond', answer), /更新/)
    failSend = true
    await assert.rejects(w.request('queue.respond', { ...answer, eventId }), /发送失败/)
    failSend = false
    await w.request('queue.openChat', { chatId: 'c-design' })
    assert.ok(calls.at(-1)!.includes('--focus'))
    await w.request('queue.addTask', { projectName: c.projectName, chatId: 'c-design', taskText: '改导出' })
    assert.equal(calls.at(-1)![2], 'orca_session_id:c-design')
    await w.request('queue.addTask', { projectName: '工作笔记', taskText: '整理目录' })
    assert.equal(calls.at(-1)![2], 'orca_session_id:home')
    assert.match(calls.at(-1)![3], /创建.*专属负责人/)
    failPage = true
    await w.request('queue.refresh')
    const partial = await w.request('queue.getState')
    assert.match(partial.warnings[0], /读取中断/)
    assert.equal(partial.activeCount, 2)
    assert.deepEqual(w.refusals, [])
  } finally { await w.deactivate() }
})

test('分页上限与重复游标保留已加载的页', async () => {
  for (const repeating of [true, false]) {
    let pages = 0
    const run = async (args: string[]) => {
      if (args[1] !== 'item') return emptySources()
      pages++
      return { items: [{ number: pages, status: 'needs_you' }], nextCursor: repeating ? 'again' : String(pages) }
    }
    const w = await mountWorker(createTestWorker(run))
    try {
      const s = await w.request('queue.getState')
      assert.equal(pages, repeating ? 2 : 5)
      assert.equal(s.activeCount, pages)
      assert.equal(s.warnings.length, 1)
    } finally { await w.deactivate() }
  }
})

test('状态事件合并刷新，定时刷新生效，停用时取消尚未触发的事件', async () => {
  let reads = 0
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
  const run = async (args: string[]) => {
    if (args[0] === 'repo') reads++
    return emptySources()
  }
  const host = mockHost({ settings: { refreshSeconds: 5 } })
  const w = await mountWorker(createTestWorker(run), { host })
  const event = { workspaceId: 'ws', paneKey: 'main', state: 'working' as const, receivedAt: Date.now() }
  try {
    await w.emit('agent.status.changed', event)
    await w.emit('agent.status.changed', event)
    assert.equal(reads, 1)
    await delay(1700)
    assert.equal(reads, 2)
    await delay(3600)
    assert.equal(reads, 3)
    await w.emit('agent.status.changed', event)
  } finally { await w.deactivate() }
  await delay(1650)
  assert.equal(reads, 3)
})

test('Windows 下优先定位 resources/bin/orca.exe 且同步失败时底栏不误报已清空', async () => {
  const bundled = 'C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'
  assert.equal(
    resolveOrcaCli({}, 'C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\Orca.exe', 'win32', f => f === bundled),
    bundled
  )
  assert.equal(
    resolveOrcaCli({ PATH: 'C:\\Users\\demo\\AppData\\Local\\Programs\\orca;C:\\cli' }, 'C:\\node\\node.exe', 'win32',
      f => f === bundled || f === 'C:\\cli\\orca.exe'),
    'C:\\cli\\orca.exe'
  )
  const w = await mountWorker(createTestWorker(async () => { throw new Error('网络中断') }))
  try {
    assert.deepEqual(w.host.callsOf('statusBar.update').at(-1), {
      id: 'queue-status', text: '同步异常', icon: 'warning', tone: 'warning'
    })
  } finally { await w.deactivate() }
})

test('外置 project-groups.json 支持动态合组、空组拆开、损坏降级与热刷新', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pq-groups-'))
  try {
    const botDir = join(root, 'bot-3')
    mkdirSync(botDir, { recursive: true })
    writeFileSync(join(botDir, 'bot.json'), JSON.stringify({ id: 'b3', name: '项目' }), 'utf8')
    assert.deepEqual(loadProjectGroups('项目', root).groups, DEFAULT_GROUPS)

    writeFileSync(join(botDir, 'project-groups.json'), JSON.stringify({
      groups: [{ name: '新双仓项目', members: ['repo-a', 'repo-b'] }]
    }), 'utf8')
    const custom = loadProjectGroups('项目', root)
    assert.equal(custom.warning, undefined)
    assert.equal(custom.groups.length, 1)

    assert.deepEqual(parseProjectGroups({ groups: [] }).groups, [])

    writeFileSync(join(botDir, 'project-groups.json'), '{bad json', 'utf8')
    const broken = loadProjectGroups('项目', root)
    assert.deepEqual(broken.groups, DEFAULT_GROUPS)
    assert.match(broken.warning || '', /读取失败/)

    let dynamicGroups = parseProjectGroups({ groups: [] }).groups
    const run = async (args: string[]): Promise<Row> => {
      if (args[0] === 'repo') return { repos: [
        { id: '1', kind: 'git', path: 'C:/p/repo-a', displayName: 'repo-a' },
        { id: '2', kind: 'git', path: 'C:/p/repo-b', displayName: 'repo-b' }
      ] }
      return emptySources()
    }
    const w = await mountWorker(createTestWorker(run, {
      readConfig: () => ({ groups: dynamicGroups, stages: {}, archived: [] })
    }))
    try {
      assert.equal((await w.request('queue.getState', { tab: 'projects' })).projectCount, 2)
      dynamicGroups = custom.groups
      await w.request('queue.refresh')
      const merged = await w.request('queue.getState', { tab: 'projects' })
      assert.equal(merged.projectCount, 1)
      assert.equal(merged.projects[0].name, '新双仓项目')
    } finally { await w.deactivate() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('卡内 Grill me 等待、跳过后新题自动回队头、多轮连续盘点、结项归档与防假完成', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pq-v03-'))
  try {
    const botDir = join(root, 'bot-3')
    mkdirSync(botDir, { recursive: true })
    writeFileSync(join(botDir, 'bot.json'), JSON.stringify({ id: 'b3', name: '项目' }), 'utf8')
    writeFileSync(join(botDir, 'project-groups.json'), JSON.stringify({
      groups: [], stages: { alpha: '初始阶段' }, archived: []
    }), 'utf8')

    const now = Date.now()
    const threeDaysAgo = now - 3 * 86400000
    let item10: Row = {
      number: 10, title: '[alpha] v2 导出方案', status: 'needs_you', createdAt: now - 500000, lastEventId: 'e10-1',
      chat: { id: 'c-alpha' }, question: 'v2 导出怎么做？\n- 只做 Excel\n- Excel+PDF'
    }
    const item11: Row = {
      number: 11, title: '[beta] 验收预览', status: 'needs_you', createdAt: now - 200000, lastEventId: 'e11-1',
      chat: { id: 'c-beta' }, question: '预览做好了，满意吗？\n- 满意，标为完成\n- 还要改'
    }
    const repos: Row[] = [
      { id: 'r1', kind: 'git', path: '/sample/alpha', displayName: 'alpha' },
      { id: 'r2', kind: 'git', path: '/sample/beta', displayName: 'beta' },
      { id: 'r3', kind: 'git', path: '/sample/gamma', displayName: 'gamma' }
    ]
    const chats: Row[] = [
      { id: 'home', title: '项目', home: true },
      { id: 'c-alpha', title: 'alpha 项目负责人' },
      { id: 'c-beta', title: 'beta 项目负责人' }
    ]
    const doneOld: Row = { number: 9, title: '[gamma] 旧任务', status: 'done', closedAt: threeDaysAgo }

    const calls: string[][] = []
    const run = async (args: string[]): Promise<Row> => {
      calls.push(args)
      if (args[0] === 'repo') return { repos }
      if (args[0] === 'worktree') return { worktrees: [] }
      if (args[1] === 'chats' && args[2] !== 'open') return { chats }
      if (args[1] === 'item') return { items: [item10, item11, doneOld] }
      return {}
    }

    const w = await mountWorker(createTestWorker(run, {
      clock: () => now,
      readConfig: bot => loadProjectConfig(bot, root),
      writeStage: (bot, name, stage) => saveProjectStage(bot, name, stage, root),
      writeArchived: (bot, name, arch) => saveProjectArchived(bot, name, arch, root)
    }))
    try {
      // 1. 队头点击卡内 Grill me -> 原地进入等待态并发送盘清指令
      const head0 = (await w.request('queue.getState')).activeQueue[0]
      assert.equal(head0.number, 10)
      await w.request('queue.grillItem', {
        itemNumber: 10, eventId: head0.eventId, projectName: 'alpha', itemTitle: head0.title, chatId: head0.chatId
      })
      assert.match(calls.at(-1)![3], /决策卡 Grill me 盘清[\s\S]*保持待办 #10 开启/)
      const waitingView = await w.request('queue.getState')
      assert.equal(waitingView.activeQueue[0].number, 10)
      assert.equal(waitingView.activeQueue[0].grillWaiting, true)

      // 2. 用户不等了点「先看下一条」-> 移到队尾先看 #11
      await w.request('queue.defer', { itemNumber: 10 })
      assert.equal((await w.request('queue.getState')).activeQueue[0].number, 11)

      // 3. AI 生成了第一道 Grill 小题（新 eventId）-> 自动清掉等待态并插回队头！
      item10 = { ...item10, lastEventId: 'e10-2', question: '【盘一盘】这周最急着用导出的是谁？\n- 财务对账 (recommended)\n- 管理层' }
      await w.request('queue.refresh')
      const grillQ1 = (await w.request('queue.getState')).activeQueue[0]
      assert.equal(grillQ1.number, 10)
      assert.equal(grillQ1.kind, 'grill')
      assert.equal(grillQ1.grillWaiting, false)

      // 4. 回答 Grill 第 1 问 -> 留在原地继续等待下一问（不消失！）
      await w.request('queue.respond', {
        itemNumber: 10, eventId: 'e10-2', projectName: 'alpha', itemTitle: grillQ1.title, chatId: grillQ1.chatId, responseText: '财务对账'
      })
      const midWait = (await w.request('queue.getState')).activeQueue[0]
      assert.equal(midWait.number, 10)
      assert.equal(midWait.grillWaiting, true)
      assert.match(midWait.grillNote, /财务对账/)

      // cancelGrill 可以随时退回原题
      await w.request('queue.cancelGrill', { itemNumber: 10 })
      assert.equal((await w.request('queue.getState')).activeQueue[0].grillWaiting, false)

      // 5. AI 推出最终【盘清确认】卡 -> 确认后直接出队并下发执行指令
      item10 = { ...item10, lastEventId: 'e10-3', question: '【盘清确认】优先做全字段 Excel 对账导出，立刻开工吗？' }
      await w.request('queue.refresh')
      const confirmCard = (await w.request('queue.getState')).activeQueue[0]
      assert.equal(confirmCard.kind, 'grill_confirm')
      await w.request('queue.respond', {
        itemNumber: 10, eventId: 'e10-3', projectName: 'alpha', itemTitle: confirmCard.title, chatId: confirmCard.chatId, responseText: '确认，立刻开始执行'
      })
      assert.match(calls.at(-1)![3], /确认最终盘清方案，请立刻开始执行/)
      assert.equal((await w.request('queue.getState')).activeQueue[0].number, 11)

      // 6. 验收卡防假完成按钮
      const rev = (await w.request('queue.getState')).activeQueue[0]
      await w.request('queue.respond', {
        itemNumber: 11, eventId: rev.eventId, projectName: 'beta', itemTitle: rev.title, chatId: rev.chatId, responseText: '其实没做完', isNotDone: true
      })
      assert.match(calls.at(-1)![3], /保持待办开启、不要关闭/)

      // 7. 结项归档：gamma 原本因 3 天前完工被标久未跟进，归档后移入 archivedProjects 且不再报 stale
      const beforeArch = await w.request('queue.getState', { tab: 'projects' })
      assert.equal(beforeArch.projectCounts.stale, 1)
      assert.equal(beforeArch.projectCounts.archived, 0)

      await w.request('queue.setArchived', { projectName: 'gamma', archived: true })
      const afterArch = await w.request('queue.getState', { tab: 'projects' })
      assert.equal(afterArch.projectCounts.stale, 0)
      assert.equal(afterArch.projectCounts.archived, 1)
      assert.equal(afterArch.projectCounts.total, 2)
      assert.deepEqual(afterArch.archivedProjects.map(p => p.name), ['gamma'])
      assert.deepEqual(loadProjectConfig('项目', root).archived, ['gamma'])
      assert.equal(loadProjectConfig('项目', root).stages.alpha, '初始阶段')

      // 恢复活跃
      await w.request('queue.setArchived', { projectName: 'gamma', archived: false })
      const restored = await w.request('queue.getState', { tab: 'projects' })
      assert.equal(restored.projectCounts.archived, 0)
      assert.equal(restored.projectCounts.stale, 1)

      // setStage 写入并保住 archived
      await w.request('queue.setStage', { projectName: 'alpha', stage: '灰度发布中' })
      assert.equal(loadProjectConfig('项目', root).stages.alpha, '灰度发布中')
      assert.equal(parseProjectConfig({ groups: [], stages: { a: 'x'.repeat(200) }, archived: ['g', 'g'] }).archived.length, 1)
    } finally { await w.deactivate() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('主会话已 done 但仅剩 monitoring 监控子命令时不误判为运行中', () => {
  const s = aggregate({
    repos: [{ id: 'r1', kind: 'git', displayName: 'hotel-booking', path: '/p/hotel-booking' }],
    items: [],
    chats: [],
    worktrees: [{
      workspaceKind: 'git', worktreeId: 'w1', repoId: 'r1', repo: 'hotel-booking', displayName: 'main',
      agents: [{
        agentType: 'codex', state: 'working', taskTitle: '旧发布任务',
        mainAgent: { state: 'done', outcome: 'success' },
        activity: { status: 'monitoring', title: '旧发布任务' }
      }]
    }]
  }, localState(), Date.now(), () => true).snapshot
  const p = s.projects.find(x => x.name === 'hotel-booking')!
  assert.equal(p.activeWorkers.length, 0)
  assert.notEqual(p.status, 'running')
})

test('双 Bot 聚合同号待办，并按卡片和项目归属回复、盘清、打开对话和派活', async () => {
  const repos = ['alpha', 'beta', 'gamma'].map(name => ({ id: name, kind: 'git', path: '/sample/' + name }))
  const front = {
    items: [{ number: 10, title: 'alpha 前台决策', status: 'needs_you', createdAt: 1, lastEventId: 'front', chat: { id: 'front-alpha' } }],
    chats: [{ id: 'front-home', home: true }, { id: 'front-alpha', title: 'alpha 负责人' }, { id: 'front-beta', title: 'beta 负责人' }]
  }
  const manager = {
    items: [{ number: 10, title: 'beta 后台决策', status: 'needs_you', createdAt: 2, lastEventId: 'manager', chat: { id: 'manager-beta' } }],
    chats: [{ id: 'manager-home', home: true }, { id: 'manager-beta', title: 'beta 负责人' }]
  }
  const calls: string[][] = []
  const run = async (args: string[]): Promise<Row> => {
    calls.push(args)
    const bot = args[args.indexOf('--bot') + 1]
    const source = bot === '项目经理' ? manager : front
    if (args[0] === 'repo') return { repos }
    if (args[1] === 'item') return { items: source.items }
    if (args[1] === 'chats' && args[2] !== 'open') return { chats: source.chats }
    if (args[0] === 'worktree') return { worktrees: [] }
    return {}
  }
  const w = await mountWorker(createTestWorker(run, { botMetaLoader: dualBotMeta }))
  try {
    for (const operation of ['item', 'chats']) {
      assert.deepEqual(calls.filter(args => args[1] === operation).map(args => args[args.indexOf('--bot') + 1]), ['项目', '项目经理'])
    }
    const queue = await w.request('queue.getState')
    assert.equal(queue.activeCount, 2)
    const [frontCard, managerCard] = queue.activeQueue
    assert.deepEqual(queue.activeQueue.map(c => [c.number, c.botName, c.projectName, c.chatId]), [
      [10, '项目', 'alpha', 'front-alpha'], [10, '项目经理', 'beta', 'manager-beta']
    ])
    const projects = (await w.request('queue.getState', { tab: 'projects' })).projects
    for (const [name, owner, chat] of [
      ['alpha', '项目', 'front-alpha'], ['beta', '项目经理', 'manager-beta'], ['gamma', '项目经理', null]
    ]) {
      const project = projects.find(p => p.name === name)
      assert.deepEqual([project?.primaryBotName, project?.primaryChatId], [owner, chat])
    }

    const reference = (c: typeof frontCard) => ({
      itemNumber: c.number, eventId: c.eventId, projectName: c.projectName, itemTitle: c.title, chatId: c.chatId
    })
    const beforeActions = calls.length
    await assert.rejects(w.request('queue.respond', { ...reference(frontCard), responseText: '采用 A' }), /待办已更新/)
    await w.request('queue.grillItem', { ...reference(managerCard), botName: managerCard.botName })
    assert.deepEqual((await w.request('queue.getState')).activeQueue.map(c => c.grillWaiting), [false, true])
    await w.request('queue.respond', { ...reference(frontCard), botName: frontCard.botName, responseText: '采用 A' })
    assert.deepEqual((await w.request('queue.getState')).activeQueue.map(c => c.botName), ['项目经理'])

    await assert.rejects(w.request('queue.openChat', { chatId: 'front-alpha', botName: '项目经理' }), /不在这个 Bot 中/)
    await w.request('queue.openChat', { chatId: 'front-alpha', botName: '项目' })
    await w.request('queue.openChat', { chatId: 'manager-beta', botName: '项目经理' })
    await w.request('queue.addTask', { projectName: 'alpha', chatId: 'manager-beta', taskText: '推进 alpha' })
    await w.request('queue.addTask', { projectName: 'beta', taskText: '推进 beta' })
    await w.request('queue.addTask', { projectName: 'gamma', taskText: '推进 gamma' })

    const actions = calls.slice(beforeActions)
    const messages = actions.filter(args => args[0] === 'agent')
    assert.deepEqual(messages.map(args => args.slice(0, 3)), [
      ['agent', 'send', 'orca_session_id:manager-beta'], ['agent', 'send', 'orca_session_id:front-alpha'],
      ['agent', 'send', 'orca_session_id:front-alpha'], ['agent', 'send', 'orca_session_id:manager-beta'],
      ['agent', 'send', 'orca_session_id:manager-home']
    ])
    assert.match(messages[0][3], /Grill me 盘清[\s\S]*beta 后台决策/)
    assert.match(messages[1][3], /alpha 前台决策[\s\S]*采用 A/)
    assert.match(messages[2][3], /主人的任务：推进 alpha/)
    assert.match(messages[3][3], /主人的任务：推进 beta/)
    assert.match(messages[4][3], /创建这个项目的专属负责人[\s\S]*推进 gamma/)
    assert.deepEqual(actions.filter(args => args[1] === 'chats'), [
      ['bot', 'chats', 'open', 'front-alpha', '--bot', '项目', '--focus', '--json'],
      ['bot', 'chats', 'open', 'manager-beta', '--bot', '项目经理', '--focus', '--json']
    ])
    assert.deepEqual(w.refusals, [])
  } finally { await w.deactivate() }
})

test('模型页从前台 Bot 读取默认值，校验和保存配置、保留项目覆写并恢复默认', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pq-models-'))
  try {
    const frontDir = join(root, 'front'), managerDir = join(root, 'manager')
    mkdirSync(frontDir)
    mkdirSync(managerDir)
    writeFileSync(join(frontDir, 'bot.json'), JSON.stringify({ name: '项目', agent: 'antigravity' }), 'utf8')
    writeFileSync(join(managerDir, 'bot.json'), JSON.stringify({ name: '项目经理', agent: 'claude' }), 'utf8')
    const file = join(frontDir, 'model-config.json')
    const defaults = defaultModelConfig()
    assert.deepEqual(loadModelConfig('项目', root), { config: defaults })
    assert.equal(existsSync(file), false)

    const makeWorker = () => createTestWorker(async () => emptySources(), {
      botMetaLoader: bot => loadBotMeta(bot, root),
      modelConfigLoader: bot => loadModelConfig(bot, root),
      modelConfigSaver: (bot, config) => saveModelConfig(bot, config, root)
    })
    let w = await mountWorker(makeWorker())
    try {
      const initial = await w.request('queue.getState', { tab: 'models' })
      assert.equal(initial.tab, 'models')
      assert.deepEqual(initial.botLayers, [
        { name: '项目', exists: true, agent: 'antigravity' }, { name: '项目经理', exists: true, agent: 'claude' }
      ])
      assert.deepEqual(initial.modelConfig, defaults)
      assert.equal(existsSync(file), false)

      const override = { agent: 'codex', model: 'alpha-special', effort: 'medium' }
      const configured = {
        ...defaults,
        roles: {
          backend: { ...defaults.roles.backend, model: 'shared-backend' },
          frontend: { ...defaults.roles.frontend, model: 'shared-frontend' },
          council: defaults.roles.council.map(seat => ({ ...seat, model: seat.id + '-review' }))
        },
        projectOverrides: { alpha: { backend: override, frontend: { ...defaults.roles.frontend, model: 'alpha-ui' } } }
      }
      await w.request('queue.saveModelConfig', configured)
      const saved = readFileSync(file, 'utf8')
      assert.deepEqual(JSON.parse(saved), configured)
      assert.equal(existsSync(join(managerDir, 'model-config.json')), false)

      await assert.rejects(w.request('queue.saveModelConfig', {
        ...configured, roles: { ...configured.roles, backend: { ...configured.roles.backend, model: ' ' } }
      }), /Agent、Model 和 Effort 均需填写/)
      await assert.rejects(w.request('queue.saveModelConfig', {
        ...configured, roles: { ...configured.roles, council: configured.roles.council.map(seat => ({ ...seat, id: 'same' })) }
      }), /议会席位 ID 重复/)
      await assert.rejects(w.request('queue.saveModelConfig', {
        ...configured, projectOverrides: { alpha: {} }
      }), /项目覆写需要项目名称和至少一个角色配置/)
      assert.equal(readFileSync(file, 'utf8'), saved)
      assert.deepEqual((await w.request('queue.getState', { tab: 'models' })).modelConfig, configured)

      await w.deactivate()
      w = await mountWorker(makeWorker())
      assert.deepEqual((await w.request('queue.getState', { tab: 'models' })).modelConfig, configured)
      await w.request('queue.resetModelConfig')
      assert.deepEqual(loadModelConfig('项目', root), { config: defaults })
      const reset = await w.request('queue.getState', { tab: 'models' })
      assert.deepEqual(reset.modelConfig, defaults)
      assert.deepEqual(reset.warnings, [])

      writeFileSync(file, '{bad json', 'utf8')
      await w.request('queue.refresh')
      const broken = await w.request('queue.getState', { tab: 'models' })
      assert.deepEqual(broken.modelConfig, defaults)
      assert.match(broken.warnings[0], /model-config\.json 读取失败/)
      assert.equal(readFileSync(file, 'utf8'), '{bad json')
    } finally { await w.deactivate() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('完工兜底静默记录两 Bot 的历史基线，只补发缺失回传的完工项且重启后不重复', async () => {
  const now = Date.now()
  const done = (number: number, title: string, closeNote = '', chatId = 'manager-owner'): Row => ({
    number, title, closeNote, status: 'done', closedAt: now, chat: { id: chatId }
  })
  const frontItems = [done(2, '前台历史任务', '', 'front-owner')]
  const managerItems = [done(1, '后台历史任务')]
  const sends: string[][] = []
  const run = async (args: string[]): Promise<Row> => {
    const front = args[args.indexOf('--bot') + 1] === '项目'
    if (args[1] === 'item') return { items: front ? frontItems : managerItems }
    if (args[1] === 'chats') return { chats: [{ id: front ? 'front-home' : 'manager-home', home: true }] }
    if (args[0] === 'orchestration') sends.push(args)
    return emptySources()
  }
  const host = mockHost()
  const makeWorker = () => createTestWorker(run, { clock: () => now, botMetaLoader: dualBotMeta })
  let w = await mountWorker(makeWorker(), { host })
  try {
    assert.deepEqual(sends, [])
    assert.deepEqual((await w.request('queue.getState')).watchdogStats, { running: true, triggeredCount: 0 })
    managerItems.push(done(5, '已回传任务', '已回传主聊天'), done(3, '另一个已回传任务', '已发送 [完工回传]'))
    frontItems.push(done(4, '前台主聊天任务', '', 'front-home'))
    const missing = done(2, '新增导出', '验收通过')
    missing.links = [
      { kind: 'dispatch', state: 'completed', report: { subject: '导出测试通过' } },
      { kind: 'pr', pr: { url: 'https://github.com/example/alpha/pull/2' } }
    ]
    managerItems.push(missing)
    await w.request('queue.refresh')
    assert.deepEqual(sends, [[
      'orchestration', 'send', '--to', 'bot:项目', '--type', 'handoff', '--subject', '[完工兜底回传] 新增导出',
      '--body', '已完工待办：项目经理 #2「新增导出」\n关闭说明：验收通过\n施工回执：导出测试通过\nPR：https://github.com/example/alpha/pull/2', '--json'
    ]])
    assert.deepEqual((await w.request('queue.getState')).watchdogStats, { running: true, triggeredCount: 1 })
    await w.request('queue.refresh')
    assert.equal(sends.length, 1)

    await w.deactivate()
    w = await mountWorker(makeWorker(), { host })
    assert.equal(sends.length, 1)
    assert.deepEqual((await w.request('queue.getState')).watchdogStats, { running: true, triggeredCount: 1 })
  } finally { await w.deactivate() }
})

test('完工兜底发送失败会提示，下次刷新补发成功后停止重试', async () => {
  const items: Row[] = []
  const sends: string[][] = []
  const run = async (args: string[]): Promise<Row> => {
    if (args[1] === 'item') return { items }
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }, { id: 'front-alpha', title: 'alpha 负责人' }] }
    if (args[0] === 'orchestration') {
      sends.push(args)
      if (sends.length === 1) throw new Error('发送暂时失败')
    }
    return emptySources()
  }
  const w = await mountWorker(createTestWorker(run))
  try {
    items.push({ number: 7, title: '前台项目完工', status: 'done', chat: { id: 'front-alpha' } })
    await w.request('queue.refresh')
    assert.equal(sends.length, 1)
    const failed = await w.request('queue.getState')
    assert.match(failed.warnings[0], /项目 #7 完工兜底回传失败，下次同步会重试：发送暂时失败/)
    assert.equal(failed.watchdogStats.triggeredCount, 0)

    await w.request('queue.refresh')
    assert.equal(sends.length, 2)
    assert.deepEqual(sends[1], sends[0])
    assert.equal(sends[1][7], '[完工兜底回传] 前台项目完工')
    const recovered = await w.request('queue.getState')
    assert.deepEqual(recovered.warnings, [])
    assert.equal(recovered.watchdogStats.triggeredCount, 1)
    await w.request('queue.refresh')
    assert.equal(sends.length, 2)
  } finally { await w.deactivate() }
})
