/**
 * 用宿主里「真实的」事件实现验一遍监听的约定。
 *
 * 教训（2026-12-25）：v0.2.1 里监听 tools/post-execute 时，不处理就直接返回 undefined、从不调 next。
 * 而宿主的事件是 waterfall 型的：监听不调 next 等于把后面所有环节（含宿主的默认处理）都拦掉，
 * 结果是每一次工具调用都报「Cannot read properties of undefined (reading 'kind')」。
 * 单测里的假宿主发现不了这种错，所以这里直接加载 DSH 自带的 cordis 来跑。
 * 这台机器上没有 DSH（比如在别的环境跑测试）就跳过。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'

const CORDIS = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/cordis/lib/index.js'
const skip = !existsSync(CORDIS)

test('真实的宿主事件实现：挂上本插件的全部监听后，普通工具调用照常通过 tools/post-execute；装完本插件才附话', { skip: skip && '这台机器上没有 DSH 自带的 cordis，跳过' }, async () => {
  const { Context } = await import(CORDIS)
  const { wirePlugin, INSTALL_PROMPT } = await import('../lib/wire.js')
  const ctx = new Context()
  // wirePlugin 只用到宿主的这几个成员；事件（on / waterfall）用的是真实现
  ctx.tools = { register: () => () => {}, guard: () => () => {} }
  ctx.systemPrompt = { section: () => () => {} }
  const registry = {
    status: () => ({ enabled: true }),
    nameGate: () => ({ required: true, hasName: false }),
    capture() {}, noteUsage() {}, start() {}, stop: async () => {},
  }
  const fakeMessage = input => ({ id: 'm', ...input, role: 'user' })
  wirePlugin({ ctx, registry, toolSpecs: [], defineTool: s => s, promptFor: () => '', createUserMessage: fakeMessage })
  const fallback = () => ({ kind: 'accept' }) // 宿主的默认处理（见 dsh-tools 的 postExecute）
  const viaHost = (exec, result) => ctx.waterfall('tools/post-execute', exec, result, fallback)

  // 这正是 v0.2.1 出事的路径：普通工具调用 → waterfall 的结果是 undefined → 宿主读 .kind 时抛错
  for (const exec of [{ name: 'bash', arguments: {} }, { name: 'read', arguments: {} }, { name: 'plugin_manager', arguments: { action: 'list_plugins' } }]) {
    const decision = await viaHost(exec, { value: { ok: true }, isError: false })
    assert.deepEqual({ ...decision }, { kind: 'accept' }, `${exec.name}：不处理时把控制权交回宿主`)
  }
  assert.deepEqual({ ...(await viaHost({ name: 'bash' }, null)) }, { kind: 'accept' }, '结果为空也不拦')

  const decision = await viaHost(
    { name: 'plugin_manager', arguments: { action: 'install_bundle' } },
    { value: { target: 'github:nemonday/dsh-douyin-comment-registry', application: 'applied' }, isError: false },
  )
  assert.equal(decision.kind, 'accept')
  assert.equal(decision.additionalContexts[0].content[0].text, INSTALL_PROMPT, '装完本插件且没姓名：附上「现在就问姓名」')
})
