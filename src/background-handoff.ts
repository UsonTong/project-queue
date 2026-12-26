import type { QueueCard } from './protocol'
import { botHandoffKey, botHandoffTargets, object, short, str } from './queue-core.ts'
import { PLUGIN_SENDER } from './background-chat.ts'

// execFile errors can embed the full CLI command; emit only a clean error code.
export function cliErrorCode(error: unknown): string {
  const code = str(object(error).code)
  return /^[a-z0-9_.-]{1,80}$/i.test(code) ? code : 'unknown_error'
}

export function buildBackgroundRepairHandoff(card: QueueCard, frontBotName: string) {
  const targetBot = frontBotName.trim() || '项目'
  const target = 'bot:' + targetBot
  const projectLabel = card.projectName + (card.projectId && card.projectId !== card.projectName ? `（${card.projectId}）` : '')
  const faultLabel = card.envFaultLabel || '环境故障'
  const faultKind = card.envFaultKind || 'environment_failed'
  const round = card.reworkCount ?? 0
  const rawParts = [card.techDetails?.rawQuestion, card.techDetails?.raw].filter((v): v is string => Boolean(v))
  const rawError = rawParts.filter((v, i) => !rawParts.some((other, j) => j !== i && other.includes(v))).join('\n\n')
    || card.summary || card.question || '内核未提供详细报错'
  if (card.backgroundKind) return buildBackgroundAnswerHandoff(card, projectLabel, rawError, target)
  const subject = `[内核环境故障自动排障] ${short(card.projectName, 36)} · ${short(card.title, 64)}`
  const lines = [
    `项目：${projectLabel}`,
    `projectId：${card.projectId || '未知'}`,
    `taskId：${card.taskId || '无'}`,
    `decisionId：${card.decisionId || card.eventId}`,
    ...(card.techDetails?.dispatchId ? [`dispatchId：${card.techDetails.dispatchId}`] : []),
    `任务标题：${card.title}`,
    `故障类型：${faultLabel}（${faultKind}）`,
    `当前轮次：第 ${round} 轮（自动排障上限 2 轮，达第 3 轮将熔断升级给主人）`,
    `问题：${card.question}`,
    `原始技术报错：\n${short(rawError, 1800)}`,
    `请 ${target} 在后台自动定位并修复该内核环境/派单故障，完成后通过内核接口重跑验收或推进任务；无需打扰主人。`
  ]
  return { target, sender: PLUGIN_SENDER, subject, body: lines.join('\n') }
}

/**
 * A technical Bot question is kept out of the owner queue. Its own Bot is told to decide
 * it (or rewrite it in plain language with >= 2 options).
 * Returns one handoff per target; `key` is the dedup receipt key (card identity + item version + target).
 */
export function buildBotCardHandoffs(card: QueueCard) {
  const owner = card.botName
  const original = card.techDetails?.raw || card.question
  const base = card.decisionId
  if (!base) return []
  const subjectTail = `${short(card.projectName, 36)} · ${owner} #${card.number}`
  return botHandoffTargets(owner).map(target => {
    const lines = [
      '你挂给主人的问题含技术细节，主人要求技术问题由你自行决定。',
      '能自己定的直接定并取消提问；确实需要主人拍板的业务取舍，请改成一句人话 + 至少 2 个选项重新挂。',
      `待办：${owner} #${card.number}（项目：${card.projectName}）`,
      `请用 orca bot item set ${card.number} / orca bot item comment ${card.number} 更新原待办，并按需直接通知对应 worker。`,
      '请勿转发本通知或重复创建技术提问。以下原文仅供参考。',
      `原问题：${short(original, 1800)}`
    ]
    return {
      key: botHandoffKey(base, target),
      target,
      sender: PLUGIN_SENDER,
      subject: `[技术提问改人话] ${subjectTail}`,
      body: lines.join('\n')
    }
  })
}

function buildBackgroundAnswerHandoff(card: QueueCard, projectLabel: string, rawError: string, target: string) {
  const decisionId = card.decisionId || card.eventId
  const reason = card.backgroundLabel || '执行端技术提问'
  const subject = `[内核技术提问代答] ${short(card.projectName, 36)} · ${short(card.title, 64)}`
  const options = card.replies.map((r, i) => `${i + 1}. ${r.label}`)
  const lines = [
    `项目：${projectLabel}`,
    `projectId：${card.projectId || '未知'}`,
    `taskId：${card.taskId || '无'}`,
    `decisionId：${decisionId}`,
    ...(card.techDetails?.dispatchId ? [`dispatchId：${card.techDetails.dispatchId}`] : []),
    `任务标题：${card.title}`,
    `分流原因：${reason}（不进主人待处理队列）`,
    `问题：${card.techDetails?.rawQuestion || card.question}`,
    options.length ? `可选项：\n${options.join('\n')}` : '可选项：无（直接写答复文本）',
    `原始上下文：\n${short(rawError, 1800)}`,
    `请 ${target} 在后台判断并作答：POST /api/decisions/${encodeURIComponent(decisionId)}/answer，body 为 {"answer":"..."}` +
      '（有选项时回复选项原文或编号）。作答后这张卡会自动结案。',
    '如果这需要主人拍板，请在待处理队列保留决策，用一句人话和至少 2 个选项向主人提问。'
  ]
  return { target, sender: PLUGIN_SENDER, subject, body: lines.join('\n') }
}
