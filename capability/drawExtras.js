/** P6 收口能力：多图参考、风格迁移/混合、白模渲染、室内/产品/建筑概念图。 */
import crypto from 'node:crypto'
import { draw, readImageDims } from './draw.js'
import { resolveImages, uploadComfy, runComfyJob } from './drawEdit.js'
import { buildSd15ControlWorkflow } from './drawControl.js'

const DEFAULT_COMFY = 'http://127.0.0.1:8188'
const SIGMAS = '1.0, 0.978453, 0.954180, 0.926626, 0.895080, 0.845148, 0.704534, 0.414568, 0.150000, 0'

function identity(params = {}) {
  const ev = params?.ev ?? {}
  const scene = params?.scene ?? ev.scene ?? 'web'
  const userKey = String(params?.userKey ?? ev.who ?? 'extras')
  const groupKey = String(params?.groupKey ?? (scene === 'group' ? String(ev.scope ?? '').replace(/^group:/, '') : ''))
  const scope = String(params?.scope ?? ev.scope ?? '').trim() || (groupKey ? `group:${groupKey}` : userKey ? `dm:${userKey}` : 'web')
  return { scene, userKey, groupKey, scope }
}

export function buildMultiRefWorkflow({ sourceNames = [], prompt, width = 768, height = 1024, seed = 1, prefix = 'dsw/multi-ref' }) {
  const n = sourceNames.length
  if (n < 2) throw new Error('多图参考至少需要 2 张图')
  const wf = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'qwen_image_2.1_turbo_int8_convrot.safetensors', weight_dtype: 'default' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_8b_w4a8.safetensors', type: 'qwen_image', device: 'default' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' } },
    6: { class_type: 'RandomNoise', inputs: { noise_seed: Math.floor(Number(seed) || 1) } },
    7: { class_type: 'CFGGuider', inputs: { model: ['1', 0], positive: ['5', 0], negative: ['5', 1], cfg: 1 } },
    8: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    9: { class_type: 'ManualSigmas', inputs: { sigmas: SIGMAS } },
    10: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['6', 0], guider: ['7', 0], sampler: ['8', 0], sigmas: ['9', 0], latent_image: ['5', 2] } },
    11: { class_type: 'VAEDecode', inputs: { samples: ['10', 0], vae: ['3', 0] } },
    12: { class_type: 'SaveImage', inputs: { images: ['11', 0], filename_prefix: prefix } },
  }
  const inputs = { clip: ['2', 0], vae: ['3', 0], prompt, negative_prompt: '', latent_width: width, latent_height: height, mode: '填充', ref_image_size: '自动' }
  sourceNames.slice(0, 10).forEach((name, i) => {
    // 4–12 已被采样/保存节点占用，LoadImage 用 20..29，避免覆盖 TextEncode 节点 5。
    const node = String(20 + i)
    wf[node] = { class_type: 'LoadImage', inputs: { image: name } }
    inputs[`image_${String(i + 1).padStart(2, '0')}`] = [node, 0]
  })
  wf[5] = { class_type: 'TextEncodeQwenImage21GH', inputs }
  return wf
}

async function runMultiRef(cfg, params) {
  const args = String(params?.text ?? '').trim()
  if (!args) return { ok: false, code: 'bad_request', error: '用法：#多图参考 <融合要求>（带 2–4 张参考图；最多 10 张）' }
  const images = await resolveImages(params)
  if (images.length < 2) return { ok: false, code: 'need_images', error: '多图参考至少带 2 张图（例如：图1人物 + 图2服装/场景）' }
  const picked = images.slice(0, 4)
  const base = String(cfg?.draw?.serviceUrl ?? DEFAULT_COMFY).replace(/\/+$/, '')
  const names = []
  try { for (const f of picked) names.push(await uploadComfy(base, f, 'multiref')) } catch (err) { return { ok: false, code: 'upload', error: String(err?.message ?? err) } }
  const seed = Math.floor(Math.random() * 1e12) + 1
  const wf = buildMultiRefWorkflow({ sourceNames: names, prompt: args, seed })
  return runComfyJob({ workflow: wf, cfg, params, command: '多图参考', engine: 'qwen', branch: 'multi-ref', prompt: args, request: `#多图参考 ${args}`, seed, width: 768, height: 1024, planExtra: { refs: picked.length } })
}

async function runStyleTransfer(cfg, params) {
  const args = String(params?.text ?? '').trim()
  if (!args) return { ok: false, code: 'bad_request', error: '用法：#风格迁移 <目标风格>（带一张参考原图）' }
  const images = await resolveImages(params)
  if (!images[0]) return { ok: false, code: 'need_image', error: '风格迁移要带一张原图：先把图发来，再发 #风格迁移 <目标风格>' }
  const { scene, userKey, groupKey } = identity(params)
  const noFace = { ...cfg, draw: { ...(cfg?.draw ?? {}), faceLock: { ...(cfg?.draw?.faceLock ?? {}), enabled: false } } }
  const prompt = `把图1转换成${args}的风格：保留原图的人物身份、姿势、构图和场景内容，只改变画风、笔触、色彩与质感，画面像同一场景的另一种艺术表现。`
  const r = await draw({ text: prompt, cfg: noFace, branch: 'edit', mediaFile: images[0], scene, userKey, groupKey, scope: params?.scope ?? params?.ev?.scope, source: 'style-transfer', target: 'none', who: userKey })
  if (!r?.ok) return { ok: false, code: r?.code ?? 'style_failed', error: `风格迁移失败：${r?.error ?? '未知原因'}` }
  return { ok: true, data: { say: `风格迁移已完成：${args}。`, saved: r.data?.saved ?? null } }
}

async function runStyleMix(cfg, params) {
  const args = String(params?.text ?? '').trim()
  if (!args) return { ok: false, code: 'bad_request', error: '用法：#风格混合 <描述>（固定混合 Flat_anime_Krea + 电影胶片 TJFilm 两条 Krea2 风格 LoRA）' }
  const { scene, userKey, groupKey, scope } = identity(params)
  const styleLoras = [
    { name: 'Flat_anime_Krea_@.safetensors', strength: 0.6 },
    { name: '电影胶片-TJFilmStyleKrea2_V2.safetensors', strength: 0.55 },
  ]
  const r = await draw({ text: `#画 风格混合插画，${args}`, cfg, branch: 'fast', twoStage: false, opts: { styleLoras }, scene, userKey, groupKey, scope, source: 'style-mix', target: 'none', who: userKey })
  if (!r?.ok) return { ok: false, code: r?.code ?? 'style_mix_failed', error: `风格混合失败：${r?.error ?? '未知原因'}` }
  const kept = (r.data?.plan?.loras?.keep ?? []).map((x) => x.name)
  return { ok: true, data: { say: `风格混合已完成（Flat_anime_Krea + 电影胶片 TJFilm；生效 LoRA：${kept.join('、') || '见计划'}）。`, saved: r.data?.saved ?? null } }
}

async function runClay(cfg, params) {
  const args = String(params?.text ?? '').trim()
  if (!args) return { ok: false, code: 'bad_request', error: '用法：#白模渲染 <描述>（带一张白模/灰模图片；仅 SD15 Canny ControlNet，概念渲染非精确 3D）' }
  const images = await resolveImages(params)
  if (!images[0]) return { ok: false, code: 'need_image', error: '白模渲染要带一张白模/灰模图片' }
  const dims = readImageDims(images[0])
  if (!dims) return { ok: false, code: 'need_images', error: '读不到白模图尺寸（只支持 PNG/JPEG）' }
  const k = Math.min(1, 768 / Math.max(dims.width, dims.height))
  const width = Math.max(256, Math.round((dims.width * k) / 16) * 16), height = Math.max(256, Math.round((dims.height * k) / 16) * 16)
  const base = String(cfg?.draw?.serviceUrl ?? DEFAULT_COMFY).replace(/\/+$/, '')
  let srcName; try { srcName = await uploadComfy(base, images[0], 'clay') } catch (err) { return { ok: false, code: 'upload', error: String(err?.message ?? err) } }
  const seed = Math.floor(Math.random() * 1e12) + 1
  // 白模/灰模的对比度低，Canny 100/200 会漏掉大部分轮廓；实测降到 40/100 + strength 1.15 更稳。
  const wf = buildSd15ControlWorkflow({ sourceName: srcName, kind: 'canny', prompt: `上色渲染效果图，${args}`, width, height, sourceDims: dims, seed, prefix: 'dsw/clay-render', lowThreshold: 40, highThreshold: 100, strength: 1.15 })
  return runComfyJob({ workflow: wf, cfg, params, command: '白模渲染', engine: 'sd15', branch: 'clay-render', prompt: args, request: `#白模渲染 ${args}`, seed, width, height, planExtra: { controlnet: 'control_v11p_sd15_canny_fp16', conceptOnly: true, note: '非精确3D，仅SD15结构渲染概念图' } })
}

async function runConcept(cfg, params, kind) {
  const args = String(params?.text ?? '').trim()
  if (!args) return { ok: false, code: 'bad_request', error: `用法：#${kind} <描述>` }
  const { scene, userKey, groupKey, scope } = identity(params)
  const map = {
    室内概念: { canvas: [1024, 768], prefix: '室内设计概念效果图，现代温馨空间，大窗自然光，材质与软装协调，写实效果，仅概念设计，不保证精确3D尺寸或施工结构，' },
    产品概念: { canvas: [1024, 768], prefix: '产品设计概念渲染图，工作室灯光，干净背景，材质细节清晰，工业设计概念，仅概念设计，不是工程图，' },
    建筑概念: { canvas: [1280, 768], prefix: '建筑概念效果图，现代建筑外观，环境景观与自然光，透视清晰，仅概念设计，不是施工图或精确3D，' },
  }
  const c = map[kind]
  const r = await draw({ text: `#画 ${c.prefix}${args}`, cfg, branch: 'fast', twoStage: false, canvas: { width: c.canvas[0], height: c.canvas[1], why: `概念：#${kind}` }, scene, userKey, groupKey, scope, source: `concept-${kind}`, target: 'none', who: userKey })
  if (!r?.ok) return { ok: false, code: r?.code ?? 'concept_failed', error: `#${kind} 失败：${r?.error ?? '未知原因'}` }
  return { ok: true, data: { say: `${kind}已生成（仅概念设计，不是工程/施工/精确3D图）。`, saved: r.data?.saved ?? null } }
}

export async function runExtraCommand(command, cfg = {}, params = {}) {
  if (command === '多图参考') return runMultiRef(cfg, params)
  if (command === '风格迁移') return runStyleTransfer(cfg, params)
  if (command === '风格混合') return runStyleMix(cfg, params)
  if (command === '白模渲染') return runClay(cfg, params)
  if (['室内概念', '产品概念', '建筑概念'].includes(command)) return runConcept(cfg, params, command)
  return { ok: false, code: 'unknown_command', error: `未知收口命令：${command}` }
}
