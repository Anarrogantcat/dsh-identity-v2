/**
 * 通道接口约定（无实现，仅文档 + 校验）。
 *
 * 通道只做一件事：外部格式 ⇄ 统一 Event/Reply。
 * 它不认识情绪、记忆、人格。它不知道该不该回话。
 *
 * 一个通道适配器长这样：
 *   {
 *     id: 'qq-group',
 *     capabilities: { images, voice, recall, react },
 *     inbound(raw)  → Event | null      // 算好 scope 再交上来
 *     outbound(reply) → Promise<void>
 *   }
 */
import { makeEvent } from '../core/event.js'

/** 声明一个通道需要实现什么（校验用） */
export const CONTRACT = Object.freeze({
  required: ['id', 'inbound', 'outbound'],
  optional: ['capabilities', 'describe', 'start', 'stop'],
})

/**
 * 校验一个通道适配器是否合规。
 * @returns {{ok:boolean, code?:string, error?:string}}
 */
export function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    return { ok: false, code: 'not_allowed', error: '适配器不是对象' }
  }
  for (const k of CONTRACT.required) {
    if (adapter[k] == null) return { ok: false, code: 'not_allowed', error: `缺少 ${k}` }
  }
  if (typeof adapter.id !== 'string' || !adapter.id.trim()) {
    return { ok: false, code: 'not_allowed', error: 'id 必须是非空字符串' }
  }
  if (typeof adapter.inbound !== 'function') {
    return { ok: false, code: 'not_allowed', error: 'inbound 必须是函数' }
  }
  if (typeof adapter.outbound !== 'function') {
    return { ok: false, code: 'not_allowed', error: 'outbound 必须是函数' }
  }
  const caps = adapter.capabilities
  if (caps != null && (typeof caps !== 'object' || Array.isArray(caps))) {
    return { ok: false, code: 'not_allowed', error: 'capabilities 必须是对象' }
  }
  return { ok: true, data: adapter }
}

/**
 * 通道算 scope 的唯一入口。核心不自己拼。
 *
 *   qq-group → group:<群号>
 *   qq-dm    → dm:<用户号>
 *   web      → web:<会话id>
 *
 * scope 缺失 → 直接报错，不许进核心。宁可丢这条，也不要它污染别的域。
 */
export function scopeFor({ channel, groupId, userId, sessionId } = {}) {
  const ch = String(channel ?? '')
  if (ch === 'qq-group' && groupId) return `group:${groupId}`
  if (ch === 'qq-dm' && userId) return `dm:${userId}`
  if (ch === 'web') return `web:${sessionId ?? 'default'}`
  if (groupId) return `group:${groupId}`
  if (userId) return `dm:${userId}`
  if (sessionId) return `web:${sessionId}`
  return null
}

/**
 * 通道通用的事件包装：把 inbound 里的原始数据转成 Event。
 * 各通道可以不用它，但用它能少写一堆校验。
 */
export function toEvent(raw = {}) {
  const scope = raw.scope ?? scopeFor(raw)
  const made = makeEvent({
    at: raw.at,
    source: raw.source ?? 'chat',
    channel: raw.channel ?? 'unknown',
    scope: scope ?? '',
    who: raw.who ?? null,
    senderName: raw.senderName ?? null,
    senderCard: raw.senderCard ?? null,
    relation: raw.relation ?? null,
    text: raw.text ?? '',
    media: raw.media ?? [],
    quote: raw.quote ?? null,
    raw: raw.raw ?? null,
    // 通道能力与 scene：适配器算好、显式带下去（阶段 0 任务 3 / A1'）。
    // 不在这里带，核心只能靠 scope 猜 scene，能力表核心永远读不到。
    channelCaps: raw.channelCaps ?? {},
    scene: raw.scene,
    // 意图判断的两个硬信号必须带下去。
    // 早期版本的 toEvent 不认识这两个字段，于是它们到核心就没了，
    // 表现成「明明 @ 了却不回」—— 静默丢字段比报错更难查。
    mentionsMe: raw.mentionsMe === true,
    toMe: raw.toMe === true,
    // 群成员私聊放行（dmFromGroupMembers）要靠它：
    // 私聊消息带上「这个人来自她允许的群」这个事实，核心才判得了。
    // 和 mentionsMe 当年一样的教训 —— 不在这里显式带下去，核心永远读不到。
    inListedGroup: raw.inListedGroup === true,
    // 好友私聊放行（dmFromFriends）同理：连接层查 get_friend_list 后标这一位。
    isFriend: raw.isFriend === true,
  })
  if (!made.ok) return made
  // scene 已由 makeEvent 按 raw.scene ?? sceneOf(scope) 定好，不再覆盖。
  return made
}

/** 通道能力默认值（新通道不写 capabilities 时的保守默认） */
export function defaultCapabilities() {
  return { images: false, voice: false, recall: false, react: false }
}
