import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildFields, videoLinkOf, usageFields } from '../lib/mapper.js'
import { DEFAULT_FIELD_MAP } from '../lib/config.js'

const tableFields = [
  { field_name: '序号', type: 1005, is_primary: true },
  { field_name: '日期', type: 5 },
  { field_name: '评论内容', type: 1 },
  { field_name: '视频ID', type: 1 },
  { field_name: '视频链接', type: 15 },
  { field_name: '姓名', type: 1 },
]

const comment = { key: 'comment|2026-12-16T02:00:00.000Z|7001', kind: 'comment', at: '2026-12-16T02:00:00.000Z', awemeId: '7001', text: '@某人 这视频真不错' }

test('buildFields：按表格字段类型拼出飞书记录', () => {
  const { fields, skipped } = buildFields({ record: comment, operatorName: '张三', fieldMap: DEFAULT_FIELD_MAP, fields: tableFields })
  assert.deepEqual(fields, {
    日期: Date.parse('2026-12-16T02:00:00.000Z'),
    评论内容: '@某人 这视频真不错',
    视频ID: '7001',
    视频链接: { link: 'https://www.douyin.com/video/7001', text: 'https://www.douyin.com/video/7001' },
    姓名: '张三',
  })
  assert.deepEqual(skipped, [])
})

test('buildFields：没有姓名时不写姓名列，留给之后补', () => {
  const { fields } = buildFields({ record: comment, operatorName: '', fieldMap: DEFAULT_FIELD_MAP, fields: tableFields })
  assert.equal('姓名' in fields, false)
})

test('buildFields：主字段是自动编号或公式时不碰；是文本或数字时写序号', () => {
  const auto = buildFields({ record: comment, operatorName: '', fieldMap: DEFAULT_FIELD_MAP, fields: tableFields, sequence: 7 })
  assert.equal('序号' in auto.fields, false)
  const text = buildFields({ record: comment, operatorName: '', fieldMap: DEFAULT_FIELD_MAP, fields: [{ field_name: '序号', type: 1, is_primary: true }, ...tableFields.slice(1)], sequence: 7 })
  assert.equal(text.fields.序号, '7')
  const num = buildFields({ record: comment, operatorName: '', fieldMap: DEFAULT_FIELD_MAP, fields: [{ field_name: '序号', type: 2, is_primary: true }, ...tableFields.slice(1)], sequence: 8 })
  assert.equal(num.fields.序号, 8)
  const none = buildFields({ record: comment, operatorName: '', fieldMap: DEFAULT_FIELD_MAP, fields: [{ field_name: '序号', type: 1, is_primary: true }], sequence: undefined })
  assert.equal('序号' in none.fields, false)
})

test('buildFields：表格里没有的列、类型写不了字符串的列（人员）会跳过并报告', () => {
  const fields = [
    { field_name: '序号', type: 1005, is_primary: true },
    { field_name: '日期', type: 5 },
    { field_name: '姓名', type: 11 },
  ]
  const { fields: out, skipped } = buildFields({ record: comment, operatorName: '张三', fieldMap: DEFAULT_FIELD_MAP, fields })
  assert.deepEqual(out, { 日期: Date.parse('2026-12-16T02:00:00.000Z') })
  assert.deepEqual(skipped.sort(), ['operator', 'content', 'videoId', 'videoLink'].sort())
})

test('buildFields：手工补登记的记录可以只有评论和链接，没有视频 ID', () => {
  const manual = { key: 'manual|x', kind: 'manual', at: '2026-12-16T03:00:00.000Z', text: '好视频', videoLink: 'https://v.douyin.com/abc/' }
  const { fields } = buildFields({ record: manual, operatorName: '李四', fieldMap: DEFAULT_FIELD_MAP, fields: tableFields })
  assert.deepEqual(fields, {
    日期: Date.parse('2026-12-16T03:00:00.000Z'),
    评论内容: '好视频',
    视频链接: { link: 'https://v.douyin.com/abc/', text: 'https://v.douyin.com/abc/' },
    姓名: '李四',
  })
})

test('videoLinkOf：有 ID 就拼标准链接，没有就返回空', () => {
  assert.equal(videoLinkOf({ awemeId: '7001' }), 'https://www.douyin.com/video/7001')
  assert.equal(videoLinkOf({ videoLink: 'https://v.douyin.com/abc/' }), 'https://v.douyin.com/abc/')
  assert.equal(videoLinkOf({}), '')
})

test('buildFields：日期列或链接列被建成了文本时，降级成可读文本而不是丢掉', async () => {
  const { formatLocalTime } = await import('../lib/mapper.js')
  const fields = [
    { field_name: '序号', type: 1005, is_primary: true },
    { field_name: '日期', type: 1 },
    { field_name: '评论内容', type: 1 },
    { field_name: '视频ID', type: 1 },
    { field_name: '视频链接', type: 1 },
    { field_name: '姓名', type: 1 },
  ]
  const { fields: out, skipped } = buildFields({ record: comment, operatorName: '张三', fieldMap: DEFAULT_FIELD_MAP, fields })
  assert.equal(out.日期, formatLocalTime(Date.parse('2026-12-16T02:00:00.000Z')))
  assert.equal(out.视频链接, 'https://www.douyin.com/video/7001')
  assert.deepEqual(skipped, [])
  assert.match(out.日期, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/)
})

test('buildFields：带用量时写「输入 Token」「输出 Token」「Token 合计」三列（只认数字列）；表里没有这几列就静默跳过', () => {
  const tokenFields = [...tableFields, { field_name: '输入 Token', type: 2 }, { field_name: '输出 Token', type: 2 }, { field_name: 'Token 合计', type: 2 }]
  const usage = { input: 6000, output: 250, total: 6250 }
  const withCols = buildFields({ record: comment, operatorName: '张三', fieldMap: DEFAULT_FIELD_MAP, fields: tokenFields, usage })
  assert.deepEqual([withCols.fields['输入 Token'], withCols.fields['输出 Token'], withCols.fields['Token 合计']], [6000, 250, 6250])
  assert.equal(withCols.skipped.includes('inputTokens'), false)
  const withoutCols = buildFields({ record: comment, operatorName: '张三', fieldMap: DEFAULT_FIELD_MAP, fields: tableFields, usage })
  assert.equal('输入 Token' in withoutCols.fields, false)
  assert.equal(withoutCols.skipped.some(role => /Tokens/.test(role)), false, '没有这几列不算「没能写进去」，不报警')
  const noUsage = buildFields({ record: comment, operatorName: '张三', fieldMap: DEFAULT_FIELD_MAP, fields: tokenFields })
  assert.equal('Token 合计' in noUsage.fields, false, '没有用量就不写这三列')
  assert.deepEqual(usageFields(usage, DEFAULT_FIELD_MAP, tokenFields), { '输入 Token': 6000, '输出 Token': 250, 'Token 合计': 6250 })
  assert.deepEqual(usageFields(usage, DEFAULT_FIELD_MAP, [{ field_name: '输入 Token', type: 1 }]), {}, '被建成文本的列不写数字')
  assert.deepEqual(usageFields(null, DEFAULT_FIELD_MAP, tokenFields), {})
})
