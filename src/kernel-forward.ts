import type { KernelClient, KernelEvent, KernelLedger } from './kernel-client'
import type { ForwardStats } from './protocol'
import type { Row } from './queue-core'
import { botHandoffKey, botHandoffTargets, object, rows, short, str } from './queue-core.ts'
import type { QueueCard } from './protocol'

const PAGE_SIZE = 1000
const MAX_ATTEMPTS = 3
const MAX_SENDS_PER_POLL = 8
const INBOX_LIMIT = 100
// The trusted worker has no terminal or agent session. Letting the CLI infer
// --from from tmpdir() can select a different workspace or fail before send.
const PLUGIN_SENDER = 'plugin:local.project-queue'
export const KERNEL_TARGET = 'bot:项目'
export const UT_REPAIR_TARGET = 'bot:UT'
type Run = (args: string[]) => Promise<Row>

export function buildBackgroundRepairHandoff(card: QueueCard) {
  const projectLabel = card.projectName + (card.projectId && card.projectId !== card.projectName ? `（${card.projectId}）` : '')
  const faultLabel = card.envFaultLabel || '环境故障'
  const faultKind = card.envFaultKind || 'environment_failed'
  const round = card.reworkCount ?? 0
  const rawParts = [card.techDetails?.rawQuestion, card.techDetails?.raw].filter((v): v is string => Boolean(v))
  const rawError = rawParts.filter((v, i) => !rawParts.some((other, j) => j !== i && other.includes(v))).join('\n\n')
    || card.summary || card.question || '内核未提供详细报错'
  if (card.backgroundKind) return buildBackgroundAnswerHandoff(card, projectLabel, rawError)
  const subject = `[内核环境故障自动排障] ${short(card.projectName, 36)} · ${short(card.title, 64)}`
  const lines = [
    `项目：${projectLabel}`,
    `projectId：${card.projectId || '未知'}`,
    `taskId：${card.taskId || '无'}`,
    `decisionId：${card.decisionId || card.eventId}`,
    ...(card.techDetails?.dispatchId ? [`dispatchId：${card.techDetails.dispatchId}`] : []),
    `任务标题：${card.title}`,
    `故障类型：${faultLabel}（${faultKind}）`,
    `当前轮次：第 ${round} 轮（自动排障上限 2 轮，达第 3 轮将熔断升级给主人）`,
    `问题：${card.question}`,
    `原始技术报错：\n${short(rawError, 1800)}`,
    '请 bot:UT 在后台自动定位并修复该内核环境/派单故障，完成后通过内核接口重跑验收或推进任务；无需打扰主人。'
  ]
  return { target: UT_REPAIR_TARGET, sender: PLUGIN_SENDER, subject, body: lines.join('\n') }
}

/**
 * A technical Bot question is kept out of the owner queue. Its own Bot is told to decide
 * it (or rewrite it in plain language with ≥2 options); bot:UT gets a copy and decides if nobody else does.
 * Returns one handoff per target; `key` is the dedup receipt key (card identity + item version + target).
 */
export function buildBotCardHandoffs(card: QueueCard) {
  const owner = card.botName
  const original = card.techDetails?.raw || card.question
  const base = card.decisionId
  if (!base) return []
  const subjectTail = `${short(card.projectName, 36)} · ${owner} #${card.number}`
  return botHandoffTargets(owner).map(target => {
    const primary = target === `bot:${owner}`
    const lines = primary
      ? [
        '你挂给主人的问题含技术细节，主人要求技术问题由你和 UT 自行决定。',
        '能自己定的直接定并取消提问；确实需要主人拍板的业务取舍，请改成一句人话 + 至少 2 个选项重新挂。',
        `待办：${owner} #${card.number}（项目：${card.projectName}）`,
        '请勿转发本通知或重复创建技术提问。以下原文仅供参考。',
        `原问题：${short(original, 1800)}`
      ]
      : [
        `技术提问抄送。请先核对 ${owner} 是否已处理待办 #${card.number}，避免重复操作。`,
        `请 UT 兜底：若 ${owner} 没有处理，由你判断并决定；确实需要主人拍板的业务取舍，请改成一句人话 + 至少 2 个选项再挂给主人。`,
        `待办：${owner} #${card.number}（项目：${card.projectName}）`,
        '请勿转发本通知或重复创建技术提问。以下原文仅供参考。',
        `原问题：${short(original, 1800)}`
      ]
    return {
      key: botHandoffKey(base, target), target, sender: PLUGIN_SENDER,
      subject: `[技术提问改人话] ${subjectTail}`, body: lines.join('\n')
    }
  })
}

/** v1.0.3: worker questions and cards not fit for the owner queue are answered by bot:UT via the kernel API. */
function buildBackgroundAnswerHandoff(card: QueueCard, projectLabel: string, rawError: string) {
  const decisionId = card.decisionId || card.eventId
  const reason = card.backgroundLabel || '执行端技术提问'
  const subject = `[内核技术提问代答] ${short(card.projectName, 36)} · ${short(card.title, 64)}`
  const options = card.replies.map((r, i) => `${i + 1}. ${r.label}`)
  const lines = [
    `项目：${projectLabel}`,
    `projectId：${card.projectId || '未知'}`,
    `taskId：${card.taskId || '无'}`,
    `decisionId：${decisionId}`,
    ...(card.techDetails?.dispatchId ? [`dispatchId：${card.techDetails.dispatchId}`] : []),
    `任务标题：${card.title}`,
    `分流原因：${reason}（不进主人待处理队列）`,
    `问题：${card.techDetails?.rawQuestion || card.question}`,
    options.length ? `可选项：\n${options.join('\n')}` : '可选项：无（直接写答复文本）',
    `原始上下文：\n${short(rawError, 1800)}`,
    `请 bot:UT 在后台判断并作答：POST /api/decisions/${encodeURIComponent(decisionId)}/answer，body 为 {"answer":"..."}` +
      '（有选项时回复选项原文或编号）。作答后这张卡会自动结案。',
    '如果这其实是需要主人拍板的业务取舍或安全红线，不要自行决定：请在 bot:项目 主聊天里用一句人话加至少 2 个选项向主人提问。'
  ]
  return { target: UT_REPAIR_TARGET, sender: PLUGIN_SENDER, subject, body: lines.join('\n') }
}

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
    // v1.0.2: decision.opened is handled in the right-hand queue (or auto-diverted to bot:UT);
    // never duplicate-spam bot:项目 chat for pending decisions.
    case 'task.completed': return '任务完成'
    case 'task.delivery_failed': return '交付失败'
    case 'circuit.tripped': return '熔断'
    case 'task.failed': return '任务失败'
    case 'task.transitioned': return object(event.payload).toStatus === 'failed' ? '任务失败' : ''
    default: return ''
  }
}

export function kernelHandoff(event: KernelEvent, ledger: KernelLedger) {
  const kind = kindOf(event)
  if (!kind) return
  const p = object(event.payload)
  const taskId = event.taskId || str(p.taskId) ||
    (event.eventType.startsWith('task.') ? event.entityId : '')
  const task = ledger.tasks.find(t => t.id === taskId)
  const projectId = task?.projectId || str(p.projectId)
  const project = ledger.projects.find(item => item.id === projectId)
  if (project?.autopilotEnabled !== true ||
    /^(?:proj-)?e2e-sandbox$/i.test(project.id) || /^e2e-sandbox$/i.test(project.name.trim())) return
  const subject = '[内核 ' + kind + '] ' + projectId + ' #' + event.seq + ' · ' + event.eventId
  const lines = ['项目：' + project.name + (project.name === projectId ? '' : '（' + projectId + '）')]
  lines.push('状态：' + kind)
  if (taskId) lines.push('任务：' + taskId + ' · ' + short(task?.title || str(p.title) || '未提供标题', 100))
  if (kind === '任务完成') {
    const delivery = object(p.delivery)
    const review = str(p.review)
    const conclusion = review.match(/REVIEW_DECISION\s*=\s*([^\s]+)/)?.[1] || review.split('\n')[0]
    lines.push('交付分支：' + (str(delivery.branch) || '未提供'),
      '提交号：' + (str(delivery.commit) || str(p.commit) || '未提供'),
      '审查结论：' + ([str(p.verdict) || task?.verdict, str(p.reviewer), short(conclusion, 300)].filter(Boolean).join(' · ') || '未提供'),
      '请按项目规则说明真机或补充验证情况，区分已交付和已验证。')
  } else {
    const reason = [str(p.provider), str(p.category), str(p.reason) || str(p.error) || str(object(p.error).message) ||
      str(p.detail) || str(p.message)].filter(Boolean).join(' · ')
    lines.push(kind + '原因：' + (short(reason, 1200) || '内核未提供原因' + (p.fromStatus ? '（从 ' + str(p.fromStatus) + ' 转入 failed）' : '')),
      '请核对内核记录，说明影响和下一步。')
  }
  lines.push('请在当前主聊天用 3~5 行中文直接向主人汇报项目、任务、状态和要点，无需另发回传。')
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
  snapshot?: Awaited<ReturnType<KernelClient['readLedger']>>
  run: Run
  log?(message: string): void
  onEvents?(events: KernelEvent[]): void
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
  const { storage, run, client, clock, active } = options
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
  if (events.length) options.onEvents?.(events)
  if (pending.some(r => !events.some(e => e.seq === r.seq && e.eventId === r.eventId)))
    throw new Error('内核事件流和未结回执不一致')
  let snapshot: Options['snapshot']
  let dirty = false, attempts = 0
  for (const event of events) {
    if (!active() || attempts >= MAX_SENDS_PER_POLL) break
    const previous = pending.find(r => r.seq === event.seq)
    if (event.seq <= journal.cursor && !previous) continue
    journal.cursor = Math.max(event.seq, journal.cursor)
    dirty = true
    const kind = kindOf(event)
    if (!kind) {
      if (previous) {
        if (event.eventType === 'decision.opened') {
          previous.decisionId = event.entityId
          previous.resolution = 'closed'
          previous.resolvedAt = clock()
        } else {
          journal.receipts.splice(journal.receipts.indexOf(previous), 1)
        }
      }
      continue
    }
    // Read after the page, so even tasks created during a queue refresh have an owner.
    snapshot ??= await client.readLedger()
    const { ledger } = snapshot
    if (!previous && event.ts < journal.seedBefore) continue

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
    const receipt: Receipt = {
      eventId: event.eventId, seq: event.seq, subject: message.subject, projectId: message.projectId,
      ...(event.eventType === 'decision.opened' ? { decisionId: event.entityId } : {}),
      attempts: (previous?.attempts ?? 0) + 1, state: 'reserved', at: clock(), target: KERNEL_TARGET + '/Home'
    }
    if (previous) journal.receipts.splice(journal.receipts.indexOf(previous), 1)
    journal.receipts.push(receipt)
    if (!active()) break
    await storage.write(journal)
    if (!active()) break
    attempts++
    try {
      await run(['orchestration', 'send', '--to', KERNEL_TARGET,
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
