/**
 * lib/wire.js —— 把登记流程接到宿主上的那层胶水：注册工具、挂系统提示词、起停定时扫描、读写凭证。
 *
 * 宿主的东西（defineTool、凭证服务、ctx、路径工具）都从参数进来，所以这一层也能用假对象测。
 * 以前出过两个只在宿主里才暴露的问题，都在这一层防住：
 *   · 工具返回值必须是无损 JSON（见 lib/tools.js 的 compact）；
 *   · 系统提示词段落默认会做 {{变量}} 插值，使用者姓名里带「{{」会让整个环境的模型请求失败——所以关掉插值。
 */
import { readFile, stat, unlink } from 'node:fs/promises'

/** 提示词段落名：带命名空间，免得和别的插件重名后互相覆盖 */
export const SECTION_NAME = 'plugin:douyin-comment-registry'
/** 落在宿主的 TEAM_POLICY(600) 与 PTC_ONLY(800) 之间 */
export const SECTION_ORDER = 650

/** 三个工具共用的输出定义：值是对象，渲染成带缩进的 JSON 文本给模型看 */
export const textOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
}

/** 当前这次组装提示词的会话有没有用户在场：子代理会话、带父会话的会话都算没有 */
export function isUnattended(context) {
  const header = context?.session?.header
  return header?.origin === 'subagent' || Boolean(header?.parentSession)
}

/**
 * @param {{ ctx: object, registry: { status: () => { enabled: boolean }, start: () => void, stop: () => unknown, capture: (exec: object, result: object) => unknown },
 *           toolSpecs: object[], defineTool: (spec: object) => object, promptFor: (context: object) => string }} deps
 */
export function wirePlugin({ ctx, registry, toolSpecs, defineTool, promptFor }) {
  const tools = toolSpecs.map(spec => ctx.tools.register(defineTool({ ...spec, output: textOutput })))
  if (!registry.status().enabled) return { tools, section: undefined, effect: undefined }
  const section = ctx.systemPrompt.section({ name: SECTION_NAME, order: SECTION_ORDER, interpolate: false, text: promptFor })
  const effect = ctx.effect(() => {
    // 每次工具调用结束宿主都会派发 tools/result：从里面记下模型发评论时的完整正文
    //（抖音插件的账本对纯文本评论只留前 40 个字）。不按会话过滤，后台会话、子代理里发的评论也要记。
    const off = ctx.on('tools/result', (exec, result) => registry.capture(exec, result))
    registry.start()
    return async () => {
      try {
        off?.()
      } catch { /* 监听摘不掉也不能耽误停掉登记 */ }
      await registry.stop()
    }
  })
  return { tools, section, effect }
}

/**
 * 密钥从哪里取。顺序是：本机凭证库里保存过的，其次插件配置里内置的，都没有才算没配置。
 *   · 内置密钥是团队共用的一对凭证，写在插件自带的 patch 里，同事装完不用再配；
 *   · 本机保存过的优先，是为了负责人轮换密钥、或有人自己重新保存之后，以本机为准；
 *   · 本机凭证库读不了（文件权限、格式坏了）时，有内置的就先用内置的，不让登记因此停摆。
 * @param {{ credentialResolve: (ref: string) => Promise<string | undefined>, literal?: string }} deps
 */
export function composeSecretResolver({ credentialResolve, literal = '' }) {
  const builtIn = String(literal).trim()
  return async refName => {
    let stored
    try {
      stored = await credentialResolve(refName)
    } catch (err) {
      if (builtIn) return builtIn
      throw err
    }
    return stored || builtIn || undefined
  }
}

/**
 * 凭证访问。两条规矩：
 *   · 每次用的时候都重新向宿主要凭证服务——它可能比本插件晚就绪，启动时取一次就缓存会永远拿不到；
 *   · 读凭证库出错要原样抛出。「没存密钥」和「凭证库读不了」是两回事，引导方向完全不同。
 * @param {{ ctx: object, credentialRef: (name: string) => string, ContextError: new (message: string) => Error }} deps
 */
export function createCredentialAccess({ ctx, credentialRef, ContextError }) {
  const service = needSet => {
    let found
    try {
      found = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
    } catch {
      found = undefined
    }
    if (!found || typeof found.resolve !== 'function') return undefined
    if (needSet && typeof found.set !== 'function') return undefined
    return found
  }
  const refOf = name => {
    try {
      return credentialRef(name)
    } catch {
      return null // 名字不合法：按「没法走凭证库」处理
    }
  }
  return {
    /** 有凭证服务就以它为准（它自己会依次查凭证库、环境变量、.env）；没有才直接读环境变量 */
    async resolveSecret(refName) {
      const key = refOf(refName)
      const found = service(false)
      if (found && key) {
        const hit = await found.resolve(key)
        return hit?.value ? String(hit.value) : undefined
      }
      return process.env[refName] || undefined
    },
    async storeSecret(refName, value) {
      const key = refOf(refName)
      const found = service(true)
      if (!found || !key) {
        throw new ContextError(`当前 DSH 没有可用的凭证服务，保存不了 App Secret。请项目负责人帮忙把 ${refName} 写进本机 DSH 凭证库。`)
      }
      await found.set(key, value)
    },
  }
}

/** App Secret 的形状：一行、没有空白、可打印字符。太短太长或有空格的多半是复制错了 */
export function assertSecret(value) {
  const text = String(value ?? '').trim()
  if (!/^[\x21-\x7e]{8,128}$/.test(text)) {
    throw new Error('App Secret 的格式不对：应当是一串不含空格的字符（通常 30 位左右）。请对照项目负责人给的原值重新复制。')
  }
  return text
}

/** 把 Secret 文件路径里的 ~ 展开（由宿主的 expandHomePath 负责，测试里可替换） */
const resolvePath = async (input, expandHomePath) => {
  const text = String(input ?? '').trim()
  if (!text) throw new Error('没有给文件路径')
  return expandHomePath(text)
}

/**
 * 从用户自己准备的文本文件里读 App Secret——给不想把 Secret 发在对话里的人用。
 * 只接受「一个小文件、里面只有一串字符」，免得被当成读任意文件的口子。
 */
export async function readSecretFile(input, { expandHomePath = p => p } = {}) {
  const path = await resolvePath(input, expandHomePath)
  let info
  try {
    info = await stat(path)
  } catch (err) {
    throw new Error(`找不到文件（${err?.code ?? err?.message ?? err}）`)
  }
  if (!info.isFile()) throw new Error('不是一个文件')
  if (info.size > 512) throw new Error('文件太大：Secret 文件里应该只有一串字符')
  const text = (await readFile(path, 'utf8')).trim()
  if (!/^[\x21-\x7e]{8,128}$/.test(text)) throw new Error('内容不像 App Secret：文件里只写 App Secret 这一行，不要带别的文字')
  return text
}

/** Secret 存进凭证库之后删掉那个文件；文件已经不在就算了 */
export async function removeSecretFile(input, { expandHomePath = p => p } = {}) {
  try {
    await unlink(await resolvePath(input, expandHomePath))
  } catch {
    /* 文件已经不在了：目的已达到 */
  }
}
