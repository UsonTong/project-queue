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
  buildTaskStagePipeline, computeWorkbenchModelAlerts, defaultStageForTask,
  filterWorkbenchTasks, flattenWorkbenchTasks, summarizeTaskHeadline
} from './workbench-core'
import type { CanvasTask, ModelConfig, QueueCard, StallReport, StalledDispatch } from './protocol'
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
