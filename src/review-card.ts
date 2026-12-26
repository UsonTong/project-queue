// Deterministic (0-LLM) plain-language rewrite for kernel `verification_failed` cards:
// cross-model review rejections and acceptance failures.
import type { Reply } from './protocol'

export type ReviewCause = 'code' | 'env' | 'unknown'

export type ReviewMustFix = { title: string; text: string; raw: string }

export type ReviewFindings = {
  rejected: boolean
  mustFix: ReviewMustFix[]
  /** Non-blocking (次要 / 非阻断) problems; only counted on the card, full text stays in tech details. */
  minorCount: number
  /** One-line verdict taken from 「审查结论：REJECT（…）」 / 「审查驳回：…」. */
  headline: string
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

const MUST_FIX_KEY_RE = /^(?:必须修复|必修项?|必须修改|阻断问题|阻断项|阻断|驳回原因)$/
const MINOR_KEY_RE = /^(?:次要问题|次要项|非阻断问题|非阻断项|非阻断)$/
const VERDICT_KEY_RE = /^(?:审查结论|审查驳回)$/
// 「驳回原因（阻断项）」: the parenthesis only repeats the section kind, so it is not a title.
const GENERIC_TITLE_RE = /^(?:阻断(?:问题|项)?|必须修复|必修项?|必须修改|驳回原因|驳回|问题|主要问题|严重问题)$/
/** Coordinator-style review prefix such as「[同源应急审查：异构审查器全不可用…]」 never belongs on a card. */
const REVIEWER_PREFIX_RE = /\[同源应急审查[^\]]*\][ \t]*/g
const NO_DEFECT_RE = /没(?:有)?发现|未发现|无明显|没问题|没有问题|不影响|无异议/
const CONSEQUENCE_RE = /(?:^|[。！？；;，,\s])(?:后果|危害|影响)[：:]\s*([^。！？\n]*[^。！？\s\n])/
// Small jargon glossary for short titles that would otherwise stay English.
const TITLE_JARGON: [RegExp, string][] = [
  [/fail[-\s]?open/gi, '出错时默认放行'],
  [/fail[-\s]?(?:closed|safe)/gi, '出错时默认拦截']
]

const SECTION_RE = /^(?:[-*•·]\s*)?(做了什么|审查范围|没问题的部分|已认可的部分|已认可|必须修复|必修项?|必须修改|阻断问题|阻断项|阻断|驳回原因|次要问题|次要项|非阻断问题|非阻断项|非阻断|修复建议|审查结论|审查驳回|建议修复|建议改进|建议|请协调者向主人确认|需要向主人确认|请向主人确认|剩余工作|结论)\s*(\d+)?\s*(?:[（(]([^）)]{1,40})[）)])?\s*[：:]\s*(.*)$/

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

const LINE_MARK_RE = /^(?:\d{1,2}[.、）)]|[（(]\d{1,2}[）)]|[-*•·])\s*/
const INLINE_MARK_RE = /(?:^|(?<=[。！？；;：:，,\s]))(?:[（(](\d{1,2})[）)]|(\d{1,2})[）)、])(?=\S)/g

/** A short title that is safe to show to the owner: code names stripped, common English jargon translated. */
function humanTitle(raw: string): string {
  let t = stripCodeNames(raw)
  for (const [re, zh] of TITLE_JARGON) {
    t = t.replace(new RegExp(`([一-鿿])\\s*${re.source}`, 'gi'), `$1（${zh}）`).replace(re, zh)
  }
  return t
}

/** 「后果：…」 sentence of a blocking item (what goes wrong for the owner), without code names. */
function consequenceSentence(body: string, max = 72): string {
  const m = body.replace(/\s*\n\s*/g, ' ').match(CONSEQUENCE_RE)
  return m ? cap(stripCodeNames(m[1]), max) : ''
}

/** Items of a section body that is written as a list (one marked line each); empty when it is not a list. */
function markedLines(body: string): string[] {
  const lines = body.split('\n').map(l => l.trim()).filter(Boolean)
  const marked = lines.filter(l => LINE_MARK_RE.test(l))
  return marked.length >= 2 ? marked.map(l => l.replace(LINE_MARK_RE, '')) : []
}

/** Items numbered inline as 1）… 2）… / (1)… (2)… in sequence starting at 1. */
function inlineNumbered(body: string): string[] {
  const hits = [...body.matchAll(INLINE_MARK_RE)]
    .map(h => ({ n: Number(h[1] ?? h[2]), at: h.index!, len: h[0].length }))
  const seq: typeof hits = []
  for (const h of hits) if (h.n === seq.length + 1) seq.push(h)
  if (seq.length < 2) return []
  return seq.map((h, i) => body.slice(h.at + h.len, i + 1 < seq.length ? seq[i + 1].at : undefined).trim())
}

/** How many real non-blocking problems a 次要问题 / 非阻断问题 section lists. */
function countMinor(body: string): number {
  const parts = markedLines(body)
  const list = parts.length ? parts : inlineNumbered(body)
  const items = list.length ? list : [body]
  return items.filter(s => s.trim() && !NO_DEFECT_RE.test(s)).length
}

/** Pull the one-line verdict out of 「审查结论：REJECT（…）」 or 「审查驳回：…」. */
function verdictHeadline(body: string): string {
  let t = (body.split('\n')[0] || '').trim().replace(/^(?:REJECT(?:ED)?|驳回|不通过|未通过)\s*/i, '')
  const paren = t.match(/^[（(]([^）)]+)[）)]\s*[。.]?$/)
  if (paren) t = paren[1]
  t = humanTitle(t.replace(/^[：:，,\s-]+/, '')).replace(/[。；;]$/, '')
  return CJK.test(t) ? cap(t, 30) : ''
}

export function extractReviewFindings(raw: string): ReviewFindings {
  const text = String(raw || '').replace(REVIEWER_PREFIX_RE, '')
  const mustFix: ReviewMustFix[] = []
  let approved = ''
  let askOwner = ''
  let suggestions = ''
  let didWhat = ''
  let headline = ''
  let minorCount = 0
  const outside: string[] = []
  let current: { key: string; lines: string[]; title?: string } | null = null

  const flush = () => {
    if (!current) return
    const body = current.lines.join('\n').trim()
    const key = current.key
    if (MUST_FIX_KEY_RE.test(key)) {
      const title = current.title && !GENERIC_TITLE_RE.test(current.title.trim()) ? humanTitle(current.title) : ''
      const listed = title ? [] : markedLines(body)
      if (listed.length) {
        for (const entry of listed) {
          const text = consequenceSentence(entry) || humanFirstSentence(entry)
          mustFix.push({ title: '', text, raw: entry })
        }
      } else if (body || title) {
        mustFix.push({ title, text: consequenceSentence(body) || humanFirstSentence(body), raw: body })
      }
    } else if (MINOR_KEY_RE.test(key)) {
      minorCount += countMinor(body)
    } else if (VERDICT_KEY_RE.test(key)) {
      headline = headline || verdictHeadline(body)
    } else if (/^(?:没问题的部分|已认可的部分|已认可)$/.test(key)) {
      approved = approved || cap(humanFirstSentence(body, 40), 40)
    } else if (/向主人确认$/.test(key)) {
      askOwner = askOwner || cap(stripCodeNames(sentences(body)[0] || body).replace(/[。；;]$/, ''), 90)
    } else if (/^(?:修复)?建议/.test(key)) {
      suggestions = suggestions ? suggestions + '\n' + body : body
    } else if (/^(?:做了什么|审查范围)$/.test(key)) {
      didWhat = body
    }
    current = null
  }

  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim()
    // 「Reviewer: 审查结论：…」 — the reviewer's own text may follow the label on the same line.
    const inline = line.match(/^(?:[-*•·]\s*)?Reviewer\s*:\s*(.+)$/i)
    if (inline && SECTION_RE.test(inline[1])) line = inline[1]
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

  // Items without a short title: the verdict headline when there is a single item, else the first words.
  for (const item of mustFix) {
    if (item.title) continue
    item.title = mustFix.length === 1 && headline ? headline : cap(item.text, 16)
  }

  // Any explicit rejection marker means the reviewer said no; that is never a build or test failure.
  const decided = /REVIEW_DECISION\s*=\s*REJECT/i.test(text)
  const rejected = decided || /cross_model_review|reviewer rejected|审查[：:]?\s*驳回|审查未通过/i.test(text)
  const outsideText = outside.join('\n')
  const envFlaky = !decided && ENV_RE.test(outsideText)
  const testFailed = !decided && TEST_FAIL_RE.test(outsideText)
  const cause: ReviewCause = mustFix.length > 0
    ? 'code'
    : envFlaky ? 'env' : rejected || testFailed ? 'code' : 'unknown'
  return { rejected, mustFix, minorCount, headline, approved, askOwner, suggestions, didWhat, testFailed, envFlaky, cause }
}

export function reviewConclusion(f: ReviewFindings): string {
  if (f.mustFix.length) return `${f.rejected ? '审查驳回' : '验收未通过'}：代码有 ${f.mustFix.length} 处必须修`
  if (f.cause === 'env') return '审查或验收没跑完：像是环境抖动（超时、服务 502、进程没起来等），不是代码被否定'
  if (f.rejected) return f.headline ? `审查驳回：${f.headline}` : '审查驳回：审查员认为当前代码还不能合并'
  if (f.testFailed) return '验收失败：构建或测试命令真的没通过，需要改代码'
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
  if (f.minorCount > 0) lines.push(`另有 ${f.minorCount} 处小问题，见技术细节`)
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
  const advice = f.suggestions.trim() ? `\n审查员的修复建议：${f.suggestions.replace(/\s*\n\s*/g, ' ').trim()}` : ''
  return `${optionLabel}：请按审查员的必修项逐条修复后重新提交审查。\n${items.join('\n')}${advice}`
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

// v1.0.3 addendum: owner-queue readiness. Cards whose headline/blocker still look technical go to background triage.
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

// Bot triage is independent of the kernel's presentation rules. Risk overrides technical signals.
const BOT_EXTENSION_RE = new RegExp(String.raw`\.(?:${FILE_EXT})(?![\w])`, 'i')
const BOT_TECH_RE = /测试入口|程序入口|审查器|受保护|断言|内核任务|交叉审查|跨模型审查|编译|单元测试|类型检查|构建失败|依赖安装|(?<![A-Za-z])(?:protected|workers?|dispatch(?:es|ed)?)(?![A-Za-z])/i
const BOT_OWNER_RE = /业务|产品|用户|客户|登录|首页|文案|界面|交互|运营|预算|成本|费用|付费|收费|价格|定价|金额|付款|支付|退款|合同|隐私|权限|授权|合规|安全|风险|审批|验收通过|满意|上线|发布|生产|线上|部署|推送|主干|合并|回滚|删除|清空|覆盖数据|数据迁移|不可逆|密钥|凭证|依赖升级|修改断言|削弱断言|跳过测试|越权|商业|范围|排期|交付|优先级|折扣|促销|营销|方案取舍|\[技术提问改人话\]|(?:pricing|payment|privacy|production|deploy|billing|budget|release)\b/i

export function botTechnicalFeatures(text: string): string[] {
  const hits = technicalFeatures(text)
  if (BOT_TECH_RE.test(text)) hits.push('技术关键词')
  if (BOT_EXTENSION_RE.test(text)) hits.push('文件扩展名')
  return hits
}

export function triageBotCard(texts: string[]) {
  const all = texts.join('\n')
  if (OWNER_RESERVED_RE.test(all) || BOT_OWNER_RE.test(all)) return false
  if (/公开接口|数据库结构|升版|版本号|转账|充值|报价|审批|品牌|外发|对外|销售|推广|营销|绕过|放宽限制|转发本通知|技术提问抄送/.test(all)) return false
  return texts.some(t => botTechnicalFeatures(t).length)
}

export type OwnerTriage = { divert: boolean; kind: '' | 'worker_question' | 'no_options' | 'technical'; label: string; reasons: string[] }

/**
 * Deterministic gate for kernel cards that are not environment faults.
 * Owner-reserved: verification_failed with ≥2 options (already rewritten into plain language), plan_clarification,
 * and red-line / hard-deny safety decisions with ≥2 options (their text is cleaned with stripCodeNames instead).
 */
export function triageOwnerCard(input: { kind: string; options: number; headline: string; blocker: string; ownerReserved?: boolean }): OwnerTriage {
  const kind = String(input.kind || '')
  if (kind === 'worker_question') return { divert: true, kind: 'worker_question', label: '执行端技术提问', reasons: ['worker 提问'] }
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
