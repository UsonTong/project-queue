// @ts-ignore Node built-in
import { readFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { fileURLToPath } from 'node:url'
// @ts-ignore Node built-in
import { runInNewContext } from 'node:vm'
import { assert, test } from 'orca/testing'

const htmlPath = join(fileURLToPath(new URL('.', import.meta.url)), 'panel.html')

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
  state = { ...state, tab: 'projects', page: 0, projects: [kernel, bot] }
  panel.ui.selectedTab = 'projects'
  panel.ui.openRows[panel.projectKey(kernel)] = true
  await panel.loadView()
  assert.equal(panel.findProject(panel.projectKey(kernel)).projectId, 'kernel-id')
  assert.equal(panel.findProject(panel.projectKey(bot)).source, 'bot')
  assert.match(root.innerHTML, /data-act="start-task"[^>]*kernel-id/)
  assert.match(root.innerHTML, /class="source-label">Bot<\/span>/)

  state = { ...state, projects: [bot], kernelStatus: { mode: 'hybrid', connected: false, error: '暂时连不上编排内核' } }
  await panel.loadView()
  assert.match(root.innerHTML, /双 Bot 后备/)
  assert.match(root.innerHTML, /title="暂时连不上编排内核"/)
  assert.match(root.innerHTML, /同名项目/)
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
  assert.deepEqual(calls, [
    ['queue.getState', { page: 0, query: '', status: 'all' }],
    ['queue.getState', { tab: 'projects', page: 0, query: '', status: 'all' }],
    ['queue.addTask', { projectName: 'alpha', chatId: null, taskText: 'test' }],
    ['queue.openChat', { chatId: 'c-alpha' }],
    ['queue.saveModelConfig', {
      projectOverrides: { alpha: { backend: { model: 'test' } } }, roles: { council: [{ id: 'chair' }] }
    }],
    ['queue.resetModelConfig'],
    ['queue.refresh', undefined, { timeoutMs: 120000 }]
  ])
  assert.match(root.innerHTML, /没有匹配的项目/)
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

  const layerRows = html.match(/const layerRows = s\.botLayers\.map\([\s\S]*?\}\)\.join\(''\);/)?.[0] ?? ''
  assert.match(layerRows, /第 \$\{i \+ 1\} 层[\s\S]*layer\.name[\s\S]*唯一前台[\s\S]*隐身后台/)
  assert.match(layerRows, /layer\.exists \? layer\.agent[\s\S]*待创建/)
  assert.match(layerRows, /s\.homeChatId[\s\S]*s\.managerHomeChatId/)
  assert.match(layerRows, /data-act="open-chat"[\s\S]*打开去切换 ↗/)
  assert.doesNotMatch(layerRows, /<input\b|omPill\(/)
  assert.match(html, /对话与编排层（Orca Bot 设置）[\s\S]*?\$\{layerRows\}[\s\S]*?Orca 限制插件无法直接修改 Bot 引擎；请点右侧打开对话后，在底部或 Bot 设置中切换/)

  assert.match(html, /第 3 层施工队与议会[\s\S]*?roleRow\('backend'[\s\S]*?roleRow\('frontend'[\s\S]*?cfg\.roles\.council\.map/)
  assert.match(html, /class="om-pill[\s\S]*?data-act="toggle-om"/)
  assert.match(html, /class="om-popover"[\s\S]*?Search all models and agents\.\.\.[\s\S]*?class="om-rail"[\s\S]*?id="om-model-list"[\s\S]*?type="range"[^>]*id="om-effort-range"/)
  assert.match(html, /使用自定义模型：/)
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

  state = {
    activeCount: 2,
    tab: 'models',
    page: 0,
    botName: '项目',
    homeChatId: 'chat-front',
    managerHomeChatId: 'chat-mgr',
    botLayers: [{ name: '项目', exists: true, agent: 'antigravity' }, { name: '项目经理', exists: true, agent: 'claude' }],
    modelConfig: {
      version: 1,
      roles: {
        backend: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
        frontend: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'default' },
        council: [{ id: 'chair', role: '主席', agent: 'antigravity', model: 'gemini-4-neon', effort: 'default' }]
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
  assert.doesNotMatch(root.innerHTML, /data-act="toggle-filter"/)
  assert.match(root.innerHTML, /data-act="open-chat" data-chat="chat-front" data-bot="项目"[^>]*>打开去切换 ↗/)
  assert.match(root.innerHTML, /data-act="open-chat" data-chat="chat-mgr" data-bot="项目经理"[^>]*>打开去切换 ↗/)
  assert.match(root.innerHTML, /id="om-trigger-backend"[\s\S]*?gpt-6\.2-sol[\s\S]*?High/)
  assert.match(root.innerHTML, /id="om-trigger-frontend"[\s\S]*?Gemini 4 Neon[\s\S]*?Default/)

  panel.ui.omOpen = 'backend'
  panel.ui.omAgent = 'codex'
  panel.ui.omSearch = ''
  panel.render()
  assert.match(root.innerHTML, /id="om-popover"[\s\S]*?Search all models and agents\.\.\./)
  assert.match(root.innerHTML, /data-act="om-agent" data-agent="codex"[\s\S]*?data-agent="claude"[\s\S]*?data-agent="antigravity"[\s\S]*?data-agent="grok"/)
  assert.match(root.innerHTML, /data-act="om-pick-model"[\s\S]*?data-model="gpt-6\.2-sol"[\s\S]*?aria-pressed="true"/)
  assert.match(root.innerHTML, /id="om-effort-label">High<[\s\S]*?id="om-effort-range"[^>]*value="3"/)

  panel.ui.omSearch = 'my-custom-model-v9'
  panel.render()
  assert.match(root.innerHTML, /使用自定义模型：my-custom-model-v9/)
})
