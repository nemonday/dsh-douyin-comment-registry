/**
 * lib/usage.js —— 把模型调用的 token 用量分摊到每条评论上（纯函数；账本是普通对象，可以存进状态文件）。
 *
 * 口径（用户 2026-12-25 定）：一条评论的用量 = 发这条评论的全部过程，也就是
 * 从上一条评论发出（或这一轮对话开始）到这条评论发出之间，模型花掉的 token。
 * 做法：按会话记一本账——
 *   carry  「准备工作」：这一轮里没有发出评论的那些模型调用的用量之和；
 *   step   最近一次模型调用。它发出了评论时，准备工作 + 它自己的用量由它发出的评论平分。
 * 新一轮对话开始时账清零：之前几轮聊别的花的 token，不算到这一轮的评论上。
 * 输入 = 未缓存输入 + 缓存读 + 缓存写；输出 = 模型输出（推理 token 已含在输出里，不重复加）。
 */

export const emptyUsage = () => ({ input: 0, output: 0 })

export const addUsage = (a, b) => ({ input: a.input + b.input, output: a.output + b.output })

/** 给用量加上合计（写表时用） */
export const withTotal = u => ({ input: u.input, output: u.output, total: u.input + u.output })

/** 一次模型调用上报的用量 → { input, output }；形状不对返回 null */
export function readUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const input = Number(usage.inputTokens)
  const output = Number(usage.outputTokens)
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return null
  const cacheRead = Number(usage.cacheReadTokens)
  const cacheWrite = Number(usage.cacheWriteTokens)
  return {
    input: input + (Number.isFinite(cacheRead) && cacheRead > 0 ? cacheRead : 0) + (Number.isFinite(cacheWrite) && cacheWrite > 0 ? cacheWrite : 0),
    output,
  }
}

/** 平摊成 n 份：向下取整，余数依次分给前几份，保证加起来等于总额 */
export function splitUsage(total, n) {
  const count = Math.max(1, Math.floor(n))
  const baseIn = Math.floor(total.input / count)
  const baseOut = Math.floor(total.output / count)
  const extraIn = total.input - baseIn * count
  const extraOut = total.output - baseOut * count
  return Array.from({ length: count }, (_, i) => ({ input: baseIn + (i < extraIn ? 1 : 0), output: baseOut + (i < extraOut ? 1 : 0) }))
}

export function emptySessionUsage(at = 0) {
  return { at, carry: emptyUsage(), step: null }
}

/**
 * 记下一次模型调用。上一步如果没有发出评论，它的用量并入「准备工作」。
 * @returns {boolean} 是否记上了（重复到达或用量形状不对时返回 false）
 */
export function noteStepUsage(session, { seq, usage, at }) {
  const u = readUsage(usage)
  if (!u) return false
  if (session.step && seq !== undefined && seq !== null && session.step.seq === seq) return false
  const prev = session.step
  if (prev && prev.comments === 0) session.carry = addUsage(session.carry, prev.usage)
  session.step = { seq: seq === undefined ? null : seq, at, usage: u, comments: 0, total: null }
  session.at = at
  return true
}

/** 新一轮对话开始：清账。上一轮没发评论的准备工作，不算到这一轮的评论上 */
export function startTurn(session, { at }) {
  session.carry = emptyUsage()
  session.step = null
  session.at = at
}

/**
 * 这一步发出了 count 条评论：准备工作 + 这一步的用量，由这一步发出的所有评论平分。
 * 之后又有评论加入同一步时，份额会重算（见 shares）。
 * @returns {{ first: number, shares: Array<{input:number,output:number}>, stepKey: string | null } | null} first 是这一批第一份的下标
 */
export function joinStep(session, { count = 1, at }) {
  const step = session.step
  if (!step) return null
  if (step.total === null) {
    step.total = addUsage(session.carry, step.usage)
    session.carry = emptyUsage() // 已经归到这一步名下，不再重复累加
  }
  const first = step.comments
  step.comments += Math.max(1, Math.floor(count))
  session.at = at
  return { first, shares: splitUsage(step.total, step.comments), stepKey: step.seq === null ? null : String(step.seq) }
}

/** 这一步目前已发出的评论，各自应分到的用量（重算用） */
export function stepShares(session) {
  const step = session.step
  if (!step || step.total === null || step.comments === 0) return null
  return splitUsage(step.total, step.comments)
}
