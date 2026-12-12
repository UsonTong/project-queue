import type { KernelClient, KernelEvent, KernelLedger } from './kernel-client'
import type { ForwardStats } from './protocol'
import type { Row } from './queue-core'
import { kernelReplies, object, rows, short, str } from './queue-core.ts'

const PAGE_SIZE = 1000
const MAX_ATTEMPTS = 3
const MAX_SENDS_PER_POLL = 8
const INBOX_LIMIT = 100
// The trusted worker has no terminal or agent session. Letting the CLI infer
// --from from tmpdir() can select a different workspace or fail before send.
const PLUGIN_SENDER = 'plugin:local.project-queue'
type Run = (args: string[]) => Promise<Row>

export async function checkForwardChannel(run: Run) {
  try {
    const result = await run(['orchestration', 'send', '--to', 'bot:UT', '--type', 'status',
      '--from', PLUGIN_SENDER, '--subject', '转发通道自检', '--body', '项目待处理队列启动自检，无需回复。', '--json'])
    return str(result.messageId) ? '通过' : '未取得消息回执'
  } catch (error) {
    return '失败（' + forwardErrorCode(error) + '）'
  }
}

function kindOf(event: KernelEvent) {
  switch (event.eventType) {
    case 'decision.opened': return '待决策'
    case 'task.completed': return '任务完成'
    case 'task.delivery_failed': return '交付失败'
    case 'circuit.tripped': return '熔断'
    case 'task.failed': return '任务失败'
    case 'task.transitioned': return object(event.payload).toStatus === 'failed' ? '任务失败' : ''
    default: return ''
  }
}

export function managerChat(chats: Row[], projectId: string) {
  const matches = chats.filter(chat => !chat.closed && !chat.home && str(chat.id) &&
    /^项目[:：]\s*(.+?)\s+项目负责人$/.exec(str(chat.title))?.[1] === projectId)
  return matches.length === 1 ? str(matches[0].id) : ''
}

export function kernelHandoff(event: KernelEvent, ledger: KernelLedger) {
  const kind = kindOf(event)
  if (!kind) return
  const p = object(event.payload)
  const card = kind === '待决策' ? ledger.decisions.find(d => d.id === event.entityId) : undefined
  const taskId = event.taskId || card?.taskId || str(p.taskId) ||
    (event.eventType.startsWith('task.') ? event.entityId : '')
  const task = ledger.tasks.find(t => t.id === taskId)
  const projectId = task?.projectId || card?.projectId || str(p.projectId)
  const project = ledger.projects.find(item => item.id === projectId)
  if (project?.autopilotEnabled !== true ||
    /^(?:proj-)?e2e-sandbox$/i.test(project.id) || /^e2e-sandbox$/i.test(project.name.trim())) return
  const subject = '[内核 ' + kind + '] ' + projectId + ' #' + event.seq + ' · ' + event.eventId
  const lines = ['项目：' + project.name + (project.name === projectId ? '' : '（' + projectId + '）')]
  if (taskId) lines.push('任务：' + taskId + ' · ' + (task?.title || str(p.title) || '未提供标题'))
  if (kind === '待决策') {
    const recommended = card?.recommendedOption || str(p.recommendedOption)
    const replies = kernelReplies(card?.options ?? p.options, recommended)
    lines.push('卡片：' + event.entityId,
      '问题：' + (card?.question || str(p.question) || str(p.title)),
      '选项：' + (replies.map(r => r.label + (r.detail ? '（' + r.detail + '）' : '')).join(' / ') || '自由回复'),
      '推荐项：' + (replies.find(r => r.recommended)?.label || recommended || '无'),
      '请用 list_decisions 核对卡片是否仍待答，按项目规则处理，用 answer_decision 提交答复。')
  } else if (kind === '任务完成') {
    const delivery = object(p.delivery)
    const review = str(p.review)
    const conclusion = review.match(/REVIEW_DECISION\s*=\s*([^\s]+)/)?.[1] || review.split('\n')[0]
    lines.push('交付分支：' + (str(delivery.branch) || '未提供'),
      '提交号：' + (str(delivery.commit) || str(p.commit) || '未提供'),
      '审查结论：' + ([str(p.verdict) || task?.verdict, str(p.reviewer), short(conclusion, 300)].filter(Boolean).join(' · ') || '未提供'),
      '请按项目规则做真机或补充验证，将结果回传主聊天。')
  } else {
    const reason = [str(p.provider), str(p.category), str(p.reason) || str(p.error) || str(object(p.error).message) ||
      str(p.detail) || str(p.message)].filter(Boolean).join(' · ')
    lines.push(kind + '原因：' + (short(reason, 1200) || '内核未提供原因' + (p.fromStatus ? '（从 ' + str(p.fromStatus) + ' 转入 failed）' : '')),
      '请核对内核记录，按项目规则处理并回传主聊天。')
  }
  return { projectId, subject, body: lines.join('\n') }
}

type Receipt = {
  seq: number; eventId: string; projectId: string; subject: string; at: number; attempts: number
  state: 'reserved' | 'sent' | 'failed' | 'unknown'; target: string
  errorCode?: string
  decisionId?: string
  resolution?: 'manual' | 'closed'
  resolvedAt?: number
}
type Journal = { cursor: number; sent: number; receipts: Receipt[]; seedBefore: number; lastFailure: string }
export type ForwardStorage = { read(): Promise<unknown>; write(journal: Journal): Promise<void> }
type Options = {
  client: Pick<KernelClient, 'pollEvents' | 'readLedger'>
  storage: ForwardStorage
  manager: string
  snapshot?: Awaited<ReturnType<KernelClient['readLedger']>>
  run: Run
  log?(message: string): void
  active(): boolean
  clock(): number
  now: string
}

function retryable(r: Receipt) {
  return !r.resolution && (r.state === 'reserved' || (r.state === 'failed' && r.attempts < MAX_ATTEMPTS))
}

// execFile errors can embed the full CLI command, including the decision text.
export function forwardErrorCode(error: unknown) {
  const code = str(object(error).code)
  return /^[a-z0-9_.-]{1,80}$/i.test(code) ? code : 'unknown_error'
}

function needsReview(r: Receipt) {
  return !r.resolution && (r.state === 'unknown' || (r.state === 'failed' && !retryable(r)))
}

function report(journal: Journal): ForwardStats {
  const alerts = journal.receipts.filter(needsReview)
    .slice(-5).map(r => ({ eventId: r.eventId, message: r.state === 'unknown'
      ? '内核事件转发结果未知：' + r.subject + ' 超出回执范围，请人工核对 ' + r.target + '。'
      : '内核事件转发失败：' + r.subject + ' 已尝试 ' + MAX_ATTEMPTS + ' 次' +
        (r.errorCode ? '（' + r.errorCode + '）' : '') + '，请人工核对 ' + r.target + '。' }))
  return { running: true, sent: journal.sent, alerts }
}

export async function confirmForward(storage: ForwardStorage, eventId: string, now: number) {
  const journal = await storage.read() as Journal | null
  const receipt = journal?.receipts.find(r => r.eventId === eventId)
  if (!journal || !receipt || (!receipt.resolution && !needsReview(receipt)))
    throw new Error('转发记录已更新，请刷新后重试')
  if (!receipt.resolution) {
    receipt.resolution = 'manual'
    receipt.resolvedAt = now
    await storage.write(journal)
  }
  return report(journal)
}

function closed(snapshot: NonNullable<Options['snapshot']>, id: string) {
  const { ledger, truncated, health } = snapshot
  const decision = ledger.decisions.find(d => d.id === id)
  return decision ? decision.status !== 'open' : !truncated && ledger.decisions.length >= health.pendingDecisions
}

async function resolveClosedAlerts(journal: Journal, options: Options) {
  let dirty = false, snapshot = options.snapshot
  for (const r of journal.receipts.filter(needsReview)) {
    // Old receipts only stored the event ID. Never infer a card from a task or title.
    if (!r.decisionId && r.subject.startsWith('[内核 待决策] ')) {
      try {
        const [event] = await options.client.pollEvents(r.seq - 1, 1)
        if (event?.seq === r.seq && event.eventId === r.eventId && event.eventType === 'decision.opened') {
          r.decisionId = event.entityId
          dirty = true
        }
      } catch (error) {
        options.log?.('回查内核事件 #' + r.seq + ' 失败 ' + forwardErrorCode(error))
      }
    }
    if (!r.decisionId) continue
    snapshot ??= await options.client.readLedger()
    if (closed(snapshot, r.decisionId)) {
      r.resolution = 'closed'
      r.resolvedAt = options.clock()
      dirty = true
    }
  }
  return dirty
}

// A send can reach Orca just before a crash, timeout or failed storage write.
// Only retry if the inbox covers the reservation and contains no such handoff.
async function wasDelivered(run: Run, receipt: Receipt) {
  const result = await run(['orchestration', 'inbox', '--limit', String(INBOX_LIMIT), '--full', '--json'])
  if (!Array.isArray(result.messages)) throw new Error('无法核对内核事件回执')
  const messages = rows(result.messages)
  if (messages.some(m => m.type === 'handoff' && m.subject === receipt.subject)) return true
  if (messages.length >= INBOX_LIMIT && !messages.some(m => Date.parse(str(m.created_at)) <= receipt.at)) return null
  return false
}

export async function forwardKernelEvents(options: Options): Promise<ForwardStats> {
  const { storage, run, manager, client, clock, active } = options
  const saved = await storage.read() as Journal | null
  const journal = saved ?? { cursor: 0, sent: 0, receipts: [], seedBefore: Date.parse(options.now) || clock(), lastFailure: '' }
  if (!Number.isSafeInteger(journal.cursor) || journal.cursor < 0 || !Array.isArray(journal.receipts))
    throw new Error('内核事件转发记录异常')
  if (!saved) await storage.write(journal)

  // The cursor also covers filtered events. Re-read only as far back as an
  // unresolved send, without storing questions or answers in plugin storage.
  const pending = journal.receipts.filter(retryable)
  const after = Math.min(journal.cursor, ...pending.map(r => r.seq - 1))
  const events = await client.pollEvents(after, PAGE_SIZE)
  if (pending.some(r => !events.some(e => e.seq === r.seq && e.eventId === r.eventId)))
    throw new Error('内核事件流和未结回执不一致')
  let snapshot: Options['snapshot'], chats: Row[] | undefined
  let dirty = false, attempts = 0
  for (const event of events) {
    if (!active() || attempts >= MAX_SENDS_PER_POLL) break
    const previous = pending.find(r => r.seq === event.seq)
    if (event.seq <= journal.cursor && !previous) continue
    journal.cursor = Math.max(event.seq, journal.cursor)
    dirty = true
    const kind = kindOf(event)
    if (!kind) continue
    // Read after the page, so even tasks created during a queue refresh have an owner.
    snapshot ??= await client.readLedger()
    const { ledger } = snapshot
    if (!previous && event.ts < journal.seedBefore &&
      !(kind === '待决策' && ledger.decisions.some(d => d.id === event.entityId))) continue

    if (previous?.state === 'reserved') {
      const delivered = await wasDelivered(run, previous)
      if (delivered !== false) {
        previous.state = delivered ? 'sent' : 'unknown'
        if (delivered) {
          delete previous.errorCode
          journal.sent++
        }
        await storage.write(journal)
        continue
      }
      previous.state = 'failed'
      if (!retryable(previous)) continue
    }
    if (event.eventType === 'decision.opened' && closed(snapshot, event.entityId)) {
      if (previous) {
        previous.decisionId = event.entityId
        previous.resolution = 'closed'
        previous.resolvedAt = clock()
      }
      continue
    }
    const message = kernelHandoff(event, ledger)
    if (!message) {
      if (previous) journal.receipts.splice(journal.receipts.indexOf(previous), 1)
      continue
    }
    // Some kernel versions append both transitioned and failed for one transition.
    if (kind === '任务失败') {
      const key = JSON.stringify([event.taskId || event.entityId, event.ts, event.fencingToken])
      if (!previous && journal.lastFailure === key) continue
      journal.lastFailure = key
    }
    if (!chats) {
      const result = await run(['bot', 'chats', '--bot', manager, '--json'])
      if (!Array.isArray(result.chats)) throw new Error('无法读取项目经理的对话')
      chats = rows(result.chats)
    }
    const chat = managerChat(chats, message.projectId)
    const target = 'bot:' + manager
    const receipt: Receipt = {
      eventId: event.eventId, seq: event.seq, subject: message.subject, projectId: message.projectId,
      ...(event.eventType === 'decision.opened' ? { decisionId: event.entityId } : {}),
      attempts: (previous?.attempts ?? 0) + 1, state: 'reserved', at: clock(), target: target + '/' + (chat || 'Home')
    }
    if (previous) journal.receipts.splice(journal.receipts.indexOf(previous), 1)
    journal.receipts.push(receipt)
    if (!active()) break
    await storage.write(journal)
    if (!active()) break
    attempts++
    try {
      await run(['orchestration', 'send', '--to', target, ...(chat ? ['--chat', chat] : []),
        '--type', 'handoff', '--from', PLUGIN_SENDER, '--subject', message.subject, '--body', message.body, '--json'])
      receipt.state = 'sent'
      journal.sent++
    } catch (error) {
      receipt.errorCode = forwardErrorCode(error)
      // If the reply was lost, check the inbox before risking a second wake.
      if (!object(error).uncertain && !['runtime_timeout', 'runtime_unavailable', 'operation_unknown'].includes(receipt.errorCode))
        receipt.state = 'failed'
    }
    await storage.write(journal)
    options.log?.('内核事件转发 #' + event.seq + ' → ' + receipt.target + ' ' +
      receipt.attempts + '/' + MAX_ATTEMPTS + ' ' + receipt.state + (receipt.errorCode ? ' ' + receipt.errorCode : ''))
  }
  if (journal.seedBefore && events.length < PAGE_SIZE && (!events.length || journal.cursor === events.at(-1)?.seq)) {
    journal.seedBefore = 0
    dirty = true
  }
  if (active() && await resolveClosedAlerts(journal, { ...options, snapshot: snapshot ?? options.snapshot })) dirty = true
  if (dirty && active()) {
    // Keep recent audit entries and all retries. The cursor deduplicates older successes.
    journal.receipts = journal.receipts.filter((r, i, all) => retryable(r) || i >= all.length - 100)
    await storage.write(journal)
  }
  return report(journal)
}
