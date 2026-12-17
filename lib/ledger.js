/**
 * lib/ledger.js —— 读抖音插件（dsh-douyin-life）的账本，抽出「真的发出去的评论」。
 *
 * 抖音插件每确认发出一条评论，就往它「家」里的 ledger.json 记一笔：
 *   comments[]      带 @ 的评论（kind = comment）
 *   plainComments{} 不带 @ 的纯文本评论，按视频 id 存（kind = plain）
 *   replies{}       回复自己视频下的评论，按对方评论 id 存，只有 ok === true 才算发出（kind = reply）
 * 账本是它自己维护的「真发出去的东西」，所以比监听工具调用更可靠：
 * 不管评论是模型调工具发的、定时跑一轮发的，还是设置页按钮发的，都会落到这里。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isPlainObject } from './config.js'
import { homedir } from 'node:os'

/** 抖音插件的「家」：与它的 lib/state.mjs 同一套规则（DSH_DOUYIN_HOME 可覆盖） */
export function douyinHomeDir(env = process.env, home = homedir()) {
  const custom = String(env.DSH_DOUYIN_HOME || '').trim()
  return custom || join(home, '.dsh', 'douyin-duty')
}

export function defaultLedgerPath(env = process.env, home = homedir()) {
  return join(douyinHomeDir(env, home), 'ledger.json')
}

const str = v => (typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v).trim())

/**
 * 从账本里抽出所有发出去的评论。
 * 每条带一个稳定 key：同一份账本读多少次 key 都一样，登记插件靠它去重。
 * @param {unknown} ledger 解析后的 ledger.json
 * @param {{ kinds?: string[] }} [opts] 只抽哪几类
 * @returns {Array<{ key: string, kind: 'comment'|'plain'|'reply', at: string, awemeId: string, text: string,
 *                   day?: string, ledgerTextLength?: number }>} 纯文本评论另带 day（账本里记的日期）与 ledgerTextLength（账本原文的长度）
 */
export function extractRecords(ledger, { kinds = ['comment', 'plain', 'reply'] } = {}) {
  const out = []
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) return out
  const want = new Set(Array.isArray(kinds) ? kinds : [])

  if (want.has('comment') && Array.isArray(ledger.comments)) {
    for (const c of ledger.comments) {
      if (!c || typeof c !== 'object') continue
      const at = str(c.at), awemeId = str(c.aweme_id), text = str(c.text)
      if (!at || !awemeId || !text) continue
      out.push({ key: `comment|${at}|${awemeId}`, kind: 'comment', at, awemeId, text })
    }
  }

  if (want.has('plain') && isPlainObject(ledger.plainComments)) {
    for (const [awemeId, r] of Object.entries(ledger.plainComments)) {
      if (!r || typeof r !== 'object') continue
      // 抖音插件截到第 40 个「字符」，第 40 个可能是空格：去掉两头空白后会少一个。原文长度单独留着，判断「是不是被截过」要以它为准
      const rawText = typeof r.text === 'string' ? r.text : r.text === undefined || r.text === null ? '' : String(r.text)
      const at = str(r.at), text = rawText.trim()
      if (!awemeId || !at || !text) continue
      // key 用「视频 + 日期」而不是时间：抖音插件会对同一条纯文本评论写两次，第二次 at 会变
      const day = str(r.day) || at.slice(0, 10)
      out.push({ key: `plain|${awemeId}|${day}`, kind: 'plain', at, awemeId, text, day, ledgerTextLength: rawText.length })
    }
  }

  if (want.has('reply') && isPlainObject(ledger.replies)) {
    for (const [cid, r] of Object.entries(ledger.replies)) {
      // 回复可能试了几次都没发出去：抖音插件会写 ok: false，那种不算
      if (!r || typeof r !== 'object' || r.ok !== true) continue
      const at = str(r.at), awemeId = str(r.aweme_id), text = str(r.text)
      if (!cid || !at || !awemeId || !text) continue
      // 图文作品的评论没有评论 id，抖音插件把它们都记在键 "undefined" 下并互相覆盖：
      // 这类回复改用「视频 + 内容」区分，同一条被写两次（只是时间变了）时 key 不变
      const key = cid === 'undefined' ? `reply|${cid}|${awemeId}|${text}` : `reply|${cid}`
      out.push({ key, kind: 'reply', at, awemeId, text })
    }
  }

  // 用码元顺序比较，结果不随操作系统的区域设置变化
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/**
 * 读账本文件。文件不存在（还没发过任何东西）或内容损坏（正好写到一半）都返回 null，
 * 调用方这一轮跳过即可，下一轮再读。
 */
export function readLedger(file) {
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 列出要读的账本文件：主账本在前，然后是按日归档。
 *
 * 抖音插件每天把非当日的评论和回复从主账本挪到 <家>/ledger/年/月/日.json，
 * 主账本里只留当天的。归档文件的结构是 { day, replies: {}, comments: [] }，
 * 和主账本兼容，同一段 extractRecords 直接可用。
 * @returns {string[]} 只包含实际存在的文件；主账本还没有时返回空数组
 */
export function listLedgerFiles(mainFile) {
  const out = []
  if (existsSync(mainFile)) out.push(mainFile)
  const archive = join(dirname(mainFile), 'ledger')
  let years = []
  try {
    years = readdirSync(archive, { withFileTypes: true }).filter(e => e.isDirectory() && /^\d{4}$/.test(e.name)).map(e => e.name).sort()
  } catch {
    return out // 还没有归档目录
  }
  for (const year of years) {
    let months = []
    try {
      months = readdirSync(join(archive, year), { withFileTypes: true }).filter(e => e.isDirectory() && /^\d{2}$/.test(e.name)).map(e => e.name).sort()
    } catch {
      continue
    }
    for (const month of months) {
      let days = []
      try {
        days = readdirSync(join(archive, year, month)).filter(name => /^\d{2}\.json$/.test(name)).sort()
      } catch {
        continue
      }
      for (const day of days) out.push(join(archive, year, month, day))
    }
  }
  return out
}
