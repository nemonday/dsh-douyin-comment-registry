/**
 * lib/feishu.js —— 飞书开放接口的最小客户端：换 tenant_access_token、读字段、增改记录。
 * 只依赖全局 fetch，方便单测时注入假实现；密钥和令牌不会出现在日志或错误信息里。
 */
const TOKEN_REFRESH_MARGIN_MS = 300_000 // 距离过期不足 5 分钟就提前换新
/** 这些错误码等一会儿再试就好（官方文档都写明「稍后重试」） */
const RETRYABLE_CODES = new Set([
  99991400, // 触发频率限制
  1254290, // 请求过快
  1254291, // 同一张表并发写入冲突——全组共写一张表时最常见
  1254607, // 数据未就绪
  1254608, // 请求重复提交
  1255001, // 服务内部错误
  1255002, // 服务内部错误
])
/** 应用还没开通所需权限，或调用身份没有这张表的编辑权限 */
const DENIED_CODES = new Set([99991672])
/** 多维表格或数据表的 id 不对 */
const NOT_FOUND_CODES = new Set([1254002, 1254003, 1254046, 1254060, 1254061])
/** 表格的列和预期对不上（列不存在、类型冲突、只读列） */
const FIELD_CODES = new Set([1254030, 1254031, 1254033, 1254034])
/** 这些错误码说明令牌过期了，换一个新的重试一次 */
const TOKEN_INVALID_CODES = new Set([99991663, 99991668])

export class FeishuError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: number, status?: number, retryable?: boolean, auth?: boolean, missingSecret?: boolean }} [info]
   */
  constructor(message, info = {}) {
    super(message)
    this.name = 'FeishuError'
    this.code = info.code
    this.status = info.status
    /** 过一会儿重试有没有意义 */
    this.retryable = info.retryable === true
    /** App ID / App Secret 本身不对 */
    this.auth = info.auth === true
    /** 本机根本没存 App Secret */
    this.missingSecret = info.missingSecret === true
  }
}

/**
 * 把一次失败归类，方便告诉用户「该找谁、改哪里」。
 *   auth       App ID / App Secret 不对（找用户核对）
 *   denied     应用没开权限，或表格没「添加文档应用」（找项目负责人）
 *   not-found  appToken / tableId 配错了（找项目负责人）
 *   field      表格的列和预期对不上（找项目负责人）
 *   retry      瞬时错误，等一会儿再试即可
 *   other      其他
 * @param {unknown} err
 * @returns {'auth'|'denied'|'not-found'|'field'|'retry'|'other'}
 */
export function errorKind(err) {
  if (!(err instanceof FeishuError)) return 'other'
  if (err.auth) return 'auth'
  if (DENIED_CODES.has(err.code) || err.status === 403) return 'denied'
  if (NOT_FOUND_CODES.has(err.code)) return 'not-found'
  if (FIELD_CODES.has(err.code)) return 'field'
  if (err.retryable) return 'retry'
  return 'other'
}

/**
 * @param {{ appId: string, getSecret: () => Promise<string | undefined>, secretRef?: string,
 *           appToken?: string, wikiToken?: string, baseUrl?: string,
 *           fetchImpl?: typeof fetch, timeoutMs?: number, now?: () => number }} options
 */
export function createFeishuClient(options) {
  const {
    appId,
    getSecret,
    secretRef = 'FEISHU_APP_SECRET',
    appToken = '',
    wikiToken = '',
    baseUrl = 'https://open.feishu.cn/open-apis',
    fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
    now = Date.now,
  } = options
  const root = String(baseUrl).replace(/\/+$/, '')
  let token = null // { value: string, expiresAt: number }
  let base = String(appToken || '').trim()

  async function http(method, url, { headers = {}, body } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs)
    try {
      let res
      try {
        res = await fetchImpl(url, {
          method,
          headers: { 'content-type': 'application/json', ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        })
      } catch (e) {
        throw new FeishuError(`连接飞书失败：${e?.message ?? e}`, { retryable: true })
      }
      let text
      try {
        text = await res.text()
      } catch (e) {
        throw new FeishuError(`读取飞书响应失败：${e?.message ?? e}`, { retryable: true })
      }
      let json
      try {
        json = JSON.parse(text)
      } catch {
        const retryable = res.status === 429 || res.status >= 500
        throw new FeishuError(`飞书返回了非 JSON 内容（HTTP ${res.status}）`, { status: res.status, retryable })
      }
      return { status: res.status, json }
    } finally {
      clearTimeout(timer)
    }
  }

  async function ensureToken() {
    if (token && token.expiresAt - now() > TOKEN_REFRESH_MARGIN_MS) return token.value
    const secret = await getSecret()
    if (!secret) {
      throw new FeishuError(`本机没有保存飞书应用的 App Secret（凭证名 ${secretRef}）`, { missingSecret: true })
    }
    const { status, json } = await http('POST', `${root}/auth/v3/tenant_access_token/internal`, {
      body: { app_id: appId, app_secret: secret },
    })
    const value = json?.tenant_access_token
    if (json?.code !== 0 || !value) {
      throw new FeishuError(`获取飞书 tenant_access_token 失败：[${json?.code}] ${json?.msg ?? ''}（HTTP ${status}）`, {
        code: json?.code,
        status,
        retryable: status === 429 || status >= 500,
        auth: true,
      })
    }
    token = { value, expiresAt: now() + Number(json.expire || 7200) * 1000 }
    return value
  }

  async function callApi(method, path, body) {
    let refreshed = false
    for (;;) {
      const value = await ensureToken()
      const { status, json } = await http(method, `${root}${path}`, { headers: { Authorization: `Bearer ${value}` }, body })
      if (json?.code === 0) return json.data
      // 令牌被飞书判定失效：换一个新的，只重试一次，避免死循环
      if (TOKEN_INVALID_CODES.has(json?.code) && !refreshed) {
        token = null
        refreshed = true
        continue
      }
      const retryable = status === 429 || status >= 500 || RETRYABLE_CODES.has(json?.code)
      throw new FeishuError(`飞书接口失败：[${json?.code}] ${json?.msg ?? ''}`, { code: json?.code, status, retryable })
    }
  }

  /** 翻页把列表取全；页数设上限并防住「下一页令牌和当前一样」的死循环 */
  const MAX_PAGES = 500
  async function listAll(path) {
    const items = []
    let pageToken = ''
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''
      const data = await callApi('GET', `${path}${query}`)
      if (Array.isArray(data?.items)) items.push(...data.items)
      if (!data?.has_more || !data?.page_token || data.page_token === pageToken) return items
      pageToken = data.page_token
    }
    throw new FeishuError(`飞书分页超过 ${MAX_PAGES} 页仍未结束，已停止`, { retryable: false })
  }

  /** 多维表格的 token：直接配了就用；否则用 wiki 节点解析一次并记住 */
  async function app() {
    if (base) return base
    if (!wikiToken) throw new FeishuError('没有配置多维表格的 appToken，也没有可解析的 wikiToken', { retryable: false })
    const data = await callApi('GET', `/wiki/v2/spaces/get_node?token=${encodeURIComponent(wikiToken)}`)
    const node = data?.node
    if (node?.obj_type !== 'bitable' || !node?.obj_token) {
      throw new FeishuError(`wiki 节点不是多维表格（obj_type=${node?.obj_type ?? '未知'}）`, { retryable: false })
    }
    base = node.obj_token
    return base
  }

  const tablePath = async tableId => `/bitable/v1/apps/${await app()}/tables/${encodeURIComponent(tableId)}`

  return {
    async listFields(tableId) {
      return listAll(`${await tablePath(tableId)}/fields?page_size=100`)
    },
    async createRecord(tableId, fields) {
      const data = await callApi('POST', `${await tablePath(tableId)}/records`, { fields })
      const recordId = data?.record?.record_id
      if (!recordId) throw new FeishuError('飞书没有返回新记录的 record_id', { retryable: false })
      return recordId
    },
    async updateRecord(tableId, recordId, fields) {
      await callApi('PUT', `${await tablePath(tableId)}/records/${encodeURIComponent(recordId)}`, { fields })
    },
    async listRecords(tableId, { fieldNames } = {}) {
      const names = Array.isArray(fieldNames) && fieldNames.length ? `&field_names=${encodeURIComponent(JSON.stringify(fieldNames))}` : ''
      const items = await listAll(`${await tablePath(tableId)}/records?page_size=500${names}`)
      return items.map(item => ({ recordId: item.record_id, fields: item.fields ?? {} }))
    },
  }
}
