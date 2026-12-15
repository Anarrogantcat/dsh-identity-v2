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
import { dataPath, readJson, writeJsonNow } from './infra/store.js'
import { withFileLock } from './infra/writequeue.js'
import { audit } from './infra/audit.js'
import { sceneOf } from './event.js'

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
  return { version: 1, items: [], privateGroups: [], at: Date.now() }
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
    // 私有群白名单（阶段 6 / S6-d，v12 §5.4）：群里也能当「场景」的群号。
    //   v12 的原话：私有群里可以当场景。默认空 = 群里不纠正。
    privateGroups: Array.isArray(data.privateGroups)
      ? data.privateGroups.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 50)
      : [],
    at: Number(data.at) || Date.now(),
  }
}

async function save(state) {
  return writeJsonNow(stancePath(), { ...state, version: 1 })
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
  return withFileLock(stancePath(), async () => {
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
  })
}

/**
 * 从纠正来：主人说「不要这样」——直接立一条立场（只在私聊里算，调用方负责场景判断）。
 * @param {{topic?:string, at?:number, phrase?:string}} opts
 */
export async function correct(opts = {}) {
  const topic = String(opts.topic ?? '').trim()
  if (!topic) return { ok: false, code: 'incomplete', error: '要写清是对什么事（topic）' }
  return withFileLock(stancePath(), async () => {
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
  })
}

/**
 * 私有群白名单：这个 scope 是不是「可以当场景」的群（阶段 6 / S6-d）。
 * c2c/web 由 sceneOf 判，这里只管 group。
 * @param {string} scope
 */
export async function isPrivateGroup(scope, cfg = null) {
  const s = String(scope ?? '')
  if (sceneOf(s) !== 'group') return false
  // requirements §三冲突 11：config.stance.privateGroups 是正式入口；
  // data/stance.json 的旧字段仅作为未配置时的兼容回退。
  const fromCfg = cfg?.stance?.privateGroups
  const groups = Array.isArray(fromCfg)
    ? fromCfg.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 50)
    : await privateGroups()
  return groups.includes(s.slice('group:'.length))
}

/** 哪些 scene 算私聊（默认 c2c / web；配置可覆盖）。 */
export function privateScenesOf(cfg = null) {
  const v = cfg?.stance?.privateScenes
  const list = Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : []
  return list.length ? list : ['c2c', 'web']
}

async function privateGroups() {
  const state = await load()
  return state.privateGroups
}

/**
 * 设置私有群白名单（覆盖）。面板/主人用。
 * @param {string[]} groups
 */
// gate:deferred: 设置入口在阶段 9 的面板；接线前只有测试会调
export async function setPrivateGroups(groups) {
  return withFileLock(stancePath(), async () => {
  const state = await load()
  state.privateGroups = (Array.isArray(groups) ? groups : [])
    .map((x) => String(x ?? '').trim())
    .filter(Boolean)
    .slice(0, 50)
  await save(state)
  return { ok: true, data: { privateGroups: state.privateGroups } }
  })
}

/** 三类不可逆（花钱/删东西/对外发言）的固定缓兵句（v12 §5.4） */
const BUFFER_LINE = '这个我不太确定，等下跟你确认。'

/** 固定缓兵句（阶段 6 / S6-d）：不可逆请求不当场答应 */
export function bufferLine() {
  return BUFFER_LINE
}

/**
 * 这次用户话里是否在要求一类不可逆动作（花钱 / 删东西 / 对外发言）。
 * 只认词表，不做语义猜测（语义判断留给模型；这里要的是「不许当场答应」的硬边界）。
 * @param {string} text
 */
export function isIrreversible(text) {
  const t = String(text ?? '')
  return /(转账|付款|付钱|下单|买下|充值|打款|删掉|删除|清空|注销|发给|发到|发出去|帮我发|对外说|替我发)/.test(t)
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
  c('缓兵句固定且不空', bufferLine() === BUFFER_LINE && BUFFER_LINE.length > 0)
  c('不可逆词表：花钱/删/对外', isIrreversible('帮我转账 100') && isIrreversible('删掉这个文件') && isIrreversible('帮我发到群里') && !isIrreversible('今天吃什么'))
  return { ok: cases.every((x) => x.pass), cases }
}
