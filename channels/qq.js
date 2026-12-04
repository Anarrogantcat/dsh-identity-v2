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
 * Reply → 发送动作。只决定「发到哪」，不管怎么发。
 * @param {object} reply
 * @param {{groupId?:string, userId?:string}} where
 */
export function outbound(reply = {}, where = {}) {
  const text = String(reply.text ?? '')
  if (!text.trim()) return { ok: false, code: 'empty', error: '空回复不发' }

  const isGroup = where.groupId != null
  const target = isGroup ? { type: 'group', id: String(where.groupId) } : { type: 'private', id: String(where.userId ?? '') }
  if (!target.id) return { ok: false, code: 'not_allowed', error: '没有发送目标' }

  return {
    ok: true,
    data: {
      target,
      text,
      // 分段是上游的事；这里只按 parts 原样发
      parts: Array.isArray(reply.parts) && reply.parts.length ? reply.parts : [text],
      replyTo: reply.replyTo ?? null,
    },
  }
}

/** 通道能力：QQ 支持图片，语音要看部署，先保守 */
export const capabilities = Object.freeze({
  ...defaultCapabilities(),
  images: true,
  voice: false,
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
