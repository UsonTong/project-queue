// @ts-ignore Node built-in
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { CanvasProject } from './protocol'
import { agentBindings, day, summarize } from './token-usage.ts'
import { sessionBindings } from './token-sessions.ts'
import { CanvasHistory } from './canvas-core.ts'
import { tokenReader } from './token-reader.ts'

const now = new Date(2026, 11, 19, 0, 30).getTime()
const projects = [{ id: 'p', tasks: [
  { id: 'kernel', dispatchId: 'new', workers: [{ dispatchId: 'old' }] },
  { id: 'session:w', sessionAddress: 'orca_session_id:direct' }
] }] as CanvasProject[]
const r = { id: 'a', session: 'thread', at: now, input: 100, cached: 80, output: 20 }

test('Token 跨日、重复请求、直接与内核交叉、重派和未知归属', () => {
  const links = agentBindings([{ agents: [{ codexThreadId: 'direct', orcaSessionId: 'direct', fastMode: true }] }])
  const u = summarize(projects, [...links, { session: 'thread', dispatch: 'new' },
    { session: 'thread', dispatch: 'old' }, { session: 'prior', dispatch: 'old' },
    { session: 'mixed', task: 'kernel' }, { session: 'mixed', task: 'session:w' }],
  [{ ...r, tier: 'fast,long_context' }, r, { ...r, id: 'b', session: 'prior', at: now - 3600000 },
    { ...r, id: 'c', session: 'direct' }, { ...r, id: 'd', session: 'mixed' },
    { ...r, id: 'e', session: '?' }, { ...r, id: 'expired', at: now - day - 1 }],
  now, { budget: 300, growth: 300 })
  assert.equal(u.total.today, 480)
  assert.equal(u.total.rolling, 600)
  assert.equal(u.total.cached, 400)
  assert.equal(u.total.input, 500)
  assert.equal(u.total.fast, 1)
  assert.equal(u.total.setting, 1)
  assert.equal(u.total.unknown, 3)
  assert.equal(u.total.alerts.length, 3)
  assert.equal(u.projects[0].tasks[0].stats.rolling, 240)
  assert.equal(u.projects[0].tasks[1].stats.today, 120)
  assert.equal(u.unassigned.today, 240)
})

test('Token SQLite 缺失、空表、增量、缓存、窗口过期与性能', async () => {
  // @ts-ignore Node built-in
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'token-test-'))
  const file = join(dir, 'fixture.db'), config = join(dir, 'options.json')
  try {
    const read = tokenReader(file, config)
    assert.equal(await read([], [], now), undefined)
    const db = new DatabaseSync(file)
    try {
      db.exec('CREATE TABLE proxy_request_logs(request_id TEXT, session_id TEXT, data_source TEXT, created_at INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, pricing_tier TEXT)')
      assert.equal((await read([], [], now + 60000))?.total.today, 0)
      writeFileSync(config, JSON.stringify({ bindings: [{ session: 's', task: 'kernel' }] }))
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
        INSERT INTO proxy_request_logs SELECT i,'s','codex_session',${now / 1000},100,20,80,'fast' FROM n;
        INSERT INTO proxy_request_logs VALUES ('other','s','proxy',${now / 1000},100,20,80,NULL)`)
      const t = performance.now()
      const u = await read(projects, [], now + 120000)
      const warm = performance.now()
      for (let i = 0; i < 100; i++) assert.equal(await read(projects, [], now + 120001), u)
      console.log('Token 20k read ms', warm - t, '100 cache hits ms', performance.now() - warm)
      assert.equal(u?.projects[0].stats.today, 2400000)
      assert.equal(u?.total.fast, 20000)
      assert.equal((await read(projects, [], now + day + 1))?.total.rolling, 0)
    } finally { db.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Token 同一会话按明确时间边界换任务，内核不使用模糊工作区匹配', () => {
  const lanes = [{ id: 'lane', tasks: [
    { id: 'x', source: 'kernel', sessionAddress: 'inferred' }, { id: 'y', source: 'session' }
  ] }] as CanvasProject[]
  const result = summarize(lanes, [
    { session: 'thread', task: 'x', until: now }, { session: 'thread', task: 'y', from: now },
    { session: 'unverified', address: 'inferred' }
  ], [r, { ...r, id: 'before', at: now - 1 }, { ...r, id: 'other', session: 'unverified' }], now)
  assert.equal(result.unassigned.today, 120)
  assert.equal(result.projects[0].tasks[0].stats.today, 120)
  assert.equal(result.projects[0].tasks[1].stats.today, 120)
})
test('Token 真实结构投影、复用冲突、重派、旧计价字段与只读降级', async () => {
  // @ts-ignore Node built-in
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'token-domain-'))
  const file = join(dir, 'sessions.db')
  const trees = [{ worktreeId: 'w', agents: [{ orcaSessionId: 'direct' }] }]
  const worker = (dispatchId: string, taskId: string) => ({
    dispatchId, taskId, resource: { endpointIncarnation: 'structured:direct', worktreeId: 'w' }
  })
  const workers = [worker('first', 'orca1'), worker('second', 'orca2')]
  const history = new CanvasHistory()
  history.append(['first', 'second'].map((dispatchId, i) => ({
    seq: i + 1, eventId: 'e' + i, entityId: 'k', taskId: 'k', eventType: 'task.dispatched',
    ts: now - 1000 + i, payload: { dispatchId }
  })))
  const lanes = [{ id: 'lane', tasks: [
    { id: 'k', source: 'kernel', dispatchId: 'second' },
    { id: 'session:w', source: 'session', sessionAddress: 'orca_session_id:direct' }
  ] }] as CanvasProject[]
  try {
    const db = new DatabaseSync(file)
    try {
      db.exec(`CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY,record_json TEXT);
        CREATE TABLE proxy_request_logs(request_id TEXT, session_id TEXT, data_source TEXT, created_at INTEGER,
          input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER);
        INSERT INTO proxy_request_logs VALUES ('a','thread','codex_session',${now / 1000},100,20,80)`)
      const save = db.prepare('INSERT INTO agent_session_records VALUES (?,?)')
      const record = JSON.stringify({ options: { serviceTier: 'priority' }, location: { workspaceId: 'w' },
        providerHandleChain: ['codex', 'codex', 'claude'].map(provider => ({
          handle: { provider, threadId: provider === 'codex' ? 'thread' : 'ignored' }
        })) })
      save.run('direct', record)
      save.run('other', record)
      const links = await sessionBindings(file, trees, [...workers, workers[0]])
      assert.equal(links.length, 3)
      assert.equal(summarize(lanes, links, [r], now).unassigned.today, 120)
      const u = summarize(lanes, links, [{ ...r, tier: 'fast' }, { ...r, id: 'next' }], now, {}, false, history.dispatches)
      assert.equal(u.projects[0].tasks.length, 1)
      assert.equal(u.projects[0].tasks[0].id, 'k')
      assert.equal(u.total.fast, 1)
      assert.equal(u.total.setting, 1)
      const read = tokenReader(file, join(dir, 'missing'), { file, workers: async () => workers })
      const old = await read(lanes, trees, now, history.dispatches)
      assert.equal(old?.total.fast, 0)
      assert.equal(old?.total.setting, 1)
      assert.equal(old?.projects[0].stats.today, 120)
      const shared = await sessionBindings(file, [{ worktreeId: 'w', agents: [{ orcaSessionId: 'direct' }, { orcaSessionId: 'other' }] }], [])
      assert.equal(summarize(lanes, shared, [r], now).unassigned.today, 120)
      assert.equal((await sessionBindings(file, [{ ...trees[0], worktreeId: 'wrong' }], [])).length, 0)
      db.exec('DROP TABLE agent_session_records')
      const degraded = await read(lanes, trees, now + 60000)
      assert.equal(degraded?.mappingLimited, true)
      assert.equal(degraded?.unassigned.today, 120)
    } finally { db.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Token 反查不可见工作区，四级互斥、匿名、软预算和缺清单回退', async () => {
  // @ts-ignore Node built-in
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'token-layers-'))
  const file = join(dir, 'fixture.db')
  const id = '11111111-1111-4111-8111-111111111111'
  const workspace = id + '::/private/path'
  const repos = [{ id, kind: 'git', displayName: '/private/path' }]
  const worker = { taskId: 'private-task', dispatchId: 'private-dispatch',
    resource: { endpointIncarnation: 'structured:private-session', worktreeId: workspace } }
  try {
    const db = new DatabaseSync(file)
    try {
      db.exec(`CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY,record_json TEXT);
        CREATE TABLE proxy_request_logs(request_id TEXT, session_id TEXT, data_source TEXT, created_at INTEGER,
          input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,pricing_tier TEXT)`)
      const save = db.prepare('INSERT INTO agent_session_records VALUES (?,?)')
      const usage = db.prepare('INSERT INTO proxy_request_logs VALUES (?,?,?,?,100,20,80,NULL)')
      for (const [session, location] of [['session', workspace], ['repo', workspace],
        ['folder', 'folder:' + id], ['other', 'mystery'], ['outside', workspace]]) {
        save.run('private-' + session, JSON.stringify({ location: { workspaceId: location },
          providerHandleChain: [{ handle: { provider: 'codex', threadId: session } }] }))
        usage.run(session, session, 'codex_session', (now - (session === 'outside' ? day + 1000 : 0)) / 1000)
      }
      usage.run('proxy', 'repo', 'proxy', now / 1000)
      usage.run('prior', 'repo', 'codex_session', (now - 3600000) / 1000)
      const options = join(dir, 'limits.json')
      writeFileSync(options, JSON.stringify({ budget: 200 }))
      const read = tokenReader(file, options, { file, workers: async () => [worker], repos: async () => repos })
      const u = (await read([], [], now))!
      assert.equal(u.total.today, 480)
      assert.equal(u.total.rolling, 600)
      assert.equal(u.matched.today, 120)
      assert.equal(u.projectOnly.today, 120)
      assert.equal(u.projectOnly.rolling, 240)
      assert.equal(u.workspaceOnly.today, 120)
      assert.equal(u.unassigned.today, 120)
      assert.equal(u.projects[0].stats.today, 240)
      assert.equal(u.projects[0].stats.alerts.includes('达今日软预算'), true)
      assert.equal(JSON.stringify(u).includes('private'), false)
      assert.equal(JSON.stringify(u).includes(id), false)
      const fallback = tokenReader(file, options, { file, workers: async () => { throw Error() } })
      const v = (await fallback([], [], now))!
      assert.equal(v.workspaceOnly.today, 360)
      assert.equal(v.mappingLimited, true)
      assert.equal((await sessionBindings(file, [], [], ['repo'], repos)).length, 1)
      assert.equal((await sessionBindings(file, [], [], ['repo'], [...repos, ...repos])).length, 0)
    } finally { db.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Token 不可见派发按有效区间切分，重用冲突只保留确定层级', () => {
  const base = { session: 'thread', workspace: 'exact', project: 0, origin: 'origin', official: true }
  const a = { ...base, task: 'first', until: now }
  const b = { ...base, task: 'second', from: now }
  const result = summarize([], [a, b], [r, { ...r, id: 'before', at: now - 1 }], now)
  assert.equal(result.matched.today, 240)
  assert.equal(result.projects[0].tasks.length, 2)
  const overlap = summarize([], [{ ...a, until: now + 1 }, b], [r], now)
  assert.equal(overlap.matched.today, 0)
  assert.equal(overlap.projectOnly.today, 120)
  assert.equal(summarize([], [{ ...b, reused: true }], [r], now).projectOnly.today, 120)
  assert.equal(summarize([], [b, { ...b, origin: 'another' }], [r], now).unassigned.today, 120)
})

test('UT-351 tokenReader force=true 立即绕过 60 秒内存缓存并重读阈值配置', async () => {
  // @ts-ignore Node built-in
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'pq-usage-force-'))
  try {
    const file = join(dir, 'cc-switch.db')
    const options = join(dir, 'limits.json')
    const db = new DatabaseSync(file)
    try {
      db.exec(`CREATE TABLE proxy_request_logs (request_id TEXT,session_id TEXT,data_source TEXT,created_at INTEGER,
        input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,pricing_tier TEXT)`)
      db.prepare('INSERT INTO proxy_request_logs VALUES (?,?,?,?,100,20,80,NULL)')
        .run('r1', 's1', 'codex_session', now / 1000)
    } finally { db.close() }
    writeFileSync(options, JSON.stringify({ budget: 1000 }))
    const read = tokenReader(file, options)
    const first = (await read([], [], now))!
    assert.deepEqual(first.total.alerts, [])

    writeFileSync(options, JSON.stringify({ budget: 100 }))
    // Within 60s cache window without force: still returns cached result
    const cached = (await read([], [], now + 5000))!
    assert.deepEqual(cached.total.alerts, [])

    // With force=true inside 60s window: bypasses cache and sees new soft budget alert
    const forced = (await read([], [], now + 6000, undefined, [], true))!
    assert.equal(forced.total.alerts.includes('达今日软预算'), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
