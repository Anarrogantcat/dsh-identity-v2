/**
 * 主动开口调度器（P0-2，2026-12-09）
 *
 * 现状：她只在「有人说话」时被叫到——插话的概率判断挂在 intent.decide 里，
 * 而 intent 只在新消息进来时跑。群里冷下来之后，她永远不会开口。
 *
 * 这个模块只做一件事：定时看窗口，够冷、够久没插话、概率中了，
 * 就吐一个「没人叫她」的合成事件（proactive: true）交给上层跑完整链路。
 * 说不说由模型决定（它可以回「…」放弃）。
 */

import { loadConfig } from './infra/config.js'
import { audit } from './infra/audit.js'

/** scope -> { lastEventAt, lastFireAt } */
const state = new Map()

/** 每来一条真事件就记一下（用来算「安静了多久」）。 */
export function noteInbound(scope, at = Date.now()) {
  const key = String(scope ?? '')
  if (!key) return
  const st = state.get(key) ?? { lastEventAt: 0, lastFireAt: 0 }
  st.lastEventAt = Math.max(st.lastEventAt, Number(at) || Date.now())
  state.set(key, st)
}

/** 测试用：清状态。 */
export function resetProactive() {
  state.clear()
}

/** 某次开口之后记一下（冷却用）。 */
export function noteFired(scope, at = Date.now()) {
  const key = String(scope ?? '')
  if (!key) return
  const st = state.get(key) ?? { lastEventAt: 0, lastFireAt: 0 }
  st.lastFireAt = Number(at) || Date.now()
  state.set(key, st)
}

/** 读配置里的旋钮（缺省值都写在这儿，别散在调用点）。 */
export function knobs(cfg = {}) {
  const p = cfg.proactive ?? {}
  return {
    enabled: p.enabled !== false,
    silenceMs: Math.max(1, Number(p.silenceMinutes) || 45) * 60 * 1000,
    cooldownMs: Math.max(1, Number(p.cooldownMinutes) || 120) * 60 * 1000,
    chance: Math.max(0, Math.min(1, p.chance == null ? 0.4 : Number(p.chance))),
    minTurns: Math.max(1, Number(p.minTurns) || 6),
    // 2026-12-10 主人要「A」：主动开口时，有一定概率自己画一张发群里。
    // 概率很低、每天限 1 张（要花钱、要排队），默认开。
    drawChance: Math.max(0, Math.min(1, p.drawChance == null ? 0.25 : Number(p.drawChance))),
    drawMaxPerDay: Math.max(0, Math.min(10, p.drawMaxPerDay == null ? 1 : Number(p.drawMaxPerDay))),
  }
}

/** 本地日期键（跨天要重置自画配额） */
export function dayKey(at = Date.now()) {
  const d = new Date(Number(at) || Date.now())
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

/** 今天已经自己画了几张 */
export function drawnToday(st = null, at = Date.now()) {
  if (!st || st.drawDay !== dayKey(at)) return 0
  return Math.max(0, Number(st.drawN) || 0)
}

/** 记一笔自画（配额用掉一张） */
export function noteDrawn(scope, at = Date.now()) {
  const key = String(scope ?? '')
  if (!key) return
  const st = state.get(key) ?? { lastEventAt: 0, lastFireAt: 0 }
  const day = dayKey(at)
  if (st.drawDay !== day) {
    st.drawDay = day
    st.drawN = 0
  }
  st.drawN = Math.max(0, Number(st.drawN) || 0) + 1
  state.set(key, st)
}

/**
 * 这次「主动开口」要不要自己画一张（纯函数）。
 *
 * 条件：生图开着、模型工具里确实有 draw_image（没工具就画不了）、今日配额未用完、概率中了。
 * 注意：打游戏时由排队层 busyguard 拦，不在这里判断——主动画和被动画走同一条队列。
 */
export function selfDrawWanted({ cfg = {}, st = null, now = Date.now(), rng = Math.random } = {}) {
  const k = knobs(cfg)
  if (!k.enabled) return { ok: false, reason: 'proactive-off' }
  if (cfg.draw?.enabled === false) return { ok: false, reason: 'draw-off' }
  const tools = Array.isArray(cfg.llm?.allowedTools) ? cfg.llm.allowedTools : []
  if (!tools.includes('draw_image')) return { ok: false, reason: 'no-draw-tool' }
  if (drawnToday(st, now) >= k.drawMaxPerDay) return { ok: false, reason: 'daily-quota' }
  if (k.drawChance <= 0 || rng() >= k.drawChance) return { ok: false, reason: 'not-lucky' }
  return { ok: true, reason: 'lucky' }
}

/**
 * 情绪对「想不想开口」的系数（G-4 的第三个消费者）：
 * 兴头（desire/joy 高）更想说话，低落时更懒。0.7 ~ 1.3，夹在 1 以内。
 * @param {object} seven mood 七维快照
 */
export function moodFactor(seven = {}) {
  const d = Math.max(0, Math.min(1, Number(seven?.desire) || 0))
  const j = Math.max(0, Math.min(1, Number(seven?.joy) || 0))
  return 0.7 + 0.6 * ((d + j) / 2)
}

/**
 * 单个 scope 该不该开口（纯函数，方便测）。
 * @returns {boolean}
 */
export function eligible({ cfg = {}, scope = '', st = null, turns = null, now = Date.now(), rng = Math.random, seven = null } = {}) {
  const k = knobs(cfg)
  if (!k.enabled) return false
  if (!st || !st.lastEventAt) return false // 这个群从没说过话：不硬开口
  if (now - st.lastEventAt < k.silenceMs) return false
  if (now - (st.lastFireAt || 0) < k.cooldownMs) return false
  const list = Array.isArray(turns) ? turns : []
  if (list.length < k.minTurns) return false
  const lastMineAt = [...list].reverse().find((t) => t.mine)?.at ?? 0
  if (now - lastMineAt < k.silenceMs) return false // 她刚说过，别没话找话
  // 情绪只调系数，不放宽上面任何一条硬条件（不兴奋也不硬开口）
  const chance = Math.min(1, k.chance * (seven ? moodFactor(seven) : 1))
  return rng() < chance
}

/**
 * 选出「这次该她开口」的 scope。
 * @param {{cfg:object, now?:number, windowOf?:(scope:string)=>Promise<object|null>, rng?:()=>number}} opts
 * @returns {Promise<string[]>}
 */
export async function pickTargets({ cfg = {}, now = Date.now(), windowOf = null, rng = Math.random, sevenOf = null } = {}) {
  const groups = Array.isArray(cfg.scope?.groups) ? cfg.scope.groups.map(String) : []
  let seven = null
  try {
    seven = sevenOf ? await sevenOf() : null
  } catch {
    seven = null
  }
  const out = []
  for (const gid of groups) {
    const scope = `group:${gid}`
    const st = state.get(scope) ?? null
    let win = null
    try {
      win = windowOf ? await windowOf(scope) : null
    } catch {
      win = null
    }
    if (eligible({ cfg, scope, st, turns: win?.turns ?? null, now, rng, seven })) out.push(scope)
  }
  return out
}

/** 起定时器。返回 { stop, tick }。 */
export function startProactive({ onFire, getCfg = null, windowOf = null, logger = null, intervalMs = 60 * 1000, rng = Math.random, sevenOf = null } = {}) {
  if (typeof onFire !== 'function') throw new Error('onFire 必须是函数')
  let timer = null
  let running = false

  const tick = async () => {
    if (running) return
    running = true
    try {
      const cfg = getCfg ? await getCfg() : await loadConfig()
      const scopes = await pickTargets({ cfg, now: Date.now(), windowOf, rng, sevenOf })
      for (const scope of scopes) {
        const gid = scope.slice('group:'.length)
        noteFired(scope, Date.now())
        const st = state.get(scope) ?? null
        const draw = selfDrawWanted({ cfg, st, now: Date.now(), rng })
        void audit('proactive.fire', { scope, eventClass: 'decision', selfDraw: draw.ok, drawWhy: draw.reason })
        try {
          await onFire({
            channel: 'qq-group',
            groupId: gid,
            userId: '',
            scope,
            who: '',
            text: '',
            at: Date.now(),
            proactive: true,
            selfDraw: draw.ok,
          })
          if (draw.ok) noteDrawn(scope, Date.now())
        } catch (err) {
          void audit('proactive.fail', { scope, error: String(err?.message ?? err), eventClass: 'decision' })
        }
      }
    } catch (err) {
      logger?.warn?.('[identity] 主动开口调度失败：', err?.message ?? err)
    } finally {
      running = false
    }
  }

  timer = setInterval(() => { void tick() }, Math.max(10_000, Number(intervalMs) || 60_000))
  timer?.unref?.()
  return { stop: () => { if (timer) clearInterval(timer); timer = null }, tick }
}

/** 自检 */
export function selfTest() {
  const cases = []
  const cfg = { scope: { groups: ['g1'] }, proactive: { enabled: true, silenceMinutes: 1, cooldownMinutes: 1, chance: 1, minTurns: 2 } }
  const turns = [
    { who: 'u1', text: 'a', mine: false, at: 1 },
    { who: 'u2', text: 'b', mine: false, at: 2 },
  ]
  const now = 10 * 60 * 1000

  cases.push({ name: '关掉就不开口', pass: eligible({ cfg: { ...cfg, proactive: { ...cfg.proactive, enabled: false } }, st: { lastEventAt: 1 }, turns, now, rng: () => 0 }) === false })
  cases.push({ name: '没说过话的群不开口', pass: eligible({ cfg, st: null, turns, now, rng: () => 0 }) === false })
  cases.push({ name: '刚说完话不开口', pass: eligible({ cfg, st: { lastEventAt: now - 1000 }, turns, now, rng: () => 0 }) === false })
  cases.push({ name: '窗口太少不开口', pass: eligible({ cfg, st: { lastEventAt: 1 }, turns: [turns[0]], now, rng: () => 0 }) === false })
  cases.push({ name: '冷却内不开口', pass: eligible({ cfg, st: { lastEventAt: 1, lastFireAt: now - 1000 }, turns, now, rng: () => 0 }) === false })
  cases.push({ name: '她刚说过不开口', pass: eligible({ cfg, st: { lastEventAt: 1 }, turns: [...turns, { mine: true, at: now - 1000 }], now, rng: () => 0 }) === false })
  cases.push({ name: '够冷够久 + 概率中 → 开口', pass: eligible({ cfg, st: { lastEventAt: 1 }, turns, now, rng: () => 0 }) === true })
  cases.push({ name: '概率不中 → 不开口', pass: eligible({ cfg: { ...cfg, proactive: { ...cfg.proactive, chance: 0.2 } }, st: { lastEventAt: 1 }, turns, now, rng: () => 0.9 }) === false })

  // G-4 第三个消费者：情绪只调系数，不放宽硬条件
  const hot = { desire: 1, joy: 1 }
  const low = { desire: 0, joy: 0 }
  cases.push({ name: '兴头系数 > 1、低落系数 < 1', pass: moodFactor(hot) > 1 && moodFactor(low) < 1 })
  cases.push({
    name: '同一 roll，低落 → 不开口、兴头 → 开口',
    pass: (() => {
      // 注意：基础 cfg.chance=1，低落系数 0.7 仍会 >0.5 被放行，所以这里用 0.4 的基准
      const m = { ...cfg, proactive: { ...cfg.proactive, chance: 0.4 } }
      return (
        eligible({ cfg: m, st: { lastEventAt: 1 }, turns, now, rng: () => 0.5, seven: low }) === false &&
        eligible({ cfg: m, st: { lastEventAt: 1 }, turns, now, rng: () => 0.5, seven: hot }) === true
      )
    })(),
  })
  cases.push({
    name: '情绪不放宽硬条件（沉默不够久仍不开口）',
    pass: eligible({ cfg, st: { lastEventAt: now - 1000 }, turns, now, rng: () => 0, seven: hot }) === false,
  })

  // A：主动开口时自己画一张（概率 + 每日配额 + 必须有 draw_image 工具）
  const drawCfg = { scope: { groups: ['g1'] }, llm: { allowedTools: ['draw_image'] }, proactive: { enabled: true, silenceMinutes: 1, cooldownMinutes: 1, chance: 1, minTurns: 2, drawChance: 1, drawMaxPerDay: 1 } }
  cases.push({ name: '自画：没 draw_image 工具就不画', pass: selfDrawWanted({ cfg: { ...drawCfg, llm: { allowedTools: [] } }, st: { lastEventAt: 1 }, now, rng: () => 0 }).ok === false })
  cases.push({ name: '自画：生图关着就不画', pass: selfDrawWanted({ cfg: { ...drawCfg, draw: { enabled: false } }, st: { lastEventAt: 1 }, now, rng: () => 0 }).ok === false })
  cases.push({ name: '自画：概率中、配额没用 → 画', pass: selfDrawWanted({ cfg: drawCfg, st: { lastEventAt: 1 }, now, rng: () => 0 }).ok === true })
  cases.push({ name: '自画：今天已经画过 → 不画', pass: selfDrawWanted({ cfg: drawCfg, st: { lastEventAt: 1, drawDay: dayKey(now), drawN: 1 }, now, rng: () => 0 }).ok === false })
  cases.push({ name: '自画：跨天配额重置', pass: selfDrawWanted({ cfg: drawCfg, st: { lastEventAt: 1, drawDay: '2000-1-1', drawN: 1 }, now, rng: () => 0 }).ok === true })
  cases.push({ name: '自画：概率没中 → 不画', pass: selfDrawWanted({ cfg: { ...drawCfg, proactive: { ...drawCfg.proactive, drawChance: 0.1 } }, st: { lastEventAt: 1 }, now, rng: () => 0.9 }).ok === false })

  return { count: cases.length, ok: cases.every((c) => c.pass), cases }
}
