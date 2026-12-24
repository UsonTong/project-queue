// @ts-ignore Node built-in
import { createHash } from 'node:crypto'
import { isBotMissingError, object, rows, short, str } from './queue-core.ts'
import type { Row } from './queue-core'
import type { StallExpiry, StallKind, StallMode, StallReceipt, StallReport, StalledDispatch } from './protocol'
import { createBackgroundChatSender, type SendBotHandoff } from './background-chat.ts'

export const STALL_INTERVAL = 5 * 60_000
const IDLE_LIMIT = 20 * 60_000
const RESUME_LIMIT = 2
const INBOX_LIMIT = 500
const QUOTA_RULES = [
  /\bquota\b.{0,45}\b(?:reached|exceeded|exhausted)\b/i,
  /\b(?:reached|exceeded|exhausted)\b.{0,45}\b(?:quota|usage limit)\b/i,
  /\b(?:usage|rate|token|message|credit)[ _-]+limit(?:s|ed|ing)?\b|\b(?:rate_limit_exceeded|insufficient_quota|too many requests)\b/i,
  /额度.{0,12}(?:用完|耗尽|已达)|达到.{0,12}(?:限额|上限)/
]
const KERNEL = /(?:^|[^a-z\d])agent[-_]kernel(?:$|[^a-z\d])/i
const LABEL: Record<StallKind, string> = { quota: '额度用完', interruption: '被中断', idle: '自己停一轮', exited: '异常退出', expired: '已过期' }
const CLOSED_ITEMS = new Set(['done', 'cancelled', 'canceled'])

type Execute = (args: string[]) => Promise<Row>
type Probe = { fingerprint: string; since: number }
type Entry = { resumes: StallReceipt[]; notification: StallReceipt | null; probe?: Probe }
type Journal = Record<string, Entry>
type Storage = { read(): Promise<unknown>; write(journal: Journal): Promise<void> }
type Options = {
  sendBackground?: SendBotHandoff
  botForSession?: (address: string) => Promise<string>
  run: Execute
  storage: Storage
  clock: () => number
  mode: Exclude<StallMode, 'off'>
  active: () => boolean
  kernelWorkspace: (workspace: string) => boolean
  projectName: (dispatchId: string, workspace: string) => string
  fallback: string
}

export const emptyStallReport = (mode: StallMode): StallReport => ({ mode, checkedAt: 0, runs: 0, waiting: [], stalled: [], errors: 0 })

const field = (row: Row, ...keys: string[]) => keys.map(key => str(row[key])).find(Boolean) || ''
const list = (row: Row, key: string) => {
  if (!Array.isArray(row[key])) throw new Error('Orca 巡检缺少字段 ' + key)
  return rows(row[key])
}
const stamp = (value: unknown): number => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const text = str(value)
  return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(text) ? text.replace(' ', 'T') + 'Z' : text) || 0
}
const working = (state: string, outcome: string) =>
  ['ready', 'in_progress'].includes(state) && (!outcome || outcome === 'in_progress')

function workerFields(row: Row) {
  const projection = object(row.projection), resource = object(row.resource)
  const attention = row.attention ?? object(projection.attention).categories
  const stage = object(projection.stage)
  return {
    id: field(row, 'dispatchId') || field(projection, 'dispatchId'),
    task: field(row, 'taskId') || field(projection, 'taskId'),
    workspace: field(row, 'workspace') || field(object(projection.workspace), 'id') || field(resource, 'worktreeId'),
    state: field(row, 'state', 'workerState') || field(stage, 'worker'),
    outcome: field(row, 'outcome') || field(projection, 'outcome'),
    liveness: field(row, 'liveness') || field(object(projection.liveness), 'verdict'),
    interrupted: attention === 'interruption' || Array.isArray(attention) && attention.includes('interruption'),
    handle: field(row, 'terminal', 'agentTerminalHandle') || field(resource, 'terminalHandle'),
    session: field(resource, 'endpointIncarnation').replace(/^structured:/, ''),
    activity: stamp(row.lastActivityAt)
  }
}

function payloadOf(message: Row) {
  if (typeof message.payload !== 'string') return object(message.payload)
  try { return object(JSON.parse(message.payload)) } catch { return {} }
}

function waitsForHuman(row: Row) {
  const observation = object(row.observation)
  const attention = row.attention ?? object(object(row.projection).attention).categories
  return [row.waitingOnHuman, observation.waitingOnHuman, object(row.worker).waitingOnHuman].some(value => value === true || value === 'yes') ||
    Boolean(observation.agentWait) || Array.isArray(attention) && attention.some(value => value === 'waiting_on_human' || value === 'human_input')
}

function mailForWorker(messages: Row[], gates: Row[], worker: ReturnType<typeof workerFields>) {
  const identities = new Set([worker.id, 'dispatch:' + worker.id, worker.handle, worker.session && 'orca_session_id:' + worker.session].filter(Boolean))
  const owns = (message: Row) => {
    const data = payloadOf(message), dispatch = field(data, 'dispatchId', 'dispatch_id')
    if (dispatch) return dispatch === worker.id
    const task = field(data, 'taskId', 'task_id')
    return task ? task === worker.task : identities.has(field(message, 'from', 'from_handle'))
  }
  const answered = new Set(messages.filter(message => ['status', 'reply'].includes(str(message.type)))
    .map(message => field(payloadOf(message), 'requestId') || field(message, 'threadId', 'thread_id')).filter(Boolean))
  return {
    done: messages.some(message => message.type === 'worker_done' && owns(message)),
    waiting: gates.some(gate => {
      const dispatch = field(gate, 'dispatchId', 'dispatch_id')
      return dispatch ? dispatch === worker.id : Boolean(worker.task && field(gate, 'taskId', 'task_id') === worker.task)
    }) || messages.some(message => ['question', 'ask', 'decision_gate'].includes(str(message.type)) && owns(message) &&
      !message.answeredAt && !message.answered_at && !answered.has(str(message.id)))
  }
}

function readEvidence(read: Row) {
  const messages = rows(object(read.transcript).messages)
  const terminal = object(read.terminal)
  const terminalText = field(terminal, 'text', 'output', 'content') || str(read.output) ||
    (Array.isArray(terminal.lines) ? terminal.lines.map(line => str(line) || field(object(line), 'text', 'content')).join('\n') : '')
  let activity = Math.max(stamp(terminal.lastActivityAt), stamp(read.lastActivityAt))
  let text = terminalText, outputAt = activity
  for (const message of messages) {
    const at = stamp(message.timestamp)
    activity = Math.max(activity, at)
    if (message.role === 'user') {
      text = ''
      outputAt = 0
    } else if (['assistant', 'system', 'tool'].includes(str(message.role))) {
      const output = rows(message.blocks).map(block => block.type === 'text' ? str(block.text) :
        block.type === 'tool-result' && block.isError === true ? str(block.output) : '').filter(Boolean).join('\n')
      if (output) {
        text = output
        outputAt = at
      }
    }
  }
  const lines = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const finalLines = lines.slice(-4)
  const quotaLine = [...finalLines].reverse().find(line => QUOTA_RULES.some(rule => rule.test(line))) || ''
  const timingLines = finalLines.slice(Math.max(0, finalLines.indexOf(quotaLine))).join(' ')
  const retry = timingLines.match(/\b(?:resets?|retry|try again|available)(?:\s+again)?\s+(?:in|after)\s+((?:\d+\s*(?:hours?|hrs?|minutes?|mins?|seconds?|secs?|[hms])\s*)+)/i)
  const at = timingLines.match(/\b(?:resets?|retry|try again)\s+(?:at|on)\s+([^。;]+)/i)
  let duration = 0
  if (retry) for (const unit of retry[1].matchAll(/(\d+)\s*([hms])[a-z]*/gi)) {
    duration += Number(unit[1]) * ({ h: 3_600_000, m: 60_000, s: 1000 } as Record<string, number>)[unit[2].toLowerCase()]
  }
  const reset = new Date(outputAt + duration)
  const recovery = duration && outputAt && Number.isFinite(reset.valueOf()) ? reset.toISOString() : str(at?.[1] || retry?.[1])
  return { activity, lastLine: short(lines.at(-1) || '', 320), quotaLine, recovery: short(recovery, 96),
    fingerprint: terminalText ? createHash('sha256').update(terminalText).digest('hex') : '' }
}

async function paged(run: Execute, args: string[], key: string, full = true) {
  const result: Row[] = [], seen = new Set<string>()
  let cursor = ''
  do {
    const page = await run([...args, '--limit', '100', '--json', ...(full ? ['--full'] : []), ...(cursor ? ['--cursor', cursor] : [])])
    result.push(...list(page, key))
    const metadata = object(page.page)
    cursor = field(page, 'nextCursor') || field(metadata, 'nextCursor')
    if ((!cursor && metadata.hasMore === true) || (cursor && seen.has(cursor))) throw new Error('Orca 巡检分页未完成')
    if (cursor) seen.add(cursor)
  } while (cursor)
  return result
}

function newerDispatch(workers: Row[], worker: ReturnType<typeof workerFields>) {
  const ordered = workers.map(workerFields)
  const position = ordered.findIndex(row => row.id === worker.id)
  if (position < 0) throw new Error('Orca 已不再列出该 dispatch')
  if (!worker.workspace) return ''
  // worker-list orders every page newest first using the dispatch creation order.
  return ordered.slice(0, position).find(row => row.workspace === worker.workspace)?.id ?? ''
}

function freshEntry(): Entry { return { resumes: [], notification: null } }

function detect(liveness: string, interrupted: boolean, quota: string, activity: number, now: number): StallKind | null {
  if (liveness === 'exited' && quota) return 'quota'
  if (interrupted) return 'interruption'
  if (liveness === 'live' && activity && now - activity > IDLE_LIMIT) return 'idle'
  if (liveness === 'exited') return 'exited'
  return null
}

function coordinator(run: Row, detail: Row, brief: Row) {
  const bound = field(run, 'coordinator_handle', 'coordinatorHandle', 'coordinatorSessionId') || field(detail, 'coordinatedFrom')
  const preamble = str(brief.preamble).split(/\r?\n/, 4).join('\n')
  const candidate = bound || preamble.match(/^Your coordinator's Orca session ID is:\s*(orca_session_id:[a-f\d-]{36})\s*$/im)?.[1] || ''
  if (/^(?:orca_session_id:|term_|dispatch:|bot:)[\w:-]+$/.test(candidate)) return candidate
  return /^[a-f\d-]{36}$/i.test(candidate) ? 'orca_session_id:' + candidate : ''
}

async function sendStall(stall: StalledDispatch, options: Options, sendBackground: SendBotHandoff) {
  const { run, botForSession } = options
  if (stall.action === 'continue') return run(['orchestration', 'send', '--to', stall.recipient, '--subject', '继续', '--body',
    '你上一轮停下了，没有发 worker_done。请从当前进度接着做完原任务，完成后按原要求发 worker_done。', '--json'])
  const lines = [
    `项目：${stall.project}\n任务：${stall.title}\nDispatch：${stall.dispatchId}\nRun：${stall.runId}`,
    `停工：${LABEL[stall.kind]}${stall.resumes.length >= RESUME_LIMIT ? '（已自动续做 2 次）' : ''}`,
    `最后输出（原文）：${stall.lastLine || '未取得'}`,
    stall.kind === 'quota' ? `预计恢复：${stall.recovery || '工位未提供时间'}。建议换 Claude 或 Codex 工位重新派发。` :
      '请检查任务进度，换工位重新派发或处理。'
  ]
  const subject = '[停工巡检] ' + stall.title
  const body = lines.join('\n')
  const target = stall.recipient.startsWith('bot:') ? stall.recipient :
    stall.recipient.startsWith('orca_session_id:') ? await botForSession?.(stall.recipient) : ''
  if (target) return sendBackground({ target, subject, body })
  return run(['orchestration', 'send', '--to', stall.recipient, '--type', 'handoff', '--subject', subject, '--body', body, '--json'])
}

export async function sweepStalls(options: Options): Promise<StallReport> {
  const { run, storage, clock } = options
  const sendBackground = options.sendBackground ?? createBackgroundChatSender(run)
  const report = emptyStallReport(options.mode)
  const journal = object(await storage.read()) as Journal
  let saved = JSON.stringify(journal)
  const persist = async () => {
    const next = JSON.stringify(journal)
    if (next !== saved) {
      await storage.write(journal)
      saved = next
    }
  }
  const args = (verb: string, ...rest: string[]) => ['orchestration', verb, ...rest]
  const fetch = (verb: string, ...rest: string[]) => run(args(verb, ...rest, '--json'))
  const readInbox = async (runId: string) => {
    const inbox = await fetch('inbox', '--run', runId, '--limit', String(INBOX_LIMIT), '--full')
    const messages = list(inbox, 'messages')
    if (messages.length >= INBOX_LIMIT || inbox.nextCursor) throw new Error('待答消息检查超出单次读取上限')
    return messages
  }
  const readGates = async (runId: string) => list(await fetch('gate-list', '--run', runId, '--status', 'pending', '--full'), 'gates')
  const readWorkers = (runId: string) => paged(run, args('worker-list', '--run', runId), 'workers')
  let botList: Promise<string[]> | undefined
  function localBots() {
    return botList ??= run(['bot', 'list', '--json']).then(result => {
      const names = [...new Set(list(result, 'bots').map(bot => str(bot.name)).filter(Boolean))]
      return names.includes(options.fallback) ? [options.fallback, ...names.filter(name => name !== options.fallback)] : names
    })
  }

  async function expiryFor(worker: ReturnType<typeof workerFields>, inventory: () => Promise<Row[]>): Promise<StallExpiry | undefined> {
    let linked = false
    for (const bot of await localBots()) {
      let items: Row[]
      try {
        items = await paged(run, ['bot', 'item', 'list', '--bot', bot, '--all', '--link', 'dispatch:' + worker.id], 'items', false)
      } catch (error) {
        if (bot !== options.fallback && isBotMissingError(error)) continue
        throw error
      }
      linked ||= items.length > 0
      const closed = items.find(item => CLOSED_ITEMS.has(str(item.status).toLowerCase()))
      if (closed) return { reason: 'closed-item', bot, number: typeof closed.number === 'number' ? closed.number : null, status: str(closed.status) }
      if (items.some(item => !str(item.status))) throw new Error('待办缺少状态')
    }
    if (linked) return
    const dispatchId = newerDispatch(await inventory(), worker)
    if (dispatchId) return { reason: 'newer-dispatch', dispatchId }
  }

  const openRuns = (await paged(run, args('run-list'), 'runs')).filter(row =>
    !['closed', 'completed', 'cancelled', 'canceled', 'archived', 'done', 'failed'].includes(field(row, 'status', 'state')))
  // One inventory covers all runs and shares its first page with canvas usage.
  // A scoped read is still required if Orca binds the CLI to a single run.
  let bound = false
  const inventory = await paged(async argv => {
    const result = await run(argv)
    bound ||= object(result.scope).source === 'bound'
    return result
  }, args('worker-list'), 'workers')
  const workersByRun = new Map<string, Row[]>()
  for (const worker of inventory) {
    const id = field(worker, 'runId') || field(object(worker.projection), 'runId')
    if (!id) continue
    const workers = workersByRun.get(id)
    if (workers) workers.push(worker)
    else workersByRun.set(id, [worker])
  }
  const pending: { stall: StalledDispatch; worker: ReturnType<typeof workerFields>; activity: number; fingerprint: string }[] = []
  const probed = new Set<string>()
  let index = 0

  async function scanRuns() {
    while (index < openRuns.length) {
      const runRow = openRuns[index++], runId = str(runRow.id)
      if (!runId) continue
      try {
        const workers = bound ? await readWorkers(runId) : workersByRun.get(runId) ?? []
        report.runs++
        const candidates = workers.filter(row => {
          const w = workerFields(row)
          return w.id && working(w.state, w.outcome) && (w.interrupted || ['live', 'exited'].includes(w.liveness))
        })
        if (!candidates.length) continue
        const [inbox, gate, taskRows] = await Promise.allSettled([
          readInbox(runId), readGates(runId),
          fetch('task-list', '--run', runId, '--brief')
        ])
        if (inbox.status === 'rejected' || gate.status === 'rejected') throw new Error('无法核对待答消息')
        const tasks = taskRows.status === 'fulfilled' ? rows(taskRows.value.tasks) : []
        for (const row of candidates) {
          try {
            const worker = workerFields(row), { id, workspace } = worker
            const mail = mailForWorker(inbox.value, gate.value, worker)
            if (mail.done) continue
            if (mail.waiting || waitsForHuman(row)) {
              report.waiting.push(id)
              continue
            }
            const detail = await fetch('worker-show', '--dispatch', id, '--full')
            if (waitsForHuman(detail) || waitsForHuman(object(detail.projection))) {
              report.waiting.push(id)
              continue
            }
            const current = workerFields(detail)
            if (current.state && !working(current.state, current.outcome)) continue
            const liveness = current.liveness || worker.liveness
            const interrupted = current.id ? current.interrupted : worker.interrupted
            let read: Row = {}
            try { read = await fetch('worker-read', '--dispatch', id, '--limit', '8') }
            catch { if (liveness === 'live' && !interrupted) throw new Error('无法读取 worker 的最新活动') }
            if (waitsForHuman(read)) { report.waiting.push(id); continue }
            const observed = workerFields(read)
            if (observed.state && !working(observed.state, observed.outcome)) continue
            const evidence = readEvidence(read), now = clock()
            const entry = Object.hasOwn(journal, id) ? journal[id] : freshEntry()
            let activity = Math.max(evidence.activity, worker.activity, current.activity, stamp(object(detail.dispatch).progressUpdatedAt))
            if (!activity && evidence.fingerprint && liveness === 'live') {
              probed.add(id)
              const previous = entry.probe
              entry.probe = previous?.fingerprint === evidence.fingerprint ? previous : { fingerprint: evidence.fingerprint, since: now }
              activity = entry.probe?.since ?? now
              journal[id] = entry
            }
            const kind = detect(observed.liveness || liveness, observed.id ? observed.interrupted : interrupted, evidence.quotaLine, activity, now)
            if (!kind) continue

            const brief: Row = await fetch('brief', '--dispatch', id).catch(() => ({}))
            const task: Row = tasks.find(task => task.id === worker.task) || {}
            const project = field(runRow, 'projectName', 'project') || options.projectName(id, workspace) || field(runRow, 'objective') || runId
            const kernel = options.kernelWorkspace(workspace) || [runRow, row, detail, task, brief].some(metadata =>
              metadata.source === 'kernel' || metadata.origin === 'kernel' || KERNEL.test([metadata.source, metadata.origin, metadata.coordinator_handle,
                metadata.objective, metadata.preamble, workspace].map(str).join(' ')))
            let expiry: StallExpiry | undefined, linkCheckFailed = false
            try { expiry = await expiryFor(worker, () => Promise.resolve(workers)) }
            catch { linkCheckFailed = true; report.errors++ }
            const resume = kind === 'idle' || kind === 'interruption'
            const lastResume = entry.resumes.at(-1)?.at ?? 0
            const cooling = lastResume > 0 && now - lastResume <= (kind === 'idle' ? IDLE_LIMIT : STALL_INTERVAL - 1)
            const action = expiry || linkCheckFailed || kernel || entry.notification || resume && cooling ? null :
              resume && entry.resumes.length < RESUME_LIMIT ? 'continue' : 'handoff'
            const recipient = action === 'continue' ? 'dispatch:' + id : action === 'handoff' ? coordinator(runRow, detail, brief) || 'bot:' + options.fallback : ''
            const stall: StalledDispatch = { dispatchId: id, runId, project, title: field(task, 'title', 'task_title') || field(runRow, 'objective') || id,
              kind: expiry ? 'expired' : kind, ...(expiry && { expiry }), lastLine: evidence.lastLine,
              recovery: kind === 'quota' ? evidence.recovery : '', kernel, action, recipient,
              resumes: [...entry.resumes], notification: entry.notification }
            report.stalled.push(stall)
            if (action) pending.push({ stall, worker, activity, fingerprint: evidence.fingerprint })
          } catch { report.errors++ }
        }
      } catch { report.errors++ }
    }
  }

  await Promise.all([scanRuns(), scanRuns()])
  if (!report.errors) for (const [id, entry] of Object.entries(journal)) {
    if (entry.probe && !probed.has(id)) delete entry.probe
    if (!entry.probe && !entry.notification && !entry.resumes.length) delete journal[id]
  }
  for (const { stall, worker, activity, fingerprint } of pending) {
    if (!options.active() || options.mode !== 'active') break
    if (options.kernelWorkspace(worker.workspace)) continue
    try {
      const [detail, messages, gates] = await Promise.all([
        fetch('worker-show', '--dispatch', worker.id, '--full'), readInbox(stall.runId), readGates(stall.runId)
      ])
      const current = workerFields(detail), mail = mailForWorker(messages, gates, worker)
      if (mail.waiting || waitsForHuman(detail) || waitsForHuman(object(detail.projection))) report.waiting.push(worker.id)
      const settled = mail.done || current.state && !working(current.state, current.outcome)
      const resumed = (stall.kind === 'quota' || stall.kind === 'exited') && current.liveness === 'live' ||
        stall.kind === 'interruption' && current.id && !current.interrupted
      let runningAgain = false
      if (stall.kind === 'idle') {
        const read = await fetch('worker-read', '--dispatch', worker.id, '--limit', '8'), evidence = readEvidence(read)
        runningAgain = Boolean(current.liveness && current.liveness !== 'live') || stamp(object(detail.dispatch).progressUpdatedAt) > activity ||
          evidence.activity > activity || evidence.fingerprint !== fingerprint || waitsForHuman(read)
      }
      if (report.waiting.includes(worker.id) || settled || resumed || runningAgain) {
        report.stalled = report.stalled.filter(entry => entry.dispatchId !== worker.id)
        continue
      }
      const expiry = await expiryFor(worker, () => readWorkers(stall.runId))
      if (expiry) {
        stall.kind = 'expired'
        stall.expiry = expiry
        stall.action = null
        stall.recipient = ''
        continue
      }
    } catch { report.errors++; stall.action = null; stall.recipient = ''; continue }
    if (!options.active() || options.kernelWorkspace(worker.workspace)) continue
    const entry = Object.hasOwn(journal, stall.dispatchId) ? journal[stall.dispatchId] : freshEntry()
    const receipt: StallReceipt = { at: clock(), state: 'reserved', to: stall.recipient }
    if (stall.action === 'continue') entry.resumes.push(receipt)
    else entry.notification = receipt
    journal[stall.dispatchId] = entry
    // Reserve before delivery. An unknown result after a crash or timeout must never replay the same action.
    await persist()
    try {
      if (!options.active()) break
      await sendStall(stall, options, sendBackground)
      receipt.state = 'sent'
    } catch { receipt.state = 'failed'; report.errors++ }
    stall.resumes = [...entry.resumes]
    stall.notification = entry.notification
    stall.action = null
    await persist()
  }
  await persist()
  report.checkedAt = clock()
  report.stalled.sort((a, b) => a.dispatchId.localeCompare(b.dispatchId))
  report.waiting.sort()
  return report
}
