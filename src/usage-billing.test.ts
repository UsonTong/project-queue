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
  aggregateTaskStageShares, formatDurationMs, formatPct, formatRoundLabel, formatTokenSharePct,
  resolveTokenShare, stepAnomalyTags, stripCostFieldsFromExport, usageRoleLabel,
  usageSourceMeta, usageStageColorClass, usageStageLabel, usageStatusMeta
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

test('旧版内核 404 与离线模式优雅降级，不报错不落空文件', async () => {
  const kernel = fakeKernel()
  const reportDir = mkdtempSync(join(tmpdir(), 'pq-usage-404-'))
  try {
    const baseFetch = kernel.fetcher
    const fetch404: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/usage') || url.pathname.startsWith('/api/analytics/usage')) {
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
    } finally { await w.deactivate() }
  } finally {
    rmSync(reportDir, { recursive: true, force: true })
    kernel.cleanup()
  }
})

test('分步 Token 瀑布与 tokenShare 解析、诚实来源标签、异常检测且不携带费用字段', async () => {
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
              token_share: 0.365, cost_usd: 0.045, cost_cny: 0.326, source: 'native'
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
              source: 'unknown'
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
      assert.equal(s1.tokenShare, 0.365)
      assert.equal('costUsd' in s1, false)
      assert.equal('costCny' in s1, false)
      assert.equal(s1.durationMs, 42500)
      assert.equal(s1.toolCalls, 14)
      assert.equal(s1.commandCalls, 5)
      assert.equal(s1.source, 'native')
      assert.deepEqual(stepAnomalyTags(s1), [])

      const s2 = res.steps[1]
      assert.equal(s2.uncachedInputTokens, 28000)
      assert.equal(s2.tokenShare, undefined)
      assert.equal('costUsd' in s2, false)
      assert.equal('costCny' in s2, false)
      assert.deepEqual(stepAnomalyTags(s2), ['审查二次驳回', '高返工', '高未缓存'])

      assert.equal(res.totals?.steps, 3)
      assert.equal(res.totals?.reworkCount, 1)
      assert.equal(res.totals?.inputTokens, 55000)
      assert.equal(res.totals?.cacheReadTokens, 18000)
      assert.equal(res.totals?.outputTokens, 8000)
      assert.equal(res.totals?.totalTokens, 63000)
      assert.equal('costUsd' in (res.totals ?? {}), false)
      assert.equal('costCny' in (res.totals ?? {}), false)
      assert.equal(res.anomalies.length, 1)

      // Stage aggregation & fallback share
      const stages = aggregateTaskStageShares(res.steps, res.totals?.totalTokens)
      assert.equal(stages[0].key, 'rework')
      assert.equal(formatTokenSharePct(undefined, stages[0].totalTokens, 63000), '54.0%')
      assert.equal(stages[1].key, 'coding')
      assert.equal(formatTokenSharePct(stages[1].share, 0, 0), '36.5%')
      assert.equal(usageStageColorClass('planning'), 'stg-plan')
      assert.equal(usageStageColorClass('failover'), 'stg-handoff')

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
    } finally { await w.deactivate() }
  } finally {
    kernel.cleanup()
  }
})

test('tokenShare 兜底与零总量安全防护（绝不出现 NaN%）', () => {
  assert.equal(resolveTokenShare(0.423, 100, 1000), 0.423)
  assert.equal(formatTokenSharePct(0.423, 100, 1000), '42.3%')
  assert.equal(formatTokenSharePct(undefined, 250, 1000), '25.0%')
  assert.equal(formatTokenSharePct(undefined, 0, 0), '0%')
  assert.equal(formatTokenSharePct(undefined, 100, 0), '0%')
  assert.equal(formatTokenSharePct(Number.NaN, 0, 0), '0%')
  assert.equal(formatTokenSharePct(42.3, 0, 0), '42.3%')
  assert.equal(formatTokenSharePct(-0.2, 0, 100), '0%')

  const zeroStages = aggregateTaskStageShares([
    { stage: 'plan', inputTokens: 0, cacheReadTokens: 0, uncachedInputTokens: 0, outputTokens: 0, totalTokens: 0, source: 'unknown' },
    { stage: 'coding', inputTokens: 0, cacheReadTokens: 0, uncachedInputTokens: 0, outputTokens: 0, totalTokens: 0, source: 'unknown' }
  ], 0)
  assert.equal(zeroStages.length, 2)
  assert.equal(zeroStages.every(s => s.share === 0 && Number.isFinite(s.share)), true)
})

test('环节/角色/模型/Top 任务分析参数透传与 CSV/JSON 导出自动剔除残留价格列', async () => {
  const kernel = fakeKernel()
  const reportDir = mkdtempSync(join(tmpdir(), 'pq-usage-export-'))
  const seenUrls: string[] = []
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
              cacheHitRate: 0.75, tokenShare: 0.609, costUsd: 0.2, costCny: 1.45, costShare: 0.57
            },
            {
              key: 'rework', runs: 3, failures: 2, rejects: 1, avgDurationMs: 48000,
              inputTokens: 40000, cacheReadTokens: 15000, outputTokens: 5000, totalTokens: 45000,
              cacheHitRate: 0.375, costUsd: 0.15, costCny: 1.09, costShare: 0.43
            }
          ],
          byRole: [
            {
              key: 'backend', runs: 8, failures: 2, avgDurationMs: 38000,
              inputTokens: 100000, cacheReadTokens: 60000, outputTokens: 15000, totalTokens: 115000,
              cacheHitRate: 0.6, tokenShare: 1
            }
          ],
          byModel: [
            {
              key: 'gpt-5-codex', runs: 8, failures: 2, avgDurationMs: 38000,
              inputTokens: 100000, cacheReadTokens: 60000, outputTokens: 15000, totalTokens: 115000,
              cacheHitRate: 0.6, tokenShare: 1
            }
          ],
          byProject: [],
          topTasks: [
            { taskId: 'task-top-1', title: '高消耗重构任务', projectId: 'proj-a', runs: 5, reworkCount: 2, totalTokens: 80000, token_share: 0.696, costUsd: 0.25, costCny: 1.81 }
          ],
          anomalies: [{ message: '返工 Token 占比达 39.1%' }]
        })
      }
      if (url.pathname === '/api/analytics/usage/export') {
        const fmt = url.searchParams.get('format')
        if (fmt === 'csv') {
          return new Response('taskId,title,stage,totalTokens,costUsd,cost_cny,costShare,费用\ntask-1,"重构,核心",coding,12000,0.05,0.36,0.8,0.36\ntask-2,审查,review,3000,0.01,0.07,0.2,0.07\n', {
            status: 200,
            headers: { 'Content-Type': 'text/csv; charset=utf-8' }
          })
        }
        return new Response(JSON.stringify({
          steps: [
            { taskId: 'task-1', stage: 'coding', totalTokens: 12000, costUsd: 0.05, cost_cny: 0.36 },
            { taskId: 'task-2', stage: 'verify', totalTokens: 2000, costShare: 0.2 },
            { taskId: 'task-3', stage: 'review', totalTokens: 1000, price: 1.5 }
          ]
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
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
      const a = await w.request('canvas.getUsageAnalytics', { range: '7d', projectId: 'proj-a', stage: 'coding', recalc: true })
      assert.equal(a.supported, true)
      assert.equal(a.byStage.length, 2)
      assert.equal(a.byStage[0].tokenShare, 0.609)
      assert.equal('costUsd' in a.byStage[0], false)
      assert.equal('costShare' in a.byStage[0], false)
      assert.equal('costUsd' in (a.summary ?? {}), false)
      assert.equal(a.topTasks[0].taskId, 'task-top-1')
      assert.equal(a.topTasks[0].tokenShare, 0.696)
      assert.equal('costCny' in a.topTasks[0], false)

      const lastAnalytics = seenUrls.find(u => u.startsWith('/api/analytics/usage?'))!
      assert.match(lastAnalytics, /since=/)
      assert.match(lastAnalytics, /projectId=proj-a/)
      assert.match(lastAnalytics, /stage=coding/)
      assert.match(lastAnalytics, /recalc=1/)

      // Export CSV (prepends UTF-8 BOM, strips cost/price columns, preserves quoted commas)
      const csvRes = await w.request('canvas.exportUsage', { format: 'csv', range: 'today' })
      assert.equal(csvRes.supported, true)
      assert.equal(csvRes.rows, 2)
      assert.equal(csvRes.filename, 'token-usage-20261219-213005.csv')
      assert.equal(csvRes.path, join(reportDir, 'token-usage-20261219-213005.csv'))
      const diskCsv = readFileSync(csvRes.path!, 'utf8')
      assert.equal(diskCsv.startsWith('\uFEFF'), true)
      assert.equal(diskCsv.includes('costUsd'), false)
      assert.equal(diskCsv.includes('cost_cny'), false)
      assert.equal(diskCsv.includes('costShare'), false)
      assert.equal(diskCsv.includes('费用'), false)
      assert.match(diskCsv, /task-1,"重构,核心",coding,12000/)

      // Export JSON (strips cost/price fields recursively)
      const jsonRes = await w.request('canvas.exportUsage', { format: 'json', range: 'all' })
      assert.equal(jsonRes.supported, true)
      assert.equal(jsonRes.rows, 3)
      assert.equal(jsonRes.filename, 'token-usage-20261219-213005.json')
      const diskJson = JSON.parse(readFileSync(jsonRes.path!, 'utf8'))
      assert.equal(diskJson.steps.length, 3)
      assert.equal('costUsd' in diskJson.steps[0], false)
      assert.equal('cost_cny' in diskJson.steps[0], false)
      assert.equal('costShare' in diskJson.steps[1], false)
      assert.equal('price' in diskJson.steps[2], false)

      // Direct helper check
      const cleanCsv = stripCostFieldsFromExport('csv', 'a,b,cost_usd\n1,2,0.5\n')
      assert.equal(cleanCsv, 'a,b\n1,2\n')
    } finally { await w.deactivate() }
  } finally {
    rmSync(reportDir, { recursive: true, force: true })
    kernel.cleanup()
  }
})

test('UI 与代码守卫：彻底移除价格/单价系统，保留四层核对并突出环节 Token 占比', () => {
  const monitorSrc = readFileSync(new URL('./token-monitor.tsx', import.meta.url), 'utf8')
  const canvasSrc = readFileSync(new URL('./canvas.tsx', import.meta.url), 'utf8')
  const workerSrc = readFileSync(new URL('./worker.ts', import.meta.url), 'utf8')
  const clientSrc = readFileSync(new URL('./kernel-client.ts', import.meta.url), 'utf8')
  const protocolSrc = readFileSync(new URL('./protocol.ts', import.meta.url), 'utf8')
  const formatSrc = readFileSync(new URL('./usage-format.ts', import.meta.url), 'utf8')
  const cssSrc = readFileSync(new URL('./canvas.css', import.meta.url), 'utf8')

  // Preserve 4-layer CC Switch reconciliation intact
  for (const label of ['全部请求', '任务已匹配', '仅项目', '仅 Bot 或工作区', '未知', '四层核对']) {
    assert.ok(monitorSrc.includes(label), `token-monitor.tsx missing ${label}`)
  }
  // Stage share is default and prominently displayed
  assert.ok(monitorSrc.includes("useState<MonitorTab>('stage')"), 'token-monitor.tsx should default to stage tab')
  for (const label of ['各环节 Token 用量占比', '按环节', '按角色', '按模型', 'Top 任务', '导出 CSV', '导出 JSON', 'canvas.getUsageAnalytics', 'canvas.exportUsage']) {
    assert.ok(monitorSrc.includes(label), `token-monitor.tsx missing ${label}`)
  }
  for (const label of ['分步 Token 瀑布与占比', '本任务各环节 Token 占比汇总', '占本任务', 'canvas.getTaskUsage']) {
    assert.ok(canvasSrc.includes(label), `canvas.tsx missing ${label}`)
  }

  // Zero pricing/cost leftovers
  const forbidden = ['costUsd', 'costCny', 'cost_usd', 'cost_cny', 'costShare', 'formatUsd', 'formatCny', 'getPricing', 'savePricing', 'PricingModal', '单价设置', '/api/pricing', 'pricingModalCard', 'wfCost']
  for (const [name, src] of [
    ['token-monitor.tsx', monitorSrc],
    ['canvas.tsx', canvasSrc],
    ['worker.ts', workerSrc],
    ['kernel-client.ts', clientSrc],
    ['protocol.ts', protocolSrc],
    ['usage-format.ts', formatSrc],
    ['canvas.css', cssSrc]
  ] as const) {
    for (const token of forbidden) {
      assert.equal(src.includes(token), false, `${name} still contains forbidden pricing symbol: ${token}`)
    }
  }
})
