/**
 * 面板聚合：主面板 4 张卡要的数据，一次取齐。
 *
 * 为什么单独一层：
 *   面板如果自己逐个调 mood.snapshot / traits.all / memory.stats /
 *   promise.all / mind.health，会有三个问题：
 *     ① 每张卡一个请求，各自 loading/error，一屏四种状态
 *     ② 某个查询挂了，整块界面白掉
 *     ③ 面板要自己懂每个模块的返回形状 —— 模块一改就全崩
 *
 * 这一层只做聚合，不做判断：
 *   · 每一项独立 try，一个挂了不影响别的
 *   · 失败的那项给 null 并记下原因，面板显示「取不到」而不是白屏
 *   · 只读，不写任何东西
 */

import { audit } from './infra/audit.js'
import { loadConfig } from './infra/config.js'

/**
 * 取一次面板快照。
 *
 * @param {{
 *   scope?:string,      看哪个域的（缺省看全体）
 *   now?:number,
 *   cfg?:object,
 * }} opts
 * @returns {Promise<{ok:boolean, data:object}>}
 */
export async function dashboardSummary(opts = {}) {
  const at = Number(opts.now) || Date.now()
  const scope = String(opts.scope ?? '')
  const cfg = opts.cfg ?? (await loadConfig().catch(() => ({})))

  /** 跑一项，挂了也不炸整体 */
  const safe = async (name, fn, fallback) => {
    try {
      const v = await fn()
      return v === undefined ? fallback : v
    } catch (err) {
      // 记下来，但要能看出是哪一项挂的 —— 只报「加载失败」对排查没用
      return { __error: `${name}: ${String(err?.message ?? err)}` }
    }
  }

  // 各模块按需引入：面板不该强依赖某个模块存在
  const mood = await import('./mood.js').catch(() => null)
  const traits = await import('./traits.js').catch(() => null)
  const memory = await import('./memory.js').catch(() => null)
  const promise = await import('./promise.js').catch(() => null)
  const mind = await import('./mind.js').catch(() => null)
  const auditMod = await import('./infra/audit.js').catch(() => null)

  const [m, tr, mem, pr, health, logs, recent] = await Promise.all([
    safe('mood', () => mood?.snapshot?.({ now: at }), null),
    safe('traits', () => traits?.all?.(), null),
    safe('memory', () => (scope ? memory?.stats?.(scope) : Promise.resolve(null)), null),
    safe('promise', () => promise?.all?.(), null),
    safe('health', () => mind?.health?.(), null),
    // 日志卡：以前这里是 null，面板只能显示「未接审计」
    safe('audit', () => auditMod?.auditStats?.(), null),
    // 最近 40 条，面板只挑 state-change 显示（noise 会淹没真正有意义的变化）
    safe('audit.recent', () => auditMod?.readAudit?.({ tail: 40 }), null),
  ])

  /* ---- 状态卡 ---- */
  const seven = m?.data?.seven ?? m?.seven ?? null
  const needs = m?.data?.needs ?? m?.needs ?? null
  const status = {
    // 判断「现在好不好」：不是算总分，而是看有没有明显的坏信号
    level: pickLevel({ seven, health }),
    mood: topMood(seven),
    energy: pickEnergy(needs),
  }

  /* ---- 今日卡 ---- */
  // 数来自审计，不再硬编 null。取不到的项仍然保持 null（不编 0）。
  const t = logs?.today ?? null
  const today = {
    draws: t ? (t['draw.ok'] ?? 0) : null,
    replies: t ? (t['reply.out'] ?? 0) : null,
    // 她选择不说的次数：和「回了多少」并排显示，才不会被误读成「她坏了」
    silents: t ? (t['reply.silent'] ?? 0) : null,
    openPromises: Array.isArray(pr) ? pr.filter((p) => p?.status === 'open').length : null,
  }

  /* ---- 风险卡 ---- */
  const risky = []
  if (health?.stubs) {
    for (const [k, isStub] of Object.entries(health.stubs)) {
      if (isStub) risky.push(`${k} 还是空实现`)
    }
  }
  if (Array.isArray(tr)) {
    const unsettled = tr.filter((t) => t?.status === 'candidate' && (t?.count ?? 0) >= 1).length
    if (unsettled > 0) risky.push(`${unsettled} 条性格还在观察中`)
  }
  const risks = {
    items: risky.slice(0, 6),
    level: risky.length ? 'warn' : 'ok',
  }

  /* ---- 记忆占用 ---- */
  const memData = mem?.data ?? mem ?? null
  const memCard = memData
    ? {
        count: Number(memData.count ?? memData.total ?? 0) || 0,
        cap: Number(memData.cap ?? memData.limit ?? cfg?.memory?.maxItems ?? 0) || 0,
      }
    : null

  const data = {
    at,
    scope: scope || null,
    status,
    today,
    risks,
    memory: memCard,
    // 日志卡：多大、几条、有没有超上限、按分类的事件分布。
    // 面板「日志」区块直接显示，不用它自己算。
    logs: logs && !logs.__error
      ? {
          lines: logs.lines,
          bytes: logs.bytes,
          oldestAt: logs.oldestAt,
          newestAt: logs.newestAt,
          byClass: logs.byClass,
          byEvent: logs.byEvent,
          limits: logs.limits,
          over: logs.over,
          // 最近的状态变更：面板「最近」区块要显示的就是这个。
          // 只取 state-change，不取 noise —— 否则时间轴全是面板自己的刷新记录。
          recent: Array.isArray(recent)
            ? recent
                .filter((l) => l?.eventClass === 'state-change')
                .slice(-5)
                .map((l) => ({ at: l.at, event: l.event, data: pick(l) }))
            : null,
        }
      : null,
    // 哪些项取不到：面板据此显示「取不到」，而不是把 null 当 0
    degraded: [m, tr, mem, pr, health, logs, recent]
      .filter((x) => x && typeof x === 'object' && x.__error)
      .map((x) => x.__error),
    // 数据来源标注，让面板知道自己拿到的是真数据还是降级结果
    sources: {
      mood: m != null && !m.__error,
      traits: tr != null && !tr.__error,
      memory: mem != null && !mem.__error,
      promise: pr != null && !pr.__error,
      health: health != null && !health.__error,
      audit: logs != null && !logs.__error,
    },
  }

  // eventClass 是**第三个参数**（opts），不是 data 的字段。
  // 以前写在 data 里 = 没生效还把分类塞进记录；而 panel.summary 当时又没登记，
  // 结果是「调了 audit 但一个字节都没写」。现在两处都修了。
  void audit('panel.summary', { scope: scope || null, degraded: data.degraded.length }, { eventClass: 'noise' })

  return { ok: true, data }
}

/**
 * 从一条审计记录里挑出面板要显示的业务字段。
 *
 * 为什么要挑：记录里混着 at / event / eventClass 这些元信息，
 * 面板已经知道事件名和时间了，再塞一遍是噪声。
 * 只留最多 4 个字段，也顺手挡住「某天有人往 data 里塞了一大坨」把面板挤爆。
 */
function pick(record) {
  const out = {}
  let n = 0
  for (const [k, v] of Object.entries(record ?? {})) {
    if (k === 'at' || k === 'event' || k === 'eventClass') continue
    if (n >= 4) break
    out[k] = typeof v === 'string' && v.length > 80 ? `${v.slice(0, 80)}…` : v
    n += 1
  }
  return out
}

/** 从七维里挑最突出的那个（绝对值最大） */
function topMood(seven) {
  if (!seven || typeof seven !== 'object') return null
  let best = null
  for (const [k, v] of Object.entries(seven)) {
    const n = Number(v)
    if (!Number.isFinite(n)) continue
    if (!best || Math.abs(n) > Math.abs(best.value)) best = { name: k, value: n }
  }
  return best
}

/** 精力：needs 里找 energy，没有就 null（不编 0） */
function pickEnergy(needs) {
  if (!needs || typeof needs !== 'object') return null
  const raw = needs.energy ?? needs.精力
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

/** 总体状态：只看有没有坏信号，不做加权评分 */
function pickLevel({ seven, health }) {
  if (health?.stubs) {
    const stubbed = Object.values(health.stubs).filter(Boolean).length
    // 超过一半是空实现，说「正常」就是骗人
    if (stubbed > Object.keys(health.stubs).length / 2) return 'warn'
  }
  if (seven) {
    const bad = Math.max(
      Math.abs(Number(seven.fear) || 0),
      Math.abs(Number(seven.anger) || 0),
      Math.abs(Number(seven.sadness) || 0),
    )
    if (bad >= 0.8) return 'warn'
  }
  return 'ok'
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []
  const push = (name, pass, got) => cases.push({ name, pass, got })

  // 纯函数部分
  push('topMood 取绝对值最大的', topMood({ joy: 0.3, fear: -0.9 }).name === 'fear')
  push('topMood 空对象返回 null', topMood({}) === null)
  push('topMood 非对象返回 null', topMood(null) === null)

  push('pickEnergy 读 energy', pickEnergy({ energy: 42 }) === 42)
  push('pickEnergy 缺失返回 null 不编 0', pickEnergy({}) === null)
  push('pickEnergy 非数字返回 null', pickEnergy({ energy: 'x' }) === null)

  push('pickLevel 空实现多时报警', pickLevel({ health: { stubs: { a: true, b: true, c: false } } }) === 'warn')
  push('pickLevel 强负面情绪报警', pickLevel({ seven: { fear: 0.9 } }) === 'warn')
  push('pickLevel 一切正常时 ok', pickLevel({ health: { stubs: { a: false } }, seven: { joy: 0.5 } }) === 'ok')

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
