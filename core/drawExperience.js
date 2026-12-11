/**
 * 出图经验库（2026-12-11 主人：「会不会收集经验？」「提示词包补充用联网辅助」）。
 *
 * 只记「哪句话 + 什么风格 + 自检过没过 + 反馈」这一层，不传任何图。
 * 上限 40 条；2026-12-11 起落在独立学习文件（默认 D:/AI/大肥鱼/状态/draw-learn.json，
 * 见 core/learnStore.js），不再写 config（C 盘）。导演写词时把验收过的句子当少样本。
 */
import { loadConfig } from './infra/config.js'
import { loadLearn, saveLearn } from './learnStore.js'

export const MAX_ENTRIES = 40

const now = () => Date.now()

/** 纯函数：插一条并裁剪，方便单测 */
export function pushEntry(list, entry = {}, max = MAX_ENTRIES) {
  const text = String(entry.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
  if (!text) return Array.isArray(list) ? list.slice(0, max) : []
  const cur = Array.isArray(list) ? list : []
  const item = {
    text,
    style: String(entry.style ?? '').slice(0, 20),
    seed: Number.isFinite(Number(entry.seed)) ? Number(entry.seed) : null,
    checked: ['pass', 'fail', 'skipped'].includes(entry.checked) ? entry.checked : 'skipped',
    rating: entry.rating === 'up' || entry.rating === 'down' ? entry.rating : '',
    scope: String(entry.scope ?? '').slice(0, 40),
    at: now(),
  }
  // 同一条句子只留最新的一条，免得重复句反复挤掉样本
  const rest = cur.filter((x) => String(x?.text ?? '') !== text)
  return [item, ...rest].slice(0, max)
}

/** 给导演层用的少样本：验收过（pass/up）的句子，去重，最多 n 条 */
export function topExamples(list, n = 3) {
  const cur = Array.isArray(list) ? list : []
  const good = cur.filter((x) => x?.rating === 'up' || x?.checked === 'pass')
  const seen = new Set()
  const out = []
  for (const x of good) {
    const t = String(x?.text ?? '').trim()
    if (!t || seen.has(t)) continue
    seen.add(t)
    out.push(t)
    if (out.length >= n) break
  }
  return out
}

/** 记一条（失败不抛，绝不影响出图主流程） */
/** 给最近一条经验打「像/不像」（#好图 / #不像） */
export async function markLastRating(rating, note = '') {
  try {
    const r = rating === 'up' || rating === 'down' ? rating : ''
    if (!r) return { ok: false, error: 'rating 只能是 up/down' }
    const cfg = await loadConfig({ fresh: true })
    const learn = await loadLearn(cfg)
    const list = learn.experience
    if (!list.length) return { ok: false, error: '经验库还是空的，先画一张' }
    const next = list.map((x, i) => (i === 0 ? { ...x, rating: r, note: String(note ?? '').slice(0, 60) } : x))
    const saved = await saveLearn(cfg, { experience: next })
    if (!saved.ok) return { ok: false, error: saved.error }
    return { ok: true, rating: r, text: String(list[0]?.text ?? ''), file: saved.path }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err).slice(0, 120) }
  }
}

export async function recordExperience(entry = {}) {
  try {
    const cfg = await loadConfig({ fresh: true })
    // 老库里有「画 [图片]」「生成 图生图 [图片]」这类占位文本（只记了原始指令、没记最终提示词），
    // 学不到东西还会挤掉样本：入库前统一清掉。
    const learn = await loadLearn(cfg)
    const clean = sanitize(learn.experience)
    const next = pushEntry(clean, entry)
    const saved = await saveLearn(cfg, { experience: next })
    if (!saved.ok) return { ok: false, error: saved.error }
    return { ok: true, size: next.length, file: saved.path }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err).slice(0, 120) }
  }
}

/** 纯函数：丢掉占位/过短/无意义的历史条目（[图片] 占位、空句） */
export function sanitize(list, max = MAX_ENTRIES) {
  const cur = Array.isArray(list) ? list : []
  const kept = cur.filter((x) => {
    const t = String(x?.text ?? '').trim()
    if (t.length < 4) return false
    if (/\[图片\]|\[视频\]|\[语音\]/.test(t)) return false
    return true
  })
  return kept.slice(0, max)
}

export const MAX_NEGATIVES = 12

/** 纯函数：记一条「验收没过」的写法（提示词 + 问题），同句去重、上限裁剪 */
export function pushNegative(list, entry = {}, max = MAX_NEGATIVES) {
  const text = String(entry.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
  const prompt = String(entry.prompt ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
  if (!text && !prompt) return Array.isArray(list) ? list.slice(0, max) : []
  const issues = (Array.isArray(entry.issues) ? entry.issues : [entry.issues])
    .map((x) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 6)
  const cur = Array.isArray(list) ? list : []
  // 只在对应字段非空时比较：空 prompt 不能把别的条目全判成重复（2026-12-11 实测）
  const rest = cur.filter((x) => {
    if (text && String(x?.text ?? '') === text) return false
    if (prompt && String(x?.prompt ?? '') === prompt) return false
    return true
  })
  return [{ text, prompt, issues, at: now() }, ...rest].slice(0, max)
}

/** 给导演层用的反例：最近失败写法 + 问题（最多 n 条） */
export function topNegatives(list, n = 2) {
  const cur = Array.isArray(list) ? list : []
  return cur
    .filter((x) => x && (x.text || x.prompt))
    .slice(0, n)
    .map((x) => ({ text: String(x.text ?? ''), prompt: String(x.prompt ?? ''), issues: Array.isArray(x.issues) ? x.issues : [] }))
}

/** 记一条失败（同 recordExperience，失败不抛） */
export async function recordFailure(entry = {}) {
  try {
    const cfg = await loadConfig({ fresh: true })
    const learn = await loadLearn(cfg)
    const next = pushNegative(learn.negatives, entry)
    const saved = await saveLearn(cfg, { negatives: next })
    if (!saved.ok) return { ok: false, error: saved.error }
    return { ok: true, size: next.length, file: saved.path }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err).slice(0, 120) }
  }
}

export function selfTest() {
  const cases = []
  const t = (name, fn) => {
    try {
      cases.push({ name, pass: Boolean(fn()) })
    } catch (err) {
      cases.push({ name, pass: false, error: String(err?.message ?? err) })
    }
  }
  t('插入一条并置顶', () => {
    const out = pushEntry([], { text: '  雨夜  便利店 ', style: '电影感', checked: 'pass' })
    return out.length === 1 && out[0].text === '雨夜 便利店' && out[0].checked === 'pass'
  })
  t('同句去重只留最新', () => {
    const a = pushEntry([], { text: '同一个句子', seed: 1 })
    const b = pushEntry(a, { text: '同一个句子', seed: 2 })
    return b.length === 1 && b[0].seed === 2
  })
  t('超上限裁掉最旧', () => {
    let list = []
    for (let i = 0; i < MAX_ENTRIES + 5; i++) list = pushEntry(list, { text: `句子${i}` })
    return list.length === MAX_ENTRIES && list[0].text === `句子${MAX_ENTRIES + 4}`
  })
  t('空句不记', () => pushEntry([], { text: '   ' }).length === 0)
  t('topExamples 只取验收过的', () => {
    const list = pushEntry([], { text: 'A', checked: 'pass' })
    const list2 = pushEntry(list, { text: 'B', checked: 'fail' })
    const list3 = pushEntry(list2, { text: 'C', rating: 'up', checked: 'skipped' })
    const picked = topExamples(list3, 3)
    return picked.includes('A') && picked.includes('C') && !picked.includes('B')
  })
  t('rating 非法值被清成空', () => pushEntry([], { text: 'X', rating: 'meh' })[0].rating === '')
  t('反例入库存问题且去重', () => {
    const a = pushNegative([], { text: '糊的句子', issues: ['糊'] })
    const b = pushNegative(a, { text: '糊的句子', issues: ['更糊'] })
    return b.length === 1 && b[0].issues[0] === '更糊'
  })
  t('反例保留 prompt 原文', () => {
    const a = pushNegative([], { text: '短句', prompt: '一段很长的最终提示词' })
    return a[0].prompt.includes('最终提示词')
  })
  t('topNegatives 只取前 n 条', () => {
    let l = []
    for (let i = 0; i < 5; i++) l = pushNegative(l, { text: `坏${i}` })
    return topNegatives(l, 2).length === 2
  })
  t('反例超上限裁旧', () => {
    let l = []
    for (let i = 0; i < MAX_NEGATIVES + 3; i++) l = pushNegative(l, { text: `坏句${i}` })
    return l.length === MAX_NEGATIVES && l[0].text === `坏句${MAX_NEGATIVES + 2}`
  })
  t('清理占位历史（[图片] 那类不学）', () => {
    const out = sanitize([
      { text: '画 [图片]' },
      { text: '生成 图生图 [图片]' },
      { text: '雨夜便利店，少女回头，霓虹反光' },
      { text: '短' },
    ])
    return out.length === 1 && out[0].text.includes('霓虹反光')
  })
  return { ok: cases.every((c) => c.pass), count: cases.length, cases }
}
