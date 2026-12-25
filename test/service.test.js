import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readdirSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRegistry } from '../lib/service.js'
import { createStateStore } from '../lib/state.js'
import { localDay } from '../lib/fulltext.js'
import { nextStep } from '../lib/tools.js'
import { promptText } from '../lib/prompt.js'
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
  const reportDir = join(dir, 'out') // 抖音插件日报所在目录（家目录下的 out/）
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
    reportDir,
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
  return { reg, fake, dir, ledgerFile, stateFile, reportDir, writeLedger, logs, setSecret, advance, fire, settle, timers }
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
    at: '2026-12-16T02:00:00.000Z',
    // 发评论那一刻的记录还没到：先等 token 用量，等不到就不等了
    needUsage: true,
    needUsageSince: 1_700_000_000_000,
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
  assert.equal(c.fullTextRetryMs, 86_400_000, '找全文默认等一天')
  assert.equal(normalizeConfig({ fullTextRetryMs: 5 }).fullTextRetryMs, 5)
  assert.equal(normalizeConfig({ fullTextRetryMs: 999_999_999_999 }).fullTextRetryMs, 7 * 86_400_000, '最多等七天')
  assert.equal(normalizeConfig({ pollSeconds: 999999 }).pollSeconds, 3600)
  assert.equal(normalizeConfig({ kinds: ['comment', '乱写的', 'reply'] }).kinds.join(','), 'comment,reply')
  assert.equal(normalizeConfig({ fieldMap: { content: '', date: 123 } }).fieldMap.content, DEFAULT_FIELD_MAP.content)
  assert.equal(normalizeConfig({ fieldMap: { content: '评论' } }).fieldMap.date, DEFAULT_FIELD_MAP.date)
  assert.equal(normalizeConfig({ since: '不是时间' }).since, '')
  assert.equal(normalizeConfig({ since: '2026-12-01T00:00:00+08:00' }).since, '2026-12-01T00:00:00+08:00')
})

// ───────────── 评论全文：抖音插件的账本对纯文本评论只留前 40 个字 ─────────────
// 夹具取自真实数据：抖音插件记账时留下的前 40 个字，以及抖音上实际发出去的全文
const t40 = '这期T7M Pro把屏幕和千级物理分区讲得细，TCL的4+64内存用久也顺，海信'
const fullText = `${t40}系统广告多、开机慢。`
const plainLedger = (id, text, at = '2026-12-16T02:00:00.000Z') => ({ comments: [], plainComments: { [id]: { day: at.slice(0, 10), at, text } }, replies: {} })
/** 模型调用 dy_comment 发评论之后，宿主派发出来的那次工具调用（参数 + 结果） */
const dyCommentResult = (id, text, extra = {}) => [{ name: 'dy_comment', arguments: { aweme_id: id, text, ...extra } }, { value: { ok: true, text, ...extra }, isError: false }]
const onlyRow = h => [...h.fake.records.values()][0]
const promptTextOf = h => promptText(h.reg.promptState())

test('全文：账本里只有前 40 字时，用发评论那一刻记下的全文直接写进表格', async t => {
  const h = harness(t)
  h.writeLedger(plainLedger('7001', t40))
  assert.equal(h.reg.capture(...dyCommentResult('https://www.douyin.com/video/7001', fullText)), 1, '从工具结果里记下了全文')
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], fullText)
  assert.equal(h.reg.status().fullText.waiting, 0)
  assert.deepEqual(state(h).captures.map(c => c.text), [fullText], '全文记进了状态文件，重启后还能用')
})

test('全文：账本先到、全文后到——先按 40 字写表，找到全文后把那一行改成全文，不多写行', async t => {
  const h = harness(t)
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], t40, '没找到全文时先按账本里的内容写')
  assert.equal(h.reg.status().fullText.waiting, 1)
  assert.equal(h.reg.status().recent[0].complete, false)
  h.reg.capture(...dyCommentResult('7001', fullText))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], fullText, '找到全文后改的是原来那一行')
  assert.equal(h.fake.records.size, 1)
  assert.equal(h.reg.status().fullText.waiting, 0)
  assert.equal(h.reg.status().recent[0].complete, true)
  assert.ok(h.logs.some(l => l.includes('完整正文')), '日志里说明补全了')
})

test('全文：补全时飞书出错——这一行不算丢，退避后再试一次', async t => {
  const h = harness(t)
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  const [recordId] = h.fake.records.keys()
  h.fake.failUpdateFor.add(recordId)
  h.reg.capture(...dyCommentResult('7001', fullText))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], t40)
  assert.equal(h.reg.status().fullText.waiting, 1)
  assert.equal(h.reg.status().fullText.failed, 1)
  assert.match(h.reg.status().fullText.errors[0], /1254040/)
  h.fake.failUpdateFor.clear()
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], t40, '还没到重试时间，不马上再改')
  h.advance(1000)
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], fullText)
  assert.equal(h.reg.status().fullText.waiting, 0)
})

test('全文：回复别人的评论不会被「全文」替换——抖音上发出去的就是前 20 个字', async t => {
  const h = harness(t)
  const posted = '这期85寸E5S Pro测评讲得细，但R'
  h.writeLedger({ comments: [], plainComments: {}, replies: { c1: { day: '2026-12-16', at: '2026-12-16T02:00:00.000Z', aweme_id: '7001', text: posted, ok: true } } })
  h.reg.capture(...dyCommentResult('7001', `${posted}GB串色还没解决`, { reply_cid: 'c1' }))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], posted)
  assert.equal(h.reg.status().fullText.waiting, 0)
})

test('全文：自动跑一轮发出的评论，从抖音插件日报的「动手记录」里找到全文', async t => {
  const h = harness(t)
  mkdirSync(h.reportDir, { recursive: true })
  writeFileSync(join(h.reportDir, '2026-12-16.md'), `# 日报\n\n## 动手记录\n\n- 点赞 某标题：已点\n- 评论「${fullText}」：已发（已回读确认）\n`)
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], fullText)
  assert.equal(h.reg.status().fullText.waiting, 0)
})

test('全文：日报里有两条都以这 40 个字开头、结尾不同——有歧义就不补，保持账本内容', async t => {
  const h = harness(t)
  mkdirSync(h.reportDir, { recursive: true })
  writeFileSync(join(h.reportDir, '2026-12-16.md'), `## 动手记录\n\n- 评论「${fullText}」：已发（已回读确认）\n- 评论「${t40}另一个结尾」：已发（已回读确认）\n`)
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], t40)
  assert.equal(h.reg.status().fullText.waiting, 1)
})

test('全文：等了很久还是没有全文——不再找，并在状态里如实列出来', async t => {
  const h = harness(t, { config: { fullTextRetryMs: 60_000 } })
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  h.advance(61_000)
  await h.reg.scan()
  const st = h.reg.status()
  assert.equal(st.fullText.waiting, 0)
  assert.equal(st.fullText.gaveUp, 1)
  assert.deepEqual(st.fullText.texts, [t40])
  h.reg.capture(...dyCommentResult('7001', fullText))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], t40, '放弃之后不再改这一行')
})

test('全文：不满 40 个字的纯文本评论本来就是完整的，不会去找全文', async t => {
  const h = harness(t)
  h.writeLedger(plainLedger('7001', '这条不到四十个字，是完整的'))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], '这条不到四十个字，是完整的')
  assert.equal(h.reg.status().fullText.waiting, 0)
  assert.equal(h.reg.status().recent[0].complete, true)
})

test('capture：只记发成功的 dy_comment / dy_run，别的工具调用只计数；dy_run 从 actions 里取全文', async t => {
  const h = harness(t)
  assert.equal(h.reg.capture({ name: 'dy_like', arguments: {} }, { value: { ok: true, text: fullText }, isError: false }), 0)
  assert.equal(h.reg.capture({ name: 'dy_comment', arguments: { aweme_id: '7001' } }, { value: { ok: true, blocked: true, hint: '闸门关着', text: fullText }, isError: false }), 0)
  assert.equal(h.reg.capture({ name: 'dy_comment', arguments: { aweme_id: '7001' } }, { value: { ok: true, text: fullText }, isError: true }), 0)
  assert.equal(h.reg.status().toolResultsSeen, 3)
  assert.deepEqual(h.reg.status().lastToolResult, { name: 'dy_comment', isError: true, hasValue: true, argumentKeys: ['aweme_id'] })
  const n = h.reg.capture({ name: 'dy_run', arguments: {} }, { value: { ok: true, actions: [`评论「${fullText}」：已发（已回读确认）`] }, isError: false })
  assert.equal(n, 1)
  assert.deepEqual(state(h).captures.map(c => [c.awemeId, c.text]), [['', fullText]], '状态文件里只有这一条：前面三个不算数的都没存')
})

test('capture：状态文件写不进去也不让工具调用受影响，只在日志里报', t => {
  const h = harness(t)
  // 把状态文件所在的位置换成同名文件，让保存失败
  rmSync(h.dir, { recursive: true, force: true })
  writeFileSync(h.dir, '占位')
  assert.throws(() => state(h)) // 此时状态文件已经读不到，只是确认夹具生效
  assert.equal(h.reg.capture(...dyCommentResult('7001', fullText)), 0, '保存失败时返回 0，不抛')
  assert.ok(h.logs.some(l => l.includes('没能记进状态文件')), '日志里说明没能记下来（措辞里有「没能」，会被当成警告记）')
  rmSync(h.dir, { recursive: true, force: true })
})

test('nameGate：要求姓名且还没设置时「关闸」；设置了就开；不要求姓名时一直是开的', async t => {
  const h = harness(t, { config: { operatorName: '' } })
  assert.deepEqual(h.reg.nameGate(), { required: true, hasName: false })
  await h.reg.setOperatorName('张三')
  assert.deepEqual(h.reg.nameGate(), { required: true, hasName: true })
  const lax = harness(t, { config: { operatorName: '', requireOperatorName: false } })
  assert.deepEqual(lax.reg.nameGate(), { required: false, hasName: false })
})

test('状态文件里的全文记录：坏条目会被丢掉，好条目保留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-state-'))
  try {
    const file = join(dir, 'state.json')
    writeFileSync(file, JSON.stringify({ version: 1, records: {}, captures: [{ at: 1, awemeId: '7001', text: '好的' }, null, { text: 123 }, { at: 'x', text: '另一条好的' }] }))
    const { state: loaded } = createStateStore(file).loadResult()
    assert.deepEqual(loaded.captures, [{ at: 1, awemeId: '7001', day: '', text: '好的' }, { at: 0, awemeId: '', day: '', text: '另一条好的' }])
    assert.deepEqual(createStateStore(join(dir, 'none.json')).load().captures, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('全文：抖音插件截到第 40 个字符恰好是空格——读账本去空白后只剩 39 个，也要去找全文', async t => {
  const h = harness(t)
  const raw = `${t40.slice(0, 39)} ` // 账本里是 40 个字符，最后一个是空格
  const whole = `${raw.trim()}系统广告多、开机慢。`
  h.writeLedger(plainLedger('7001', raw))
  h.reg.capture(...dyCommentResult('7001', whole))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], whole)
  assert.equal(h.reg.status().fullText.waiting, 0)
})

test('全文：评论正好 40 个字、本来就完整——同视频有一字不差的记录就确认完整，不会等到「找不到全文」', async t => {
  const h = harness(t, { config: { fullTextRetryMs: 60_000 } })
  h.writeLedger(plainLedger('7001', t40))
  h.reg.capture(...dyCommentResult('7001', t40))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], t40)
  assert.equal(h.reg.status().fullText.waiting, 0)
  h.advance(61_000)
  await h.reg.scan()
  assert.equal(h.reg.status().fullText.gaveUp, 0)
  assert.equal(h.reg.status().recent[0].complete, true)
})

test('全文：回复别人的评论不进全文候选——同一视频的纯文本评论不会被没发出去的长文接错', async t => {
  const h = harness(t)
  const prefix = 'model'.repeat(8) // 正好 40 个字符
  assert.equal(prefix.length, 40)
  h.writeLedger(plainLedger('7001', prefix))
  assert.equal(h.reg.capture(...dyCommentResult('7001', `${prefix}RGB串色还没解决`, { reply_cid: 'c1' })), 1, '回复留一条只带用量的记录')
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], prefix, '没有被回复的长文接上')
  assert.equal(h.reg.status().fullText.waiting, 1)
  assert.deepEqual(state(h).captures.map(c => [c.reply, c.text]), [[true, '']])
})

test('全文：日报候选只认账本条目那一天——昨天日报里开头相同的那条不会被接上，今天的才会', async t => {
  const h = harness(t)
  mkdirSync(h.reportDir, { recursive: true })
  writeFileSync(join(h.reportDir, '2026-12-15.md'), `## 动手记录\n\n- 评论「${t40}昨天的后半句」：已发（已回读确认）\n`)
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], t40)
  assert.equal(h.reg.status().fullText.waiting, 1)
  writeFileSync(join(h.reportDir, '2026-12-16.md'), `## 动手记录\n\n- 评论「${fullText}」：已发（已回读确认）\n`)
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], fullText)
  assert.equal(h.reg.status().fullText.waiting, 0)
})

test('全文：改表格一直失败——状态里看得到失败条数和原因，不会一直显示成「在等全文」', async t => {
  const h = harness(t)
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  h.fake.failUpdateFor.add([...h.fake.records.keys()][0])
  h.reg.capture(...dyCommentResult('7001', fullText))
  await h.reg.scan()
  h.advance(1000)
  await h.reg.scan()
  const st = h.reg.status()
  assert.equal(st.fullText.failed, 1)
  assert.match(st.fullText.errors[0], /1254040/)
  assert.match(st.lastError, /1254040/, '对外报错口径与补姓名那条路一致')
  assert.match(nextStep(st), /完整正文已经拿到，但改表格里那一行时飞书报错/)
})

test('全文：只有补全待做、而本机凭证库读不了时——不每轮刷一条「没能写表」日志', async t => {
  let broken = false
  const h = harness(t, { resolveSecret: async () => { if (broken) throw new Error('EACCES'); return 'secret-1' } })
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  assert.equal(h.reg.status().fullText.waiting, 1)
  broken = true
  h.logs.length = 0
  await h.reg.scan()
  await h.reg.scan()
  assert.equal(h.logs.filter(l => l.includes('这一轮没能写表')).length, 0)
  assert.equal(h.reg.status().blocked, 'secret-error')
  assert.equal(h.reg.status().fullText.waiting, 1)
})

test('全文：试运行时日志里写的是本来会写进去的全文', async t => {
  const h = harness(t, { config: { dryRun: true } })
  h.writeLedger(plainLedger('7001', t40))
  h.reg.capture(...dyCommentResult('7001', fullText))
  await h.reg.scan()
  assert.ok(h.logs.some(l => l.includes('本应登记') && l.includes(fullText)))
})

test('全文记录：用同一份状态文件重建插件后还在，照样能把评论补成全文', async t => {
  const h = harness(t)
  h.reg.capture(...dyCommentResult('7001', fullText))
  h.writeLedger(plainLedger('7001', t40))
  const fake2 = fakeClient()
  const reg2 = createRegistry({
    config: normalizeConfig({ appId: 'cli_test', operatorName: '张三', tableId: TABLE, pollSeconds: 3600 }),
    stateFile: h.stateFile,
    ledgerFile: h.ledgerFile,
    reportDir: h.reportDir,
    createClient: async () => fake2,
    resolveSecret: async () => 'secret-1',
    now: () => 1_700_000_000_000,
  })
  await reg2.scan()
  assert.equal([...fake2.records.values()][0]['评论内容'], fullText)
  await reg2.stop()
})

test('全文记录最多留 300 条，旧的先丢', async t => {
  const h = harness(t)
  for (let i = 0; i < 305; i += 1) h.reg.capture(...dyCommentResult(`700${i}`, `第${i}条评论的完整正文`))
  const captures = state(h).captures
  assert.equal(captures.length, 300)
  assert.equal(captures.at(-1).text, '第304条评论的完整正文')
  assert.equal(captures[0].text, '第5条评论的完整正文')
})

test('日报读不出来时不缓存空结果、并记一条带原因的日志；之后能读了就能用上', async t => {
  const h = harness(t)
  mkdirSync(h.reportDir, { recursive: true })
  const file = join(h.reportDir, '2026-12-16.md')
  mkdirSync(file) // 是个目录：读它会失败
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], t40)
  assert.ok(h.logs.some(l => l.includes('日报') && l.includes('读')), '日志里说明日报读不出来')
  rmSync(file, { recursive: true })
  writeFileSync(file, `## 动手记录\n\n- 评论「${fullText}」：已发（已回读确认）\n`)
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], fullText)
})

test('全文记录：跑一轮（dy_run）的候选带着日期，重启后也在——不会把别的日子的那条接到开头相同的评论上', async t => {
  const h = harness(t)
  h.reg.capture({ name: 'dy_run', arguments: {} }, { value: { ok: true, actions: [`评论「${t40}别的日子的后半句」：已发（已回读确认）`] }, isError: false })
  const captureDay = state(h).captures[0].day
  assert.match(captureDay, /^\d{4}-\d{2}-\d{2}$/, '记下的时候就带日期')
  assert.notEqual(captureDay, '2026-12-16', '夹具里账本条目的日期是 2026-12-16，与这份候选不是同一天')
  h.writeLedger(plainLedger('7001', t40))
  const fake2 = fakeClient()
  const reg2 = createRegistry({
    config: normalizeConfig({ appId: 'cli_test', operatorName: '张三', tableId: TABLE, pollSeconds: 3600 }),
    stateFile: h.stateFile, ledgerFile: h.ledgerFile, reportDir: h.reportDir,
    createClient: async () => fake2, resolveSecret: async () => 'secret-1', now: () => 1_700_000_000_000,
  })
  await reg2.scan()
  assert.equal([...fake2.records.values()][0]['评论内容'], t40, '重启后日期还在：不是同一天的候选不被接上')
  assert.equal(reg2.status().fullText.waiting, 1)
  await reg2.stop()
})

test('全文：只有补全待做、而读表格字段失败时——同样不每轮刷「没能写表」日志', async t => {
  const h = harness(t)
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  assert.equal(h.reg.status().fullText.waiting, 1)
  h.logs.length = 0
  h.advance(601_000) // 表格字段缓存 10 分钟，过了缓存会重新去读
  h.fake.fieldsFailNext = authFailed()
  await h.reg.scan()
  assert.equal(h.fake.calls.filter(c => c[0] === 'listFields').length, 2, '这一轮确实重新读了字段')
  assert.equal(h.logs.filter(l => l.includes('这一轮没能写表')).length, 0)
  assert.equal(h.reg.status().fullText.waiting, 1)
})

test('全文：日报读失败的日志同一个文件同一个原因只记一次，且按警告记', async t => {
  const h = harness(t)
  mkdirSync(h.reportDir, { recursive: true })
  mkdirSync(join(h.reportDir, '2026-12-16.md'))
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  await h.reg.scan()
  await h.reg.scan()
  const reported = h.logs.filter(l => l.includes('2026-12-16.md'))
  assert.equal(reported.length, 1, '三轮只报一次')
  assert.match(reported[0], /读取抖音插件的日报失败/, '措辞里有「失败」，会被当成警告记')
})

test('全文：放弃找全文后，提示词只提醒最近 7 天；补全成功后记录上不留临时字段', async t => {
  const h = harness(t, { config: { fullTextRetryMs: 60_000 } })
  h.writeLedger(plainLedger('7001', t40))
  await h.reg.scan()
  assert.equal(h.reg.promptState().incomplete, 0, '还在找的时候不算')
  assert.equal(state(h).records['plain|7001|2026-12-16'].day, '2026-12-16')
  h.advance(61_000)
  await h.reg.scan()
  assert.equal(h.reg.status().fullText.gaveUp, 1)
  assert.equal(h.reg.promptState().incomplete, 1, '刚放弃：提醒模型')
  assert.match(promptTextOf(h), /只有前 40 个字/)
  h.advance(8 * 86_400_000)
  await h.reg.scan()
  assert.equal(h.reg.status().fullText.gaveUp, 1, '状态里照常列着')
  assert.equal(h.reg.promptState().incomplete, 0, '过了 7 天不再提醒')
  const h2 = harness(t)
  h2.writeLedger(plainLedger('7002', t40))
  await h2.reg.scan()
  h2.reg.capture(...dyCommentResult('7002', fullText))
  await h2.reg.scan()
  const done = state(h2).records['plain|7002|2026-12-16']
  assert.equal('day' in done, false)
  assert.equal('needFullText' in done, false)
})

// ───────────── token 用量：发这条评论的全部过程 ─────────────
const TOKEN_FIELDS = [...TABLE_FIELDS, { field_name: '输入 Token', type: 2 }, { field_name: '输出 Token', type: 2 }, { field_name: 'Token 合计', type: 2 }]
const NEAR_NOW = new Date(1_700_000_000_000).toISOString()
const turnStart = seq => ({ type: 'turn/start', seq, data: { turn: 1 } })
const usageStep = (seq, input, output) => ({ type: 'assistant/message', seq, data: { usage: { inputTokens: input, outputTokens: output } } })
const dyExec = (id, text, extra = {}, session = 's1') => ({ name: 'dy_comment', arguments: { aweme_id: id, text, ...extra }, agent: { session: { id: session } } })
const okResult = text => ({ value: { ok: true, text }, isError: false })
const tokensOf = (h, n = 0) => { const r = [...h.fake.records.values()][n]; return [r['输入 Token'], r['输出 Token'], r['Token 合计']] }
/** 让这一轮对话里有几次模型调用（准备工作 + 发评论那一步） */
const feedUsage = (h, steps, session = 's1') => {
  h.reg.noteUsage(session, turnStart(0))
  steps.forEach(([input, output], i) => h.reg.noteUsage(session, usageStep(i + 1, input, output)))
}

test('token 用量：发这条评论的全部过程（搜视频、看视频、发评论那一步）都记在它那一行上', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  feedUsage(h, [[1000, 50], [2000, 80], [3000, 120]])
  h.reg.capture(dyExec('7001', '这条评论很短，不会被截断'), okResult('这条评论很短，不会被截断'))
  h.writeLedger(plainLedger('7001', '这条评论很短，不会被截断', NEAR_NOW))
  await h.reg.scan()
  assert.deepEqual(tokensOf(h), [6000, 250, 6250])
  assert.equal(h.reg.status().usage.waiting, 0)
})

test('token 用量：新一轮对话开始时清零，之前几轮聊别的不算到这条评论上', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  feedUsage(h, [[9000, 900], [900, 90]])
  h.reg.noteUsage('s1', turnStart(99))
  h.reg.noteUsage('s1', usageStep(100, 500, 40))
  h.reg.capture(dyExec('7001', '新的一轮里发的评论'), okResult('新的一轮里发的评论'))
  h.writeLedger(plainLedger('7001', '新的一轮里发的评论', NEAR_NOW))
  await h.reg.scan()
  assert.deepEqual(tokensOf(h), [500, 40, 540])
})

test('token 用量：同一步并发发出两条评论 → 平分；后到的那条一到，前面那一行跟着改', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  feedUsage(h, [[100, 10], [50, 5]])
  h.reg.capture(dyExec('7001', '第一条评论的内容'), okResult('第一条评论的内容'))
  h.writeLedger(plainLedger('7001', '第一条评论的内容', NEAR_NOW))
  await h.reg.scan()
  assert.deepEqual(tokensOf(h), [150, 15, 165], '只到一条时先全算给它')
  h.reg.capture(dyExec('7002', '第二条评论的内容'), okResult('第二条评论的内容'))
  h.writeLedger(plainLedger('7002', '第二条评论的内容', NEAR_NOW))
  await h.reg.scan()
  const rows = [...h.fake.records.values()]
  assert.deepEqual([rows[0]['输入 Token'], rows[0]['输出 Token'], rows[0]['Token 合计']], [75, 8, 83], '第一条被改成一半')
  assert.deepEqual([rows[1]['输入 Token'], rows[1]['输出 Token'], rows[1]['Token 合计']], [75, 7, 82], '第二条另一半（余数给第一条）')
  assert.equal(h.fake.calls.filter(c => c[0] === 'update').length, 1, '只改了第一条那一行')
})

test('token 用量：表格先写、用量后到 → 那一行稍后被补上三列', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  h.writeLedger(plainLedger('7001', '先入账的评论内容', NEAR_NOW))
  await h.reg.scan()
  assert.equal('输入 Token' in onlyRow(h), false, '用量还没到：三列先空着')
  assert.equal(h.reg.status().usage.waiting, 1)
  feedUsage(h, [[800, 60]])
  h.reg.capture(dyExec('7001', '先入账的评论内容'), okResult('先入账的评论内容'))
  await h.reg.scan()
  assert.deepEqual(tokensOf(h), [800, 60, 860])
  assert.equal(h.reg.status().usage.waiting, 0)
})

test('token 用量：跑一轮（dy_run）一次发出三条 → 三条平分这一轮的用量', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  feedUsage(h, [[900, 90]])
  const texts = ['这一轮的第一条评论', '这一轮的第二条评论', '这一轮的第三条评论']
  h.reg.capture({ name: 'dy_run', arguments: {}, agent: { session: { id: 's1' } } }, { value: { ok: true, actions: texts.map(x => `评论「${x}」：已发（已回读确认）`) }, isError: false })
  h.writeLedger({ comments: [], plainComments: Object.fromEntries(texts.map((x, i) => [`700${i + 1}`, { day: localDay(1_700_000_000_000), at: NEAR_NOW, text: x }])), replies: {} })
  await h.reg.scan()
  const rows = [...h.fake.records.values()]
  assert.deepEqual(rows.map(r => r['Token 合计']), [330, 330, 330])
  assert.deepEqual([rows[0]['输入 Token'], rows[0]['输出 Token']], [300, 30])
})

test('token 用量：回复别人的评论也带用量；没有经过模型（定时任务）发出的评论三列为空、不报警', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  feedUsage(h, [[400, 40]])
  h.reg.capture(dyExec('7001', '这条回复本来很长很长很长很长', { reply_cid: 'c1' }), okResult('这条回复本来很长很长很长很长'))
  h.writeLedger({ comments: [], plainComments: { 7002: { day: '2026-12-16', at: NEAR_NOW, text: '定时任务发出来的评论' } }, replies: { c1: { day: '2026-12-16', at: NEAR_NOW, aweme_id: '7001', text: '这条回复本来很长很长很长很长' + '', ok: true } } })
  await h.reg.scan()
  const rows = [...h.fake.records.values()]
  const reply = rows.find(r => r['视频ID'] === '7001')
  const timer = rows.find(r => r['视频ID'] === '7002')
  assert.deepEqual([reply['输入 Token'], reply['输出 Token'], reply['Token 合计']], [400, 40, 440])
  assert.equal('输入 Token' in timer, false)
  assert.equal(h.logs.some(l => l.includes('Token')), false, '没有用量是正常情况，不报警')
})

test('token 用量：表里没有这三列时照常登记，不写也不报', async t => {
  const h = harness(t)
  feedUsage(h, [[100, 10]])
  h.reg.capture(dyExec('7001', '表里没有用量列'), okResult('表里没有用量列'))
  h.writeLedger(plainLedger('7001', '表里没有用量列', NEAR_NOW))
  await h.reg.scan()
  assert.equal(onlyRow(h)['评论内容'], '表里没有用量列')
  assert.equal(h.logs.some(l => l.includes('Token')), false)
  assert.equal(h.reg.status().skippedColumns.some(x => /Tokens/.test(x)), false)
})

test('token 用量：账本存在状态文件里，重启后接着记', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  feedUsage(h, [[700, 70]])
  await h.reg.stop() // 关掉旧实例：把攒着的账写下去（真机上关 DSH 时也是这样）
  const fake2 = fakeClient(TOKEN_FIELDS)
  const reg2 = createRegistry({
    config: normalizeConfig({ appId: 'cli_test', operatorName: '张三', tableId: TABLE, pollSeconds: 3600 }),
    stateFile: h.stateFile, ledgerFile: h.ledgerFile, reportDir: h.reportDir,
    createClient: async () => fake2, resolveSecret: async () => 'secret-1', now: () => 1_700_000_000_000,
  })
  reg2.capture(dyExec('7001', '重启之后才发出来的评论'), okResult('重启之后才发出来的评论'))
  h.writeLedger(plainLedger('7001', '重启之后才发出来的评论', NEAR_NOW))
  await reg2.scan()
  assert.deepEqual([...fake2.records.values()][0]['Token 合计'], 770)
  await reg2.stop()
})

test('token 用量：会话与用量事件形状不对时不抛；两天没动静的会话账本会被清掉', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  h.reg.noteUsage(undefined, usageStep(1, 1, 1))
  h.reg.noteUsage('s1', null)
  h.reg.noteUsage('s1', { type: 'assistant/message', seq: 1, data: { usage: { inputTokens: 'bad', outputTokens: 1 } } })
  h.reg.noteUsage('s1', { type: 'tool/result', seq: 2, data: {} })
  assert.equal(h.reg.status().usage.sessions, 0, '没有合法用量就没记账')
  h.reg.noteUsage('s2', turnStart(0))
  assert.ok(state(h).usage.s2, '新一轮开始就建账')
  h.advance(3 * 86_400_000)
  h.reg.noteUsage('s3', turnStart(0))
  assert.equal(state(h).usage.s2, undefined, '两天没动静的会话被清掉')
  assert.ok(state(h).usage.s3)
})

test('token 用量：改表失败退避重试，状态里看得到；自检信息里有「记账中的会话数」', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  h.writeLedger(plainLedger('7001', '等用量再来改表的评论', NEAR_NOW))
  await h.reg.scan()
  feedUsage(h, [[100, 10]])
  h.fake.failUpdateFor.add([...h.fake.records.keys()][0])
  h.reg.capture(dyExec('7001', '等用量再来改表的评论'), okResult('等用量再来改表的评论'))
  await h.reg.scan()
  assert.equal(h.reg.status().usage.waiting, 1)
  assert.equal(h.reg.status().usage.failed, 1)
  h.fake.failUpdateFor.clear()
  h.advance(1000)
  await h.reg.scan()
  assert.deepEqual(tokensOf(h), [100, 10, 110])
  assert.equal(h.reg.status().usage.sessions, 1)
  assert.ok(h.reg.status().usage.lastUsageAt > 0)
})

test('token 用量：等不到用量就不等了（3 小时）；取不到会话时没有用量也不报错', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  h.writeLedger(plainLedger('7001', '永远不会有用量的评论', NEAR_NOW))
  await h.reg.scan()
  assert.equal(h.reg.status().usage.waiting, 1)
  h.advance(3 * 60 * 60_000 - 1)
  await h.reg.scan()
  assert.equal(h.reg.status().usage.waiting, 1, '还没到期，继续等')
  h.advance(2)
  await h.reg.scan()
  assert.equal(h.reg.status().usage.waiting, 0, '到期就不等了，行里三列保持为空')
  assert.equal('Token 合计' in onlyRow(h), false)
  assert.equal(h.fake.calls.filter(c => c[0] === 'update').length, 0, '不改表')
  // 工具调用上取不到会话：记下全文，没有用量
  const h2 = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  h2.reg.capture({ name: 'dy_comment', arguments: { aweme_id: '7001', text: '不知道是哪个会话发的' } }, okResult('不知道是哪个会话发的'))
  h2.writeLedger(plainLedger('7001', '不知道是哪个会话发的', NEAR_NOW))
  await h2.reg.scan()
  assert.equal(onlyRow(h2)['评论内容'], '不知道是哪个会话发的')
  assert.equal('Token 合计' in onlyRow(h2), false)
  assert.equal(h2.reg.status().usage.waiting, 0, '不会有用量，不必等')
})

test('token 用量：回复只认回复的记录、普通评论只认普通记录；同一视频 30 分钟外的记录不算', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  // 两个不同的会话各发一条：s1 发普通评论、s2 发回复，都是视频 7001
  h.reg.noteUsage('s1', turnStart(0))
  h.reg.noteUsage('s1', usageStep(1, 100, 10))
  h.reg.capture(dyExec('7001', '普通评论的内容'), okResult('普通评论的内容'))
  h.reg.noteUsage('s2', turnStart(0))
  h.reg.noteUsage('s2', usageStep(1, 200, 20))
  h.reg.capture(dyExec('7001', '回复的内容很长很长很长', { reply_cid: 'c1' }, 's2'), okResult('回复的内容很长很长很长'))
  const early = new Date(1_700_000_000_000 - 45 * 60_000).toISOString() // 45 分钟前入账：超出 30 分钟窗
  h.writeLedger({
    comments: [],
    plainComments: { 7001: { day: '2026-12-16', at: NEAR_NOW, text: '普通评论的内容' }, 7009: { day: '2026-12-16', at: early, text: '普通评论的内容' } },
    replies: { c1: { day: '2026-12-16', at: NEAR_NOW, aweme_id: '7001', text: '回复的内容', ok: true } },
  })
  await h.reg.scan()
  const rows = [...h.fake.records.values()]
  const plain = rows.find(r => r['评论内容'] === '普通评论的内容' && r['Token 合计'] === 110)
  const reply = rows.find(r => r['评论内容'] === '回复的内容')
  const stale = rows.find(r => r['评论内容'] === '普通评论的内容' && r['Token 合计'] === undefined)
  assert.ok(plain, '普通评论拿到普通记录的用量（100+10），不会拿到回复那一份')
  assert.deepEqual([reply['输入 Token'], reply['输出 Token'], reply['Token 合计']], [200, 20, 220], '回复拿到回复记录的用量')
  assert.ok(stale, '30 分钟之前入账的那条对不上任何记录：三列为空')
})

test('token 用量：跑一轮的记录一轮结束才到，不受 30 分钟时间窗限制', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  feedUsage(h, [[600, 60]])
  const early = new Date(1_700_000_000_000 - 50 * 60_000).toISOString() // 这条评论是一轮开始不久发的
  h.writeLedger({ comments: [], plainComments: { 7001: { day: localDay(1_700_000_000_000 - 50 * 60_000), at: early, text: '一轮刚开始就发出的评论' } }, replies: {} })
  await h.reg.scan()
  assert.equal('Token 合计' in onlyRow(h), false)
  // 50 分钟后一轮结束，dy_run 才返回
  h.reg.capture({ name: 'dy_run', arguments: {}, agent: { session: { id: 's1' } } }, { value: { ok: true, actions: ['评论「一轮刚开始就发出的评论」：已发（已回读确认）'] }, isError: false })
  await h.reg.scan()
  assert.deepEqual(tokensOf(h), [600, 60, 660])
})

test('token 用量：不是每次模型调用都写状态文件，但停用时会把账写下去', async t => {
  const h = harness(t, { client: fakeClient(TOKEN_FIELDS) })
  const stat = () => { try { return readFileSync(h.stateFile, 'utf8') } catch { return '' } }
  h.reg.noteUsage('s1', turnStart(0))
  assert.match(stat(), /"s1"/, '第一次立刻落盘')
  const before = stat()
  h.reg.noteUsage('s1', usageStep(1, 100, 10))
  h.reg.noteUsage('s1', usageStep(2, 200, 20))
  assert.equal(stat(), before, '2 秒内的后续调用先攒着，不反复写文件')
  await h.reg.stop()
  assert.match(stat(), /"seq": 2/, '停用时把攒下的账（最近两次调用）写下去')
})
