/**
 * P3 控制类专用出口（SD15 专用）：
 *   #线稿上色 <描述>  —— 草图/线稿直接进 SD15 lineart ControlNet 上色；
 *   #边缘锁 <描述>    —— 原图 → Canny 边缘 → SD15 canny ControlNet 锁结构；
 *   #区域 左描述 | 右描述 [| 公共场景] —— Impact RegionalSampler 分区提示。
 * 不冒充 Krea2/MOSS 的 ControlNet；所有任务仍走共享队列/落盘/历史。
 */
import path from 'node:path'
import crypto from 'node:crypto'
import { readImageDims } from './draw.js'
import { uploadComfy, runComfyJob } from './drawEdit.js'
import { resolveImages } from './drawEdit.js'

const DEFAULT_COMFY = 'http://127.0.0.1:8188'
const SD15_NEG = 'lowres, bad anatomy, bad hands, text, error, worst quality, low quality, deformed, extra limbs'

function serviceUrl(cfg) {
  return String(cfg?.draw?.serviceUrl ?? DEFAULT_COMFY).replace(/\/+$/, '')
}

function scaledDims(w, h, longEdge = 768) {
  const k = Math.min(1, longEdge / Math.max(w, h))
  return {
    width: Math.max(256, Math.round((w * k) / 16) * 16),
    height: Math.max(256, Math.round((h * k) / 16) * 16),
  }
}

export function buildSd15ControlWorkflow({ sourceName, kind = 'lineart', prompt, negative = SD15_NEG, width, height, sourceDims, seed = 1, prefix, lowThreshold = 100, highThreshold = 200, strength = 1 }) {
  const wf = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'anything-v5-PrtRE.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: `masterpiece, best quality, anime illustration, ${prompt}`, clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['1', 1] } },
    4: { class_type: 'LoadImage', inputs: { image: sourceName } },
    7: { class_type: 'ControlNetLoader', inputs: { control_net_name: kind === 'canny' ? 'control_v11p_sd15_canny_fp16.safetensors' : 'control_v11p_sd15_lineart_fp16.safetensors' } },
    9: { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    10: { class_type: 'KSampler', inputs: { seed: Math.floor(Number(seed) || 1), steps: 24, cfg: 7, sampler_name: 'dpmpp_2m', scheduler: 'karras', denoise: 1, model: ['1', 0], positive: ['8', 0], negative: ['8', 1], latent_image: ['9', 0] } },
    11: { class_type: 'VAEDecode', inputs: { samples: ['10', 0], vae: ['1', 2] } },
    12: { class_type: 'SaveImage', inputs: { images: ['11', 0], filename_prefix: prefix || `dsw/sd15-${kind}` } },
  }
  let imageRef = ['4', 0]
  if (sourceDims && (sourceDims.width !== width || sourceDims.height !== height)) {
    wf[15] = { class_type: 'ImageScale', inputs: { image: ['4', 0], upscale_method: 'lanczos', width, height, crop: 'disabled' } }
    imageRef = ['15', 0]
  }
  const controlRef = kind === 'canny'
    ? (wf[5] = { class_type: 'CannyEdgePreprocessor', inputs: { image: imageRef, low_threshold: lowThreshold, high_threshold: highThreshold, resolution: Math.max(width, height) } }, ['5', 0])
    : imageRef
  wf[8] = { class_type: 'ControlNetApplyAdvanced', inputs: { positive: ['2', 0], negative: ['3', 0], control_net: ['7', 0], image: controlRef, strength, start_percent: 0, end_percent: 1, vae: ['1', 2] } }
  return wf
}

async function runControl(kind, cfg, params) {
  const args = String(params?.text ?? '').trim()
  if (!args) return { ok: false, code: 'bad_request', error: `用法：#${kind === 'canny' ? '边缘锁' : '线稿上色'} <描述>（带一张${kind === 'canny' ? '参考原图' : '线稿/草图'}）；仅 SD15 专用` }
  const images = await resolveImages(params)
  if (!images[0]) return { ok: false, code: 'need_image', error: `${kind === 'canny' ? '#边缘锁' : '#线稿上色'} 要带一张${kind === 'canny' ? '参考原图' : '线稿图'}（仅 SD15 专用）` }
  const dims = readImageDims(images[0])
  if (!dims) return { ok: false, code: 'need_images', error: '读不到原图尺寸（只支持 PNG/JPEG）' }
  const target = scaledDims(dims.width, dims.height)
  let srcName
  try { srcName = await uploadComfy(serviceUrl(cfg), images[0], `sd15-${kind}`) } catch (err) { return { ok: false, code: 'upload', error: String(err?.message ?? err) } }
  const seed = Math.floor(Math.random() * 1e12) + 1
  const workflow = buildSd15ControlWorkflow({ sourceName: srcName, kind, prompt: args, width: target.width, height: target.height, sourceDims: dims, seed })
  return runComfyJob({ workflow, cfg, params, command: kind === 'canny' ? '边缘锁' : '线稿上色', engine: 'sd15', branch: kind, prompt: args, request: `#${kind === 'canny' ? '边缘锁' : '线稿上色'} ${args}`, seed, width: target.width, height: target.height, planExtra: { controlnet: kind === 'canny' ? 'control_v11p_sd15_canny_fp16' : 'control_v11p_sd15_lineart_fp16', engineScope: 'sd15-only' } })
}

export function parseRegionArgs(args = '') {
  const parts = String(args ?? '').split(/[|｜]/).map((x) => x.trim())
  if (parts.length < 2 || !parts[0] || !parts[1]) return { ok: false, error: '用法：#区域 <左区描述> | <右区描述> [| 公共场景描述]（SD15 专用）' }
  return { ok: true, left: parts[0], right: parts[1], base: parts[2] || 'studio product photograph, two subjects side by side on a clean table, soft even lighting', extra: parts.slice(3) }
}

export function buildRegionalWorkflow({ left, right, base, seed = 180001, prefix = 'dsw/regional-sd15' }) {
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'anything-v5-PrtRE.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: base, clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'text, watermark, lowres, bad quality, blurry', clip: ['1', 1] } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: left, clip: ['1', 1] } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: right, clip: ['1', 1] } },
    6: { class_type: 'SolidMask', inputs: { value: 1, width: 256, height: 512 } },
    7: { class_type: 'SolidMask', inputs: { value: 0, width: 512, height: 512 } },
    8: { class_type: 'MaskComposite', inputs: { destination: ['7', 0], source: ['6', 0], x: 0, y: 0, operation: 'add' } },
    9: { class_type: 'MaskComposite', inputs: { destination: ['7', 0], source: ['6', 0], x: 256, y: 0, operation: 'add' } },
    14: { class_type: 'ToBasicPipe', inputs: { model: ['1', 0], clip: ['1', 1], vae: ['1', 2], positive: ['2', 0], negative: ['3', 0] } },
    15: { class_type: 'ToBasicPipe', inputs: { model: ['1', 0], clip: ['1', 1], vae: ['1', 2], positive: ['4', 0], negative: ['3', 0] } },
    16: { class_type: 'ToBasicPipe', inputs: { model: ['1', 0], clip: ['1', 1], vae: ['1', 2], positive: ['5', 0], negative: ['3', 0] } },
    17: { class_type: 'KSamplerAdvancedProvider', inputs: { cfg: 7, sampler_name: 'dpmpp_2m', scheduler: 'karras', sigma_factor: 1, basic_pipe: ['14', 0] } },
    18: { class_type: 'KSamplerAdvancedProvider', inputs: { cfg: 7, sampler_name: 'dpmpp_2m', scheduler: 'karras', sigma_factor: 1, basic_pipe: ['15', 0] } },
    19: { class_type: 'KSamplerAdvancedProvider', inputs: { cfg: 7, sampler_name: 'dpmpp_2m', scheduler: 'karras', sigma_factor: 1, basic_pipe: ['16', 0] } },
    20: { class_type: 'RegionalPrompt', inputs: { mask: ['8', 0], advanced_sampler: ['18', 0] } },
    21: { class_type: 'RegionalPrompt', inputs: { mask: ['9', 0], advanced_sampler: ['19', 0] } },
    22: { class_type: 'CombineRegionalPrompts', inputs: { regional_prompts1: ['20', 0], regional_prompts2: ['21', 0] } },
    24: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    25: { class_type: 'RegionalSampler', inputs: { seed: Math.floor(Number(seed) || 180001), seed_2nd: 0, seed_2nd_mode: 'ignore', steps: 20, base_only_steps: 2, denoise: 1, samples: ['24', 0], base_sampler: ['17', 0], regional_prompts: ['22', 0], overlap_factor: 10, restore_latent: true, additional_mode: 'DISABLE', additional_sampler: 'AUTO', additional_sigma_ratio: 0.3 } },
    26: { class_type: 'VAEDecode', inputs: { samples: ['25', 0], vae: ['1', 2] } },
    23: { class_type: 'SaveImage', inputs: { images: ['26', 0], filename_prefix: prefix } },
  }
}

export function buildRegionWorkflowFromArgs(args) {
  const parsed = parseRegionArgs(args)
  if (!parsed.ok) return parsed
  return { ok: true, ...parsed, workflow: buildRegionalWorkflow(parsed) }
}

async function runRegion(cfg, params) {
  const parsed = buildRegionWorkflowFromArgs(params?.text ?? '')
  if (!parsed.ok) return { ok: false, code: 'bad_request', error: parsed.error }
  const seed = Math.floor(Math.random() * 1e12) + 1
  const workflow = buildRegionalWorkflow({ ...parsed, seed })
  return runComfyJob({ workflow, cfg, params, command: '区域', engine: 'sd15', branch: 'regional', prompt: `${parsed.left} | ${parsed.right} | ${parsed.base}`, request: `#区域 ${params?.text ?? ''}`, seed, width: 512, height: 512, planExtra: { regional: true, regions: [{ side: 'left', prompt: parsed.left }, { side: 'right', prompt: parsed.right }], basePrompt: parsed.base, engineScope: 'sd15-only' } })
}

export async function runControlCommand(command, cfg, params) {
  if (command === '线稿上色') return runControl('lineart', cfg, params)
  if (command === '边缘锁') return runControl('canny', cfg, params)
  if (command === '区域') return runRegion(cfg, params)
  return { ok: false, code: 'unknown_command', error: `未知控制命令：${command}` }
}
