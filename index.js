/**
 * dsh-douyin-comment-registry —— 抖音评论登记
 *
 * 抖音插件（dsh-douyin-life）每确认发出一条评论，都会记进它自己「家」里的 ledger.json。
 * 本插件定时读这本账（连同按日归档），把新出现的评论写进团队飞书多维表格，并在「姓名」列写上本机使用者。
 *
 * 模型不需要参与登记；本插件只额外给模型三样东西：
 *   · 系统提示词里一段说明（评论会自动登记；姓名或凭证没配好时该怎么做；有评论卡住时提醒用户一次）
 *   · dy_registry_setup / dy_registry_status / dy_registry_record 三个工具
 *
 * 这个文件只负责把宿主的东西拼起来；流程在 lib/service.js，接在线路在 lib/wire.js，纯逻辑都在 lib/ 下并可单测。
 */
import { dirname, join } from 'node:path'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { dshPath, expandHomePath } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import Schema from '@deepseek-ai/schemastery'
import { defaultLedgerPath } from './lib/ledger.js'
import { DEFAULT_FIELD_MAP, KINDS, SECRET_REF_PATTERN, normalizeConfig } from './lib/config.js'
import { createFeishuClient } from './lib/feishu.js'
import { createRegistry } from './lib/service.js'
import { createToolSpecs } from './lib/tools.js'
import { promptText } from './lib/prompt.js'
import { assertSecret, composeSecretResolver, createCredentialAccess, isUnattended, readSecretFile, removeSecretFile, wirePlugin } from './lib/wire.js'

/** 必须与 cordis.patch.yml 里的行 id 一致 */
export const name = 'douyin-comment-registry'
export const inject = ['tools', 'systemPrompt']

const DEFAULTS = normalizeConfig({})

export const Config = Schema.object({
  enabled: Schema.boolean().default(DEFAULTS.enabled).description('关掉后不再读账本、不再登记。'),
  dryRun: Schema.boolean().default(DEFAULTS.dryRun).description('试运行：只打日志，不往飞书写。'),
  backfill: Schema.boolean().default(DEFAULTS.backfill).description('设置姓名后，给之前没写姓名的记录补上姓名。'),
  operatorName: Schema.string().default('').description('使用者姓名（写进表格的「姓名」列）。留空则由模型在对话时询问并保存。'),
  requireOperatorName: Schema.boolean().default(DEFAULTS.requireOperatorName).description('姓名是否必填（默认是）：没设置姓名就不往表格写（评论先暂存在本机），并且抖音插件的发评论动作会被拦下，直到设置为止。'),
  appId: Schema.string().default('').description('飞书企业自建应用的 App ID。插件自带的配置里已经填了团队共用的那一个。'),
  appSecret: Schema.string().default('').description('团队共用的飞书应用 App Secret，直接写在这里，装了这个插件的人都用它。留空则每位使用者各自保存到本机凭证库（见 secretRef）。'),
  appToken: Schema.string()
    .default('')
    .description('多维表格的 app_token（以 /base/ 打开表格时地址栏里那串）。留空则用 wikiToken 解析。'),
  wikiToken: Schema.string().default('').description('多维表格所在 wiki 节点的 token（/wiki/ 后面那串，解析它需要 wiki 的只读权限）；appToken 为空时才会用它。'),
  tableId: Schema.string().default('').description('多维表格里数据表的 id（地址栏 table= 后面那串，tbl 开头）。'),
  secretRef: Schema.string()
    .pattern(SECRET_REF_PATTERN)
    .default(DEFAULTS.secretRef)
    .description('App Secret 存在 DSH 凭证库里的名字（环境变量名）。'),
  baseUrl: Schema.string().default(DEFAULTS.baseUrl).description('飞书开放接口地址；Lark 国际版改成 https://open.larksuite.com/open-apis。'),
  fieldMap: Schema.object({
    date: Schema.string().default(DEFAULT_FIELD_MAP.date),
    content: Schema.string().default(DEFAULT_FIELD_MAP.content),
    videoId: Schema.string().default(DEFAULT_FIELD_MAP.videoId),
    videoLink: Schema.string().default(DEFAULT_FIELD_MAP.videoLink),
    operator: Schema.string().default(DEFAULT_FIELD_MAP.operator),
    inputTokens: Schema.string().default(DEFAULT_FIELD_MAP.inputTokens),
    outputTokens: Schema.string().default(DEFAULT_FIELD_MAP.outputTokens),
    totalTokens: Schema.string().default(DEFAULT_FIELD_MAP.totalTokens),
  }).description('表格的列名：日期 / 评论内容 / 视频ID / 视频链接 / 姓名 / 输入 Token / 输出 Token / Token 合计（用量三列没有就不写）。'),
  kinds: Schema.array(Schema.union(KINDS)).default([...KINDS]).description('登记哪几类评论：comment 带 @ 的评论、plain 纯文本评论、reply 回复自己视频下的评论。'),
  since: Schema.string().default('').description('只登记这个时间之后发出的评论（ISO 格式，例如 2026-12-01T00:00:00+08:00）。留空 = 账本和归档里的历史评论也一并登记。'),
  ledgerFile: Schema.string().default('').description('抖音插件账本 ledger.json 的路径；留空用 ~/.dsh/douyin-duty/ledger.json。'),
  stateFile: Schema.string().default('').description('本插件状态文件的路径；留空用 ~/.dsh/data/douyin-comment-registry/state.json。'),
  pollSeconds: Schema.number().min(1).max(3600).default(DEFAULTS.pollSeconds).description('多久读一次账本（秒）。'),
  fullTextRetryMs: Schema.number().min(0).max(7 * 86_400_000).default(DEFAULTS.fullTextRetryMs).description('评论在账本里只有前 40 个字时，写进表格后还找多久它的完整正文（毫秒）。'),
  timeoutMs: Schema.number().min(1000).max(120000).default(DEFAULTS.timeoutMs).description('调飞书接口的超时（毫秒）。'),
  retry: Schema.object({
    maxAttempts: Schema.number().min(1).max(100).default(DEFAULTS.retry.maxAttempts).description('可重试错误连续失败几次后改为慢重试。'),
    baseDelayMs: Schema.number().min(100).max(3600000).default(DEFAULTS.retry.baseDelayMs).description('第一次重试前等多久（毫秒），之后逐次翻倍。'),
    maxDelayMs: Schema.number().min(1000).max(86400000).default(DEFAULTS.retry.maxDelayMs).description('重试间隔上限（毫秒）。'),
    permanentRetryMs: Schema.number().min(10000).max(86400000).default(DEFAULTS.retry.permanentRetryMs).description('飞书明确拒绝后，隔多久再自动试一次（毫秒）。'),
    slowRetryMs: Schema.number().min(10000).max(86400000).default(DEFAULTS.retry.slowRetryMs).description('连续失败到上限后，隔多久慢重试一次（毫秒）；不会放弃，评论一直留在本机。'),
  }).description('失败重试策略。'),
})

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  if (!config.ledgerFile) config.ledgerFile = defaultLedgerPath()
  if (!config.stateFile) config.stateFile = dshPath('data', 'douyin-comment-registry', 'state.json')

  const say = (level, line) => {
    try {
      ctx.logger[level]?.(`[douyin-comment-registry] ${line}`)
    } catch { /* 没有日志服务也不影响登记 */ }
  }
  /** 出问题的话用 warn，其余用 info */
  const log = line => say(/失败|出错|损坏|没能|没写/.test(line) ? 'warn' : 'info', line)

  const credentials = createCredentialAccess({ ctx, credentialRef, ContextError: ToolContextUnavailableError })
  const registry = createRegistry({
    config,
    stateFile: config.stateFile,
    ledgerFile: config.ledgerFile,
    // 抖音插件把日报写在家目录的 out/ 下，账本也在家目录里
    reportDir: join(dirname(config.ledgerFile), 'out'),
    createClient: async ({ appId, appSecret }) =>
      createFeishuClient({
        appId,
        getSecret: async () => appSecret,
        secretRef: config.secretRef,
        appToken: config.appToken,
        wikiToken: config.wikiToken,
        baseUrl: config.baseUrl,
        timeoutMs: config.timeoutMs,
      }),
    resolveSecret: composeSecretResolver({ credentialResolve: credentials.resolveSecret, literal: config.appSecret }),
    log,
  })

  const toolSpecs = createToolSpecs({
    registry,
    secretRef: config.secretRef,
    storeSecret: value => credentials.storeSecret(config.secretRef, assertSecret(value)),
    readSecretFile: path => readSecretFile(path, { expandHomePath }),
    removeSecretFile: path => removeSecretFile(path, { expandHomePath }),
    ArgsError: ToolArgsError,
  })

  wirePlugin({
    ctx,
    registry,
    toolSpecs,
    defineTool,
    promptFor: context => promptText({ ...registry.promptState(), unattended: isUnattended(context) }),
    createUserMessage,
  })
}
