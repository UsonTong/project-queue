// @ts-ignore Node built-in
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { aggregate, currentView, DEFAULT_GROUPS, deferItem, emptySources, localState, parseProjectGroups, parseQuestion, until } from './queue-core'
import type { Row } from './queue-core'
import { createWorker, loadProjectGroups, resolveOrcaCli } from './worker'
import scenarios, { fixture } from './panel.check.ts'

test('提取首个有效问题、推荐理由、简短背景和纯文本的最后一个问题', () => {
  const q = parseQuestion({ gist: '**' + '背景'.repeat(100) + '**', decisions: [
    {}, { question: '第一问？', replies: [{ label: '同意', recommended: true, detail: '可撤回' }, {}] },
    { question: '第二问？' }] }, '预算')
  assert.equal(q.decisionCount, 2)
  assert.equal(q.question, '第一问？')
  assert.equal(q.summary.length, 120)
  assert.deepEqual(q.replies, [{ label: '同意', recommended: true, detail: '可撤回' }])
  const fallback = parseQuestion('之前的问题？\n补充的背景\n**现在怎么选？**\n- 打开预览 (recommended)\n- 继续修改', '主题')
  assert.equal(fallback.kind, 'review')
  assert.equal(fallback.question, '现在怎么选？')
  assert.equal(fallback.replies[0].recommended, true)
  assert.equal(parseQuestion('', '已修复').replies[0].label, '满意，标为完成')
  assert.equal(parseQuestion('', '项目选择').replies[0].label, '按推荐方案继续')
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

test('相同时间连续移到队尾，搁置到期，新问题马上出现，超时和陈旧键清理', () => {
  const now = Date.now(), state = localState()
  deferItem(state, 21, now); deferItem(state, 22, now); deferItem(state, 21, now)
  state.snoozedUntil[23] = until('2h', now)
  state.tailOrder[99] = now
  state.pendingHandled[24] = { at: now, eventId: 'e24', summary: '继续' }
  const build = (t: number) => aggregate(fixture, state, t, () => false)
  assert.deepEqual(build(now).snapshot.activeQueue.map(c => c.number), [22, 21])
  assert.equal(build(now).state.tailOrder[99], undefined)
  assert.equal(build(now + 600000).snapshot.activeQueue[0].number, 24)
  assert.equal(build(now + 7200000).snapshot.snoozedQueue.length, 0)
  state.pendingHandled[24].eventId = 'previous'
  assert.equal(build(now).snapshot.activeQueue[0].number, 24)
  const tomorrow = until('tomorrow', new Date(2026, 11, 31, 23, 50).getTime())
  assert.equal(tomorrow, new Date(2027, 0, 1, 9).getTime())
})

test('500 条数据分 25 页，聚焦页只读前两条，视图与筛选不会丢数据', () => {
  const items = Array.from({ length: 500 }, (_, i) => ({ ...fixture.items[0], number: i + 1, createdAt: i + 1 }))
  const s = aggregate({ ...fixture, items }, localState({ viewMode: 'list' }), Date.now(), () => false).snapshot
  const all = Array.from({ length: 25 }, (_, page) => currentView(s, { page }))
  assert.equal(all[24].activeCount, 500)
  assert.deepEqual(all.flatMap(v => v.activeQueue.map(c => c.number)), items.map(i => i.number))
  assert.equal(currentView(s, { page: 100 }).page, 24)
  assert.equal(currentView(s, { tab: 'projects', query: 'psd-' }).projects.length, 1)
  assert.equal(currentView(s, { tab: 'projects' }).activeQueue.length, 0)
  assert.equal(currentView({ ...s, viewMode: 'focus' }).activeQueue.length, 2)
})

test('离线场景所有操作、底栏和重启持久化都不启动外部命令', async () => {
  let calls = 0
  const stub = async () => { calls++; throw new Error('离线场景调用了 CLI') }
  const host = mockHost(scenarios.focus)
  let w = await mountWorker(createWorker(stub), { host })
  try {
    assert.equal((await w.request('queue.getState')).activeCount, 3)
    await w.request('queue.defer', { itemNumber: 21 })
    await w.request('queue.snooze', { itemNumber: 22, preset: 'tomorrow' })
    await w.request('queue.setViewMode', { viewMode: 'list' })
    await w.deactivate()
    w = await mountWorker(createWorker(stub), { host })
    const s = await w.request('queue.getState')
    assert.equal(s.viewMode, 'list')
    assert.deepEqual(s.activeQueue.map(v => v.number), [23, 21])
    await w.request('queue.unsnooze', { itemNumber: 22 })
    await w.request('queue.openChat', { chatId: 'c-erp' })
    await w.request('queue.addTask', { projectName: '工作笔记', taskText: '测试' })
    assert.match(await w.command('project-queue.refresh') as string, /待处理 3/)
    await w.command('project-queue.open')
    for (const c of (await w.request('queue.getState')).activeQueue) {
      await w.request('queue.respond', { itemNumber: c.number, itemTitle: c.title, eventId: c.eventId,
        projectName: c.projectName, chatId: c.chatId, responseText: '继续' })
    }
    assert.equal((await w.request('queue.getState')).activeCount, 0)
    assert.deepEqual(w.host.callsOf('statusBar.update').at(-1), { id: 'queue-status', text: '已清空 · 1 搁置', icon: 'check', tone: 'neutral' })
    await w.request('queue.unsnooze', { itemNumber: 24 })
    const c = (await w.request('queue.getState')).activeQueue[0]
    await w.request('queue.respond', { itemNumber: c.number, itemTitle: c.title, eventId: c.eventId,
      projectName: c.projectName, chatId: null, responseText: '继续' })
    assert.deepEqual(w.host.callsOf('statusBar.update').at(-1), { id: 'queue-status', text: '已清空', icon: 'check', tone: 'success' })
    assert.deepEqual(Object.keys(w.posts.at(-1)!.payload as object).sort(), ['activeCount', 'revision', 'snoozedCount'])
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
  const w = await mountWorker(createWorker(run))
  try {
    assert.equal((await w.request('queue.getState')).activeCount, 2)
    const c = (await w.request('queue.getState')).activeQueue.find(c => c.number === 22)!
    const answer = { itemNumber: 22, eventId: c.eventId, chatId: c.chatId, projectName: c.projectName,
      itemTitle: c.title, responseText: '满意，标为完成', isApproveComplete: true }
    const results = await Promise.allSettled([w.request('queue.respond', answer), w.request('queue.respond', answer)])
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected'])
    const sends = calls.filter(a => a[0] === 'agent')
    assert.equal(sends.length, 2)
    assert.deepEqual(sends[0], sends[1])
    assert.equal(sends[0][2], 'orca_session_id:c-design')
    assert.match(sends[0][3], /#22[\s\S]*关闭这条待办[\s\S]*下一条/)
    assert.ok(calls.some(a => a.join(' ') === 'bot chats open c-design --bot 项目 --json'))
    eventId = 'new-question'
    await w.request('queue.refresh')
    await assert.rejects(w.request('queue.respond', answer), /更新/)
    failSend = true
    await assert.rejects(w.request('queue.respond', { ...answer, eventId }), /发送失败/)
    assert.equal((await w.request('queue.getState')).activeCount, 2)
    failSend = false
    await w.request('queue.openChat', { chatId: 'c-design' })
    assert.ok(calls.at(-1)!.includes('--focus'))
    await w.request('queue.addTask', { projectName: c.projectName, chatId: 'c-design', taskText: '改导出' })
    assert.equal(calls.at(-1)![2], 'orca_session_id:c-design')
    await w.request('queue.addTask', { projectName: '工作笔记', taskText: '整理目录' })
    assert.equal(calls.at(-1)![2], 'orca_session_id:home')
    assert.match(calls.at(-1)![3], /创建.*专属负责人/)
    const other = (await w.request('queue.getState')).activeQueue.find(c => c.number === 90)!
    await w.request('queue.respond', { itemNumber: 90, eventId: other.eventId, chatId: null,
      projectName: other.projectName, itemTitle: other.title, responseText: '继续' })
    assert.equal(calls.at(-1)![2], 'orca_session_id:home')
    failPage = true
    await w.request('queue.refresh')
    const partial = await w.request('queue.getState')
    assert.match(partial.warnings[0], /读取中断/)
    assert.equal(partial.activeCount, 1)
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
    const w = await mountWorker(createWorker(run))
    try {
      const s = await w.request('queue.getState')
      assert.equal(pages, repeating ? 2 : 5)
      assert.equal(s.activeCount, pages)
      assert.equal(s.warnings.length, 1)
      assert.deepEqual(w.refusals, [])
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
  const w = await mountWorker(createWorker(run), { host })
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
    assert.deepEqual(w.refusals, [])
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
  const w = await mountWorker(createWorker(async () => { throw new Error('网络中断') }))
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
    assert.deepEqual(custom.groups[0].members, ['repo-a', 'repo-b'])
    assert.ok(custom.groups[0].terms.includes('新双仓项目'))

    const ungrouped = parseProjectGroups({ groups: [] })
    assert.deepEqual(ungrouped.groups, [])
    assert.equal(ungrouped.warning, undefined)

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
    const w = await mountWorker(createWorker(run, Date.now, () => ({ groups: dynamicGroups })))
    try {
      assert.equal((await w.request('queue.getState', { tab: 'projects' })).projectCount, 2)
      dynamicGroups = custom.groups
      await w.request('queue.refresh')
      const merged = await w.request('queue.getState', { tab: 'projects' })
      assert.equal(merged.projectCount, 1)
      assert.equal(merged.projects[0].name, '新双仓项目')
      assert.deepEqual(merged.projects[0].repos.map(r => r.name), ['repo-a', 'repo-b'])
    } finally { await w.deactivate() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
