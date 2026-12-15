import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createStateStore, defaultState } from '../lib/state.js'

function tempFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dy-registry-state-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'state.json')
}

test('文件不存在时 load 返回默认状态', t => {
  const store = createStateStore(tempFile(t))
  assert.deepEqual(store.load(), defaultState())
})

test('save 原子写入，load 读回一致，目录不存在会自动创建', t => {
  const file = join(tempFile(t), 'nested', 'state.json')
  const store = createStateStore(file)
  const state = defaultState()
  state.operatorName = '张三'
  state.records['comment|a|1'] = { status: 'synced', recordId: 'rec1', name: '张三' }
  store.save(state)
  assert.deepEqual(store.load(), state)
  assert.equal(readFileSync(file, 'utf8').endsWith('\n'), true)
  assert.deepEqual(readdirSync(join(file, '..')), ['state.json'], '不留临时文件')
})

test('文件损坏时 load 回到默认状态而不是抛错', t => {
  const file = tempFile(t)
  writeFileSync(file, '{ 坏掉')
  assert.deepEqual(createStateStore(file).load(), defaultState())
})

test('loadResult：能区分「文件损坏」和「本来就没有」，坏文件原样保留在磁盘上', t => {
  const file = tempFile(t)
  const store = createStateStore(file)
  assert.deepEqual(store.loadResult(), { state: defaultState(), corrupt: false }, '文件不存在不算损坏')
  writeFileSync(file, '{ 坏掉')
  const result = store.loadResult()
  assert.equal(result.corrupt, true)
  assert.deepEqual(result.state, defaultState())
  assert.equal(readFileSync(file, 'utf8'), '{ 坏掉', 'loadResult 自己不改磁盘，交给调用方处理')
})
