// 生成 Krea 2 主工作流的五个分支文件（API 格式，可直接拖进 ComfyUI 转成图，也可由插件 POST）。
// 用法：node build-master.mjs <object_info.json 路径>
// 校验：每个节点的 class_type 必须存在、必填输入必须齐全、连线必须指向存在的节点与输出、枚举值必须在列表里。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const oiPath = process.argv[2] || path.join(process.env.TEMP, 'comfy_object_info.json');
const oi = JSON.parse(fs.readFileSync(oiPath, 'utf8'));
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- 主干常量
const BASE = 'Krea2RedMix3.0-fp8-scaled-ComfyUI.safetensors';
const BASE_ANIME = 'krea2_turbo_anime_fp8_e4m3.safetensors';
const CLIP = 'qwen3vl_4b_fp8_scaled.safetensors';
const VAE = 'qwen_image_vae.safetensors';
const SAMPLER = 'euler_ancestral';
const SCHEDULER = 'beta';
const W = 832, H = 1216, SEED = 1024;

// 默认 LoRA 组（写实/通用）。动漫档整组关。
const LORA_DEFAULT = [
  { lora: 'Detailer-KREA2.safetensors', strength: 1.75 },
  { lora: 'krea2-Cc-天魔-身材.safetensors', strength: 0.7 },
  { lora: 'krea2-Cc风情万种-风格.safetensors', strength: 1.0 },
  { lora: 'Krea2_TextFusion_Refusal_Reduction.safetensors', strength: 1.0 },
  { lora: 'photoreal_epoch_10e9.safetensors', strength: 0.4 },
];
const LORA_ANIME = [
  { lora: 'Detailer-KREA2.safetensors', strength: 1.75 },
  { lora: 'krea2-Cc-天魔-身材.safetensors', strength: 0.7 },
  { lora: 'krea2-Cc风情万种-风格.safetensors', strength: 1.0 },
  { lora: 'Krea2_TextFusion_Refusal_Reduction.safetensors', strength: 1.0 },
  { lora: 'Flat_anime_Krea_@.safetensors', strength: 0.6 },
];

const POS_DEFAULT = 'A realistic photograph, 35mm lens, natural skin texture, soft window light, fine detail';
const NEG_DEFAULT = '';

function loraLoader(loras) {
  const inputs = {
    PowerLoraLoaderHeaderWidget: { type: 'PowerLoraLoaderHeaderWidget' },
    '➕ Add Lora': '',
    model: ['3', 0],
  };
  loras.forEach((l, i) => { inputs[`lora_${i + 1}`] = { on: true, lora: l.lora, strength: l.strength }; });
  return { class_type: 'Power Lora Loader (rgthree)', inputs };
}

// 共同头部：底模 + 文本编码器 + 注意力后端 + VAE + LoRA + 空 latent
// 空 latent 用 EmptySD3LatentImage：Krea 2 是 16 通道 latent，Two Character Composer 会硬校验；
// EmptyLatentImage 出的是 4 通道 SD 结构，能跑但组合器直接拒（实测 ValueError）。
function trunk({ base = BASE, loras = LORA_DEFAULT, w = W, h = H } = {}) {
  return {
    1: { class_type: 'UNETLoader', inputs: { unet_name: base, weight_dtype: 'default' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: CLIP, type: 'krea2', device: 'default' } },
    3: { class_type: 'ModelAttentionBackend', inputs: { attention: 'comfy kitchen attention', model: ['1', 0] } },
    4: { class_type: 'VAELoader', inputs: { vae_name: VAE } },
    5: loraLoader(loras),
    6: { class_type: 'EmptySD3LatentImage', inputs: { width: w, height: h, batch_size: 1 } },
  };
}

function tail({ samplerId, decodeId, prefix }) {
  return {
    [decodeId]: { class_type: 'VAEDecode', inputs: { samples: [String(samplerId), 0], vae: ['4', 0] } },
    [decodeId + 1]: { class_type: 'SaveImage', inputs: { filename_prefix: prefix, images: [String(decodeId), 0] } },
  };
}

// ---------------------------------------------------------------- T1 极速：4 步单次
function fast() {
  return {
    ...trunk(),
    7: { class_type: 'CLIPTextEncode', inputs: { text: POS_DEFAULT, clip: ['2', 0] } },
    8: { class_type: 'CLIPTextEncode', inputs: { text: NEG_DEFAULT, clip: ['2', 0] } },
    9: {
      class_type: 'KSampler',
      inputs: {
        seed: SEED, steps: 4, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 1,
        model: ['5', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['6', 0],
      },
    },
    ...tail({ samplerId: 9, decodeId: 10, prefix: 'krea2/master-fast' }),
  };
}

// ---------------------------------------------------------------- T1 精细：8 步 → 1.5x → 4 步 0.39
function fine({ base = BASE, loras = LORA_DEFAULT, prefix = 'krea2/master-fine' } = {}) {
  return {
    ...trunk({ base, loras }),
    7: { class_type: 'CLIPTextEncode', inputs: { text: POS_DEFAULT, clip: ['2', 0] } },
    8: { class_type: 'CLIPTextEncode', inputs: { text: NEG_DEFAULT, clip: ['2', 0] } },
    9: {
      class_type: 'KSamplerAdvanced',
      inputs: {
        add_noise: 'enable', noise_seed: SEED, steps: 8, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER,
        start_at_step: 0, end_at_step: 8, return_with_leftover_noise: 'disable',
        model: ['5', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['6', 0],
      },
    },
    10: { class_type: 'LatentUpscaleBy', inputs: { upscale_method: 'bicubic', scale_by: 1.5, samples: ['9', 0] } },
    11: {
      class_type: 'KSampler',
      inputs: {
        seed: SEED, steps: 4, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 0.39,
        model: ['5', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['10', 0],
      },
    },
    ...tail({ samplerId: 11, decodeId: 12, prefix }),
  };
}

// ---------------------------------------------------------------- T2 双角色：区域 LoRA（Two Character Composer）
function duo() {
  return {
    ...trunk(),
    12: {
      class_type: 'Krea2TwoCharacterComposer',
      inputs: {
        model: ['5', 0], clip: ['2', 0], latent: ['6', 0],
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
    9: {
      class_type: 'KSampler',
      inputs: {
        seed: SEED, steps: 8, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 1,
        model: ['12', 0], positive: ['12', 1], negative: ['12', 4], latent_image: ['12', 2],
      },
    },
    ...tail({ samplerId: 9, decodeId: 10, prefix: 'krea2/master-duo' }),
  };
}

// ---------------------------------------------------------------- T3 文字/BBox 场景：BBOX Prompter Suite
const LAYOUT = JSON.stringify({
  width: W, height: H,
  boxes: [
    { slot: 'red', bbox: [70, 210, 390, 900], z: 1 },
    { slot: 'blue', bbox: [450, 240, 790, 960], z: 2 },
    { slot: 'yellow', bbox: [330, 940, 520, 1130], z: 3 },
  ],
});

function scene() {
  return {
    ...trunk(),
    13: {
      class_type: 'Krea2ElementFramingV1Canvas',
      inputs: {
        width: W, height: H, preset: 'Custom', layout_data: LAYOUT,
        camera_data: '{"iso":"","shutter":"","aperture":"","focal_length":""}',
        grid_mode: 'Thirds', ui_language: 'Auto',
        camera_set_data: '{"sets":[],"selected":""}', canvas_preset_data: '{"sets":[],"selected":""}',
      },
    },
    14: {
      class_type: 'Krea2ElementFramingV1Prompt',
      inputs: {
        scene: 'A quiet cafe by the window in late afternoon, warm sunlight, shallow depth of field, realistic photo',
        background: 'blurred street view outside the window, wooden table, two coffee cups',
        red_prompt: 'a young woman with long dark hair in a white knit sweater, sitting at the left side of the table',
        blue_prompt: 'a young man in a dark grey hoodie, sitting opposite her, holding a coffee cup',
        yellow_prompt: 'a ceramic cup with latte art on the table',
        green_prompt: '', magenta_prompt: '',
        red_type: 'obj', blue_type: 'obj', yellow_type: 'obj', green_type: 'obj', magenta_type: 'obj',
        prompt_ui_data: '',
        red_framing: 'Auto', blue_framing: 'Auto', yellow_framing: 'Auto', green_framing: 'Auto', magenta_framing: 'Auto',
        red_angle: 'Auto', blue_angle: 'Auto', yellow_angle: 'Auto', green_angle: 'Auto', magenta_angle: 'Auto',
      },
    },
    15: {
      class_type: 'Krea2ElementJSONExportV1',
      inputs: {
        framing_data: ['13', 0], prompt_ui_data: ['14', 0], bbox_mode: 'normalized_1000',
        output_format: 'compact', output_mode: 'json_with_safety_hint', skip_empty: true, auto_position_hint: true,
      },
    },
    7: { class_type: 'CLIPTextEncode', inputs: { text: ['15', 0], clip: ['2', 0] } },
    8: { class_type: 'CLIPTextEncode', inputs: { text: NEG_DEFAULT, clip: ['2', 0] } },
    9: {
      class_type: 'KSampler',
      inputs: {
        seed: SEED, steps: 8, cfg: 1, sampler_name: SAMPLER, scheduler: SCHEDULER, denoise: 1,
        model: ['5', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['6', 0],
      },
    },
    ...tail({ samplerId: 9, decodeId: 10, prefix: 'krea2/master-scene' }),
  };
}

// ---------------------------------------------------------------- 校验
function enumsOf(def, key) {
  const spec = def?.input?.required?.[key] || def?.input?.optional?.[key];
  const type = Array.isArray(spec) ? spec[0] : spec?.type;
  return Array.isArray(type) ? type : null;
}

// 前端动态加输入的节点：object_info 里看不到 lora_1..N，但运行时接受（旧库多个工作流已在用）。
const DYNAMIC_INPUTS = new Set(['Power Lora Loader (rgthree)']);

function validate(name, graph) {
  const errs = [];
  for (const [id, node] of Object.entries(graph)) {
    const def = oi[node.class_type];
    if (!def) { errs.push(`${name}#${id} 未知 class_type: ${node.class_type}`); continue; }
    const req = Object.keys(def.input.required || {});
    for (const k of req) if (!(k in node.inputs)) errs.push(`${name}#${id} 缺必填 ${k}`);
    for (const [k, v] of Object.entries(node.inputs)) {
      const isLink = Array.isArray(v) && v.length === 2 && typeof v[0] === 'string';
      if (isLink) {
        const [src, slot] = v;
        const srcNode = graph[src];
        if (!srcNode) { errs.push(`${name}#${id}.${k} 连线指向不存在的节点 ${src}`); continue; }
        const outs = oi[srcNode.class_type]?.output;
        if (!Array.isArray(outs) || slot >= outs.length) errs.push(`${name}#${id}.${k} 输出槽 ${slot} 越界（${srcNode.class_type} 有 ${outs?.length ?? 0} 个输出）`);
      } else if (typeof v !== 'object') {
        const en = enumsOf(def, k);
        if (en && !en.includes(v)) errs.push(`${name}#${id}.${k} 取值 ${JSON.stringify(v)} 不在枚举里`);
      }
    }
    const known = new Set([...req, ...Object.keys(def.input.optional || {})]);
    if (!DYNAMIC_INPUTS.has(node.class_type)) {
      for (const k of Object.keys(node.inputs)) if (!known.has(k)) errs.push(`${name}#${id} 多出不存在的输入 ${k}`);
    }
  }
  return errs;
}

// ---------------------------------------------------------------- 落盘
const outputs = {
  'krea2_master_fast.json': fast(),
  'krea2_master_fine.json': fine(),
  'krea2_master_anime.json': fine({ base: BASE_ANIME, loras: LORA_ANIME, prefix: 'krea2/master-anime' }),
  'krea2_master_duo.json': duo(),
  'krea2_master_scene.json': scene(),
};

let bad = 0;
for (const [file, graph] of Object.entries(outputs)) {
  const errs = validate(file, graph);
  if (errs.length) { bad += errs.length; console.log(`✗ ${file}`); errs.forEach((e) => console.log('   ', e)); }
  else {
    fs.writeFileSync(path.join(HERE, file), JSON.stringify(graph, null, 2) + '\n', 'utf8');
    console.log(`✓ ${file}  ${Object.keys(graph).length} 节点`);
  }
}
console.log(bad ? `\n共 ${bad} 处错误，未写出的文件保留旧内容。` : '\n全部校验通过。');
process.exit(bad ? 1 : 0);
