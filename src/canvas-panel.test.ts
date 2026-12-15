// @ts-ignore Node built-in
import { readFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { fileURLToPath } from 'node:url'
// @ts-ignore Node built-in
import { runInNewContext } from 'node:vm'
import { assert as orcaAssert, test } from 'orca/testing'

type PanelAssert = typeof orcaAssert & { doesNotMatch(value: string, pattern: RegExp): void }
const assert: PanelAssert = orcaAssert as PanelAssert

const htmlPath = join(fileURLToPath(new URL('.', import.meta.url)), 'panel.html')

function createPanelHarness(requestImpl: (name: string, input?: unknown, opts?: unknown) => Promise<unknown>) {
  const html = readFileSync(htmlPath, 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  const listeners = new Map<string, ((event: unknown) => void)[]>()
  const stageMock = { style: { transform: '' }, dataset: { panX: '0', panY: '0' } }
  const viewportMock = { classList: { add() {}, remove() {} } }
  const panel = runInNewContext(script + '\n({ loadView, render, ui });', {
    document: {
      addEventListener(name: string, fn: (event: unknown) => void) {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
      },
      getElementById: (id: string) => {
        if (id === 'app') return root
        if (id === 'canvas-stage') return stageMock
        if (id === 'canvas-viewport') return viewportMock
        return null
      }
    },
    window: {
      orca: {
        on() {},
        plugin: { on() {}, request: requestImpl }
      }
    },
    setInterval() {}
  })

  const emit = (name: string, event: unknown) => {
    for (const fn of listeners.get(name) ?? []) fn(event)
  }
  const clickAct = (dataset: Record<string, string>) => {
    emit('click', {
      target: {
        closest: (selector: string) => selector === '[data-act]' ? { dataset } : null
      }
    })
  }
  return { html, root, panel, emit, clickAct, stageMock }
}

function sampleCanvasState(overrides: Record<string, unknown> = {}) {
  return {
    tab: 'canvas',
    activeCount: 2,
    revision: 3,
    kernelStatus: { mode: 'hybrid', connected: true, url: 'http://127.0.0.1:7420', activeTasks: 1, pendingDecisions: 1 },
    canvas: {
      generatedAt: Date.now(),
      lastSyncedAt: Date.now() - 30_000,
      stale: false,
      warnings: [],
      summary: {
        totalLanes: 3, activeLanes: 2, idleLanes: 1, blockedLanes: 1,
        totalNodes: 5, runningNodes: 1, verifyingNodes: 1, decisionNodes: 1, blockedNodes: 2, queuedNodes: 1, doneNodes: 1
      },
      lanes: [
        {
          id: 'kernel:p-core',
          projectName: '核心研发',
          projectId: 'p-core',
          source: 'kernel',
          category: 'active',
          status: 'needs_you',
          stageNote: 'v2 灰度中',
          repos: ['core'],
          hasBlocked: true,
          decisionCount: 1,
          runningCount: 1,
          queuedCount: 1,
          blockedCount: 2,
          doneCount: 0,
          lastActiveAt: Date.now() - 10_000,
          chatTarget: { source: 'kernel' },
          nodes: [
            {
              id: 'decision:d-9', laneId: 'kernel:p-core', kind: 'decision', source: 'kernel',
              title: '确认灰度放量比例', shortTitle: '确认灰度放量比例', rawStatus: 'open',
              stage: 'decision', stageLabel: '待决策', tone: 'amber',
              actionText: '首日放量 10% 还是 30%？', summary: '风控建议先 10%', blocked: true,
              elapsedLabel: '12分钟', updatedAt: Date.now() - 720_000,
              decisionId: 'd-9', taskId: 't-run',
              focusTarget: { decisionId: 'd-9', taskId: 't-run' },
              chatTarget: { source: 'kernel' }
            },
            {
              id: 'task:t-run', laneId: 'kernel:p-core', kind: 'task', source: 'kernel',
              title: '灰度发布脚本改造', shortTitle: '灰度发布脚本改造', rawStatus: 'running',
              stage: 'running', stageLabel: '开发中', tone: 'blue',
              actionText: '被待决策卡阻塞：确认灰度放量比例', summary: '已通过单元测试', blocked: true,
              priority: 2, queueOrder: 1, reworkCount: 2, elapsedLabel: '35分钟', updatedAt: Date.now() - 20_000,
              delivery: { branch: 'kernel/gray-rollout', commit: 'a1b2c3d4e5' },
              taskId: 't-run',
              focusTarget: { decisionId: 'd-9', taskId: 't-run' },
              chatTarget: { source: 'kernel' }
            },
            {
              id: 'task:t-q1', laneId: 'kernel:p-core', kind: 'task', source: 'kernel',
              title: '补充灰度监控看板', shortTitle: '补充灰度监控看板', rawStatus: 'queued',
              stage: 'queued', stageLabel: '排队中', tone: 'gray',
              actionText: '在队列中等待调度', summary: '', blocked: true,
              priority: 1, queueOrder: 2, updatedAt: Date.now() - 10_000,
              taskId: 't-q1', chatTarget: { source: 'kernel' }
            }
          ],
          edges: [
            { id: 'e1', laneId: 'kernel:p-core', from: 'decision:d-9', to: 'task:t-run', kind: 'blocks', label: '等待拍板' },
            { id: 'e2', laneId: 'kernel:p-core', from: 'task:t-run', to: 'task:t-q1', kind: 'blocks', label: '上游阻塞排队' }
          ]
        },
        {
          id: 'bot:设计系统',
          projectName: '设计系统',
          source: 'bot',
          category: 'active',
          status: 'running',
          repos: ['design-kit'],
          hasBlocked: false,
          decisionCount: 0,
          runningCount: 1,
          queuedCount: 0,
          blockedCount: 0,
          doneCount: 0,
          lastActiveAt: Date.now() - 50_000,
          chatTarget: { chatId: 'c-design', botName: '项目' },
          nodes: [
            {
              id: 'task:t-ver', laneId: 'bot:设计系统', kind: 'task', source: 'bot',
              title: '暗色主题对比度验收', shortTitle: '暗色主题对比度验收', rawStatus: 'verifying',
              stage: 'verifying', stageLabel: '验收审查中', tone: 'violet',
              actionText: '正在自动验收与审查', summary: '', blocked: false,
              updatedAt: Date.now() - 50_000,
              chatTarget: { chatId: 'c-design', botName: '项目' }
            }
          ],
          edges: []
        },
        {
          id: 'kernel:p-idle',
          projectName: '历史归档库',
          projectId: 'p-idle',
          source: 'kernel',
          category: 'idle',
          status: 'idle',
          repos: ['legacy'],
          hasBlocked: false,
          decisionCount: 0,
          runningCount: 0,
          queuedCount: 0,
          blockedCount: 0,
          doneCount: 1,
          lastActiveAt: Date.now() - 86_400_000,
          nodes: [
            {
              id: 'task:t-done', laneId: 'kernel:p-idle', kind: 'task', source: 'kernel',
              title: '旧版本收尾', shortTitle: '旧版本收尾', rawStatus: 'done',
              stage: 'done', stageLabel: '已交付', tone: 'green',
              actionText: '已完成并交付', summary: '', blocked: false,
              updatedAt: Date.now() - 86_400_000
            }
          ],
          edges: []
        }
      ]
    },
    ...overrides
  }
}

test('任务画布默认仅看活跃与阻塞并折叠空闲项目，支持三态筛选、缩放、平移与内联 SVG 连线', async () => {
  const calls: unknown[][] = []
  let current = sampleCanvasState()
  const { html, root, panel, emit, clickAct, stageMock } = createPanelHarness(async (name, input) => {
    calls.push([name, structuredClone(input)])
    return current
  })

  // Ensure panel.html obeys SVG & protocol constraints.
  assert.doesNotMatch(html, /xmlns=/i)
  assert.doesNotMatch(html, /https?:\/\//i)

  panel.ui.selectedTab = 'canvas'
  await panel.loadView()

  // Default view: active lanes visible, idle collapsed behind toggle.
  assert.match(root.innerHTML, /<h1 class="topbar-title">任务画布<\/h1>/)
  assert.match(root.innerHTML, /data-act="switch-view" data-view="projects"/)
  assert.match(root.innerHTML, /仅看活跃与阻塞/)
  assert.match(root.innerHTML, /核心研发/)
  assert.match(root.innerHTML, /设计系统/)
  assert.doesNotMatch(root.innerHTML, /历史归档库/)
  assert.match(root.innerHTML, /data-act="toggle-canvas-idle"[\s\S]*空闲项目[\s\S]*1/)

  // Inline SVG bezier edges & semantic tones.
  assert.match(root.innerHTML, /<svg class="canvas-edges"/)
  assert.match(root.innerHTML, /class="canvas-edge blocks" data-edge-kind="blocks" data-from="decision:d-9" data-to="task:t-run" d="M /)
  assert.match(root.innerHTML, /class="canvas-node tone-amber/)
  assert.match(root.innerHTML, /class="canvas-node tone-blue/)
  assert.match(root.innerHTML, /class="canvas-node tone-violet/)

  // Expand collapsed idle projects.
  clickAct({ act: 'toggle-canvas-idle' })
  assert.match(root.innerHTML, /历史归档库/)
  assert.match(root.innerHTML, /class="canvas-node tone-green/)

  // Switch filter to「仅阻塞与待拍板」.
  clickAct({ act: 'canvas-filter', cfilter: 'blocked' })
  assert.match(root.innerHTML, /核心研发/)
  assert.doesNotMatch(root.innerHTML, /设计系统/)
  assert.doesNotMatch(root.innerHTML, /历史归档库/)

  // Switch filter to「全部项目」.
  clickAct({ act: 'canvas-filter', cfilter: 'all' })
  assert.match(root.innerHTML, /核心研发/)
  assert.match(root.innerHTML, /设计系统/)
  assert.match(root.innerHTML, /历史归档库/)

  // Zoom controls & drag panning.
  clickAct({ act: 'canvas-zoom-in' })
  assert.equal(panel.ui.canvasZoom, 1.15)
  assert.match(root.innerHTML, /115%/)
  clickAct({ act: 'canvas-zoom-out' })
  assert.equal(panel.ui.canvasZoom, 1)

  emit('mousedown', {
    button: 0, clientX: 100, clientY: 100,
    target: { closest: (sel: string) => sel === '#canvas-viewport' ? {} : null }
  })
  emit('mousemove', { clientX: 145, clientY: 120 })
  emit('mouseup', {})
  assert.equal(panel.ui.canvasPanX, 45)
  assert.equal(panel.ui.canvasPanY, 20)
  assert.equal(stageMock.style.transform, 'translate(45px,20px) scale(1)')

  clickAct({ act: 'canvas-zoom-reset' })
  assert.equal(panel.ui.canvasZoom, 1)
  assert.equal(panel.ui.canvasPanX, 0)
  assert.equal(panel.ui.canvasPanY, 0)
})

test('点击画布节点展开详情抽屉，支持只读跳转对应待办拍板卡与打开对话', async () => {
  const calls: unknown[][] = []
  let state: Record<string, unknown> = sampleCanvasState()
  const { root, panel, clickAct } = createPanelHarness(async (name, input) => {
    calls.push([name, structuredClone(input)])
    if (name === 'queue.getState' && (input as Record<string, unknown>)?.tab === 'queue') {
      return {
        tab: 'queue',
        activeCount: 2,
        activeQueue: [{
          source: 'kernel', decisionId: 'd-9', number: -1, title: '确认灰度放量比例',
          question: '首日放量 10% 还是 30%？', summary: '风控建议先 10%',
          projectName: '核心研发', kind: 'decide', at: Date.now(), replies: [{ label: '10%', recommended: true }], decisionCount: 1
        }]
      }
    }
    if (name === 'queue.openChat') return { message: '已打开前台 Bot 对话' }
    return state
  })

  panel.ui.selectedTab = 'canvas'
  await panel.loadView()

  // Click blocked running task node -> opens right detail drawer with full metadata & jump button.
  clickAct({ act: 'select-canvas-node', node: 'task:t-run' })
  assert.match(root.innerHTML, /id="canvas-drawer"/)
  assert.match(root.innerHTML, /灰度发布脚本改造/)
  assert.match(root.innerHTML, /被待决策卡阻塞：确认灰度放量比例/)
  assert.match(root.innerHTML, /35分钟/)
  assert.match(root.innerHTML, /2 次/)
  assert.match(root.innerHTML, /kernel\/gray-rollout/)
  assert.match(root.innerHTML, /a1b2c3d4e5/)
  assert.match(root.innerHTML, /data-act="jump-decision" data-node="task:t-run"/)
  assert.match(root.innerHTML, /data-act="open-chat"[^>]*data-source="kernel"/)

  // Click open-chat from drawer.
  clickAct({ act: 'open-chat', source: 'kernel' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(calls.some(([name, input]) => name === 'queue.openChat' && (input as Record<string, unknown>).source === 'kernel'))

  // Click jump-decision -> calls read-only queue.getState with focusDecisionId & focusTaskId, NO kernel write RPC.
  clickAct({ act: 'jump-decision', node: 'task:t-run' })
  await new Promise(resolve => setTimeout(resolve, 0))
  const jumpCall = calls.find(([name, input]) =>
    name === 'queue.getState' && (input as Record<string, unknown>)?.tab === 'queue'
  )
  assert.ok(jumpCall)
  assert.equal((jumpCall[1] as Record<string, unknown>).focusDecisionId, 'd-9')
  assert.equal((jumpCall[1] as Record<string, unknown>).focusTaskId, 't-run')
  assert.ok(calls.every(([name]) => name !== 'queue.respond' && name !== 'queue.defer'))
  assert.match(root.innerHTML, /首日放量 10% 还是 30%？/)
})

test('画布同步异常保底展示与 XSS 转义防护', async () => {
  const xssPayload = '<img src=x onerror=alert(1)>"\''
  let state = sampleCanvasState({
    canvas: {
      ...sampleCanvasState().canvas,
      stale: true,
      syncError: '内核暂不可达 ' + xssPayload,
      lanes: [
        {
          ...sampleCanvasState().canvas.lanes[0],
          projectName: '项目 ' + xssPayload,
          stageNote: '阶段 ' + xssPayload,
          nodes: [
            {
              ...sampleCanvasState().canvas.lanes[0].nodes[1],
              title: '任务 ' + xssPayload,
              shortTitle: '任务 ' + xssPayload,
              actionText: '动作 ' + xssPayload,
              summary: '摘要 ' + xssPayload,
              delivery: { branch: 'feat/' + xssPayload, commit: '1234<tag>' }
            }
          ],
          edges: []
        }
      ]
    }
  })

  const { root, panel, clickAct } = createPanelHarness(async () => state)
  panel.ui.selectedTab = 'canvas'
  await panel.loadView()

  // Stale banner shown AND lanes preserved, XSS escaped everywhere.
  assert.match(root.innerHTML, /同步异常 · 保留上次视图/)
  assert.match(root.innerHTML, /已保留上次有效任务画布，不会误报清空/)
  assert.doesNotMatch(root.innerHTML, /<img src=x/)
  assert.match(root.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/)

  clickAct({ act: 'select-canvas-node', node: 'task:t-run' })
  assert.doesNotMatch(root.innerHTML, /<img src=x/)
  assert.doesNotMatch(root.innerHTML, /1234<tag>/)
  assert.match(root.innerHTML, /1234&lt;tag&gt;/)

  // First sync failure with 0 lanes -> explicit sync error state, never falsely reports empty/cleared.
  state = sampleCanvasState({
    canvas: {
      generatedAt: Date.now(),
      lastSyncedAt: 0,
      stale: true,
      syncError: '暂时连不上编排内核',
      warnings: ['暂时连不上编排内核'],
      summary: { totalLanes: 0, activeLanes: 0, idleLanes: 0, blockedLanes: 0, totalNodes: 0, runningNodes: 0, verifyingNodes: 0, decisionNodes: 0, blockedNodes: 0, queuedNodes: 0, doneNodes: 0 },
      lanes: []
    }
  })
  await panel.loadView()
  assert.match(root.innerHTML, /同步异常，暂未拉取到任务画布/)
  assert.match(root.innerHTML, /暂时连不上编排内核/)
  assert.doesNotMatch(root.innerHTML, /待处理已全部清空|当前没有活跃或阻塞项目/)
})

test('回归：内核断线导致实时待办归零时不误弹「待处理已全部清空」，画布仅展示脱敏告警', async () => {
  let state: Record<string, unknown> = sampleCanvasState({
    activeCount: 1,
    warnings: ['原始未脱敏告警 token=leak_me_12345'],
    canvas: {
      ...sampleCanvasState().canvas,
      stale: false,
      warnings: ['已脱敏画布告警 token=[已脱敏]']
    }
  })
  const { root, panel } = createPanelHarness(async () => state)
  panel.ui.selectedTab = 'canvas'
  await panel.loadView()
  // Canvas tab renders canvas.warnings (sanitized), never raw s.warnings.
  assert.doesNotMatch(root.innerHTML, /leak_me_12345/)
  assert.match(root.innerHTML, /已脱敏画布告警 token=\[已脱敏\]/)

  // Now simulate kernel disconnect causing activeCount 1 -> 0 while canvas is stale.
  state = sampleCanvasState({
    activeCount: 0,
    kernelStatus: { mode: 'hybrid', connected: false, url: 'http://127.0.0.1:7420', activeTasks: 0, pendingDecisions: 0, error: '暂时连不上编排内核' },
    canvas: {
      ...sampleCanvasState().canvas,
      stale: true,
      syncError: '暂时连不上编排内核',
      warnings: ['暂时连不上编排内核']
    }
  })
  await panel.loadView()
  assert.equal(panel.ui.notice, '')
  assert.doesNotMatch(root.innerHTML, /待处理已全部清空/)
  assert.match(root.innerHTML, /同步异常 · 保留上次视图/)
})
