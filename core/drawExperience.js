/**
 * 出图经验库（2026-12-11 主人：「会不会收集经验？」「提示词包补充用联网辅助」）。
 *
 * 只记「哪句话 + 什么风格 + 自检过没过 + 反馈」这一层，不传任何图。
 * 上限 40 条，写进 config.draw.experience，掉电不丢；之后导演写词时可以把
 * 验收过的句子当少样本（topExamples），避免同一种要求每次都从零想。
 */
import { loadConfig, saveConfig } from './infra/config.js'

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
export async function recordExperience(entry = {}) {
  try {
    const cfg = await loadConfig({ fresh: true })
    const next = pushEntry(cfg?.draw?.experience, entry)
    await saveConfig({ draw: { experience: next } })
    return { ok: true, size: next.length }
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
  return { ok: cases.every((c) => c.pass), count: cases.length, cases }
}
