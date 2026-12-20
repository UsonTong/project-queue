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

export function formatPct(rate?: number): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—'
  const pct = rate > 1 ? rate : rate * 100
  return `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`
}

export function resolveTokenShare(explicit: number | undefined, value: number, total: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    const normalized = explicit > 1 ? explicit / 100 : explicit
    return Math.max(0, Math.min(1, normalized))
  }
  const safeValue = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0
  const safeTotal = typeof total === 'number' && Number.isFinite(total) ? total : 0
  if (safeTotal <= 0) return 0
  return Math.max(0, Math.min(1, safeValue / safeTotal))
}

export function formatTokenSharePct(explicit: number | undefined, value: number, total: number): string {
  const ratio = resolveTokenShare(explicit, value, total)
  if (!Number.isFinite(ratio) || ratio <= 0) return '0%'
  return `${(ratio * 100).toFixed(1)}%`
}

const STAGE_CANONICAL: Record<string, string> = {
  plan: 'plan',
  planning: 'plan',
  coding: 'coding',
  code: 'coding',
  implement: 'coding',
  rework: 'rework',
  review: 'review',
  cross_model_review: 'review',
  verify: 'verify',
  verification: 'verify',
  test: 'verify',
  handoff: 'handoff',
  failover: 'handoff',
  merge: 'merge',
  deliver: 'merge'
}

export function normalizeUsageStageKey(stage: string): string {
  const key = (stage || '').toLowerCase()
  return STAGE_CANONICAL[key] || key || 'unknown'
}

export function usageStageColorClass(stage: string): string {
  const key = normalizeUsageStageKey(stage)
  if (key === 'plan' || key === 'coding' || key === 'rework' || key === 'review' || key === 'verify' || key === 'handoff') {
    return `stg-${key}`
  }
  return 'stg-other'
}

export type TaskStageShareSummary = {
  key: string
  label: string
  runs: number
  inputTokens: number
  cacheReadTokens: number
  uncachedInputTokens: number
  outputTokens: number
  totalTokens: number
  share: number
}

export function aggregateTaskStageShares(steps: TaskUsageStep[], totalTokens?: number): TaskStageShareSummary[] {
  const map = new Map<string, TaskStageShareSummary & { explicitShareSum: number; allExplicit: boolean }>()
  for (const step of steps) {
    const key = normalizeUsageStageKey(step.stage)
    const hasExplicit = typeof step.tokenShare === 'number' && Number.isFinite(step.tokenShare)
    const clampedExplicit = hasExplicit ? Math.max(0, Math.min(1, step.tokenShare! > 1 ? step.tokenShare! / 100 : step.tokenShare!)) : 0
    const existing = map.get(key)
    if (existing) {
      existing.runs += 1
      existing.inputTokens += Math.max(0, step.inputTokens || 0)
      existing.cacheReadTokens += Math.max(0, step.cacheReadTokens || 0)
      existing.uncachedInputTokens += Math.max(0, step.uncachedInputTokens || 0)
      existing.outputTokens += Math.max(0, step.outputTokens || 0)
      existing.totalTokens += Math.max(0, step.totalTokens || 0)
      existing.explicitShareSum += clampedExplicit
      existing.allExplicit = existing.allExplicit && hasExplicit
    } else {
      map.set(key, {
        key,
        label: usageStageLabel(key, step.stageLabel),
        runs: 1,
        inputTokens: Math.max(0, step.inputTokens || 0),
        cacheReadTokens: Math.max(0, step.cacheReadTokens || 0),
        uncachedInputTokens: Math.max(0, step.uncachedInputTokens || 0),
        outputTokens: Math.max(0, step.outputTokens || 0),
        totalTokens: Math.max(0, step.totalTokens || 0),
        share: 0,
        explicitShareSum: clampedExplicit,
        allExplicit: hasExplicit
      })
    }
  }
  const sumSteps = steps.reduce((acc, s) => acc + Math.max(0, s.totalTokens || 0), 0)
  const denom = typeof totalTokens === 'number' && Number.isFinite(totalTokens) && totalTokens > 0 ? totalTokens : sumSteps
  const entries = [...map.values()].map(item => ({
    key: item.key,
    label: item.label,
    runs: item.runs,
    inputTokens: item.inputTokens,
    cacheReadTokens: item.cacheReadTokens,
    uncachedInputTokens: item.uncachedInputTokens,
    outputTokens: item.outputTokens,
    totalTokens: item.totalTokens,
    share: item.allExplicit
      ? Math.max(0, Math.min(1, item.explicitShareSum))
      : resolveTokenShare(undefined, item.totalTokens, denom)
  }))
  entries.sort((a, b) => b.totalTokens - a.totalTokens || b.share - a.share || b.runs - a.runs)
  return entries
}

function isCostKey(key: string): boolean {
  const k = key.trim()
  return (
    /^(?:cost|price|pricing)(?:_|-|\s|\(|$)/i.test(k) ||
    /^(?:cost|price|pricing)[A-Z]/.test(k) ||
    /费用|金额|单价/.test(k)
  )
}

function stripJsonCostKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripJsonCostKeys)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isCostKey(k)) continue
    out[k] = stripJsonCostKeys(v)
  }
  return out
}

function parseCsvRows(input: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i += 1
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

function formatCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

export function stripCostFieldsFromExport(format: 'csv' | 'json', content: string): string {
  const cleaned = content.replace(/^\uFEFF/, '')
  if (!cleaned.trim()) return cleaned
  if (format === 'json') {
    try {
      const parsed = JSON.parse(cleaned)
      return JSON.stringify(stripJsonCostKeys(parsed), null, 2)
    } catch {
      return cleaned
    }
  }
  const rows = parseCsvRows(cleaned).filter(r => r.some(c => c.length > 0))
  if (rows.length === 0) return ''
  const headers = rows[0]
  const keepIndexes = headers.map((h, idx) => (isCostKey(h) ? -1 : idx)).filter(idx => idx >= 0)
  if (keepIndexes.length === headers.length) return cleaned
  return rows
    .map(r => keepIndexes.map(idx => formatCsvCell(r[idx] ?? '')).join(','))
    .join('\n') + '\n'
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
