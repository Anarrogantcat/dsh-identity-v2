import { draw } from './draw.js'

/** 解析 "#矩阵 101,202-203 ..."：返回去重 seed 列表和提示词。只做纯解析，方便单测。 */
export function parseSeedMatrixArgs(args = '') {
  const raw = String(args ?? '').trim()
  const m = /^(\S+)\s+([\s\S]+)$/.exec(raw)
  if (!m) return { ok: false, error: '用法：#矩阵 101,202,303,404 <描述>（2–6 个种子；支持 1-4 范围）' }
  const seeds = []
  for (const part of m[1].split(/[,，、]+/).map((s) => s.trim()).filter(Boolean)) {
    const range = /^(\d{1,10})-(\d{1,10})$/.exec(part)
    if (range) {
      const a = Number(range[1]); const b = Number(range[2])
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || b < a || b - a > 8) return { ok: false, error: '种子范围不合法（例如 1-4）' }
      for (let n = a; n <= b; n++) seeds.push(n)
    } else if (/^\d{1,10}$/.test(part)) {
      seeds.push(Number(part))
    } else return { ok: false, error: `种子不合法：${part}` }
  }
  const uniq = [...new Set(seeds)]
  if (uniq.length < 2 || uniq.length > 6) return { ok: false, error: '种子矩阵需要 2–6 个不同种子（例如 101,202,303,404）' }
  if (!m[2].trim()) return { ok: false, error: '缺少描述' }
  return { ok: true, seeds: uniq, prompt: m[2].trim() }
}

/**
 * 固定提示词/参数，逐种子调用现有出图主链；返回每张图的真实落盘路径。
 * 不直接调 ComfyUI，不绕过 draw 的队列/落盘/历史。
 */
export async function runSeedMatrix({ seeds = [], prompt = '', cfg = {}, scene = 'web', userKey = 'matrix', groupKey = '', canvas = null, runDraw = draw } = {}) {
  const list = [...new Set(seeds.map(Number).filter((n) => Number.isSafeInteger(n) && n >= 0))].slice(0, 6)
  if (list.length < 2) return { ok: false, error: '需要 2–6 个种子' }
  const body = String(prompt ?? '').trim()
  if (!body) return { ok: false, error: '缺少描述' }
  const media = []
  const results = []
  for (const seed of list) {
    let r
    try {
      r = await runDraw({
        text: `#画 ${body}`, cfg, seed, scene, userKey, groupKey,
        source: 'seed-matrix', ...(canvas ? { canvas } : {}),
      })
    } catch (err) {
      r = { ok: false, error: String(err?.message ?? err) }
    }
    if (r?.ok && r.data?.saved?.path) {
      media.push({ type: 'image', path: String(r.data.saved.path), name: `seed-${seed}.png` })
      results.push({ seed, ok: true, path: r.data.saved.path, ms: r.data.ms ?? null, planId: r.data.plan?.planId ?? null })
    } else {
      results.push({ seed, ok: false, error: r?.error ?? '未知错误' })
    }
  }
  const okCount = results.filter((x) => x.ok).length
  return {
    ok: okCount > 0,
    media,
    results,
    okCount,
    failCount: results.length - okCount,
    error: okCount ? null : (results[0]?.error ?? '全部失败'),
  }
}
