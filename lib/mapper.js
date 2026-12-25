/**
 * lib/mapper.js —— 把一条评论记录和表格的字段定义，拼成飞书「新增记录」要的 fields（纯函数）。
 */
/** 飞书多维表格的字段类型（只列出这里会用到的判断） */
export const FIELD_TYPE = Object.freeze({
  TEXT: 1, // 多行文本
  NUMBER: 2,
  SINGLE_SELECT: 3,
  DATETIME: 5,
  USER: 11, // 人员
  PHONE: 13,
  URL: 15, // 超链接
})

/** 写得了字符串的列：多行文本、单选、电话 */
const TEXT_TYPES = new Set([FIELD_TYPE.TEXT, FIELD_TYPE.SINGLE_SELECT, FIELD_TYPE.PHONE])

/** 主字段是这几种类型时才由我们写序号；自动编号、公式等交给飞书自己生成 */
const WRITABLE_PRIMARY = new Set([FIELD_TYPE.TEXT, FIELD_TYPE.NUMBER])

/** 给人看的本地时间：YYYY-MM-DD HH:mm:ss（表格的日期列被建成文本时用它兜底） */
export function formatLocalTime(ms) {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export const videoLinkOf = record => {
  if (record?.videoLink) return String(record.videoLink)
  return record?.awemeId ? `https://www.douyin.com/video/${record.awemeId}` : ''
}

/** 按字段类型把值转成飞书认的形状；类型对不上返回 undefined */
function coerce(value, field) {
  switch (field.type) {
    case FIELD_TYPE.TEXT:
    case FIELD_TYPE.SINGLE_SELECT:
    case FIELD_TYPE.PHONE:
      return typeof value === 'string' && value !== '' ? value : undefined
    case FIELD_TYPE.NUMBER:
    case FIELD_TYPE.DATETIME:
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    case FIELD_TYPE.URL:
      return value && typeof value.link === 'string' && value.link !== ''
        ? { link: value.link, text: String(value.text ?? value.link) }
        : undefined
    default:
      return undefined
  }
}

/**
 * @param {{ record: { at: string, text: string, awemeId?: string, videoLink?: string },
 *           operatorName: string, fieldMap: object, fields: Array<{ field_name: string, type: number, is_primary?: boolean }>,
 *           sequence?: number | string, usage?: { input: number, output: number, total: number } | null }} input
 *   usage 这条评论分到的 token 用量；表里没有对应的列就静默跳过（不算「没能写进去」）
 * @returns {{ fields: Record<string, unknown>, skipped: string[] }} skipped 是「有值但没能写进去」的角色
 */
export function buildFields({ record, operatorName, fieldMap, fields, sequence, usage }) {
  const list = Array.isArray(fields) ? fields : []
  const byName = new Map(list.map(f => [f.field_name, f]))
  const out = {}
  const skipped = []

  /**
   * @param {string} role 角色
   * @param {unknown} value 首选的值（按列的原生类型）
   * @param {string} [asText] 这一列被建成文本时用的可读文本；不给就不降级
   */
  const put = (role, value, asText) => {
    const name = fieldMap?.[role]
    const field = name ? byName.get(name) : undefined
    if (!field) {
      skipped.push(role)
      return
    }
    let v = coerce(value, field)
    // 日期列、链接列被建成了普通文本：写成可读文本，不丢数据
    if (v === undefined && asText !== undefined && TEXT_TYPES.has(field.type)) v = asText
    if (v === undefined) skipped.push(role)
    else out[field.field_name] = v
  }

  const link = videoLinkOf(record)
  const time = Date.parse(record.at)
  put('date', time, Number.isFinite(time) ? formatLocalTime(time) : undefined)
  put('content', record.text)
  if (record.awemeId) put('videoId', record.awemeId)
  if (link) put('videoLink', { link, text: link }, link)
  if (operatorName) put('operator', operatorName)

  if (usage) Object.assign(out, usageFields(usage, fieldMap, list))

  const primary = list.find(f => f.is_primary)
  if (primary && sequence !== undefined && sequence !== null && WRITABLE_PRIMARY.has(primary.type)) {
    out[primary.field_name] = primary.type === FIELD_TYPE.NUMBER ? Number(sequence) : String(sequence)
  }
  return { fields: out, skipped }
}

/** token 用量三列（输入 / 输出 / 合计）的写入值；只认数字列，表里没有的列不出现 */
export function usageFields(usage, fieldMap, fields) {
  const list = Array.isArray(fields) ? fields : []
  const out = {}
  const put = (role, value) => {
    const name = fieldMap?.[role]
    const field = name ? list.find(f => f && f.field_name === name) : undefined
    if (field && field.type === FIELD_TYPE.NUMBER && typeof value === 'number' && Number.isFinite(value)) out[field.field_name] = value
  }
  if (usage && typeof usage === 'object') {
    put('inputTokens', usage.input)
    put('outputTokens', usage.output)
    put('totalTokens', usage.total)
  }
  return out
}

/** 只取「姓名」这一列的写入值；表格里没有这列或类型不支持时返回 null */
export function operatorField({ operatorName, fieldMap, fields }) {
  const name = fieldMap?.operator
  const field = name ? (Array.isArray(fields) ? fields : []).find(f => f.field_name === name) : undefined
  if (!field) return null
  const v = coerce(operatorName, field)
  return v === undefined ? null : { fieldName: field.field_name, value: v }
}

/** 从表格已有记录的主字段值里算出当前最大序号；没有数字就当 0 */
export function maxSequence(rows, primaryName) {
  let max = 0
  for (const row of Array.isArray(rows) ? rows : []) {
    const raw = row?.fields?.[primaryName]
    for (const part of Array.isArray(raw) ? raw : [raw]) {
      const n = Number(typeof part === 'object' && part !== null ? (part.text ?? part.value) : part)
      if (Number.isFinite(n) && n > max) max = n
    }
  }
  return max
}
