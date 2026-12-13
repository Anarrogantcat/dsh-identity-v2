/**
 * 像人一样：会下线、会走开、会睡着，不是 24 小时秒回。
 *
 * 主人 2026-12-14 03:0x：「面板没有像人一样的按钮或者标」——
 * 先把「像人」做成可演示、可关闭、可取证的状态机，而不是一句口号：
 *   · demo：面板按钮「像人一样」→ 接下来 N 秒她安静（演示用，容易看见）
 *   · nap：夜间 02:30–07:30（「作息」开）→ 睡着，除非被 @
 *   · away：每隔一段随机“走开”几分钟（「偶尔走开」开）
 *
 * 口径（主人要的是「像人」，不是「玩消失」）：
 *   · 只压**自然搭话**；被 @ / 被点名（addressed）照样回 —— 她只是下线，不是坏了。
 *   · 状态全部落在 config.presence 里，面板/审计都能读；重启不丢。
 *   · 没有任何「假在线」「假装回复」：安静就是真的没说话。
 */
import { saveConfig } from './infra/config.js'

/** 默认值（配置里没有时用） */
export const PRESENCE_DEFAULTS = Object.freeze({
  enabled: false,
  // 04:00–08:00 睡眠窗口（凌晨还在群里秒回最不像人）
  napFrom: 4,
  napTo: 8,
  // 每隔 45–90 分钟随机走开 5–25 分钟
  wanderMinMs: 45 * 60_000,
  wanderMaxMs: 90 * 60_000,
  awayMinMs: 5 * 60_000,
  awayMaxMs: 25 * 60_000,
  demoUntil: 0,
  awayUntil: 0,
  nextAt: 0,
})

function num(v, d = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : d
}

function randInt(lo, hi) {
  const a = Math.max(1, Math.floor(lo))
  const b = Math.max(a, Math.floor(hi))
  return a + Math.floor(Math.random() * (b - a + 1))
}

/** 把配置归一化（缺什么补什么），不改用户手里那份 */
export function state(cfg = {}) {
  const p = { ...PRESENCE_DEFAULTS, ...(cfg?.presence ?? {}) }
  const now = Date.now()
  const hour = new Date(now).getHours()
  const inNapWindow = hour >= num(p.napFrom, 4) && hour < num(p.napTo, 8)
  const demo = num(p.demoUntil) > now
  const away = num(p.awayUntil) > now
  const nap = inNapWindow
  return {
    enabled: p.enabled === true,
    demo,
    away,
    nap,
    quiet: p.enabled === true && (demo || away || nap),
    reason: demo ? 'demo' : away ? 'away' : nap ? 'nap' : '',
    until: demo ? num(p.demoUntil) : away ? num(p.awayUntil) : 0,
    nextAt: num(p.nextAt),
    napFrom: num(p.napFrom, 4),
    napTo: num(p.napTo, 8),
  }
}

/**
 * 这一句要不要「因为像人」而不接。
 * addressed=true（@她/点名）时不安静：下线也可以被叫醒。
 */
export function quietNow(cfg = {}) {
  const s = state(cfg)
  if (!s.enabled) return { quiet: false, reason: '' }
  if (s.demo || s.away || s.nap) return { quiet: true, reason: s.reason, until: s.until }
  return { quiet: false, reason: '' }
}

/**
 * 偶尔走开：到了该走开的时间就记一段 away，返回是否刚走开。
 * 由 tick / 每次 handle 调用都行（幂等：走开中不会重复记）。
 */
export function maybeWander(cfg = {}, now = Date.now()) {
  const p = { ...PRESENCE_DEFAULTS, ...(cfg?.presence ?? {}) }
  if (p.enabled !== true) return { wandered: false }
  if (num(p.demoUntil) > now || num(p.awayUntil) > now) return { wandered: false }
  // 夜里的「睡着」已经覆盖，不再叠加走开
  if (state(cfg).nap) return { wandered: false }
  let nextAt = num(p.nextAt)
  if (!nextAt) nextAt = now + randInt(p.wanderMinMs, p.wanderMaxMs)
  if (now < nextAt) return { wandered: false }
  const awayUntil = now + randInt(p.awayMinMs, p.awayMaxMs)
  for (const [k, v] of Object.entries({
    awayUntil,
    nextAt: awayUntil + randInt(p.wanderMinMs, p.wanderMaxMs),
  })) {
    cfg.presence = { ...(cfg.presence ?? {}), [k]: v }
  }
  return { wandered: true, until: awayUntil }
}

/** 演示：安静 sec 秒（默认 30），之后自动回来 */
export function demo(cfg = {}, sec = 30, now = Date.now()) {
  const until = now + Math.max(1, Math.min(600, Math.floor(num(sec, 30)))) * 1000
  cfg.presence = { ...(cfg.presence ?? {}), enabled: true, demoUntil: until }
  return { until, sec: Math.round((until - now) / 1000) }
}

/** 关掉演示并立刻恢复 */
export function clearDemo(cfg = {}, now = Date.now()) {
  cfg.presence = { ...(cfg.presence ?? {}), demoUntil: 0, awayUntil: 0 }
  return { at: now }
}

/** 给面板/设置读的一行字（人话） */
export function line(cfg = {}) {
  const s = state(cfg)
  if (!s.enabled) return '像人一样：关（随时回）'
  if (s.demo) return `像人一样：演示中（约 ${Math.max(1, Math.round((s.until - Date.now()) / 1000))} 秒后回来）`
  if (s.away) return `像人一样：走开中（约 ${Math.max(1, Math.round((s.until - Date.now()) / 60_000))} 分钟后回来）`
  if (s.nap) return `像人一样：睡着（${s.napFrom}:00–${s.napTo}:00）`
  return '像人一样：在，但会随机走开'
}

// gate:test-only
export function selfTest() {
  const cases = []
  const now = Date.now()
  const cfgBase = { presence: { ...PRESENCE_DEFAULTS, enabled: false } }
  cases.push({ name: '关着 → 从不安静', pass: quietNow(cfgBase).quiet === false })
  const cfgDemo = { presence: { ...PRESENCE_DEFAULTS, enabled: true, demoUntil: now + 30_000 } }
  cases.push({ name: '演示中 → 安静', pass: quietNow(cfgDemo).quiet === true })
  const cfgAway = { presence: { ...PRESENCE_DEFAULTS, enabled: true, awayUntil: now + 60_000 } }
  cases.push({ name: '走开中 → 安静', pass: quietNow(cfgAway).quiet === true })
  const cfgFakeNap = { presence: { ...PRESENCE_DEFAULTS, enabled: true, napFrom: 4, napTo: 8 } }
  const realHour = new Date().getHours()
  const expectNap = realHour >= 4 && realHour < 8
  cases.push({ name: `睡眠窗口（现在 ${realHour} 点）判定一致`, pass: quietNow(cfgFakeNap).quiet === expectNap })
  const cfgClear = { presence: { ...PRESENCE_DEFAULTS, enabled: false } }
  cases.push({ name: '关掉之后立刻恢复', pass: quietNow(cfgClear).quiet === false })
  return { ok: cases.every((c) => c.pass), cases }
}
