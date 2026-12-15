// @ts-ignore Node built-in
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { randomUUID } from 'node:crypto'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { aggregate, currentView, DEFAULT_GROUPS, defaultModelConfig, emptySources, localState } from './queue-core'
import { createWorker } from './worker'
import { buildCanvasView, mapKernelTaskStage, preserveCanvasOnFailure, sanitizeCanvasText } from './canvas-model'
import type { KernelDecision, KernelLedger, KernelTask } from './kernel-client'
import type { TabId } from './protocol'

function nonJsonPaths(value: unknown, path = '$'): string[] {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))) return []
  if (Array.isArray(value)) return Array.from(value, (entry, index) => nonJsonPaths(entry, `${path}[${index}]`)).flat()
  if (typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return Object.entries(value).flatMap(([key, entry]) => nonJsonPaths(entry, `${path}.${key}`))
  }
  return [`${path} (${String(value)})`]
}

test('内核任务全状态映射到中文大白话阶段标签与克制语义色', () => {
  const cases: [string, string, string, string][] = [
    ['queued', 'queued', '排队中', 'gray'],
    ['rework_queued', 'queued', '排队中', 'gray'],
    ['claimed', 'running', '开发中', 'blue'],
    ['running', 'running', '开发中', 'blue'],
    ['verifying', 'verifying', '验收审查中', 'violet'],
    ['merging', 'verifying', '验收审查中', 'violet'],
    ['ready_to_merge', 'verifying', '验收审查中', 'violet'],
    ['paused', 'paused', '已暂停', 'amber'],
    ['done', 'done', '已交付', 'green'],
    ['failed', 'failed', '已失败', 'red'],
    ['cancelled', 'cancelled', '已取消', 'gray']
  ]
  for (const [status, stage, label, tone] of cases) {
    const mapped = mapKernelTaskStage(status)
    assert.equal(mapped.stage, stage, status)
    assert.equal(mapped.stageLabel, label, status)
    assert.equal(mapped.tone, tone, status)
  }
})

test('画布脱敏精简摘要过滤 Bearer、API Key、JWT、URL 凭据与私钥并裁剪长度', () => {
  const token = 'secret-token-' + randomUUID()
  const raw = [
    '## 诊断报告',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdefghijklmnop',
    '使用 sk-live_1234567890abcdef 和 ghp_1234567890abcdef123456',
    '连接 https://admin:superpass@internal.example.com/api?token=' + token,
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAn\n-----END RSA PRIVATE KEY-----',
    '后续正常摘要内容'.repeat(30)
  ].join('\n')

  const cleaned = sanitizeCanvasText(raw, 120)
  assert.ok([...cleaned].length <= 120)
  assert.ok(!cleaned.includes(token))
  assert.ok(!cleaned.includes('superpass'))
  assert.ok(!cleaned.includes('sk-live_1234567890abcdef'))
  assert.ok(!cleaned.includes('ghp_1234567890abcdef123456'))
  assert.ok(!cleaned.includes('eyJhbGciOiJIUzI1NiJ9'))
  assert.ok(!cleaned.includes('MIIEowIBAAKCAQEAn'))
  assert.ok(cleaned.includes('[已脱敏]'))
})

test('画布聚合活跃与空闲泳道、可选元数据、队列顺序边与三类阻塞边', () => {
  const now = 1_700_000_000_000
  const tasks: KernelTask[] = [
    {
      id: 't-run', projectId: 'p-active', title: '实现登录接口', status: 'running',
      priority: 3, queueOrder: 1, createdAt: now - 3_600_000, updatedAt: now - 60_000,
      startedAt: now - 2_700_000, reworkCount: 2,
      deliveryBranch: 'kernel/t-run', deliveryCommit: 'abcdef1234567890',
      currentAction: '正在补齐单测与边界校验',
      summary: '核心接口已完成，token=topsecret123 已移除'
    },
    {
      id: 't-verify', projectId: 'p-active', title: '前端表格联调', status: 'verifying',
      priority: 2, queueOrder: 2, createdAt: now - 1_800_000, updatedAt: now - 30_000,
      delivery: { branch: 'kernel/t-verify', commit: '1122334455667788', summary: '验收中' }
    },
    {
      id: 't-q1', projectId: 'p-active', title: '高优返工任务', status: 'rework_queued',
      priority: 5, queueOrder: 2, createdAt: now - 1_000_000, updatedAt: now - 20_000,
      reworkCount: 1, dependsOn: ['t-run']
    },
    {
      id: 't-q2', projectId: 'p-active', title: '普通排队任务', status: 'queued',
      priority: 1, queueOrder: 3, createdAt: now - 900_000, updatedAt: now - 10_000,
      blockedBy: ['t-q1']
    },
    {
      id: 't-done', projectId: 'p-idle', title: '已完成初始化', status: 'done',
      priority: 0, queueOrder: 1, createdAt: now - 7_200_000, updatedAt: now - 3_600_000,
      deliveryBranch: 'kernel/init', deliveryCommit: 'deadbeef001122'
    }
  ]
  const decisions: KernelDecision[] = [
    {
      id: 'dec-1', projectId: 'p-active', taskId: 't-run', kind: 'decide',
      title: '确认登录态续期策略', contextMd: '需要决定是否支持多端互踢，password=hiddenpass',
      question: '登录态续期采用哪种策略？', options: ['滑动续期', '固定过期'],
      recommendedOption: '滑动续期', status: 'open', answerText: null, answeredAt: null,
      createdAt: now - 600_000
    },
    {
      id: 'dec-standalone', projectId: 'p-active', taskId: null, kind: 'decide',
      title: '确认发布窗口', contextMd: '决定今晚还是明天发版',
      question: '今晚发版吗？', options: ['今晚', '明早'],
      recommendedOption: '明早', status: 'open', answerText: null, answeredAt: null,
      createdAt: now - 300_000
    }
  ]
  const ledger: KernelLedger = {
    projects: [
      { id: 'p-active', name: '核心业务', repoPath: '/repos/core', status: 'active', createdAt: now - 9_000_000, updatedAt: now },
      { id: 'p-idle', name: '已完成项目', repoPath: '/repos/done', status: 'active', createdAt: now - 9_000_000, updatedAt: now - 3_600_000 },
      { id: 'p-arch', name: '已归档项目', repoPath: '/repos/arch', status: 'archived', createdAt: now - 9_000_000, updatedAt: now - 8_000_000 }
    ],
    tasks,
    decisions
  }

  const botSources = {
    repos: [{ id: 'r-bot', kind: 'git', path: '/repos/bot-only', displayName: 'Bot 专属项目' }],
    chats: [{ id: 'home', home: true }, { id: 'c-bot', title: 'Bot 专属项目负责人' }],
    worktrees: [{
      id: 'wt-1', workspaceKind: 'git', repoId: 'r-bot', displayName: 'feat/ui',
      agents: [{ agentType: 'antigravity', state: 'working', taskTitle: '优化样式对比度' }]
    }],
    items: [
      { number: 31, title: '确认配色方案', status: 'needs_you', createdAt: now - 400_000, lastEventId: 'e31',
        chat: { id: 'c-bot' }, question: '用深灰还是纯黑？\n- 深灰' },
      { number: 32, title: '补齐响应式布局', status: 'planned', createdAt: now - 200_000, chat: { id: 'c-bot' } },
      { number: 33, title: '清理旧图标', status: 'planned', createdAt: now - 100_000, chat: { id: 'c-bot' } }
    ]
  }

  let seq = 0
  const { snapshot } = aggregate(
    botSources, localState(), now, () => true, '项目', true, DEFAULT_GROUPS, {}, 2, [],
    { kernel: { ledger, numberFor: () => -1 - seq++, complete: true } }
  )

  const canvas = buildCanvasView({ snapshot, ledger, source: botSources, now, botName: '项目' })
  assert.deepEqual(nonJsonPaths(canvas), [])
  assert.equal(canvas.stale, false)
  // Archived project with no active work is excluded; 2 active + 1 idle remain.
  assert.equal(canvas.lanes.length, 3)
  assert.equal(canvas.summary.activeLanes, 2)
  assert.equal(canvas.summary.idleLanes, 1)
  assert.equal(canvas.lanes[0].category, 'active')
  assert.equal(canvas.lanes[2].category, 'idle')
  assert.equal(canvas.lanes[2].projectName, '已完成项目')

  const core = canvas.lanes.find(l => l.projectId === 'p-active')!
  assert.equal(core.hasBlocked, true)
  const runNode = core.nodes.find(n => n.kind === 'task' && n.taskId === 't-run')!
  assert.equal(runNode.stageLabel, '开发中')
  assert.equal(runNode.tone, 'blue')
  assert.equal(runNode.reworkCount, 2)
  assert.equal(runNode.elapsedLabel, '45分钟')
  assert.deepEqual(runNode.delivery, { branch: 'kernel/t-run', commit: 'abcdef1234' })
  assert.equal(runNode.blocked, true)
  assert.deepEqual(runNode.focusTarget, { decisionId: 'dec-1', taskId: 't-run' })
  assert.ok(!runNode.summary.includes('topsecret123'))

  const decNode = core.nodes.find(n => n.decisionId === 'dec-1')!
  assert.equal(decNode.stageLabel, '待决策')
  assert.ok(!decNode.summary.includes('hiddenpass'))

  // Edge assertions: decision->task blocks, explicit dependsOn/blockedBy blocks, standalone decision->firstQueued blocks
  assert.ok(core.edges.some(e => e.kind === 'blocks' && e.from === 'decision:dec-1' && e.to === 'task:t-run'))
  assert.ok(core.edges.some(e => e.kind === 'blocks' && e.from === 'task:t-run' && e.to === 'task:t-q1'))
  assert.ok(core.edges.some(e => e.kind === 'blocks' && e.from === 'task:t-q1' && e.to === 'task:t-q2'))
  assert.ok(core.edges.some(e => e.kind === 'blocks' && e.from === 'decision:dec-standalone' && e.to === 'task:t-q1'))

  // Topological order: decision comes before blocked task; t-run before t-q1 before t-q2.
  const idxOf = (id: string) => core.nodes.findIndex(n => n.id === id)
  assert.ok(idxOf('decision:dec-1') < idxOf('task:t-run'))
  assert.ok(idxOf('task:t-run') < idxOf('task:t-q1'))
  assert.ok(idxOf('task:t-q1') < idxOf('task:t-q2'))

  // Bot lane has decision card, worker node, and planned sequence edge + decision blocking downstream queue.
  const botLane = canvas.lanes.find(l => l.projectName === 'Bot 专属项目')!
  assert.equal(botLane.category, 'active')
  assert.ok(botLane.nodes.some(n => n.kind === 'worker' && n.stageLabel === '开发中'))
  assert.ok(botLane.nodes.some(n => n.kind === 'decision' && n.focusTarget?.itemNumber === 31))
  assert.ok(botLane.edges.some(e => e.kind === 'blocks' && e.from === 'bot-card:项目:31'))
  assert.ok(botLane.edges.some(e => e.kind === 'sequence'))
})

test('四视图 currentView 严格 JSON、非画布视图不含 canvas 载荷且聚焦拍板卡只读不改写队列', () => {
  const now = 1_700_000_000_000
  const ledger: KernelLedger = {
    projects: [{ id: 'p1', name: 'alpha', repoPath: '/repos/alpha', status: 'active', createdAt: now - 5000, updatedAt: now }],
    tasks: [{ id: 't1', projectId: 'p1', title: '任务一', status: 'running', priority: 1, queueOrder: 1, createdAt: now - 4000, updatedAt: now }],
    decisions: [
      { id: 'd1', projectId: 'p1', taskId: null, kind: 'decide', title: '第一问', contextMd: '背景 1', question: '选 1？', options: ['是'], recommendedOption: '是', status: 'open', answerText: null, answeredAt: null, createdAt: now - 3000 },
      { id: 'd2', projectId: 'p1', taskId: 't1', kind: 'decide', title: '第二问', contextMd: '背景 2', question: '选 2？', options: ['好'], recommendedOption: '好', status: 'open', answerText: null, answeredAt: null, createdAt: now - 2000 },
      { id: 'd3', projectId: 'p1', taskId: null, kind: 'decide', title: '第三问', contextMd: '背景 3', question: '选 3？', options: ['行'], recommendedOption: '行', status: 'open', answerText: null, answeredAt: null, createdAt: now - 1000 }
    ]
  }
  let n = 0
  const { snapshot } = aggregate(
    emptySources(), localState(), now, () => false, '项目', true, DEFAULT_GROUPS, {}, 2, [],
    { useBots: false, kernel: { ledger, numberFor: () => -1 - n++, complete: true } }
  )
  const canvas = buildCanvasView({ snapshot, ledger, now })

  const tabs: TabId[] = ['queue', 'projects', 'canvas', 'models']
  for (const tab of tabs) {
    const view = currentView(snapshot, { tab }, canvas)
    assert.deepEqual(nonJsonPaths(view, tab), [])
    assert.equal(view.tab, tab)
    if (tab === 'canvas') {
      assert.ok(view.canvas)
      assert.equal(view.activeQueue.length, 0)
      assert.equal(view.projects.length, 0)
    } else {
      assert.equal(Object.hasOwn(view, 'canvas'), false, `${tab} must not carry canvas payload`)
    }
  }

  // Read-only focus by decisionId and by taskId without mutating snapshot.activeQueue.
  const originalOrder = snapshot.activeQueue.map(c => c.decisionId)
  const byDecision = currentView(snapshot, { tab: 'queue', focusDecisionId: 'd3' }, canvas)
  assert.equal(byDecision.activeQueue[0]?.decisionId, 'd3')
  assert.equal(byDecision.activeQueue[1]?.decisionId, 'd1')
  assert.deepEqual(nonJsonPaths(byDecision, 'focusDecisionId'), [])

  const byTask = currentView(snapshot, { tab: 'queue', focusTaskId: 't1' }, canvas)
  assert.equal(byTask.activeQueue[0]?.decisionId, 'd2')
  assert.deepEqual(snapshot.activeQueue.map(c => c.decisionId), originalOrder)
})

test('同步失败时画布保留上次有效泳道并标记 stale，首次即失败提示异常且保持 hybrid 双 Bot 回退不变', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pq-canvas-sync-'))
  const kernelConfigPath = join(root, 'client.json')
  const token = randomUUID()
  writeFileSync(kernelConfigPath, JSON.stringify({ url: 'http://127.0.0.1:7421', token }), 'utf8')

  let offline = false
  let now = 1_700_000_000_000
  const fetcher: typeof fetch = async (input) => {
    if (offline) throw new Error('connect refused ' + token)
    const path = new URL(String(input)).pathname
    if (path === '/health') return Response.json({ status: 'ok', now: new Date(now).toISOString(), activeTasks: 1, pendingDecisions: 1 })
    if (path === '/api/projects') return Response.json([{ id: 'k1', name: '核内主力', repoPath: '/repos/k1', status: 'active', createdAt: now - 5000, updatedAt: now }])
    if (path === '/api/tasks') return Response.json({ tasks: [{ id: 'kt1', projectId: 'k1', title: '构建画布', status: 'running', priority: 2, queueOrder: 1, createdAt: now - 4000, updatedAt: now }] })
    if (path === '/api/decisions') return Response.json([{ id: 'kd1', projectId: 'k1', taskId: 'kt1', kind: 'decide', title: '确认方案', contextMd: '上下文', question: '继续？', options: ['继续'], recommendedOption: '继续', status: 'open', answerText: null, answeredAt: null, createdAt: now - 2000 }])
    if (path === '/api/events') return Response.json([])
    return Response.json({}, { status: 404 })
  }

  let failBot = false
  const botRun = async (args: string[]) => {
    if (failBot && args[1] === 'item') throw new Error('Bot CLI 暂时中断')
    if (args[0] === 'repo') return { repos: [{ id: 'r1', kind: 'git', path: '/repos/bot-p', displayName: '双 Bot 保留项' }] }
    if (args[0] === 'worktree') return { worktrees: [] }
    if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
    if (args[1] === 'item') return { items: [{ number: 7, title: '双 Bot 保留项待办', status: 'needs_you', createdAt: now - 1000, lastEventId: 'e7', question: '确认？' }] }
    return {}
  }

  // 1. Hybrid mode: healthy -> kernel offline -> canvas preserves kernel lane with stale=true while queue/projects fall back to bots.
  const hybridWorker = await mountWorker(createWorker(
    botRun,
    () => now,
    () => ({ groups: DEFAULT_GROUPS, stages: {}, archived: [] }),
    () => {},
    () => {},
    {
      botMetaLoader: name => ({ name, exists: name === '项目', agent: 'antigravity' }),
      modelConfigLoader: () => ({ config: defaultModelConfig() }),
      kernelFetch: fetcher,
      catalogLoader: async () => ({ agents: [], synced: true, fetchedAt: 0 }),
      botLaunchLoader: async () => null
    }
  ), { host: mockHost({ settings: { kernelConfigPath, dataSourceMode: 'hybrid', stallWatchMode: 'off' } }) })

  try {
    const healthyCanvas = await hybridWorker.request('queue.getState', { tab: 'canvas' })
    assert.deepEqual(nonJsonPaths(healthyCanvas), [])
    assert.equal(healthyCanvas.canvas?.stale, false)
    assert.equal(healthyCanvas.canvas?.lanes.some(l => l.projectId === 'k1'), true)
    assert.equal(healthyCanvas.canvas?.lanes.some(l => l.projectName === '双 Bot 保留项'), true)

    // Go offline on kernel.
    offline = true
    now += 30_000
    await hybridWorker.request('queue.refresh')

    // Hybrid queue/projects MUST still fall back to Bot only.
    const queueAfter = await hybridWorker.request('queue.getState', { tab: 'queue' })
    assert.equal(queueAfter.activeCount, 1)
    assert.equal(queueAfter.activeQueue[0]?.source, 'bot')
    assert.equal(Object.hasOwn(queueAfter, 'canvas'), false)

    const projectsAfter = await hybridWorker.request('queue.getState', { tab: 'projects' })
    assert.equal(projectsAfter.projects.length, 1)
    assert.equal(projectsAfter.projects[0]?.name, '双 Bot 保留项')

    // Canvas preserves last valid swimlanes (including k1) and flags stale + syncError without leaking token.
    const staleCanvas = await hybridWorker.request('queue.getState', { tab: 'canvas' })
    assert.equal(staleCanvas.canvas?.stale, true)
    assert.match(staleCanvas.canvas?.syncError ?? '', /暂时连不上编排内核/)
    assert.equal(staleCanvas.canvas?.lanes.some(l => l.projectId === 'k1'), true)
    assert.ok(!JSON.stringify(staleCanvas).includes(token))

    // Recover kernel, break Bot pull -> canvas still preserves valid lanes with stale=true.
    offline = false
    failBot = true
    now += 30_000
    await hybridWorker.request('queue.refresh')
    const botFailCanvas = await hybridWorker.request('queue.getState', { tab: 'canvas' })
    assert.equal(botFailCanvas.canvas?.stale, true)
    assert.equal(botFailCanvas.canvas?.lanes.length, 2)

    // Full recovery clears stale flag.
    failBot = false
    now += 30_000
    await hybridWorker.request('queue.refresh')
    const recoveredCanvas = await hybridWorker.request('queue.getState', { tab: 'canvas' })
    assert.equal(recoveredCanvas.canvas?.stale, false)
    assert.equal(recoveredCanvas.canvas?.syncError, undefined)
  } finally {
    await hybridWorker.deactivate()
  }

  // 2. First sync failure in kernel-only mode: stale=true, lanes=[], syncError explicit, lastSyncedAt=0.
  offline = true
  const firstFailWorker = await mountWorker(createWorker(
    async () => ({}),
    () => now,
    () => ({ groups: DEFAULT_GROUPS, stages: {}, archived: [] }),
    () => {},
    () => {},
    {
      botMetaLoader: name => ({ name, exists: false, agent: '' }),
      modelConfigLoader: () => ({ config: defaultModelConfig() }),
      kernelFetch: fetcher,
      catalogLoader: async () => ({ agents: [], synced: true, fetchedAt: 0 }),
      botLaunchLoader: async () => null
    }
  ), { host: mockHost({ settings: { kernelConfigPath, dataSourceMode: 'kernel', stallWatchMode: 'off' } }) })

  try {
    const failed = await firstFailWorker.request('queue.getState', { tab: 'canvas' })
    assert.deepEqual(nonJsonPaths(failed), [])
    assert.equal(failed.canvas?.stale, true)
    assert.equal(failed.canvas?.lanes.length, 0)
    assert.equal(failed.canvas?.lastSyncedAt, 0)
    assert.match(failed.canvas?.syncError ?? '', /暂时连不上编排内核/)
    assert.ok(!JSON.stringify(failed).includes(token))

    // Also test helper directly when previous is undefined vs populated.
    const direct = preserveCanvasOnFailure(failed.canvas!, undefined, '授权失效 Bearer secret123456', ['告警 token=abc12345'], now)
    assert.equal(direct.stale, true)
    assert.ok(!direct.syncError?.includes('secret123456'))
    assert.ok(!direct.warnings.join(' ').includes('abc12345'))
  } finally {
    await firstFailWorker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('容错处理畸形可选元数据、依赖成环不死循环，以及 Bot 待办卡片只读聚焦', () => {
  const now = 1_700_000_000_000
  const malformedA = {
    id: 'cyc-a', projectId: 'p1', title: '成环任务 A', status: 'queued',
    priority: 1, queueOrder: 1, createdAt: now - 5000, updatedAt: now - 1000,
    reworkCount: 'bad', delivery: 'invalid', dependsOn: ['cyc-b', 123, null, '']
  } as unknown as KernelTask
  const malformedB = {
    id: 'cyc-b', projectId: 'p1', title: '成环任务 B', status: 'queued',
    priority: 1, queueOrder: 2, createdAt: now - 4000, updatedAt: now - 1000,
    blockedBy: ['cyc-a']
  } as unknown as KernelTask
  const ledger: KernelLedger = {
    projects: [{ id: 'p1', name: '容错项目', repoPath: '/repos/p1', status: 'active', createdAt: now - 9000, updatedAt: now }],
    tasks: [malformedA, malformedB],
    decisions: []
  }
  const botSources = {
    repos: [{ id: 'r1', kind: 'git', path: '/repos/bot-a', displayName: 'BotA' }],
    chats: [{ id: 'home', home: true }],
    worktrees: [],
    items: [
      { number: 11, title: 'BotA 第一条', status: 'needs_you', createdAt: now - 3000, lastEventId: 'e11', question: 'Q1？' },
      { number: 12, title: 'BotA 第二条', status: 'needs_you', createdAt: now - 2000, lastEventId: 'e12', question: 'Q2？' }
    ]
  }
  const { snapshot } = aggregate(
    botSources, localState(), now, () => false, '项目', true, DEFAULT_GROUPS, {}, 2, [],
    { kernel: { ledger, numberFor: () => -1, complete: true } }
  )
  const canvas = buildCanvasView({ snapshot, ledger, source: botSources, now, botName: '项目' })
  assert.deepEqual(nonJsonPaths(canvas), [])
  const lane = canvas.lanes.find(l => l.projectId === 'p1')!
  assert.equal(lane.nodes.length, 2)
  assert.equal(lane.nodes[0].reworkCount, undefined)
  assert.equal(lane.nodes[0].delivery, undefined)
  assert.ok(lane.edges.some(e => e.kind === 'blocks' && e.from === 'task:cyc-b' && e.to === 'task:cyc-a'))
  assert.ok(lane.edges.some(e => e.kind === 'blocks' && e.from === 'task:cyc-a' && e.to === 'task:cyc-b'))

  // Read-only focus for Bot itemNumber + botName.
  const focused = currentView(snapshot, { tab: 'queue', focusItemNumber: 12, focusBotName: '项目' }, canvas)
  assert.equal(focused.activeQueue[0]?.number, 12)
  assert.equal(focused.activeQueue[1]?.number, 11)
  assert.equal(snapshot.activeQueue[0]?.number, 11)
})

test('回归：同 taskId 多决策卡精准聚焦、双 Bot 同号不串摘要、同名异仓不重复挂卡、保留 waiting/cancelled 与脱敏告警', () => {
  const now = 1_700_000_000_000
  const ledger: KernelLedger = {
    projects: [
      { id: 'k-same', name: '同名项目', repoPath: '/repos/kernel-only', status: 'active', createdAt: now - 9000, updatedAt: now }
    ],
    tasks: [
      { id: 't-shared', projectId: 'k-same', title: '共享任务', status: 'running', priority: 1, queueOrder: 1, createdAt: now - 5000, updatedAt: now }
    ],
    decisions: [
      { id: 'd-first', projectId: 'k-same', taskId: 't-shared', kind: 'decide', title: '第一张卡', contextMd: '背景 1', question: '先选 1？', options: ['是'], recommendedOption: '是', status: 'open', answerText: null, answeredAt: null, createdAt: now - 4000 },
      { id: 'd-second', projectId: 'k-same', taskId: 't-shared', kind: 'decide', title: '第二张卡', contextMd: '背景 2', question: '再选 2？', options: ['好'], recommendedOption: '好', status: 'open', answerText: null, answeredAt: null, createdAt: now - 3000 }
    ]
  }
  const botSources = {
    repos: [
      { id: 'r-same', kind: 'git', path: '/repos/bot-only', displayName: '同名项目' },
      { id: 'r-dual', kind: 'git', path: '/repos/dual', displayName: '双号项目' }
    ],
    chats: [
      { id: 'home', home: true },
      { id: 'c-same', title: '同名项目负责人' },
      { id: 'c-dual', title: '双号项目负责人' }
    ],
    worktrees: [],
    items: [
      { number: 1, __botName: '项目', title: '同名项目 Bot 拍板卡', status: 'needs_you', createdAt: now - 2000, lastEventId: 'e1', chat: { id: 'c-same' }, question: 'Bot 问题？' },
      { number: 10, __botName: '项目', title: '双号项目 前台十号', status: 'planned', createdAt: now - 1500, description: '前台专属摘要 alpha', chat: { id: 'c-dual' } },
      { number: 10, __botName: '项目经理', title: '双号项目 后台十号', status: 'planned', createdAt: now - 1400, description: '后台专属摘要 beta', chat: { id: 'c-dual' } },
      { number: 11, __botName: '项目', title: '双号项目 等待中项', status: 'waiting', createdAt: now - 1300, description: '等外部审批', chat: { id: 'c-dual' } },
      { number: 12, __botName: '项目', title: '双号项目 已取消项', status: 'canceled', closedAt: now - 1200, description: '不再需要', chat: { id: 'c-dual' } }
    ]
  }

  let seq = 0
  const { snapshot } = aggregate(
    botSources, localState(), now, () => false, '项目', true, DEFAULT_GROUPS, {}, 2, [],
    { kernel: { ledger, numberFor: () => -1 - seq++, complete: true } }
  )
  snapshot.warnings = ['待办没有读全：Authorization Bearer secret-bot-token-999 token=rawbot123']

  // 1. Same taskId with two decisions: focusing d-second must land on d-second, NOT d-first.
  const focusedSecond = currentView(snapshot, { tab: 'queue', focusDecisionId: 'd-second', focusTaskId: 't-shared' })
  assert.equal(focusedSecond.activeQueue[0]?.decisionId, 'd-second')

  // 2. Canvas view sanitizes both view.warnings and view.canvas.warnings.
  const canvas = buildCanvasView({ snapshot, ledger, source: botSources, now, botName: '项目' })
  const canvasViewResp = currentView(snapshot, { tab: 'canvas' }, canvas)
  assert.ok(!JSON.stringify(canvasViewResp.warnings).includes('secret-bot-token-999'))
  assert.ok(!JSON.stringify(canvasViewResp.warnings).includes('rawbot123'))
  assert.ok(canvasViewResp.warnings.some(w => w.includes('[已脱敏]')))

  // 3. Same-name different-repo kernel lane must NOT duplicate the Bot card.
  const kernelSameLane = canvas.lanes.find(l => l.projectId === 'k-same')!
  const botSameLane = canvas.lanes.find(l => !l.projectId && l.projectName === '同名项目')!
  assert.equal(kernelSameLane.nodes.some(n => n.source === 'bot'), false)
  assert.equal(botSameLane.nodes.filter(n => n.kind === 'decision' && n.itemNumber === 1).length, 1)

  // 4. Dual Bot same item #10 keeps separate nodes and non-mixed summaries; waiting & canceled preserved.
  const dualLane = canvas.lanes.find(l => l.projectName === '双号项目')!
  const front10 = dualLane.nodes.find(n => n.botName === '项目' && n.itemNumber === 10)!
  const mgr10 = dualLane.nodes.find(n => n.botName === '项目经理' && n.itemNumber === 10)!
  assert.ok(front10 && mgr10 && front10.id !== mgr10.id)
  assert.match(front10.summary, /前台专属摘要 alpha/)
  assert.match(mgr10.summary, /后台专属摘要 beta/)

  const waitNode = dualLane.nodes.find(n => n.itemNumber === 11)!
  assert.equal(waitNode.stage, 'paused')
  assert.equal(waitNode.stageLabel, '已暂停')
  assert.equal(waitNode.blocked, true)

  const cancelNode = dualLane.nodes.find(n => n.itemNumber === 12)!
  assert.equal(cancelNode.stage, 'cancelled')
  assert.equal(cancelNode.stageLabel, '已取消')
})

test('回归：hybrid 模式下仅有内核决策且断线归零时，底栏报同步异常而非已清空', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pq-canvas-badge-'))
  const kernelConfigPath = join(root, 'client.json')
  const token = randomUUID()
  writeFileSync(kernelConfigPath, JSON.stringify({ url: 'http://127.0.0.1:7422', token }), 'utf8')

  let offline = false
  let now = 1_700_000_000_000
  const fetcher: typeof fetch = async (input) => {
    if (offline) throw new Error('offline ' + token)
    const path = new URL(String(input)).pathname
    if (path === '/health') return Response.json({ status: 'ok', now: new Date(now).toISOString(), activeTasks: 0, pendingDecisions: 1 })
    if (path === '/api/projects') return Response.json([{ id: 'k1', name: '仅核内项目', repoPath: '/repos/k1', status: 'active', createdAt: now - 5000, updatedAt: now }])
    if (path === '/api/tasks') return Response.json({ tasks: [] })
    if (path === '/api/decisions') return Response.json([{ id: 'kd-only', projectId: 'k1', taskId: null, kind: 'decide', title: '唯一内核卡', contextMd: '说明', question: '继续？', options: ['继续'], recommendedOption: '继续', status: 'open', answerText: null, answeredAt: null, createdAt: now - 1000 }])
    if (path === '/api/events') return Response.json([])
    return Response.json({}, { status: 404 })
  }

  const w = await mountWorker(createWorker(
    async (args) => {
      if (args[0] === 'repo') return { repos: [] }
      if (args[0] === 'worktree') return { worktrees: [] }
      if (args[1] === 'chats') return { chats: [{ id: 'home', home: true }] }
      if (args[1] === 'item') return { items: [] }
      return {}
    },
    () => now,
    () => ({ groups: DEFAULT_GROUPS, stages: {}, archived: [] }),
    () => {},
    () => {},
    {
      botMetaLoader: name => ({ name, exists: name === '项目', agent: 'antigravity' }),
      modelConfigLoader: () => ({ config: defaultModelConfig() }),
      kernelFetch: fetcher,
      catalogLoader: async () => ({ agents: [], synced: true, fetchedAt: 0 }),
      botLaunchLoader: async () => null
    }
  ), { host: mockHost({ settings: { kernelConfigPath, dataSourceMode: 'hybrid', stallWatchMode: 'off' } }) })

  try {
    assert.equal((await w.request('queue.getState')).activeCount, 1)
    offline = true
    now += 15_000
    await w.request('queue.refresh')
    const after = await w.request('queue.getState', { tab: 'canvas' })
    assert.equal(after.activeCount, 0)
    assert.equal(after.canvas?.stale, true)
    assert.equal(after.canvas?.lanes.length, 1)
    assert.deepEqual(w.host.callsOf('statusBar.update').at(-1), {
      id: 'queue-status', icon: 'warning', text: '同步异常', tone: 'warning'
    })
  } finally {
    await w.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})
