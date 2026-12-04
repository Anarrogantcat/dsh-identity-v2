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

  // 文本抽取：onebot 的 message 可能是字符串或段数组
  const text = extractText(raw.message ?? raw.raw_message ?? '')
  if (!text.trim()) return { ok: false, error: '空消息' }

  // 是否叫到她的名字 / @ 她
  const selfId = raw.self_id != null ? String(raw.self_id) : null
  const atSelf = Array.isArray(raw.message)
    ? raw.message.some((seg) => seg?.type === 'at' && String(seg?.data?.qq) === selfId)
    : false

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
      mentionsMe: atSelf,
      toMe: false, // 由调用方结合白名单判定，通道不猜
      raw,
    },
  }
}

/**
 * 从 onebot 的 message 里抽纯文本。
 * @param {string|Array} message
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

  return toEvent({ ...p, scope })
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

  // OneBot v11 的图片段格式：
  //   [{ type:'image', data:{ file:'base64://...' } }]  或  data:{ path } / data:{ url }
  // 统一转成 file 字段，交给连接层组装
  const images = media
    .filter((m) => m && (m.kind === 'image' || m.type === 'image'))
    .map((m) => {
      // 有 bytes 就转 base64（本地文件发不出去，QQ 那边要的是数据或可访问地址）
      if (m.bytes) {
        const b = Buffer.isBuffer(m.bytes) ? m.bytes : Buffer.from(m.bytes)
        return `base64://${b.toString('base64')}`
      }
      // 没有字节时退到路径/URL：让连接层自己想办法（本机部署常见）
      return String(m.path ?? m.url ?? '')
    })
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
      // 要念的话。合成在连接层做（那里才知道 QQ 要 silk 还是 wav）
      voice: voice || null,
      replyTo: reply.replyTo ?? null,
    },
  }
}

/** 通道能力：QQ 支持图片和语音（语音要本机合成，见 core/voice.js） */
export const capabilities = Object.freeze({
  ...defaultCapabilities(),
  images: true,
  voice: true,
  recall: true,
  react: false,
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
