/**
 * QQ 通道：只做协议转换，不放业务。
 *
 * 方案 §6 的边界：
 *   channels/ 只认识「原始事件」和「Reply」
 *   情绪、记忆、承诺、意图、模型调用一律不进这里
 *
 * 旧库把 1810 行全塞在 gate.js 一个文件里：
 * 画图、绑定、语音、杀进程、业务判断、发送……全混在一起。
 * 结果是任何一处改动都要读完整份文件。
 * 这里只保留三个纯函数：parseRaw / toEvent / outbound。
 */
import { toEvent, scopeFor, defaultCapabilities } from './base.js'

/** 她发出去的消息 id（用来判断「这条引用是不是在回她」）。只留最近 500 条。 */
const SELF_MESSAGES = new Set()
const SELF_MESSAGES_MAX = 500

/** 发送成功后由通道层登记。 */
export function rememberSelfMessage(id) {
  const s = id == null ? '' : String(id)
  if (!s) return
  SELF_MESSAGES.add(s)
  if (SELF_MESSAGES.size > SELF_MESSAGES_MAX) {
    const oldest = SELF_MESSAGES.values().next().value
    if (oldest != null) SELF_MESSAGES.delete(oldest)
  }
}

/** 引用的这条是不是她自己发的。 */
export function isSelfMessage(id) {
  return id != null && SELF_MESSAGES.has(String(id))
}

/** 通道标识 */
export const CHANNEL = 'qq'

/** 消息来源（onebot v11 常见字段） */
const MESSAGE_TYPES = Object.freeze(['group', 'private'])

/**
 * 解析一条原始事件，转成中间结构。
 * 认不出就返回 null —— 宁可不处理，也不猜。
 *
 * @param {object} raw
 * @returns {{ok:boolean, data?:object, error?:string}}
 */
export function parseRaw(raw = {}) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'raw 不是对象' }
  }
  const type = String(raw.message_type ?? raw.post_type ?? '')
  if (!MESSAGE_TYPES.includes(type) && type !== 'message') {
    return { ok: false, error: `不认识的事件类型：${type || '(空)'}` }
  }

  const isGroup = type === 'group' || (type === 'message' && raw.group_id != null)
  const groupId = raw.group_id != null ? String(raw.group_id) : null
  const userId = raw.user_id != null ? String(raw.user_id) : null

  if (isGroup && !groupId) return { ok: false, error: '群消息缺 group_id' }
  if (!isGroup && !userId) return { ok: false, error: '私聊缺 user_id' }

  const selfId = raw.self_id != null ? String(raw.self_id) : null

  // 整条消息按段解析：文字 + 图 + 语音 + 表情 + 引用 + 合并转发 + 文件 + 视频
  // 旧版只抽 text，其余全丢 —— 她于是「看不见图，也不知道有人引用了一条消息」。
  const parsed = parseMessage(raw.message ?? raw.raw_message ?? '', selfId)
  const text = parsed.text

  // 允许「只有图/只有语音」的消息进来：
  // 以前只要 text 为空就整条丢掉，群里发张图 @ 她，她完全不知道有人叫她。
  const hasNonText = parsed.images.length > 0 || parsed.records.length > 0 ||
    parsed.files.length > 0 || parsed.videos.length > 0 || parsed.faces.length > 0 ||
    parsed.forward != null
  if (!text.trim() && !hasNonText) return { ok: false, error: '空消息' }

  // 群名片：sender.card 优先（群昵称），退 nickname
  const card = raw.sender?.card != null ? String(raw.sender.card) : ''
  const nick = raw.sender?.nickname != null ? String(raw.sender.nickname) : ''
  const senderRole = raw.sender?.role != null ? String(raw.sender.role) : ''

  return {
    ok: true,
    data: {
      channel: isGroup ? 'qq-group' : 'qq-dm',
      groupId: isGroup ? groupId : null,
      userId,
      who: userId,
      text,
      at: Number(raw.time) ? Number(raw.time) * 1000 : Date.now(),
      source: 'chat',
      mentionsMe: parsed.atSelf,
      // P0-4（2026-12-09）：引用她自己的消息 = 在跟她说，跟 @ 同等强度。
      // 以前这里写死 false，于是「引用回复」永远不算硬信号，容易被当成没叫她。
      quotedMe: Boolean(parsed.reply?.id && isSelfMessage(parsed.reply.id)),
      toMe: false, // 由 core 结合白名单判定（这里只给事实：atSelf / quotedMe）

      // ---- 新增能力位（对齐旧版 15 项）----
      messageId: raw.message_id != null ? String(raw.message_id) : null,
      senderName: card || nick || null,
      senderCard: card || null,
      senderNick: nick || null,
      senderRole: senderRole || null, // owner / admin / member
      images: parsed.images,
      records: parsed.records,
      faces: parsed.faces,
      files: parsed.files,
      videos: parsed.videos,
      quote: parsed.reply ? { id: parsed.reply.id } : null,
      forward: parsed.forward,
      segments: parsed.segments.length,

      raw,
    },
  }
}

/**
 * 从 onebot 的 message 里抽纯文本。
 * @param {string|Array} message
 */
/**
 * 解析整条消息的所有段。
 *
 * 旧版只抽 text 段，其余全丢 —— 于是「她只看得见纯文字」：
 * 图、语音、表情、@、引用、合并转发全部视而不见。
 * 这一版把每一段都留下来，并且给出**人能读的占位文本**，
 * 这样模型至少知道「这里有一张图」「这里引用了一条消息」。
 *
 * @returns {{text:string, segments:object[], atSelf:boolean, images:object[], records:object[],
 *            faces:object[], reply:object|null, forward:object|null, files:object[], videos:object[]}}
 */
export function parseMessage(message, selfId = null) {
  const out = {
    text: '',
    segments: [],
    atSelf: false,
    images: [],
    records: [],
    faces: [],
    reply: null,
    forward: null,
    files: [],
    videos: [],
  }

  if (typeof message === 'string') {
    out.text = message
    return out
  }
  if (!Array.isArray(message)) return out

  const soft = [] // 非文字段的占位描述，拼进 text 让模型看得见
  for (const seg of message) {
    if (!seg || typeof seg !== 'object') continue
    const type = String(seg.type ?? '')
    const d = seg.data ?? {}
    out.segments.push({ type, data: d })

    switch (type) {
      case 'text':
        out.text += String(d.text ?? '')
        break
      case 'at':
        if (selfId != null && String(d.qq) === String(selfId)) {
          out.atSelf = true
        } else if (String(d.qq) === 'all') {
          soft.push('[@全体]')
        } else {
          soft.push(`[@${String(d.qq ?? '')}]`)
        }
        break
      case 'image': {
        out.images.push({ file: String(d.file ?? ''), url: String(d.url ?? ''), sub: String(d.sub_type ?? '') })
        soft.push(d.sub_type === '1' ? '[表情]' : '[图片]')
        break
      }
      case 'record':
      case 'voice': {
        out.records.push({ file: String(d.file ?? ''), url: String(d.url ?? ''), text: String(d.text ?? '') })
        soft.push('[语音]')
        break
      }
      case 'face': {
        out.faces.push({ id: String(d.id ?? '') })
        soft.push('[表情]')
        break
      }
      case 'mface': {
        out.faces.push({ id: String(d.emoji_id ?? ''), summary: String(d.summary ?? '') })
        soft.push(`[表情:${String(d.summary ?? '')}]`)
        break
      }
      case 'reply': {
        out.reply = { id: String(d.id ?? '') }
        soft.push('[引用]')
        break
      }
      case 'forward': {
        out.forward = { id: String(d.id ?? '') }
        soft.push('[合并转发]')
        break
      }
      case 'node': {
        // 合并转发的内联形式（有实现会把节点直接塞进 message 段，不另给 id）
        out.forward = out.forward ?? { inline: true, nodes: [] }
        out.forward.nodes.push(d)
        // 内联节点也要把内容抠出来：以前只压一个 [合并转发] 占位，
        // 用户看到的就是「合并转发（空的）」。
        const nd = d ?? {}
        const inner = Array.isArray(nd.content) ? nd.content
          : (Array.isArray(nd.data?.content) ? nd.data.content : [])
        const nick = String(nd.name ?? nd.nickname ?? nd.data?.name ?? nd.data?.nickname ?? '').trim()
        const body = inner
          .map((s) => (typeof s === 'string' ? s
            : (s?.type === 'text' ? String(s.data?.text ?? '')
              : (s?.type === 'image' ? '[图片]' : ''))))
          .join('')
          .trim()
        if (body) soft.push(nick ? `${nick}：${body}` : body)
        else soft.push('[合并转发]')
        break
      }
      case 'file': {
        out.files.push({ file: String(d.file ?? ''), name: String(d.name ?? ''), size: Number(d.size) || 0 })
        soft.push(`[文件:${String(d.name ?? '')}]`)
        break
      }
      case 'video': {
        out.videos.push({ file: String(d.file ?? ''), url: String(d.url ?? '') })
        soft.push('[视频]')
        break
      }
      case 'poke': {
        soft.push('[戳一戳]')
        break
      }
      case 'json':
      case 'xml':
        soft.push('[卡片消息]')
        break
      default:
        // 不认识的段：留个占位，别装作没发生
        if (type) soft.push(`[${type}]`)
        break
    }
  }

  // 非文字段接在正文后面。用空格隔开，避免和正文黏在一起念不清。
  if (soft.length) out.text = `${out.text}${out.text ? ' ' : ''}${soft.join(' ')}`.trim()
  return out
}

/**
 * 只取文字（兼容旧调用方）。
 * 新代码请用 parseMessage —— 它连图/语音/引用一起带出来。
 */
export function extractText(message) {
  if (typeof message === 'string') return message
  if (!Array.isArray(message)) return ''
  const parts = []
  for (const seg of message) {
    if (!seg || typeof seg !== 'object') continue
    if (seg.type === 'text') parts.push(String(seg.data?.text ?? ''))
    // 其他段（图片、表情）先不要文字，避免把内部 id 当话
  }
  return parts.join('')
}

/**
 * 原始事件 → Event。
 * scope 由 base.scopeFor 统一算，通道不自己拼。
 */
export function toChannelEvent(raw = {}) {
  const parsed = parseRaw(raw)
  if (!parsed.ok) return { ok: false, code: 'not_allowed', error: parsed.error }

  const p = parsed.data
  const scope = scopeFor({
    channel: p.channel,
    groupId: p.groupId,
    userId: p.userId,
  })
  if (!scope) {
    return { ok: false, code: 'not_allowed', error: '算不出 scope' }
  }

  // 适配器算好 scene 与能力声明（阶段 0 任务 3 / A1'）：
  // 群消息 scene='group'、私聊 scene='c2c'；能力表随事件带走，核心不猜通道。
  const scene = p.channel === 'qq-group' ? 'group' : 'c2c'
  // 阶段 9 补：入站图片要有「图」的概念（只带地址，不下载像素）。
  // 之前这里没映射，core 只看到文本里的「[图片]」占位，永远不知道对方发了图。
  const images = Array.isArray(p.images) ? p.images : []
  return toEvent({
    ...p,
    scope,
    scene,
    channelCaps: capabilities,
    // 这两个位是连接层查证后补的（qq-link deliver 时给）：
    // 走一遍 toChannelEvent 的测试/直连路径也要能带下去。
    inListedGroup: raw.inListedGroup === true,
    isFriend: raw.isFriend === true,
    media: images.map((im) => ({ type: 'image', ref: im.url || im.file, remote: true })),
  })
}

/**
 * Reply → 发送动作。只决定「发到哪」和「带什么」，不管怎么发。
 *
 * 图片必须能发出去：生图链路成功了但这里把 media 丢掉，
 * 表现就是「她说画好了，群里没图」—— 而且不报错，最难查。
 *
 * @param {object} reply
 * @param {{groupId?:string, userId?:string}} where
 */
export function outbound(reply = {}, where = {}) {
  const text = String(reply.text ?? '')
  const media = Array.isArray(reply.media) ? reply.media : []
  const voice = reply.voice ? String(reply.voice) : ''

  // 有图没字也算有效回复；只有语音也算（语音就是她说的话）
  if (!text.trim() && media.length === 0 && !voice.trim()) {
    return { ok: false, code: 'empty', error: '空回复不发' }
  }

  const isGroup = where.groupId != null
  const target = isGroup
    ? { type: 'group', id: String(where.groupId) }
    : { type: 'private', id: String(where.userId ?? '') }
  if (!target.id) return { ok: false, code: 'not_allowed', error: '没有发送目标' }

  /**
   * 媒体段统一处理。图片走 base64，文件/视频优先走路径或 URL
   * （Base64 传大文件会撑爆 WS 帧，NapCat 那边也会拒）。
   */
  const toBase64 = (bytes) => {
    const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
    return `base64://${b.toString('base64')}`
  }

  const images = media
    .filter((m) => m && (m.kind === 'image' || m.type === 'image'))
    .map((m) => {
      if (m.bytes) return toBase64(m.bytes)
      // ref 是核心带过来的「先落盘」引用（生图链路就是这种）
      return String(m.path ?? m.url ?? m.ref ?? '')
    })
    .filter(Boolean)

  // 文件与视频：只认路径/URL。没有就不发，不假装发了。
  const files = media
    .filter((m) => m && (m.kind === 'file' || m.type === 'file'))
    .map((m) => ({ file: String(m.path ?? m.url ?? m.ref ?? ''), name: String(m.name ?? '') }))
    .filter((f) => f.file)

  const videos = media
    .filter((m) => m && (m.kind === 'video' || m.type === 'video'))
    .map((m) => String(m.path ?? m.url ?? m.ref ?? ''))
    .filter(Boolean)

  return {
    ok: true,
    data: {
      target,
      text,
      // 分段是上游的事；这里只按 parts 原样发
      parts: Array.isArray(reply.parts) && reply.parts.length ? reply.parts : (text ? [text] : []),
      // 图单独给一份，连接层按顺序「先图后字」或「先字后图」都行
      images,
      files,
      videos,
      // 要念的话。合成在连接层做（那里才知道 QQ 要 silk 还是 wav）
      voice: voice || null,
      // 引用回复：带上就发 reply 段
      replyTo: reply.replyTo ?? where.replyTo ?? null,
      // 表情回应（给这条消息贴表情）
      reactTo: reply.reactTo ?? null,
      reactCode: reply.reactCode ?? null,
      // 合并转发：节点数组，连接层组 forward 段
      forwardNodes: Array.isArray(reply.forwardNodes) ? reply.forwardNodes : null,
    },
  }
}

/**
 * 通道能力：对齐旧版 15 项。
 *
 * 每一项在这里写 true，就必须在 qq-link.js 里真有对应的 API 调用 ——
 * 旧版把这张表写成「按模式硬编码」，NapCat 关了什么它也不会变，
 * 面板显示 15/15 全绿但实际用不了。这里宁可据实写。
 */
export const capabilities = Object.freeze({
  ...defaultCapabilities(),
  images: true,
  voice: true,
  recall: true,
  react: true,

  // ---- 与旧版 capabilities.js 对齐的 15 项 ----
  groupAllMessages: true, // 群全量消息
  groupCard: true, // 群名片（sender.card）
  memberList: true, // 群成员列表
  recallEvent: true, // 撤回事件
  pokeEvent: true, // 戳一戳
  mergedForwardIn: true, // 合并转发（入）
  reactionEvent: true, // 表情回应事件
  quoteOut: true, // 引用回复（出）
  voiceOut: true, // 语音发送（出）
  fileOut: true, // 文件发送
  videoOut: true, // 视频发送
  groupAdmin: true, // 群管理
  realUsage: true, // 真实用量
  stt: true, // 语音转写
  roster: true, // 名册（群/好友列表）

  // 合并转发（出）
  mergedForwardOut: true,
})

/** 适配器对象（交给 registry.registerChannel） */
export const adapter = Object.freeze({
  id: CHANNEL,
  capabilities,
  parseRaw,
  inbound: toChannelEvent,
  outbound,
})

/** 自检 */
export function selfTest() {
  const cases = []

  /* ---- 发图（生图链路成功的最后一环） ---- */
  {
    const r = outbound(
      { text: '画好了。', media: [{ kind: 'image', bytes: Buffer.from('PNG') }] },
      { groupId: '123' },
    )
    cases.push({
      name: '带图的回复能出站',
      pass: r.ok && r.data.images.length === 1,
      got: r.ok ? String(r.data.images.length) : r.error,
    })
    cases.push({
      name: '图片转成 base64（QQ 要数据不要本地路径）',
      pass: r.ok && r.data.images[0].startsWith('base64://'),
      got: r.ok ? r.data.images[0].slice(0, 20) : '',
    })

    // 只有图没有字，也得发得出去
    const imgOnly = outbound({ text: '', media: [{ kind: 'image', bytes: Buffer.from('X') }] }, { groupId: '1' })
    cases.push({
      name: '只有图没字也能发',
      pass: imgOnly.ok === true,
      got: imgOnly.ok ? 'ok' : imgOnly.error,
    })

    // 真·空回复才拒
    const empty = outbound({ text: '   ', media: [] }, { groupId: '1' })
    cases.push({ name: '真·空回复仍然拒发', pass: empty.ok === false })

    // 旧行为不能坏：纯文字照常发
    const textOnly = outbound({ text: '在呢' }, { groupId: '1' })
    cases.push({
      name: '纯文字照常发（旧行为没坏）',
      pass: textOnly.ok && textOnly.data.text === '在呢' && textOnly.data.images.length === 0,
    })
  }

  // 群消息
  const g = parseRaw({
    message_type: 'group',
    group_id: 123,
    user_id: 456,
    message: [{ type: 'text', data: { text: '在吗' } }],
    time: 1730000000,
  })
  cases.push({
    name: '群消息能解析',
    pass: g.ok && g.data.channel === 'qq-group' && g.data.text === '在吗',
    got: g.ok ? g.data.scope ?? g.data.channel : g.error,
  })

  // 私聊
  const d = parseRaw({ message_type: 'private', user_id: 789, message: 'hi' })
  cases.push({ name: '私聊能解析', pass: d.ok && d.data.channel === 'qq-dm' })

  // 空消息拒收
  const e = parseRaw({ message_type: 'group', group_id: 1, user_id: 2, message: '   ' })
  cases.push({ name: '空消息拒收', pass: e.ok === false })

  // 不认识的事件类型
  const n = parseRaw({ post_type: 'notice', notice_type: 'x' })
  cases.push({ name: '通知类事件不当消息', pass: n.ok === false })

  // 文本段抽取
  cases.push({
    name: '只抽 text 段',
    pass: extractText([{ type: 'text', data: { text: 'a' } }, { type: 'image', data: { file: 'x' } }]) === 'a',
  })

  // outbound 拒绝空
  cases.push({ name: '空回复不发送', pass: outbound({ text: '  ' }, { groupId: '1' }).ok === false })

  // outbound 目标
  const out = outbound({ text: 'hi' }, { groupId: '123' })
  cases.push({ name: '群目标正确', pass: out.ok && out.data.target.type === 'group' && out.data.target.id === '123' })

  return { ok: cases.every((c) => c.pass), cases }
}
