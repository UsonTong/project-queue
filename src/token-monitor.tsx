import { useCallback, useEffect, useState } from 'react'
import type {
  CanvasExportUsageResult, CanvasState, CanvasUsageAnalyticsResult, CanvasUsageRange, UsageBreakdownRow
} from './protocol'
import type { Usage, UsageState } from './token-usage'
import {
  formatDurationMs, formatPct, formatTokens, formatTokensCompact, formatTokenSharePct,
  resolveTokenShare, usageRoleLabel, usageStageColorClass, usageStageLabel
} from './usage-format'

const format = (n: number) => n.toLocaleString('zh-CN')
const RANGE_OPTIONS: { value: CanvasUsageRange; label: string }[] = [
  { value: 'today', label: '今日' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'all', label: '全部' }
]
type MonitorTab = 'stage' | 'role' | 'model' | 'top' | 'reconcile'

function UsageRow({ name, stats: s, task }: { name: string; stats: Usage['total']; task?: boolean }) {
  return <div className={'usageRow' + (task ? ' usageTask' : '')}>
    <strong title={name}>{name}</strong><b>{format(s.today)}</b><b>{format(s.rolling)}</b>
    <b>{s.input ? (100 * s.cached / s.input).toFixed(1) + '%' : '—'}</b>
    <div>Fast 请求已标 {s.fast} · 仅当前设置 {s.setting} · 未知 {s.unknown}
      <em>{s.alerts.join(' · ')}</em>
    </div>
  </div>
}

function effectiveTotal(summaryTotal: number | undefined, items: { totalTokens: number }[]): number {
  if (typeof summaryTotal === 'number' && Number.isFinite(summaryTotal) && summaryTotal > 0) return summaryTotal
  return items.reduce((acc, item) => acc + Math.max(0, item.totalTokens || 0), 0)
}

function tokenDetailLine(row: { inputTokens: number; cacheReadTokens: number; outputTokens: number }): string {
  return `入 ${formatTokensCompact(row.inputTokens)} · 缓 ${formatTokensCompact(row.cacheReadTokens)} · 出 ${formatTokensCompact(row.outputTokens)}`
}

function StageShareOverview({
  rows,
  totalTokens
}: {
  rows: UsageBreakdownRow[]
  totalTokens: number
}) {
  const denom = effectiveTotal(totalTokens, rows)
  const sorted = [...rows].sort((a, b) => {
    const sa = resolveTokenShare(a.tokenShare, a.totalTokens, denom)
    const sb = resolveTokenShare(b.tokenShare, b.totalTokens, denom)
    return sb - sa || b.totalTokens - a.totalTokens
  })
  const hasTokenData = sorted.some(r => resolveTokenShare(r.tokenShare, r.totalTokens, denom) > 0)

  return (
    <div className="stageStackChart" aria-label="各环节 Token 用量占比汇总">
      <div className="stageStackHead">
        <strong>各环节 Token 用量占比</strong>
        <span>{denom > 0 ? `总计 ${formatTokensCompact(denom)}` : '暂无数据'}</span>
      </div>
      {!hasTokenData ? (
        <p className="stageEmptyHint">当前范围总 Token 为 0，占比暂为 0%</p>
      ) : (
        <>
          <div className="stageStackBar" role="img" aria-label="各环节 Token 占比条形图">
            {sorted.map(row => {
              const pct = resolveTokenShare(row.tokenShare, row.totalTokens, denom) * 100
              if (pct <= 0) return null
              const label = usageStageLabel(row.key, row.label)
              return (
                <i
                  key={row.key}
                  className={usageStageColorClass(row.key)}
                  style={{ width: `${pct}%` }}
                  title={`${label}：${pct.toFixed(1)}% · ${formatTokens(row.totalTokens)} Token · ${row.runs} 次`}
                />
              )
            })}
          </div>
          <div className="stageStackLegend">
            {sorted.map(row => {
              const label = usageStageLabel(row.key, row.label)
              const pctText = formatTokenSharePct(row.tokenShare, row.totalTokens, denom)
              return (
                <span key={row.key} className="stageChip" title={`${label}：${formatTokens(row.totalTokens)} Token（${row.runs} 次）`}>
                  <i className={'stageDot ' + usageStageColorClass(row.key)}/>
                  <span>{label}</span>
                  <b>{pctText}</b>
                  <small>{row.runs}次</small>
                </span>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}

function BreakdownTable({
  rows,
  mode,
  totalTokens
}: {
  rows: UsageBreakdownRow[]
  mode: 'stage' | 'role' | 'model'
  totalTokens: number
}) {
  if (!rows.length) return <p className="analyticsEmpty">当前筛选范围暂无分项统计</p>
  const denom = effectiveTotal(totalTokens, rows)
  const sorted = [...rows].sort((a, b) => {
    const sa = resolveTokenShare(a.tokenShare, a.totalTokens, denom)
    const sb = resolveTokenShare(b.tokenShare, b.totalTokens, denom)
    return sb - sa || b.totalTokens - a.totalTokens
  })

  if (mode === 'stage') {
    return (
      <div className="analyticsList">
        <div className="analyticsRow analyticsHead stageCols">
          <span>环节</span>
          <span>运行 / 失败</span>
          <span>平均耗时</span>
          <span>总 Token（分项）</span>
          <span>占比（%）</span>
        </div>
        {sorted.map(row => {
          const label = usageStageLabel(row.key, row.label)
          const ratio = resolveTokenShare(row.tokenShare, row.totalTokens, denom)
          const pct = ratio * 100
          const pctText = formatTokenSharePct(row.tokenShare, row.totalTokens, denom)
          const failTotal = (row.failures || 0) + (row.rejects || 0)
          const colorCls = usageStageColorClass(row.key)
          return (
            <div key={row.key} className="analyticsRow stageCols">
              <strong className="stageNameCell" title={row.key}>
                <i className={'stageDot ' + colorCls}/>
                <span>{label}</span>
              </strong>
              <span className="numCell">
                {row.runs}次
                {failTotal > 0 ? <em className="failMark"> / {failTotal}</em> : ''}
              </span>
              <span className="numCell">{formatDurationMs(row.avgDurationMs)}</span>
              <span className="tokenTotalCell" title={formatTokens(row.totalTokens)}>
                <b>{formatTokensCompact(row.totalTokens)}</b>
                <small className="tokenBreakSub">{tokenDetailLine(row)}</small>
              </span>
              <span className="numCell shareCell">
                <span className="shareValueRow">
                  <b className="sharePctStrong">{pctText}</b>
                </span>
                <span className={'shareBar ' + colorCls}><i style={{ width: `${pct}%` }}/></span>
              </span>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div className="analyticsList">
      <div className="analyticsRow analyticsHead roleCols">
        <span>{mode === 'role' ? '角色' : '模型'}</span>
        <span>运行次数</span>
        <span>缓存率</span>
        <span>总 Token（分项）</span>
        <span>占比（%）</span>
      </div>
      {sorted.map(row => {
        const label = mode === 'role' ? usageRoleLabel(row.label || row.key) : (row.label || row.key)
        const ratio = resolveTokenShare(row.tokenShare, row.totalTokens, denom)
        const pct = ratio * 100
        const pctText = formatTokenSharePct(row.tokenShare, row.totalTokens, denom)
        return (
          <div key={row.key} className="analyticsRow roleCols">
            <strong title={row.key}>{label}</strong>
            <span className="numCell">{row.runs}次{row.failures > 0 ? <em className="failMark"> ({row.failures}败)</em> : ''}</span>
            <span className="numCell">{formatPct(row.cacheHitRate)}</span>
            <span className="tokenTotalCell" title={formatTokens(row.totalTokens)}>
              <b>{formatTokensCompact(row.totalTokens)}</b>
              <small className="tokenBreakSub">{tokenDetailLine(row)}</small>
            </span>
            <span className="numCell shareCell">
              <span className="shareValueRow">
                <b className="sharePctStrong">{pctText}</b>
              </span>
              <span className="shareBar"><i style={{ width: `${pct}%` }}/></span>
            </span>
          </div>
        )
      })}
    </div>
  )
}

export function TokenMonitor({
  state,
  onSelectTask,
  notify
}: {
  state?: CanvasState & UsageState
  onSelectTask?: (taskId: string) => void
  notify?: (message: string) => void
}) {
  const u = state?.usage
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<MonitorTab>('stage')
  const [range, setRange] = useState<CanvasUsageRange>('7d')
  const [analytics, setAnalytics] = useState<{ loading: boolean; data?: CanvasUsageAnalyticsResult }>({ loading: false })
  const [exporting, setExporting] = useState<'csv' | 'json' | null>(null)
  const [exportResult, setExportResult] = useState<CanvasExportUsageResult | null>(null)

  const loadAnalytics = useCallback(async (targetRange: CanvasUsageRange, recalc = false) => {
    setAnalytics(prev => ({ loading: true, data: prev.data }))
    try {
      const data = await window.orca.plugin.request('canvas.getUsageAnalytics', {
        range: targetRange,
        ...(recalc ? { recalc: true } : {})
      })
      setAnalytics({ loading: false, data })
    } catch {
      setAnalytics({
        loading: false,
        data: {
          supported: false, byStage: [], byRole: [], byModel: [], byProject: [], topTasks: [], anomalies: [],
          message: '当前内核暂未启用 Token 用量分析'
        }
      })
    }
  }, [])

  useEffect(() => {
    if (!open || tab === 'reconcile') return
    void loadAnalytics(range, false)
  }, [open, tab, range, loadAnalytics])

  const handleExport = async (fmt: 'csv' | 'json') => {
    if (exporting) return
    setExporting(fmt)
    try {
      const res = await window.orca.plugin.request('canvas.exportUsage', { format: fmt, range })
      setExportResult(res)
      notify?.(res.message)
    } catch (err) {
      const msg = err instanceof Error ? err.message : '导出失败，请重试'
      setExportResult({ supported: false, format: fmt, message: msg })
      notify?.(msg)
    } finally {
      setExporting(null)
    }
  }

  const copyExportContent = () => {
    if (!exportResult?.content || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return
    void navigator.clipboard.writeText(exportResult.content).then(() => notify?.('已复制导出内容到剪贴板')).catch(() => {})
  }

  const downloadExportContent = () => {
    if (!exportResult?.content) return
    const mime = exportResult.format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8'
    const blob = new Blob([exportResult.content], { type: mime })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = exportResult.filename || `token-usage.${exportResult.format}`
    a.click()
    URL.revokeObjectURL(url)
  }

  const a = analytics.data
  const summary = a?.summary
  const topTasksTotal = a ? effectiveTotal(summary?.totalTokens, a.topTasks) : 0
  const sortedTopTasks = a ? [...a.topTasks].sort((x, y) => {
    const sx = resolveTokenShare(x.tokenShare, x.totalTokens, topTasksTotal)
    const sy = resolveTokenShare(y.tokenShare, y.totalTokens, topTasksTotal)
    return sy - sx || y.totalTokens - x.totalTokens
  }) : []

  return <details className="usageMonitor" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>今日用量 {u ? format(u.total.today) : '—'}{u?.total.alerts.length ? ' ⚠' : ''}</summary>
    <section aria-label="用量监控" className="usagePopover">
      <div className="usageTopHead">
        <h3>Token 用量与占比分析 <small>只读 · 零差额核对</small></h3>
        <div className="usageHeadBtns">
          <button type="button" className="btnXs usageActionBtn" disabled={exporting !== null} onClick={() => void handleExport('csv')}>
            {exporting === 'csv' ? '导出中…' : '导出 CSV'}
          </button>
          <button type="button" className="btnXs usageActionBtn" disabled={exporting !== null} onClick={() => void handleExport('json')}>
            {exporting === 'json' ? '导出中…' : '导出 JSON'}
          </button>
        </div>
      </div>

      <div className="usageSubTabs" role="tablist" aria-label="Token 监控子视图">
        {([
          ['stage', '按环节'],
          ['role', '按角色'],
          ['model', '按模型'],
          ['top', 'Top 任务'],
          ['reconcile', '四层核对']
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
          >{label}</button>
        ))}
      </div>

      {exportResult && (
        <div className={'exportBanner' + (exportResult.supported ? ' isOk' : ' isMuted')} role="status">
          <span className="exportMsg" title={exportResult.path || exportResult.message}>
            {exportResult.supported
              ? `已导出 ${exportResult.rows ?? 0} 行 · ${exportResult.filename || exportResult.path}`
              : exportResult.message}
          </span>
          {exportResult.supported && exportResult.content && (
            <div className="exportActs">
              <button type="button" className="btnXs" onClick={copyExportContent}>复制</button>
              <button type="button" className="btnXs" onClick={downloadExportContent}>下载</button>
              <button type="button" className="btnXs" onClick={() => setExportResult(null)}>×</button>
            </div>
          )}
        </div>
      )}

      {tab === 'reconcile' ? (
        !u ? '本地用量源暂不可用' : <>
          <p>CC Switch · {new Date(u.at).toLocaleTimeString('zh-CN')} 更新
            {u.partial && <em>仅部分记录</em>}{u.mappingLimited && <em>会话映射受限</em>}</p>
          {!u.total.today && !u.total.rolling ? '暂无请求记录' : <>
            <div className="usageRow"><span>项目 / 任务</span><span>今日</span><span>近 24 小时</span><span>缓存率</span></div>
            <UsageRow name="全部请求" stats={u.total}/>
            <UsageRow name="任务已匹配" stats={u.matched}/>
            <UsageRow name="仅项目" stats={u.projectOnly}/>
            <UsageRow name="仅 Bot 或工作区" stats={u.workspaceOnly}/>
            <UsageRow name="未知" stats={u.unassigned}/>
            <p>以上四项合计为全部请求。Fast 按近 24 小时请求统计，设置不代表已启用。</p>
            {u.projects.length > 0 && <h3>项目明细 <small>已含任务 · 不重复计入总量</small></h3>}
            {u.projects.map(group => <details key={group.id} className="usageGroup">
              <summary><UsageRow name={group.label || '项目'} stats={group.stats}/></summary>
              {group.tasks.length ? group.tasks.map(t =>
                <UsageRow key={t.id} task name={t.label || '任务'} stats={t.stats}/>) : <p>暂无精确任务匹配</p>}
            </details>)}
            <p>缓存率与长上下文按近 24 小时统计。告警仅提示。</p>
          </>}
        </>
      ) : (
        <div className="analyticsBody">
          <div className="analyticsToolbar">
            <div className="rangePills" role="group" aria-label="统计时间范围">
              {RANGE_OPTIONS.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={range === opt.value}
                  onClick={() => setRange(opt.value)}
                >{opt.label}</button>
              ))}
            </div>
            <button
              type="button"
              className="btnXs"
              disabled={analytics.loading}
              onClick={() => void loadAnalytics(range, true)}
            >{analytics.loading ? '刷新中…' : '重算刷新'}</button>
          </div>

          {analytics.loading && !a ? (
            <p className="analyticsEmpty">正在读取各环节 Token 用量数据…</p>
          ) : !a?.supported ? (
            <div className="analyticsMutedBox">
              <strong>分步 Token 账本暂未开启</strong>
              <p>{a?.message || '升级编排内核后自动显示环节/角色/模型 Token 占比分析。现有 CC Switch 四层核对不受影响。'}</p>
              <button type="button" className="btnXs usageActionBtn" style={{ alignSelf: 'flex-start', marginTop: 4 }} onClick={() => setTab('reconcile')}>
                查看四层核对
              </button>
            </div>
          ) : (
            <>
              {summary && (
                <div className="analyticsSummary">
                  <div><span>总步数</span><b>{summary.runs}</b></div>
                  <div><span>失败 / 返工</span><b>{summary.failures}{summary.reworkCount ? ` / ${summary.reworkCount}` : ''}</b></div>
                  <div><span>缓存命中</span><b>{formatPct(summary.cacheHitRate)}</b></div>
                  <div><span>总 Token</span><b title={formatTokens(summary.totalTokens)}>{formatTokensCompact(summary.totalTokens)}</b></div>
                </div>
              )}

              {a.anomalies.length > 0 && (
                <div className="anomalyStrip">
                  {a.anomalies.slice(0, 4).map((item, i) => (
                    <span key={i} className="anomalyTag">⚠ {item.message}</span>
                  ))}
                </div>
              )}

              {tab === 'stage' && (
                <>
                  <StageShareOverview rows={a.byStage} totalTokens={summary?.totalTokens ?? 0}/>
                  <BreakdownTable
                    rows={a.byStage}
                    mode="stage"
                    totalTokens={summary?.totalTokens ?? 0}
                  />
                </>
              )}
              {tab === 'role' && (
                <BreakdownTable
                  rows={a.byRole}
                  mode="role"
                  totalTokens={summary?.totalTokens ?? 0}
                />
              )}
              {tab === 'model' && (
                <BreakdownTable
                  rows={a.byModel}
                  mode="model"
                  totalTokens={summary?.totalTokens ?? 0}
                />
              )}
              {tab === 'top' && (
                sortedTopTasks.length === 0 ? (
                  <p className="analyticsEmpty">当前筛选范围暂无消耗任务记录</p>
                ) : (
                  <div className="analyticsList">
                    <div className="analyticsRow analyticsHead topCols">
                      <span>任务（点击看瀑布占比）</span>
                      <span>运行次数</span>
                      <span>总 Token</span>
                      <span>占比（%）</span>
                    </div>
                    {sortedTopTasks.map(row => {
                      const ratio = resolveTokenShare(row.tokenShare, row.totalTokens, topTasksTotal)
                      const pct = ratio * 100
                      const pctText = formatTokenSharePct(row.tokenShare, row.totalTokens, topTasksTotal)
                      return (
                        <button
                          key={row.taskId}
                          type="button"
                          className="analyticsRow topCols topTaskBtn"
                          onClick={() => {
                            onSelectTask?.(row.taskId)
                            setOpen(false)
                          }}
                        >
                          <span className="topTaskInfo">
                            <strong title={row.title || row.taskId}>{row.title || row.taskId}</strong>
                            {(row.projectName || row.projectId) && <small>{row.projectName || row.projectId}</small>}
                          </span>
                          <span className="numCell">
                            {row.runs}次
                            {row.reworkCount ? <em className="failMark"> 返{row.reworkCount}</em> : null}
                          </span>
                          <span className="numCell" title={formatTokens(row.totalTokens)}>{formatTokensCompact(row.totalTokens)}</span>
                          <span className="numCell shareCell">
                            <span className="shareValueRow">
                              <b className="sharePctStrong">{pctText}</b>
                            </span>
                            <span className="shareBar"><i style={{ width: `${pct}%` }}/></span>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )
              )}
            </>
          )}
        </div>
      )}
    </section>
  </details>
}
