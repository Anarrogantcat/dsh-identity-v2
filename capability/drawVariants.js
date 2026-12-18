import { draw } from './draw.js'
import { runDrawSeries } from './drawSeries.js'

const VARIANTS = Object.freeze({
  表情: ['开心地笑着', '生气地皱眉', '难过得低下头', '惊讶地睁大眼睛'],
  动作: ['安静地站着', '坐在窗边看书', '侧身回头', '双手轻轻捧着杯子'],
  服装: ['穿着白色连衣裙', '穿着黑色皮夹克', '穿着米色针织衫', '穿着深蓝色制服'],
})

export function parseVariantArgs(args = '') {
  const raw = String(args ?? '').trim()
  const m = /^(表情|动作|服装)\s+([\s\S]+)$/.exec(raw)
  if (!m) return { ok: false, error: '用法：#差分 表情|动作|服装 <带角色锁定的描述>（例如 #差分 表情 画你：坐在窗边）' }
  const prompt = m[2].trim()
  if (!prompt) return { ok: false, error: '缺少描述' }
  if (!/(画你|画我|角色|定妆)/.test(prompt)) return { ok: false, error: '差分需要固定角色：描述里写「画你」或已建档的角色名，避免四张变成四个人。' }
  return { ok: true, type: m[1], prompt, variants: VARIANTS[m[1]] }
}

export async function runVariantSheet({ type = '表情', prompt = '', cfg = {}, scene = 'web', userKey = 'variants', groupKey = '', seed = 424242, canvas = null, runDraw = draw } = {}) {
  const variants = VARIANTS[type]
  if (!variants) return { ok: false, error: '未知差分类型' }
  if (!String(prompt ?? '').trim()) return { ok: false, error: '缺少描述' }
  const jobs = variants.map((variant, i) => ({
    text: `#画 ${prompt}，${variant}`, seed,
    source: 'variant-sheet', ...(canvas ? { canvas } : {}),
    fileName: `${type}-${i + 1}.png`, meta: { variant, seed },
  }))
  const r = await runDrawSeries({ jobs, cfg, scene, userKey, groupKey, runDraw })
  return { ...r, type }
}
