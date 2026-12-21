// @ts-ignore Node built-in
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { join } from 'node:path'
import { object, rows, str, type Row } from './queue-core.ts'

export const BACKGROUND_CHAT_TITLE = '队列后台执行'
export const PLUGIN_SENDER = 'plugin:local.project-queue'
export type BotHandoff = { target: string; subject: string; body: string; sender?: string }
export type SendBotHandoff = (message: BotHandoff) => Promise<Row>
type Run = (args: string[]) => Promise<Row>
type Storage = { read(bot: string): Promise<unknown>; write(bot: string, id: string): Promise<void> }

const chatId = (value: unknown) => str(value).replace(/^chat:/, '')
const unknownDelivery = (error: unknown) => object(error).uncertain ||
  ['runtime_timeout', 'runtime_unavailable', 'operation_unknown'].includes(str(object(error).code))

export function createBackgroundChatSender(run: Run, storage?: Storage): SendBotHandoff {
  const cached = new Map<string, string>()
  const pending = new Map<string, Promise<Row>>()

  async function find(bot: string, preferred: string, exclude = '') {
    const result = await run(['bot', 'chats', '--bot', bot, '--json'])
    if (!Array.isArray(result.chats)) throw new Error('Orca 未返回 Bot 对话列表')
    const chats = rows(result.chats).filter(chat => chat.home === false && chat.closed === false &&
      !chat.archived && !chat.archivedAt && !chat.homeOf && chat.title === BACKGROUND_CHAT_TITLE &&
      chatId(chat.id) && chatId(chat.id) !== exclude && chatId(chat.id) !== 'new')
    return chatId((chats.find(chat => chatId(chat.id) === preferred) ?? chats[0])?.id)
  }

  async function remember(bot: string, id: string) {
    cached.set(bot, id)
    try { await storage?.write(bot, id) } catch { /* discovery can recover the ID after restart */ }
  }

  async function create(target: string, bot: string, exclude = '') {
    const dir = mkdtempSync(join(tmpdir(), 'project-queue-chat-'))
    let receipt: Row
    try {
      const file = join(dir, 'body.txt')
      writeFileSync(file, '这是项目待处理队列的后台执行对话。请在此接收后续派发，保持对话标题不变。', 'utf8')
      receipt = await run(['orchestration', 'send', '--to', target, '--chat', 'new', '--type', 'handoff',
        '--from', PLUGIN_SENDER, '--subject', BACKGROUND_CHAT_TITLE, '--body-file', file, '--json'])
    } finally {
      try { rmSync(join(dir, 'body.txt'), { force: true }); rmSync(dir) } catch { /* preserve the CLI result */ }
    }
    const hint = chatId(receipt.chatId) || chatId(object(receipt.chat).id)
    const id = await find(bot, hint, exclude)
    if (!id) throw new Error('无法确认专用后台对话，请刷新后重试')
    return id
  }

  return message => {
    const bot = message.target.startsWith('bot:') ? message.target.slice(4) : ''
    if (!bot.trim()) return Promise.reject(new Error('缺少后台投递的 Bot 名称'))
    // Serialize per Bot so discovery, creation and stale-chat recovery share one writer.
    const operation = (pending.get(bot) ?? Promise.resolve()).catch(() => {}).then(async () => {
      let preferred = cached.get(bot)
      if (preferred === undefined) {
        try { preferred = chatId(await storage?.read(bot)) } catch { /* discover by title */ }
      }
      const existing = await find(bot, preferred ?? '')
      const id = existing || await create(message.target, bot)
      if (cached.get(bot) !== id) await remember(bot, id)
      const send = (chat: string) => run(['orchestration', 'send', '--to', message.target, '--chat', chat,
        '--type', 'handoff', '--from', message.sender ?? PLUGIN_SENDER,
        '--subject', message.subject, '--body', message.body, '--json'])
      try {
        return await send(id)
      } catch (error) {
        // An ambiguous delivery may have reached the chat. Never replay it.
        if (unknownDelivery(error)) throw error
        const replacement = await find(bot, id)
        if (replacement === id) throw error
        await remember(bot, '')
        const fresh = replacement || await create(message.target, bot, id)
        await remember(bot, fresh)
        return await send(fresh)
      }
    })
    pending.set(bot, operation)
    return operation.finally(() => {
      if (pending.get(bot) === operation) pending.delete(bot)
    })
  }
}
