import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import * as panel from './panel'
import { createWorker } from './worker'
import scenarios, { fixture } from './panel.check.ts'

async function start(scenario: typeof scenarios.focus = scenarios.focus) {
  const worker = await mountWorker(createWorker(async () => { throw Error('测试禁止访问 CLI') }),
    { host: mockHost(scenario) })
  const host = mockHost({ requests: {
    'queue.getState': v => worker.request('queue.getState', v),
    'queue.refresh': () => worker.request('queue.refresh'),
    'queue.setViewMode': v => worker.request('queue.setViewMode', v),
    'queue.defer': v => worker.request('queue.defer', v),
    'queue.snooze': v => worker.request('queue.snooze', v),
    'queue.unsnooze': v => worker.request('queue.unsnooze', v),
    'queue.respond': v => worker.request('queue.respond', v),
    'queue.openChat': v => worker.request('queue.openChat', v),
    'queue.addTask': v => worker.request('queue.addTask', v)
  } })
  const view = await mount(panel, { host })
  async function finish() {
    try {
      assert.deepEqual(view.warnings, [])
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(worker.refusals, [])
    } finally { await view.unmount(); await worker.deactivate() }
  }
  return { view, worker, finish }
}
test('聚焦卡片可打开对话、提交推荐选项、回车发送修改意见并切换下一条', async () => {
  const { view, worker, finish } = await start()
  try {
    assert.ok(view.find({ text: '第 1 / 3 条' }))
    await view.press({ text: '打开原对话' })
    await view.press({ text: '同时显示原价和折后价（推荐）' })
    assert.ok(view.find({ text: '新版预览效果满意吗？' }))
    await view.type({ type: 'Input' }, '请放大标题', { submit: true })
    assert.ok(view.find({ text: '优先支持哪种格式？' }))
    await view.type({ type: 'Input' }, 'PNG')
    await view.press({ text: '发送' })
    assert.ok(view.find({ type: 'EmptyState', label: '全部处理完了' }))
    await view.toggle({ type: 'Collapsible', label: '已暂时搁置 (1)' })
    await view.press({ text: '恢复到队列' })
    assert.equal((await worker.request('queue.getState')).activeCount, 1)
    assert.ok(view.find({ text: '先归档今年以前的报价吗？' }))
  } finally { await finish() }
})

test('队尾、搁置、切换列表、展开回复和外部版本通知', async () => {
  const { view, worker, finish } = await start()
  try {
    await view.press(view.findAll({ text: '丢到队尾', type: 'Button' })[0])
    assert.ok(view.find({ text: '新版预览效果满意吗？' }))
    await view.press({ text: '明天再看' })
    await view.press({ text: '切列表' })
    assert.equal(view.findAll({ type: 'Card' }).length, 2)
    assert.equal(view.find({ text: '下一页' }), null)
    await view.toggle(view.findAll({ type: 'Collapsible', label: '补一句说明或修改意见' })[0])
    await view.type({ type: 'Input' }, '先检查样张', { submit: true })
    await view.press({ text: '搁置 2 小时' })
    assert.ok(view.find({ label: '全部处理完了' }))
    const update = await worker.request('queue.unsnooze', { itemNumber: 22 })
    await view.post('queue.updated', update)
    assert.ok(view.find({ text: '新版预览效果满意吗？' }))
    await view.press({ label: '刷新' })
  } finally { await finish() }
})

test('项目筛选、搜索、排队明细与任务表单成功反馈', async () => {
  const { view, finish } = await start()
  try {
    await view.select({ type: 'Tabs' }, 'projects')
    await view.select({ label: '项目状态' }, 'planned')
    await view.type({ label: '搜索项目' }, 'ERP')
    const group = view.find({ type: 'Collapsible', label: /小灵/ })!
    await view.toggle(group)
    assert.ok(view.find({ text: /导出报价单时保留客户备注/ }))
    await view.press({ text: '打开项目对话' })
    await view.select({ type: 'Tabs' }, 'add')
    await view.select({ label: '选择项目' }, '工作笔记')
    assert.ok(view.find({ text: '加入该项目队列' })?.disabled)
    await view.press({ text: '填入「接入托管流程」' })
    await view.press({ text: '加入该项目队列' })
    assert.match(view.find({ type: 'Callout' })!.text, /已将任务发给项目 Bot/)
    assert.equal(view.valueOf({ label: '任务内容' }), '')
  } finally { await finish() }
})

test('列表每页二十条，处理末页最后一项会回到有效页', async () => {
  const items = Array.from({ length: 21 }, (_, i) => ({ ...fixture.items[0], number: 101 + i, createdAt: i + 1 }))
  const scenario = { storage: { ...scenarios.list.storage, __mockSnapshot: { ...fixture, items } } }
  const { view, finish } = await start(scenario)
  try {
    assert.equal(view.findAll({ type: 'Card' }).length, 20)
    await view.press({ text: '下一页' })
    assert.equal(view.findAll({ type: 'Card' }).length, 1)
    assert.ok(view.find({ text: '第 2 / 2 页 · 共 21 条' }))
    await view.press({ text: '上一页' })
    await view.press({ text: '下一页' })
    await view.press({ text: '同时显示原价和折后价（推荐）' })
    assert.equal(view.findAll({ type: 'Card' }).length, 20)
    assert.equal(view.find({ text: '下一页' }), null)
  } finally { await finish() }
})
