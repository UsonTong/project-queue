// @ts-ignore Node built-in
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { randomUUID } from 'node:crypto'
import { assert, mockHost, mountWorker as mountRawWorker, test } from 'orca/testing'

async function mountWorker<T extends Parameters<typeof mountRawWorker>[0]>(
  worker: T & { whenInitialRefreshDone?: () => Promise<unknown> },
  options?: Parameters<typeof mountRawWorker>[1]
) {
  const mounted = await mountRawWorker(worker, options)
  await worker.whenInitialRefreshDone?.()
  return mounted
}
import { botTechnicalFeatures as technicalFeatures } from './review-card'
import { aggregate, classifyKernelEnvFault, cleanGoalTitle, currentView, DEFAULT_GROUPS, defaultModelConfig, deferItem, emptySources, formatKernelDecisionContext, formatKernelDecisionQuestion, inferOptionConsequence, localState, parseProjectConfig, parseProjectGroups, parseQuestion } from './queue-core'
import type { Row } from './queue-core'
import { createWorker, loadBotMeta, loadModelConfig, loadProjectConfig, loadProjectGroups, resolveOrcaCli, saveModelConfig, saveProjectArchived, saveProjectStage } from './worker'
import { fixture, scenarios } from './test-fixture'
import { KernelClient, type KernelEvent, type KernelTask } from './kernel-client'
import type { CanvasStateChunk, QueueCard } from './protocol'
import { BACKGROUND_CHAT_TITLE } from './background-chat'
import { CANVAS_STATE_BYTE_LIMIT, canvasJsonBytes } from './canvas-snapshot'
import { health } from './canvas-health'

const testChat = { id: 'queue-background', title: BACKGROUND_CHAT_TITLE, home: false, closed: false }
const botSend = (args: string[]) => args[0] === 'orchestration' && args[1] === 'send' && args[3]?.startsWith('bot:')
const sendBody = (args: string[]) => args[args.indexOf('--body') + 1]

type WorkerArgs = Parameters<typeof createWorker>
type TestWorkerOptions = NonNullable<WorkerArgs[5]> & {
  clock?: WorkerArgs[1]
  readConfig?: WorkerArgs[2]
  writeStage?: WorkerArgs[3]
  writeArchived?: WorkerArgs[4]
}

test('停工巡检在后台运行，巡检未返回时仍可读取和刷新面板', async () => {
  let started!: () => void, release!: (value: Row) => void
  const running = new Promise<void>(resolve => { started = resolve })
  const blocked = new Promise<Row>(resolve => { release = resolve })
  let cliActive = 0, cliPeak = 0
  const w = await mountWorker(createTestWorker(async args => {
    cliPeak = Math.max(cliPeak, ++cliActive)
    try {
      if (args[1] === 'run-list') {
        started()
        return await blocked
      }
      if (args[1] === 'worker-list') return { workers: [] }
      return { repos: [], worktrees: [], items: [], chats: [] }
    } finally { cliActive-- }
  }), { host: mockHost({ settings: { dataSourceMode: 'bots', stallWatchMode: 'dry-run' } }) })
  try {
    await running
    assert.equal((await w.request('queue.getState', { tab: 'projects' })).stallReport?.checkedAt, 0)
    await w.request('queue.refresh')
    release({ runs: [{ id: 'run_1' }] })
    const report = await w.request('queue.stallReport')
    assert.equal(report.mode, 'dry-run')
    assert.equal(report.runs, 1)
    assert.ok(cliPeak <= 2)
  } finally {
    release({ runs: [] })
    await w.deactivate()
  }
})

test('停工巡检与画布用量共用进行中的 worker-list，画布内核快照先返回', async () => {
  const kernel = fakeKernel()
  const started = gate(), blocked = gate()
  let inventories = 0, usageReads = 0
  const worker = await mountWorker(createTestWorker(async args => {
    if (args[1] === 'run-list') return { runs: [{ id: 'run_1' }] }
    if (args[1] === 'worker-list') {
      inventories++
      started.release()
      await blocked.ready
      return { workers: [] }
    }
    return fixture
  }, {
    kernelFetch: kernel.fetcher,
    usageReader: run => async () => {
      usageReads++
      await run(['orchestration', 'worker-list', '--limit', '100', '--json', '--full'])
      return undefined
    }
  }), { host: mockHost({ settings: { ...kernel.settings, stallWatchMode: 'dry-run' } }) })
  try {
    await promptly(started.ready)
    assert.equal((await promptly(worker.request('canvas.getState'))).connected, true)
    assert.equal(usageReads, 1)
    assert.equal(inventories, 1)
    blocked.release()
    assert.equal((await worker.request('queue.stallReport')).runs, 1)
    assert.equal(inventories, 1)
  } finally {
    blocked.release()
    await worker.deactivate()
    kernel.cleanup()
  }
})

const dualBotMeta: NonNullable<TestWorkerOptions['botMetaLoader']> = name => ({
  name, exists: name === '项目' || name === '项目经理', agent: name === '项目' ? 'antigravity' : 'claude'
})

function nonJsonPaths(value: unknown, path = '$'): string[] {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))) return []
  if (Array.isArray(value)) return Array.from(value, (entry, index) => nonJsonPaths(entry, `${path}[${index}]`)).flat()
  if (typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return Object.entries(value).flatMap(([key, entry]) => nonJsonPaths(entry, `${path}.${key}`))
  }
  return [`${path} (${String(value)})`]
}

function fakeKernel() {
  const root = mkdtempSync(join(tmpdir(), 'project-queue-kernel-'))
  const kernelConfigPath = join(root, 'client.json')
  const token = randomUUID()
  const url = 'http://127.0.0.1:7420'
  writeFileSync(kernelConfigPath, JSON.stringify({ url, token }), 'utf8')
  const project = (id: string, name: string, repoPath: string, status = 'active') =>
    ({ id, name, repoPath, status, maxConcurrency: 1, createdAt: 10, updatedAt: 20, autopilotEnabled: false })
  const task = (id: string, status: string, priority = 0, queueOrder = 1): KernelTask =>
    ({ id, projectId: 'k-alpha', title: id, status, priority, queueOrder, createdAt: 10, updatedAt: 20 })
  const decision = (id: string, taskId: string | null, createdAt: number) => ({
    id, projectId: 'k-alpha', taskId, kind: 'decide', title: id, question: id + '？',
    contextMd: '账本背景', options: [{ id: 'a', label: '采用 A', detail: '先试点' }, '采用 B'],
    recommendedOption: 'a', status: 'open', answerText: null as string | null, answeredAt: null, createdAt
  })
  const projects = [project('k-alpha', 'alpha', '/repos/alpha'), project('k-empty', '无任务', '/repos/empty'),
    project('k-archived', '已结项', '/repos/closed', 'archived')]
  const tasks = [task('普通排队', 'queued'), task('高优先级', 'rework_queued', 2, 2),
    task('另一条排队', 'queued', 0, 3), task('正在施工', 'running'), task('等待合并', 'ready_to_merge'),
    task('失败任务', 'failed')]
  const decisions = [decision('先确认/方案', '普通排队', 100), decision('再确认', '正在施工', 200), decision('独立问题', null, 300)]
  const seen: { route: string; body: Record<string, unknown>; authenticated: boolean; format: string | null; redirect?: string }[] = []
  const settings = { kernelConfigPath }
  const events: KernelEvent[] = [], cursors: number[] = []
  const controls = { offline: false, unauthorized: false, invalidResponse: false, conflict: false }
  const fetcher: typeof fetch = async (input, init) => {
    const address = new URL(String(input))
    const route = (init?.method ?? 'GET') + ' ' + address.pathname
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    const headers = new Headers(init?.headers)
    const authenticated = headers.get('Authorization') === 'Bearer ' + token
    seen.push({ route, body, authenticated, format: headers.get('Content-Type'), redirect: init?.redirect })
    if (controls.offline) throw new Error('网络异常 ' + token)
    if (!authenticated || controls.unauthorized) return Response.json({ error: token }, { status: 401 })
    if (controls.invalidResponse) return new Response('损坏的响应 ' + token)
    const status = { status: 'ok', now: new Date().toISOString(),
      activeTasks: tasks.filter(task => task.status === 'running').length,
      pendingDecisions: decisions.filter(card => card.status === 'open').length }
    switch (route) {
      case 'GET /health': return Response.json(status)
      case 'GET /api/projects': return Response.json(projects)
      case 'GET /api/tasks': return Response.json({ tasks })
      case 'GET /api/events': {
        const after = Number(address.searchParams.get('afterSeq'))
        cursors.push(after)
        return Response.json(events.filter(event => event.seq > after).slice(0, Number(address.searchParams.get('limit'))))
      }
      case 'GET /api/decisions': return Response.json(decisions.filter(card => card.status === 'open'))
      case 'POST /api/tasks': {
        const row = { ...task('new-' + tasks.length, 'queued', Number(body.priority ?? 0), tasks.length + 1),
          projectId: body.projectId as string, title: body.title as string,
          spec: body.spec as Record<string, unknown> | undefined }
        tasks.push(row)
        return Response.json(row, { status: 201 })
      }
      case 'POST /api/requests': {
        const created = ['req-1', 'req-2']
        return Response.json({ id: 'req-plan-1', taskIds: created }, { status: 201 })
      }
    }
    const parts = address.pathname.split('/')
    const id = decodeURIComponent(parts[3] ?? '')
    if (parts[2] === 'projects' && parts[4] === 'concurrency') {
      const proj = projects.find(p => p.id === id)
      const val = Number(body.maxConcurrency)
      if (!proj || !Number.isSafeInteger(val) || val < 1 || val > 8) return Response.json({ error: token }, { status: 400 })
      const previousMaxConcurrency = proj.maxConcurrency
      proj.maxConcurrency = val
      return Response.json({ projectId: proj.id, previousMaxConcurrency, maxConcurrency: val })
    }
    if (parts[4] === 'answer') {
      const card = decisions.find(card => card.id === id)
      if (!card || typeof body.answer !== 'string') return Response.json({ error: token }, { status: 400 })
      card.status = 'answered'
      card.answerText = body.answer
      return Response.json(card)
    }
    if (parts[4] === 'pause' || parts[4] === 'resume') {
      const row = tasks.find(task => task.id === id)
      if (!row) return Response.json({}, { status: 404 })
      row.status = parts[4] === 'pause' ? 'paused' : 'queued'
      return Response.json(row)
    }
    if (parts[4] === 'cancel') {
      const row = tasks.find(task => task.id === id)
      if (!row || typeof body.reason !== 'string' || !body.reason.trim()) return Response.json({ error: token }, { status: 400 })
      row.status = 'cancelled'
      return Response.json(row)
    }
    if (parts[4] === 'defer') {
      const row = tasks.find(task => task.id === id)
      if (!row || controls.conflict) return Response.json({ error: token }, { status: 409 })
      row.queueOrder = Math.max(...tasks.map(task => task.queueOrder)) + 1
      return Response.json({ queueOrder: row.queueOrder, deferCount: 1 })
    }
    return Response.json({ error: token }, { status: 404 })
  }
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  return { seen, token, url, kernelConfigPath, settings, controls, fetcher, projects, tasks, decisions, project, decision, events, cursors, cleanup }
}

test('画布快照保留活跃、近期失败、决策、依赖和可信进度，历史裁剪不影响统计', async () => {
  const now = new Date(2026, 0, 2, 12).getTime()
  const kernel = fakeKernel()
  const long = '说明🚧\n\\\"'.repeat(900)
  const makeTask = (id: string, status: string, updatedAt = now): KernelTask => ({
    id, status, projectId: 'k-alpha', title: id, priority: 0, queueOrder: 1, createdAt: updatedAt, updatedAt,
    spec: { goal: long, acceptance: [long, long], constraints: [long] },
    verdictEvidence: {
      review: { status: 'passed', summary: long },
      checks: [{ id: 'check', status: 'passed', detail: long }],
      commands: [{ file: 'test', args: [long], exitCode: 0 }]
    }
  })
  const day = 86400000
  const history = Array.from({ length: 560 }, (_, i) => makeTask(
    `history-${i}`, i < 32 ? 'done' : i % 2 ? 'cancelled' : 'done', i < 32 ? now - i * 100 : now - 12 * day
  ))
  const ancestor = makeTask('older-dependency', 'done', now - 20 * day)
  const queued = { ...makeTask('queued', 'queued'), dependsOn: [ancestor.id], blockedBy: [ancestor.id], parentTaskId: ancestor.id }
  const recentFailures = ['failed-1', 'failed-2', 'failed-3'].map(id => makeTask(id, 'failed', now - 1000))
  const persistedFault: KernelTask = { ...makeTask('model-fault', 'failed', now - 9 * day), executionHealth: {
    health: 'model_failure', failureClass: 'insufficient_balance', lastProgress: '已完成 2/5', lastProgressAt: now - 10 * day
  } }
  const active = [queued, makeTask('running', 'running'), makeTask('verifying', 'verifying'), makeTask('decision', 'needs_decision')]
  kernel.tasks.splice(0, kernel.tasks.length, ...active, ...recentFailures, persistedFault, ancestor, ...history)
  kernel.decisions.splice(0, kernel.decisions.length, { ...kernel.decision('open', 'decision', now), contextMd: long, question: long })
  for (const [index, [eventType, payload]] of ([
    ['task.dispatched', { provider: 'codex', model: 'fixture-model' }],
    ['execution.progress', { message: '已完成 2/6' }],
    ['execution.progress', { error: 'HTTP 429 model error ' + long, botName: '执行Bot', model: 'fixture-model' }],
    ['lease.heartbeat', {}]
  ] as const).entries()) {
    kernel.events.push({ seq: index + 1, eventId: 'event-' + index, eventType, entityId: 'running', taskId: 'running', ts: now - 5000 + index, payload })
  }
  const w = await mountWorker(createTestWorker(async () => emptySources(), { clock: () => now, kernelFetch: kernel.fetcher }),
    { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    const state = await w.request('canvas.getState')
    const size = canvasJsonBytes(JSON.stringify(state))
    console.log('Canvas mixed-load UTF-8 bytes:', size)
    assert.ok(size < CANVAS_STATE_BYTE_LIMIT)
    assert.equal(state.snapshotId, undefined)
    assert.deepEqual(state.totals, { running: 2, queued: 1, decisions: 1, delivered: 32 })
    const alpha = state.projects.find(project => project.kernelProjectId === 'k-alpha')!
    const tasks = new Map(alpha.tasks.map(task => [task.id, task]))
    for (const task of [...active, ...recentFailures, ancestor, persistedFault]) assert.ok(tasks.has(task.id), task.id)
    assert.equal(state.omittedHistory, 552)
    assert.equal(alpha.omittedHistory, 552)
    assert.equal(tasks.get('decision')?.decision?.id, 'open')
    assert.deepEqual(tasks.get('queued')?.predecessors, [ancestor.id])
    assert.deepEqual(tasks.get('queued')?.blockedBy, [ancestor.id])
    assert.equal(tasks.get('queued')?.parentTaskId, ancestor.id)
    assert.ok((tasks.get('queued')?.spec?.goal?.length ?? 0) <= 320)
    const reporting = health(tasks.get('running')!)
    assert.equal(reporting?.bot, '执行Bot')
    assert.equal(reporting?.model, 'fixture-model')
    assert.equal(reporting?.execution, '执行中')
    assert.equal(reporting?.reason, '请求受限')
    assert.deepEqual(reporting?.progress, { text: '已完成 2/6', at: now - 4999 })
    assert.deepEqual(health(tasks.get(persistedFault.id)!)?.progress, { text: '已完成 2/5', at: now - 10 * day })
    assert.equal(health(tasks.get(persistedFault.id)!)?.execution, '失败')
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('画布在必要数据本身超限时分帧，刷新期间仍能完整读取同一快照', async () => {
  const kernel = fakeKernel()
  const now = new Date(2026, 0, 2, 12).getTime()
  const title = '多字节🚧\n\\\"\t'.repeat(100)
  kernel.tasks.splice(0, kernel.tasks.length, ...Array.from({ length: 600 }, (_, i): KernelTask => ({
    id: 'queue-' + i, projectId: 'k-alpha', title, status: 'queued', priority: 0, queueOrder: i, createdAt: now, updatedAt: now,
    ...(i > 0 ? { blockedBy: ['queue-' + (i - 1)] } : { spec: { lane: 'express' } })
  })))
  kernel.decisions.length = 0
  const expressLimits = { global: 3, perProject: 1, activeGlobal: 1, activeByProject: { 'k-alpha': 1 } }
  const verifyLimits = { global: 6, perProject: 2, perProjectHeavy: 2, perProjectFast: 1 }
  const kernelFetch: typeof fetch = async (input, init) => {
    const response = await kernel.fetcher(input, init)
    return new URL(String(input)).pathname === '/health'
      ? Response.json({ ...await response.json(), expressLimits, verifyLimits }) : response
  }
  const w = await mountWorker(createTestWorker(async () => emptySources(), { clock: () => now, kernelFetch }),
    { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    const first = await w.request('canvas.getState')
    const headerBytes = canvasJsonBytes(JSON.stringify(first))
    assert.ok(headerBytes < CANVAS_STATE_BYTE_LIMIT)
    assert.ok(first.snapshotId !== undefined)
    const snapshotId = first.snapshotId!
    kernel.tasks.pop()
    const updated = await w.request('canvas.refresh', { forceUsage: false })
    assert.ok(updated.snapshotId !== undefined && updated.snapshotId !== snapshotId)
    assert.ok(canvasJsonBytes(JSON.stringify(updated)) < CANVAS_STATE_BYTE_LIMIT)
    const pieces: string[] = []
    let largest = 0
    let offset: number | undefined = 0
    while (offset !== undefined) {
      const chunk: CanvasStateChunk = await w.request('canvas.stateChunk', { snapshotId, offset })
      const size = canvasJsonBytes(JSON.stringify(chunk))
      largest = Math.max(size, largest)
      assert.ok(size < CANVAS_STATE_BYTE_LIMIT)
      assert.ok(chunk.nextOffset === undefined || chunk.nextOffset > offset)
      pieces.push(chunk.text)
      offset = chunk.nextOffset
    }
    const full = JSON.parse(pieces.join('')) as typeof first
    console.log('Canvas overflow UTF-8 bytes:', { headerBytes, largest, chunks: pieces.length })
    assert.ok(pieces.length > 1)
    assert.equal(full.compactDetails, true)
    assert.deepEqual(full.expressLimits, expressLimits)
    assert.deepEqual(full.verifyLimits, verifyLimits)
    assert.equal(full.totals.queued, 600)
    const tasks = full.projects.flatMap(project => project.tasks)
    assert.deepEqual(tasks.map(task => task.id), Array.from({ length: 600 }, (_, i) => 'queue-' + i))
    assert.equal(tasks[0].lane, 'express')
    assert.equal(tasks[1].lane, undefined)
    assert.deepEqual(tasks.at(-1)?.blockedBy, ['queue-598'])
    assert.equal(tasks.at(-1)?.title, tasks[0].title)
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('内核转发随后台刷新启动，重启接续游标，不重发历史完工或已投递事件', async () => {
  const kernel = fakeKernel()
  kernel.projects[0].autopilotEnabled = true
  const done = (seq: number): KernelEvent => ({
    seq, eventId: 'done-' + seq, ts: 1, eventType: 'task.completed', entityId: '正在施工', taskId: '正在施工',
    payload: { delivery: { branch: 'kernel/修复', commit: 'c0ffee' }, verdict: 'verified' }
  })
  kernel.events.push(done(1))
  const sends: string[][] = []
  const host = mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } })
  const start = () => mountWorker(createTestWorker(async args => {
    if (args[1] === 'chats') return { chats: [{ id: 'owner', title: '项目: k-alpha 项目负责人' }] }
    if (args[1] === 'send' && args.includes('handoff')) sends.push(args)
    return {}
  }, { kernelFetch: kernel.fetcher }), { host })
  let worker = await start()
  const settled = async (sent: number) => {
    for (let i = 0; i < 50; i++) {
      await new Promise(resolve => setTimeout(resolve, 5))
      const stats = (await worker.request('queue.getState')).forwardStats
      if (stats?.running && stats.sent === sent) return
    }
    throw new Error('转发状态未更新')
  }
  try {
    await settled(0)
    kernel.events.push(done(2))
    await worker.request('queue.refresh')
    await settled(1)
    await worker.deactivate()
    kernel.events.push(done(3))
    worker = await start()
    await settled(2)
    assert.deepEqual(kernel.cursors, [0, 1, 2])
    assert.equal(sends.length, 2)
    assert.deepEqual(sends[0].slice(0, 10), ['orchestration', 'send', '--to', 'bot:项目', '--chat', testChat.id, '--type', 'handoff', '--from', 'plugin:local.project-queue'])
    assert.match(sends[0].join(' '), /done-2/)
    assert.match(sends[1].join(' '), /done-3/)
    assert.ok(kernel.seen.filter(call => call.route === 'GET /api/events').every(call => call.authenticated))
  } finally { await worker.deactivate(); kernel.cleanup() }
})

test('混合模式不打开面板也按时转发新卡，显式声明插件身份以免从临时目录猜测发件人', async () => {
  const kernel = fakeKernel()
  kernel.projects[0].autopilotEnabled = true
  const sends: string[][] = []
  const commands: string[][] = []
  const host = mockHost({
    settings: { ...kernel.settings, dataSourceMode: 'hybrid', refreshSeconds: 5 },
    storage: { ['kernelEventJournal:' + kernel.url]: { cursor: 673, sent: 0, receipts: [], seedBefore: 0, lastFailure: '' } }
  })
  const worker = await mountWorker(createTestWorker(async args => {
    commands.push(args)
    if (args[1] === 'chats') return { chats: [{ id: 'halo-owner', title: '项目: k-alpha 项目负责人' }] }
    if (args[1] === 'send' && args.includes('handoff')) {
      sends.push(args)
      if (!args.includes('--from')) throw Object.assign(new Error('多个工作区'), { code: 'selector_ambiguous' })
    }
    return emptySources()
  }, { kernelFetch: kernel.fetcher, botMetaLoader: dualBotMeta }), { host })
  try {
    kernel.events.push(
      { seq: 674, eventId: 'skip-decision', ts: Date.now(), eventType: 'decision.opened', entityId: '先确认/方案', taskId: '普通排队', payload: {} },
      { seq: 675, eventId: 'done-card', ts: Date.now(), eventType: 'task.completed', entityId: '正在施工', taskId: '正在施工',
        payload: { delivery: { branch: 'kernel/done', commit: 'abc1234' }, verdict: 'verified' } }
    )
    for (let i = 0; i < 75 && !worker.logs.some(line => line.includes('1/3 sent')); i++)
      await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(kernel.cursors.slice(0, 2), [673, 673])
    assert.equal(sends.length, 1)
    assert.deepEqual(sends[0].slice(0, 10), ['orchestration', 'send', '--to', 'bot:项目',
      '--chat', testChat.id, '--type', 'handoff', '--from', 'plugin:local.project-queue'])
    assert.ok(!sends[0].join(' ').includes('[内核 待决策]'))
    assert.ok(commands.every(args => !args.includes('bot:项目经理') && (!args.includes('项目经理') || args[1] === 'item')))
    assert.match(worker.logs.join(' '), /内核事件转发 #675 → bot:项目\/队列后台执行 1\/3 sent/)
  } finally { await worker.deactivate(); kernel.cleanup() }
})

test('启动自检每次激活只读探测 UT，人工核对后刷新与重启均不恢复告警', async () => {
  const kernel = fakeKernel()
  const host = mockHost({
    settings: { ...kernel.settings, dataSourceMode: 'kernel' },
    storage: { ['kernelEventJournal:' + kernel.url]: { cursor: 717, sent: 7, seedBefore: 0, lastFailure: '', receipts: [
      { seq: 713, eventId: 'closed-task', state: 'failed', attempts: 3, projectId: 'halo-sfc', target: 'owner',
        subject: '[内核 任务完成] halo-sfc #713', at: 20 }
    ] } }
  })
  const sends: string[][] = []
  const start = () => mountWorker(createTestWorker(async args => {
    sends.push(args)
    if (sends.length > 1) throw Object.assign(new Error('失败'), { code: 'bot_not_found' })
    return { chats: [] }
  }, { kernelFetch: kernel.fetcher }), { host })
  let worker = await start()
  const ready = async () => {
    for (let i = 0; i < 60; i++) {
      const state = await worker.request('queue.getState')
      if (state.forwardStats?.running && state.forwardCheck !== '进行中') return state
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error('等待内核转发状态超时')
  }
  try {
    const first = await ready()
    assert.equal(first.forwardCheck, '通过')
    assert.match(worker.logs.join(' '), /转发通道自检 → bot:UT 通过/)
    assert.equal(first.forwardStats?.alerts[0].eventId, 'closed-task')
    await worker.request('queue.confirmForward', { eventId: 'closed-task' })
    assert.deepEqual((await worker.request('queue.getState')).forwardStats?.alerts, [])
    await worker.request('queue.refresh')
    assert.equal(sends.length, 1)
    await worker.deactivate()
    worker = await start()
    const second = await ready()
    assert.deepEqual(second.forwardStats?.alerts, [])
    assert.equal(second.forwardStats?.sent, 7)
    assert.equal(second.forwardCheck, '失败（bot_not_found）')
    assert.match(worker.logs.join(' '), /转发通道自检 → bot:UT 失败（bot_not_found）/)
    assert.equal(sends.length, 2)
    assert.deepEqual(sends, Array.from({ length: 2 }, () => ['bot', 'chats', '--bot', 'UT', '--json']))
  } finally { await worker.deactivate(); kernel.cleanup() }
})

test('内核项目没有匹配的 Bot 时，三个标签的视图和面板响应都符合严格 JSON', async () => {
  const kernel = fakeKernel()
  const sandbox = kernel.project('k-sandbox', 'e2e-sandbox', '/home/test/e2e-sandbox')
  kernel.projects.splice(0, kernel.projects.length, sandbox)
  kernel.tasks.length = 0
  kernel.decisions.length = 0
  const tabs = ['queue', 'projects', 'models'] as const
  const views = (snapshot: Parameters<typeof currentView>[0]) =>
    tabs.flatMap(tab => nonJsonPaths(currentView(snapshot, { tab }), tab))
  const w = await mountWorker(createTestWorker(async () => ({}), { kernelFetch: kernel.fetcher }),
    { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    const snapshotFor = (decisions: typeof kernel.decisions) => aggregate(
      emptySources(), localState(), 1000, () => false, '项目', true, DEFAULT_GROUPS, {}, 2, [],
      { useBots: false, kernel: { ledger: { projects: [sandbox], tasks: [], decisions }, numberFor: () => -1, complete: true } }
    ).snapshot
    const standalone = { ...kernel.decision('独立问题', null, 100), projectId: sandbox.id }
    const violations = [...views(snapshotFor([])), ...views(snapshotFor([standalone]))]
    for (const tab of tabs) {
      const defaultView = await w.request('queue.getState', { tab })
      assert.equal(defaultView.tab, tab)
      assert.equal(defaultView.kernelStatus?.connected, true)
      if (tab !== 'queue') assert.deepEqual(defaultView.projects, [])
      const view = await w.request('queue.getState', { tab, includeHidden: true })
      if (tab !== 'queue') assert.deepEqual(view.projects.map(project => project.name), ['e2e-sandbox'])
      violations.push(...nonJsonPaths(view, `queue.getState/${tab}`))
    }
    kernel.decisions.push(standalone)
    await w.request('queue.refresh')
    const defaultQueue = await w.request('queue.getState', { tab: 'queue' })
    assert.deepEqual(defaultQueue.activeQueue, [])
    const queue = await w.request('queue.getState', { tab: 'queue', includeHidden: true })
    assert.equal(queue.activeQueue[0].decisionId, standalone.id)
    violations.push(...nonJsonPaths(queue, 'queue.getState/queue'))
    assert.deepEqual(violations, [])
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('面板出口按 JSON 规则规范化载荷与异步返回值', async () => {
  const at = new Date('2026-12-11T00:00:00Z')
  const config = Object.assign(defaultModelConfig(), {
    extra: { absent: undefined, numbers: [1, NaN, Infinity, -Infinity, undefined], at,
      map: new Map(), set: new Set(), callback: () => {} }
  })
  const w = await mountWorker(createTestWorker(async () => ({}), { modelConfigLoader: () => ({ config }) }),
    { host: mockHost({ settings: { dataSourceMode: 'bots' } }) })
  try {
    const view = await w.request('queue.getState', { tab: 'models' })
    assert.deepEqual(nonJsonPaths(view), [])
    assert.deepEqual((view.modelConfig as typeof config).extra, {
      numbers: [1, null, null, null, null], at: at.toISOString(), map: {}, set: {}
    })
    assert.ok(Number.isNaN(config.extra.numbers[1]))
    const refreshed = await w.request('queue.refresh')
    assert.deepEqual(nonJsonPaths(refreshed), [])
    assert.deepEqual(w.posts.at(-1)?.payload, refreshed)
    assert.deepEqual(nonJsonPaths(w.posts.at(-1)?.payload), [])
  } finally {
    await w.deactivate()
  }
})

test('内核 HTTP 客户端携带授权，读取原始和包装列表，按真实协议答卡、入队和延后', async () => {
  const kernel = fakeKernel()
  try {
    const api = await KernelClient.fromFile(kernel.kernelConfigPath, kernel.fetcher)
    const { health, ledger } = await api.readLedger()
    assert.equal(health.activeTasks, 1)
    assert.equal(health.pendingDecisions, 3)
    assert.deepEqual(ledger, { projects: kernel.projects, tasks: kernel.tasks, decisions: kernel.decisions })
    await api.answerDecision('先确认/方案', '采用 A')
    const task = { projectId: 'k-alpha', title: '新任务', spec: { description: '完整任务说明' }, priority: 2 }
    const saved = await api.addTask(task)
    assert.equal(saved.priority, 2)
    const deferred = await api.deferTask('普通排队')
    assert.ok(deferred.queueOrder > saved.queueOrder)
    assert.deepEqual(kernel.seen.map(call => call.route), [
      'GET /health', 'GET /api/projects', 'GET /api/tasks', 'GET /api/decisions',
      'POST /api/decisions/' + encodeURIComponent('先确认/方案') + '/answer', 'POST /api/tasks',
      'POST /api/tasks/' + encodeURIComponent('普通排队') + '/defer'
    ])
    assert.ok(kernel.seen.every(call => call.authenticated && call.redirect === 'error'))
    assert.ok(kernel.seen.slice(4).every(call => call.format === 'application/json'))
    assert.deepEqual(kernel.seen[4].body, { answer: '采用 A' })
    assert.deepEqual(kernel.seen[5].body, task)
    assert.deepEqual(kernel.seen[6].body, {})

    kernel.controls.unauthorized = true
    await assert.rejects(api.health(), /^Error: 内核请求未完成（HTTP 401）$/)
    kernel.controls.unauthorized = false
    kernel.controls.invalidResponse = true
    await assert.rejects(api.listProjects(), /^Error: 内核返回的数据格式异常$/)
    kernel.controls.offline = true
    await assert.rejects(api.listDecisions(), /^Error: 暂时连不上编排内核$/)
    writeFileSync(kernel.kernelConfigPath, '{"token": "' + kernel.token + '", "url": ', 'utf8')
    await assert.rejects(KernelClient.fromFile(kernel.kernelConfigPath, kernel.fetcher), /^Error: 内核客户端配置格式无效$/)
  } finally { kernel.cleanup() }
})

test('仅内核模式只有一次启动通道自检，账本读写走 HTTP，回答后队头立即更新', async () => {
  const kernel = fakeKernel()
  const cli: string[][] = []
  const w = await mountWorker(createTestWorker(async args => {
    cli.push(args)
    if (args[0] === 'bot') return { chats: [{ id: 'kernel-front', home: true }] }
    return {}
  }, { kernelFetch: kernel.fetcher }), { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    const queue = () => w.request('queue.getState')
    const ledger = () => w.request('queue.getState', { tab: 'projects' })
    const initial = await ledger()
    assert.deepEqual(initial.kernelStatus, { mode: 'kernel', connected: true, url: kernel.url, activeTasks: 1, pendingDecisions: 3 })
    assert.deepEqual(initial.projects.map(p => p.projectId), ['k-alpha', 'k-empty'])
    assert.deepEqual(initial.archivedProjects.map(p => p.projectId), ['k-archived'])
    const alpha = initial.projects[0]
    assert.equal(alpha.source, 'kernel')
    assert.deepEqual(alpha.plannedItems.map(t => t.title), ['高优先级', '普通排队', '另一条排队'])
    assert.deepEqual(alpha.runningItems.map(t => t.title), ['正在施工'])
    assert.deepEqual(alpha.waitingItems?.map(t => t.title), ['等待合并'])
    assert.equal(alpha.recentClosed[0]?.status, 'failed')

    const first = (await queue()).activeQueue[0]
    const ref = (card: typeof first) => ({ itemNumber: card.number, botName: card.botName, decisionId: card.decisionId,
      eventId: card.eventId, projectName: card.projectName, itemTitle: card.title, chatId: card.chatId })
    assert.equal(first.decisionId, '先确认/方案')
    assert.equal(first.projectId, 'k-alpha')
    assert.equal(first.summary, '账本背景')
    assert.deepEqual(first.replies.map(r => [r.label, r.recommended]), [['采用 A', true], ['采用 B', false]])
    await w.request('queue.defer', ref(first))
    const second = (await queue()).activeQueue[0]
    assert.equal(second.decisionId, '再确认')
    assert.deepEqual((await ledger()).projects[0].plannedItems.map(t => t.title), ['高优先级', '另一条排队', '普通排队'])
    await w.request('queue.defer', ref(second))
    const third = (await queue()).activeQueue[0]
    assert.equal(third.decisionId, '独立问题')
    assert.equal(kernel.seen.filter(call => call.route.endsWith('/defer')).length, 1)
    await w.request('queue.respond', { ...ref(third), responseText: '直接执行' })
    assert.equal(kernel.decisions[2].answerText, '直接执行')
    assert.deepEqual((await queue()).activeQueue.map(c => c.decisionId), ['先确认/方案', '再确认'])
    assert.equal((await queue()).kernelStatus?.pendingDecisions, 2)
    assert.equal((await ledger()).projects[0].activeNeedsYouCount, 2)
    await assert.rejects(w.request('queue.respond', { ...ref(third), responseText: '重复答案' }), /待办已更新/)

    const added = await w.request('queue.addTask', { projectName: 'alpha', projectId: 'k-alpha', taskText: '回归验证' })
    assert.match(added.message, /内核任务队列/)
    assert.equal((await ledger()).projects[0].plannedItems.at(-1)?.title, '回归验证')
    await w.request('queue.refresh')
    assert.deepEqual((await queue()).activeQueue.map(c => c.decisionId), ['先确认/方案', '再确认'])
    kernel.controls.conflict = true
    await w.request('queue.defer', ref(first))
    assert.equal((await queue()).activeQueue[0].decisionId, '再确认')
    const longTask = '📌'.repeat(300)
    await w.request('queue.addTask', { projectName: 'alpha', projectId: 'k-alpha', taskText: longTask })
    const body = kernel.seen.at(-1)?.body
    assert.equal(String(body?.title).length, 499)
    assert.deepEqual(body?.spec, { description: longTask })
    assert.equal(cli.length, 1)
    assert.deepEqual(cli[0], ['bot', 'chats', '--bot', 'UT', '--json'])

    await w.request('queue.grillItem', ref(first))
    await w.request('queue.grill', { projectName: 'alpha', projectId: 'k-alpha' })
    await w.request('queue.openChat', { source: 'kernel' })
    assert.equal(cli.filter(botSend).length, 2)
    assert.ok(cli.every(args => args[0] !== 'agent'))
    assert.ok(cli.some(args => args.includes('--focus')))
    assert.equal((await queue()).activeCount, 2)
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('画布同步、决策与轻操作不等后台轮询，拒绝非法状态和重复提交', async () => {
  const kernel = fakeKernel(), reading = gate(), blocked = gate()
  let hold = false
  const calls: string[][] = []
  const worker = await mountWorker(createTestWorker(async args => {
    calls.push(args)
    return { chats: [{ id: 'home', home: true }] }
  }, { kernelFetch: async (input, init) => {
    if (hold && new URL(String(input)).pathname === '/api/tasks') {
      hold = false
      reading.release()
      await blocked.ready
    }
    return kernel.fetcher(input, init)
  } }), { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    hold = true
    const refresh = worker.request('queue.refresh')
    await promptly(reading.ready)
    const state = await promptly(worker.request('canvas.getState'))
    assert.equal(state.totals.decisions, 3)
    assert.equal(state.projects[0].tasks.find(t => t.id === '普通排队')?.tone, 'decision')
    assert.deepEqual(nonJsonPaths(state), [])
    const taskId = '另一条排队'
    const pause = { action: 'pause' as const, taskId }
    const results = await promptly(Promise.allSettled([
      worker.request('canvas.taskAction', pause), worker.request('canvas.taskAction', pause)
    ]))
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected'])
    const paused = await worker.request('canvas.refresh')
    assert.equal(paused.projects[0].tasks.find(t => t.id === taskId)?.tone, 'paused')
    await assert.rejects(worker.request('canvas.taskAction', { action: 'defer', taskId }), /任务状态/)
    await worker.request('canvas.taskAction', { action: 'resume', taskId })
    await worker.request('canvas.getState')
    await worker.request('canvas.taskAction', { action: 'defer', taskId })
    assert.deepEqual(kernel.seen.filter(c => c.route.startsWith('POST')).map(c => c.route),
      ['pause', 'resume', 'defer'].map(action => 'POST /api/tasks/' + encodeURIComponent(taskId) + '/' + action))
    await promptly(worker.request('canvas.openChat', { projectId: 'k-alpha' }))
    await promptly(worker.request('canvas.openQueue'))
    assert.ok(calls.some(args => args[2] === 'open' && args[3] === 'home' && args.includes('项目')))
    assert.ok(calls.some(args => args[0] === 'plugin' && args.includes('project-queue')))
    assert.ok(calls.every(args => !args.includes('项目经理')))
    blocked.release()
    await refresh
    const good = await worker.request('canvas.refresh')
    kernel.controls.offline = true
    const stale = await worker.request('canvas.refresh')
    assert.equal(stale.connected, false)
    assert.equal(stale.syncedAt, good.syncedAt)
    assert.deepEqual(stale.projects, good.projects)
  } finally { blocked.release(); await worker.deactivate(); kernel.cleanup() }
})

function parallelBotCommands() {
  let active = 0, peak = 0
  const commands: string[][] = []
  const run = async (args: string[]) => {
    commands.push(args)
    peak = Math.max(peak, ++active)
    try {
      await new Promise(resolve => setTimeout(resolve, 8))
      const manager = args.includes('项目经理')
      if (args[0] === 'repo') return { repos: [
        { kind: 'git', path: '/repos/alpha', displayName: 'alpha Bot' },
        { kind: 'git', path: '/repos/beta', displayName: '双 Bot 项目' }
      ] }
      if (args[0] === 'worktree') return { worktrees: [] }
      if (args[1] === 'chats') return { chats: [{ home: true, id: manager ? 'manager-home' : 'front-home' }] }
      return { items: [{
        number: 1, title: manager ? 'alpha Bot 镜像卡' : '双 Bot 项目待办', status: 'needs_you', createdAt: 15,
        decisionId: manager ? '先确认/方案' : undefined, lastEventId: manager ? 'manager-event' : 'front-event'
      }] }
    } finally { active-- }
  }
  return { commands, run, peak: () => peak }
}

test('混合模式显式启用双 Bot 后按仓库合并、按 ID 去重，内核离线时保留双 Bot，CLI 最多两路', async () => {
  const kernel = fakeKernel()
  const cli = parallelBotCommands()
  kernel.projects.push(kernel.project('k-same-name', '双 Bot 项目', '/repos/unrelated'))
  const w = await mountWorker(createTestWorker(cli.run, { botMetaLoader: dualBotMeta, kernelFetch: kernel.fetcher }),
    { host: mockHost({ settings: { ...kernel.settings, managerBotName: '项目经理' } }) })
  try {
    const projects = await w.request('queue.getState', { tab: 'projects' })
    assert.equal(projects.kernelStatus?.mode, 'hybrid')
    assert.equal(projects.projects.filter(p => p.name === 'alpha Bot').length, 0)
    assert.equal(projects.projects.find(p => p.projectId === 'k-alpha')?.botProjectName, 'alpha Bot')
    assert.equal(projects.projects.filter(p => p.name === '双 Bot 项目').length, 2)
    const online = await w.request('queue.getState')
    assert.equal(online.activeCount, 4)
    assert.deepEqual(online.activeQueue.map(card => card.source), ['bot', 'kernel'])
    assert.equal(cli.commands.length, 8)
    assert.equal(cli.commands.filter(args => args[0] === 'bot' && args[1] === 'chats' && args.includes('UT')).length, 1)
    assert.equal(cli.peak(), 2)

    await w.request('queue.addTask', { projectName: '双 Bot 项目', projectId: 'k-same-name', taskText: '指定内核项目' })
    assert.equal(kernel.tasks.at(-1)?.projectId, 'k-same-name')
    assert.equal(cli.commands.length, 8)
    kernel.controls.offline = true
    await w.request('queue.refresh')
    const fallback = await w.request('queue.getState')
    assert.equal(fallback.kernelStatus?.connected, false)
    assert.match(fallback.kernelStatus?.error ?? '', /暂时连不上编排内核/)
    assert.equal(fallback.activeCount, 2)
    assert.ok(fallback.activeQueue.every(card => card.source === 'bot'))
    assert.equal((await w.request('queue.getState', { tab: 'projects' })).projects.length, 2)
    assert.ok(!JSON.stringify(fallback).includes(kernel.token))
    assert.equal(cli.commands.filter(args => args[0] === 'repo').length, 1)
    assert.equal(cli.peak(), 2)

    kernel.controls.offline = false
    await w.request('queue.refresh')
    assert.equal((await w.request('queue.getState')).activeCount, 4)
    assert.equal((await w.request('queue.getState')).kernelStatus?.connected, true)
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('仅双 Bot 模式分别读取活跃及历史待办，CLI 最多两路且无内核请求', async () => {
  const cli = parallelBotCommands()
  const kernel = fakeKernel()
  const w = await mountWorker(createTestWorker(cli.run, { botMetaLoader: dualBotMeta, kernelFetch: kernel.fetcher }),
    { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'bots', managerBotName: '项目经理' } }) })
  try {
    assert.equal((await w.request('queue.getState')).activeCount, 2)
    assert.equal((await w.request('queue.getState')).kernelStatus, undefined)
    assert.equal(cli.commands.length, 7)
    assert.equal(cli.peak(), 2)
    assert.deepEqual(kernel.seen, [])
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

function createTestWorker(run: NonNullable<WorkerArgs[0]>, {
  clock, readConfig = () => ({ groups: DEFAULT_GROUPS, stages: {}, archived: [] }),
  writeStage = () => { throw new Error('测试需要注入阶段写入器') },
  writeArchived = () => { throw new Error('测试需要注入归档写入器') },
  botMetaLoader = name => ({ name, exists: name === '项目', agent: 'antigravity' }),
  modelConfigLoader = () => ({ config: defaultModelConfig() }),
  modelConfigSaver = () => { throw new Error('测试需要注入模型配置写入器') },
  kernelFetch = async () => { throw new Error('测试需要注入内核连接') },
  wsFactory,
  catalogLoader = async () => ({ agents: [], synced: true, fetchedAt: 0 }),
  botLaunchLoader = async () => null,
  worktreeTimeoutMs,
  usageReader
}: TestWorkerOptions = {}) {
  return createWorker(async args => {
    if (botSend(args)) {
      assert.equal(args[args.indexOf('--chat') + 1], testChat.id)
      assert.ok(args.includes('--chat') && !args.includes('--item'))
    }
    const result = await run(args)
    if (args[0] === 'bot' && args[1] === 'chats' && args[2] === '--bot') {
      return { ...result, chats: [...(Array.isArray(result.chats) ? result.chats : []), testChat] }
    }
    return result
  }, clock, readConfig, writeStage, writeArchived,
    { botMetaLoader, modelConfigLoader, modelConfigSaver, kernelFetch, wsFactory, catalogLoader, botLaunchLoader, worktreeTimeoutMs, usageReader })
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

function replyTo(card: QueueCard) {
  return { itemNumber: card.number, botName: card.botName, decisionId: card.decisionId, eventId: card.eventId,
    projectName: card.projectName, itemTitle: card.title, chatId: card.chatId, responseText: '按推荐方案' }
}

function gate() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

async function promptly<T>(result: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([result, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('交互被后台任务阻塞')), 2000)
    })])
  } finally { clearTimeout(timer) }
}

test('queue.respond 复用缓存，在两路刷新均阻塞时立即更新，随后自动推送新问题', async () => {
  const blocked = gate(), busy = gate(), followup = gate()
  let worktreeReads = 0, activeReads = 0, waiting = 0
  const calls: string[][] = []
  const worker = await mountWorker(createTestWorker(async args => {
    calls.push(args)
    const activeItems = args[1] === 'item' && !args.includes('--all')
    if (activeItems) activeReads++
    if (args[0] === 'worktree') worktreeReads++
    if (args[0] === 'worktree' && worktreeReads === 2 || activeItems && activeReads === 2) {
      if (++waiting === 2) busy.release()
      await blocked.ready
    }
    if (activeItems && activeReads >= 3) {
      followup.release()
      return { items: [{ ...fixture.items[0], lastEventId: 'next' }] }
    }
    return fixture
  }), { host: mockHost({ settings: { dataSourceMode: 'bots' } }) })
  const refresh = worker.request('queue.refresh')
  try {
    await promptly(busy.ready)
    const [card, second] = (await worker.request('queue.getState')).activeQueue
    const start = calls.length
    const result = await promptly(worker.request('queue.respond', { ...replyTo(card), chatId: 'untrusted' }))
    assert.equal(result.activeCount, 3)
    assert.deepEqual(worker.posts.at(-1)?.payload, result)
    assert.deepEqual(calls.slice(start).filter(botSend).map(args => args.slice(0, 6)),
      [['orchestration', 'send', '--to', 'bot:项目', '--chat', testChat.id]])
    const [current, third] = (await worker.request('queue.getState')).activeQueue
    assert.equal(current.number, second.number)
    await promptly(worker.request('queue.defer', replyTo(second)))
    await promptly(worker.request('queue.grillItem', replyTo(third)))
    await promptly(worker.request('queue.grill', { projectName: card.projectName }))
    blocked.release()
    await refresh
    assert.equal((await worker.request('queue.getState')).activeCount, 3)
    await promptly(followup.ready)
    await worker.request('queue.refresh')
    const latest = await worker.request('queue.getState')
    assert.equal(latest.activeQueue[0].eventId, 'next')
    assert.deepEqual(worker.posts.at(-1)?.payload, { revision: latest.revision, activeCount: 1 })
  } finally {
    blocked.release()
    await refresh
    await worker.deactivate()
  }
})

test('queue.respond 不等慢速存储，连续回复按最新状态持久化', async () => {
  const blocked = gate(), writing = gate()
  let hold = false
  const host = mockHost(scenarios.focus)
  const module = createTestWorker(async () => { throw new Error('离线模拟不应投递') })
  const worker = await mountWorker({
    ...module,
    default: orca => module.default({ ...orca, storage: {
      ...orca.storage,
      async set(key, value) {
        if (hold && key === 'queueState') {
          writing.release()
          await blocked.ready
        }
        return orca.storage.set(key, value)
      }
    } })
  }, { host })
  try {
    hold = true
    const [first, second] = (await worker.request('queue.getState')).activeQueue
    assert.equal((await promptly(worker.request('queue.respond', replyTo(first)))).activeCount, 3)
    await promptly(writing.ready)
    assert.equal((await promptly(worker.request('queue.respond', replyTo(second)))).activeCount, 2)
    blocked.release()
    await worker.request('queue.refresh')
    assert.deepEqual(Object.keys(localState(host.data().storage.queueState).pendingHandled), ['21', '22'])
  } finally { blocked.release(); await worker.deactivate() }
})

test('queue.respond 投递 Home 待办的答复到队列后台并立刻摘卡', async () => {
  const home = { id: 'front', home: true }
  const sends: string[][] = []
  const worker = await mountWorker(createTestWorker(async args => {
    if (args[1] === 'chats') return { chats: [home] }
    if (botSend(args)) sends.push(args)
    return { ...emptySources(), items: [{ ...fixture.items[0], number: 381, chat: { id: home.id } }] }
  }), { host: mockHost({ settings: { dataSourceMode: 'bots' } }) })
  try {
    const answer = replyTo((await worker.request('queue.getState')).activeQueue[0])
    assert.equal((await worker.request('queue.respond', answer)).activeCount, 0)
    assert.equal(sends.length, 1)
    assert.match(sendBody(sends[0]), /待办 #381[\s\S]*问题：[\s\S]*主人的回复：[\s\S]*orca bot item set 381[\s\S]*worker/)
    assert.equal((await worker.request('queue.getState')).activeCount, 0)
  } finally { await worker.deactivate() }
})

test('queue.respond 投递中不移卡且拒绝同卡并发，网络失败保留原题并允许重试', async () => {
  const sending = gate(), blocked = gate()
  let attempts = 0
  const worker = await mountWorker(createTestWorker(async args => {
    if (!botSend(args)) return fixture
    if (++attempts === 1) {
      sending.release()
      await blocked.ready
      throw Object.assign(new Error('投递网络中断'), { uncertain: true })
    }
    return {}
  }), { host: mockHost({ settings: { dataSourceMode: 'bots' } }) })
  try {
    const answer = replyTo((await worker.request('queue.getState')).activeQueue[0])
    const first = worker.request('queue.respond', answer)
    await promptly(sending.ready)
    assert.equal((await worker.request('queue.getState')).activeCount, 4)
    await assert.rejects(promptly(worker.request('queue.respond', { ...answer, botName: undefined })), /重复提交/)
    await assert.rejects(promptly(worker.request('queue.grillItem', answer)), /重复提交/)
    blocked.release()
    await assert.rejects(first, /投递网络中断/)
    assert.equal(attempts, 1)
    assert.equal((await worker.request('queue.getState')).activeCount, 4)
    assert.equal((await worker.request('queue.respond', answer)).activeCount, 3)
    assert.equal(attempts, 2)
  } finally { blocked.release(); await worker.deactivate() }
})

test('内核答复失败保留卡片，重复点击只提交一次，旧刷新不能恢复已回答的决策', async () => {
  const kernel = fakeKernel(), reading = gate(), blocked = gate()
  let hold = false
  const worker = await mountWorker(createTestWorker(async () => ({}), {
    kernelFetch: async (input, init) => {
      const response = await kernel.fetcher(input, init)
      if (hold && new URL(String(input)).pathname === '/api/decisions') {
        reading.release()
        await blocked.ready
      }
      return response
    }
  }), { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    const answer = replyTo((await worker.request('queue.getState')).activeQueue[0])
    kernel.controls.unauthorized = true
    await assert.rejects(worker.request('queue.respond', answer), /HTTP 401/)
    assert.equal((await worker.request('queue.getState')).activeCount, 3)
    kernel.controls.unauthorized = false
    hold = true
    const refresh = worker.request('queue.refresh')
    await promptly(reading.ready)
    const replies = await promptly(Promise.allSettled([worker.request('queue.respond', answer),
      worker.request('queue.respond', answer)]))
    assert.deepEqual(replies.map(r => r.status), ['fulfilled', 'rejected'])
    assert.equal(kernel.seen.filter(call => call.route.endsWith('/answer')).length, 2) // 401 + one successful POST
    blocked.release()
    await refresh
    const latest = await worker.request('queue.getState')
    assert.equal(latest.kernelStatus?.pendingDecisions, 2)
    assert.ok(latest.activeQueue.every(card => card.decisionId !== answer.decisionId))
  } finally { blocked.release(); await worker.deactivate(); kernel.cleanup() }
})

test('注入命令执行器检查分页、重复提交与后台路由', async () => {
  let eventId = 'first', failSend = false, failPage = false
  const calls: string[][] = []
  const run = async (args: string[]): Promise<Row> => {
    calls.push(args)
    if (args[0] === 'repo') return { repos: fixture.repos }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'item') {
      if (!args.includes('--all')) return { items: [{ ...fixture.items[1], lastEventId: eventId }], nextCursor: 'open-more' }
      if (!args.includes('--cursor')) return { items: [{ ...fixture.items[1], lastEventId: eventId }], nextCursor: 'p2' }
      if (failPage) throw new Error('读取中断')
      return { items: [{ number: 90, title: '工作笔记归档', status: 'needs_you', lastEventId: 'e90' }] }
    }
    if (args[1] === 'chats' && args[2] !== 'open') return { chats: fixture.chats }
    if (botSend(args)) {
      if (failSend) throw new Error('发送失败')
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
    const sends = calls.filter(botSend)
    assert.equal(sends.length, 1)
    assert.match(sendBody(sends[0]), /#22[\s\S]*关闭这条待办[\s\S]*下一条/)
    eventId = 'new-question'
    await w.request('queue.refresh')
    await assert.rejects(w.request('queue.respond', answer), /更新/)
    failSend = true
    await assert.rejects(w.request('queue.respond', { ...answer, eventId }), /发送失败/)
    failSend = false
    await w.request('queue.openChat', { chatId: 'c-design' })
    assert.ok(calls.at(-1)!.includes('--focus'))
    await w.request('queue.addTask', { projectName: c.projectName, chatId: 'c-design', taskText: '改导出' })
    assert.match(sendBody(calls.at(-1)!), /主人的任务：改导出/)
    await w.request('queue.addTask', { projectName: '工作笔记', taskText: '整理目录' })
    assert.match(sendBody(calls.at(-1)!), /主人的任务：整理目录/)
    failPage = true
    await w.request('queue.refresh')
    const partial = await w.request('queue.getState')
    assert.ok(partial.warnings.some(warning => /读取中断/.test(warning)))
    assert.equal(partial.activeCount, 2)
    assert.deepEqual(w.refusals, [])
  } finally { await w.deactivate() }
})

test('历史读超过五页，重复游标保留已加载的页并告警', async () => {
  for (const repeating of [true, false]) {
    let pages = 0
    const run = async (args: string[]) => {
      if (args[1] !== 'item') return emptySources()
      if (!args.includes('--all')) return { items: [], nextCursor: 'open-more' }
      pages++
      return { items: [{ number: pages, status: 'needs_you' }], nextCursor: repeating ? 'again' : pages < 6 ? String(pages) : '' }
    }
    const w = await mountWorker(createTestWorker(run))
    try {
      const s = await w.request('queue.getState')
      assert.equal(pages, repeating ? 2 : 6)
      assert.equal(s.activeCount, pages)
      assert.equal(s.warnings.length, repeating ? 2 : 1)
    } finally { await w.deactivate() }
  }
})

test('状态事件和定时刷新在 CLI 冷却内继续读取内核，停用时取消尚未触发的事件', async () => {
  let reads = 0, httpReads = 0
  const kernel = fakeKernel()
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
  const run = async (args: string[]) => {
    if (args[0] === 'repo') reads++
    return emptySources()
  }
  const host = mockHost({ settings: { ...kernel.settings, refreshSeconds: 5 } })
  const w = await mountWorker(createTestWorker(run, { kernelFetch: async (input, init) => {
    if (new URL(String(input)).pathname === '/health') httpReads++
    return kernel.fetcher(input, init)
  } }), { host })
  const event = { workspaceId: 'ws', paneKey: 'main', state: 'working' as const, receivedAt: Date.now() }
  try {
    await w.emit('agent.status.changed', event)
    await w.emit('agent.status.changed', event)
    assert.equal(reads, 1)
    await delay(1700)
    assert.equal(reads, 1)
    assert.equal(httpReads, 2)
    await delay(3600)
    assert.equal(reads, 1)
    assert.equal(httpReads, 3)
    await w.emit('agent.status.changed', event)
  } finally { await w.deactivate(); kernel.cleanup() }
  await delay(1650)
  assert.equal(httpReads, 3)
})

test('双面板共享 CLI 冷却，隐藏 180 秒、可见 60 秒、仓库 5 分钟、历史 10 分钟', async () => {
  const kernel = fakeKernel()
  const start = Date.now()
  let now = start
  let onMessage: ((message: unknown) => void) | undefined
  let activeGate: ReturnType<typeof gate> | undefined
  const calls: string[][] = []
  const run = async (args: string[]) => {
    calls.push(args)
    if (args[1] === 'item') {
      if (!args.includes('--all')) {
        await activeGate?.ready
        return { items: [{ ...fixture.items[0], lastEventId: 'bot-' + now }] }
      }
      return args.includes('--cursor')
        ? { items: [fixture.items[6]] } : { items: [], nextCursor: 'history-2' }
    }
    return fixture
  }
  const counts = () => ({
    repo: calls.filter(a => a[0] === 'repo').length,
    worktrees: calls.filter(a => a[0] === 'worktree').length,
    active: calls.filter(a => a[1] === 'item' && !a.includes('--all')).length,
    history: calls.filter(a => a.includes('--all')).length
  })
  const w = await mountWorker(createTestWorker(run, {
    clock: () => now, kernelFetch: kernel.fetcher,
    wsFactory: () => ({
      addEventListener: (type, fn) => { if (type === 'message') onMessage = fn },
      close() {}
    })
  }), { host: mockHost({ settings: { ...kernel.settings, refreshSeconds: 15 } }) })
  async function tick(elapsed: number) {
    now = start + elapsed
    onMessage?.({ data: '{"type":"changed"}' })
    await new Promise(resolve => setTimeout(resolve, 300))
    await w.request('canvas.getState')
  }
  try {
    assert.deepEqual(counts(), { repo: 1, worktrees: 1, active: 1, history: 2 })
    await tick(15_000)
    await tick(179_000)
    assert.deepEqual(counts(), { repo: 1, worktrees: 1, active: 1, history: 2 })
    await tick(180_000)
    assert.deepEqual(counts(), { repo: 1, worktrees: 2, active: 2, history: 2 })

    await w.request('polling.visibility', { visible: true })
    await tick(239_000)
    assert.equal(counts().active, 2)
    activeGate = gate()
    kernel.decisions.push({ ...kernel.decisions[0], id: '新内核卡', taskId: null })
    kernel.tasks.push({ ...kernel.tasks[0], id: '新内核任务', status: 'running' })
    await tick(240_000)
    assert.deepEqual(counts(), { repo: 1, worktrees: 3, active: 3, history: 2 })
    assert.equal((await w.request('queue.getState')).kernelStatus?.pendingDecisions, 4)
    assert.ok((await w.request('canvas.getState')).projects.some(p => p.tasks.some(t => t.id === '新内核任务')))
    activeGate.release()
    await new Promise(resolve => setTimeout(resolve, 50))
    await w.request('polling.visibility', { visible: true })
    await tick(300_000)
    assert.deepEqual(counts(), { repo: 2, worktrees: 4, active: 4, history: 2 })
    await tick(600_000)
    assert.deepEqual(counts(), { repo: 3, worktrees: 5, active: 5, history: 4 })

    now += 1000
    for (const decision of kernel.decisions) decision.status = 'answered'
    activeGate = gate()
    const manual = [w.request('queue.refresh'), w.request('queue.refresh')]
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(counts().active, 6)
    activeGate.release()
    await Promise.all(manual)
    const updated = await w.request('queue.getState')
    assert.equal(updated.activeQueue.find(card => card.source === 'bot')?.eventId, 'bot-' + now)
    assert.deepEqual(counts(), { repo: 3, worktrees: 6, active: 6, history: 6 })
  } finally {
    activeGate?.release()
    await w.deactivate()
    kernel.cleanup()
  }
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
      assert.match(sendBody(calls.at(-1)!), /决策卡 Grill me 盘清[\s\S]*保持待办 #10 开启/)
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
      assert.match(sendBody(calls.at(-1)!), /确认最终盘清方案，请立刻开始执行/)
      assert.equal((await w.request('queue.getState')).activeQueue[0].number, 11)

      // 6. 验收卡防假完成按钮
      const rev = (await w.request('queue.getState')).activeQueue[0]
      await w.request('queue.respond', {
        itemNumber: 11, eventId: rev.eventId, projectName: 'beta', itemTitle: rev.title, chatId: rev.chatId, responseText: '其实没做完', isNotDone: true
      })
      assert.match(sendBody(calls.at(-1)!), /保持待办开启、不要关闭/)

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

test('五条历史单无对话列表仍能逐条展示，刷新和本地跳过只读取旧 Bot 待办', async () => {
  const calls: string[][] = []
  const items = Array.from({ length: 5 }, (_, i) => ({
    number: i + 1, title: '历史单 ' + (i + 1), status: 'needs_you', createdAt: i + 1, lastEventId: 'old-' + i
  }))
  const worker = await mountWorker(createTestWorker(async args => {
    calls.push(args)
    if (args.includes('项目经理')) return { items }
    return emptySources()
  }, { botMetaLoader: dualBotMeta }), { host: mockHost({ settings: { dataSourceMode: 'bots', managerBotName: '项目经理' } }) })
  try {
    await worker.request('queue.refresh')
    const seen = new Set<number>()
    for (let i = 0; i < 5; i++) {
      const view = await worker.request('queue.getState')
      assert.equal(view.activeCount, 5)
      const card = view.activeQueue[0]
      assert.equal(card.botName, '项目经理')
      assert.equal(card.title, '历史单 ' + card.number)
      seen.add(card.number)
      await worker.request('queue.defer', { itemNumber: card.number, botName: card.botName })
    }
    assert.equal(seen.size, 5)
    assert.deepEqual(calls.filter(args => args.includes('项目经理')).map(args => args.includes('--all')),
      [false, true, false, true])
    assert.ok(calls.every(args => !args.includes('send')))
  } finally { await worker.deactivate() }
})

test('双 Bot 聚合同号待办，历史单回复按归属投递，派活走前台后台对话', async () => {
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
  const w = await mountWorker(createTestWorker(run, { botMetaLoader: dualBotMeta }),
    { host: mockHost({ settings: { managerBotName: '项目经理' } }) })
  try {
    for (const operation of ['item', 'chats']) {
      assert.deepEqual(calls.filter(args => args[1] === operation && !args.includes('UT') && !args.includes('--all')).map(args => args[args.indexOf('--bot') + 1]),
        operation === 'item' ? ['项目', '项目经理'] : ['项目'])
    }
    const queue = await w.request('queue.getState')
    assert.equal(queue.activeCount, 2)
    const [frontCard, managerCard] = queue.activeQueue
    assert.deepEqual(queue.activeQueue.map(c => [c.number, c.botName, c.projectName, c.chatId]), [
      [10, '项目', 'alpha', 'front-alpha'], [10, '项目经理', 'beta', 'manager-beta']
    ])
    const projects = (await w.request('queue.getState', { tab: 'projects' })).projects
    for (const [name, owner, chat] of [
      ['alpha', '项目', 'front-alpha'], ['beta', '项目', 'front-beta'], ['gamma', '项目', null]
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
    const messages = actions.filter(botSend)
    assert.deepEqual(messages.map(args => args[3]), ['bot:项目经理', 'bot:项目', 'bot:项目', 'bot:项目', 'bot:项目'])
    assert.match(sendBody(messages[0]), /Grill me 盘清[\s\S]*beta 后台决策/)
    assert.match(sendBody(messages[1]), /alpha 前台决策[\s\S]*采用 A/)
    assert.match(sendBody(messages[2]), /主人的任务：推进 alpha/)
    assert.match(sendBody(messages[3]), /主人的任务：推进 beta/)
    assert.match(sendBody(messages[4]), /主人的任务：推进 gamma/)
    assert.deepEqual(actions.filter(args => args[1] === 'chats' && args[2] === 'open'), [
      ['bot', 'chats', 'open', 'front-alpha', '--bot', '项目', '--focus', '--json'],
      ['bot', 'chats', 'open', 'front-home', '--bot', '项目', '--focus', '--json']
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
    const host = mockHost({ settings: { managerBotName: '项目经理' } })
    let w = await mountWorker(makeWorker(), { host })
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
      w = await mountWorker(makeWorker(), { host })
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
    if (args[0] === 'orchestration' && args.includes('handoff')) sends.push(args)
    return emptySources()
  }
  const host = mockHost({ settings: { managerBotName: '项目经理' } })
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
      'orchestration', 'send', '--to', 'bot:项目', '--chat', testChat.id, '--type', 'handoff',
      '--from', 'plugin:local.project-queue', '--subject', '[完工兜底回传] 新增导出',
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
    if (args[0] === 'orchestration' && args.includes('handoff')) {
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
    assert.equal(sends[1][sends[1].indexOf('--subject') + 1], '[完工兜底回传] 前台项目完工')
    const recovered = await w.request('queue.getState')
    assert.deepEqual(recovered.warnings, [])
    assert.equal(recovered.watchdogStats.triggeredCount, 1)
    await w.request('queue.refresh')
    assert.equal(sends.length, 2)
  } finally { await w.deactivate() }
})

test('画布一键去拍板优先聚焦指定决策卡、推送队列聚焦事件，并在宿主无法切面板时安全降级', async () => {
  const kernel = fakeKernel()
  let failOpenPanel = false
  const calls: string[][] = []
  const w = await mountWorker(createTestWorker(async args => {
    calls.push(args)
    if (args[0] === 'plugin' && args[1] === 'open') {
      if (failOpenPanel) throw new Error('no_workspace')
      return { opened: true }
    }
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    return emptySources()
  }, { kernelFetch: kernel.fetcher }), { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    // 初始队头是「先确认/方案」，点击第二张卡「再确认」去拍板应直接把它提到队头并推送 queue.focus
    const before = await w.request('queue.getState')
    assert.equal(before.activeQueue[0].decisionId, '先确认/方案')

    const res = await w.request('canvas.openQueue', { decisionId: '再确认' })
    assert.equal(res.opened, true)
    assert.equal(res.focused, true)
    assert.match(res.message, /已定位该决策卡/)
    assert.ok(w.posts.some(p => p.event === 'queue.focus' && (p.payload as { decisionId?: string })?.decisionId === '再确认'))
    assert.ok(calls.some(a => a[0] === 'plugin' && a[1] === 'open' && a.includes('project-queue')))

    const focused = await w.request('queue.getState')
    assert.equal(focused.activeQueue[0].decisionId, '再确认')

    // 当宿主拒绝跨面板打开（如 no_workspace）时，安全降级不抛错并给出清晰引导文案
    failOpenPanel = true
    const degraded = await w.request('canvas.openQueue', { decisionId: '独立问题' })
    assert.equal(degraded.opened, false)
    assert.equal(degraded.focused, true)
    assert.match(degraded.message, /请点顶栏「项目待处理队列」直接拍板/)
    assert.equal((await w.request('queue.getState')).activeQueue[0].decisionId, '独立问题')
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('混合模式画布透传 bot:项目 waiting 待办，后台接管任务不误报等你拍板', async () => {
  const kernel = fakeKernel()
  const aidouProj = kernel.project('aidou-ev-platform', 'aidou-ev-platform', '/repos/aidou-ev-platform')
  const aidouTaskId = '95e3b13c-2256-4954-a8b9-c3fb6d6b0b32'
  kernel.projects.splice(0, kernel.projects.length, aidouProj)
  kernel.tasks.splice(0, kernel.tasks.length, {
    id: aidouTaskId, projectId: aidouProj.id, title: 'Role A 买家端 5 类车型改造',
    status: 'needs_decision', priority: 1, queueOrder: 1, createdAt: 100, updatedAt: 200
  })
  kernel.decisions.splice(0, kernel.decisions.length, {
    ...kernel.decision('dec-95e3b13c', aidouTaskId, 150),
    projectId: aidouProj.id
  })
  const w = await mountWorker(createTestWorker(async args => {
    if (args[0] === 'repo') return { repos: [{ id: 'r1', kind: 'git', path: '/repos/aidou-ev-platform', displayName: 'aidou-ev-platform' }] }
    if (args[1] === 'item') return {
      items: [{
        number: 226, status: 'waiting', title: 'aidou-ev-platform 阶段 3 冲刺',
        wait: { text: '买家端改造（95e3b13c）等内核修好后自动复验；UT 回复即唤醒。' }
      }]
    }
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    return emptySources()
  }, { kernelFetch: kernel.fetcher }), { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'hybrid' } }) })
  try {
    const state = await w.request('canvas.getState')
    assert.equal(state.totals.decisions, 0)
    const card = state.projects[0].tasks.find(t => t.id === aidouTaskId)!
    assert.equal(card.tone, 'paused')
    assert.equal(card.label, '后台处理中')
    assert.equal(card.backgroundHandled, true)
    assert.equal(card.decision?.id, 'dec-95e3b13c')
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('画布并发热调、批量并行与串行派活、AI 拆单、取消任务与工作区跳转安全降级', async () => {
  const kernel = fakeKernel()
  const w = await mountWorker(createTestWorker(async args => {
    if (args[0] === 'worktree' && args[1] === 'activate') throw new Error('wsl_only')
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    return emptySources()
  }, { kernelFetch: kernel.fetcher }), { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    const initial = await w.request('canvas.getState')
    assert.equal(initial.projects[0].kernelProjectId, 'k-alpha')
    assert.equal(initial.projects[0].maxConcurrency, 1)

    // 1. Hot-tune concurrency via POST /api/projects/:id/concurrency
    const conc = await w.request('canvas.setConcurrency', { projectId: 'k-alpha', maxConcurrency: 3 })
    assert.equal(conc.previousMaxConcurrency, 1)
    assert.equal(conc.maxConcurrency, 3)
    assert.match(conc.message, /并发调为 3/)
    await assert.rejects(w.request('canvas.setConcurrency', { projectId: 'k-alpha', maxConcurrency: 9 }), /1 到 8/)

    // 2. Parallel batch dispatch (no dependsOn)
    const par = await w.request('canvas.batchDispatch', {
      projectId: 'k-alpha', mode: 'list', sequential: false, kind: 'backend',
      tasks: [{ title: '并行任务 A', goal: '目标 A' }, { title: '并行任务 B' }]
    })
    assert.equal(par.count, 2)
    assert.match(par.message, /已批量入队 2 条并行任务/)
    const parCalls = kernel.seen.filter(c => c.route === 'POST /api/tasks').slice(-2)
    assert.deepEqual((parCalls[0].body.spec as Record<string, unknown>).dependsOn, undefined)
    assert.deepEqual((parCalls[1].body.spec as Record<string, unknown>).dependsOn, undefined)
    assert.equal((parCalls[0].body.spec as Record<string, unknown>).kind, 'backend')

    // 3. Sequential batch dispatch (chains previous returned task id into dependsOn)
    const seq = await w.request('canvas.batchDispatch', {
      projectId: 'k-alpha', mode: 'list', sequential: true, kind: 'frontend',
      tasks: [{ title: '串行 1' }, { title: '串行 2' }, { title: '串行 3' }]
    })
    assert.equal(seq.count, 3)
    assert.match(seq.message, /已批量入队 3 条串行任务/)
    const seqCalls = kernel.seen.filter(c => c.route === 'POST /api/tasks').slice(-3)
    assert.equal((seqCalls[0].body.spec as Record<string, unknown>).dependsOn, undefined)
    assert.deepEqual((seqCalls[1].body.spec as Record<string, unknown>).dependsOn, [seq.taskIds[0]])
    assert.deepEqual((seqCalls[2].body.spec as Record<string, unknown>).dependsOn, [seq.taskIds[1]])

    // 4. AI auto-split request mode
    const reqRes = await w.request('canvas.batchDispatch', {
      projectId: 'k-alpha', mode: 'request', prompt: '完成个人中心改版并补齐单测'
    })
    assert.equal(reqRes.count, 2)
    const reqCall = kernel.seen.find(c => c.route === 'POST /api/requests')
    assert.deepEqual(reqCall?.body, { projectId: 'k-alpha', prompt: '完成个人中心改版并补齐单测', mode: 'auto' })

    // 5. Cancel task with required non-empty reason
    await w.request('canvas.refresh')
    const cancelRes = await w.request('canvas.taskAction', {
      taskId: '另一条排队', action: 'cancel', reason: '用户在任务画布手动取消'
    })
    assert.equal(cancelRes.message, '已取消任务')
    const cancelCall = kernel.seen.find(c => c.route === 'POST /api/tasks/' + encodeURIComponent('另一条排队') + '/cancel')
    assert.deepEqual(cancelCall?.body, { reason: '用户在任务画布手动取消' })

    // 6. Open workspace degrades safely without throwing when worktree activate fails
    const ws = await w.request('canvas.openWorkspace', {
      taskId: '正在施工', projectId: 'k-alpha', branch: 'ak-test-1', dispatchId: 'ctx_999'
    })
    assert.equal(ws.opened, false)
    assert.match(ws.message, /ak-test-1/)
    assert.match(ws.message, /ctx_999/)
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('混合模式全源画布融合 bot:UT 与 bot:项目 活跃项并严格屏蔽 bot:项目经理噪音', async () => {
  const kernel = fakeKernel()
  const pq = kernel.project('project-queue', 'project-queue', '/repos/project-queue')
  kernel.projects.splice(0, kernel.projects.length, pq)
  kernel.tasks.length = 0
  kernel.decisions.length = 0
  const cliCalls: string[][] = []
  const w = await mountWorker(createTestWorker(async args => {
    cliCalls.push(args)
    if (args[0] === 'repo') return { repos: [{ id: 'r-pq', kind: 'git', path: '/repos/project-queue', displayName: 'project-queue' }] }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    if (args[1] === 'item' && args.includes('UT')) {
      return {
        items: [{
          uid: 'ut-237', number: 237, status: 'in_progress',
          title: 'project-queue v0.9.0 全源任务掌控台',
          doneMeans: '升级完成并目检验收',
          createdAt: Date.now() - 60000, updatedAt: Date.now(),
          links: [{ kind: 'dispatch', ref: 'ctx_ut237', state: 'working', agent: 'antigravity' }]
        }]
      }
    }
    if (args[1] === 'item' && args.includes('项目经理')) {
      return {
        items: [{ uid: 'mgr-1', number: 88, status: 'in_progress', title: 'project-queue 历史噪音' }]
      }
    }
    return { items: [] }
  }, {
    kernelFetch: kernel.fetcher,
    botMetaLoader: name => ({ name, exists: ['项目', '项目经理', 'UT'].includes(name), agent: 'antigravity' })
  }), { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'hybrid' } }) })
  try {
    const state = await w.request('canvas.getState')
    const lane = state.projects.find(p => p.id === 'project-queue')!
    assert.equal(lane.active, true)
    assert.equal(lane.running, 1)
    assert.equal(lane.tasks.length, 1)
    assert.equal(lane.tasks[0].source, 'ut')
    assert.equal(lane.tasks[0].itemNumber, 237)
    assert.equal(lane.tasks.some(t => t.itemNumber === 88), false)
    assert.ok(cliCalls.some(a => a[1] === 'item' && a.includes('UT')))
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('v0.10.0 临时插队高优与验证档位、按需 30 行尾日志（清洗 ANSI 与降级）', async () => {
  const kernel = fakeKernel()
  const now = Date.now()
  kernel.events.push({
    seq: 10, eventId: 'e-dispatch', ts: now - 30_000, entityId: '正在施工', taskId: '正在施工',
    eventType: 'task.dispatched', payload: { provider: 'codex', model: 'gpt-6.2-sol', dispatchId: 'ctx_live_1' }
  })
  let failWorkerRead = false
  const cliCalls: string[][] = []
  const w = await mountWorker(createTestWorker(async args => {
    cliCalls.push(args)
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return {
        worktrees: [
          {
            workspaceKind: 'git', worktreeId: 'home::C:/Users/SC990785::term-1', repo: 'home', displayName: 'term-1',
            path: 'C:/Users/SC990785', status: 'working', lastActivityAt: now - 5_000,
            terminals: [{ handle: 'term_abc', status: 'running' }],
            agents: [{ agentType: 'codex', state: 'working', taskTitle: '本地调试终端', updatedAt: now - 5_000 }]
          }
        ]
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'worker-read') {
      if (failWorkerRead) throw new Error('worker_read_unavailable')
      const manyLines = Array.from({ length: 45 }, (_, i) => `\u001b[32mline-${i + 1}\u001b[0m`).join('\n')
      return { terminal: { text: manyLines } }
    }
    if (args[0] === 'terminal' && args[1] === 'read') {
      return { terminal: { tail: ['\u001b[33m$ npm test\u001b[0m', 'ok 1 - passed'] } }
    }
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    return emptySources()
  }, { kernelFetch: kernel.fetcher }), { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    // 1. quickAdd inserts high-priority task with verifyProfile='fast'
    await w.request('canvas.getState')
    const qa = await w.request('canvas.quickAdd', {
      projectId: 'k-alpha', title: '把登录报错改成中文', verifyProfile: 'fast', urgent: true
    })
    assert.equal(qa.verifyProfile, 'fast')
    assert.ok(qa.priority >= 10)
    assert.match(qa.message, /轻量快速/)
    const addCall = kernel.seen.filter(c => c.route === 'POST /api/tasks').at(-1)!
    assert.equal(addCall.body.verifyProfile, 'fast')
    assert.equal((addCall.body.spec as Record<string, unknown>).verifyProfile, 'fast')
    assert.ok(Number(addCall.body.priority) >= 10)

    // 2. taskLogs via dispatchId -> strips ANSI and caps to last 30 lines
    await w.request('canvas.refresh')
    const workerLogs = await w.request('canvas.taskLogs', { taskId: '正在施工' })
    assert.equal(workerLogs.source, 'worker')
    assert.equal(workerLogs.lines.length, 30)
    assert.equal(workerLogs.lines[0], 'line-16')
    assert.equal(workerLogs.lines[29], 'line-45')
    assert.ok(cliCalls.some(a => a[0] === 'orchestration' && a[1] === 'worker-read' && a.includes('ctx_live_1')))

    // 3. taskLogs degrades safely to kernel events when worker-read fails
    failWorkerRead = true
    const fallbackLogs = await w.request('canvas.taskLogs', { taskId: '正在施工' })
    assert.equal(fallbackLogs.source, 'events')
    assert.ok(fallbackLogs.lines.length >= 1)

    // 4. taskLogs via terminalHandle on standalone local session
    const termLogs = await w.request('canvas.taskLogs', { taskId: 'session:home::C:/Users/SC990785::term-1' })
    assert.equal(termLogs.source, 'terminal')
    assert.deepEqual(termLogs.lines, ['$ npm test', 'ok 1 - passed'])
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('v0.10.0 阶段自适应 Steer 路由与验货态返工指引持久化联动（全 mock，零触碰真实任务）', async () => {
  const kernel = fakeKernel()
  const now = Date.now()
  kernel.tasks.push({
    id: '正在验货', projectId: 'k-alpha', title: '验货中的内核任务',
    status: 'verifying', priority: 1, queueOrder: 10, createdAt: now - 300_000, updatedAt: now - 20_000
  })
  kernel.events.push({
    seq: 20, eventId: 'e-run', ts: now - 60_000, entityId: '正在施工', taskId: '正在施工',
    eventType: 'task.dispatched', payload: { provider: 'codex', dispatchId: 'ctx_coding_1' }
  })
  const cliCalls: string[][] = []
  const host = mockHost({ settings: { ...kernel.settings, dataSourceMode: 'hybrid' } })
  const w = await mountWorker(createTestWorker(async args => {
    cliCalls.push(args)
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return {
        worktrees: [
          {
            workspaceKind: 'git', worktreeId: 'home::C:/Users/SC990785::term-s', repo: 'home', displayName: 'term-s',
            path: 'C:/Users/SC990785', status: 'working', lastActivityAt: now - 5_000,
            terminals: [{ handle: 'term_local_1', status: 'running' }],
            agents: [{ agentType: 'codex', state: 'working', taskTitle: '本地终端会话', updatedAt: now - 5_000 }]
          },
          {
            workspaceKind: 'git', worktreeId: 'home::C:/Users/SC990785::chat-s', repo: 'home', displayName: 'chat-s',
            path: 'C:/Users/SC990785', status: 'working', lastActivityAt: now - 5_000,
            agents: [{ agentType: 'antigravity', state: 'working', address: 'orca_session_id:sess-local-2', taskTitle: '本地结构化会话', updatedAt: now - 5_000 }]
          }
        ]
      }
    }
    if (args[1] === 'item' && args.includes('项目')) {
      return {
        items: [{
          uid: 'p-chat-only', number: 301, status: 'in_progress', title: '纯子对话跟进项',
          chat: { id: 'chat-sub-301' }, createdAt: now - 60_000, updatedAt: now - 10_000
        }]
      }
    }
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    return emptySources()
  }, { kernelFetch: kernel.fetcher }), { host })
  try {
    await w.request('canvas.refresh')

    // 1. Live dispatchId -> gentle queue vs interrupt
    const gentle = await w.request('canvas.steerTask', { taskId: '正在施工', text: '优先统一按钮圆角', interrupt: false })
    assert.equal(gentle.mode, 'queue')
    assert.deepEqual(cliCalls.at(-1), [
      'orchestration', 'send', '--to', 'dispatch:ctx_coding_1', '--delivery', 'queue',
      '--subject', '主人中途 Steer 纠偏', '--body', '优先统一按钮圆角', '--json'
    ])
    const hard = await w.request('canvas.steerTask', { taskId: '正在施工', text: '立刻回退接口改名', interrupt: true })
    assert.equal(hard.mode, 'interrupt')
    assert.deepEqual(cliCalls.at(-1), [
      'orchestration', 'send', '--to', 'dispatch:ctx_coding_1', '--interrupt',
      '--subject', '主人中途 Steer 纠偏', '--body', '立刻回退接口改名', '--json'
    ])

    // 2. Standalone local terminal handle -> terminal send
    const termRes = await w.request('canvas.steerTask', {
      taskId: 'session:home::C:/Users/SC990785::term-s', text: '跑一遍单测', interrupt: true
    })
    assert.equal(termRes.mode, 'terminal_interrupt')
    assert.deepEqual(cliCalls.at(-1), [
      'terminal', 'send', '--terminal', 'term_local_1', '--text', '跑一遍单测', '--enter', '--interrupt', '--json'
    ])

    // 3. Standalone structured agent session -> agent send (--now when interrupt)
    const agentRes = await w.request('canvas.steerTask', {
      taskId: 'session:home::C:/Users/SC990785::chat-s', text: '顺便看下日志', interrupt: false
    })
    assert.equal(agentRes.mode, 'agent')
    assert.deepEqual(cliCalls.at(-1), ['agent', 'send', 'orca_session_id:sess-local-2', '顺便看下日志', '--json'])

    // 4. Bot sub-chat only -> orchestration send --to bot:项目 --chat ... --type handoff
    const botRes = await w.request('canvas.steerTask', { taskId: 'bot:project:301', text: '确认下边界' })
    assert.equal(botRes.mode, 'bot_chat')
    assert.ok(botSend(cliCalls.at(-1)!))
    assert.equal(cliCalls.at(-1)![5], testChat.id)
    assert.match(sendBody(cliCalls.at(-1)!), /确认下边界/)

    // 5. Kernel verifying stage: stop_verify truthfully refuses; rework_guide persists and surfaces in queue card!
    await assert.rejects(
      w.request('canvas.steerTask', { taskId: '正在验货', text: '', mode: 'stop_verify' }),
      /暂不支持安全强停/
    )
    const saved = await w.request('canvas.steerTask', {
      taskId: '正在验货', text: '如果验货不过，补齐边界校验并保留旧接口', mode: 'rework_guide'
    })
    assert.equal(saved.mode, 'rework_guide')
    assert.equal(saved.savedGuide?.text, '如果验货不过，补齐边界校验并保留旧接口')

    // When task enters needs_decision, queue card automatically carries reworkGuide!
    kernel.decisions.unshift({ ...kernel.decision('dec-verify-fail', '正在验货', 1), projectId: 'k-alpha' })
    await w.request('queue.refresh')
    const qView = await w.request('queue.getState')
    const card = qView.activeQueue.find(c => c.decisionId === 'dec-verify-fail')!
    assert.equal(card.reworkGuide?.text, '如果验货不过，补齐边界校验并保留旧接口')

    // Clear rework guide via queue.clearReworkGuide
    await w.request('queue.clearReworkGuide', { taskId: '正在验货' })
    const afterClear = await w.request('queue.getState')
    assert.equal(afterClear.activeQueue.find(c => c.decisionId === 'dec-verify-fail')?.reworkGuide, undefined)

    // Strictly zero messages ever sent to bot:项目经理
    assert.ok(cliCalls.every(a => !a.includes('bot:项目经理')))
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

function fakeKernelV2() {
  const base = fakeKernel()
  let policy = {
    version: 1,
    trustMode: 'balanced' as 'trusted-fast' | 'balanced' | 'strict-unattended',
    defaultProjectConcurrency: 2,
    targets: {
      preview: {
        allowDeploy: true,
        allowedHosts: ['43.139.88.10'],
        protectedPorts: [22, 80, 443],
        protectedServices: ['nginx', 'postgresql']
      },
      production: {
        allowDeploy: false,
        requireHumanApproval: true
      }
    },
    hardDeny: [
      'git_force_push_main',
      'production_deploy_without_approval',
      'destructive_rm_rf',
      'secret_exfiltration',
      'protected_host_service_kill',
      'bypass_verification_gates'
    ],
    riskPaths: ['src/auth/**', 'migrations/**'],
    projectRiskPaths: { 'k-alpha': ['prisma/schema.prisma'] },
    sessionGrants: [] as unknown[]
  }
  const signalsByTask = new Map<string, { id: string; taskId: string; kind: string; payload: unknown; status: string; createdAt: number; deliveredAt: number | null; result: unknown }[]>()
  const v2Seen: { route: string; body: Record<string, unknown> }[] = []

  const fetcher: typeof fetch = async (input, init) => {
    const address = new URL(String(input))
    const method = init?.method ?? 'GET'
    const route = method + ' ' + address.pathname
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    v2Seen.push({ route, body })

    if (route === 'GET /api/policy') {
      return Response.json(policy)
    }
    if (route === 'PUT /api/policy') {
      if (typeof body.trustMode === 'string') policy.trustMode = body.trustMode as typeof policy.trustMode
      if (typeof body.defaultProjectConcurrency === 'number') policy.defaultProjectConcurrency = body.defaultProjectConcurrency
      if (body.targets && typeof body.targets === 'object') {
        const t = body.targets as Record<string, Record<string, unknown>>
        if (t.preview) policy.targets.preview = { ...policy.targets.preview, ...t.preview } as typeof policy.targets.preview
        if (t.production) policy.targets.production = { ...policy.targets.production, ...t.production } as typeof policy.targets.production
      }
      if (Array.isArray(body.riskPaths)) policy.riskPaths = body.riskPaths.map(String)
      return Response.json(policy)
    }
    const parts = address.pathname.split('/')
    const id = decodeURIComponent(parts[3] ?? '')
    if (parts[2] === 'tasks' && parts[4] === 'signals' && method === 'GET') {
      return Response.json(signalsByTask.get(id) ?? [])
    }
    if (parts[2] === 'tasks' && parts[4] === 'cancel' && method === 'POST') {
      const row = base.tasks.find(t => t.id === id)
      if (!row) return Response.json({ error: 'not found' }, { status: 404 })
      row.status = 'cancelled'
      const sig = {
        id: 'sig-cancel-' + Date.now(), taskId: id, kind: 'cancel',
        payload: { reason: body.reason ?? 'manual' }, status: 'applied',
        createdAt: Date.now(), deliveredAt: Date.now(), result: { terminatedPids: [4102, 4103] }
      }
      signalsByTask.set(id, [sig, ...(signalsByTask.get(id) ?? [])])
      return Response.json({
        id, status: 'cancelled', terminatedPids: [4102, 4103],
        lockReleased: true, indexLockCleaned: true, worktreePreserved: true, elapsedMs: 1420
      })
    }
    if (parts[2] === 'tasks' && parts[4] === 'steer' && method === 'POST') {
      const row = base.tasks.find(t => t.id === id)
      if (!row) return Response.json({ error: 'not found' }, { status: 404 })
      const mode = typeof body.mode === 'string' ? body.mode : 'follow_up'
      const interruptVerify = body.interruptVerify === true
      if (interruptVerify) {
        row.status = 'rework_queued'
        row.priority = 100
        row.queueOrder = 0
      }
      const sig = {
        id: 'sig-steer-' + (signalsByTask.get(id)?.length ?? 0 + 1),
        taskId: id,
        kind: interruptVerify ? 'interrupt_verify' : mode,
        payload: { message: body.message, mode, interruptVerify },
        status: 'delivered',
        createdAt: Date.now(),
        deliveredAt: Date.now(),
        result: { ok: true }
      }
      signalsByTask.set(id, [sig, ...(signalsByTask.get(id) ?? [])])
      return Response.json({ signalId: sig.id, taskId: id, mode, interruptVerify, status: 'delivered' })
    }
    if (parts[2] === 'tasks' && parts[4] === 'reprioritize' && method === 'POST') {
      const row = base.tasks.find(t => t.id === id)
      if (!row) return Response.json({ error: 'not found' }, { status: 404 })
      row.priority = typeof body.priority === 'number' ? body.priority : 99
      row.queueOrder = 0
      return Response.json({ taskId: id, position: 1, priority: row.priority, queueOrder: 0 })
    }
    return base.fetcher(input, init)
  }
  return { ...base, fetcher, v2Seen, signalsByTask, getPolicyData: () => policy }
}

test('急诊置顶返回结构化占槽冲突，确认后原子换槽，运行中可取消急诊', async () => {
  const kernel = fakeKernelV2()
  kernel.decisions.length = 0
  const older = kernel.tasks.find(task => task.id === '正在施工')!
  const next = kernel.tasks.find(task => task.id === '普通排队')!
  older.spec = { lane: 'express' }
  const payloads: unknown[] = []
  const kernelFetch: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === '/health') {
      const response = await kernel.fetcher(input, init)
      const active = Number(older.spec?.lane === 'express' || (next.status === 'running' && next.spec?.lane === 'express'))
      return Response.json({ ...await response.json(),
        expressLimits: { maxGlobal: 2, maxPerProject: 1, active, activeByProject: active ? { 'k-alpha': active } : {} },
        verifyLimits: { global: 3, perProject: 1, perProjectFast: 2, perProjectHeavy: 1 } })
    }
    if (path === '/api/tasks') {
      return Response.json({ tasks: kernel.tasks.map(({ spec, ...task }) => ({ ...task, spec_json: JSON.stringify(spec) })) })
    }
    if (path.endsWith('/reprioritize')) {
      const body = JSON.parse(String(init?.body))
      payloads.push(body)
      if (body.lane === 'express' && body.demoteActiveExpress !== true) {
        return Response.json({ error: 'express_slot_busy', code: 'express_slot_busy',
          activeExpressTasks: [{ id: older.id, projectId: older.projectId, title: older.title, status: older.status }] }, { status: 409 })
      }
      if (body.demoteActiveExpress) older.spec = { lane: 'normal' }
      next.spec = { lane: body.lane }
      return Response.json({ taskId: next.id, position: 1, priority: next.priority, queueOrder: next.queueOrder })
    }
    return kernel.fetcher(input, init)
  }
  const w = await mountWorker(createTestWorker(async () => emptySources(), { kernelFetch }),
    { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    const state = await w.request('canvas.getState')
    assert.ok(canvasJsonBytes(JSON.stringify(state)) < CANVAS_STATE_BYTE_LIMIT)
    assert.deepEqual(state.expressLimits, { global: 2, perProject: 1, activeGlobal: 1, activeByProject: { 'k-alpha': 1 } })
    assert.equal(state.verifyLimits?.perProjectFast, 2)
    assert.equal(state.projects.flatMap(p => p.tasks).find(t => t.id === older.id)?.lane, 'express')
    const input = { taskId: next.id, lane: 'express', pinToTop: true } as const
    assert.deepEqual(await w.request('canvas.reprioritizeTask', input), { code: 'express_slot_busy',
      activeExpressTasks: [{ taskId: older.id, title: older.title }], message: '急诊槽已被占用' })
    assert.equal(older.spec?.lane, 'express')
    assert.equal(next.spec?.lane, undefined)
    assert.equal((await w.request('canvas.reprioritizeTask', { ...input, demoteActiveExpress: true })).message, '已急诊置顶')
    const switched = await w.request('canvas.getState')
    assert.equal(switched.projects.flatMap(p => p.tasks).find(t => t.id === next.id)?.lane, 'express')
    assert.equal(older.status, 'running')
    next.status = 'running'
    assert.equal((await w.request('canvas.reprioritizeTask', { taskId: next.id, lane: 'normal' })).message, '已取消急诊')
    assert.equal((await w.request('canvas.getState')).projects.flatMap(p => p.tasks).find(t => t.id === next.id)?.lane, undefined)
    assert.deepEqual(payloads, [{ pinToTop: true, lane: 'express' },
      { pinToTop: true, lane: 'express', demoteActiveExpress: true }, { lane: 'normal' }])
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('旧内核只返回单验货槽时保留普通置顶，急诊请求不触发任务写入', async () => {
  const kernel = fakeKernelV2()
  const kernelFetch: typeof fetch = async (input, init) => {
    const response = await kernel.fetcher(input, init)
    return new URL(String(input)).pathname === '/health'
      ? Response.json({ ...await response.json(), verifyLimits: { global: 3, perProject: 1 } }) : response
  }
  const w = await mountWorker(createTestWorker(async () => emptySources(), { kernelFetch }),
    { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    const state = await w.request('canvas.getState')
    assert.equal(state.expressLimits, undefined)
    assert.deepEqual(state.verifyLimits, { global: 3, perProject: 1 })
    assert.ok(state.projects.flatMap(p => p.tasks).every(task => task.lane === undefined))
    await assert.rejects(w.request('canvas.reprioritizeTask', { taskId: '普通排队', lane: 'express', pinToTop: true }), /未启用急诊通道/)
    assert.ok(!kernel.v2Seen.some(entry => entry.route.endsWith('/reprioritize')))
    assert.equal((await w.request('canvas.reprioritizeTask', { taskId: '普通排队', pinToTop: true })).message, '已置顶至队列第 1 位')
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('v1.0.0 V2 内核真掌控全链路：运行/验货强停回执、Steer 与停验重改、信号时间线、排队置顶与策略读写', async () => {
  const kernel = fakeKernelV2()
  const now = Date.now()
  kernel.tasks.push({
    id: '正在验货', projectId: 'k-alpha', title: '验货中的内核任务',
    status: 'verifying', priority: 1, queueOrder: 10, createdAt: now - 300_000, updatedAt: now - 20_000
  })
  const w = await mountWorker(createTestWorker(async args => {
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    return emptySources()
  }, { kernelFetch: kernel.fetcher }), { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    await w.request('canvas.getState')

    // 1. Policy read & update (trustMode, defaultProjectConcurrency, riskPaths)
    const pol = await w.request('canvas.getPolicy', undefined)
    assert.equal(pol.supported, true)
    assert.equal(pol.policy?.trustMode, 'balanced')
    assert.equal(pol.policy?.hardDeny.length, 6)
    const updatedPol = await w.request('canvas.updatePolicy', {
      trustMode: 'strict-unattended',
      defaultProjectConcurrency: 3,
      riskPaths: ['src/auth/**', 'src/payment/**'],
      reason: '夜间开启严格通宵'
    })
    assert.equal(updatedPol.supported, true)
    assert.equal(updatedPol.policy?.trustMode, 'strict-unattended')
    assert.equal(updatedPol.policy?.defaultProjectConcurrency, 3)
    assert.deepEqual(updatedPol.policy?.riskPaths, ['src/auth/**', 'src/payment/**'])
    await assert.rejects(w.request('canvas.updatePolicy', { defaultProjectConcurrency: 7 }), /1 到 6/)

    // 2. Steer on running task: follow_up vs steer (direct V2 endpoint)
    const gentle = await w.request('canvas.steerTask', {
      taskId: '正在施工', text: '把按钮边框统一改成 1px', mode: 'follow_up', interrupt: false
    })
    assert.equal(gentle.mode, 'follow_up')
    assert.ok(gentle.signalId)
    const steerNow = await w.request('canvas.steerTask', {
      taskId: '正在施工', text: '先暂停当前重构，优先修登录崩溃', mode: 'steer', interrupt: true
    })
    assert.equal(steerNow.mode, 'steer')
    const steerCalls = kernel.v2Seen.filter(c => c.route === 'POST /api/tasks/' + encodeURIComponent('正在施工') + '/steer')
    assert.equal(steerCalls.length, 2)
    assert.equal(steerCalls[0].body.mode, 'follow_up')
    assert.equal(steerCalls[1].body.mode, 'steer')

    // 3. Interrupt verify & pin to rework_queued
    const stopVerify = await w.request('canvas.steerTask', {
      taskId: '正在验货', text: '发现字段命名不对，直接返工', mode: 'steer', interruptVerify: true
    })
    assert.equal(stopVerify.mode, 'stop_verify')
    assert.equal(stopVerify.interruptVerify, true)
    assert.match(stopVerify.message, /立刻停验并置顶进入返工队列/)
    assert.equal(kernel.tasks.find(t => t.id === '正在验货')?.status, 'rework_queued')

    // 4. Signal timeline read
    const sigs = await w.request('canvas.taskSignals', { taskId: '正在施工' })
    assert.equal(sigs.supported, true)
    assert.equal(sigs.signals.length, 2)
    assert.equal(sigs.signals[0].kind, 'steer')

    // 5. Reprioritize (atomic pinToTop -> position 1)
    const pin = await w.request('canvas.reprioritizeTask', { taskId: '另一条排队', pinToTop: true })
    assert.ok(!pin.code)
    assert.equal(pin.taskId, '另一条排队')
    assert.equal(pin.position, 1)
    assert.match(pin.message, /已置顶至队列第 1 位/)

    // 6. Real force cancel on running task -> deterministic green receipt
    const cancelled = await w.request('canvas.cancelTask', { taskId: '正在施工', reason: '主人一键强停' })
    assert.equal(cancelled.status, 'cancelled')
    assert.deepEqual(cancelled.terminatedPids, [4102, 4103])
    assert.equal(cancelled.lockReleased, true)
    assert.equal(cancelled.indexLockCleaned, true)
    assert.equal(cancelled.worktreePreserved, true)
    assert.equal(cancelled.message, '已强停 · 进程组已清 · 锁已释放 · 现场已保留 · 1.4s')
    assert.equal(kernel.tasks.find(t => t.id === '正在施工')?.status, 'cancelled')
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('v1.0.0 旧版 V1 内核 404/409 优雅降级，绝不崩溃并提示需切流至编排器 V2 启用', async () => {
  const kernel = fakeKernel() // V1 kernel: /api/policy, /signals, /reprioritize, /steer all return 404
  const v1Fetcher: typeof fetch = async (input, init) => {
    const address = new URL(String(input))
    if (init?.method === 'POST' && address.pathname === '/api/tasks/' + encodeURIComponent('正在施工') + '/cancel') {
      return Response.json({ error: 'leased task conflict' }, { status: 409 })
    }
    return kernel.fetcher(input, init)
  }
  const w = await mountWorker(createTestWorker(async args => {
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    return emptySources()
  }, { kernelFetch: v1Fetcher }), { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    await w.request('canvas.getState')

    const pol = await w.request('canvas.getPolicy', undefined)
    assert.equal(pol.supported, false)
    assert.match(pol.message || '', /需切流至编排器 V2 启用/)

    const upd = await w.request('canvas.updatePolicy', { trustMode: 'balanced' })
    assert.equal(upd.supported, false)
    assert.match(upd.message, /需切流至编排器 V2 启用/)

    const sigs = await w.request('canvas.taskSignals', { taskId: '正在施工' })
    assert.equal(sigs.supported, false)
    assert.deepEqual(sigs.signals, [])
    assert.match(sigs.message || '', /需切流至编排器 V2 启用/)

    await assert.rejects(w.request('canvas.reprioritizeTask', { taskId: '普通排队', pinToTop: true }), /需切流至编排器 V2 启用/)
    await assert.rejects(w.request('canvas.cancelTask', { taskId: '正在施工' }), /需切流至编排器 V2 启用/)
    await assert.rejects(w.request('canvas.steerTask', { taskId: '正在施工', text: '停验', interruptVerify: true }), /需切流至编排器 V2 启用/)

    // Wave 3 endpoints gracefully degrade on legacy V1 404
    const state = await w.request('canvas.refresh')
    assert.equal(state.connected, true)
    assert.ok(state.projects.every(project => project.collisions === undefined))

    const rules = await w.request('canvas.projectRules', { projectId: 'k-alpha' })
    assert.equal(rules.supported, false)
    assert.deepEqual(rules.rules, [])
    assert.match(rules.message || '', /需切流至编排器 V2 启用/)

    const addRule = await w.request('canvas.addProjectRule', { projectId: 'k-alpha', rule: '禁止修改生产配置' })
    assert.equal(addRule.supported, false)
    assert.match(addRule.message, /需切流至编排器 V2 启用/)

    const arts = await w.request('canvas.taskArtifacts', { taskId: '正在施工' })
    assert.equal(arts.supported, false)
    assert.deepEqual(arts.artifacts, [])

    // Fanout with joinTaskTitle on V1 404 gracefully degrades to addTask + dependsOn
    const degradedFanout = await w.request('canvas.batchDispatch', {
      projectId: 'k-alpha',
      mode: 'list',
      sequential: false,
      workflowMode: 'v2_guarded',
      tasks: [{ title: '并行子单 A' }, { title: '并行子单 B' }],
      joinTaskTitle: '汇总并发布 43 机预览'
    })
    assert.equal(degradedFanout.degraded, true)
    assert.equal(degradedFanout.count, 3)
    assert.equal(degradedFanout.taskIds.length, 2)
    assert.ok(degradedFanout.joinTaskId)
    assert.match(degradedFanout.message, /兼容入队/)
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('v1.0.0 第3棒 V2 全链路：DAG 扇出汇聚、adhoc 无仓草稿、文件碰撞预警、Steer 反哺短规则与结构化产物清单', async () => {
  const kernel = fakeKernelV2()
  const now = Date.now()
  const rulesByProject = new Map<string, { id: string; projectId: string; rule: string; source?: string; taskId?: string; createdAt: number }[]>([
    ['k-alpha', [{ id: 'rule-init', projectId: 'k-alpha', rule: '修改接口签名必须同步更新前端调用', source: 'steer', createdAt: now - 60_000 }]]
  ])
  const artifactsByTask = new Map<string, { id: string; taskId: string; kind: string; summary: string; uri: string; sizeBytes: number; createdAt: number }[]>([
    ['正在施工', [
      { id: 'art-1', taskId: '正在施工', kind: 'preview_url', summary: '43 机预览已就绪', uri: 'http://43.142.38.41:8088/preview', sizeBytes: 0, createdAt: now - 30_000 },
      { id: 'art-2', taskId: '正在施工', kind: 'handoff_checkpoint', summary: 'Codex 完成后端并交接给 Antigravity 联调', uri: 'handoff://ctx-99', sizeBytes: 1840, createdAt: now - 15_000 }
    ]]
  ])
  const collisions = [
    { projectId: 'k-alpha', file: 'src/api/server.ts', taskIds: ['正在施工', '普通排队'], detectedAt: now - 5_000 }
  ]
  const wave3Seen: { route: string; body: Record<string, unknown> }[] = []

  const wave3Fetcher: typeof fetch = async (input, init) => {
    const address = new URL(String(input))
    const method = init?.method ?? 'GET'
    const route = method + ' ' + address.pathname
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    wave3Seen.push({ route, body })

    if (route === 'GET /api/collisions') {
      return Response.json({ collisions })
    }
    if (route === 'POST /api/workflows/fanout') {
      const items = (body.tasks as Record<string, unknown>[]) ?? []
      const taskIds = items.map((_, i) => `fan-child-${i + 1}`)
      const joinTaskId = body.joinTask ? 'fan-join-1' : null
      return Response.json({
        batchId: 'batch-wave3',
        projectId: body.projectId || 'adhoc',
        taskIds,
        joinTaskId,
        edges: taskIds.map(id => ({ fromTaskId: id, toTaskId: joinTaskId, kind: 'depends_on', joinPolicy: 'all' }))
      }, { status: 201 })
    }
    const parts = address.pathname.split('/')
    const id = decodeURIComponent(parts[3] ?? '')
    if (parts[2] === 'projects' && parts[4] === 'rules' && method === 'GET') {
      return Response.json({ rules: rulesByProject.get(id) ?? [] })
    }
    if (parts[2] === 'projects' && parts[4] === 'rules' && method === 'POST') {
      const saved = {
        id: 'rule-' + Date.now(),
        projectId: id,
        rule: String(body.rule ?? ''),
        source: typeof body.source === 'string' ? body.source : 'cockpit',
        taskId: typeof body.taskId === 'string' ? body.taskId : undefined,
        createdAt: Date.now()
      }
      rulesByProject.set(id, [saved, ...(rulesByProject.get(id) ?? [])])
      return Response.json(saved, { status: 201 })
    }
    if (parts[2] === 'tasks' && parts[4] === 'artifacts' && method === 'GET') {
      return Response.json(artifactsByTask.get(id) ?? [])
    }
    return kernel.fetcher(input, init)
  }

  const w = await mountWorker(createTestWorker(async args => {
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    return emptySources()
  }, { kernelFetch: wave3Fetcher }), { host: mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } }) })
  try {
    // 1. Collisions silently fetched and mounted on project
    const state = await w.request('canvas.getState')
    const alpha = state.projects.find(p => p.kernelProjectId === 'k-alpha')!
    assert.equal(alpha.collisions?.length, 1)
    assert.equal(alpha.collisions?.[0].file, 'src/api/server.ts')

    // 2. Atomic DAG fanout with joinTask + v2_guarded mode
    const fan = await w.request('canvas.batchDispatch', {
      projectId: 'k-alpha',
      mode: 'list',
      sequential: false,
      workflowMode: 'v2_guarded',
      tasks: [{ title: '并行后端改造' }, { title: '并行前端改造' }],
      joinTaskTitle: '汇总并发布 43 机预览'
    })
    assert.equal(fan.count, 3)
    assert.deepEqual(fan.taskIds, ['fan-child-1', 'fan-child-2'])
    assert.equal(fan.joinTaskId, 'fan-join-1')
    assert.equal(fan.batchId, 'batch-wave3')
    assert.match(fan.message, /原子扇出 2 条并行任务 \+ 1 条汇聚任务/)
    const fanCall = wave3Seen.find(c => c.route === 'POST /api/workflows/fanout')!
    assert.equal((fanCall.body.tasks as Record<string, unknown>[])[0].workflowMode, 'v2_guarded')
    assert.equal((fanCall.body.joinTask as Record<string, unknown>).title, '汇总并发布 43 机预览')

    // 3. Adhoc scratch dispatch without business repo
    const adhocRes = await w.request('canvas.batchDispatch', {
      projectId: 'adhoc',
      mode: 'list',
      sequential: false,
      workflowMode: 'v0_direct',
      workspaceKind: 'scratch',
      tasks: [{ title: '整理竞品调研草稿' }]
    })
    assert.equal(adhocRes.count, 1)
    const adhocAdd = kernel.seen.filter(c => c.route === 'POST /api/tasks').at(-1)!
    assert.equal(adhocAdd.body.projectId, 'adhoc')
    assert.equal(adhocAdd.body.workspaceKind, 'scratch')
    assert.equal(adhocAdd.body.workflowMode, 'v0_direct')

    // 4. Steer with saveAsRule persists short rule without blocking Steer
    const steerRes = await w.request('canvas.steerTask', {
      taskId: '正在施工',
      text: '所有预览端口严格避开 18327',
      mode: 'follow_up',
      saveAsRule: true,
      projectId: 'k-alpha'
    })
    assert.equal(steerRes.mode, 'follow_up')
    assert.equal(steerRes.ruleSaved, true)
    assert.match(steerRes.message, /已沉淀为项目短规则/)

    const rules = await w.request('canvas.projectRules', { projectId: 'k-alpha' })
    assert.equal(rules.supported, true)
    assert.equal(rules.rules.length, 2)
    assert.equal(rules.rules[0].rule, '所有预览端口严格避开 18327')

    // 5. Task structured artifacts (including preview_url & handoff_checkpoint)
    const arts = await w.request('canvas.taskArtifacts', { taskId: '正在施工' })
    assert.equal(arts.supported, true)
    assert.equal(arts.artifacts.length, 2)
    assert.ok(arts.artifacts.some(a => a.kind === 'handoff_checkpoint'))
    assert.ok(arts.artifacts.some(a => a.kind === 'preview_url' && a.uri.includes('43.142.38.41')))
  } finally {
    await w.deactivate()
    kernel.cleanup()
  }
})

test('v1.0.0 跨仓对齐真实后端 rules 契约：解析 ruleText/rule_text 与嵌套 { created, rule } 并发送 sourceTaskId', async () => {
  const kernel = fakeKernelV2()
  const now = Date.now()
  const sentBodies: Record<string, unknown>[] = []
  const stored: { id: string; projectId: string; ruleText: string; sourceTaskId: string | null; enabled: boolean; createdAt: number }[] = [
    { id: 'rule-real-1', projectId: 'k-alpha', ruleText: '预览部署必须避开 18327 端口', sourceTaskId: '正在施工', enabled: true, createdAt: now - 5000 }
  ]
  const realRulesFetcher: typeof fetch = async (input, init) => {
    const address = new URL(String(input))
    const method = init?.method ?? 'GET'
    const parts = address.pathname.split('/')
    const id = decodeURIComponent(parts[3] ?? '')
    if (parts[2] === 'projects' && parts[4] === 'rules' && method === 'GET') {
      return Response.json([
        ...stored,
        { id: 'rule-snake-2', projectId: id, rule_text: '禁止触碰 Caddy 反代配置', source_task_id: '普通排队', createdAt: now - 10000 }
      ])
    }
    if (parts[2] === 'projects' && parts[4] === 'rules' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      sentBodies.push(body)
      const createdRow = {
        id: 'rule-real-created',
        projectId: id,
        ruleText: String(body.rule ?? ''),
        sourceTaskId: typeof body.sourceTaskId === 'string' ? body.sourceTaskId : null,
        enabled: true,
        createdAt: now
      }
      stored.unshift(createdRow)
      return Response.json({ created: true, rule: createdRow }, { status: 201 })
    }
    return kernel.fetcher(input, init)
  }

  try {
    const client = await KernelClient.fromFile(kernel.kernelConfigPath, realRulesFetcher)
    const listed = await client.listProjectRules('k-alpha')
    assert.equal(listed.length, 2)
    assert.equal(listed[0].id, 'rule-real-1')
    assert.equal(listed[0].rule, '预览部署必须避开 18327 端口')
    assert.equal(listed[0].taskId, '正在施工')
    assert.equal(listed[1].id, 'rule-snake-2')
    assert.equal(listed[1].rule, '禁止触碰 Caddy 反代配置')
    assert.equal(listed[1].taskId, '普通排队')

    const added = await client.addProjectRule('k-alpha', { rule: '禁止修改生产数据库表结构', taskId: '正在施工', source: 'steer' })
    assert.equal(sentBodies.length, 1)
    assert.equal(sentBodies[0].rule, '禁止修改生产数据库表结构')
    assert.equal(sentBodies[0].sourceTaskId, '正在施工')
    assert.equal(sentBodies[0].taskId, undefined)
    assert.equal(added.id, 'rule-real-created')
    assert.equal(added.projectId, 'k-alpha')
    assert.equal(added.rule, '禁止修改生产数据库表结构')
    assert.equal(added.taskId, '正在施工')
  } finally {
    kernel.cleanup()
  }
})

test('v1.0.1 纯环境故障 <=2 轮自动分流给 bot:UT 并严格去重，>=3 轮熔断升回主队列，不误伤业务/红线/Bot 卡', async () => {
  const kernel = fakeKernel()
  kernel.projects[0].name = 'aidou-ev-platform'
  kernel.tasks.push(
    { id: 'task-env-1', projectId: 'k-alpha', title: 'A1: 手机端 H5/PWA 生产化改造', status: 'needs_decision', priority: 1, queueOrder: 10, createdAt: 10, updatedAt: 20, reworkCount: 1 },
    { id: 'task-dispatch-2', projectId: 'k-alpha', title: 'A2: 派单初始化', status: 'needs_decision', priority: 1, queueOrder: 11, createdAt: 10, updatedAt: 20, reworkCount: 2 },
    { id: 'task-env-3', projectId: 'k-alpha', title: 'A3: 多次排障仍失败', status: 'needs_decision', priority: 1, queueOrder: 12, createdAt: 10, updatedAt: 20, reworkCount: 3 },
    { id: 'task-redline', projectId: 'k-alpha', title: 'A4: 红线审查拒绝', status: 'needs_decision', priority: 1, queueOrder: 13, createdAt: 10, updatedAt: 20, reworkCount: 0 }
  )
  const dirtyAidouContext = [
    '分支 `UsonTong/ak-95e3b13c-2256-4954-a8b9-c3fb6d6b0b32`，返工次数保持 1。',
    "- clean_commands: Acceptance command could not complete (ENOENT: no such file or directory, realpath 'C:\\Users\\SC990785\\AppData\\Local\\Temp\\agent-kernel-verify-4R71Yk\\tree\\android')",
    'Command `gradlew.bat testBuyerDebugUnitTest --rerun-tasks --no-daemon` exited without a code'
  ].join('\n')
  const dirtyHaloContext = [
    '分支 `UsonTong/ak-halo-9012`，提交 `a7fef90..164216b`，已返工 0 轮（上限 2）。',
    '- cross_model_review: Cross-model reviewer rejected the candidate.',
    '- Reviewer: claude',
    'REVIEW_DECISION=REJECT',
    '命中 AGENTS.md 红线：本次改动涉及真机自动接单逻辑，必须保留人工确认开关。'
  ].join('\n')

  kernel.decisions.splice(0, kernel.decisions.length,
    {
      id: 'dec-env-1', projectId: 'k-alpha', taskId: 'task-env-1', kind: 'verification_environment_failed',
      title: '验收环境失败：A1: 手机端 H5/PWA 生产化改造', question: '修复验收环境后重跑同一提交的验收与审查，或结案为失败?',
      contextMd: dirtyAidouContext, options: ['重跑审查', '结案为失败'], recommendedOption: '重跑审查',
      status: 'open', answerText: null, answeredAt: null, createdAt: 100
    },
    {
      id: 'dec-dispatch-2', projectId: 'k-alpha', taskId: 'task-dispatch-2', kind: 'dispatch_failed',
      title: '派单启动失败：A2: 派单初始化', question: '重新派单还是暂停排查？',
      contextMd: '分支 `UsonTong/ak-dispatch-2`，已返工 2 轮（上限 2）。\nFailed to spawn worker process (ENOENT)',
      options: ['重新派单', '结案为失败'], recommendedOption: '重新派单',
      status: 'open', answerText: null, answeredAt: null, createdAt: 110
    },
    {
      id: 'dec-env-3', projectId: 'k-alpha', taskId: 'task-env-3', kind: 'verification_environment_failed',
      title: '验收环境失败：A3: 多次排障仍失败', question: '修复验收环境后重跑，或结案为失败?',
      contextMd: dirtyAidouContext, options: ['重跑审查', '结案为失败'], recommendedOption: '结案为失败',
      status: 'open', answerText: null, answeredAt: null, createdAt: 120
    },
    {
      id: 'dec-redline', projectId: 'k-alpha', taskId: 'task-redline', kind: 'decide',
      title: '跨模型审查拒绝：A4: 红线审查拒绝', question: '是否按红线意见退回返工？',
      contextMd: dirtyHaloContext, options: ['退回返工', '人工放行'], recommendedOption: '退回返工',
      status: 'open', answerText: null, answeredAt: null, createdAt: 130
    }
  )

  // Verify pure classifier rules
  assert.equal(classifyKernelEnvFault(kernel.decisions[0], kernel.tasks.find(t => t.id === 'task-env-1')).shouldDivert, true)
  assert.equal(classifyKernelEnvFault(kernel.decisions[1], kernel.tasks.find(t => t.id === 'task-dispatch-2')).shouldDivert, true)
  const tripped = classifyKernelEnvFault(kernel.decisions[2], kernel.tasks.find(t => t.id === 'task-env-3'))
  assert.equal(tripped.shouldDivert, false)
  assert.equal(tripped.circuitTripped, true)
  assert.equal(classifyKernelEnvFault(kernel.decisions[3], kernel.tasks.find(t => t.id === 'task-redline')).isEnvFault, false)

  const utHandoffs: string[][] = []
  const host = mockHost({ settings: { ...kernel.settings, dataSourceMode: 'hybrid' } })
  const runCli = async (args: string[]): Promise<Row> => {
    if (args[0] === 'orchestration' && args[1] === 'send' && args.includes('bot:UT') && args.includes('handoff')) {
      utHandoffs.push(args)
      return { messageId: 'msg_ut_' + utHandoffs.length }
    }
    if (args[0] === 'repo') return { repos: [{ id: 'r1', kind: 'git', path: '/repos/alpha', displayName: 'aidou-ev-platform' }] }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    if (args[1] === 'item') {
      return {
        items: [{
          number: 88, title: '验收环境失败（Bot 人工待办不应分流）', status: 'needs_you',
          createdAt: 140, lastEventId: 'ev-bot-88', question: '请确认是否继续？\n- 继续\n- 暂停'
        }]
      }
    }
    return { messageId: 'msg_check' }
  }

  let worker = await mountWorker(createTestWorker(runCli, { kernelFetch: kernel.fetcher }), { host })
  try {
    const view1 = await worker.request('queue.getState', { tab: 'queue' })
    // Main queue has: dec-env-3 (rework>=3 escalated), dec-redline (AGENTS.md redline), and Bot item #88
    assert.equal(view1.activeCount, 3)
    assert.equal(view1.backgroundRepairCount, 2)
    assert.deepEqual(view1.backgroundRepair.map(c => c.decisionId).sort(), ['dec-dispatch-2', 'dec-env-1'])
    assert.ok(view1.activeQueue.every(c => c.decisionId !== 'dec-env-1' && c.decisionId !== 'dec-dispatch-2'))

    // Escalated card (reworkCount = 3) appears at head of queue with clear Chinese circuit-trip notice
    const escalated = view1.activeQueue.find(c => c.decisionId === 'dec-env-3')!
    assert.ok(escalated)
    assert.equal(escalated.backgroundRepairEscalated, true)
    assert.match(escalated.summary, /离线验收环境缺少 android 目录/)
    assert.match(escalated.summary, /后台已自动尝试排障仍未通过，建议暂停排查或结案/)
    assert.ok(!/UsonTong\/|C:\\|ENOENT|gradlew\.bat|`/.test(escalated.summary))
    assert.ok(escalated.summary.split('\n').length <= 3)

    // Exactly 1 handoff sent per diverted decision (2 total)
    assert.equal(utHandoffs.length, 2)
    const envHandoff = utHandoffs.find(args => args.join(' ').includes('dec-env-1'))!
    assert.ok(envHandoff)
    assert.match(envHandoff[envHandoff.indexOf('--subject') + 1], /^\[内核环境故障自动排障\]/)
    const envBody = envHandoff[envHandoff.indexOf('--body') + 1]
    assert.match(envBody, /taskId：task-env-1/)
    assert.match(envBody, /decisionId：dec-env-1/)
    assert.match(envBody, /projectId：k-alpha/)
    assert.match(envBody, /ENOENT/)

    // Refreshing repeatedly AND restarting the worker must NOT re-send handoffs to bot:UT
    await worker.request('queue.refresh')
    await worker.request('queue.refresh')
    assert.equal(utHandoffs.length, 2)
    await worker.deactivate()
    worker = await mountWorker(createTestWorker(runCli, { kernelFetch: kernel.fetcher }), { host })
    await worker.request('queue.refresh')
    assert.equal(utHandoffs.length, 2)

    // Owner manual takeover brings diverted card straight to head of main queue
    await worker.request('queue.takeoverRepair', { decisionId: 'dec-env-1' })
    const afterTakeover = await worker.request('queue.getState', { tab: 'queue' })
    assert.equal(afterTakeover.activeCount, 4)
    assert.equal(afterTakeover.backgroundRepairCount, 1)
    assert.equal(afterTakeover.activeQueue[0].decisionId, 'dec-env-1')
  } finally {
    await worker.deactivate()
    kernel.cleanup()
  }
})

test('v1.0.1 真实脏样本清洗：根治分支截断乱码、零反引号/路径/英文报错外泄、<=3行中文人话且原文全保留在技术细节', () => {
  const aidouRaw = [
    '分支 `UsonTong/ak-95e3b13c-2256-4954-a8b9-c3fb6d6b0b32`，返工次数保持 1。',
    "- clean_commands: Acceptance command could not complete (ENOENT: no such file or directory, realpath 'C:\\Users\\SC990785\\AppData\\Local\\Temp\\agent-kernel-verify-4R71Yk\\tree\\android')",
    'Command `gradlew.bat testBuyerDebugUnitTest --rerun-tasks --no-daemon` exited without a code'
  ].join('\n')
  const aidou = formatKernelDecisionContext(aidouRaw)
  assert.ok(aidou.summary.split('\n').length <= 3)
  assert.match(aidou.summary, /离线验收环境缺少 android 目录，导致构建脚本无法启动/)
  assert.match(aidou.summary, /返工次数保持 1/)
  assert.ok(!/UsonTong\/|分支|ak-95e3b13c|`/.test(aidou.summary))
  assert.ok(!/C:\\|ENOENT|realpath|gradlew\.bat|Acceptance command|exited without a code/i.test(aidou.summary))
  assert.equal(aidou.techDetails?.branch, 'UsonTong/ak-95e3b13c-2256-4954-a8b9-c3fb6d6b0b32')
  assert.equal(aidou.techDetails?.raw, aidouRaw)

  const haloRaw = [
    '分支 `UsonTong/ak-halo-9012`，提交 `a7fef90..164216b`，已返工 0 轮（上限 2）。',
    '- cross_model_review: Cross-model reviewer rejected the candidate.',
    '- Reviewer: claude',
    'REVIEW_DECISION=REJECT',
    '命中 AGENTS.md 红线：本次改动涉及真机自动接单逻辑，必须保留人工确认开关。'
  ].join('\n')
  const halo = formatKernelDecisionContext(haloRaw)
  assert.ok(halo.summary.split('\n').length <= 3)
  assert.match(halo.summary, /跨模型审查未通过/)
  assert.match(halo.summary, /真机自动接单逻辑/)
  assert.match(halo.summary, /已返工 0 轮（上限 2）/)
  assert.ok(!/UsonTong\/|分支|ak-halo|a7fef90|164216b|REVIEW_DECISION|Reviewer|cross_model_review|`/.test(halo.summary))
  assert.equal(halo.techDetails?.branch, 'UsonTong/ak-halo-9012')
  assert.equal(halo.techDetails?.commit, 'a7fef90..164216b')
  assert.equal(halo.techDetails?.raw, haloRaw)
})

test('v1.0.2 真实漏网样本 worker_escalation 运行时告警自动分流给 bot:UT 并去重、标题转中文、零留空与 dispatch ctx_ 外泄、不误拦中文业务提问', async () => {
  const realSample = {
    id: 'ask-msg_stop_6f631759f81ae6d8e845b79e',
    projectId: 'aigc-canvas-studio',
    taskId: '59413254-6c29-4e96-a2d9-ced97a401e79',
    kind: 'worker_escalation',
    title: '[aigc-canvas-studio] worker 提问：T1: AI 对话「闲聊/咨询秒回快路径」（2~4 秒直回，创作任务无缝切完整工具链）',
    contextMd: '任务 59413254-6c29-4e96-a2d9-ced97a401e79 的 worker（antigravity，dispatch ctx_74d9e791365a）请求处理。\n\nWorker has made no progress',
    question: 'Worker structworker_700e61c6-eaff-4884-995f-fb80af0bad9e has made no progress on task "T1: AI 对话「闲聊/咨询秒回快路径」（2~4 秒直回，创作任务无缝切完整工具链） [59413254-6c29-4e96-a2d9-ced97a40..." (task_64b74b0567dc) for 10 min. It may be waiting on a slow reply, stuck on a tool, or the machine may be busy. It is still running; nothing was stopped.',
    options: [] as string[],
    recommendedOption: null,
    status: 'open',
    answerText: null,
    answeredAt: null,
    createdAt: 200
  }
  const bizEscalation = {
    id: 'ask-msg_biz_chinese_001',
    projectId: 'aigc-canvas-studio',
    taskId: '59413254-6c29-4e96-a2d9-ced97a401e79',
    kind: 'worker_escalation',
    title: '[aigc-canvas-studio] worker 提问：T1: AI 对话快路径',
    contextMd: '任务 59413254-6c29-4e96-a2d9-ced97a401e79 的 worker（antigravity，dispatch ctx_74d9e791365a）请求处理。\n\n需要在闲聊快路径与历史落库策略之间拍板。',
    question: '闲聊秒回快路径是否允许异步写入对话历史表，避免阻塞首字输出？',
    options: ['允许异步写库', '保持同步写库'],
    recommendedOption: '允许异步写库',
    status: 'open',
    answerText: null,
    answeredAt: null,
    createdAt: 210
  }

  // 1. Pure classifier checks: real runtime sample diverts (rework 0/1/2), circuit-trips at >=3; Chinese business question never diverts
  const clsNoTask = classifyKernelEnvFault(realSample)
  assert.equal(clsNoTask.isEnvFault, true)
  assert.equal(clsNoTask.shouldDivert, true)
  assert.equal(clsNoTask.circuitTripped, false)
  assert.equal(clsNoTask.reworkCount, 0)

  const clsTripped = classifyKernelEnvFault(realSample, {
    id: realSample.taskId, projectId: 'aigc-canvas-studio', title: 'T1',
    status: 'needs_decision', priority: 1, queueOrder: 1, createdAt: 1, updatedAt: 2, reworkCount: 3
  })
  assert.equal(clsTripped.isEnvFault, true)
  assert.equal(clsTripped.shouldDivert, false)
  assert.equal(clsTripped.circuitTripped, true)

  const clsBiz = classifyKernelEnvFault(bizEscalation)
  assert.equal(clsBiz.isEnvFault, false)
  assert.equal(clsBiz.shouldDivert, false)

  // Verify other Orca runtime alert variants and question translator
  assert.equal(classifyKernelEnvFault({ ...realSample, question: "Worker structworker_abc couldn't start: ENOENT", contextMd: 'startFailed' }).shouldDivert, true)
  assert.equal(classifyKernelEnvFault({ ...realSample, question: 'Worker structworker_abc stopped on an error', contextMd: '' }).shouldDivert, true)
  assert.equal(classifyKernelEnvFault({ ...realSample, question: 'The dispatch preamble was not delivered to the worker', contextMd: '' }).shouldDivert, true)
  assert.equal(classifyKernelEnvFault({ ...realSample, question: 'Worker lost track of its models', contextMd: '' }).shouldDivert, true)

  const qNoProgress = formatKernelDecisionQuestion(realSample.question)
  assert.equal(qNoProgress.translated, true)
  assert.equal(qNoProgress.question, '后台执行超过 10 分钟暂无新输出，正在核查是否卡住')
  assert.equal(qNoProgress.rawQuestion, realSample.question)
  assert.equal(formatKernelDecisionQuestion("Worker structworker_1 couldn't start (startFailed)").question, '后台执行端启动失败，需重试拉起')
  assert.equal(formatKernelDecisionQuestion('Worker structworker_1 stopped on an error: exit code 1').question, '后台执行端运行中断，需排查原因')
  assert.equal(
    formatKernelDecisionQuestion('Worker structworker_999 failed during dispatch on task_deadbeef: Error: ECONNREFUSED').question,
    '后台任务触发系统运行异常，详情见技术细节'
  )
  assert.equal(formatKernelDecisionQuestion(bizEscalation.question).translated, false)

  // 2. End-to-end worker test with real sample + genuine Chinese business escalation
  const kernel = fakeKernel()
  kernel.projects.splice(0, kernel.projects.length, kernel.project('aigc-canvas-studio', 'aigc-canvas-studio', '/repos/aigc-canvas-studio'))
  kernel.tasks.splice(0, kernel.tasks.length, {
    id: realSample.taskId, projectId: 'aigc-canvas-studio',
    title: 'T1: AI 对话「闲聊/咨询秒回快路径」（2~4 秒直回，创作任务无缝切完整工具链）',
    status: 'needs_decision', priority: 1, queueOrder: 1, createdAt: 100, updatedAt: 200
  })
  kernel.decisions.splice(0, kernel.decisions.length, realSample as unknown as typeof kernel.decisions[number], bizEscalation)

  const utHandoffs: string[][] = []
  const host = mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } })
  const runCli = async (args: string[]): Promise<Row> => {
    if (args[0] === 'orchestration' && args[1] === 'send' && args.includes('bot:UT') && args.includes('handoff')) {
      utHandoffs.push(args)
      return { messageId: 'msg_ut_v102_' + utHandoffs.length }
    }
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    return { messageId: 'msg_check' }
  }

  let worker = await mountWorker(createTestWorker(runCli, { kernelFetch: kernel.fetcher }), { host })
  try {
    const view = await worker.request('queue.getState', { tab: 'queue' })
    // Only the genuine Chinese business question enters the main active queue
    assert.equal(view.activeCount, 1)
    assert.equal(view.activeQueue[0].decisionId, 'ask-msg_biz_chinese_001')
    assert.equal(view.activeQueue[0].question, bizEscalation.question)
    assert.match(view.activeQueue[0].summary, /需要在闲聊快路径与历史落库策略之间拍板/)
    assert.ok(!/任务\s*的\s*worker|dispatch\s*ctx_|ctx_74d9e791365a/i.test(view.activeQueue[0].summary))
    assert.equal(view.activeQueue[0].techDetails?.dispatchId, 'ctx_74d9e791365a')
    assert.equal(view.activeQueue[0].techDetails?.agent, 'antigravity')
    assert.equal(view.activeQueue[0].techDetails?.taskId, '59413254-6c29-4e96-a2d9-ced97a401e79')

    // Real sample is diverted into backgroundRepair and NOT in activeQueue
    assert.equal(view.backgroundRepairCount, 1)
    assert.equal(view.backgroundRepair.length, 1)
    const diverted = view.backgroundRepair[0]
    assert.equal(diverted.decisionId, 'ask-msg_stop_6f631759f81ae6d8e845b79e')
    assert.ok(view.activeQueue.every(c => c.decisionId !== realSample.id))

    // Card headline is pure Chinese without structworker_ / task_ / has made no progress
    assert.equal(diverted.question, '后台执行超过 10 分钟暂无新输出，正在核查是否卡住')
    assert.ok(!/structworker_|task_|has made no progress/i.test(diverted.question))

    // Card body has NO "任务 的 worker" and NO "dispatch ctx_"
    assert.ok(!/任务\s*的\s*worker|dispatch\s*ctx_|ctx_74d9e791365a/i.test(diverted.summary))
    assert.match(diverted.summary, /后台执行端长时间暂无新输出，正在核查是否卡住/)

    // Full original English question & dispatch ctx_74d9e791365a preserved in techDetails
    assert.equal(diverted.techDetails?.rawQuestion, realSample.question)
    assert.equal(diverted.techDetails?.dispatchId, 'ctx_74d9e791365a')
    assert.equal(diverted.techDetails?.agent, 'antigravity')
    assert.equal(diverted.techDetails?.taskId, '59413254-6c29-4e96-a2d9-ced97a401e79')
    assert.ok(diverted.techDetails?.raw.includes(realSample.question))
    assert.ok(diverted.techDetails?.raw.includes('dispatch ctx_74d9e791365a'))

    // Deduplicated handoff sent exactly once to bot:UT with full technical details
    assert.equal(utHandoffs.length, 1)
    const handoffBody = utHandoffs[0][utHandoffs[0].indexOf('--body') + 1]
    assert.match(handoffBody, /decisionId：ask-msg_stop_6f631759f81ae6d8e845b79e/)
    assert.match(handoffBody, /dispatchId：ctx_74d9e791365a/)
    assert.ok(handoffBody.includes('structworker_700e61c6-eaff-4884-995f-fb80af0bad9e'))

    // Refresh & worker restart must NOT duplicate bot:UT notifications
    await worker.request('queue.refresh')
    await worker.deactivate()
    worker = await mountWorker(createTestWorker(runCli, { kernelFetch: kernel.fetcher }), { host })
    await worker.request('queue.refresh')
    assert.equal(utHandoffs.length, 1)
  } finally {
    await worker.deactivate()
    kernel.cleanup()
  }
})

test('v1.0.2 增补：三段式前因后果卡（内核卡 + Bot 待办卡 goal/blocker/timeline 与高频选项后果自动补全）', () => {
  const now = Date.UTC(2026, 11, 17, 3, 40, 0)
  // 1. High-frequency option consequence inference (and preserving explicit/inline descriptions)
  assert.equal(inferOptionConsequence('重跑审查'), '不改代码，只重新跑一遍验收与审查')
  assert.equal(inferOptionConsequence('再派一轮返工'), '保留现有代码继续改，修完自动重验，不推倒重来')
  assert.equal(inferOptionConsequence('退回返工'), '保留现有代码继续改，修完自动重验，不推倒重来')
  assert.equal(inferOptionConsequence('结案为失败'), '终止这个任务，不合并也不影响线上')
  assert.equal(inferOptionConsequence('放行'), '按推荐方案继续往下执行')
  assert.equal(inferOptionConsequence('批准'), '按推荐方案继续往下执行')
  assert.equal(inferOptionConsequence('暂停'), '先停在当前节点，后续随时可恢复')
  assert.equal(inferOptionConsequence('重跑审查', '已有自定义后果说明'), '已有自定义后果说明')
  assert.equal(inferOptionConsequence('退回返工（只补单测不改接口）'), '')
  assert.equal(inferOptionConsequence('重跑审查：仅验证新环境'), '')

  // 2. Goal title prefix stripping
  assert.equal(cleanGoalTitle('[aigc-canvas-studio] worker 提问：T1: AI 对话秒回快路径'), 'T1: AI 对话秒回快路径')
  assert.equal(cleanGoalTitle('[aidou-ev-platform] 验收被推翻，返工已达上限：Role A 买家端改造'), 'Role A 买家端改造')

  // 3. Kernel card + Bot card (with history) + bare Bot card (no history -> empty timeline)
  const taskEvents = new Map<string, { at: number; text: string }[]>([
    ['t-halo-1', [
      { at: now - 3600_000, text: '加入任务队列' },
      { at: now - 2400_000, text: '派发编码任务 codex' },
      { at: now - 1200_000, text: '开始离线验收' },
      { at: now - 600_000, text: '发起跨模型审查 claude' }
    ]]
  ])
  const { snapshot } = aggregate(
    {
      repos: [{ id: 'r1', kind: 'git', path: '/repos/halo-sfc', displayName: 'halo-sfc' }],
      worktrees: [],
      chats: [{ id: 'home', home: true }],
      items: [
        {
          number: 51, status: 'needs_you', title: '慧印万佳订单导出性能优化',
          doneMeans: '十万级导出响应控制在 3 秒内。补充压测报告。',
          createdAt: now - 7200_000, updatedAt: now - 600_000, lastEventId: 'ev-51',
          question: { at: now - 300_000, text: '分页流式导出内存占用已压到 40MB，是否按推荐方案上线？\n- 批准\n- 暂停' },
          history: [
            { at: now - 5400_000, text: '完成慢 SQL 定位并补齐联合索引' },
            { at: now - 1800_000, text: 'REVIEW_DECISION=APPROVE' },
            { at: now - 1200_000, text: '流式分批导出压测通过，峰值内存 40MB' }
          ],
          links: [
            { kind: 'dispatch', state: 'completed', updatedAt: now - 900_000, report: { subject: 'P0 canvas UX upgrades delivered locally' } }
          ]
        },
        {
          number: 52, status: 'needs_you', title: '裸 Bot 待办无历史节点',
          createdAt: now - 1000_000, lastEventId: 'ev-52',
          question: '要继续吗？\n- 放行'
        }
      ]
    },
    localState(),
    now,
    () => true,
    '项目',
    true,
    DEFAULT_GROUPS,
    {},
    2,
    [],
    {
      kernel: {
        complete: true,
        numberFor: () => -1,
        taskEvents,
        ledger: {
          projects: [{ id: 'halo-sfc', name: 'halo-sfc', repoPath: '/repos/halo-sfc', status: 'active', createdAt: 1, updatedAt: 1 }],
          tasks: [{
            id: 't-halo-1', projectId: 'halo-sfc', title: '真机顺风车自动接单安全开关改造',
            status: 'needs_decision', priority: 1, queueOrder: 1, createdAt: now - 3600_000, updatedAt: now - 600_000,
            reworkCount: 1, maxRework: 2
          }],
          decisions: [{
            id: 'd-halo-v102', projectId: 'halo-sfc', taskId: 't-halo-1', kind: 'decide',
            title: '[halo-sfc] 跨模型审查未通过：真机顺风车自动接单安全开关改造',
            question: '审查指出缺少二次人工确认开关，下一步如何处理？',
            contextMd: '分支 `UsonTong/ak-halo-9012`，提交 `a7fef90..164216b`，已返工 1 轮（上限 2）。\n- cross_model_review: Cross-model reviewer rejected the candidate.\n命中 AGENTS.md 红线：必须保留人工确认开关。',
            options: ['再派一轮返工', '重跑审查', '结案为失败'],
            recommendedOption: '再派一轮返工',
            status: 'open', answerText: null, answeredAt: null, createdAt: now - 120_000
          }]
        }
      }
    }
  )

  const kCard = snapshot.activeQueue.find(c => c.decisionId === 'd-halo-v102')!
  assert.ok(kCard.contextSummary)
  assert.equal(kCard.contextSummary.goal, '真机顺风车自动接单安全开关改造')
  assert.match(kCard.contextSummary.blocker, /跨模型审查未通过/)
  assert.match(kCard.contextSummary.blocker, /已返工 1 轮（上限 2）/)
  assert.ok(!/UsonTong\/|a7fef90|cross_model_review|`/.test(kCard.contextSummary.blocker))
  assert.equal(kCard.contextSummary.timeline.length, 5)
  assert.equal(kCard.contextSummary.timeline[0].text, '加入任务队列')
  assert.match(kCard.contextSummary.timeline[4].text, /触发待处理/)
  assert.equal(kCard.replies[0].detail, '保留现有代码继续改，修完自动重验，不推倒重来')
  assert.equal(kCard.replies[1].detail, '不改代码，只重新跑一遍验收与审查')
  assert.equal(kCard.replies[2].detail, '终止这个任务，不合并也不影响线上')

  const botWithHistory = snapshot.activeQueue.find(c => c.number === 51)!
  assert.ok(botWithHistory.contextSummary)
  assert.equal(botWithHistory.contextSummary.goal, '慧印万佳订单导出性能优化')
  assert.equal(botWithHistory.contextSummary.timeline.length, 5)
  assert.ok(botWithHistory.contextSummary.timeline.every(s => !s.text.includes('REVIEW_DECISION')))
  assert.ok(botWithHistory.contextSummary.timeline.every(s => !/delivered locally/i.test(s.text)))
  assert.ok(botWithHistory.contextSummary.timeline.some(s => s.text === '后台执行完成（详见中文进展）'))
  assert.equal(botWithHistory.replies[0].detail, '按推荐方案继续往下执行')
  assert.equal(botWithHistory.replies[1].detail, '先停在当前节点，后续随时可恢复')

  const bareBot = snapshot.activeQueue.find(c => c.number === 52)!
  assert.ok(bareBot.contextSummary)
  assert.equal(bareBot.contextSummary.goal, '裸 Bot 待办无历史节点')
  assert.deepEqual(bareBot.contextSummary.timeline, [])
})

test('v1.0.3 增补：worker_question 走后台分流交给 bot:UT（去重、不刷 bot:项目），UT 经内核作答后自动结案', async () => {
  const kernel = fakeKernel()
  const game1 = JSON.parse(readFileSync(new URL('./fixtures/game1-worker-question.json', import.meta.url), 'utf8'))
  kernel.decisions.splice(0, kernel.decisions.length,
    { ...game1, projectId: 'k-alpha', taskId: '正在施工', createdAt: 400 },
    {
      id: 'dec-owner-plain', projectId: 'k-alpha', taskId: null, kind: 'decide', title: '发布窗口',
      question: '今晚还是明早发布？', contextMd: '测试已经通过。', options: ['今晚发布', '明早发布'],
      recommendedOption: '今晚发布', status: 'open', answerText: null, answeredAt: null, createdAt: 410
    }
  )
  const utHandoffs: string[][] = []
  const toFrontBot: string[][] = []
  const host = mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel' } })
  const runCli = async (args: string[]): Promise<Row> => {
    if (args[0] === 'orchestration' && args[1] === 'send' && args.includes('bot:UT') && args.includes('handoff')) {
      utHandoffs.push(args)
      return { messageId: 'msg_ut_' + utHandoffs.length }
    }
    if ((args[0] === 'agent' && args[1] === 'send') || (args[0] === 'orchestration' && args.includes('bot:项目'))) toFrontBot.push(args)
    if (args[0] === 'repo') return { repos: [] }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    if (args[1] === 'item') return { items: [] }
    return { messageId: 'msg_check' }
  }
  let worker = await mountWorker(createTestWorker(runCli, { kernelFetch: kernel.fetcher }), { host })
  try {
    const view = await worker.request('queue.getState', { tab: 'queue' })
    assert.deepEqual(view.activeQueue.map(c => c.decisionId), ['dec-owner-plain'])
    assert.equal(view.backgroundRepairCount, 1)
    assert.equal(view.backgroundRepair[0].decisionId, game1.id)
    assert.equal(view.backgroundRepair[0].backgroundKind, 'worker_question')

    assert.equal(utHandoffs.length, 1)
    const subject = utHandoffs[0][utHandoffs[0].indexOf('--subject') + 1]
    const body = utHandoffs[0][utHandoffs[0].indexOf('--body') + 1]
    assert.match(subject, /^\[内核技术提问代答\]/)
    assert.match(body, new RegExp('decisionId：' + game1.id))
    assert.match(body, new RegExp('POST /api/decisions/' + game1.id + '/answer'))
    assert.match(body, /分流原因：执行端技术提问（不进主人待处理队列）/)
    assert.match(body, /可选项：无/)
    assert.match(body, /protected_files/)
    assert.deepEqual(toFrontBot, [])

    // 去重：反复刷新与重启都不重发
    await worker.request('queue.refresh')
    await worker.deactivate()
    worker = await mountWorker(createTestWorker(runCli, { kernelFetch: kernel.fetcher }), { host })
    await worker.request('queue.refresh')
    assert.equal(utHandoffs.length, 1)

    // UT 通过内核作答后，卡片从后台列表消失（自动结案）
    kernel.decisions[0].status = 'answered'
    await worker.request('queue.refresh')
    const after = await worker.request('queue.getState', { tab: 'queue' })
    assert.equal(after.backgroundRepairCount, 0)
    assert.deepEqual(after.activeQueue.map(c => c.decisionId), ['dec-owner-plain'])
    assert.deepEqual(toFrontBot, [])
  } finally {
    await worker.deactivate()
    kernel.cleanup()
  }
})

// ---------------------------------------------------------------------------
// Bot 待办卡也套用技术分流与展示层中文化
// ---------------------------------------------------------------------------
const botCard295: Row = {
  number: 295, status: 'needs-you', __botName: '项目经理', createdAt: 1000, lastEventId: 'ev-295-a',
  title: '要不要允许返工时在受保护的测试入口 run.ts 只追加接入新测试（不改任何现有断言）？',
  question: {
    gist: '上一轮 cross_model_review 被驳回，审查器认为 run.ts 里的接入点没有覆盖新增用例。',
    text: '要不要允许返工时在受保护的测试入口 run.ts 只追加接入新测试（不改任何现有断言）？\n- 允许只追加\n- 不允许，继续按原样返工'
  },
  description: '上一轮 cross_model_review 被驳回，审查器认为 run.ts 里的接入点没有覆盖新增用例。',
  doneMeans: '新测试接入并通过 cross_model_review'
}
const botCardPlain: Row = {
  number: 301, status: 'needs-you', __botName: '项目经理', createdAt: 1100, lastEventId: 'ev-301-a',
  title: '登录页要不要加微信快捷登录？',
  question: { gist: '运营希望提高新用户转化。', text: '登录页要不要加微信快捷登录？\n- 加上\n- 先不加' }
}

test('项目经理 #295 技术卡不进主人队列：折叠为后台处理、不计待处理数、给项目经理和 UT 各一条 handoff、同版本只发一次', async () => {
  const items: Row[] = [{ ...botCard295, version: 1 }, botCardPlain]
  const replies: string[][] = []
  const sends: string[][] = []
  const run = async (args: string[]): Promise<Row> => {
    if (botSend(args)) {
      if (args[args.indexOf('--subject') + 1].startsWith('队列卡片')) replies.push(args)
      else sends.push(args)
      return { messageId: 'msg_' + sends.length }
    }
    if (args[0] === 'repo') return { repos: [] }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    if (args[1] === 'item') return args.includes('项目经理') ? { items } : { items: [] }
    return {}
  }
  const host = mockHost({ settings: { dataSourceMode: 'bots', managerBotName: '项目经理' } })
  let worker = await mountWorker(createTestWorker(run, { botMetaLoader: dualBotMeta }), { host })
  try {
    const view = await worker.request('queue.getState', { tab: 'queue' })
    assert.equal(view.activeCount, 1)
    assert.deepEqual(view.activeQueue.map(c => c.number), [301])
    assert.equal(view.activeQueue[0].question, '登录页要不要加微信快捷登录？')
    assert.equal(view.backgroundRepairCount, 1)
    const folded = view.backgroundRepair[0]
    assert.equal(folded.number, 295)
    assert.equal(folded.source, 'bot')
    assert.equal(folded.backgroundKind, 'technical')
    assert.ok(folded.decisionId?.startsWith('botcard:'))
    assert.match(folded.techDetails!.raw, /run\.ts/)
    assert.match(folded.techDetails!.raw, /cross_model_review/)
    // 技术项目数不再把项目标成「等你」
    const projects = await worker.request('queue.getState', { tab: 'projects' })
    assert.equal(projects.projects.reduce((n, p) => n + p.activeNeedsYouCount, 0), 1)

    const bySubject = sends.filter(a => a[a.indexOf('--subject') + 1].startsWith('[技术提问改人话]'))
    assert.equal(bySubject.length, 2)
    const targets = bySubject.map(a => a[a.indexOf('--to') + 1]).sort()
    assert.deepEqual(targets, ['bot:UT', 'bot:项目经理'])
    for (const args of bySubject) assert.equal(args[args.indexOf('--type') + 1], 'handoff')
    const pm = bySubject.find(a => a[a.indexOf('--to') + 1] === 'bot:项目经理')!
    const body = pm[pm.indexOf('--body') + 1]
    assert.match(body, /你挂给主人的问题含技术细节，主人要求技术问题由你和 UT 自行决定/)
    assert.match(body, /能自己定的直接定并取消提问；确实需要主人拍板的业务取舍，请改成一句人话 \+ 至少 2 个选项重新挂/)
    assert.match(body, /原问题：[\s\S]*受保护的测试入口 run\.ts/)
    assert.match(bySubject.find(a => a[a.indexOf('--to') + 1] === 'bot:UT')![bySubject[0].indexOf('--body') + 1], /UT 兜底/)

    // 同一版本：无关事件、刷新与重启都不再发
    items[0] = { ...items[0], lastEventId: 'ev-295-b' }
    await worker.request('queue.refresh')
    await worker.request('queue.refresh')
    await worker.deactivate()
    worker = await mountWorker(createTestWorker(run, { botMetaLoader: dualBotMeta }), { host })
    await worker.request('queue.refresh')
    assert.equal(sends.filter(a => a[a.indexOf('--subject') + 1].startsWith('[技术提问改人话]')).length, 2)

    // 项目经理改了问题（新版本）仍含技术词，则再发一次
    items[0] = { ...items[0], version: 2 }
    await worker.request('queue.refresh')
    assert.equal(sends.filter(a => a[a.indexOf('--subject') + 1].startsWith('[技术提问改人话]')).length, 4)

    // 作答通道不变：主人接管后，卡回到待处理队列，选项原样可答
    const updated = await worker.request('queue.getState', { tab: 'queue' })
    await worker.request('queue.takeoverRepair', { decisionId: updated.backgroundRepair[0].decisionId! })
    const taken = await worker.request('queue.getState', { tab: 'queue' })
    assert.equal(taken.backgroundRepairCount, 0)
    assert.equal(taken.activeCount, 2)
    assert.equal(taken.activeQueue[0].number, 295)
    const c = taken.activeQueue[0]
    assert.deepEqual(c.replies.map(r => r.label), ['允许只追加', '不允许，继续按原样返工'])
    await worker.request('queue.respond', {
      itemNumber: c.number, botName: c.botName, eventId: c.eventId, projectName: c.projectName,
      itemTitle: c.title, chatId: c.chatId, responseText: c.replies[0].label
    })
    assert.equal(replies.length, 1)
    assert.equal(replies[0][3], 'bot:项目经理')
    assert.match(sendBody(replies[0]), /待办 #295[\s\S]*主人的回复：允许只追加/)
  } finally { await worker.deactivate() }
})

test('人话 Bot 卡照常展示，英文系统词只在展示层转中文，原文进技术细节，选项回传原文', () => {
  const plain = aggregate({ repos: [], worktrees: [], chats: [], items: [botCardPlain] }, localState(), 5000, () => true, '项目').snapshot
  assert.equal(plain.activeQueue.length, 1)
  assert.equal((plain.backgroundRepair ?? []).length, 0)
  assert.equal(plain.activeQueue[0].question, '登录页要不要加微信快捷登录？')
  assert.equal(plain.activeQueue[0].techDetails, undefined)

  const english: Row = {
    ...botCardPlain, number: 302, title: '是否等 review 结束后再发布？',
    question: { gist: '运营说 review 还在进行。', text: '要等 review 结束吗？', options: [
      { label: '等 review 结束', detail: '等到 approved 再发布' }, { label: '先暂停' }
    ] }
  }
  const { snapshot } = aggregate({ repos: [], worktrees: [], chats: [], items: [english] }, localState(), 5000, () => true, '项目')
  assert.equal((snapshot.backgroundRepair ?? []).length, 0)
  const card = snapshot.activeQueue[0]
  assert.equal(card.question, '要等审查结束吗？')
  assert.equal(card.replies[0].label, '等审查结束')
  assert.equal(card.replies[0].answer, '等 review 结束')
  assert.equal(card.techDetails?.rawQuestion, '要等 review 结束吗？')
  assert.match(card.techDetails!.raw, /等到 approved 再发布/)
  assert.ok(!/review|approved/i.test([card.question, card.summary, card.contextSummary!.goal,
    ...card.replies.flatMap(r => [r.label, r.detail])].join('\n')))
})

test('长技术标题、仅卡点或选项含技术词也分流，纯后台项目没有待处理标记', () => {
  const items = [
    { ...botCardPlain, title: '长'.repeat(61) + '测试入口', question: '继续吗？' },
    { ...botCardPlain, title: '继续处理', number: 302, question: { gist: '需要 dispatch', text: '要继续吗？' } },
    { ...botCardPlain, title: '继续处理', number: 303, question: '要继续吗？\n- 让 worker 继续\n- 暂停' }
  ]
  const { snapshot } = aggregate({ ...emptySources(), items }, localState(), 5000, () => true, '项目')
  const view = currentView(snapshot, { tab: 'projects' })
  assert.equal(view.activeCount, 0)
  assert.equal(view.backgroundRepairCount, 3)
  assert.equal(view.projectCounts.needsYou, 0)
  assert.equal(view.projects[0].activeNeedsYouCount, 0)
})

test('保留长业务标题、普通入口、混合风险、盘点、多问和回流通知', () => {
  const items = [
    { ...botCardPlain, title: '长'.repeat(61) },
    { title: '活动入口放在哪里？' },
    { title: '登录页要加微信吗？', question: { gist: '需要 dispatch', text: '是否启用？' } },
    { title: '修改 run.ts', description: '需要删除生产数据', question: { gist: '编译失败', text: '继续吗？' } },
    { title: '修改 run.ts', question: { options: [{ label: '继续', detail: '需要额外预算' }] } },
    { title: '修改 run.ts', question: '允许越过红线吗？' },
    { title: '【盘一盘】如何改 run.ts？' },
    { title: '修改 run.ts', question: { decisions: [{ question: '怎么改？' }, { question: '报价多少？' }] } },
    { title: '[技术提问改人话] run.ts' },
    { title: '修改 run.ts', question: '是否更改公开接口？' },
    { title: '技术提问抄送。请确认 run.ts 的处理进度' }
  ].map((item, i) => ({ ...item, number: i + 1, status: 'needs-you' }))
  const { snapshot } = aggregate({ ...emptySources(), items }, localState(), 5000, () => true, '项目')
  assert.equal(snapshot.backgroundRepair?.length, 0)
  assert.equal(snapshot.activeQueue.length, items.length)
})

test('模拟转交失败、抄送缺回执、UT 自己提问，刷新及重启均不重复发送', async () => {
  for (const mode of ['失败', '缺回执', 'UT']) {
    const owner = mode === 'UT' ? 'UT' : '项目'
    const targets: string[] = []
    const item: Row = { ...botCard295, __botName: owner }
    const run = async (args: string[]): Promise<Row> => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        const target = args[args.indexOf('--to') + 1]
        targets.push(target)
        if (mode === '失败' && target === 'bot:项目') throw new Error('模拟拒绝')
        if (mode === '缺回执' && target === 'bot:UT') return {}
        return { messageId: 'msg_' + targets.length }
      }
      if (args[1] === 'item') return { items: args.includes(owner) ? [item] : [] }
      if (args[1] === 'chats') return { chats: [] }
      return { repos: [], worktrees: [] }
    }
    const host = mockHost({ settings: { dataSourceMode: 'bots', botName: owner } })
    for (let i = 0; i < 2; i++) {
      const worker = await mountWorker(createTestWorker(run, {
        botMetaLoader: name => ({ name, exists: name === owner, agent: 'antigravity' })
      }), { host })
      try {
        item.lastEventId = 'unrelated-' + i
        await worker.request('queue.refresh')
        const view = await worker.request('queue.getState', { tab: 'queue' })
        assert.equal(view.activeCount, mode === 'UT' ? 0 : 1)
        assert.equal(view.backgroundRepairCount, mode === 'UT' ? 1 : 0)
        if (mode === 'UT') assert.ok(view.backgroundRepair[0].backgroundRepairDispatchedAt)
        else {
          assert.match(view.activeQueue[0].backgroundLabel!, mode === '失败' ? /项目：发送失败/ : /UT：未确认送达/)
          assert.equal(view.activeQueue[0].decisionId, undefined)
        }
      } finally { await worker.deactivate() }
    }
    assert.deepEqual(targets, mode === 'UT' ? ['bot:UT'] : ['bot:项目', 'bot:UT'])
  }
})

test('技术词表：run.ts / .ts / 审查器 / 受保护 / 断言 / 测试入口 / 内核任务 / 交叉审查 / cross_model_review 都算技术细节，人话不算', () => {
  for (const text of ['改 run.ts', '.ts', '见 index.ts', 'worker', 'dispatch', 'fooBar', '审查器不认', '受保护目录', '不改任何现有断言', '测试入口', '这个内核任务', '交叉审查没过', 'cross_model_review 驳回', 'protected paths'])
    assert.ok(technicalFeatures(text).length > 0, text)
  for (const text of ['登录页要不要加微信快捷登录？', '今晚还是明早发布？', '先暂停还是继续返工？'])
    assert.equal(technicalFeatures(text).length, 0, text)
})

test('彻底删除 bot:项目经理后纯单 Bot 全链路零报错、零无效轮询且模型/画布/兜底正常', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pq-single-bot-'))
  const kernel = fakeKernel()
  try {
    const frontDir = join(root, 'bot-3')
    mkdirSync(frontDir, { recursive: true })
    writeFileSync(join(frontDir, 'bot.json'), JSON.stringify({ id: 'bot-3', name: '项目', agent: 'antigravity' }), 'utf8')
    const now = Date.now()
    const frontItems: Row[] = [
      { number: 11, title: 'alpha 单 Bot 待拍板', status: 'needs_you', createdAt: 50, lastEventId: 'ev-11',
        chat: { id: 'front-alpha' }, question: '按哪套方案？\n- 方案 A (recommended)\n- 方案 B' }
    ]
    const calls: string[][] = []
    const handoffs: string[][] = []
    const run = async (args: string[]): Promise<Row> => {
      calls.push(args)
      if (args.includes('项目经理') || args.includes('bot:项目经理')) {
        throw Object.assign(new Error("Bot '项目经理' not found"), { code: 'bot_not_found' })
      }
      if (args[0] === 'repo') return { repos: [{ id: 'alpha', kind: 'git', path: '/repos/alpha' }] }
      if (args[0] === 'worktree') return { worktrees: [] }
      if (args[1] === 'item') return { items: frontItems }
      if (args[1] === 'chats') return { chats: [{ id: 'front-home', home: true }, { id: 'front-alpha', title: 'alpha 负责人' }] }
      if (args[0] === 'orchestration' && args.includes('handoff')) { handoffs.push(args); return { messageId: 'msg_h' } }
      return { messageId: 'msg_ok' }
    }
    const host = mockHost({ settings: { ...kernel.settings, dataSourceMode: 'hybrid', stallWatchMode: 'off' } })
    const w = await mountWorker(createTestWorker(run, {
      clock: () => now,
      kernelFetch: kernel.fetcher,
      botMetaLoader: name => loadBotMeta(name, root),
      modelConfigLoader: name => loadModelConfig(name, root),
      modelConfigSaver: (name, cfg) => saveModelConfig(name, cfg, root),
      botLaunchLoader: async name => name === '项目' ? { model: 'gemini-4-neon', effort: 'high' } : null
    }), { host })
    try {
      const queueView = await w.request('queue.getState', { tab: 'queue' })
      assert.deepEqual(queueView.warnings, [])
      assert.equal(queueView.managerBotExists, false)
      assert.equal(queueView.managerHomeChatId, null)
      assert.deepEqual(queueView.botLayers, [{ name: '项目', exists: true, agent: 'antigravity' }])
      assert.equal(queueView.layerEngines?.length, 1)
      assert.equal(queueView.layerEngines?.[0].name, '项目')
      assert.equal(queueView.watchdogStats.running, true)
      assert.equal(queueView.activeCount, 4)
      assert.ok(queueView.activeQueue.some(c => c.source === 'bot' && c.botName === '项目' && c.number === 11))
      assert.ok(queueView.activeQueue.some(c => c.source === 'kernel'))

      // 模型配置读取、保存、恢复默认均只写入 bot:项目 且零告警
      const defaults = defaultModelConfig()
      const updated = {
        ...defaults,
        roles: { ...defaults.roles, backend: { ...defaults.roles.backend, model: 'single-bot-model' } }
      }
      await w.request('queue.saveModelConfig', updated)
      const modelsView = await w.request('queue.getState', { tab: 'models' })
      assert.deepEqual(modelsView.warnings, [])
      assert.equal(modelsView.modelConfig.roles.backend.model, 'single-bot-model')
      assert.equal(existsSync(join(frontDir, 'model-config.json')), true)
      await w.request('queue.resetModelConfig')

      // 画布正常聚合且无报错
      const canvas = await w.request('canvas.getState')
      assert.equal(canvas.connected, true)
      assert.ok(canvas.projects.length >= 1)

      // 防漏回传兜底对 bot:项目 子对话正常工作
      frontItems.push({ number: 12, title: '单 Bot 完工项', status: 'done', closedAt: now, chat: { id: 'front-alpha' } })
      await w.request('queue.refresh')
      assert.equal(handoffs.length, 1)
      assert.equal(handoffs[0][handoffs[0].indexOf('--to') + 1], 'bot:项目')
      assert.equal((await w.request('queue.getState')).watchdogStats.triggeredCount, 1)

      // 全程零次触碰项目经理
      assert.ok(calls.every(args => !args.includes('项目经理') && !args.includes('bot:项目经理')))
    } finally { await w.deactivate() }
  } finally {
    rmSync(root, { recursive: true, force: true })
    kernel.cleanup()
  }
})

test('磁盘残留 bot-7/bot.json 但 CLI 返回未找到 Bot 时静默降级单 Bot，零告警且后续不再轮询', async () => {
  let managerItemPolls = 0
  const run = async (args: string[]): Promise<Row> => {
    if (args[1] === 'item' && args.includes('项目经理')) {
      managerItemPolls++
      throw Object.assign(new Error("Bot '项目经理' not found"), { code: 'bot_not_found' })
    }
    if (args[0] === 'repo') return { repos: [{ id: 'alpha', kind: 'git', path: '/repos/alpha' }] }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'item') return { items: [{ number: 1, title: '前台待办', status: 'needs_you', createdAt: 10, lastEventId: 'e1' }] }
    if (args[1] === 'chats') return { chats: [{ id: 'front-home', home: true }] }
    return {}
  }
  const host = mockHost({ settings: { dataSourceMode: 'bots', managerBotName: '项目经理', stallWatchMode: 'off' } })
  const w = await mountWorker(createTestWorker(run, { botMetaLoader: dualBotMeta }), { host })
  try {
    const first = await w.request('queue.getState', { tab: 'models' })
    assert.equal(managerItemPolls, 1)
    assert.deepEqual(first.warnings, [])
    assert.equal(first.watchdogStats.running, true)
    assert.equal(first.managerBotExists, false)
    assert.deepEqual(first.botLayers, [{ name: '项目', exists: true, agent: 'antigravity' }])
    assert.equal(first.layerEngines?.length, 1)
    assert.equal(first.activeCount, 1)

    // 后续刷新不再向已删除的项目经理发起任何 CLI 轮询
    await w.request('queue.refresh')
    await w.request('queue.refresh')
    assert.equal(managerItemPolls, 1)
    assert.deepEqual((await w.request('queue.getState')).warnings, [])
  } finally { await w.deactivate() }

  managerItemPolls = 0
  for (const managerBotName of [undefined, null, '']) {
    const settings = { dataSourceMode: 'bots', stallWatchMode: 'off',
      ...(managerBotName === undefined ? {} : { managerBotName }) }
    const botMetaLoader = (name: string) => {
      assert.equal(name, '项目')
      return dualBotMeta(name)
    }
    const w2 = await mountWorker(createTestWorker(run, { botMetaLoader }), { host: mockHost({ settings }) })
    try {
      const view = await w2.request('queue.getState', { tab: 'models' })
      assert.equal(managerItemPolls, 0)
      assert.deepEqual(view.warnings, [])
      assert.deepEqual(view.botLayers, [{ name: '项目', exists: true, agent: 'antigravity' }])
    } finally { await w2.deactivate() }
  }
})

test('UT-351 即时推送、唤醒触发(兼容404)、WS重连、强制绕过token缓存、kernel模式读取project-groups与schedulerLimits透传', async () => {
  const kernel = fakeKernel()
  const triggerStatuses: number[] = []
  let triggerStatus = 200
  let healthLimits: Record<string, unknown> | undefined = {
    activeCoding: 2,
    maxGlobalCoding: 3,
    pendingReviewCount: 2,
    maxPendingReview: 2,
    backpressurePaused: true
  }
  let statusLimits: Record<string, unknown> | undefined
  let triggerCount = 0
  let statusCalls = 0
  const baseFetch = kernel.fetcher
  const customFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/autopilot/trigger') {
      triggerCount++
      triggerStatuses.push(triggerStatus)
      if (triggerStatus === 404) return new Response(null, { status: 404 })
      return Response.json({ ok: true })
    }
    if (url.pathname === '/health') {
      const base = await baseFetch(input, init)
      const json = await base.json() as Record<string, unknown>
      return Response.json(healthLimits ? { ...json, schedulerLimits: healthLimits } : json)
    }
    if (url.pathname === '/api/status') {
      statusCalls++
      if (!statusLimits) return new Response(null, { status: 404 })
      return Response.json({ schedulerLimits: statusLimits })
    }
    if (url.pathname === '/api/policy' && init?.method === 'PUT') {
      return Response.json({
        version: 1,
        trustMode: 'balanced',
        defaultProjectConcurrency: 2,
        targets: {
          preview: { allowDeploy: true, allowedHosts: ['43'], protectedPorts: [18327], protectedServices: [] },
          production: { allowDeploy: false, requireHumanApproval: true }
        },
        hardDeny: [],
        riskPaths: [],
        projectRiskPaths: {},
        sessionGrants: []
      })
    }
    if (url.pathname.endsWith('/concurrency')) {
      return Response.json({ projectId: 'erp-ai-assistant', previousMaxConcurrency: 1, maxConcurrency: 2 })
    }
    return baseFetch(input, init)
  }

  kernel.projects.push({
    id: 'erp-ai-assistant',
    name: 'erp-ai-assistant',
    repoPath: 'D:/repos/erp-ai-assistant',
    status: 'active',
    createdAt: 10,
    updatedAt: 20,
    maxConcurrency: 1,
    autopilotEnabled: true
  })

  const wsInstances: {
    url: string
    closed: boolean
    listeners: Record<string, ((event?: unknown) => void)[]>
    emit: (type: string, event?: unknown) => void
    close: () => void
  }[] = []
  const wsFactory = (url: string) => {
    const inst = {
      url,
      closed: false,
      listeners: {} as Record<string, ((event?: unknown) => void)[]>,
      addEventListener(type: string, listener: (event?: unknown) => void) {
        (inst.listeners[type] ??= []).push(listener)
      },
      emit(type: string, event?: unknown) {
        for (const fn of inst.listeners[type] ?? []) fn(event)
      },
      close() { inst.closed = true }
    }
    wsInstances.push(inst)
    return inst
  }

  const usageForces: boolean[] = []
  const fakeUsageReader = () => async (
    _projects: unknown[], _trees: unknown[], _now: number,
    _dispatches?: Map<string, Set<string>>, _repos?: unknown[], force = false
  ) => {
    usageForces.push(force)
    return undefined
  }

  const customConfig = {
    groups: [
      { name: '小灵 ERP（erp-ai-assistant）', members: ['erp-ai-assistant'], terms: ['erp-ai-assistant', '小灵erp'] }
    ],
    stages: { 'erp-ai-assistant': '核心重构中' },
    archived: []
  }

  const host = mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel', stallWatchMode: 'off' } })
  const worker = createWorker(async () => emptySources(), Date.now, () => customConfig, () => {}, () => {}, {
    kernelFetch: customFetch,
    wsFactory,
    usageReader: fakeUsageReader,
    modelConfigLoader: () => ({ config: defaultModelConfig() }),
    modelConfigSaver: () => {}
  })
  const w = await mountWorker(worker, { host })
  try {
    // kernel mode reads project-groups.json and applies Chinese alias & stage
    const qState = await w.request('queue.getState', { tab: 'projects' })
    const erp = qState.projects.find(p => p.projectId === 'erp-ai-assistant')
    assert.ok(erp)
    assert.equal(erp.name, '小灵 ERP（erp-ai-assistant）')
    assert.equal(erp.stage, '核心重构中')

    // /health schedulerLimits flows into canvas state
    const c1 = await w.request('canvas.getState')
    assert.deepEqual(c1.schedulerLimits, healthLimits)
    assert.equal(statusCalls, 0)
    assert.equal(usageForces.at(-1), false)

    // canvas.refresh passes force=true to tokenReader by default; forceUsage:false passes false
    await w.request('canvas.refresh')
    assert.equal(usageForces.at(-1), true)
    await w.request('canvas.refresh', { forceUsage: false })
    assert.equal(usageForces.at(-1), false)

    // Save model config triggers POST /api/autopilot/trigger (200) and broadcasts canvas.updated
    await w.request('queue.saveModelConfig', defaultModelConfig())
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(triggerCount, 1)
    assert.equal(triggerStatuses[0], 200)
    assert.ok(w.posts.some(e => e.event === 'canvas.updated' && (e.payload as { reason?: string })?.reason === 'model-config'))

    // Old kernel returning 404 on /api/autopilot/trigger is silently ignored without error
    triggerStatus = 404
    await w.request('queue.saveModelConfig', defaultModelConfig())
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(triggerCount, 2)
    assert.equal(triggerStatuses[1], 404)

    // setConcurrency & updatePolicy broadcast canvas.updated immediately (with policy payload)
    await w.request('canvas.setConcurrency', { projectId: 'erp-ai-assistant', maxConcurrency: 2 })
    assert.ok(w.posts.some(e => e.event === 'canvas.updated' && (e.payload as { reason?: string })?.reason === 'concurrency'))
    await w.request('canvas.updatePolicy', { trustMode: 'balanced' })
    assert.ok(w.posts.some(e =>
      e.event === 'canvas.updated' &&
      (e.payload as { reason?: string; policy?: { trustMode?: string } })?.reason === 'policy' &&
      (e.payload as { policy?: { trustMode?: string } })?.policy?.trustMode === 'balanced'
    ))

    // WS connected, ping ignored, real event broadcasts canvas.updated, close triggers reconnect
    assert.ok(wsInstances.length >= 1)
    const firstWs = wsInstances[0]
    assert.match(firstWs.url, /\/ws\?token=/)
    const beforeWsCount = w.posts.filter(e => e.event === 'canvas.updated' && (e.payload as { reason?: string })?.reason === 'kernel.ws').length
    firstWs.emit('message', { data: JSON.stringify({ type: 'ping' }) })
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(w.posts.filter(e => e.event === 'canvas.updated' && (e.payload as { reason?: string })?.reason === 'kernel.ws').length, beforeWsCount)
    firstWs.emit('message', { data: JSON.stringify({ type: 'event', eventType: 'task.dispatched' }) })
    await new Promise(resolve => setTimeout(resolve, 220))
    assert.equal(w.posts.filter(e => e.event === 'canvas.updated' && (e.payload as { reason?: string })?.reason === 'kernel.ws').length, beforeWsCount + 1)

    // Fallback to /api/status when /health omits schedulerLimits
    healthLimits = undefined
    statusLimits = { activeCoding: 1, maxGlobalCoding: 3, pendingReviewCount: 0, maxPendingReview: 2, backpressurePaused: false }
    const c2 = await w.request('canvas.refresh')
    assert.deepEqual(c2.schedulerLimits, statusLimits)
    assert.equal(statusCalls, 1)

    // Close triggers reconnect timer; deactivate closes WS cleanly
    firstWs.emit('close')
    await new Promise(resolve => setTimeout(resolve, 1100))
    assert.ok(wsInstances.length >= 2)
  } finally {
    await w.deactivate()
    assert.ok(wsInstances.every(inst => inst.closed || inst !== wsInstances.at(-1)) || wsInstances.at(-1)?.closed)
    kernel.cleanup()
  }
})

test('activate 立即注册处理器并返回，不被慢 refresh 或慢 worktree ps 阻塞，且接口即时可用', async () => {
  let releaseCli!: () => void
  const hang = new Promise<void>(resolve => { releaseCli = resolve })
  const kernel = fakeKernel()
  const customFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/api/analytics/usage')) {
      return new Response(JSON.stringify({
        summary: { runs: 2, tasks: 1, failures: 0, inputTokens: 1000, cacheReadTokens: 200, uncachedInputTokens: 800, outputTokens: 300, totalTokens: 1300, cacheHitRate: 0.2 },
        byStage: [{ stage: 'coding', runs: 2, totalTokens: 1300, tokenShare: 1 }],
        byRole: [],
        byModel: [],
        byProject: [],
        topTasks: [],
        anomalies: []
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return kernel.fetcher(input, init)
  }
  const worker = createTestWorker(async args => {
    if (args[0] === 'worktree' || args[0] === 'repo' || args[0] === 'bot') {
      await hang
    }
    return emptySources()
  }, { kernelFetch: customFetch, worktreeTimeoutMs: 40 })
  const startedAt = Date.now()
  const w = await mountRawWorker(worker, { host: mockHost({ settings: kernel.settings }) })
  const elapsedMs = Date.now() - startedAt
  try {
    assert.ok(elapsedMs < 300, `activate 应在后台异步刷新而不阻塞，实际耗时 ${elapsedMs}ms`)
    const state = await w.request('queue.getState')
    assert.equal(state.activeCount, 0)
    const analytics = await w.request('canvas.getUsageAnalytics')
    assert.equal(analytics.supported, true)
    assert.equal(analytics.summary?.totalTokens, 1300)
    assert.ok(!/costUsd|costCny|cost_usd|cost_cny|costShare|pricing/i.test(JSON.stringify(analytics)))
  } finally {
    releaseCli()
    await w.deactivate()
    kernel.cleanup()
  }
})

test('慢或失败的 worktree ps 静默降级为缓存/空列表，不拖垮刷新且不让底栏误报同步异常', async () => {
  let worktreeMode: 'ok' | 'slow' | 'error' = 'ok'
  let releaseSlow!: () => void
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve })
  const cachedRow = {
    id: 'repo-1::wt-1',
    worktreeId: 'repo-1::wt-1',
    repoId: 'repo-1',
    displayName: 'wt-1',
    branch: 'feat/demo',
    workspaceKind: 'git',
    agents: [{ agentType: 'Codex', state: 'working', taskTitle: '处理中' }]
  }
  let now = 100_000
  const worker = createTestWorker(async args => {
    if (args[0] === 'worktree') {
      if (worktreeMode === 'ok') return { worktrees: [cachedRow] }
      if (worktreeMode === 'slow') {
        await slowGate
        return { worktrees: [cachedRow] }
      }
      throw new Error('worktree ps timed out')
    }
    if (args[0] === 'repo') return { repos: [{ id: 'repo-1', kind: 'git', path: '/repos/demo', displayName: 'demo' }] }
    if (args[1] === 'chats') return { chats: [{ home: true, id: 'front-home' }] }
    return { items: [] }
  }, { clock: () => now, worktreeTimeoutMs: 40 })
  const w = await mountWorker(worker, { host: mockHost({ settings: { dataSourceMode: 'bots' } }) })
  try {
    const initial = await w.request('queue.getState', { tab: 'projects' })
    assert.equal(initial.warnings.length, 0)
    assert.equal(initial.projects[0]?.activeWorkers.length, 1)

    // Slow worktree ps times out softly, keeps cached worktrees, zero warnings, status bar stays 已清空
    worktreeMode = 'slow'
    const slowStart = Date.now()
    await w.request('queue.refresh')
    assert.ok(Date.now() - slowStart < 500)
    const afterSlow = await w.request('queue.getState', { tab: 'projects' })
    assert.equal(afterSlow.warnings.length, 0)
    assert.equal(afterSlow.projects[0]?.activeWorkers.length, 1)
    assert.deepEqual(w.host.callsOf('statusBar.update').at(-1), {
      id: 'queue-status', text: '已清空', icon: 'check', tone: 'success'
    })

    // Advance past cooldown and test throwing worktree ps: still degrades silently with cache & no 同步异常
    releaseSlow()
    await new Promise(resolve => setTimeout(resolve, 10))
    now += 35_000
    worktreeMode = 'error'
    await w.request('queue.refresh')
    const afterError = await w.request('queue.getState', { tab: 'projects' })
    assert.equal(afterError.warnings.length, 0)
    assert.equal(afterError.projects[0]?.activeWorkers.length, 1)
    assert.deepEqual(w.host.callsOf('statusBar.update').at(-1), {
      id: 'queue-status', text: '已清空', icon: 'check', tone: 'success'
    })
  } finally {
    releaseSlow()
    await w.deactivate()
  }
})

test('v1.0.9 worker 端到端：关键里程碑直推主聊、中间波次留后台、重启严格幂等、缺主聊优雅回退', async () => {
  const kernel = fakeKernel()
  kernel.projects[0].autopilotEnabled = true
  kernel.tasks.splice(0, kernel.tasks.length,
    { id: 't-top', projectId: 'k-alpha', title: '独立顶层单', status: 'done', priority: 0, queueOrder: 1, createdAt: 10, updatedAt: 20 },
    { id: 't-mid', projectId: 'k-alpha', title: '波次1中间单', status: 'done', priority: 0, queueOrder: 2, createdAt: 10, updatedAt: 20, waveRole: 'intermediate' },
    { id: 't-join', projectId: 'k-alpha', title: '波次2合龙单', status: 'done', priority: 0, queueOrder: 3, createdAt: 10, updatedAt: 20, waveRole: 'join', dependsOn: ['t-mid'] },
    { id: 't-express', projectId: 'k-alpha', title: '急诊单', status: 'done', priority: 5, queueOrder: 0, createdAt: 10, updatedAt: 20, waveRole: 'intermediate', spec: { lane: 'express' } }
  )
  const now = Date.now()
  kernel.events.push(
    { seq: 1, eventId: 'm-top', ts: now + 1, eventType: 'task.completed', entityId: 't-top', taskId: 't-top',
      payload: { delivery: { branch: 'feat/top', commit: '111aaa' }, verdict: 'verified' } },
    { seq: 2, eventId: 'm-mid', ts: now + 2, eventType: 'task.completed', entityId: 't-mid', taskId: 't-mid', payload: {} },
    { seq: 3, eventId: 'm-join', ts: now + 3, eventType: 'task.completed', entityId: 't-join', taskId: 't-join',
      payload: { delivery: { branch: 'feat/join', commit: '222bbb' }, verdict: 'verified' } },
    { seq: 4, eventId: 'm-express', ts: now + 4, eventType: 'task.completed', entityId: 't-express', taskId: 't-express',
      payload: { delivery: { branch: 'feat/express', commit: '333ccc' }, verdict: 'verified' } },
    { seq: 5, eventId: 'm-fail', ts: now + 5, eventType: 'task.failed', entityId: 't-mid', taskId: 't-mid',
      payload: { reason: '验收失败' } }
  )

  const sends: string[][] = []
  let includeHome = true
  const host = mockHost({
    settings: { ...kernel.settings, dataSourceMode: 'kernel' },
    storage: { ['kernelEventJournal:' + kernel.url]: { cursor: 0, sent: 0, receipts: [], seedBefore: 0, lastFailure: '' } }
  })
  const start = () => mountWorker(createWorker(async args => {
    if (args[0] === 'bot' && args[1] === 'chats') {
      return { chats: includeHome ? [{ id: 'front-home', home: true, closed: false }, testChat] : [testChat] }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      assert.ok(!args.includes('--item'))
      sends.push(args)
      return { messageId: 'msg-' + sends.length }
    }
    return {}
  }, Date.now, () => ({ groups: DEFAULT_GROUPS, stages: {}, archived: [] }), () => {}, () => {}, {
    kernelFetch: kernel.fetcher,
    botMetaLoader: name => ({ name, exists: name === '项目', agent: 'antigravity' }),
    modelConfigLoader: () => ({ config: defaultModelConfig() }),
    modelConfigSaver: () => {},
    catalogLoader: async () => ({ agents: [], synced: true, fetchedAt: 0 }),
    botLaunchLoader: async () => null
  }), { host })

  const waitSent = async (w: Awaited<ReturnType<typeof start>>, expected: number) => {
    for (let i = 0; i < 80; i++) {
      const stats = (await w.request('queue.getState')).forwardStats
      if (stats?.running && stats.sent === expected) return stats
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error('等待转发计数超时')
  }

  let worker = await start()
  try {
    await waitSent(worker, 5)
    assert.equal(sends.length, 5)
    const chatOf = (evId: string) => {
      const args = sends.find(a => a[a.indexOf('--subject') + 1].endsWith(' · ' + evId))
      return args?.[args.indexOf('--chat') + 1]
    }
    assert.equal(chatOf('m-top'), 'front-home')
    assert.equal(chatOf('m-mid'), testChat.id)
    assert.equal(chatOf('m-join'), 'front-home')
    assert.equal(chatOf('m-express'), 'front-home')
    assert.equal(chatOf('m-fail'), 'front-home')

    // Restart with same storage: already-delivered events are never re-sent
    await worker.deactivate()
    worker = await start()
    await waitSent(worker, 5)
    assert.equal(sends.length, 5)

    // When Home Chat is unavailable, new milestone gracefully falls back to background chat
    includeHome = false
    await worker.deactivate()
    kernel.events.push({
      seq: 6, eventId: 'm-fallback', ts: now + 6, eventType: 'circuit.tripped', entityId: 't-top', taskId: 't-top',
      payload: { provider: 'codex', category: 'auth', detail: '需重新授权' }
    })
    worker = await start()
    const afterFallback = await waitSent(worker, 6)
    assert.deepEqual(afterFallback.alerts, [])
    assert.equal(sends.length, 6)
    assert.equal(chatOf('m-fallback'), testChat.id)
  } finally {
    await worker.deactivate()
    kernel.cleanup()
  }
})
