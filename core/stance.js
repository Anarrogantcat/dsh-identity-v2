/**
 * 立场（stance）—— 阶段 2 / S2-b「会看人」的立场侧（v12 §5.2，N1）
 *
 * bond 对「谁」，stance 对「什么事」：对小明有好感，但不喜欢被反复追问。
 *
 * 三个来源（v12 §5.2）：
 *   ① 从经历长：同一类事反复带来负面情绪（≥3 次）→ 形成 position
 *   ② 从纠正来：主人说「不要这样」→ 直接立
 *   ③ 从推翻来：后来同类事带来正面情绪 → challenges 记一笔，strength 降
 *      （阶段 2 用「后来没那么讨厌」实现；模型侧的三观隔天回看判 disagree 在阶段 4 接）
 *
 * 存储：data/stance.json（scope 无关，跟人设一起走）
 */
import { dataPath, readJson } from './infra/store.js'
import { putJson } from './infra/writequeue.js'
import { audit } from './infra/audit.js'

/** 同类负面情绪至少这么多次，才算「有立场」（v12 §5.2） */
export const FORM_AT = 3
/** 立场强度 */
const BASE_STRENGTH = 0.5
const MAX_STRENGTH = 1
const MIN_STRENGTH = 0.1
const HISTORY_CAP = 50

function stancePath() {
  return dataPath('stance.json')
}

function fresh() {
  return { version: 1, items: [], at: Date.now() }
}

async function load() {
  const { data } = await readJson(stancePath(), null)
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) return fresh()
  return {
    version: 1,
    items: data.items
      .filter((x) => x && typeof x.topic === 'string' && x.topic)
      .map((x) => ({
        topic: x.topic,
        position: String(x.position ?? ''),
        strength: Math.max(MIN_STRENGTH, Math.min(MAX_STRENGTH, Number(x.strength) || BASE_STRENGTH)),
        since: Number(x.since) || 0,
        negCount: Math.max(0, Number(x.negCount) || 0),
        lastAt: Number(x.lastAt) || 0,
        challenges: Array.isArray(x.challenges) ? x.challenges.slice(-HISTORY_CAP) : [],
      })),
    at: Number(data.at) || Date.now(),
  }
}

async function save(state) {
  return putJson(stancePath(), { ...state, version: 1 })
}

function findItem(state, topic) {
  const t = String(topic ?? '').trim()
  if (!t) return null
  return state.items.find((x) => x.topic === t) ?? null
}

/** 情绪增量 → 正负：负面 < 0，正面 > 0（七情里 pos=joy/love/desire，neg=anger/sorrow/fear/disgust） */
export function deltaValence(delta = {}) {
  const d = delta && typeof delta === 'object' ? delta : {}
  const pos = ['joy', 'love', 'desire'].reduce((s, k) => s + (Number(d[k]) || 0), 0)
  const neg = ['anger', 'sorrow', 'fear', 'disgust'].reduce((s, k) => s + (Number(d[k]) || 0), 0)
  return Number((pos - neg).toFixed(4))
}

/**
 * 学一次：同类事反复负面情绪 → 立场；后来正面情绪 → 推翻一笔。
 * @param {{topic?:string, delta?:number, at?:number}} opts  delta 为 deltaValence 的结果
 */
export async function learn(opts = {}) {
  const topic = String(opts.topic ?? '').trim()
  if (!topic) return { ok: false, code: 'incomplete', error: '要写清是对什么事（topic）' }
  const delta = Number(opts.delta) || 0
  const at = Number(opts.at) || Date.now()
  const state = await load()
  const item = findItem(state, topic)

  if (delta < 0) {
    if (!item) {
      // 第一次只是「记着」：还没立住，position 留空（line() 只看有 position 的）
      state.items.push({
        topic,
        position: '',
        strength: BASE_STRENGTH,
        since: at,
        negCount: 1,
        lastAt: at,
        challenges: [],
      })
      await save(state)
      void audit('stance.update', { action: 'seed', topic, delta, eventClass: 'decision' })
      return { ok: true, data: { action: 'seed', topic } }
    }
    item.negCount += 1
    item.lastAt = at
    const formed = item.negCount >= FORM_AT
    if (formed) {
      item.strength = Math.min(MAX_STRENGTH, BASE_STRENGTH + 0.15 * (item.negCount - FORM_AT + 1))
      item.position = item.position || '不喜欢，会烦'
    }
    await save(state)
    void audit('stance.update', { action: formed ? 'form' : 'strengthen', topic, negCount: item.negCount, eventClass: 'decision' })
    return { ok: true, data: { action: formed ? 'form' : 'strengthen', topic, negCount: item.negCount } }
  }

  if (delta > 0 && item) {
    // ③ 推翻：后来同类事带来正面情绪 → 记一笔挑战，强度降
    item.challenges.push({ at, why: '后来没那么讨厌了', delta })
    if (item.challenges.length > HISTORY_CAP) item.challenges.splice(0, item.challenges.length - HISTORY_CAP)
    item.strength = Math.max(MIN_STRENGTH, item.strength - 0.2)
    item.lastAt = at
    await save(state)
    void audit('stance.update', { action: 'challenge', topic, strength: item.strength, eventClass: 'decision' })
    return { ok: true, data: { action: 'challenge', topic, strength: item.strength } }
  }

  return { ok: true, data: { action: 'ignore', topic } }
}

/**
 * 从纠正来：主人说「不要这样」——直接立一条立场（只在私聊里算，调用方负责场景判断）。
 * @param {{topic?:string, at?:number, phrase?:string}} opts
 */
export async function correct(opts = {}) {
  const topic = String(opts.topic ?? '').trim()
  if (!topic) return { ok: false, code: 'incomplete', error: '要写清是对什么事（topic）' }
  const at = Number(opts.at) || Date.now()
  const state = await load()
  const item = findItem(state, topic)
  if (item) {
    item.position = '不喜欢，被主人纠正过'
    item.strength = MAX_STRENGTH
    item.lastAt = at
  } else {
    state.items.push({
      topic,
      position: '不喜欢，被主人纠正过',
      strength: MAX_STRENGTH,
      since: at,
      negCount: 0,
      lastAt: at,
      challenges: [],
    })
  }
  await save(state)
  void audit('stance.update', { action: 'correct', topic, phrase: String(opts.phrase ?? '').slice(0, 40), eventClass: 'decision' })
  return { ok: true, data: { action: 'correct', topic } }
}

/**
 * 人设注入行（1~2 句）。没有立场就返回空串 —— 不硬凑。
 * @param {{limit?:number}} opts
 */
export async function line(opts = {}) {
  const state = await load()
  const limit = Math.max(1, Math.min(3, Math.round(Number(opts.limit) || 2)))
  const items = state.items
    .filter((x) => x.position && x.strength >= 0.3)
    .sort((a, b) => b.strength - a.strength)
    .slice(0, limit)
  if (!items.length) return ''
  return `我有自己的立场：${items.map((x) => `我不喜欢「${x.topic}」（${x.position}）`).join('；')}。`
}

/** 全部（面板用） */
export async function all() {
  const state = await load()
  return {
    ok: true,
    data: {
      items: [...state.items].sort((a, b) => b.strength - a.strength),
      count: state.items.length,
    },
  }
}

export function selfTest() {
  const cases = []
  const c = (name, pass, detail = '') => cases.push({ name, pass: !!pass, detail: String(detail) })
  c('立场形成阈值 3 次', FORM_AT === 3)
  c('负面 < 0、正面 > 0', deltaValence({ anger: 0.4 }) < 0 && deltaValence({ joy: 0.3 }) > 0 && deltaValence({}) === 0)
  c('强度不越界（读取时钳位）', MIN_STRENGTH === 0.1 && MAX_STRENGTH === 1)
  return { ok: cases.every((x) => x.pass), cases }
}
