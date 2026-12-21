import { object, rows, str, type Row } from './queue-core.ts'

export const BACKGROUND_CHAT_TITLE = '队列后台执行'
export const PLUGIN_SENDER = 'plugin:local.project-queue'
export type BotHandoff = { target: string; subject: string; body: string; sender?: string }
export type SendBotHandoff = (message: BotHandoff) => Promise<Row>
type Run = (args: string[]) => Promise<Row>
type Storage = { read(bot: string): Promise<unknown>; write(bot: string, id: string): Promise<void> }

const chatId = (value: unknown) => str(value).replace(/^(?:chat|orca_session_id):/, '')
const lastActivity = (chat: Row) => typeof chat.lastActivityAt === 'number' && Number.isFinite(chat.lastActivityAt)
  ? chat.lastActivityAt : 0
const unknownDelivery = (error: unknown) => object(error).uncertain ||
  ['runtime_timeout', 'runtime_unavailable', 'operation_unknown'].includes(str(object(error).code))

function createdChatId(receipt: Row) {
  const addresses = [receipt.to, object(receipt.message).to_handle]
    .filter(value => /^(?:chat|orca_session_id):/.test(str(value)))
  const candidates = [receipt.chatId, receipt.sessionId, object(receipt.chat).id, ...addresses]
  return candidates.map(chatId).find(id => id && id !== 'new' && id !== 'home' && !id.includes(':')) ?? ''
}

export function createBackgroundChatSender(run: Run, storage?: Storage): SendBotHandoff {
  const cached = new Map<string, string>()
  const pending = new Map<string, Promise<Row>>()

  async function find(bot: string, preferred: string) {
    const result = await run(['bot', 'chats', '--bot', bot, '--json'])
    if (!Array.isArray(result.chats)) throw new Error('Orca 未返回 Bot 对话列表')
    return rows(result.chats).filter(chat => {
      const title = str(chat.title)
      return chat.home === false && chat.closed === false && !chat.archived && !chat.archivedAt && !chat.homeOf &&
        (title === BACKGROUND_CHAT_TITLE || title.endsWith(': ' + BACKGROUND_CHAT_TITLE)) &&
        chatId(chat.id) && chatId(chat.id) !== 'new'
    }).sort((a, b) =>
      lastActivity(b) - lastActivity(a) ||
      Number(chatId(b.id) === preferred) - Number(chatId(a.id) === preferred) ||
      chatId(a.id).localeCompare(chatId(b.id))
    ).map(chat => chatId(chat.id))
  }

  async function remember(bot: string, id: string) {
    cached.set(bot, id)
    try { await storage?.write(bot, id) } catch { /* discovery can recover the ID after restart */ }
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
      const send = (chat: string, subject: string, body: string) =>
        run(['orchestration', 'send', '--to', message.target, '--chat', chat,
          '--type', 'handoff', '--from', message.sender ?? PLUGIN_SENDER,
          '--subject', subject, '--body', body, '--json'])
      const createAndSend = async () => {
        // Orca uses the subject as the new chat title. Keep the original subject with the message.
        const receipt = await send('new', BACKGROUND_CHAT_TITLE, message.subject + '\n\n' + message.body)
        const id = createdChatId(receipt) ||
          (await find(bot, '').catch(() => []))[0]
        // A failed lookup after delivery must not turn the successful send into a retry.
        if (id) await remember(bot, id)
        return receipt
      }
      const [id] = await find(bot, preferred ?? '')
      if (!id) return createAndSend()
      if (cached.get(bot) !== id) await remember(bot, id)
      try {
        return await send(id, message.subject, message.body)
      } catch (error) {
        // An ambiguous delivery may have reached the chat. Never replay it.
        if (unknownDelivery(error)) throw error
        const active = await find(bot, id)
        if (active.includes(id)) throw error
        const [replacement] = active
        if (!replacement) return createAndSend()
        await remember(bot, replacement)
        return await send(replacement, message.subject, message.body)
      }
    })
    pending.set(bot, operation)
    return operation.finally(() => {
      if (pending.get(bot) === operation) pending.delete(bot)
    })
  }
}
