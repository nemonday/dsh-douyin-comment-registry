import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PLAIN_LEDGER_LIMIT,
  isPossiblyTruncated,
  findFullText,
  localDay,
  normalizeAwemeId,
  extractCaptures,
  parseReportActions,
} from '../lib/fulltext.js'

// 夹具取自真实数据：抖音插件记账时留下的前 40 个字，以及抖音上实际发出去的全文
const t40 = '这期T7M Pro把屏幕和千级物理分区讲得细，TCL的4+64内存用久也顺，海信'
const full = `${t40}系统广告多、开机慢。`
const at = 1_700_000_000_000

test('只有纯文本评论、且账本里正好是 40 个字时，才可能是被截断的', () => {
  assert.equal(PLAIN_LEDGER_LIMIT, 40)
  assert.equal([...t40].length >= 39 && t40.length === 40, true, '夹具本身是 40 个 UTF-16 单元')
  assert.equal(isPossiblyTruncated('plain', t40), true)
  assert.equal(isPossiblyTruncated('plain', '不到四十个字的评论'), false, '不满 40 个字就是完整的')
  assert.equal(isPossiblyTruncated('comment', t40), false, '带 @ 的评论账本记的是全文')
  assert.equal(isPossiblyTruncated('reply', 'x'.repeat(20)), false, '回复发出去的就是 20 个字')
  assert.equal(isPossiblyTruncated('manual', t40), false)
  assert.equal(isPossiblyTruncated('plain', undefined), false)
})

test('findFullText：候选以账本文字开头且不更短才算，同视频的优先', () => {
  const candidates = [
    { text: full, awemeId: '7001', at: at + 1 },
    { text: `${t40}另一个结尾`, awemeId: '7002', at: at + 5 },
    { text: t40, awemeId: '7001', at: 1 }, // 更早的一次、一样长：以最近的一次为准，所以不算它
    { text: '完全不同的评论，只是也在候选里', awemeId: '7001', at: at + 9 },
  ]
  assert.equal(findFullText(t40, '7001', candidates), full, '同视频的候选优先，哪怕别的候选更新')
  assert.equal(findFullText(t40, '7002', candidates), `${t40}另一个结尾`)
  assert.equal(findFullText(t40, '', candidates), null, '不知道视频、又有两种不同全文：有歧义就不补')
  assert.equal(findFullText(t40, '7003', candidates), null)
  assert.equal(findFullText(t40, '7001', [{ text: `${t40}旧的一次`, awemeId: '7001', at: 1 }, { text: `${t40}新的一次`, awemeId: '7001', at: 2 }]), `${t40}新的一次`, '同一条视频有两次不同的：一样长取最近的（重发过）')
  assert.equal(findFullText(t40, '7001', [{ text: t40, awemeId: '7001', at: 9 }, { text: full, awemeId: '7001', at: 1 }]), t40, '账本记的是最后一次发出的那条：先发长文、后发正好 40 字的短评，以后发的为准')
  assert.equal(findFullText(t40, '7001', [{ text: `${t40}甲甲甲甲甲甲。`, awemeId: '7001', at: 1 }, { text: `${t40}乙乙乙。`, awemeId: '7001', at: 2 }]), `${t40}乙乙乙。`, '两份不同的长文：取最近的，不取更长的')
  assert.equal(findFullText(t40, '7001', []), null)
  assert.equal(findFullText(t40, '7001', undefined), null)
  assert.equal(findFullText('', '7001', candidates), null)
})

test('findFullText：不知道视频 id 时，只有所有候选指向同一个全文才补', () => {
  const same = [
    { text: full, at: at + 1 },
    { text: full, at: at + 2 },
  ]
  assert.equal(findFullText(t40, '7001', same), full)
  assert.equal(findFullText(t40, '7001', [...same, { text: `${t40}另一个结尾` }]), null)
})

test('normalizeAwemeId：视频 id 或整条链接都能取出 id', () => {
  assert.equal(normalizeAwemeId('7001234567890'), '7001234567890')
  assert.equal(normalizeAwemeId('https://www.douyin.com/video/7001234567890'), '7001234567890')
  assert.equal(normalizeAwemeId('https://v.douyin.com/abc/'), '')
  assert.equal(normalizeAwemeId(undefined), '')
})

test('extractCaptures：dy_comment 的结果里有完整正文；没发成功的不算；别的工具不算', () => {
  const got = extractCaptures({ name: 'dy_comment', arguments: { aweme_id: 'https://www.douyin.com/video/7001234567890', text: full } }, { value: { ok: true, text: full }, isError: false }, at)
  assert.deepEqual(got, [{ at, awemeId: '7001234567890', text: full }])
  assert.deepEqual(extractCaptures({ name: 'dy_comment', arguments: {} }, { value: { ok: false, error: '没发出去' }, isError: false }, at), [])
  assert.deepEqual(extractCaptures({ name: 'dy_comment', arguments: {} }, { value: { ok: true, blocked: true, hint: '闸门关着' }, isError: false }, at), [])
  assert.deepEqual(extractCaptures({ name: 'dy_comment', arguments: {} }, { value: { ok: true, text: full }, isError: true }, at), [], '工具本身报错的不算')
  assert.deepEqual(extractCaptures({ name: 'dy_comment', arguments: {} }, { value: { ok: true }, isError: false }, at), [], '没有正文的不算')
  assert.deepEqual(extractCaptures({ name: 'dy_like', arguments: {} }, { value: { ok: true, text: full }, isError: false }, at), [], '别的工具不算')
  assert.deepEqual(extractCaptures(undefined, undefined, at), [])
})

test('extractCaptures：dy_run（跑一轮）的结果里，「评论「全文」：已发」会被挑出来', () => {
  const value = { ok: true, actions: ['看片（新转写）某某某…', `评论「${full}」：已发（已回读确认）`, '评论@某人：已发', '评论「没发出去的那条」：没发出去'] }
  assert.deepEqual(extractCaptures({ name: 'dy_run', arguments: {} }, { value, isError: false }, at), [{ at, awemeId: '', day: localDay(at), text: full }])
})

test('parseReportActions：从抖音插件日报的「动手记录」里取评论全文', () => {
  const md = `# 日报\n\n## 今天看的\n- 标题：xx\n\n## 动手记录\n\n- 点赞 某标题：已点\n- 评论「${full}」：已发（已回读确认）\n- 评论「第二条全文」：已发（已回读确认）\n- 评论「没发成的」：没发出去\n`
  assert.deepEqual(parseReportActions(md), [full, '第二条全文'])
  assert.deepEqual(parseReportActions(''), [])
  assert.deepEqual(parseReportActions(undefined), [])
})

test('findFullText：评论正好 40 个字——同视频有一字不差的候选，就确认它本来就是完整的', () => {
  assert.equal(findFullText(t40, '7001', [{ text: t40, awemeId: '7001', at }]), t40)
  assert.equal(findFullText(t40, 'https://www.douyin.com/video/7001', [{ text: t40, awemeId: '7001', at }]), t40)
  assert.equal(findFullText(t40, '7001', [{ text: t40, at }]), null, '一样长又不知道是不是同一条视频：说明不了什么')
  assert.equal(findFullText(t40, '7001', [{ text: t40, awemeId: '7002', at }]), null)
})

test('findFullText：日报候选带日期，只认账本条目那一天的', () => {
  const yesterday = { text: `${t40}昨天的后半句`, day: '2026-12-15', at }
  const today = { text: full, day: '2026-12-16', at: at + 1 }
  assert.equal(findFullText(t40, '7001', [yesterday, today], { day: '2026-12-16' }), full, '昨天那条开头相同也不算')
  assert.equal(findFullText(t40, '7001', [yesterday], { day: '2026-12-16' }), null)
  assert.equal(findFullText(t40, '7001', [yesterday, today]), null, '不知道账本条目是哪天、两天的又对不上：有歧义不补')
  assert.equal(findFullText(t40, '7001', [{ text: full, awemeId: '7001', day: '2026-12-15', at }], { day: '2026-12-16' }), full, '带视频 id 的候选以视频为准，日期对不上也认')
})

test('isPossiblyTruncated：以账本原文的长度为准——第 40 个字符是空格时，去掉空白后只剩 39 个也算可能被截', () => {
  const raw = `${t40.slice(0, 39)} `
  assert.equal(raw.length, 40)
  assert.equal(raw.trim().length, 39)
  assert.equal(isPossiblyTruncated('plain', raw.trim()), false, '只看去掉空白后的长度会漏掉')
  assert.equal(isPossiblyTruncated('plain', raw.trim(), raw.length), true)
  assert.equal(isPossiblyTruncated('plain', '正好三十九个字的完整评论，不是被截的'.repeat(1), 39), false)
  assert.equal(isPossiblyTruncated('comment', t40, 100), false)
  assert.equal(isPossiblyTruncated('reply', t40, 100), false)
})

test('extractCaptures：回复别人的评论不留全文（发出去的是截到 20 字的，返回值里的 text 是没截的长文），只留一条 reply 记录用来带 token 用量', () => {
  const reply = { name: 'dy_comment', arguments: { aweme_id: '7001', text: `${t40}RGB串色还没解决`, reply_cid: 'c99' } }
  assert.deepEqual(extractCaptures(reply, { value: { ok: true, text: `${t40}RGB串色还没解决`, todayReplies: 1 }, isError: false }, at), [{ at, awemeId: '7001', text: '', reply: true }])
  assert.equal(findFullText(t40, '7001', [{ at, awemeId: '7001', text: `${t40}RGB串色还没解决`, reply: true }]), null, '回复记录不会被当成全文候选')
  assert.deepEqual(extractCaptures({ ...reply, arguments: { ...reply.arguments, reply_cid: '  ' } }, { value: { ok: true, text: full }, isError: false }, at), [{ at, awemeId: '7001', text: full }], 'reply_cid 是空白等于没填')
})

test('extractCaptures：dy_comment 真实返回值的样子（抖音插件 dy_comment 的 return）也能取出全文', () => {
  const value = { ok: true, text: full, todayComments: 1, todayReplies: 0, cap: 10, verified: true, logged_in: true, aweme_id: '7001', cid: 'c1' }
  const got = extractCaptures({ name: 'dy_comment', arguments: { aweme_id: '7001', text: full, force: true } }, { value, isError: false }, at)
  assert.deepEqual(got, [{ at, awemeId: '7001', text: full }])
})

test('extractCaptures：dy_run 的候选带当天日期', () => {
  const noon = Date.parse('2026-12-16T04:00:00.000Z')
  const got = extractCaptures({ name: 'dy_run', arguments: {} }, { value: { ok: true, actions: [`评论「${full}」：已发（已回读确认）`] }, isError: false }, noon)
  assert.deepEqual(got, [{ at: noon, awemeId: '', text: full, day: localDay(noon) }])
  assert.match(localDay(noon), /^2026-12-(15|16)$/)
})
