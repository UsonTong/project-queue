import { assert, test } from 'orca/testing'
import { BACKGROUND_CHAT_TITLE, createBackgroundChatSender, createHomeChatSender } from './background-chat.ts'
import type { Row } from './queue-core'

const message = { target: 'bot:项目', subject: '卡片 #397', body: '项目 alpha，待办 #397，选择 A' }
const prefixedTitle = 'plugin:local.project-queue: 队列后台执行'
const chat = (id: string, patch: Row = {}) => ({ id, title: BACKGROUND_CHAT_TITLE, home: false, closed: false, ...patch })

function harness(chats: Row[], stored = '', receipt: Row = {}) {
  const sends: string[][] = []
  const cache = {
    read: async () => stored,
    write: async (_name: string, id: string) => { stored = id }
  }
  let createCount = 0
  let discoveries = 0
  let beforeSend = (_id: string) => {}
  const run = async (args: string[]) => {
    if (args[0] === 'bot') {
      assert.deepEqual(args, ['bot', 'chats', '--bot', '项目', '--json'])
      discoveries++
      return { chats }
    }
    assert.deepEqual(args.slice(0, 5), ['orchestration', 'send', '--to', 'bot:项目', '--chat'])
    assert.ok(!args.includes('--item'))
    sends.push(args)
    const id = args[5]
    if (id === 'new') {
      assert.equal(args[args.indexOf('--subject') + 1], BACKGROUND_CHAT_TITLE)
      assert.equal(args[args.indexOf('--type') + 1], 'handoff')
      chats.push(chat('created-' + ++createCount, { title: prefixedTitle }))
      return { messageId: 'sent-new', ...receipt }
    }
    assert.ok(chats.some(row => row.id === id && row.home === false && row.closed === false && !row.archived))
    beforeSend(id)
    return { messageId: 'sent' }
  }
  return { sends, cache, send: () => createBackgroundChatSender(run, cache), discoveries: () => discoveries,
    onSend: (hook: typeof beforeSend) => { beforeSend = hook } }
}

test('拒绝缓存中的 Home、归档和关闭的对话，按固定标题复用活跃子聊天', async () => {
  const h = harness([chat('home', { home: true }), chat('closed', { closed: true }),
    chat('archived', { archived: true }), chat('other', { title: '项目负责人' }), chat('active')], 'chat:home')
  await h.send()(message)
  await h.send()(message) // Simulate a fresh worker with access to the saved cache.
  assert.deepEqual(h.sends.map(args => args[5]), ['active', 'active'])
  assert.equal(await h.cache.read(), 'active')
})

test('首次点击直接送出真实答复，无对话 ID 的回执按 Orca 前缀查找并供并发请求复用', async () => {
  const h = harness([chat('home', { home: true })])
  const send = h.send()
  const [first] = await Promise.all([send(message), send({ ...message, subject: '卡片 #382' }), send({ ...message, subject: '新任务' })])
  assert.equal(first.messageId, 'sent-new')
  assert.deepEqual(h.sends.map(args => args[5]), ['new', 'created-1', 'created-1'])
  assert.equal(h.sends[0][h.sends[0].indexOf('--body') + 1], message.subject + '\n\n' + message.body)
  assert.equal(await h.cache.read(), 'created-1')
  assert.equal(h.discoveries(), 4)
})

test('带对话地址的建聊回执直接写缓存，省去投递后的列表查询', async () => {
  for (const receipt of [{ chatId: 'chat:created-1' }, { sessionId: 'created-1' },
    { to: 'orca_session_id:created-1' }, { message: { to_handle: 'chat:created-1' } }]) {
    const h = harness([], '', receipt)
    assert.equal((await h.send()(message)).messageId, 'sent-new')
    assert.equal(await h.cache.read(), 'created-1')
    assert.equal(h.discoveries(), 1)
    assert.deepEqual(h.sends.map(args => args[5]), ['new'])
  }
})

test('历史重复后台对话按最近活动复用并更新缓存，时间相同时保持稳定', async () => {
  const h = harness([
    chat('old', { title: prefixedTitle, lastActivityAt: 100 }),
    chat('latest', { title: '  ' + prefixedTitle + '  ', lastActivityAt: 300 }),
    chat('tie', { title: prefixedTitle, lastActivityAt: 300 }),
    chat('middle', { lastActivityAt: 200 }),
    chat('home', { title: prefixedTitle, home: true, lastActivityAt: 600 }),
    chat('closed', { title: prefixedTitle, closed: true, lastActivityAt: 500 }),
    chat('other', { title: prefixedTitle + ' 测试', lastActivityAt: 400 })
  ], 'old')
  await h.send()(message)
  await h.send()(message)
  assert.deepEqual(h.sends.map(args => args[5]), ['latest', 'latest'])
  assert.equal(await h.cache.read(), 'latest')
})

test('投递竞态中旧对话关闭，只重建一次并重试原消息，其他请求复用新对话', async () => {
  const old = chat('old')
  const h = harness([old], 'old')
  h.onSend(id => {
    if (id === 'old') {
      old.closed = true
      throw Object.assign(new Error('对话已关闭'), { code: 'chat_closed' })
    }
  })
  const send = h.send()
  await Promise.all([send(message), send({ ...message, subject: '后续任务' })])
  assert.deepEqual(h.sends.map(args => args[5]), ['old', 'new', 'created-1'])
  assert.equal(h.sends[1][h.sends[1].indexOf('--body') + 1], message.subject + '\n\n' + message.body)
  assert.equal(await h.cache.read(), 'created-1')
})

test('无法验证对话时停止投递，发送超时也不重试或创建对话', async () => {
  const commands: string[][] = []
  const send = createBackgroundChatSender(async args => { commands.push(args); return {} })
  await assert.rejects(send(message), /未返回 Bot 对话列表/)
  assert.equal(commands.length, 1)
  const h = harness([chat('active')], 'active')
  h.onSend(() => { throw Object.assign(new Error('超时'), { code: 'runtime_timeout' }) })
  await assert.rejects(h.send()(message), /超时/)
  assert.deepEqual(h.sends.map(args => args[5]), ['active'])
})

test('createHomeChatSender 仅投递活跃 Home Chat，支持缓存刷新、缺主聊报错且超时不重放', async () => {
  const sends: string[][] = []
  let discoveries = 0
  let chats: Row[] = [
    { id: 'bg-1', title: BACKGROUND_CHAT_TITLE, home: false, closed: false },
    { id: 'home-closed', home: true, closed: true },
    { id: 'home-archived', home: true, closed: false, archived: true },
    { id: 'home-live', home: true, closed: false }
  ]
  let failOnce = false
  let timeoutNext = false
  const run = async (args: string[]) => {
    if (args[0] === 'bot') {
      discoveries++
      return { chats }
    }
    sends.push(args)
    if (timeoutNext) throw Object.assign(new Error('超时'), { code: 'runtime_timeout' })
    if (failOnce) {
      failOnce = false
      chats = [{ id: 'home-reborn', home: true, closed: false }]
      throw Object.assign(new Error('对话已关闭'), { code: 'chat_closed' })
    }
    return { messageId: 'ok' }
  }
  const sendHome = createHomeChatSender(run)
  await sendHome(message)
  await sendHome(message)
  assert.equal(discoveries, 1)
  assert.deepEqual(sends.map(a => a[5]), ['home-live', 'home-live'])
  assert.ok(sends.every(a => !a.includes('--item') && a[a.indexOf('--type') + 1] === 'handoff'))

  // Stale cached ID refreshes once and succeeds on new Home Chat
  failOnce = true
  await sendHome(message)
  assert.equal(discoveries, 2)
  assert.deepEqual(sends.slice(2).map(a => a[5]), ['home-live', 'home-reborn'])

  // Uncertain timeout must never replay
  timeoutNext = true
  await assert.rejects(sendHome(message), /超时/)
  assert.equal(sends.length, 5)

  // Missing Home Chat fails with structured code for graceful fallback
  const noHome = createHomeChatSender(async () => ({ chats: [{ id: 'bg-only', home: false, closed: false }] }))
  await assert.rejects(noHome(message), (err: unknown) => (err as { code?: string })?.code === 'home_chat_unavailable')
})
