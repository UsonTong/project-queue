import { assert, test } from 'orca/testing'
import type { Row } from './queue-core'
import { STALL_INTERVAL, sweepStalls } from './stall-watch.ts'

const start = Date.parse('2026-12-11T12:00:00Z')
const session = 'orca_session_id:11111111-2222-3333-4444-555555555555'

function host() {
  let now = start, journal: unknown = {}, failSend = false, waitingAtSend = false
  const sends: string[][] = []
  const workers: Row[] = [], messages: Row[] = [], gates: Row[] = []
  const otherRun: Row[] = [], itemLookups: string[][] = []
  const inventoryQueries: string[][] = []
  const reads = new Map<string, Row>(), inspectionCount = new Map<string, number>()
  let linkedItems = (_bot: string, _link: string, _cursor: string): Row => ({ items: [] })
  const storage = {
    read: async () => structuredClone(journal),
    write: async (value: unknown) => { journal = structuredClone(value) }
  }
  function add(id: string, liveness: string, text: string, options: Row = {}) {
    const terminal = 'structworker_' + id, taskId = 'task_' + id
    const { at = start - 21 * 60_000, workspace = '/workspaces/sample/' + id, ...fields } = options
    const projection = { dispatchId: id, taskId, stage: { worker: 'ready' }, outcome: 'in_progress',
      liveness: { verdict: liveness, observedAt: start }, attention: { categories: fields.interruption ? ['interruption'] : [] }, workspace: { id: workspace } }
    workers.push({ dispatchId: id, taskId, workerState: 'ready', agentTerminalHandle: terminal, projection, ...fields })
    reads.set(id, { projection, transcript: { messages: [{ role: 'assistant', timestamp: at, blocks: [{ type: 'text', text }] }] } })
  }
  async function run(args: string[]): Promise<Row> {
    const arg = (flag: string) => args.includes(flag) ? args[args.indexOf(flag) + 1] : ''
    const id = arg('--dispatch'), worker = workers.find(row => row.dispatchId === id)
    if (args[0] === 'bot') {
      if (args[1] === 'list') return { bots: [{ name: '项目经理' }, { name: '项目' }] }
      if (args[1] === 'chats') return { chats: [{ id: 'background', title: '队列后台执行', home: false, closed: false }] }
      itemLookups.push(args)
      assert.ok(args.includes('--all'))
      return linkedItems(arg('--bot'), arg('--link'), arg('--cursor'))
    }
    switch (args[1]) {
      case 'run-list': return arg('--cursor') ? { runs: [{ id: 'run_2' }] } :
        { runs: [{ id: 'run_1', objective: '示例项目' }], nextCursor: 'page2' }
      case 'worker-list': {
        if (!arg('--run')) {
          inventoryQueries.push(args)
          const inventory = [
            ...workers.map(row => ({ ...row, runId: 'run_1' })),
            ...otherRun.map(row => ({ ...row, runId: 'run_2' }))
          ]
          return arg('--cursor') ? { workers: inventory.slice(1) } :
            { workers: inventory.slice(0, 1), nextCursor: inventory.length > 1 ? 'inventory2' : '' }
        }
        if (arg('--run') === 'run_2') return { workers: otherRun }
        return arg('--cursor') ? { workers: workers.slice(1), page: { hasMore: false } } :
          { workers: workers.slice(0, 1), page: workers.length > 1 ? { hasMore: true, nextCursor: 'workers2' } : {} }
      }
      case 'inbox': return { messages }
      case 'gate-list': return { gates }
      case 'task-list': return { tasks: workers.map(row => ({ id: row.taskId, title: row.dispatchId + ' task' })) }
      case 'worker-show': {
        const count = (inspectionCount.get(id) ?? 0) + 1
        inspectionCount.set(id, count)
        return { ...worker, ...(waitingAtSend && count === 2 ? { waitingOnHuman: true } : {}) }
      }
      case 'worker-read': return reads.get(id) ?? {}
      case 'brief': return id === 'quota' ? { preamble: `You are a dispatched worker.\nYour coordinator's Orca session ID is: ${session}` } : {}
      case 'send':
        if (arg('--to').startsWith('bot:')) {
          assert.equal(arg('--chat'), 'background')
          assert.ok(!args.includes('--item'))
        }
        sends.push(args)
        if (failSend) throw new Error('delivery timed out')
        return { messageId: 'message_' + sends.length }
      default: throw new Error('Unexpected command: ' + args.join(' '))
    }
  }
  return { workers, messages, gates, reads, sends, add, run, storage, itemLookups, otherRun, inventoryQueries,
    linkItems: (lookup: typeof linkedItems) => { linkedItems = lookup }, advance: (delta: number) => { now += delta },
    failSend: () => { failSend = true }, waitAtSend: () => { waitingAtSend = true },
    options: { run, storage, clock: () => now, active: () => true, kernelWorkspace: (workspace: string) => workspace.includes('/pilot/'),
      projectName: () => '', fallback: '项目' } }
}

test('停工巡检按真实 CLI 字段分页识别四种停法，dry-run 零续做和通知', async () => {
  const h = host()
  h.add('quota', 'exited', '⚠ Individual quota reached. Resets in 39h50m5s.')
  h.add('interrupt', 'exited', 'host problem', { interruption: true })
  h.add('idle', 'live', '下一步编辑')
  h.add('exited', 'exited', 'Provider process closed')
  h.add('working', 'live', '正在工作', { at: start - 60_000 })
  h.add('old-quota', 'exited', '')
  h.reads.set('old-quota', { transcript: { messages: [
    { role: 'assistant', timestamp: start - 1000, blocks: [{ type: 'text', text: 'Usage limit reached' }] },
    { role: 'user', timestamp: start - 500, blocks: [{ type: 'text', text: 'Try again' }] },
    { role: 'system', timestamp: start, blocks: [{ type: 'text', text: 'Provider disconnected' }] }
  ] } })
  const report = await sweepStalls({ ...h.options, mode: 'dry-run' })
  assert.equal(report.runs, 2)
  assert.equal(report.errors, 0)
  assert.equal(h.inventoryQueries.length, 2)
  assert.deepEqual(report.stalled.map(d => [d.dispatchId, d.kind]), [
    ['exited', 'exited'], ['idle', 'idle'], ['interrupt', 'interruption'], ['old-quota', 'exited'], ['quota', 'quota']
  ])
  const quota = report.stalled.find(d => d.kind === 'quota')!
  assert.equal(quota.recovery, '2026-12-13T03:29:05.000Z')
  assert.equal(quota.recipient, session)
  assert.equal(quota.title, 'quota task')
  assert.equal(h.sends.length, 0)
})

test('跳过人工输入、尚未答复的 ask、待决 gate、已完工与非活跃 dispatch，已答复的 ask 可以处理', async () => {
  const h = host()
  for (const id of ['asked', 'replied', 'gate', 'done', 'ready']) h.add(id, 'exited', 'rate limit')
  h.add('human', 'exited', 'exited', { observation: { agentWait: { kind: 'permission' } } })
  h.add('settled', 'exited', 'exited', { workerState: 'succeeded' })
  h.messages.push(
    { id: 'msg_asked', type: 'question', read: 1, from_handle: 'dispatch:asked', payload: '{"dispatchId":"asked"}' },
    { id: 'msg_replied', type: 'question', payload: { dispatchId: 'replied' } },
    { id: 'msg_answer', type: 'status', thread_id: 'msg_replied' },
    { id: 'msg_done', type: 'worker_done', payload: { dispatchId: 'done' } },
    { id: 'msg_other', type: 'worker_done', payload: { dispatchId: 'prior', taskId: 'task_ready' } }
  )
  h.gates.push({ task_id: 'task_gate', status: 'pending' })
  const report = await sweepStalls({ ...h.options, mode: 'dry-run' })
  assert.deepEqual(report.waiting, ['asked', 'gate', 'human'])
  assert.deepEqual(report.stalled.map(d => d.dispatchId), ['ready', 'replied'])
})

test('续做最多两次，拉开巡检间隔，手递通知一次并跨重启去重，内核 dispatch 只识别', async () => {
  const h = host()
  h.add('interrupt', 'exited', 'interrupted', { interruption: true })
  h.add('quota', 'exited', 'Usage limit reached. Resets in 1h.')
  h.add('kernel', 'exited', 'usage limit', { workspace: '/workspaces/pilot/a' })
  const first = await sweepStalls({ ...h.options, mode: 'dry-run' })
  assert.equal(first.stalled.find(d => d.dispatchId === 'kernel')?.kernel, true)
  assert.equal(h.sends.length, 0)
  const check = () => sweepStalls({ ...h.options, mode: 'active' })
  await check()
  await check()
  assert.equal(h.sends.length, 2)
  for (let count = 0; count < 3; count++) {
    h.advance(STALL_INTERVAL)
    await check()
  }
  const continuations = h.sends.filter(args => args.includes('dispatch:interrupt'))
  const handoffs = h.sends.filter(args => args.includes('handoff'))
  assert.equal(continuations.length, 2)
  assert.equal(handoffs.length, 2)
  assert.ok(handoffs.find(args => args.includes(session))?.some(arg => arg.includes('预计恢复') && arg.includes('Claude 或 Codex')))
  assert.ok(handoffs.find(args => args.includes('bot:项目'))?.some(arg => arg.includes('已自动续做 2 次')))
  assert.ok(h.sends.every(args => !args.includes('bot:项目经理')))
  const restarted = await check()
  assert.equal(restarted.stalled.find(d => d.dispatchId === 'interrupt')?.notification?.state, 'sent')
  assert.equal(h.sends.length, 4)
})

test('发出前复核人工输入，发送超时后重启保留通知记录', async () => {
  const h = host()
  h.add('exited', 'exited', 'abnormal exit')
  h.waitAtSend()
  const waiting = await sweepStalls({ ...h.options, mode: 'active' })
  assert.deepEqual(waiting.waiting, ['exited'])
  assert.equal(waiting.stalled.length, 0)
  assert.equal(h.sends.length, 0)
  h.failSend()
  const timedOut = await sweepStalls({ ...h.options, mode: 'active' })
  assert.equal(timedOut.stalled[0].notification?.state, 'failed')
  await sweepStalls({ ...h.options, mode: 'active' })
  assert.equal(h.sends.length, 1)
})

test('无时间戳的终端输出仅在内容持续未变超过 20 分钟时判为停一轮', async () => {
  const h = host()
  h.add('terminal', 'live', '')
  h.reads.set('terminal', { terminal: { lines: ['下一步编辑'] } })
  const check = () => sweepStalls({ ...h.options, mode: 'dry-run' })
  assert.deepEqual((await check()).stalled, [])
  h.advance(20 * 60_000)
  assert.deepEqual((await check()).stalled, [])
  h.advance(1)
  assert.equal((await check()).stalled[0].kind, 'idle')
  h.reads.set('terminal', { terminal: { lines: ['恢复进度了'] } })
  assert.deepEqual((await check()).stalled, [])
})

test('关联 Done 或 Cancelled 待办均已过期，查两个 Bot 和后续分页', async () => {
  const h = host()
  h.add('closed', 'exited', 'interrupted', { interruption: true })
  h.add('cancelled', 'exited', 'Usage limit reached')
  h.linkItems((bot, link, cursor) => {
    if (bot === '项目经理' && link === 'dispatch:closed') return cursor ? { items: [{ number: 113, status: 'done' }] } :
      { items: [{ number: 2, status: 'planned' }], nextCursor: 'items2' }
    if (bot === '项目' && link === 'dispatch:cancelled') return { items: [{ number: 20, status: 'Cancelled' }] }
    return { items: [] }
  })
  const report = await sweepStalls({ ...h.options, mode: 'active' })
  assert.equal(report.errors, 0)
  assert.deepEqual(report.stalled.map(row => [row.dispatchId, row.kind, row.action, row.expiry]), [
    ['cancelled', 'expired', null, { reason: 'closed-item', bot: '项目', number: 20, status: 'Cancelled' }],
    ['closed', 'expired', null, { reason: 'closed-item', bot: '项目经理', number: 113, status: 'done' }]
  ])
  assert.ok(h.itemLookups.some(args => args.includes('items2')))
  assert.equal(h.sends.length, 0)
})

test('无关联待办时仅同 Run 同工作区的更新派发会判过期，仍打开的待办按常规处理', async () => {
  const h = host()
  h.add('newer', 'exited', '', { workerState: 'succeeded', workspace: 'shared' })
  h.add('old-unlinked', 'exited', 'Usage limit reached', { workspace: 'shared' })
  h.add('old-with-open', 'exited', 'interruption', { workspace: 'shared', interruption: true })
  h.add('own-workspace', 'exited', 'interruption', { workspace: 'different-workspace', interruption: true })
  h.add('different-run-successor', 'exited', '', { workerState: 'succeeded', workspace: 'different-workspace' })
  h.otherRun.push(h.workers.pop()!)
  h.add('older', 'exited', '', { workerState: 'succeeded', workspace: 'different-workspace' })
  h.linkItems((_bot, link) => ({ items: link === 'dispatch:old-with-open' ? [{ number: 18, status: 'in_progress' }] : [] }))
  const report = await sweepStalls({ ...h.options, mode: 'dry-run' })
  assert.equal(report.errors, 0)
  assert.deepEqual(report.stalled.map(row => [row.dispatchId, row.kind, row.action]), [
    ['old-unlinked', 'expired', null], ['old-with-open', 'interruption', 'continue'], ['own-workspace', 'interruption', 'continue']
  ])
  assert.deepEqual(report.stalled[0].expiry, { reason: 'newer-dispatch', dispatchId: 'newer' })
  assert.equal(h.sends.length, 0)
})

test('发前重新查询待办和无关联派发，结案、替换或查询失败时都保留零动作', async () => {
  for (const update of ['closed', 'newer', 'failed']) {
    const h = host()
    h.add('old', 'exited', 'interruption', { workspace: 'shared', interruption: true })
    let lookups = 0
    h.linkItems(bot => {
      if (bot !== '项目经理' || ++lookups < 2) return { items: [] }
      if (update === 'failed') throw new Error('查询失败')
      if (update === 'closed') return { items: [{ number: 9, status: 'done' }] }
      h.add('successor', 'exited', '', { workerState: 'succeeded', workspace: 'shared' })
      h.workers.unshift(h.workers.pop()!)
      return { items: [] }
    })
    const report = await sweepStalls({ ...h.options, mode: 'active' })
    assert.equal(report.errors, update === 'failed' ? 1 : 0)
    assert.equal(report.stalled[0].kind, update === 'failed' ? 'interruption' : 'expired')
    assert.equal(report.stalled[0].action, null)
    assert.equal(h.sends.length, 0)
  }
})

test('删除项目经理后停工巡检零报错：bot list 仅含项目或中途返回 bot_not_found 均安全降级', async () => {
  // 场景 A：bot list 已不含项目经理
  const h1 = host()
  h1.add('solo', 'exited', 'Provider process closed')
  const runSolo = async (args: string[]): Promise<Row> => {
    if (args[0] === 'bot' && args[1] === 'list') return { bots: [{ name: '项目' }] }
    if (args.includes('项目经理')) throw Object.assign(new Error("Bot '项目经理' not found"), { code: 'bot_not_found' })
    return h1.run(args)
  }
  const r1 = await sweepStalls({ ...h1.options, run: runSolo, mode: 'active' })
  assert.equal(r1.errors, 0)
  assert.equal(r1.stalled.length, 1)
  assert.equal(r1.stalled[0].recipient, 'bot:项目')
  assert.equal(h1.sends.length, 1)
  assert.ok(h1.sends[0].includes('bot:项目'))

  // 场景 B：bot list 刚返回旧列表，随后查项目经理待办时 CLI 报错 bot_not_found
  const h2 = host()
  h2.add('race', 'exited', 'interrupted', { interruption: true })
  h2.linkItems((bot, link) => {
    if (bot === '项目经理') throw Object.assign(new Error("Bot '项目经理' not found"), { code: 'bot_not_found' })
    if (bot === '项目' && link === 'dispatch:race') return { items: [{ number: 33, status: 'done' }] }
    return { items: [] }
  })
  const r2 = await sweepStalls({ ...h2.options, mode: 'active' })
  assert.equal(r2.errors, 0)
  assert.equal(r2.stalled[0].kind, 'expired')
  assert.deepEqual(r2.stalled[0].expiry, { reason: 'closed-item', bot: '项目', number: 33, status: 'done' })
  assert.equal(h2.sends.length, 0)
})
