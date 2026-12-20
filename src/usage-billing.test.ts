// @ts-ignore Node built-in
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { randomUUID } from 'node:crypto'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createWorker } from './worker.ts'
import { defaultModelConfig, emptySources } from './queue-core.ts'
import {
  formatCny, formatDurationMs, formatPct, formatRoundLabel, formatUsd,
  stepAnomalyTags, usageRoleLabel, usageSourceMeta, usageStageLabel, usageStatusMeta
} from './usage-format.ts'

function fakeKernel() {
  const root = mkdtempSync(join(tmpdir(), 'pq-usage-kernel-'))
  const kernelConfigPath = join(root, 'client.json')
  const token = randomUUID()
  writeFileSync(kernelConfigPath, JSON.stringify({ url: 'http://127.0.0.1:7420', token }), 'utf8')
  const settings = { kernelConfigPath }
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/health') {
      return Response.json({ status: 'ok', now: new Date().toISOString(), activeTasks: 1, pendingDecisions: 0 })
    }
    if (url.pathname === '/api/projects') {
      return Response.json({ projects: [{ id: 'proj-a', name: 'alpha', repoPath: '/repos/alpha', status: 'active', createdAt: 1, updatedAt: 2 }] })
    }
    if (url.pathname === '/api/tasks') {
      return Response.json({ tasks: [{ id: 'task-1', projectId: 'proj-a', title: 'T1', status: 'running', priority: 1, queueOrder: 1, createdAt: 1, updatedAt: 2 }] })
    }
    if (url.pathname === '/api/decisions') return Response.json({ decisions: [] })
    if (url.pathname === '/api/events') return Response.json({ events: [] })
    if (url.pathname === '/api/collisions') return Response.json({ collisions: [] })
    return new Response(null, { status: 404 })
  }
  return {
    settings,
    fetcher,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

test('UT-352 旧版内核 404 与离线模式优雅降级，不报错不落空文件', async () => {
  const kernel = fakeKernel()
  const reportDir = mkdtempSync(join(tmpdir(), 'pq-usage-404-'))
  try {
    const baseFetch = kernel.fetcher
    const fetch404: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (
        url.pathname.endsWith('/usage') ||
        url.pathname.startsWith('/api/analytics/usage') ||
        url.pathname === '/api/pricing'
      ) {
        return new Response(null, { status: 404 })
      }
      return baseFetch(input, init)
    }
    const host = mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel', stallWatchMode: 'off' } })
    const worker = createWorker(async () => emptySources(), Date.now, () => ({ groups: [], stages: {}, archived: [] }), () => {}, () => {}, {
      kernelFetch: fetch404,
      usageReportDir: reportDir,
      modelConfigLoader: () => ({ config: defaultModelConfig() }),
      modelConfigSaver: () => {}
    })
    const w = await mountWorker(worker, { host })
    try {
      const taskUsage = await w.request('canvas.getTaskUsage', { taskId: 'task-1' })
      assert.equal(taskUsage.supported, false)
      assert.deepEqual(taskUsage.steps, [])
      assert.deepEqual(taskUsage.anomalies, [])

      const analytics = await w.request('canvas.getUsageAnalytics', { range: '7d' })
      assert.equal(analytics.supported, false)
      assert.deepEqual(analytics.byStage, [])
      assert.deepEqual(analytics.byRole, [])
      assert.deepEqual(analytics.byModel, [])
      assert.deepEqual(analytics.topTasks, [])

      const expCsv = await w.request('canvas.exportUsage', { format: 'csv', range: '7d' })
      assert.equal(expCsv.supported, false)
      assert.deepEqual(readdirSync(reportDir), [])

      const pricing = await w.request('canvas.getPricing', undefined)
      assert.equal(pricing.supported, false)

      const saved = await w.request('canvas.savePricing', {
        version: 1,
        usdToCny: 7.25,
        defaultMultiplier: 1,
        models: { 'gpt-5': { inputPer1M: 1.5, cacheReadPer1M: 0.2, outputPer1M: 6 } }
      })
      assert.equal(saved.supported, false)
    } finally { await w.deactivate() }
  } finally {
    rmSync(reportDir, { recursive: true, force: true })
    kernel.cleanup()
  }
})

test('UT-352 分步 Token 瀑布账单数据结构、诚实来源标签与异常检测', async () => {
  const kernel = fakeKernel()
  try {
    const baseFetch = kernel.fetcher
    const customFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/tasks/task-wf-1/usage') {
        return Response.json({
          taskId: 'task-wf-1',
          steps: [
            {
              id: 's1', seq: 1, stage: 'coding', round: 1, totalRounds: 2, role: 'backend',
              model: 'gpt-5-codex', effort: 'high', status: 'passed', duration_ms: 42500,
              tool_calls: 14, command_calls: 5,
              input_tokens: 20000, cache_read_tokens: 16000, output_tokens: 3000,
              cost_usd: 0.045, cost_cny: 0.326, source: 'native'
            },
            {
              id: 's2', seq: 2, stage: 'rework', round: 2, totalRounds: 2, role: 'backend',
              model: 'claude-sonnet-4', status: 'rejected', durationMs: 68000,
              toolCalls: 9, commandCalls: 3,
              inputTokens: 30000, cacheReadTokens: 2000, outputTokens: 4000,
              costUsd: 0.12, costCny: 0.87, source: 'cc_switch', anomalies: ['审查二次驳回']
            },
            {
              id: 's3', seq: 3, stage: 'review', round: 1, role: 'reviewer',
              model: 'gemini-pro', status: 'approved', durationMs: 12000,
              inputTokens: 5000, cacheReadTokens: 0, outputTokens: 1000,
              costUsd: 0.01, costCny: 0.0725, source: 'unknown'
            }
          ],
          anomalies: [{ code: 'HIGH_REWORK', level: 'warn', message: '返工次数达到 2 轮' }]
        })
      }
      return baseFetch(input, init)
    }
    const host = mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel', stallWatchMode: 'off' } })
    const worker = createWorker(async () => emptySources(), Date.now, () => ({ groups: [], stages: {}, archived: [] }), () => {}, () => {}, {
      kernelFetch: customFetch,
      modelConfigLoader: () => ({ config: defaultModelConfig() }),
      modelConfigSaver: () => {}
    })
    const w = await mountWorker(worker, { host })
    try {
      const res = await w.request('canvas.getTaskUsage', { taskId: 'task-wf-1' })
      assert.equal(res.supported, true)
      assert.equal(res.taskId, 'task-wf-1')
      assert.equal(res.steps.length, 3)

      const s1 = res.steps[0]
      assert.equal(s1.inputTokens, 20000)
      assert.equal(s1.cacheReadTokens, 16000)
      assert.equal(s1.uncachedInputTokens, 4000)
      assert.equal(s1.totalTokens, 23000)
      assert.equal(s1.durationMs, 42500)
      assert.equal(s1.toolCalls, 14)
      assert.equal(s1.commandCalls, 5)
      assert.equal(s1.source, 'native')
      assert.deepEqual(stepAnomalyTags(s1), [])

      const s2 = res.steps[1]
      assert.equal(s2.uncachedInputTokens, 28000)
      assert.deepEqual(stepAnomalyTags(s2), ['审查二次驳回', '高返工', '高未缓存'])

      assert.equal(res.totals?.steps, 3)
      assert.equal(res.totals?.reworkCount, 1)
      assert.equal(res.totals?.inputTokens, 55000)
      assert.equal(res.totals?.cacheReadTokens, 18000)
      assert.equal(res.totals?.outputTokens, 8000)
      assert.equal(res.totals?.totalTokens, 63000)
      assert.equal(res.anomalies.length, 1)

      // Formatting & honest source labels
      assert.equal(usageStageLabel('coding'), '编码')
      assert.equal(usageStageLabel('review'), '独立审查')
      assert.equal(usageStageLabel('handoff'), '换家')
      assert.equal(usageRoleLabel('planner'), '规划师')
      assert.equal(usageSourceMeta('native').label, '原生真实')
      assert.equal(usageSourceMeta('cc_switch').label, 'CC Switch')
      assert.equal(usageSourceMeta('unknown').label, '未知')
      assert.equal(usageStatusMeta('rejected').label, '驳回')
      assert.equal(formatRoundLabel(1, 2), '#1/2')
      assert.equal(formatDurationMs(42500), '43s')
      assert.equal(formatPct(0.8), '80.0%')
      assert.equal(formatUsd(0.045), '$0.045')
      assert.equal(formatCny(0.87), '¥0.87')
    } finally { await w.deactivate() }
  } finally {
    kernel.cleanup()
  }
})

test('UT-352 环节/角色/模型回溯分析参数透传、单价校验保存广播与 CSV/JSON 导出落盘', async () => {
  const kernel = fakeKernel()
  const reportDir = mkdtempSync(join(tmpdir(), 'pq-usage-export-'))
  const seenUrls: string[] = []
  let savedPayload: unknown = null
  const fixedNow = new Date(2026, 11, 19, 21, 30, 5).getTime()
  try {
    const baseFetch = kernel.fetcher
    const customFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      seenUrls.push(url.pathname + url.search)
      if (url.pathname === '/api/analytics/usage') {
        return Response.json({
          summary: {
            runs: 12, tasks: 4, failures: 2, reworkCount: 3,
            inputTokens: 100000, cacheReadTokens: 60000, uncachedInputTokens: 40000,
            outputTokens: 15000, totalTokens: 115000, cacheHitRate: 0.6,
            costUsd: 0.35, costCny: 2.54
          },
          byStage: [
            {
              key: 'coding', runs: 5, failures: 0, avgDurationMs: 32000,
              inputTokens: 60000, cacheReadTokens: 45000, outputTokens: 10000, totalTokens: 70000,
              cacheHitRate: 0.75, costUsd: 0.2, costCny: 1.45, tokenShare: 0.61, costShare: 0.57
            },
            {
              key: 'rework', runs: 3, failures: 2, rejects: 1, avgDurationMs: 48000,
              inputTokens: 40000, cacheReadTokens: 15000, outputTokens: 5000, totalTokens: 45000,
              cacheHitRate: 0.375, costUsd: 0.15, costCny: 1.09, tokenShare: 0.39, costShare: 0.43
            }
          ],
          byRole: [
            {
              key: 'backend', runs: 8, failures: 2, avgDurationMs: 38000,
              inputTokens: 100000, cacheReadTokens: 60000, outputTokens: 15000, totalTokens: 115000,
              cacheHitRate: 0.6, costUsd: 0.35, costCny: 2.54
            }
          ],
          byModel: [
            {
              key: 'gpt-5-codex', runs: 8, failures: 2, avgDurationMs: 38000,
              inputTokens: 100000, cacheReadTokens: 60000, outputTokens: 15000, totalTokens: 115000,
              cacheHitRate: 0.6, costUsd: 0.35, costCny: 2.54
            }
          ],
          byProject: [],
          topTasks: [
            { taskId: 'task-top-1', title: '高成本重构任务', projectId: 'proj-a', runs: 5, reworkCount: 2, totalTokens: 80000, costUsd: 0.25, costCny: 1.81 }
          ],
          anomalies: [{ message: '返工成本占比达 43%' }]
        })
      }
      if (url.pathname === '/api/analytics/usage/export') {
        const fmt = url.searchParams.get('format')
        if (fmt === 'csv') {
          return new Response('taskId,stage,totalTokens\ntask-1,coding,12000\ntask-2,review,3000\n', {
            status: 200,
            headers: { 'Content-Type': 'text/csv; charset=utf-8' }
          })
        }
        return new Response(JSON.stringify({ steps: [{ taskId: 'task-1', stage: 'coding' }, { taskId: 'task-2', stage: 'verify' }, { taskId: 'task-3', stage: 'review' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      if (url.pathname === '/api/pricing' && (!init?.method || init.method === 'GET')) {
        return Response.json({
          version: 2,
          usdToCny: 7.25,
          defaultMultiplier: 1,
          models: { 'gpt-5-codex': { inputPer1M: 1.5, cacheReadPer1M: 0.15, outputPer1M: 6, note: '默认' } }
        })
      }
      if (url.pathname === '/api/pricing' && init?.method === 'PUT') {
        savedPayload = JSON.parse(String(init.body))
        return Response.json(savedPayload)
      }
      return baseFetch(input, init)
    }

    const host = mockHost({ settings: { ...kernel.settings, dataSourceMode: 'kernel', stallWatchMode: 'off' } })
    const worker = createWorker(async () => emptySources(), () => fixedNow, () => ({ groups: [], stages: {}, archived: [] }), () => {}, () => {}, {
      kernelFetch: customFetch,
      usageReportDir: reportDir,
      modelConfigLoader: () => ({ config: defaultModelConfig() }),
      modelConfigSaver: () => {}
    })
    const w = await mountWorker(worker, { host })
    try {
      // Analytics query passes since/recalc/filters
      const a = await w.request('canvas.getUsageAnalytics', { range: '7d', projectId: 'proj-a', stage: 'coding', recalc: true })
      assert.equal(a.supported, true)
      assert.equal(a.byStage.length, 2)
      assert.equal(a.byRole.length, 1)
      assert.equal(a.byModel.length, 1)
      assert.equal(a.topTasks[0].taskId, 'task-top-1')
      const lastAnalytics = seenUrls.find(u => u.startsWith('/api/analytics/usage?'))!
      assert.match(lastAnalytics, /since=/)
      assert.match(lastAnalytics, /projectId=proj-a/)
      assert.match(lastAnalytics, /stage=coding/)
      assert.match(lastAnalytics, /recalc=1/)

      // Export CSV (prepends UTF-8 BOM & computes exact data row count)
      const csvRes = await w.request('canvas.exportUsage', { format: 'csv', range: 'today' })
      assert.equal(csvRes.supported, true)
      assert.equal(csvRes.rows, 2)
      assert.equal(csvRes.filename, 'token-usage-20261219-213005.csv')
      assert.equal(csvRes.path, join(reportDir, 'token-usage-20261219-213005.csv'))
      const diskCsv = readFileSync(csvRes.path!, 'utf8')
      assert.equal(diskCsv.startsWith('\uFEFF'), true)
      assert.match(diskCsv, /task-1,coding,12000/)

      // Export JSON
      const jsonRes = await w.request('canvas.exportUsage', { format: 'json', range: 'all' })
      assert.equal(jsonRes.supported, true)
      assert.equal(jsonRes.rows, 3)
      assert.equal(jsonRes.filename, 'token-usage-20261219-213005.json')
      const diskJson = JSON.parse(readFileSync(jsonRes.path!, 'utf8'))
      assert.equal(diskJson.steps.length, 3)

      // Pricing read + validation errors + valid save broadcasts canvas.updated
      const p = await w.request('canvas.getPricing', undefined)
      assert.equal(p.supported, true)
      assert.equal(p.pricing?.usdToCny, 7.25)

      await assert.rejects(
        () => w.request('canvas.savePricing', { version: 2, usdToCny: -1, defaultMultiplier: 1, models: {} }),
        /usdToCny/
      )
      await assert.rejects(
        () => w.request('canvas.savePricing', {
          version: 2, usdToCny: 7.25, defaultMultiplier: 1,
          models: { 'bad-model': { inputPer1M: -2, cacheReadPer1M: 0, outputPer1M: 1 } }
        }),
        /非负数/
      )

      const saveRes = await w.request('canvas.savePricing', {
        version: 2,
        usdToCny: 7.3,
        defaultMultiplier: 0.85,
        models: { 'gpt-5-codex': { inputPer1M: 1.2, cacheReadPer1M: 0.1, outputPer1M: 5, multiplier: 0.9, note: '协议价' } }
      })
      assert.equal(saveRes.supported, true)
      assert.equal((savedPayload as { usdToCny?: number })?.usdToCny, 7.3)
      assert.equal((savedPayload as { defaultMultiplier?: number })?.defaultMultiplier, 0.85)
      assert.ok(w.posts.some(e => e.event === 'canvas.updated' && (e.payload as { reason?: string })?.reason === 'pricing'))
    } finally { await w.deactivate() }
  } finally {
    rmSync(reportDir, { recursive: true, force: true })
    kernel.cleanup()
  }
})

test('UT-352 UI 源码守卫：保留 CC Switch 四层核对并接入瀑布账单/环节分析/单价弹窗/导出按钮', () => {
  const monitorSrc = readFileSync(new URL('./token-monitor.tsx', import.meta.url), 'utf8')
  const canvasSrc = readFileSync(new URL('./canvas.tsx', import.meta.url), 'utf8')
  // Preserve 4-layer CC Switch reconciliation intact
  for (const label of ['全部请求', '任务已匹配', '仅项目', '仅 Bot 或工作区', '未知', '四层核对']) {
    assert.ok(monitorSrc.includes(label), `token-monitor.tsx missing ${label}`)
  }
  for (const label of ['按环节', '按角色', '按模型', 'Top 任务', '单价设置', '导出 CSV', '导出 JSON', 'canvas.getUsageAnalytics', 'canvas.exportUsage']) {
    assert.ok(monitorSrc.includes(label), `token-monitor.tsx missing ${label}`)
  }
  for (const label of ['分步 Token 与价格瀑布账单', 'canvas.getTaskUsage', 'PricingModal', 'canvas.getPricing', 'canvas.savePricing', "payload?.reason === 'pricing'"]) {
    assert.ok(canvasSrc.includes(label), `canvas.tsx missing ${label}`)
  }
})
