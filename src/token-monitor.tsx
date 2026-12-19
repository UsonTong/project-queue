import type { CanvasState } from './protocol'
import type { Usage, UsageState } from './token-usage'

const format = (n: number) => n.toLocaleString('zh-CN')
function UsageRow({ name, stats: s, task }: { name: string; stats: Usage['total']; task?: boolean }) {
  return <div className={'usageRow' + (task ? ' usageTask' : '')}>
    <strong title={name}>{name}</strong><b>{format(s.today)}</b><b>{format(s.rolling)}</b>
    <b>{s.input ? (100 * s.cached / s.input).toFixed(1) + '%' : '—'}</b>
    <div>Fast 已标 {s.fast} · 仅设置 {s.setting} · 未知 {s.unknown}
      <em>{s.alerts.join(' · ')}</em>
    </div>
  </div>
}
export function TokenMonitor({ state }: { state?: CanvasState & UsageState }) {
  const u = state?.usage
  return <details className="usageMonitor">
    <summary>今日用量 {u ? format(u.total.today) : '—'}{u?.total.alerts.length ? ' ⚠' : ''}</summary>
    <section aria-label="用量监控">
      <h3>Token 用量 <small>只读 · 不代表实际额度</small></h3>
      {!u ? '本地用量源暂不可用' : <>
        <p>CC Switch · {new Date(u.at).toLocaleTimeString('zh-CN')} 更新
          {u.partial && <em>仅部分记录</em>}{u.mappingLimited && <em>会话映射受限</em>}</p>
        {!u.total.today && !u.total.rolling ? '暂无请求记录' : <>
          <div className="usageRow"><span>项目 / 任务</span><span>今日</span><span>近 24 小时</span><span>缓存率</span></div>
          <UsageRow name="全部请求" stats={u.total}/>
          {u.projects.map(group => {
            const p = state?.projects.find(x => x.id === group.id)
            return <div key={group.id}>
              <UsageRow name={p?.name || '历史项目'} stats={group.stats}/>
              {group.tasks.map(t => <UsageRow key={t.id} task name={p?.tasks.find(x => x.id === t.id)?.title || '历史任务'} stats={t.stats}/>)}
            </div>
          })}
          {!!(u.unassigned.today || u.unassigned.rolling) && <UsageRow name="未归属" stats={u.unassigned}/>}
          <p>缓存率、Fast 请求数及长上下文按近 24 小时统计。告警仅提示。</p>
        </>}
      </>}
    </section>
  </details>
}
