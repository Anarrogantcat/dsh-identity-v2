/**
 * 编辑与修复能力：指令换装/背景/天气、消除、局部修复、重打光、老图修复、局部重绘、扩图、抠图。
 *
 * 分层：
 *   - 纯指令类复用现有 draw(branch='edit')，自动继承队列/落盘/历史/plan；
 *   - 需要 mask / 改画幅 / alpha 的能力构造专用 ComfyUI 图，提交仍走共享 queue，
 *     结果仍走 saveDrawing + drawHistory，和普通出图同一个出口。
 *   - 输入只认聊天/调用方传来的 image 媒体；局部重绘第一张是原图，第二张是 mask（白改黑留）。
 */
import path from 'node:path'
import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { draw, saveDrawing, resolveMediaImage, readImageDims } from './draw.js'
import { createClient } from './comfy.js'
import { getQueue } from './queue.js'
import { recordDraw } from '../core/drawHistory.js'
import { rememberDraw } from '../core/drawRecent.js'

const DEFAULT_QWEN_SIGMAS = '1.0, 0.978453, 0.954180, 0.926626, 0.895080, 0.845148, 0.704534, 0.414568, 0.150000, 0'
const DEFAULT_COMFY = 'http://127.0.0.1:8188'

export const OUTPAINT_RATIOS = Object.freeze({
  '16:9': 16 / 9, '16:10': 16 / 10, '3:2': 3 / 2, '4:3': 4 / 3, '5:4': 5 / 4,
  '1:1': 1, '4:5': 4 / 5, '3:4': 3 / 4, '2:3': 2 / 3, '9:16': 9 / 16, '21:9': 21 / 9,
})

export function parseOutpaintArgs(args = '') {
  const raw = String(args ?? '').trim()
  const m = /^(\d{1,2}:\d{1,2})(?:\s+([\s\S]+))?$/.exec(raw)
  if (!m) return { ok: false, error: '用法：#扩图 16:9|16:10|4:3|3:2|1:1|3:4|2:3|9:16|21:9 [延伸描述]（带一张原图）' }
  const ratio = OUTPAINT_RATIOS[m[1]]
  if (!ratio) return { ok: false, error: `不支持的扩图画幅：${m[1]}（可选 ${Object.keys(OUTPAINT_RATIOS).join('、')}）` }
  return { ok: true, ratioKey: m[1], ratio, hint: String(m[2] ?? '').trim() }
}

/** 计算扩图目标画布和四边 padding：保持原图比例尺，只往两边补，不裁切。 */
export function computeOutpaintPlan({ width, height, ratio }) {
  const w = Math.round(Number(width)), h = Math.round(Number(height)), r = Number(ratio)
  if (!(w > 0 && h > 0 && r > 0)) return { ok: false, error: '原图尺寸或目标比例无效' }
  if (Math.abs(w / h - r) < 0.005) return { ok: false, error: '原图已经是这个比例，不需要扩图' }
  let targetWidth = w, targetHeight = h
  if (w / h < r) {
    targetWidth = Math.ceil((h * r) / 32) * 32
  } else {
    targetHeight = Math.ceil((w / r) / 32) * 32
  }
  if (targetWidth > 2048 || targetHeight > 2048) return { ok: false, error: `目标画布 ${targetWidth}×${targetHeight} 超过 2048 上限，先缩小原图再扩` }
  const padX = targetWidth - w, padY = targetHeight - h
  const left = Math.floor(padX / 2), right = padX - left
  const top = Math.floor(padY / 2), bottom = padY - top
  return { ok: true, width: targetWidth, height: targetHeight, sourceWidth: w, sourceHeight: h, left, top, right, bottom }
}

/** Qwen 2.1 本地采样固定节点库存。 */
function qwenBase() {
  return {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'qwen_image_2.1_turbo_int8_convrot.safetensors', weight_dtype: 'default' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_8b_w4a8.safetensors', type: 'qwen_image', device: 'default' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' } },
    6: { class_type: 'RandomNoise', inputs: { noise_seed: 1 } },
    7: { class_type: 'CFGGuider', inputs: { model: ['1', 0], positive: ['5', 0], negative: ['5', 1], cfg: 1 } },
    8: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    9: { class_type: 'ManualSigmas', inputs: { sigmas: DEFAULT_QWEN_SIGMAS } },
    10: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['6', 0], guider: ['7', 0], sampler: ['8', 0], sigmas: ['9', 0], latent_image: ['5', 2] } },
    11: { class_type: 'VAEDecode', inputs: { samples: ['10', 0], vae: ['3', 0] } },
  }
}

/**
 * 局部重绘 workflow：Qwen GH mask + 采样 + 把生成结果只按 mask 合回（mask 外保持原像素）。
 * scale=true 时先在节点侧把原图和 mask 一起缩到 width×height（避免大图超出显存）。
 */
export function buildInpaintWorkflow({ sourceName, maskName, prompt, width, height, seed = 1, prefix = 'dsw/inpaint', scale = false }) {
  const wf = qwenBase()
  wf[4] = { class_type: 'LoadImage', inputs: { image: sourceName } }
  wf[14] = { class_type: 'LoadImage', inputs: { image: maskName } }
  wf[15] = { class_type: 'ImageToMask', inputs: { image: ['14', 0], channel: 'red' } }
  let sourceRef = ['4', 0], maskRef = ['15', 0]
  if (scale) {
    wf[16] = { class_type: 'ImageScale', inputs: { image: ['4', 0], upscale_method: 'lanczos', width, height, crop: 'disabled' } }
    wf[17] = { class_type: 'MaskToImage', inputs: { mask: ['15', 0] } }
    wf[18] = { class_type: 'ImageScale', inputs: { image: ['17', 0], upscale_method: 'lanczos', width, height, crop: 'disabled' } }
    wf[19] = { class_type: 'ImageToMask', inputs: { image: ['18', 0], channel: 'red' } }
    sourceRef = ['16', 0]; maskRef = ['19', 0]
  }
  wf[5] = { class_type: 'TextEncodeQwenImage21GH', inputs: {
    clip: ['2', 0], vae: ['3', 0], prompt, negative_prompt: '',
    latent_width: width, latent_height: height, mode: '填充', ref_image_size: '自动',
    image_01: sourceRef, mask: maskRef,
  } }
  wf[6].inputs.noise_seed = Math.floor(Number(seed) || 1)
  // 先生成，再只把白色 mask 区域合回原图：mask 外严格保留原像素，不受 VAE 重编码漂移影响。
  wf[20] = { class_type: 'ImageCompositeMasked', inputs: { destination: sourceRef, source: ['11', 0], x: 0, y: 0, resize_source: false, mask: maskRef } }
  wf[12] = { class_type: 'SaveImage', inputs: { images: ['20', 0], filename_prefix: prefix } }
  return wf
}

/** 扩图 workflow：ImagePadForOutpaint → Qwen GH mask 补全 → 按 padding mask 合回原区。 */
export function buildOutpaintWorkflow({ sourceName, prompt, width, height, left, top, right, bottom, feathering = 32, seed = 1, prefix = 'dsw/outpaint' }) {
  const wf = qwenBase()
  wf[4] = { class_type: 'LoadImage', inputs: { image: sourceName } }
  wf[13] = { class_type: 'ImagePadForOutpaint', inputs: { image: ['4', 0], left, top, right, bottom, feathering } }
  wf[5] = { class_type: 'TextEncodeQwenImage21GH', inputs: {
    clip: ['2', 0], vae: ['3', 0], prompt, negative_prompt: '',
    latent_width: width, latent_height: height, mode: '填充', ref_image_size: '自动',
    image_01: ['13', 0], mask: ['13', 1],
  } }
  wf[6].inputs.noise_seed = Math.floor(Number(seed) || 1)
  wf[18] = { class_type: 'ImageCompositeMasked', inputs: { destination: ['13', 0], source: ['11', 0], x: 0, y: 0, resize_source: false, mask: ['13', 1] } }
  wf[12] = { class_type: 'SaveImage', inputs: { images: ['18', 0], filename_prefix: prefix } }
  return wf
}

/** 抠图 workflow：RMBG-2.0 直接输出 RGBA（透明底由节点保证）。 */
export function buildCutoutWorkflow({ sourceName, prefix = 'dsw/cutout' }) {
  return {
    1: { class_type: 'LoadImage', inputs: { image: sourceName } },
    2: { class_type: 'RMBG', inputs: { image: ['1', 0], model: 'RMBG-2.0', sensitivity: 1, process_res: 1024, mask_blur: 0, mask_offset: 0, invert_output: false, refine_foreground: true, unload_model: true, background: 'Alpha', background_color: '#222222' } },
    3: { class_type: 'SaveImage', inputs: { images: ['2', 0], filename_prefix: prefix } },
  }
}

function mediaOf(params = {}) {
  if (Array.isArray(params?.media)) return params.media
  const ev = params?.ev ?? {}
  return Array.isArray(ev.media) ? ev.media : []
}

export async function resolveImages(params) {
  const out = []
  for (const m of mediaOf(params)) {
    if (!m || m.type !== 'image') continue
    const p = await resolveMediaImage([m])
    if (p) out.push(p)
  }
  return out
}

function identity(params = {}) {
  const ev = params?.ev ?? {}
  const scene = params?.scene ?? ev.scene ?? 'web'
  const userKey = String(params?.userKey ?? ev.who ?? 'edit')
  const groupKey = String(params?.groupKey ?? (scene === 'group' ? String(ev.scope ?? '').replace(/^group:/, '') : ''))
  const scope = String(params?.scope ?? ev.scope ?? '').trim() || (groupKey ? `group:${groupKey}` : userKey ? `dm:${userKey}` : 'web')
  return { scene, userKey, groupKey, scope }
}

function withFaceLock(cfg, enabled) {
  if (enabled) return cfg
  return { ...cfg, draw: { ...(cfg?.draw ?? {}), faceLock: { ...(cfg?.draw?.faceLock ?? {}), enabled: false } } }
}

export async function uploadComfy(serviceUrl, file, tag) {
  const bytes = await readFile(file)
  const ext = /^\.(png|jpe?g|webp)$/i.test(path.extname(file)) ? path.extname(file).toLowerCase() : '.png'
  const name = `p2-${tag}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`
  const fd = new FormData()
  fd.append('image', new Blob([new Uint8Array(bytes)]), name)
  fd.append('overwrite', 'true')
  const res = await fetch(`${String(serviceUrl).replace(/\/+$/, '')}/upload/image`, { method: 'POST', body: fd, signal: AbortSignal.timeout(60000) })
  if (!res.ok) throw new Error(`上传 ComfyUI 失败：${res.status} ${String(await res.text()).slice(0, 120)}`)
  const data = await res.json()
  if (!data?.name) throw new Error('上传 ComfyUI 没返回文件名')
  return data.subfolder ? `${data.subfolder}/${data.name}` : data.name
}

function planFor({ engine, branch, width, height, command, extra = {} }) {
  const basis = JSON.stringify({ engine, branch, width, height, command, t: Date.now(), r: Math.random() })
  const planId = `dp-${crypto.createHash('sha1').update(basis).digest('hex').slice(0, 12)}`
  return {
    v: 'v2', workflowVersion: 'v2', engine, branch,
    canvas: { width, height, why: `编辑专用：${command}` },
    resolution: { width, height, mode: 'direct', why: '单次编辑' },
    loras: { keep: [], count: 0, drop: [], totalStrength: 0 },
    ...extra,
    reasons: [`command:#${command}`, `engine:${engine}`],
    planId,
  }
}

export async function runComfyJob({ workflow, cfg, params, command, engine, branch, prompt, request, seed = null, width, height, planExtra = {}, checkBlank = true }) {
  const d = cfg?.draw ?? cfg ?? {}
  const baseUrl = String(d.serviceUrl ?? DEFAULT_COMFY).replace(/\/+$/, '')
  const client = createClient({ baseUrl })
  const queue = getQueue({ cfg })
  const { scene, userKey, groupKey, scope } = identity(params)
  let result
  try {
    result = await queue.submit({
      userKey, groupKey, scene, client,
      run: async () => client.run({ workflow, timeoutMs: Math.max(300_000, Number(d.timeoutMs) || 0) }),
    })
  } catch (err) {
    return { ok: false, code: 'error', error: `编辑任务执行失败：${String(err?.message ?? err)}` }
  }
  if (!result?.ok) {
    return { ok: false, code: result?.code ?? 'comfy_error', error: result?.error ?? 'ComfyUI 没有返回成功结果' }
  }
  const got = await client.fetchFile(result.data?.primary)
  if (!got?.ok) return { ok: false, code: 'fetch', error: `取 ComfyUI 输出失败：${got?.error ?? '未知原因'}` }
  const bytes = got.data.bytes
  if (checkBlank) {
    try {
      const { checkImage } = await import('../core/imagecheck.js')
      const quality = checkImage(bytes)?.data
      if (quality?.blank) return { ok: false, code: 'blank', error: '编辑结果是空白图，按失败处理' }
    } catch { /* 检查失败不拦已生成的有效图 */ }
  }
  const saved = await saveDrawing({ bytes, scene, sender: userKey, groupId: groupKey, cfg })
  if (!saved?.ok) return { ok: false, code: 'save', error: `图出来了但存不下来：${saved?.error ?? '未知原因'}` }
  const plan = planFor({ engine, branch, width, height, command, extra: { ...planExtra, promptId: result.data?.promptId ?? null } })
  try {
    await recordDraw({
      at: Date.now(), scope, scene, request: request || prompt, prompt, negative: '', seed,
      path: saved.path, branch, source: `edit-${command}`, target: 'none', plan, loras: [],
    })
    rememberDraw(scope, { text: request || prompt, target: 'none', branch, plan, at: Date.now() })
  } catch { /* 历史失败不丢已落盘的图 */ }
  return { ok: true, data: { say: `编辑完成：${command}，图已保存。`, saved: { path: saved.path, dir: saved.dir, root: saved.root, registered: saved.registered }, ms: result.data?.ms ?? null, plan, promptId: result.data?.promptId ?? null } }
}

const INSTRUCTION_BUILDERS = {
  换装: (args) => ({ required: true, error: '用法：#换装 <服装要求>（带一张原图）', faceLock: true, prompt: `把图1中人物的服装换成：${args}。只修改服装，保持人物身份、脸、发型、姿势、手部动作和整体构图不变，服装光影与场景自然融合，不要添加文字。` }),
  换背景: (args) => ({ required: true, error: '用法：#换背景 <背景描述>（带一张原图）', faceLock: true, prompt: `把图1的背景换成：${args}。保持前景人物的身份、脸、发型、服装、姿势和位置不变，人物边缘与光线自然融合，不要添加文字。` }),
  换天气: (args) => ({ required: true, error: '用法：#换天气 <天气/季节>（带一张原图）', faceLock: true, prompt: `把图1的天气和季节氛围改成：${args}。保持画面主体人物的身份、脸、发型、服装、姿势和位置不变，环境光影与天气自然一致，不要添加文字。` }),
  消除: (args) => ({ required: true, error: '用法：#消除 <要去掉的东西>（带一张原图；可再带一张 mask 白色=消除区域）', faceLock: true, prompt: `只去掉图1中的：${args}。去除后自然补全周围背景和纹理，保持其他人物、物件、构图和光影不变，不要添加新物体或文字。` }),
  修手: (args) => ({ required: false, faceLock: true, prompt: `只修复图1中的手部：${args || '手指数量正确、关节自然、左右手结构合理'}。保持人物身份、脸、发型、服装、姿势和构图不变，不要重画整个人。` }),
  修脸: (args) => ({ required: false, faceLock: false, prompt: `修复图1中的脸部细节：${args || '五官自然、双眼对称清晰、皮肤纹理真实'}。保持人物身份、发型、服装、姿势和构图不变，不要改变脸型。` }),
  修丝袜: (args) => ({ required: false, faceLock: true, prompt: `修复图1中的丝袜：${args || '织物纹理均匀、边缘自然贴合双腿，无破损和多余褶皱'}。保持人物身份、脸、发型、姿势、服装和构图不变。` }),
  重打光: (args) => ({ required: true, error: '用法：#重打光 <光影要求>（带一张原图）', faceLock: false, prompt: `按以下要求重新打光：${args}。只改变光线方向和色温，保持人物身份、脸、发型、服装、姿势、物件和构图不变，光影自然。` }),
  老图修复: (args) => ({ required: false, faceLock: false, prompt: `修复这张老照片：${args || '去除划痕、噪点、泛黄和褪色，恢复自然色彩和清晰细节'}。保持人物身份、发型、服装、姿势和构图不变。` }),
}

function inpaintPromptFor(command, args, extra) {
  if (command === '局部重绘') return `只修改图1白色遮罩区域：${args}。黑色遮罩区域保持原样，白色区域修改自然并与周围衔接，不要添加文字。`
  if (command === '消除') return `只修改图1白色遮罩区域：去掉遮罩中的${args}并自然补全周围背景。黑色遮罩区域保持原样，不要添加新物体或文字。`
  return `${extra || INSTRUCTION_BUILDERS[command]?.prompt?.(args) || args}。只修改白色遮罩区域，黑色遮罩区域像素保持原样。`
}

export async function runInpaint({ cfg, params, command, prompt, images, request }) {
  const src = images[0], mask = images[1]
  if (!src || !mask) return { ok: false, code: 'need_mask', error: '局部重绘要带两张图：第一张原图，第二张遮罩图（白色=要改，黑色=保留，尺寸需与原图一致）' }
  const sd = readImageDims(src), md = readImageDims(mask)
  if (!sd || !md) return { ok: false, code: 'need_images', error: '读不到原图或遮罩尺寸（只支持 PNG/JPEG）' }
  if (sd.width !== md.width || sd.height !== md.height) return { ok: false, code: 'mask_size', error: `遮罩尺寸必须与原图一致：原图 ${sd.width}×${sd.height}，遮罩 ${md.width}×${md.height}` }
  const k = Math.min(1, 1536 / Math.max(sd.width, sd.height))
  const width = Math.max(64, Math.round((sd.width * k) / 16) * 16)
  const height = Math.max(64, Math.round((sd.height * k) / 16) * 16)
  const scale = width !== sd.width || height !== sd.height
  const baseUrl = String(cfg?.draw?.serviceUrl ?? DEFAULT_COMFY)
  let srcName, maskName
  try {
    srcName = await uploadComfy(baseUrl, src, 'inpaint-src')
    maskName = await uploadComfy(baseUrl, mask, 'inpaint-mask')
  } catch (err) { return { ok: false, code: 'upload', error: String(err?.message ?? err) } }
  const seed = Math.floor(Math.random() * 1e12) + 1
  const workflow = buildInpaintWorkflow({ sourceName: srcName, maskName, prompt, width, height, seed, scale })
  return runComfyJob({ workflow, cfg, params, command, engine: 'qwen', branch: 'inpaint', prompt, request, seed, width, height, planExtra: { mask: 'white=edit;black=protect', maskOutside: 'original-pixels-restored', sourceDims: sd, maskDims: md, scaled: scale } })
}

async function runOutpaint({ cfg, params, parsed, images, request }) {
  const src = images[0]
  if (!src) return { ok: false, code: 'need_image', error: '扩图要带一张原图，例如 #扩图 16:9 延续窗景和室内光影' }
  const sd = readImageDims(src)
  if (!sd) return { ok: false, code: 'need_images', error: '读不到原图尺寸（只支持 PNG/JPEG）' }
  const plan = computeOutpaintPlan({ width: sd.width, height: sd.height, ratio: parsed.ratio })
  if (!plan.ok) return { ok: false, code: 'ratio', error: plan.error }
  const hint = parsed.hint || '自然扩展画面：延续原图的场景、风格、光线、色调和透视，补全四周延伸区域，保持中心原图内容完全不变，无文字无水印。'
  // 不要把「白/黑」当颜色词写进提示词：实测 Qwen 会真把扩展区画成白边。直接描述要延续的景物与光影。
  const prompt = `把图1这张图片向四周自然扩展成宽幅画面：${hint}。保持原图中心内容完全不变，画面四周光影自然连续，不要裁切或重绘原图主体，不要出现白边或空白区域。`
  const baseUrl = String(cfg?.draw?.serviceUrl ?? DEFAULT_COMFY)
  let srcName
  try { srcName = await uploadComfy(baseUrl, src, 'outpaint') } catch (err) { return { ok: false, code: 'upload', error: String(err?.message ?? err) } }
  const seed = Math.floor(Math.random() * 1e12) + 1
  const feathering = Math.min(32, Math.max(0, plan.left, plan.right, plan.top, plan.bottom))
  const workflow = buildOutpaintWorkflow({ sourceName: srcName, prompt, width: plan.width, height: plan.height, left: plan.left, top: plan.top, right: plan.right, bottom: plan.bottom, feathering, seed })
  return runComfyJob({ workflow, cfg, params, command: '扩图', engine: 'qwen', branch: 'outpaint', prompt, request, seed, width: plan.width, height: plan.height, planExtra: { ratio: parsed.ratioKey, sourceDims: sd, padding: { left: plan.left, top: plan.top, right: plan.right, bottom: plan.bottom }, sourcePixels: 'mask-protected' } })
}

async function runCutout({ cfg, params, images, request }) {
  const src = images[0]
  if (!src) return { ok: false, code: 'need_image', error: '抠图要带一张原图，例如发送图片后发 #抠图' }
  const sd = readImageDims(src)
  if (!sd) return { ok: false, code: 'need_images', error: '读不到原图尺寸（只支持 PNG/JPEG）' }
  const baseUrl = String(cfg?.draw?.serviceUrl ?? DEFAULT_COMFY)
  let srcName
  try { srcName = await uploadComfy(baseUrl, src, 'cutout') } catch (err) { return { ok: false, code: 'upload', error: String(err?.message ?? err) } }
  const workflow = buildCutoutWorkflow({ sourceName: srcName })
  return runComfyJob({ workflow, cfg, params, command: '抠图', engine: 'rmbg', branch: 'cutout', prompt: '透明底抠图：RMBG-2.0', request, width: sd.width, height: sd.height, planExtra: { model: 'RMBG-2.0', alpha: true }, checkBlank: false })
}

/** 能力入口：builtin.js 每个编辑/修复命令都路由到这里。 */
export async function runEditCommand(command, cfg = {}, params = {}) {
  const args = String(params?.text ?? '').trim()
  const images = await resolveImages(params)
  const { userKey } = identity(params)
  const request = `#${command}${args ? ' ' + args : ''}`

  if (command === '局部重绘') {
    if (!args) return { ok: false, code: 'bad_request', error: '用法：#局部重绘 <改动描述>（带两张图：原图 + 白改黑留的 mask）' }
    if (images.length < 2) return { ok: false, code: 'need_mask', error: '局部重绘要带两张图：第一张原图，第二张遮罩图（白色=要改，黑色=保留）' }
    return runInpaint({ cfg, params, command, prompt: inpaintPromptFor(command, args), images, request })
  }
  if (command === '扩图') {
    const parsed = parseOutpaintArgs(args)
    if (!parsed.ok) return { ok: false, code: 'bad_request', error: parsed.error }
    return runOutpaint({ cfg, params, parsed, images, request })
  }
  if (command === '抠图') return runCutout({ cfg, params, images, request })

  const spec = INSTRUCTION_BUILDERS[command]
  if (!spec) return { ok: false, code: 'unknown_command', error: `未知编辑命令：${command}` }
  if (spec.required && !args) return { ok: false, code: 'bad_request', error: spec.error }
  if (!images[0]) return { ok: false, code: 'need_image', error: `#${command} 要带一张原图：先把要处理的图片发来，再加指令` }
  const built = spec(args)
  // 消除/手/脸/丝袜可再带一张 mask，走真正的局部重绘（mask 外回贴原像素）。
  if (['消除', '修手', '修脸', '修丝袜'].includes(command) && images.length >= 2) {
    return runInpaint({ cfg, params, command, prompt: inpaintPromptFor(command, args, built.prompt), images, request })
  }
  const r = await draw({
    text: built.prompt, cfg: withFaceLock(cfg, built.faceLock), branch: 'edit',
    mediaFile: images[0], scene: params?.scene ?? params?.ev?.scene ?? 'web',
    userKey, groupKey: params?.groupKey ?? '', scope: params?.scope ?? params?.ev?.scope,
    source: `edit-${command}`, target: 'none', who: userKey,
  })
  if (!r?.ok) return { ok: false, code: r?.code ?? 'edit_failed', error: `编辑失败：${r?.error ?? r?.data?.say ?? '未知原因'}` }
  return { ok: true, data: { say: `编辑完成：${command}，图已保存。`, saved: r.data?.saved ?? null } }
}
