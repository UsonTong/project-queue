// v1.0.4: deterministic display-layer Chinese for leftover English system words, tags and ISO dates.
// Raw kernel text is never modified; callers keep it in techDetails.

/** Lowercase English system word → Chinese. Matched as whole ASCII words, case-insensitive. */
const WORDS: Record<string, string> = {
  worker: '执行端', workers: '执行端',
  agent: '执行端', agents: '执行端',
  dispatch: '派单', dispatches: '派单', dispatched: '已派单',
  task: '任务', tasks: '任务',
  review: '审查', reviews: '审查', reviewed: '已审查', reviewer: '审查员', reviewers: '审查员',
  verify: '验证', verified: '已验证', unverified: '未验证', verification: '验收',
  acceptance: '验收',
  rework: '返工',
  commit: '提交', commits: '提交',
  branch: '分支',
  merge: '合并', merged: '已合并',
  approve: '通过', approved: '已批准', reject: '驳回', rejected: '已驳回',
  candidate: '候选提交',
  coordinator: '协调者',
  owner: '主人',
  authorized: '已授权', unauthorized: '未授权', authorization: '授权',
  confirmed: '已确认', pending: '待定', blocked: '受阻',
  signed: '已签', off: '', signoff: '已签字',
  passed: '已通过', failed: '已失败', timeout: '超时',
  sandbox: '沙箱', retry: '重试', rerun: '重跑'
}

const WORD_RE = new RegExp(`(?<![A-Za-z0-9_.\\-/\\\\])(?:${Object.keys(WORDS).filter(w => WORDS[w]).sort((a, b) => b.length - a.length).join('|')})(?![A-Za-z0-9_\\-/\\\\]|\\.[A-Za-z])`, 'gi')
// kebab / snake tags such as owner-authorized, signed_off, review-pending
const TAG_RE = /(?<![A-Za-z0-9_.\-/\\])[A-Za-z]+(?:[-_][A-Za-z]+)+(?![A-Za-z0-9_\-/\\]|\.[A-Za-z])(?:\s*[(（]?\s*(\d{4})-(\d{1,2})-(\d{1,2})\s*[)）]?)?/g
const ISO_DATE_RE = /(?<![\d-])(\d{4})-(\d{1,2})-(\d{1,2})(?![\d-])/g

function zhDate(y: string, m: string, d: string, refYear?: number): string {
  const md = `${Number(m)} 月 ${Number(d)} 日`
  return refYear && Number(y) === refYear ? md : `${Number(y)} 年 ${md}`
}

/** Translate a kebab/snake tag only when every part is a known word; otherwise leave it. */
function translateTag(tag: string): string | null {
  const parts = tag.toLowerCase().split(/[-_]/)
  if (!parts.every(p => Object.hasOwn(WORDS, p))) return null
  const zh = parts.map(p => WORDS[p]).join('')
  return zh || null
}

export function zhSystemTerms(input: string, refYear?: number): string {
  let s = String(input ?? '')
  if (!s || !/[A-Za-z]|\d{4}-\d/.test(s)) return s
  s = s.replace(TAG_RE, (whole, y, m, d) => {
    const tagPart = whole.replace(/\s*[(（]?\s*\d{4}-\d{1,2}-\d{1,2}\s*[)）]?$/, '')
    const zh = translateTag(tagPart)
    if (!zh) return whole
    return y ? `「${zh}（${zhDate(y, m, d, refYear)}）」` : `「${zh}」`
  })
  s = s.replace(ISO_DATE_RE, (_w, y, m, d) => zhDate(y, m, d, refYear))
  s = s.replace(WORD_RE, w => WORDS[w.toLowerCase()] ?? w)
  // tidy spacing left between Chinese characters / punctuation by replacements
  return s
    .replace(/(?<=[一-鿿」」）])[ \t]+(?=[一-鿿「（])/g, '')
    .replace(/(?<=[一-鿿])[ \t]+(?=[，。、；：！？）」])/g, '')
    .replace(/[ \t]{2,}/g, ' ')
}

/** True when visible text still carries a translatable English system word or tag. */
export function hasEnglishSystemTerms(text: string): boolean {
  return zhSystemTerms(text) !== String(text ?? '')
}
