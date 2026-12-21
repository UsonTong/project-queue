import { assert, test } from 'orca/testing'
// @ts-ignore Node built-in
import { existsSync, readFileSync } from 'node:fs'
import { BACKGROUND_CHAT_TITLE, createBackgroundChatSender } from './background-chat.ts'
import type { Row } from './queue-core'

const message = { target: 'bot:项目', subject: '卡片 #381', body: '项目 alpha，待办 #381，选择 A' }
const chat = (id: string, patch: Row = {}) => ({ id, title: BACKGROUND_CHAT_TITLE, home: false, closed: false, ...patch })

function harness(chats: Row[], stored = '') {
  const sends: string[][] = []
  const files: string[] = []
  const cache = {
    read: async () => stored,
    write: async (_name: string, id: string) => { stored = id }
  }
  let createCount = 0
  let beforeSend = (_id: string) => {}
  const run = async (args: string[]) => {
    if (args[0] === 'bot') {
      assert.deepEqual(args, ['bot', 'chats', '--bot', '项目', '--json'])
      return { chats }
    }
    assert.deepEqual(args.slice(0, 5), ['orchestration', 'send', '--to', 'bot:项目', '--chat'])
    assert.ok(!args.includes('--item'))
    sends.push(args)
    const id = args[5]
    if (id === 'new') {
      assert.equal(args[args.indexOf('--subject') + 1], BACKGROUND_CHAT_TITLE)
      assert.equal(args[args.indexOf('--type') + 1], 'handoff')
      const file = args[args.indexOf('--body-file') + 1]
      assert.match(readFileSync(file, 'utf8'), /后台执行对话/)
      files.push(file)
      chats.push(chat('created-' + ++createCount))
      return {} // Older receipts can omit the ID. Discover by title.
    }
    assert.ok(chats.some(row => row.id === id && row.home === false && row.closed === false && !row.archived))
    beforeSend(id)
    return { messageId: 'sent' }
  }
  return { sends, files, cache, send: () => createBackgroundChatSender(run, cache),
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

test('并发派发只创建一个后台子聊天，后续共享同一目标，初始化文件用后清理', async () => {
  const h = harness([chat('home', { home: true })])
  const send = h.send()
  await Promise.all([send(message), send({ ...message, subject: '卡片 #382' }), send({ ...message, subject: '新任务' })])
  assert.deepEqual(h.sends.map(args => args[5]), ['new', 'created-1', 'created-1', 'created-1'])
  assert.equal(await h.cache.read(), 'created-1')
  assert.equal(h.files.length, 1)
  assert.equal(existsSync(h.files[0]), false)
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
  assert.deepEqual(h.sends.map(args => args[5]), ['old', 'new', 'created-1', 'created-1'])
  assert.deepEqual(h.sends[0].slice(6), h.sends[2].slice(6))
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
