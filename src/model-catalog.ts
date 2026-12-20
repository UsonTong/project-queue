import type { CatalogAgent, CatalogEffort, CatalogModel, LayerEngine, ModelCatalog, ModelConfig, ModelIssue, ModelSpec } from './protocol'
import { object, rows, str } from './queue-core.ts'
import type { Row } from './queue-core'

type Execute = (args: string[]) => Promise<Row>

// Orca has no command that returns its picker order. This is the order Orca 1.4.306 ranks enabled
// agents in (renderer `UDe`); the default agent from `orca agent installed` goes first, as Orca does.
// Agents missing from this list follow in the order Orca lists them.
export const ORCA_AGENT_ORDER = [
  'claude', 'claude-agent-teams', 'openclaude', 'codex', 'antigravity', 'grok', 'copilot', 'opencode2', 'opencode',
  'mimo-code', 'minimax-code', 'ante', 'trae', 'muse', 'dsh', 'reasonix', 'qoder', 'qoder-cn', 'zcode', 'pi', 'omp',
  'prime-agent', 'gemini', 'aider', 'goose', 'amp', 'kilo', 'kiro', 'crush', 'aug', 'autohand', 'cline', 'codebuff',
  'freebuff', 'command-code', 'continue', 'cursor', 'droid', 'kimi', 'mistral-vibe', 'qwen-code', 'rovo', 'hermes',
  'devin', 'openclaw', 'codebuddy', 'jcode'
]

// Orca's effort ranking: known levels are put in this order in place, others keep their position.
const EFFORT_RANK: Record<string, number> = { none: 0, off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6, ultra: 7 }
// Orca's own wording for known levels; any other level uses the label the provider gave.
const EFFORT_NAMES: Record<string, string> = {
  none: 'None', off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra'
}
// The short form Orca's slider and picker button show.
const EFFORT_SHORT: Record<string, string> = { minimal: 'Min', medium: 'Med', xhigh: 'XHigh' }
// Chat-only choices that `orca orchestration worker-start --effort` cannot carry.
const CHAT_ONLY_EFFORTS = new Set(['ultracode', 'arguments'])

// Orca's live catalog may list `xhigh` for Gemini models, but worker-start rejects `xhigh`
// ("does not support effort xhigh"). Cap Gemini models at `high`.
export const isGeminiModel = (modelId: string): boolean => /(?:^|\/)gemini-/i.test(modelId.trim())
export const maxEffortRankForModel = (modelId: string): number | null => isGeminiModel(modelId) ? EFFORT_RANK.high : null
export const isEffortSupportedForModel = (modelId: string, effort: string): boolean => {
  if (!effort || effort === 'default') return true
  const maxRank = maxEffortRankForModel(modelId)
  if (maxRank === null) return true
  const rank = EFFORT_RANK[effort.trim().toLowerCase()]
  return rank === undefined || rank <= maxRank
}
export function filterEffortsForModel(modelId: string, efforts: CatalogEffort[]): CatalogEffort[] {
  return efforts.filter(e => isEffortSupportedForModel(modelId, e.value))
}

export type ModelEffortFix = { slot: string; label: string; agent: string; model: string; from: string; to: string }

/** Automatically clamps unsupported Gemini effort levels (e.g. xhigh -> high) on read/save. */
export function sanitizeModelConfigEfforts(config: ModelConfig): { config: ModelConfig; fixes: ModelEffortFix[] } {
  const fixes: ModelEffortFix[] = []
  const fixSpec = (slot: string, label: string, spec: ModelSpec): ModelSpec => {
    if (!isEffortSupportedForModel(spec.model, spec.effort)) {
      fixes.push({ slot, label, agent: spec.agent, model: spec.model, from: spec.effort, to: 'high' })
      return { ...spec, effort: 'high' }
    }
    return spec
  }
  const roles: ModelConfig['roles'] = {
    backend: fixSpec('backend', '后端实施', config.roles.backend),
    frontend: fixSpec('frontend', '前端与调研', config.roles.frontend),
    ...(config.roles.planner ? { planner: fixSpec('planner', '规划师（Planner）', config.roles.planner) } : {}),
    council: config.roles.council.map((seat, i) => ({ ...seat, ...fixSpec('council-' + i, seat.role, seat) }))
  }
  const projectOverrides: ModelConfig['projectOverrides'] = {}
  for (const [key, proj] of Object.entries(config.projectOverrides)) {
    projectOverrides[key] = {
      ...(proj.backend ? { backend: fixSpec(`override:${key}:backend`, `${key} · 后端实施`, proj.backend) } : {}),
      ...(proj.frontend ? { frontend: fixSpec(`override:${key}:frontend`, `${key} · 前端与调研`, proj.frontend) } : {}),
      ...(proj.planner ? { planner: fixSpec(`override:${key}:planner`, `${key} · 规划师（Planner）`, proj.planner) } : {})
    }
  }
  if (!fixes.length) return { config, fixes }
  return { config: { ...config, roles, projectOverrides }, fixes }
}

export function formatEffortFixesWarning(fixes: ModelEffortFix[]): string {
  if (!fixes.length) return ''
  const detail = fixes.map(f => `${f.label}（${f.model}: ${f.from} → ${f.to}）`).join('、')
  return `检测到 Orca 不支持的模型强度，已自动收敛为 high：${detail}`
}

export const emptyCatalog = (error = ''): ModelCatalog => ({ agents: [], synced: false, fetchedAt: 0, ...(error ? { error } : {}) })

export function sortEfforts(efforts: CatalogEffort[]): CatalogEffort[] {
  const usable = efforts.filter(e => e.value && !CHAT_ONLY_EFFORTS.has(e.value) && e.value.toLowerCase() !== 'default')
  const ranked = usable.filter(e => EFFORT_RANK[e.value.toLowerCase()] !== undefined)
    .sort((a, b) => EFFORT_RANK[a.value.toLowerCase()] - EFFORT_RANK[b.value.toLowerCase()])
  let next = 0
  return usable.map(e => EFFORT_RANK[e.value.toLowerCase()] === undefined ? e : ranked[next++])
}

export function effortName(value: string, label = ''): string {
  return EFFORT_NAMES[value] || label || value
}

export function effortLabel(value: string, label = ''): string {
  return EFFORT_SHORT[value] || effortName(value, label)
}

function parseModel(raw: Row): CatalogModel | null {
  const id = str(raw.id)
  if (!id) return null
  const efforts = filterEffortsForModel(id, sortEfforts(rows(raw.efforts).map(e => {
    const value = str(e.value), given = str(e.name) || str(e.label)
    return { value, label: effortLabel(value, given), name: effortName(value, given) }
  })))
  const model: CatalogModel = { id, label: str(raw.label) || id, isDefault: raw.isDefault === true, efforts }
  if (raw.legacy === true) model.legacy = true
  const preferred = str(raw.defaultEffort)
  if (preferred && efforts.some(e => e.value === preferred)) model.defaultEffort = preferred
  return model
}

type Rank = 'legacy' | 'hidden' | null
const CODEX_ID = /^([a-z]+)-(\d+(?:\.\d+)*)(?:-([a-z][a-z0-9-]*))?$/
const CLAUDE_ALIAS = /^([a-z]+)(\[1m\])?$/
const CLAUDE_ID = /^claude-([a-z]+)-\d[\d-]*(\[1m\])?$/
const compareVersions = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d) return d
  }
  return 0
}

// Orca folds superseded Codex models under "More models" once a newer one of the same family or
// major version exists, keeping the oldest still-current version on the main list.
function codexRanks(models: Row[]): (model: Row) => Rank {
  const parsed = new Map<string, { prefix: string; version: number[]; family: string }>()
  const newest = new Map<string, number[]>(), major = new Map<string, number>()
  for (const model of models) {
    const m = CODEX_ID.exec(str(model.id))
    if (!m) continue
    const entry = { prefix: m[1], version: m[2].split('.').map(Number), family: m[3] ?? '' }
    parsed.set(str(model.id), entry)
    const key = entry.prefix + '\0' + entry.family, seen = newest.get(key)
    if (!seen || compareVersions(entry.version, seen) > 0) newest.set(key, entry.version)
    major.set(entry.prefix, Math.max(major.get(entry.prefix) ?? 0, entry.version[0]))
  }
  const superseded = (e: { prefix: string; version: number[]; family: string }) =>
    compareVersions(newest.get(e.prefix + '\0' + e.family) ?? [], e.version) > 0 || (major.get(e.prefix) ?? 0) > e.version[0]
  const oldestCurrent = new Map<string, number[]>()
  for (const e of parsed.values()) {
    const seen = oldestCurrent.get(e.prefix)
    if (!superseded(e) && (!seen || compareVersions(e.version, seen) < 0)) oldestCurrent.set(e.prefix, e.version)
  }
  return model => {
    const e = parsed.get(str(model.id))
    return e && superseded(e) && compareVersions(e.version, oldestCurrent.get(e.prefix) ?? []) <= 0 ? 'legacy' : null
  }
}

// Orca hides Claude aliases such as `opus` that resolve to a listed model of the same family.
function claudeRanks(models: Row[]): (model: Row) => Rank {
  const concrete = new Set<string>(), families = new Set<string>()
  for (const model of models) {
    if (str(model.resolvedModel) === str(model.id)) concrete.add(str(model.id))
    const family = CLAUDE_ID.exec(str(model.id))
    if (family) families.add(family[1] + (family[2] ?? ''))
  }
  const familyOf = (id: string) => { const m = CLAUDE_ID.exec(id); return m ? m[1] + (m[2] ?? '') : null }
  return model => {
    const alias = CLAUDE_ALIAS.exec(str(model.id))
    const family = alias ? alias[1] + (alias[2] ?? '') : null
    const resolved = str(model.resolvedModel)
    if (resolved && resolved !== str(model.id)) {
      if (!concrete.has(resolved)) return null
      return family && familyOf(resolved) === family ? 'hidden' : 'legacy'
    }
    return family && families.has(family) ? 'legacy' : null
  }
}

export function parseAgentModels(id: string, name: string, isDefault: boolean, result: Row): CatalogAgent {
  const seen = new Set<string>()
  const listed = rows(result.models)
  const rank = id === 'codex' ? codexRanks(listed) : id === 'claude' ? claudeRanks(listed) : () => null
  const models = listed.map(raw => {
    const kind = raw.isDefault === true ? null : rank(raw)
    if (kind === 'hidden') return null
    return parseModel(kind === 'legacy' ? { ...raw, legacy: true } : raw)
  }).filter((m): m is CatalogModel => {
    if (!m || seen.has(m.id)) return false
    seen.add(m.id)
    return true
  })
  return { id, name: name || id, isDefault, models }
}

export function orderAgents(agents: CatalogAgent[]): CatalogAgent[] {
  const rank = (id: string) => {
    const index = ORCA_AGENT_ORDER.indexOf(id)
    return index < 0 ? ORCA_AGENT_ORDER.length : index
  }
  const sorted = agents.map((agent, index) => ({ agent, index }))
    .sort((a, b) => rank(a.agent.id) - rank(b.agent.id) || a.index - b.index)
    .map(entry => entry.agent)
  const first = sorted.find(agent => agent.isDefault)
  return first ? [first, ...sorted.filter(agent => agent !== first)] : sorted
}

/** Reads the agents enabled in Orca and each one's model listing through the `orca` CLI. */
export async function fetchOrcaCatalog(run: Execute, cached: ModelCatalog | null, now = Date.now()): Promise<ModelCatalog> {
  const installed = rows((await run(['agent', 'installed', '--json'])).agents)
    .map(a => ({ id: str(a.id), name: str(a.name), isDefault: a.default === true }))
    .filter(a => a.id)
  if (!installed.length) throw new Error('Orca 没有列出可用的 Agent')
  const failures: string[] = []
  const agents: CatalogAgent[] = []
  let index = 0
  async function next(): Promise<void> {
    const entry = installed[index++]
    if (!entry) return
    try {
      const result = await run(['agent', 'models', '--agent', entry.id, '--json'])
      const agent = parseAgentModels(entry.id, entry.name, entry.isDefault, result)
      if (agent.models.length) agents.push(agent)
    } catch (error) {
      // Orca leaves an agent out of its picker when the provider has no listing for this host.
      const code = str(object(error).code)
      if (code !== 'model_catalog_unavailable') {
        const previous = cached?.agents.find(agent => agent.id === entry.id)
        if (previous) agents.push({ ...previous, isDefault: entry.isDefault })
        failures.push(entry.name || entry.id)
      }
    }
    return next()
  }
  await Promise.all([next(), next(), next()])
  if (!agents.length) throw new Error('Orca 没有返回任何模型目录')
  const catalog: ModelCatalog = { agents: orderAgents(agents), synced: failures.length === 0, fetchedAt: now }
  if (failures.length) catalog.error = failures.join('、') + ' 的模型目录暂时读不到，已沿用上次同步的结果'
  return catalog
}

/** The cached catalog when Orca cannot be read, marked as not synced. */
export function fallbackCatalog(cached: unknown, error: string): ModelCatalog {
  const parsed = parseCachedCatalog(cached)
  return parsed ? { ...parsed, synced: false, error } : emptyCatalog(error)
}

export function parseCachedCatalog(raw: unknown): ModelCatalog | null {
  const root = object(raw)
  const agents = rows(root.agents).map(agent => {
    const id = str(agent.id)
    const models = rows(agent.models).map(model => {
      const parsed = parseModel(model)
      return parsed
    }).filter((m): m is CatalogModel => m !== null)
    return id && models.length ? { id, name: str(agent.name) || id, isDefault: agent.isDefault === true, models } : null
  }).filter((a): a is CatalogAgent => a !== null)
  if (!agents.length) return null
  return { agents, synced: root.synced === true, fetchedAt: typeof root.fetchedAt === 'number' ? root.fetchedAt : 0 }
}

export function findModel(catalog: ModelCatalog, agentId: string, modelId: string) {
  const agent = catalog.agents.find(a => a.id === agentId)
  return { agent, model: agent?.models.find(m => m.id === modelId) }
}

/** Saved choices that Orca's current catalog no longer offers or rejects at runtime. */
export function findModelIssues(config: ModelConfig, catalog: ModelCatalog): ModelIssue[] {
  const issues: ModelIssue[] = []
  const check = (slot: string, label: string, spec: ModelSpec | undefined) => {
    if (!spec) return
    const base = { slot, label, agent: spec.agent, model: spec.model, effort: spec.effort }
    if (!isEffortSupportedForModel(spec.model, spec.effort)) {
      issues.push({ ...base, reason: 'effort' })
      return
    }
    if (!catalog.agents.length) return
    const { agent, model } = findModel(catalog, spec.agent, spec.model)
    if (!agent) issues.push({ ...base, reason: 'agent' })
    else if (!model) issues.push({ ...base, reason: 'model' })
    else if (spec.effort !== 'default' && !model.efforts.some(e => e.value === spec.effort)) issues.push({ ...base, reason: 'effort' })
  }
  check('backend', '后端实施', config.roles.backend)
  check('frontend', '前端与调研', config.roles.frontend)
  check('planner', '规划师（Planner）', config.roles.planner)
  config.roles.council.forEach((seat, i) => check('council-' + i, seat.role, seat))
  for (const [name, project] of Object.entries(config.projectOverrides)) {
    check('override:' + name + ':backend', name + ' · 后端实施', project.backend)
    check('override:' + name + ':frontend', name + ' · 前端与调研', project.frontend)
    check('override:' + name + ':planner', name + ' · 规划师（Planner）', project.planner)
  }
  return issues
}

export type BotLaunch = { model: string; effort: string }

/** How a bot's current engine reads in Orca's terms. */
export function describeEngine(name: string, agentId: string, launch: BotLaunch | null, error: string, catalog: ModelCatalog): LayerEngine {
  const engine: LayerEngine = { name, agent: agentId, model: '', modelLabel: '', effort: '', effortLabel: '', state: 'unknown' }
  if (error || !launch) return { ...engine, error: error || '读不到当前模型' }
  const { model } = findModel(catalog, agentId, launch.model)
  engine.model = launch.model
  engine.effort = launch.effort
  engine.state = launch.model ? 'set' : 'default'
  engine.modelLabel = model?.label || launch.model
  const effort = model?.efforts.find(e => e.value === launch.effort)
  engine.effortLabel = launch.effort ? effort?.label || effortLabel(launch.effort) : ''
  return engine
}

/** A bot's `launch` choice as Orca stores it in the profile's `bots` document. */
export function botLaunchFrom(bots: unknown, botId: string, botName: string): BotLaunch | null {
  const list = Array.isArray(bots) ? bots.map(object) : []
  const bot = list.find(b => botId && str(b.id) === botId) ?? list.find(b => str(b.name) === botName)
  if (!bot) return null
  const launch = object(bot.launch)
  return { model: str(launch.model), effort: str(object(launch.options).effort) }
}
