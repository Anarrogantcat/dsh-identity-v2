/**
 * P3 群像/主次景深：
 *   #群像 2|3|4|5 <公共场景> | <角色1> | ... —— 2–3 用 Krea2 Composer，4–5 用 Element Framing BBOX；
 *   #主次景深 <场景> | <前景角色> | <后景角色> —— 双人 Composer Free boxes + 浅景深提示；
 *   #街景群像 2|3 ... —— 同上群像入口，公共场景补充“真实街道/路人背景”。
 * 真实结构控制由 Composer/BBOX 节点承担，不是纯文本占位；所有任务走共享队列/落盘/历史。
 */
import crypto from 'node:crypto'
import { runComfyJob } from './drawEdit.js'

// 与 assets/comfyui/krea2_master_duo.json 一致的本地 Krea2 栈（P0 真机验证过的组合）。
const LORA_NODE = {
  class_type: 'Power Lora Loader (rgthree)',
  inputs: {
    PowerLoraLoaderHeaderWidget: { type: 'PowerLoraLoaderHeaderWidget' },
    '➕ Add Lora': '',
    model: ['3', 0],
    lora_1: { on: true, lora: 'Detailer-KREA2.safetensors', strength: 1.75 },
    lora_2: { on: true, lora: 'krea2-Cc-天魔-身材.safetensors', strength: 0.7 },
    lora_3: { on: true, lora: 'krea2-Cc风情万种-风格.safetensors', strength: 1 },
    lora_4: { on: true, lora: 'Krea2_TextFusion_Refusal_Reduction.safetensors', strength: 1 },
    lora_5: { on: true, lora: 'photoreal_epoch_10e9.safetensors', strength: 0.4 },
  },
}
const ENH_NODE = {
  class_type: 'Krea2T-Enhancer-Advanced',
  inputs: { enabled: true, strength: 1, text_scale: 1.05, debug: false, model: ['5', 0] },
}

function kreaBase(width, height) {
  return {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'Krea2RedMix3.0-fp8-scaled-ComfyUI.safetensors', weight_dtype: 'default' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3VLInstruct4bHeretic_v10.safetensors', type: 'krea2', device: 'default' } },
    3: { class_type: 'ModelAttentionBackend', inputs: { attention: 'comfy kitchen attention', model: ['1', 0] } },
    4: { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
    5: structuredClone(LORA_NODE),
    6: { class_type: 'EmptySD3LatentImage', inputs: { width, height, batch_size: 1 } },
    30: structuredClone(ENH_NODE),
  }
}

export function parseCrowdArgs(args = '') {
  const raw = String(args ?? '').trim()
  const m = /^([2-5])\s+([\s\S]+)$/.exec(raw)
  if (!m) return { ok: false, error: '用法：#群像 2|3|4|5 <公共场景> | <角色1> | <角色2> ...（用 | 分隔，共 N+1 段）' }
  const count = Number(m[1])
  const parts = m[2].split(/[|｜]/).map((x) => x.trim())
  if (parts.length !== count + 1 || parts.some((x) => !x)) return { ok: false, error: `群像 ${count} 人需要 ${count + 1} 段：1 段公共场景 + ${count} 段角色描述，用 | 分隔` }
  return { ok: true, count, scene: parts[0], characters: parts.slice(1) }
}

export function parseLeadDepthArgs(args = '') {
  const parts = String(args ?? '').split(/[|｜]/).map((x) => x.trim())
  if (parts.length !== 3 || parts.some((x) => !x)) return { ok: false, error: '用法：#主次景深 <场景> | <前景主角> | <后景配角>（用 | 分隔）' }
  return { ok: true, scene: parts[0], foreground: parts[1], background: parts[2] }
}

export function buildComposerWorkflow({ count = 2, scene, characters = [], width = 768, height = 1024, seed = 1, prefix, freeDepth = false }) {
  if (![2, 3].includes(count)) throw new Error('Composer 只支持 2/3 人')
  const wf = kreaBase(width, height)
  const prompts = characters.map((x) => String(x ?? '').trim())
  const common = {
    model: ['30', 0], clip: ['2', 0], latent: ['6', 0],
    base_prompt: String(scene ?? ''), negative_prompt: '',
    character_1_trigger: '', character_1_prompt: prompts[0] || '', character_1_lora: 'None', character_1_strength: 1,
    character_2_trigger: '', character_2_prompt: prompts[1] || '', character_2_lora: 'None', character_2_strength: 1,
    direction: freeDepth ? 'Free boxes' : 'Left / Right', separation: freeDepth ? 'Balanced' : 'Balanced',
  }
  if (count === 2) {
    wf[12] = { class_type: 'Krea2TwoCharacterComposer', inputs: {
      ...common,
      character_1_percent: freeDepth ? 55 : 50,
      boxes: freeDepth ? '4, 8, 48, 90; 62, 34, 30, 50' : '5, 10, 42, 85; 53, 10, 42, 85',
      lora_edge_softness: 0, base_strength: 1, preview_ratio: 'Auto',
    } }
  } else {
    wf[12] = { class_type: 'Krea2ThreeCharacterComposer', inputs: {
      ...common,
      character_3_trigger: '', character_3_prompt: prompts[2] || '', character_3_lora: 'None', character_3_strength: 1,
      character_1_percent: 33, character_2_percent: 33,
    } }
  }
  wf[9] = { class_type: 'KSampler', inputs: { seed: Math.floor(Number(seed) || 1), steps: 6, cfg: 1, sampler_name: 'euler_ancestral', scheduler: 'beta', denoise: 1, model: ['12', 0], positive: ['12', 1], negative: ['12', 4], latent_image: ['12', 2] } }
  wf[10] = { class_type: 'VAEDecode', inputs: { samples: ['9', 0], vae: ['4', 0] } }
  wf[11] = { class_type: 'SaveImage', inputs: { images: ['10', 0], filename_prefix: prefix || `dsw/crowd-${count}` } }
  return wf
}

export function buildBboxCrowdWorkflow({ count = 5, scene, characters = [], seed = 1, prefix = 'dsw/crowd-bbox' }) {
  if (![4, 5].includes(count)) throw new Error('BBOX 路线支持 4/5 人')
  const slots = ['red', 'blue', 'yellow', 'green', 'magenta']
  const w = 1536, h = 1024
  const wf = kreaBase(w, h)
  const boxes = Array.from({ length: count }, (_, i) => {
    const start = 0.02 + i * (0.96 / count)
    return { slot: slots[i], z: i + 1, nx1: start + 0.004, ny1: 0.08, nx2: start + (0.96 / count) - 0.004, ny2: 0.97 }
  })
  const layout = JSON.stringify({ width: w, height: h, boxes })
  const promptInputs = {
    scene: `A wide group portrait photograph of exactly ${count} distinct adult people standing in a row, all faces clearly separated and fully visible, full upper bodies, natural friendly expressions, realistic photo, 35mm. ${String(scene ?? '')}`,
    background: '干净清晰的画面背景，与公共场景一致，不出现多余人物、文字或水印',
  }
  for (let i = 0; i < 5; i++) {
    promptInputs[`${slots[i]}_prompt`] = characters[i] ? `${characters[i]}, person ${i + 1} from the left` : ''
    promptInputs[`${slots[i]}_type`] = 'obj'
    promptInputs[`${slots[i]}_framing`] = 'Upper body'
    promptInputs[`${slots[i]}_angle`] = 'Front view'
  }
  workflowNodes(wf, w, h, layout, promptInputs)
  wf[9].inputs.seed = Math.floor(Number(seed) || 1)
  wf[11].inputs.filename_prefix = prefix
  return wf
}

function workflowNodes(wf, w, h, layout, promptInputs) {
  wf[20] = { class_type: 'Krea2ElementFramingV1Canvas', inputs: { width: w, height: h, preset: '1536 x 1024', layout_data: layout, camera_data: '{"iso":"","shutter":"","aperture":"","focal_length":""}', grid_mode: 'Off', ui_language: 'English', camera_set_data: '{"sets":[],"selected":""}', canvas_preset_data: '{"sets":[],"selected":""}' } }
  wf[21] = { class_type: 'Krea2ElementFramingV1Prompt', inputs: { ...promptInputs, prompt_ui_data: '' } }
  wf[22] = { class_type: 'Krea2ElementJSONExportV1', inputs: { framing_data: ['20', 0], prompt_ui_data: ['21', 0], bbox_mode: 'normalized_1000', output_format: 'compact', output_mode: 'pure_json', skip_empty: true, auto_position_hint: true } }
  wf[7] = { class_type: 'Krea2EncodeRebalance', inputs: { text: ['22', 0], clip: ['2', 0] } }
  wf[8] = { class_type: 'Krea2EncodeRebalance', inputs: { text: '', clip: ['2', 0] } }
  wf[9] = { class_type: 'KSampler', inputs: { seed: 1, steps: 6, cfg: 1, sampler_name: 'euler_ancestral', scheduler: 'beta', denoise: 1, model: ['30', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['6', 0] } }
  wf[10] = { class_type: 'VAEDecode', inputs: { samples: ['9', 0], vae: ['4', 0] } }
  wf[11] = { class_type: 'SaveImage', inputs: { images: ['10', 0], filename_prefix: 'dsw/crowd-bbox' } }
}

async function runGeneric({ cfg, params, command, width, height, prompt, workflow, extra }) {
  const seed = Math.floor(Math.random() * 1e12) + 1
  if (workflow.__seed) workflow[workflow.__seed[0]].inputs[workflow.__seed[1]] = seed
  delete workflow.__seed
  return runComfyJob({ workflow, cfg, params, command, engine: 'krea2', branch: command === '主次景深' ? 'lead-depth' : command === '街景群像' ? 'street-crowd' : 'crowd', prompt, request: `#${command} ${params?.text ?? ''}`, seed, width, height, planExtra: extra })
}

export async function runCrowdCommand(command, cfg, params) {
  const raw = String(params?.text ?? '').trim()
  if (command === '主次景深') {
    const p = parseLeadDepthArgs(raw)
    if (!p.ok) return { ok: false, code: 'bad_request', error: p.error }
    const scene = `${p.scene}。电影级主次景深：前景主角清晰锐利、占据画面左侧大部分，后景配角在右侧远处、身形较小并自然虚化，浅景深，主体与背景层次分明，真实摄影，35mm`
    const chars = [`${p.foreground}，前景主角，近景，清晰对焦，细节丰富`, `${p.background}，后景配角，远处，较小身影，自然虚化`]
    const workflow = buildComposerWorkflow({ count: 2, scene, characters: chars, width: 1024, height: 768, prefix: 'dsw/lead-depth', freeDepth: true })
    workflow.__seed = ['9', 'seed']
    const seed = Math.floor(Math.random() * 1e12) + 1
    workflow[9].inputs.seed = seed
    delete workflow.__seed
    return runComfyJob({ workflow, cfg, params, command, engine: 'krea2', branch: 'lead-depth', prompt: scene, request: `#${command} ${raw}`, seed, width: 1024, height: 768, planExtra: { composer: 'Krea2TwoCharacterComposer', direction: 'Free boxes', depthStyle: 'shallow-dof' } })
  }
  const p = parseCrowdArgs(raw)
  if (!p.ok) return { ok: false, code: 'bad_request', error: p.error }
  const isStreet = command === '街景群像'
  const scene = isStreet
    ? `街头群像摄影，繁华城市街道上真实行人/路人作为背景环境，前景主要人物清晰，电影感街拍纪实，35mm。${p.scene}`
    : p.scene
  const prefix = isStreet ? 'dsw/street-crowd' : `dsw/crowd-${p.count}`
  const seed = Math.floor(Math.random() * 1e12) + 1
  let workflow, width, height, planExtra
  if (p.count <= 3) {
    width = 768; height = 1024
    workflow = buildComposerWorkflow({ count: p.count, scene, characters: p.characters, width, height, seed, prefix })
    planExtra = { composer: p.count === 2 ? 'Krea2TwoCharacterComposer' : 'Krea2ThreeCharacterComposer', people: p.count, street: isStreet }
  } else {
    width = 1536; height = 1024
    workflow = buildBboxCrowdWorkflow({ count: p.count, scene, characters: p.characters, seed, prefix })
    planExtra = { composer: 'Krea2ElementFramingV1', people: p.count, street: isStreet }
  }
  return runComfyJob({ workflow, cfg, params, command, engine: 'krea2', branch: isStreet ? 'street-crowd' : 'crowd', prompt: scene, request: `#${command} ${raw}`, seed, width, height, planExtra })
}
