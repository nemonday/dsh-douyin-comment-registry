/**
 * lib/service.js —— 登记流程的调度：读账本 → 找出新评论 → 写进飞书多维表格 → 记住写到哪了。
 *
 * 所有外部依赖（飞书客户端、取密钥、时钟、定时器）都从外面注入，所以整条流程可以用假对象测。
 *
 * 几条设计上的硬约束：
 *   · 发现新评论时就把内容存进状态文件。抖音插件会把非当日的评论从主账本挪到按日归档，
 *     如果只记「键」不记内容，凭证没配好的那几天发过的评论就再也找不回来。
 *   · 失败不放弃：瞬时错误按退避重试，到上限后改成每小时慢重试；飞书明确拒绝则每 30 分钟再试一次。
 *   · 空闲时也做自检（probe）：刚装好、还没发评论，就能知道凭证对不对、权限开没开。
 */
import { createHash, randomUUID } from 'node:crypto'
import { renameSync, statSync } from 'node:fs'
import { extractRecords, listLedgerFiles, readLedger } from './ledger.js'
import { FIELD_TYPE, buildFields, maxSequence, operatorField, videoLinkOf } from './mapper.js'
import { errorKind } from './feishu.js'
import { createStateStore, defaultState } from './state.js'

/** 主字段（序号）只有是文本或数字时才由我们写；自动编号、公式交给飞书 */
const WRITABLE_PRIMARY = new Set([FIELD_TYPE.TEXT, FIELD_TYPE.NUMBER])
/** 表格字段定义缓存多久（用户可能中途加列） */
const TABLE_CACHE_MS = 600_000
/** 这些「卡住」是本机配置问题，不靠定时复查飞书解决 */
const LOCAL_BLOCKS = new Set(['disabled', 'table-missing', 'app-id-missing', 'secret-missing', 'secret-error'])

const msg = err => String(err?.message ?? err)
const pickPayload = rec => {
  const payload = { key: rec.key, kind: rec.kind, at: rec.at, awemeId: rec.awemeId || '', text: rec.text }
  if (rec.videoLink) payload.videoLink = rec.videoLink
  return payload
}

/** 试运行时把「本来会写成什么样」拼成一行，列名用配置里的字段映射 */
function describeRow(rec, name, fieldMap) {
  if (!rec) return '（找不到评论内容）'
  const link = videoLinkOf(rec)
  const parts = [
    `${fieldMap.date}=${rec.at}`,
    `${fieldMap.content}=${rec.text}`,
    rec.awemeId ? `${fieldMap.videoId}=${rec.awemeId}` : '',
    link ? `${fieldMap.videoLink}=${link}` : '',
    `${fieldMap.operator}=${name || '（姓名未设置）'}`,
  ]
  return parts.filter(Boolean).join('；')
}

/**
 * @param {{ config: object, stateFile: string, ledgerFile: string,
 *           createClient: (settings: { appId: string, appSecret: string, config: object }) => Promise<any>,
 *           resolveSecret: (ref: string) => Promise<string | undefined>,
 *           log?: (...args: any[]) => void, now?: () => number, randomUUID?: () => string,
 *           setInterval?: typeof setInterval, clearInterval?: typeof clearInterval, pollMs?: number }} deps
 */
export function createRegistry(deps) {
  const {
    config,
    stateFile,
    ledgerFile,
    createClient,
    resolveSecret,
    log = () => {},
    now = Date.now,
    randomUUID: uuid = randomUUID,
    setInterval: setTimer = globalThis.setInterval,
    clearInterval: clearTimer = globalThis.clearInterval,
    pollMs,
  } = deps
  const store = createStateStore(stateFile)
  const loaded = store.loadResult()
  const state = { ...defaultState(), ...loaded.state }
  if (loaded.corrupt) {
    // 不悄悄从零开始：把坏文件另存，并大声说明。去重信息丢了，账本里还在的评论可能会被再登记一次。
    const backup = `${stateFile}.corrupt-${now()}`
    try {
      renameSync(stateFile, backup)
    } catch { /* 改不了名也不影响继续工作 */ }
    log(`状态文件损坏，已另存为 ${backup}，并以空状态重新开始。表格里已有的行不受影响，但账本里还在的评论可能会再登记一次，请留意。`)
  }
  const sinceMs = config.since ? Date.parse(config.since) : 0
  const archiveCache = new Map() // 归档文件 → { mtimeMs, size, records }：归档不会变，按文件签名缓存解析结果
  let envAttempts = 0 // 连续几次卡在「换令牌 / 读表格字段」这一层
  let client = null
  let clientKey = ''
  let table = null // { fields, primary, sequence, expiresAt }
  let timer = null
  let running = null // 正在进行的 flush，防止并发重复写
  let lastScanAt = 0
  let lastSyncAt = 0
  let lastProbeAt = 0
  let secretState = 'unknown' // yes | no | unknown
  let blocked = '' // 最近一次卡在哪（空 = 没卡住），见 blockedFromError
  let lastError = ''
  let skippedColumns = [] // 最近一次写表时没能写进去的列（角色名）
  let waitingLogged = 0 // 已经提示过「有几条评论在等姓名」，数量变了才再提示一次

  const operatorName = () => String(state.operatorName || config.operatorName || '').trim()
  const appId = () => String(state.appId || config.appId || '').trim()
  const allEntries = () => Object.entries(state.records)

  /** 读出主账本和按日归档里的全部评论。归档文件写完就不会再变，按「修改时间 + 大小」缓存解析结果 */
  function ledgerRecords() {
    const out = []
    for (const file of listLedgerFiles(ledgerFile)) {
      if (file === ledgerFile) {
        out.push(...extractRecords(readLedger(file), { kinds: config.kinds }))
        continue
      }
      let stat
      try {
        stat = statSync(file)
      } catch {
        continue // 列出来之后又被挪走或改名了
      }
      const hit = archiveCache.get(file)
      if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
        out.push(...hit.records)
        continue
      }
      const records = extractRecords(readLedger(file), { kinds: config.kinds })
      archiveCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, records })
      out.push(...records)
    }
    return out
  }

  /** 主账本 + 按日归档里的全部评论，再加上状态里存了内容的（手工补登记、或账本里已经找不到的） */
  function collectRecords() {
    const byKey = new Map()
    for (const rec of ledgerRecords()) byKey.set(rec.key, rec)
    for (const [key, entry] of allEntries()) {
      if (entry.payload && entry.status !== 'synced' && !byKey.has(key)) byKey.set(key, entry.payload)
    }
    return byKey
  }

  function needsWrite(entry) {
    if (entry.status === 'pending') return true
    return entry.status === 'failed' && (entry.nextRetryAt ?? 0) <= now()
  }

  /**
   * 把一条记录标成失败，并定下一次什么时候再试。
   * level 是「连续失败到第几层」：单条记录自己的失败用它的 attempts；
   * 换令牌、读表格字段这类整轮都过不去的失败用全局的 envAttempts——不该让每条记录替环境问题背次数。
   */
  function markFailed(entry, err, level) {
    // 认不出来的异常（多半是网络层或自己的 bug）按「等一会儿再试」处理，不轻易判成永久拒绝
    const kind = errorKind(err)
    const retry = config.retry
    entry.status = 'failed'
    entry.error = msg(err)
    entry.kind = kind
    if (kind === 'retry') {
      entry.permanent = false
      entry.exhausted = level >= retry.maxAttempts
      const delay = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** (level - 1))
      entry.nextRetryAt = now() + (entry.exhausted ? retry.slowRetryMs : delay)
    } else {
      // 飞书明确拒绝（权限没开、字段对不上、凭证不对）：隔较长时间再试，等修好后自愈
      entry.permanent = true
      entry.exhausted = false
      entry.nextRetryAt = now() + retry.permanentRetryMs
    }
    lastError = entry.error
  }

  const failOne = (entry, err) => {
    entry.attempts = (Number(entry.attempts) || 0) + 1
    markFailed(entry, err, entry.attempts)
  }

  /** 整轮都没过「换令牌 / 读字段」这一关：记下原因，但不动每条记录自己的重试次数 */
  function failRound(work, err) {
    envAttempts += 1
    // getClient 已经判定是本机配置问题（比如凭证库读不了）时保留它的结论
    if (!LOCAL_BLOCKS.has(blocked)) blocked = errorKind(err) === 'retry' ? 'feishu-error' : blockedFromError(err)
    lastError = msg(err)
    log(`这一轮没能写表（第 ${envAttempts} 次）：${lastError}`)
    for (const [, entry] of work) {
      entry.text = entry.text ?? entry.payload?.text?.slice(0, 40) ?? ''
      entry.link = entry.link ?? (entry.payload ? videoLinkOf(entry.payload) : '')
      markFailed(entry, err, envAttempts)
    }
    store.save(state)
  }

  /** 把一次飞书失败翻译成「卡在哪」 */
  function blockedFromError(err) {
    switch (errorKind(err)) {
      case 'auth':
        return 'auth-failed'
      case 'denied':
        return 'feishu-denied'
      case 'not-found':
        return 'table-not-found'
      default:
        return 'feishu-error'
    }
  }

  async function getClient() {
    if (!config.tableId) {
      blocked = 'table-missing'
      return null
    }
    const id = appId()
    if (!id) {
      blocked = 'app-id-missing'
      return null
    }
    let secret
    try {
      secret = await resolveSecret(config.secretRef)
    } catch (err) {
      // 凭证库本身读不了（文件权限、格式坏了）。「没存密钥」和「读不了」是两回事，不能混为一谈
      secretState = 'error'
      blocked = 'secret-error'
      lastError = `读取本机凭证库失败：${msg(err)}`
      client = null
      clientKey = ''
      table = null
      throw err
    }
    secretState = secret ? 'yes' : 'no'
    if (!secret) {
      blocked = 'secret-missing'
      client = null
      clientKey = ''
      table = null
      return null
    }
    // 密钥换了就要换客户端；比较用哈希，不把密钥明文留在字段里
    const key = `${id}|${createHash('sha256').update(String(secret)).digest('base64')}`
    if (!client || clientKey !== key) {
      try {
        client = await createClient({ appId: id, appSecret: String(secret), config })
      } catch (err) {
        client = null
        clientKey = ''
        throw err
      }
      clientKey = key
      table = null
    }
    blocked = ''
    return client
  }

  async function ensureTable(active, { fresh = false } = {}) {
    if (!fresh && table && table.expiresAt > now()) return table
    const fields = await active.listFields(config.tableId)
    table = {
      fields: Array.isArray(fields) ? fields : [],
      primary: (Array.isArray(fields) ? fields : []).find(f => f && f.is_primary) || null,
      sequence: undefined,
      expiresAt: now() + TABLE_CACHE_MS,
    }
    return table
  }

  /** 表格里必须有、且要能写的列：只有「评论内容」。其余列缺了照样登记，只是报出来 */
  function missingRequiredColumns(fields) {
    const name = config.fieldMap.content
    const field = (Array.isArray(fields) ? fields : []).find(f => f && f.field_name === name)
    return field && [1, 3, 13].includes(field.type) ? [] : [name]
  }

  async function nextSequenceNumber(active, t) {
    if (t.sequence === undefined) {
      const rows = await active.listRecords(config.tableId, { fieldNames: [t.primary.field_name] })
      t.sequence = maxSequence(rows, t.primary.field_name)
    }
    return t.primary.type === FIELD_TYPE.NUMBER ? t.sequence + 1 : String(t.sequence + 1)
  }

  async function flushNow(byKey) {
    if (!config.enabled) {
      blocked = 'disabled'
      return
    }
    const name = operatorName()
    const work = allEntries()
      .filter(([, entry]) => needsWrite(entry))
      .sort((a, b) => (a[1].created ?? 0) - (b[1].created ?? 0))
    const unnamed = name && config.backfill
      ? allEntries().filter(([, entry]) => entry.status === 'synced' && !entry.name && !entry.nameSkipped && (entry.nameRetryAt ?? 0) <= now())
      : []
    if (!work.length && !unnamed.length) return

    // 姓名是必填的：没设置之前不往表格写，评论带着内容留在本机，设置后马上补上
    if (config.requireOperatorName && !name && work.length) {
      if (waitingLogged !== work.length) {
        waitingLogged = work.length
        log(`有 ${work.length} 条评论在等设置使用者姓名，设置后才会登记进表格（姓名是必填的）`)
      }
      return
    }
    waitingLogged = 0

    if (config.dryRun) {
      for (const [key, entry] of work) {
        if (entry.dryRunLogged) continue
        entry.dryRunLogged = true
        log(`[试运行] 本应登记到表格：${key} ${describeRow(byKey?.get(key), name, config.fieldMap)}`)
      }
      store.save(state)
      return
    }

    let active
    try {
      active = await getClient()
      if (!active) return
    } catch (err) {
      failRound(work, err)
      return
    }
    let t
    try {
      t = await ensureTable(active)
      envAttempts = 0
    } catch (err) {
      failRound(work, err)
      return
    }

    // ① 先给之前没写上姓名的记录补姓名；某一条失败不挡住后面的
    for (const [key, entry] of unnamed) {
      const op = operatorField({ operatorName: name, fieldMap: config.fieldMap, fields: t.fields })
      if (!op) {
        entry.nameSkipped = true
        continue
      }
      try {
        await active.updateRecord(config.tableId, entry.recordId, { [op.fieldName]: op.value })
        entry.name = name
        delete entry.nameError
        delete entry.nameRetryAt
        delete entry.nameAttempts
        log(`已补上姓名：${key}`)
      } catch (err) {
        entry.nameError = msg(err)
        entry.nameAttempts = (entry.nameAttempts || 0) + 1
        entry.nameRetryAt = now() + Math.min(config.retry.maxDelayMs, config.retry.baseDelayMs * 2 ** (entry.nameAttempts - 1))
        lastError = entry.nameError
        log(`补姓名失败（${key}）：${entry.nameError}`)
      }
    }
    store.save(state)

    // ② 写新评论
    for (const [key, entry] of work) {
      // 这一轮开始之后才进来的记录（比如扫描进行中手工补登记的）不在 byKey 里，用状态里存的内容
      const rec = byKey?.get(key) ?? entry.payload
      if (!rec) {
        entry.status = 'failed'
        entry.permanent = true
        entry.exhausted = true
        entry.error = '这条评论的内容已丢失，无法登记'
        entry.nextRetryAt = Number.MAX_SAFE_INTEGER
        log(`登记失败（${key}）：${entry.error}`)
        store.save(state)
        continue
      }
      entry.text = rec.text.slice(0, 40)
      entry.link = videoLinkOf(rec)
      try {
        const sequence = t.primary && WRITABLE_PRIMARY.has(t.primary.type) ? await nextSequenceNumber(active, t) : undefined
        const built = buildFields({ record: rec, operatorName: name, fieldMap: config.fieldMap, fields: t.fields, sequence })
        if (built.skipped.includes('content')) {
          // 当成「字段对不上」这一类：提示项目负责人检查表格的列
          entry.error = `表格里没有可写的「${config.fieldMap.content}」列`
          entry.kind = 'field'
          entry.status = 'failed'
          entry.permanent = true
          entry.exhausted = false
          entry.nextRetryAt = now() + config.retry.permanentRetryMs
          lastError = entry.error
          throw Object.assign(new Error(entry.error), { fieldMissing: true })
        }
        const recordId = await active.createRecord(config.tableId, built.fields)
        if (sequence !== undefined) t.sequence += 1
        skippedColumns = built.skipped
        if (built.skipped.length) {
          log(`已登记 ${key}，但这些列没能写进表格：${built.skipped.map(role => config.fieldMap[role]).join('、')}`)
        } else {
          log(`已登记 ${key} → 表格记录 ${recordId}`)
        }
        entry.status = 'synced'
        entry.recordId = recordId
        entry.name = name
        entry.synced = now()
        delete entry.payload
        for (const field of ['error', 'kind', 'attempts', 'nextRetryAt', 'permanent', 'exhausted', 'dryRunLogged']) delete entry[field]
        lastSyncAt = entry.synced
      } catch (err) {
        skippedColumns = []
        if (!err?.fieldMissing) failOne(entry, err)
        log(`登记失败（${key}）：${entry.error}`)
      }
      store.save(state)
    }
  }

  /**
   * 写一轮。已有在途的一轮时不丢弃这次的新记录，而是排在它后面再做一轮——
   * 否则「定时扫描进行中时手工补登记」会拿到还没写的结果，被误报成失败。
   */
  function flush(byKey) {
    const turn = async previous => {
      await previous
      try {
        await flushNow(byKey)
      } catch (err) {
        lastError = msg(err)
        log(`登记流程出错：${lastError}`)
      }
    }
    const next = turn(running ?? Promise.resolve()).finally(() => {
      if (running === next) running = null
    })
    running = next
    return next
  }

  /** 自检：换令牌、读表格字段。不写任何记录。空闲时靠它知道「凭证对不对、权限开没开」。 */
  async function probe() {
    lastProbeAt = now()
    if (!config.enabled) {
      blocked = 'disabled'
      return
    }
    let active
    try {
      active = await getClient()
      if (!active) return
      const t = await ensureTable(active, { fresh: true })
      const missing = missingRequiredColumns(t.fields)
      blocked = missing.length ? 'fields-mismatch' : ''
      lastError = missing.length ? `表格里缺少可写的列：${missing.join('、')}` : ''
      if (missing.length) log(`自检：${lastError}`)
    } catch (err) {
      blocked = blockedFromError(err)
      lastError = msg(err)
      log(`自检失败：${lastError}`)
    }
  }

  /** 读一次账本，把新评论登记掉（也会顺带重试之前失败的） */
  async function scan() {
    if (!config.enabled) {
      blocked = 'disabled'
      return
    }
    lastScanAt = now()
    const byKey = collectRecords()
    let added = 0
    for (const [key, rec] of byKey) {
      if (state.records[key]) continue
      if (sinceMs && Date.parse(rec.at) < sinceMs) continue
      // 发现时就把内容存下来：抖音插件之后会把这条挪进归档，不能到补写时再回账本去找
      state.records[key] = { status: 'pending', created: now(), payload: pickPayload(rec) }
      added += 1
    }
    if (added) {
      store.save(state)
      log(`账本里发现 ${added} 条新评论，等待登记`)
    }
    await flush(byKey)
    // 卡在飞书一侧（权限、表地址……）时定时复查，管理员修好后自动恢复
    if (blocked && !LOCAL_BLOCKS.has(blocked) && lastProbeAt > 0 && now() - lastProbeAt >= config.retry.permanentRetryMs) {
      await probe()
    }
  }

  function status() {
    const entries = allEntries()
    const counts = { pending: 0, synced: 0, failed: 0 }
    for (const [, entry] of entries) if (counts[entry.status] !== undefined) counts[entry.status] += 1
    const nameErrors = entries.filter(([, entry]) => entry.status === 'synced' && entry.nameError).map(([, entry]) => entry.nameError)
    return {
      enabled: config.enabled,
      dryRun: config.dryRun,
      operatorName: operatorName(),
      appIdConfigured: Boolean(appId()),
      secretConfigured: secretState,
      blocked,
      lastError,
      ledgerFile,
      ledgerExists: listLedgerFiles(ledgerFile).length > 0,
      envFailures: envAttempts,
      /** 姓名必填且还没设置，同时有评论在等 */
      waitingForName: Boolean(config.requireOperatorName && !operatorName() && counts.pending > 0),
      table: { appToken: config.appToken, wikiToken: config.wikiToken, tableId: config.tableId, fieldsReady: Boolean(table) },
      counts,
      skippedColumns: [...skippedColumns],
      nameBackfill: { failed: nameErrors.length, errors: nameErrors.slice(-3) },
      failures: entries
        .filter(([, entry]) => entry.status === 'failed')
        .slice(-5)
        .map(([key, entry]) => ({
          key,
          text: entry.text ?? '',
          link: entry.link ?? '',
          error: entry.error,
          kind: entry.kind ?? 'other',
          attempts: entry.attempts ?? 0,
          permanent: Boolean(entry.permanent),
          exhausted: Boolean(entry.exhausted),
        })),
      recent: entries.slice(-5).map(([key, entry]) => ({
        key,
        status: entry.status,
        recordId: entry.recordId ?? '',
        name: entry.name ?? '',
        text: entry.text ?? entry.payload?.text?.slice(0, 40) ?? '',
        link: entry.link ?? '',
      })),
      lastScanAt,
      lastSyncAt,
    }
  }

  return {
    scan,
    status,
    probe,
    /** 等在途的（以及排在它后面的）写表轮次结束 */
    async idle() {
      while (running) await running
    },
    invalidate() {
      client = null
      clientKey = ''
      table = null
    },
    /** 给系统提示词用的三个事实：姓名、凭证是否就绪、有没有评论卡住 */
    promptState() {
      const failed = allEntries().filter(([, entry]) => entry.status === 'failed')
      const latest = failed.at(-1)?.[1]
      return {
        operatorName: operatorName(),
        nameRequired: Boolean(config.requireOperatorName),
        ready: Boolean(appId()) && secretState !== 'no' && blocked === '',
        blocked,
        problem: failed.length
          ? { failed: failed.length, exhausted: failed.some(([, entry]) => entry.exhausted), kind: latest?.kind ?? 'other' }
          : null,
      }
    },
    /** 保存使用者姓名，并给之前没写姓名的记录补上 */
    async setOperatorName(name) {
      const clean = String(name ?? '').replace(/\s+/g, ' ').trim()
      if (!clean) throw new Error('姓名不能为空')
      state.operatorName = clean.slice(0, 50)
      store.save(state)
      log(`使用者姓名已保存：${state.operatorName}`)
      await scan()
      return status()
    },
    async setAppId(id) {
      const clean = String(id ?? '').trim()
      if (!clean) throw new Error('App ID 不能为空')
      state.appId = clean
      client = null
      clientKey = ''
      table = null
      store.save(state)
      log('飞书 App ID 已保存')
      await scan()
      return status()
    },
    /** 手工补登记：不是经抖音插件发的评论 */
    async recordManual({ comment, videoId, videoLink, commentedAt }) {
      const text = String(comment ?? '').trim()
      if (!text) throw new Error('comment 不能为空')
      const when = commentedAt ? new Date(String(commentedAt)) : new Date(now())
      if (Number.isNaN(when.getTime())) throw new Error('commentedAt 不是有效的时间')
      const key = `manual|${uuid()}`
      state.records[key] = { status: 'pending', created: now(), payload: pickPayload({
        key,
        kind: 'manual',
        at: when.toISOString(),
        awemeId: String(videoId ?? '').trim(),
        text,
        videoLink: String(videoLink ?? '').trim(),
      }) }
      store.save(state)
      log(`手工补登记：${key}`)
      await scan()
      const entry = state.records[key]
      return { key, status: entry.status, recordId: entry.recordId ?? '', name: entry.name ?? '', error: entry.error ?? '' }
    },
    /** 把失败的记录全部重新排队并立刻试一次 */
    async retryFailed() {
      let requeued = 0
      for (const entry of Object.values(state.records)) {
        if (entry.status !== 'failed') continue
        entry.attempts = 0
        entry.nextRetryAt = 0
        entry.permanent = false
        entry.exhausted = false
        requeued += 1
      }
      if (requeued) store.save(state)
      lastError = ''
      await scan()
      return requeued
    },
    start() {
      if (timer) return
      const tick = () => scan().catch(err => log(`扫描出错：${msg(err)}`))
      // 启动后先扫一次再自检一次：还没发评论时也能知道凭证和表格通不通
      void tick().then(() => probe()).catch(err => log(`启动自检出错：${msg(err)}`))
      timer = setTimer(tick, pollMs ?? config.pollSeconds * 1000)
      timer?.unref?.()
    },
    /** 停止定时扫描；返回在途的写表轮次，卸载插件时等它结束，免得旧实例回头覆盖新状态 */
    async stop() {
      if (timer) {
        clearTimer(timer)
        timer = null
      }
      await this.idle()
    },
  }
}
