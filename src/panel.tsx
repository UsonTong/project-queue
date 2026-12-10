import {
  atom, Badge, Box, Button, Callout, Card, Code, Collapsible, EmptyState, Grid, Heading, IconButton,
  Input, plugin, read, RelativeTime, Row, Select, Separator, set, Spinner, Stack, Tab, Tabs, Text, Textarea,
  update, type PanelContext, type Tone
} from 'orca'
import type { ItemSummary, Project, ProjectStatus, QueueCard, QueueUpdate, QueueView, Reply, TabId } from './protocol'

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

async function accept(updateEvent: QueueUpdate) {
  if (read(data)?.revision === updateEvent.revision) return
  await loadView(!read(data))
}

function navigation(target: TabId) {
  set(tab, target); set(page, 0); set(problem, '')
  return loadView().catch(e => set(problem, String(e)))
}

function jumpToAdd(projectName: string) {
  set(selected, projectName)
  set(addResult, '')
  return navigation('add')
}

function pagination(total: number, index: number, later = false) {
  const pages = Math.ceil(total / 20)
  if (pages <= 1) return null
  const go = (n: number) => act(async () => { set(later ? snoozedPage : page, n); await loadView() })
  return (
    <Box background="muted" radius="md" paddingX="sm" paddingY="xs" direction="row" justify="between" align="center" wrap gap="xs">
      <Button size="xs" variant="outline" disabled={read(busy) || index === 0} onPress={() => go(index - 1)}>上一页</Button>
      <Text size="xs" muted>第 {index + 1} / {pages} 页 · 共 {total} 条</Text>
      <Button size="xs" variant="outline" disabled={read(busy) || index + 1 >= pages} onPress={() => go(index + 1)}>下一页</Button>
    </Box>
  )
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
  ctx.subscriptions.push(plugin.on('queue.updated', updateEvent => { void accept(updateEvent).catch(failed) }))
  void loadView(true).catch(failed)
  return () => { ++loadId; clearTimeout(clearNotice) }
}

const draftKey = (c: QueueCard) => [read(data)?.botName, c.number, c.eventId].join('/')

function respond(c: QueueCard, text: string, option?: Reply) {
  if (!text.trim()) return
  const key = draftKey(c)
  return act(async () => {
    const next = await plugin.request('queue.respond', {
      itemNumber: c.number, eventId: c.eventId,
      projectName: c.projectName, itemTitle: c.title, chatId: c.chatId, responseText: text.trim(),
      isApproveComplete: !!option && c.kind === 'review' && c.decisionCount === 1 &&
        /^(?:满意(?:[，,、 ]*(?:标为完成|确认完成))?|确认满意|验收通过|通过验收|标为完成|确认完成)[。！!]?$/.test(option.label)
    })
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

function cleanTitle(title: string) {
  return title.replace(/^\[[^\]]{1,40}\]\s*/, '').trim() || title
}

function replyField(card: QueueCard) {
  const key = draftKey(card), value = read(drafts)[key] || ''
  return (
    <Row gap="xs" align="center">
      <Box grow minWidth={0}>
        <Input
          key={'draft-' + key}
          label="补一句说明或修改意见"
          labelHidden
          value={value}
          disabled={read(busy)}
          placeholder="补一句说明，回车发出…"
          onChange={v => update(drafts, previous => ({ ...previous, [key]: v }))}
          onSubmit={v => respond(card, v)}
        />
      </Box>
      <Button size="sm" variant="outline" icon="next" disabled={read(busy) || !value.trim()} onPress={() => respond(card, value)}>发送</Button>
    </Row>
  )
}

function queueCard(c: QueueCard, list: boolean, home: string | null) {
  const disabled = read(busy), target = c.chatId || home
  const snooze = (preset: '2h' | 'tomorrow') => act(async () => {
    await accept(await plugin.request('queue.snooze', { itemNumber: c.number, preset }))
    inform('已暂时搁置')
  })
  return (
    <Card key={'card-' + c.number}>
      <Stack gap="sm">
        <Row justify="between" align="center" wrap gap="xs">
          <Text weight="semibold" size="md">{c.projectName}</Text>
          <Row align="center" gap="xs">
            <Badge tone={c.kind === 'review' ? 'success' : 'warning'}>{c.kindLabel}</Badge>
            {c.at > 0 && <RelativeTime at={c.at} muted />}
          </Row>
        </Row>

        <Box background="muted" radius="md" padding="sm" gap="xs">
          {c.title !== c.question && (
            <Row align="center" gap="xs" wrap>
              <Code>#{c.number}</Code>
              <Text size="xs" muted>{cleanTitle(c.title)}</Text>
            </Row>
          )}
          <Heading level={3}>{c.question}</Heading>
          {c.decisionCount > 1 && <Text muted size="xs">共 {c.decisionCount} 个问题，当前回复第一个</Text>}
          {c.summary && <Text size="sm" muted>{c.summary}</Text>}
        </Box>

        <Stack gap="xs" align="stretch">
          {c.replies.map((r, i) => (
            <Stack key={'option-' + i} gap="xs" align="stretch">
              <Button
                variant={r.recommended ? 'solid' : 'outline'}
                disabled={disabled}
                tone={r.recommended ? (c.kind === 'review' ? 'success' : 'accent') : 'neutral'}
                icon={r.recommended ? 'check' : undefined}
                onPress={() => respond(c, r.label, r)}
              >
                {r.label + (r.recommended ? '（推荐）' : '')}
              </Button>
              {r.detail && <Text muted size="xs">{r.detail}</Text>}
            </Stack>
          ))}
        </Stack>

        <Separator />
        {list ? <Collapsible title="补一句说明或修改意见">{replyField(c)}</Collapsible> : replyField(c)}
        <Separator />

        <Row wrap gap="xs" justify="between" align="center">
          <Row wrap gap="xs">
            {list && <Button size="xs" variant="ghost" icon="next" disabled={disabled} onPress={() => defer(c.number)}>丢到队尾</Button>}
            <Button size="xs" variant="ghost" icon="pause" disabled={disabled} onPress={() => snooze('2h')}>搁置 2 小时</Button>
            <Button size="xs" variant="ghost" icon="calendar" disabled={disabled} onPress={() => snooze('tomorrow')}>明天再看</Button>
          </Row>
          <Button size="xs" variant="ghost" icon="open-external" disabled={disabled || !target} onPress={() => target && openChat(target)}>打开原对话</Button>
        </Row>
      </Stack>
    </Card>
  )
}

function queue(s: QueueView) {
  const [current, next] = s.activeQueue, focus = s.viewMode === 'focus'
  return (
    <Stack gap="sm">
      {!current && (s.warnings.length
        ? <EmptyState icon="warning" title="暂时没有读到待处理事项" description="请点右上角刷新后再确认。" />
        : <EmptyState icon="check" title="全部处理完了" description="目前没有需要你操心的事，后台项目正在按队列自动推进。" />)}

      {current && focus && (
        <Box background="muted" radius="md" paddingX="sm" paddingY="xs" direction="row" justify="between" align="center">
          <Text size="sm" weight="medium">第 1 / {s.activeCount} 条</Text>
          <Button size="xs" variant="ghost" icon="next" disabled={read(busy)} onPress={() => defer(current.number)}>丢到队尾</Button>
        </Box>
      )}

      {(focus ? s.activeQueue.slice(0, 1) : s.activeQueue).map(c => queueCard(c, !focus, s.homeChatId))}
      {!focus && pagination(s.activeCount, s.page)}

      {focus && next && (
        <Box background="muted" radius="sm" paddingX="sm" paddingY="xs">
          <Text muted size="xs">下一条排着：{next.projectName} · {next.kindLabel}</Text>
        </Box>
      )}

      {s.snoozedQueue.length > 0 && (
        <Box background="card" border radius="md" padding="sm">
          <Collapsible title={'已暂时搁置 (' + s.snoozedCount + ')'}>
            <Stack gap="sm">
              {s.snoozedQueue.map(c => (
                <Box key={'later-' + c.number} background="muted" radius="sm" padding="sm" gap="xs">
                  <Row justify="between" align="center" wrap gap="xs">
                    <Text weight="medium" size="sm">{c.projectName}</Text>
                    <Text muted size="xs">{new Date(c.snoozedUntil).toLocaleString('zh-CN')} 恢复</Text>
                  </Row>
                  <Text size="xs" muted>{cleanTitle(c.title)}</Text>
                  <Row justify="end">
                    <Button size="xs" variant="outline" icon="play" disabled={read(busy)} onPress={() => act(async () => {
                      await accept(await plugin.request('queue.unsnooze', { itemNumber: c.number }))
                      inform('已恢复到队列')
                    })}>恢复到队列</Button>
                  </Row>
                </Box>
              ))}
              {pagination(s.snoozedCount, s.snoozedPage, true)}
            </Stack>
          </Collapsible>
        </Box>
      )}
    </Stack>
  )
}

const statusMeta: Record<ProjectStatus, { label: string; tone: Tone }> = {
  needs_you: { label: '等你处理', tone: 'warning' },
  running: { label: '正在跑', tone: 'accent' },
  paused: { label: '排队等待', tone: 'warning' },
  idle: { label: '已完结待命', tone: 'success' },
  dormant: { label: '暂未启动', tone: 'neutral' }
}

function itemRow(item: ItemSummary, showTime = true) {
  return (
    <Row key={'item-' + item.number} justify="between" align="start" gap="sm">
      <Box grow minWidth={0}>
        <Text size="sm">
          <Code>#{item.number}</Code> {cleanTitle(item.title)}
        </Text>
      </Box>
      {showTime && item.at > 0 && (
        <Box shrink={false}>
          <RelativeTime at={item.at} muted />
        </Box>
      )}
    </Row>
  )
}

function projectCard(p: Project, expanded: boolean) {
  const meta = statusMeta[p.status]
  const latestDone = p.recentClosed[0]
  const detailCounts = [
    p.runningItems.length + p.activeWorkers.length ? '进行中 ' + (p.runningItems.length + p.activeWorkers.length) : '',
    p.plannedItems.length ? '排队 ' + p.plannedItems.length : '',
    p.recentClosed.length ? '近期完成 ' + p.recentClosed.length : '',
    p.repos.length ? p.repos.length + ' 仓库' : ''
  ].filter(Boolean).join(' · ')

  return (
    <Box key={p.name} background="card" border radius="md" padding="md" gap="sm">
      <Row justify="between" align="center" wrap gap="xs">
        <Row align="center" wrap gap="xs">
          <Text weight="semibold" size="md">{p.name}</Text>
          <Badge tone={meta.tone}>{meta.label}</Badge>
          {p.activeWorkers.length > 0 && <Badge tone="accent">{p.activeWorkers.length} 位执行中</Badge>}
          {p.plannedItems.length > 0 && <Badge tone="warning">排队 {p.plannedItems.length}</Badge>}
        </Row>
        <Row align="center" gap="xs">
          {p.repos.length > 0 && (
            <Button size="xs" variant="ghost" icon="add" disabled={read(busy)} onPress={() => jumpToAdd(p.name)}>加任务</Button>
          )}
          <Button size="xs" variant="outline" icon="open-external" disabled={read(busy) || !p.primaryChatId}
            onPress={() => p.primaryChatId && openChat(p.primaryChatId)}>打开项目对话</Button>
        </Row>
      </Row>

      {(p.runningItems.length > 0 || p.activeWorkers.length > 0) ? (
        <Box background="muted" radius="sm" padding="sm" gap="xs">
          {p.runningItems.slice(0, 2).map(i => itemRow(i, true))}
          {p.activeWorkers.slice(0, 2).map((w, idx) => (
            <Row key={'w-prev-' + idx} align="center" gap="xs" wrap>
              <Badge tone="accent">{w.agent}</Badge>
              <Text size="sm">{w.title}</Text>
            </Row>
          ))}
        </Box>
      ) : p.plannedItems.length > 0 ? (
        <Box background="muted" radius="sm" padding="sm" gap="xs">
          <Row align="center" gap="xs" wrap>
            <Text size="xs" muted>下一条排队</Text>
            <Code>#{p.plannedItems[0].number}</Code>
            <Text size="sm">{cleanTitle(p.plannedItems[0].title)}</Text>
          </Row>
        </Box>
      ) : latestDone ? (
        <Row justify="between" align="center" gap="sm">
          <Box grow minWidth={0}>
            <Text size="xs" muted truncate>最近完成：{cleanTitle(latestDone.title)}</Text>
          </Box>
          {latestDone.at > 0 && <Box shrink={false}><RelativeTime at={latestDone.at} muted /></Box>}
        </Row>
      ) : (
        <Text size="xs" muted>暂未启动任务，点右上角「加任务」即可开始</Text>
      )}

      <Separator />

      <Collapsible title={'查看 ' + p.name + ' 明细'} description={detailCounts || '暂无记录'} defaultOpen={expanded}>
        <Stack gap="sm">
          {(p.runningItems.length > 0 || p.activeWorkers.length > 0) && (
            <Stack gap="xs">
              <Text size="xs" weight="semibold" muted>正在做的事</Text>
              {p.runningItems.map(i => itemRow(i, true))}
              {p.activeWorkers.map((w, i) => (
                <Row key={'agent-' + i} align="center" gap="xs" wrap>
                  <Badge tone="accent">{w.agent}</Badge>
                  <Text size="sm">{w.title}</Text>
                  {w.workspace && <Text size="xs" muted>({w.workspace})</Text>}
                </Row>
              ))}
            </Stack>
          )}

          {p.plannedItems.length > 0 && (
            <Stack gap="xs">
              <Text size="xs" weight="semibold" muted>排队列表（{p.plannedItems.length}）</Text>
              {p.plannedItems.map(i => itemRow(i, false))}
            </Stack>
          )}

          {p.recentClosed.length > 0 && (
            <Stack gap="xs">
              <Text size="xs" weight="semibold" muted>最近完成</Text>
              {p.recentClosed.map(i => itemRow(i, true))}
            </Stack>
          )}

          {p.repos.length > 0 && (
            <Row wrap gap="xs" align="center">
              {p.repos.map(r => (
                <Badge key={r.name} tone={r.hasAgentsMd ? 'success' : 'neutral'}>
                  {r.name + ' · ' + (r.hasAgentsMd ? '已配规则' : '未配规则')}
                </Badge>
              ))}
            </Row>
          )}
        </Stack>
      </Collapsible>
    </Box>
  )
}

function kpiTile(label: string, value: number, tone: Tone, targetStatus: string, currentStatus: string) {
  const active = currentStatus === targetStatus
  return (
    <Box
      key={targetStatus}
      background={active ? 'muted' : 'card'}
      border={active ? 'accent' : true}
      radius="md"
      padding="sm"
      gap="xs"
    >
      <Row justify="between" align="center" gap="xs">
        <Badge tone={tone}>{label}</Badge>
        <Button
          size="xs"
          variant="ghost"
          disabled={read(busy)}
          onPress={() => { set(filter, active ? 'all' : targetStatus); return navigation('projects') }}
        >
          {active ? '全部' : '筛选'}
        </Button>
      </Row>
      <Heading level={2}>{String(value)}</Heading>
    </Box>
  )
}

function projects(s: QueueView) {
  const visible = s.projects, status = read(filter), c = s.projectCounts
  return (
    <Stack gap="sm">
      <Grid minItemWidth="xs" gap="xs">
        {kpiTile('等你处理', c.needsYou, 'warning', 'needs_you', status)}
        {kpiTile('正在跑', c.running, 'accent', 'running', status)}
        {kpiTile('排队中', c.planned, 'warning', 'planned', status)}
        {kpiTile('空闲待命', c.idle, 'success', 'idle', status)}
      </Grid>

      <Row gap="xs" align="center" wrap>
        <Box width={132}>
          <Select
            label="项目状态"
            labelHidden
            value={status}
            options={[
              { value: 'all', label: '全部状态 (' + c.total + ')' },
              { value: 'needs_you', label: '待处理 (' + c.needsYou + ')' },
              { value: 'running', label: '正在跑 (' + c.running + ')' },
              { value: 'planned', label: '排队中 (' + c.planned + ')' },
              { value: 'idle', label: '空闲 (' + c.idle + ')' }
            ]}
            onChange={v => { set(filter, v); return navigation('projects') }}
          />
        </Box>
        <Box grow minWidth={140}>
          <Input
            label="搜索项目"
            labelHidden
            type="search"
            placeholder="搜索项目或仓库…"
            value={read(search)}
            onChange={v => { set(search, v); return navigation('projects') }}
          />
        </Box>
      </Row>

      <Stack gap="sm">
        {visible.map(p => projectCard(p, s.initialTab === 'projects' && p === visible.find(project => project.plannedItems.length > 0)))}
      </Stack>

      {pagination(s.projectCount, s.page)}
      {!visible.length && <EmptyState title="没有找到符合条件的项目" description="可以换个状态筛选或清空搜索词。" icon="search" />}
    </Stack>
  )
}

function add(s: QueueView) {
  const registered = s.projects.filter(p => p.repos.length)
  const project = registered.find(p => p.name === read(selected)) || registered[0]
  return (
    <Box background="card" border radius="md" padding="md" gap="md">
      <Stack gap="xs">
        <Heading level={3}>往项目排队列表加一条新任务</Heading>
        <Text size="xs" muted>项目空闲且需求明确时会自动开干；正在忙时按顺序排队，不用你记。</Text>
      </Stack>

      <Select
        label="选择项目"
        value={project?.name ?? ''}
        options={registered.map(p => ({ value: p.name, label: p.name }))}
        onChange={v => { set(selected, v); set(addResult, '') }}
        disabled={!registered.length || read(busy)}
      />
      {pagination(s.projectCount, s.page)}

      <Textarea
        label="任务内容"
        value={read(task)}
        rows={4}
        placeholder="用一句大白话说说你想做什么（例如：给订单明细加上按日期导出 Excel）"
        disabled={read(busy)}
        onChange={v => { set(task, v); set(addResult, '') }}
      />

      <Row wrap gap="xs" justify="between" align="center">
        <Button variant="outline" icon="rocket" disabled={read(busy)} onPress={() => {
          set(task, '把这个仓库接入项目托管流程，安排负责人，并整理接下来要做的事。')
          set(addResult, '')
        }}>填入「接入托管流程」</Button>
        <Button
          variant="solid"
          tone="accent"
          icon="add"
          disabled={read(busy) || !project || !read(task).trim()}
          onPress={() => act(async () => {
            const result = await plugin.request('queue.addTask', {
              projectName: project.name, repoName: project.repos[0]?.name,
              chatId: project.primaryChatId, taskText: read(task).trim()
            })
            set(task, ''); set(addResult, result.message)
          })}
        >
          加入该项目队列
        </Button>
      </Row>

      {read(addResult) && <Callout tone="success" icon="check">{read(addResult)}</Callout>}
    </Box>
  )
}

export default function Panel() {
  const s = read(data), current = read(tab)
  return (
    <Stack gap="sm">
      <Row wrap justify="between" align="center" gap="xs">
        <Row align="center" gap="xs">
          <Heading level={2}>项目待处理队列</Heading>
          {s && (
            <Badge tone={s.activeCount ? 'warning' : 'success'}>
              {s.activeCount ? '待处理 ' + s.activeCount : '已清空'}
            </Badge>
          )}
        </Row>
        <Row gap="xs" align="center">
          <IconButton
            icon="refresh"
            label="刷新"
            variant="ghost"
            disabled={read(busy)}
            onPress={() => act(async () => { await accept(await plugin.request('queue.refresh', undefined, { timeoutMs: 120000 })) })}
          />
          {s && current === 'queue' && (
            <Button
              size="xs"
              variant="outline"
              disabled={read(busy)}
              onPress={() => act(async () => {
                await accept(await plugin.request('queue.setViewMode', { viewMode: s.viewMode === 'focus' ? 'list' : 'focus' }))
              })}
            >
              {s.viewMode === 'focus' ? '切列表' : '切聚焦'}
            </Button>
          )}
        </Row>
      </Row>

      {read(problem) && <Callout tone="danger" icon="error">{read(problem)}</Callout>}
      {read(notice) && <Callout tone="success" icon="check">{read(notice)}</Callout>}
      {s?.warnings.map(w => <Callout key={w} tone="warning" icon="warning">{w}</Callout>)}

      {s ? (
        <Tabs label="项目队列" value={current} onChange={v => navigation(v as TabId)}>
          <Tab value="queue" icon="bell" label={s.activeCount ? '待处理 (' + s.activeCount + ')' : '待处理'}>
            {current === 'queue' && queue(s)}
          </Tab>
          <Tab value="projects" icon="layers" label={'全部项目 (' + s.projectCounts.total + ')'}>
            {current === 'projects' && projects(s)}
          </Tab>
          <Tab value="add" icon="add" label="加任务">
            {current === 'add' && add(s)}
          </Tab>
        </Tabs>
      ) : (
        <Spinner label="正在读取队列" />
      )}
    </Stack>
  )
}
