/**
 * 底线监控：R1「叫她必须应」+ R2「不能装死」。
 *
 * 这两条是需求里写了、但旧版从来没实现的：
 *   旧版 2.6% 回复率照样跑，没有任何告警；投递出去也没人管死活。
 *
 * 这里只管两件事，都很朴素：
 *   R1 被叫了却没回 → 记一条待应；超过时限还没回 → 补一句「在的」
 *   R2 回复率长期过低 → 报警（进审计 + 供面板显示）
 *
 * 为什么不做重试投递：投递失败是通道层的事（qq-link 有重连/backlog）。
 * 这一层管的是**她有没有回应**，不是消息有没有送到。
 */
import { dataPath, readJson, writeJsonNow } from './infra/store.js'
import { audit } from './infra/audit.js'

/** 待应最多存这么多，防止没人清就长虫子 */
export const MAX_PENDING = 50

/** 统计窗口：默认一天 */
export const WINDOW_MS = 86_400_000

/** 默认参数 */
export const DEFAULTS = Object.freeze({
  // 被叫之后多久没回就补一句
  replyTimeoutMs: 60_000,
  // 补的那句话（阶段 6 S6-f：旧模板「在的，刚没顾上。」是客服腔，换成她的口气）
  //
  // T1「禁止机械和模板化发言」：一句话写死，每次超时都吐同一句，就是模板。
  // 所以给一组短的，按 scope 轮换、且不跟这个 scope 上一次重样；配置里
  // 仍可给单句 `fallback`（优先级最高），给数组则用 `fallbacks`。
  fallback: '哎等下，我刚没接上——你刚才说啥？',
  fallbacks: [
    '哎等下，我刚才走神了，你再说一遍？',
    '刚没接上——你刚才说什么来着？',
    '嗯？我漏看了，再说一次呗。',
  ],
  // R2 告警阈值：样本数达到 minSample 后，回复率低于 minRate 就报
  minRate: 0.2,
  minSample: 10,
})

function statePath() {
  return dataPath('vitality.json')
}

function emptyState(now) {
  return { version: 1, pending: [], stat: { addressed: 0, replied: 0, winStart: now, alerted: false } }
}

async function load() {
  // readJson 返回的是 {ok,data,corrupt} 包装 —— 拿的是 .data，不是整个包装。
  // 之前直接把包装当状态用，会把数据写成一层套一层（自检里暴露的）。
  const r = await readJson(statePath(), null)
  const s = r?.data
  if (!s || typeof s !== 'object') return emptyState(Date.now())
  if (!Array.isArray(s.pending)) s.pending = []
  if (!s.stat || typeof s.stat !== 'object') s.stat = emptyState(Date.now()).stat
  // 窗口滚过去了就重置计数：分母不清零，回复率永远是历史平均数
  const winStart = Number(s.stat.winStart) || 0
  if (!winStart || Date.now() - winStart > WINDOW_MS) {
    s.stat = { addressed: 0, replied: 0, winStart: Date.now(), alerted: false }
  }
  return s
}

/**
 * 落盘。
 *
 * 用 writeJsonNow（直写）而不是写队列：这一层的「读-改-写」是**紧挨着**的
 * （noteAddressed 之后立刻可能被 sweep 读），走队列会出现
 * 写完还没落盘、下一条读到旧值的竞态 —— 自检里就踩到了（待应为 0）。
 */
async function save(s) {
  return writeJsonNow(statePath(), s)
}

/** 这条消息是不是在叫她 */
export function isAddressed(ev) {
  return ev?.mentionsMe === true || ev?.toMe === true
}

/**
 * 记一次「被叫」。必须在产生回复之前调用。
 * @returns {Promise<{ok:boolean, code?:string}>}
 */
export async function noteAddressed(req = {}) {
  const ev = req.ev ?? {}
  if (!isAddressed(ev)) return { ok: false, code: 'not-addressed' }
  // 注意：不能用 `Number(at) || Date.now()` —— at=0 是合法值（测试用），
  // 会被当成「没给」而替换成当下时间，导致「超时」永远算不出来。
  const atNum = Number(req.at)
  const now = Number.isFinite(atNum) ? atNum : Date.now()
  const s = await load()
  s.pending.push({
    scope: String(ev.scope ?? ''),
    who: ev.who == null ? null : String(ev.who),
    at: now,
    text: String(ev.text ?? '').slice(0, 80),
  })
  // 只留最近的，老的丢掉（丢的是「还没应」的记录，所以记一笔审计）
  while (s.pending.length > MAX_PENDING) s.pending.shift()
  s.stat.addressed += 1
  await save(s)
  return { ok: true }
}

/**
 * 记一次「应了」。清除该 scope 最早的那条待应。
 * @returns {Promise<{ok:boolean, code?:string}>}
 */
export async function noteReplied(req = {}) {
  const ev = req.ev ?? {}
  const scope = String(ev.scope ?? '')
  const s = await load()
  const i = s.pending.findIndex((p) => p.scope === scope)
  if (i >= 0) s.pending.splice(i, 1)
  s.stat.replied += 1
  await save(s)
  return { ok: true }
}

/** 每个 scope 上次补的是哪句（T1：同一个群连着两次超时不能吐一模一样的话） */
const lastFallbackByScope = new Map()

/** 测试用：清掉轮换记录 */
export function resetFallbacks() {
  lastFallbackByScope.clear()
}

/**
 * 扫一遍待应：超时还没回的，交出一句话让上层发出去。
 *
 * 只在**她本来该应而没应**时触发；不重复补（取出即删）。
 *
 * @returns {Promise<{ok:boolean, data:{overdue:{scope:string,who:string|null,text:string}[]}}>}
 */
export async function sweep(req = {}) {
  const now = Number(req.now) || Date.now()
  const cfg = req.cfg?.vitality ?? {}
  const timeout = Number(cfg.replyTimeoutMs) || DEFAULTS.replyTimeoutMs
  // 一句写死 = 模板（T1）。单句配置仍认，数组优先，再按 scope 轮换。
  const pool = Array.isArray(cfg.fallbacks) && cfg.fallbacks.length
    ? cfg.fallbacks.map((x) => String(x)).filter(Boolean)
    : cfg.fallback
      ? [String(cfg.fallback)]
      : DEFAULTS.fallbacks.slice()

  const s = await load()
  const overdue = []
  const keep = []
  for (const p of s.pending) {
    if (now - Number(p.at ?? 0) >= timeout) {
      const prev = lastFallbackByScope.get(p.scope)
      const options = pool.filter((x) => x !== prev)
      const pick = options.length ? options : pool
      const text = pick[Math.floor(Math.random() * pick.length)]
      lastFallbackByScope.set(p.scope, text)
      overdue.push({ scope: p.scope, who: p.who ?? null, text })
    } else keep.push(p)
  }
  if (overdue.length) {
    s.pending = keep
    await save(s)
    for (const o of overdue) {
      void audit('vitality.missed', { scope: o.scope, eventClass: 'state-change' })
    }
  }
  return { ok: true, data: { overdue } }
}

/** 当前统计（回复率） */
export async function stats() {
  const s = await load()
  const addressed = Number(s.stat.addressed) || 0
  const replied = Number(s.stat.replied) || 0
  return {
    ok: true,
    data: {
      addressed,
      replied,
      pending: s.pending.length,
      rate: addressed === 0 ? null : replied / addressed,
      winStart: s.stat.winStart,
      alerted: Boolean(s.stat.alerted),
    },
  }
}

/**
 * R2：回复率过低就报警。只报一次（同窗口内不重复刷）。
 * @returns {Promise<{ok:boolean, warn:boolean, reason?:string, rate?:number|null}>}
 */
// gate:deferred: 精力燃烧率判定接阶段 1 作息
export async function evaluate(req = {}) {
  const cfg = req.cfg?.vitality ?? {}
  const minRate = Number(cfg.minRate) || DEFAULTS.minRate
  const minSample = Number(cfg.minSample) || DEFAULTS.minSample
  const st = await stats()
  const d = st.data
  if (d.addressed < minSample) {
    return { ok: true, warn: false, reason: `样本不足（${d.addressed}/${minSample}）`, rate: d.rate }
  }
  if (d.rate != null && d.rate < minRate) {
    const s = await load()
    if (!s.stat.alerted) {
      s.stat.alerted = true
      await save(s)
      void audit('vitality.lowRate', { rate: Number(d.rate.toFixed(3)), addressed: d.addressed, eventClass: 'decision' })
    }
    return { ok: true, warn: true, reason: `回复率 ${(d.rate * 100).toFixed(1)}% 低于 ${(minRate * 100).toFixed(0)}%`, rate: d.rate }
  }
  return { ok: true, warn: false, reason: `回复率正常（${d.rate == null ? '-' : (d.rate * 100).toFixed(1) + '%'}）`, rate: d.rate }
}

/** 接到 scheduler 上：每分钟扫一次待应 */
export function registerTicks(scheduler, opts = {}) {
  return scheduler.registerTick({
    id: 'vitality.sweep',
    everyMs: 60_000,
    run: async ({ now }) => {
      const r = await sweep({ now, cfg: opts.cfg })
      // 上层给 onOverdue 就往通道发；没给就只记审计
      if (typeof opts.onOverdue === 'function') {
        for (const o of r.data.overdue) await opts.onOverdue(o)
      }
      return r.data
    },
  })
}

/** 测试用：清空 */
// gate:test-only
export async function _reset() {
  await writeJsonNow(statePath(), emptyState(Date.now()))
}

/** 自检 */
export async function selfTest() {
  const cases = []
  const c = (name, pass, got) => cases.push({ name, pass, got })

  await _reset()

  c('mention 算被叫', isAddressed({ mentionsMe: true }) === true)
  c('toMe 算被叫', isAddressed({ toMe: true }) === true)
  c('普通群消息不算', isAddressed({ mentionsMe: false, toMe: false }) === false)
  c('null 安全', isAddressed(null) === false)

  // 非被叫不入队
  {
    const r = await noteAddressed({ ev: { scope: 'g:1', mentionsMe: false }, at: 1000 })
    c('不被叫就不记录', r.ok === false && r.code === 'not-addressed')
  }

  // 被叫 → 入队；应了 → 出队
  {
    await _reset()
    await noteAddressed({ ev: { scope: 'dm:a', who: 'a', mentionsMe: true, text: '在吗' }, at: 1000 })
    let st = await stats()
    c('被叫后待应 +1', st.data.pending === 1, String(st.data.pending))
    await noteReplied({ ev: { scope: 'dm:a' }, at: 2000 })
    st = await stats()
    c('应了之后待应清零', st.data.pending === 0, String(st.data.pending))
    c('统计里 addressed/replied 都记了', st.data.addressed === 1 && st.data.replied === 1, JSON.stringify(st.data))
    c('回复率算得对', st.data.rate === 1, String(st.data.rate))
  }

  // 超时没回 → 补一句
  {
    await _reset()
    await noteAddressed({ ev: { scope: 'dm:b', who: 'b', mentionsMe: true }, at: 1000 })
    const early = await sweep({ now: 1000 + 5_000, cfg: { vitality: { replyTimeoutMs: 60_000 } } })
    c('没到时限不补', early.data.overdue.length === 0, String(early.data.overdue.length))
    const late = await sweep({ now: 1000 + 61_000, cfg: { vitality: { replyTimeoutMs: 60_000 } } })
    c('超时要补', late.data.overdue.length === 1, String(late.data.overdue.length))
    c('补的话带着 scope', late.data.overdue[0]?.scope === 'dm:b', late.data.overdue[0]?.scope)
    const again = await sweep({ now: 1000 + 200_000, cfg: { vitality: { replyTimeoutMs: 60_000 } } })
    c('补过就不重复补', again.data.overdue.length === 0, String(again.data.overdue.length))
  }

  // 自定义补话
  {
    await _reset()
    await noteAddressed({ ev: { scope: 'g:9', mentionsMe: true }, at: 0 })
    const r = await sweep({ now: 999_999, cfg: { vitality: { replyTimeoutMs: 1000, fallback: '在的呀' } } })
    c('可以用自定义补话', r.data.overdue[0]?.text === '在的呀', r.data.overdue[0]?.text)
  }

  // T1：同一个群连着两次超时，补的话不能一模一样（写死一句就是模板）
  {
    await _reset()
    resetFallbacks()
    const seen = []
    for (let i = 0; i < 2; i++) {
      await noteAddressed({ ev: { scope: 'g:tpl', mentionsMe: true }, at: 0 })
      const r = await sweep({ now: 999_999, cfg: { vitality: { replyTimeoutMs: 1000 } } })
      seen.push(r.data.overdue[0]?.text)
    }
    c('超时补话不是写死模板', seen[0] !== seen[1], seen.join(' / '))
    c('补话在默认池子里', DEFAULTS.fallbacks.includes(seen[0]) && DEFAULTS.fallbacks.includes(seen[1]))

    // 配置给数组时用数组
    await _reset()
    resetFallbacks()
    const a = await noteAddressed({ ev: { scope: 'g:arr', mentionsMe: true }, at: 0 })
    c('数组配置入队成功', a.ok === true)
    const r1 = await sweep({ now: 999_999, cfg: { vitality: { replyTimeoutMs: 1000, fallbacks: ['一', '二'] } } })
    c('数组配置生效', ['一', '二'].includes(r1.data.overdue[0]?.text), r1.data.overdue[0]?.text)
  }

  // R2 告警
  {
    await _reset()
    // 样本不足不报
    await noteAddressed({ ev: { scope: 'dm:x', mentionsMe: true }, at: 1 })
    const few = await evaluate({ cfg: { vitality: { minSample: 10, minRate: 0.2 } } })
    c('样本不足不告警', few.warn === false && /样本不足/.test(few.reason ?? ''), few.reason)

    // 凑够样本：10 次被叫，只回 1 次
    await _reset()
    for (let i = 0; i < 10; i++) await noteAddressed({ ev: { scope: 'dm:y', mentionsMe: true }, at: 1 })
    await noteReplied({ ev: { scope: 'dm:y' }, at: 2 })
    const low = await evaluate({ cfg: { vitality: { minSample: 10, minRate: 0.2 } } })
    c('回复率过低要告警', low.warn === true, low.reason)
    c('告警里带出百分比', /%/.test(low.reason ?? ''), low.reason)

    // 只报一次
    const s1 = await stats()
    c('告警打上标记', s1.data.alerted === true, String(s1.data.alerted))
  }

  // 正常运行不该告警
  {
    await _reset()
    for (let i = 0; i < 10; i++) {
      await noteAddressed({ ev: { scope: 'dm:z', mentionsMe: true }, at: 1 })
      await noteReplied({ ev: { scope: 'dm:z' }, at: 2 })
    }
    const ok = await evaluate({ cfg: { vitality: { minSample: 10, minRate: 0.2 } } })
    c('都回了就不告警', ok.warn === false, ok.reason)
  }

  // 待应队列有上限，不会无限长
  {
    await _reset()
    for (let i = 0; i < MAX_PENDING + 20; i++) {
      await noteAddressed({ ev: { scope: `dm:p${i}`, mentionsMe: true }, at: 1 })
    }
    const st = await stats()
    c('待应队列不超过上限', st.data.pending <= MAX_PENDING, String(st.data.pending))
  }

  await _reset()
  return { ok: cases.every((x) => x.pass), cases }
}
