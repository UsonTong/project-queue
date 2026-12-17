// @ts-ignore Node built-in
import { readFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { join } from 'node:path'
// @ts-ignore Node built-in
import { fileURLToPath } from 'node:url'
import { assert as orcaAssert, test } from 'orca/testing'
import type { KernelDecision } from './kernel-client'
import { DEFAULT_GROUPS, aggregate, localState } from './queue-core'
import { REREVIEW_CODE_CONSEQUENCE, buildReviewBlocker, extractReviewFindings, stripCodeNames } from './review-card'
import { zhSystemTerms } from './display-zh'

type RAssert = typeof orcaAssert & { doesNotMatch(value: string, pattern: RegExp): void }
const assert: RAssert = orcaAssert as RAssert

const here = fileURLToPath(new URL('.', import.meta.url))
const h2 = JSON.parse(readFileSync(join(here, 'fixtures', 'h2-decision-sample.json'), 'utf8')) as KernelDecision

function cardFor(decision: KernelDecision) {
  const now = decision.createdAt + 60_000
  const { snapshot } = aggregate(
    { repos: [], worktrees: [], chats: [{ id: 'home', home: true }], items: [] },
    localState(), now, () => true, '项目', true, DEFAULT_GROUPS, {}, 2, [],
    {
      useBots: false,
      kernel: {
        complete: true,
        numberFor: () => -1,
        ledger: {
          projects: [{ id: decision.projectId, name: decision.projectId, repoPath: '/repos/' + decision.projectId, status: 'active', createdAt: 1, updatedAt: 1 }],
          tasks: [],
          decisions: [decision]
        }
      }
    }
  )
  const card = snapshot.activeQueue.find(c => c.decisionId === decision.id)
  assert.ok(card, 'card should be in the active queue')
  return card!
}

const CODE_NAME_RE = /AutoOrderCoordinator|HaloApi|AutomationGate|isConfirmedPassengerSender|receiveOrder|optInt|coerceAtLeast|\.kt\b|\.js\b|:1641|:408|server\.js|AGENTS\.md|c80ffe2|`/

test('v1.0.3 H2 审查驳回卡：卡点提取 2 条必修项、去代码名、推荐再派一轮返工并带上必修项', () => {
  const card = cardFor(h2)
  const blocker = card.contextSummary!.blocker
  const lines = blocker.split('\n')

  assert.match(lines[0], /^审查驳回：代码有 2 处必须修（已返工 2\/2 轮）$/)
  // 必修 1：座位人数不明会误抢
  assert.match(lines[1], /^1\. 抢单超载风险：/)
  assert.match(lines[1], /人数/)
  assert.match(lines[1], /自动抢单|超出余座/)
  // 必修 2：真实执行路径没测试
  assert.match(lines[2], /^2\. 真实执行路径没有测试：/)
  assert.match(blocker, /✓ 已认可：双锁设计本身是对的/)
  assert.match(blocker, /审查员想问你：.*安全红线.*授权依据/)
  // 过程描述和建议修复都不进卡点
  assert.doesNotMatch(blocker, /做了什么|只读审查|建议修复|剩余工作|…$/)
  assert.doesNotMatch(blocker, CODE_NAME_RE)
  assert.equal(card.summary, blocker)

  // 前因：去掉 H2: 前缀，一句话说清任务
  const goal = card.contextSummary!.goal
  assert.match(goal, /^这个任务要做的是：可开关「自动发话术 \+ 自动抢单」状态机闭环/)
  assert.doesNotMatch(goal, /H2[:：]|验收被推翻|返工已达上限|halo-sfc/)
  assert.doesNotMatch(goal, CODE_NAME_RE)

  // 推荐与后果
  const rereview = card.replies.find(r => r.label === '重跑审查')!
  const rework = card.replies.find(r => r.label === '再派一轮返工')!
  const fail = card.replies.find(r => r.label === '结案为失败')!
  assert.equal(rework.recommended, true)
  assert.equal(rereview.recommended, false)
  assert.equal(fail.recommended, false)
  assert.equal(rereview.detail, REREVIEW_CODE_CONSEQUENCE)
  assert.equal(rereview.detail, '代码不变，大概率还是被同样理由驳回')
  assert.equal(fail.detail, '终止这个任务，不合并也不影响线上')
  assert.equal(rereview.answer, undefined)

  // 返工 answer 以选项原文开头（内核按前缀解析），并带上两条必修项原文
  assert.ok(rework.answer)
  assert.ok(rework.answer!.startsWith('再派一轮返工：'))
  assert.match(rework.answer!, /1\. 抢单超载风险：.*人数未知时不自动抢单/)
  assert.match(rework.answer!, /2\. 真实执行路径没有测试：.*离线 mock 单测/)
  assert.doesNotMatch(rework.answer!, /^再派一轮返工：(?:重跑审查|结案为失败|或|还是)/)

  // 原文全文保留在技术细节
  assert.ok(card.techDetails?.raw.includes('必须修复 1（抢单超载风险）'))
  assert.ok(card.techDetails?.raw.includes('做了什么：只读审查了'))
  assert.ok(card.techDetails?.raw.includes('建议修复：'))
})

test('v1.0.3 环境抖动类验收失败卡：推荐重跑审查，不给返工带必修项', () => {
  const decision: KernelDecision = {
    ...h2,
    id: 'verification_failed-env-flaky',
    taskId: 'task-env-flaky',
    title: '[halo-sfc] 验收未验证，返工已达上限：H3: 订单列表页加分页',
    contextMd: '分支 `UsonTong/ak-env-flaky-3`，提交 1234567890abcdef1234567890abcdef12345678，已返工 2 轮（上限 2）。\n\n' +
      '- cross_model_review: Reviewer process exited without a code (spawn claude ETIMEDOUT after 600s)\n' +
      '- clean_commands: upstream returned 502 Bad Gateway',
    createdAt: 1797485408781
  }
  const card = cardFor(decision)
  const rereview = card.replies.find(r => r.label === '重跑审查')!
  const rework = card.replies.find(r => r.label === '再派一轮返工')!
  assert.equal(rereview.recommended, true)
  assert.equal(rework.recommended, false)
  assert.equal(rework.answer, undefined)
  assert.match(rereview.detail, /环境抖动/)
  assert.match(card.contextSummary!.blocker, /^审查或验收没跑完：像是环境抖动/)
  assert.match(card.contextSummary!.goal, /^这个任务要做的是：订单列表页加分页$/)
})

test('v1.0.3 测试命令真失败（无必修项）也归为代码问题，推荐返工', () => {
  const f = extractReviewFindings('已返工 1 轮（上限 2）。\n- clean_commands: Command `npm test` exited with code 1\n  2 tests failed')
  assert.equal(f.cause, 'code')
  assert.equal(f.mustFix.length, 0)
})

test('v1.0.3 去代码名规则：路径、行号、括号代码、驼峰与点号标识符', () => {
  assert.equal(
    stripCodeNames('候选单人数在 HaloApiClient.kt:1641 的解析里缺省为 1（optInt(passengerCount, optInt(seatCount,1))），可能超出余座。'),
    '候选单人数在解析里缺省为 1，可能超出余座。'
  )
  assert.equal(stripCodeNames('重点看了 AutoOrderCoordinator、HaloApiAutomationExecutor 以及 server.js/cloud.js 的总闸'), '重点看了相关代码的总闸')
  assert.equal(stripCodeNames('roleType==1、direction==2 当作乘客'), '当作乘客')
  assert.equal(stripCodeNames('保留中文括号（上限 2）'), '保留中文括号（上限 2）')
})

test('v1.0.3 其他类型的卡不受影响', () => {
  const decision: KernelDecision = { ...h2, id: 'decide-other', kind: 'decide', recommendedOption: null }
  const card = cardFor(decision)
  assert.ok(card.replies.every(r => !r.recommended && r.answer === undefined))
  assert.equal(card.replies.find(r => r.label === '重跑审查')!.detail, '不改代码，只重新跑一遍验收与审查')
  assert.doesNotMatch(card.contextSummary!.blocker, /^审查驳回：代码有/)
})

test('v1.0.3 面板：H2 卡展示推荐标签与后果，点「再派一轮返工」提交带必修项的 answer', async () => {
  const card = cardFor(h2)
  const htmlPath = join(here, 'panel.html')
  const script = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const state = { tab: 'queue', activeCount: 1, page: 0, projects: [], activeQueue: [card],
    kernelStatus: { mode: 'hybrid', connected: true, url: 'http://127.0.0.1:7420', activeTasks: 0, pendingDecisions: 1 } }
  // @ts-ignore Node global
  const dumpPath = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.PQ_V103_DUMP
  if (dumpPath) {
    // @ts-ignore Node built-in
    const { writeFileSync } = await import('node:fs')
    writeFileSync(dumpPath, JSON.stringify(state, null, 1))
  }
  const root = { innerHTML: '' }
  let click!: (event: Record<string, unknown>) => void
  const requests: unknown[][] = []
  // @ts-ignore Node built-in
  const { runInNewContext } = await import('node:vm')
  const panel = runInNewContext(script + '\n({ loadView, ui });', {
    document: {
      addEventListener(name: string, fn: (event: Record<string, unknown>) => void) { if (name === 'click') click = fn },
      getElementById: (id: string) => id === 'app' ? root : null
    },
    window: { orca: { on() {}, plugin: { on() {}, request: (name: string, input?: unknown) => {
      requests.push([name, input]); return Promise.resolve(state)
    } } } },
    setInterval() {}
  })
  await panel.loadView()
  const html = root.innerHTML
  assert.match(html, /审查驳回：代码有 2 处必须修/)
  assert.match(html, /代码不变，大概率还是被同样理由驳回/)
  assert.match(html, /<span class="opt-lbl">再派一轮返工<\/span>\s*<span class="opt-hint">推荐<\/span>/)
  assert.doesNotMatch(html, /<span class="opt-lbl">重跑审查<\/span>\s*<span class="opt-hint">/)
  const reworkIndex = card.replies.findIndex(r => r.label === '再派一轮返工')
  click({ target: { closest: (selector: string) => selector === '[data-act]'
    ? { dataset: { act: 'choose', num: String(card.number), opt: String(reworkIndex) } } : null } })
  await new Promise(resolve => setTimeout(resolve, 0))
  const sent = requests.find(([name]) => name === 'queue.respond')?.[1] as { responseText?: string } | undefined
  assert.equal(sent?.responseText, card.replies[reworkIndex].answer)
  assert.match(String(sent?.responseText), /^再派一轮返工：[\s\S]*1\. 抢单超载风险[\s\S]*2\. 真实执行路径没有测试/)
})

// ---------------------------------------------------------------------------
// v1.0.3 addendum: worker 技术提问与不合格卡一律分流给 bot:UT，不进主人队列
// ---------------------------------------------------------------------------
const game1 = JSON.parse(readFileSync(join(here, 'fixtures', 'game1-worker-question.json'), 'utf8')) as KernelDecision

function snapshotFor(decisions: KernelDecision[]) {
  const projectIds = [...new Set(decisions.map(d => d.projectId))]
  return aggregate(
    { repos: [], worktrees: [], chats: [{ id: 'home', home: true }], items: [] },
    localState(), Math.max(...decisions.map(d => d.createdAt)) + 60_000, () => true, '项目', true, DEFAULT_GROUPS, {}, 2, [],
    { useBots: false, kernel: { complete: true, numberFor: () => -1, ledger: {
      projects: projectIds.map(id => ({ id, name: id, repoPath: '/repos/' + id, status: 'active', createdAt: 1, updatedAt: 1 })),
      tasks: [], decisions } } }
  ).snapshot
}

const noOptions: KernelDecision = {
  ...h2, id: 'decide-no-options', kind: 'decide', title: '[halo-sfc] 待决策：发布窗口', question: '今晚要发布吗？',
  contextMd: '运营希望今晚发版。', options: [], recommendedOption: null, createdAt: h2.createdAt + 1
}
const filePathTitle: KernelDecision = {
  ...h2, id: 'decide-file-path', kind: 'decide', title: '[game1] 待决策：构建脚本',
  question: '要不要把 scripts/run.ts 的入口改成 build.mjs？', contextMd: '两种方案都能跑。',
  options: ['改', '不改'], recommendedOption: null, createdAt: h2.createdAt + 2
}
const haloWorkerQuestion: KernelDecision = {
  id: 'ask-msg_494df2d6cab0', projectId: 'halo-sfc', taskId: 'task-halo-q', kind: 'worker_question',
  title: '[halo-sfc] worker 提问：修复：本地中控版断开中控后，一打开 App 就被试用开关关掉（表现为「顺路识别」闪退）',
  contextMd: '任务 task-halo-q 的 worker（codex，dispatch ctx_9fc6df9adfaa）提问。',
  question: '验收要求新增单测，但固定规则禁止改动测试目录及同次交付生产与测试文件。是否按固定规则仅交付生产修复，由独立测试任务补回环覆盖？当前 Linux 环境没有 PowerShell、JDK、Gradle 缓存或挂载的 Windows 工具链，Android 构建需由内核复验。',
  options: [], recommendedOption: null, status: 'open', answerText: null, answeredAt: null, createdAt: h2.createdAt + 3
}
const plainDecide: KernelDecision = {
  ...h2, id: 'decide-plain', kind: 'decide', title: '[halo-sfc] 待决策：发布窗口', question: '今晚还是明早发布？',
  contextMd: '运营希望尽快上线，测试已经通过。', options: ['今晚发布', '明早发布'], recommendedOption: '今晚发布', createdAt: h2.createdAt + 4
}

test('v1.0.3 增补：game1 worker 提问、无选项卡、标题含文件路径卡都分流给 UT；H2 返工满上限卡仍进主人队列且是人话加推荐', () => {
  const s = snapshotFor([game1, haloWorkerQuestion, noOptions, filePathTitle, h2, plainDecide])
  const queued = s.activeQueue.map(c => c.decisionId).sort()
  const background = (s.backgroundRepair ?? []).map(c => c.decisionId).sort()
  assert.deepEqual(queued, [h2.id, 'decide-plain'].sort())
  assert.deepEqual(background, [game1.id, haloWorkerQuestion.id, 'decide-file-path', 'decide-no-options'].sort())

  const bg = new Map((s.backgroundRepair ?? []).map(c => [c.decisionId, c]))
  assert.equal(bg.get(game1.id)?.backgroundKind, 'worker_question')
  assert.equal(bg.get(game1.id)?.backgroundLabel, '执行端技术提问')
  assert.equal(bg.get(haloWorkerQuestion.id)?.backgroundKind, 'worker_question')
  assert.equal(bg.get('decide-no-options')?.backgroundKind, 'no_options')
  assert.equal(bg.get('decide-file-path')?.backgroundKind, 'technical')

  // 进主人队列的卡：标题 ≤60 字、无代码名、至少 2 个选项
  for (const card of s.activeQueue) {
    assert.ok([...card.question].length <= 60, card.question)
    assert.ok(card.replies.length >= 2)
    assert.doesNotMatch(card.question + '\n' + card.contextSummary!.blocker, CODE_NAME_RE)
  }
  const h2Card = s.activeQueue.find(c => c.decisionId === h2.id)!
  assert.match(h2Card.contextSummary!.blocker, /^审查驳回：代码有 2 处必须修/)
  assert.equal(h2Card.replies.find(r => r.recommended)?.label, '再派一轮返工')
  // 项目卡片计数只算主人队列
  assert.ok(s.projects.every(p => p.activeNeedsYouCount <= 2))
})

// ---------------------------------------------------------------------------
// v1.0.4: 展示层英文系统词、英文标签与日期统一转中文，原文保留在技术细节
// ---------------------------------------------------------------------------
function visibleText(card: ReturnType<typeof cardFor>): string {
  return [
    card.question, card.summary, card.contextSummary?.goal, card.contextSummary?.blocker,
    ...(card.contextSummary?.timeline ?? []).map(s => s.text),
    ...card.replies.flatMap(r => [r.label, r.detail])
  ].filter(Boolean).join('\n')
}

test('v1.0.4 H2 卡可见文字里没有 worker 与 owner-authorized，原文保留在技术细节', () => {
  const card = cardFor(h2)
  const text = visibleText(card)
  assert.doesNotMatch(text, /worker/i)
  assert.doesNotMatch(text, /owner-authorized/i)
  assert.doesNotMatch(text, /\b(?:dispatch|task|review|verified|reviewer)\b/i)
  assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}/)
  assert.equal(card.question, '对同一提交重跑审查（不计返工），再派一轮返工（新执行端接着这个分支做），还是结案为失败？')
  assert.match(card.contextSummary!.blocker,
    /审查员想问你：安全红线是本次实现方在提交里自己改的，写着「主人已授权（(?:2026 年 )?12 月 17 日）」，但仓库里查不到授权依据/)
  // 原文完整保留
  assert.equal(card.techDetails?.rawQuestion, h2.question)
  assert.ok(card.techDetails?.raw.includes('owner-authorized 2026-12-17'))
  // 选项原文不变，返工 answer 仍以内核选项原文开头
  assert.deepEqual(card.replies.map(r => r.label), ['重跑审查', '再派一轮返工', '结案为失败'])
  assert.ok(card.replies[1].answer!.startsWith('再派一轮返工：'))
})

test('v1.0.4 英文标签、日期与系统词的通用确定性替换', () => {
  assert.equal(zhSystemTerms('写着 owner-authorized 2026-12-17，但查不到', 2026), '写着「主人已授权（12 月 17 日）」，但查不到')
  assert.equal(zhSystemTerms('标记 owner-approved (2025-03-08) 已过期', 2026), '标记「主人已批准（2025 年 3 月 8 日）」已过期')
  assert.equal(zhSystemTerms('状态 review-pending，签字 signed-off', 2026), '状态「审查待定」，签字「已签」')
  assert.equal(zhSystemTerms('新 worker 接手 dispatch 的 task，review 后 verified', 2026), '新执行端接手派单的任务，审查后已验证')
  assert.equal(zhSystemTerms('截止 2026-1-5', 2026), '截止 1 月 5 日')
  // 未知英文标签、文件名、标识符不乱改
  assert.equal(zhSystemTerms('见 build-config 与 task.json、worker_pool', 2026), '见 build-config 与 task.json、worker_pool')
})

test('v1.0.4 内核选项含英文时展示中文，答复仍回传内核原文', () => {
  const decision: KernelDecision = {
    ...h2, id: 'decide-english-option', kind: 'decide', title: '[halo-sfc] 待决策：卡住的任务',
    question: '要让 worker 重试这个 task 吗？', contextMd: '执行端已经停了 10 分钟。',
    options: ['让 worker 重试', '结案为失败'], recommendedOption: '让 worker 重试', createdAt: h2.createdAt + 9
  }
  const card = cardFor(decision)
  assert.equal(card.question, '要让执行端重试这个任务吗？')
  assert.equal(card.replies[0].label, '让执行端重试')
  assert.equal(card.replies[0].answer, '让 worker 重试')
  assert.equal(card.replies[0].recommended, true)
  assert.equal(card.replies[1].answer, undefined)
  assert.equal(card.techDetails?.rawQuestion, '要让 worker 重试这个 task 吗？')
  assert.doesNotMatch(visibleText(card), /worker|\btask\b/i)
})

// ---------------------------------------------------------------------------
// v1.0.5: 跨模型审查驳回的新写法（审查结论 / 阻断问题 / 驳回原因 / 次要问题 / 修复建议）
// 真实内核卡：halo H2 第 3 轮、game1 0.1.9
// ---------------------------------------------------------------------------
const round3 = JSON.parse(readFileSync(join(here, 'fixtures', 'review-cards-round3.json'), 'utf8')) as KernelDecision[]
const h2Round3 = round3.find(d => d.projectId === 'halo-sfc')!
const game1Round3 = round3.find(d => d.projectId === 'game1')!

const WRONG_CAUSE_RE = /验收失败|构建或测试|命令真的没通过|测试命令/
const ROUND3_CODE_NAME_RE = /AutoOrderCoordinator|SfcEngine|fetchDriverActiveJourneys|capacitySynced|guardOfficialAutoAccept|test_automation_gate|test_server|\.js\b|\.ts\b|\.kt\b|run\.ts|tt\.ts|apps\/mini|v019_wechat|203508e|6519e28|REJECT|同源应急审查|`/

test('v1.0.5 H2 第 3 轮：审查驳回，不写成构建或测试没通过，必修项用括号标题加人话后果', () => {
  const card = cardFor(h2Round3)
  const lines = card.contextSummary!.blocker.split('\n')
  assert.equal(lines[0], '审查驳回：代码有 1 处必须修（已返工 2/2 轮）')
  assert.match(lines[1], /^1\. 防超载（出错时默认放行）：司机已有乘客时可能被自动抢单超载/)
  assert.doesNotMatch(lines[1], /fail-open|…$/)
  assert.equal(lines[2], '另有 1 处小问题，见技术细节')
  assert.equal(lines.length, 3)
  assert.doesNotMatch(card.contextSummary!.blocker, WRONG_CAUSE_RE)
  assert.doesNotMatch(card.contextSummary!.blocker, ROUND3_CODE_NAME_RE)
  assert.equal(card.summary, card.contextSummary!.blocker)
  assert.doesNotMatch(visibleText(card), /同源应急审查|REVIEW_DECISION|修复建议/)

  // 推荐返工，且返工答复带必修项原文 + 修复建议
  const rework = card.replies.find(r => r.label === '再派一轮返工')!
  assert.equal(rework.recommended, true)
  assert.equal(card.replies.find(r => r.label === '重跑审查')!.recommended, false)
  assert.equal(card.replies.find(r => r.label === '重跑审查')!.detail, REREVIEW_CODE_CONSEQUENCE)
  assert.ok(rework.answer!.startsWith('再派一轮返工：'))
  assert.match(rework.answer!, /1\. 防超载（出错时默认放行）：AutoOrderCoordinator.*后果：司机已有乘客/)
  assert.match(rework.answer!, /\n审查员的修复建议：增加 capacitySynced 标志.*把 test_automation_gate\.js 接入验收。$/)
  // 次要问题不进返工答复的必修项清单，但原文都在技术细节
  assert.doesNotMatch(rework.answer!, /\n2\. /)
  assert.ok(card.techDetails?.raw.includes('[同源应急审查：异构审查器全不可用'))
  assert.ok(card.techDetails?.raw.includes('次要问题：control-server/test_automation_gate.js'))
  assert.ok(card.techDetails?.raw.includes('修复建议：增加 capacitySynced 标志'))
})

test('v1.0.5 game1 驳回原因（阻断项）：用审查驳回的一句话作标题，非阻断问题只算处数', () => {
  const card = cardFor(game1Round3)
  const lines = card.contextSummary!.blocker.split('\n')
  assert.equal(lines[0], '审查驳回：代码有 1 处必须修（已返工 2/2 轮）')
  assert.match(lines[1], /^1\. 0\.1\.9 验收要求的单测在最终提交中被全部删除：验收标准明确要求游戏圈切回黑屏修复要「补单测覆盖」/)
  // 第 3 点「其余改动没发现明显缺陷」不是问题，不计数
  assert.equal(lines[2], '另有 2 处小问题，见技术细节')
  assert.equal(lines.length, 3)
  assert.doesNotMatch(card.contextSummary!.blocker, WRONG_CAUSE_RE)
  assert.doesNotMatch(card.contextSummary!.blocker, ROUND3_CODE_NAME_RE)
  assert.doesNotMatch(visibleText(card), /同源应急审查|REVIEW_DECISION/)
  assert.equal(card.replies.find(r => r.recommended)?.label, '再派一轮返工')
  const rework = card.replies.find(r => r.label === '再派一轮返工')!
  assert.match(rework.answer!, /^再派一轮返工：[\s\S]*1\. 0\.1\.9 验收要求的单测在最终提交中被全部删除：/)
  assert.ok(card.techDetails?.raw.includes('非阻断问题：1）tt.ts'))
})

test('v1.0.5 提取兼容：必须修复 N / 阻断问题 / 阻断项 / 驳回原因，次要问题按处计数，同源应急审查前缀不进卡点', () => {
  const f = extractReviewFindings([
    '- cross_model_review: Cross-model reviewer rejected the candidate',
    '- Reviewer: [同源应急审查：异构审查器全不可用，由独立只读 claude 会话执行]',
    '审查结论：REJECT（退款金额按分取整丢精度）',
    'REVIEW_DECISION=REJECT',
    '阻断问题 1（退款少退）：RefundService.calc 用 Math.floor 取整，后果：用户可能少收到几分钱退款。',
    '阻断项 2（并发重复退款）：同一订单并发点两次会各退一次。',
    '次要问题：',
    '1. 日志里打印了手机号',
    '2. 注释有错别字',
    '修复建议：统一用整数分计算并加幂等键。'
  ].join('\n'))
  assert.equal(f.rejected, true)
  assert.equal(f.cause, 'code')
  assert.deepEqual(f.mustFix.map(i => i.title), ['退款少退', '并发重复退款'])
  assert.equal(f.mustFix[0].text, '用户可能少收到几分钱退款')
  assert.equal(f.mustFix[1].text, '同一订单并发点两次会各退一次')
  assert.equal(f.minorCount, 2)
  assert.equal(f.headline, '退款金额按分取整丢精度')
  assert.equal(f.suggestions, '统一用整数分计算并加幂等键。')

  const g = extractReviewFindings('审查驳回：缺少回归测试\nREVIEW_DECISION=REJECT\n驳回原因（阻断项）：验收要求补单测，但提交里没有任何测试。\n非阻断问题：只有一处文案不统一。')
  assert.equal(g.mustFix.length, 1)
  assert.equal(g.mustFix[0].title, '缺少回归测试')
  assert.equal(g.minorCount, 1)

  // 审查员的话紧跟在 Reviewer: 与同源应急审查前缀之后（同一行）
  const h = extractReviewFindings('- cross_model_review: Cross-model reviewer rejected the candidate\n- Reviewer: [同源应急审查：异构审查器全不可用] 审查驳回：缺少回归测试\n驳回原因：验收要求补单测，但提交里没有任何测试。')
  assert.equal(h.headline, '缺少回归测试')
  assert.equal(h.mustFix.length, 1)
  assert.equal(h.mustFix[0].title, '缺少回归测试')
})

test('v1.0.5 只要有 REVIEW_DECISION=REJECT 或 cross_model_review 就是审查驳回，绝不写成构建或测试没通过', () => {
  // 没有任何可识别的分节，正文里还出现 fail / 失败 / 测试 字样
  for (const raw of [
    '- cross_model_review: Cross-model reviewer rejected the candidate\n- Reviewer: 整体不行，fail-open 且测试失败',
    'REVIEW_DECISION=REJECT\n审查员认为单测失败的问题没解决，exit code 1',
    '- cross_model_review: Cross-model reviewer rejected the candidate\n- clean_commands: Command `npm test` exited with code 1'
  ]) {
    const f = extractReviewFindings(raw)
    assert.equal(f.rejected, true)
    assert.equal(f.cause, 'code')
    assert.match(buildReviewBlocker(f), /^审查驳回：/)
    assert.doesNotMatch(buildReviewBlocker(f), WRONG_CAUSE_RE)
  }
  // 纯测试命令失败（没有审查驳回）仍如实说验收失败
  assert.match(buildReviewBlocker(extractReviewFindings('- clean_commands: Command `npm test` exited with code 1')), /^验收失败：构建或测试命令真的没通过/)
  // 审查进程超时（没有审查员的结论）仍是环境抖动
  assert.match(buildReviewBlocker(extractReviewFindings('- cross_model_review: Reviewer process exited without a code (spawn claude ETIMEDOUT after 600s)')), /^审查或验收没跑完：像是环境抖动/)
  // 审查员已明确给出 REJECT 时，正文里的「超时」字样不是环境抖动
  const decided = extractReviewFindings('- cross_model_review: Cross-model reviewer rejected the candidate\nREVIEW_DECISION=REJECT\n阻断问题（超时没处理）：调用外部接口没设置超时。')
  assert.equal(decided.envFlaky, false)
  assert.match(buildReviewBlocker(decided), /^审查驳回：代码有 1 处必须修/)
})

test('v1.0.5 面板：H2 第 3 轮卡渲染出审查驳回与另有小问题，点「再派一轮返工」带上修复建议', async () => {
  const card = cardFor(h2Round3)
  const script = readFileSync(join(here, 'panel.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const state = { tab: 'queue', activeCount: 1, page: 0, projects: [], activeQueue: [card],
    kernelStatus: { mode: 'hybrid', connected: true, url: 'http://127.0.0.1:7420', activeTasks: 0, pendingDecisions: 1 } }
  // @ts-ignore Node global
  const dumpPath = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.PQ_V105_DUMP
  if (dumpPath) {
    // @ts-ignore Node built-in
    const { writeFileSync } = await import('node:fs')
    writeFileSync(dumpPath, JSON.stringify({ ...state, activeCount: 2, activeQueue: [card, cardFor(game1Round3)] }, null, 1))
  }
  const root = { innerHTML: '' }
  let click!: (event: Record<string, unknown>) => void
  const requests: unknown[][] = []
  // @ts-ignore Node built-in
  const { runInNewContext } = await import('node:vm')
  const panel = runInNewContext(script + '\n({ loadView, ui });', {
    document: {
      addEventListener(name: string, fn: (event: Record<string, unknown>) => void) { if (name === 'click') click = fn },
      getElementById: (id: string) => id === 'app' ? root : null
    },
    window: { orca: { on() {}, plugin: { on() {}, request: (name: string, input?: unknown) => {
      requests.push([name, input]); return Promise.resolve(state)
    } } } },
    setInterval() {}
  })
  await panel.loadView()
  const html = root.innerHTML
  assert.match(html, /审查驳回：代码有 1 处必须修/)
  assert.match(html, /防超载（出错时默认放行）/)
  assert.match(html, /另有 1 处小问题，见技术细节/)
  assert.doesNotMatch(html, /验收失败：构建或测试/)
  assert.match(html, /<span class="opt-lbl">再派一轮返工<\/span>\s*<span class="opt-hint">推荐<\/span>/)
  const reworkIndex = card.replies.findIndex(r => r.label === '再派一轮返工')
  click({ target: { closest: (selector: string) => selector === '[data-act]'
    ? { dataset: { act: 'choose', num: String(card.number), opt: String(reworkIndex) } } : null } })
  await new Promise(resolve => setTimeout(resolve, 0))
  const sent = requests.find(([name]) => name === 'queue.respond')?.[1] as { responseText?: string } | undefined
  assert.equal(sent?.responseText, card.replies[reworkIndex].answer)
  assert.match(String(sent?.responseText), /审查员的修复建议：增加 capacitySynced 标志/)
})
