// Deterministic (0-LLM) plain-language rewrite for kernel `verification_failed` cards:
// cross-model review rejections and acceptance failures.
import type { Reply } from './protocol'

export type ReviewCause = 'code' | 'env' | 'unknown'

export type ReviewMustFix = { title: string; text: string; raw: string }

export type ReviewFindings = {
  rejected: boolean
  mustFix: ReviewMustFix[]
  approved: string
  askOwner: string
  suggestions: string
  didWhat: string
  testFailed: boolean
  envFlaky: boolean
  cause: ReviewCause
}

const OPTION_REREVIEW_RE = /^重跑审查$|重跑审查|重新审查|重跑验收/
const OPTION_REWORK_RE = /再派一轮返工|退回返工|继续返工/

export const REREVIEW_CODE_CONSEQUENCE = '代码不变，大概率还是被同样理由驳回'
export const REREVIEW_ENV_CONSEQUENCE = '不改代码，只重新跑一遍验收与审查；这次像是环境抖动，重跑通常能过'
export const REWORK_CODE_CONSEQUENCE = '换一个新的执行端接着这个分支改，自动附上卡点里的必修项清单，修完自动重审'

const FILE_EXT = 'kt|kts|java|js|mjs|cjs|ts|tsx|jsx|json|md|py|go|rs|gradle|xml|ya?ml|html?|css|scss|sh|ps1|bat|cmd|toml|swift|cc|cpp|hpp|sql|txt|lock|vue|dart|rb|php|cs|ini|env|properties'
const FILE_RE = new RegExp(String.raw`(?:[A-Za-z]:)?(?:[\w.-]+[\\/])*[\w-]+(?:\.[\w-]+)*\.(?:${FILE_EXT})(?::\d+(?:[-/,~]\d+)*)?(?![\w])`, 'gi')
const CJK = /[一-鿿]/
const CODE_MARK = '\u0001'

const SECTION_RE = /^(?:[-*•·]\s*)?(做了什么|审查范围|没问题的部分|已认可的部分|已认可|必须修复|必修项?|必须修改|建议修复|建议改进|建议|请协调者向主人确认|需要向主人确认|请向主人确认|剩余工作|结论)\s*(\d+)?\s*(?:[（(]([^）)]{1,40})[）)])?\s*[：:]\s*(.*)$/

/** Remove file paths/line numbers, inline code snippets and code identifiers from a human sentence. */
export function stripCodeNames(input: string): string {
  let s = String(input || '')
  s = s.replace(/`[^`]*`/g, CODE_MARK)
  // Innermost-first: drop parenthesised segments with no Chinese inside (code fragments, args).
  for (let i = 0; i < 6; i++) {
    const next = s
      .replace(/\([^()（）]*\)/g, m => CJK.test(m) ? m : CODE_MARK)
      .replace(/（[^()（）]*）/g, m => CJK.test(m) ? m : CODE_MARK)
    if (next === s) break
    s = next
  }
  s = s
    .replace(/(?:提交|commit)\s*[:：]?\s*[0-9a-f]{7,40}(?:\.{2,3}[0-9a-f]{7,40})?/gi, '提交')
    .replace(/\b[0-9a-f]{7,40}\.{2,3}[0-9a-f]{7,40}\b/gi, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(FILE_RE, CODE_MARK)
    // comparisons like roleType==1, direction == 2
    .replace(/[A-Za-z_][\w.]*\s*(?:===?|!==?|>=|<=)\s*[\w."']+/g, CODE_MARK)
    // dotted identifiers: AppConfig.mergeRemote, hitch.im.message
    .replace(/(?<![\w])[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+(?![\w])/g, CODE_MARK)
    // camelCase / PascalCase with an inner capital, snake_case, SCREAMING_SNAKE
    .replace(/(?<![\w])(?:[a-z]+[A-Z]\w*|[A-Z][a-z0-9]+[A-Z]\w*|[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+)(?![\w])/g, CODE_MARK)
  // Collapse runs of code tokens joined by separators into one placeholder.
  s = s.replace(new RegExp(`${CODE_MARK}(?:(?:[\\s/、,，和与及或]|以及)*${CODE_MARK})+`, 'g'), CODE_MARK)
  // A run that is the object of a verb reads fine as「相关代码」; otherwise drop it.
  s = s.replace(new RegExp(`(看了|调用|引用|修改|改了|涉及|检查了|审查了)\\s*${CODE_MARK}`, 'g'), '$1相关代码')
  // 「在 X 的解析里」→「在解析里」
  s = s.replace(new RegExp(`(在|对|把|从|给|于)\\s*${CODE_MARK}\\s*的`, 'g'), '$1')
  s = s.replace(new RegExp(`\\s*${CODE_MARK}\\s*`, 'g'), ' ')
  return tidy(s)
}

function tidy(input: string): string {
  return input
    .replace(/[（(]\s*[，,、;；:：.\s-]*[)）]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([，。、；：！？,;:!?”’）)])/g, '$1')
    .replace(/([（(“‘])\s+/g, '$1')
    .replace(/(?<=[一-鿿])\s+(?=[一-鿿])/g, '')
    .replace(/([，、；,;])\s*(?=[，。、；,;])/g, '')
    .replace(/[，、,]{2,}/g, '，')
    // dangling connective left behind when a code name started the clause
    .replace(/(^|[，。；：])\s*(?:的|和|与|及)\s*(?=[一-鿿])/g, '$1')
    .replace(/^[\s，,、。;；:：/]+/, '')
    .replace(/[\s，,、;；:：/]+$/, '')
    .trim()
}

function sentences(text: string): string[] {
  return text.split(/(?<=[。！？!?；;])/).map(s => s.trim()).filter(Boolean)
}

function hasCodeNames(text: string): boolean {
  return stripCodeNames(text) !== tidy(text)
}

/** First sentence of an item; skip ahead to the first sentence that needs no code-name stripping. */
function humanFirstSentence(text: string, max = 72): string {
  const list = sentences(text)
  if (!list.length) return ''
  const clean = list.find(s => !hasCodeNames(s) && CJK.test(s))
  const picked = clean ?? stripCodeNames(list[0])
  return cap(picked.replace(/[。；;]$/, ''), max)
}

function cap(s: string, n: number) {
  return [...s].length <= n ? s : [...s].slice(0, n - 1).join('').trimEnd() + '…'
}

const ENV_RE = /超时|timed?[\s-]?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|\b50[234]\b|Bad Gateway|Service Unavailable|Gateway Timeout|\bspawn\b|exited without a code|without an exit code|无退出码|没有退出码|rate.?limit|\b429\b|overloaded|网络抖动|网络异常/i
const TEST_FAIL_RE = /\bclean_commands\s*:|exited with code [1-9]\d*|exit code [1-9]\d*|退出码\s*[1-9]\d*|测试失败|单测失败|断言失败|编译失败|构建失败|AssertionError|\btests? failed\b|BUILD FAILED|\bFAIL(?:ED)?\b/i

export function extractReviewFindings(raw: string): ReviewFindings {
  const text = String(raw || '')
  const mustFix: ReviewMustFix[] = []
  let approved = ''
  let askOwner = ''
  let suggestions = ''
  let didWhat = ''
  const outside: string[] = []
  let current: { key: string; lines: string[]; title?: string } | null = null

  const flush = () => {
    if (!current) return
    const body = current.lines.join('\n').trim()
    const key = current.key
    if (/^(?:必须修复|必修项?|必须修改)$/.test(key)) {
      if (body || current.title) {
        const firstSentence = humanFirstSentence(body)
        const title = current.title ? stripCodeNames(current.title) : cap(firstSentence, 16)
        mustFix.push({ title, text: firstSentence, raw: body })
      }
    } else if (/^(?:没问题的部分|已认可的部分|已认可)$/.test(key)) {
      approved = approved || cap(humanFirstSentence(body, 40), 40)
    } else if (/向主人确认$/.test(key)) {
      askOwner = askOwner || cap(stripCodeNames(sentences(body)[0] || body).replace(/[。；;]$/, ''), 90)
    } else if (/^建议/.test(key)) {
      suggestions = suggestions ? suggestions + '\n' + body : body
    } else if (/^(?:做了什么|审查范围)$/.test(key)) {
      didWhat = body
    }
    current = null
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    const m = line.match(SECTION_RE)
    if (m) {
      flush()
      current = { key: m[1], lines: [m[4] || ''], title: m[3] }
      continue
    }
    if (/^(?:[-*•·]\s*)?(?:REVIEW_DECISION|cross_model_review|Reviewer|[a-z_]+\s*:)/i.test(line) || !line) {
      flush()
      if (line) outside.push(line)
      continue
    }
    if (current) current.lines.push(line)
    else outside.push(line)
  }
  flush()

  const rejected = /REVIEW_DECISION\s*=\s*REJECT/i.test(text) || /reviewer rejected|审查[：:]?\s*驳回|审查未通过/i.test(text)
  const outsideText = outside.join('\n')
  const envFlaky = ENV_RE.test(outsideText)
  const testFailed = TEST_FAIL_RE.test(outsideText)
  const cause: ReviewCause = mustFix.length > 0
    ? 'code'
    : envFlaky ? 'env' : testFailed ? 'code' : 'unknown'
  return { rejected, mustFix, approved, askOwner, suggestions, didWhat, testFailed, envFlaky, cause }
}

export function reviewConclusion(f: ReviewFindings): string {
  if (f.mustFix.length) return `${f.rejected ? '审查驳回' : '验收未通过'}：代码有 ${f.mustFix.length} 处必须修`
  if (f.cause === 'env') return '审查或验收没跑完：像是环境抖动（超时、服务 502、进程没起来等），不是代码被否定'
  if (f.testFailed) return '验收失败：构建或测试命令真的没通过，需要改代码'
  if (f.rejected) return '审查驳回：审查员认为当前代码还不能合并'
  return ''
}

export function buildReviewBlocker(f: ReviewFindings, roundNote = ''): string {
  const head = reviewConclusion(f)
  if (!head) return ''
  const lines = [head + roundNote]
  f.mustFix.forEach((item, i) => {
    const body = item.text && item.text !== item.title ? `${item.title}：${item.text}` : item.title || item.text
    lines.push(`${i + 1}. ${body}`)
  })
  if (f.approved) lines.push(`✓ 已认可：${f.approved}`)
  if (f.askOwner) lines.push(`审查员想问你：${f.askOwner}`)
  return lines.join('\n')
}

export function buildReworkAnswer(optionLabel: string, f: ReviewFindings): string {
  if (!f.mustFix.length) return ''
  const items = f.mustFix.map((item, i) => {
    const detail = item.raw && item.raw !== item.title ? `：${item.raw.replace(/\s*\n\s*/g, ' ')}` : ''
    return `${i + 1}. ${item.title}${detail}`
  })
  return `${optionLabel}：请按审查员的必修项逐条修复后重新提交审查。\n${items.join('\n')}`
}

/** Rewrite replies: recommendation, consequence text and the default rework answer. */
export function applyReviewRecommendation(replies: Reply[], f: ReviewFindings): Reply[] {
  if (f.cause === 'unknown') return replies
  const target = f.cause === 'code' ? OPTION_REWORK_RE : OPTION_REREVIEW_RE
  if (!replies.some(r => target.test(r.label))) return replies
  return replies.map(r => {
    const next: Reply = { ...r, recommended: target.test(r.label) }
    if (OPTION_REREVIEW_RE.test(r.label)) {
      next.detail = f.cause === 'code' ? REREVIEW_CODE_CONSEQUENCE : REREVIEW_ENV_CONSEQUENCE
    } else if (OPTION_REWORK_RE.test(r.label) && f.cause === 'code') {
      const answer = buildReworkAnswer(r.label, f)
      if (answer) {
        next.detail = REWORK_CODE_CONSEQUENCE
        next.answer = answer
      }
    }
    return next
  })
}

/** 「这个任务要做的是…」 from the spec's first sentence or the numbered-prefix-free title. */
export function reviewGoal(cleanTitle: string, specGoal = ''): string {
  const specFirst = stripCodeNames(String(specGoal || '').split(/[。！？\r\n]/)[0] || '')
  const title = stripCodeNames(String(cleanTitle || '').replace(/^\s*(?:[A-Za-z]{1,3}\d{1,3}(?:[.-]\d+)*|#\d+|\d+[.、])\s*[:：.、]\s*/, ''))
  const body = specFirst && CJK.test(specFirst) ? specFirst : title
  return body ? cap(`这个任务要做的是：${body.replace(/[。.]$/, '')}`, 90) : ''
}

// v1.0.3 addendum: owner-queue readiness. Cards whose headline/blocker still look technical go to bot:UT.
const TECH_KEYWORD_RE = /(?<![A-Za-z])(?:protected_files|sensitive_paths|source_test_refs|clean_commands|unverified|npm|npx|pnpm|yarn|build|gradlew?|tsc|node_modules|stack ?trace|exit code|stderr|stdout)(?![A-Za-z])/i
const TECH_IDENT_RE = /(?<![\w])(?:[a-z]+[A-Z]\w*|[A-Z][a-z0-9]+[A-Z]\w*|[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*){2,})(?![\w])/
const DOTFILE_RE = /(?:^|[\s、，,（(“"'`])\.(?:npmrc|env|gitignore|gitattributes|editorconfig|prettierrc|eslintrc|nvmrc|yarnrc)\b/i
const ABS_PATH_RE = /[A-Za-z]:[\\/]|(?:^|\s)\/(?:Users|home|srv|var|tmp|opt|etc|mnt|root|app|workspace)\//

export const OWNER_TITLE_MAX = 60

export function technicalFeatures(text: string): string[] {
  const s = String(text || '')
  const hits: string[] = []
  FILE_RE.lastIndex = 0
  if (FILE_RE.test(s)) hits.push('文件路径或扩展名')
  FILE_RE.lastIndex = 0
  if (DOTFILE_RE.test(s) || ABS_PATH_RE.test(s)) hits.push('文件路径或扩展名')
  if (TECH_IDENT_RE.test(s)) hits.push('代码标识符')
  if (TECH_KEYWORD_RE.test(s)) hits.push('技术关键词')
  return [...new Set(hits)]
}

export type OwnerTriage = { divert: boolean; kind: '' | 'worker_question' | 'no_options' | 'technical'; label: string; reasons: string[] }

/**
 * Deterministic gate for kernel cards that are not environment faults.
 * Owner-reserved: verification_failed with ≥2 options (already rewritten into plain language), plan_clarification,
 * and red-line / hard-deny safety decisions with ≥2 options (their text is cleaned with stripCodeNames instead).
 */
export function triageOwnerCard(input: { kind: string; options: number; headline: string; blocker: string; ownerReserved?: boolean }): OwnerTriage {
  const kind = String(input.kind || '')
  if (kind === 'worker_question') return { divert: true, kind: 'worker_question', label: 'Worker 技术提问', reasons: ['worker 提问'] }
  if (kind === 'plan_clarification') return { divert: false, kind: '', label: '', reasons: [] }
  // Safety red lines / hard-deny are the owner's call; never let a background bot decide them.
  if (input.ownerReserved && input.options >= 2) return { divert: false, kind: '', label: '', reasons: [] }
  if (kind === 'verification_failed' && input.options >= 2) return { divert: false, kind: '', label: '', reasons: [] }
  if (input.options < 2) return { divert: true, kind: 'no_options', label: '缺少可点选项', reasons: [`只有 ${input.options} 个选项`] }
  const reasons = [...technicalFeatures(input.headline), ...technicalFeatures(input.blocker)]
  if ([...String(input.headline || '')].length > OWNER_TITLE_MAX) reasons.push(`标题超过 ${OWNER_TITLE_MAX} 字`)
  if (reasons.length) return { divert: true, kind: 'technical', label: '含技术细节', reasons: [...new Set(reasons)] }
  return { divert: false, kind: '', label: '', reasons: [] }
}

export const OWNER_RESERVED_RE = /AGENTS\.md|红线|hard_?deny|安全审查/i

/** Line-preserving code-name cleanup for owner-reserved cards. */
export function humanizeLines(text: string): string {
  return String(text || '').split('\n').map(line => stripCodeNames(line) || line).join('\n')
}
