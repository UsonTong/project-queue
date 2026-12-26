// @ts-ignore Node built-in
import assert from 'node:assert/strict'
// @ts-ignore Node built-in
import { Buffer } from 'node:buffer'
// @ts-ignore Node built-in
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import test from 'node:test'
// @ts-ignore Node built-in
import { fileURLToPath } from 'node:url'
import { mockHost, mountWorker } from 'orca/testing'
import { createWorker } from './worker.ts'
import { DEFAULT_GROUPS, defaultModelConfig } from './queue-core.ts'
import {
  buildOutboxAlert,
  emptyOutboxAlert,
  formatOutboxEventTypeZh,
  formatOutboxSummaryHeadline,
  shouldTriggerOutboxAlert
} from './outbox-alert.ts'
import type { KernelOutboxItem, KernelOutboxSummary } from './kernel-client.ts'
import { CANVAS_STATE_BYTE_LIMIT } from './canvas-snapshot.ts'

const ORCA_RPC_FRAME_LIMIT = 262_144

function makeOutboxKernel(options: {
  outboxSummary?: KernelOutboxSummary | null
  outboxItems?: KernelOutboxItem[]
  outboxRouteStatus?: number
  healthPath?: '/health' | '/api/health'
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pq-outbox-'))
  const configPath = join(dir, 'client.json')
  writeFileSync(configPath, JSON.stringify({ url: 'http://127.0.0.1:7420', token: 'test-token' }), 'utf8')
  const seen: string[] = []
  let summary: KernelOutboxSummary | null | undefined = options.outboxSummary
  let items: KernelOutboxItem[] = [...(options.outboxItems ?? [])]
  const healthPath = options.healthPath ?? '/health'

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const route = `${method} ${url.pathname}${url.search}`
    seen.push(route)

    if (method === 'GET' && url.pathname === '/health') {
      if (healthPath !== '/health') return new Response('not found', { status: 404 })
      return Response.json({
        status: 'ok',
        now: '2026-12-26T10:00:00.000Z',
        activeTasks: 1,
        pendingDecisions: 0,
        ...(summary ? { outbox: summary } : {})
      })
    }
    if (method === 'GET' && url.pathname === '/api/health') {
      return Response.json({
        status: 'ok',
        now: '2026-12-26T10:00:00.000Z',
        activeTasks: 1,
        pendingDecisions: 0,
        ...(summary ? { outbox: summary } : {})
      })
    }
    if (method === 'GET' && url.pathname === '/api/projects') {
      return Response.json({
        projects: [{ id: 'proj-alpha', name: 'Alpha', repoPath: '/repos/alpha', status: 'active', createdAt: 1, updatedAt: 2 }]
      })
    }
    if (method === 'GET' && url.pathname === '/api/tasks') {
      return Response.json({
        tasks: [{ id: 'task-1', projectId: 'proj-alpha', title: '核心任务', status: 'running', priority: 1, queueOrder: 1, createdAt: 10, updatedAt: 20 }]
      })
    }
    if (method === 'GET' && url.pathname === '/api/decisions') return Response.json({ decisions: [] })
    if (method === 'GET' && url.pathname === '/api/events') return Response.json({ events: [] })
    if (method === 'GET' && url.pathname === '/api/collisions') return Response.json({ collisions: [] })
    if (method === 'GET' && url.pathname === '/api/status') return new Response('not found', { status: 404 })

    if (method === 'GET' && url.pathname === '/api/outbox') {
      if (options.outboxRouteStatus === 404) return new Response('not found', { status: 404 })
      return Response.json({ summary: summary ?? emptyOutboxAlert(), items })
    }
    if (method === 'POST' && url.pathname === '/api/outbox/replay-dead') {
      if (options.outboxRouteStatus === 404) return new Response('not found', { status: 404 })
      const deadIds = items.filter(i => i.status === 'dead').map(i => i.id)
      items = items.filter(i => i.status !== 'dead')
      summary = summary ? { ...summary, deadCount: 0, oldestPendingAgeMs: 0, lastError: null, lastErrorCode: null } : summary
      return Response.json({ ok: true, replayed: deadIds.length, ids: deadIds })
    }
    const itemReplay = url.pathname.match(/^\/api\/outbox\/(\d+)\/replay$/)
    if (method === 'POST' && itemReplay) {
      if (options.outboxRouteStatus === 404) return new Response('not found', { status: 404 })
      const id = Number(itemReplay[1])
      const hit = items.find(i => i.id === id)
      items = items.filter(i => i.id !== id)
      if (summary && hit?.status === 'dead') {
        summary = { ...summary, deadCount: Math.max(0, summary.deadCount - 1) }
      }
      return Response.json({ ok: true, replayed: hit ? 1 : 0, ids: hit ? [id] : [] })
    }
    return new Response('not found', { status: 404 })
  }

  return {
    configPath,
    seen,
    fetcher,
    setOutbox(nextSummary: KernelOutboxSummary | null, nextItems: KernelOutboxItem[] = []) {
      summary = nextSummary
      items = [...nextItems]
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}

function makeWorker(kernelFetch: typeof fetch) {
  return createWorker(
    async () => ({}),
    Date.now,
    () => ({ groups: DEFAULT_GROUPS, stages: {}, archived: [] }),
    () => {},
    () => {},
    {
      kernelFetch,
      botMetaLoader: name => ({ name, exists: name === '项目', agent: 'antigravity' }),
      modelConfigLoader: () => ({ config: defaultModelConfig() }),
      modelConfigSaver: () => {},
      catalogLoader: async () => ({ agents: [], synced: true, fetchedAt: 0 }),
      botLaunchLoader: async () => null
    }
  )
}

test('outboxAlert 阈值与文案：健康不告警、滞留 >=60s 或 deadCount>0 告警、最多保留 5 条精简条目', () => {
  assert.equal(shouldTriggerOutboxAlert(null), false)
  assert.equal(shouldTriggerOutboxAlert({ deadCount: 0, oldestPendingAgeMs: 59_999 }), false)
  assert.equal(shouldTriggerOutboxAlert({ deadCount: 0, oldestPendingAgeMs: 60_000 }), true)
  assert.equal(shouldTriggerOutboxAlert({ deadCount: 1, oldestPendingAgeMs: 0 }), true)

  const sampleItems: KernelOutboxItem[] = Array.from({ length: 8 }, (_, idx) => ({
    id: idx + 1,
    eventId: `ev-${idx + 1}`,
    entityKey: `task-${idx + 1}`,
    eventType: idx === 0 ? 'task.completed' : idx === 1 ? 'task.failed' : 'decision.opened',
    target: 'bot:项目',
    channel: 'home',
    status: 'dead',
    attempts: 5,
    maxAttempts: 5,
    nextAttemptAt: '2026-12-26T10:05:00Z',
    lastError: 'x'.repeat(300),
    lastErrorCode: 'ENOENT_BINARY',
    createdAt: '2026-12-26T10:00:00Z',
    taskId: `task-${idx + 1}`,
    projectId: 'proj-alpha',
    decisionId: null,
    title: '任务标题-' + '长'.repeat(200)
  }))

  const alert = buildOutboxAlert(
    {
      enabled: true,
      pendingCount: 1,
      sendingCount: 0,
      deadCount: 2,
      oldestPendingAgeMs: 180_000,
      lastError: 'E'.repeat(400),
      lastErrorCode: 'ENOENT_BINARY',
      lastSuccessAt: null
    },
    sampleItems
  )
  assert.equal(alert.shouldAlert, true)
  assert.equal(alert.items.length, 5)
  assert.ok(alert.items[0].title.length <= 120)
  assert.ok((alert.items[0].lastError?.length ?? 0) <= 200)
  assert.ok((alert.lastError?.length ?? 0) <= 240)
  assert.equal(formatOutboxSummaryHeadline(alert), '通知通道异常：2 条死信 · 1 条待发 · 最长滞留 3 分钟')
  assert.equal(formatOutboxEventTypeZh('task.completed'), '完工')
  assert.equal(formatOutboxEventTypeZh('task.failed'), '失败')
  assert.equal(formatOutboxEventTypeZh('decision.opened'), '待拍板')
})

test('worker 集成：健康时零额外 /api/outbox 请求；死信/滞留拉取详情并支持 replayItem 与 replayDead；旧版内核优雅降级', async () => {
  // 1. Healthy kernel -> zero /api/outbox requests
  const healthy = makeOutboxKernel({
    outboxSummary: {
      enabled: true, pendingCount: 1, sendingCount: 0, deadCount: 0,
      oldestPendingAgeMs: 12_000, lastError: null, lastErrorCode: null, lastSuccessAt: '2026-12-26T09:59:50Z'
    }
  })
  const host1 = mockHost({ settings: { dataSourceMode: 'kernel', kernelConfigPath: healthy.configPath, stallWatchMode: 'off' } })
  const w1 = await mountWorker(makeWorker(healthy.fetcher), { host: host1 })
  try {
    await w1.request('queue.refresh')
    const qState = await w1.request('queue.getState')
    const cState = await w1.request('canvas.getState')
    assert.equal(qState.outboxAlert?.shouldAlert, false)
    assert.equal(cState.outboxAlert?.shouldAlert, false)
    assert.equal(healthy.seen.some(r => r.includes('/api/outbox')), false)
  } finally {
    await w1.deactivate()
    healthy.cleanup()
  }

  // 2. Alerting kernel (served via /api/health fallback) + replayItem + replayDead + RPC frame byte budget
  const alerting = makeOutboxKernel({
    healthPath: '/api/health',
    outboxSummary: {
      enabled: true, pendingCount: 1, sendingCount: 0, deadCount: 2,
      oldestPendingAgeMs: 185_000, lastError: 'spawn orca ENOENT', lastErrorCode: 'ENOENT_BINARY', lastSuccessAt: null
    },
    outboxItems: [
      {
        id: 101, eventId: 'ev-101', entityKey: 't-1', eventType: 'task.completed', target: 'bot:项目', channel: 'home',
        status: 'dead', attempts: 5, maxAttempts: 5, nextAttemptAt: '2026-12-26T10:05:00Z',
        lastError: 'ENOENT_BINARY', lastErrorCode: 'ENOENT_BINARY', createdAt: '2026-12-26T09:57:00Z',
        taskId: 'task-1', projectId: 'proj-alpha', decisionId: null, title: '主线交付任务'
      },
      {
        id: 102, eventId: 'ev-102', entityKey: 't-2', eventType: 'task.failed', target: 'bot:项目', channel: 'home',
        status: 'dead', attempts: 5, maxAttempts: 5, nextAttemptAt: '2026-12-26T10:05:00Z',
        lastError: 'timeout', lastErrorCode: 'ETIMEDOUT', createdAt: '2026-12-26T09:58:00Z',
        taskId: 'task-2', projectId: 'proj-alpha', decisionId: null, title: '失败告警任务'
      }
    ]
  })
  const host2 = mockHost({ settings: { dataSourceMode: 'kernel', kernelConfigPath: alerting.configPath, stallWatchMode: 'off' } })
  const w2 = await mountWorker(makeWorker(alerting.fetcher), { host: host2 })
  try {
    await w2.request('queue.refresh')
    const qState = await w2.request('queue.getState')
    const cState = await w2.request('canvas.getState')
    assert.equal(qState.outboxAlert?.shouldAlert, true)
    assert.equal(qState.outboxAlert?.deadCount, 2)
    assert.equal(qState.outboxAlert?.items.length, 2)
    assert.equal(cState.outboxAlert?.shouldAlert, true)
    assert.equal(cState.outboxAlert?.items.length, 2)
    assert.ok(alerting.seen.some(r => r === 'GET /api/outbox?status=pending%2Csending%2Cdead&limit=5'))

    // Verify RPC snapshot payload sizes stay far below Orca 256 KiB frame limit
    const queueBytes = Buffer.byteLength(JSON.stringify(qState), 'utf8')
    const canvasBytes = Buffer.byteLength(JSON.stringify(cState), 'utf8')
    assert.ok(queueBytes < CANVAS_STATE_BYTE_LIMIT && queueBytes < ORCA_RPC_FRAME_LIMIT, `queue bytes=${queueBytes}`)
    assert.ok(canvasBytes < CANVAS_STATE_BYTE_LIMIT && canvasBytes < ORCA_RPC_FRAME_LIMIT, `canvas bytes=${canvasBytes}`)

    // Single item replay
    const single = await w2.request('outbox.replayItem', { id: 101 })
    assert.equal(single.ok, true)
    assert.equal(single.replayed, 1)
    assert.deepEqual(single.ids, [101])
    assert.equal(single.outboxAlert.deadCount, 1)

    // Bulk dead replay
    const bulk = await w2.request('outbox.replayDead', undefined)
    assert.equal(bulk.ok, true)
    assert.equal(bulk.replayed, 1)
    assert.deepEqual(bulk.ids, [102])
    assert.equal(bulk.outboxAlert.shouldAlert, false)

    const afterQueue = await w2.request('queue.getState')
    assert.equal(afterQueue.outboxAlert?.shouldAlert, false)
  } finally {
    await w2.deactivate()
    alerting.cleanup()
  }

  // 3. Legacy kernel without outbox field & 404 on /api/outbox degrades cleanly without error
  const legacy = makeOutboxKernel({ outboxSummary: null, outboxRouteStatus: 404 })
  const host3 = mockHost({ settings: { dataSourceMode: 'kernel', kernelConfigPath: legacy.configPath, stallWatchMode: 'off' } })
  const w3 = await mountWorker(makeWorker(legacy.fetcher), { host: host3 })
  try {
    await w3.request('queue.refresh')
    const qState = await w3.request('queue.getState')
    const cState = await w3.request('canvas.getState')
    assert.equal(qState.kernelStatus?.connected, true)
    assert.equal(qState.outboxAlert?.shouldAlert, false)
    assert.equal(cState.outboxAlert?.shouldAlert, false)
    assert.equal(qState.warnings.length, 0)
  } finally {
    await w3.deactivate()
    legacy.cleanup()
  }
})

test('ADR-19 仓库净化守卫：已删除插件事件转发器且全代码库零个人 Bot 耦合残留', () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  assert.equal(existsSync(join(repoRoot, 'src', 'kernel-forward.ts')), false)
  assert.equal(existsSync(join(repoRoot, 'src', 'kernel-forward.test.ts')), false)

  const forbiddenTarget = ['bot', 'UT'].join(':')
  const scanDirs = [join(repoRoot, 'src'), join(repoRoot, 'docs')]
  const hits: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'archive' || entry.name === 'fixtures') continue
        walk(full)
      } else if (/\.(ts|tsx|html|css|md|json)$/i.test(entry.name)) {
        const text = readFileSync(full, 'utf8')
        if (text.includes(forbiddenTarget)) hits.push(full)
      }
    }
  }
  for (const dir of scanDirs) walk(dir)
  assert.deepEqual(hits, [])
})
