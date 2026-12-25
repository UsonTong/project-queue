import { assert, test } from 'orca/testing'
import { checkForwardChannel, confirmForward, forwardKernelEvents, isHomeChatMilestone, kernelHandoff } from './kernel-forward'
import type { KernelEvent, KernelLedger } from './kernel-client'
import type { Row } from './queue-core'
import { BACKGROUND_CHAT_TITLE, HOME_CHAT_LABEL, type BotHandoff } from './background-chat'

const queueChat = { id: 'queue-chat', title: BACKGROUND_CHAT_TITLE, home: false, closed: false }

function ledger(): KernelLedger {
  const project = { id: 'halo-sfc', name: '哈啰', repoPath: '', status: 'active', createdAt: 0, updatedAt: 0, autopilotEnabled: true }
  return {
    projects: [project],
    tasks: [{ id: 't1', projectId: project.id, title: '修复试用开关', status: 'done', priority: 0, queueOrder: 1, createdAt: 0, updatedAt: 0 }],
    decisions: [{ id: 'd1', taskId: 't1', projectId: project.id, kind: 'worker_question', title: '确认', question: '怎么改？',
      contextMd: '', options: ['甲', { id: 'b', label: '乙', detail: '先试点' }], recommendedOption: 'b',
      status: 'open', answerText: null, answeredAt: null, createdAt: 0 }]
  }
}

function event(seq: number, eventType = 'task.completed', payload: Row = {}): KernelEvent {
  return { seq, eventType, ts: 1000, eventId: 'ev-' + seq, entityId: eventType === 'decision.opened' ? 'd1' : 't1', taskId: 't1', payload }
}

test('停发待决策聊天刷屏，交付优先用目标分支和提交，失败包含原因', () => {
  const data = ledger()
  const body = (type: string, payload: Row = {}) => kernelHandoff(event(1, type, payload), data)?.body || ''
  assert.equal(body('decision.opened'), '')
  assert.equal(body('decision.opened', { question: '继续吗？', options: ['继续'], recommendedOption: '继续' }), '')
  assert.match(body('task.completed', { branch: 'ak-worker', commit: 'wrong', delivery: { branch: 'kernel/t1', commit: 'abc' },
    verdict: 'verified', reviewer: 'claude', review: 'review\nREVIEW_DECISION=APPROVE' }),
    /t1 · 修复试用开关\n交付分支：kernel\/t1\n提交号：abc\n审查结论：verified · claude · APPROVE\n.*真机.*\n.*本主聊天用 2~4 行简洁中文/)
  assert.match(body('task.delivery_failed', { error: '冲突' }), /交付失败原因：冲突/)
  assert.match(body('circuit.tripped', { provider: 'codex', category: 'auth_invalid', detail: '需登录' }), /熔断原因：codex · auth_invalid · 需登录/)
  assert.match(body('task.transitioned', { toStatus: 'failed', reason: '验收失败' }), /任务失败原因：验收失败/)
  assert.equal(body('task.transitioned', { toStatus: 'running' }), '')
  assert.equal(body('execution.recorded', { status: 'failed' }), '')
})

test('仅转发明确开启自动派活的项目，sandbox 即使开启也排除', () => {
  const data = ledger(), project = data.projects[0]
  for (const enabled of [undefined, false]) {
    project.autopilotEnabled = enabled
    assert.equal(kernelHandoff(event(1), data), undefined)
  }
  project.autopilotEnabled = true
  project.name = 'e2e-sandbox'
  assert.equal(kernelHandoff(event(1), data), undefined)
  project.name = '沙盒'
  project.id = data.tasks[0].projectId = 'proj-e2e-sandbox'
  assert.equal(kernelHandoff(event(1), data), undefined)
})

test('负责人对话缺少、唯一或重名时，所有内核通知复用指定后台子聊天', async () => {
  const chat = { title: '项目: halo-sfc 项目负责人', id: 'owner' }
  const others = [{ ...chat, closed: true }, { ...chat, home: true }, { ...chat, title: '项目: halo-sfc2 项目负责人' }]
  for (const chats of [others, [...others, chat], [chat, { ...chat, id: 'other' }]]) {
    const h = harness(['decision.opened', 'task.completed', 'task.delivery_failed', 'task.failed', 'circuit.tripped']
      .map((type, i) => event(i + 1, type)))
    const commands: string[][] = []
    h.options.run = async args => {
      if (args[0] === 'bot') return { chats: [...chats, queueChat] }
      commands.push(args)
      return {}
    }
    assert.equal((await h.poll()).sent, 4)
    assert.equal(commands.length, 4)
    for (const args of commands) {
      assert.deepEqual(args.slice(0, 10), ['orchestration', 'send', '--to', 'bot:项目', '--chat', queueChat.id, '--type', 'handoff',
        '--from', 'plugin:local.project-queue'])
      assert.ok(!args.includes('--item') && !args.join(' ').includes('项目经理'))
      assert.match(args[args.indexOf('--body') + 1], /^项目：.+\n状态：.+\n任务：t1 · 修复试用开关[\s\S]*2~4 行简洁中文/)
    }
  }
})

function harness(events: KernelEvent[]) {
  type Options = Parameters<typeof forwardKernelEvents>[0]
  let record: Parameters<Options['storage']['write']>[0] | null = null
  const data = ledger(), sends: string[][] = [], inbox: Row[] = [], cursors: number[] = []
  const options: Options = {
    client: {
      pollEvents: async (after, limit) => {
        cursors.push(after)
        return events.filter(e => e.seq > after).slice(0, limit)
      },
      readLedger: async () => ({ ledger: data, truncated: false,
        health: { status: 'ok', now: '', activeTasks: 0, pendingDecisions: data.decisions.length } })
    },
    storage: { read: async () => structuredClone(record), write: async value => { record = structuredClone(value) } },
    active: () => true, clock: () => 999, now: new Date(999).toISOString(),
    run: async args => {
      if (args[1] === 'inbox') return { messages: inbox }
      if (args[0] === 'bot') return { chats: [queueChat] }
      sends.push(args)
      return {}
    }
  }
  return { options, data, sends, cursors, inbox, poll: () => forwardKernelEvents(options), journal: () => record }
}

test('升级沿用旧水位，核对未决回执，向项目后台子聊天补发失败项和新事件', async () => {
  const events = Array.from({ length: 801 }, (_, i) => event(i + 1))
  const h = harness(events)
  const receipts = events.slice(796, 800).map(e => ({
    seq: e.seq, eventId: e.eventId, projectId: 'halo-sfc', target: 'bot:项目经理/owner', at: 500,
    attempts: e.seq === 800 ? 3 : 1, subject: kernelHandoff(e, h.data)!.subject,
    state: e.seq === 797 ? 'reserved' as const : e.seq === 799 ? 'sent' as const : 'failed' as const
  }))
  h.inbox.push({ type: 'handoff', subject: receipts[0].subject })
  await h.options.storage.write({ cursor: 800, sent: 797, seedBefore: 0, lastFailure: '', receipts })
  assert.equal((await h.poll()).sent, 800)
  assert.deepEqual((await h.poll()).alerts.map(a => a.eventId), ['ev-800'])
  assert.deepEqual(h.cursors, [796, 801])
  assert.deepEqual(h.sends.map(args => args[args.indexOf('--subject') + 1].split(' · ').at(-1)), ['ev-798', 'ev-801'])
  assert.ok(h.sends.every(args => args[3] === 'bot:项目' && args.includes(queueChat.id) && !args.includes('--item')))
  assert.equal(h.journal()?.receipts.find(r => r.seq === 798)?.attempts, 2)
  assert.equal(h.journal()?.cursor, 801)
})

test('自检只读 UT 对话列表，失败只展示错误码', async () => {
  const commands: string[][] = []
  assert.equal(await checkForwardChannel(async args => {
    commands.push(args)
    return { chats: [] }
  }), '通过')
  assert.deepEqual(commands, [['bot', 'chats', '--bot', 'UT', '--json']])
  assert.equal(await checkForwardChannel(async () => ({})), '未取得对话列表')
  assert.equal(await checkForwardChannel(async () => {
    throw Object.assign(new Error('敏感内容'), { code: 'consumer_fenced' })
  }), '失败（consumer_fenced）')
})

test('旧版回执按序号和事件 ID 回查卡片，已答自动解决，人工核对只处理指定事件', async () => {
  const events = [event(674, 'decision.opened'), event(676, 'task.failed'), event(705, 'decision.opened'), event(713)]
  events[2].entityId = 'd2'
  const h = harness(events)
  await h.options.storage.write({ cursor: 717, sent: 2, seedBefore: 0, lastFailure: '', receipts: events.map(e => ({
    seq: e.seq, eventId: e.eventId, projectId: 'halo-sfc', target: 'bot:项目经理/owner', attempts: 3, state: 'failed',
    at: 500, subject: e.eventType === 'decision.opened'
      ? `[内核 待决策] halo-sfc #${e.seq} · ${e.eventId}`
      : kernelHandoff(e, h.data)!.subject
  })) })
  const alerts = async () => (await h.poll()).alerts.map(a => a.eventId)
  assert.deepEqual(await alerts(), ['ev-674', 'ev-676', 'ev-713'])
  assert.deepEqual(h.cursors, [717, 673, 704])
  h.data.decisions = []
  assert.deepEqual(await alerts(), ['ev-676', 'ev-713'])
  assert.deepEqual(h.cursors, [717, 673, 704, 717])
  assert.equal(h.journal()?.receipts[0].resolution, 'closed')
  await confirmForward(h.options.storage, 'ev-676', 1002)
  await confirmForward(h.options.storage, 'ev-676', 1005)
  await assert.rejects(confirmForward(h.options.storage, 'ev-missing', 1006), /已更新/)
  assert.deepEqual(await alerts(), ['ev-713'])
  assert.equal(h.journal()?.receipts[1].resolution, 'manual')
  assert.equal(h.journal()?.receipts[1].resolvedAt, 1002)
  assert.equal(h.journal()?.receipts[1].state, 'failed')
  assert.equal(h.journal()?.cursor, 717)
  assert.equal(h.journal()?.sent, 2)
  assert.deepEqual(h.sends, [])
})

test('决策列表不完整或旧事件 ID 不匹配时保留告警', async () => {
  const h = harness([event(10, 'decision.opened')])
  await h.options.storage.write({ cursor: 10, sent: 0, seedBefore: 0, lastFailure: '', receipts: [
    { seq: 10, eventId: 'ev-other', projectId: 'halo-sfc', target: 'owner', attempts: 3, state: 'failed',
      at: 50, subject: '[内核 待决策] halo-sfc #10' },
    { seq: 9, eventId: 'ev-9', projectId: 'halo-sfc', target: 'owner', attempts: 3, state: 'unknown',
      at: 45, subject: '[内核 待决策] halo-sfc #9', decisionId: 'd9' }
  ] })
  h.data.decisions = []
  h.options.snapshot = { ...await h.options.client.readLedger(), truncated: true }
  assert.equal((await h.poll()).alerts.length, 2)
  h.options.snapshot.truncated = false
  h.options.snapshot.health.pendingDecisions = 1
  assert.equal((await h.poll()).alerts.length, 2)
  h.options.snapshot.health.pendingDecisions = 0
  assert.deepEqual((await h.poll()).alerts.map(a => a.eventId), ['ev-other'])
})

test('旧版未决待决策回执在卡片已答后自动结案，不再重复投递或告警', async () => {
  const h = harness([event(1, 'decision.opened')])
  await h.options.storage.write({ cursor: 1, sent: 0, seedBefore: 0, lastFailure: '', receipts: [
    { seq: 1, eventId: 'ev-1', projectId: 'halo-sfc', target: 'bot:项目/Home', attempts: 1, state: 'failed',
      at: 50, subject: '[内核 待决策] halo-sfc #1 · ev-1', decisionId: 'd1' }
  ] })
  h.data.decisions[0].status = 'answered'
  await h.poll()
  assert.equal(h.journal()?.receipts[0].resolution, 'closed')
  assert.deepEqual((await h.poll()).alerts, [])
  assert.equal(h.sends.length, 0)
})

test('先登记再发，失败下次单独补发，后续已成功事件和同一次失败的两种记录都不重发', async () => {
  const payload = { toStatus: 'failed', reason: '冲突' }
  const h = harness([event(1), event(2, 'task.transitioned', payload), event(3, 'task.failed', payload)])
  const run = h.options.run, states: string[] = []
  h.options.run = async args => {
    const result = await run(args)
    if (args[1] === 'send') {
      states.push(h.journal()?.receipts.at(-1)?.state || '')
      if (h.sends.length === 1) throw new Error('暂不可用')
    }
    return result
  }
  assert.equal((await h.poll()).sent, 1)
  assert.equal((await h.poll()).sent, 2)
  assert.equal((await h.poll()).sent, 2)
  assert.deepEqual(h.cursors, [0, 0, 3])
  assert.deepEqual(states, ['reserved', 'reserved', 'reserved'])
  assert.deepEqual(h.sends[0], h.sends[2])
  assert.ok(h.sends[0].includes(queueChat.id) && !h.sends[0].includes('--item'))
  assert.equal(h.sends[0][h.sends[0].indexOf('--from') + 1], 'plugin:local.project-queue')
  assert.match(h.sends[0].join(' '), /项目：哈啰（halo-sfc）/)
})

test('三次发送失败后停止重试并持续显示面板告警', async () => {
  const h = harness([event(1)])
  const logs: string[] = []
  h.options.log = line => logs.push(line)
  const run = h.options.run
  h.options.run = async args => {
    const result = await run(args)
    if (args[1] === 'send') throw Object.assign(new Error('命令行含敏感内容'), { code: 'selector_ambiguous' })
    return result
  }
  for (let i = 1; i <= 4; i++) {
    const report = await h.poll()
    assert.equal(report.sent, 0)
    if (i < 3) assert.deepEqual(report.alerts, [])
    else assert.match(report.alerts[0].message, /halo-sfc.*已尝试 3 次.*selector_ambiguous.*bot:项目\/队列后台执行/)
  }
  assert.equal(h.sends.length, 3)
  assert.equal(h.journal()?.receipts[0].errorCode, 'selector_ambiguous')
  assert.equal(logs.length, 3)
  assert.match(logs[2], /#1 .*3\/3 failed selector_ambiguous/)
  assert.ok(!JSON.stringify([h.journal(), logs]).includes('敏感内容'))
})

test('CLI 超时返回结构化错误码，先核对已送达回执再决定是否重试', async () => {
  const h = harness([event(674, 'task.completed')])
  const run = h.options.run
  h.options.run = async args => {
    const result = await run(args)
    if (args[1] === 'send') throw Object.assign(new Error('超时'), { code: 'runtime_timeout' })
    return result
  }
  await h.poll()
  assert.equal(h.journal()?.receipts[0].state, 'reserved')
  h.inbox.push({ type: 'handoff', subject: h.journal()?.receipts[0].subject })
  assert.equal((await h.poll()).sent, 1)
  assert.equal(h.journal()?.receipts[0].errorCode, undefined)
  assert.equal(h.sends.length, 1)
})

test('投递后记账中断，重启核对收件箱，有回执不重发，无回执补发', async () => {
  for (const delivered of [true, false]) {
    const h = harness([event(1)])
    const write = h.options.storage.write
    h.options.storage.write = async value => {
      if (value.sent) throw new Error('写入失败')
      await write(value)
    }
    await assert.rejects(h.poll(), /写入失败/)
    assert.equal(h.journal()?.receipts[0].state, 'reserved')
    if (delivered) h.inbox.push({ type: 'handoff', subject: h.journal()?.receipts[0].subject })
    h.options.storage.write = write
    assert.equal((await h.poll()).sent, 1)
    assert.equal(h.sends.length, delivered ? 1 : 2)
  }
})

test('首次忽略已结案历史与待决策刷屏，满页后继续读取并正常转发新完工事件', async () => {
  const events = Array.from({ length: 1000 }, (_, i) => event(i + 1, 'task.claimed'))
  events[0] = { ...event(1), ts: 1 }
  events[1] = { ...event(2, 'decision.opened'), ts: 1 }
  events.push(event(1001, 'task.completed'))
  const h = harness(events)
  assert.equal((await h.poll()).sent, 0)
  assert.equal((await h.poll()).sent, 1)
  assert.match(h.sends[0].join(' '), /状态：任务完成/)
  assert.deepEqual(h.cursors, [0, 1000])
})

test('超出收件箱范围的未知结果提示人工核对，仍转发后续事件', async () => {
  const events = [event(1)]
  const h = harness(events)
  const run = h.options.run
  h.options.run = async args => {
    const result = await run(args)
    if (args[1] === 'send') throw Object.assign(new Error('超时'), { uncertain: true })
    return result
  }
  await h.poll()
  h.options.run = run
  h.inbox.push(...Array.from({ length: 100 }, () => ({ created_at: new Date(3000).toISOString() })))
  events.push(event(2))
  const report = await h.poll()
  assert.match(report.alerts[0].message, /结果未知.*ev-1/)
  assert.equal(report.sent, 1)
  assert.equal(h.sends.length, 2)
  assert.match(h.sends[1].join(' '), /ev-2/)
})

test('无法保存登记时禁止投递，重试前重新检查自动派活开关', async () => {
  const h = harness([event(1)])
  const write = h.options.storage.write
  h.options.storage.write = async value => {
    if (value.receipts.length) throw new Error('存储不可用')
    await write(value)
  }
  await assert.rejects(h.poll(), /存储不可用/)
  assert.equal(h.sends.length, 0)
  h.options.storage.write = write
  const run = h.options.run
  h.options.run = async args => {
    const result = await run(args)
    if (args[1] === 'send') throw new Error('暂时失败')
    return result
  }
  await h.poll()
  h.data.projects[0].autopilotEnabled = false
  await h.poll()
  assert.equal(h.sends.length, 1)
  assert.equal(h.journal()?.cursor, 1)
})

test('v1.0.2 增补：普通业务与系统故障 decision.opened 均不转发给 bot:项目 刷屏，完工/失败终态正常播报', async () => {
  const data = ledger()
  data.decisions.push(
    {
      ...data.decisions[0],
      id: 'ask-msg_stop_6f631759f81ae6d8e845b79e',
      kind: 'worker_escalation',
      title: '[aigc-canvas-studio] worker 提问：T1: AI 对话快路径',
      contextMd: '任务 59413254-6c29-4e96-a2d9-ced97a401e79 的 worker（antigravity，dispatch ctx_74d9e791365a）请求处理。\n\nWorker has made no progress',
      question: 'Worker structworker_700e61c6-eaff-4884-995f-fb80af0bad9e has made no progress on task "T1" (task_64b74b0567dc) for 10 min. It is still running; nothing was stopped.',
      options: []
    },
    {
      ...data.decisions[0],
      id: 'ask-msg_biz_zh',
      kind: 'worker_escalation',
      contextMd: '任务 59413254-6c29-4e96-a2d9-ced97a401e79 的 worker（antigravity，dispatch ctx_74d9e791365a）请求处理。\n\n需要拍板缓存策略。',
      question: '是否开启秒回快路径的本地缓存？',
      options: ['开启', '关闭']
    }
  )

  // All decision.opened events (ordinary business + runtime alert + escalated env fault) never spam bot:项目
  assert.equal(kernelHandoff(event(1, 'decision.opened'), data), undefined)
  assert.equal(kernelHandoff({ ...event(2, 'decision.opened'), entityId: 'ask-msg_stop_6f631759f81ae6d8e845b79e' }, data), undefined)
  assert.equal(kernelHandoff({ ...event(3, 'decision.opened'), entityId: 'ask-msg_biz_zh' }, data), undefined)

  // Terminal broadcasts (task.completed / task.failed) still forward to bot:项目 normally
  const h = harness([
    event(1, 'decision.opened'),
    { ...event(2, 'decision.opened'), entityId: 'ask-msg_biz_zh' },
    event(3, 'task.completed', { delivery: { branch: 'kernel/t1', commit: 'abc1234' }, verdict: 'verified' }),
    event(4, 'task.failed', { reason: '构建失败' })
  ])
  const stats = await h.poll()
  assert.equal(stats.sent, 2)
  assert.equal(h.sends.length, 2)
  assert.match(h.sends[0].join(' '), /\[内核 任务完成\]/)
  assert.match(h.sends[1].join(' '), /\[内核 任务失败\]/)
  assert.ok(h.sends.every(args => !args.join(' ').includes('[内核 待决策]')))
})

function waveLedger(): KernelLedger {
  const project = { id: 'demo-app', name: '示例项目', repoPath: '/repos/demo-app', status: 'active', createdAt: 0, updatedAt: 0, autopilotEnabled: true }
  return {
    projects: [project],
    tasks: [
      { id: 't-top', projectId: project.id, title: '顶层独立任务', status: 'done', priority: 0, queueOrder: 1, createdAt: 0, updatedAt: 0 },
      { id: 't-w1-role', projectId: project.id, title: '波次1显式中间单', status: 'done', priority: 0, queueOrder: 2, createdAt: 0, updatedAt: 0, waveRole: 'intermediate' },
      { id: 't-w1-dep', projectId: project.id, title: '波次1依赖上游单', status: 'done', priority: 0, queueOrder: 3, createdAt: 0, updatedAt: 0, batchId: 'b-1' },
      { id: 't-join', projectId: project.id, title: '波次2合龙验收单', status: 'queued', priority: 0, queueOrder: 4, createdAt: 0, updatedAt: 0, waveRole: 'join', batchId: 'b-1', dependsOn: ['t-w1-dep'] },
      { id: 't-express', projectId: project.id, title: '急诊修复单', status: 'done', priority: 5, queueOrder: 0, createdAt: 0, updatedAt: 0, waveRole: 'intermediate', spec: { lane: 'express' } },
      { id: 't-cancelled-up', projectId: project.id, title: '下游已取消的上游单', status: 'done', priority: 0, queueOrder: 5, createdAt: 0, updatedAt: 0, batchId: 'b-2' },
      { id: 't-cancelled-join', projectId: project.id, title: '已取消合龙单', status: 'cancelled', priority: 0, queueOrder: 6, createdAt: 0, updatedAt: 0, batchId: 'b-2', dependsOn: ['t-cancelled-up'] },
      { id: 't-edge-up', projectId: project.id, title: '边表依赖上游单', status: 'done', priority: 0, queueOrder: 7, createdAt: 0, updatedAt: 0 }
    ],
    decisions: [],
    edges: [{ from: 't-edge-up', to: 't-edge-join' }]
  }
}

function taskEvent(seq: number, taskId: string, eventType = 'task.completed', payload: Row = {}): KernelEvent {
  return { seq, eventType, ts: 2000 + seq, eventId: 'ev-' + seq, entityId: taskId, taskId, payload }
}

test('v1.0.9 分级路由判定：独立顶层/合龙/急诊/终态失败直推主聊，中间波次静默留后台', () => {
  const data = waveLedger()

  // 1. Standalone top-level completion -> home
  const top = kernelHandoff(taskEvent(1, 't-top'), data)
  assert.equal(isHomeChatMilestone(taskEvent(1, 't-top'), data), true)
  assert.equal(top?.route, 'home')
  assert.match(top?.body ?? '', /本主聊天用 2~4 行简洁中文/)
  assert.ok(!(top?.body ?? '').includes('无需另发回传'))

  // 2. Intermediate wave subtask (explicit waveRole, dependsOn downstream, or edges downstream) -> background
  for (const id of ['t-w1-role', 't-w1-dep', 't-edge-up']) {
    const ev = taskEvent(2, id)
    const msg = kernelHandoff(ev, data)
    assert.equal(isHomeChatMilestone(ev, data), false, id)
    assert.equal(msg?.route, 'background', id)
    assert.match(msg?.body ?? '', /当前后台对话用 3~5 行中文.*无需另发回传/)
  }

  // 2b. Upstream whose only downstream join is cancelled -> home
  assert.equal(kernelHandoff(taskEvent(3, 't-cancelled-up'), data)?.route, 'home')

  // 3. Wave 2 join task & express lane task (even if intermediate) -> home
  assert.equal(kernelHandoff(taskEvent(4, 't-join'), data)?.route, 'home')
  assert.equal(kernelHandoff(taskEvent(5, 't-express'), data)?.route, 'home')

  // 4. Terminal failures / delivery_failed / circuit.tripped / transitioned->failed -> home
  assert.equal(kernelHandoff(taskEvent(6, 't-w1-role', 'task.failed', { reason: '单测失败' }), data)?.route, 'home')
  assert.equal(kernelHandoff(taskEvent(7, 't-w1-role', 'task.delivery_failed', { error: '合并冲突' }), data)?.route, 'home')
  assert.equal(kernelHandoff(taskEvent(8, 't-w1-role', 'circuit.tripped', { provider: 'codex', detail: '限流' }), data)?.route, 'home')
  assert.equal(kernelHandoff(taskEvent(9, 't-w1-role', 'task.transitioned', { toStatus: 'failed', reason: '超时' }), data)?.route, 'home')
})

test('v1.0.9 投递分发、重启幂等与不确定超时防重放', async () => {
  const data = waveLedger()
  const events = [
    taskEvent(1, 't-top', 'task.completed', { delivery: { branch: 'feat/top', commit: 'aaa111' }, verdict: 'verified' }),
    taskEvent(2, 't-w1-role', 'task.completed'),
    taskEvent(3, 't-w1-dep', 'task.completed'),
    taskEvent(4, 't-join', 'task.completed', { delivery: { branch: 'feat/join', commit: 'bbb222' }, verdict: 'verified' }),
    taskEvent(5, 't-express', 'task.completed', { delivery: { branch: 'feat/express', commit: 'ccc333' }, verdict: 'verified' }),
    taskEvent(6, 't-w1-role', 'task.failed', { reason: '编译失败' }),
    taskEvent(7, 't-w1-role', 'task.delivery_failed', { error: '推送冲突' }),
    taskEvent(8, 't-w1-role', 'circuit.tripped', { provider: 'codex', category: 'rate_limit', detail: '配额耗尽' })
  ]
  const homeSent: BotHandoff[] = []
  const bgSent: BotHandoff[] = []
  const h = harness(events)
  h.data.projects = data.projects
  h.data.tasks = data.tasks
  h.data.decisions = data.decisions
  h.data.edges = data.edges
  h.options.sendHome = async msg => { homeSent.push(msg); return { messageId: 'home-' + homeSent.length } }
  h.options.sendBackground = async msg => { bgSent.push(msg); return { messageId: 'bg-' + bgSent.length } }

  const first = await h.poll()
  assert.equal(first.sent, 8)
  assert.equal(homeSent.length, 6)
  assert.equal(bgSent.length, 2)
  assert.deepEqual(homeSent.map(m => m.subject.split(' · ').at(-1)), ['ev-1', 'ev-4', 'ev-5', 'ev-6', 'ev-7', 'ev-8'])
  assert.deepEqual(bgSent.map(m => m.subject.split(' · ').at(-1)), ['ev-2', 'ev-3'])
  assert.equal(h.journal()?.receipts.find(r => r.seq === 1)?.target, 'bot:项目/' + HOME_CHAT_LABEL)
  assert.equal(h.journal()?.receipts.find(r => r.seq === 2)?.target, 'bot:项目/' + BACKGROUND_CHAT_TITLE)

  // Repeated polls / restart with same persisted journal must stay strictly idempotent (zero duplicates)
  assert.equal((await h.poll()).sent, 8)
  assert.equal(homeSent.length, 6)
  assert.equal(bgSent.length, 2)

  // Uncertain timeout on sendHome must NOT fall back to sendBackground; next poll reconciles via inbox
  const h2 = harness([taskEvent(1, 't-top', 'task.completed')])
  h2.data.projects = data.projects
  h2.data.tasks = data.tasks
  const h2Home: BotHandoff[] = [], h2Bg: BotHandoff[] = []
  h2.options.sendHome = async msg => {
    h2Home.push(msg)
    throw Object.assign(new Error('超时'), { code: 'runtime_timeout' })
  }
  h2.options.sendBackground = async msg => { h2Bg.push(msg); return { messageId: 'bg' } }
  await h2.poll()
  assert.equal(h2Home.length, 1)
  assert.equal(h2Bg.length, 0)
  assert.equal(h2.journal()?.receipts[0].state, 'reserved')
  assert.equal(h2.journal()?.receipts[0].target, 'bot:项目/' + HOME_CHAT_LABEL)
  h2.inbox.push({ type: 'handoff', subject: h2.journal()?.receipts[0].subject })
  assert.equal((await h2.poll()).sent, 1)
  assert.equal(h2Home.length, 1)
  assert.equal(h2Bg.length, 0)
})

test('v1.0.9 主聊不可用或未注入 sendHome 时优雅回退后台子对话且不丢消息', async () => {
  const data = waveLedger()

  // Case A: sendHome throws definite home_chat_unavailable -> falls back to sendBackground
  const h1 = harness([taskEvent(1, 't-top', 'task.completed')])
  h1.data.projects = data.projects
  h1.data.tasks = data.tasks
  const bgSent1: BotHandoff[] = []
  const logs: string[] = []
  h1.options.log = line => logs.push(line)
  h1.options.sendHome = async () => {
    throw Object.assign(new Error('没有找到前台 Bot 的主聊天'), { code: 'home_chat_unavailable' })
  }
  h1.options.sendBackground = async msg => { bgSent1.push(msg); return { messageId: 'bg-fallback' } }
  const stats1 = await h1.poll()
  assert.equal(stats1.sent, 1)
  assert.deepEqual(stats1.alerts, [])
  assert.equal(bgSent1.length, 1)
  assert.equal(h1.journal()?.receipts[0].target, 'bot:项目/' + BACKGROUND_CHAT_TITLE)
  assert.ok(logs.some(line => line.includes('回退后台对话 #1 home_chat_unavailable')))

  // Case B: sendHome not provided -> routes directly to sendBackground without error
  const h2 = harness([taskEvent(2, 't-express', 'task.completed')])
  h2.data.projects = data.projects
  h2.data.tasks = data.tasks
  const bgSent2: BotHandoff[] = []
  h2.options.sendBackground = async msg => { bgSent2.push(msg); return { messageId: 'bg-direct' } }
  const stats2 = await h2.poll()
  assert.equal(stats2.sent, 1)
  assert.equal(bgSent2.length, 1)
  assert.equal(h2.journal()?.receipts[0].target, 'bot:项目/' + BACKGROUND_CHAT_TITLE)
})
