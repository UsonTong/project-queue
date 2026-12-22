// @ts-ignore Node built-in
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { defaultModelConfig, emptySources } from './queue-core'
import type { Row } from './queue-core'
import { botLaunchFrom, describeEngine, fallbackCatalog, fetchOrcaCatalog, findModelIssues, parseAgentModels, sortEfforts } from './model-catalog'
import { createWorker, loadBotLaunch } from './worker'
import type { ModelCatalog, ModelConfig } from './protocol'

const effort = (value: string, label = value) => ({ value, label })

const listings: Record<string, Row> = {
  codex: { models: [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', isDefault: true, defaultEffort: 'high',
      efforts: [effort('low', 'Low'), effort('medium', 'Medium'), effort('high', 'High'), effort('xhigh', 'Extra high'),
        effort('max', 'Max'), effort('ultra', 'Ultra'), effort('persistent', 'Persistent')] },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: [effort('high', 'High'), effort('low', 'Low')] }
  ] },
  claude: { models: [
    { id: 'claude-opus-5-5', label: 'Opus 5.5', isDefault: true, defaultEffort: 'medium',
      efforts: [effort('low', 'Low'), effort('medium', 'Medium'), effort('high', 'High')], chatEfforts: [effort('ultracode', 'Ultracode')] },
    { id: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts: [] }
  ] },
  pi: { models: [{ id: 'api/deepseek-flash', label: 'deepseek-flash', efforts: [effort('max'), effort('low'), effort('high')] }] },
  antigravity: { models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: [effort('high', 'High'), effort('xhigh', 'Extra')] }] },
  grok: { models: [{ id: 'grok-4.6', label: 'Grok 4.6', efforts: [effort('xhigh', 'Extra High Effort'), effort('high', 'High Effort')] }] }
}

function orcaCli(failing: string[] = []) {
  const calls: string[][] = []
  const run = async (args: string[]): Promise<Row> => {
    calls.push(args)
    if (args[0] === 'agent' && args[1] === 'installed') {
      return { agents: [
        { id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex', default: true }, { id: 'pi', name: 'Pi' },
        { id: 'antigravity', name: 'Antigravity' }, { id: 'grok', name: 'Grok' }, { id: 'dsh', name: 'DeepSeek Harness' }
      ] }
    }
    const agent = args[3]
    if (agent === 'dsh') throw Object.assign(new Error('dsh: no listing'), { code: 'model_catalog_unavailable' })
    if (failing.includes(agent)) throw Object.assign(new Error('timeout'), { code: 'timeout' })
    return listings[agent]
  }
  return { run, calls }
}

test('从 Orca CLI 读取工位、顺序、模型和强度档位，与原生选择器同序同名', async () => {
  const cli = orcaCli()
  const catalog = await fetchOrcaCatalog(cli.run, null, 1234)
  assert.equal(catalog.synced, true)
  assert.equal(catalog.fetchedAt, 1234)
  assert.equal(catalog.error, undefined)
  // Default agent first, then Orca's own ranking; agents without a listing are left out like Orca does.
  assert.deepEqual(catalog.agents.map(a => a.id), ['codex', 'claude', 'antigravity', 'grok', 'pi'])
  assert.deepEqual(catalog.agents.map(a => a.name), ['Codex', 'Claude', 'Antigravity', 'Grok', 'Pi'])
  const codex = catalog.agents[0]
  assert.deepEqual(codex.models.map(m => m.label), ['GPT-6.3-Astra', 'GPT-6.2-Sol'])
  assert.deepEqual(codex.models[0].efforts.map(e => e.label),
    ['Low', 'Med', 'High', 'XHigh', 'Max', 'Ultra', 'Persistent'])
  assert.equal(codex.models[0].efforts[3].name, 'Extra high')
  assert.equal(codex.models[0].defaultEffort, 'high')
  assert.deepEqual(codex.models[1].efforts.map(e => e.value), ['low', 'high'])
  const opus = catalog.agents[1].models[0]
  assert.deepEqual(opus.efforts.map(e => e.value), ['low', 'medium', 'high'])
  assert.equal(catalog.agents[1].models[1].efforts.length, 0)
  assert.deepEqual(catalog.agents[3].models[0].efforts.map(e => e.label), ['High', 'XHigh'])
  assert.deepEqual(catalog.agents[4].models[0].efforts.map(e => e.value), ['low', 'high', 'max'])
  assert.ok(cli.calls.every(args => args.at(-1) === '--json'))
  assert.deepEqual(sortEfforts(['ultracode', 'default', 'high', 'low'].map(v => ({ value: v, label: v, name: v }))).map(e => e.value), ['low', 'high'])
})

test('单个工位读取失败沿用缓存并标记未同步，全部失败时退回缓存', async () => {
  const fresh = await fetchOrcaCatalog(orcaCli().run, null, 1)
  const partial = await fetchOrcaCatalog(orcaCli(['claude']).run, fresh, 2)
  assert.equal(partial.synced, false)
  assert.match(partial.error ?? '', /Claude 的模型目录暂时读不到/)
  assert.deepEqual(partial.agents.map(a => a.id), ['codex', 'claude', 'antigravity', 'grok', 'pi'])
  assert.deepEqual(partial.agents[1], fresh.agents[1])

  const down = async () => { throw new Error('Orca 没有运行') }
  await assert.rejects(fetchOrcaCatalog(down, fresh), /Orca 没有运行/)
  const cached = fallbackCatalog(JSON.parse(JSON.stringify(fresh)), 'Orca 没有运行')
  assert.equal(cached.synced, false)
  assert.equal(cached.error, 'Orca 没有运行')
  assert.deepEqual(cached.agents, fresh.agents)
  assert.deepEqual(fallbackCatalog(null, '读不到'), { agents: [], synced: false, fetchedAt: 0, error: '读不到' })
  assert.deepEqual(fallbackCatalog({ agents: [{ id: 'x', models: 'bad' }] }, '损坏'), { agents: [], synced: false, fetchedAt: 0, error: '损坏' })
})

test('已保存配置中 Orca 目录已没有的 Agent、模型或强度会逐项标出', async () => {
  const catalog = await fetchOrcaCatalog(orcaCli().run, null)
  const defaults = defaultModelConfig()
  const config: ModelConfig = {
    ...defaults,
    roles: {
      backend: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
      frontend: { agent: 'antigravity', model: 'gemini-2-retired', effort: 'high' },
      council: [
        { id: 'chair', role: '主裁与架构', agent: 'claude', model: 'claude-haiku-5-5', effort: 'default' },
        { id: 'coder', role: '工程实施派', agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
        { id: 'redteam', role: '红队与情报', agent: 'cursor', model: 'composer', effort: 'high' }
      ]
    },
    projectOverrides: { alpha: { backend: { agent: 'codex', model: 'gpt-5.4', effort: 'high' } } }
  }
  assert.deepEqual(findModelIssues(config, catalog).map(i => [i.slot, i.reason]), [
    ['frontend', 'model'], ['council-1', 'effort'], ['council-2', 'agent'], ['override:alpha:backend', 'model']
  ])
  assert.deepEqual(findModelIssues(config, { agents: [], synced: false, fetchedAt: 0 }), [])
})

test('Bot 当前模型从 Orca 配置只读读取，读不到时如实显示', async () => {
  const bots = [
    { id: 'front-id', name: '项目', agent: 'claude', launch: { model: 'claude-opus-5-5', options: { effort: 'high' } } },
    { id: 'mgr-id', name: '项目经理', agent: 'claude' }
  ]
  assert.deepEqual(botLaunchFrom(bots, 'front-id', '改名前'), { model: 'claude-opus-5-5', effort: 'high' })
  assert.deepEqual(botLaunchFrom(bots, '', '项目经理'), { model: '', effort: '' })
  assert.equal(botLaunchFrom(bots, 'nope', '不存在'), null)

  const catalog = await fetchOrcaCatalog(orcaCli().run, null)
  assert.deepEqual(describeEngine('项目', 'claude', { model: 'claude-opus-5-5', effort: 'high' }, '', catalog), {
    name: '项目', agent: 'claude', model: 'claude-opus-5-5', modelLabel: 'Opus 5.5', effort: 'high', effortLabel: 'High', state: 'set'
  })
  assert.equal(describeEngine('项目经理', 'claude', { model: '', effort: '' }, '', catalog).state, 'default')
  const failed = describeEngine('项目', 'claude', null, '读不到当前模型：锁定', catalog)
  assert.equal(failed.state, 'unknown')
  assert.equal(failed.error, '读不到当前模型：锁定')

  const root = mkdtempSync(join(tmpdir(), 'pq-launch-'))
  try {
    const botsRoot = join(root, 'bots'), dataDir = join(root, 'orca')
    mkdirSync(join(botsRoot, 'front'), { recursive: true })
    writeFileSync(join(botsRoot, 'front', 'bot.json'), JSON.stringify({ id: 'front-id', name: '项目', agent: 'claude' }), 'utf8')
    await assert.rejects(loadBotLaunch('项目', botsRoot, dataDir), /找不到 Orca 的配置数据/)
    mkdirSync(join(dataDir, 'profiles', 'p1'), { recursive: true })
    writeFileSync(join(dataDir, 'orca-profile-index.json'), JSON.stringify({ activeProfileId: 'p1' }), 'utf8')
    // @ts-ignore Node built-in
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(dataDir, 'profiles', 'p1', 'profile-state.db'))
    db.exec('CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT)')
    db.prepare('INSERT INTO profile_state_documents VALUES (?, ?)').run('bots', JSON.stringify(bots))
    db.close()
    assert.deepEqual(await loadBotLaunch('项目', botsRoot, dataDir), { model: 'claude-opus-5-5', effort: 'high' })
    assert.deepEqual(await loadBotLaunch('项目经理', botsRoot, dataDir), { model: '', effort: '' })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

function catalogWorker(catalogLoader: (cached: ModelCatalog | null) => Promise<ModelCatalog>, config = defaultModelConfig()) {
  return createWorker(async () => emptySources(), Date.now,
    () => ({ groups: [], stages: {}, archived: [] }),
    () => { throw new Error('不应写入') }, () => { throw new Error('不应写入') }, {
      botMetaLoader: name => ({ name, exists: true, agent: 'claude' }),
      modelConfigLoader: () => ({ config }),
      modelConfigSaver: () => { throw new Error('不应写入') },
      kernelFetch: async () => { throw new Error('离线') },
      catalogLoader,
      botLaunchLoader: async name => {
        if (name === '项目经理') throw new Error('数据库被占用')
        return { model: 'claude-opus-5-5', effort: 'high' }
      }
    })
}

test('面板快照携带运行时目录、缓存退回、失效标记与两层 Bot 当前模型', async () => {
  const fresh = await fetchOrcaCatalog(orcaCli().run, null, 99)
  const config = { ...defaultModelConfig(), roles: { ...defaultModelConfig().roles,
    backend: { agent: 'codex', model: 'gpt-retired', effort: 'high' } } }
  const host = mockHost({ settings: { dataSourceMode: 'bots', managerBotName: '项目经理' } })
  let w = await mountWorker(catalogWorker(async () => fresh, config), { host })
  try {
    await w.request('queue.syncCatalog')
    const view = await w.request('queue.getState', { tab: 'models' })
    assert.equal(view.modelCatalog?.synced, true)
    assert.deepEqual(view.modelCatalog?.agents.map(a => a.id), ['codex', 'claude', 'antigravity', 'grok', 'pi'])
    assert.ok(view.modelIssues?.some(issue => issue.slot === 'backend' && issue.reason === 'model'))
    assert.equal(view.layerEngines?.[0].modelLabel, 'Opus 5.5')
    assert.equal(view.layerEngines?.[0].effortLabel, 'High')
    assert.equal(view.layerEngines?.[1].state, 'unknown')
    assert.match(view.layerEngines?.[1].error ?? '', /读不到当前模型：数据库被占用/)
    assert.deepEqual((host.data().storage.modelCatalogCache as { agents: unknown[] }).agents.length, 5)
  } finally { await w.deactivate() }

  w = await mountWorker(catalogWorker(async () => { throw new Error('Orca 没有运行') }, config), { host })
  try {
    await w.request('queue.syncCatalog')
    const view = await w.request('queue.getState', { tab: 'models' })
    assert.equal(view.modelCatalog?.synced, false)
    assert.equal(view.modelCatalog?.error, 'Orca 没有运行')
    assert.equal(view.modelCatalog?.fetchedAt, 99)
    assert.deepEqual(view.modelCatalog?.agents, fresh.agents)
    assert.ok(view.modelIssues?.some(issue => issue.slot === 'backend'))
  } finally { await w.deactivate() }

  w = await mountWorker(catalogWorker(async () => { throw new Error('Orca 没有运行') }, config),
    { host: mockHost({ settings: { dataSourceMode: 'bots' } }) })
  try {
    await w.request('queue.syncCatalog')
    const view = await w.request('queue.getState', { tab: 'models' })
    assert.deepEqual(view.modelCatalog, { agents: [], synced: false, fetchedAt: 0, error: 'Orca 没有运行' })
    assert.deepEqual(view.modelIssues, [])
  } finally { await w.deactivate() }
})

test('与原生一致：隐藏 Claude 别名，旧版 Codex 模型收进 More models', async () => {
  const claude = parseAgentModels('claude', 'Claude', false, { models: [
    { id: 'claude-opus-5-5', label: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', isDefault: true },
    { id: 'claude-fable-5-2', label: 'Fable 5.2', resolvedModel: 'claude-fable-5-2' },
    { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', resolvedModel: 'claude-sonnet-5-5' },
    { id: 'claude-haiku-5-5', label: 'Haiku 5.5', resolvedModel: 'claude-haiku-5-5' },
    { id: 'opus', label: 'Opus', resolvedModel: 'claude-opus-5-5' },
    { id: 'fable', label: 'Fable', resolvedModel: 'claude-fable-5-2' },
    { id: 'sonnet', label: 'Sonnet', resolvedModel: 'claude-sonnet-5-5' },
    { id: 'haiku', label: 'Haiku', resolvedModel: 'claude-haiku-5-5' }
  ] })
  assert.deepEqual(claude.models.map(m => m.label), ['Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5'])
  assert.ok(claude.models.every(m => !m.legacy))

  const ids = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna']
  const codex = parseAgentModels('codex', 'Codex', true, { models: ids.map((id, i) => ({ id, label: id, isDefault: i === 0 })) })
  assert.deepEqual(codex.models.filter(m => !m.legacy).map(m => m.id),
    ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-luna'])
  assert.deepEqual(codex.models.filter(m => m.legacy).map(m => m.id), ['gpt-6-astra', 'gpt-6-sol', 'gpt-5.6-luna'])
  const pi = parseAgentModels('pi', 'Pi', false, { models: [{ id: 'api/old-1', label: 'a' }, { id: 'api/old-2', label: 'b' }] })
  assert.ok(pi.models.every(m => !m.legacy))
})
