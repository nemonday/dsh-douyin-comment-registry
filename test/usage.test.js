import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyUsage, readUsage, addUsage, splitUsage, emptySessionUsage, noteStepUsage, startTurn, joinStep, withTotal } from '../lib/usage.js'

test('readUsage：输入 = 未缓存输入 + 缓存读 + 缓存写，输出 = 输出；形状不对返回 null', () => {
  assert.deepEqual(readUsage({ inputTokens: 100, outputTokens: 20 }), { input: 100, output: 20 })
  assert.deepEqual(readUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 5, reasoningTokens: 7 }), { input: 135, output: 20 }, '缓存读写也算输入；推理 token 已含在输出里，不重复加')
  assert.equal(readUsage(undefined), null)
  assert.equal(readUsage({}), null)
  assert.equal(readUsage({ inputTokens: 'x', outputTokens: 1 }), null)
  assert.equal(readUsage(null), null)
})

test('splitUsage：平摊成 n 份，加起来等于总额；余数分给前几份', () => {
  assert.deepEqual(splitUsage({ input: 10, output: 3 }, 1), [{ input: 10, output: 3 }])
  assert.deepEqual(splitUsage({ input: 10, output: 3 }, 2), [{ input: 5, output: 2 }, { input: 5, output: 1 }])
  assert.deepEqual(splitUsage({ input: 10, output: 0 }, 3), [{ input: 4, output: 0 }, { input: 3, output: 0 }, { input: 3, output: 0 }])
  assert.deepEqual(withTotal({ input: 5, output: 2 }), { input: 5, output: 2, total: 7 })
})

test('按会话记账：准备工作累加，发评论那一步连同准备工作一起归给评论', () => {
  const s = emptySessionUsage()
  const at = 1000
  // 这一轮：先搜视频（一次调用）、再看视频（一次调用）——都没发评论，算准备工作
  assert.equal(noteStepUsage(s, { seq: 1, usage: { inputTokens: 1000, outputTokens: 50 }, at }), true)
  assert.equal(noteStepUsage(s, { seq: 2, usage: { inputTokens: 2000, outputTokens: 80 }, at }), true)
  assert.deepEqual(s.carry, { input: 1000, output: 50 }, '第一步的用量进了准备工作')
  // 发评论那一步
  noteStepUsage(s, { seq: 3, usage: { inputTokens: 3000, outputTokens: 120 }, at })
  const joined = joinStep(s, { count: 1, at })
  assert.deepEqual(joined.shares, [{ input: 6000, output: 250 }], '1000+2000+3000 / 50+80+120')
  assert.equal(joined.first, 0)
  assert.equal(joined.stepKey, '3')
  assert.deepEqual(s.carry, { input: 0, output: 0 }, '准备工作已经归给这条评论，不再重复累加')
  // 这一步之后模型又调了一次（收尾），下一轮开始前不该算到任何评论上
  noteStepUsage(s, { seq: 4, usage: { inputTokens: 4000, outputTokens: 30 }, at })
  assert.deepEqual(s.carry, { input: 0, output: 0 }, '上一步发过评论：它的用量不再进准备工作')
  startTurn(s, { at })
  assert.deepEqual(s.carry, { input: 0, output: 0 })
  assert.equal(s.step, null)
})

test('按会话记账：新一轮对话开始时清零——之前几轮的用量不算到这轮的评论上', () => {
  const s = emptySessionUsage()
  noteStepUsage(s, { seq: 1, usage: { inputTokens: 9000, outputTokens: 900 }, at: 1 })
  noteStepUsage(s, { seq: 2, usage: { inputTokens: 900, outputTokens: 90 }, at: 2 })
  startTurn(s, { at: 3 })
  noteStepUsage(s, { seq: 3, usage: { inputTokens: 500, outputTokens: 40 }, at: 3 })
  const joined = joinStep(s, { count: 1, at: 3 })
  assert.deepEqual(joined.shares, [{ input: 500, output: 40 }], '只算这一轮')
})

test('按会话记账：同一次调用重复到达不重复累加；没有 seq 时无法判重，照常累加', () => {
  const s = emptySessionUsage()
  noteStepUsage(s, { seq: 7, usage: { inputTokens: 100, outputTokens: 10 }, at: 1 })
  assert.equal(noteStepUsage(s, { seq: 7, usage: { inputTokens: 100, outputTokens: 10 }, at: 2 }), false)
  assert.deepEqual(joinStep(s, { count: 1, at: 2 }).shares, [{ input: 100, output: 10 }])
  noteStepUsage(s, { seq: undefined, usage: { inputTokens: 1, outputTokens: 1 }, at: 3 })
  noteStepUsage(s, { seq: undefined, usage: { inputTokens: 1, outputTokens: 1 }, at: 4 })
  assert.deepEqual(joinStep(s, { count: 1, at: 4 }).shares, [{ input: 2, output: 2 }])
  assert.equal(noteStepUsage(s, { seq: 9, usage: { inputTokens: 'bad', outputTokens: 1 }, at: 5 }), false, '形状不对的用量不记')
})

test('同一步发出多条评论：平分，后来的一条到了之后前面几条的份额跟着变', () => {
  const s = emptySessionUsage()
  noteStepUsage(s, { seq: 1, usage: { inputTokens: 100, outputTokens: 10 }, at: 1 })
  noteStepUsage(s, { seq: 2, usage: { inputTokens: 50, outputTokens: 5 }, at: 2 })
  const first = joinStep(s, { count: 1, at: 2 })
  assert.deepEqual(first.shares, [{ input: 150, output: 15 }])
  const second = joinStep(s, { count: 1, at: 3 })
  assert.equal(second.first, 1)
  assert.deepEqual(second.shares, [{ input: 75, output: 8 }, { input: 75, output: 7 }], '两条平分，余数给第一条')
})

test('一步里一次发出一整轮（若干条）：按条数平分', () => {
  const s = emptySessionUsage()
  noteStepUsage(s, { seq: 1, usage: { inputTokens: 900, outputTokens: 90 }, at: 1 })
  const joined = joinStep(s, { count: 3, at: 1 })
  assert.deepEqual(joined.shares, [{ input: 300, output: 30 }, { input: 300, output: 30 }, { input: 300, output: 30 }])
  assert.equal(joined.first, 0)
})

test('还没有任何模型调用就发来评论：没有用量可分', () => {
  const s = emptySessionUsage()
  assert.equal(joinStep(s, { count: 1, at: 1 }), null)
})

test('addUsage / emptyUsage', () => {
  assert.deepEqual(addUsage(emptyUsage(), { input: 2, output: 3 }), { input: 2, output: 3 })
})
