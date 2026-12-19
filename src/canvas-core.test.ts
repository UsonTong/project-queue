// @ts-ignore Node built-in
import { readFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { health, reportingFault } from './canvas-health'
import { connections, deliveredId, overflowId, swimlaneConnections, taskId } from './canvas-edges'
import { arrange, CARD_GAP_X, CARD_H, CARD_W, COMPACT_H, computeSafeViewport, FOCUS_H, groupId, LANE_PAD_Y, ZONE_GAP, type FlowNode } from './canvas-layout'
import { aggregate, emptySources, localState } from './queue-core'
import {
  actionsFor, ADHOC_LANE_ID, ADHOC_LANE_NAME, canForceCancelKernelTask, canReprioritizeKernelTask, canvasState,
  CanvasHistory, collapseMicroActions, describeHardDeny, describeTask, HARD_DENY_EXACT_ZH, isBotHomeWorktree,
  isProbeTask, isReadOnlyMicroAction, parseVerdictEvidence, partitionCockpitTasks, resolveTaskWorkflowMode,
  sanitizeReviewSummary, STALL_THRESHOLD_MS, stripAnsi, summarizeDecisionReason, summarizeWaitingNote
} from './canvas-core'
import type { KernelDecision, KernelProject, KernelTask } from './kernel-client'

const now = new Date(2026, 11, 15, 15).getTime()
function project(id: string, repoPath = '/opt/kernel-pilots/' + id): KernelProject {
  return { id, name: id, repoPath, createdAt: 10, updatedAt: 20, status: 'active', execution_environment: 'win-local' }
}
function task(id: string, status: string, projectId = 'halo-sfc'): KernelTask {
  return { id, title: id, projectId, status, createdAt: now - 800000, updatedAt: now - 60000, priority: 0, queueOrder: 0 }
}
const repo = (name: string) => ({ kind: 'git', path: 'C:/Users/SC990785/orca/' + name })
function merge(repos: ReturnType<typeof repo>[], projects: KernelProject[], tasks: KernelTask[]) {
  const ledger = { projects, tasks, decisions: [] }
  const data = { ...emptySources(), repos, items: [{ title: 'halo-sfc 旧任务', status: 'planned', number: 1 }] }
  const result = aggregate(data, localState(), now, () => false, '项目', true, undefined, {}, 2, [],
    { kernel: { ledger, numberFor: () => -1, complete: true } })
  return result.snapshot.projects
}

test('慧印万家跟进模型 401 不代表执行退出，保持原进度时间并遮盖凭据', () => {
  const history = new CanvasHistory()
  const item = { title: '慧印万家', number: 308, __botName: 'UT', status: 'in_progress', createdAt: now - 600000 }
  const read = (text: string, at: number, state = '') => canvasState(
    { tasks: [], decisions: [], projects: [] }, history, now, [], {
      botItems: [{ ...item, wait: { text, at, model: 'model-a' }, links: state ? [{ kind: 'dispatch', state, settledAt: now }] : [] }]
    }).projects[0].tasks[0]
  assert.equal(health(read('完成 1/6', now - 90000)), undefined)
  const fault = '跟进模型 HTTP 401 Authorization: Bearer private-value https://private.invalid'
  const card = read(fault, now - 5000)
  assert.equal(health(card)?.execution, '未知')
  assert.equal(health(card)?.bot, 'UT')
  assert.equal(health(card)?.model, 'model-a')
  assert.equal(health(card)?.at, now - 5000)
  assert.equal(health(card)?.reason, '鉴权失败（401）')
  assert.deepEqual(health(card)?.progress, { text: '完成 1/6', at: now - 90000 })
  assert.ok(!JSON.stringify(card).includes('private'))
  assert.equal(partitionCockpitTasks([card]).healthyRunning.length, 0)
  assert.equal(health(read(fault, now - 5000, 'exited'))?.execution, '已退出')
  const resumed = read('完成 2/6', now)
  assert.equal(reportingFault(resumed), false)
  assert.equal(health(resumed)?.recoveredAt, now)
  assert.equal(health(resumed)?.progress?.text, '完成 2/6')
})

test('旧内核长任务和业务接口 401 不判模型故障，心跳不能代替回报恢复', () => {
  const history = new CanvasHistory()
  const t = task('abcdef12-task', 'running')
  const read = () => canvasState({ projects: [project(t.projectId)], tasks: [t], decisions: [] }, history, now, []).projects[0].tasks[0]
  const emit = (seq: number, eventType: string, payload: unknown) => history.append([{
    seq, eventId: String(seq), eventType, entityId: t.id, taskId: t.id, ts: now - 600000 + seq, payload
  }])
  assert.equal(health(read()), undefined)
  emit(1, 'execution.progress', { message: '订单接口 401 测试通过' })
  assert.equal(health(read()), undefined)
  emit(2, 'execution.progress', { message: '完成 1/6' })
  emit(3, 'autopilot.message_received', { botName: '项目', model: 'model-b', message: '跟进模型 401 sk-secret-value' })
  emit(4, 'lease.heartbeat', {})
  const card = read()
  assert.ok(reportingFault(card))
  assert.equal(health(card)?.execution, '未知')
  assert.equal(health(card)?.progress?.at, now - 599998)
  assert.ok(!JSON.stringify(card).includes('secret-value'))
  emit(5, 'execution.exited', {})
  assert.equal(health(read())?.execution, '已退出')
  emit(6, 'autopilot.message_received', { message: '已完成 2/6' })
  assert.equal(reportingFault(read()), false)
  assert.equal(health(read())?.execution, '已退出')
})

test('工作区 worker 原始余额告警保留进度，等待、旧消息、退出和再次告警均不恢复', () => {
  const history = new CanvasHistory()
  const warning = '⚠ Insufficient account balance'
  const read = (message: string, offset: number, status = 'working') => canvasState(
    { projects: [], tasks: [], decisions: [] }, history, now, [], {
      worktrees: [{ worktreeId: 'wt308', workspaceKind: 'git', repo: 'design', status, bot: 'UT',
        agents: [{ agentType: 'codex', model: 'model-a', taskTitle: '慧印万家', state: status,
          lastAssistantMessage: message, updatedAt: now + offset }] }]
    }).projects[0].tasks[0]
  read('完成 1/6', -9000)
  const failed = read(warning, -7000)
  assert.equal(health(failed)?.reason, '额度不足')
  assert.equal(health(failed)?.model, 'model-a')
  assert.equal(health(failed)?.bot, 'UT')
  for (const card of [
    read('等待进度更新', -6000), read('正在查看日志', -5000), read('完成 2/6', -8000),
    read('完成 1/6', -4000), read('已完成 1/6', -3500), read('已完成 3/6', -3000, 'exited'), read(warning, -2000)
  ]) {
    assert.ok(reportingFault(card))
    assert.deepEqual(health(card)?.progress, { text: '完成 1/6', at: now - 9000 })
  }
  const recovered = read('完成 2/6', -1000)
  assert.equal(health(recovered)?.recoveredAt, now - 1000)
  assert.equal(health(recovered)?.progress?.text, '完成 2/6')
  assert.ok(reportingFault(read(warning, 0)))
})

test('dispatch 和模型错误事件识别余额告警，普通支付和无上下文等待不判模型故障', () => {
  const warning = '⚠ Insufficient account balance'
  const item = { number: 308, title: '支付测试', status: 'in_progress', __botName: '项目' }
  const read = (text: string, last = '') => canvasState({ projects: [], tasks: [], decisions: [] },
    new CanvasHistory(), now, [], { botItems: [{ ...item, wait: { text, at: now },
      links: [{ kind: 'dispatch', lastSaid: last, lastSaidAt: now, model: 'model-a' }] }] }).projects[0].tasks[0]
  assert.equal(health(read(warning)), undefined)
  assert.equal(health(read('跟进模型调用失败 ' + warning))?.reason, '额度不足')
  assert.equal(health(read('', warning))?.reason, '额度不足')
  assert.equal(health(read('订单支付余额不足', '支付模型测试 ' + warning)), undefined)
  const history = new CanvasHistory()
  const t = task('abcdef13-task', 'running')
  const emit = (seq: number, eventType: string, message: string) => {
    history.append([{ seq, eventId: String(seq), eventType, entityId: t.id, taskId: t.id, ts: now - 100 + seq,
      payload: { message, model: 'model-b', botName: 'UT' } }])
    return canvasState({ projects: [project(t.projectId)], tasks: [t], decisions: [] }, history, now, []).projects[0].tasks[0]
  }
  assert.equal(health(emit(1, 'execution.progress', 'checkout payment: ' + warning)), undefined)
  emit(2, 'execution.progress', '完成 1/6')
  assert.equal(health(emit(3, 'model.error', warning))?.reason, '额度不足')
  assert.ok(reportingFault(emit(4, 'autopilot.message_received', '等待完成')))
  assert.ok(reportingFault(emit(5, 'execution.progress', '普通提示')))
  assert.ok(reportingFault(emit(6, 'execution.exited', '已退出')))
  assert.ok(reportingFault(emit(7, 'model.error', warning)))
  assert.equal(health(emit(8, 'autopilot.message_received', '回报成功'))?.recoveredAt, now - 92)
})

test('WSL 镜像和 Windows 单仓只显示一行，验收优先于旧排队', () => {
  const rows = merge([repo('halo-sfc')], [project('halo-sfc')], [task('验收', 'verifying')])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'running')
  assert.equal(rows[0].plannedItems.length, 1)
  assert.equal(rows[0].botProjectName, 'halo-sfc')
})
test('完整路径优先，目录重名不猜测，独立项目可按规范化 ID 合并', () => {
  const a = repo('halo-sfc')
  const b = { kind: 'git', path: 'D:/halo-sfc', displayName: '另一份' }
  assert.equal(merge([a, b], [project('halo-sfc')], []).length, 3)
  const rows = merge([a], [project('halo-sfc'), project('exact', a.path)], [])
  assert.equal(rows.find(p => p.projectId === 'exact')?.botProjectName, 'halo-sfc')
  assert.equal(rows.find(p => p.projectId === 'halo-sfc')?.botProjectName, undefined)
  assert.equal(merge([a], [project('HALO-SFC', '/opt/renamed')], []).length, 1)
})
test('多仓合组保留三仓和独立任务归属，画布不再重复成员行', () => {
  const members = ['huiyinwanjia', 'huiyinwanjia-design', 'psd-signage-preview']
  const projects = members.map(id => project(id))
  const tasks = members.map(id => task(id, 'running', id))
  const rows = merge(members.map(repo), projects, tasks).filter(p => p.repos.length)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].repos.length, 3)
  assert.equal(rows[0].runningItems.length, 3)
  assert.equal(rows[0].projectId, undefined)
  const graph = canvasState({ tasks, projects, decisions: [] }, new CanvasHistory(), now, rows)
  assert.equal(graph.projects.length, 1)
  assert.deepEqual(graph.projects[0].tasks.map(t => t.projectId), members)
  assert.deepEqual(connections(graph.projects[0]), [])
})
test('事件按任务聚合，保留最近十条和更早的模型、分支、心跳与提交', () => {
  const history = new CanvasHistory()
  let seq = 0
  const add = (eventType: string, payload = {}, taskId = 'a') => history.append([{
    eventId: String(++seq), seq, eventType, payload, taskId, entityId: taskId, ts: now - 18000
  }])
  const describe = (status: string) => describeTask(task('a', status), history.traces.get('a'), now, false)
  assert.equal(describe('queued').step, 1)
  add('task.dispatched', { provider: 'codex', model: '编码模型', branch: 'kernel/a' })
  add('lease.heartbeat')
  add('task.dispatched', { provider: 'claude' }, 'b')
  assert.equal(describe('running').step, 2)
  assert.match(describe('running').detail, /Codex 编码中（心跳 18秒前）/)
  for (let i = 0; i < 15; i++) add(i % 2 ? 'lease.heartbeat' : 'execution.progress')
  add('task.verification_started', { headCommit: 'abc123' })
  assert.equal(describe('verifying').step, 3)
  assert.equal(describe('verifying').model, '编码模型')
  add('verify.review_dispatched', { reviewer: 'antigravity', model: '审查模型' })
  const review = describe('verifying')
  assert.equal(review.events.length, 10)
  assert.equal(review.events[0].text, '发起跨模型审查 审查模型')
  assert.equal(review.step, 4)
  assert.equal(review.headCommit, 'abc123')
  assert.match(review.detail, /Antigravity 跨模型审查中/)
  add('task.completed', { delivery: { branch: 'kernel/abcd', commit: 'def' } })
  assert.equal(describe('done').step, 5)
  assert.match(describe('done').detail, /已交付分支 kernel\/abcd/)
  assert.equal(describe('paused').tone, 'paused')
  assert.equal(describe('failed').tone, 'failed')
  assert.equal(describe('needs_decision').tone, 'decision')
})
test('今日交付数独立于节点截取，所有非终态和空闲项目都可查看', () => {
  const tasks = Array.from({ length: 8 }, (_, i) => task(String(i), 'done'))
  tasks.push(task('在跑', 'running'), task('排队', 'queued'), task('暂停', 'paused'))
  const data = canvasState({ tasks, projects: [project('halo-sfc'), project('empty')], decisions: [] }, new CanvasHistory(), now, [])
  assert.deepEqual(data.totals, { running: 1, queued: 1, decisions: 0, delivered: 8 })
  assert.equal(data.projects[0].members[0].environment, 'win-local')
  assert.equal(data.projects[0].tasks.length, 5)
  assert.equal(data.projects[1].active, false)
  const edges = connections(data.projects[0])
  assert.equal(edges.length, 4)
  assert.equal(edges[1].style?.stroke, 'var(--green)')
  assert.equal(edges[2].animated, true)
  data.projects[0].tasks.at(-1)!.predecessors = ['在跑']
  assert.equal(connections(data.projects[0]).at(-1)?.source, 'task:在跑')
})

test('默认彻底过滤系统冒烟探测任务与计数，按需可显式恢复查看', () => {
  const probeById: KernelTask = { ...task('probe-huiyinwanjia', 'done', 'huiyinwanjia'), title: 'Read-only pilot smoke probe' }
  const probeByEn: KernelTask = { ...task('smoke-1', 'done', 'aidou'), title: 'Read-only health probe' }
  const probeByZh: KernelTask = { ...task('smoke-2', 'done', 'aidou'), title: 'aidou 只读冒烟测试' }
  const realDone: KernelTask = { ...task('real-done', 'done', 'aidou'), title: '买家端同步落地 5 类车型名称' }
  const realRun: KernelTask = { ...task('real-run', 'running', 'aidou'), title: '优化任务画布可读性' }
  assert.equal(isProbeTask(probeById), true)
  assert.equal(isProbeTask(probeByEn), true)
  assert.equal(isProbeTask(probeByZh), true)
  assert.equal(isProbeTask(realDone), false)

  const ledger = {
    projects: [project('aidou'), project('huiyinwanjia')],
    tasks: [probeById, probeByEn, probeByZh, realDone, realRun],
    decisions: []
  }
  const filtered = canvasState(ledger, new CanvasHistory(), now, [])
  assert.equal(filtered.hiddenProbes, 3)
  assert.deepEqual(filtered.totals, { running: 1, queued: 0, decisions: 0, delivered: 1 })
  const aidou = filtered.projects.find(p => p.id === 'aidou')!
  const hy = filtered.projects.find(p => p.id === 'huiyinwanjia')!
  assert.equal(aidou.active, true)
  assert.equal(aidou.delivered, 1)
  assert.deepEqual(aidou.tasks.map(t => t.id), ['real-done', 'real-run'])
  assert.equal(hy.active, false)
  assert.equal(hy.delivered, 0)
  assert.equal(hy.tasks.length, 0)

  const withProbes = canvasState(ledger, new CanvasHistory(), now, [], { includeProbes: true })
  assert.equal(withProbes.hiddenProbes, 0)
  assert.equal(withProbes.totals.delivered, 4)
  assert.equal(withProbes.projects.find(p => p.id === 'huiyinwanjia')?.active, true)
})

test('横向泳道三态卡片从左到右排列，排队超 3 条默认折叠且支持展开，安全视口不遮挡控件', () => {
  const tasks: KernelTask[] = [
    { ...task('done-1', 'done', 'alpha'), title: '已完成 1', updatedAt: now - 120000 },
    { ...task('done-2', 'done', 'alpha'), title: '已完成 2', updatedAt: now - 60000 },
    { ...task('run-1', 'running', 'alpha'), title: '正在编码的主任务' },
    ...Array.from({ length: 6 }, (_, i) => ({
      ...task('q-' + (i + 1), 'queued', 'alpha'),
      title: '排队任务 ' + (i + 1),
      queueOrder: i + 1
    }))
  ]
  const state = canvasState({
    projects: [project('alpha'), project('beta')],
    tasks: [...tasks, { ...task('beta-done', 'done', 'beta'), title: 'Beta 交付' }],
    decisions: []
  }, new CanvasHistory(), now, [])

  const collapsed = arrange(state.projects)
  const alphaLane = collapsed.find(n => n.id === groupId(state.projects[0]))!
  const betaLane = collapsed.find(n => n.id === groupId(state.projects[1]))!
  assert.equal(alphaLane.position.x, 0)
  assert.equal(betaLane.position.x, 0)
  assert.ok(betaLane.position.y >= alphaLane.position.y + (alphaLane.height ?? 0))

  const deliveredNode = collapsed.find(n => n.id === deliveredId(state.projects[0]))!
  const focusNode = collapsed.find(n => n.id === taskId(state.projects[0].tasks.find(t => t.id === 'run-1')!))!
  const compactNodes = collapsed.filter(n => n.type === 'task' && n.data.tier === 'compact')
  const overflow = collapsed.find(n => n.id === overflowId(state.projects[0]))!
  assert.ok(deliveredNode.position.x < focusNode.position.x)
  assert.ok(focusNode.position.x < compactNodes[0].position.x)
  assert.equal(focusNode.height, FOCUS_H)
  assert.equal(compactNodes.length, 3)
  assert.equal(compactNodes[0].height, COMPACT_H)
  assert.ok(COMPACT_H <= FOCUS_H / 2)
  assert.equal(overflow.type, 'overflow')
  if (overflow.type === 'overflow') {
    assert.equal(overflow.data.hiddenCount, 3)
    assert.equal(overflow.data.expanded, false)
  }

  const laneEdges = swimlaneConnections(state.projects[0], false)
  assert.equal(laneEdges.length, 2)
  assert.equal(laneEdges[0].source, deliveredId(state.projects[0]))
  assert.equal(laneEdges[0].target, 'task:run-1')
  assert.equal(laneEdges[1].source, 'task:run-1')
  assert.equal(laneEdges[1].target, 'task:q-1')
  assert.equal(laneEdges[1].animated, true)

  // Expanded view shows all 6 queued tasks + collapse toggle
  const expanded = arrange(state.projects, new Set(['alpha']))
  assert.equal(expanded.filter(n => n.type === 'task' && n.data.tier === 'compact').length, 6)
  const expandedOverflow = expanded.find(n => n.id === overflowId(state.projects[0]))!
  assert.equal(expandedOverflow.type === 'overflow' && expandedOverflow.data.expanded, true)

  // Safe viewport keeps all lanes clear of the 86px bottom controls/minimap safe zone
  const vp = computeSafeViewport(collapsed, 1280, 718)
  for (const lane of collapsed.filter(n => n.type === 'project')) {
    const bottomPx = vp.y + (lane.position.y + (lane.height ?? 0)) * vp.zoom
    const rightPx = vp.x + (lane.position.x + (lane.width ?? 0)) * vp.zoom
    assert.ok(bottomPx <= 718 - 86 + 1, `lane bottom ${bottomPx} should clear controls`)
    assert.ok(rightPx <= 1280 - 20 + 1, `lane right ${rightPx} should stay in viewport`)
  }
})

function openDecision(id: string, projectId: string, taskId: string | null, overrides: Partial<KernelDecision> = {}): KernelDecision {
  return {
    id, projectId, taskId, kind: 'verification_failed',
    title: `[${projectId}] 验收被推翻，返工已达上限：需要确认下一步`,
    contextMd: '分支 `ak-95e3b13c-2256-4954-a8b9-c3fb6d6b0b32-11`，提交 ba0d18c137c85bc8753a6aa63ba63cc4b38e84cd\n- source_test_refs: apps/buyer-uni/src/utils/vehicle-category-core.ts',
    question: '对同一提交重跑审查，再派一轮返工，还是结案为失败？',
    options: ['重跑审查', '再派一轮返工', '结案为失败'],
    recommendedOption: '重跑审查',
    status: 'open', answerText: null, answeredAt: null, createdAt: now - 50000,
    ...overrides
  }
}

function boxesOverlap(a: FlowNode, b: FlowNode): boolean {
  const ax1 = a.position.x, ay1 = a.position.y, ax2 = ax1 + (a.width ?? 0), ay2 = ay1 + (a.height ?? 0)
  const bx1 = b.position.x, by1 = b.position.y, bx2 = bx1 + (b.width ?? 0), by2 = by1 + (b.height ?? 0)
  return ax1 < bx2 && ax2 > bx1 && ay1 < by2 && ay2 > by1
}

test('动作归属三档分流：aidou 后台 Waiting 接管与暂停不虚报等你拍板，普通拍板卡正常亮橙', () => {
  const aidouTask = { ...task('95e3b13c-2256-4954-a8b9-c3fb6d6b0b32', 'needs_decision', 'aidou-ev-platform'), title: '买家端 5 类车型改造' }
  const aidouDone = { ...task('e99fee71-1bea-450b-9de2-f240c81037f0', 'done', 'aidou-ev-platform'), title: '整理两份催办清单' }
  const pausedTask = { ...task('p1112222-0000-0000-0000-000000000001', 'paused', 'studio'), title: '暂挂的任务' }
  const ownerTask = { ...task('d3334444-0000-0000-0000-000000000002', 'needs_decision', 'normal-proj'), title: '需要主人拍板的方案' }
  const ledger = {
    projects: [project('aidou-ev-platform'), project('studio'), project('normal-proj')],
    tasks: [aidouDone, aidouTask, pausedTask, ownerTask],
    decisions: [
      openDecision('dec-aidou', 'aidou-ev-platform', aidouTask.id),
      openDecision('dec-paused', 'studio', pausedTask.id),
      openDecision('dec-owner', 'normal-proj', ownerTask.id, { question: '先保留旧接口还是直接切换新协议？' })
    ]
  }
  const botItems = [
    {
      number: 226, status: 'waiting', __botName: '项目',
      title: 'aidou-ev-platform 阶段 3 冲刺',
      wait: { text: '买家端 5 类车型改造（95e3b13c）保留干净提交等待 UT #234 修好内核误杀上线后直接重跑复验；UT 回复即唤醒，另设 16:20 兜底提醒（9e8e4efb）。' }
    }
  ]

  const state = canvasState(ledger, new CanvasHistory(), now, [], { botItems, frontBotName: '项目' })
  assert.equal(state.totals.decisions, 1)

  const aidou = state.projects.find(p => p.id === 'aidou-ev-platform')!
  assert.equal(aidou.decisions, 0)
  const aidouCard = aidou.tasks.find(t => t.id === aidouTask.id)!
  assert.equal(aidouCard.tone, 'paused')
  assert.equal(aidouCard.label, '后台处理中')
  assert.equal(aidouCard.backgroundHandled, true)
  assert.equal(aidouCard.detail, '后台处理中 · 无需你操作')
  assert.ok(aidouCard.backgroundNote && aidouCard.backgroundNote.includes('重跑复验'))
  assert.ok(!aidouCard.backgroundNote?.includes('95e3b13c'))
  assert.equal(aidouCard.decision?.id, 'dec-aidou')

  const studio = state.projects.find(p => p.id === 'studio')!
  assert.equal(studio.decisions, 0)
  const pausedCard = studio.tasks.find(t => t.id === pausedTask.id)!
  assert.equal(pausedCard.tone, 'paused')
  assert.equal(pausedCard.label, '已暂停')
  assert.equal(pausedCard.detail, '已暂挂 · 暂无需你操作')
  assert.equal(pausedCard.decision?.id, 'dec-paused')

  const normal = state.projects.find(p => p.id === 'normal-proj')!
  assert.equal(normal.decisions, 1)
  const ownerCard = normal.tasks.find(t => t.id === ownerTask.id)!
  assert.equal(ownerCard.tone, 'decision')
  assert.equal(ownerCard.label, '等你拍板')
  assert.equal(ownerCard.detail, '先保留旧接口还是直接切换新协议？')
  assert.equal(ownerCard.decision?.id, 'dec-owner')

  // 若项目在 bot:项目 侧同时有 needs-you 待办，则不降级为后台处理中，保持亮橙等你拍板
  const withNeedsYou = canvasState(ledger, new CanvasHistory(), now, [], {
    botItems: [...botItems, { number: 230, status: 'needs-you', __botName: '项目', title: '[aidou-ev-platform] 请拍板车型方案' }],
    frontBotName: '项目'
  })
  assert.equal(withNeedsYou.totals.decisions, 2)
  assert.equal(withNeedsYou.projects.find(p => p.id === 'aidou-ev-platform')?.tasks.find(t => t.id === aidouTask.id)?.tone, 'decision')

  // 兼容 waitingNote 与 note 字段
  const byWaitingNote = canvasState(ledger, new CanvasHistory(), now, [], {
    botItems: [{ number: 226, status: 'waiting', title: 'aidou 等待', waitingNote: '95e3b13c 等内核修复后自动复验' }],
    frontBotName: '项目'
  })
  assert.equal(byWaitingNote.projects.find(p => p.id === 'aidou-ev-platform')?.tasks.find(t => t.id === aidouTask.id)?.backgroundHandled, true)
})

test('决策白话原因与等待说明自动剔除前缀、长哈希、路径与英文堆栈噪音', () => {
  const reason = summarizeDecisionReason({
    title: '[aidou-ev-platform] 验收被推翻，返工已达上限：Role A 买家端改造',
    question: '[aidou-ev-platform] 提交 ba0d18c137c85bc8753a6aa63ba63cc4b38e84cd 在 apps/buyer-uni/src/utils/core.ts 校验失败，要重跑审查还是再派返工？\nError: boom\n  at Object.<anonymous> (/opt/app/test.ts:12:4)',
    contextMd: ''
  })
  assert.ok(!reason.includes('[aidou-ev-platform]'))
  assert.ok(!reason.includes('ba0d18c137c85bc8753a6aa63ba63cc4b38e84cd'))
  assert.ok(!reason.includes('apps/buyer-uni'))
  assert.ok(!reason.includes('Object.<anonymous>'))
  assert.match(reason, /重跑审查还是再派返工/)

  const note = summarizeWaitingNote('买家端 5 类车型改造（95e3b13c）保留干净提交等待内核修复后复验；UT 回复即唤醒，另设 16:20 兜底提醒（9e8e4efb）。')
  assert.ok(!note.includes('95e3b13c'))
  assert.ok(!note.includes('9e8e4efb'))
  assert.ok(!note.includes('兜底提醒'))
  assert.match(note, /等待内核修复后复验/)
})

test('布局防重叠与全节点不可拖拽回归：涵盖 aidou 组合与多聚焦卡组合，包围盒严格零重叠且从左到右递增', () => {
  const aidouTasks: KernelTask[] = [
    { ...task('aidou-done-1', 'done', 'aidou-ev-platform'), title: '今日已交付 1 单' },
    { ...task('95e3b13c-2256-4954-a8b9-c3fb6d6b0b32', 'needs_decision', 'aidou-ev-platform'), title: '后台处理中的车型改造' }
  ]
  const multiTasks: KernelTask[] = [
    { ...task('m-done-1', 'done', 'multi'), title: '交付 A', updatedAt: now - 120000 },
    { ...task('m-done-2', 'done', 'multi'), title: '交付 B', updatedAt: now - 60000 },
    { ...task('m-run-1', 'running', 'multi'), title: '编码焦点 1' },
    { ...task('m-dec-1', 'needs_decision', 'multi'), title: '待拍板焦点 2' },
    { ...task('m-bg-1', 'needs_decision', 'multi'), title: '后台接管焦点 3' },
    ...Array.from({ length: 5 }, (_, i) => ({ ...task('m-q-' + (i + 1), 'queued', 'multi'), title: '排队 ' + (i + 1), queueOrder: i + 1 }))
  ]
  const state = canvasState(
    {
      projects: [project('aidou-ev-platform'), project('multi')],
      tasks: [...aidouTasks, ...multiTasks],
      decisions: [
        openDecision('d-aidou', 'aidou-ev-platform', '95e3b13c-2256-4954-a8b9-c3fb6d6b0b32'),
        openDecision('d-m1', 'multi', 'm-dec-1'),
        openDecision('d-m2', 'multi', 'm-bg-1')
      ]
    },
    new CanvasHistory(),
    now,
    [],
    {
      botItems: [
        { number: 226, status: 'waiting', title: 'aidou 等待', wait: { text: '95e3b13c 等内核修复后重跑复验' } }
      ]
    }
  )

  for (const expanded of [new Set<string>(), new Set(['multi'])]) {
    const nodes = arrange(state.projects, expanded)
    // 所有节点强制不可拖拽、不可选中
    for (const node of nodes) {
      assert.equal(node.draggable, false, `node ${node.id} must have draggable=false`)
      assert.equal(node.selectable, false, `node ${node.id} must have selectable=false`)
    }
    // 每个泳道内任意两个子节点包围盒严格零重叠，且左->中->右 X 严格递增并满足正间距
    for (const proj of state.projects) {
      const parent = groupId(proj)
      const children = nodes.filter(n => n.parentId === parent)
      for (let i = 0; i < children.length; i++) {
        for (let j = i + 1; j < children.length; j++) {
          assert.equal(boxesOverlap(children[i], children[j]), false, `nodes ${children[i].id} and ${children[j].id} overlap`)
        }
      }
      const delivered = children.find(n => n.type === 'delivered')
      const focus = children.filter(n => n.type === 'task' && n.data.tier === 'focus')
      const right = children.filter(n => (n.type === 'task' && n.data.tier === 'compact') || n.type === 'overflow')
      if (delivered && focus.length) {
        assert.ok(focus[0].position.x >= delivered.position.x + (delivered.width ?? 0) + ZONE_GAP)
      }
      for (let k = 1; k < focus.length; k++) {
        assert.ok(focus[k].position.x >= focus[k - 1].position.x + (focus[k - 1].width ?? 0) + CARD_GAP_X)
      }
      if (focus.length && right.length) {
        const lastFocus = focus.at(-1)!
        assert.ok(right[0].position.x >= lastFocus.position.x + (lastFocus.width ?? 0) + ZONE_GAP)
      }
    }
  }
})

test('画布组件锁死节点拖拽、开启平滑平移并精简顶栏与直达入口', () => {
  const dir = fileURLToPath(new URL('.', import.meta.url))
  const tsx = readFileSync(join(dir, 'canvas.tsx'), 'utf8')
  assert.match(tsx, /nodesDraggable=\{false\}/)
  assert.match(tsx, /nodesConnectable=\{false\}/)
  assert.match(tsx, /elementsSelectable=\{false\}/)
  assert.match(tsx, /panOnDrag=\{true\}/)
  assert.ok(!tsx.includes('自动对齐'))
  assert.ok(!tsx.includes('等待你在队列中处理决策卡'))
  assert.match(tsx, /去拍板 ↗/)
  assert.match(tsx, /等你拍板/)
  assert.match(tsx, /进行中/)
  assert.match(tsx, /今日已交付/)
  assert.match(tsx, /批量派活/)
  assert.match(tsx, /并发/)
  assert.match(tsx, /取消任务/)
  assert.match(tsx, /确认取消/)
  assert.match(tsx, /打开工作区\/终端/)
  assert.match(tsx, /验货关口与离线测试/)
  assert.match(tsx, /跨模型审查意见/)
  assert.ok(!/自有产品|外部甲方|私有仓/.test(tsx))

  const css = readFileSync(join(dir, 'canvas.css'), 'utf8')
  assert.ok(!/border-left\s*:\s*[2-9](?:\.\d+)?px/i.test(css), 'canvas.css must not use thick left border on cards')
})

test('详情抽屉解析 6 道验货关口、离线测试统计、去暗号审查意见与 20 条心跳折叠时间线', () => {
  const history = new CanvasHistory()
  let seq = 0
  const push = (eventType: string, payload = {}) => history.append([{
    eventId: 'e-' + (++seq), seq, eventType, payload, taskId: 'rich-task', entityId: 'rich-task', ts: now - (30 - seq) * 1000
  }])
  push('task.enqueued')
  push('task.claimed')
  push('task.dispatched', { provider: 'codex', model: 'gpt-6.2-sol', branch: 'ak-rich-1', dispatchId: 'ctx_abc123' })
  for (let i = 0; i < 8; i++) push('lease.heartbeat')
  push('task.verification_started', { baseCommit: '11111111aaaa', headCommit: '22222222bbbb' })
  for (let i = 0; i < 5; i++) push('lease.heartbeat')
  push('verify.review_dispatched', { reviewer: 'antigravity', model: 'gemini-4-neon' })
  push('task.completed', { delivery: { branch: 'ak-rich-1', commit: '22222222bbbb' } })

  const richTask: KernelTask = {
    ...task('rich-task', 'done', 'project-queue'),
    title: '实现全源掌控台',
    reworkCount: 1,
    maxRework: 2,
    spec: {
      kind: 'frontend',
      goal: '补齐深度详情抽屉与批量派活',
      acceptance: ['展示 6 道关口', '展示跨模型审查意见'],
      constraints: ['严禁修改真实线上并发']
    },
    verdictEvidence: {
      baseCommit: '11111111aaaa',
      headCommit: '22222222bbbb',
      branch: 'ak-rich-1',
      dispatchId: 'ctx_abc123',
      checks: [
        { id: 'cross_model_review', status: 'passed', detail: 'Cross-model reviewer approved the candidate' },
        { id: 'new_commit', status: 'passed', detail: 'The candidate is a new descendant of the baseline' },
        { id: 'sensitive_paths', status: 'passed', detail: 'Sensitive configuration is intact' },
        { id: 'protected_files', status: 'passed', detail: 'Protected file SHA-256 fingerprints match the baseline' },
        { id: 'source_test_refs', status: 'failed', detail: 'Detected test ref', paths: ['src/foo.ts'] },
        { id: 'clean_commands', status: 'passed', detail: 'All acceptance commands passed in the clean commit export' }
      ],
      commands: [
        { file: '/usr/bin/npm', args: ['run', 'typecheck'], exitCode: 0, timedOut: false },
        { file: '/usr/bin/orca', args: ['plugin', 'test', '.'], exitCode: 0, timedOut: false, testRun: { executed: 98, passed: 98, failed: 0 } }
      ],
      review: {
        status: 'approved',
        authorProvider: 'codex',
        reviewerProvider: 'antigravity',
        summary: 'REVIEW_DECISION=APPROVE\n- Reviewer: antigravity\n整体改动清晰，边界和单测覆盖到位。'
      }
    }
  }
  // Attach huge junk fields simulating raw kernel payload to ensure parser strips them out.
  ;(richTask.verdictEvidence as Record<string, unknown>).protectedFileHashes = { 'a.ts': 'hash'.repeat(100) }
  ;(richTask.verdictEvidence!.commands![0] as Record<string, unknown>).stdout = 'HUGE_LOG'.repeat(500)

  const described = describeTask(richTask, history.traces.get('rich-task'), now, false, { environment: 'wsl-local' })
  assert.equal(described.source, 'kernel')
  assert.equal(described.environment, 'wsl-local')
  assert.equal(described.dispatchId, 'ctx_abc123')
  assert.equal(described.baseCommit, '11111111aaaa')
  assert.equal(described.headCommit, '22222222bbbb')
  assert.equal(described.spec?.goal, '补齐深度详情抽屉与批量派活')
  assert.deepEqual(described.spec?.acceptance, ['展示 6 道关口', '展示跨模型审查意见'])
  assert.deepEqual(described.spec?.constraints, ['严禁修改真实线上并发'])
  assert.deepEqual(described.checks?.map(c => c.label), [
    '新提交校验', '敏感路径保护', '受保护指纹', '防作弊静态扫描', '离线构建与单测', '跨模型审查'
  ])
  assert.equal(described.checks?.[0].detail, '检测到基于基线的新提交')
  assert.equal(described.checks?.[3].status, 'failed')
  assert.deepEqual(described.checks?.[3].paths, ['src/foo.ts'])
  assert.equal(described.commandStats?.total, 2)
  assert.equal(described.commandStats?.passed, 2)
  assert.equal(described.commandStats?.testsExecuted, 98)
  assert.equal(described.review?.reviewerProvider, 'Antigravity')
  assert.equal(described.review?.summary, '整体改动清晰，边界和单测覆盖到位。')
  assert.ok(!JSON.stringify(described).includes('HUGE_LOG'))
  assert.ok(!JSON.stringify(described).includes('protectedFileHashes'))
  assert.ok(!JSON.stringify(described).includes('REVIEW_DECISION'))
  // Heartbeats folded into at most 1 entry in timeline.
  const hbCount = (described.timeline ?? []).filter(e => e.text === '收到执行端心跳').length
  assert.equal(hbCount, 1)
  assert.equal(sanitizeReviewSummary('REVIEW_DECISION=REJECT\n请补齐空态单测'), '请补齐空态单测')
  assert.equal(parseVerdictEvidence(null).checks, undefined)
})

test('全源任务聚合：融合内核与 UT/项目 Bot 活跃项、严格防重、屏蔽项目经理噪音且布局零重叠', () => {
  const pq = { ...project('project-queue'), maxConcurrency: 2 }
  const aidou = { ...project('aidou-ev-platform'), maxConcurrency: 1 }
  const aidouTask = { ...task('95e3b13c-2256-4954-a8b9-c3fb6d6b0b32', 'needs_decision', 'aidou-ev-platform'), title: '买家端 5 类车型改造' }
  const ledger = {
    projects: [pq, aidou],
    tasks: [aidouTask],
    decisions: [openDecision('d-aidou', 'aidou-ev-platform', aidouTask.id)]
  }
  const botItems = [
    // UT in_progress for project-queue
    {
      uid: 'u-237', number: 237, status: 'in_progress', __botName: 'UT',
      title: 'project-queue v0.9.0：全源任务掌控台',
      doneMeans: '补齐详情抽屉、批量派活与并发热调并目检验收',
      createdAt: now - 300000, updatedAt: now - 10000,
      links: [{ kind: 'dispatch', ref: 'ctx_ut_237', state: 'working', agent: 'antigravity', startedAt: now - 120000 }]
    },
    // UT waiting for agent-kernel (non-kernel repo, even if wait.text mentions project-queue)
    {
      uid: 'u-149', number: 149, status: 'waiting', __botName: 'UT',
      title: '无头编排内核阶段 3 试点',
      wait: { text: '正借首单 project-queue 实证试点；12-17 10:00 兜底提醒（abc12345）。' },
      createdAt: now - 600000, updatedAt: now - 60000
    },
    // UT needs_you unmapped -> 通用事务
    {
      uid: 'u-224', number: 224, status: 'needs_you', __botName: 'UT',
      title: '下线旧流程确认',
      question: { text: '现在彻底停用旧流程吗？\n- 立即停用 (recommended)\n- 再观察两天' },
      createdAt: now - 200000, updatedAt: now - 20000
    },
    // bot:项目 waiting referencing kernel task 95e3b13c -> MUST be deduplicated (no 2nd card!)
    {
      uid: 'p-226', number: 226, status: 'waiting', __botName: '项目',
      title: 'aidou-ev-platform 阶段 3 冲刺',
      wait: { text: '买家端 5 类车型改造（95e3b13c）等内核修复后重跑审查。' },
      createdAt: now - 500000, updatedAt: now - 30000
    },
    // bot:项目 planned for project-queue
    {
      uid: 'p-240', number: 240, status: 'planned', __botName: '项目',
      title: 'project-queue 暗色主题微调',
      createdAt: now - 100000, updatedAt: now - 10000
    },
    // bot:项目经理 noise -> MUST be completely ignored!
    {
      uid: 'm-999', number: 999, status: 'in_progress', __botName: '项目经理',
      title: 'project-queue 历史噪音不应出现在画布',
      createdAt: now - 100000, updatedAt: now - 10000
    }
  ]

  const state = canvasState(ledger, new CanvasHistory(), now, [], {
    botItems,
    frontBotName: '项目',
    utBotName: 'UT',
    repos: [{ kind: 'git', path: 'C:/Users/SC990785/projects/agent-kernel', displayName: 'agent-kernel' }]
  })

  const pqLane = state.projects.find(p => p.id === 'project-queue')!
  assert.equal(pqLane.kernelProjectId, 'project-queue')
  assert.equal(pqLane.maxConcurrency, 2)
  assert.equal(pqLane.active, true)
  assert.equal(pqLane.running, 1)
  assert.equal(pqLane.queued, 1)
  const utCard = pqLane.tasks.find(t => t.itemNumber === 237)!
  assert.equal(utCard.source, 'ut')
  assert.equal(utCard.tone, 'running')
  assert.equal(utCard.label, '进行中')
  assert.equal(utCard.dispatchId, 'ctx_ut_237')
  assert.match(utCard.detail, /1 个 Worker 执行中/)
  assert.equal(pqLane.tasks.find(t => t.itemNumber === 240)?.label, '已立项')
  assert.equal(pqLane.tasks.some(t => t.itemNumber === 999), false)

  // aidou deduplication: only 1 card (kernel task with backgroundHandled), zero duplicate Bot waiting card
  const aidouLane = state.projects.find(p => p.id === 'aidou-ev-platform')!
  assert.equal(aidouLane.tasks.length, 1)
  assert.equal(aidouLane.tasks[0].source, 'kernel')
  assert.equal(aidouLane.tasks[0].backgroundHandled, true)

  // agent-kernel repo lane lit up by UT waiting item
  const kernelLane = state.projects.find(p => p.name === 'agent-kernel')!
  assert.equal(kernelLane.active, true)
  assert.equal(kernelLane.tasks[0].label, '等待外部')
  assert.equal(kernelLane.tasks[0].source, 'ut')

  // Unmapped UT needs_you falls into 通用事务
  const generalLane = state.projects.find(p => p.name === '通用事务')!
  assert.equal(generalLane.decisions, 1)
  assert.equal(generalLane.tasks[0].tone, 'decision')
  assert.equal(generalLane.tasks[0].source, 'ut')

  // Verify layout zero-overlap & non-draggable for all mixed lanes
  const nodes = arrange(state.projects.filter(p => p.active))
  for (const node of nodes) {
    assert.equal(node.draggable, false)
    assert.equal(node.selectable, false)
  }
  for (const proj of state.projects.filter(p => p.active)) {
    const children = nodes.filter(n => n.parentId === groupId(proj))
    for (let i = 0; i < children.length; i++) {
      for (let j = i + 1; j < children.length; j++) {
        assert.equal(boxesOverlap(children[i], children[j]), false)
      }
    }
  }
})

test('连线严格不穿过任何第三张卡片包围盒，3 并发宽泳道视口左对齐且项目头完整可见，Bot 卡不重复来源芯片', () => {
  const pq = { ...project('project-queue'), maxConcurrency: 1 }
  const aigc = { ...project('aigc-canvas-studio'), maxConcurrency: 3 }
  const ledger = {
    projects: [pq, aigc],
    tasks: [
      { ...task('pq-done', 'done', 'project-queue'), title: '今日已交付单', updatedAt: now - 60000 },
      { ...task('pq-fail', 'failed', 'project-queue'), title: '历史失败单', updatedAt: now - 20000 },
      { ...task('aigc-done-1', 'done', 'aigc-canvas-studio'), title: 'AIGC 交付 1', updatedAt: now - 120000 },
      { ...task('aigc-done-2', 'done', 'aigc-canvas-studio'), title: 'AIGC 交付 2', updatedAt: now - 60000 },
      { ...task('aigc-run-1', 'running', 'aigc-canvas-studio'), title: '并发任务 1' },
      { ...task('aigc-run-2', 'running', 'aigc-canvas-studio'), title: '并发任务 2' },
      { ...task('aigc-run-3', 'running', 'aigc-canvas-studio'), title: '并发任务 3' },
      ...Array.from({ length: 6 }, (_, i) => ({
        ...task('aigc-q-' + (i + 1), 'queued', 'aigc-canvas-studio'),
        title: '排队 ' + (i + 1),
        queueOrder: i + 1
      }))
    ],
    decisions: []
  }
  const botItems = [
    {
      uid: 'u-237', number: 237, status: 'in_progress', __botName: 'UT',
      title: 'project-queue v0.9.0 进行中',
      links: [{ kind: 'dispatch', ref: 'ctx_237', state: 'working', agent: 'antigravity' }],
      createdAt: now - 60000, updatedAt: now
    },
    {
      uid: 'u-224', number: 224, status: 'needs_you', __botName: 'UT',
      title: 'project-queue 决策卡',
      question: { text: '怎么处理旧单？\n- 方案 A (recommended)' },
      createdAt: now - 60000, updatedAt: now
    }
  ]

  const state = canvasState(ledger, new CanvasHistory(), now, [], { botItems, frontBotName: '项目', utBotName: 'UT' })
  const active = state.projects.filter(p => p.active)
  const nodes = arrange(active)

  // 1. project-queue 中 failed 位于 delivered 左侧，每条连线的水平/垂直包络绝不穿过任何第三张卡片
  const pqLane = active.find(p => p.id === 'project-queue')!
  const pqChildren = nodes.filter(n => n.parentId === groupId(pqLane))
  const pqFailed = pqChildren.find(n => n.id === 'task:pq-fail')!
  const pqDelivered = pqChildren.find(n => n.id === deliveredId(pqLane))!
  assert.ok(pqFailed.position.x + (pqFailed.width ?? 0) <= pqDelivered.position.x, 'failed card must sit left of delivered summary')

  for (const proj of active) {
    const children = nodes.filter(n => n.parentId === groupId(proj))
    const byId = new Map(children.map(n => [n.id, n]))
    for (const edge of swimlaneConnections(proj, false)) {
      const src = byId.get(edge.source)
      const dst = byId.get(edge.target)
      assert.ok(src && dst)
      const x1 = src!.position.x + (src!.width ?? 0)
      const y1 = src!.position.y + (src!.height ?? 0) / 2
      const x2 = dst!.position.x
      const y2 = dst!.position.y + (dst!.height ?? 0) / 2
      const exMin = Math.min(x1, x2), exMax = Math.max(x1, x2)
      const eyMin = Math.min(y1, y2), eyMax = Math.max(y1, y2)
      for (const other of children) {
        if (other.id === src!.id || other.id === dst!.id) continue
        const ox1 = other.position.x, ox2 = ox1 + (other.width ?? 0)
        const oy1 = other.position.y, oy2 = oy1 + (other.height ?? 0)
        const crossesX = ox1 < exMax - 1 && ox2 > exMin + 1
        const crossesY = oy1 <= eyMax + 1 && oy2 >= eyMin - 1
        assert.equal(crossesX && crossesY, false, `edge ${edge.id} must not cross card ${other.id}`)
      }
    }
  }

  // 2. 宽 3 并发泳道在 1280 宽视口下保持左对齐（x >= 16），所有泳道左侧头完整在视口内
  const vp = computeSafeViewport(nodes, 1280, 1200)
  assert.ok(vp.x >= 16, `viewport.x (${vp.x}) must be >= 16`)
  for (const lane of nodes.filter(n => n.type === 'project')) {
    const leftPx = vp.x + lane.position.x * vp.zoom
    assert.ok(leftPx >= 16, `lane ${lane.id} left edge ${leftPx} must stay inside viewport`)
  }

  // 3. 无 Worker 的 Bot 待办卡片 provider 为空，不再与 UT 来源标重复渲染两个 UT 芯片
  const utNeedsYou = pqLane.tasks.find(t => t.itemNumber === 224)!
  assert.equal(utNeedsYou.source, 'ut')
  assert.equal(utNeedsYou.provider, '')
  assert.equal(utNeedsYou.model, '')

  // 4. 严格等宽等高网格（300×168）：所有一级卡片 width === 300，每列顶边 y === LANE_PAD_Y 且总高 === 168
  assert.equal(CARD_W, 300)
  assert.equal(CARD_H, 168)
  for (const proj of active) {
    const lane = nodes.find(n => n.id === groupId(proj))!
    assert.equal(lane.height, CARD_H + LANE_PAD_Y * 2)
    const children = nodes.filter(n => n.parentId === lane.id)
    const byColX = new Map<number, FlowNode[]>()
    for (const child of children) {
      assert.equal(child.width, 300, `node ${child.id} must have width 300`)
      const col = byColX.get(child.position.x) ?? []
      col.push(child)
      byColX.set(child.position.x, col)
    }
    for (const [colX, colNodes] of byColX) {
      colNodes.sort((a, b) => a.position.y - b.position.y)
      assert.equal(colNodes[0].position.y, LANE_PAD_Y, `column x=${colX} top must equal LANE_PAD_Y`)
      const last = colNodes.at(-1)!
      const totalH = (last.position.y + (last.height ?? 0)) - colNodes[0].position.y
      assert.equal(totalH, 168, `column x=${colX} total height must equal 168`)
    }
  }

  // 落单排队卡（例如 3 张排队无溢出）自动拉满 300×168，不留底部半截空洞
  const oddProj = { ...project('odd-proj'), maxConcurrency: 1 }
  const oddState = canvasState({
    projects: [oddProj],
    tasks: [
      { ...task('o1', 'queued', 'odd-proj'), queueOrder: 1 },
      { ...task('o2', 'queued', 'odd-proj'), queueOrder: 2 },
      { ...task('o3', 'queued', 'odd-proj'), queueOrder: 3 }
    ],
    decisions: []
  }, new CanvasHistory(), now, [])
  const oddNodes = arrange(oddState.projects)
  assert.equal(oddNodes.find(n => n.id === 'task:o1')?.height, 78)
  assert.equal(oddNodes.find(n => n.id === 'task:o2')?.height, 78)
  assert.equal(oddNodes.find(n => n.id === 'task:o3')?.height, 168)
})

test('v0.10.0 分段耗时、3 分钟卡顿预警、验证档位与真实内核操作边界', () => {
  const history = new CanvasHistory()
  let seq = 0
  const push = (eventType: string, ts: number, payload = {}, taskId = 't-stage') => history.append([{
    eventId: 'ev-' + (++seq), seq, eventType, payload, taskId, entityId: taskId, ts
  }])

  // Task 1: active verifying, last activity 4m12s ago -> stalled=true
  const t0 = now - 20 * 60_000
  push('task.claimed', t0)
  push('task.dispatched', t0 + 8_000, { provider: 'codex', model: 'gpt-6.2-sol', branch: 'ak-stage-1', dispatchId: 'ctx_stage_1' })
  push('execution.progress', t0 + 10 * 60_000, { message: '完成核心改动与单测' })
  push('task.verification_started', t0 + 15 * 60_000)
  push('lease.heartbeat', now - 252_000) // 4m 12s ago (>= 180s)

  const verifyingTask: KernelTask = {
    ...task('t-stage', 'verifying', 'agent-kernel'),
    title: '全链路提速改造',
    updatedAt: now - 252_000,
    spec: { verifyProfile: 'fast', goal: '提速' }
  }
  const d1 = describeTask(verifyingTask, history.traces.get('t-stage'), now, false, {
    reworkGuide: { text: '若单测超时先检查并行锁', updatedAt: now - 5_000 }
  })
  assert.equal(d1.verifyProfile, 'fast')
  assert.equal(d1.stalled, true)
  assert.ok((d1.stalledSec ?? 0) >= STALL_THRESHOLD_MS / 1000)
  assert.equal(d1.reworkGuide?.text, '若单测超时先检查并行锁')
  assert.equal(d1.stageTimings?.length, 5)
  assert.equal(d1.stageTimings?.[0].label, '派发')
  assert.equal(d1.stageTimings?.[0].state, 'done')
  assert.equal(d1.stageTimings?.[0].durationText, '8s')
  assert.equal(d1.stageTimings?.[1].label, '编码')
  assert.equal(d1.stageTimings?.[1].state, 'done')
  assert.equal(d1.stageTimings?.[2].label, '验货')
  assert.equal(d1.stageTimings?.[2].state, 'stalled')
  assert.ok(d1.microActions?.some(m => m.text.includes('完成核心改动与单测')))

  // Task 2: active coding, heartbeat 14s ago -> healthy (stalled undefined/false)
  push('task.claimed', now - 120_000, {}, 't-healthy')
  push('task.dispatched', now - 114_000, { provider: 'antigravity', model: 'gemini-4-neon' }, 't-healthy')
  push('lease.heartbeat', now - 14_000, {}, 't-healthy')
  const healthyTask: KernelTask = { ...task('t-healthy', 'running', 'agent-kernel'), updatedAt: now - 14_000 }
  const d2 = describeTask(healthyTask, history.traces.get('t-healthy'), now, false)
  assert.equal(d2.verifyProfile, 'standard')
  assert.equal(d2.stalled, undefined)
  assert.equal(d2.stalledSec, 14)

  // Real kernel state-machine action boundaries (no fake pause/cancel on leased tasks)
  assert.deepEqual(actionsFor('queued'), ['pause', 'defer', 'cancel'])
  assert.deepEqual(actionsFor('rework_queued'), ['pause', 'defer'])
  assert.deepEqual(actionsFor('paused'), ['resume', 'cancel'])
  assert.deepEqual(actionsFor('needs_decision'), ['pause', 'cancel'])
  assert.deepEqual(actionsFor('running'), [])
  assert.deepEqual(actionsFor('verifying'), [])
  assert.deepEqual(actionsFor('done'), [])
  assert.equal(stripAnsi('\u001b[32m✓ passed\u001b[0m\r\n'), '✓ passed\n')
})

test('v0.10.0 全源临时会话聚合：透出子工作区微动作、收录本机临时分组、屏蔽 Bot 家目录与项目经理且不编造环节耗时', () => {
  const aigcProj = project('aigc-canvas-studio')
  const ledger = { projects: [aigcProj], tasks: [], decisions: [] }
  const botItems = [
    {
      uid: 'p-101', number: 101, status: 'in_progress', __botName: '项目',
      title: 'aigc-canvas-studio 一期上线冲刺',
      createdAt: now - 600_000, updatedAt: now - 60_000
    }
  ]
  const worktrees = [
    // 1. Bot home directories -> MUST be excluded!
    {
      workspaceKind: 'folder-workspace', worktreeId: 'folder:ut-home', repo: 'Bots', displayName: 'UT',
      path: 'C:\\Users\\SC990785\\.orca\\bots\\ut', bot: 'UT', status: 'working', lastActivityAt: now - 5_000,
      agents: [{ agentType: 'antigravity', state: 'working', address: 'orca_session_id:ut-home', taskTitle: 'UT 自身' }]
    },
    {
      workspaceKind: 'folder-workspace', worktreeId: 'folder:proj-home', repo: 'Bots', displayName: '项目',
      path: 'C:\\Users\\SC990785\\.orca\\bots\\bot-3', bot: '项目', status: 'working', lastActivityAt: now - 5_000
    },
    // 2. bot:项目经理 worktree -> MUST be excluded!
    {
      workspaceKind: 'git', worktreeId: 'mgr::c:/mgr', repo: 'aigc-canvas-studio', displayName: 'old-mgr',
      path: 'C:/mgr', bot: '项目经理', status: 'working', lastActivityAt: now - 10_000,
      agents: [{ agentType: 'claude', state: 'working', taskTitle: '项目经理旧噪音' }]
    },
    // 3. Active child worktree of bot:项目 on aigc-canvas-studio -> enriches p-101 without creating duplicate card!
    {
      workspaceKind: 'git', worktreeId: 'wt-aigc::C:/ws/yunling', repo: 'aigc-canvas-studio', displayName: 'yunling-runnable-20261216',
      branch: 'refs/heads/feat/yunling-chat', path: 'C:/ws/yunling', bot: '项目', status: 'working',
      lastActivityAt: now - 12_000, createdAt: now - 300_000,
      agents: [{
        agentType: 'antigravity', state: 'working', address: 'orca_session_id:child-yunling',
        taskTitle: '排查线上对话发你好卡住', lastAssistantMessage: '已验证 /api/chat 首包 640ms 返回',
        updatedAt: now - 12_000
      }]
    },
    // 4. Standalone adhoc session on aigc-canvas-studio (no bot item) -> enters aigc lane as session
    {
      workspaceKind: 'git', worktreeId: 'wt-aigc-adhoc::C:/ws/quick-fix', repo: 'aigc-canvas-studio', displayName: 'quick-css',
      branch: 'refs/heads/fix/css', path: 'C:/ws/quick-css', status: 'working',
      lastActivityAt: now - 240_000, createdAt: now - 400_000, // 4m ago -> stalled!
      agents: [{ agentType: 'codex', state: 'working', address: 'orca_session_id:adhoc-aigc', taskTitle: '顺手修登录页按钮间距', updatedAt: now - 240_000 }]
    },
    // 5. Home non-business adhoc sessions -> MUST enter 「本机 / 临时任务」 group!
    {
      workspaceKind: 'git', worktreeId: 'home::C:/Users/SC990785::kingfish', repo: 'home', displayName: 'kingfish',
      path: 'C:/Users/SC990785', status: 'inactive', liveTerminalCount: 1, lastActivityAt: now - 120_000,
      agents: [{ agentType: 'codex', state: 'idle', address: 'orca_session_id:home-kingfish', taskTitle: '工程造价软件技术方案', lastAssistantMessage: '已输出架构选型表', updatedAt: now - 120_000 }]
    },
    {
      workspaceKind: 'git', worktreeId: 'home::C:/Users/SC990785::murex', repo: 'home', displayName: 'murex',
      path: 'C:/Users/SC990785', status: 'inactive', lastActivityAt: now - 1800_000,
      agents: [{ agentType: 'antigravity', state: 'done', address: 'orca_session_id:home-murex', taskTitle: '清理 C 盘与 WSL 压缩', lastAssistantMessage: '已释放 31.19 GB 可用', updatedAt: now - 1800_000 }]
    }
  ]

  assert.equal(isBotHomeWorktree(worktrees[0]), true)
  assert.equal(isBotHomeWorktree(worktrees[3]), false)

  const state = canvasState(ledger, new CanvasHistory(), now, [], {
    botItems, worktrees, frontBotName: '项目', utBotName: 'UT'
  })

  // No Bot home or 项目经理 leaked anywhere
  const allTasks = state.projects.flatMap(p => p.tasks)
  assert.equal(allTasks.some(t => t.title.includes('UT 自身') || t.title.includes('项目经理旧噪音')), false)

  // aigc lane: enriched Bot item (#101) + standalone adhoc session (quick-css), zero duplicate for yunling
  const aigc = state.projects.find(p => p.id === 'aigc-canvas-studio')!
  assert.equal(aigc.tasks.length, 2)
  const botCard = aigc.tasks.find(t => t.itemNumber === 101)!
  assert.match(botCard.subWorkerTitle || '', /yunling-runnable-20261216/)
  assert.ok(botCard.microActions?.some(m => m.text.includes('/api/chat')))
  assert.equal(botCard.stageTimings, undefined, 'non-kernel bot card must not fabricate stageTimings')
  assert.equal(botCard.stalled, undefined)

  const adhocAigc = aigc.tasks.find(t => t.source === 'session')!
  assert.equal(adhocAigc.isAdhoc, true)
  assert.equal(adhocAigc.stalled, true)
  assert.equal(adhocAigc.stageTimings, undefined, 'non-kernel session must not fabricate stageTimings')
  assert.equal(aigc.stalledCount, 1)
  assert.equal(state.totals.stalled, 1)

  // 「本机 / 临时任务」 lane captures kingfish (idle/paused) & murex (done)
  const adhocLane = state.projects.find(p => p.id === ADHOC_LANE_ID)!
  assert.ok(adhocLane)
  assert.equal(adhocLane.name, ADHOC_LANE_NAME)
  assert.equal(adhocLane.isAdhocGroup, true)
  assert.equal(adhocLane.tasks.length, 2)
  assert.equal(adhocLane.tasks.find(t => t.title.includes('工程造价'))?.tone, 'paused')
  assert.equal(adhocLane.tasks.find(t => t.title.includes('清理 C 盘'))?.tone, 'done')
})

test('v0.10.0 两级指挥舱前端源码与 1px 细边框规整度静态守卫', () => {
  const dir = fileURLToPath(new URL('.', import.meta.url))
  const tsx = readFileSync(join(dir, 'canvas.tsx'), 'utf8')
  for (const token of ['项目导航', '全部项目总览', '单项目指挥舱', '+ 临时插队任务', '标准重甲', '轻量快速', '展开最近 30 行日志', '挂为下轮返工指引', '立刻打断改向', '温和插话 Steer', '返回全部总览']) {
    assert.ok(tsx.includes(token), `canvas.tsx must include "${token}"`)
  }
  assert.ok(!/自有产品|外部甲方|私有仓/.test(tsx))
})

test('v1.0.0 连续只读工具微动作折叠合并、思考流单句保留与任务掌控分层', () => {
  assert.equal(isReadOnlyMicroAction('执行 read_file：src/canvas.tsx'), true)
  assert.equal(isReadOnlyMicroAction('正在调用工具 grep_search'), true)
  assert.equal(isReadOnlyMicroAction('[工具] list_dir'), true)
  assert.equal(isReadOnlyMicroAction('已完成登录页校验并跑通全部单测'), false)

  const collapsed = collapseMicroActions([
    { at: 1000, text: '执行 read_file：src/a.ts' },
    { at: 2000, text: '执行 grep：src/b.ts' },
    { at: 3000, text: '正在调用工具 list_dir' },
    { at: 4000, text: '执行 read_file：src/c.ts' },
    { at: 5000, text: '旧的思考：先查一下路由定义' },
    { at: 6000, text: '最新思考：已定位到状态机锁释放问题，正在补单测' }
  ], 3)
  assert.equal(collapsed.length, 2)
  assert.equal(collapsed[0].text, '最新思考：已定位到状态机锁释放问题，正在补单测')
  assert.equal(collapsed[1].text, '已检索 4 个文件')
  assert.equal(collapsed[1].at, 4000)

  // CanvasHistory -> describeTask automatically collapses consecutive read-only progress notes
  const history = new CanvasHistory()
  let seq = 0
  const push = (eventType: string, ts: number, payload = {}) => history.append([{
    eventId: 'v1-' + (++seq), seq, eventType, payload, taskId: 't-noise', entityId: 't-noise', ts
  }])
  push('task.dispatched', now - 60_000, { provider: 'codex' })
  push('execution.progress', now - 50_000, { message: '执行 read_file：src/worker.ts' })
  push('execution.progress', now - 45_000, { message: '执行 grep：cancelTask' })
  push('execution.progress', now - 40_000, { message: '执行 list_dir：src/' })
  push('execution.progress', now - 30_000, { message: '早期思考：先看下架构' })
  push('execution.progress', now - 10_000, { message: '已接入 V2 强停接口并准备跑全量测试' })
  const described = describeTask({ ...task('t-noise', 'running', 'alpha'), updatedAt: now - 10_000 }, history.traces.get('t-noise'), now, false)
  assert.equal(described.microActions?.[0].text, '已接入 V2 强停接口并准备跑全量测试')
  assert.equal(described.microActions?.[1].text, '已检索 3 个文件')

  // Control boundaries: all non-terminal kernel tasks can force-cancel; queued/rework_queued/paused can pin to top
  for (const st of ['running', 'verifying', 'reviewing', 'queued', 'rework_queued', 'paused', 'needs_decision']) {
    assert.equal(canForceCancelKernelTask({ source: 'kernel', status: st }), true)
  }
  assert.equal(canForceCancelKernelTask({ source: 'kernel', status: 'done' }), false)
  assert.equal(canForceCancelKernelTask({ source: 'kernel', status: 'cancelled' }), false)
  assert.equal(canForceCancelKernelTask({ source: 'ut', status: 'in_progress' }), false)

  for (const st of ['queued', 'rework_queued', 'paused']) {
    assert.equal(canReprioritizeKernelTask({ source: 'kernel', status: st }), true)
  }
  assert.equal(canReprioritizeKernelTask({ source: 'kernel', status: 'running' }), false)
  assert.equal(canReprioritizeKernelTask({ source: 'session', status: 'paused' }), false)

  // Mission Control strict visual layering: attention (decision + stalled) -> healthyRunning -> queued -> delivered
  const decisionCard = describeTask({ ...task('t-dec', 'needs_decision', 'alpha'), updatedAt: now - 5_000 }, undefined, now, true)
  const stalledCard = describeTask({ ...task('t-stalled', 'running', 'alpha'), updatedAt: now - 300_000 }, undefined, now, false)
  const healthyCard = describeTask({ ...task('t-ok', 'running', 'alpha'), updatedAt: now - 5_000 }, undefined, now, false)
  const queuedCard = describeTask({ ...task('t-q', 'queued', 'alpha'), updatedAt: now - 5_000 }, undefined, now, false)
  const doneCard = describeTask({ ...task('t-done', 'done', 'alpha'), updatedAt: now - 5_000 }, undefined, now, false)
  const layers = partitionCockpitTasks([doneCard, queuedCard, healthyCard, stalledCard, decisionCard])
  assert.deepEqual(layers.attention.map(t => t.id), ['t-dec', 't-stalled'])
  assert.deepEqual(layers.healthyRunning.map(t => t.id), ['t-ok'])
  assert.deepEqual(layers.queued.map(t => t.id), ['t-q'])
  assert.deepEqual(layers.delivered.map(t => t.id), ['t-done'])
})

test('v1.0.0 指挥舱源码守卫：移除灰掉禁用停验按钮、具备策略弹窗/真强停/置顶/信号时间线且无粗左彩条', () => {
  const dir = fileURLToPath(new URL('.', import.meta.url))
  const tsx = readFileSync(join(dir, 'canvas.tsx'), 'utf8')
  const css = readFileSync(join(dir, 'canvas.css'), 'utf8')
  assert.equal(tsx.includes('立刻停验重改（内核暂不支持）'), false, 'old disabled verify-stop button must be removed')
  for (const token of ['停止任务', '正在清理进程组（≤6.5s）…', '⚡ 立刻停验重改', '置顶', '权限策略', '执行器硬红线', '风险升档路径', '控制与 Steer 记录', '极速信任', '平衡默认', '严格通宵', '需切流至编排器 V2 启用']) {
    assert.ok(tsx.includes(token), `canvas.tsx must include "${token}"`)
  }
  assert.equal(/border-left\s*:\s*[3-9]px/i.test(css), false, 'canvas.css must never use thick colored left borders')
})

test('v1.0.0 第3棒：6条精准硬红线映射、三档工作流模式、DAG blockedBy 标注与跨工作区文件碰撞透传', () => {
  assert.equal(Object.keys(HARD_DENY_EXACT_ZH).length, 6)
  assert.equal(describeHardDeny('halo_order_accept'), '严禁 halo-sfc 真机自动接单（头号业务红线）')
  assert.equal(describeHardDeny('infra_chassis_43'), '禁止触碰 43 机底层 18327 中转与 Caddy / Orca 反代')
  assert.equal(describeHardDeny('external_irreversible_publish'), '禁止未经人工确认执行微信提审、发客户终稿或强推公开仓')
  assert.equal(describeHardDeny('outside_workspace_delete'), '禁止删除任务工作区之外的宿主机目录与文件')
  assert.equal(describeHardDeny('destructive_db_drop'), '禁止对生产数据库执行 DROP / TRUNCATE 破坏性操作')
  assert.equal(describeHardDeny('credential_exfil'), '禁止读取或外传 SSH 密钥、凭据与敏感环境变量')

  // Three-tier workflowMode resolution & blockedBy propagation
  assert.equal(resolveTaskWorkflowMode({ projectId: 'adhoc' }), 'v0_direct')
  assert.equal(resolveTaskWorkflowMode({ projectId: 'alpha', spec: { verifyProfile: 'fast' } }), 'v0_direct')
  assert.equal(resolveTaskWorkflowMode({ projectId: 'alpha', spec: { workflowMode: 'v2_guarded' } }), 'v2_guarded')
  assert.equal(resolveTaskWorkflowMode({ projectId: 'alpha' }), 'v1_standard')

  const joinTask: KernelTask = {
    ...task('t-join', 'queued', 'alpha'),
    title: '汇总并发布 43 机预览',
    workflowMode: 'v2_guarded',
    blockedBy: ['t-child-1', 't-child-2']
  }
  const dJoin = describeTask(joinTask, undefined, now, false)
  assert.equal(dJoin.workflowMode, 'v2_guarded')
  assert.deepEqual(dJoin.blockedBy, ['t-child-1', 't-child-2'])
  assert.match(dJoin.detail, /等待前置 2 单/)

  // Cross-worktree collisions attach to owning project and root state
  const state = canvasState({
    projects: [project('alpha'), project('beta')],
    tasks: [task('t-a1', 'running', 'alpha'), task('t-a2', 'running', 'alpha'), joinTask],
    decisions: []
  }, new CanvasHistory(), now, [], {
    collisions: [
      { projectId: 'alpha', file: 'src/api/server.ts', taskIds: ['t-a1', 't-a2'], detectedAt: now - 5_000 }
    ]
  })
  assert.equal(state.collisions?.length, 1)
  const alpha = state.projects.find(p => p.id === 'alpha')!
  const beta = state.projects.find(p => p.id === 'beta')!
  assert.equal(alpha.collisions?.length, 1)
  assert.equal(alpha.collisions?.[0].file, 'src/api/server.ts')
  assert.equal(beta.collisions, undefined)

  // Static guard for Wave 3 UI tokens
  const dir = fileURLToPath(new URL('.', import.meta.url))
  const tsx = readFileSync(join(dir, 'canvas.tsx'), 'utf8')
  for (const token of [
    '严禁 halo-sfc 真机自动接单（头号业务红线）',
    '禁止触碰 43 机底层 18327 中转与 Caddy / Orca 反代',
    'V0 快单（免二审快跑）',
    'V2 重装（双保盲审）',
    '⏳ 等待前置',
    '⚠️ 文件碰撞',
    '同时沉淀为项目短规则',
    '交付产物与证据',
    '受保护端口',
    '受保护服务'
  ]) {
    assert.ok(tsx.includes(token), `canvas.tsx must include "${token}"`)
  }
})

test('UT-351 画布订阅 canvas.updated、透出 schedulerLimits 隐性锁并诚实标注策略边界', () => {
  const dir = fileURLToPath(new URL('.', import.meta.url))
  const tsx = readFileSync(join(dir, 'canvas.tsx'), 'utf8')
  const css = readFileSync(join(dir, 'canvas.css'), 'utf8')
  for (const token of [
    "rpc.on('canvas.updated'",
    'void loadPolicy()',
    'void load(true, undefined, true, false)',
    '全局编码',
    '张已暂缓派单',
    '仅对新接入项目生效',
    '当前仅作策略声明与审计记录，暂不硬拦底层发布命令',
    '43机预览已声明放行'
  ]) {
    assert.ok(tsx.includes(token), `canvas.tsx must include "${token}"`)
  }
  assert.ok(css.includes('.limitChip.isPaused'))
})
