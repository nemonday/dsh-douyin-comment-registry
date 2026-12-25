/**
 * lib/fulltext.js —— 把评论的完整正文找回来。
 *
 * 抖音插件记账时，纯文本评论只留前 40 个字（发到抖音上的是全文）。本插件从两条路上把全文留住：
 *   · 模型调用 dy_comment / dy_run 发评论时，宿主会派发这次工具调用的结果，里面的正文是完整的；
 *   · 抖音插件「自动跑一轮」会把「评论「全文」：已发」写进当天的日报。
 * 这里只放纯函数：怎么从工具结果里取全文、怎么从日报里取全文、怎么判断一条候选是不是这条评论的全文。
 * 文件的读写与保存时机在 lib/service.js。
 */

/** 抖音插件给纯文本评论记账时保留的字数（它自己的 slice(0, 40)） */
export const PLAIN_LEDGER_LIMIT = 40

/**
 * 账本里的这条内容有没有可能被截断。
 * 只有纯文本评论会被截，而且正好截到 40 个字符——不满 40 个的就是完整的。
 * 回复别人的评论发出去的就是 20 个字（抖音插件的规矩），带 @ 的评论账本记的是全文。
 * 以账本原文的长度为准（ledgerTextLength）：抖音插件截到的第 40 个字符可能是空格，
 * 读账本时去掉了两头空白，只剩 39 个——那也是被截过的。
 */
export function isPossiblyTruncated(kind, text, ledgerTextLength) {
  if (kind !== 'plain' || typeof text !== 'string' || !text) return false
  return Math.max(text.length, Number(ledgerTextLength) || 0) >= PLAIN_LEDGER_LIMIT
}

/** 某一时刻在本地时区是哪一天（与抖音插件给日报起名、给账本记 day 用的是同一套写法） */
export function localDay(ms) {
  const d = new Date(ms)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 从抖音视频 id 或整条链接里取出 id；取不到返回空串 */
export function normalizeAwemeId(value) {
  const s = String(value ?? '').trim()
  if (!s) return ''
  // 链接：优先取 /video/<id> 或 /note/<id> 里的那一段，免得把查询参数里的数字当成 id
  const inPath = s.match(/\/(?:video|note)\/(\d+)/)
  if (inPath) return inPath[1]
  if (/^https?:\/\//i.test(s)) return s.match(/\d{6,}/)?.[0] || ''
  return /^\d+$/.test(s) ? s : (s.match(/\d{6,}/)?.[0] || '')
}

/**
 * 在候选里找这条评论的完整正文。
 * 候选形如 { text, awemeId?: string, day?: string, at?: number }：text 是一份可能的完整正文。
 * 规则：
 *   · 候选必须以账本里的内容开头，并且不更短；一样长的只有带视频 id 的才算数（证明这条本来就是 40 个字）；
 *   · 候选带视频 id 时，必须和这条评论是同一个视频（以视频为准，不再看日期）；
 *   · 候选不带视频 id 却带日期、而账本条目也知道是哪天时，必须是同一天（日报是按天写的）；
 *   · 同视频的候选优先，有几份不同的取最近的（账本记的是最后一次发出的那条）；
 *   · 只剩不带视频 id 的候选（日报里的那类）时，对不上同一个全文（有歧义）宁可不补：
 *     把别人的后半句接到这条评论上，比留着 40 个字更糟。
 * @returns {string | null}
 */
export function findFullText(text, awemeId, candidates, options) {
  return findFullTextCandidate(text, awemeId, candidates, options)?.text ?? null
}

/**
 * 同 findFullText，但返回选中的那个候选本身（带着它的 token 用量等信息）；选不出返回 null。
 * 回复别人的评论留下的记录（reply 为 true）不当全文候选：抖音插件发出去的就是截到 20 字的那条。
 */
export function findFullTextCandidate(text, awemeId, candidates, { day } = {}) {
  if (typeof text !== 'string' || !text) return null
  const video = normalizeAwemeId(awemeId)
  const matches = []
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (c?.reply) continue
    const t = String(c?.text ?? '')
    if (!t.startsWith(text) || t.length < text.length) continue
    const candidateVideo = normalizeAwemeId(c.awemeId)
    const sameVideo = Boolean(video && candidateVideo && candidateVideo === video)
    if (candidateVideo && video && !sameVideo) continue // 明确不是同一个视频
    if (!sameVideo && day && c.day && c.day !== day) continue // 确认不了同视频的：日期要对得上
    if (t.length === text.length && !sameVideo) continue // 一样长：只有确认是同一条视频，才能证明「本来就是这么长」
    matches.push({ text: t, sameVideo, at: Number(c.at) || 0, candidate: c })
  }
  if (!matches.length) return null
  const confirmed = matches.filter(m => m.sameVideo)
  // 账本记的是这条视频最后一次发出的评论：有几份时先取最近的，同一时刻才取更长的
  if (confirmed.length) return confirmed.sort((a, b) => b.at - a.at || b.text.length - a.text.length)[0].candidate
  const distinct = [...new Set(matches.map(m => m.text))]
  return distinct.length === 1 ? matches[0].candidate : null
}

/**
 * 从一次工具调用的结果里取出发出去的评论。
 *   dy_comment：结果里的 text 是完整正文（抖音插件是在记账时才截的）；
 *   dy_run（跑一轮）：结果里的 actions 有「评论「全文」：已发」。
 * 回复别人的评论（带 reply_cid）留一条 reply 为 true、text 为空的记录：它的全文用不上（账本里就是发出去的那 20 个字），
 * 但它分到的 token 用量要跟着账本里那条回复写进表格。
 * 没发成功（ok 为 false、被闸门拦下、工具本身报错）的不算。
 * @returns {{ at: number, awemeId: string, text: string, reply?: true, day?: string }[]}
 */
export function extractCaptures(exec, result, now = Date.now()) {
  const value = result?.value
  if (!value || typeof value !== 'object' || result?.isError || value.ok === false || value.blocked) return []
  const name = String(exec?.name ?? '')
  if (name === 'dy_comment') {
    // 回复别人的评论：全文不记（发出去的是截到 20 字的，返回值里的 text 是没截的长文，拿它当候选会接错），只留一条用来带 token 用量
    if (String(exec?.arguments?.reply_cid ?? '').trim()) return [{ at: now, awemeId: normalizeAwemeId(exec?.arguments?.aweme_id), text: '', reply: true }]
    const text = String(value.text ?? '')
    return text ? [{ at: now, awemeId: normalizeAwemeId(exec?.arguments?.aweme_id), text: text.slice(0, 1000) }] : []
  }
  if (name === 'dy_run') {
    // actions 里每一条就是日报「动手记录」里的一行（日报里会在前面加上「- 」）；这一轮发的都是今天的
    const actions = Array.isArray(value.actions) ? value.actions : []
    return parseReportActions(actions.map(a => `- ${a}`).join('\n')).map(text => ({ at: now, awemeId: '', day: localDay(now), text }))
  }
  return []
}

/**
 * 从抖音插件日报的「动手记录」里取出评论全文。
 * 每条长这样：`- 评论「全文」：已发（已回读确认）`；没发出去的那条不认。
 * @returns {string[]}
 */
export function parseReportActions(markdown) {
  const out = []
  for (const m of String(markdown ?? '').matchAll(/^- 评论「(.+?)」：已发/gm)) out.push(m[1])
  return out
}
