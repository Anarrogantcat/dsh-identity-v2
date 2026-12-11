/**
 * Event / Reply 模型 + 构造与校验。
 *
 * 铁律（方案 §3.4 / §3.5）：
 *   · scope 必有，缺失直接报错，不许进核心
 *   · channel 只是字符串，加通道 = 加新字符串，核心零改动
 *   · 渠道特有信息全放 raw，核心不读
 *   · core/ 绝不 import channels/ 或 sources/
 */

/** 事件来源类型 */
export const SOURCES = Object.freeze(['chat', 'read', 'watch', 'think', 'act'])

/** 关系档位 */
export const RELATIONS = Object.freeze(['owner', 'familiar', 'stranger'])

/** scope → scene 的推导。scene 只决定人设语气。 */
export function sceneOf(scope) {
  const s = String(scope ?? '')
  if (s.startsWith('group:')) return 'group'
  if (s.startsWith('dm:')) return 'c2c'
  if (s.startsWith('web:')) return 'web'
  // 以后 bili:/read:/watch: 之类，统一按 web 对待
  return 'web'
}

/** scope 前缀是否合法 */
export function isValidScope(scope) {
  const s = String(scope ?? '')
  if (!s) return false
  const head = s.split(':')[0]
  return ['group', 'dm', 'web', 'bili', 'read', 'watch'].includes(head) && s.includes(':')
}

let seq = 0
function nextId(prefix = 'ev') {
  seq = (seq + 1) % 1e9
  return `${prefix}_${Date.now().toString(36)}_${seq.toString(36)}`
}

/**
 * 构造一个 Event。
 * @returns {{ok:boolean, code?:string, error?:string, data?:object}}
 */
export function makeEvent(input = {}) {
  const scope = String(input.scope ?? '')
  if (!isValidScope(scope)) {
    return { ok: false, code: 'not_allowed', error: `scope 非法或缺失：${scope || '(空)'}` }
  }
  const source = String(input.source ?? 'chat')
  if (!SOURCES.includes(source)) {
    return { ok: false, code: 'not_allowed', error: `source 非法：${source}` }
  }
  // relation 不在这里默认成 'stranger'：
  //   通道层的「缺省陌生人」会让 mind 的 1.3 段永远跳过（它只在 relation 为空时真算），
  //   结果 主人/认得的人 永远推不出来 —— 记忆的 pinned、情绪的 owner 阈值、人格观测的门槛全都吃不到。
  //   这里留 null = 「没给」，由 mind 按 主人 > 认得 > 陌生人 推（关系是系统的判断，不是通道的口径）。
  const relation = input.relation == null ? null : String(input.relation)
  if (relation != null && !RELATIONS.includes(relation)) {
    return { ok: false, code: 'not_allowed', error: `relation 非法：${relation}` }
  }

  return {
    ok: true,
    data: {
      id: String(input.id ?? nextId()),
      at: Number(input.at) || Date.now(),
      source,
      channel: String(input.channel ?? 'unknown'),
      // 通道能力声明（阶段 0 任务 3 / A1'）：这条来路能干什么。
      // 只在 Event 上带一份快照，core 不反查通道表 —— 加通道仍是加字符串。
      channelCaps:
        input.channelCaps && typeof input.channelCaps === 'object' ? { ...input.channelCaps } : {},
      scope,
      // scene 优先用适配器传入的（适配器知道这条消息的来路），
      // 没传才按 scope 推 —— scope 推不出来「qq 群里的私聊」这种细活。
      scene: input.scene ?? sceneOf(scope),
      who: input.who == null ? null : String(input.who),
      // 群名片/昵称：人卡显示「谁」要靠它。以前没这个字段，
      // 人卡只能拿 QQ 号当名字（主人截图：一排 2722625807）。
      senderName: input.senderName == null ? null : String(input.senderName),
      senderCard: input.senderCard == null ? null : String(input.senderCard),
      relation,
      text: String(input.text ?? ''),
      media: Array.isArray(input.media) ? input.media.map(normalizeMedia) : [],
      quote: input.quote ?? null,
      // 意图判断要用：这条是不是在跟她说话。
      // 必须进 Event —— 放在 raw 里 core 永远读不到（raw 是「核心永远不读」的字段）。
      mentionsMe: input.mentionsMe === true,
      toMe: input.toMe === true,
      // 私聊来自「白名单里的群」—— dmFromGroupMembers 用。
      // 同样必须进 Event：放进 raw 里 core 读不到（raw 是「核心永远不读」的字段）。
      inListedGroup: input.inListedGroup === true,
      // 私聊的人是好友 —— dmFromFriends 用（连接层查 get_friend_list 后标）。
      isFriend: input.isFriend === true,
      raw: input.raw ?? null, // 核心永远不读
    },
  }
}

function normalizeMedia(m) {
  if (!m || typeof m !== 'object') return { type: 'unknown', ref: String(m ?? '') }
  // draw 的 media 用 {kind:'image'}（自检/工具习惯），Event 的 media 用 type。
  // 只认 type 会把「图」记成 unknown，outbound 的图片分支就再也走不到。
  const out = { type: String(m.type ?? m.kind ?? 'unknown'), ref: String(m.ref ?? '') }
  // 生图/文件类媒体是「先落盘、再发路径」：协议细节留在通道层，
  // 核心只把路径带过去，通道自己决定 base64 还是 upload_file。
  if (m.path != null) out.path = String(m.path)
  if (m.name != null) out.name = String(m.name)
  return out
}

/** 校验一个已存在的 Event 结构（收到外部事件时用） */
export function validateEvent(ev) {
  if (!ev || typeof ev !== 'object') return { ok: false, code: 'not_allowed', error: '不是对象' }
  if (!isValidScope(ev.scope)) return { ok: false, code: 'not_allowed', error: 'scope 非法' }
  if (!SOURCES.includes(String(ev.source))) return { ok: false, code: 'not_allowed', error: 'source 非法' }
  return { ok: true, data: ev }
}

/**
 * 构造 Reply。text 为空且无 media 视为「不说」。
 */
export function makeReply(input = {}) {
  const text = String(input.text ?? '')
  const media = Array.isArray(input.media) ? input.media : []
  if (!text.trim() && media.length === 0) {
    return { ok: false, code: 'empty', error: 'Reply 既没有文本也没有媒体，应返回 null' }
  }
  return {
    ok: true,
    data: {
      text,
      voice: input.voice ? String(input.voice) : null, // 语音文本（与 text 可不同）
      sticker: input.sticker ? String(input.sticker) : null,
      media: media.map(normalizeMedia),
      replyTo: input.replyTo ? String(input.replyTo) : null,
      splitHint: input.splitHint ?? null,
      meta: input.meta ?? null,
    },
  }
}

/** 校验 Reply */
export function validateReply(r) {
  if (r == null) return { ok: true, data: null } // null 是合法的「不说话」
  if (typeof r !== 'object') return { ok: false, code: 'not_allowed', error: 'Reply 不是对象' }
  const hasText = String(r.text ?? '').trim().length > 0
  const hasMedia = Array.isArray(r.media) && r.media.length > 0
  const hasSticker = Boolean(r.sticker)
  if (!hasText && !hasMedia && !hasSticker) {
    return { ok: false, code: 'empty', error: 'Reply 为空' }
  }
  return { ok: true, data: r }
}

/** 自检 */
export function selfTest() {
  const good = makeEvent({ scope: 'group:123', channel: 'fake', text: 'hi', who: 'u1' })
  const bad = makeEvent({ scope: '', channel: 'fake' })
  return {
    ok: good.ok === true && bad.ok === false,
    detail: {
      good: good.ok,
      badCode: bad.code,
      leaked: bad.ok === false ? bad.error : null,
      scene: good.ok ? good.data.scene : null,
    },
  }
}

