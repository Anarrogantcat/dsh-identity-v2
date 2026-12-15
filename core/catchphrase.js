/**
 * 口头禅（阶段 6 / S6-b，N9 / v12 §7.3）。
 *
 * 口头禅是**长出来的**，不是预置的：
 *   从她自己最近 200 条话里统计开头/结尾 2~4 字，
 *   出现 ≥8 次进候选，取前 3 当「口头禅」。
 *
 * 频率约束（每一条都要有执行点，否则等于没约束）：
 *   最近 20 条里同一句 ≤3 次（tooFrequent 给 mind 判定用）
 *   单条回复最多 1 个口头禅（strip 只剥一次）
 *   连续两条不许同一个开头（mind 侧判定，阶段 6 接线时做）
 *
 * 为什么按 scope 分文件：群里和私聊的口头禅不是一套；混在一起统计，
 * 「群里的热乎劲」会漏到私聊里，反之亦然。
 *
 * 文件：data/catchphrase/<scope>.json = { recent: string[200], updatedAt }
 * 候选不落盘（可以从 recent 重算），判据永远只有数据本身。
 */
import { dataPath, readJson, writeJsonNow } from './infra/store.js'
import { withFileLock } from './infra/writequeue.js'

export const CLIMITS = Object.freeze({
  scan: 200, // 最近多少条话
  minCount: 8, // ≥8 次才算口头禅
  top: 3, // 候选取前 3
  wordMin: 2,
  wordMax: 4,
  recentWindow: 20, // 频率窗口
  windowCap: 3, // 同一句在 20 条里最多 3 次
})

/** scope → 候选词（升序按次数），strip 用缓存避免每次读盘 */
const cache = new Map()

function safeScope(scope) {
  return String(scope ?? '').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80) || 'default'
}

export function catchphrasePath(scope) {
  return dataPath('catchphrase', safeScope(scope) + '.json')
}

function isWord(w) {
  if (!w) return false
  if (w.length < CLIMITS.wordMin || w.length > CLIMITS.wordMax) return false
  // 纯标点/纯数字/含空白的不要
  if (!/[\u4e00-\u9fa5A-Za-z]/.test(w)) return false
  if (/^\d+$/.test(w)) return false
  return true
}

/** 从一句话取开头/结尾 2~4 字的候选词（去重） */
export function wordsOf(text) {
  const s = String(text ?? '').trim().replace(/^[「『"'（(【\[]+/, '')
  if (!s) return []
  const out = new Set()
  for (const n of [2, 3, 4]) {
    if (s.length >= n) out.add(s.slice(0, n))
    if (s.length >= n) out.add(s.slice(-n))
  }
  return [...out].filter(isWord)
}

/** 统计候选：从最近 scan 条里数 2~4 字词的次数，≥minCount 取前 top */
export function countWords(recent) {
  const counts = new Map()
  for (const text of recent ?? []) {
    for (const w of new Set(wordsOf(text))) {
      counts.set(w, (counts.get(w) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .filter(([, c]) => c >= CLIMITS.minCount)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, CLIMITS.top)
    .map(([word, count]) => ({ word, count }))
}

async function load(scope) {
  const { data } = await readJson(catchphrasePath(scope), null)
  return data && Array.isArray(data.recent) ? data : { recent: [], updatedAt: null }
}

/** 预加载候选到缓存（compose 在查重前调；失败静默，查重退化成不剥） */
export async function warm(scope) {
  try {
    const data = await load(scope)
    cache.set(scope, countWords(data.recent).map((x) => x.word))
  } catch {
    cache.set(scope, [])
  }
}

/**
 * 记一句她说过的话。
 * @param {{scope:string, text:string, at?:number}} opts
 */
export async function observe({ scope, text, at = Date.now() } = {}) {
  if (!scope) return { ok: false, code: 'no-scope', error: '口头禅必须按 scope 统计' }
  const s = String(text ?? '').trim()
  if (!s) return { ok: false, code: 'empty', error: '这句话是空的' }
  try {
    return await withFileLock(catchphrasePath(scope), async () => {
    const data = await load(scope)
    const recent = [...data.recent, s]
    while (recent.length > CLIMITS.scan) recent.shift()
    await writeJsonNow(catchphrasePath(scope), { recent, updatedAt: at })
    cache.set(scope, countWords(recent).map((x) => x.word))
    return { ok: true, data: { scope, recent: recent.length } }
    })
  } catch (err) {
    return { ok: false, code: 'io', error: String(err?.message ?? err) }
  }
}

/** 候选（给面板/测试看；顺序 = 次数降序、前 top 个） */
export async function candidates(scope) {
  try {
    const data = await load(scope)
    const list = countWords(data.recent)
    cache.set(scope, list.map((x) => x.word))
    return { ok: true, data: { scope, candidates: list } }
  } catch (err) {
    return { ok: false, code: 'io', error: String(err?.message ?? err) }
  }
}

/**
 * 剥开头口头禅（同步，只用缓存；没 warm 过就原样返回）。
 * 只剥一次：一条回复最多一个口头禅。
 * @returns {{stripped:string, word:string|null}}
 */
export function strip(text, scope) {
  const s = String(text ?? '')
  const words = cache.get(scope) ?? []
  for (const word of words) {
    if (word && s.startsWith(word)) {
      return { stripped: s.slice(word.length).replace(/^[，,。！!？?\s]+/, ''), word }
    }
  }
  return { stripped: s, word: null }
}

/** 最近 20 条里同一句出现 ≥3 次就算太频繁（第 4 次开始更频繁） */
export async function tooFrequent(scope, word, window = CLIMITS.recentWindow) {
  if (!word) return { ok: true, data: { frequent: false, count: 0 } }
  try {
    const data = await load(scope)
    const recent = data.recent.slice(-window)
    let count = 0
    for (const text of recent) {
      const w = wordsOf(text)
      if (w.includes(word)) count++
    }
    return { ok: true, data: { frequent: count > CLIMITS.windowCap, count, window: recent.length } }
  } catch (err) {
    return { ok: false, code: 'io', error: String(err?.message ?? err) }
  }
}

/* ---------------- 自检 ---------------- */
export function selfTest() {
  const cases = []
  const w = wordsOf('嘿嘿今天好热啊')
  cases.push({ name: '从开头取 2~4 字', pass: w.includes('嘿嘿') && w.includes('嘿嘿今') })

  const empty = wordsOf('？？？')
  cases.push({ name: '纯标点没有候选', pass: empty.length === 0 })

  const recent = Array.from({ length: 8 }, (_, i) => `嘿嘿第${i}件事`)
  const c1 = countWords(recent)
  cases.push({ name: '出现 8 次进候选', pass: c1.some((x) => x.word === '嘿嘿' && x.count === 8), got: c1 })

  const few = countWords(recent.slice(0, 3))
  cases.push({ name: '少于 8 次不算口头禅', pass: few.length === 0 })

  // strip 走缓存：先塞一批（避免依赖磁盘）
  cache.set('unit-scope', ['嘿嘿'])
  const s1 = strip('嘿嘿，今天好热。', 'unit-scope')
  cases.push({ name: '剥掉开头口头禅', pass: s1.stripped === '今天好热。' && s1.word === '嘿嘿', got: s1 })
  const s2 = strip('今天好热。', 'unit-scope')
  cases.push({ name: '没有口头禅原样返回', pass: s2.stripped === '今天好热。' && s2.word === null })

  const w2 = wordsOf('今天')
  cases.push({ name: '2 字词也算候选', pass: w2.includes('今天') })

  // 频率：窗口里同一句 4 次 → frequent
  const four = Array.from({ length: 4 }, () => '嗯嗯，在的')
  const word = wordsOf('嗯嗯，在的')[0]
  const cnt = four.reduce((n, t) => n + (wordsOf(t).includes(word) ? 1 : 0), 0)
  cases.push({ name: '窗口计数能算到 4 次', pass: cnt === 4 && cnt > CLIMITS.windowCap })

  return { ok: cases.every((c) => c.pass), data: cases }
}
