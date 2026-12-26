// @ts-ignore Node built-in
import { readFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { fileURLToPath } from 'node:url'
// @ts-ignore Node built-in
import { runInNewContext } from 'node:vm'
import { assert as orcaAssert, test } from 'orca/testing'
import { aggregate, currentView, emptySources, formatKernelDecisionContext, localState } from './queue-core'

// Orca re-exports node:assert/strict but declares only a subset of its methods.
type PanelAssert = typeof orcaAssert & { doesNotMatch(value: string, pattern: RegExp): void }
const assert: PanelAssert = orcaAssert as PanelAssert

const htmlPath = join(fileURLToPath(new URL('.', import.meta.url)), 'panel.html')

test('Bot 技术卡默认不渲染，展开后台显示折叠行，普通卡中文选项发回原文', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const items = [
    { number: 295, status: 'needs_you', title: '测试入口 run.ts 要改吗？' },
    { number: 301, status: 'needs_you', title: '发布时间', question: '继续吗？\n- 等 review 结束\n- 直接发布' }
  ]
  const { snapshot } = aggregate({ ...emptySources(), items }, localState(), 5000, () => true, '项目')
  const state = currentView(snapshot, { tab: 'queue' })
  const root = { innerHTML: '' }
  let click!: (event: Record<string, unknown>) => void
  let answer = ''
  const panel = runInNewContext(script + '\n({ loadView });', {
    document: {
      addEventListener(name: string, fn: typeof click) { if (name === 'click') click = fn },
      getElementById: (id: string) => id === 'app' ? root : null
    },
    window: { orca: { on() {}, plugin: { on() {}, request: async (name: string, input: { responseText: string }) => {
      if (name === 'queue.respond') answer = input.responseText
      return state
    } } } },
    setInterval() {}
  })
  await panel.loadView()
  assert.doesNotMatch(root.innerHTML, /run\.ts|#295/)
  assert.match(root.innerHTML, /后台处理中 1/)
  assert.match(root.innerHTML, /class="opt-lbl">等审查结束</)
  assert.match(root.innerHTML, /查看技术细节[\s\S]*等 review 结束/)
  const press = (dataset: Record<string, string>) => click({
    target: { closest: (s: string) => s === '[data-act]' ? { dataset } : null }
  })
  press({ act: 'toggle-bg-repair' })
  assert.match(root.innerHTML, /<details class="bg-repair-card bg-repair-bot">\s*<summary[^>]*>后台处理中 · 其他 \/ 未归类<\/summary>[\s\S]*run\.ts[\s\S]*data-act="takeover-bg-repair"[\s\S]*<\/details>/)
  press({ act: 'choose', num: '301', opt: '0' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(answer, '等 review 结束')
})

test('内核连接胶囊、来源与决策内容在单卡和总账视图中正确渲染', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  let state: Record<string, unknown> = {
    tab: 'queue', activeCount: 2, kernelStatus: { mode: 'hybrid', connected: true, url: 'http://127.0.0.1:7420', activeTasks: 1, pendingDecisions: 2 },
    activeQueue: [
      { source: 'kernel', decisionId: 'd1', number: -1, title: '发布方案', question: '现在发布吗？', summary: '<背景>\n补充信息',
        projectName: '核内项目', kind: 'decide', at: 0, replies: [{ label: '先试点', recommended: true }], decisionCount: 1 },
      { source: 'bot', projectName: '双 Bot 项目', question: '这条还没有到队头' }
    ]
  }
  const panel = runInNewContext(script + '\n({ loadView, ui, projectKey, findProject });', {
    document: { addEventListener() {}, getElementById: (id: string) => id === 'app' ? root : null },
    window: { orca: { on() {}, plugin: { on() {}, request: () => Promise.resolve(state) } } },
    setInterval() {}
  })
  await panel.loadView()
  assert.match(root.innerHTML, /kernel-pill[^>]*title="[^"]*内核运行 1 · 待决策 2"[^>]*>[\s\S]*内核已连接/)
  assert.match(root.innerHTML, /class="source-label">内核<\/span>/)
  assert.match(root.innerHTML, /现在发布吗？/)
  assert.match(root.innerHTML, /&lt;背景&gt;\s+补充信息/)
  assert.match(root.innerHTML, /data-act="open-chat"[^>]*data-source="kernel"/)
  assert.match(root.innerHTML, /data-act="grill-item"/)
  assert.match(root.innerHTML, /data-act="defer"/)
  assert.doesNotMatch(root.innerHTML, /这条还没有到队头|#-1/)

  const row = { name: '同名项目', status: 'paused', repos: [], runningItems: [], plannedItems: [],
    recentClosed: [], activeWorkers: [] }
  const kernel = { ...row, source: 'kernel', projectId: 'kernel-id' }
  const bot = { ...row, source: 'bot' }
  state = { ...state, tab: 'projects', page: 0, projects: [kernel, bot], stallReport: {
    mode: 'dry-run', checkedAt: 1, errors: 0, stalled: [
      { dispatchId: 'ctx_q', title: '交付检查', project: '项目 ＆ 设计', kind: 'quota', notification: null, resumes: [] },
      { dispatchId: 'ctx_i', title: '重跑测试', project: '项目 A', kind: 'interruption', resumes: [{ state: 'sent' }], notification: null },
      { dispatchId: 'ctx_expired', title: '旧派发', project: '项目 A', kind: 'expired', expiry: { reason: 'closed-item', bot: '项目经理', number: 113, status: 'done' } },
      { dispatchId: 'ctx_newer', title: '有后继的旧派发', project: '项目 A', kind: 'expired', expiry: { reason: 'newer-dispatch', dispatchId: 'ctx_successor' } }
    ]
  } }
  panel.ui.selectedTab = 'projects'
  panel.ui.openRows[panel.projectKey(kernel)] = true
  await panel.loadView()
  assert.equal(panel.findProject(panel.projectKey(kernel)).projectId, 'kernel-id')
  assert.equal(panel.findProject(panel.projectKey(bot)).source, 'bot')
  assert.match(root.innerHTML, /data-act="start-task"[^>]*kernel-id/)
  assert.match(root.innerHTML, /class="source-label">Bot<\/span>/)
  assert.match(root.innerHTML, /停工巡检：运行中（仅识别）/)
  assert.match(root.innerHTML, /已停工 · 额度用完/)
  assert.match(root.innerHTML, /已停工 · 被中断 · 已自动续做 1\/2/)
  assert.doesNotMatch(root.innerHTML, /已过期 · 项目经理 #113已结案/)
  assert.doesNotMatch(root.innerHTML, /已过期 · 同一工作区已有后续派发/)

  state = { ...state, projects: [bot], kernelStatus: { mode: 'hybrid', connected: false, error: '暂时连不上编排内核' } }
  await panel.loadView()
  assert.match(root.innerHTML, /双 Bot 后备/)
  assert.match(root.innerHTML, /title="暂时连不上编排内核"/)
  assert.match(root.innerHTML, /同名项目/)
})

test('总账仅在内核支持时显示急诊入口，占槽后可取消或确认换槽', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  const project = { name: '试点项目', projectId: 'pilot', source: 'kernel', status: 'running',
    repos: [], recentClosed: [], activeWorkers: [],
    runningItems: [{ source: 'kernel', taskId: 'old', status: 'running', lane: 'express', title: '旧急诊' }],
    plannedItems: [{ source: 'kernel', taskId: 'next', status: 'queued', title: '等待发布' }] }
  const kernelStatus = { connected: true, mode: 'kernel', activeTasks: 1, pendingDecisions: 0 }
  let state = { activeCount: 0, tab: 'projects', page: 0, projects: [project], kernelStatus }
  const payloads: unknown[] = []
  let click!: (event: Record<string, unknown>) => void
  const panel = runInNewContext(script + '\n({ loadView, ui, projectKey });', {
    document: {
      addEventListener(name: string, fn: typeof click) { if (name === 'click') click = fn },
      getElementById: (id: string) => id === 'app' ? root : null
    },
    window: { orca: { on() {}, plugin: { on() {}, async request(name: string, input: { lane: string; demoteActiveExpress?: boolean }) {
      if (name !== 'canvas.reprioritizeTask') return state
      payloads.push(structuredClone(input))
      return input.lane === 'express' && !input.demoteActiveExpress
        ? { code: 'express_slot_busy', activeExpressTasks: [{ taskId: 'old', title: '<旧急诊>' }] }
        : { message: '已更新急诊通道' }
    } } } },
    setInterval() {}, setTimeout() {}, clearTimeout() {}
  })
  panel.ui.openRows[panel.projectKey(project)] = true
  await panel.loadView()
  assert.doesNotMatch(root.innerHTML, /急诊置顶|取消急诊|快验/)
  const limits = { expressLimits: { activeGlobal: 1, global: 2 }, verifyLimits: { perProjectFast: 1, perProjectHeavy: 2 } }
  state = { ...state, kernelStatus: { ...kernelStatus, ...limits } }
  await panel.loadView()
  assert.match(root.innerHTML, /⚡ 急诊 1\/2/)
  assert.match(root.innerHTML, /快验 1 · 重验 2/)
  assert.match(root.innerHTML, /取消急诊/)
  const press = async (dataset: Record<string, string>) => {
    click({ target: { closest: (s: string) => s === '[data-act]' ? { dataset } : null } })
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  const promote = { act: 'set-task-lane', task: 'next', lane: 'express' }
  await press(promote)
  assert.match(root.innerHTML, /急诊槽已被占用（&lt;旧急诊&gt;）/)
  await press({ act: 'close-lane-conflict' })
  assert.equal(payloads.length, 1)
  assert.doesNotMatch(root.innerHTML, /急诊槽已被占用/)
  await press(promote)
  await press({ act: 'confirm-task-lane' })
  await press({ act: 'set-task-lane', task: 'old', lane: 'normal' })
  assert.deepEqual(payloads, [{ taskId: 'next', lane: 'express', pinToTop: true },
    { taskId: 'next', lane: 'express', pinToTop: true },
    { taskId: 'next', lane: 'express', pinToTop: true, demoteActiveExpress: true }, { taskId: 'old', lane: 'normal' }])
})

test('面板首屏省略未选中的 tab，IPC 清理嵌套字段并保留可选参数', async () => {
  const html = readFileSync(htmlPath, 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  assert.doesNotMatch(script, /\btab:\s*ui\.selectedTab\s*\|\|\s*undefined\b/)
  assert.equal([...script.matchAll(/window\.orca\.plugin\.request\(/g)].length, 1)
  const calls: unknown[][] = []
  const root = { innerHTML: '' }
  const request = (...args: unknown[]) => {
    calls.push(structuredClone(args))
    return Promise.resolve({ activeCount: 0, tab: 'projects', page: 0, projects: [] })
  }
  const panel = runInNewContext(script + '\n({ loadView, request, ui });', {
    document: { addEventListener() {}, getElementById: (id: string) => id === 'app' ? root : null },
    window: { orca: { on() {}, plugin: { on() {}, request } } },
    setInterval() {}
  })
  panel.ui.selectedTab = 'projects'
  await panel.loadView()
  await panel.request('queue.addTask', { projectName: 'alpha', repoName: undefined, chatId: null, taskText: 'test' })
  await panel.request('queue.openChat', { chatId: 'c-alpha', botName: undefined })
  await panel.request('queue.saveModelConfig', {
    projectOverrides: { alpha: { backend: { model: 'test', effort: undefined }, frontend: undefined } },
    roles: { council: [{ id: 'chair', extra: undefined }] }
  })
  await panel.request('queue.resetModelConfig')
  await panel.request('queue.refresh', undefined, { timeoutMs: 120000 })
  await panel.request('queue.respond', { itemNumber: 221, decisionId: undefined })
  assert.deepEqual(calls, [
    ['queue.getState', { page: 0, query: '', status: 'all' }],
    ['queue.getState', { tab: 'projects', page: 0, query: '', status: 'all' }],
    ['queue.addTask', { projectName: 'alpha', chatId: null, taskText: 'test' }],
    ['queue.openChat', { chatId: 'c-alpha' }],
    ['queue.saveModelConfig', {
      projectOverrides: { alpha: { backend: { model: 'test' } } }, roles: { council: [{ id: 'chair' }] }
    }],
    ['queue.resetModelConfig'],
    ['queue.refresh', undefined, { timeoutMs: 120000 }],
    ['queue.respond', { itemNumber: 221 }, { timeoutMs: 120000 }]
  ])
  assert.match(root.innerHTML, /没有匹配的项目/)
})

test('ADR-19 队列顶栏 Outbox 红条：健康时隐藏，异常时展示摘要、折叠详情与单条/一键重推', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  const calls: [string, unknown][] = []
  let alertState: {
    enabled: boolean
    shouldAlert: boolean
    pendingCount: number
    sendingCount: number
    deadCount: number
    oldestPendingAgeMs: number
    lastError: string | null
    lastErrorCode: string | null
    lastSuccessAt: string | null
    items: Array<{
      id: number
      eventType: string
      status: 'pending' | 'sending' | 'dead'
      attempts: number
      maxAttempts: number
      title: string
      lastError: string | null
      lastErrorCode: string | null
      createdAt: string
    }>
  } = {
    enabled: true, shouldAlert: false, pendingCount: 0, sendingCount: 0, deadCount: 0,
    oldestPendingAgeMs: 0, lastError: null, lastErrorCode: null, lastSuccessAt: null, items: []
  }
  let click!: (event: unknown) => void
  const request = async (name: string, input?: unknown) => {
    calls.push([name, input])
    if (name === 'outbox.replayItem') {
      const id = (input as { id: number }).id
      alertState = {
        ...alertState,
        deadCount: Math.max(0, alertState.deadCount - 1),
        items: alertState.items.filter(item => item.id !== id)
      }
      return { ok: true, replayed: 1, ids: [id], outboxAlert: alertState, message: `已重推通知 #${id}` }
    }
    if (name === 'outbox.replayDead') {
      alertState = { ...alertState, shouldAlert: false, deadCount: 0, oldestPendingAgeMs: 0, items: [] }
      return { ok: true, replayed: 1, ids: [12], outboxAlert: alertState, message: '已重新入队 1 条通知' }
    }
    return {
      tab: 'projects', page: 0, projects: [], activeCount: 0, revision: calls.length,
      warnings: [], outboxAlert: alertState
    }
  }
  const panel = runInNewContext(script + '\n({ loadView });', {
    document: { addEventListener(name: string, handler: typeof click) { if (name === 'click') click = handler },
      getElementById: (id: string) => id === 'app' ? root : null },
    window: { orca: { on() {}, plugin: { on() {}, request } } },
    setInterval() {},
    setTimeout() {},
    clearTimeout() {}
  })
  // Healthy: banner is completely absent
  await panel.loadView()
  assert.doesNotMatch(root.innerHTML, /outbox-alert/)

  // Dead + lag: banner appears with Chinese summary, error reason, details, single & bulk replay
  alertState = {
    enabled: true, shouldAlert: true, pendingCount: 1, sendingCount: 0, deadCount: 2,
    oldestPendingAgeMs: 180_000, lastError: 'ENOENT_BINARY: orca executable missing',
    lastErrorCode: 'ENOENT_BINARY', lastSuccessAt: null,
    items: [
      { id: 11, eventType: 'task.completed', status: 'dead', attempts: 5, maxAttempts: 5, title: '主线任务完工', lastError: 'timeout', lastErrorCode: 'ETIMEDOUT', createdAt: '2026-12-26T00:00:00Z' },
      { id: 12, eventType: 'decision.opened', status: 'dead', attempts: 3, maxAttempts: 5, title: '发布窗口待拍板', lastError: null, lastErrorCode: null, createdAt: '2026-12-26T00:01:00Z' }
    ]
  }
  await panel.loadView()
  assert.match(root.innerHTML, /outbox-alert/)
  assert.match(root.innerHTML, /通知通道异常：2 条死信 · 1 条待发 · 最长滞留 3 分钟/)
  assert.match(root.innerHTML, /ENOENT_BINARY: orca executable missing/)
  assert.match(root.innerHTML, /data-act="outbox-replay-dead"[^>]*>一键重推/)

  // Expand detail list and replay single item
  click({ target: { closest: (selector: string) => selector === '[data-act]'
    ? { dataset: { act: 'toggle-outbox-detail' } } : null } })
  assert.match(root.innerHTML, /完工/)
  assert.match(root.innerHTML, /待拍板/)
  assert.match(root.innerHTML, /主线任务完工/)
  assert.match(root.innerHTML, /重试 5\/5/)

  click({ target: { closest: (selector: string) => selector === '[data-act]'
    ? { dataset: { act: 'outbox-replay-item', outboxId: '11' } } : null } })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(calls.some(([name, input]) => name === 'outbox.replayItem' && (input as { id: number }).id === 11))

  // Bulk replay dead letters and auto-clear banner
  click({ target: { closest: (selector: string) => selector === '[data-act]'
    ? { dataset: { act: 'outbox-replay-dead' } } : null } })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(calls.some(([name]) => name === 'outbox.replayDead'))
  assert.doesNotMatch(root.innerHTML, /outbox-alert/)
})

test('panel.html 拆清「等调度」与「挂起待办」文案，不再误标「排队中」', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  const state = {
    tab: 'projects', page: 0, activeCount: 0,
    projectCounts: { total: 2, needsYou: 0, running: 0, planned: 2, stale: 0, idle: 0, archived: 0 },
    projects: [
      {
        name: 'kernel-proj', source: 'kernel', projectId: 'k1', status: 'paused', repos: [],
        runningItems: [], activeWorkers: [], recentClosed: [],
        plannedItems: [{ number: 1, title: '真实内核等调度任务', source: 'kernel', at: 1000 }]
      },
      {
        name: 'bot-proj', source: 'bot', status: 'paused', repos: [],
        runningItems: [], activeWorkers: [], recentClosed: [],
        plannedItems: [{ number: 2, title: '项目挂起待办事项', source: 'bot', at: 1000 }]
      }
    ]
  }
  const panel = runInNewContext(script + '\n({ loadView, ui, projectKey });', {
    document: { addEventListener() {}, getElementById: (id: string) => id === 'app' ? root : null },
    window: { orca: { on() {}, plugin: { on() {}, request: () => Promise.resolve(state) } } },
    setInterval() {}
  })
  panel.ui.selectedTab = 'projects'
  panel.ui.openRows[panel.projectKey(state.projects[0])] = true
  panel.ui.openRows[panel.projectKey(state.projects[1])] = true
  await panel.loadView()
  assert.match(root.innerHTML, /<span>等调度<\/span><span class="sec-count">1<\/span>/)
  assert.match(root.innerHTML, /<span>待推进 \/ 挂起<\/span><span class="sec-count">1<\/span>/)
  assert.match(root.innerHTML, /class="meta-txt">等调度 1<\/span>/)
  assert.match(root.innerHTML, /class="meta-txt">挂起待办 1<\/span>/)
  assert.match(root.innerHTML, /class="kv-k">等调度<\/div>/)
  assert.match(root.innerHTML, /class="kv-k">挂起待办<\/div>/)
  assert.doesNotMatch(root.innerHTML, /<span>排队中<\/span>/)
})

test('Orca 原生无框极简 HTML 面板无页签、无常驻派活栏且无外链', () => {
  const html = readFileSync(htmlPath, 'utf8')
  assert.ok(html.startsWith('<!doctype html>'))
  assert.match(html, /--orca-background/)
  assert.match(html, /--orca-card/)
  assert.match(html, /--orca-border/)
  assert.match(html, /--orca-foreground/)
  assert.match(html, /html\.dark/)
  assert.match(html, /html\.light/)
  assert.doesNotMatch(html, /data-tab=/)
  assert.doesNotMatch(html, /role="tablist"/)
  assert.doesNotMatch(html, /VIEW_TABS/)
  assert.doesNotMatch(html, /<select\b/i)
  assert.doesNotMatch(html, /<datalist\b/i)
  assert.doesNotMatch(html, /▾/)
  assert.doesNotMatch(html, /quick-box/)
  assert.doesNotMatch(html, /group-box/)
  assert.match(html, /button, summary, input, textarea \{ outline: none \}/)
  assert.match(html, /:focus-visible[\s\S]*?box-shadow:\s*0 0 0 1\.5px var\(--line-strong\)/)
  assert.match(html, /data-act="toggle-filter"/)
  assert.match(html, /data-act="toggle-models"/)
  assert.match(html, /data-act="start-task"/)
  assert.doesNotMatch(html, /queue\.snooze/)
  assert.doesNotMatch(html, /queue\.setViewMode/)
  assert.doesNotMatch(html, /https?:\/\//i)
  assert.doesNotMatch(html, /<script[^>]+src=/i)
  assert.doesNotMatch(html, /<link[^>]+href=/i)
})

test('HTML 面板接入强制队列、卡内 Grill me、多行输入与结项归档', () => {
  const html = readFileSync(htmlPath, 'utf8')
  assert.match(html, /function esc\(/)
  assert.match(html, /res\.activeCount > 0 \? 'queue' : 'projects'/)
  assert.match(html, /\brequest\('queue\.getState'/)
  assert.match(html, /\brequest\('queue\.grillItem'/)
  assert.match(html, /\brequest\('queue\.cancelGrill'/)
  assert.match(html, /\brequest\('queue\.setArchived'/)
  assert.match(html, /\brequest\('queue\.setStage'/)
  assert.match(html, /\brequest\('queue\.addTask'/)
  assert.match(html, /\brequest\('queue\.defer'/)
  assert.match(html, /isNotDone:\s*true/)
  assert.match(html, /拿不准？Grill me 帮我想清楚/)
  assert.match(html, /已结项归档/)
  assert.match(html, /<textarea class="composer-inp"/)
  assert.match(html, /e\.isComposing/)
  assert.match(html, /function submitDraft\(/)
  assert.match(html, /window\.orca\.on\('theme'/)
})

test('右上角齿轮进入模型设置，展示只读 Bot 层、施工与议会设置、项目覆写和防漏回传状态', () => {
  const html = readFileSync(htmlPath, 'utf8')
  assert.doesNotMatch(html, /VIEW_TABS/)
  assert.doesNotMatch(html, /role="tab"/)
  assert.match(html, /data-act="toggle-models"[^>]*aria-pressed="\$\{ui\.tab === 'models'\}"/)
  assert.match(html, /topbar-back[^>]*data-act="toggle-models"[\s\S]*?←[\s\S]*?模型设置/)
  assert.match(html, /topbar-pill[^>]*data-act="switch-view" data-view="queue"[\s\S]*?待处理 \$\{s\.activeCount\}/)
  assert.match(html, /topbar-title">待处理<\/h1>[\s\S]*?data-act="switch-view" data-view="projects"[^>]*>项目总账/)
  assert.match(html, /ui\.tab === 'models' \? renderModelsView\(s\)/)

  const layerRows = html.match(/const visibleLayers =[\s\S]*?const layerRows = visibleLayers\.map\([\s\S]*?\}\)\.join\(''\);/)?.[0] ?? ''
  assert.match(layerRows, /第 \$\{i \+ 1\} 层[\s\S]*layer\.name[\s\S]*唯一前台[\s\S]*隐身后台/)
  assert.match(layerRows, /layerEngine\(s, i, layer\)/)
  assert.match(html, /function layerEngine\([\s\S]*?待创建[\s\S]*?读不到当前模型/)
  assert.match(layerRows, /s\.homeChatId[\s\S]*s\.managerHomeChatId/)
  assert.match(layerRows, /data-act="open-chat"[\s\S]*打开去切换 ↗/)
  assert.doesNotMatch(layerRows, /<input\b|omPill\(/)
  assert.match(html, /对话与编排层（Orca Bot 设置）[\s\S]*?\$\{layerRows\}[\s\S]*?Orca 限制插件无法直接修改 Bot 引擎；请点右侧打开对话后，在底部或 Bot 设置中切换/)

  assert.match(html, /第 3 层施工队与议会[\s\S]*?roleRow\('backend'[\s\S]*?roleRow\('frontend'[\s\S]*?cfg\.roles\.council\.map/)
  assert.match(html, /class="om-pill[\s\S]*?data-act="toggle-om"/)
  assert.match(html, /class="om-popover"[\s\S]*?Search all models and agents\.\.\.[\s\S]*?class="om-rail"[\s\S]*?id="om-model-list"[\s\S]*?renderEffortBar\(spec\)/)
  assert.match(html, /function renderEffortBar[\s\S]*?type="range"[^>]*id="om-effort-range"/)
  assert.doesNotMatch(html, /使用自定义模型|AGENT_CATALOG|EFFORT_LEVELS/)
  assert.match(html, /data-act="save-models"[\s\S]*?data-act="reset-models"/)
  assert.match(html, /\brequest\('queue\.saveModelConfig', next\)/)
  assert.match(html, /\brequest\('queue\.resetModelConfig'\)/)

  assert.match(html, /customDropdown\('project'[\s\S]*?customDropdown\('role'/)
  assert.match(html, /按项目单独覆写[\s\S]*?\$\{overrideRows\}[\s\S]*?\$\{projectPicker\}\$\{rolePicker\}\$\{omPill\('override'[\s\S]*?\$\{addButton\}/)
  assert.match(html, /data-act="remove-model-override"[\s\S]*?data-act="add-model-override"/)
  assert.match(html, /<footer[^>]*class="model-footer[^>]*>防漏回传兜底：[^\n]*watchdogStats\.running[^\n]*watchdogStats\.triggeredCount/)
  assert.match(html, /\.ops-row \.btn \{[\s\S]*?background:\s*var\(--surface\)[\s\S]*?border:\s*1px solid var\(--line\)/)
  assert.match(html, /class="btn xs subtle" data-act="set-archived"[^>]*>归档</)
})

test('顶栏视图状态与原生长宽搜索栏按预期渲染', async () => {
  const html = readFileSync(htmlPath, 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  let state: Record<string, unknown> = { activeCount: 0, tab: 'projects', page: 0, projects: [] }
  const panel = runInNewContext(script + '\n({ loadView, render, ui });', {
    document: { addEventListener() {}, getElementById: (id: string) => id === 'app' ? root : null },
    window: { orca: { on() {}, plugin: { on() {}, request: () => Promise.resolve(state) } } },
    setInterval() {}
  })
  await panel.loadView()
  assert.match(root.innerHTML, /<h1 class="topbar-title">项目总账<\/h1>/)
  assert.doesNotMatch(root.innerHTML, /待处理 \d+/)
  assert.match(root.innerHTML, /data-act="toggle-filter"/)
  assert.match(root.innerHTML, /data-act="toggle-models"/)

  state = { activeCount: 2, tab: 'projects', page: 0, projects: [] }
  panel.ui.selectedTab = 'projects'
  panel.ui.showFilter = true
  await panel.loadView()
  assert.match(root.innerHTML, /topbar-pill[^>]*data-view="queue"[\s\S]*?待处理 2/)
  assert.match(root.innerHTML, /class="filter-drawer"[\s\S]*?id="proj-search"[\s\S]*?class="filter-tabs"/)

  const catalog = {
    synced: true, fetchedAt: 1,
    agents: [
      { id: 'codex', name: 'Codex', isDefault: true, models: [
        { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', isDefault: true, efforts: [
          { value: 'low', label: 'Low', name: 'Low' }, { value: 'medium', label: 'Med', name: 'Medium' },
          { value: 'high', label: 'High', name: 'High' }, { value: 'xhigh', label: 'XHigh', name: 'Extra high' }] },
        { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', isDefault: false, efforts: [
          { value: 'low', label: 'Low', name: 'Low' }, { value: 'high', label: 'High', name: 'High' }] },
        { id: 'gpt-6-sol', label: 'GPT-6-Sol', isDefault: false, legacy: true, efforts: [] }] },
      { id: 'claude', name: 'Claude', isDefault: false, models: [
        { id: 'claude-opus-5-5', label: 'Opus 5.5', isDefault: true, efforts: [{ value: 'high', label: 'High', name: 'High' }] }] },
      { id: 'antigravity', name: 'Antigravity', isDefault: false, models: [
        { id: 'gemini-4-neon', label: 'Gemini 4 Neon', isDefault: true, efforts: [{ value: 'high', label: 'High', name: 'High' }] },
        { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', isDefault: false, efforts: [] }] },
      { id: 'grok', name: 'Grok', isDefault: false, models: [{ id: 'grok-4.6', label: 'Grok 4.6', isDefault: false, efforts: [] }] },
      { id: 'pi', name: 'Pi', isDefault: false, models: [{ id: 'api/deepseek-flash', label: 'deepseek-flash', isDefault: true, efforts: [] }] }
    ]
  }
  state = {
    activeCount: 2,
    tab: 'models',
    modelCatalog: catalog,
    layerEngines: [
      { name: '项目', agent: 'claude', model: 'claude-opus-5-5', modelLabel: 'Opus 5.5', effort: 'high', effortLabel: 'High', state: 'set' },
      { name: '项目经理', agent: 'claude', model: '', modelLabel: '', effort: '', effortLabel: '', state: 'unknown', error: '读不到当前模型：没有权限' }
    ],
    modelIssues: [{ slot: 'council-0', label: '主席', agent: 'antigravity', model: 'gemini-retired', effort: 'high', reason: 'model' }],
    page: 0,
    botName: '项目',
    homeChatId: 'chat-front',
    managerHomeChatId: 'chat-mgr',
    botLayers: [{ name: '项目', exists: true, agent: 'antigravity' }, { name: '项目经理', exists: true, agent: 'claude' }],
    modelConfig: {
      version: 1,
      roles: {
        backend: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
        frontend: { agent: 'antigravity', model: 'gemini-pro-orchestrator', effort: 'default' },
        council: [{ id: 'chair', role: '主席', agent: 'antigravity', model: 'gemini-retired', effort: 'high' }]
      },
      projectOverrides: {}
    },
    watchdogStats: { running: true, triggeredCount: 1 },
    projects: []
  }
  panel.ui.selectedTab = 'models'
  await panel.loadView()
  assert.match(root.innerHTML, /topbar-back[^>]*data-act="toggle-models"[\s\S]*?←[\s\S]*?模型设置/)
  assert.match(root.innerHTML, /icon-btn on" data-act="toggle-models"/)
  assert.match(root.innerHTML, /通知必达通道：由编排内核 Outbox 托管/)
  assert.doesNotMatch(root.innerHTML, /confirm-forward/)
  assert.doesNotMatch(root.innerHTML, /data-act="toggle-filter"/)
  assert.match(root.innerHTML, /data-act="open-chat" data-chat="chat-front" data-bot="项目"[^>]*>打开去切换 ↗/)
  assert.match(root.innerHTML, /data-act="open-chat" data-chat="chat-mgr" data-bot="项目经理"[^>]*>打开去切换 ↗/)
  assert.match(root.innerHTML, /id="om-trigger-backend"[\s\S]*?GPT-6\.2-Sol<\/span>\s*<span class="om-pill-effort">High</)
  assert.doesNotMatch(root.innerHTML.match(/id="om-trigger-frontend"[\s\S]*?<\/button>/)?.[0] ?? '', /om-pill-effort|已失效/)
  assert.match(root.innerHTML, /class="om-pill\s+stale" id="om-trigger-council-0"[^>]*title="Orca 当前目录中已没有 gemini-retired"[\s\S]*?已失效/)
  assert.match(root.innerHTML, /class="model-issues"[\s\S]*?主席：Orca 当前目录中已没有 gemini-retired，请重新选择/)
  assert.match(root.innerHTML, /第 1 层 · 项目[\s\S]*?engine-txt[\s\S]*?Opus 5\.5[\s\S]*?om-pill-effort">High</)
  assert.match(root.innerHTML, /第 2 层 · 项目经理[\s\S]*?engine-txt unknown" title="读不到当前模型：没有权限">读不到当前模型</)
  assert.doesNotMatch(root.innerHTML, /目录未同步/)

  panel.ui.omOpen = 'backend'
  panel.ui.omAgent = 'codex'
  panel.ui.omSearch = ''
  panel.render()
  assert.match(root.innerHTML, /id="om-popover"[\s\S]*?Search all models and agents\.\.\./)
  const rail = [...root.innerHTML.matchAll(/data-act="om-agent" data-agent="([^"]+)"/g)].map(m => m[1])
  assert.deepEqual(rail, ['codex', 'claude', 'antigravity', 'grok', 'pi'])
  assert.match(root.innerHTML, /data-model="gpt-6\.3-astra" aria-pressed="false"[\s\S]*?data-model="gpt-6\.2-sol" aria-pressed="true"/)
  assert.match(root.innerHTML, /id="om-effort-label">High<[\s\S]*?id="om-effort-range"[^>]*max="1"[^>]*value="1"/)
  assert.doesNotMatch(root.innerHTML, /Ultracode|快速/)
  assert.match(root.innerHTML, /data-act="om-more" aria-expanded="false"[\s\S]*?More models \(1\)/)
  assert.doesNotMatch(root.innerHTML, /data-model="gpt-6-sol"/)
  panel.ui.omMore = true
  panel.render()
  assert.match(root.innerHTML, /Fewer models[\s\S]*?data-model="gpt-6-sol"[\s\S]*?om-legacy-tag">Legacy/)
  panel.ui.omMore = false

  panel.ui.omOpen = 'frontend'
  panel.ui.omAgent = 'antigravity'
  panel.render()
  assert.match(root.innerHTML, /id="om-effort-bar"><span class="om-effort-empty">No effort levels/)

  panel.ui.omSearch = 'opus'
  panel.render()
  assert.match(root.innerHTML, /data-agent="claude" data-model="claude-opus-5-5"[\s\S]*?Opus 5\.5[\s\S]*?om-item-sub">Claude/)
  panel.ui.omSearch = 'my-custom-model-v9'
  panel.render()
  assert.match(root.innerHTML, /无匹配模型/)

  state = { ...state, modelCatalog: { ...catalog, synced: false, fetchedAt: Date.now() - 120000, error: '连不上 Orca' } }
  panel.ui.omOpen = null
  panel.ui.omSearch = ''
  await panel.loadView()
  assert.match(root.innerHTML, /catalog-state stale" title="连不上 Orca">目录未同步（缓存于 2分钟前）[\s\S]*?data-act="sync-catalog"/)
  assert.match(root.innerHTML, /id="om-trigger-backend"[\s\S]*?GPT-6\.2-Sol/)

  state = { ...state, modelCatalog: { agents: [], synced: false, fetchedAt: 0, error: '连不上 Orca' }, modelIssues: [] }
  await panel.loadView()
  assert.match(root.innerHTML, /目录未同步[\s\S]*?重新同步/)
  assert.match(root.innerHTML, /id="om-trigger-backend"[\s\S]*?gpt-6\.2-sol/)
  assert.doesNotMatch(root.innerHTML, /已失效/)
  panel.ui.omOpen = 'backend'
  panel.render()
  assert.match(root.innerHTML, /读不到 Orca 的模型目录/)
})

test('收到 queue.focus 事件后无论当前在哪一页都自动切回待处理队列并刷新', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  const listeners = new Map<string, (payload: unknown) => void>()
  const requests: unknown[][] = []
  const panel = runInNewContext(script + '\n({ loadView, ui });', {
    document: { addEventListener() {}, getElementById: (id: string) => id === 'app' ? root : null },
    window: {
      orca: {
        on() {},
        plugin: {
          on(event: string, fn: (payload: unknown) => void) { listeners.set(event, fn) },
          request(name: string, input: unknown) {
            requests.push([name, input])
            return Promise.resolve({
              tab: (input as { tab?: string })?.tab || 'queue',
              activeCount: 1, page: 0, projects: [],
              activeQueue: [{
                source: 'kernel', decisionId: 'd-focus', number: -1, title: '聚焦卡片',
                question: '现在拍板吗？', summary: '背景', projectName: '示例项目',
                kind: 'decide', at: 0, replies: [{ label: '确认', recommended: true }], decisionCount: 1
              }]
            })
          }
        }
      }
    },
    setInterval() {}
  })
  panel.ui.selectedTab = 'projects'
  await panel.loadView()
  assert.equal(panel.ui.tab, 'projects')
  const onFocus = listeners.get('queue.focus')
  assert.ok(onFocus)
  onFocus!({ decisionId: 'd-focus' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(panel.ui.selectedTab, 'queue')
  assert.equal(panel.ui.tab, 'queue')
  assert.match(root.innerHTML, /现在拍板吗？/)
})

test('内核决策卡正面清洗机器参数并翻译英文门禁，原始分支哈希收纳进默认折叠技术细节区', async () => {
  const dirtyContext = [
    '分支 `ak-95e3b13c-2256-4954-a8b9-c3fb6d6b0b32-11`，提交 ba0d18c137c85bc8753a6aa63ba63cc4b38e84cd，已返工 2 轮（上限 2）。',
    '- cross_model_review: Cross-model reviewer rejected the candidate',
    '- Reviewer: antigravity',
    'REVIEW_DECISION=REJECT',
    '请补充边界单测再重新提交。',
    '- source_test_refs: 生产文件存在测试分支引用',
    '- clean_commands: 离线单测失败',
    '- protected_files: 受保护配置变更',
    '- sensitive_paths: 触碰敏感目录',
    '- new_commit: 未产生新提交'
  ].join('\n')

  const cleaned = formatKernelDecisionContext(dirtyContext)
  assert.match(cleaned.summary, /已返工 2 轮（上限 2）/)
  assert.match(cleaned.summary, /跨模型审查未通过/)
  assert.match(cleaned.summary, /请补充边界单测再重新提交/)
  assert.match(cleaned.summary, /防作弊静态检查未通过/)
  assert.match(cleaned.summary, /离线构建或测试未通过/)
  assert.match(cleaned.summary, /受保护测试或配置被改动/)
  assert.match(cleaned.summary, /敏感路径保护未通过/)
  assert.match(cleaned.summary, /未检测到有效新提交/)
  assert.doesNotMatch(cleaned.summary, /ak-95e3b13c|ba0d18c137c85bc8753a6aa63ba63cc4b38e84cd|REVIEW_DECISION|cross_model_review|source_test_refs/)
  assert.equal(cleaned.techDetails?.branch, 'ak-95e3b13c-2256-4954-a8b9-c3fb6d6b0b32-11')
  assert.equal(cleaned.techDetails?.commit, 'ba0d18c137c85bc8753a6aa63ba63cc4b38e84cd')

  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  const panel = runInNewContext(script + '\n({ loadView });', {
    document: { addEventListener() {}, getElementById: (id: string) => id === 'app' ? root : null },
    window: {
      orca: {
        on() {},
        plugin: {
          on() {},
          request: () => Promise.resolve({
            tab: 'queue', activeCount: 1, page: 0, projects: [],
            activeQueue: [{
              source: 'kernel', decisionId: 'd-clean', number: -1, title: '验收复核',
              question: '接下来怎么处理？', summary: dirtyContext,
              projectName: 'aidou-ev-platform', kind: 'decide', at: 0,
              replies: [{ label: '重跑审查', recommended: true }], decisionCount: 1
            }]
          })
        }
      }
    },
    setInterval() {}
  })
  await panel.loadView()
  const descMatch = root.innerHTML.match(/<div class="q-desc kernel-context">([\s\S]*?)<\/div>/)?.[1] ?? ''
  assert.match(descMatch, /已返工 2 轮（上限 2）/)
  assert.match(descMatch, /跨模型审查未通过/)
  assert.doesNotMatch(descMatch, /ak-95e3b13c|ba0d18c137c85bc8753a6aa63ba63cc4b38e84cd|REVIEW_DECISION=REJECT|cross_model_review:/)
  assert.match(root.innerHTML, /<details class="techDetails"><summary>查看技术细节<\/summary>[\s\S]*ak-95e3b13c-2256-4954-a8b9-c3fb6d6b0b32-11[\s\S]*ba0d18c137c85bc8753a6aa63ba63cc4b38e84cd[\s\S]*<\/details>/)
  assert.doesNotMatch(root.innerHTML, /<details class="techDetails" open/)
})

test('待处理队列快捷键改为宿主零冲突的 Alt+Shift+1-9 / G / S，兼容输入框无选区焦点并防误触', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  let keydown!: (event: Record<string, unknown>) => void
  let keydownCapture = false
  let click!: (event: Record<string, unknown>) => void
  const clicked: string[] = []
  const requests: unknown[][] = []
  const panel = runInNewContext(script + '\n({ loadView, ui });', {
    document: {
      addEventListener(name: string, fn: (event: Record<string, unknown>) => void, options?: unknown) {
        if (name === 'keydown') {
          keydown = fn
          keydownCapture = options === true
        }
        if (name === 'click') click = fn
      },
      getElementById: (id: string) => id === 'app' ? root : null,
      querySelector(selector: string) {
        return { disabled: false, click() { clicked.push(selector) } }
      }
    },
    window: {
      orca: {
        on() {},
        plugin: {
          on() {},
          request: (name: string, input?: unknown) => {
            requests.push([name, input])
            return Promise.resolve({
              tab: 'queue', activeCount: 2, page: 0, projects: [],
              activeQueue: [
                {
                  source: 'kernel', decisionId: 'd-key', number: -1, title: '方案确认',
                  question: '选哪一个？', summary: '背景', projectName: '示例项目',
                  kind: 'decide', at: 0, grillWaiting: false,
                  replies: [{ label: '方案 A', recommended: true }, { label: '方案 B', recommended: false }],
                  decisionCount: 1
                },
                { source: 'bot', number: 2, projectName: '下一个项目', question: '下一题' }
              ]
            })
          }
        }
      }
    },
    setInterval() {}
  })
  await panel.loadView()

  // 捕获阶段注册，且底栏提示文案与实际按键 100% 一致
  assert.equal(keydownCapture, true)
  assert.match(root.innerHTML, /<span class="kbd">Alt\+Shift\+1-9<\/span>选/)
  assert.match(root.innerHTML, /<span class="kbd">Alt\+Shift\+G<\/span>盘一盘/)
  assert.match(root.innerHTML, /<span class="kbd">Alt\+Shift\+S<\/span>跳过/)

  const fire = (init: Record<string, unknown>) => {
    let prevented = false
    keydown({
      key: '', code: '', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
      repeat: false, isComposing: false,
      target: { tagName: 'BODY' },
      preventDefault() { prevented = true },
      ...init
    })
    return prevented
  }

  // 裸单键、被宿主拦截的 Alt+1/Ctrl+1、冲突键 Ctrl+Shift+G/S、编辑键 Ctrl+C/V/A/Z 均不得触发队列操作
  for (const ev of [
    { key: '1', code: 'Digit1' },
    { key: 'g', code: 'KeyG' },
    { key: 'G', code: 'KeyG' },
    { key: 's', code: 'KeyS' },
    { key: 'S', code: 'KeyS' },
    { key: '1', code: 'Digit1', altKey: true },
    { key: 'g', code: 'KeyG', altKey: true },
    { key: 's', code: 'KeyS', altKey: true },
    { key: '1', code: 'Digit1', ctrlKey: true },
    { key: 's', code: 'KeyS', ctrlKey: true },
    { key: 'g', code: 'KeyG', ctrlKey: true },
    { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true },
    { key: 'G', code: 'KeyG', ctrlKey: true, shiftKey: true },
    { key: 'S', code: 'KeyS', ctrlKey: true, shiftKey: true },
    { key: '1', code: 'Digit1', altKey: true, ctrlKey: true },
    { key: 'c', code: 'KeyC', ctrlKey: true, target: { tagName: 'TEXTAREA', selectionStart: 0, selectionEnd: 2 } },
    { key: 'v', code: 'KeyV', ctrlKey: true, target: { tagName: 'TEXTAREA', selectionStart: 0, selectionEnd: 0 } },
    { key: 'a', code: 'KeyA', ctrlKey: true, target: { tagName: 'TEXTAREA', selectionStart: 0, selectionEnd: 0 } },
    { key: 'z', code: 'KeyZ', ctrlKey: true, target: { tagName: 'TEXTAREA', selectionStart: 0, selectionEnd: 0 } },
    // 输入法组合态、长按连发、以及输入框已选文字时均不误触
    { key: '!', code: 'Digit1', altKey: true, shiftKey: true, isComposing: true },
    { key: '!', code: 'Digit1', altKey: true, shiftKey: true, repeat: true },
    { key: '!', code: 'Digit1', altKey: true, shiftKey: true, target: { tagName: 'TEXTAREA', selectionStart: 1, selectionEnd: 4 } }
  ]) {
    assert.equal(fire(ev), false)
  }
  assert.deepEqual(clicked, [])

  // Alt+Shift+1（Windows Shift 符号 '!' + Digit1）、Alt+Shift+2（Numpad2）、Alt+Shift+G、Alt+Shift+S 均正确触发
  assert.equal(fire({ key: '!', code: 'Digit1', altKey: true, shiftKey: true }), true)
  assert.equal(fire({ key: 'ArrowDown', code: 'Numpad2', altKey: true, shiftKey: true }), true)
  assert.equal(fire({ key: 'G', code: 'KeyG', altKey: true, shiftKey: true }), true)
  assert.equal(fire({ key: 'S', code: 'KeyS', altKey: true, shiftKey: true }), true)
  // 焦点停留在输入框里但未选文字时，Alt+Shift 组合键同样稳定生效
  const idleTextarea = { tagName: 'TEXTAREA', selectionStart: 3, selectionEnd: 3 }
  assert.equal(fire({ key: '!', code: 'Digit1', altKey: true, shiftKey: true, target: idleTextarea }), true)
  assert.equal(fire({ key: 'G', code: 'KeyG', altKey: true, shiftKey: true, target: idleTextarea }), true)
  assert.equal(fire({ key: 'S', code: 'KeyS', altKey: true, shiftKey: true, target: idleTextarea }), true)
  assert.deepEqual(clicked, [
    '[data-act="choose"][data-num="-1"][data-opt="0"]',
    '[data-act="choose"][data-num="-1"][data-opt="1"]',
    '[data-act="grill-item"][data-num="-1"]',
    '[data-act="defer"][data-num="-1"]',
    '[data-act="choose"][data-num="-1"][data-opt="0"]',
    '[data-act="grill-item"][data-num="-1"]',
    '[data-act="defer"][data-num="-1"]'
  ])

  // 核对鼠标点击选项（包括点击序号徽章本身）也能正常提交对应选项
  click({
    target: {
      closest: (selector: string) => selector === '[data-act]'
        ? { dataset: { act: 'choose', num: '-1', opt: '0' } }
        : null
    }
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(requests.some(([name, input]) => name === 'queue.respond' && (input as { responseText?: string })?.responseText === '方案 A'))
})

test('v0.10.0 拍板卡展示预挂下轮返工指引，支持一键带入提交返工与清除且不干扰快捷键', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  let click!: (event: Record<string, unknown>) => void
  const requests: unknown[][] = []
  const panel = runInNewContext(script + '\n({ loadView, ui });', {
    document: {
      addEventListener(name: string, fn: (event: Record<string, unknown>) => void) {
        if (name === 'click') click = fn
      },
      getElementById: (id: string) => id === 'app' ? root : null
    },
    window: {
      orca: {
        on() {},
        plugin: {
          on() {},
          request: (name: string, input?: unknown) => {
            requests.push([name, input])
            return Promise.resolve({
              tab: 'queue', activeCount: 1, page: 0, projects: [],
              activeQueue: [{
                source: 'kernel', decisionId: 'd-rework', taskId: 'task-verifying-1', number: -1,
                title: '验收未通过', question: '重跑审查还是再派返工？', summary: '测试失败',
                projectName: 'aigc-canvas-studio', kind: 'decide', at: 0, grillWaiting: false,
                reworkGuide: { text: '只修空状态文案，不要改动接口结构', updatedAt: 100 },
                replies: [{ label: '再派一轮返工', recommended: true }, { label: '结案为失败', recommended: false }],
                decisionCount: 1
              }]
            })
          }
        }
      }
    },
    setInterval() {}
  })
  await panel.loadView()
  assert.match(root.innerHTML, /你在验货期间预挂的下轮返工指引/)
  assert.match(root.innerHTML, /只修空状态文案，不要改动接口结构/)
  assert.match(root.innerHTML, /data-act="fill-rework-guide"/)
  assert.match(root.innerHTML, /data-act="submit-rework-guide"/)
  assert.match(root.innerHTML, /data-act="clear-rework-guide"/)

  // 一键带入提交返工
  click({
    target: {
      closest: (selector: string) => selector === '[data-act]'
        ? { dataset: { act: 'submit-rework-guide', num: '-1' } }
        : null
    }
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(requests.some(([name, input]) =>
    name === 'queue.respond' &&
    String((input as { responseText?: string })?.responseText).includes('再派一轮返工：只修空状态文案，不要改动接口结构')
  ))

  // 清除指引
  click({
    target: {
      closest: (selector: string) => selector === '[data-act]'
        ? { dataset: { act: 'clear-rework-guide', task: 'task-verifying-1' } }
        : null
    }
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(requests.some(([name, input]) =>
    name === 'queue.clearReworkGuide' && (input as { taskId?: string })?.taskId === 'task-verifying-1'
  ))
})

test('v1.0.1 顶部次要状态条展示后台排障中入口、展开排障列表与手动接管，且真实脏样本主正文零外泄', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  let click!: (event: Record<string, unknown>) => void
  const requests: unknown[][] = []
  const dirtyAidou = [
    '分支 `UsonTong/ak-95e3b13c`，返工次数保持 1。',
    "- clean_commands: Acceptance command could not complete (ENOENT: no such file or directory, realpath 'C:\\Users\\SC990785\\AppData\\Local\\Temp\\agent-kernel-verify-4R71Yk\\tree\\android')",
    'Command `gradlew.bat testBuyerDebugUnitTest --rerun-tasks --no-daemon` exited without a code'
  ].join('\n')
  const dirtyHalo = [
    '分支 `UsonTong/ak-halo-9012`，提交 `a7fef90..164216b`，已返工 0 轮（上限 2）。',
    '- cross_model_review: Cross-model reviewer rejected the candidate.',
    '命中 AGENTS.md 红线：严禁真机自动接单。'
  ].join('\n')

  let state: Record<string, unknown> = {
    tab: 'queue', activeCount: 1, backgroundRepairCount: 1, page: 0, projects: [],
    stallReport: { mode: 'active', checkedAt: 1000, runs: 1, waiting: [], stalled: [], errors: 0 },
    activeQueue: [{
      source: 'kernel', decisionId: 'd-halo', number: -1,
      title: '跨模型审查未通过：哈啰真机接单开关',
      question: '是否退回返工补齐人工确认开关？',
      summary: dirtyHalo,
      projectName: 'halo-sfc', kind: 'decide', at: 0, grillWaiting: false,
      replies: [{ label: '退回返工', recommended: true }, { label: '结案为失败', recommended: false }],
      decisionCount: 1
    }],
    backgroundRepair: [{
      source: 'kernel', decisionId: 'd-aidou-env', taskId: 'task-a1', number: -2,
      title: '验收环境失败：A1 手机端 H5/PWA 改造',
      question: '修复验收环境后重跑同一提交的验收与审查，或结案为失败?',
      summary: dirtyAidou,
      projectName: 'aidou-ev-platform', kind: 'decide', at: 0, grillWaiting: false,
      envFaultKind: 'verification_environment_failed', envFaultLabel: '验收环境失败',
      reworkCount: 1, backgroundRepairDispatchedAt: Date.now() - 30000,
      replies: [{ label: '重跑审查', recommended: true }], decisionCount: 1
    }]
  }

  const panel = runInNewContext(script + '\n({ loadView, ui });', {
    document: {
      addEventListener(name: string, fn: (event: Record<string, unknown>) => void) { if (name === 'click') click = fn },
      getElementById: (id: string) => id === 'app' ? root : null
    },
    window: {
      orca: {
        on() {},
        plugin: {
          on() {},
          request: (name: string, input?: unknown) => {
            requests.push([name, input])
            if (name === 'queue.takeoverRepair') return Promise.resolve({ revision: 2, activeCount: 2 })
            return Promise.resolve(state)
          }
        }
      }
    },
    setInterval() {}
  })

  await panel.loadView()
  // Secondary status bar shows subtle "后台排障中 1", drawer collapsed by default
  assert.match(root.innerHTML, /停工巡检：运行中[\s\S]*data-act="toggle-bg-repair"[^>]*aria-expanded="false"[\s\S]*后台排障中 1/)
  assert.doesNotMatch(root.innerHTML, /class="bg-repair-drawer"/)
  // Main card body (halo sample) has zero truncated branch / commit range / backticks
  const desc = root.innerHTML.match(/<div class="q-desc kernel-context">([\s\S]*?)<\/div>/)?.[1] ?? ''
  assert.match(desc, /跨模型审查未通过/)
  assert.match(desc, /严禁真机自动接单/)
  assert.match(desc, /已返工 0 轮（上限 2）/)
  assert.doesNotMatch(desc, /UsonTong\/|a7fef90|164216b|cross_model_review|`/)
  assert.match(root.innerHTML, /<details class="techDetails"><summary>查看技术细节<\/summary>[\s\S]*UsonTong\/ak-halo-9012[\s\S]*a7fef90\.\.164216b/)

  // Click to expand background repair drawer
  click({ target: { closest: (s: string) => s === '[data-act]' ? { dataset: { act: 'toggle-bg-repair' } } : null } })
  assert.match(root.innerHTML, /class="bg-repair-drawer"/)
  assert.match(root.innerHTML, /aidou-ev-platform/)
  assert.match(root.innerHTML, /已交后台自动排障（第 1\/2 轮/)
  const bgSum = root.innerHTML.match(/<div class="bg-repair-card-sum">([\s\S]*?)<\/div>/)?.[1] ?? ''
  assert.match(bgSum, /离线验收环境缺少 android 目录，导致构建脚本无法启动/)
  assert.doesNotMatch(bgSum, /UsonTong\/|C:\\|ENOENT|gradlew\.bat|`/)
  assert.match(root.innerHTML, /data-act="takeover-bg-repair" data-decision="d-aidou-env"/)

  // Click takeover calls queue.takeoverRepair
  click({ target: { closest: (s: string) => s === '[data-act]' ? { dataset: { act: 'takeover-bg-repair', decision: 'd-aidou-env' } } : null } })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(requests.some(([name, input]) =>
    name === 'queue.takeoverRepair' && (input as { decisionId?: string })?.decisionId === 'd-aidou-env'
  ))

  // When backgroundRepairCount === 0, the pill is hidden
  state = { ...state, backgroundRepairCount: 0, backgroundRepair: [] }
  await panel.loadView()
  assert.doesNotMatch(root.innerHTML, /后台排障中/)
})

test('v1.0.2 真实漏网样本 worker_escalation 前端渲染：粗体标题纯中文、正文无留空无 dispatch ctx_、原文收进技术细节', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  const rawQuestion = 'Worker structworker_700e61c6-eaff-4884-995f-fb80af0bad9e has made no progress on task "T1: AI 对话「闲聊/咨询秒回快路径」（2~4 秒直回，创作任务无缝切完整工具链） [59413254-6c29-4e96-a2d9-ced97a40..." (task_64b74b0567dc) for 10 min. It may be waiting on a slow reply, stuck on a tool, or the machine may be busy. It is still running; nothing was stopped.'
  const rawContext = '任务 59413254-6c29-4e96-a2d9-ced97a401e79 的 worker（antigravity，dispatch ctx_74d9e791365a）请求处理。\n\nWorker has made no progress'

  const state = {
    tab: 'queue', activeCount: 1, backgroundRepairCount: 0, page: 0, projects: [],
    activeQueue: [{
      source: 'kernel',
      decisionId: 'ask-msg_stop_6f631759f81ae6d8e845b79e',
      taskId: '59413254-6c29-4e96-a2d9-ced97a401e79',
      number: -1,
      title: '[aigc-canvas-studio] worker 提问：T1: AI 对话「闲聊/咨询秒回快路径」（2~4 秒直回，创作任务无缝切完整工具链）',
      question: rawQuestion,
      summary: rawContext,
      projectName: 'aigc-canvas-studio',
      kind: 'decide',
      backgroundRepairEscalated: true,
      at: 0,
      grillWaiting: false,
      replies: [{ label: '重试拉起', recommended: true }],
      decisionCount: 1
    }]
  }

  const panel = runInNewContext(script + '\n({ loadView, ui });', {
    document: { addEventListener() {}, getElementById: (id: string) => id === 'app' ? root : null },
    window: { orca: { on() {}, plugin: { on() {}, request: () => Promise.resolve(state) } } },
    setInterval() {}
  })

  await panel.loadView()
  const headline = root.innerHTML.match(/<div class="q-headline">([\s\S]*?)<\/div>/)?.[1] ?? ''
  const desc = root.innerHTML.match(/<div class="q-desc kernel-context">([\s\S]*?)<\/div>/)?.[1] ?? ''
  const details = root.innerHTML.match(/<details class="techDetails">([\s\S]*?)<\/details>/)?.[1] ?? ''

  // Bold headline is pure Chinese
  assert.equal(headline, '后台执行超过 10 分钟暂无新输出，正在核查是否卡住')
  assert.doesNotMatch(headline, /structworker_|task_|has made no progress/i)

  // Main body has no "任务 的 worker" and no "dispatch ctx_"
  assert.match(desc, /后台执行端长时间暂无新输出，正在核查是否卡住/)
  assert.doesNotMatch(desc, /任务\s*的\s*worker|dispatch\s*ctx_|ctx_74d9e791365a/i)

  // Technical details preserves full original English question + dispatch ctx_74d9e791365a + agent + taskId
  assert.match(details, /ctx_74d9e791365a/)
  assert.match(details, /antigravity/)
  assert.match(details, /59413254-6c29-4e96-a2d9-ced97a401e79/)
  assert.match(details, /structworker_700e61c6-eaff-4884-995f-fb80af0bad9e/)
  assert.match(details, /has made no progress/)
  assert.match(details, /task_64b74b0567dc/)
})

test('v1.0.2 增补：三段式前因后果卡渲染（前因+卡点+按钮后果+并排默认折叠来龙去脉与技术细节，无节点时隐藏时间线）', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  let state: Record<string, unknown> = {
    tab: 'queue', activeCount: 2, backgroundRepairCount: 1, page: 0, projects: [],
    stallReport: { mode: 'active', checkedAt: 1000, runs: 1, waiting: [], stalled: [], errors: 0 },
    activeQueue: [{
      source: 'kernel',
      decisionId: 'd-v102-ui',
      taskId: 'task-v102-ui',
      number: -1,
      title: '[halo-sfc] 跨模型审查未通过：真机顺风车自动接单安全开关改造',
      question: '审查指出缺少二次人工确认开关，下一步如何处理？',
      summary: '跨模型审查未通过：命中红线，必须保留人工确认开关。\n已返工 1 轮（上限 2）。',
      contextSummary: {
        goal: '真机顺风车自动接单安全开关改造',
        blocker: '跨模型审查未通过：命中红线，必须保留人工确认开关。\n已返工 1 轮（上限 2）。',
        timeline: [
          { timeLabel: '10:05', text: '创建任务并入队' },
          { timeLabel: '10:12', text: '派发编码任务' },
          { timeLabel: '10:28', text: '跨模型审查未通过' },
          { timeLabel: '10:29', text: '触发待处理：审查指出缺少二次人工确认开关' }
        ]
      },
      techDetails: {
        branch: 'UsonTong/ak-halo-9012',
        commit: 'a7fef90..164216b',
        raw: 'raw context'
      },
      projectName: 'halo-sfc',
      kind: 'decide',
      at: 0,
      grillWaiting: false,
      replies: [
        { label: '再派一轮返工', detail: '', recommended: true },
        { label: '重跑审查', detail: '', recommended: false },
        { label: '结案为失败', detail: '', recommended: false }
      ],
      decisionCount: 1
    }, { source: 'bot', projectName: '下一项', question: '下一题' }],
    backgroundRepair: [{
      source: 'kernel', decisionId: 'd-bg-1', number: -2, projectName: 'aigc-canvas-studio',
      title: '后台排障项', question: '后台执行超过 10 分钟暂无新输出，正在核查是否卡住',
      summary: '后台执行端长时间暂无新输出，正在核查是否卡住。',
      envFaultLabel: '后台执行停滞', reworkCount: 0, replies: [], decisionCount: 1
    }]
  }

  const panel = runInNewContext(script + '\n({ loadView, ui });', {
    document: { addEventListener() {}, getElementById: (id: string) => id === 'app' ? root : null },
    window: { orca: { on() {}, plugin: { on() {}, request: () => Promise.resolve(state) } } },
    setInterval() {}
  })

  await panel.loadView()
  // Single clean 背景说明 box (no stiff double 前因 / 卡点 tags)
  assert.match(root.innerHTML, /<div class="ctx-card">[\s\S]*<span class="ctx-tag">背景说明<\/span>[\s\S]*真机顺风车自动接单安全开关改造[\s\S]*跨模型审查未通过/)
  assert.doesNotMatch(root.innerHTML, /<span class="ctx-tag blocker">卡点<\/span>/)
  assert.doesNotMatch(root.innerHTML, /<span class="ctx-tag">前因<\/span>/)
  // Automatic option consequences rendered under each button
  assert.match(root.innerHTML, /<span class="opt-det">保留现有代码继续改，修完自动重验，不推倒重来<\/span>/)
  assert.match(root.innerHTML, /<span class="opt-det">不改代码，只重新跑一遍验收与审查<\/span>/)
  assert.match(root.innerHTML, /<span class="opt-det">终止这个任务，不合并也不影响线上<\/span>/)
  // Side-by-side collapsed secondary disclosures
  assert.match(root.innerHTML, /<div class="q-disclosures">[\s\S]*<details class="techDetails timelineDetails"><summary>展开来龙去脉 \(4 步\)<\/summary>[\s\S]*10:05[\s\S]*创建任务并入队[\s\S]*<details class="techDetails"><summary>查看技术细节<\/summary>/)
  assert.doesNotMatch(root.innerHTML, /<details class="techDetails timelineDetails" open/)
  // Shortcuts and background repair status pill preserved
  assert.match(root.innerHTML, /Alt\+Shift\+1-9/)
  assert.match(root.innerHTML, /后台排障中 1/)

  // Inline SVG paperclip icon replaces emoji everywhere
  assert.match(root.innerHTML, /class="att-btn"[^>]*>[\s\S]*<svg[^>]*>[\s\S]*<path d="m21\.44 11\.05/)
  assert.doesNotMatch(root.innerHTML, /📎/)

  // When timeline has < 2 entries (empty or single creation record), hide timeline toggle
  state = {
    ...state,
    activeQueue: [{
      source: 'bot', number: 52, title: '简单确认项', projectName: '示例项目',
      question: '要直接发布吗？', summary: '测试已全绿', kind: 'decide', at: 0, grillWaiting: false,
      contextSummary: { goal: '简单确认项', blocker: '测试已全绿', timeline: [{ timeLabel: '10:00', text: '创建待办' }] },
      replies: [{ label: '批准', detail: '', recommended: true }], decisionCount: 1
    }]
  }
  await panel.loadView()
  assert.doesNotMatch(root.innerHTML, /展开来龙去脉/)
  assert.match(root.innerHTML, /<span class="opt-det">按推荐方案继续往下执行<\/span>/)

  // Long 背景说明 shows 展开全文 button and expands in place on click
  let onClick!: (event: Record<string, unknown>) => void
  const longRoot = { innerHTML: '' }
  const longPanel = runInNewContext(script + '\n({ loadView, ui });', {
    document: {
      addEventListener(name: string, fn: typeof onClick) { if (name === 'click') onClick = fn },
      getElementById: (id: string) => id === 'app' ? longRoot : null
    },
    window: { orca: { on() {}, plugin: { on() {}, request: () => Promise.resolve({
      tab: 'queue', activeCount: 1, projects: [],
      activeQueue: [{
        source: 'bot', number: 88, title: '长背景测试', projectName: '示例项目',
        question: '确认新版方案？', summary: '这是一段超过八十个字的详细背景说明用于测试默认两行折叠以及点击展开全文后能够完整展示关键结尾信息不被生硬截断这是最后一句关键结论。',
        kind: 'decide', at: 0, grillWaiting: false, replies: [{ label: '批准', detail: '', recommended: true }], decisionCount: 1
      }]
    }) } } },
    setInterval() {}
  })
  await longPanel.loadView()
  assert.match(longRoot.innerHTML, /data-act="toggle-bg-expand"[^>]*>展开全文</)
  assert.doesNotMatch(longRoot.innerHTML, /ctx-bg-wrap expanded/)
  const keyMatch = longRoot.innerHTML.match(/data-act="toggle-bg-expand" data-key="([^"]+)"/)
  assert.ok(keyMatch)
  const decodedKey = keyMatch[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  onClick({ target: { closest: (s: string) => s === '[data-act]' ? { dataset: { act: 'toggle-bg-expand', key: decodedKey } } : null } })
  assert.match(longRoot.innerHTML, /ctx-bg-wrap expanded/)
  assert.match(longRoot.innerHTML, /这是最后一句关键结论。/)
  assert.match(longRoot.innerHTML, /data-act="toggle-bg-expand"[^>]*>收起</)
})

test('删除 bot:项目经理后模型设置页按单 Bot 展示、隐藏废弃第 2 层且离线胶囊无双 Bot 误导', async () => {
  const html = readFileSync(htmlPath, 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  let state: Record<string, unknown> = {
    activeCount: 0,
    tab: 'models',
    page: 0,
    botName: '项目',
    managerBotName: '',
    managerBotExists: false,
    homeChatId: 'chat-front',
    managerHomeChatId: null,
    botLayers: [{ name: '项目', exists: true, agent: 'antigravity' }],
    layerEngines: [
      { name: '项目', agent: 'antigravity', model: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon', effort: 'high', effortLabel: 'High', state: 'set' }
    ],
    modelConfig: {
      version: 1,
      roles: {
        backend: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
        frontend: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
        council: [{ id: 'chair', role: '主席', agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }]
      },
      projectOverrides: {}
    },
    kernelStatus: { mode: 'hybrid', connected: false, error: '暂时连不上编排内核' },
    watchdogStats: { running: true, triggeredCount: 0 },
    warnings: [],
    projects: []
  }
  const panel = runInNewContext(script + '\n({ loadView, ui });', {
    document: { addEventListener() {}, getElementById: (id: string) => id === 'app' ? root : null },
    window: { orca: { on() {}, plugin: { on() {}, request: () => Promise.resolve(state) } } },
    setInterval() {}
  })
  panel.ui.selectedTab = 'models'
  await panel.loadView()
  assert.match(root.innerHTML, /项目 <span class="model-sub">（唯一前台）<\/span>/)
  assert.match(root.innerHTML, /Gemini 4 Neon/)
  assert.match(root.innerHTML, /data-act="open-chat" data-chat="chat-front" data-bot="项目"/)
  assert.match(root.innerHTML, />Bot 后备</)
  assert.doesNotMatch(root.innerHTML, /项目经理|第 2 层|隐身后台|待创建|双 Bot 后备|banner err|banner warn/)

  // Even if a legacy snapshot includes a non-existent 2nd layer, panel hides it gracefully.
  state = {
    ...state,
    botLayers: [
      { name: '项目', exists: true, agent: 'antigravity' },
      { name: '项目经理', exists: false, agent: '' }
    ]
  }
  await panel.loadView()
  assert.match(root.innerHTML, /项目 <span class="model-sub">（唯一前台）<\/span>/)
  assert.doesNotMatch(root.innerHTML, /项目经理|第 2 层|隐身后台|待创建/)
})

test('UT-351 模型设置页 projectOverrides 键名改为 projectId 并兼容旧展示名规范化，save 前拦截不支持的 effort', async () => {
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  let click!: (event: Record<string, unknown>) => void
  const savedConfigs: Record<string, unknown>[] = []
  const state = {
    tab: 'models',
    activeCount: 0,
    revision: 1,
    botName: '项目',
    botLayers: [{ name: '项目', exists: true, agent: 'antigravity' }],
    watchdogStats: { running: true, triggeredCount: 0 },
    projects: [
      {
        name: '小灵 ERP（erp-ai-assistant）',
        projectId: 'erp-ai-assistant',
        source: 'kernel',
        repos: [{ name: 'erp-ai-assistant', hasAgentsMd: true }]
      }
    ],
    modelCatalog: {
      synced: true,
      fetchedAt: Date.now(),
      agents: [
        {
          id: 'antigravity',
          name: 'Antigravity',
          isDefault: true,
          models: [
            {
              id: 'gemini-4-neon',
              label: 'Gemini 4 Neon',
              isDefault: true,
              defaultEffort: 'high',
              efforts: [
                { value: 'low', label: 'Low', name: 'Low' },
                { value: 'medium', label: 'Med', name: 'Medium' },
                { value: 'high', label: 'High', name: 'High' }
              ]
            }
          ]
        }
      ]
    },
    modelConfig: {
      version: 1,
      roles: {
        backend: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
        frontend: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
        planner: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
        council: [
          { id: 'chair', role: '主裁', agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
          { id: 'coder', role: '工程', agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
          { id: 'redteam', role: '红队', agent: 'grok', model: 'grok-4.7', effort: 'default' }
        ]
      },
      projectOverrides: {
        '小灵 ERP（erp-ai-assistant）': {
          backend: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }
        }
      }
    }
  }
  const panel = runInNewContext(script + '\n({ loadView, ui });', {
    document: {
      addEventListener(name: string, fn: (event: Record<string, unknown>) => void) { if (name === 'click') click = fn },
      getElementById: (id: string) => id === 'app' ? root : null,
      querySelectorAll: () => []
    },
    window: {
      orca: {
        on() {},
        plugin: {
          on() {},
          request: async (name: string, input?: Record<string, unknown>) => {
            if (name === 'queue.saveModelConfig') {
              savedConfigs.push(structuredClone(input!))
              state.modelConfig = structuredClone(input) as typeof state.modelConfig
              return { revision: ++state.revision, activeCount: 0 }
            }
            return structuredClone(state)
          }
        }
      }
    },
    setInterval() {}
  })
  const press = (dataset: Record<string, string>) => click({
    target: { closest: (s: string) => s === '[data-act]' ? { dataset } : null }
  })
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))

  panel.ui.selectedTab = 'models'
  await panel.loadView()
  // Legacy display-name override is rendered with friendly label + normalization hint
  assert.match(root.innerHTML, /旧键名 · 保存后将规范化为 erp-ai-assistant/)
  // Dropdown uses exact projectId as value while showing Chinese name
  press({ act: 'toggle-dd', dd: 'project' })
  assert.match(root.innerHTML, /data-value="erp-ai-assistant"[^>]*>\s*<span>小灵 ERP（erp-ai-assistant）<\/span>/)

  // Saving normalizes legacy display-name key to canonical projectId
  press({ act: 'save-models' })
  await flush()
  assert.equal(savedConfigs.length, 1)
  assert.deepEqual(Object.keys((savedConfigs[0] as { projectOverrides: Record<string, unknown> }).projectOverrides), ['erp-ai-assistant'])

  // Setting unsupported effort (xhigh) intercepts save with prominent warning and suggestion to change to high
  state.modelConfig.roles.backend.effort = 'xhigh'
  await panel.loadView()
  press({ act: 'save-models' })
  await flush()
  assert.equal(savedConfigs.length, 1)
  assert.match(root.innerHTML, /role="alertdialog"/)
  assert.match(root.innerHTML, /worker-start/)
  assert.match(root.innerHTML, /建议改为 <code>high<\/code>/)

  // Cancel leaves config unsaved
  press({ act: 'cancel-effort-confirm' })
  await flush()
  assert.equal(savedConfigs.length, 1)
  assert.doesNotMatch(root.innerHTML, /role="alertdialog"/)

  // One-click fix changes xhigh -> high and saves
  press({ act: 'save-models' })
  await flush()
  press({ act: 'confirm-effort-fix' })
  await flush()
  assert.equal(savedConfigs.length, 2)
  assert.equal((savedConfigs[1] as { roles: { backend: { effort: string } } }).roles.backend.effort, 'high')

  // Force save allows explicit confirmation of unsupported effort when live catalog omits it.
  state.modelConfig.roles.backend.effort = 'xhigh'
  await panel.loadView()
  press({ act: 'save-models' })
  await flush()
  assert.doesNotMatch(root.innerHTML, /gemini-\* 最高支持 high/)
  press({ act: 'confirm-effort-save' })
  await flush()
  assert.equal(savedConfigs.length, 3)
  assert.equal((savedConfigs[2] as { roles: { backend: { effort: string } } }).roles.backend.effort, 'xhigh')

  // When live catalog declares xhigh for a Gemini model, it saves directly without warning or dialog.
  state.modelCatalog.agents[0].models[0].efforts.push({ value: 'xhigh', label: 'XHigh', name: 'Extra high' })
  state.modelConfig.roles.backend.effort = 'xhigh'
  await panel.loadView()
  press({ act: 'save-models' })
  await flush()
  assert.doesNotMatch(root.innerHTML, /role="alertdialog"/)
  assert.equal(savedConfigs.length, 4)
  assert.equal((savedConfigs[3] as { roles: { backend: { effort: string } } }).roles.backend.effort, 'xhigh')
})
