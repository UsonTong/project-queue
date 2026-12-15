import { assert, test } from 'orca/testing'
import { connections } from './canvas-edges'
import { aggregate, emptySources, localState } from './queue-core'
import { canvasState, CanvasHistory, describeTask } from './canvas-core'
import type { KernelProject, KernelTask } from './kernel-client'

const now = new Date(2026, 11, 15, 15).getTime()
function project(id: string, repoPath = '/opt/kernel-pilots/' + id): KernelProject {
  return { id, name: id, repoPath, createdAt: 10, updatedAt: 20, status: 'active', execution_environment: 'win-local' }
}
function task(id: string, status: string, projectId = 'halo-sfc'): KernelTask {
  return { id, title: id, projectId, status, createdAt: now - 800000, updatedAt: now - 60000, priority: 0, queueOrder: 0 }
}
const repo = (name: string) => ({ kind: 'git', path: 'C:/Users/SC990785/orca/' + name })
function merge(repos: ReturnType<typeof repo>[], projects: KernelProject[], tasks: KernelTask[]) {
  const ledger = { projects, tasks, decisions: [] }
  const data = { ...emptySources(), repos, items: [{ title: 'halo-sfc 旧任务', status: 'planned', number: 1 }] }
  const result = aggregate(data, localState(), now, () => false, '项目', true, undefined, {}, 2, [],
    { kernel: { ledger, numberFor: () => -1, complete: true } })
  return result.snapshot.projects
}

test('WSL 镜像和 Windows 单仓只显示一行，验收优先于旧排队', () => {
  const rows = merge([repo('halo-sfc')], [project('halo-sfc')], [task('验收', 'verifying')])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'running')
  assert.equal(rows[0].plannedItems.length, 1)
  assert.equal(rows[0].botProjectName, 'halo-sfc')
})
test('完整路径优先，目录重名不猜测，独立项目可按规范化 ID 合并', () => {
  const a = repo('halo-sfc')
  const b = { kind: 'git', path: 'D:/halo-sfc', displayName: '另一份' }
  assert.equal(merge([a, b], [project('halo-sfc')], []).length, 3)
  const rows = merge([a], [project('halo-sfc'), project('exact', a.path)], [])
  assert.equal(rows.find(p => p.projectId === 'exact')?.botProjectName, 'halo-sfc')
  assert.equal(rows.find(p => p.projectId === 'halo-sfc')?.botProjectName, undefined)
  assert.equal(merge([a], [project('HALO-SFC', '/opt/renamed')], []).length, 1)
})
test('多仓合组保留三仓和独立任务归属，画布不再重复成员行', () => {
  const members = ['huiyinwanjia', 'huiyinwanjia-design', 'psd-signage-preview']
  const projects = members.map(id => project(id))
  const tasks = members.map(id => task(id, 'running', id))
  const rows = merge(members.map(repo), projects, tasks).filter(p => p.repos.length)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].repos.length, 3)
  assert.equal(rows[0].runningItems.length, 3)
  assert.equal(rows[0].projectId, undefined)
  const graph = canvasState({ tasks, projects, decisions: [] }, new CanvasHistory(), now, rows)
  assert.equal(graph.projects.length, 1)
  assert.deepEqual(graph.projects[0].tasks.map(t => t.projectId), members)
  assert.deepEqual(connections(graph.projects[0]), [])
})
test('事件按任务聚合，保留最近十条和更早的模型、分支、心跳与提交', () => {
  const history = new CanvasHistory()
  let seq = 0
  const add = (eventType: string, payload = {}, taskId = 'a') => history.append([{
    eventId: String(++seq), seq, eventType, payload, taskId, entityId: taskId, ts: now - 18000
  }])
  const describe = (status: string) => describeTask(task('a', status), history.traces.get('a'), now, false)
  assert.equal(describe('queued').step, 1)
  add('task.dispatched', { provider: 'codex', model: '编码模型', branch: 'kernel/a' })
  add('lease.heartbeat')
  add('task.dispatched', { provider: 'claude' }, 'b')
  assert.equal(describe('running').step, 2)
  assert.match(describe('running').detail, /Codex 编码中（心跳 18秒前）/)
  for (let i = 0; i < 15; i++) add(i % 2 ? 'lease.heartbeat' : 'execution.progress')
  add('task.verification_started', { headCommit: 'abc123' })
  assert.equal(describe('verifying').step, 3)
  assert.equal(describe('verifying').model, '编码模型')
  add('verify.review_dispatched', { reviewer: 'antigravity', model: '审查模型' })
  const review = describe('verifying')
  assert.equal(review.events.length, 10)
  assert.equal(review.events[0].text, '发起跨模型审查 审查模型')
  assert.equal(review.step, 4)
  assert.equal(review.headCommit, 'abc123')
  assert.match(review.detail, /Antigravity 跨模型审查中/)
  add('task.completed', { delivery: { branch: 'kernel/abcd', commit: 'def' } })
  assert.equal(describe('done').step, 5)
  assert.match(describe('done').detail, /已交付分支 kernel\/abcd/)
  assert.equal(describe('paused').tone, 'paused')
  assert.equal(describe('failed').tone, 'failed')
  assert.equal(describe('needs_decision').tone, 'decision')
})
test('今日交付数独立于节点截取，所有非终态和空闲项目都可查看', () => {
  const tasks = Array.from({ length: 8 }, (_, i) => task(String(i), 'done'))
  tasks.push(task('在跑', 'running'), task('排队', 'queued'), task('暂停', 'paused'))
  const data = canvasState({ tasks, projects: [project('halo-sfc'), project('empty')], decisions: [] }, new CanvasHistory(), now, [])
  assert.deepEqual(data.totals, { running: 1, queued: 1, decisions: 0, delivered: 8 })
  assert.equal(data.projects[0].members[0].environment, 'win-local')
  assert.equal(data.projects[0].tasks.length, 5)
  assert.equal(data.projects[1].active, false)
  const edges = connections(data.projects[0])
  assert.equal(edges.length, 4)
  assert.equal(edges[1].style?.stroke, 'var(--green)')
  assert.equal(edges[2].animated, true)
  data.projects[0].tasks.at(-1)!.predecessors = ['在跑']
  assert.equal(connections(data.projects[0]).at(-1)?.source, 'task:在跑')
})
