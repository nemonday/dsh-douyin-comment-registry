/**
 * lib/tools.js —— 给模型用的三个工具的定义（不含宿主依赖，index.js 负责用 defineTool 包装）。
 *   dy_registry_setup   保存姓名 / App ID / App Secret（或从文件导入 Secret），并自检
 *   dy_registry_status  自检 + 看登记状态；retry: true 把失败的记录重新排队
 *   dy_registry_record  手工补登记一条不是经抖音插件发出的评论
 *
 * 两条硬规矩：
 *   · 返回值必须是「无损 JSON」：不能有值为 undefined 的字段（DSH 会判为非法输出）。
 *   · 参数不对要抛 ToolArgsError，而不是返回 ok:false——后者会让模型以为「再试一次就好」。
 */
import { formatLocalTime } from './mapper.js'

const SECRET_LABEL = { yes: '已配置', no: '未配置', unknown: '未检查', error: '读取失败' }
const STATUS_LABEL = { pending: '待登记', synced: '已登记', failed: '失败' }

/**
 * 去掉值为 undefined 的字段。DSH 要求工具返回值是「无损 JSON」，
 * 带 undefined 的对象会被宿主判为非法输出（value is not lossless JSON）。
 */
function compact(value) {
  if (Array.isArray(value)) return value.map(compact)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = compact(v)
    return out
  }
  return value
}

/** 把内部状态压成模型和用户都看得懂的几项 */
export function summarize(status) {
  const counts = status.counts ?? {}
  const count = key => Number(counts[key]) || 0
  const waiting = Boolean(status.waitingForName)
  const out = {
    operatorName: status.operatorName || '（未设置）',
    appId: status.appIdConfigured ? '已配置' : '未配置',
    appSecret: SECRET_LABEL[status.secretConfigured] ?? '未知',
    summary: `已登记 ${count('synced')} 条，待登记 ${count('pending')} 条${waiting ? '（等设置姓名后写入）' : ''}，失败 ${count('failed')} 条`,
    counts: { ...counts },
    lastSyncAt: status.lastSyncAt ? formatLocalTime(status.lastSyncAt) : '还没有成功登记过',
    recent: (status.recent ?? []).map(r => ({
      评论: r.text || '',
      视频链接: r.link || '',
      状态: STATUS_LABEL[r.status] ?? r.status,
      姓名: r.name || '',
      内容完整: r.complete !== false,
    })),
    failures: (status.failures ?? []).map(f => ({
      评论: f.text || '',
      视频链接: f.link || '',
      原因: f.error || '',
      类型: f.kind || 'other',
      已重试: Number(f.attempts) || 0,
      每半小时重试: Boolean(f.permanent),
      已改为慢重试: Boolean(f.exhausted),
    })),
  }
  // token 用量：按会话记账（发评论那一刻靠它分摊用量）
  out.tokenWatch = {
    记账中的会话数: Number(status.usage?.sessions) || 0,
    最近一次用量时间: status.usage?.lastUsageAt ? formatLocalTime(status.usage.lastUsageAt) : '还没收到过',
  }
  // 监听是否通着：发评论那一刻要靠它记下完整正文
  out.fullTextWatch = {
    收到过的工具调用次数: Number(status.toolResultsSeen) || 0,
    最近一次: status.lastToolResult
      ? { 工具: status.lastToolResult.name, 出错: Boolean(status.lastToolResult.isError), 带结果: Boolean(status.lastToolResult.hasValue), 参数名: [...(status.lastToolResult.argumentKeys ?? [])] }
      : null,
  }
  const fullText = status.fullText ?? {}
  if ((Number(fullText.waiting) || 0) + (Number(fullText.gaveUp) || 0) > 0) {
    out.fullText = {
      等待补全: Number(fullText.waiting) || 0,
      找不到全文: Number(fullText.gaveUp) || 0,
      补全失败: Number(fullText.failed) || 0,
      最近原因: (fullText.errors ?? []).at(-1) ?? '',
      只有前40字的: (fullText.texts ?? []).filter(Boolean),
    }
  }
  if (waiting) out.waitingForName = true
  if (status.dryRun) out.dryRun = true
  if (status.ledgerExists === false) {
    out.note = '没找到抖音插件的账本：可能还没用抖音插件发过评论，或者没装抖音插件。'
  }
  return out
}

/**
 * 下一步该做什么：按「先配置、后失败、再姓名」的顺序，把同时成立的事一次说全。
 * 每一句都写成模型能直接照做或原样转告用户的话。
 * @returns {string | null} 没有要做的事时返回 null
 */
export function nextStep(status) {
  const steps = []
  // 状态里最多只列 5 条失败明细，所以条数以 counts 为准；没给 counts 时退而用明细数
  const failed = Math.max(Number(status.counts?.failed) || 0, (status.failures ?? []).length)
  const which = failed > 0 ? `有 ${failed} 条评论` : '有评论'
  const texts = (status.failures ?? []).map(f => f.text).filter(Boolean).slice(0, 3).join('、')
  switch (status.blocked) {
    case 'disabled':
      steps.push('插件已被禁用（配置 enabled: false），不会登记。让管理员在插件配置里打开。')
      break
    case 'table-missing':
      steps.push('插件配置里缺少 tableId（多维表格数据表 id），让项目负责人在插件配置里补上。')
      break
    case 'app-id-missing':
      steps.push('还缺飞书应用的 App ID：向用户要项目负责人给的 App ID，调用 dy_registry_setup（参数 appId）保存。')
      break
    case 'secret-missing':
      steps.push('本机还没保存飞书应用的 App Secret：向用户要项目负责人给的 App Secret，调用 dy_registry_setup（参数 appSecret）保存。用户介意把 Secret 留在对话里，就请他照 README 把 Secret 放进一个文本文件，再用 appSecretFile 指过去。')
      break
    case 'secret-error':
      steps.push(`读取本机凭证库失败（${status.lastError || '原因未知'}）。这是这台电脑的 DSH 凭证文件出了问题，重新保存也解决不了，请把这句话转给项目负责人。`)
      break
    case 'auth-failed':
      steps.push('飞书不认这组 App ID / App Secret，多半是复制时多了空格或少了字符。请用户对照项目负责人给的原值，再调用 dy_registry_setup 重新保存，然后调用 dy_registry_status(retry: true)。')
      break
    case 'feishu-denied':
      const fix = '需要项目负责人处理——在飞书开放平台给应用开通多维表的查看、编辑、管理权限（bitable:app）并发布版本，再到多维表格右上角「…」→「…更多」里「添加文档应用」加上它。'
      steps.push(failed > 0
        ? `${which}没能登记进表格，这件事同事自己修不了。请告诉用户：「${fix}」修好后对模型说「重试一下抖音评论登记」；不说的话插件每 30 分钟也会自己再试。`
        : `插件自检发现现在还写不进表格（目前没有评论因此卡住），这件事同事自己修不了。第一次对话或用户问起时告诉用户：「${fix}」修好后对模型说「重试一下抖音评论登记」。`)
      break
    case 'table-not-found':
      steps.push('多维表格的地址配置不对（appToken 或 tableId），插件连不上要写的那张表。请把这句话转给项目负责人。')
      break
    case 'fields-mismatch':
      steps.push('表格里没有能写的「评论内容」列。请告诉项目负责人检查表格的列：日期、评论内容、视频ID、视频链接、姓名。')
      break
    case 'feishu-error':
      steps.push(`暂时连不上飞书或被限流（${status.lastError || ''}），插件会自动重试，不用干预；用户问起时如实说。`)
      break
    default:
      break
  }
  // 姓名是必填项：排在配置问题之后、其他事情之前
  if (!status.operatorName) {
    steps.push('必须先设置姓名：没设置之前评论不会登记进表格。正在与用户实时对话时，用 ask_user_question 问「你的姓名是什么？」，然后调用 dy_registry_setup（参数 operatorName）保存；子代理或后台任务里跳过这一步。')
  }
  if (failed > 0 && status.blocked !== 'feishu-denied') {
    const listed = texts ? `（${texts}${failed > 3 ? ' 等' : ''}）` : ''
    if ((status.failures ?? []).some(f => f.exhausted)) {
      steps.push(`${which}（${listed.slice(1, -1)}）重试多次仍没写进表格，插件已改为每小时自动重试，评论没有丢、还在本机。告诉用户这件事，调用 dy_registry_status(retry: true) 重新排队；还不行就把上面的「原因」转给项目负责人。`)
    } else if ((status.failures ?? []).some(f => f.permanent)) {
      steps.push(`${which}${listed}没登记进表格，评论还在本机、不会丢，原因见上面的 failures。把「原因」转告用户；修好后调用 dy_registry_status(retry: true)。`)
    } else {
      steps.push(`${which}${listed}暂时没写进表格，插件会自动重试，不用干预；用户问起时如实说。`)
    }
  }
  // 抖音插件的账本对纯文本评论只留前 40 个字：写进表格的可能是前 40 个字
  const fullText = status.fullText ?? {}
  const failedFull = Number(fullText.failed) || 0
  if ((Number(fullText.waiting) || 0) > failedFull) {
    steps.push(`有 ${Number(fullText.waiting) - failedFull} 条评论暂时只登记了前 40 个字，插件拿到完整正文后会自动把表格里那一行补全，不用干预；用户问起时如实说。`)
  }
  if (failedFull > 0) {
    steps.push(`有 ${failedFull} 条评论的完整正文已经拿到，但改表格里那一行时飞书报错（${(fullText.errors ?? []).at(-1) || '原因未知'}），插件会按退避自动重试；用户问起时如实说，一直不行就把括号里的原因转给项目负责人。`)
  }
  if ((Number(fullText.gaveUp) || 0) > 0) {
    const texts = (fullText.texts ?? []).filter(Boolean).join('、')
    steps.push(`有 ${Number(fullText.gaveUp)} 条评论在表格里只有前 40 个字（抖音插件记账时只留这么多，本机也没找到完整正文）：${texts}。这是抖音插件记账方式的限制，插件自己补不了；告诉用户，需要补的话在抖音上找到原评论，把表格里那一格手动改掉（本人或项目负责人都行）。`)
  }
  if (status.dryRun) steps.push('插件处于试运行（dryRun: true）：只打日志，不往飞书写。')
  return steps.length ? steps.join('\n') : null
}

/**
 * 让一段工作可以被 exec.signal 打断：信号一触发就结束调用，后台的登记照常进行。
 * start 是「开始做事」的函数：信号已经触发时根本不开始。
 */
async function withAbort(start, signal) {
  const reason = () => (signal.reason?.name === 'AbortError' ? signal.reason : Object.assign(new Error('操作已取消'), { name: 'AbortError' }))
  if (!signal) return start()
  if (signal.aborted) throw reason()
  const work = start()
  let onAbort
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(reason())
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([work, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * @param {{ registry: object,
 *           storeSecret: (value: string) => Promise<void>,
 *           readSecretFile: (path: string) => Promise<string>,
 *           removeSecretFile: (path: string) => Promise<void>,
 *           secretRef: string, ArgsError: new (violations: string[]) => Error }} deps
 */
export function createToolSpecs({ registry, storeSecret, readSecretFile, removeSecretFile, secretRef, ArgsError = Error }) {
  const argError = violation => new ArgsError([violation])
  const need = (value, what) => {
    if (!String(value ?? '').trim()) throw argError(`${what}不能为空`)
    return String(value).trim()
  }

  return [
    {
      name: 'dy_registry_setup',
      description:
        '配置「抖音评论登记」：保存使用者姓名、飞书应用的 App ID 和 App Secret，可以只传其中几项。'
        + 'App Secret 只存进本机 DSH 凭证库，不会写进插件配置；它会留在这次对话的会话记录里，用户介意的话，请他先把 Secret 放进一个只写了这一串的文本文件，再用 appSecretFile 指过去。'
        + '保存后会自动检查凭证和表格能不能用。',
      timeoutMs: 60_000,
      parameters: {
        operatorName: { type: 'string', description: '使用者的姓名，会写进多维表格的「姓名」列' },
        appId: { type: 'string', description: '飞书企业自建应用的 App ID（cli_ 开头）' },
        appSecret: { type: 'string', description: `飞书企业自建应用的 App Secret，保存到本机凭证库的 ${secretRef}` },
        appSecretFile: { type: 'string', description: '一个文本文件的路径，文件里只写了 App Secret 这一行。插件读出来存进本机凭证库后会删掉这个文件；你不要去读它。' },
      },
      async execute(args, exec) {
        return withAbort(async () => {
          if (args.appSecretFile !== undefined && args.appSecret !== undefined) {
            throw argError('appSecret 和 appSecretFile 只传一个')
          }
          const saved = []
          if (args.operatorName !== undefined) {
            await registry.setOperatorName(need(args.operatorName, 'operatorName（姓名）'))
            saved.push('姓名')
          }
          if (args.appId !== undefined) {
            await registry.setAppId(need(args.appId, 'appId（App ID）'))
            saved.push('App ID')
          }
          if (args.appSecretFile !== undefined) {
            const path = need(args.appSecretFile, 'appSecretFile（Secret 文件路径）')
            let secret
            try {
              secret = await readSecretFile(path)
            } catch (err) {
              throw argError(`读取 App Secret 文件失败：${err?.message ?? err}。请确认文件路径，文件里只写 App Secret 这一行`)
            }
            await storeSecret(secret)
            registry.invalidate()
            await removeSecretFile(path)
            saved.push('App Secret（从文件导入，已存入本机凭证库，文件已删除）')
          } else if (args.appSecret !== undefined) {
            await storeSecret(need(args.appSecret, 'appSecret（App Secret）'))
            registry.invalidate()
            saved.push('App Secret（已存入本机凭证库）')
          }
          if (!saved.length) throw argError('没有要保存的内容：operatorName、appId、appSecret、appSecretFile 至少传一项')
          await registry.scan()
          await registry.probe()
          const status = registry.status()
          return compact({ ok: true, saved, ...summarize(status), nextStep: nextStep(status) })
        }, exec?.signal)
      },
    },
    {
      name: 'dy_registry_status',
      description:
        '查看「抖音评论登记」的状态，并顺手自检一次飞书凭证和表格：姓名和凭证是否配好、能不能连上表格、'
        + '多少条已登记 / 待登记 / 失败、失败的是哪几条。按 nextStep 里的话去做或原样转告用户。'
        + '传 retry: true 会把失败的记录重新排队并立刻重试一次。',
      timeoutMs: 120_000,
      parameters: {
        retry: { type: 'boolean', description: 'true = 把失败的记录重新排队并立即重试' },
      },
      async execute(args, exec) {
        return withAbort(async () => {
          let requeued
          if (args.retry) requeued = await registry.retryFailed()
          else await registry.scan()
          await registry.probe()
          const status = registry.status()
          return compact({ ...summarize(status), requeued, nextStep: nextStep(status) })
        }, exec?.signal)
      },
    },
    {
      name: 'dy_registry_record',
      description:
        '手工补登记一条评论到团队多维表格。只用于不是经抖音插件发出的评论（例如用浏览器手动发的）；'
        + '经抖音插件（dy_comment、dy_reply 等）发出的评论会自动登记，不需要调用本工具。'
        + '同一条评论只提交一次：返回 pending 表示已暂存在本机、稍后自动补写，不算失败，不要重新提交。',
      timeoutMs: 60_000,
      parameters: {
        comment: { type: 'string', required: true, description: '发出的评论原文' },
        videoId: { type: 'string', description: '抖音视频 id（aweme_id）' },
        videoLink: { type: 'string', description: '视频链接；只给 videoId 时自动拼 https://www.douyin.com/video/<id>' },
        commentedAt: { type: 'string', description: '评论发出的时间（ISO 格式，例如 2026-12-16T08:00:00+08:00）；不填按现在算' },
      },
      async execute(args, exec) {
        return withAbort(async () => {
          const comment = need(args.comment, 'comment（评论原文）')
          const videoLink = String(args.videoLink ?? '').trim()
          if (videoLink && !/^https?:\/\/\S+$/i.test(videoLink)) {
            throw argError('videoLink（视频链接）必须是以 http:// 或 https:// 开头的完整链接')
          }
          if (args.commentedAt !== undefined && Number.isNaN(new Date(String(args.commentedAt)).getTime())) {
            throw argError('commentedAt（评论时间）要用 ISO 格式，例如 2026-12-16T08:00:00+08:00')
          }
          const result = await registry.recordManual({ comment, videoId: args.videoId, videoLink, commentedAt: args.commentedAt })
          const status = registry.status()
          return compact({
            ok: true,
            pending: result.status === 'pending',
            status: result.status,
            key: result.key,
            recordId: result.recordId,
            name: result.name,
            error: result.error,
            nextStep: result.status === 'synced' ? null : nextStep(status),
          })
        }, exec?.signal)
      },
    },
  ]
}
