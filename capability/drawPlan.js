/**
 * v2 绘图规划器（纯函数，无 I/O、无 LLM、无随机）。
 *
 * 用途：
 * - CanvasPlan：把描述里的尺寸/比例/画幅词变成最终画布（默认 3:4、长边 2048）。
 * - EnginePlan：决定本次引擎（krea2 / moss / qwen；zimage 只保留旧实验出口）。
 * - ResolutionPlan：记录最终 2K 是 MOSS 单采直出，还是 Krea2 two-stage / MOSS 二采。
 * - DrawPlan：把本次引擎、分支、画布、LoRA 账本、版本与原因收成一份可审计的 plan。
 *
 * 这层不读配置、不读文件、不发请求；draw.js 收集完上下文后调用 buildDrawPlan()。
 */
import { createHash } from 'node:crypto'
import { mossHint } from './moss.js'

export const DRAW_PLAN_VERSION = 'v2'

export const CANVAS = Object.freeze({
  portrait: { width: 1536, height: 2048, why: '竖图 2K' },
  closeup: { width: 1536, height: 2048, why: '特写 2K' },
  landscape: { width: 2048, height: 1152, why: '横图 2K' },
  square: { width: 1536, height: 1536, why: '方图 2K' },
  default: { width: 1536, height: 2048, why: '默认竖图 2K' },
})

function r32(n) { return Math.max(256, Math.min(2560, Math.round(Number(n) / 32) * 32)) }
function r8(n) { return Math.max(256, Math.min(2560, Math.round(Number(n) / 8) * 8)) }
function sized(ratio, longEdge, why, step = 32) {
  const r = step === 8 ? r8 : r32
  const [a, b] = ratio
  const L = Math.max(512, Math.min(2560, Number(longEdge) || 2048))
  return { width: r(a >= b ? L : (L * a) / b), height: r(b >= a ? L : (L * b) / a), why: why + ` · 长边 ${L}` }
}

const LANDSCAPE_WORDS = ['风景', '全景', '场景', '宽屏', '壁纸', '桌面', '显示器', '横版', '横幅', '横屏', '横图', '海报', 'landscape', 'wallpaper', 'desktop', 'banner', 'cityscape', 'background', 'wide']
const VERTICAL_WORDS = ['竖屏', '竖版', '竖图', '手机壁纸', '手机屏幕', '书封', '封面竖']
const SQUARE_WORDS = ['头像', '方图', '正方形', 'avatar', 'icon']
const PORTRAIT_WORDS = ['立绘', '全身', '半身', '人像', 'portrait', '全身像']
const RATIO_WORDS = [
  { re: /(21\s*[:：]\s*9|超宽|带鱼屏|宽银幕|电影画幅)/, ratio: [21, 9], why: '超宽屏' },
  { re: /(16\s*[:：]\s*9|16比9|一六比九)/, ratio: [16, 9], why: '16:9 横屏' },
  { re: /(9\s*[:：]\s*16|9比16)/, ratio: [9, 16], why: '9:16 竖屏' },
  { re: /(4\s*[:：]\s*3|4比3)/, ratio: [4, 3], why: '4:3' },
  { re: /(3\s*[:：]\s*2|3比2)/, ratio: [3, 2], why: '3:2' },
  { re: /(3\s*[:：]\s*4|3比4)/, ratio: [3, 4], why: '3:4' },
  { re: /(2\s*[:：]\s*3|2比3)/, ratio: [2, 3], why: '2:3' },
  { re: /(1\s*[:：]\s*1|1比1|正方形)/, ratio: [1, 1], why: '1:1 方图' },
]

/**
 * CanvasPlan。与 draw.js 旧 pickCanvas 的输出保持一致（迁移期双跑对照）。
 * @param {string} text
 * @param {{width?:number,height?:number,longEdge?:number}} override
 */
export function canvasPlan(text, override = {}) {
  if (Number(override.width) && Number(override.height)) {
    return { width: Number(override.width), height: Number(override.height), why: '显式指定', source: 'explicit' }
  }
  const t = String(text ?? '').toLowerCase()
  const wants2k = /(2k|2Ｋ|2千|2048|高清|高分辨率|大图|大尺寸)/i.test(t)
  const wants1k = /(1k|1Ｋ|1024|小图|草稿|低分辨率|省点时间)/i.test(t)
  const longEdge = Number(override.longEdge) || (wants2k ? 2048 : wants1k ? 1024 : 2048)
  const le = Math.max(512, Math.min(2560, longEdge))

  const px = t.match(/(\d{3,4})\s*[x×*]\s*(\d{3,4})/)
  if (px) {
    const w = Number(px[1]); const h = Number(px[2])
    if (w >= 256 && h >= 256) return { ...sized([w, h], Math.min(2560, Math.max(w, h)), '显式像素', 8), source: 'explicit' }
  }
  const ratio = RATIO_WORDS.find((r) => r.re.test(t))
  if (ratio) return { ...sized(ratio.ratio, le, ratio.why), source: 'ratio' }

  if (VERTICAL_WORDS.some((w) => t.includes(w))) return { ...sized([9, 16], le, '竖屏'), source: 'keyword' }
  if (LANDSCAPE_WORDS.some((w) => t.includes(w))) return { ...sized([16, 9], le, '横图'), source: 'keyword' }

  if (/(特写|大头|面部|closeup|close-up|headshot)/i.test(t)) return { ...sized([3, 4], le, '特写'), source: 'keyword' }
  if (SQUARE_WORDS.some((w) => t.includes(w))) return { ...sized([1, 1], le, '方图'), source: 'keyword' }
  if (PORTRAIT_WORDS.some((w) => t.includes(w))) return { ...sized([3, 4], le, '人像竖图'), source: 'keyword' }
  return { ...sized([3, 4], le, '默认竖图'), source: 'default' }
}

const CONCRETE = new Set(['depth', 'pose', 'reference', 'img2img', 'edit', 'anime', 'animeFast', 'duo', 'duoFine', 'scene', 'fine', 'zimage', 'moss'])

/**
 * EnginePlan。优先级与 draw.js 一致：
 * 输入硬约束 > 已解析的 qwen/zimage 分支 > 配置 engine > MOSS 文本意图 > 默认 Krea2。
 * @param {{text?:string,draw?:object,input?:object,branch?:string}} o
 */
export function enginePlan({ text = '', draw = {}, input = {}, branch = '' } = {}) {
  const b = String(branch || '').trim()
  if (b === 'qwen' || b === 'edit') return 'qwen'
  if (b === 'zimage') return 'zimage'
  const want = String(input.engine ?? '').trim().toLowerCase()
  if (want === 'moss') return 'moss'
  if (want === 'krea2' || want === 'k2') return 'krea2'
  if (want === 'qwen') return b && CONCRETE.has(b) ? 'krea2' : 'qwen'
  const cfgEngine = String(draw.engine ?? '').trim().toLowerCase()
  if (cfgEngine === 'moss') return 'moss'
  if (cfgEngine === 'qwen') return b && CONCRETE.has(b) ? 'krea2' : 'qwen'
  if (mossHint(String(text ?? ''))) return 'moss'
  return 'krea2'
}

/** 记录这次最终 2K 的制作方式（不猜模型内部尺寸；只描述已选路线）。 */
export function resolutionPlan({ engine = 'krea2', branch = '', draw = {}, canvas = {}, moss = {} } = {}) {
  const w = Number(canvas.width) || 0
  const h = Number(canvas.height) || 0
  const d = draw?.moss ?? {}
  let mode = 'direct'
  let why = '单采直出'
  if (engine === 'moss') {
    if (moss?.fast) { mode = 'fast'; why = '显式快档；4/8 步加速，不默认' }
    else if (moss?.twoPass) { mode = 'two-pass'; why = 'MOSS 二采：一采约目标/1.5 → latent×1.5 → 二段' }
    else { mode = 'moss-direct'; why = 'MOSS 默认单采直出目标画布（含 Spectrum 时为缓存加速，steps 不降）' }
  } else if (engine === 'krea2' && draw?.twoStage === true) {
    const skip = ['reference', 'img2img', 'double', 'duo', 'duoFine', 'depth', 'scene', 'zimage', 'qwen', 'edit'].includes(String(branch || ''))
    if (!skip) { mode = 'two-stage'; why = 'Krea2 two-stage：半画布 → Steppe 2× → 低幅重绘，最终目标画布' }
  }
  return { width: w, height: h, mode, why }
}

function planIdOf(o) {
  try {
    return 'dp-' + createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 12)
  } catch {
    return 'dp-' + Date.now().toString(36)
  }
}

/**
 * 组装最终 DrawPlan。纯函数：画图上下文都由调用方传入。
 */
export function buildDrawPlan({
  text = '', draw = {}, input = {}, branch = '', engine = '', canvas = {}, loras = [], moss = null, loraDrop = [],
} = {}) {
  const eng = engine || enginePlan({ text, draw, input, branch })
  const b = branch || (eng === 'moss' ? 'moss' : eng === 'qwen' ? 'qwen' : '')
  const cp = Number(canvas.width) ? canvas : canvasPlan(text, { longEdge: Number(draw.canvasLongEdge) || 2048, ...(input.canvas ?? {}) })
  const keep = Array.isArray(loras) ? loras.filter((x) => x && x.name).map((x) => ({ name: String(x.name), strength: Number(x.strength ?? 1) })) : []
  const base = {
    v: DRAW_PLAN_VERSION,
    workflowVersion: String(draw.workflowVersion || 'v2'),
    engine: eng,
    branch: b || null,
    canvas: { width: cp.width, height: cp.height, why: cp.why || '' },
    resolution: resolutionPlan({ engine: eng, branch: b, draw, canvas: cp, moss: moss || {} }),
    loras: { keep, count: keep.length, drop: Array.isArray(loraDrop) ? loraDrop.slice(0, 20) : [], totalStrength: 0 },
    moss: moss && typeof moss === 'object' ? moss : null,
    reasons: [
      input.engine ? `input.engine=${input.engine}` : null,
      draw.engine ? `draw.engine=${draw.engine}` : null,
      cp.why ? `canvas:${cp.why}` : null,
    ].filter(Boolean),
  }
  return { ...base, planId: planIdOf(base) }
}

export default { DRAW_PLAN_VERSION, CANVAS, canvasPlan, enginePlan, resolutionPlan, buildDrawPlan }
