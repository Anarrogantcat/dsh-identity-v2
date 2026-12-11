/**
 * 文生视频（T2V）—— Wan 2.2 T2V-A14B 那套，走 ComfyUI 的 /prompt 接口。
 *
 * 为什么单独一个文件而不是塞进 draw.js：
 *   draw.js 是「一张图」的整条链路（分支选择、LoRA 合并、导演、落盘、消息发送），
 *   视频只共用最底下那层 ComfyUI 客户端（capability/comfy.js），别的一概不同：
 *   时长按秒算、帧数要凑 4n+1、输出是 mp4、跑一次几分钟。
 *
 * 工作流从模板文件来（API 格式 JSON），不写死在代码里：
 *   主人自己下完模型、在 ComfyUI 里搭好、导出一份 API 格式的 workflow，
 *   把路径填进 config.video.workflowPath 就能用；没填就用包里自带的
 *   assets/workflows/wan22_t2v_a14b.json（官方 2.2 T2V A14B 那套节点）。
 *   —— 这样模型文件名/节点版本变了，改的是模板，不是插件。
 *
 * 一条铁律：模版里所有可变量都走 {{占位符}}，提交前必须全填掉；
 * 剩下没填的就报错，绝不把半成品工作流提交给 ComfyUI（会白等一次）。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClient } from './comfy.js'

export const PKG_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..')

/** 自带模板（相对包根目录） */
export const DEFAULT_TEMPLATE = 'assets/workflows/wan22_t2v_a14b.json'

/** 模型名默认值：和 ComfyUI 官方 Wan2.2 模板里的一致，不对就改 config.video.models */
export const DEFAULT_MODELS = Object.freeze({
  unetHigh: 'wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors',
  unetLow: 'wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors',
  clip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
  vae: 'wan_2.1_vae.safetensors',
})

export const DEFAULT_SIZE = Object.freeze({ width: 832, height: 480 })

export const VIDEO_DEFAULTS = Object.freeze({
  enabled: false,
  // 不填就用 draw.serviceUrl（同一个 ComfyUI）
  serviceUrl: '',
  // 显式模板（相对包根或绝对路径）；null = 用 DEFAULT_TEMPLATE
  workflowPath: null,
  models: DEFAULT_MODELS,
  width: DEFAULT_SIZE.width,
  height: DEFAULT_SIZE.height,
  fps: 16,
  seconds: 5,
  steps: 20,
  cfg: 3.5,
  // 视频比图片慢得多：5 秒 480p 在 5060 Ti 上 3-6 分钟，给 15 分钟兜底
  timeoutMs: 900_000,
  // 落盘目录（相对包根或绝对）；null = 跟着图片走：<draw.outDir>/video
  outDir: null,
})

/* ---------------- 纯函数（可单测） ---------------- */

/** 把值塞进 JSON 文本里：字符串必须转义，否则 prompt 里的引号会把 JSON 打断 */
export function jsonValue(v) {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(String(v ?? '')).slice(1, -1)
}

/**
 * 占位符替换。只认 {{name}}；不认识的一律留着（交给调用方判残留）。
 * @param {string} template 模板原文
 * @param {Record<string, string|number|boolean>} vars
 */
export function substituteTemplate(template, vars = {}) {
  let text = String(template ?? '')
  // 被引号整个包住的占位符（"{{steps}}"）：数字/布尔要还原成裸值，否则 ComfyUI 收到字符串会拒。
  // 字符串值不动，留给下一轮替换——这样引号和转义都还在。
  text = text.replace(/"\{\{\s*([a-z0-9_]+)\s*\}\}"/gi, (all, key) => {
    const k = String(key).toLowerCase()
    if (!Object.prototype.hasOwnProperty.call(vars, k)) return all
    const v = vars[k]
    if (typeof v === 'number' || typeof v === 'boolean') return String(v)
    return all
  })
  return text.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (all, key) => {
    const k = String(key).toLowerCase()
    if (!Object.prototype.hasOwnProperty.call(vars, k)) return all
    const v = vars[k]
    if (v === null || v === undefined) return all
    return jsonValue(v)
  })
}

/** 模板里还剩哪些占位符（去重） */
export function leftoverPlaceholders(text) {
  const m = String(text ?? '').match(/\{\{\s*[a-z0-9_]+\s*\}\}/gi) ?? []
  return [...new Set(m.map((s) => s.replace(/[{}\s]/g, '')))]
}

/**
 * 帧数：Wan 要求 4n+1（首帧 + 每 4 帧一组），最少 9。
 * 16fps × 5s = 80 → 补到 81。
 */
export function frameCount(fps, seconds) {
  const raw = Math.max(1, Math.round(Number(fps) * Number(seconds)))
  const n = Math.max(9, Math.round((raw - 1) / 4) * 4 + 1)
  return n
}

/** 两步采样切在哪：高噪/低噪各半 */
export function splitStep(steps) {
  const s = Math.max(2, Math.round(Number(steps) || 20))
  return Math.max(1, Math.round(s / 2))
}

/** 从 ComfyUI 输出文件里挑视频（没有就返回第一项，交给人看后缀） */
export function pickVideoFile(files) {
  const arr = Array.isArray(files) ? files : []
  return arr.find((f) => /\.(mp4|webm|gif|webp|mov)$/i.test(String(f?.filename ?? ''))) ?? arr[0] ?? null
}

/** ComfyUI 报错翻译成人话（模板/模型名不对是最常见的两类） */
export function explainError(err) {
  const s = String(err ?? '')
  if (/unknown node type|Cannot find a node class|missing node/i.test(s)) {
    return `${s} —— 可能是 ComfyUI 版本里没有这个节点；在 ComfyUI 里搭好能用的一套，导出 API 格式 workflow，把 config.video.workflowPath 指过去`
  }
  if (/not in \[|value not in list|No such file or directory|does not exist/i.test(s)) {
    return `${s} —— 多半是模型文件名对不上；改 config.video.models（unetHigh/unetLow/clip/vae）成 models 目录里的真实文件名`
  }
  return s
}

/* ---------------- 工作流 ---------------- */

/**
 * 用模板生成一份可提交的 workflow 对象。
 * @param {{template:string, prompt:string, negative?:string, width?:number, height?:number, fps?:number, seconds?:number, seed?:number, steps?:number, cfg?:number, models?:object, prefix?:string}} o
 */
export function buildT2VWorkflow(o = {}) {
  const fps = Number(o.fps) || VIDEO_DEFAULTS.fps
  const seconds = Number(o.seconds) || VIDEO_DEFAULTS.seconds
  const steps = Math.max(2, Math.round(Number(o.steps) || VIDEO_DEFAULTS.steps))
  const models = { ...DEFAULT_MODELS, ...(o.models ?? {}) }
  const vars = {
    prompt: String(o.prompt ?? ''),
    negative: String(o.negative ?? ''),
    width: Math.round(Number(o.width) || VIDEO_DEFAULTS.width),
    height: Math.round(Number(o.height) || VIDEO_DEFAULTS.height),
    fps,
    seconds, // 只给模板里可能用到的「秒」，帧数由 length 决定
    length: frameCount(fps, seconds),
    seed: Math.round(Number(o.seed ?? Math.floor(Math.random() * 1e12))),
    steps,
    mid: splitStep(steps),
    cfg: Number(o.cfg) || VIDEO_DEFAULTS.cfg,
    unet_high: models.unetHigh,
    unet_low: models.unetLow,
    clip: models.clip,
    vae: models.vae,
    prefix: String(o.prefix ?? 'wan22_t2v'),
  }
  const text = substituteTemplate(o.template, vars)
  const left = leftoverPlaceholders(text)
  if (left.length) throw new Error(`模板里还有没填的占位符：${left.join(', ')}`)
  let wf
  try {
    wf = JSON.parse(text)
  } catch (err) {
    throw new Error(`模板不是合法 JSON（${String(err?.message ?? err).slice(0, 120)}）—— 导出 ComfyUI 的 API 格式，不是前端保存的普通格式`)
  }
  if (!wf || typeof wf !== 'object' || Array.isArray(wf)) throw new Error('模板解析出来不是对象')
  return wf
}

/* ---------------- 主流程 ---------------- */

function expandHome(p) {
  const s = String(p ?? '').trim()
  if (s === '~') return os.homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2))
  return s
}

// 视频默认落盘目录：跟着生图的出图根走（主人 D:\AI\大肥鱼 → D:\AI\大肥鱼\video）。
// 只认 config.draw.outDir 这个键，不自己另造一套根目录；没配就和 draw 一样退到 ~/Pictures/大肥鱼/video。
function defaultOutDir(cfg) {
  const raw = String(cfg?.draw?.outDir ?? '').trim()
  const base = raw ? expandHome(raw) : path.join(os.homedir(), 'Pictures', '大肥鱼')
  return path.join(base, 'video')
}

function resolveMaybe(p) {
  const s = String(p ?? '')
  return path.isAbsolute(s) ? s : path.resolve(PKG_ROOT, s)
}

/**
 * 生成一段视频并存盘。
 * @param {{prompt:string, negative?:string, seconds?:number, width?:number, height?:number, seed?:number, steps?:number, fps?:number, timeoutMs?:number, onProgress?:Function}} req
 * @param {{cfg?:object, now?:()=>number}} ctx
 */
export async function makeT2V(req = {}, ctx = {}) {
  const cfg = { ...VIDEO_DEFAULTS, ...(ctx.videoCfg ?? ctx.cfg?.video ?? {}) }
  const prompt = String(req?.prompt ?? '').trim()
  if (!prompt) return { ok: false, code: 'not_allowed', error: '没给要生成什么画面' }
  if (cfg.enabled === false) {
    return { ok: false, code: 'not_configured', error: '文生视频没开：把 config.video.enabled 设成 true 再用（Wan2.2 模型要先在 ComfyUI 里下好）' }
  }

  const baseUrl = String(cfg.serviceUrl || ctx.cfg?.draw?.serviceUrl || '').replace(/\/+$/, '')
  if (!baseUrl) return { ok: false, code: 'not_configured', error: '没配 ComfyUI 地址（config.video.serviceUrl 或 config.draw.serviceUrl）' }

  // 1 模板
  const tplPath = resolveMaybe(cfg.workflowPath || DEFAULT_TEMPLATE)
  let template
  try {
    template = await readFile(tplPath, 'utf8')
  } catch (err) {
    return { ok: false, code: 'error', error: `读不到视频模板 ${tplPath}：${String(err?.message ?? err).slice(0, 120)}` }
  }

  // 2 组装
  let workflow
  try {
    workflow = buildT2VWorkflow({
      template,
      prompt,
      negative: req?.negative ?? '',
      width: req?.width ?? cfg.width,
      height: req?.height ?? cfg.height,
      fps: req?.fps ?? cfg.fps,
      seconds: req?.seconds ?? cfg.seconds,
      seed: req?.seed,
      steps: req?.steps ?? cfg.steps,
      cfg: cfg.cfg,
      models: cfg.models,
      prefix: cfg.prefix ?? 'wan22_t2v',
    })
  } catch (err) {
    return { ok: false, code: 'error', error: String(err?.message ?? err) }
  }

  // 3 跑
  const client = createClient({ baseUrl })
  const timeoutMs = Number(req?.timeoutMs) || Number(cfg.timeoutMs) || VIDEO_DEFAULTS.timeoutMs
  const started = Date.now()
  const r = await client.run({ workflow, timeoutMs, onProgress: req?.onProgress })
  if (!r?.ok) {
    return { ok: false, code: r?.code || 'error', error: explainError(r?.error ?? '生成失败'), promptId: r?.promptId }
  }

  // 4 落盘
  const file = pickVideoFile(r.data?.files)
  if (!file) return { ok: false, code: 'empty', error: '任务跑完但没有视频文件（模板最后一段要接视频保存节点）', promptId: r.data?.promptId }
  const got = await client.fetchFile(file)
  if (!got?.ok) return { ok: false, code: 'error', error: `取视频失败：${got?.error ?? '未知'}`, promptId: r.data?.promptId }

  const outDir = cfg.outDir ? resolveMaybe(cfg.outDir) : defaultOutDir(ctx.cfg)
  await mkdir(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')
  const ext = (path.extname(file.filename) || '.mp4').toLowerCase()
  const dest = path.join(outDir, `${stamp}-t2v${ext}`)
  await writeFile(dest, got.data.bytes)
  let size = 0
  try {
    size = (await stat(dest)).size
  } catch { /* 落盘后取不到大小不算失败 */ }

  return {
    ok: true,
    data: {
      path: dest,
      bytes: size,
      promptId: r.data?.promptId,
      ms: Date.now() - started,
      seconds: Number(req?.seconds ?? cfg.seconds),
      fps: Number(req?.fps ?? cfg.fps),
      width: Math.round(Number(req?.width ?? cfg.width)),
      height: Math.round(Number(req?.height ?? cfg.height)),
    },
  }
}

/* ---------------- 单测（不连真 ComfyUI） ---------------- */

export function selfTest() {
  const cases = []
  const push = (name, pass, got = '') => cases.push({ name, pass: !!pass, got: String(got).slice(0, 80) })

  push('占位符：字符串转义引号', substituteTemplate('{"t":"{{prompt}}"}', { prompt: 'a"b\nc' }) === '{"t":"a\\"b\\nc"}')
  push('占位符：数字不加引号', substituteTemplate('{"n":{{steps}}}', { steps: 20 }) === '{"n":20}')
  push('占位符：被引号包住的数字也还原成裸值', substituteTemplate('{"n":"{{steps}}"}', { steps: 20 }) === '{"n":20}')
  push('占位符：被引号包住的字符串保留引号转义', substituteTemplate('{"t":"{{prompt}}"}', { prompt: 'a"b' }) === '{"t":"a\\"b"}')
  push('占位符：不认识的原样留着', substituteTemplate('{"x":"{{nope}}"}', {}) === '{"x":"{{nope}}"}')
  push('残留占位符能报出来', leftoverPlaceholders('{{a}} {{a}} {{b}}').join(',') === 'a,b')

  push('帧数凑 4n+1：16fps×5s=81', frameCount(16, 5) === 81, frameCount(16, 5))
  push('帧数最少 9', frameCount(16, 0.1) === 9, frameCount(16, 0.1))
  push('两步切分：20 步 → 10', splitStep(20) === 10, splitStep(20))

  const files = [{ filename: 'a.png' }, { filename: 'b.mp4' }]
  push('挑视频优先', pickVideoFile(files)?.filename === 'b.mp4')
  push('没有视频就退第一项', pickVideoFile([{ filename: 'a.png' }])?.filename === 'a.png')

  push('报错翻译：节点缺失给导模板建议', /workflowPath/.test(explainError('unknown node type')))
  push('报错翻译：模型名不对给 models 建议', /config\.video\.models/.test(explainError('value not in list')))

  // 真模板能不能装出完整工作流
  const tpl = JSON.stringify({
    1: { class_type: 'UNETLoader', inputs: { unet_name: '{{unet_high}}' } },
    10: { class_type: 'EmptyHunyuanLatentVideo', inputs: { width: '{{width}}', height: '{{height}}', length: '{{length}}' } },
    13: { class_type: 'VHS_VideoCombine', inputs: { format: 'video/h264-mp4', frame_rate: '{{fps}}' } },
  })
  let wf = null
  let err = ''
  try {
    wf = buildT2VWorkflow({ template: tpl, prompt: 'p', fps: 16, seconds: 5, width: 832, height: 480 })
  } catch (e) { err = String(e?.message ?? e) }
  push('能装出可提交的工作流', wf?.[10]?.inputs?.width === 832 && wf?.[13]?.inputs?.frame_rate === 16, err)
  push('残留占位符会被拒', (() => { try { buildT2VWorkflow({ template: '{"x":"{{nope}}"}', prompt: 'p' }); return false } catch { return true } })())
  push('坏 JSON 会被拒并提示 API 格式', (() => { try { buildT2VWorkflow({ template: '{oops', prompt: 'p' }); return false } catch (e) { return /API 格式/.test(String(e?.message ?? e)) } })())

  return { count: cases.length, ok: cases.every((c) => c.pass), cases }
}
