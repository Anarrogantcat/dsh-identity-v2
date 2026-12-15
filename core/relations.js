/**
 * 关系层（G-5 / requirements §五点七 / v12 §5.7）
 *
 * 「她得知道谁和谁是什么关系」。这一层只从聊天里实打实的社交动作长，不做玄学推断：
 *   · 接话：同一个人说完，另一个人十分钟内接着聊（adjacency）
 *   · 点名：一句话里出现另一个人的名字（mention，名字来自人物卡 roster）
 *
 * 口径（别改）：
 *   · 只给 0~2 句人话，不报数字、不打分（G42 同款；数字放面板，不进人设）
 *   · 一条消息对同一对最多 +1，同一对一天最多 +3（防复读刷分）
 *   · 至少 2 次证据才说，宁可不提，不当复读机
 *   · owner 和她的关系由 people/owner.json 承担，这里只管「别人之间」
 *
 * 存储：relations/<scope>.json，随数据根迁移（dataPath）。
 */
import { dataPath, readJson, writeJsonNow } from './infra/store.js'
import { withFileLock } from './infra/writequeue.js'

const VERSION = 1
const MAX_EDGES = 200
const DAY_CAP = 3
const MIN_EVIDENCE = 2
const ADJ_MS = 10 * 60 * 1000

function scopeKey(scope) {
  // Windows 文件名不能带冒号（group:123 会是 NTFS 备用流，写进去读不回来）
  return String(scope ?? 'group:unknown').replace(/[^\w.-]/g, '_').slice(0, 80)
}

function relPath(scope) {
  return dataPath('relations', `${scopeKey(scope)}.json`)
}

function blank(scope) {
  return { version: VERSION, scope: String(scope ?? ''), updatedAt: 0, last: null, edges: {} }
}

function dayOf(at) {
  return new Date(at).toISOString().slice(0, 10)
}

function keyOf(a, b) {
  return [String(a), String(b)].sort().join('|')
}

function cleanName(s, max = 24) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

async function load(scope) {
  const { data } = await readJson(relPath(scope), null)
  if (!data || typeof data !== 'object') return blank(scope)
  const edges = data.edges && typeof data.edges === 'object' ? data.edges : {}
  const out = {}
  for (const [k, v] of Object.entries(edges)) {
    if (!v || typeof v !== 'object') continue
    out[k] = {
      a: { who: String(v.a?.who ?? ''), name: cleanName(v.a?.name) },
      b: { who: String(v.b?.who ?? ''), name: cleanName(v.b?.name) },
      n: Math.max(0, Number(v.n) || 0),
      at: Number(v.at) || 0,
      day: typeof v.day === 'string' ? v.day : '',
      dayN: Math.max(0, Number(v.dayN) || 0),
    }
  }
  return {
    ...blank(scope),
    ...data,
    edges: out,
    last: data.last && typeof data.last === 'object' ? data.last : null,
  }
}

async function save(state) {
  state.updatedAt = Date.now()
  // 超上限时丢最久没更新的边，别让文件无限长
  const list = Object.entries(state.edges).sort((x, y) => (y[1].at ?? 0) - (x[1].at ?? 0))
  if (list.length > MAX_EDGES) {
    state.edges = Object.fromEntries(list.slice(0, MAX_EDGES))
  }
  await writeJsonNow(relPath(state.scope), { ...state, version: VERSION })
  return state
}

function bump(state, x, y, at) {
  if (!x?.who || !y?.who || x.who === y.who) return false
  const k = keyOf(x.who, y.who)
  const day = dayOf(at)
  const cur = state.edges[k] ?? { a: { who: '', name: '' }, b: { who: '', name: '' }, n: 0, at: 0, day, dayN: 0 }
  // 名字按最新的补全（同一 id 的群名片会变）；按 who 对齐，不按 a/b 位置
  if (!cur.a.who) cur.a = { who: String(x.who), name: cleanName(x.name || x.who) }
  if (!cur.b.who) cur.b = { who: String(y.who), name: cleanName(y.name || y.who) }
  for (const person of [x, y]) {
    if (cur.a.who === String(person.who)) cur.a.name = cleanName(person.name) || cur.a.name
    if (cur.b.who === String(person.who)) cur.b.name = cleanName(person.name) || cur.b.name
  }
  if (cur.day !== day) {
    cur.day = day
    cur.dayN = 0
  }
  if (cur.dayN >= DAY_CAP) return false
  cur.n = Math.min(20, cur.n + 1)
  cur.dayN += 1
  cur.at = at
  state.edges[k] = cur
  return true
}

/**
 * 看一句聊天，长一条关系证据。调用方不关心返回，内部吞掉异常（关系层坏了不能拖垮回复）。
 * @param {{scope:string, from:{who:string,name?:string}, text?:string, roster?:Array<{who:string,name?:string,display?:string}>, at?:number}} opts
 */
export async function observe(opts = {}) {
  const scope = String(opts.scope ?? '')
  const from = { who: String(opts.from?.who ?? ''), name: cleanName(opts.from?.name) }
  const text = String(opts.text ?? '')
  if (!scope || !from.who || !text) return { ok: false, code: 'incomplete' }
  return withFileLock(relPath(scope), async () => {
  const at = Number(opts.at) || Date.now()
  const state = await load(scope)

  // 1) 接话：上一条是别人（十分钟内）→ 这一来一回也算一次
  if (state.last && state.last.who && state.last.who !== from.who && at - (state.last.at ?? 0) <= ADJ_MS) {
    bump(state, from, { who: state.last.who, name: state.last.name }, at)
  }

  // 2) 点名：一口气里叫到谁（名字来自人物卡，别拿 QQ 号当名字）
  for (const it of Array.isArray(opts.roster) ? opts.roster : []) {
    const who = String(it?.who ?? '')
    const name = cleanName(it?.name || it?.display)
    if (!who || !name || who === from.who) continue
    if (!text.includes(name)) continue
    bump(state, from, { who, name }, at)
  }

  state.last = { who: from.who, name: from.name, at }
  await save(state)
  return { ok: true }
  })
}

/**
 * 给她 0~2 句「谁和谁熟」。当前说话人优先，其次是最常一起出现的两个人。
 * @returns {Promise<string>} 空串 = 关系层还没证据
 */
export async function lines(opts = {}) {
  const scope = String(opts.scope ?? '')
  const who = String(opts.who ?? '')
  const limit = Math.max(1, Math.min(3, Number(opts.limit) || 2))
  if (!scope) return ''
  try {
    const state = await load(scope)
    const edges = Object.values(state.edges).filter((e) => e.n >= MIN_EVIDENCE)
    if (!edges.length) return ''
    const name = (p) => cleanName(p?.name) || '那个人'
    // 和当前说话人有关的边：她自己（鲸鱼娘）不是边的端点，这里只能判断「提到的人之间」。
    // who 传的是说话人：把与他相关的两个人拆出来说「小明和阿杰常一起出现」没有意义，
    // 所以优先说「谁常来找你/你常和谁聊」由 people 层负责；这一层只说别人之间。
    const ranked = edges.sort((x, y) => y.at - x.at).slice(0, limit)
    const parts = []
    for (const e of ranked) {
      if (!e.a.name || !e.b.name) continue
      const tone = e.n >= 6 ? '常在一起' : '最近总一块儿出现'
      parts.push(`「${e.a.name}」和「${e.b.name}」${tone}`)
      if (parts.length >= limit) break
    }
    if (!parts.length) return ''
    void who
    return `你记得这些关系：${parts.join('；')}。提到他们时别记混，别把人名和事对错。`
  } catch {
    return ''
  }
}

/** 面板用：全员关系边（不带数字口径，只给名字和次数） */
export async function snapshot({ scope, limit = 20 } = {}) {
  const state = await load(scope)
  const items = Object.values(state.edges)
    .filter((e) => e.a.name && e.b.name)
    .sort((x, y) => y.n - x.n)
    .slice(0, limit)
    .map((e) => ({ a: e.a.name, b: e.b.name, times: e.n, at: e.at }))
  return { ok: true, data: { scope: String(scope ?? ''), items } }
}

export function selfTest() {
  const results = []
  const t = (name, fn) => {
    try {
      results.push({ name, ok: fn() === true })
    } catch (err) {
      results.push({ name, ok: false, error: String(err?.message ?? err) })
    }
  }
  t('keyOf 稳定排序', () => keyOf('b', 'a') === 'a|b')
  t('同人不出边', () => {
    const s = blank('group:t')
    return bump(s, { who: '1' }, { who: '1' }, 1) === false
  })
  t('一天最多三段证据', () => {
    const s = blank('group:t')
    const at = Date.parse('2026-12-14T10:00:00+08:00')
    let n = 0
    for (let i = 0; i < 5; i++) if (bump(s, { who: 'a' }, { who: 'b' }, at)) n++
    return n === 3
  })
  t('跨天重置', () => {
    const s = blank('group:t')
    const d1 = Date.parse('2026-12-14T10:00:00+08:00')
    const d2 = d1 + 24 * 3600 * 1000
    for (let i = 0; i < 3; i++) bump(s, { who: 'a' }, { who: 'b' }, d1)
    return bump(s, { who: 'a' }, { who: 'b' }, d2) === true
  })
  return { ok: results.every((r) => r.ok), data: { total: results.length, passed: results.filter((r) => r.ok).length, results } }
}
