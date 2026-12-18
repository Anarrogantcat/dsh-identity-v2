/**
 * 批量出图的统一最小底座。
 *
 * 只做一件事：把多条「现有 draw 主链接口」的输入按顺序交给 draw，汇总每张的真实落盘路径和失败原因。
 * 不直接调 ComfyUI、不自己写文件、不绕过队列/历史/显存保护——这些仍由 draw 主链统一负责。
 *
 * 新能力（种子矩阵、角色差分以及后续模板/批量任务）只通过这个函数扩展，
 * 避免每个命令各写一份 for 循环后漏掉落盘或失败处理。
 */
import { draw } from './draw.js'

/**
 * @param {{
 *   jobs?: Array<{text?:string, seed?:number, source?:string, canvas?:object, fileName?:string, meta?:object}|any>,
 *   cfg?: object,
 *   scene?: string,
 *   userKey?: string,
 *   groupKey?: string,
 *   runDraw?: Function,
 *   timeoutMs?: number,
 * }} opts
 */
export async function runDrawSeries({ jobs = [], cfg = {}, scene = 'web', userKey = 'draw-series', groupKey = '', runDraw = draw } = {}) {
  if (typeof runDraw !== 'function') {
    return { ok: false, media: [], results: [], okCount: 0, failCount: 0, error: 'runDraw 不可用' }
  }
  const list = Array.isArray(jobs) ? jobs : []
  const media = []
  const results = []
  for (let i = 0; i < list.length; i++) {
    const job = list[i] && typeof list[i] === 'object' ? list[i] : {}
    const { meta = {}, fileName, ...drawInput } = job
    let r
    try {
      r = await runDraw({
        cfg,
        scene,
        userKey,
        groupKey,
        ...drawInput,
      })
    } catch (err) {
      r = { ok: false, error: String(err?.message ?? err) }
    }
    const savedPath = r?.ok && r?.data?.saved?.path ? String(r.data.saved.path) : ''
    if (savedPath) {
      media.push({ type: 'image', path: savedPath, name: fileName || `draw-${i + 1}.png` })
      results.push({
        ...meta,
        index: i + 1,
        ok: true,
        path: savedPath,
        ms: r.data?.ms ?? null,
        ...(r.data?.plan?.planId ? { planId: r.data.plan.planId } : {}),
      })
    } else {
      results.push({
        ...meta,
        index: i + 1,
        ok: false,
        error: r?.error ?? '未知错误',
      })
    }
  }
  const okCount = results.filter((x) => x.ok).length
  return {
    ok: okCount > 0,
    media,
    results,
    okCount,
    failCount: results.length - okCount,
    error: okCount ? null : (results[0]?.error ?? '没有可执行任务'),
  }
}
