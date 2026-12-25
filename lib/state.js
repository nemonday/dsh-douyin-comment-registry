/**
 * lib/state.js —— 登记插件自己的持久状态：使用者姓名、App ID、每条评论登记到哪了。
 * 存成一个 JSON 文件；写入先落临时文件再改名，避免写一半被读到。
 *
 * 这个文件同时是去重账：同一条评论不会因为状态丢失而重复写进表格，所以损坏时不悄悄覆盖，
 * 而是让调用方知道（loadResult），由它把坏文件另存后再从头开始。
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function defaultState() {
  return {
    version: 1,
    /** 使用者姓名：模型问过用户后保存，写进表格的「姓名」列 */
    operatorName: '',
    /** 飞书应用 App ID（通过 dy_registry_setup 保存的；配置里也可以直接填） */
    appId: '',
    /**
     * key → 登记进度
     *   status     pending | synced | failed
     *   payload    评论内容（还没写成功时保留，写成功后删掉，只留 text / link 摘要）
     *   recordId   表格里那一行的 id
     *   name       写进去的姓名（空 = 写的时候还没有姓名，之后补）
     *   失败时另有 error / kind / attempts / nextRetryAt / permanent / exhausted
     *   纯文本评论在账本里可能只有前 40 个字：needFullText（还要找完整正文）、fullTextSince（从什么时候开始找）、
     *   day（账本里记的日期，找日报时要对上）、fullTextGaveUp（等不到，不再找）；
     *   改表格那一行失败时另有 fullTextError / fullTextAttempts / fullTextRetryAt
     */
    records: {},
    /**
     * 发评论那一刻记下的完整正文（最近的若干条），用来补全账本里只有前 40 个字的纯文本评论。
     * 每条：{ at 记下的时间, awemeId 视频 id（可空）, day 哪一天记下的（跑一轮的候选靠它对上账本日期）, text 完整正文,
     *          reply 为 true 的是回复别人的评论（text 为空，只用来带用量）,
     *          usage 分到的 token 用量 { input, output, total }, stepKey 哪个会话的哪一步, usageIndex 这一步里的第几份 }
     */
    captures: [],
    /**
     * 按会话记的 token 账（见 lib/usage.js）：会话 id → { at, carry 准备工作, step 最近一次模型调用 }
     * 两天没动静的会话会被清掉
     */
    usage: {},
  }
}

function sanitize(raw) {
  const state = defaultState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state
  if (typeof raw.operatorName === 'string') state.operatorName = raw.operatorName
  if (typeof raw.appId === 'string') state.appId = raw.appId
  if (raw.records && typeof raw.records === 'object' && !Array.isArray(raw.records)) {
    state.records = Object.fromEntries(
      Object.entries(raw.records).filter(([, e]) => e && typeof e === 'object' && typeof e.status === 'string'),
    )
  }
  if (Array.isArray(raw.captures)) {
    state.captures = raw.captures
      .filter(c => c && typeof c === 'object' && typeof c.text === 'string')
      .map(c => {
        const out = { at: Number(c.at) || 0, awemeId: String(c.awemeId ?? ''), day: String(c.day ?? ''), text: String(c.text).slice(0, 1000) }
        if (c.reply === true) out.reply = true
        const u = c.usage
        if (u && typeof u === 'object' && Number.isFinite(u.input) && Number.isFinite(u.output)) out.usage = { input: u.input, output: u.output, total: Number.isFinite(u.total) ? u.total : u.input + u.output }
        if (typeof c.stepKey === 'string') out.stepKey = c.stepKey
        if (Number.isFinite(c.usageIndex)) out.usageIndex = c.usageIndex
        return out
      })
      .slice(-300) // 写入方本来只留最近 300 条；文件里万一多了也不全读进来
  }
  if (raw.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage)) {
    state.usage = {}
    for (const [id, s] of Object.entries(raw.usage)) {
      if (!s || typeof s !== 'object' || !s.carry || typeof s.carry.input !== 'number' || typeof s.carry.output !== 'number') continue
      const step = s.step && typeof s.step === 'object' && s.step.usage && typeof s.step.usage.input === 'number' && typeof s.step.usage.output === 'number'
        ? {
          seq: s.step.seq === undefined ? null : s.step.seq,
          at: Number(s.step.at) || 0,
          usage: { input: s.step.usage.input, output: s.step.usage.output },
          comments: Number(s.step.comments) || 0,
          total: s.step.total && typeof s.step.total.input === 'number' ? { input: s.step.total.input, output: s.step.total.output } : null,
        }
        : null
      state.usage[id] = { at: Number(s.at) || 0, carry: { input: s.carry.input, output: s.carry.output }, step }
    }
  }
  return state
}

export function createStateStore(file) {
  return {
    load() {
      return this.loadResult().state
    },
    /** 文件不存在 = 空状态；内容读不懂或不是合法 JSON = corrupt: true（不改磁盘） */
    loadResult() {
      let text
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        return { state: defaultState(), corrupt: false }
      }
      if (text.trim() === '') return { state: defaultState(), corrupt: false }
      try {
        const raw = JSON.parse(text)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state: defaultState(), corrupt: true }
        return { state: sanitize(raw), corrupt: false }
      } catch {
        return { state: defaultState(), corrupt: true }
      }
    },
    save(state) {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
      try {
        writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
        renameSync(tmp, file)
      } catch (e) {
        try { unlinkSync(tmp) } catch { /* 没写出来就没东西可删 */ }
        throw e
      }
    },
  }
}
