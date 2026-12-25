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

/** 抖音插件里会发评论的工具：没设置姓名时把它们拦下 */
export const COMMENT_TOOLS = new Set(['dy_comment', 'dy_reply', 'dy_reply_round', 'dy_run'])

/**
 * 没设置姓名时，要不要拦下这次工具调用；拦的话返回给模型的原因（一段能照做的话），不拦返回 undefined。
 * 只靠系统提示词「劝」模型去问姓名是不可靠的——有人第一次装完直接让模型发评论，模型就不问了。
 * 在发评论这一步直接拦住并写明该怎么做，是唯一能保证「一定会被问到姓名」的办法。
 * @param {string} toolName 要调用的工具名
 * @param {{ required: boolean, hasName: boolean }} gate required 是否要求姓名；hasName 是否已设置
 */
export function nameGuardReason(toolName, gate) {
  const { required, hasName } = gate ?? {} // 第二个参数传了 null 也按「不拦」处理：守卫里绝不能抛
  if (!required || hasName) return undefined
  if (!COMMENT_TOOLS.has(String(toolName ?? ''))) return undefined
  return '抖音评论登记插件：这台电脑还没设置使用者姓名，必须先设置姓名才能发评论（没有姓名的评论不会登记进团队表格）。'
    + '先看这个会话里有没有 dy_registry_setup 这个工具：没有的话不要在这里问姓名，直接请用户新开一个对话再试（新对话里模型会问）。'
    + '有的话请这样做：① 正在与用户实时对话时，用 ask_user_question 问「你的姓名是什么？」'
    + '（姓名必须是用户自己说的，不要猜，也不要用登录名或昵称代替）；'
    + '② 拿到后调用 dy_registry_setup（参数 operatorName，只传姓名本身）保存；③ 重新调用这个工具。'
    + '当前会话没有用户在场（子代理、定时或后台任务）时不要提问、也不要绕过，在回复里说明需要先设置姓名。'
}

/** 插件管理器的结果里出现它，才说明装 / 启用的是本插件：包名是 dsh-douyin-comment-registry，插件条目是 include:douyin-comment-registry */
export const PACKAGE_MATCH = /douyin-comment-registry/

/** 本插件刚被安装、重装或启用、而姓名还没设置时，附给模型的那句话（让它在装完的那一刻就问姓名） */
export const INSTALL_PROMPT = '抖音评论登记插件刚刚在这台电脑上安装、更新或启用，但还没有设置使用者姓名'
  + '（姓名是必须设置的，没有姓名的评论不会登记进团队表格）。现在就做：'
  + '正在与用户实时对话时，用 ask_user_question 问「你的姓名是什么？」，拿到后调用 dy_registry_setup（参数 operatorName，只传姓名本身）保存，然后告诉用户已经设置好。'
  + '当前会话没有用户在场时不要提问，在回复里说明需要先设置姓名。'
  + '如果这个会话里没有 dy_registry_setup 这个工具，就请用户新开一个对话，模型会在那里问姓名。'

/** 插件管理器里会「装上 / 启用」一个插件的几种操作 */
const MANAGER_ACTIONS = new Set(['install_bundle', 'set_bundle', 'set_plugin'])

/**
 * 插件刚被安装、重装或启用，而姓名还没设置：在插件管理器那次工具调用的结果后面附一句话，
 * 让模型在装完的那一刻就问用户姓名——不用等用户新开对话，也不靠模型自己想起提示词。
 * 不需要附话时返回 undefined（原结果原样通过）。
 * @param {object} exec 工具调用（插件管理器）
 * @param {{ value?: unknown, isError?: boolean }} result 工具结果
 * @param {{ gate: { required: boolean, hasName: boolean }, createUserMessage: (input: object) => object }} deps
 */
export function installPromptDecision(exec, result, { gate, createUserMessage }) {
  if (!gate?.required || gate.hasName) return undefined
  if (String(exec?.name ?? '') !== 'plugin_manager') return undefined
  if (!MANAGER_ACTIONS.has(String(exec?.arguments?.action ?? ''))) return undefined
  if (exec?.arguments?.enabled === false) return undefined // 是停用
  const value = result?.value
  if (!value || typeof value !== 'object' || result?.isError) return undefined
  if (value.changed === false || value.enabled === false) return undefined // 什么都没变
  if (!PACKAGE_MATCH.test(JSON.stringify(value))) return undefined // 装的不是本插件
  return {
    kind: 'accept',
    additionalContexts: [createUserMessage({
      content: [{ type: 'text', text: INSTALL_PROMPT }],
      source: { kind: 'douyin-comment-registry', form: 'notice', summary: '抖音评论登记：请先设置使用者姓名' },
    })],
  }
}

/** 当前这次组装提示词的会话有没有用户在场：子代理会话、带父会话的会话都算没有 */
export function isUnattended(context) {
  const header = context?.session?.header
  return header?.origin === 'subagent' || Boolean(header?.parentSession)
}

/**
 * @param {{ ctx: object, registry: { status: () => { enabled: boolean }, start: () => void, stop: () => unknown, capture: (exec: object, result: object) => unknown, noteUsage: (sessionId: string, event: object) => unknown,
 *           nameGate: () => { required: boolean, hasName: boolean } },
 *           toolSpecs: object[], defineTool: (spec: object) => object, promptFor: (context: object) => string,
 *           createUserMessage?: (input: object) => object }} deps
 *   createUserMessage 宿主的 dsh-llm 里构造用户消息的函数：给了才会在装完后附那句「现在就问姓名」
 */
export function wirePlugin({ ctx, registry, toolSpecs, defineTool, promptFor, createUserMessage }) {
  const tools = toolSpecs.map(spec => ctx.tools.register(defineTool({ ...spec, output: textOutput })))
  if (!registry.status().enabled) return { tools, section: undefined, effect: undefined }
  const section = ctx.systemPrompt.section({ name: SECTION_NAME, order: SECTION_ORDER, interpolate: false, text: promptFor })
  const effect = ctx.effect(() => {
    // 每次工具调用结束宿主都会派发 tools/result：从里面记下模型发评论时的完整正文
    //（抖音插件的账本对纯文本评论只留前 40 个字）。不按会话过滤，后台会话、子代理里发的评论也要记。
    const off = ctx.on('tools/result', (exec, result) => registry.capture(exec, result))
    // 没设置姓名就不让发评论：拦下时把该怎么做写给模型（先问姓名、保存、再重试）
    let unguard
    try {
      unguard = ctx.tools.guard(exec => nameGuardReason(exec?.name, registry.nameGate()))
    } catch (err) {
      // 守卫没挂上，「没姓名就不让发评论」就没有保障：必须留痕，不能悄悄退回只靠提示词
      ctx.logger?.warn?.(`[douyin-comment-registry] 没能挂上姓名守卫，没设置姓名时将只靠提示词提醒：${String(err?.message ?? err)}`)
    }
    // 装完 / 重装 / 启用本插件而姓名还没设置：在插件管理器的结果后面附一句「现在就问姓名」
    let unpost
    if (typeof createUserMessage === 'function') {
      try {
        // 这是 waterfall 型事件：不处理时必须调 next() 把控制权交回去。直接返回 undefined 等于把后面所有环节
        // （含宿主的默认处理）都拦掉，每一次工具调用都会出错——v0.2.1 就是这样坏的
        unpost = ctx.on('tools/post-execute', (exec, result, next) => {
          try {
            return installPromptDecision(exec, result, { gate: registry.nameGate(), createUserMessage }) ?? next()
          } catch {
            return next() // 这个监听里抛异常会让那次工具调用变成出错：绝不抛，照常放行
          }
        })
      } catch { /* 这个宿主没有这个事件：退回靠提示词和守卫 */ }
    }
    // 记 token 用量：所有会话（含子代理、后台会话）的「新一轮开始」和「模型调用的用量」都要记，所以是全球监听。
    // 这个监听里抛异常会让那条会话事件的处理出错：登记表那边自己兜住，这里不抛
    let unusage
    try {
      unusage = ctx.on('session/event', (session, event) => registry.noteUsage(session?.id, event), { global: true })
    } catch (err) {
      ctx.logger?.warn?.(`[douyin-comment-registry] 没能监听会话事件，token 用量将记不到：${String(err?.message ?? err)}`)
    }
    registry.start()
    return async () => {
      try {
        unusage?.()
      } catch { /* 监听摘不掉也不能耽误停掉登记 */ }
      try {
        off?.()
      } catch { /* 监听摘不掉也不能耽误停掉登记 */ }
      try {
        unpost?.()
      } catch { /* 同上 */ }
      try {
        unguard?.()
      } catch { /* 同上 */ }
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
