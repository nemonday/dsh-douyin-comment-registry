import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { wirePlugin, isUnattended, composeSecretResolver, createCredentialAccess, readSecretFile, removeSecretFile, textOutput, SECTION_NAME, COMMENT_TOOLS, nameGuardReason, installPromptDecision, INSTALL_PROMPT } from '../lib/wire.js'

/** 宿主里「缺少必需的服务」时抛的错误；这里用同形的替身 */
class ContextError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolContextUnavailableError'
  }
}

const SECRET = 'FAKEsecretForTest0000000000000000'
const expand = p => p.replace(/^~(?=$|\/)/, process.env.HOME)

function fakeCtx() {
  const ctx = {
    tools: [],
    guards: [],
    sections: [],
    disposers: [],
    services: {},
    handlers: {}, // 事件名 → 监听函数
    listenerOptions: {}, // 事件名 → 每个监听注册时给的选项
    on(name, handler, options) { (ctx.handlers[name] ||= []).push(handler); (ctx.listenerOptions[name] ||= []).push(options); return () => { ctx.handlers[name] = (ctx.handlers[name] || []).filter(h => h !== handler) } },
    get(name) { return ctx.services[name] },
    logger: { info() {}, warn() {}, error() {} },
  }
  ctx.toolsService = {
    register: tool => { ctx.tools.push(tool); return () => {} },
    guard: fn => { ctx.guards.push(fn); return () => { ctx.guards = ctx.guards.filter(g => g !== fn) } },
  }
  return ctx
}

function fakeRegistry({ enabled = true, gate = { required: true, hasName: true } } = {}) {
  const calls = []
  return {
    calls,
    status: () => ({ enabled }),
    nameGate: () => gate,
    start() { calls.push(['start']) },
    stop() { calls.push(['stop']); return Promise.resolve() },
    capture(exec, result) { calls.push(['capture', exec.name, result.value.text]) },
    noteUsage(sessionId, event) { calls.push(['noteUsage', sessionId, event?.type]) },
  }
}

/** 把 wirePlugin 要的宿主形状拼出来：ctx.tools.register / ctx.systemPrompt.section / ctx.effect */
function hostFor(ctx) {
  return {
    tools: { register: ctx.toolsService.register, guard: ctx.toolsService.guard },
    systemPrompt: { section: section => { ctx.sections.push(section); return () => {} } },
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') ctx.disposers.push(dispose); return dispose },
    get: ctx.get.bind(ctx),
    logger: ctx.logger,
    on: ctx.on.bind(ctx),
  }
}

test('wirePlugin：每个工具都经 defineTool 注册并带上无损 JSON 的输出定义；提示词段落关掉变量插值', () => {
  const ctx = fakeCtx()
  const specs = [{ name: 'a', description: '工具 a', parameters: {}, execute: async () => ({}) }, { name: 'b', description: '工具 b', parameters: {}, execute: async () => ({}) }]
  const defined = []
  const promptFor = () => '提示词'
  wirePlugin({ ctx: hostFor(ctx), registry: fakeRegistry(), toolSpecs: specs, defineTool: spec => { defined.push(spec); return spec }, promptFor })
  assert.equal(ctx.tools.length, 2)
  assert.deepEqual(defined.map(s => s.name), ['a', 'b'])
  for (const tool of ctx.tools) {
    assert.equal(tool.output.schema.additionalProperties, true, '显式对象节点必须声明 additionalProperties')
    assert.deepEqual(tool.output.render({}, { a: 1 }), [{ type: 'text', text: '{\n  "a": 1\n}' }])
  }
  assert.equal(ctx.sections.length, 1)
  const section = ctx.sections[0]
  assert.equal(section.name, SECTION_NAME)
  assert.match(section.name, /:/, '段落名要带命名空间，免得和别的插件重名互相覆盖')
  assert.equal(section.interpolate, false, '姓名等用户输入会拼进段落，不能做 {{变量}} 插值')
  assert.equal(typeof section.text, 'function')
  assert.equal(section.text({}), '提示词')
  assert.ok(Number.isFinite(section.order))
})

test('wirePlugin：启用时启动定时扫描，卸载时停掉', async () => {
  const ctx = fakeCtx()
  const registry = fakeRegistry()
  wirePlugin({ ctx: hostFor(ctx), registry, toolSpecs: [], defineTool: s => s, promptFor: () => '' })
  assert.deepEqual(registry.calls, [['start']])
  assert.equal(ctx.disposers.length, 1)
  await ctx.disposers[0]()
  assert.deepEqual(registry.calls, [['start'], ['stop']])
})

test('wirePlugin：插件被禁用时保留工具（方便查状态），但不挂提示词、不启动扫描', () => {
  const ctx = fakeCtx()
  const registry = fakeRegistry({ enabled: false })
  wirePlugin({ ctx: hostFor(ctx), registry, toolSpecs: [{ name: 'a', description: '工具 a', parameters: {}, execute: async () => ({}) }], defineTool: s => s, promptFor: () => '' })
  assert.equal(ctx.tools.length, 1)
  assert.equal(ctx.sections.length, 0)
  assert.deepEqual(registry.calls, [])
})

test('isUnattended：子代理会话和带父会话的会话没有用户在场', () => {
  assert.equal(isUnattended({ session: { header: { origin: 'subagent' } } }), true)
  assert.equal(isUnattended({ session: { header: { parentSession: 's1' } } }), true)
  assert.equal(isUnattended({ session: { header: { origin: 'side' } } }), false)
  assert.equal(isUnattended({ session: { header: {} } }), false)
  assert.equal(isUnattended({}), false)
  assert.equal(isUnattended(undefined), false)
})

test('凭证访问：没有凭证服务时退到环境变量', async t => {
  const ctx = fakeCtx()
  const access = createCredentialAccess({ ctx, credentialRef: name => name, ContextError })
  process.env.DY_TEST_SECRET_XYZ = 'from-env'
  t.after(() => { delete process.env.DY_TEST_SECRET_XYZ })
  assert.equal(await access.resolveSecret('DY_TEST_SECRET_XYZ'), 'from-env')
  assert.equal(await access.resolveSecret('DY_TEST_SECRET_NONE'), undefined)
})

test('凭证访问：有凭证服务时以它为准，每次都重新去取（服务可能比插件晚就绪）', async () => {
  const ctx = fakeCtx()
  const access = createCredentialAccess({ ctx, credentialRef: name => `ref:${name}`, ContextError })
  // 刚创建时服务还没来：只能退到环境变量（这里没有）
  assert.equal(await access.resolveSecret('FEISHU_APP_SECRET'), undefined)
  const calls = []
  ctx.services.credentials = {
    resolve: async ref => { calls.push(['resolve', ref]); return { value: 'stored-value', source: 'file' } },
    set: async (ref, value) => { calls.push(['set', ref, value]) },
  }
  assert.equal(await access.resolveSecret('FEISHU_APP_SECRET'), 'stored-value', '服务后到也要能用')
  await access.storeSecret('FEISHU_APP_SECRET', 'new-value')
  assert.deepEqual(calls, [['resolve', 'ref:FEISHU_APP_SECRET'], ['set', 'ref:FEISHU_APP_SECRET', 'new-value']])
})

test('凭证访问：读凭证库出错时原样抛出，不能吞成「没配置」', async () => {
  const ctx = fakeCtx()
  ctx.services.credentials = { resolve: async () => { throw new Error('EACCES') } }
  const access = createCredentialAccess({ ctx, credentialRef: name => name, ContextError })
  await assert.rejects(access.resolveSecret('FEISHU_APP_SECRET'), /EACCES/)
})

test('凭证访问：没有凭证服务时保存不了，要明确说出缺什么', async () => {
  const ctx = fakeCtx()
  const access = createCredentialAccess({ ctx, credentialRef: name => name, ContextError })
  await assert.rejects(access.storeSecret('FEISHU_APP_SECRET', 'x'), e => e instanceof ContextError && /凭证服务/.test(e.message))
})

test('readSecretFile：读出一行 Secret，支持 ~ 开头的路径；保存后 removeSecretFile 删掉文件', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-registry-secret-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'feishu-secret.txt')
  writeFileSync(file, `  ${SECRET}  \n`)
  const expandTo = home => p => p.replace(/^~(?=$|\/)/, home)
  assert.equal(await readSecretFile(file, { expandHomePath: expand }), SECRET, '两头的空白要去掉')
  assert.equal(await readSecretFile('~/feishu-secret.txt', { expandHomePath: expandTo(dir) }), SECRET, '开头的 ~ 要展开')
  await removeSecretFile('~/feishu-secret.txt', { expandHomePath: expandTo(dir) })
  assert.equal(existsSync(file), false)
  await removeSecretFile(file, { expandHomePath: expand }), '文件已经不在也不报错'
})

test('readSecretFile：文件不存在、太大、内容不像 Secret 都拒绝', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-registry-secret-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const opts = { expandHomePath: expand }
  await assert.rejects(readSecretFile(join(dir, 'nope.txt'), opts), /ENOENT|不存在|找不到/)
  const big = join(dir, 'big.txt')
  writeFileSync(big, 'x'.repeat(600))
  await assert.rejects(readSecretFile(big, opts), /太大/)
  const multi = join(dir, 'multi.txt')
  writeFileSync(multi, 'FEISHU_APP_SECRET: abcdefghijklmnop\nother: 1\n')
  await assert.rejects(readSecretFile(multi, opts), /不像 App Secret/)
  const dirPath = join(dir, 'a-dir')
  mkdirSync(dirPath)
  await assert.rejects(readSecretFile(dirPath, opts), /不是一个文件/)
})

test('textOutput：字符串原样、对象转成带缩进的 JSON', () => {
  assert.deepEqual(textOutput.render({}, '纯文本'), [{ type: 'text', text: '纯文本' }])
  assert.equal(textOutput.schema.type, 'object')
})

test('密钥取用顺序：本机保存过的优先，其次用插件内置的，都没有才算没配置', async () => {
  const BUILT_IN = 'FAKEbuiltinSecret00000000000000000'
  // 本机没存过：用内置的
  let stored
  const resolve = composeSecretResolver({ credentialResolve: async () => stored, literal: BUILT_IN })
  assert.equal(await resolve('FEISHU_APP_SECRET'), BUILT_IN)
  // 本机存过：本机的优先（负责人换了密钥、某人自己重新保存过的时候，以本机为准）
  stored = 'FAKElocalSecret000000000000000000'
  assert.equal(await resolve('FEISHU_APP_SECRET'), stored)
  // 没有内置、本机也没存：undefined
  assert.equal(await composeSecretResolver({ credentialResolve: async () => undefined, literal: '' })('FEISHU_APP_SECRET'), undefined)
})

test('密钥取用顺序：本机凭证库读不了时，有内置的就先用内置的，不要因此停摆', async () => {
  const BUILT_IN = 'FAKEbuiltinSecret00000000000000000'
  const broken = async () => { throw new Error('EACCES') }
  assert.equal(await composeSecretResolver({ credentialResolve: broken, literal: BUILT_IN })('FEISHU_APP_SECRET'), BUILT_IN)
  await assert.rejects(composeSecretResolver({ credentialResolve: broken, literal: '' })('FEISHU_APP_SECRET'), /EACCES/, '没有内置密钥时，读不了就是读不了，要如实报错')
})

test('wirePlugin：监听宿主的 tools/result，每次工具调用结束都交给 registry.capture（用来记下评论全文）；卸载时摘掉监听', async () => {
  const ctx = fakeCtx()
  const registry = fakeRegistry()
  const { effect } = wirePlugin({ ctx: hostFor(ctx), registry, toolSpecs: [{ name: 'a', description: '工具 a', parameters: {}, execute: async () => ({}) }], defineTool: s => s, promptFor: () => '' })
  const handlers = ctx.handlers['tools/result'] ?? []
  assert.equal(handlers.length, 1, '注册了一个 tools/result 监听')
  const exec = { name: 'dy_comment', arguments: { aweme_id: '7001', text: '全文' } }
  handlers[0](exec, { value: { ok: true, text: '全文' }, isError: false })
  assert.deepEqual(registry.calls.at(-1), ['capture', 'dy_comment', '全文'])
  await effect()
  assert.equal((ctx.handlers['tools/result'] ?? []).length, 0, '卸载后监听摘掉')
  assert.deepEqual(registry.calls.at(-1), ['stop'])
})

test('wirePlugin：插件被禁用时不监听工具调用，也不挂守卫', () => {
  const ctx = fakeCtx()
  wirePlugin({ ctx: hostFor(ctx), registry: fakeRegistry({ enabled: false }), toolSpecs: [], defineTool: s => s, promptFor: () => '' })
  assert.equal((ctx.handlers['tools/result'] ?? []).length, 0)
  assert.equal(ctx.guards.length, 0)
})

test('wirePlugin：宿主没有守卫接口时不抛，并记一条警告；nameGuardReason 第二个参数传 null 不抛', async () => {
  const ctx = fakeCtx()
  const warnings = []
  ctx.logger = { info() {}, warn: line => warnings.push(line), error() {} }
  const host = hostFor(ctx)
  host.tools.guard = () => { throw new Error('这个宿主没有 guard') }
  const registry = fakeRegistry({ gate: { required: true, hasName: false } })
  const { effect } = wirePlugin({ ctx: host, registry, toolSpecs: [], defineTool: s => s, promptFor: () => '' })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /姓名守卫/)
  assert.equal(nameGuardReason('dy_comment', null), undefined)
  assert.equal(nameGuardReason('dy_comment', undefined), undefined)
  await effect()
})

test('nameGuardReason：没设置姓名时，拦下会发评论的抖音插件工具；姓名已设置、或不要求姓名、或是别的工具，都不拦', () => {
  const missing = { required: true, hasName: false }
  const ok = { required: true, hasName: true }
  for (const name of COMMENT_TOOLS) {
    const reason = nameGuardReason(name, missing)
    assert.equal(typeof reason, 'string')
    assert.match(reason, /姓名/)
    assert.match(reason, /dy_registry_setup/)
    assert.match(reason, /重新调用/)
    assert.equal(nameGuardReason(name, ok), undefined, `${name}：姓名已设置，不拦`)
  }
  assert.deepEqual([...COMMENT_TOOLS].sort(), ['dy_comment', 'dy_reply', 'dy_reply_round', 'dy_run'])
  assert.equal(nameGuardReason('dy_comment', { required: false, hasName: false }), undefined, '不要求姓名时不拦')
  assert.equal(nameGuardReason('dy_like', missing), undefined, '点赞不是发评论')
  assert.equal(nameGuardReason('dy_thumb', missing), undefined)
  assert.equal(nameGuardReason('bash', missing), undefined)
  assert.equal(nameGuardReason(undefined, missing), undefined)
})

test('wirePlugin：挂上一个工具守卫——没设置姓名时模型一发评论就会被拦下，并被告知该怎么做；姓名设置后放行；卸载时守卫摘掉', async () => {
  const ctx = fakeCtx()
  let gate = { required: true, hasName: false }
  const registry = fakeRegistry()
  registry.nameGate = () => gate
  const { effect } = wirePlugin({ ctx: hostFor(ctx), registry, toolSpecs: [], defineTool: s => s, promptFor: () => '' })
  assert.equal(ctx.guards.length, 1, '注册了一个守卫')
  const denial = ctx.guards[0]({ name: 'dy_comment', arguments: {} })
  assert.match(denial, /先设置.*姓名/)
  assert.match(denial, /先看这个会话里有没有 dy_registry_setup/, '先说没有工具时怎么办，免得问了姓名却存不下来')
  assert.match(denial, /用户自己说的/)
  assert.match(denial, /ask_user_question/)
  assert.match(denial, /没有用户在场/)
  assert.match(denial, /新开一个对话/, '刚装完插件的那个对话里还没有登记工具，要告诉模型怎么办')
  gate = { required: true, hasName: true }
  assert.equal(ctx.guards[0]({ name: 'dy_comment', arguments: {} }), undefined, '设置姓名后放行')
  await effect()
  assert.equal(ctx.guards.length, 0, '卸载后守卫摘掉')
})

const fakeMessage = input => ({ role: 'user', ...input })
const installExec = (action = 'install_bundle', args = {}) => ({ name: 'plugin_manager', arguments: { action, ...args } })
const applied = value => ({ value, isError: false })

test('installPromptDecision：本插件刚被安装 / 重装 / 启用且还没设置姓名 → 在那次工具结果后面附一句「现在就问姓名」', () => {
  const gate = { required: true, hasName: false }
  const results = [
    applied({ stage: 'install', target: 'github:nemonday/dsh-douyin-comment-registry', application: 'applied' }),
    applied({ stage: 'enable', target: 'include:douyin-comment-registry', changed: true, application: 'applied' }),
    applied({ stage: 'bundle', target: 'dsh-douyin-comment-registry', enabled: true, changed: true, application: 'applied' }),
  ]
  for (const action of ['install_bundle', 'set_bundle', 'set_plugin']) {
    for (const result of results) {
      const decision = installPromptDecision(installExec(action), result, { gate, createUserMessage: fakeMessage })
      assert.equal(decision.kind, 'accept', `${action}：不改变原结果`)
      assert.equal(decision.additionalContexts.length, 1)
      assert.equal(decision.additionalContexts[0].role, 'user')
      assert.equal(decision.additionalContexts[0].content[0].text, INSTALL_PROMPT)
      assert.equal(decision.additionalContexts[0].source.form, 'notice')
    }
  }
  assert.match(INSTALL_PROMPT, /姓名/)
  assert.match(INSTALL_PROMPT, /ask_user_question/)
  assert.match(INSTALL_PROMPT, /dy_registry_setup/)
  assert.match(INSTALL_PROMPT, /新开一个对话/)
})

test('installPromptDecision：姓名已设置、不要求姓名、不是在装本插件、没有变化、工具出错、不是插件管理器 → 都不附提示', () => {
  const ok = { gate: { required: true, hasName: true }, createUserMessage: fakeMessage }
  const missing = { gate: { required: true, hasName: false }, createUserMessage: fakeMessage }
  const mine = applied({ stage: 'enable', target: 'include:douyin-comment-registry', changed: true })
  assert.equal(installPromptDecision(installExec('set_plugin'), mine, ok), undefined, '姓名已设置')
  assert.equal(installPromptDecision(installExec('set_plugin'), mine, { gate: { required: false, hasName: false }, createUserMessage: fakeMessage }), undefined)
  assert.equal(installPromptDecision(installExec('set_plugin'), applied({ stage: 'enable', target: 'include:dsh-pet', changed: true }), missing), undefined, '装的是别的插件')
  assert.equal(installPromptDecision(installExec('set_plugin', { enabled: false }), applied({ stage: 'enable', target: 'include:douyin-comment-registry', changed: true }), missing), undefined, '是停用不是启用')
  assert.equal(installPromptDecision(installExec('set_plugin'), applied({ stage: 'enable', target: 'include:douyin-comment-registry', changed: false }), missing), undefined, '没有变化')
  assert.equal(installPromptDecision(installExec('set_plugin'), { value: mine.value, isError: true }, missing), undefined, '工具出错')
  assert.equal(installPromptDecision(installExec('list_plugins'), applied({ entries: [{ entryId: 'include:douyin-comment-registry' }] }), missing), undefined, '只是列一下')
  assert.equal(installPromptDecision({ name: 'bash', arguments: {} }, mine, missing), undefined)
  assert.equal(installPromptDecision(installExec('install_bundle'), { value: undefined, isError: false }, missing), undefined)
  assert.equal(installPromptDecision(undefined, undefined, missing), undefined)
})

test('wirePlugin：监听 tools/post-execute，插件管理器装好本插件后附上「现在就问姓名」；监听里不往外抛异常', async () => {
  const ctx = fakeCtx()
  const registry = fakeRegistry({ gate: { required: true, hasName: false } })
  const { effect } = wirePlugin({ ctx: hostFor(ctx), registry, toolSpecs: [], defineTool: s => s, promptFor: () => '', createUserMessage: fakeMessage })
  const handlers = ctx.handlers['tools/post-execute'] ?? []
  assert.equal(handlers.length, 1)
  const decision = handlers[0](installExec('install_bundle'), applied({ target: 'github:nemonday/dsh-douyin-comment-registry', application: 'applied' }))
  assert.equal(decision.additionalContexts[0].content[0].text, INSTALL_PROMPT)
  assert.equal(handlers[0](installExec('install_bundle'), null, () => '交回宿主'), '交回宿主', '结果为空也不抛，并把控制权交回宿主（waterfall 型事件：不调 next 就会拦掉后面所有环节）')
  assert.equal(handlers[0]({ name: 'bash' }, applied({ ok: true }), () => '交回宿主'), '交回宿主', '不处理的工具调用必须放行')
  assert.equal(handlers[0]({ name: 'bash' }, { get value() { throw new Error('坏结果') } }, () => '交回宿主'), '交回宿主', '监听里出了异常也放行')
  await effect()
  assert.equal((ctx.handlers['tools/post-execute'] ?? []).length, 0, '卸载后摘掉')
})

test('wirePlugin：全局监听会话事件，交给 registry.noteUsage 记 token 用量；卸载时摘掉', async () => {
  const ctx = fakeCtx()
  const registry = fakeRegistry({ gate: { required: true, hasName: true } })
  const { effect } = wirePlugin({ ctx: hostFor(ctx), registry, toolSpecs: [], defineTool: s => s, promptFor: () => '' })
  const handlers = ctx.handlers['session/event'] ?? []
  assert.equal(handlers.length, 1, '注册了一个 session/event 监听')
  assert.equal(ctx.listenerOptions['session/event']?.[0]?.global, true, '要全局：所有会话（含子代理、后台）的用量都要记')
  handlers[0]({ id: 's1' }, { type: 'assistant/message', seq: 3, data: { usage: { inputTokens: 10, outputTokens: 2 } } })
  assert.deepEqual(registry.calls.at(-1), ['noteUsage', 's1', 'assistant/message'])
  handlers[0](null, null)
  assert.equal(registry.calls.at(-1)[0], 'noteUsage', '会话或事件为空也照样交给登记表自己判断，不在这里抛')
  await effect()
  assert.equal((ctx.handlers['session/event'] ?? []).length, 0, '卸载后监听摘掉')
})
