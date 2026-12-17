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
     * 每条：{ at 记下的时间, awemeId 视频 id（可空）, day 哪一天记下的（跑一轮的候选靠它对上账本日期）, text 完整正文 }
     */
    captures: [],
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
      .map(c => ({ at: Number(c.at) || 0, awemeId: String(c.awemeId ?? ''), day: String(c.day ?? ''), text: String(c.text).slice(0, 1000) }))
      .slice(-300) // 写入方本来只留最近 300 条；文件里万一多了也不全读进来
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
