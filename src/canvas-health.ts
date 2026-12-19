import type { CanvasTask } from './protocol'

type Progress = { text: string; at: number }
type Fault = { bot: string; model: string; reason: string; at: number }
export type ReportHistory = { progress?: Progress; fault?: Fault; recoveredAt?: number; exitedAt?: number }
type Health = Fault & { execution: string; progress?: Progress; recoveredAt?: number }

// Canvas-only presentation metadata. Older snapshots carry none.
export function health(task: CanvasTask) {
  return (task as CanvasTask & { reportHealth?: Health }).reportHealth
}
export function reportingFault(task: CanvasTask) {
  const info = health(task)
  return !!info && !info.recoveredAt
}

export function safeText(text: string) {
  return text.replace(/https?:\/\/[^\s，。]+/gi, '[地址已隐藏]')
    .replace(/(?:\b(?:authorization|bearer|api[-_ ]?key|[\w-]*token|password|secret|cookie)\b["']?\s*[:=]?\s*|(?:sk|ghp)[-_])[^\n，。]*/gi, '[已隐藏]')
}

// The worker emits this warning without a provider or model prefix.
export const workerBalanceWarning = (text: string) => /^⚠\uFE0F?\s*insufficient account balance[.!]?$/i.test(text.trim())

function modelFailure(text: string, modelContext: boolean) {
  if (/insufficient account balance|余额不足/i.test(text)) {
    if (/支付|订单|钱包|付款|退款|银行|\b(?:payment|wallet|checkout|refund|order)\b/i.test(text)) return ''
    return modelContext || /模型(?:调用|请求|服务|报错|错误)|跟进模型|调用模型|\b(?:model|llm)[ ._-]+(?:call|request|error|api)|\b(?:openai|anthropic)\b/i.test(text)
      ? '额度不足' : ''
  }
  if (!modelContext && !/模型|大语言模型|\b(?:llm|model|openai|anthropic|codex|claude|invalid_api_key)\b/i.test(text)) return ''
  if (/\b401\b|unauthorized|invalid_api_key|鉴权失败|认证失败/i.test(text)) return /\b401\b/.test(text) ? '鉴权失败（401）' : '鉴权失败'
  if (/\b403\b|forbidden/i.test(text)) return '访问被拒绝（403）'
  if (/insufficient_quota|额度耗尽/i.test(text)) return '额度不足'
  if (/\b429\b|rate.limit|限流/i.test(text)) return '请求受限'
  if (/\b50[0234]\b|服务不可用|overloaded/i.test(text)) return '服务不可用'
  if (/超时|timed? ?out/i.test(text)) return '请求超时'
  return /模型(?:调用|请求)?失败|model[_ .-]error/i.test(text) ? '模型调用失败' : ''
}

export function observe(h: ReportHistory, raw: string, at: number, bot = '', model = '', modelContext = false, trusted = true) {
  const text = raw.trim()
  if (!text) return
  const reason = modelFailure(text, modelContext || (!!model && /^(?:HTTP\s*)?(?:401|403|429|50[0234])\b/i.test(text)))
  const progress = text.match(/(?:已?完成|进度)\s*[:：]?\s*\d+\s*\/\s*\d+/)?.[0]
  if (reason && (!h.fault || at >= h.fault.at)) {
    const name = model || text.match(/(?:模型|model)\s*[:=：]\s*([a-z][\w./-]*)/i)?.[1] || ''
    h.fault = { reason, at, bot: safeText(bot) || '未知', model: /^[\w./-]{1,100}$/.test(name) ? safeText(name) : '未知' }
    if (!at || !h.recoveredAt || at >= h.recoveredAt) delete h.recoveredAt
  }
  if (reason) {
    if (!h.progress && progress) h.progress = { text: progress, at: 0 }
    return
  }

  // Activity timestamps can advance while the same old assistant text is replayed.
  if (!trusted || /等待|等候|待完成|未完成|失败|错误|异常|退出|中断|不足|⚠|\b(?:waiting|pending|failed|error|exited|insufficient|401|403|429)\b/i.test(text)) return
  if (!progress && !/已(?:完成|验证|通过|交付|修复)|(?:回报|上报|验证|测试|构建)(?:成功|通过|已恢复)|\b(?:completed|succeeded|passed)\b/i.test(text)) return
  const summary = safeText(text).slice(0, 130)
  if (h.progress && (at <= h.progress.at || h.progress.text === summary)) return
  if (h.fault && (!h.fault.at || at <= h.fault.at)) return
  if (h.fault && !h.recoveredAt && progress) {
    const previous = h.progress?.text.match(/(\d+)\s*\/\s*(\d+)/)
    const current = progress.match(/(\d+)\s*\/\s*(\d+)/)
    if (previous && current && previous[2] === current[2] && Number(current[1]) <= Number(previous[1])) return
  }
  h.progress = { text: summary, at }
  if (h.fault && !h.recoveredAt) h.recoveredAt = at
}

export const executionLabel = (value?: string) => value === '执行中' ? value : '执行' + (value || '未知')

export function presentHealth(task: CanvasTask, h?: ReportHistory, working = false) {
  if (!h?.fault) return
  const execution = task.source === 'session' && h.exitedAt ? '已退出'
    : task.source === 'session' && !working ? '未知'
    : task.status === 'done' ? '已完成'
    : task.status === 'failed' ? '失败'
    : task.status === 'canceled' || task.status === 'cancelled' ? '已取消'
    : h.exitedAt ? '已退出'
    : working ? '执行中' : '未知'
  const reportHealth: Health = { ...h.fault, execution, progress: h.progress, recoveredAt: h.recoveredAt }
  Object.assign(task, { reportHealth })
  if (!h.recoveredAt) {
    if (task.tone !== 'decision' && task.tone !== 'failed') task.label = '回报异常'
    task.detail = executionLabel(execution) + ' · 进度回报异常 · ' + h.fault.reason
  }
}
