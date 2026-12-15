import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { douyinHomeDir, defaultLedgerPath, extractRecords, listLedgerFiles, readLedger } from '../lib/ledger.js'

const ledger = {
  schemaVersion: 2,
  comments: [
    { day: '2026-12-16', at: '2026-12-16T02:00:00.000Z', aweme_id: '7001', text: '@某人 这视频真不错' },
  ],
  plainComments: {
    7002: { day: '2026-12-16', at: '2026-12-16T02:05:00.000Z', text: '路过' },
  },
  replies: {
    c1: { day: '2026-12-16', at: '2026-12-16T02:10:00.000Z', aweme_id: '7003', text: '谢谢支持', ok: true, user: '路人' },
  },
  published: {},
  shares: {},
  dm: {},
  actions: {},
  picks: {},
}

test('extractRecords：三类评论都抽出来，带稳定 key，按时间排序', () => {
  const got = extractRecords(ledger)
  assert.deepEqual(
    got.map(r => r.key),
    ['comment|2026-12-16T02:00:00.000Z|7001', 'plain|7002|2026-12-16', 'reply|c1'],
  )
  assert.deepEqual(
    got.map(r => [r.kind, r.awemeId, r.text]),
    [
      ['comment', '7001', '@某人 这视频真不错'],
      ['plain', '7002', '路过'],
      ['reply', '7003', '谢谢支持'],
    ],
  )
})

test('extractRecords：同一份账本读两次得到同样的 key（去重的依据）', () => {
  assert.deepEqual(extractRecords(ledger).map(r => r.key), extractRecords(structuredClone(ledger)).map(r => r.key))
})

test('extractRecords：没发成功或缺字段的记录不抽', () => {
  const dirty = {
    comments: [
      { day: '2026-12-16', at: '2026-12-16T02:00:00.000Z', aweme_id: '7001', text: '' },
      { day: '2026-12-16', at: '', aweme_id: '7002', text: '缺时间' },
      null,
    ],
    plainComments: { 7003: { day: '2026-12-16', text: '缺 at' }, 7004: { day: '2026-12-16', at: '2026-12-16T02:05:00.000Z', text: '' } },
    replies: {
      c1: { day: '2026-12-16', at: '2026-12-16T02:10:00.000Z', aweme_id: '7003', text: '没成功', ok: false },
      c2: { day: '2026-12-16', at: '2026-12-16T02:10:00.000Z', aweme_id: '7003', text: '没写 ok' },
      c3: { day: '2026-12-16', at: '2026-12-16T02:11:00.000Z', aweme_id: '7005', text: '成功', ok: true },
    },
  }
  assert.deepEqual(extractRecords(dirty).map(r => r.key), ['reply|c3'])
})

test('extractRecords：kinds 可以只挑其中几类', () => {
  assert.deepEqual(extractRecords(ledger, { kinds: ['comment'] }).map(r => r.kind), ['comment'])
  assert.deepEqual(extractRecords(ledger, { kinds: ['reply', 'plain'] }).map(r => r.kind), ['plain', 'reply'])
  assert.deepEqual(extractRecords(ledger, { kinds: [] }), [])
})

test('extractRecords：空账本、脏数据都返回空数组而不是抛错', () => {
  assert.deepEqual(extractRecords(null), [])
  assert.deepEqual(extractRecords(undefined), [])
  assert.deepEqual(extractRecords('不是对象'), [])
  assert.deepEqual(extractRecords({ comments: '坏了', plainComments: [], replies: 3 }), [])
})

test('douyinHomeDir：默认 ~/.dsh/douyin-duty，与抖音插件的家一致；DSH_DOUYIN_HOME 可覆盖', () => {
  assert.equal(douyinHomeDir({}, '/Users/someone'), join('/Users/someone', '.dsh', 'douyin-duty'))
  assert.equal(douyinHomeDir({ DSH_DOUYIN_HOME: '  ' }, '/Users/someone'), join('/Users/someone', '.dsh', 'douyin-duty'))
  assert.equal(douyinHomeDir({ DSH_DOUYIN_HOME: '/data/dy' }, '/Users/someone'), '/data/dy')
  assert.equal(defaultLedgerPath({ DSH_DOUYIN_HOME: '/data/dy' }, '/Users/someone'), join('/data/dy', 'ledger.json'))
})

test('readLedger：文件不存在或 JSON 损坏时返回 null', async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'dy-registry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'ledger.json')
  assert.equal(readLedger(file), null)
  writeFileSync(file, '{ 坏掉的 json')
  assert.equal(readLedger(file), null)
  writeFileSync(file, JSON.stringify(ledger))
  assert.deepEqual(extractRecords(readLedger(file)).map(r => r.key), extractRecords(ledger).map(r => r.key))
})

test('extractRecords：没有评论 id 的回复（账本键是 "undefined"）不会互相覆盖', () => {
  const first = { comments: [], plainComments: {}, replies: { undefined: { day: '2026-12-16', at: '2026-12-16T02:10:00.000Z', aweme_id: '7003', text: '第一条', ok: true } } }
  // 同一条回复被抖音插件写第二次，只是时间变了：必须还是同一条
  const twice = { comments: [], plainComments: {}, replies: { undefined: { day: '2026-12-16', at: '2026-12-16T02:10:05.000Z', aweme_id: '7003', text: '第一条', ok: true } } }
  // 另一条图文作品的回复：抖音插件会覆盖同一个键，内容不同 → 要算新的一条
  const other = { comments: [], plainComments: {}, replies: { undefined: { day: '2026-12-16', at: '2026-12-16T02:20:00.000Z', aweme_id: '7004', text: '第二条', ok: true } } }
  const a = extractRecords(first)[0].key
  assert.equal(extractRecords(twice)[0].key, a)
  assert.notEqual(extractRecords(other)[0].key, a)
})

test('extractRecords：纯文本评论的 key 不带时间（抖音插件会对同一条写两次，时间会变）', () => {
  const first = { comments: [], plainComments: { 7002: { day: '2026-12-16', at: '2026-12-16T02:05:00.000Z', text: '路过' } }, replies: {} }
  const twice = { comments: [], plainComments: { 7002: { day: '2026-12-16', at: '2026-12-16T02:05:03.000Z', text: '路过' } }, replies: {} }
  assert.equal(extractRecords(first)[0].key, 'plain|7002|2026-12-16')
  assert.equal(extractRecords(twice)[0].key, 'plain|7002|2026-12-16')
})

test('listLedgerFiles：主账本 + 按日归档（抖音插件会把非当日的评论挪到 ledger/年/月/日.json）', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'dy-registry-ledger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const main = join(dir, 'ledger.json')
  assert.deepEqual(listLedgerFiles(main), [], '连主账本都还没有时返回空数组')
  writeFileSync(main, JSON.stringify(ledger))
  assert.deepEqual(listLedgerFiles(main), [main], '归档目录不存在时只有主账本')
  mkdirSync(join(dir, 'ledger', '2026', '12'), { recursive: true })
  writeFileSync(join(dir, 'ledger', '2026', '12', '15.json'), JSON.stringify({ day: '2026-12-15', replies: { c9: { day: '2026-12-15', at: '2026-12-15T02:10:00.000Z', aweme_id: '7009', text: '归档里的回复', ok: true } }, comments: [{ day: '2026-12-15', at: '2026-12-15T02:00:00.000Z', aweme_id: '7008', text: '归档里的评论' }] }))
  writeFileSync(join(dir, 'ledger', '2026', '12', 'notes.txt'), '不是账本')
  const files = listLedgerFiles(main)
  assert.deepEqual(files, [main, join(dir, 'ledger', '2026', '12', '15.json')])
  // 归档文件的结构和主账本兼容：同一段抽取逻辑直接可用
  const archived = JSON.parse(readFileSync(files[1], 'utf8'))
  assert.deepEqual(extractRecords(archived).map(r => r.key), ['comment|2026-12-15T02:00:00.000Z|7008', 'reply|c9'])
})
