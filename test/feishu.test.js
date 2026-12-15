import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFeishuClient, FeishuError } from '../lib/feishu.js'

const BASE = 'https://open.feishu.cn/open-apis'
const APP = 'cli_test'
const TABLE = 'tblTest'

function fakeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ url, method: init.method, body, headers: init.headers })
    return handler(url, init, body, calls.length)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

const ok = data => new Response(JSON.stringify({ code: 0, msg: 'success', data }), { status: 200, headers: { 'content-type': 'application/json' } })
// tenant_access_token 接口的字段在最外层，不包在 data 里
const tokenOk = (token, expire = 7200) => new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: token, expire }), { status: 200, headers: { 'content-type': 'application/json' } })
const fail = (code, msg) => new Response(JSON.stringify({ code, msg }), { status: 200, headers: { 'content-type': 'application/json' } })

function makeClient(handler, extra = {}) {
  const fetchImpl = fakeFetch(handler)
  const client = createFeishuClient({
    appId: APP,
    getSecret: async () => 'secret-1',
    appToken: 'baseToken',
    fetchImpl,
    now: () => 1_000_000,
    ...extra,
  })
  return { client, calls: fetchImpl.calls }
}

test('tenant token 只取一次并复用，业务请求带 Authorization 头', async () => {
  const { client, calls } = makeClient((url, init, body) => {
    if (url.endsWith('/auth/v3/tenant_access_token/internal')) return tokenOk('tok-1')
    return ok({ record: { record_id: 'rec1' } })
  })
  assert.equal(await client.createRecord(TABLE, { 评论内容: '你好' }), 'rec1')
  assert.equal(await client.createRecord(TABLE, { 评论内容: '第二条' }), 'rec1')
  const authCalls = calls.filter(c => c.url.endsWith('/tenant_access_token/internal'))
  assert.equal(authCalls.length, 1)
  assert.deepEqual(authCalls[0].body, { app_id: APP, app_secret: 'secret-1' })
  const api = calls.filter(c => c.url.includes('/records'))
  assert.equal(api.length, 2)
  assert.equal(api[0].headers.Authorization, 'Bearer tok-1')
  assert.equal(api[0].method, 'POST')
  assert.equal(api[0].url, `${BASE}/bitable/v1/apps/baseToken/tables/${TABLE}/records`)
})

test('token 快过期时自动重新获取', async () => {
  let now = 1_000_000
  const { client, calls } = makeClient((url) => url.endsWith('/tenant_access_token/internal') ? tokenOk(`tok-${calls.length}`) : ok({ record: { record_id: 'r' } }), { now: () => now })
  await client.createRecord(TABLE, {})
  now += 7000 * 1000 // 距离过期只剩 200 秒，低于 5 分钟的安全线
  await client.createRecord(TABLE, {})
  assert.equal(calls.filter(c => c.url.endsWith('/tenant_access_token/internal')).length, 2)
})

test('token 中途失效（99991663）时刷新并重试一次', async () => {
  let apiHits = 0
  const { client, calls } = makeClient((url) => {
    if (url.endsWith('/tenant_access_token/internal')) return tokenOk('tok')
    apiHits += 1
    return apiHits === 1 ? fail(99991663, 'The tenant access token is invalid') : ok({ record: { record_id: 'rec9' } })
  })
  assert.equal(await client.createRecord(TABLE, {}), 'rec9')
  assert.equal(apiHits, 2)
  assert.equal(calls.filter(c => c.url.endsWith('/tenant_access_token/internal')).length, 2)
})

test('连续两次 token 失效不再无限重试', async () => {
  const { client, calls } = makeClient((url) => url.endsWith('/tenant_access_token/internal') ? tokenOk('tok') : fail(99991663, 'still invalid'))
  await assert.rejects(client.createRecord(TABLE, {}), e => e instanceof FeishuError && e.code === 99991663)
  assert.equal(calls.filter(c => c.url.endsWith('/tenant_access_token/internal')).length, 2)
})

test('权限不足（99991672）不可重试，错误里保留飞书原话方便排查', async () => {
  const { client } = makeClient((url) => url.endsWith('/tenant_access_token/internal') ? tokenOk('tok') : fail(99991672, 'Access denied. One of the following scopes is required: [bitable:app]'))
  await assert.rejects(
    client.createRecord(TABLE, {}),
    e => e instanceof FeishuError && e.retryable === false && e.code === 99991672 && e.message.includes('bitable:app'),
  )
})

test('网络错误、超时、HTTP 5xx/429、飞书限频都算可重试', async () => {
  const tokenUrl = '/auth/v3/tenant_access_token/internal'
  const cases = [
    [(url) => { if (url.endsWith(tokenUrl)) return tokenOk('tok'); throw new TypeError('fetch failed') }],
    [(url) => { if (url.endsWith(tokenUrl)) return tokenOk('tok'); throw new Error('The operation was aborted') }],
    [(url) => url.endsWith(tokenUrl) ? tokenOk('tok') : new Response('bad gateway', { status: 502 })],
    [(url) => url.endsWith(tokenUrl) ? tokenOk('tok') : fail(99991400, 'request trigger frequency limit')],
  ]
  for (const [handler] of cases) {
    const { client } = makeClient(handler)
    await assert.rejects(client.createRecord(TABLE, {}), e => e instanceof FeishuError && e.retryable === true)
  }
})

test('飞书返回非 JSON（比如网关页）时给出带状态码的错误', async () => {
  const { client } = makeClient((url) => url.endsWith('/tenant_access_token/internal') ? tokenOk('tok') : new Response('<html>503</html>', { status: 503 }))
  await assert.rejects(client.createRecord(TABLE, {}), e => e instanceof FeishuError && e.retryable === true && e.message.includes('503'))
})

test('App Secret 不对时（10003/10014）标记为凭证配置错误，且不会去调业务接口', async () => {
  const { client, calls } = makeClient(() => fail(10003, 'invalid app_secret'))
  await assert.rejects(
    client.listFields(TABLE),
    e => e instanceof FeishuError && e.retryable === false && e.auth === true && e.message.includes('invalid app_secret'),
  )
  assert.equal(calls.filter(c => c.url.includes('/fields')).length, 0)
})

test('取不到 App Secret 时抛配置错误，不发任何请求', async () => {
  const { client, calls } = makeClient(() => ok({}), { getSecret: async () => undefined })
  await assert.rejects(client.listFields(TABLE), e => e instanceof FeishuError && e.missingSecret === true)
  assert.equal(calls.length, 0)
})

test('updateRecord 用 PUT 改指定记录；listFields 翻页取全', async () => {
  const { client, calls } = makeClient((url, init) => {
    if (url.endsWith('/tenant_access_token/internal')) return tokenOk('tok')
    if (url.includes('/records/rec1')) return ok({ record: { record_id: 'rec1' } })
    if (url.includes('/fields')) {
      return url.includes('page_token=p2')
        ? ok({ items: [{ field_name: '姓名', type: 1 }], has_more: false })
        : ok({ items: [{ field_name: '序号', type: 1005, is_primary: true }], has_more: true, page_token: 'p2' })
    }
    throw new Error('unexpected ' + url)
  })
  await client.updateRecord(TABLE, 'rec1', { 姓名: '张三' })
  const put = calls.find(c => c.url.includes('/records/rec1'))
  assert.equal(put.method, 'PUT')
  assert.deepEqual(put.body, { fields: { 姓名: '张三' } })
  const fields = await client.listFields(TABLE)
  assert.deepEqual(fields.map(f => f.field_name), ['序号', '姓名'])
})

test('没给 appToken 时用 wiki 节点解析出多维表的 token，并只解析一次', async () => {
  const { client, calls } = makeClient((url) => {
    if (url.endsWith('/tenant_access_token/internal')) return tokenOk('tok')
    if (url.includes('/wiki/v2/spaces/get_node')) return ok({ node: { obj_type: 'bitable', obj_token: 'resolvedBase' } })
    return ok({ items: [], has_more: false })
  }, { appToken: '', wikiToken: 'wikiNode1' })
  await client.listFields(TABLE)
  await client.listFields(TABLE)
  assert.equal(calls.filter(c => c.url.includes('get_node?token=wikiNode1')).length, 1)
  assert.equal(calls.filter(c => c.url.includes('/apps/resolvedBase/tables/')).length, 2)
})

test('wiki 节点不是多维表时给出明确错误', async () => {
  const { client } = makeClient((url) => {
    if (url.endsWith('/tenant_access_token/internal')) return tokenOk('tok')
    return ok({ node: { obj_type: 'docx', obj_token: 'x' } })
  }, { appToken: '', wikiToken: 'wikiNode1' })
  await assert.rejects(client.listFields(TABLE), e => e instanceof FeishuError && e.message.includes('docx'))
})

test('listRecords 汇总所有页，返回 recordId 与 fields', async () => {
  const { client } = makeClient((url) => {
    if (url.endsWith('/tenant_access_token/internal')) return tokenOk('tok')
    return url.includes('page_token=p2')
      ? ok({ items: [{ record_id: 'r2', fields: { 序号: 2 } }], has_more: false })
      : ok({ items: [{ record_id: 'r1', fields: { 序号: 1 } }], has_more: true, page_token: 'p2' })
  })
  const got = await client.listRecords(TABLE)
  assert.deepEqual(got, [{ recordId: 'r1', fields: { 序号: 1 } }, { recordId: 'r2', fields: { 序号: 2 } }])
})

test('飞书的瞬时错误码（请求过快、写冲突、数据未就绪、内部错误）都算可重试', async () => {
  for (const [code, name] of [[1254290, 'TooManyRequest'], [1254291, 'Write conflict'], [1254607, 'Data not ready'], [1254608, 'ReqRecommited'], [1255001, 'InternalError'], [1255002, 'InternalError']]) {
    const { client } = makeClient((url) => url.endsWith('/tenant_access_token/internal') ? tokenOk('tok') : fail(code, name))
    await assert.rejects(client.createRecord(TABLE, {}), e => e instanceof FeishuError && e.retryable === true && e.code === code, `错误码 ${code} 应当可重试`)
  }
})

test('错误分类：凭证不对 / 没开权限 / 表找错 / 字段对不上 / 其他', async () => {
  const { errorKind } = await import('../lib/feishu.js')
  // 第二个值是期望的分类；第三个值表示这个错误是不是发生在「换令牌」那一步
  const cases = [
    [[10003, 'invalid app_secret'], 'auth', true],
    [[99991672, 'Access denied. One of the following scopes is required: [bitable:app]'], 'denied', false],
    [[1254060, 'InvalidBaseToken'], 'not-found', false],
    [[1254061, 'InvalidTableId'], 'not-found', false],
    [[1254031, 'FieldNameNotFound'], 'field', false],
    [[1254030, 'FieldTypeConflict'], 'field', false],
    [[1254291, 'Write conflict'], 'retry', false],
    [[99991400, 'frequency limit'], 'retry', false],
    [[1254005, 'SomethingElse'], 'other', false],
  ]
  for (const [[code, name], kind, atToken] of cases) {
    const isTokenUrl = url => url.endsWith('/tenant_access_token/internal')
    const { client } = makeClient((url) => (isTokenUrl(url) && !atToken) ? tokenOk('tok') : fail(code, name))
    const err = await client.createRecord(TABLE, {}).catch(e => e)
    assert.equal(errorKind(err), kind, `错误码 ${code} 应归类为 ${kind}`)
  }
  assert.equal(errorKind(new TypeError('boom')), 'other')
  assert.equal(errorKind(undefined), 'other')
})
