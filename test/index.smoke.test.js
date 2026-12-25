/**
 * index.js 的冒烟测试：lib/ 里的单测都不会加载 index.js，而 DSH 加载插件时跑的正是它。
 * 这里把宿主的三个包换成同形的替身，真的 import 一次 index.js、真的调一次 apply，
 * 确认「把宿主的东西拼起来」这一步没有低级错误（比如用了没引入的函数——2026-12-17 出过一次）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 宿主的三个包在测试环境里不存在：换成只含 index.js 用到的导出的替身 */
const stubs = {
  '@deepseek-ai/dsh-tools': `
    export const defineTool = spec => spec
    export class ToolArgsError extends Error { constructor(violations) { super(Array.isArray(violations) ? violations.join('；') : String(violations)); this.name = 'ToolArgsError' } }
    export class ToolContextUnavailableError extends Error { constructor(message) { super(message); this.name = 'ToolContextUnavailableError' } }
  `,
  '@deepseek-ai/dsh-credentials': 'export const credentialRef = name => name\n',
  '@deepseek-ai/dsh-home-paths': 'export const dshPath = (...parts) => parts.join("/")\nexport const expandHomePath = p => p\n',
  '@deepseek-ai/dsh-llm': 'export const createUserMessage = input => Object.freeze({ id: "m-test", ...input, role: "user" })\n',
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    // 只拦 index.js 对这三个包的引入，别处照常
    if (Object.hasOwn(stubs, specifier) && context.parentURL === new URL('../index.js', import.meta.url).href) {
      return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const plugin = await import('../index.js')

function fakeCtx() {
  const ctx = {
    tools: [],
    sections: [],
    disposers: [],
    handlers: {},
    on(name, handler) { (ctx.handlers[name] ||= []).push(handler); return () => { ctx.handlers[name] = (ctx.handlers[name] || []).filter(h => h !== handler) } },
    logger: { info() {}, warn() {}, error() {} },
  }
  ctx.guards = []
  ctx.host = {
    tools: {
      register: tool => { ctx.tools.push(tool); return () => {} },
      guard: fn => { ctx.guards.push(fn); return () => { ctx.guards = ctx.guards.filter(g => g !== fn) } },
    },
    systemPrompt: { section: section => { ctx.sections.push(section); return () => {} } },
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') ctx.disposers.push(dispose); return dispose },
    get: () => undefined, // 测试环境里没有凭证服务等宿主服务
    logger: ctx.logger,
    on: ctx.on.bind(ctx),
  }
  return ctx
}

/** 递归确认对象里没有值为 undefined 的字段：DSH 要求工具返回值是无损 JSON */
function assertLossless(value, path = '$') {
  if (value === null) return
  if (Array.isArray(value)) return value.forEach((item, i) => assertLossless(item, `${path}[${i}]`))
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      assert.notEqual(item, undefined, `${path}.${key} 的值是 undefined`)
      assertLossless(item, `${path}.${key}`)
    }
  }
}

const tempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-index-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('index.js：真的加载一次、调一次 apply——三个工具注册上、监听 tools/result、不抛错', async t => {
  const dir = tempDir(t)
  const ctx = fakeCtx()
  const ledgerFile = join(dir, 'douyin-duty', 'ledger.json')
  const stateFile = join(dir, 'state.json')
  assert.doesNotThrow(() => plugin.apply(ctx.host, {
    stateFile,
    ledgerFile,
    tableId: 'tblTest',
    appId: 'cli_test',
    appSecret: 'FAKEsecretForTest0000000000000000',
    dryRun: true,
    pollSeconds: 3600,
  }))
  assert.deepEqual(ctx.tools.map(tool => tool.name).sort(), ['dy_registry_record', 'dy_registry_setup', 'dy_registry_status'])
  assert.equal(ctx.sections.length, 1, '挂了一段系统提示词')
  assert.equal((ctx.handlers['tools/result'] ?? []).length, 1, '注册了对 tools/result 的监听')
  assert.equal(ctx.guards.length, 1, '挂上了姓名守卫')
  assert.equal((ctx.handlers['session/event'] ?? []).length, 1, '全局监听会话事件（记 token 用量）')
  ctx.handlers['session/event'][0]({ id: 's1' }, { type: 'assistant/message', seq: 1, data: { usage: { inputTokens: 12, outputTokens: 3 } } })
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).usage.s1.step.usage.input, 12, '用量记进了状态文件')
  const denial = ctx.guards[0]({ name: 'dy_comment', arguments: {} })
  assert.match(denial, /先设置姓名/, '没设置姓名（测试环境里状态文件是新的）：发评论被拦下')
  assert.equal(ctx.guards[0]({ name: 'dy_like', arguments: {} }), undefined)
  // 插件管理器刚把本插件装好：在它的结果后面附一句「现在就问姓名」
  const post = (ctx.handlers['tools/post-execute'] ?? [])[0]
  assert.equal(typeof post, 'function', '监听了 tools/post-execute')
  const decision = post({ name: 'plugin_manager', arguments: { action: 'install_bundle' } }, { value: { target: 'github:nemonday/dsh-douyin-comment-registry', application: 'applied' }, isError: false })
  assert.equal(decision.kind, 'accept')
  assert.match(decision.additionalContexts[0].content[0].text, /姓名/)
  assert.equal(decision.additionalContexts[0].role, 'user')
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(decision.additionalContexts[0])), '附给模型的消息是合法 JSON')

  // 测试里不联网（自检会去换令牌）
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('测试里不联网') }
  t.after(() => { globalThis.fetch = realFetch })
  // 模型发了评论、宿主派发工具结果 → 完整正文记进状态文件
  const full = `${'这期讲得细，'.repeat(10)}完整正文`
  // 被拦下后，模型用真的 dy_registry_setup 存了姓名 → 守卫放行（走通整条链）
  const setup = ctx.tools.find(tool => tool.name === 'dy_registry_setup')
  const saved = await setup.execute({ operatorName: '张三' }, {})
  assert.equal(saved.ok, true)
  assert.equal(saved.operatorName, '张三')
  assert.equal(ctx.guards[0]({ name: 'dy_comment', arguments: {} }), undefined, '设置姓名后放行')
  ctx.handlers['tools/result'][0](
    { name: 'dy_comment', arguments: { aweme_id: 'https://www.douyin.com/video/7001234567890', text: full } },
    { value: { ok: true, text: full }, isError: false },
  )
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).captures.map(c => [c.awemeId, c.text]), [['7001234567890', full]])
})

test('index.js：状态工具返回的是无损 JSON，并且带着「监听通没通」的自检信息', async t => {
  const dir = tempDir(t)
  const ctx = fakeCtx()
  plugin.apply(ctx.host, {
    stateFile: join(dir, 'state.json'),
    ledgerFile: join(dir, 'douyin-duty', 'ledger.json'),
    tableId: 'tblTest',
    appId: 'cli_test',
    appSecret: 'FAKEsecretForTest0000000000000000',
    dryRun: true,
    pollSeconds: 3600,
  })
  ctx.handlers['tools/result'][0]({ name: 'dy_like', arguments: {} }, { value: { ok: true }, isError: false })
  // 测试里不联网：自检时换令牌会失败，状态照样要能正常返回
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('测试里不联网') }
  t.after(() => { globalThis.fetch = realFetch })
  const status = ctx.tools.find(tool => tool.name === 'dy_registry_status')
  const out = await status.execute({}, {})
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(out)), '能原样序列化成 JSON')
  assertLossless(out)
  assert.equal(out.fullTextWatch['收到过的工具调用次数'], 1)
  assert.deepEqual(out.fullTextWatch['最近一次'], { 工具: 'dy_like', 出错: false, 带结果: true, 参数名: [] })
  assert.ok(!JSON.stringify(out).includes('FAKEsecret'), '不泄露密钥')
})

test('index.js：Config 里有新增的配置项，默认值与 lib/config.js 一致', () => {
  const defaults = plugin.Config({})
  assert.equal(defaults.fullTextRetryMs, 86_400_000)
  assert.equal(plugin.Config({ fullTextRetryMs: 5000 }).fullTextRetryMs, 5000)
  assert.equal(defaults.appSecret, '')
})
