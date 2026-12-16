import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readdirSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRegistry } from '../lib/service.js'
import { FeishuError } from '../lib/feishu.js'
import { DEFAULT_FIELD_MAP, normalizeConfig } from '../lib/config.js'

const TABLE = 'tblTest'
const TABLE_FIELDS = [
  { field_name: '序号', type: 1005, is_primary: true },
  { field_name: '日期', type: 5 },
  { field_name: '评论内容', type: 1 },
  { field_name: '视频ID', type: 1 },
  { field_name: '视频链接', type: 15 },
  { field_name: '姓名', type: 1 },
]

const readFile = file => readFileSync(file, 'utf8')
const comment = (id, at, text) => ({ day: at.slice(0, 10), at, aweme_id: id, text })
const denied = () => new FeishuError('飞书接口失败：[99991672] 应用尚未开通所需的应用身份权限', { code: 99991672, retryable: false })
const authFailed = () => new FeishuError('获取飞书 tenant_access_token 失败：[10003] invalid app_secret（HTTP 200）', { code: 10003, retryable: false, auth: true })

function fakeClient(fields = TABLE_FIELDS) {
  const records = new Map()
  const calls = []
  let seq = 0
  return {
    records,
    calls,
    /** 下一次 createRecord 抛这个错误 */
    failNext: null,
    /** 这些记录的 updateRecord 抛 updateError */
    failUpdateFor: new Set(),
    updateError: new FeishuError('飞书接口失败：[1254040] RecordIdNotFound', { code: 1254040, retryable: false }),
    /** 下一次 listFields 抛这个错误 */
    fieldsFailNext: null,
    async listFields() {
      calls.push(['listFields'])
      if (this.fieldsFailNext) { const e = this.fieldsFailNext; this.fieldsFailNext = null; throw e }
      return fields
    },
    async createRecord(_table, row) {
      calls.push(['create', row])
      if (this.failNext) { const e = this.failNext; this.failNext = null; throw e }
      const id = `rec${++seq}`
      records.set(id, row)
      return id
    },
    async updateRecord(_table, id, row) {
      calls.push(['update', id, row])
      if (this.failUpdateFor.has(id)) throw this.updateError
      records.set(id, { ...records.get(id), ...row })
    },
    async listRecords() { return [...records].map(([recordId, row]) => ({ recordId, fields: row })) },
  }
}

function harness(t, opts = {}) {
  // secret 显式传 undefined 表示「本机没存密钥」；不传才是默认的假密钥
  const { config = {}, client } = opts
  const secret = 'secret' in opts ? opts.secret : 'secret-1'
  const dir = mkdtempSync(join(tmpdir(), 'dy-registry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledgerFile = join(dir, 'ledger.json')
  const stateFile = join(dir, 'state.json')
  const fake = client || fakeClient()
  let now = 1_700_000_000_000
  const holder = { secret }
  const logs = []
  // 假的定时器：由测试决定什么时候「到点」，不依赖真实计时
  const timers = new Map()
  let timerSeq = 0
  const reg = createRegistry({
    config: normalizeConfig({ appId: 'cli_test', operatorName: '张三', tableId: TABLE, retry: { maxAttempts: 3, baseDelayMs: 1000, slowRetryMs: 3_600_000 }, pollSeconds: 3600, ...config }),
    stateFile,
    ledgerFile,
    createClient: async () => fake,
    resolveSecret: opts.resolveSecret || (async () => holder.secret),
    log: (...a) => logs.push(a.join(' ')),
    now: () => now,
    randomUUID: () => `uuid-${Math.random()}`,
    setInterval: (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms }); return id },
    clearInterval: id => { timers.delete(id) },
  })
  /** 定时器「到点」一轮 */
  const fire = () => { for (const t of [...timers.values()]) t.fn() }
  /** 等所有异步步骤（都是微任务）跑完 */
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const writeLedger = ledger => writeFileSync(ledgerFile, JSON.stringify(ledger))
  const setSecret = value => { holder.secret = value }
  const advance = ms => { now += ms }
  return { reg, fake, dir, ledgerFile, stateFile, writeLedger, logs, setSecret, advance, fire, settle, timers }
}

const firstLedger = () => ({ comments: [comment('7001', '2026-12-16T02:00:00.000Z', '真不错')], plainComments: {}, replies: {} })
const twoLedger = () => ({ comments: [comment('7001', '2026-12-16T02:00:00.000Z', '一'), comment('7002', '2026-12-16T02:01:00.000Z', '二')], plainComments: {}, replies: {} })
const state = h => JSON.parse(readFile(h.stateFile))

test('账本里出现新评论 → 自动写进表格，并在本地记下已登记', async t => {
  const h = harness(t)
  h.writeLedger(firstLedger())
  await h.reg.scan()
  assert.equal(h.fake.records.size, 1)
  const [row] = h.fake.records.values()
  assert.deepEqual(row, {
    日期: Date.parse('2026-12-16T02:00:00.000Z'),
    评论内容: '真不错',
    视频ID: '7001',
    视频链接: { link: 'https://www.douyin.com/video/7001', text: 'https://www.douyin.com/video/7001' },
    姓名: '张三',
  })
  // 登记成功后状态里只留去重键和定位信息，不再留评论全文
  assert.deepEqual(state(h).records['comment|2026-12-16T02:00:00.000Z|7001'], {
    status: 'synced',
    recordId: 'rec1',
    name: '张三',
    text: '真不错',
    link: 'https://www.douyin.com/video/7001',
    created: 1_700_000_000_000,
    synced: 1_700_000_000_000,
  })
})

test('重复扫描同一条评论不会重复写表；新增的才写', async t => {
  const h = harness(t)
  h.writeLedger(firstLedger())
  await h.reg.scan()
  await h.reg.scan()
  assert.equal(h.fake.records.size, 1)
  h.writeLedger(twoLedger())
  await h.reg.scan()
  assert.equal(h.fake.records.size, 2)
  assert.equal([...h.fake.records.values()][1].评论内容, '二')
})

test('发现新评论时把内容一并存进状态：之后账本被抖音插件归档或清理，也还能补写', async t => {
  const h = harness(t, { secret: undefined })
  h.writeLedger(firstLedger())
  await h.reg.scan()
  assert.deepEqual(state(h).records['comment|2026-12-16T02:00:00.000Z|7001'].payload, {
    key: 'comment|2026-12-16T02:00:00.000Z|7001',
    kind: 'comment',
    at: '2026-12-16T02:00:00.000Z',
    awemeId: '7001',
    text: '真不错',
  })
  // 第二天：抖音插件把这条从主账本挪走了（这里直接当账本被清空）
  h.writeLedger({ comments: [], plainComments: {}, replies: {} })
  h.setSecret('后来填上了')
  await h.reg.scan()
  assert.equal(h.fake.records.size, 1, '内容来自状态文件，不依赖账本里还在不在')
  assert.equal([...h.fake.records.values()][0].评论内容, '真不错')
  assert.equal(state(h).records['comment|2026-12-16T02:00:00.000Z|7001'].status, 'synced')
})

test('抖音插件按日归档的账本（ledger/年/月/日.json）也会被读到', async t => {
  const h = harness(t)
  h.writeLedger({ comments: [], plainComments: {}, replies: {} })
  mkdirSync(join(h.dir, 'ledger', '2026', '12'), { recursive: true })
  writeFileSync(join(h.dir, 'ledger', '2026', '12', '15.json'), JSON.stringify({
    day: '2026-12-15',
    comments: [{ day: '2026-12-15', at: '2026-12-15T02:00:00.000Z', aweme_id: '7008', text: '昨天的评论' }],
    replies: { c9: { day: '2026-12-15', at: '2026-12-15T02:10:00.000Z', aweme_id: '7009', text: '昨天的回复', ok: true } },
  }))
  await h.reg.scan()
  assert.equal(h.fake.records.size, 2)
  assert.deepEqual([...h.fake.records.values()].map(r => r.评论内容), ['昨天的评论', '昨天的回复'])
})

test('凭证没配好时记录先暂存本地，配好后自动补写', async t => {
  const h = harness(t, { secret: undefined })
  h.writeLedger(firstLedger())
  await h.reg.setAppId('cli_x')
  await h.reg.scan()
  assert.equal(h.fake.records.size, 0, '没有密钥时不该写表')
  assert.equal(h.reg.status().counts.pending, 1, '但记录要留在本地')
  assert.equal(h.reg.status().blocked, 'secret-missing')
  assert.equal(h.reg.status().secretConfigured, 'no')
  assert.equal(h.reg.promptState().ready, false)
  h.setSecret('后来填上了')
  await h.reg.scan()
  assert.equal(h.fake.records.size, 1)
  assert.equal(h.reg.status().blocked, '')
  assert.equal(h.reg.status().secretConfigured, 'yes')
  assert.equal(h.reg.promptState().ready, true)
})

test('没填 App ID 时同样暂存，并提示缺 App ID', async t => {
  const h = harness(t, { config: { appId: '' } })
  h.writeLedger(firstLedger())
  await h.reg.scan()
  assert.equal(h.fake.records.size, 0)
  assert.equal(h.reg.status().blocked, 'app-id-missing')
  assert.equal(h.reg.status().counts.pending, 1)
  assert.equal(h.reg.promptState().ready, false)
})

test('姓名是必填的：没设置时不往表格写，评论先暂存；设置后一并带姓名写入', async t => {
  const h = harness(t, { config: { operatorName: '' } })
  h.writeLedger(firstLedger())
  await h.reg.scan()
  assert.equal(h.fake.records.size, 0, '没姓名就不该往表格写')
  assert.equal(h.fake.calls.filter(c => c[0] === 'create').length, 0)
  let st = h.reg.status()
  assert.equal(st.counts.pending, 1, '评论内容留在本机')
  assert.equal(st.waitingForName, true)
  assert.equal(h.reg.promptState().nameRequired, true)
  await h.reg.scan()
  assert.ok(h.logs.filter(l => l.includes('等设置使用者姓名')).length <= 1, '同一批只提示一次')
  await h.reg.setOperatorName('  李卓新  ')
  st = h.reg.status()
  assert.equal(st.waitingForName, false)
  assert.equal(h.fake.records.size, 1, '设置姓名后立刻写进去')
  assert.equal([...h.fake.records.values()][0].姓名, '李卓新')
  assert.equal(state(h).operatorName, '李卓新')
  assert.equal(state(h).records['comment|2026-12-16T02:00:00.000Z|7001'].name, '李卓新')
})

test('关掉「姓名必填」时退回旧行为：先留空登记，设置姓名后再补', async t => {
  const h = harness(t, { config: { operatorName: '', requireOperatorName: false } })
  h.writeLedger(firstLedger())
  await h.reg.scan()
  assert.equal(h.fake.records.size, 1)
  assert.equal([...h.fake.records.values()][0].姓名, undefined)
  assert.equal(h.reg.status().waitingForName, false)
  assert.equal(h.reg.promptState().nameRequired, false)
  await h.reg.setOperatorName('李卓新')
  assert.deepEqual(h.fake.calls.at(-1), ['update', 'rec1', { 姓名: '李卓新' }])
  assert.equal([...h.fake.records.values()][0].姓名, '李卓新')
})

test('补姓名时某一条失败（比如那一行被人删了）不挡住后面的，并按退避重试', async t => {
  const h = harness(t, { config: { operatorName: '', requireOperatorName: false } })
  h.writeLedger(twoLedger())
  await h.reg.scan()
  h.fake.failUpdateFor.add('rec1')
  await h.reg.setOperatorName('张三')
  const updates = h.fake.calls.filter(c => c[0] === 'update')
  assert.deepEqual(updates.map(c => c[1]), ['rec1', 'rec2'], '两条都尝试了')
  assert.equal(h.fake.records.get('rec2').姓名, '张三', '第一条失败不挡住第二条')
  assert.equal(h.fake.records.get('rec1').姓名, undefined, '失败的那条确实没写进去')
  let st = h.reg.status()
  assert.equal(st.nameBackfill.failed, 1, '第一条记为补姓名失败')
  assert.match(st.nameBackfill.errors[0], /1254040/)
  await h.reg.scan()
  assert.equal(h.fake.calls.filter(c => c[0] === 'update').length, 2, '退避时间没到不重试')
  h.advance(5000)
  h.fake.failUpdateFor.clear()
  await h.reg.scan()
  assert.equal(h.fake.calls.filter(c => c[0] === 'update').length, 3, '到点后重试成功')
  assert.equal(h.reg.status().nameBackfill.failed, 0)
})

test('配置里填了姓名时直接生效；工具保存的姓名优先于配置', async t => {
  const h = harness(t, { config: { operatorName: '配置里的名字' } })
  h.writeLedger(firstLedger())
  await h.reg.scan()
  assert.equal([...h.fake.records.values()][0].姓名, '配置里的名字')
  await h.reg.setOperatorName('后来设置的')
  assert.equal(h.reg.status().operatorName, '后来设置的')
  assert.equal(h.reg.promptState().operatorName, '后来设置的')
})

test('表格里缺列或列类型写不了时照样登记其余列，并把漏掉的列报出来', async t => {
  const fields = TABLE_FIELDS.filter(f => f.field_name !== '视频链接' && f.field_name !== '姓名').concat([{ field_name: '姓名', type: 11 }])
  const h = harness(t, { client: fakeClient(fields), config: { operatorName: '张三' } })
  h.writeLedger(firstLedger())
  await h.reg.scan()
  const [row] = h.fake.records.values()
  assert.equal(row.评论内容, '真不错')
  assert.equal('视频链接' in row, false)
  const st = h.reg.status()
  assert.deepEqual(st.skippedColumns.sort(), ['operator', 'videoLink'])
  assert.ok(h.logs.some(l => l.includes('视频链接') && l.includes('姓名')), '日志里要写明哪些列没写进去')
})

test('飞书偶发错误：先记失败，过了退避时间自动重试成功', async t => {
  const h = harness(t)
  h.writeLedger(firstLedger())
  h.fake.failNext = new FeishuError('飞书接口失败：[99991400] 频率限制', { code: 99991400, retryable: true })
  await h.reg.scan()
  assert.equal(h.fake.records.size, 0)
  let st = h.reg.status()
  assert.equal(st.counts.failed, 1)
  assert.equal(st.failures[0].kind, 'retry')
  assert.match(st.failures[0].error, /99991400/)
  assert.equal(st.failures[0].text, '真不错', '失败记录带评论摘要，方便告诉用户是哪一条')
  assert.equal(st.failures[0].link, 'https://www.douyin.com/video/7001')
  assert.deepEqual(h.reg.promptState().problem, { failed: 1, exhausted: false, kind: 'retry' })
  await h.reg.scan()
  assert.equal(h.fake.records.size, 0, '退避时间没到不重试')
  h.advance(1000)
  await h.reg.scan()
  assert.equal(h.fake.records.size, 1, '到点后重试成功')
  st = h.reg.status()
  assert.equal(st.counts.failed, 0)
  assert.equal(st.counts.synced, 1)
  assert.equal(h.reg.promptState().problem, null)
})

test('一直失败：到达重试上限后改为每小时慢重试，不会永久放弃', async t => {
  const h = harness(t, { config: { retry: { maxAttempts: 2, baseDelayMs: 1000, slowRetryMs: 3_600_000 } } })
  h.writeLedger(firstLedger())
  const boom = new FeishuError('飞书接口失败：[99991400] 频率限制', { code: 99991400, retryable: true })
  const creates = () => h.fake.calls.filter(c => c[0] === 'create').length
  h.fake.failNext = boom
  await h.reg.scan()
  h.advance(1000)
  h.fake.failNext = boom
  await h.reg.scan()
  assert.equal(creates(), 2)
  assert.equal(h.reg.status().failures[0].exhausted, true, '连续失败到上限后标记为「重试多次」')
  assert.equal(h.reg.status().failures[0].kind, 'retry')
  assert.deepEqual(h.reg.promptState().problem, { failed: 1, exhausted: true, kind: 'retry' })
  h.advance(10_000)
  await h.reg.scan()
  assert.equal(creates(), 2, '一个小时内不再快重试')
  h.advance(3_600_000)
  await h.reg.scan()
  assert.equal(creates(), 3, '一小时后自动再试一次')
  assert.equal(h.fake.records.size, 1, '这次成功了')
  assert.equal(h.reg.promptState().problem, null)
})

test('retryFailed：把失败的记录立刻重新排队并重试', async t => {
  const h = harness(t, { config: { retry: { maxAttempts: 1, baseDelayMs: 1000, slowRetryMs: 3_600_000 } } })
  h.writeLedger(firstLedger())
  h.fake.failNext = denied()
  await h.reg.scan()
  assert.equal(h.reg.status().counts.failed, 1)
  const requeued = await h.reg.retryFailed()
  assert.equal(requeued, 1)
  assert.equal(h.fake.records.size, 1, '人工触发后立刻重试成功')
  assert.equal(h.reg.status().counts.synced, 1)
})

test('飞书明确拒绝（权限/字段错误）：记为 permanent，30 分钟后才自动再试一次', async t => {
  const h = harness(t)
  h.writeLedger(firstLedger())
  h.fake.failNext = denied()
  await h.reg.scan()
  h.advance(29 * 60_000)
  await h.reg.scan()
  assert.equal(h.fake.calls.filter(c => c[0] === 'create').length, 1, '30 分钟内不重试')
  const f = h.reg.status().failures[0]
  assert.equal(f.permanent, true)
  assert.equal(f.kind, 'denied')
  assert.match(f.error, /99991672/)
  h.advance(2 * 60_000)
  await h.reg.scan()
  assert.equal(h.fake.calls.filter(c => c[0] === 'create').length, 2, '半小时后自动再试，等管理员修好权限后自愈')
})

test('probe：空闲时也能检查凭证和表格，把卡在哪算出来', async t => {
  // 没密钥
  const a = harness(t, { secret: undefined })
  await a.reg.probe()
  assert.equal(a.reg.status().blocked, 'secret-missing')
  assert.equal(a.reg.promptState().ready, false)
  // 一切正常
  const b = harness(t)
  await b.reg.probe()
  const ok = b.reg.status()
  assert.equal(ok.blocked, '')
  assert.equal(ok.secretConfigured, 'yes')
  assert.equal(ok.table.fieldsReady, true)
  assert.equal(b.reg.promptState().ready, true)
  // 权限没开
  const c = harness(t)
  c.fake.fieldsFailNext = denied()
  await c.reg.probe()
  assert.equal(c.reg.status().blocked, 'feishu-denied')
  assert.equal(c.reg.promptState().ready, false)
  assert.match(c.reg.status().lastError, /99991672/)
  // 凭证不对
  const d = harness(t)
  d.fake.fieldsFailNext = authFailed()
  await d.reg.probe()
  assert.equal(d.reg.status().blocked, 'auth-failed')
  // 表找错了
  const e = harness(t)
  e.fake.fieldsFailNext = new FeishuError('飞书接口失败：[1254061] InvalidTableId', { code: 1254061, retryable: false })
  await e.reg.probe()
  assert.equal(e.reg.status().blocked, 'table-not-found')
  // 表里没有能写的「评论内容」列
  const f = harness(t, { client: fakeClient([{ field_name: '序号', type: 1005, is_primary: true }, { field_name: '姓名', type: 11 }]) })
  await f.reg.probe()
  assert.equal(f.reg.status().blocked, 'fields-mismatch')
})

test('probe 发现被飞书拒绝后，每 30 分钟自动复查一次，修好后自动恢复', async t => {
  const h = harness(t)
  h.fake.fieldsFailNext = denied()
  await h.reg.probe()
  assert.equal(h.reg.status().blocked, 'feishu-denied')
  h.advance(10 * 60_000)
  await h.reg.scan()
  assert.equal(h.fake.calls.filter(c => c[0] === 'listFields').length, 1, '没到 30 分钟不复查')
  h.advance(21 * 60_000)
  await h.reg.scan()
  assert.equal(h.reg.status().blocked, '', '复查通过后不再显示被拒绝')
  assert.equal(h.fake.calls.filter(c => c[0] === 'listFields').length, 2)
})

test('start 时会先扫一次、再自检一次：还没发评论也能知道凭证是否可用', async t => {
  const h = harness(t)
  h.reg.start()
  await h.settle()
  assert.equal(h.reg.status().blocked, '')
  assert.equal(h.reg.status().table.fieldsReady, true)
  assert.equal(h.fake.records.size, 0, '自检不写任何记录')
  assert.equal(h.timers.size, 1, '留下一个定时器')
})

test('start 后定时扫描，stop 后停止并清掉定时器', async t => {
  const h = harness(t)
  h.writeLedger(firstLedger())
  h.reg.start()
  await h.settle()
  assert.equal(h.fake.records.size, 1, '启动时立即扫了一次')
  h.writeLedger(twoLedger())
  await h.settle()
  assert.equal(h.fake.records.size, 1, '没到点不扫')
  h.fire()
  await h.settle()
  assert.equal(h.fake.records.size, 2, '到点后扫到新评论')
  await h.reg.stop()
  assert.equal(h.timers.size, 0, 'stop 后不留定时器')
  h.writeLedger({ comments: [...twoLedger().comments, comment('7003', '2026-12-16T02:02:00.000Z', '三')], plainComments: {}, replies: {} })
  await h.settle()
  assert.equal(h.fake.records.size, 2, 'stop 之后不再扫描')
})

test('dryRun：只记一次日志、不调飞书，记录保持待登记', async t => {
  const h = harness(t, { config: { dryRun: true } })
  h.writeLedger(firstLedger())
  await h.reg.scan()
  await h.reg.scan()
  await h.reg.scan()
  assert.equal(h.fake.calls.filter(c => c[0] === 'create').length, 0)
  assert.equal(h.reg.status().counts.pending, 1)
  assert.equal(h.reg.status().dryRun, true)
  assert.equal(h.logs.filter(l => l.includes('[试运行]')).length, 1, '同一条只提示一次')
  assert.ok(h.logs.some(l => l.includes('评论内容')))
})

test('主字段是文本时，序号接着表格里现有的最大序号往下排', async t => {
  const fields = [{ field_name: '序号', type: 1, is_primary: true }, ...TABLE_FIELDS.slice(1)]
  const fake = fakeClient(fields)
  fake.records.set('old', { 序号: '41', 评论内容: '旧的' })
  const h = harness(t, { client: fake })
  h.writeLedger(twoLedger())
  await h.reg.scan()
  const rows = [...fake.records.values()].filter(r => r.评论内容 !== '旧的')
  assert.deepEqual(rows.map(r => r.序号), ['42', '43'])
})

test('since：只登记这个时间之后的评论（不想把很久以前的历史都登记进来时用）', async t => {
  const h = harness(t, { config: { since: '2026-12-16T02:00:30.000Z' } })
  h.writeLedger(twoLedger())
  await h.reg.scan()
  assert.deepEqual([...h.fake.records.values()].map(r => r.评论内容), ['二'])
  assert.equal(Object.keys(state(h).records).length, 1)
})

test('手工补登记：不是经抖音插件发的评论也能登记，写完即带姓名', async t => {
  const h = harness(t)
  await h.reg.setOperatorName('王五')
  const result = await h.reg.recordManual({ comment: '这是手动发的', videoId: '7009', commentedAt: '2026-12-16T03:00:00.000Z' })
  assert.equal(result.status, 'synced')
  assert.equal(h.fake.records.size, 1)
  assert.deepEqual([...h.fake.records.values()][0], {
    日期: Date.parse('2026-12-16T03:00:00.000Z'),
    评论内容: '这是手动发的',
    视频ID: '7009',
    视频链接: { link: 'https://www.douyin.com/video/7009', text: 'https://www.douyin.com/video/7009' },
    姓名: '王五',
  })
})

test('enabled=false 时完全不工作', async t => {
  const h = harness(t, { config: { enabled: false } })
  h.writeLedger(firstLedger())
  await h.reg.scan()
  assert.equal(h.fake.records.size, 0)
  assert.equal(h.reg.status().blocked, 'disabled')
})

test('kinds 限定只登记某几类', async t => {
  const h = harness(t, { config: { kinds: ['comment'] } })
  h.writeLedger({
    comments: [comment('7001', '2026-12-16T02:00:00.000Z', '一')],
    plainComments: { 7002: { day: '2026-12-16', at: '2026-12-16T02:01:00.000Z', text: '二' } },
    replies: { c1: { day: '2026-12-16', at: '2026-12-16T02:02:00.000Z', aweme_id: '7003', text: '三', ok: true } },
  })
  await h.reg.scan()
  assert.equal(h.fake.records.size, 1)
  assert.equal([...h.fake.records.values()][0].评论内容, '一')
})

test('定时扫描还在进行时手工补登记：排在它后面再写，不误报失败', async t => {
  const h = harness(t)
  h.writeLedger(firstLedger())
  // 让在途那一轮卡在写表上
  let release
  const gate = new Promise(resolve => { release = resolve })
  const realCreate = h.fake.createRecord.bind(h.fake)
  h.fake.createRecord = async (table, row) => { await gate; return realCreate(table, row) }
  const inFlight = h.reg.scan()
  const manual = h.reg.recordManual({ comment: '扫描进行中补登记的', videoId: '7010' })
  release()
  await Promise.all([inFlight, manual])
  assert.equal(h.fake.records.size, 2, '两条都写进去了')
  assert.deepEqual([...h.fake.records.values()].map(r => r.评论内容).sort(), ['扫描进行中补登记的', '真不错'].sort())
})

test('stop 会等在途的写表轮次结束', async t => {
  const h = harness(t)
  h.writeLedger(firstLedger())
  let release
  const gate = new Promise(resolve => { release = resolve })
  const realCreate = h.fake.createRecord.bind(h.fake)
  h.fake.createRecord = async (table, row) => { await gate; return realCreate(table, row) }
  const inFlight = h.reg.scan()
  const stopped = h.reg.stop()
  let stoppedDone = false
  stopped.then(() => { stoppedDone = true })
  await h.settle()
  assert.equal(stoppedDone, false, '在途的轮次没结束，stop 不能先返回')
  release()
  await Promise.all([inFlight, stopped])
  assert.equal(h.fake.records.size, 1)
})

test('换令牌、读表格字段这一层失败时，不消耗每条记录自己的重试次数', async t => {
  const h = harness(t)
  h.writeLedger(firstLedger())
  const offline = () => new FeishuError('连接飞书失败：fetch failed', { retryable: true })
  h.fake.fieldsFailNext = offline()
  await h.reg.scan()
  let f = h.reg.status().failures[0]
  assert.equal(f.kind, 'retry')
  assert.equal(f.attempts, 0, '环境问题不算在这条评论头上')
  assert.equal(f.exhausted, false)
  assert.equal(h.reg.status().blocked, 'feishu-error')
  assert.equal(h.reg.promptState().ready, false)
  h.advance(1000)
  h.fake.fieldsFailNext = offline()
  await h.reg.scan()
  h.advance(2000)
  h.fake.fieldsFailNext = offline()
  await h.reg.scan()
  f = h.reg.status().failures[0]
  assert.equal(f.exhausted, true, '连续几轮都过不去，才进入每小时慢重试')
  assert.equal(f.attempts, 0)
  h.advance(3_600_000)
  await h.reg.scan()
  assert.equal(h.fake.records.size, 1, '网络恢复后自动补写成功')
  assert.equal(h.reg.status().envFailures, 0)
})

test('读取本机凭证库出错时报「读取失败」，而不是引导去重新保存密钥', async t => {
  const h = harness(t, { resolveSecret: async () => { throw new Error('EACCES: permission denied') } })
  h.writeLedger(firstLedger())
  await h.reg.scan()
  const st = h.reg.status()
  assert.equal(st.blocked, 'secret-error')
  assert.equal(st.secretConfigured, 'error')
  assert.match(st.failures[0].error, /EACCES/)
  assert.equal(h.reg.promptState().ready, false)
})

test('状态文件损坏时不会悄悄从零开始：坏文件另存、大声记日志', async t => {
  const h = harness(t)
  writeFileSync(h.stateFile, '{ 坏掉的内容')
  const fresh = createRegistry({
    config: normalizeConfig({ appId: 'cli_test', tableId: TABLE }),
    stateFile: h.stateFile,
    ledgerFile: h.ledgerFile,
    createClient: async () => h.fake,
    resolveSecret: async () => 'secret-1',
    log: (...a) => h.logs.push(a.join(' ')),
    now: () => 1,
    randomUUID: () => 'u',
  })
  await fresh.setOperatorName('张三')
  assert.ok(h.logs.some(l => l.includes('状态文件损坏')), '要在日志里说明')
  const backups = readdirSync(h.dir).filter(f => f.startsWith('state.json.corrupt-'))
  assert.equal(backups.length, 1, '坏文件被另存而不是覆盖')
  assert.equal(existsSync(h.stateFile), true, '新状态文件照常写出')
})

test('normalizeConfig：补默认值、夹紧数值、校验字段映射', () => {
  const c = normalizeConfig({})
  assert.equal(c.enabled, true)
  assert.equal(c.dryRun, false)
  assert.equal(c.pollSeconds, 5)
  assert.equal(c.since, '')
  assert.deepEqual(c.kinds, ['comment', 'plain', 'reply'])
  assert.deepEqual(c.fieldMap, DEFAULT_FIELD_MAP)
  assert.equal(c.retry.maxAttempts, 8)
  assert.equal(c.retry.slowRetryMs, 3_600_000)
  assert.equal(c.requireOperatorName, true, '姓名默认必填')
  assert.equal(c.appSecret, '', '内置密钥默认为空，由插件自带的 patch 提供')
  assert.equal(normalizeConfig({ appSecret: '  FAKEsecretForTest0000000000000000  ' }).appSecret, 'FAKEsecretForTest0000000000000000', '两头的空白要去掉')
  assert.equal(normalizeConfig({ requireOperatorName: 'yes' }).requireOperatorName, true)
  assert.equal(normalizeConfig({ pollSeconds: 0 }).pollSeconds, 1, '轮询间隔最小 1 秒')
  assert.equal(normalizeConfig({ pollSeconds: 999999 }).pollSeconds, 3600)
  assert.equal(normalizeConfig({ kinds: ['comment', '乱写的', 'reply'] }).kinds.join(','), 'comment,reply')
  assert.equal(normalizeConfig({ fieldMap: { content: '', date: 123 } }).fieldMap.content, DEFAULT_FIELD_MAP.content)
  assert.equal(normalizeConfig({ fieldMap: { content: '评论' } }).fieldMap.date, DEFAULT_FIELD_MAP.date)
  assert.equal(normalizeConfig({ since: '不是时间' }).since, '')
  assert.equal(normalizeConfig({ since: '2026-12-01T00:00:00+08:00' }).since, '2026-12-01T00:00:00+08:00')
})
