import { atom, Badge, Box, Button, Callout, Card, Collapsible, EmptyState, Heading, IconButton,
  Input, plugin, read, RelativeTime, Row, Select, set, Spinner, Stack, Tab, Tabs, Text, Textarea,
  update, type PanelContext } from 'orca'
import type { Project, QueueCard, Reply, QueueUpdate, QueueView, TabId } from './protocol'

const data = atom<QueueView | null>(null), tab = atom<TabId>('queue')
const busy = atom(false), notice = atom(''), problem = atom('')
const drafts = atom<Record<string, string>>({}), filter = atom('all'), search = atom('')
const selected = atom(''), task = atom(''), addResult = atom('')
let clearNotice: ReturnType<typeof setTimeout> | undefined

let loadId = 0
const page = atom(0), snoozedPage = atom(0)
async function loadView(initial = false) {
  const id = ++loadId
  const result = await plugin.request('queue.getState', {
    ...(initial ? {} : { tab: read(tab) }), page: read(page), snoozedPage: read(snoozedPage),
    query: read(search), status: read(filter)
  })
  if (id !== loadId) return
  set(data, result)
  set(page, result.page)
  set(snoozedPage, result.snoozedPage)
  if (initial) set(tab, result.tab)
}
async function accept(update: QueueUpdate) {
  if (read(data)?.revision === update.revision) return
  await loadView(!read(data))
}
function navigation(target: TabId) {
  set(tab, target); set(page, 0); set(problem, '')
  return loadView().catch(e => set(problem, String(e)))
}
function pagination(total: number, index: number, later = false) {
  const pages = Math.ceil(total / 20)
  if (pages <= 1) return null
  const go = (n: number) => act(async () => { set(later ? snoozedPage : page, n); await loadView() })
  return <Row wrap gap="xs" align="center">
    <Button disabled={read(busy) || index === 0} onPress={() => go(index - 1)}>上一页</Button>
    <Text size="sm">第 {index + 1} / {pages} 页 · 共 {total} 条</Text>
    <Button disabled={read(busy) || index + 1 >= pages} onPress={() => go(index + 1)}>下一页</Button>
  </Row>
}
function inform(message: string) {
  clearTimeout(clearNotice)
  set(notice, message)
  clearNotice = setTimeout(() => set(notice, ''), 3000)
}
async function act(fn: () => Promise<unknown>) {
  if (read(busy)) return
  set(busy, true)
  set(problem, '')
  try { await fn() } catch (error) { set(problem, error instanceof Error ? error.message : String(error)) }
  finally { set(busy, false) }
}
export function setup(ctx: PanelContext) {
  const failed = (error: unknown) => { if (!ctx.signal.aborted) set(problem, String(error)) }
  ctx.subscriptions.push(plugin.on('queue.updated', update => { void accept(update).catch(failed) }))
  void loadView(true).catch(failed)
  return () => { ++loadId; clearTimeout(clearNotice) }
}
const draftKey = (c: QueueCard) => [read(data)?.botName, c.number, c.eventId].join('/')
function respond(c: QueueCard, text: string, option?: Reply) {
  if (!text.trim()) return
  const key = draftKey(c)
  return act(async () => {
    const next = await plugin.request('queue.respond', { itemNumber: c.number, eventId: c.eventId,
      projectName: c.projectName, itemTitle: c.title, chatId: c.chatId, responseText: text.trim(),
      isApproveComplete: !!option && c.kind === 'review' && c.decisionCount === 1 &&
        /^(?:满意(?:[，,、 ]*(?:标为完成|确认完成))?|确认满意|验收通过|通过验收|标为完成|确认完成)[。！!]?$/.test(option.label) })
    await accept(next)
    update(drafts, previous => { const rest = { ...previous }; delete rest[key]; return rest })
    inform('已把回复发给负责人')
  })
}
function defer(number: number) {
  return act(async () => { await accept(await plugin.request('queue.defer', { itemNumber: number })); inform('已移到队尾') })
}
function openChat(id: string) {
  return act(() => plugin.request('queue.openChat', { chatId: id }))
}
function replyField(card: QueueCard) {
  const key = draftKey(card), value = read(drafts)[key] || ''
  return <Row gap="xs" align="center">
    <Box grow minWidth={0}><Input key={'draft-' + key} label="补一句说明或修改意见" labelHidden value={value}
      disabled={read(busy)} placeholder="补一句说明，回车发出…"
      onChange={v => update(drafts, previous => ({ ...previous, [key]: v }))}
      onSubmit={v => respond(card, v)} /></Box>
    <Button disabled={read(busy) || !value.trim()} onPress={() => respond(card, value)}>发送</Button>
  </Row>
}
function queueCard(c: QueueCard, list: boolean, home: string | null) {
  const disabled = read(busy), target = c.chatId || home
  const snooze = (preset: '2h' | 'tomorrow') => act(async () => {
    await accept(await plugin.request('queue.snooze', { itemNumber: c.number, preset }))
    inform('已暂时搁置')
  })
  return <Card key={'card-' + c.number}>
    <Stack gap="sm">
      <Text weight="semibold">{c.projectName}</Text>
      <Row wrap gap="xs">
        <Badge tone={c.kind === 'review' ? 'success' : 'warning'}>{c.kindLabel}</Badge>
        {c.at > 0 && <RelativeTime at={c.at} muted />}
      </Row>
      {c.title !== c.question && <Text size="xs" muted>{c.title}</Text>}
      <Heading level={3}>{c.question}</Heading>
      {c.decisionCount > 1 && <Text muted size="xs">共 {c.decisionCount} 个问题，当前回复第一个</Text>}
      {c.summary && <Text size="sm" muted>{c.summary}</Text>}
      <Stack gap="xs">{c.replies.map((r, i) => <Stack key={'option-' + i} gap="xs">
        <Button variant={r.recommended ? 'solid' : 'outline'} disabled={disabled}
          tone={r.recommended ? c.kind === 'review' ? 'success' : 'accent' : 'neutral'}
          onPress={() => respond(c, r.label, r)}>{r.label + (r.recommended ? '（推荐）' : '')}</Button>
        {r.detail && <Text muted size="xs">{r.detail}</Text>}
      </Stack>)}</Stack>
      {list ? <Collapsible title="补一句说明或修改意见">{replyField(c)}</Collapsible> : replyField(c)}
      <Row wrap gap="xs">
        {list && <Button size="xs" variant="ghost" disabled={disabled} onPress={() => defer(c.number)}>丢到队尾</Button>}
        <Button size="xs" variant="ghost" disabled={disabled} onPress={() => snooze('2h')}>搁置 2 小时</Button>
        <Button size="xs" variant="ghost" disabled={disabled} onPress={() => snooze('tomorrow')}>明天再看</Button>
        <Button size="xs" variant="ghost" disabled={disabled || !target} onPress={() => target && openChat(target)}>打开原对话</Button>
      </Row>
    </Stack>
  </Card>
}
function queue(s: QueueView) {
  const [current, next] = s.activeQueue, focus = s.viewMode === 'focus'
  return <Stack gap="sm">
    {!current && (s.warnings.length
      ? <EmptyState icon="warning" title="暂时没有读到待处理事项" description="请刷新后再确认。" />
      : <EmptyState icon="check" title="全部处理完了" description="目前没有需要你操心的事，后台项目正在按队列自动推进。" />)}
    {current && focus && <Row justify="between" align="center">
      <Text>第 1 / {s.activeCount} 条</Text>
      <Button size="xs" variant="ghost" disabled={read(busy)} onPress={() => defer(current.number)}>丢到队尾</Button>
    </Row>}
    {(focus ? s.activeQueue.slice(0, 1) : s.activeQueue).map(c => queueCard(c, !focus, s.homeChatId))}
    {!focus && pagination(s.activeCount, s.page)}
    {focus && next && <Text muted size="xs">下一条排着：{next.projectName} · {next.kindLabel}</Text>}
    {s.snoozedQueue.length > 0 && <Collapsible title={'已暂时搁置 (' + s.snoozedCount + ')'}>
      <Stack gap="sm">{s.snoozedQueue.map(c => <Stack key={'later-' + c.number} gap="xs">
        <Text weight="medium">{c.projectName} · {c.title}</Text>
        <Text muted size="xs">{new Date(c.snoozedUntil).toLocaleString('zh-CN')} 恢复</Text>
        <Button disabled={read(busy)} onPress={() => act(async () => {
          await accept(await plugin.request('queue.unsnooze', { itemNumber: c.number })); inform('已恢复到队列')
        })}>恢复到队列</Button>
      </Stack>)}{pagination(s.snoozedCount, s.snoozedPage, true)}</Stack>
    </Collapsible>}
  </Stack>
}
const statuses = { needs_you: '等你处理', running: '正在跑', paused: '正在等待', idle: '空闲待命', dormant: '空闲待命' }
function projectRow(p: Project, expanded: boolean) {
  const summary = [statuses[p.status], p.activeWorkers.length ? p.activeWorkers.length + ' 位执行者' : '',
    p.plannedItems.length ? '排队 ' + p.plannedItems.length + ' 条' : ''].filter(Boolean).join(' · ')
  return <Collapsible key={p.name} title={p.name} description={summary} defaultOpen={expanded}>
    <Stack gap="sm">
      <Text weight="semibold">正在做的事</Text>
      {!p.runningItems.length && !p.activeWorkers.length && <Text muted>暂无</Text>}
      {p.runningItems.map(i => <Text key={'run-' + i.number}>#{i.number} {i.title}</Text>)}
      {p.activeWorkers.map((w, i) => <Text key={'agent-' + i}>{w.agent} · {w.title}</Text>)}
      <Text weight="semibold">排队列表（{p.plannedItems.length}）</Text>
      {!p.plannedItems.length && <Text muted>暂无</Text>}
      {p.plannedItems.map(i => <Text key={'plan-' + i.number}>#{i.number} {i.title}</Text>)}
      <Text weight="semibold">最近完成</Text>
      {!p.recentClosed.length && <Text muted>暂无</Text>}
      {p.recentClosed.map(i => <Text key={'done-' + i.number}>{i.title}</Text>)}
      {p.repos.map(r => <Text key={r.name} muted size="xs">{r.name} · {r.hasAgentsMd ? '已配项目规则' : '未配项目规则'}</Text>)}
      <Button disabled={read(busy) || !p.primaryChatId} onPress={() => p.primaryChatId && openChat(p.primaryChatId)}>打开项目对话</Button>
    </Stack>
  </Collapsible>
}
function projects(s: QueueView) {
  const visible = s.projects, status = read(filter)
  return <Stack gap="sm">
    <Select label="项目状态" value={status} options={[{ value: 'all', label: '全部' }, { value: 'needs_you', label: '待处理' },
      { value: 'running', label: '正在跑' }, { value: 'planned', label: '排队中' }, { value: 'idle', label: '空闲' }]}
      onChange={v => { set(filter, v); return navigation('projects') }} />
    <Input label="搜索项目" labelHidden type="search" placeholder="搜索项目或仓库" value={read(search)} onChange={v => { set(search, v); return navigation('projects') }} />
    {visible.map(p => projectRow(p, s.initialTab === 'projects' && p === visible.find(project => project.plannedItems.length > 0)))}
    {pagination(s.projectCount, s.page)}
    {!visible.length && <EmptyState title="没有找到符合条件的项目" icon="search" />}
  </Stack>
}
function add(s: QueueView) {
  const registered = s.projects.filter(p => p.repos.length)
  const project = registered.find(p => p.name === read(selected)) || registered[0]
  return <Stack gap="md">
    <Select label="选择项目" value={project?.name ?? ''} options={registered.map(p => ({ value: p.name, label: p.name }))}
      onChange={v => { set(selected, v); set(addResult, '') }} disabled={!registered.length || read(busy)} />
    {pagination(s.projectCount, s.page)}
    <Textarea label="任务内容" value={read(task)} rows={4} placeholder="用一句话说说你想做什么" disabled={read(busy)}
      onChange={v => { set(task, v); set(addResult, '') }} />
    <Button variant="outline" disabled={read(busy)} onPress={() => {
      set(task, '把这个仓库接入项目托管流程，安排负责人，并整理接下来要做的事。'); set(addResult, '')
    }}>填入「接入托管流程」</Button>
    <Button variant="solid" tone="accent" disabled={read(busy) || !project || !read(task).trim()}
      onPress={() => act(async () => {
        const result = await plugin.request('queue.addTask', { projectName: project.name, repoName: project.repos[0]?.name,
          chatId: project.primaryChatId, taskText: read(task).trim() })
        set(task, ''); set(addResult, result.message)
      })}>加入该项目队列</Button>
    {read(addResult) && <Callout tone="success">{read(addResult)}</Callout>}
  </Stack>
}
export default function Panel() {
  const s = read(data), current = read(tab)
  return <Stack gap="sm">
    <Row wrap justify="between" align="center">
      <Heading level={2}>项目待处理队列</Heading>
      <Row gap="xs">
        <IconButton icon="refresh" label="刷新" disabled={read(busy)}
          onPress={() => act(async () => { await accept(await plugin.request('queue.refresh', undefined, { timeoutMs: 120000 })) })} />
        {s && current === 'queue' && <Button size="xs" disabled={read(busy)} onPress={() => act(async () => {
          await accept(await plugin.request('queue.setViewMode', { viewMode: s.viewMode === 'focus' ? 'list' : 'focus' }))
        })}>{s.viewMode === 'focus' ? '切列表' : '切聚焦'}</Button>}
      </Row>
    </Row>
    {read(problem) && <Callout tone="danger">{read(problem)}</Callout>}
    {read(notice) && <Text tone="success" size="sm">{read(notice)}</Text>}
    {s?.warnings.map(w => <Callout key={w} tone="warning">{w}</Callout>)}
    {s ? <Tabs label="项目队列" value={current} onChange={v => navigation(v as TabId)}>
      <Tab value="queue" label={s.activeCount ? '待处理 (' + s.activeCount + ')' : '待处理'}>{current === 'queue' && queue(s)}</Tab>
      <Tab value="projects" label="全部项目">{current === 'projects' && projects(s)}</Tab>
      <Tab value="add" label="+ 加任务">{current === 'add' && add(s)}</Tab>
    </Tabs> : <Spinner label="正在读取队列" />}
  </Stack>
}
