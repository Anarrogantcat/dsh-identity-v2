/**
 * 核心入口：handle(event) → Reply | null
 *
 * 这是整条链路的骨架。阶段 0 的职责：
 *   · 事件从 inbound 走到 reply 全程通
 *   · 四个业务模块（情绪/记忆/人格/承诺）都还是 stub —— 允许
 *   · 真正做事的是基础设施：config / auditor / persona / scheduler / taskguard
 *
 * 铁律：core/ 绝不 import channels/ 或 sources/。
 * 本文件只认 Event 结构，不认「消息从 QQ 来还是从 web 来」。
 */
import { makeEvent, makeReply, validateEvent, validateReply, sceneOf } from './event.js'
import { loadConfig } from './infra/config.js'
import { auditSync, audit } from './infra/audit.js'
import { buildPersona } from './persona.js'
import { redactOutbound } from './infra/redact.js'
import * as mood from './mood.js'
import * as memory from './memory.js'
import * as traits from './traits.js'
import * as promise from './promise.js'

/* ---------------- 阶段 1~4 的 stub 区 ----------------
 * 这些函数现在都是空实现。接口在、链路通，就算阶段 0 达标。
 * 真实现放到对应阶段，不允许提前注册空的 tick。
 */

/** 情绪（阶段 1 已实现，见 core/mood.js） */
export const moodStub = {
  decay() {
    return {}
  },
  snapshot() {
    return { seven: {}, needs: {} }
  },
  line() {
    return ''
  },
}

/** 记忆（阶段 2 实现） */
export const memoryStub = {
  add() {
    return null
  },
  query() {
    return []
  },
  sweep() {
    return { dropped: 0 }
  },
}

/** 人格（阶段 3 实现） */
export const traitsStub = {
  pick() {
    return { durable: [], tentative: [] }
  },
  review() {
    return { reviewed: 0 }
  },
}

/** 承诺（阶段 4 实现） */
export const promiseStub = {
  due() {
    return { ran: 0 }
  },
}

/** 意图（阶段 5 实现） */
export const intentStub = {
  decide(ev) {
    // 阶段 0 的占位判断：有人说话就回，够跑通链路
    return { reply: true, reason: 'stub', signal: 'soft' }
  },
}

/** 回复组装（阶段 5 实现） */
export const replyStub = {
  compose({ ev }) {
    return { text: `（stub）收到来自 ${ev.scope} 的一句：${ev.text}` }
  },
}

/* ---------------- 依赖注入 ----------------
 * 阶段 1~5 各自把自己的实现塞进来，mind 不改。
 */
const impl = {
  mood,
  memory,
  traits,
  promise,
  intent: intentStub,
  reply: replyStub,
  llm: null,
  capabilities: null,
}

export function install(partial = {}) {
  for (const [k, v] of Object.entries(partial)) {
    if (v != null) impl[k] = v
  }
  return { ok: true, data: Object.keys(impl) }
}

export function currentImpl() {
  return { ...impl }
}

/* ---------------- 主流程 ---------------- */

/**
 * 处理一个事件。
 * @param {object} raw  Event 或可构造成 Event 的对象
 * @param {{cfg?:object, now?:number}} opts
 * @returns {Promise<{ok:boolean, data?:object|null, code?:string, error?:string}>}
 */
export async function handle(raw, opts = {}) {
  // 1) 规范化 + 校验。scope 缺失直接拒，不许进核心。
  const made = raw?.id && raw?.scope ? { ok: true, data: raw } : makeEvent(raw)
  if (!made.ok) {
    void audit('reply.blocked', { reason: made.error, code: made.code, eventClass: 'decision' })
    return { ok: false, code: made.code ?? 'not_allowed', error: made.error }
  }
  const ev = made.data
  const v = validateEvent(ev)
  if (!v.ok) {
    void audit('reply.blocked', { reason: v.error, code: v.code, eventClass: 'decision' })
    return { ok: false, code: v.code, error: v.error }
  }

  const cfg = opts.cfg ?? (await loadConfig())
  const at = Number(opts.now) || ev.at || Date.now()

  // 2) 情绪回落：每次 handle 前必调（旧库缺的就是这一步）
  try {
    await impl.mood.decay?.({ now: at, cfg })
  } catch {
    /* 情绪坏了不许挡住主流程 */
  }

  // 2.5) 从这条消息里提情绪（关键词打分，阶段 1）
  try {
    if (ev.text) await impl.mood.fromText?.(ev.text, { role: ev.relation, who: ev.who, at })
  } catch {
    /* ignore */
  }

  // 3) 意图：要不要回
  let decision
  try {
    decision = impl.intent.decide(ev, { cfg, now: at })
    if (decision && typeof decision.then === 'function') decision = await decision
  } catch (err) {
    decision = { reply: false, reason: 'intent-error', error: String(err?.message ?? err) }
  }
  if (!decision?.reply) {
    void audit('reply.blocked', {
      reason: decision?.reason ?? 'no-reply',
      scope: ev.scope,
      signal: decision?.signal ?? null,
    })
    return { ok: true, data: null }
  }

  // 4) 组装上下文：情绪 + 生长人格 + 人设
  let moodLine = ''
  try {
    moodLine = impl.mood.line?.({ now: at }) ?? ''
  } catch {
    moodLine = ''
  }
  let traits = { durable: [], tentative: [] }
  try {
    traits = impl.traits.pick?.({ scope: ev.scope, who: ev.who }) ?? traits
  } catch {
    /* ignore */
  }

  const persona = buildPersona({
    scope: ev.scope,
    scene: sceneOf(ev.scope),
    traits,
    moodLine,
    budget: cfg?.persona?.maxChars ?? 1400,
    baseText: cfg?.persona?.base ?? '',
  })
  void audit('persona.build', {
    scope: ev.scope,
    used: persona.data.used,
    dropped: persona.data.dropped,
    boundariesIntact: persona.data.boundariesIntact,
    eventClass: 'decision',
  })

  // 5) 组装回复
  let draft
  try {
    draft = await impl.reply.compose({
      ev,
      cfg,
      now: at,
      persona: persona.data.text,
      moodLine,
      traits,
      impl,
    })
  } catch (err) {
    void audit('reply.blocked', {
      reason: 'reply-error',
      scope: ev.scope,
      error: String(err?.message ?? err),
    })
    return { ok: false, code: 'error', error: String(err?.message ?? err) }
  }

  const reply = makeReply(draft ?? {})
  if (!reply.ok) {
    // 空回复是合法的「不说话」，不记 blocked
    return { ok: true, data: null }
  }
  const rv = validateReply(reply.data)
  if (!rv.ok) return { ok: false, code: rv.code, error: rv.error }

  // 6) 出口脱敏：防止她把配置念出来
  const out = { ...reply.data, text: redactOutbound(reply.data.text, cfg) }
  if (out.voice) out.voice = redactOutbound(out.voice, cfg)

  // 7) 记忆写入（阶段 2 落地）。必须 await：
  //    不 await 的话写入还在队列里，调用方立刻读会读到空 —— 踩过这个坑。
  //    但失败绝不许挡住回话，所以包在 try 里吞掉。
  let memoryId = null
  try {
    const mr = await impl.memory.add?.(ev, { cfg, now: at })
    if (mr?.ok) memoryId = mr.data?.id ?? null
  } catch {
    /* 记忆坏了不影响这次回话 */
  }

  void audit('reply.out', {
    scope: ev.scope,
    len: out.text.length,
    parts: out.splitHint ?? 1,
    eventClass: 'decision',
  })

  return { ok: true, data: out }
}

/** 健康快照（面板用） */
export async function health() {
  return {
    impl: Object.fromEntries(Object.entries(impl).map(([k, v]) => [k, Boolean(v)])),
    stubs: {
      mood: impl.mood === moodStub,
      memory: impl.memory === memoryStub,
      traits: impl.traits === traitsStub,
      promise: impl.promise === promiseStub,
      intent: impl.intent === intentStub,
      reply: impl.reply === replyStub,
    },
  }
}

