import type { CanvasState } from './protocol'
import type { Usage, UsageState } from './token-usage'

const format = (n: number) => n.toLocaleString('zh-CN')
function UsageRow({ name, stats: s, task }: { name: string; stats: Usage['total']; task?: boolean }) {
  return <div className={'usageRow' + (task ? ' usageTask' : '')}>
    <strong title={name}>{name}</strong><b>{format(s.today)}</b><b>{format(s.rolling)}</b>
    <b>{s.input ? (100 * s.cached / s.input).toFixed(1) + '%' : '—'}</b>
    <div>Fast 请求已标 {s.fast} · 仅当前设置 {s.setting} · 未知 {s.unknown}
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
      </>}
    </section>
  </details>
}
