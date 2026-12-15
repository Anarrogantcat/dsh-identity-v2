/**
 * 视频（图生视频 / 文生视频）—— Wan 2.2 I2V-A14B（GGUF Q8 闪电版）那套，走 ComfyUI 的 /prompt 接口。
 *
 * 为什么单独一个文件而不是塞进 draw.js：
 *   draw.js 是「一张图」的整条链路（分支选择、LoRA 合并、导演、落盘、消息发送），
 *   视频只共用最底下那层 ComfyUI 客户端（capability/comfy.js），别的一概不同：
 *   时长按秒算、帧数要凑 4n+1、输出是 mp4、跑一次几分钟。
 *
 * 两条路，同一个模板：
 *   图生视频：主人给一张图 → 先 /upload/image 传进 ComfyUI 的 input → LoadImage → WanImageToVideo(start_image)。
 *   文生视频：没有图 → 把模板里的 LoadImage / start_image 两处摘掉，同一套 I2V 权重走空 latent。
 *   （实测 0.48.1 + 这套 GGUF：摘掉首帧也能出片，4 步闪电版 49 帧 480×832 约 3 分钟。）
 *
 * 工作流从模板文件来（API 格式 JSON），不写死在代码里：
 *   主人自己下完模型、在 ComfyUI 里搭好、导出一份 API 格式的 workflow，
 *   把路径填进 config.video.workflowPath 就能用；没填就用包里自带的
 *   assets/workflows/wan22_i2v_a14b_gguf.json（UnetLoaderGGUF + WanImageToVideo 那套）。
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

/** 自带模板（相对包根目录）：I2V-A14B 的 GGUF 版本，图生/文生共用 */
export const DEFAULT_TEMPLATE = 'assets/workflows/wan22_i2v_a14b_gguf.json'

/** 另外一套模板：官方 T2V-A14B 权重（主人以后下了 t2v 权重才用得上）。模板里没有 LoRA 节点 —— 本模块负责按描述「插」进去 */
export const T2V_TEMPLATE = 'assets/workflows/wan22_t2v_a14b.json'

/** 视频动作 LoRA 登记表（下载脚本 scripts/wan-lora-fetch.mjs 写；文件丢了就当没有） */
export const LORA_REGISTRY = 'assets/comfyui/video-loras.json'

/** 模型名默认值：主人机器上真实存在的 GGUF（ComfyUI-GGUF 的 UnetLoaderGGUF） */
export const DEFAULT_MODELS = Object.freeze({
  unetHigh: 'Wan2_2-I2V-A14B-NSFW_fast_move-HIGH_Q8(lightning_edition)V2.gguf',
  unetLow: 'Wan2_2-I2V-A14B-NSFW_fast_move-LOW_Q8lightning_edition)V2.gguf',
  clip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
  vae: 'wan_2.1_vae.safetensors',
})

export const DEFAULT_SIZE = Object.freeze({ width: 832, height: 480 })

/** 画质档：只调「分辨率 + 步数」——模型/采样/模板都不变，16G 卡上 std 最稳 */
export const QUALITY_TIERS = Object.freeze({
  std: Object.freeze({ label: '标清', width: 832, height: 480, steps: 4, note: '默认，16G 最稳' }),
  hd: Object.freeze({ label: '高清', width: 1024, height: 576, steps: 6, note: '1024×576，慢约 1.5–2 倍' }),
  uhd: Object.freeze({ label: '超清', width: 1280, height: 720, steps: 8, note: '720p，16G 大概率爆显存（24G 以上再用）' }),
})

/** 从一句人话里挑画质档；没提就返回空串（交给配置默认） */
export function pickQualityFromText(text) {
  const s = String(text ?? '')
  if (/(超清|2\s*k|720\s*p|1080\s*p|画质拉满|最清晰|最高画质)/i.test(s)) return 'uhd'
  if (/(高清|清晰一点|清楚点|hd|画质好点|画质高|清楚些)/i.test(s)) return 'hd'
  if (/(标清|低清|省显存|别太慢|快一点就行|画质一般)/i.test(s)) return 'std'
  return ''
}

/** 档位 + 朝向 → 实际宽高与步数 */
/** 从描述里认「1280x720 / 分辨率 1024×576 / 720p」：显式宽高优先于画质档 */
export function pickResolutionFromText(text) {
  const s = String(text ?? '')
  const m = s.match(/(\d{3,4})\s*[x×*]\s*(\d{3,4})/i)
  if (m) {
    const width = Math.min(2048, Math.max(256, Math.round(Number(m[1]) / 16) * 16))
    const height = Math.min(2048, Math.max(256, Math.round(Number(m[2]) / 16) * 16))
    return { width, height, note: '' }
  }
  if (/(1080\s*p|全高清|1920)/i.test(s)) return { width: 1280, height: 720, note: '1080p 在 16G 卡上跑不动，已降到 1280×720（超清档）' }
  if (/(720\s*p|hd720)/i.test(s)) return { width: 1280, height: 720, note: '720p 在 16G 卡上大概率爆显存（24G 以上更稳）' }
  return null
}

export function qualityShape(key, text) {
  const q = QUALITY_TIERS[String(key ?? '')] ? String(key) : 'std'
  const tier = QUALITY_TIERS[q]
  const s = String(text ?? '')
  let width = tier.width
  let height = tier.height
  if (/(竖屏|竖版|竖着|手机壁纸|手机屏|9\s*[:：]\s*16|9x16)/i.test(s)) [width, height] = [height, width]
  else if (/(方图|正方形|1\s*[:：]\s*1|1x1)/i.test(s)) { const side = Math.max(640, height); width = side; height = side }
  return { key: q, label: tier.label, width, height, steps: tier.steps, note: tier.note }
}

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
  // 闪电版（lightning）权重：4 步、cfg 1.0 就够；换普通权重就把 steps/cfg 调回 20/3.5
  steps: 4,
  cfg: 1.0,
  // Wan 官方模板的高/低噪 shift
  shift: 8.0,
  sampler: 'euler',
  scheduler: 'simple',
  // 视频比图片慢得多：49 帧 480×832 实测约 3 分钟，5 秒 81 帧要给到 15 分钟兜底
  timeoutMs: 900_000,
  // 落盘目录（相对包根或绝对）；null = 跟着图片走：<draw.outDir>/video
  outDir: null,
  // 视频动作 LoRA：按描述命中才挂（登记表 assets/comfyui/video-loras.json）
  loraEnabled: true,
  loraMax: 2,
  loraTrigger: true,
  // 显式钉死要挂的 LoRA（[{file, strength, noise}]）：填了就忽略「按词挑」
  loras: [],
  // 声音（MMAudio 44k）：视频跑完再把无声 mp4 过一遍，多花 30–90 秒
  audio: Object.freeze({
    enabled: false,
    // 三个模型都是主人机器上已备好的；文件名变了改这里
    model: 'mmaudio_large_44k_nsfw_gold_8.5k_final_fp16.safetensors',
    vae: 'mmaudio_vae_44k_fp16.safetensors',
    synchformer: 'mmaudio_synchformer_fp16.safetensors',
    clip: 'apple_DFN5B-CLIP-ViT-H-14-384_fp16.safetensors',
    // MMAudio 的文本编码器是英文训练的：描述用英文短句，别塞中文
    prompt: 'natural ambient sound, soft breathing, cloth rustle, quiet room tone, no music',
    negative: 'music, speech, singing',
    steps: 25,
    cfg: 4.5,
    timeoutMs: 600_000,
  }),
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
 * 从描述里猜尺寸：视频默认横屏，说「竖屏/手机/9:16」才转竖。
 * 只认明确的词，不猜「人物」这种——竖屏横屏由主人自己说。
 */
export function pickSizeFromText(text, fallback = DEFAULT_SIZE) {
  const s = String(text ?? '')
  if (/(竖屏|竖版|竖着|手机壁纸|手机屏|9\s*[:：]\s*16|9x16)/i.test(s)) return { width: 480, height: 832 }
  if (/(方图|正方形|1\s*[:：]\s*1|1x1)/i.test(s)) return { width: 640, height: 640 }
  if (/(横屏|横版|宽屏|16\s*[:：]\s*9|16x9|电脑壁纸|桌面)/i.test(s)) return { width: 832, height: 480 }
  return { width: Number(fallback?.width) || DEFAULT_SIZE.width, height: Number(fallback?.height) || DEFAULT_SIZE.height }
}

/**
 * 用模板生成一份可提交的 workflow 对象。
 *
 * image 给了 → 模板里的 LoadImage 保留（文件名在这里直接写进节点）；
 * image 没给 → 把 LoadImage 节点和 WanImageToVideo.start_image 两处摘掉，走空 latent 文生视频。
 *
 * @param {{template:string, prompt:string, negative?:string, image?:string|null, width?:number, height?:number, fps?:number, seconds?:number, seed?:number, steps?:number, cfg?:number, shift?:number, sampler?:string, scheduler?:string, models?:object, prefix?:string}} o
 */
export function buildVideoWorkflow(o = {}) {
  const fps = Number(o.fps) || VIDEO_DEFAULTS.fps
  const seconds = Number(o.seconds) || VIDEO_DEFAULTS.seconds
  const steps = Math.max(2, Math.round(Number(o.steps) || VIDEO_DEFAULTS.steps))
  const models = { ...DEFAULT_MODELS, ...(o.models ?? {}) }
  const image = String(o.image ?? '').trim()
  const vars = {
    prompt: String(o.prompt ?? ''),
    negative: String(o.negative ?? ''),
    // 没图时这两个占位符也照样填（填了再摘节点），不留残留
    image: image || 'unused.png',
    width: Math.max(16, Math.round(Number(o.width) || VIDEO_DEFAULTS.width)),
    height: Math.max(16, Math.round(Number(o.height) || VIDEO_DEFAULTS.height)),
    fps,
    seconds, // 只给模板里可能用到的「秒」，帧数由 length 决定
    length: frameCount(fps, seconds),
    seed: Math.round(Number(o.seed ?? Math.floor(Math.random() * 1e12))),
    steps,
    mid: splitStep(steps),
    cfg: Number(o.cfg) || VIDEO_DEFAULTS.cfg,
    shift: Number(o.shift) || VIDEO_DEFAULTS.shift,
    sampler: String(o.sampler ?? VIDEO_DEFAULTS.sampler),
    scheduler: String(o.scheduler ?? VIDEO_DEFAULTS.scheduler),
    unet_high: models.unetHigh,
    unet_low: models.unetLow,
    clip: models.clip,
    vae: models.vae,
    prefix: String(o.prefix ?? 'wan22_i2v'),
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

  // 摘 / 接首帧：靠节点形状找人（不写死节点号，模板换了号也能用）
  const loadId = Object.keys(wf).find((id) => wf[id]?.class_type === 'LoadImage')
  const i2vId = Object.keys(wf).find((id) => /Wan(Image|22Image)ToVideo/.test(String(wf[id]?.class_type ?? '')))
  if (!image) {
    if (i2vId) delete wf[i2vId].inputs?.start_image
    if (loadId) delete wf[loadId]
  } else if (loadId) {
    wf[loadId].inputs = { ...(wf[loadId].inputs ?? {}), image }
  }
  applyLoras(wf, o.loras)
  return wf
}

/** 兼容老调用：等同 buildVideoWorkflow 不带图 */
export function buildT2VWorkflow(o = {}) {
  return buildVideoWorkflow({ ...o, image: null })
}

/**
 * 按描述挑要挂的视频动作 LoRA：命中关键词才挂（不命中就不挂，宁缺毋滥），最多 max 个。
 * trigger 是 civitai 上的 trainedWords，默认追加到提示词末尾（它们是英文/触发词，模型吃这个）。
 */
export function pickVideoLoras(text = '', opts = {}) {
  const reg = Array.isArray(opts.registry) ? opts.registry : []
  const norm = String(text).replace(/\s+/g, '')
  const hit = []
  for (const l of reg) {
    if (!l?.file) continue
    const kws = (l.keywords ?? []).filter(Boolean)
    if (!kws.length) continue
    if (kws.some((k) => norm.includes(String(k).replace(/\s+/g, '')))) hit.push(l)
  }
  const max = Math.max(0, Number(opts.max ?? 2))
  const picked = hit.slice(0, max)
  const loras = picked.map((l) => ({ file: l.file, strength: Number(l.strength ?? 0.85), noise: 'low' === String(l.noise) ? 'low' : 'high' }))
  const triggers = opts.appendTrigger === false ? [] : [...new Set(picked.flatMap((l) => (l.trigger ?? []).filter(Boolean)))]
  return { loras, triggers, matched: picked.map((l) => l.name ?? l.file) }
}

/**
 * 把 LoRA 节点插到 UNET 与采样器之间。按节点形状找 UNET（Node 1/2 换了号也能用），
 * high/low 双噪模型各挂各的：noise=low 的挂低噪那条链，其余挂高噪那条。
 */
export function applyLoras(wf, loras = []) {
  const list = (loras ?? []).filter((x) => x && x.file)
  if (!list.length || !wf || typeof wf !== 'object') return wf
  const unetIds = Object.keys(wf).filter((id) => /^(UnetLoaderGGUF|UNETLoader)$/.test(String(wf[id]?.class_type ?? '')))
  if (!unetIds.length) return wf
  const isHigh = (id) => /(HIGH|high)/.test(String(wf[id]?.inputs?.unet_name ?? ''))
  const highId = unetIds.find((id) => isHigh(id)) ?? unetIds[0]
  const lowId = unetIds.find((id) => id !== highId) ?? highId
  const pickTarget = (noise) => (noise === 'low' ? lowId : highId)
  let seq = Math.max(0, ...Object.keys(wf).map((id) => Number(id) || 0)) + 1
  const tail = new Map() // unetId -> 当前链尾节点 id
  for (const l of list) {
    const target = pickTarget(l.noise)
    const from = tail.get(target) ?? target
    const id = String(seq++)
    wf[id] = { class_type: 'LoraLoaderModelOnly', inputs: { lora_name: l.file, strength_model: Number(l.strength ?? 0.85), model: [from, 0] } }
    tail.set(target, id)
  }
  // 引用了被接长那条链的 model 输入，统一改指到链尾
  for (const id of Object.keys(wf)) {
    const inputs = wf[id]?.inputs
    if (!inputs || typeof inputs !== 'object') continue
    for (const [k, v] of Object.entries(inputs)) {
      if (!Array.isArray(v) || v.length < 2) continue
      const src = String(v[0])
      if (tail.has(src)) inputs[k] = [tail.get(src), v[1]]
    }
  }
  return wf
}


/**
 * 配音工作流：读一段无声 mp4 → MMAudio 按画面生成音轨 → CreateVideo 合并 → SaveVideo。
 * 节点号写死在这里（这几个节点是 MMAudio / VHS / ComfyUI 内置的原生节点，自带稳定 id）：
 *   1 VHS_LoadVideoPath  2 MMAudioModelLoader  3 MMAudioFeatureUtilsLoader
 *   4 MMAudioSampler     5 CreateVideo         6 SaveVideo
 */
export function buildAudioWorkflow(o = {}) {
  const audio = { ...VIDEO_DEFAULTS.audio, ...(o.audio ?? {}) }
  const videoPath = String(o.videoPath ?? '')
  if (!videoPath) throw new Error('配音要一段视频路径')
  const fps = Math.max(1, Math.round(Number(o.fps) || VIDEO_DEFAULTS.fps))
  const seconds = Math.max(0.5, Number(o.seconds) || VIDEO_DEFAULTS.seconds)
  const seed = Math.round(Number(o.seed ?? Math.floor(Math.random() * 1e12)))
  const prefix = String(o.prefix ?? 'wan22_audio')
  return {
    1: {
      class_type: 'VHS_LoadVideoPath',
      inputs: {
        video: videoPath,
        force_rate: 0,
        custom_width: 0,
        custom_height: 0,
        frame_load_cap: 0,
        skip_first_frames: 0,
        select_every_nth: 1,
      },
    },
    // 另一路读同一段视频，但强制 25fps 交给音轨采样器：
    // MMAudio 的同步特征网格是 25fps（mmaudio nodes.py: _SYNC_FPS = 25），
    // 拿 16fps 的 49 帧进去会被当成「视频太短」，把 duration 截成 49/25=1.96s ——
    // 3 秒的片子只有前 2 秒有声音。强制重采样到 25fps 后帧数按秒数补齐，音轨长度才跟画面一致。
    // 画面本身仍走节点 1 的原始 fps 合成，不受这路影响。
    7: {
      class_type: 'VHS_LoadVideoPath',
      inputs: {
        video: videoPath,
        force_rate: 25,
        custom_width: 0,
        custom_height: 0,
        frame_load_cap: 0,
        skip_first_frames: 0,
        select_every_nth: 1,
      },
    },
    2: {
      class_type: 'MMAudioModelLoader',
      inputs: { mmaudio_model: audio.model, base_precision: 'fp16' },
    },
    3: {
      class_type: 'MMAudioFeatureUtilsLoader',
      inputs: {
        vae_model: audio.vae,
        synchformer_model: audio.synchformer,
        clip_model: audio.clip,
        mode: '44k',
        precision: 'fp16',
      },
    },
    4: {
      class_type: 'MMAudioSampler',
      inputs: {
        mmaudio_model: ['2', 0],
        feature_utils: ['3', 0],
        duration: Number(seconds.toFixed(2)),
        steps: Math.max(1, Math.round(Number(audio.steps) || 25)),
        cfg: Number(audio.cfg) || 4.5,
        seed,
        prompt: String(audio.prompt ?? ''),
        negative_prompt: String(audio.negative ?? ''),
        mask_away_clip: false,
        force_offload: true,
        images: ['7', 0],
      },
    },
    5: {
      class_type: 'CreateVideo',
      inputs: { images: ['1', 0], fps, audio: ['4', 0] },
    },
    6: {
      class_type: 'SaveVideo',
      inputs: { video: ['5', 0], filename_prefix: prefix, format: 'mp4' },
    },
  }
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
 * 生成一段视频并存盘（给图 = 图生视频，不给图 = 文生视频）。
 * @param {{prompt:string, negative?:string, image?:string, seconds?:number, width?:number, height?:number, seed?:number, steps?:number, fps?:number, timeoutMs?:number, onProgress?:Function}} req
 * @param {{cfg?:object, now?:()=>number}} ctx
 */
export async function makeVideo(req = {}, ctx = {}) {
  const cfg = { ...VIDEO_DEFAULTS, ...(ctx.videoCfg ?? ctx.cfg?.video ?? {}) }
  const prompt = String(req?.prompt ?? '').trim()
  if (!prompt) return { ok: false, code: 'not_allowed', error: '没给要生成什么画面' }
  if (cfg.enabled === false) {
    return { ok: false, code: 'not_configured', error: '视频没开：把 config.video.enabled 设成 true 再用（Wan2.2 模型要先在 ComfyUI 里下好）' }
  }

  // 画质档：描述里说了就听描述，没说用配置（std/hd/uhd）；显式宽高仍然最高优先
  const qKey = pickQualityFromText(prompt) || (QUALITY_TIERS[String(cfg.quality ?? '')] ? String(cfg.quality) : 'std')
  const explicit = pickResolutionFromText(prompt)
  const shape = explicit ? { ...qualityShape(qKey, prompt), width: explicit.width, height: explicit.height } : qualityShape(qKey, prompt)
  const qualityNote = explicit?.note || (shape.key === 'uhd' ? '超清档 720p 在 16G 卡上很可能爆显存：要么换 24G 卡，要么改回「高清」' : '')

  const baseUrl = String(cfg.serviceUrl || ctx.cfg?.draw?.serviceUrl || '').replace(/\/+$/, '')
  if (!baseUrl) return { ok: false, code: 'not_configured', error: '没配 ComfyUI 地址（config.video.serviceUrl 或 config.draw.serviceUrl）' }

  const imagePath = String(req?.image ?? '').trim()
  // 0 动作 LoRA：登记表在盘上就按词挑；挑中的触发词追加到提示词（CJK 描述 + 英文触发词混用是 Wan 的正常用法）
  let picked = { loras: [], triggers: [], matched: [] }
  if (cfg.loraEnabled !== false) {
    const forced = Array.isArray(cfg.loras) ? cfg.loras.filter((x) => x?.file) : []
    if (forced.length) {
      picked = { loras: forced.map((x) => ({ file: x.file, strength: Number(x.strength ?? 0.85), noise: x.noise === 'low' ? 'low' : 'high' })), triggers: [], matched: forced.map((x) => x.file) }
    } else {
      let registry = []
      try {
        const regTxt = await readFile(resolveMaybe(LORA_REGISTRY), 'utf8')
        registry = JSON.parse(regTxt)?.loras ?? []
      } catch {
        registry = [] // 没有登记表就当没 LoRA：不拦视频
      }
      picked = pickVideoLoras(prompt, { registry, max: cfg.loraMax, appendTrigger: cfg.loraTrigger !== false })
    }
  }
  const promptFinal = picked.triggers.length ? `${prompt}, ${picked.triggers.join(', ')}` : prompt
  // 1 模板
  const tplPath = resolveMaybe(cfg.workflowPath || DEFAULT_TEMPLATE)
  let template
  try {
    template = await readFile(tplPath, 'utf8')
  } catch (err) {
    return { ok: false, code: 'error', error: `读不到视频模板 ${tplPath}：${String(err?.message ?? err).slice(0, 120)}` }
  }

  const client = createClient({ baseUrl })

  // 2 给了首帧就先传进 ComfyUI（LoadImage 只认 input 目录里的文件名）
  let imageName = ''
  if (imagePath) {
    if (/^(\\\\|\/\/)/.test(imagePath)) {
      return { ok: false, code: 'not_allowed', error: '首帧图不接受网络共享路径（UNC）' }
    }
    const abs = resolveMaybe(imagePath)
    // 工具路径必须走隐私根白名单，不能把任意本地文件上传到 ComfyUI。
    // 仅当调用方带完整 cfg（生产 runTool 会带）时强制；纯 makeVideo 单元测试可不带。
    if (ctx?.cfg) {
      const { isAllowed } = await import('../core/privacy.js')
      if (!isAllowed(abs, ctx.cfg)) {
        return { ok: false, code: 'not_allowed', error: '首帧图不在允许的隐私目录里（privacy.fileRoots）' }
      }
    }
    let st = null
    try {
      st = await stat(abs)
    } catch {
      return { ok: false, code: 'not_allowed', error: `首帧图不存在：${abs}` }
    }
    if (!st?.isFile()) return { ok: false, code: 'not_allowed', error: `首帧不是文件：${abs}` }
    const up = await client.uploadImage(abs)
    if (!up?.ok) return { ok: false, code: up?.code || 'error', error: `首帧传不进 ComfyUI：${up?.error ?? '未知'}` }
    imageName = up.data.name
  }

  // 3 组装
  let workflow
  try {
    workflow = buildVideoWorkflow({
      template,
      prompt: promptFinal,
      negative: req?.negative ?? '',
      image: imageName || null,
      width: req?.width ?? cfg.width,
      height: req?.height ?? cfg.height,
      fps: req?.fps ?? cfg.fps,
      seconds: req?.seconds ?? cfg.seconds,
      seed: req?.seed,
      steps: Number(req?.steps) || Math.max(Number(cfg.steps) || 0, shape.steps),
      cfg: cfg.cfg,
      shift: cfg.shift,
      sampler: cfg.sampler,
      scheduler: cfg.scheduler,
      models: cfg.models,
      loras: picked.loras,
      prefix: imageName ? 'wan22_i2v' : 'wan22_t2v',
    })
  } catch (err) {
    return { ok: false, code: 'error', error: String(err?.message ?? err) }
  }

  // 4 跑
  const timeoutMs = Number(req?.timeoutMs) || Number(cfg.timeoutMs) || VIDEO_DEFAULTS.timeoutMs
  const started = Date.now()
  const r = await client.run({ workflow, timeoutMs, onProgress: req?.onProgress })
  if (!r?.ok) {
    return { ok: false, code: r?.code || 'error', error: explainError(r?.error ?? '生成失败'), promptId: r?.promptId }
  }

  // 5 落盘
  const file = pickVideoFile(r.data?.files)
  if (!file) return { ok: false, code: 'empty', error: '任务跑完但没有视频文件（模板最后一段要接视频保存节点）', promptId: r.data?.promptId }
  const got = await client.fetchFile(file)
  if (!got?.ok) return { ok: false, code: 'error', error: `取视频失败：${got?.error ?? '未知'}`, promptId: r.data?.promptId }

  const outDir = cfg.outDir ? resolveMaybe(cfg.outDir) : defaultOutDir(ctx.cfg)
  await mkdir(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')
  const ext = (path.extname(file.filename) || '.mp4').toLowerCase()
  const mode = imageName ? 'i2v' : 't2v'
  const silentPath = path.join(outDir, `${stamp}-${mode}${ext}`)
  await writeFile(silentPath, got.data.bytes)
  let size = 0
  try {
    size = (await stat(silentPath)).size
  } catch { /* 落盘后取不到大小不算失败 */ }

  const seconds = Number(req?.seconds ?? cfg.seconds)
  const fps = Number(req?.fps ?? cfg.fps)

  // 6 配音（可选）：把刚生成的无声 mp4 再过一遍 MMAudio；失败就保留无声版，不整体失败
  let outPath = silentPath
  let audio = null
  const audioCfg = { ...VIDEO_DEFAULTS.audio, ...(cfg.audio ?? {}), ...(req?.audio ?? {}) }
  const wantAudio = audioCfg.enabled === true || req?.audio === true
  if (wantAudio) {
    const muxed = await muxAudio({
      client,
      videoPath: silentPath,
      seconds,
      fps,
      seed: req?.seed,
      audio: audioCfg,
      timeoutMs: Number(audioCfg.timeoutMs) || VIDEO_DEFAULTS.audio.timeoutMs,
      onProgress: req?.onProgress,
    })
    if (muxed?.ok) {
      outPath = muxed.data.path
      audio = { ok: true, seconds: muxed.data.seconds, bytes: muxed.data.bytes, ms: muxed.data.ms }
    } else {
      audio = { ok: false, error: muxed?.error ?? '配音失败' }
    }
  }

  return {
    ok: true,
    data: {
      path: outPath,
      silentPath,
      bytes: size,
      promptId: r.data?.promptId,
      ms: Date.now() - started,
      mode,
      sourceImage: imageName || null,
      loras: picked.matched,
      loraTriggers: picked.triggers,
      seconds,
      fps,
      width: Math.round(Number(req?.width) || shape.width),
      height: Math.round(Number(req?.height) || shape.height),
      quality: shape.key,
      qualityLabel: shape.label,
      qualityNote,
      audio,
    },
  }
}

/**
 * 给已有视频配音并合并成一个新 mp4（不动原文件）：<原名>-audio.mp4。
 * @returns {Promise<{ok:boolean, code?:string, error?:string, data?:object}>}
 */
export async function muxAudio(o = {}) {
  const client = o.client
  const src = String(o.videoPath ?? '')
  if (!src) return { ok: false, code: 'not_allowed', error: '没给要配音的视频' }
  const audioCfg = { ...VIDEO_DEFAULTS.audio, ...(o.audio ?? {}) }
  const started = Date.now()
  let workflow
  try {
    workflow = buildAudioWorkflow({
      videoPath: src,
      seconds: o.seconds,
      fps: o.fps,
      seed: o.seed,
      prefix: 'wan22_audio',
      audio: audioCfg,
    })
  } catch (err) {
    return { ok: false, code: 'error', error: String(err?.message ?? err) }
  }
  const r = await client.run({ workflow, timeoutMs: o.timeoutMs || VIDEO_DEFAULTS.audio.timeoutMs, onProgress: o.onProgress })
  if (!r?.ok) return { ok: false, code: r?.code || 'error', error: explainError(r?.error ?? '配音失败'), promptId: r?.promptId }
  const file = pickVideoFile(r.data?.files)
  if (!file) return { ok: false, code: 'empty', error: '配音任务跑完但没有视频文件' }
  const got = await client.fetchFile(file)
  if (!got?.ok) return { ok: false, code: 'error', error: `取配音视频失败：${got?.error ?? '未知'}` }
  const ext = (path.extname(src) || '.mp4').toLowerCase()
  const dest = src.replace(new RegExp(`\\${ext}$`, 'i'), `-audio${ext}`)
  await writeFile(dest, got.data.bytes)
  let bytes = 0
  try {
    bytes = (await stat(dest)).size
  } catch { /* 取不到大小不算失败 */ }
  return { ok: true, data: { path: dest, bytes, ms: Date.now() - started, seconds: Number(o.seconds) || 0, promptId: r.data?.promptId } }
}

/** 兼容老调用（= 文生视频） */
export const makeT2V = makeVideo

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
  push('画质：说「高清」→ hd', pickQualityFromText('要高清一点') === 'hd', pickQualityFromText('要高清一点'))
  push('画质：说「超清/720p」→ uhd', pickQualityFromText('超清 720p') === 'uhd', pickQualityFromText('超清 720p'))
  push('画质：没提就是空（跟配置）', pickQualityFromText('雨夜街头 5 秒') === '', pickQualityFromText('雨夜街头 5 秒'))
  push('画质：高清竖屏 576×1024', qualityShape('hd', '竖屏 高清').width === 576 && qualityShape('hd', '竖屏 高清').height === 1024, JSON.stringify(qualityShape('hd', '竖屏 高清')))
  push('分辨率：1280x720 显式优先', JSON.stringify(pickResolutionFromText('分辨率 1280x720 5秒')) === JSON.stringify({ width: 1280, height: 720, note: '' }), JSON.stringify(pickResolutionFromText('分辨率 1280x720 5秒')))
  push('分辨率：1080p 降到 720 并给提示', pickResolutionFromText('1080p 5秒')?.width === 1280 && /1080p/.test(pickResolutionFromText('1080p 5秒')?.note || ''), JSON.stringify(pickResolutionFromText('1080p 5秒')))
  push('分辨率：宽高 16 对齐', pickResolutionFromText('1025x577').width === 1024 && pickResolutionFromText('1025x577').height === 576, JSON.stringify(pickResolutionFromText('1025x577')))
  push('画质：标清方图 640×640', qualityShape('std', '方图').width === 640 && qualityShape('std', '方图').height === 640, JSON.stringify(qualityShape('std', '方图')))
  push('帧数最少 9', frameCount(16, 0.1) === 9, frameCount(16, 0.1))
  push('两步切分：20 步 → 10', splitStep(20) === 10, splitStep(20))

  const files = [{ filename: 'a.png' }, { filename: 'b.mp4' }]
  push('挑视频优先', pickVideoFile(files)?.filename === 'b.mp4')
  push('没有视频就退第一项', pickVideoFile([{ filename: 'a.png' }])?.filename === 'a.png')

  push('报错翻译：节点缺失给导模板建议', /workflowPath/.test(explainError('unknown node type')))
  push('报错翻译：模型名不对给 models 建议', /config\.video\.models/.test(explainError('value not in list')))

  // 配音工作流：节点齐全、画帧接进采样器、采样器接进合成、最后存 mp4
  const aw = buildAudioWorkflow({ videoPath: 'C:\\x\\a.mp4', seconds: 5, fps: 16, seed: 7, audio: {} })
  push('配音：节点号 1..7', [1, 2, 3, 4, 5, 6, 7].every((i) => aw[i]?.class_type), Object.values(aw).map((n) => n.class_type).join(',').slice(0, 60))
  push('配音：读视频路径对', aw[1].inputs.video === 'C:\\x\\a.mp4')
  push('配音：采样器吃 25fps 那路视频帧', JSON.stringify(aw[4].inputs.images) === '["7",0]')
  push('配音：音轨那路强制 25fps（否则 16fps 片子的音轨被截短）', aw[7].inputs.force_rate === 25 && aw[1].inputs.force_rate === 0)
  push('配音：合成接音轨', JSON.stringify(aw[5].inputs.audio) === '["4",0]')
  push('配音：存成 mp4', aw[6].inputs.format === 'mp4' && JSON.stringify(aw[6].inputs.video) === '["5",0]')
  push('配音：默认用已下载的 44k 模型', /mmaudio_large_44k/.test(aw[2].inputs.mmaudio_model) && aw[3].inputs.mode === '44k')
  push('配音：时长按视频秒数传', aw[4].inputs.duration === 5)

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

  // 首帧：给图就接上 LoadImage，不给图就连节点带 start_image 一起摘掉
  const tplI2V = JSON.stringify({
    9: { class_type: 'LoadImage', inputs: { image: '{{image}}' } },
    10: { class_type: 'WanImageToVideo', inputs: { width: '{{width}}', start_image: ['9', 0] } },
  })
  const withImage = buildVideoWorkflow({ template: tplI2V, prompt: 'p', image: 'frame.png', width: 480, height: 832 })
  push('给首帧：LoadImage 写进文件名', withImage?.[9]?.inputs?.image === 'frame.png', JSON.stringify(withImage?.[9]))
  push('给首帧：WanImageToVideo 保留 start_image', Array.isArray(withImage?.[10]?.inputs?.start_image), JSON.stringify(withImage?.[10]?.inputs))
  const withoutImage = buildVideoWorkflow({ template: tplI2V, prompt: 'p', image: null })
  push('不给首帧：LoadImage 节点被摘掉', !withoutImage?.[9], JSON.stringify(Object.keys(withoutImage ?? {})))
  push('不给首帧：start_image 也摘掉', !withoutImage?.[10]?.inputs?.start_image, JSON.stringify(withoutImage?.[10]?.inputs))

  // 尺寸：视频默认横屏，主人说了才转
  push('尺寸：说了竖屏 → 480×832', pickSizeFromText('竖屏，女孩回头').width === 480 && pickSizeFromText('竖屏，女孩回头').height === 832)
  push('尺寸：没说就默认横屏 832×480', pickSizeFromText('海边日落').width === 832 && pickSizeFromText('海边日落').height === 480)
  push('尺寸：说了方图 → 640×640', pickSizeFromText('方图').width === 640 && pickSizeFromText('方图').height === 640)

  // 动作 LoRA：按词挑、双噪分挂、触发词追加、不命中不挂
  const REG = [
    { file: 'a_high.safetensors', name: '吐息', noise: 'high', keywords: ['口交', 'blowjob'], trigger: ['blowjob'] },
    { file: 'b_low.safetensors', name: '灌胀', noise: 'low', keywords: ['灌胀', 'cumflation'], trigger: [] },
  ]
  const picked = pickVideoLoras('深一点的口交，然后灌胀', { registry: REG, max: 2 })
  push('LoRA：按词挑中两个（中英词都认）', picked.loras.length === 2 && picked.loras[0].file === 'a_high.safetensors' && picked.loras[1].file === 'b_low.safetensors', JSON.stringify(picked.loras))
  push('LoRA：噪声档各挂各的（high/low）', picked.loras[0].noise === 'high' && picked.loras[1].noise === 'low')
  push('LoRA：触发词能追加（appendTrigger=false 就不加）', picked.triggers.join(',') === 'blowjob' && pickVideoLoras('口交', { registry: REG, appendTrigger: false }).triggers.length === 0)
  push('LoRA：没说到就不挂', pickVideoLoras('海边日落', { registry: REG }).loras.length === 0)
  const tplLora = JSON.stringify({
    1: { class_type: 'UnetLoaderGGUF', inputs: { unet_name: 'HIGH_x.gguf' } },
    2: { class_type: 'UnetLoaderGGUF', inputs: { unet_name: 'LOW_x.gguf' } },
    7: { class_type: 'ModelSamplingSD3', inputs: { shift: '{{shift}}', model: ['1', 0] } },
    8: { class_type: 'ModelSamplingSD3', inputs: { shift: '{{shift}}', model: ['2', 0] } },
  })
  const lw = buildVideoWorkflow({ template: tplLora, prompt: 'p', loras: picked.loras })
  const loraNodes = Object.values(lw).filter((n) => n?.class_type === 'LoraLoaderModelOnly')
  const highNode = Object.entries(lw).find(([, n]) => n?.inputs?.lora_name === 'a_high.safetensors')?.[0]
  push('LoRA：节点真的插进工作流（两个）', loraNodes.length === 2, JSON.stringify(loraNodes.map((n) => n.inputs.lora_name)))
  push('LoRA：低噪 LoRA 挂在低噪那条链（UNETLoader2→LoraLoader→ModelSampling）', highNode !== '2' && JSON.stringify(lw?.['8']?.inputs?.model) === JSON.stringify([Object.entries(lw).find(([, n]) => n?.inputs?.lora_name === 'b_low.safetensors')?.[0], 0]), JSON.stringify(lw?.['8']?.inputs?.model))
  push('LoRA：不给就不动工作流', !Object.values(buildVideoWorkflow({ template: tplLora, prompt: 'p' })).some((n) => n?.class_type === 'LoraLoaderModelOnly'))

  return { count: cases.length, ok: cases.every((c) => c.pass), cases }
}
