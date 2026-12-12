import { assert, test } from 'orca/testing'
import { forwardKernelEvents, kernelHandoff, managerChat } from './kernel-forward'
import type { KernelEvent, KernelLedger } from './kernel-client'
import type { Row } from './queue-core'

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

test('开卡补全选项与推荐项，交付优先用目标分支和提交，失败包含原因', () => {
  const data = ledger()
  const body = (type: string, payload: Row = {}) => kernelHandoff(event(1, type, payload), data)?.body || ''
  assert.match(body('decision.opened'), /卡片：d1\n问题：怎么改？\n选项：甲 \/ 乙（先试点）\n推荐项：乙\n.*list_decisions.*answer_decision/)
  data.decisions = []
  assert.match(body('decision.opened', { question: '继续吗？', options: ['继续'], recommendedOption: '继续' }),
    /继续吗？\n选项：继续\n推荐项：继续/)
  assert.match(body('task.completed', { branch: 'ak-worker', commit: 'wrong', delivery: { branch: 'kernel/t1', commit: 'abc' },
    verdict: 'verified', reviewer: 'claude', review: 'review\nREVIEW_DECISION=APPROVE' }),
    /t1 · 修复试用开关\n交付分支：kernel\/t1\n提交号：abc\n审查结论：verified · claude · APPROVE\n.*真机.*回传主聊天/)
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

test('只匹配项目 ID 完整一致的活跃负责人对话，缺少或重名时回退 Home', () => {
  const chat = { title: '项目: halo-sfc 项目负责人', id: 'owner' }
  const others = [{ ...chat, closed: true }, { ...chat, home: true }, { ...chat, title: '项目: halo-sfc2 项目负责人' }]
  assert.equal(managerChat(others, 'halo-sfc'), '')
  assert.equal(managerChat([...others, chat], 'halo-sfc'), 'owner')
  assert.equal(managerChat([chat, { ...chat, id: 'other' }], 'halo-sfc'), '')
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
        health: { status: 'ok', now: '', activeTasks: 0, pendingDecisions: 1 } })
    },
    storage: { read: async () => structuredClone(record), write: async value => { record = structuredClone(value) } },
    manager: '项目经理', active: () => true, clock: () => 999, now: new Date(999).toISOString(),
    run: async args => {
      if (args[1] === 'chats') return { chats: [] }
      if (args[1] === 'inbox') return { messages: inbox }
      sends.push(args)
      return {}
    }
  }
  return { options, data, sends, cursors, inbox, poll: () => forwardKernelEvents(options), journal: () => record }
}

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
  assert.ok(!h.sends[0].includes('--chat'))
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
    if (i < 3) assert.deepEqual(report.warnings, [])
    else assert.match(report.warnings[0], /halo-sfc.*已尝试 3 次.*selector_ambiguous/)
  }
  assert.equal(h.sends.length, 3)
  assert.equal(h.journal()?.receipts[0].errorCode, 'selector_ambiguous')
  assert.equal(logs.length, 3)
  assert.match(logs[2], /#1 .*3\/3 failed selector_ambiguous/)
  assert.ok(!JSON.stringify([h.journal(), logs]).includes('敏感内容'))
})

test('CLI 超时返回结构化错误码，先核对已送达回执再决定是否重试', async () => {
  const h = harness([event(674, 'decision.opened')])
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

test('首次忽略已结案历史，补发仍开放的卡片，满页后继续读取', async () => {
  const events = Array.from({ length: 1000 }, (_, i) => event(i + 1, 'task.claimed'))
  events[0] = { ...event(1), ts: 1 }
  events[1] = { ...event(2, 'decision.opened'), ts: 1 }
  events.push(event(1001))
  const h = harness(events)
  assert.equal((await h.poll()).sent, 1)
  assert.match(h.sends[0].join(' '), /卡片：d1/)
  assert.equal((await h.poll()).sent, 2)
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
  assert.match(report.warnings[0], /结果未知.*ev-1/)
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
