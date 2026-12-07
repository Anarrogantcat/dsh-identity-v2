// 生成 Krea 2 主工作流（API 格式）。10 个出口共用一套主干，直接 POST /prompt 或在 ComfyUI 里 Load API JSON。
// 用法：node build-master.mjs [object_info.json]
// 口径（docs/workflows-krea2.md v2）：Krea2 / Krea2 turbo 底模；qwen3VLInstruct4bHeretic_v10 编码；
//   Rebalance-Pack 做看图（Krea2EncodeRebalance/EditRebalance 参考图，替代不支持的 IP-Adapter）；
//   depth-control-lora 走 Krea2LoraLoaderBlock（已复制进 models/loras）+ 深度图参考；
//   提示词不设 NSFW 过滤；LoRA 由 rgthree 五槽承接，插件侧按提示词替换槽位。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const oiPath = process.argv[2] || 'D:/tmp/comfy_object_info.json'
const oi = JSON.parse(fs.readFileSync(oiPath, 'utf8'))
const HERE = path.dirname(fileURLToPath(import.meta.url))

const BASE = 'Krea2RedMix3.0-fp8-scaled-ComfyUI.safetensors' // 用户指定默认底模
const BASE_NVFP4 = 'Krea2RedMix3.0-ComfyUI-nvfp4.safetensors'
const BASE_ANIME = 'krea2_turbo_anime_fp8_e4m3.safetensors'
const CLIP = 'qwen3VLInstruct4bHeretic_v10.safetensors'
const VAE = 'qwen_image_vae.safetensors'
const REF_DIR = 'D:\\tmp\\ui-preview\\draw-test2\\群-0' // 参考图目录（换自己的即可）
const SAMPLER = 'euler_ancestral'
const SCHEDULER = 'beta'
const W = 832
const H = 1216
const SEED = 2048

const LORA_REAL = [
  { lora: 'Detailer-KREA2.safetensors', strength: 1.75 },
  { lora: 'krea2-Cc-天魔-身材.safetensors', strength: 0.7 },
  { lora: 'krea2-Cc风情万种-风格.safetensors', strength: 1.0 },
  { lora: 'Krea2_TextFusion_Refusal_Reduction.safetensors', strength: 1.0 },
  { lora: 'photoreal_epoch_10e9.safetensors', strength: 0.4 },
]
const LORA_ANIME = [
  { lora: 'Detailer-KREA2.safetensors', strength: 1.75 },
  { lora: 'krea2-Cc-天魔-身材.safetensors', strength: 0.7 },
  { lora: 'krea2-Cc风情万种-风格.safetensors', strength: 1.0 },
  { lora: 'Krea2_TextFusion_Refusal_Reduction.safetensors', strength: 1.0 },
  { lora: 'Flat_anime_Krea_@.safetensors', strength: 0.6 },
]

const POS = 'A realistic photograph, 35mm lens, natural skin texture, soft window light, fine detail'
const NEG = ''
const POS_REF = 'Follow the person and outfit in the reference image exactly, natural expression, realistic photo, 35mm'
const POS_DEPTH = 'Match the reference depth layout: one person sitting, consistent pose and composition, natural photo'

function loraGroup(loras) {
  const inputs = {
    PowerLoraLoaderHeaderWidget: { type: 'PowerLoraLoaderHeaderWidget' },
    '➕ Add Lora': '',
    model: ['3', 0],
  }
  loras.forEach((l, i) => { inputs[`lora_${i + 1}`] = { on: true, lora: l.lora, strength: l.strength } })
  return { class_type: 'Power Lora Loader (rgthree)', inputs }
}

// 主干：底模 → 注意力后端 → LoRA 五槽 → 增强器 → 编码器（Rebalance 看图）→ latent
function trunk({ base = BASE, loras = LORA_REAL, w = W, h = H, pos = POS, neg = NEG, refImage = null, refTokens = 'high' } = {}) {
  const posInputs = { text: pos, clip: ['2', 0] }
  if (refImage) { posInputs.image1 = [String(refImage), 0]; posInputs.image1_tokens = refTokens }
  return {
    1: { class_type: 'UNETLoader', inputs: { unet_name: base, weight_dtype: 'default' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: CLIP, type: 'krea2', device: 'default' } },
    3: { class_type: 'ModelAttentionBackend', inputs: { attention: 'comfy kitchen attention', model: ['1', 0] } },
    4: { class_type: 'VAELoader', inputs: { vae_name: VAE } },
    5: loraGroup(loras),
    30: { class_type: 'Krea2T-Enhancer-Advanced', inputs: { enabled: true, strength: 1.0, text_scale: 1.05, debug: false, model: ['5', 0] } },
    6: { class_type: 'EmptySD3LatentImage', inputs: { width: w, height: h, batch_size: 1 } },
    7: { class_type: 'Krea2EncodeRebalance', inputs: posInputs },
    8: { class_type: 'Krea2EncodeRebalance', inputs: { text: neg, clip: ['2', 0] } },
  }
}

function tail(samplerId, decodeId, prefix) {
  return {
    [decodeId]: { class_type: 'VAEDecode', inputs: { samples: [String(samplerId), 0], vae: ['4', 0] } },
    [decodeId + 1]: { class_type: 'SaveImage', inputs: { filename_prefix: prefix, images: [String(decodeId), 0] } },
  }
}

function fast({ base = BASE, loras = LORA_REAL, prefix = 'krea2/master-fast' } = {}) {
  return {
    ...trunk({ base, loras }),
    9: { class_type: 'KSampler', inputs: { seed: SEED, steps: 4, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 1, model: ['30', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['6', 0] } },
    ...tail(9, 10, prefix),
  }
}

function fine({ base = BASE, loras = LORA_REAL, prefix = 'krea2/master-fine' } = {}) {
  return {
    ...trunk({ base, loras }),
    9: { class_type: 'KSamplerAdvanced', inputs: { add_noise: 'enable', noise_seed: SEED, steps: 8, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, start_at_step: 0, end_at_step: 8, return_with_leftover_noise: 'disable', model: ['30', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['6', 0] } },
    10: { class_type: 'LatentUpscaleBy', inputs: { upscale_method: 'bicubic', scale_by: 1.5, samples: ['9', 0] } },
    11: { class_type: 'KSampler', inputs: { seed: SEED, steps: 4, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 0.39, model: ['30', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['10', 0] } },
    ...tail(11, 12, prefix),
  }
}

function duo({ finePass = false } = {}) {
  const g = {
    ...trunk(),
    12: {
      class_type: 'Krea2TwoCharacterComposer',
      inputs: {
        model: ['30', 0], clip: ['2', 0], latent: ['6', 0],
        base_prompt: 'Two people sitting on a sofa in a warm-lit living room, one continuous background, realistic photo, 35mm',
        negative_prompt: '',
        character_1_trigger: '', character_1_prompt: 'a young woman with long dark hair, white knit sweater, sitting on the left, looking at the camera',
        character_1_lora: 'aigirls_krea2 V1.safetensors', character_1_strength: 0.8,
        character_2_trigger: '', character_2_prompt: 'a young man with short black hair, dark grey hoodie, sitting on the right, looking at her',
        character_2_lora: 'None', character_2_strength: 1,
        direction: 'Left / Right', character_1_percent: 50, separation: 'Balanced',
        boxes: '5, 10, 42, 85; 53, 10, 42, 85', lora_edge_softness: 0, base_strength: 1, preview_ratio: 'Auto',
      },
    },
    9: { class_type: 'KSampler', inputs: { seed: SEED, steps: finePass ? 8 : 6, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 1, model: ['12', 0], positive: ['12', 1], negative: ['12', 4], latent_image: ['12', 2] } },
  }
  if (!finePass) return { ...g, ...tail(9, 10, 'krea2/master-duo') }
  return {
    ...g,
    20: { class_type: 'LatentUpscaleBy', inputs: { upscale_method: 'bicubic', scale_by: 1.5, samples: ['9', 0] } },
    21: { class_type: 'KSampler', inputs: { seed: SEED, steps: 4, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 0.39, model: ['12', 0], positive: ['12', 1], negative: ['12', 4], latent_image: ['20', 0] } },
    22: { class_type: 'VAEDecode', inputs: { samples: ['21', 0], vae: ['4', 0] } },
    23: { class_type: 'SaveImage', inputs: { filename_prefix: 'krea2/master-duo-fine', images: ['22', 0] } },
  }
}

const LAYOUT = JSON.stringify({
  width: W, height: H,
  boxes: [
    { slot: 'red', bbox: [70, 210, 390, 900], z: 1 },
    { slot: 'blue', bbox: [450, 240, 790, 960], z: 2 },
    { slot: 'yellow', bbox: [330, 940, 520, 1130], z: 3 },
  ],
})

function scene() {
  return {
    ...trunk(),
    13: { class_type: 'Krea2ElementFramingV1Canvas', inputs: { width: W, height: H, preset: 'Custom', layout_data: LAYOUT, camera_data: '{"iso":"","shutter":"","aperture":"","focal_length":""}', grid_mode: 'Thirds', ui_language: 'Auto', camera_set_data: '{"sets":[],"selected":""}', canvas_preset_data: '{"sets":[],"selected":""}' } },
    14: {
      class_type: 'Krea2ElementFramingV1Prompt',
      inputs: {
        scene: 'A quiet cafe by the window in late afternoon, warm sunlight, shallow depth of field, realistic photo',
        background: 'blurred street view outside the window, wooden table, two coffee cups',
        red_prompt: 'a young woman with long dark hair in a white knit sweater, sitting at the left side of the table',
        blue_prompt: 'a young man in a dark grey hoodie, sitting opposite her, holding a coffee cup',
        yellow_prompt: 'a ceramic cup with latte art on the table', green_prompt: '', magenta_prompt: '',
        red_type: 'obj', blue_type: 'obj', yellow_type: 'obj', green_type: 'obj', magenta_type: 'obj',
        prompt_ui_data: '',
        red_framing: 'Auto', blue_framing: 'Auto', yellow_framing: 'Auto', green_framing: 'Auto', magenta_framing: 'Auto',
        red_angle: 'Auto', blue_angle: 'Auto', yellow_angle: 'Auto', green_angle: 'Auto', magenta_angle: 'Auto',
      },
    },
    15: { class_type: 'Krea2ElementJSONExportV1', inputs: { framing_data: ['13', 0], prompt_ui_data: ['14', 0], bbox_mode: 'normalized_1000', output_format: 'compact', output_mode: 'json_with_safety_hint', skip_empty: true, auto_position_hint: true } },
    7: { class_type: 'Krea2EncodeRebalance', inputs: { text: ['15', 0], clip: ['2', 0] } },
    9: { class_type: 'KSampler', inputs: { seed: SEED, steps: 8, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 1, model: ['30', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['6', 0] } },
    ...tail(9, 10, 'krea2/master-scene'),
  }
}

// 参考图：Krea2EncodeRebalance 把参考图编进 conditioning（Krea2 的 IP-Adapter 替代）
function reference() {
  return {
    ...trunk({ pos: POS_REF, refImage: 40 }),
    40: { class_type: 'LoadImages', inputs: { directory_path: REF_DIR, start_index: 0, cap: 1 } },
    9: { class_type: 'KSampler', inputs: { seed: SEED, steps: 6, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 1, model: ['30', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['6', 0] } },
    ...tail(9, 10, 'krea2/master-reference'),
  }
}

// 深度控制：depth-control-lora（模型 LoRA）+ 深度图参考（Krea2EditRebalance）
function depth() {
  const graph = trunk()
  const lora = {
    class_type: 'Krea2LoraLoaderBlock',
    inputs: {
      model: ['5', 0], lora_name: 'depth-control-lora.safetensors', strength: 0.8,
      first: 1, tmlp: 1, txtmlp: 1, tproj: 1, txtfusion_layerwise_blocks_0: 1, txtfusion_layerwise_blocks_1: 1,
      txtfusion_projector: 1, txtfusion_refiner_blocks_0: 1, txtfusion_refiner_blocks_1: 1,
      last: 1, scan_json: '{}',
    },
  }
  for (let i = 0; i < 28; i++) lora.inputs[`blocks_${i}`] = 1
  return {
    ...graph,
    31: lora,
    40: { class_type: 'LoadImages', inputs: { directory_path: REF_DIR, start_index: 0, cap: 1 } },
    41: { class_type: 'DepthAnythingV2Preprocessor', inputs: { image: ['40', 0], ckpt_name: 'depth_anything_v2_vits.pth', resolution: 1024 } },
    7: { class_type: 'Krea2EditRebalance', inputs: { text: POS_DEPTH, clip: ['2', 0], steering: 0.6, layer_multiplier: 1.0, enable_step: true, image1: ['41', 0], image1_tokens: 'high' } },
    9: { class_type: 'KSampler', inputs: { seed: SEED, steps: 6, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 1, model: ['31', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['6', 0] } },
    ...tail(9, 10, 'krea2/master-depth'),
  }
}

function img2img() {
  return {
    ...trunk(),
    40: { class_type: 'LoadImage', inputs: { image: '1image.png' } },
    41: { class_type: 'VAEEncode', inputs: { pixels: ['40', 0], vae: ['4', 0] } },
    9: { class_type: 'KSampler', inputs: { seed: SEED, steps: 6, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 0.45, model: ['30', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['41', 0] } },
    ...tail(9, 10, 'krea2/master-img2img'),
  }
}

// ---------------------------------------------------------------- 校验
function enumsOf(def, key) {
  const spec = def?.input?.required?.[key] || def?.input?.optional?.[key]
  const type = Array.isArray(spec) ? spec[0] : spec?.type
  return Array.isArray(type) ? type : null
}
const DYNAMIC = new Set(['Power Lora Loader (rgthree)', 'FRED_AutoLoraLoader_Dynamic'])

function validate(name, graph) {
  const errs = []
  for (const [id, node] of Object.entries(graph)) {
    const def = oi[node.class_type]
    if (!def) { errs.push(`${name}#${id} 未知 class_type: ${node.class_type}`); continue }
    const req = Object.keys(def.input.required || {})
    for (const k of req) if (!(k in node.inputs)) errs.push(`${name}#${id} 缺必填 ${k}`)
    for (const [k, v] of Object.entries(node.inputs)) {
      const isLink = Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && Number.isFinite(Number(v[1]))
      if (isLink) {
        const [src, slot] = v
        const srcNode = graph[src]
        if (!srcNode) { errs.push(`${name}#${id}.${k} 连线指向不存在的节点 ${src}`); continue }
        const outs = oi[srcNode.class_type]?.output
        if (!Array.isArray(outs) || slot >= outs.length) errs.push(`${name}#${id}.${k} 输出槽 ${slot} 越界（${srcNode.class_type} 有 ${outs?.length ?? 0} 个输出）`)
      } else if (typeof v !== 'object') {
        const en = enumsOf(def, k)
        if (en && !en.includes(v)) errs.push(`${name}#${id}.${k} 取值 ${JSON.stringify(v)} 不在枚举里`)
      }
    }
    const known = new Set([...req, ...Object.keys(def.input.optional || {})])
    if (!DYNAMIC.has(node.class_type)) for (const k of Object.keys(node.inputs)) if (!known.has(k)) errs.push(`${name}#${id} 多出不存在的输入 ${k}`)
  }
  return errs
}

const outputs = {
  'krea2_master_fast.json': fast(),
  'krea2_master_fast_nvfp4.json': fast({ base: BASE_NVFP4, prefix: 'krea2/master-fast-nvfp4' }),
  'krea2_master_fine.json': fine(),
  'krea2_master_anime.json': fine({ base: BASE_ANIME, loras: LORA_ANIME, prefix: 'krea2/master-anime' }),
  'krea2_master_duo.json': duo(),
  'krea2_master_duo_fine.json': duo({ finePass: true }),
  'krea2_master_scene.json': scene(),
  'krea2_master_img2img.json': img2img(),
  'krea2_master_reference.json': reference(),
  'krea2_master_depth.json': depth(),
}

let bad = 0
for (const [file, graph] of Object.entries(outputs)) {
  const errs = validate(file, graph)
  if (errs.length) { bad += errs.length; console.log(`✗ ${file}`); errs.slice(0, 12).forEach((e) => console.log('   ', e)) }
  else { fs.writeFileSync(path.join(HERE, file), JSON.stringify(graph, null, 2) + '\n', 'utf8'); console.log(`✓ ${file}  ${Object.keys(graph).length} 节点`) }
}
console.log(bad ? `\n共 ${bad} 处错误。` : '\n全部校验通过。')
process.exit(bad ? 1 : 0)
