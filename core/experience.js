/**
 * 体验：一段正在进行的互动是什么样。
 *
 * 这是「刚刚发生了什么」的短期上下文，不是长期记忆。
 * 记忆记事实，体验记账：谁在说话、说到第几轮、气氛往哪走。
 *
 * 关键规则（方案 §4.5）：
 *   每个 scope 一个体验窗口，最多 30 条，超出丢最旧
 *   窗口按时间衰减：超过 2 小时没动静 → 视为新的一段
 *   不许跨域借（和记忆同一条规矩）
 *
 * 旧库没有这一层：每次都拿全部历史当上下文，
 * 结果是「上一句说了什么都记不清，但十年前的记录还在」。
 */
import { dataPath, readJson, writeJsonNow } from './infra/store.js'
import { withFileLock } from './infra/writequeue.js'
import { audit } from './infra/audit.js'

/** 窗口上限 */
export const MAX_TURNS = 30
/** 超过这么久没动静，算新的一段 */
export const SEGMENT_GAP_MS = 2 * 3600_000
/** 保留段数上限 */
export const MAX_SEGMENTS = 3

function expPath(scope) {
  const safe = String(scope ?? '').replace(/[^a-zA-Z0-9_:.-]/g, '_').replace(/[:]/g, '__')
  return dataPath('experience', `${safe}.json`)
}

function fresh(scope) {
  return { version: 1, scope, segments: [], at: Date.now() }
}

async function load(scope) {
  const { data } = await readJson(expPath(scope), null)
  if (!data || typeof data !== 'object' || !Array.isArray(data.segments)) return fresh(scope)
  // 只收同 scope 的（防手改）
  return {
    version: 1,
    scope,
    segments: data.segments.filter((s) => s && s.scope === scope && Array.isArray(s.turns)),
    at: Number(data.at) || Date.now(),
  }
}

async function save(state) {
  return writeJsonNow(expPath(state.scope), { ...state, version: 1 })
}

/** 当前段（没有就建一个） */
function currentSegment(state, at) {
  const last = state.segments[state.segments.length - 1]
  if (last && at - Number(last.lastAt ?? last.startedAt) < SEGMENT_GAP_MS) return last
  const seg = { id: `s_${at.toString(36)}`, scope: state.scope, startedAt: at, lastAt: at, turns: [] }
  state.segments.push(seg)
  // 只留最近几段
  if (state.segments.length > MAX_SEGMENTS) state.segments = state.segments.slice(-MAX_SEGMENTS)
  return seg
}

/**
 * 记一轮互动。
 * @param {{scope:string, who?:string, text?:string, mine?:boolean, at?:number, emotion?:string}} t
 */
export async function record(t = {}) {
  const scope = String(t.scope ?? '')
  if (!scope) return { ok: false, code: 'not_allowed', error: '体验必须带 scope' }
  return withFileLock(expPath(scope), async () => {

  const at = Number(t.at) || Date.now()
  const state = await load(scope)
  const wasEmpty = state.segments.length === 0
  const seg = currentSegment(state, at)

  seg.turns.push({
    who: t.who ?? null,
    text: String(t.text ?? '').slice(0, 500),
    mine: Boolean(t.mine),
    name: t.name ? String(t.name).slice(0, 40) : null,
    at,
    emotion: t.emotion ?? null,
  })
  seg.lastAt = at

  // 超出窗口丢最旧的
  let dropped = 0
  while (seg.turns.length > MAX_TURNS) {
    seg.turns.shift()
    dropped++
  }

  state.at = at
  await save(state)

  if (wasEmpty) {
    void audit('experience.record', { scope, action: 'segment-open', eventClass: 'state-change' })
  } else if (dropped) {
    void audit('experience.record', { scope, action: 'trim', dropped, eventClass: 'noise' })
  }
  return { ok: true, data: { segment: seg.id, turns: seg.turns.length, dropped } }
  })
}

/** 当前窗口（取用时给上下文用） */
export async function window(scope, opts = {}) {
  const s = String(scope ?? '')
  if (!s) return { ok: false, code: 'not_allowed', error: '取体验必须给 scope' }
  const state = await load(s)
  const at = Number(opts.now) || Date.now()
  const seg = state.segments[state.segments.length - 1] ?? null
  if (!seg) return { ok: true, data: { turns: [], stale: true, segment: null } }
  const stale = at - Number(seg.lastAt) >= SEGMENT_GAP_MS
  const limit = Math.max(1, Number(opts.limit) || MAX_TURNS)
  const turns = seg.turns.slice(-limit)
  return { ok: true, data: { turns, stale, segment: seg.id, lastAt: seg.lastAt } }
}

/**
 * 上下文行：把最近几轮压成一句话。
 * 必须带说话人 —— 「别把不同人的话合并成一个人说的」。
 */
export async function contextLine(scope, opts = {}) {
  const { data } = await window(scope, opts)
  if (data.stale || !data.turns.length) return ''
  const limit = Math.max(1, Number(opts.limit) || 12)
  const recent = data.turns.slice(-limit)
  const now = Number(opts.now) || Date.now()
  const ago = (ts) => {
    const mins = Math.round((now - Number(ts ?? 0)) / 60000)
    if (!Number.isFinite(mins) || mins < 0) return ''
    if (mins < 1) return '[刚刚]'
    if (mins < 60) return `[${mins}分钟前]`
    return `[${Math.round(mins / 60)}小时前]`
  }
  const parts = recent.map((t) => {
    const who = t.mine ? '我' : t.name || t.who || '有人'
    const text = String(t.text ?? '').slice(0, 80)
    return `${ago(t.at)}${who}：${text}`
  })
  return `刚才的对话：${parts.join(' / ')}`
}

/** 统计 */
export async function stats(scope) {
  const state = await load(scope)
  return {
    ok: true,
    data: {
      scope,
      segments: state.segments.length,
      turns: state.segments.reduce((n, s) => n + s.turns.length, 0),
      lastAt: state.segments.at(-1)?.lastAt ?? null,
    },
  }
}

/** 清空（面板用） */
export async function reset(scope) {
  await withFileLock(expPath(scope), async () => { await save(fresh(scope)) })
  return { ok: true, data: { scope, cleared: true } }
}

/** 自检 */
export function selfTest() {
  const cases = []
  cases.push({ name: '窗口上限 30', pass: MAX_TURNS === 30 })
  cases.push({ name: '分段间隔 2 小时', pass: SEGMENT_GAP_MS === 2 * 3600_000 })
  cases.push({ name: '最多留 3 段', pass: MAX_SEGMENTS === 3 })
  return { ok: cases.every((c) => c.pass), cases }
}
