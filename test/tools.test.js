import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createToolSpecs, summarize, nextStep } from '../lib/tools.js'

const SECRET = 'FAKEsecretForTest0000000000000000'

/** 宿主那边是 ToolArgsError；这里用一个同形的替身，验证「参数错误要抛出去」 */
class ArgsError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolArgsError'
  }
}

/** DSH 要求工具返回值是「无损 JSON」：JSON 转一圈回来必须一模一样（不能有 undefined / 函数 / Date） */
function lossless(value) {
  const round = JSON.parse(JSON.stringify(value))
  assert.deepEqual(round, value, '返回值必须是无损 JSON')
  return round
}

const noAbort = () => ({ aborted: false, addEventListener() {}, removeEventListener() {} })

function fakeRegistry(statusPatch = {}) {
  const status = {
    enabled: true,
    dryRun: false,
    operatorName: '',
    appIdConfigured: false,
    secretConfigured: 'unknown',
    blocked: '',
    lastError: '',
    ledgerExists: true,
    counts: { pending: 0, synced: 0, failed: 0 },
    skippedColumns: [],
    nameBackfill: { failed: 0, errors: [] },
    failures: [],
    recent: [],
    lastSyncAt: 0,
    ...statusPatch,
  }
  const calls = []
  const registry = {
    status: () => status,
    calls,
    async scan() { calls.push(['scan']) },
    async probe() { calls.push(['probe']); if (registry.probeError) throw registry.probeError },
    async setOperatorName(name) { calls.push(['setOperatorName', name]); status.operatorName = name; return status },
    async setAppId(id) { calls.push(['setAppId', id]); status.appIdConfigured = true; return status },
    async recordManual(input) { calls.push(['recordManual', input]); return registry.manualResult || { key: 'manual|u1', status: 'synced', recordId: 'rec1', name: '', error: '' } },
    async retryFailed() { calls.push(['retryFailed']); return registry.requeued ?? 2 },
    invalidate() { calls.push(['invalidate']) },
  }
  return registry
}

function setup(registry, extra = {}) {
  const stored = []
  const files = []
  const specs = createToolSpecs({
    registry,
    storeSecret: async value => { stored.push(value) },
    readSecretFile: async path => { files.push(['read', path]); if (extra.readError) throw extra.readError; return SECRET },
    removeSecretFile: async path => { files.push(['remove', path]) },
    secretRef: 'FEISHU_APP_SECRET',
    ArgsError,
  })
  const byName = Object.fromEntries(specs.map(s => [s.name, s]))
  return { byName, stored, files }
}

const okStatus = { operatorName: '张三', appIdConfigured: true, secretConfigured: 'yes' }

test('三个工具都有名字、足够的描述、参数定义和超时', () => {
  const { byName } = setup(fakeRegistry())
  assert.deepEqual(Object.keys(byName), ['dy_registry_setup', 'dy_registry_status', 'dy_registry_record'])
  for (const spec of Object.values(byName)) {
    assert.ok(spec.description.length > 20, `${spec.name} 的描述太短`)
    assert.equal(typeof spec.execute, 'function')
    assert.ok(Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0, `${spec.name} 要声明超时`)
  }
  assert.equal(byName.dy_registry_record.parameters.comment.required, true)
  assert.ok(Object.keys(byName.dy_registry_setup.parameters).includes('appSecretFile'), '要支持从文件导入 Secret')
})

test('dy_registry_status：扫一轮再自检，返回值是无损 JSON 且说人话', async () => {
  const registry = fakeRegistry({ ...okStatus, counts: { pending: 1, synced: 3, failed: 2 }, lastSyncAt: Date.parse('2026-12-16T02:00:00.000Z') })
  const { byName } = setup(registry)
  const out = lossless(await byName.dy_registry_status.execute({}, noAbort()))
  assert.deepEqual(registry.calls, [['scan'], ['probe']], '先扫再自检，空闲时也能确认凭证')
  assert.equal(out.operatorName, '张三')
  assert.equal(out.appId, '已配置')
  assert.equal(out.appSecret, '已配置')
  assert.equal(out.summary, '已登记 3 条，待登记 1 条，失败 2 条')
  assert.doesNotMatch(out.lastSyncAt, /T.*Z/, '时间要给人看，不直接甩 UTC')
  assert.equal('requeued' in out, false)
})

test('dy_registry_status：还没成功登记过、账本不存在时如实说明', async () => {
  const registry = fakeRegistry({ ...okStatus, lastSyncAt: 0, ledgerExists: false })
  const { byName } = setup(registry)
  const out = lossless(await byName.dy_registry_status.execute({}, noAbort()))
  assert.equal(out.lastSyncAt, '还没有成功登记过')
  assert.match(out.note, /没找到抖音插件的账本/)
})

test('dy_registry_status(retry: true)：重新排队失败的记录，并如实报告排队条数', async () => {
  const registry = fakeRegistry(okStatus)
  registry.requeued = 0
  const { byName } = setup(registry)
  const out = lossless(await byName.dy_registry_status.execute({ retry: true }, noAbort()))
  assert.deepEqual(registry.calls, [['retryFailed'], ['probe']])
  assert.equal(out.requeued, 0)
})

test('dy_registry_setup：只传姓名也能用，返回值是无损 JSON', async () => {
  const registry = fakeRegistry({ blocked: 'app-id-missing' })
  const { byName } = setup(registry)
  const out = lossless(await byName.dy_registry_setup.execute({ operatorName: '张三' }, noAbort()))
  assert.equal(out.ok, true)
  assert.deepEqual(out.saved, ['姓名'])
  assert.equal(out.operatorName, '张三')
  assert.match(out.nextStep, /dy_registry_setup（参数 appId）/)
  assert.deepEqual(registry.calls, [['setOperatorName', '张三'], ['scan'], ['probe']])
})

test('dy_registry_setup：保存 App Secret 后丢掉旧的飞书客户端并自检，返回值里看不到 Secret', async () => {
  const registry = fakeRegistry()
  const { byName, stored } = setup(registry)
  const out = lossless(await byName.dy_registry_setup.execute({ appId: 'cli_x', appSecret: SECRET }, noAbort()))
  assert.deepEqual(stored, [SECRET])
  assert.deepEqual(registry.calls, [['setAppId', 'cli_x'], ['invalidate'], ['scan'], ['probe']])
  assert.equal(JSON.stringify(out).includes(SECRET), false, 'Secret 不能出现在给模型看的返回值里')
  assert.equal(out.appId, '已配置')
})

test('dy_registry_setup(appSecretFile)：从文件读 Secret，不经过对话；存好后删掉文件', async () => {
  const registry = fakeRegistry()
  const { byName, stored, files } = setup(registry)
  const out = lossless(await byName.dy_registry_setup.execute({ appSecretFile: '~/Desktop/feishu-secret.txt' }, noAbort()))
  assert.deepEqual(stored, [SECRET])
  assert.deepEqual(files, [['read', '~/Desktop/feishu-secret.txt'], ['remove', '~/Desktop/feishu-secret.txt']])
  assert.equal(JSON.stringify(out).includes(SECRET), false)
})

test('dy_registry_setup：文件读不了时，不保存、不删文件，并报参数错误', async () => {
  const registry = fakeRegistry()
  const { byName, stored, files } = setup(registry, { readError: new Error('ENOENT') })
  await assert.rejects(
    byName.dy_registry_setup.execute({ appSecretFile: '/no/such/file' }, noAbort()),
    e => e instanceof ArgsError && /读取|文件/.test(e.message),
  )
  assert.deepEqual(stored, [])
  assert.deepEqual(files.filter(f => f[0] === 'remove'), [])
})

test('dy_registry_setup：什么都不传、Secret 为空、姓名为空都是参数错误', async () => {
  const registry = fakeRegistry()
  const { byName } = setup(registry)
  await assert.rejects(byName.dy_registry_setup.execute({}, noAbort()), e => e instanceof ArgsError && /至少传一项/.test(e.message))
  await assert.rejects(byName.dy_registry_setup.execute({ appSecret: '   ' }, noAbort()), e => e instanceof ArgsError && /App Secret/.test(e.message))
  await assert.rejects(byName.dy_registry_setup.execute({ operatorName: '  ' }, noAbort()), e => e instanceof ArgsError && /姓名/.test(e.message))
  assert.deepEqual(registry.calls, [], '参数错误时不该动任何状态')
})

test('dy_registry_record：写成功返回记录 id；暂存时 ok:true + pending，提醒不要重复提交', async () => {
  const synced = fakeRegistry(okStatus)
  let out = lossless(await setup(synced).byName.dy_registry_record.execute({ comment: '好视频', videoId: '7001' }, noAbort()))
  assert.equal(out.ok, true)
  assert.equal(out.pending, false)
  assert.equal(out.recordId, 'rec1')
  assert.equal(out.nextStep, null)

  const pending = fakeRegistry({ ...okStatus, blocked: 'secret-missing' })
  pending.manualResult = { key: 'manual|u2', status: 'pending', recordId: '', name: '', error: '' }
  out = lossless(await setup(pending).byName.dy_registry_record.execute({ comment: '好视频' }, noAbort()))
  assert.equal(out.ok, true, '暂存不算失败，免得模型以为没成功而重复提交')
  assert.equal(out.pending, true)
  assert.equal(out.status, 'pending')
  assert.match(out.nextStep, /dy_registry_setup（参数 appSecret）/)
})

test('dy_registry_record：评论为空、链接不是 http、时间格式不对，都是参数错误', async () => {
  const registry = fakeRegistry(okStatus)
  const { byName } = setup(registry)
  const tool = byName.dy_registry_record
  await assert.rejects(tool.execute({ comment: '  ' }, noAbort()), e => e instanceof ArgsError && /comment/.test(e.message))
  await assert.rejects(tool.execute({ comment: 'x', videoLink: 'javascript:alert(1)' }, noAbort()), e => e instanceof ArgsError && /视频链接/.test(e.message))
  await assert.rejects(tool.execute({ comment: 'x', commentedAt: '明天' }, noAbort()), e => e instanceof ArgsError && /commentedAt/.test(e.message))
  assert.deepEqual(registry.calls, [])
})

test('工具遵守中断信号：用户取消后调用立刻结束（后台登记不受影响）', async () => {
  const registry = fakeRegistry(okStatus)
  registry.scan = () => new Promise(() => {}) // 一直不结束，模拟卡住的扫描
  const { byName } = setup(registry)
  const listeners = new Set()
  const signal = {
    aborted: false,
    reason: Object.assign(new Error('用户取消'), { name: 'AbortError' }),
    addEventListener: (_type, fn) => listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
  }
  const pending = byName.dy_registry_status.execute({}, { signal })
  for (const fn of listeners) fn()
  await assert.rejects(pending, e => e.name === 'AbortError')
  assert.equal(listeners.size, 0, '结束后摘掉监听')
})

test('工具调用开始前信号就已经触发：直接结束，不去做事', async () => {
  const registry = fakeRegistry(okStatus)
  const { byName } = setup(registry)
  const signal = { aborted: true, reason: Object.assign(new Error('已取消'), { name: 'AbortError' }), addEventListener() {}, removeEventListener() {} }
  await assert.rejects(byName.dy_registry_status.execute({}, { signal }), e => e.name === 'AbortError')
  assert.deepEqual(registry.calls, [])
})

test('nextStep：每种卡住的状态都有一句能照着做的下一步', () => {
  const base = { operatorName: '张三', appIdConfigured: true, secretConfigured: 'yes', blocked: '', counts: { failed: 0 }, failures: [], dryRun: false, ledgerExists: true }
  assert.match(nextStep({ ...base, blocked: 'disabled' }), /enabled: false/)
  assert.match(nextStep({ ...base, blocked: 'table-missing' }), /tableId/)
  assert.match(nextStep({ ...base, blocked: 'app-id-missing' }), /dy_registry_setup（参数 appId）/)
  assert.match(nextStep({ ...base, blocked: 'secret-missing' }), /dy_registry_setup（参数 appSecret）/)
  assert.match(nextStep({ ...base, blocked: 'secret-error', lastError: 'EACCES' }), /读取本机凭证库失败.*EACCES/s)
  assert.match(nextStep({ ...base, blocked: 'auth-failed' }), /App ID \/ App Secret/)
  assert.match(nextStep({ ...base, blocked: 'auth-failed' }), /dy_registry_setup/)
  assert.match(nextStep({ ...base, blocked: 'feishu-denied' }), /bitable:app/)
  assert.match(nextStep({ ...base, blocked: 'feishu-denied' }), /多维表/, '权限要带上中文界面名称，非技术同事才对得上')
  assert.match(nextStep({ ...base, blocked: 'feishu-denied' }), /目前没有评论因此卡住/, '自检发现的问题不能说成「有评论卡住了」')
  assert.match(nextStep({ ...base, blocked: 'feishu-denied', counts: { failed: 2 }, failures: [{ text: 'a' }, { text: 'b' }] }), /有 2 条评论没能登记进表格/)
  assert.match(nextStep({ ...base, blocked: 'feishu-denied' }), /添加文档应用/)
  assert.match(nextStep({ ...base, blocked: 'feishu-denied' }), /项目负责人/)
  assert.match(nextStep({ ...base, blocked: 'table-not-found' }), /appToken.*tableId/s)
  assert.match(nextStep({ ...base, blocked: 'fields-mismatch' }), /评论内容/)
  assert.match(nextStep({ ...base, blocked: 'feishu-error', lastError: 'timeout' }), /自动重试/)
  const nameStep = nextStep({ ...base, operatorName: '', waitingForName: true })
  assert.match(nameStep, /必须先设置姓名/)
  assert.match(nameStep, /没设置之前.*不会登记进表格/s)
  assert.match(nameStep, /你的姓名是什么？/)
  assert.match(nameStep, /子代理|后台/)
  assert.match(nextStep({ ...base, operatorName: '', blocked: 'secret-missing' }), /必须先设置姓名/, '配置问题不该把姓名提醒吞掉')
  assert.match(nextStep({ ...base, operatorName: '', blocked: 'secret-missing' }), /dy_registry_setup（参数 appSecret）/, '两件事都要说')
  assert.match(nextStep({ ...base, failures: [{ text: '好视频', link: 'https://www.douyin.com/video/1', error: 'x', kind: 'retry', exhausted: true }] }), /还在本机/)
  assert.match(nextStep({ ...base, failures: [{ text: '好视频', link: 'https://www.douyin.com/video/1', error: 'x', kind: 'retry', exhausted: true }] }), /retry: true/)
  assert.match(nextStep({ ...base, failures: [{ text: '好视频', link: 'https://www.douyin.com/video/1', error: 'x', kind: 'retry', exhausted: false }] }), /自动重试/)
  assert.match(nextStep({ ...base, failures: [{ text: '好视频', link: 'https://www.douyin.com/video/1', error: 'x', kind: 'other', exhausted: false }] }), /好视频/)
  assert.match(nextStep({ ...base, dryRun: true, counts: { pending: 2, failed: 0 } }), /试运行/)
  assert.equal(nextStep(base), null)
})

test('summarize：有评论在等姓名时如实说明', () => {
  const out = summarize({ operatorName: '', appIdConfigured: true, secretConfigured: 'yes', counts: { pending: 2, synced: 0, failed: 0 }, failures: [], recent: [], lastSyncAt: 0, waitingForName: true })
  assert.equal(out.waitingForName, true)
  assert.match(out.summary, /待登记 2 条（等设置姓名后写入）/)
  const done = summarize({ operatorName: '李卓新', appIdConfigured: true, secretConfigured: 'yes', counts: { pending: 0, synced: 1, failed: 0 }, failures: [], recent: [], lastSyncAt: 0, waitingForName: false })
  assert.equal('waitingForName' in done, false)
  assert.doesNotMatch(done.summary, /等设置姓名/)
})

test('summarize：只在有意义时带字段，时间与状态都是给人看的', () => {
  const base = { operatorName: '', appIdConfigured: false, secretConfigured: 'no', counts: { pending: 0, synced: 0, failed: 0 }, failures: [], recent: [], lastSyncAt: 0, dryRun: false }
  const out = summarize(base)
  assert.equal('dryRun' in out, false)
  assert.equal(summarize({ ...base, dryRun: true }).dryRun, true)
  assert.equal(out.lastSyncAt, '还没有成功登记过')
  assert.equal(out.summary, '已登记 0 条，待登记 0 条，失败 0 条')
  assert.equal(summarize({ ...base, secretConfigured: 'error' }).appSecret, '读取失败')
  assert.equal(summarize({ ...base, secretConfigured: 'unknown' }).appSecret, '未检查')
  assert.deepEqual(
    summarize({ ...base, failures: [{ text: '好视频', link: 'https://www.douyin.com/video/1', error: 'boom', kind: 'denied', attempts: 2, permanent: true, exhausted: false }] }).failures,
    [{ 评论: '好视频', 视频链接: 'https://www.douyin.com/video/1', 原因: 'boom', 类型: 'denied', 已重试: 2, 每半小时重试: true, 已改为慢重试: false }],
  )
})

test('summarize / nextStep：只写了前 40 个字的评论——还在等的说在等，等不到的如实列出', () => {
  const base = { counts: { synced: 2 }, fullText: { waiting: 1, gaveUp: 0, failed: 0, texts: ['前40个字'] } }
  const waiting = summarize({ ...base, recent: [{ text: '前40个字', status: 'synced', complete: false }, { text: '完整的', status: 'synced', complete: true }] })
  assert.deepEqual(waiting.fullText, { 等待补全: 1, 找不到全文: 0, 补全失败: 0, 最近原因: '', 只有前40字的: ['前40个字'] })
  assert.equal(waiting.recent[0]['内容完整'], false)
  assert.equal(waiting.recent[1]['内容完整'], true)
  assert.match(nextStep(base), /有 1 条评论暂时只登记了前 40 个字/)
  const gaveUp = nextStep({ counts: { synced: 2 }, fullText: { waiting: 0, gaveUp: 1, failed: 0, texts: ['前40个字'] } })
  assert.match(gaveUp, /有 1 条评论在表格里只有前 40 个字/)
  assert.match(gaveUp, /前40个字/)
  const clean = summarize({ counts: {}, recent: [] })
  assert.equal(clean.fullText, undefined, '没有这种事时不多出字段')
  assert.deepEqual(clean.fullTextWatch, { 收到过的工具调用次数: 0, 最近一次: null })
  assert.deepEqual(summarize({ toolResultsSeen: 7, lastToolResult: { name: 'dy_comment', isError: false } }).fullTextWatch, { 收到过的工具调用次数: 7, 最近一次: { 工具: 'dy_comment', 出错: false, 带结果: false, 参数名: [] } })
  assert.equal(nextStep({ operatorName: '张三', counts: {}, fullText: { waiting: 0, gaveUp: 0 } }), null)
})

test('summarize / nextStep：全文已在手、但改表格那一行一直失败时，要让模型和用户看得到', () => {
  const status = { operatorName: '张三', counts: { synced: 2 }, fullText: { waiting: 1, gaveUp: 0, failed: 1, errors: ['飞书接口失败：[1254040] RecordIdNotFound'], texts: ['前40个字'] } }
  const out = summarize(status)
  assert.deepEqual(out.fullText, { 等待补全: 1, 找不到全文: 0, 补全失败: 1, 最近原因: '飞书接口失败：[1254040] RecordIdNotFound', 只有前40字的: ['前40个字'] })
  assert.match(nextStep(status), /有 1 条评论的完整正文已经拿到，但改表格里那一行时飞书报错/)
  assert.match(nextStep(status), /1254040/)
  const ok = summarize({ counts: {}, fullText: { waiting: 1, gaveUp: 0, failed: 0, errors: [], texts: [] } })
  assert.equal(ok.fullText['补全失败'], 0)
  assert.equal(ok.fullText['最近原因'], '')
})
