import { useState } from 'react'
import type { OutboxAlert, OutboxAlertItem } from './protocol'
import {
  formatOutboxEventTypeZh,
  formatOutboxStatusZh,
  formatOutboxSummaryHeadline
} from './outbox-alert'

const rpc = window.orca.plugin

function truncateReason(text: string | null | undefined, max = 120): string {
  if (!text) return ''
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return trimmed.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

export function OutboxAlertBanner({
  alert,
  onReplayed,
  notify
}: {
  alert?: OutboxAlert
  onReplayed?: () => void
  notify?: (msg: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [replayingAll, setReplayingAll] = useState(false)
  const [replayingIds, setReplayingIds] = useState<Record<number, boolean>>({})
  const [feedback, setFeedback] = useState('')

  if (!alert?.shouldAlert) return null

  const headline = formatOutboxSummaryHeadline(alert)
  const reason = alert.lastError || alert.lastErrorCode || ''
  const items: OutboxAlertItem[] = Array.isArray(alert.items) ? alert.items.slice(0, 5) : []

  const handleReplayDead = async () => {
    if (replayingAll) return
    setReplayingAll(true)
    setFeedback('')
    try {
      const res = await rpc.request('outbox.replayDead', undefined)
      const msg = res?.message || (res?.replayed ? `已重新入队 ${res.replayed} 条通知` : '当前没有可重推的死信')
      setFeedback(msg)
      notify?.(msg)
      onReplayed?.()
    } catch (error) {
      const msg = error instanceof Error ? error.message : '重推失败，请稍后重试'
      setFeedback(msg)
      notify?.(msg)
    } finally {
      setReplayingAll(false)
    }
  }

  const handleReplayItem = async (id: number) => {
    if (replayingIds[id]) return
    setReplayingIds(prev => ({ ...prev, [id]: true }))
    setFeedback('')
    try {
      const res = await rpc.request('outbox.replayItem', { id })
      const msg = res?.message || `已重推通知 #${id}`
      setFeedback(msg)
      notify?.(msg)
      onReplayed?.()
    } catch (error) {
      const msg = error instanceof Error ? error.message : `重推通知 #${id} 失败`
      setFeedback(msg)
      notify?.(msg)
    } finally {
      setReplayingIds(prev => {
        const next = { ...prev }
        delete next[id]
        return next
      })
    }
  }

  return (
    <section className="outboxAlertBanner" role="alert" aria-live="polite">
      <div className="outboxAlertTop">
        <div className="outboxAlertInfo">
          <span className="outboxAlertDot" aria-hidden />
          <div className="outboxAlertText">
            <div className="outboxAlertHeadline">{headline}</div>
            {reason && (
              <div className="outboxAlertReason" title={reason}>
                最近错误：{truncateReason(reason, 120)}
              </div>
            )}
            {feedback && <div className="outboxAlertFeedback">{feedback}</div>}
          </div>
        </div>
        <div className="outboxAlertActions">
          {items.length > 0 && (
            <button
              type="button"
              className="outboxAlertToggle"
              aria-expanded={expanded}
              onClick={() => setExpanded(v => !v)}
            >
              {expanded ? '收起详情' : `异常详情 (${items.length})`}
            </button>
          )}
          {alert.deadCount > 0 ? (
            <button
              type="button"
              className="outboxAlertPrimary"
              disabled={replayingAll}
              onClick={() => void handleReplayDead()}
            >
              {replayingAll ? '重推中…' : '一键重推'}
            </button>
          ) : (
            <button
              type="button"
              className="outboxAlertToggle"
              onClick={() => onReplayed?.()}
            >
              刷新状态
            </button>
          )}
        </div>
      </div>

      {expanded && items.length > 0 && (
        <ul className="outboxAlertList">
          {items.map(item => {
            const busy = Boolean(replayingIds[item.id]) || replayingAll
            return (
              <li key={item.id} className="outboxAlertItem">
                <span className={`outboxKindTag is-${item.status}`}>{formatOutboxEventTypeZh(item.eventType)}</span>
                <span className="outboxItemMain">
                  <span className="outboxItemTitle" title={item.title}>{item.title}</span>
                  <span className="outboxItemMeta">
                    {formatOutboxStatusZh(item.status)} · 重试 {item.attempts}/{item.maxAttempts}
                    {item.lastError ? ` · ${truncateReason(item.lastError, 72)}` : ''}
                  </span>
                </span>
                <button
                  type="button"
                  className="outboxItemReplay"
                  disabled={busy}
                  onClick={() => void handleReplayItem(item.id)}
                >
                  {busy ? '重推中…' : '重推'}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
