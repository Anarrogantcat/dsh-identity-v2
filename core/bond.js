/**
 * 好感（bond）—— 阶段 2 / S2-a「会看人」的存储侧（v12 §5.1 / §5.3，requirements §5.3）
 *
 * 口径（v12 §5.1，拍板过的，别改）：
 *   · 刻度 -10..+10（不到绝交），初始 owner 3 / familiar 0 / stranger 0
 *   · 单次普通事件上限 ±3；食言按 N10 三档 -1/-3/-5（食言特例允许到 -5）
 *   · 30 天半衰（惰性结算：只在读写时按 lastDecayAt 折算，不跑定时器）
 *   · 每条必带 reason（能说出为什么），没有 reason 不进账
 *   · 一人一文件：data/bond/<id>.json（owner 就是 data/bond/owner.json）
 *
 * 事件表（v12 §5.1 + requirements §5.3 合起来，别单边删）：
 *   正向：被夸 +2 / 被道歉 +1 / 被主动找 +1 / 兑现 +2 / 主动帮忙 +1
 *   负向：被凶 -2 / 被无视 -1 / 被应付 -1 / 食言 -1|-3|-5（N10）
 */
import { dataPath, readJson } from './infra/store.js'
import { updateJson } from './infra/writequeue.js'
import { audit } from './infra/audit.js'

/** 食言三档（N10 / TQ-3） */
export const LEVELS = Object.freeze({ light: 1, medium: 3, severe: 5 })

/** 普通事件（v12 §5.1 + requirements §5.3） */
export const EVENTS = Object.freeze({
  praised: 2, // 被夸
  apologize: 1, // 被道歉
  approached: 1, // 被主动找
  fulfilled: 2, // 兑现
  helped: 1, // 主动帮忙
  angered: -2, // 被凶
  ignored: -1, // 被无视
  perfunctory: -1, // 被应付
})

const MIN = -10
const MAX = 10
const CAP = 3 // 普通事件单次上限
const HISTORY_CAP = 200
const DAY = 24 * 60 * 60 * 1000
const HALF_LIFE_DAYS = 30

function safeId(who) {
  return String(who).replace(/[^\w.-]/g, '_').slice(0, 80)
}

function bondPath(who) {
  return who === 'owner' ? dataPath('bond', 'owner.json') : dataPath('bond', `${safeId(who)}.json`)
}

function clamp(n) {
  return Math.max(MIN, Math.min(MAX, Math.round(n)))
}

/** 初始值：owner 3（默认站主人这边，v12 §5.3），其他人 0。
 * S2-c：谁是「主人」由调用方标（opts.owner），不再只认字面量 who==='owner' ——
 * 真主人的 who 是 QQ 号/用户名，字面量判断永远不中。 */
function initialOf(who, owner = false) {
  return owner || who === 'owner' ? 3 : 0
}

/**
 * 半衰：把 lastDecayAt 到 now 之间的分数按 30 天半衰折算。
 * 只算不写；写发生在下一次事件时。
 */
function decayed(entry, now) {
  if (!entry) return { score: 0, at: 0 }
  const at = Number(entry.lastDecayAt) || 0
  const days = Math.max(0, (now - at) / DAY)
  const factor = Math.pow(0.5, days / HALF_LIFE_DAYS)
  // N10：严重代价（level='severe' 的食言）需要主动补救，不能只靠时间消退。
  // durablePenalty 是永不衰减的负分部分，其余分数照常 30 天半衰。
  const durable = Math.min(0, Number(entry.durablePenalty) || 0)
  const decaying = (Number(entry.score) || 0) - durable
  const score = clamp(decaying * factor + durable)
  return { score, at: now }
}

/** 把磁盘上的形状规范成内存账本；坏文件按空账重来，不让一条脏数据挡住登录 */
function normalize(data, who, opts = {}) {
  if (!data || typeof data !== 'object' || !Number.isFinite(Number(data.score))) {
    return { version: 1, who, score: initialOf(who, Boolean(opts.owner)), durablePenalty: 0, lastDecayAt: 0, events: [] }
  }
  const events = Array.isArray(data.events)
    ? data.events.filter((x) => x && x.kind && typeof x.reason === 'string')
    : []
  return {
    version: 1,
    who,
    score: clamp(Number(data.score)),
    durablePenalty: Math.min(0, Number(data.durablePenalty) || 0),
    lastDecayAt: Number(data.lastDecayAt) || 0,
    events,
  }
}

/** 读：坏文件按空账重来，不让一条脏数据挡住登录 */
async function load(who, opts = {}) {
  const { data } = await readJson(bondPath(who), null)
  return normalize(data, who, opts)
}

/**
 * 记一笔好感变化（统一入口）。
 * @param {{who?:string, kind?:string, level?:'light'|'medium'|'severe', delta?:number, reason?:string, at?:number}} opts
 * @returns {Promise<{ok:boolean, data?:{who:string, kind:string, delta:number, score:number}, code?:string, error?:string}>}
 */
export async function change(opts = {}) {
  const who = String(opts.who ?? '').trim()
  if (!who) return { ok: false, code: 'incomplete', error: '要写清是对谁的好感（who）' }
  const kind = String(opts.kind ?? '').trim()
  if (!kind) return { ok: false, code: 'incomplete', error: '要写清什么事（kind）' }
  const reason = String(opts.reason ?? '').trim()
  if (!reason) return { ok: false, code: 'incomplete', error: '好感变化必须写明原因' }

  let delta
  let level = null
  if (kind === 'breakPromise') {
    level = LEVELS[opts.level] ? opts.level : 'medium'
    delta = -LEVELS[level]
  } else if (Object.hasOwn(EVENTS, kind)) {
    delta = EVENTS[kind]
  } else if (Number.isFinite(Number(opts.delta))) {
    delta = Math.max(-CAP, Math.min(CAP, Math.round(Number(opts.delta))))
  } else {
    return { ok: false, code: 'bad-kind', error: `不认识的好感事件：${kind}` }
  }

  const at = Number(opts.at) || Date.now()
  let state = null
  const r = await updateJson(bondPath(who), (raw) => {
    state = normalize(raw, who, { owner: Boolean(opts.owner) })
    if (state.lastDecayAt) state.score = decayed(state, at).score
    if (kind === 'breakPromise' && level === 'severe') {
      // 严重档只在主动补救时解除；时间半衰不能把它冲淡。
      state.durablePenalty = Math.max(MIN, (Number(state.durablePenalty) || 0) + delta)
    }
    state.score = clamp(state.score + delta)
    state.lastDecayAt = at
    state.events.unshift({
      at,
      kind,
      level: LEVELS[opts.level] ? opts.level : null,
      delta,
      reason: reason.slice(0, 120),
      after: state.score,
    })
    if (state.events.length > HISTORY_CAP) state.events.length = HISTORY_CAP
    return { ...state, version: 1 }
  }, null)
  if (!r?.ok) return { ok: false, code: 'write_failed', error: r?.error ?? '好感没写进盘' }

  await audit('bond.update', {
    who,
    kind,
    delta,
    score: state.score,
    reason: reason.slice(0, 60),
    eventClass: 'state-change',
  })
  return { ok: true, data: { who, kind, delta, score: state.score } }
}

/**
 * 食言（N10 三档）：promise.js 的现成入口，语义等同 change({kind:'breakPromise'})。
 * @param {{who?:string, level?:'light'|'medium'|'severe', reason?:string, at?:number}} opts
 */
export async function penalty(opts = {}) {
  return change({ ...opts, kind: 'breakPromise' })
}

/**
 * 现在是多少分（没记过的人按初始值；半衰惰性结算）。
 * @param {string} who
 * @param {{now?:number}} opts
 */
export async function score(who, opts = {}) {
  const w = String(who ?? '').trim()
  if (!w) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  const now = Number(opts.now) || Date.now()
  const state = await load(w, { owner: Boolean(opts.owner) })
  const d = state.lastDecayAt ? decayed(state, now) : { score: state.score, at: now }
  return { ok: true, data: { who: w, score: d.score, events: state.events.length } }
}

/**
 * 最近的好感流水（可见：面板/审账/她自己「想起来」都用它）。
 * @param {string} who
 * @param {{limit?:number}} opts
 */
export async function history(who, opts = {}) {
  const w = String(who ?? '').trim()
  if (!w) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  const limit = Math.max(1, Math.min(HISTORY_CAP, Math.round(Number(opts.limit) || 20)))
  const state = await load(w, { owner: Boolean(opts.owner) })
  return { ok: true, data: { items: state.events.slice(0, limit) } }
}

export function selfTest() {
  const cases = []
  const c = (name, pass, detail = '') => cases.push({ name, pass: !!pass, detail: String(detail) })
  c('食言三档 N10', LEVELS.light === 1 && LEVELS.medium === 3 && LEVELS.severe === 5, JSON.stringify(LEVELS))
  c('刻度 -10..+10', clamp(-99) === -10 && clamp(99) === 10 && clamp(-10) === -10)
  c('初始值 owner 3 / 其他人 0', initialOf('owner') === 3 && initialOf('u_1') === 0)
  c('普通事件单次 ±3 上限', EVENTS.praised === 2 && EVENTS.angered === -2 && EVENTS.fulfilled === 2)
  return { ok: cases.every((x) => x.pass), cases }
}
