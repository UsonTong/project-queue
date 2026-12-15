// @ts-ignore Node built-in
import { readFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { connections, deliveredId, overflowId, swimlaneConnections, taskId } from './canvas-edges'
import { arrange, CARD_GAP_X, COMPACT_H, computeSafeViewport, FOCUS_H, groupId, ZONE_GAP, type FlowNode } from './canvas-layout'
import { aggregate, emptySources, localState } from './queue-core'
import { canvasState, CanvasHistory, describeTask, isProbeTask, summarizeDecisionReason, summarizeWaitingNote } from './canvas-core'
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
  assert.ok(!/自有产品|外部甲方|私有仓/.test(tsx))
})
