import type { TaskUsageStep } from './protocol'

export const USAGE_STAGE_ZH: Record<string, string> = {
  plan: '规划',
  planning: '规划',
  coding: '编码',
  code: '编码',
  implement: '编码',
  verify: '验货',
  verification: '验货',
  test: '验货',
  review: '独立审查',
  cross_model_review: '独立审查',
  rework: '返工',
  handoff: '换家',
  failover: '换家',
  merge: '合并交付',
  deliver: '合并交付'
}

export const USAGE_ROLE_ZH: Record<string, string> = {
  planner: '规划师',
  backend: '后端编码',
  frontend: '前端编码',
  coder: '编码',
  verifier: '验货',
  reviewer: '独立审查',
  council: '议会审查',
  handoff: '换家接力',
  unknown: '未知角色'
}

export const USAGE_SOURCE_ZH: Record<string, { label: string; cls: string }> = {
  native: { label: '原生真实', cls: 'usrc-native' },
  real: { label: '原生真实', cls: 'usrc-native' },
  cc_switch: { label: 'CC Switch', cls: 'usrc-cc' },
  'cc-switch': { label: 'CC Switch', cls: 'usrc-cc' },
  ccswitch: { label: 'CC Switch', cls: 'usrc-cc' },
  estimated: { label: '估算', cls: 'usrc-est' },
  unknown: { label: '未知', cls: 'usrc-unknown' }
}

export const USAGE_STATUS_ZH: Record<string, { label: string; cls: string }> = {
  passed: { label: '通过', cls: 'ust-ok' },
  approved: { label: '已批准', cls: 'ust-ok' },
  succeeded: { label: '成功', cls: 'ust-ok' },
  done: { label: '完成', cls: 'ust-ok' },
  completed: { label: '完成', cls: 'ust-ok' },
  ok: { label: '成功', cls: 'ust-ok' },
  failed: { label: '失败', cls: 'ust-err' },
  rejected: { label: '驳回', cls: 'ust-err' },
  error: { label: '异常', cls: 'ust-err' },
  timeout: { label: '超时', cls: 'ust-err' },
  cancelled: { label: '已取消', cls: 'ust-muted' },
  running: { label: '运行中', cls: 'ust-run' },
  rework: { label: '需返工', cls: 'ust-warn' }
}

export function usageStageLabel(stage: string, explicit?: string): string {
  if (explicit && /[\u4e00-\u9fff]/.test(explicit)) return explicit
  return USAGE_STAGE_ZH[stage.toLowerCase()] || explicit || stage || '未知'
}

export function usageRoleLabel(role?: string): string {
  if (!role) return '未知角色'
  return USAGE_ROLE_ZH[role.toLowerCase()] || role
}

export function usageSourceMeta(source?: string): { label: string; cls: string } {
  if (!source) return USAGE_SOURCE_ZH.unknown
  return USAGE_SOURCE_ZH[source.toLowerCase()] || { label: source, cls: 'usrc-unknown' }
}

export function usageStatusMeta(status?: string): { label: string; cls: string } {
  if (!status) return { label: '未知', cls: 'ust-muted' }
  return USAGE_STATUS_ZH[status.toLowerCase()] || { label: status, cls: 'ust-muted' }
}

export function formatTokens(n?: number): string {
  const value = typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0
  return value.toLocaleString('zh-CN')
}

export function formatTokensCompact(n?: number): string {
  const value = typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : 0
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`
  return Math.round(value).toLocaleString('zh-CN')
}

export function formatUsd(n?: number): string {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : 0
  if (v === 0) return '$0.00'
  if (v < 0.01) return `$${v.toFixed(4)}`
  return `$${v.toFixed(3)}`
}

export function formatCny(n?: number): string {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : 0
  if (v === 0) return '¥0.00'
  if (v < 0.01) return `¥${v.toFixed(4)}`
  return `¥${v.toFixed(2)}`
}

export function formatPct(rate?: number): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—'
  const pct = rate > 1 ? rate : rate * 100
  return `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`
}

export function formatDurationMs(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`
  const min = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  if (min < 60) return rem > 0 ? `${min}分${rem}秒` : `${min}分`
  const hr = Math.floor(min / 60)
  return `${hr}小时${min % 60}分`
}

export function formatRoundLabel(round?: number, totalRounds?: number): string {
  if (!round || round <= 0) return '#1'
  if (totalRounds && totalRounds > 1) return `#${round}/${totalRounds}`
  return `#${round}`
}

export function stepAnomalyTags(step: TaskUsageStep): string[] {
  const tags = new Set<string>(step.anomalies ?? [])
  const stage = step.stage.toLowerCase()
  if (stage === 'rework' && (step.round ?? 1) >= 2) {
    tags.add('高返工')
  }
  const hitRate = step.cacheHitRate !== undefined
    ? (step.cacheHitRate > 1 ? step.cacheHitRate / 100 : step.cacheHitRate)
    : (step.inputTokens > 0 ? step.cacheReadTokens / step.inputTokens : 1)
  if (step.uncachedInputTokens >= 10000 && hitRate < 0.2) {
    tags.add('高未缓存')
  }
  return [...tags]
}
