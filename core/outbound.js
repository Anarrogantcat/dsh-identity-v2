/**
 * 出站前的通道能力降级。
 *
 * 为什么必须在**发之前**降级：
 *   mind / 命令层产出的回复是「我想说什么」，不是「这个通道能发什么」。
 *   同一条回复（文字 + 图 + 语音 + 引用）在 QQ 上都能发，
 *   在 web 面板或别的通道上可能一样都发不了。
 *   如果通道自己「尽力而为」，失败会发生在 send 里：
 *   要么整条回复丢掉，要么发出去一半（文字到了、图 404）。
 *   在发之前按能力裁一遍，最坏也只是少发点东西，而且说清楚少了什么。
 *
 * v12 §3.2 的原话就是在这里落地：
 *   `if (!caps.voice && out.voice) out.voice = null;`
 *   `if (!caps.images && out.media?.length) { out.text += '（这边发不了图）'; out.media = [] }`
 *
 * 两条边界：
 *   · **不改入参**：回复对象可能还被审计/面板读着，降级不能就地改写；
 *   · **降级后不许是空回复**：只剩被摘掉的语音/媒体时，要留一句人话
 *     （「（这边发不了语音）」），否则用户那边就是一片空白，比报错还难查。
 */

import { getChannel } from './registry.js'

/** 媒体种类 → 通道能力键。不认识的种类保持原样，宁可发不明白也别悄悄丢 */
const MEDIA_CAP = Object.freeze({
  image: 'images',
  file: 'fileOut',
  video: 'videoOut',
})

const MEDIA_NOTE = Object.freeze({
  image: '（这边发不了图）',
  file: '（这边发不了文件）',
  video: '（这边发不了视频）',
})

/**
 * 这条事件来的通道有哪些能力。
 *
 * 先问注册表里的适配器（它最权威），拿不到再看事件快照
 * （channelCaps 是 channels/base.toEvent 写进去的，假通道/测试常用）。
 * 两个都没有 = 全不支持：宁可降级，也不要往一个陌生的通道里发图。
 *
 * @param {{channel?:string, channelCaps?:object}} ev
 * @returns {object} 能力表（空对象表示什么都不会）
 */
export function capsOf(ev = {}) {
  const id = String(ev?.channel ?? '')
  if (id) {
    const caps = getChannel(id)?.capabilities
    if (caps && typeof caps === 'object') return { ...caps }
  }
  if (ev?.channelCaps && typeof ev.channelCaps === 'object') return { ...ev.channelCaps }
  return {}
}

/**
 * 按能力裁一条回复。
 *
 * @param {{text?:string, voice?:string|null, media?:Array<{kind?:string}>|null, replyTo?:*, forwardNodes?:*}} reply
 * @param {object} caps  通道能力（见 capsOf）
 * @returns {{reply:object, dropped:string[]}} 新回复 + 被摘掉的东西（给审计）
 */
export function degrade(reply, caps = {}) {
  const out = { ...(reply ?? {}) }
  const dropped = []
  const notes = []

  // ---- 语音：通道不会念就退回文字 ----
  if (out.voice && caps.voice !== true) {
    out.voice = null
    dropped.push('voice')
    // 有文字就靠文字说话；只有语音时得补一句，不然是空回复
    if (!String(out.text ?? '').trim()) notes.push('（这边发不了语音）')
  }

  // ---- 媒体：能发哪种留哪种，不能发的换成一句人话 ----
  if (Array.isArray(out.media) && out.media.length) {
    const keep = []
    for (const m of out.media) {
      const kind = String(m?.kind ?? 'image')
      const capKey = MEDIA_CAP[kind]
      // 不认识的种类（未来加的）不做判断，原样保留
      if (!capKey || caps[capKey] === true) {
        keep.push(m)
        continue
      }
      dropped.push(`media:${kind}`)
      notes.push(MEDIA_NOTE[kind] ?? '（这边发不了这个）')
    }
    if (keep.length !== out.media.length) out.media = keep
  }

  // ---- 引用 / 合并转发：通道不支持就别带 ----
  if (out.replyTo != null && caps.quoteOut !== true) {
    out.replyTo = null
    dropped.push('quote')
  }
  if (out.forwardNodes != null && caps.mergedForwardOut !== true) {
    out.forwardNodes = null
    dropped.push('forward')
  }

  // 媒体被摘掉时按 v12 的写法补文字：不是静默丢，也不是发空
  if (notes.length) {
    const text = String(out.text ?? '').trim()
    out.text = text ? `${text}\n${notes.join('')}` : notes.join('')
  }

  return { reply: out, dropped }
}
