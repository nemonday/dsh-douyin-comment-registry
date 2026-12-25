/**
 * lib/config.js —— 配置默认值与归一化（纯函数，不依赖宿主）。
 * index.js 里再用 schemastery 把同一份默认值包成插件 Config。
 */
export const KINDS = ['comment', 'plain', 'reply']

/** 多维表格的列名：角色 → 列名 */
export const DEFAULT_FIELD_MAP = Object.freeze({
  date: '日期',
  content: '评论内容',
  videoId: '视频ID',
  videoLink: '视频链接',
  operator: '姓名',
  // token 用量三列；表里没有这几列就不写
  inputTokens: '输入 Token',
  outputTokens: '输出 Token',
  totalTokens: 'Token 合计',
})

const isText = v => typeof v === 'string' && v.trim() !== ''

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

/** 凭证名的格式：和 DSH 凭证库的要求一致（POSIX 环境变量名） */
export const SECRET_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** 把任意输入夹成 [min, max] 的整数；不是数字就用默认值 */
function clampInt(v, fallback, min, max) {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export function normalizeRetry(raw) {
  const r = isPlainObject(raw) ? raw : {}
  const maxAttempts = clampInt(r.maxAttempts, 8, 1, 100)
  return {
    maxAttempts,
    baseDelayMs: clampInt(r.baseDelayMs, 5000, 100, 3_600_000),
    maxDelayMs: clampInt(r.maxDelayMs, 600_000, 1000, 86_400_000),
    // 飞书明确拒绝（权限没开、字段对不上）时，隔多久再自动试一次，等管理员修好权限后自愈
    permanentRetryMs: clampInt(r.permanentRetryMs, 1_800_000, 10_000, 86_400_000),
    // 可重试错误连续失败到上限后，改成多久慢重试一次——不放弃，评论一直留在本机
    slowRetryMs: clampInt(r.slowRetryMs, 3_600_000, 10_000, 86_400_000),
  }
}

export function normalizeFieldMap(raw) {
  const out = { ...DEFAULT_FIELD_MAP }
  if (isPlainObject(raw)) {
    for (const role of Object.keys(DEFAULT_FIELD_MAP)) {
      if (isText(raw[role])) out[role] = raw[role].trim()
    }
  }
  return out
}

/**
 * 归一化插件配置：补默认值、夹紧数值范围、丢掉不认识的取值。
 * 配置来自 profile 的 patch 文件，用户可能手改，所以每个字段都要防一手。
 */
const DEFAULTS = { secretRef: 'FEISHU_APP_SECRET' }

export function normalizeConfig(raw) {
  const c = isPlainObject(raw) ? raw : {}
  const str = (v, fallback = '') => (isText(v) ? v.trim() : fallback)
  const bool = (v, fallback) => (typeof v === 'boolean' ? v : fallback)
  const kinds = Array.isArray(c.kinds) ? c.kinds.filter(k => KINDS.includes(k)) : [...KINDS]
  // since：只登记这个时间之后的评论；不是合法时间就当没设
  const sinceText = str(c.since)
  return {
    enabled: bool(c.enabled, true),
    dryRun: bool(c.dryRun, false),
    backfill: bool(c.backfill, true),
    // 姓名是必填的：没设置就不往表格写，评论先暂存在本机，直到设置为止
    requireOperatorName: bool(c.requireOperatorName, true),
    operatorName: str(c.operatorName),
    appId: str(c.appId),
    // 团队共用的飞书应用 App Secret，直接写在配置里（插件自带的 patch 提供）；留空则每位使用者各自保存到本机凭证库
    appSecret: str(c.appSecret),
    appToken: str(c.appToken),
    wikiToken: str(c.wikiToken),
    tableId: str(c.tableId),
    since: sinceText && Number.isFinite(Date.parse(sinceText)) ? sinceText : '',
    secretRef: (() => {
      const ref = str(c.secretRef, DEFAULTS.secretRef)
      return SECRET_REF_PATTERN.test(ref) ? ref : DEFAULTS.secretRef
    })(),
    baseUrl: str(c.baseUrl, 'https://open.feishu.cn/open-apis').replace(/\/+$/, ''),
    fieldMap: normalizeFieldMap(c.fieldMap),
    kinds: [...new Set(kinds)],
    ledgerFile: str(c.ledgerFile),
    stateFile: str(c.stateFile),
    pollSeconds: clampInt(c.pollSeconds, 5, 1, 3600),
    // 账本里只有前 40 个字的评论，写进表格后还找多久它的完整正文；过了这个时间没找到就不再找
    fullTextRetryMs: clampInt(c.fullTextRetryMs, 86_400_000, 0, 7 * 86_400_000),
    timeoutMs: clampInt(c.timeoutMs, 15000, 1000, 120_000),
    retry: normalizeRetry(c.retry),
  }
}
