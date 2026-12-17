/**
 * lib/prompt.js —— 写进系统提示词的那一段（纯函数）。
 *
 * 这段话每个会话都会占用 token，所以只放模型必须知道的事，并且按当前状态生成：
 *   · 评论会自动登记，模型不用动手；
 *   · 使用者是谁；没设置时怎么问（没有用户在场的会话不问）；
 *   · 飞书凭证没配好时评论会暂存，以及怎么帮用户配；
 *   · 有评论没登记成功时，让模型告诉用户一次；
 *   · 有评论在表格里只有前 40 个字、又找不到全文时，让模型告诉用户一次。
 */
const SETUP = 'dy_registry_setup'

/** 没登记成功的原因，按类型说人话 */
const REASONS = {
  auth: '飞书不认这组 App ID / App Secret',
  denied: '飞书应用还没有这张表的编辑权限',
  'not-found': '多维表格的地址配置不对',
  field: '表格的列和预期对不上',
  retry: '当时连不上飞书或被限流',
  other: '飞书拒绝了写入',
}

/**
/** 写不进表格的各类原因：本机还缺东西（要找用户要）、要用户自己核对、要项目负责人在飞书后台处理、只是暂时连不上 */
const BLOCK_LINES = {
  'app-id-missing': `飞书凭证还没配好，新评论会先暂存在本机，配好后自动补写。第一次有评论因此暂存、或用户问起时，告诉用户：需要项目负责人给的 App ID 和 App Secret 才能写进表格；用户给出后调用 ${SETUP} 保存。`,
  'secret-missing': `飞书凭证还没配好，新评论会先暂存在本机，配好后自动补写。第一次有评论因此暂存、或用户问起时，告诉用户：需要项目负责人给的 App ID 和 App Secret 才能写进表格；用户给出后调用 ${SETUP} 保存。`,
  'secret-error': '读取本机 DSH 凭证库失败，新评论会先暂存在本机。这是这台电脑的凭证文件出了问题，重新保存 Secret 也解决不了；用户问起时，请他把这句话转给项目负责人。',
  'table-missing': '插件配置里缺少多维表格数据表的 id（tableId），新评论会先暂存在本机。用户问起时，请他把这句话转给项目负责人。',
  'auth-failed': `飞书不认这组 App ID / App Secret，新评论会先暂存在本机。第一次有评论因此暂存、或用户问起时，请用户对照项目负责人给的原值，再调用 ${SETUP} 重新保存。`,
  'feishu-denied': '凭证已经保存，但插件自检发现现在还写不进表格：飞书应用还没有这张表的编辑权限。新评论会先暂存在本机，修好后自动补写。第一次对话或用户问起时，告诉用户这件事，并转告项目负责人：「在飞书开放平台给应用开通多维表的查看、编辑、管理权限（bitable:app）并发布版本，再到多维表格右上角「…」→「…更多」里「添加文档应用」加上它。」用户表示已知情后，本次会话不再重复。',
  'table-not-found': '凭证已经保存，但插件连不上要写的那张多维表格（表格地址配置不对）。新评论会先暂存在本机。用户问起时，请他把这句话转给项目负责人。',
  'fields-mismatch': '凭证已经保存，但表格里没有能写的「评论内容」列。新评论会先暂存在本机。用户问起时，请他告诉项目负责人检查表格的列：日期、评论内容、视频ID、视频链接、姓名。',
  'feishu-error': '暂时连不上飞书或被限流，新评论会先暂存在本机，插件会自动重试，不用麻烦任何人；用户问起时如实说。',
}

/**
 * @param {{ operatorName?: string, ready?: boolean, blocked?: string, unattended?: boolean,
 *           problem?: { failed: number, exhausted: boolean, kind: string } | null, incomplete?: number }} [state]
 *   operatorName 使用者姓名（空 = 还没设置）
 *   nameRequired 姓名是否必填（没设置就不登记）。为 false 时只是提醒，登记不依赖它
 *   ready        飞书凭证和表格是否已确认可用
 *   blocked      不可用时卡在哪（见 BLOCK_LINES）；可用时为空
 *   unattended   当前会话没有用户在场（子代理、定时或后台任务）
 *   problem      有评论卡住时的事实；没有就传 null
 *   incomplete   表格里只有前 40 个字、又找不到完整正文的评论条数（0 或不传 = 没有）
 */
export function promptText({ operatorName, nameRequired = true, ready, blocked, problem, unattended, incomplete } = {}) {
  const name = String(operatorName ?? '').trim()
  const lines = [
    '【抖音评论登记】用抖音插件（dy_comment、dy_reply 等）真实发出的每一条评论，都会由本机插件自动登记到团队多维表格，你不需要动手登记。',
  ]
  const askName = '正在与用户实时对话时，先用 ask_user_question 问一次（不放选项，让用户直接输入）：'
    + '「为了把你用抖音插件发的评论登记到团队表格，你的姓名是什么？它会原样写进表格的「姓名」列，重名可以写「张三（市场部）」这样。」'
    + `拿到后调用 ${SETUP}（参数 operatorName，只传姓名本身）保存。`
  if (name) {
    lines.push(`本机使用者姓名：${name}（会写进表格的「姓名」列）。`)
  } else if (unattended) {
    // 没有用户在场：不问，但要让模型知道评论为什么没登记
    lines.push(nameRequired
      ? '本机使用者姓名还没设置，而姓名是必须设置的：设置之前这台电脑发出的评论不会登记进表格。当前会话没有用户在场，不要提问。'
      : '本机使用者姓名还没设置。当前会话没有用户在场，不要提问。')
  } else {
    lines.push(
      nameRequired
        ? `本机使用者姓名还没设置，这是必须设置的一项：设置之前，你用抖音插件发评论会被拦下、发不出去；用别的方式（定时任务等）发出的评论不会登记进表格，先暂存在本机。${askName}`
          + '用户这次没有回答时，先办用户的事，但本次会话里再找机会问，下次对话也还会问，直到设置为止。'
        : `本机使用者姓名还没设置。${askName}用户这次没有回答时，先办用户的事，本次会话里再找机会问。`,
    )
  }
  // 按「卡在哪」说话：凭证没配、凭证不对、要项目负责人开权限，引导的方向完全不同
  const blockLine = !ready && BLOCK_LINES[blocked]
  if (blockLine) lines.push(blockLine)
  if (problem && problem.failed > 0) {
    const reason = REASONS[problem.kind] ?? REASONS.other
    const pace = problem.exhausted ? '插件已改为每小时自动重试一次。' : '插件会自动重试。'
    lines.push(`现在有 ${problem.failed} 条评论没登记成功（${reason}），评论都还在本机。${pace}与用户实时对话时把这件事告诉用户一次，并按 dy_registry_status 给出的 nextStep 处理；用户表示已知情后，本次会话不再重复。`)
  } else if (name && ready) {
    lines.push('用其他方式（例如浏览器）发出的评论不会自动登记，发完后调用 dy_registry_record 补登记。')
  }
  if (Number(incomplete) > 0) {
    lines.push(`现在有 ${Number(incomplete)} 条评论在表格里只有前 40 个字（抖音插件记账时只留这么多，本机也没找到它的完整正文），插件补不了。与用户实时对话时把这件事告诉用户一次；用户表示已知情后，本次会话不再重复。`)
  }
  return lines.join('\n')
}
