// @ts-ignore Node built-in
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { runInNewContext } from 'node:vm'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { findModelIssues, parseCachedCatalog } from './model-catalog'
import type { ModelConfig } from './protocol'
import { defaultModelConfig, effectivePlannerSpec, emptySources, parseModelConfig } from './queue-core'
import { scenarios } from './test-fixture'
import { createWorker, loadModelConfig, saveModelConfig } from './worker'

const catalog = parseCachedCatalog(scenarios.models.storage.__mockSnapshot.modelCatalog)!
const planner = { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium' }
const projectPlanner = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' }

function legacyConfig() {
  const config = defaultModelConfig()
  delete config.roles.planner
  return config
}

test('默认规划师独立复制前端配置，旧配置只在读取有效模型时回退', () => {
  const defaults = defaultModelConfig()
  assert.deepEqual(defaults.roles.planner, defaults.roles.frontend)
  assert.notEqual(defaults.roles.planner, defaults.roles.frontend)
  const legacy = legacyConfig()
  legacy.roles.frontend.model = 'custom-frontend'
  const parsed = parseModelConfig(legacy)
  assert.deepEqual(effectivePlannerSpec(parsed), legacy.roles.frontend)
  assert.deepEqual(parsed, legacy)
  assert.equal(Object.hasOwn(parsed.roles, 'planner'), false)
})

test('规划师解析保留独立角色、仅规划师覆写与多角色覆写，项目优先', () => {
  const config = legacyConfig()
  config.projectOverrides = { alpha: { planner: projectPlanner }, beta: { backend: config.roles.backend, planner } }
  const parsed = parseModelConfig(config)
  assert.deepEqual(parsed, config)
  assert.deepEqual(effectivePlannerSpec(parsed, 'alpha'), projectPlanner)
  assert.deepEqual(effectivePlannerSpec(parsed, 'other'), config.roles.frontend)
  config.roles.planner = planner
  const explicit = parseModelConfig(config)
  assert.deepEqual(explicit, config)
  assert.deepEqual(effectivePlannerSpec(explicit), planner)
  assert.deepEqual(effectivePlannerSpec(explicit, 'alpha'), projectPlanner)
})

test('全局与项目规划师均拒绝非法 Agent、Model 和 Effort 并指出角色', () => {
  const cfg = defaultModelConfig()
  for (const invalid of [null, {}, { ...planner, agent: ' ' }, { ...planner, model: 42 }, { ...planner, effort: '' }]) {
    assert.throws(() => parseModelConfig({ ...cfg, roles: { ...cfg.roles, planner: invalid } }),
      /规划师（Planner）的 Agent、Model 和 Effort 均需填写/)
    assert.throws(() => parseModelConfig({ ...cfg, projectOverrides: { alpha: { backend: cfg.roles.backend, planner: invalid } } }),
      /alpha · 规划师（Planner）的 Agent、Model 和 Effort 均需填写/)
  }
})

test('目录只检查显式规划师并准确标注失效角色与项目', () => {
  const cfg = legacyConfig()
  cfg.roles.frontend.model = 'retired'
  assert.deepEqual(findModelIssues(cfg, catalog).map(issue => issue.slot), ['frontend'])
  for (const reason of ['agent', 'model', 'effort']) {
    const invalid = { ...planner, [reason]: 'removed' }
    const config = defaultModelConfig()
    config.roles.planner = invalid
    config.projectOverrides.alpha = { planner: invalid }
    assert.deepEqual(findModelIssues(config, catalog), [
      { slot: 'planner', label: '规划师（Planner）', ...invalid, reason },
      { slot: 'override:alpha:planner', label: 'alpha · 规划师（Planner）', ...invalid, reason }
    ])
  }
})

test('保存后重载保留规划师与项目覆写，恢复默认清除覆写', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pq-planner-'))
  try {
    mkdirSync(join(root, '项目'))
    const worker = createWorker(async () => emptySources(), Date.now, () => ({ groups: [], stages: {}, archived: [] }),
      undefined, undefined, {
        botMetaLoader: name => ({ name, agent: 'claude', exists: true }),
        botLaunchLoader: async () => null,
        catalogLoader: async () => catalog,
        modelConfigLoader: name => loadModelConfig(name, root),
        modelConfigSaver: (name, config) => saveModelConfig(name, config, root)
      })
    const w = await mountWorker(worker, { host: mockHost({ settings: { dataSourceMode: 'bots' } }) })
    try {
      const cfg = defaultModelConfig()
      cfg.roles.planner = planner
      cfg.projectOverrides.alpha = { planner: projectPlanner }
      await w.request('queue.saveModelConfig', cfg)
      assert.deepEqual(loadModelConfig('项目', root), { config: cfg })
      await w.request('queue.resetModelConfig')
      assert.deepEqual(loadModelConfig('项目', root), { config: defaultModelConfig() })
    } finally { await w.deactivate() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

async function openModelPanel(config: ModelConfig) {
  const script = readFileSync(new URL('./panel.html', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const root = { innerHTML: '' }
  const state = {
    tab: 'models', activeCount: 0, revision: 1, botLayers: [], watchdogStats: { running: false, triggeredCount: 0 },
    projects: [{ name: 'alpha', repos: ['repo'] }], modelConfig: config, modelCatalog: catalog
  }
  const request = async (name: string, input: ModelConfig) => {
    if (name === 'queue.getState') return structuredClone(state)
    assert.equal(name, 'queue.saveModelConfig')
    state.modelConfig = structuredClone(input)
    return { revision: ++state.revision }
  }
  const handlers: Record<string, (event: unknown) => void> = {}
  const panel = runInNewContext(script + '\n({ loadView, ui });', {
    document: {
      addEventListener(name: string, handler: (event: unknown) => void) { handlers[name] = handler },
      getElementById: (id: string) => id === 'app' ? root : null,
      querySelectorAll: () => []
    },
    window: { orca: { on() {}, plugin: { on() {}, request } } },
    setInterval() {}
  })
  await panel.loadView()
  const click = (act: string, data = {}) => handlers.click({ target: {
    closest: (selector: string) => selector === '[data-act]' ? { dataset: { act, ...data } }
      : selector === '.om-popover' && act === 'om-pick-model'
  } })
  const save = async (act: string, data = {}) => {
    const revision = state.revision
    click(act, data)
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(panel.ui.error, '')
    assert.equal(state.revision, revision + 1)
  }
  return { root, state, click, save, effort: (value: number) => handlers.input({ target: { id: 'om-effort-range', value } }) }
}

test('面板修改其他角色再保存，保留全局规划师、议会及同项目各角色覆写', async () => {
  const cfg = defaultModelConfig()
  cfg.roles.planner = planner
  cfg.projectOverrides.alpha = { backend: cfg.roles.backend, frontend: cfg.roles.frontend, planner: projectPlanner }
  const expected = structuredClone(cfg)
  const { state, click, save, effort } = await openModelPanel(cfg)
  click('toggle-om', { slot: 'frontend' })
  click('om-pick-model', projectPlanner)
  effort(0)
  await save('save-models')
  expected.roles.frontend = projectPlanner
  assert.deepEqual(state.modelConfig, expected)
  assert.deepEqual(parseModelConfig(state.modelConfig), expected)
})

test('面板为旧配置展示规划师复合选择器，继承前端并在保存时补全规划师', async () => {
  const legacy = legacyConfig()
  const { root, state, click, save } = await openModelPanel(legacy)
  const layer = root.innerHTML.match(/第 3 层施工队与议会[\s\S]*?<\/section>/)?.[0] ?? ''
  assert.deepEqual([...layer.matchAll(/id="om-trigger-([^"]+)"/g)].map(match => match[1]),
    ['backend', 'frontend', 'planner', 'council-0', 'council-1', 'council-2'])
  assert.match(layer, /规划师（Planner）<\/span>\s*<div class="model-controls"><button[^>]*class="om-pill[^>]*id="om-trigger-planner"[^>]*Gemini 4 Neon/)
  click('toggle-om', { slot: 'planner' })
  assert.match(root.innerHTML, /data-model="gemini-4-neon" aria-pressed="true"/)
  click('toggle-dd', { dd: 'role' })
  assert.match(root.innerHTML, /data-dd="role" data-value="planner"[^>]*>\s*<span>规划师（Planner）<\/span>/)
  click('pick-dd', { dd: 'role', value: 'planner' })
  assert.match(root.innerHTML, /id="om-trigger-override"[^>]*Gemini 4 Neon/)
  await save('save-models')
  assert.deepEqual(state.modelConfig, { ...legacy, roles: { ...legacy.roles, planner: legacy.roles.frontend } })
})

test('旧配置的规划师跟随前端编辑，首次保存后两者独立', async () => {
  const { root, state, click, save, effort } = await openModelPanel(legacyConfig())
  click('toggle-om', { slot: 'frontend' })
  click('om-pick-model', planner)
  effort(1)
  click('toggle-om', { slot: 'frontend' })
  assert.match(root.innerHTML, /id="om-trigger-planner"[^>]*Opus 5\.5/)
  await save('save-models')
  assert.deepEqual(state.modelConfig.roles.planner, planner)
  click('toggle-om', { slot: 'frontend' })
  click('om-pick-model', projectPlanner)
  effort(0)
  await save('save-models')
  assert.deepEqual(state.modelConfig.roles.frontend, projectPlanner)
  assert.deepEqual(state.modelConfig.roles.planner, planner)
})

test('面板独立编辑规划师模型与强度，增删项目覆写保留全局配置', async () => {
  const { root, state, click, save, effort } = await openModelPanel(defaultModelConfig())
  click('toggle-om', { slot: 'planner' })
  click('om-pick-model', planner)
  effort(1)
  await save('save-models')
  assert.deepEqual(state.modelConfig.roles.planner, planner)
  assert.deepEqual(state.modelConfig.roles.frontend, defaultModelConfig().roles.frontend)
  click('pick-dd', { dd: 'project', value: 'alpha' })
  click('pick-dd', { dd: 'role', value: 'planner' })
  assert.match(root.innerHTML, /id="om-trigger-override"[^>]*Opus 5\.5/)
  click('toggle-om', { slot: 'override' })
  click('om-pick-model', projectPlanner)
  effort(0)
  await save('add-model-override')
  assert.deepEqual(state.modelConfig.projectOverrides, { alpha: { planner: projectPlanner } })
  assert.deepEqual(state.modelConfig.roles.planner, planner)
  assert.match(root.innerHTML, /规划师（Planner） · Codex \/ GPT-6\.2-Sol \/ Low/)
  click('pick-dd', { dd: 'project', value: 'alpha' })
  assert.match(root.innerHTML, /id="om-trigger-override"[^>]*GPT-6\.2-Sol/)
  await save('save-models')
  assert.deepEqual(state.modelConfig.projectOverrides.alpha.planner, projectPlanner)
  await save('remove-model-override', { proj: 'alpha' })
  assert.deepEqual(state.modelConfig.projectOverrides, {})
  assert.deepEqual(state.modelConfig.roles.planner, planner)
})
