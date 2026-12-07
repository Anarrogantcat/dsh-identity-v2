/**
 * 好感（bond）—— 阶段 1 / S1-f「代价系统」的存储侧（v12 §六 代价系统，TQ-3 / N10）
 *
 * 她做错事要有代价：不是被告知后果，是自己疼（requirements §六 ②）。
 * 本文件只负责「疼」的记账：谁、为什么、掉了几分、还剩几分；接线在 promise.js。
 *
 * 口径（拍板过的，别改）：
 *   · 三档不是统一 -3：轻微 -1 / 中等 -3 / 严重 -5（N10 / TQ-3）
 *   · 起步 50，钳在 [0, 100]；分数本身不写死用途，读的一方自己判高低
 *   · 每条代价必须写清原因（「答应的事没做到：明天陪你看牙」这种具体句子）
 *   · 对称：做对也有正分（reward），不是只记错
 *   · 持久：落 bond.json，跨重启还在（可见、持续）
 */
import { dataPath, readJson } from './infra/store.js'
import { putJson } from './infra/writequeue.js'
import { audit } from './infra/audit.js'

/** 三档分值（N10） */
export const LEVELS = Object.freeze({ light: 1, medium: 3, severe: 5 })

const START = 50
const MIN = 0
const MAX = 100
const HISTORY_CAP = 200

function bondPath() {
  return dataPath('bond.json')
}

function fresh() {
  return { version: 1, scores: {}, history: [], at: Date.now() }
}

/** 读：坏文件按空账重来，不让一条脏数据挡住登录 */
async function load() {
  const { data } = await readJson(bondPath(), null)
  if (!data || typeof data !== 'object' || typeof data.scores !== 'object' || !data.scores) return fresh()
  const scores = {}
  for (const [who, v] of Object.entries(data.scores)) {
    const n = Number(v?.score)
    if (!Number.isFinite(n)) continue
    scores[who] = {
      score: clamp(n),
      penalties: Math.max(0, Number(v.penalties) || 0),
      rewards: Math.max(0, Number(v.rewards) || 0),
      lastAt: Number(v.lastAt) || 0,
    }
  }
  const history = Array.isArray(data.history) ? data.history.filter((x) => x && x.kind) : []
  return { version: 1, scores, history, at: Number(data.at) || Date.now() }
}

async function save(state) {
  return putJson(bondPath(), { ...state, version: 1 })
}

function clamp(n) {
  return Math.max(MIN, Math.min(MAX, Math.round(n)))
}

function entryOf(state, who) {
  if (!state.scores[who]) {
    state.scores[who] = { score: START, penalties: 0, rewards: 0, lastAt: 0 }
  }
  return state.scores[who]
}

function note(state, who, kind, level, delta, reason, at) {
  const e = entryOf(state, who)
  e.score = clamp(e.score + delta)
  e.lastAt = at
  if (kind === 'penalty') e.penalties += 1
  else e.rewards += 1
  state.history.unshift({
    who,
    kind,
    level,
    delta,
    scoreAfter: e.score,
    reason: String(reason ?? '').slice(0, 120),
    at,
  })
  if (state.history.length > HISTORY_CAP) state.history.length = HISTORY_CAP
  return e
}

/**
 * 疼一下：好感按三档下降，写明原因。
 * @param {{who?:string, level?:'light'|'medium'|'severe', reason?:string, at?:number}} opts
 * @returns {Promise<{ok:boolean, data?:{who:string, score:number, delta:number}, code?:string, error?:string}>}
 */
export async function penalty(opts = {}) {
  const who = String(opts.who ?? '').trim()
  if (!who) return { ok: false, code: 'incomplete', error: '要写清是对谁的好感（who）' }
  const level = LEVELS[opts.level] ? opts.level : 'medium'
  const reason = String(opts.reason ?? '').trim()
  if (!reason) return { ok: false, code: 'incomplete', error: '代价必须写明原因' }
  const at = Number(opts.at) || Date.now()
  const delta = -LEVELS[level]

  const state = await load()
  const e = note(state, who, 'penalty', level, delta, reason, at)
  state.at = at
  await save(state)

  await audit('bond.update', { who, kind: 'penalty', level, delta, score: e.score, reason, eventClass: 'state-change' })
  return { ok: true, data: { who, score: e.score, delta } }
}

/**
 * 对称的正分：做对/做准时加一点。分数不够掉就钳在 0，也不许超过 100。
 * @param {{who?:string, score?:number, reason?:string, at?:number}} opts
 */
export async function reward(opts = {}) {
  const who = String(opts.who ?? '').trim()
  if (!who) return { ok: false, code: 'incomplete', error: '要写清是对谁的好感（who）' }
  const reason = String(opts.reason ?? '').trim()
  if (!reason) return { ok: false, code: 'incomplete', error: '正分也要写明原因' }
  const at = Number(opts.at) || Date.now()
  const delta = Math.max(1, Math.min(LEVELS.severe, Math.round(Number(opts.score) || 1)))

  const state = await load()
  const e = note(state, who, 'reward', 'light', delta, reason, at)
  state.at = at
  await save(state)

  await audit('bond.update', { who, kind: 'reward', delta, score: e.score, reason, eventClass: 'state-change' })
  return { ok: true, data: { who, score: e.score, delta } }
}

/**
 * 现在是多少分（没记过的人按起步 50）。
 * @param {string} who
 */
export async function score(who) {
  const w = String(who ?? '').trim()
  if (!w) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  const state = await load()
  const e = state.scores[w]
  return { ok: true, data: { who: w, score: e ? e.score : START, penalties: e?.penalties ?? 0, rewards: e?.rewards ?? 0 } }
}

/**
 * 最近的代价流水（可见：面板/审账/她自己「想起来」都用它）。
 * @param {string} who
 * @param {{limit?:number}} opts
 */
export async function history(who, opts = {}) {
  const w = String(who ?? '').trim()
  if (!w) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  const limit = Math.max(1, Math.min(HISTORY_CAP, Math.round(Number(opts.limit) || 20)))
  const state = await load()
  return { ok: true, data: { items: state.history.filter((x) => x.who === w).slice(0, limit) } }
}

export function selfTest() {
  const cases = []
  const c = (name, pass, detail = '') => cases.push({ name, pass: !!pass, detail: String(detail) })
  // 纯函数部分（三档/clamp）不需要 IO，直接算
  c('三档分值 N10', LEVELS.light === 1 && LEVELS.medium === 3 && LEVELS.severe === 5, JSON.stringify(LEVELS))
  c('钳位 0..100', clamp(-5) === 0 && clamp(120) === 100 && clamp(50.6) === 51)
  return { ok: cases.every((x) => x.pass), cases }
}
