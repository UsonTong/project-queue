import type { KernelOutboxItem, KernelOutboxSummary } from './kernel-client'
import { OUTBOX_ALERT_MAX_ITEMS, OUTBOX_PENDING_ALERT_MS, type OutboxAlert, type OutboxAlertItem } from './protocol.ts'

export function emptyOutboxAlert(): OutboxAlert {
  return {
    enabled: false,
    shouldAlert: false,
    pendingCount: 0,
    sendingCount: 0,
    deadCount: 0,
    oldestPendingAgeMs: 0,
    lastError: null,
    lastErrorCode: null,
    lastSuccessAt: null,
    items: []
  }
}

export function shouldTriggerOutboxAlert(summary: Pick<KernelOutboxSummary, 'deadCount' | 'oldestPendingAgeMs'> | null | undefined): boolean {
  if (!summary) return false
  return summary.deadCount > 0 || summary.oldestPendingAgeMs >= OUTBOX_PENDING_ALERT_MS
}

function clipText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length <= max) return trimmed
  return trimmed.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

export function toOutboxAlertItem(item: KernelOutboxItem): OutboxAlertItem | null {
  if (item.status !== 'pending' && item.status !== 'sending' && item.status !== 'dead') return null
  return {
    id: item.id,
    eventType: item.eventType,
    status: item.status,
    attempts: item.attempts,
    maxAttempts: item.maxAttempts,
    title: clipText(item.title || item.entityKey || item.eventId, 120) || `通知 #${item.id}`,
    lastError: clipText(item.lastError, 200),
    lastErrorCode: clipText(item.lastErrorCode, 64),
    createdAt: item.createdAt
  }
}

export function buildOutboxAlert(
  summary: KernelOutboxSummary | null | undefined,
  items: KernelOutboxItem[] = []
): OutboxAlert {
  if (!summary) return emptyOutboxAlert()
  const shouldAlert = shouldTriggerOutboxAlert(summary)
  const compactItems = shouldAlert
    ? items
      .map(toOutboxAlertItem)
      .filter((entry): entry is OutboxAlertItem => entry !== null)
      .slice(0, OUTBOX_ALERT_MAX_ITEMS)
    : []
  return {
    enabled: summary.enabled,
    shouldAlert,
    pendingCount: summary.pendingCount,
    sendingCount: summary.sendingCount,
    deadCount: summary.deadCount,
    oldestPendingAgeMs: summary.oldestPendingAgeMs,
    lastError: clipText(summary.lastError, 240),
    lastErrorCode: clipText(summary.lastErrorCode, 64),
    lastSuccessAt: summary.lastSuccessAt,
    items: compactItems
  }
}

export function formatOutboxAgeZh(ageMs: number): string {
  const safe = Math.max(0, Math.floor(ageMs || 0))
  if (safe < 60_000) return `${Math.max(1, Math.ceil(safe / 1000))} 秒`
  const totalMinutes = Math.floor(safe / 60_000)
  if (totalMinutes < 60) return `${totalMinutes} 分钟`
  const hours = Math.floor(totalMinutes / 60)
  const remMin = totalMinutes % 60
  return remMin > 0 ? `${hours} 小时 ${remMin} 分钟` : `${hours} 小时`
}

export function formatOutboxEventTypeZh(eventType: string): string {
  switch (eventType) {
    case 'task.completed': return '完工'
    case 'task.failed': return '失败'
    case 'task.delivery_failed': return '交付失败'
    case 'circuit.tripped': return '熔断'
    case 'decision.opened': return '待拍板'
    default: return '通知'
  }
}

export function formatOutboxStatusZh(status: OutboxAlertItem['status']): string {
  switch (status) {
    case 'dead': return '死信'
    case 'sending': return '发送中'
    default: return '待发'
  }
}

export function formatOutboxSummaryHeadline(alert: OutboxAlert): string {
  const parts: string[] = []
  if (alert.deadCount > 0) parts.push(`${alert.deadCount} 条死信`)
  const waiting = alert.pendingCount + alert.sendingCount
  if (waiting > 0) parts.push(alert.deadCount > 0 ? `${waiting} 条待发` : `${waiting} 条滞留`)
  if (alert.oldestPendingAgeMs >= OUTBOX_PENDING_ALERT_MS) {
    parts.push(`最长滞留 ${formatOutboxAgeZh(alert.oldestPendingAgeMs)}`)
  }
  return parts.length ? `通知通道异常：${parts.join(' · ')}` : '通知通道异常'
}
