import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promptText } from '../lib/prompt.js'

const fine = { operatorName: '张三', ready: true, problem: null, unattended: false }

test('姓名没设置、有人在场：说明这是必须设置的，问一次，告诉模型怎么保存、没回答怎么办', () => {
  const text = promptText({ ...fine, operatorName: '', nameRequired: true })
  assert.match(text, /你的姓名是什么？/, '用户指定的问法要保留')
  assert.match(text, /ask_user_question/)
  assert.match(text, /dy_registry_setup/)
  assert.match(text, /operatorName/)
  assert.match(text, /必须设置/, '要讲清楚姓名是必填项')
  assert.match(text, /不会登记进表格/, '要讲清楚不设置的后果')
  assert.match(text, /下次对话也还会问/, '不能一次不答就算了')
  assert.doesNotMatch(text, /本次会话不再问，先办用户的事；/, '不能给「跳过」留口子')
})

test('子代理、定时任务等没有用户在场的会话：不提问姓名，但知道评论在等姓名', () => {
  const text = promptText({ ...fine, operatorName: '', nameRequired: true, unattended: true })
  assert.doesNotMatch(text, /ask_user_question/)
  assert.doesNotMatch(text, /你的姓名是什么？/)
  assert.match(text, /姓名还没设置/)
  assert.match(text, /不要提问|不问/)
})

test('凭证没配好：说明评论会暂存，以及什么时候、怎么告诉用户', () => {
  const text = promptText({ ...fine, ready: false, blocked: 'secret-missing' })
  assert.match(text, /暂存在本机/)
  assert.match(text, /App ID 和 App Secret/)
  assert.match(text, /dy_registry_setup/)
  assert.doesNotMatch(text, /你的姓名是什么？/, '已经有姓名就别再问')
})

test('有评论没登记成功：让模型告诉用户一次，说明评论没丢、现在怎么重试', () => {
  const slow = promptText({ ...fine, ready: false, blocked: 'feishu-denied', problem: { failed: 3, exhausted: true, kind: 'denied' } })
  assert.match(slow, /3 条评论没登记成功/)
  assert.match(slow, /还在本机/)
  assert.match(slow, /每小时/)
  assert.match(slow, /告诉用户/)
  assert.match(slow, /不再重复/)
  const fast = promptText({ ...fine, ready: false, blocked: 'feishu-error', problem: { failed: 1, exhausted: false, kind: 'retry' } })
  assert.match(fast, /会自动重试/)
  assert.doesNotMatch(fast, /每小时/)
})

test('失败原因按类型说人话', () => {
  const kinds = {
    auth: /不认这组 App ID/,
    denied: /编辑权限/,
    'not-found': /表格的地址/,
    field: /列和预期对不上/,
    retry: /连不上飞书|限流/,
    other: /拒绝了写入/,
  }
  for (const [kind, pattern] of Object.entries(kinds)) {
    assert.match(promptText({ ...fine, ready: false, problem: { failed: 1, exhausted: false, kind } }), pattern)
  }
})

test('一切正常且姓名已设：只说自动登记和补登记，保持简短', () => {
  const text = promptText(fine)
  assert.match(text, /张三/)
  assert.match(text, /自动登记/)
  assert.match(text, /dy_registry_record/)
  assert.doesNotMatch(text, /ask_user_question|没登记成功|暂存/)
  assert.ok(text.length < 220, `正常状态下的提示词应当简短，实际 ${text.length} 字`)
})

test('多个问题同时存在时都要说到（姓名 + 凭证 + 失败）', () => {
  const text = promptText({ operatorName: '', nameRequired: true, ready: false, blocked: 'secret-missing', problem: { failed: 2, exhausted: false, kind: 'retry' }, unattended: false })
  assert.match(text, /你的姓名是什么？/)
  assert.match(text, /暂存在本机/)
  assert.match(text, /2 条评论没登记成功/)
})

test('提示词里不会带出密钥值（哪怕调用方手滑传了进来）', () => {
  const out = promptText({ ...fine, appSecret: 'FAKEsecretForTest0000000000000000' })
  assert.doesNotMatch(out, /FAKEsecretForTest/)
})

test('「写不进表格」的原因不同，提示词的说法也不同，不能一概说成「凭证没配好」', () => {
  // 凭证确实没配：引导去要凭证
  const missing = promptText({ ...fine, ready: false, blocked: 'secret-missing' })
  assert.match(missing, /App ID 和 App Secret/)
  // 凭证已保存、是权限问题：不能再让同事去要一份已经配好的凭证
  const denied = promptText({ ...fine, ready: false, blocked: 'feishu-denied' })
  assert.doesNotMatch(denied, /向其索取|项目负责人给的 App ID/)
  assert.match(denied, /暂存在本机/)
  assert.match(denied, /项目负责人/)
  assert.match(denied, /添加文档应用/)
  assert.match(denied, /不再重复/, '只需要提醒一次')
  // 凭证本身不对：引导核对后重新保存
  const wrong = promptText({ ...fine, ready: false, blocked: 'auth-failed' })
  assert.match(wrong, /不认这组/)
  assert.match(wrong, /dy_registry_setup/)
  // 只是暂时连不上：不用麻烦任何人
  const flaky = promptText({ ...fine, ready: false, blocked: 'feishu-error' })
  assert.match(flaky, /自动重试/)
  assert.doesNotMatch(flaky, /项目负责人/)
})

test('有评论表格里只有前 40 个字、又找不到全文时，让模型在与用户实时对话时告知一次', async () => {
  const { promptText } = await import('../lib/prompt.js')
  const fine = { operatorName: '张三', nameRequired: true, ready: true, blocked: '', problem: null }
  const text = promptText({ ...fine, incomplete: 2 })
  assert.match(text, /现在有 2 条评论在表格里只有前 40 个字/)
  assert.match(text, /抖音插件/)
  assert.match(text, /实时对话时把这件事告诉用户一次/)
  assert.doesNotMatch(promptText({ ...fine, incomplete: 0 }), /只有前 40 个字/)
  assert.doesNotMatch(promptText({ ...fine }), /只有前 40 个字/)
})
