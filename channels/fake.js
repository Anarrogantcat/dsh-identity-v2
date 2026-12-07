/**
 * 假通道：测试用，不真发任何东西。
 *
 * 它本身就是 channels/ 的实现之一，不算违反「0~5 不碰通道」——
 * 不碰的是真实 QQ / OneBot。
 *
 * 用法：
 *   const ch = createFakeChannel()
 *   const ev = ch.feed('你好', { groupId: '123', who: 'u1' })
 *   // ... 交给 mind.handle(ev)
 *   ch.sent    // 已发出的 Reply 数组，断言用
 */
import { toEvent, defaultCapabilities } from './base.js'

/**
 * @param {{channel?:string, capabilities?:object}} opts
 */
export function createFakeChannel(opts = {}) {
  const channel = String(opts.channel ?? 'fake')
  /** 发出去的东西都存这 */
  const sent = []
  /** 收到的原始消息（调试用） */
  const received = []
  let seq = 0

  const adapter = {
    id: channel,
    capabilities: { ...defaultCapabilities(), ...(opts.capabilities ?? {}) },

    /**
     * inbound：把一条「原始消息」变成 Event。
     * 故意做得比真通道简单：scope 直接算好。
     */
    inbound(raw = {}) {
      received.push(raw)
      const made = toEvent({
        at: raw.at ?? Date.now(),
        source: raw.source ?? 'chat',
        channel,
        scope: raw.scope,
        groupId: raw.groupId,
        userId: raw.userId,
        sessionId: raw.sessionId,
        who: raw.who ?? null,
        relation: raw.relation ?? 'stranger',
        text: raw.text ?? '',
        media: raw.media ?? [],
        quote: raw.quote ?? null,
        raw: raw.raw ?? null,
        // 假通道也声明能力、也带 scene（阶段 0 任务 3 / A1'）：
        // 少了这两样，测试里的 Event 和真通道的 Event 就不是一个形状。
        channelCaps: adapter.capabilities,
        scene: raw.scene,
      })
      if (!made.ok) return null
      return made.data
    },

    /** outbound：不真发，存起来 */
    async outbound(reply) {
      sent.push(reply)
      return { ok: true }
    },

    describe() {
      return { id: channel, capabilities: adapter.capabilities, sent: sent.length }
    },
  }

  /**
   * 便捷方法：直接造一条 Event，跳过 raw 层。
   * @param {string} text
   * @param {{groupId?:string, userId?:string, sessionId?:string, who?:string, relation?:string,
   *          channel?:string, media?:any[], at?:number, source?:string,
   *          mentionsMe?:boolean, toMe?:boolean}} where
   */
  function feed(text = '', where = {}) {
    seq++
    return adapter.inbound({
      text: String(text),
      who: where.who ?? `u${seq}`,
      relation: where.relation ?? 'stranger',
      groupId: where.groupId,
      userId: where.userId,
      sessionId: where.sessionId,
      channel: where.channel ?? channel,
      media: where.media ?? [],
      at: where.at ?? Date.now(),
      source: where.source ?? 'chat',
      // 意图判断要靠这两个；不往下传的话 intent 永远只能看到「没被叫到」
      mentionsMe: where.mentionsMe === true,
      toMe: where.toMe === true,
    })
  }

  /** 取走并清空已发送（测试里常用） */
  function drain() {
    const out = sent.slice()
    sent.length = 0
    return out
  }

  return Object.assign(adapter, {
    sent,
    received,
    feed,
    drain,
    reset() {
      sent.length = 0
      received.length = 0
      seq = 0
    },
  })
}

/** 默认导出一个现成实例，方便直接 import */
export default createFakeChannel()
