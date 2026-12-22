// @ts-ignore Node built-in
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { findModelIssues, parseAgentModels } from './model-catalog'
import {
  aggregate, currentView, emptySources, filterActiveStalls, isDeadQueueCard,
  isDeadStalledDispatch, isHiddenOrTestRepo, isSmokeProbeText, localState, organizeQueueCards, SUNK_AFTER_MS
} from './queue-core'
import { CanvasHistory, canvasState } from './canvas-core'
import { loadModelConfig, saveModelConfig } from './worker'
import {
  buildProjectWorkflows, buildProjectWorkspaces, buildTaskStagePipeline, computeWorkbenchModelAlerts,
  dedupeProjectTasks, dedupeTimelineLines, DEFAULT_VISIBLE_DELIVERIES, defaultStageForTask,
  DELIVERY_WINDOW_MS, filterWorkbenchTasks, flattenWorkbenchTasks, isCanvasNoiseTask,
  selectVisibleDeliveries, splitDeliveryHistory, STALE_SESSION_MS, summarizeTaskHeadline
} from './workbench-core'
import type { CanvasProject, CanvasTask, ModelConfig, QueueCard, StallReport, StalledDispatch } from './protocol'
import type { KernelLedger } from './kernel-client'

test('完全信任 Orca 实时模型目录的 effort 列表（neon/helium/hydrogen 保留 xhigh，carbon 不含）', () => {
  const agy = parseAgentModels('antigravity', 'Antigravity', false, {
    models: [
      { id: 'gemini-helium', label: 'Gemini Helium', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh', label: 'Extra' }] },
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', defaultEffort: 'xhigh', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
      { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
      { id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }
    ]
  })
  assert.deepEqual(agy.models[0].efforts.map(e => e.value), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(agy.models[1].efforts.map(e => e.value), ['low', 'medium', 'high', 'xhigh'])
  assert.equal(agy.models[1].defaultEffort, 'xhigh')
  assert.deepEqual(agy.models[2].efforts.map(e => e.value), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(agy.models[3].efforts.map(e => e.value), ['low', 'medium', 'high'])

  const codex = parseAgentModels('codex', 'Codex', true, {
    models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] }]
  })
  assert.deepEqual(codex.models[0].efforts.map(e => e.value), ['medium', 'high', 'xhigh'])
})

test('model-config.json 读取与保存原样保留合法的 gemini-* + xhigh，仅按实时目录标记不支持强度', () => {
  const cfg: ModelConfig = {
    version: 1,
    roles: {
      backend: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
      frontend: { agent: 'antigravity', model: 'gemini-helium', effort: 'xhigh' },
      planner: { agent: 'antigravity', model: 'gemini-helium', effort: 'xhigh' },
      council: [
        { id: 'chair', role: '主裁与架构', agent: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' },
        { id: 'coder', role: '工程实施派', agent: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh' },
        { id: 'redteam', role: '红队与情报', agent: 'grok', model: 'grok-4.7', effort: 'default' }
      ]
    },
    projectOverrides: {
      demo: { frontend: { agent: 'antigravity', model: 'gemini-helium', effort: 'xhigh' } }
    }
  }
  // Empty catalog does not falsely flag Gemini xhigh.
  assert.deepEqual(findModelIssues(cfg, { agents: [], synced: false, fetchedAt: 0 }), [])

  const liveCatalog = {
    synced: true,
    fetchedAt: 1000,
    agents: [
      parseAgentModels('codex', 'Codex', true, {
        models: [
          { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
          { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] }
        ]
      }),
      parseAgentModels('antigravity', 'Antigravity', false, {
        models: [
          { id: 'gemini-helium', label: 'Gemini Helium', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
          { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
          { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
          { id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }
        ]
      }),
      parseAgentModels('grok', 'Grok', false, {
        models: [{ id: 'grok-4.7', label: 'Grok 4.7', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] }]
      })
    ]
  }
  assert.deepEqual(findModelIssues(cfg, liveCatalog), [])

  const carbonXhigh: ModelConfig = {
    ...cfg,
    projectOverrides: { demo: { frontend: { agent: 'antigravity', model: 'gemini-4-carbon', effort: 'xhigh' } } }
  }
  assert.deepEqual(
    findModelIssues(carbonXhigh, liveCatalog).map(i => [i.slot, i.model, i.reason]),
    [['override:demo:frontend', 'gemini-4-carbon', 'effort']]
  )

  const root = mkdtempSync(join(tmpdir(), 'pq-xhigh-'))
  try {
    const botDir = join(root, 'bot-3')
    mkdirSync(botDir, { recursive: true })
    writeFileSync(join(botDir, 'bot.json'), JSON.stringify({ id: 'b3', name: '项目' }), 'utf8')
    writeFileSync(join(botDir, 'model-config.json'), JSON.stringify(cfg), 'utf8')

    const loaded = loadModelConfig('项目', root)
    assert.equal(loaded.warning, undefined)
    assert.equal(loaded.config.roles.frontend.effort, 'xhigh')
    assert.equal(loaded.config.roles.planner?.effort, 'xhigh')
    assert.equal(loaded.config.roles.council[0].effort, 'xhigh')
    assert.equal(loaded.config.roles.backend.effort, 'xhigh')

    saveModelConfig('项目', cfg, root)
    const onDisk = JSON.parse(readFileSync(join(botDir, 'model-config.json'), 'utf8')) as ModelConfig
    assert.equal(onDisk.roles.frontend.effort, 'xhigh')
    assert.equal(onDisk.roles.planner?.effort, 'xhigh')
    assert.equal(onDisk.roles.council[0].effort, 'xhigh')
    assert.equal(onDisk.roles.council[1].effort, 'xhigh')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('默认屏蔽 hidden、Temp、测试仓与只读冒烟探针，可通过开关恢复', () => {
  assert.equal(isHiddenOrTestRepo({ name: 'alpha (hidden)' }), true)
  assert.equal(isHiddenOrTestRepo({ path: 'C:\\Users\\demo\\AppData\\Local\\Temp\\onboard-live' }), true)
  assert.equal(isHiddenOrTestRepo({ path: '/tmp/Temp/demo' }), true)
  assert.equal(isHiddenOrTestRepo({ name: 'onboard-live' }), true)
  assert.equal(isHiddenOrTestRepo({ name: 'repo' }), true)
  assert.equal(isHiddenOrTestRepo({ name: 'e2e-sandbox' }), true)
  assert.equal(isHiddenOrTestRepo({ id: 'proj-e2e-sandbox', name: 'E2E' }), true)
  assert.equal(isHiddenOrTestRepo({ name: 'project-queue', path: 'C:/projects/project-queue' }), false)
  assert.equal(isSmokeProbeText('Read-only pilot smoke probe'), true)
  assert.equal(isSmokeProbeText('修复登录页报错'), false)

  const repos = [
    { id: 'r1', kind: 'git', path: 'C:/projects/real-app', displayName: 'real-app' },
    { id: 'r2', kind: 'git', path: 'C:/Users/x/AppData/Local/Temp/onboard-live', displayName: 'onboard-live' },
    { id: 'r3', kind: 'git', path: 'C:/projects/hidden-demo', displayName: 'hidden-demo (hidden)' }
  ]
  const { snapshot } = aggregate({ ...emptySources(), repos }, localState(), Date.now(), () => true, '项目')
  const defaultView = currentView(snapshot, { tab: 'projects' })
  assert.deepEqual(defaultView.projects.map(p => p.name), ['real-app'])
  assert.equal(defaultView.hiddenProjectsCount, 2)

  const shownView = currentView(snapshot, { tab: 'projects', includeHidden: true })
  assert.equal(shownView.projects.length, 3)

  const ledger: KernelLedger = {
    projects: [
      { id: 'real-app', name: 'real-app', repoPath: 'C:/projects/real-app', status: 'active', createdAt: 1, updatedAt: 1 },
      { id: 'proj-e2e-sandbox', name: 'e2e-sandbox', repoPath: 'C:/Temp/e2e', status: 'active', createdAt: 1, updatedAt: 1 }
    ],
    tasks: [
      { id: 't1', projectId: 'real-app', title: '正常业务任务', status: 'running', priority: 1, queueOrder: 1, createdAt: 1, updatedAt: 1 },
      { id: 'probe-1', projectId: 'real-app', title: 'Read-only pilot smoke probe', status: 'done', priority: 0, queueOrder: 2, createdAt: 1, updatedAt: 1 }
    ],
    decisions: []
  }
  const hiddenCanvas = canvasState(ledger, new CanvasHistory(), 1000, [])
  assert.deepEqual(hiddenCanvas.projects.map(p => p.id), ['real-app'])
  assert.equal(hiddenCanvas.hiddenProjects, 1)
  assert.equal(hiddenCanvas.hiddenProbes, 1)

  const fullCanvas = canvasState(ledger, new CanvasHistory(), 1000, [], { includeHidden: true, includeProbes: true })
  assert.equal(fullCanvas.projects.length, 2)
  assert.equal(fullCanvas.hiddenProjects, 0)
})

test('自动清退已结案/过期死卡，同项目去重保留最新并沉降超过 3 天的低优待办', () => {
  const mkStall = (patch: Partial<StalledDispatch>): StalledDispatch => ({
    dispatchId: 'd1', runId: 'r1', project: 'alpha', title: '测试', kind: 'exited',
    lastLine: '', recovery: '', kernel: false, action: null, recipient: '', resumes: [], notification: null,
    ...patch
  })
  const report: StallReport = {
    mode: 'dry-run', checkedAt: 100, runs: 3, waiting: [], errors: 0,
    stalled: [
      mkStall({ dispatchId: 'live', title: '真正停工' }),
      mkStall({ dispatchId: 'exp', kind: 'expired', title: '旧任务', expiry: { reason: 'closed-item', bot: 'UT', number: 301, status: 'done' } }),
      mkStall({ dispatchId: 'ut302', title: 'UT #302已结案' }),
      mkStall({ dispatchId: 'canc', expiry: { reason: 'closed-item', bot: 'UT', number: 303, status: 'cancelled' } })
    ]
  }
  assert.equal(isDeadStalledDispatch(report.stalled[0]), false)
  assert.equal(isDeadStalledDispatch(report.stalled[1]), true)
  const activeStalls = filterActiveStalls(report)
  assert.deepEqual(activeStalls?.stalled.map(d => d.dispatchId), ['live'])

  const now = 10 * 86_400_000
  const mkCard = (patch: Partial<QueueCard>): QueueCard => ({
    number: 1, eventId: 'e1', botName: '项目', projectName: 'alpha', chatId: null,
    title: '待拍板', question: '继续吗？', summary: '', replies: [{ label: '继续', detail: '', recommended: true }],
    decisionCount: 1, kind: 'decide', kindLabel: '等你决策', grillWaiting: false, grillNote: '', at: now - 1000,
    ...patch
  })
  assert.equal(isDeadQueueCard(mkCard({ title: '已过期 · UT #301已结案' })), true)
  assert.equal(isDeadQueueCard(mkCard({ title: 'UT #302已结案' })), true)
  assert.equal(isDeadQueueCard(mkCard({ status: 'cancelled' })), true)
  assert.equal(isDeadQueueCard(mkCard({ title: '上线前最后确认' })), false)

  const organized = organizeQueueCards([
    mkCard({ number: 1, eventId: 'e1', projectName: 'alpha', title: '旧问题', at: now - 3600_000 }),
    mkCard({ number: 2, eventId: 'e2', projectName: 'alpha', title: '最新问题', at: now - 60_000 }),
    mkCard({ number: 3, eventId: 'e3', projectName: 'beta', title: '超过3天低优待办', at: now - SUNK_AFTER_MS - 1000 }),
    mkCard({ number: 4, eventId: 'e4', projectName: 'gamma', title: '超过3天紧急确认', kind: 'grill_confirm', at: now - SUNK_AFTER_MS - 1000 }),
    mkCard({ number: 5, eventId: 'e5', projectName: 'delta', title: 'UT #301已结案', at: now }),
    mkCard({ number: 6, eventId: 'e6', projectName: 'onboard-live', title: '测试仓问题', at: now }),
    mkCard({ number: 7, eventId: 'e7', projectName: 'alpha', title: 'Read-only pilot smoke probe', at: now })
  ], now)
  assert.equal(organized.deadCount, 1)
  assert.equal(organized.hiddenCount, 2)
  assert.deepEqual(organized.primary.map(c => c.number), [2, 4])
  assert.deepEqual(organized.sunk.map(c => c.number), [3])
  assert.deepEqual(organized.duplicateByPrimary['bot:项目:2:e2'].map(c => c.number), [1])
})

test('统一工作台核心：环节流水线占比映射、模型告警聚合、筛选与单行摘要', () => {
  const baseTask: CanvasTask = {
    id: 'task-1', projectId: 'alpha', title: '修复模型强度守卫', status: 'running', step: 3,
    label: '验收中', tone: 'running', detail: '正在验收', elapsed: '5m', provider: 'Codex', model: 'gpt-6.2-sol',
    branch: 'feat/x', headCommit: 'abc1234', reworkCount: 1, heartbeat: 1000, events: [], actions: [], predecessors: [],
    stageTimings: [
      { key: 'dispatch', label: '派发', state: 'done', durationMs: 5000, durationText: '5s' },
      { key: 'coding', label: '编码', state: 'done', durationMs: 60000, durationText: '1m' },
      { key: 'verify', label: '验货', state: 'active', durationMs: 12000, durationText: '12s' }
    ]
  }
  const pipe = buildTaskStagePipeline(baseTask, {
    supported: true,
    anomalies: [],
    totals: { steps: 3, reworkCount: 1, durationMs: 90000, toolCalls: 4, commandCalls: 2, inputTokens: 1000, cacheReadTokens: 400, uncachedInputTokens: 600, outputTokens: 200, totalTokens: 1200, cacheHitRate: 0.4 },
    steps: [
      { stage: 'plan', model: 'gemini-4-neon', durationMs: 10000, inputTokens: 150, cacheReadTokens: 50, uncachedInputTokens: 100, outputTokens: 50, totalTokens: 200, source: 'native', status: 'done' },
      { stage: 'coding', model: 'gpt-6.2-sol', durationMs: 50000, inputTokens: 500, cacheReadTokens: 250, uncachedInputTokens: 250, outputTokens: 100, totalTokens: 600, source: 'native', status: 'done' },
      { stage: 'rework', model: 'gpt-6.2-sol', durationMs: 30000, inputTokens: 350, cacheReadTokens: 100, uncachedInputTokens: 250, outputTokens: 50, totalTokens: 400, source: 'native', status: 'failed' }
    ]
  })
  assert.deepEqual(pipe.map(n => n.key), ['plan', 'coding', 'rework', 'verify', 'review'])
  assert.equal(pipe[0].tokenShareText, '16.7%')
  assert.equal(pipe[1].tokenShareText, '50.0%')
  assert.equal(pipe[2].tokenShareText, '33.3%')
  assert.equal(pipe[2].state, 'failed')
  assert.equal(pipe[3].tokenShare, null)
  assert.equal(pipe[3].tokenShareText, '—')
  assert.equal(defaultStageForTask(pipe), 'rework')

  const entries = flattenWorkbenchTasks([
    { id: 'alpha', name: 'alpha', members: [], active: true, running: 1, queued: 0, delivered: 0, decisions: 0, tasks: [baseTask] }
  ])
  assert.equal(filterWorkbenchTasks(entries, { status: 'running', projectId: 'alpha' }).length, 1)
  assert.equal(filterWorkbenchTasks(entries, { status: 'done', projectId: 'alpha' }).length, 0)
  assert.equal(summarizeTaskHeadline(baseTask), '正在验收')

  const alerts = computeWorkbenchModelAlerts(
    entries,
    [{ slot: 'frontend', label: '前端与调研', agent: 'antigravity', model: 'gemini-helium', effort: 'xhigh', reason: 'effort' }],
    ['检测到不支持强度：gemini-4-neon xhigh -> high']
  )
  assert.equal(alerts.length, 2)
  assert.equal(alerts[0].model, 'gemini-helium')
  assert.match(alerts[0].reason, /不支持强度 xhigh/)
})

test('v4 工作流画布：parentTaskId / fanoutDepth / blockedBy 透传与父任务 → 并行子智能体 → 合龙节点聚合', () => {
  const now = new Date(2026, 11, 22, 12, 0).getTime()
  const ledger: KernelLedger = {
    projects: [{ id: 'aigc', name: 'aigc-canvas-studio', repoPath: 'C:/p/aigc', status: 'active', createdAt: 1, updatedAt: 1 }],
    tasks: [
      { id: 'p-1', projectId: 'aigc', title: '云灵 AI v1.0.6 拆单', status: 'done', priority: 1, queueOrder: 1, createdAt: now - 900_000, updatedAt: now - 800_000 },
      { id: 'ch-a', projectId: 'aigc', title: '导入节点自动排布', status: 'running', priority: 1, queueOrder: 2, parentTaskId: 'p-1', fanoutDepth: 1, createdAt: now - 700_000, updatedAt: now - 10_000 },
      { id: 'ch-b', projectId: 'aigc', title: '修复缓存失效竞态', status: 'verifying', priority: 1, queueOrder: 3, parent_task_id: 'p-1', fanout_depth: 1, createdAt: now - 700_000, updatedAt: now - 5_000 },
      { id: 'ch-c', projectId: 'aigc', title: '静默嵌窗更新弹窗', status: 'done', priority: 1, queueOrder: 4, parentTaskId: 'p-1', fanoutDepth: 1, createdAt: now - 700_000, updatedAt: now - 60_000 },
      { id: 'j-1', projectId: 'aigc', title: '合龙验货与打包', status: 'queued', priority: 1, queueOrder: 5, blockedBy: ['ch-a', 'ch-b', 'ch-c'], createdAt: now - 600_000, updatedAt: now - 60_000 }
    ],
    decisions: []
  }
  const state = canvasState(ledger, new CanvasHistory(), now, [])
  const proj = state.projects.find(p => p.id === 'aigc')!
  const childA = proj.tasks.find(t => t.id === 'ch-a')!
  const childB = proj.tasks.find(t => t.id === 'ch-b')!
  const joinT = proj.tasks.find(t => t.id === 'j-1')!
  assert.equal(childA.parentTaskId, 'p-1')
  assert.equal(childA.fanoutDepth, 1)
  assert.equal(childB.parentTaskId, 'p-1')
  assert.equal(childB.fanoutDepth, 1)
  assert.deepEqual(joinT.blockedBy, ['ch-a', 'ch-b', 'ch-c'])

  const allKnown = [...proj.tasks, ...(proj.historyTasks ?? [])]
  const { workflows } = buildProjectWorkflows(proj, proj.tasks.filter(t => t.tone !== 'done'), allKnown, {})
  assert.equal(workflows.length, 1)
  assert.equal(workflows[0].flowType, 'fanout')
  assert.equal(workflows[0].planNode?.taskId, 'p-1')
  assert.equal(workflows[0].children?.length, 3)
  assert.equal(workflows[0].joinNode?.taskId, 'j-1')
  assert.match(workflows[0].joinNode?.badge || '', /1\/3 完成/)

  // Implicit fanout via blockedBy without parentTaskId
  const implicitProj: CanvasProject = {
    id: 'imp', name: 'imp', members: [], active: true, running: 2, queued: 1, delivered: 0, decisions: 0,
    tasks: [
      { id: 's1', projectId: 'imp', title: '子路 1', status: 'running', step: 2, label: '编码中', tone: 'running', detail: '', elapsed: '1m', provider: 'Codex', model: '', branch: '', headCommit: '', heartbeat: now, events: [], actions: [], predecessors: [] },
      { id: 's2', projectId: 'imp', title: '子路 2', status: 'running', step: 2, label: '编码中', tone: 'running', detail: '', elapsed: '1m', provider: 'Antigravity', model: '', branch: '', headCommit: '', heartbeat: now, events: [], actions: [], predecessors: [] },
      { id: 'sj', projectId: 'imp', title: '合龙回归', status: 'queued', step: 1, label: '排队中', tone: 'queued', detail: '', elapsed: '1m', provider: '', model: '', branch: '', headCommit: '', blockedBy: ['s1', 's2'], heartbeat: now, events: [], actions: [], predecessors: ['s1', 's2'] }
    ]
  }
  const imp = buildProjectWorkflows(implicitProj, implicitProj.tasks, implicitProj.tasks, {})
  assert.equal(imp.workflows[0].flowType, 'fanout')
  assert.equal(imp.workflows[0].children?.length, 2)
  assert.equal(imp.workflows[0].joinNode?.taskId, 'sj')
})

test('v4 噪音剥离：彻底过滤 source === ut 与 needs_you / decision 卡片，并去重陈旧同名 session', () => {
  const now = 10 * 86_400_000
  const mkTask = (patch: Partial<CanvasTask>): CanvasTask => ({
    id: 't-' + Math.random().toString(36).slice(2, 7), projectId: 'huiyin', title: '默认任务',
    status: 'running', step: 2, label: '进行中', tone: 'running', detail: '', elapsed: '2m',
    provider: '', model: '', branch: '', headCommit: '', heartbeat: now - 1000, lastActivityAt: now - 1000,
    events: [], actions: [], predecessors: [], ...patch
  })

  assert.equal(isCanvasNoiseTask(mkTask({ source: 'ut', status: 'in_progress', tone: 'running' })), true)
  assert.equal(isCanvasNoiseTask(mkTask({ source: 'project', status: 'needs_you', tone: 'decision' })), true)
  assert.equal(isCanvasNoiseTask(mkTask({ source: 'kernel', status: 'needs_decision', tone: 'paused' })), true)
  assert.equal(isCanvasNoiseTask(mkTask({ source: 'kernel', status: 'running', tone: 'running' })), false)

  const tasks: CanvasTask[] = [
    mkTask({ id: 'ut-1', source: 'ut', title: 'UT 个人待办' }),
    mkTask({ id: 'dec-1', source: 'project', status: 'needs_you', tone: 'decision', title: '待拍板卡片' }),
    mkTask({ id: 'main-hy', source: 'project', status: 'in_progress', tone: 'running', title: 'V20 修订：新增模板水印管理页' }),
    mkTask({ id: 'dup-hy', source: 'session', status: 'running', tone: 'running', title: '[慧印万佳] V20 修订' }),
    mkTask({ id: 'main-hb', source: 'kernel', status: 'running', tone: 'running', title: '维思达旅行：排查北京希尔顿全款预订报错' }),
    mkTask({ id: 'dup-hb', source: 'session', status: 'idle', tone: 'paused', title: '[hotel-booking] 维思达旅行' }),
    mkTask({ id: 'stale-idle', source: 'session', status: 'idle', tone: 'paused', title: '陈旧空闲会话', lastActivityAt: now - STALE_SESSION_MS - 60_000 }),
    mkTask({ id: 'fresh-sess', source: 'session', status: 'running', tone: 'running', title: '独立活跃临时排查' })
  ]
  const deduped = dedupeProjectTasks(tasks, now)
  assert.deepEqual(deduped.map(t => t.id), ['main-hy', 'main-hb', 'fresh-sess'])
})

test('v4 48h 交付脉络过滤、按需展开与项目双栏聚合（不含任何价格字段）', () => {
  const now = 10 * 86_400_000
  const mkDone = (id: string, offsetMs: number): CanvasTask => ({
    id, projectId: 'alpha', title: `里程碑 ${id}`, status: 'done', step: 5, label: '已交付', tone: 'done',
    detail: '已完成', deliveredAtMs: now - offsetMs, lastActivityAt: now - offsetMs,
    elapsed: '5m', provider: 'Codex', model: '', branch: `feat/${id}`, headCommit: 'abc',
    heartbeat: now - offsetMs, events: [], actions: [], predecessors: []
  })
  const history = [
    ...Array.from({ length: 7 }, (_, i) => mkDone(`r${i}`, (i + 1) * 3600_000)),
    ...Array.from({ length: 4 }, (_, i) => mkDone(`old${i}`, DELIVERY_WINDOW_MS + (i + 1) * 3600_000))
  ]
  const { recent, older } = splitDeliveryHistory([], history, now)
  assert.equal(recent.length, 5)
  assert.deepEqual(recent.map(r => r.id), ['r0', 'r1', 'r2', 'r3', 'r4'])
  assert.equal(older.length, 6)
  assert.ok(older.some(o => o.id === 'r5') && older.some(o => o.id === 'old0'))

  const ws = buildProjectWorkspaces([
    {
      id: 'alpha', name: 'alpha', members: [], active: true, running: 1, queued: 0, delivered: 7, decisions: 0,
      tasks: [{
        id: 'run-1', projectId: 'alpha', title: '线上主线', status: 'running', step: 2, label: '编码中', tone: 'running',
        detail: '编码中', elapsed: '10m', provider: 'Codex', model: 'gpt-6.2-sol', branch: '', headCommit: '',
        heartbeat: now - 1000, lastActivityAt: now - 1000, stalled: true, stalledSec: 720, events: [], actions: [], predecessors: []
      }],
      historyTasks: history
    },
    { id: 'quiet-1', name: 'quiet-1', members: [], active: false, running: 0, queued: 0, delivered: 0, decisions: 0, tasks: [] }
  ], {
    now,
    usageAnalytics: {
      supported: true,
      summary: { runs: 10, failures: 0, inputTokens: 1000, cacheReadTokens: 200, uncachedInputTokens: 800, outputTokens: 200, totalTokens: 1200, cacheHitRate: 0.2 },
      byStage: [], byRole: [], byModel: [], topTasks: [], anomalies: [],
      byProject: [{ key: 'alpha', runs: 10, failures: 0, avgDurationMs: 1000, inputTokens: 1000, cacheReadTokens: 200, outputTokens: 200, totalTokens: 1200, cacheHitRate: 0.2 }]
    }
  })
  assert.equal(ws.activeProjects.length, 1)
  assert.equal(ws.quietProjects.length, 1)
  assert.equal(ws.activeProjects[0].status, 'warn')
  assert.equal(ws.globalAlerts.length, 1)
  assert.match(ws.activeProjects[0].tokenText, /1,200 Token/)
  assert.ok(!/\$|USD|元|费用|价格/.test(ws.activeProjects[0].tokenText), 'token chip must never contain cost or price fields')
})

test('v4 零空壳契约：workbench.tsx 不渲染任何「暂无记录」占位块且保留附件微调接线', () => {
  const dir = new URL('.', import.meta.url)
  const wb = readFileSync(join(dir.pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'workbench.tsx'), 'utf8')
  assert.equal(wb.includes('暂无记录'), false, 'workbench.tsx must never render empty placeholder blocks')
  assert.equal(wb.includes('DecisionCardReply'), false, 'needs_you decision cards must be stripped from task-canvas')
  assert.ok(wb.includes('useAttachments()'), 'steer composer must reuse existing attachment hook')
  assert.ok(wb.includes('子智能体并行扇出'), 'fanout lane label must be rendered')
  assert.ok(wb.includes('查看更早历史'), 'older delivery archive toggle must be rendered')
  assert.ok(wb.includes('全盘在跑总览'), 'overview directory entry must be rendered')
})

test('Orca 原生极简滚动条规则同时覆盖 canvas.css 与 panel.html（隐藏箭头按钮、透明轨道）', () => {
  const dir = new URL('.', import.meta.url)
  const base = dir.pathname.replace(/^\/([A-Za-z]:)/, '$1')
  for (const name of ['canvas.css', 'panel.html']) {
    const content = readFileSync(join(base, name), 'utf8')
    assert.match(content, /scrollbar-width:\s*thin;/, `${name} must set scrollbar-width: thin`)
    assert.match(content, /scrollbar-color:\s*rgba\(148,\s*163,\s*184,\s*0\.24\)\s*transparent;/, `${name} must set translucent slate scrollbar-color`)
    assert.match(content, /::-webkit-scrollbar\s*\{[^}]*width:\s*6px;[^}]*height:\s*6px/, `${name} must use 6px scrollbar`)
    assert.match(content, /::-webkit-scrollbar-track\s*\{[^}]*background:\s*transparent/, `${name} must use transparent scrollbar track`)
    assert.match(content, /::-webkit-scrollbar-thumb\s*\{[^}]*background:\s*rgba\(148,\s*163,\s*184,\s*0\.22\)/, `${name} must use subtle rounded thumb`)
    assert.match(content, /::-webkit-scrollbar-thumb:hover\s*\{[^}]*background:\s*rgba\(148,\s*163,\s*184,\s*0\.40\)/, `${name} must brighten thumb on hover`)
    assert.match(content, /::-webkit-scrollbar-button\s*\{[^}]*display:\s*none;[^}]*width:\s*0;[^}]*height:\s*0/, `${name} must hide arrow buttons`)
    assert.match(content, /::-webkit-scrollbar-corner\s*\{[^}]*background:\s*transparent/, `${name} must keep corner transparent`)
  }
})

test('近期交付脉络默认仅展示最近 2 条，支持展开全部近 48h、展开历史与整块收起', () => {
  const now = 10 * 86_400_000
  const mkItem = (id: string, offsetMs: number) => ({
    id,
    timeLabel: '12:00',
    title: `交付 ${id}`,
    summary: '已完成',
    tag: '已交付' as const,
    timestamp: now - offsetMs,
    task: {
      id, projectId: 'alpha', title: `交付 ${id}`, status: 'done', step: 5 as const, label: '已交付', tone: 'done' as const,
      detail: '', elapsed: '1m', provider: 'Codex', model: '', branch: '', headCommit: '',
      heartbeat: now - offsetMs, events: [], actions: [], predecessors: []
    }
  })
  const recent = Array.from({ length: 5 }, (_, i) => mkItem(`r${i}`, i * 60_000))
  const older = Array.from({ length: 3 }, (_, i) => mkItem(`o${i}`, DELIVERY_WINDOW_MS + i * 60_000))

  assert.equal(DEFAULT_VISIBLE_DELIVERIES, 2)
  assert.deepEqual(selectVisibleDeliveries(recent, older).map(x => x.id), ['r0', 'r1'])
  assert.deepEqual(selectVisibleDeliveries(recent, older, { showAllRecent: true }).map(x => x.id), ['r0', 'r1', 'r2', 'r3', 'r4'])
  assert.equal(selectVisibleDeliveries(recent, older, { showOlder: true }).length, 8)
  assert.deepEqual(selectVisibleDeliveries(recent, older, { collapsed: true }), [])
})

test('时间线去重逻辑：保留带时间戳条目并折叠重复的已执行决定 / 任务失败 / 转为失败', () => {
  const input = [
    '11:24 已执行决定',
    '已执行决定',
    '11:25 任务失败',
    '任务失败',
    '转为失败',
    '开始离线验收',
    '11:22 开始离线验收',
    '  11:25   转为失败  '
  ]
  assert.deepEqual(dedupeTimelineLines(input), [
    '11:24 已执行决定',
    '11:25 任务失败',
    '11:22 开始离线验收'
  ])
})

test('无真正运行中任务时不得误标「单线施工中」，已暂停与旧失败应排在真在跑项目之后', () => {
  const now = 10 * 86_400_000
  const mkTask = (patch: Partial<CanvasTask>): CanvasTask => ({
    id: 't-1', projectId: 'p', title: '任务', status: 'running', step: 2, label: '编码中',
    tone: 'running', detail: '', elapsed: '3m', provider: 'Codex', model: 'gpt-6.2-sol',
    branch: '', headCommit: '', heartbeat: now - 1000, lastActivityAt: now - 1000,
    events: [], actions: [], predecessors: [], ...patch
  })

  const ws = buildProjectWorkspaces([
    {
      id: 'only-failed', name: 'only-failed', members: [], active: true, running: 0, queued: 0, delivered: 0, decisions: 0,
      tasks: [mkTask({ id: 'f1', projectId: 'only-failed', status: 'failed', tone: 'failed', label: '失败' })]
    },
    {
      id: 'only-paused', name: 'only-paused', members: [], active: true, running: 0, queued: 0, delivered: 0, decisions: 0,
      tasks: [mkTask({ id: 'p1', projectId: 'only-paused', source: 'kernel', status: 'paused', tone: 'paused', label: '已暂停' })]
    },
    {
      id: 'both-stopped', name: 'both-stopped', members: [], active: true, running: 0, queued: 0, delivered: 0, decisions: 0,
      tasks: [
        mkTask({ id: 'f2', projectId: 'both-stopped', status: 'failed', tone: 'failed', label: '失败' }),
        mkTask({ id: 'p2', projectId: 'both-stopped', source: 'kernel', status: 'paused', tone: 'paused', label: '已暂停' })
      ]
    },
    {
      id: 'old-stopped', name: 'old-stopped', members: [], active: true, running: 0, queued: 0, delivered: 0, decisions: 0,
      tasks: [
        mkTask({ id: 'old-f', source: 'kernel', status: 'failed', tone: 'failed',
          lastActivityAt: now - DELIVERY_WINDOW_MS - 1 }),
        mkTask({ id: 'old-p', source: 'kernel', status: 'paused', tone: 'paused',
          lastActivityAt: undefined, heartbeat: now - DELIVERY_WINDOW_MS - 1 })
      ]
    },
    {
      id: 'truly-running', name: 'truly-running', members: [], active: true, running: 1, queued: 0, delivered: 0, decisions: 0,
      tasks: [mkTask({ id: 'r1', projectId: 'truly-running', source: 'kernel', status: 'running', tone: 'running', label: '编码中' })]
    }
  ], { now })

  assert.equal(ws.activeCount, 1, 'only truly running projects count toward activeCount')
  assert.deepEqual(ws.activeProjects.map(p => p.id), ['truly-running', 'only-failed', 'both-stopped', 'only-paused'])

  const byId = Object.fromEntries(ws.activeProjects.map(p => [p.id, p]))
  assert.equal(byId['truly-running'].status, 'running')
  assert.equal(byId['truly-running'].sub, '单线施工中')
  assert.deepEqual(ws.quietProjects.map(p => [p.id, p.status, p.dotClass]), [['old-stopped', 'quiet', 'dot-idle']])
  assert.equal(byId['only-failed'].status, 'failed')
  assert.equal(byId['only-failed'].pill, '失败')
  assert.equal(byId['only-failed'].sub, '失败')
  assert.notEqual(byId['only-failed'].sub, '单线施工中')
  assert.equal(byId['both-stopped'].status, 'failed')
  assert.equal(byId['both-stopped'].sub, '已暂停 / 失败')
  assert.equal(byId['only-paused'].status, 'paused')
  assert.equal(byId['only-paused'].sub, '已暂停')
  assert.notEqual(byId['only-paused'].sub, '单线施工中')
})
