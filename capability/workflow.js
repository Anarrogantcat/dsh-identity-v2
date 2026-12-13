/**
 * ComfyUI 工作流：把「谁被画、画多大、用哪个种子」注入到一张图里。
 *
 * 为什么不照搬旧库：
 *   旧库的 assets/comfyui/*.json 是**直接导出的前端图存盘**，里面写死了
 *   提示词、尺寸、种子、文件名前缀。要用只能整段字符串替换，一旦有人在
 *   ComfyUI 界面里挪了个节点、换了个 ID，替换就静默失配 —— 上一版就是这么
 *   画错人的：LoRA 没注进去，模型没变，出来的还是别的脸。
 *
 * 这一层的做法：
 *   1 只认 class_type（节点类型），不认节点 ID
 *   2 顺着采样器的 positive/negative 连线找文本节点，而不是猜哪个是正负
 *   3 LoRA 想插就插：模板里没有 LoRA 节点时，自己接一个标准的 LoraLoader
 *   4 每一处没找到 / 找到多个，都记成 problem 往外报，绝不静默跳过
 *
 * 一条底线：**注入失败必须让人知道**。
 *   「画出来不像她」这种问题，事后排查成本远高于当场报错。
 */

/* ---------------- 节点角色表 ---------------- */

/**
 * class_type → 用途。
 * 只列真正影响出图结果的类型；其余节点原样保留。
 */
export const NODE_ROLES = Object.freeze({
  /** 主模型 */
  model: ['UNETLoader', 'UnetLoaderGGUF', 'CheckpointLoaderSimple', 'CheckpointLoader'],
  /** 文本编码器 */
  clip: ['CLIPLoader', 'DualCLIPLoader', 'TripleCLIPLoader', 'CheckpointLoaderSimple', 'CheckpointLoader'],
  /** VAE */
  vae: ['VAELoader', 'CheckpointLoaderSimple', 'CheckpointLoader'],
  /** 文本编码节点 */
  encode: ['CLIPTextEncode', 'CLIPTextEncodeSDXL', 'CLIPTextEncodeSDXLRefiner', 'T5TextEncode', 'Krea2EncodeRebalance', 'PCTextEncode', 'TextEncodeKrea2OstrisEdit'],
  /** 初始空 latent */
  latent: ['EmptyLatentImage', 'EmptySD3LatentImage', 'EmptyLatentImageXL', 'EmptyFlux2LatentImage'],
  /** 采样器 */
  sampler: ['KSampler', 'KSamplerAdvanced', 'SamplerCustom', 'KSamplerSelect'],
  /** 存盘 */
  save: ['SaveImage'],
  /** LoRA */
  lora: ['LoraLoader', 'LoraLoaderModelOnly', 'LoraLoaderBypassModelOnly', 'LoraLoaderBypass'],
  /** rgthree 的动态 LoRA 加载器 */
  powerLora: ['Power Lora Loader (rgthree)'],
  /** 双人构图：正负提示词、潜在图都从它转交 */
  composer: ['Krea2TwoCharacterComposer'],
  /** 场景编排出口：把画布+提示词编成 JSON 文本 */
  jsonExport: ['Krea2ElementJSONExportV1'],
  /** 场景编排的提示词画布（scene/background/三人…） */
  framingPrompt: ['Krea2ElementFramingV1Prompt'],
})

/**
 * 已登记的节点类型白名单。
 *
 * 口径（docs/handoff-20261207-comfyui.md）：白名单 = **这台 ComfyUI 实际装了哪些类型**，
 * 不是「这五张图里出现了哪些」。多加不会放宽任何判据 —— 它的作用只有一个：
 * 没登记的自定义节点要显式加进来，而不是静默跳过（静默跳过的后果是「画不对」）。
 *
 * 核对方式（主人可直接跑）：
 *   curl -s http://127.0.0.1:8188/object_info | jq -r 'keys[]'
 */
export const KNOWN_NODE_TYPES = Object.freeze([
  // 加载器 / 基础
  'UNETLoader', 'UnetLoaderGGUF', 'CheckpointLoaderSimple', 'CheckpointLoader',
  'CLIPLoader', 'DualCLIPLoader', 'TripleCLIPLoader', 'VAELoader',
  // 文本 / 条件
  'CLIPTextEncode', 'CLIPTextEncodeSDXL', 'CLIPTextEncodeSDXLRefiner', 'T5TextEncode',
  // latent / 采样 / 解码 / 存盘
  'EmptyLatentImage', 'EmptySD3LatentImage', 'EmptyLatentImageXL',
  'KSampler', 'KSamplerAdvanced', 'SamplerCustom', 'KSamplerSelect',
  'VAEDecode', 'SaveImage',
  // LoRA
  'LoraLoader', 'LoraLoaderModelOnly', 'Power Lora Loader (rgthree)',
  // Krea2 五分支用的自定义节点
  'ModelAttentionBackend', 'LatentUpscaleBy',
  // 2026-12-08 18:20 主人给的 Krea2 头发药方：Steppe latent 上采样 + 二采小重绘
  'SteppeLoadUpscaler', 'SteppeUpscaleLatent', 'SteppeUpscaleLatentAdvanced',
  'ApplyKrea2NegPiP',
  'Krea2TwoCharacterComposer',
  'Krea2ElementFramingV1Canvas', 'Krea2ElementFramingV1Prompt', 'Krea2ElementJSONExportV1',
  // Krea2 v2.1：Rebalance 看图、块级 LoRA（depth-control）、图像预处理
  'Krea2EncodeRebalance', 'Krea2EditRebalance', 'Krea2EditRebalanceSteering', 'ConditioningKrea2Rebalance',
  'Krea2LoraLoaderBlock', 'PCTextEncode',
  'LoadImage', 'LoadImages', 'DepthAnythingV2Preprocessor', 'VAEEncode',
  // 2026-12-10 姿势控制分支：真图骨架 + Krea2 Ostris Edit（openpose controlnet LoRA）
  'DWPreprocessor', 'FluxKontextImageScale', 'FluxKontextMultiReferenceLatentMethod',
  'Krea2OstrisEditModelPatch', 'TextEncodeKrea2OstrisEdit',
  // 2026-12-08 19:1x MOSS-Image 出口（主人要求接入新底模）：flux2 latent + bypass LoRA + SLG
  'EmptyFlux2LatentImage', 'LoraLoaderBypassModelOnly', 'LoraLoaderBypass',
  'SkipLayerGuidanceDiTSimple', 'Flux2Scheduler', 'SamplerER_SDE',
  'MOSSImageLoraLoaderBlock', 'SpectrumMOSSImageManual', 'SpectrumMOSSImageAdaptive', 'TESpeedMoss',
  'MossImagePromptWeight', 'TextEncodeMOSSImageEdit', 'MOSSImageControl',
  'ModelMergeMOSSImage', 'SteppeTranslateLatent', 'SteppeTranslateLatentAdvanced',
  'SteppeLoadTranslator', 'SteppeMeasureHFF',
  // 精修 / 调色类（历史模板里出现过，装了就可能被模板引用）
  'Krea2T-Enhancer-Advanced', 'ModelSamplingAuraFlow', 'ColorMatch', 'UltimateSDUpscale',
  // Z-Image Turbo：负向用 ConditioningZeroOut（cfg=1 下不需要负向文本）
  'ConditioningZeroOut',
  // Qwen-Image 2.1 Turbo（2026-12-11）：文本编码/负向/latent 一体的自定义节点 + 手动 sigmas 9 步
  'TextEncodeQwenImage21GH', 'RandomNoise', 'CFGGuider', 'ManualSigmas', 'SamplerCustomAdvanced',
  'QwenImage21Cache',
  // Qwen-Image 2.1 原生编辑（2026-12-11）：保原图、按指令只改指定部分
  'TextEncodeQwenImage21', 'BatchImagesNode',
  // 像素级局部编辑（2026-12-13）：黑白遮罩挂到 GH 节点的 mask 口（白改黑保）
  'LoadImageMask',
])

/** 反查：class_type → 角色名 */
const ROLE_OF = (() => {
  const m = new Map()
  for (const [role, list] of Object.entries(NODE_ROLES)) {
    for (const t of list) {
      if (!m.has(t)) m.set(t, role)
    }
  }
  return m
})()

/**
 * 每种加载器输出的 clip 在第几个槽。
 * 这个必须对，错了会把 model 接到 clip 上，ComfyUI 直接报类型不匹配。
 */
const CLIP_SLOT = Object.freeze({
  CLIPLoader: 0,
  DualCLIPLoader: 0,
  TripleCLIPLoader: 0,
  CheckpointLoaderSimple: 1,
  CheckpointLoader: 1,
})

/** 判角色的辅助 */
function roleOfNode(node) {
  return ROLE_OF.get(node?.class_type) ?? null
}

/** 深拷贝（工作流是纯 JSON） */
function clone(wf) {
  return JSON.parse(JSON.stringify(wf))
}

/** 取下一个可用的数字节点 ID（模板里的 ID 都是数字字符串） */
function nextId(wf) {
  let max = 0
  for (const k of Object.keys(wf)) {
    const n = Number(k)
    if (Number.isFinite(n) && n > max) max = n
  }
  return String(max + 1)
}

/**
 * 一个连线引用长什么样：["4", 0]
 * 不是这个形状的一律当普通值，不去碰。
 */
function isLink(v) {
  return Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && Number.isInteger(v[1])
}

/** 节点是否属于某个角色（按类型，不按 ID） */
function isTypeOf(node, role) {
  return !!node && (NODE_ROLES[role] ?? []).includes(node.class_type)
}

/**
 * 找「提示词该写到哪」。
 *
 * 三种模板形状（实测五份 master 工作流）：
 *   普通（fast / fine / anime）：采样器.positive → CLIPTextEncode.text
 *   双人（duo）：采样器.positive → Krea2TwoCharacterComposer.base_prompt
 *   场景（scene）：采样器.positive → CLIPTextEncode.text 是**连线** → Krea2ElementJSONExportV1
 *                 → prompt_ui_data → Krea2ElementFramingV1Prompt.scene
 *
 * 认不出就返回 null —— 注入层会记成 skipped，绝不静默写到别的字段上。
 */
function promptTarget(wf, id, side) {
  const node = id ? wf[id] : null
  if (!node) return null
  if (isTypeOf(node, 'composer')) {
    return { id, field: side === 'negative' ? 'negative_prompt' : 'base_prompt', kind: 'composer' }
  }
  if (isTypeOf(node, 'encode')) {
    const text = node.inputs?.text
    if (isLink(text)) {
      const src = wf[text[0]]
      if (src && isTypeOf(src, 'jsonExport')) {
        const ui = src.inputs?.prompt_ui_data
        if (isLink(ui) && wf[ui[0]] && isTypeOf(wf[ui[0]], 'framingPrompt')) {
          return { id: ui[0], field: 'scene', kind: 'framing' }
        }
      }
      return null
    }
    // 不同编码节点把提示词放在不同字段：CLIPTextEncode 是 text，
    // TextEncodeKrea2OstrisEdit 是 prompt。认不出字段就返回 null，别写错地方。
    const field = typeof text === 'string' ? 'text' : typeof node.inputs?.prompt === 'string' ? 'prompt' : null
    return field ? { id, field, kind: 'text' } : null
  }
  return null
}

/**
 * 节点白名单校验：没登记的 class_type 一律报出来。
 *
 * @param {object} wf 工作流（API 格式）
 * @returns {{ok:boolean, unknown:Array<{id:string,type:string}>, error?:string}}
 */
export function validateWorkflow(wf) {
  if (!wf || typeof wf !== 'object' || Array.isArray(wf)) {
    return { ok: false, unknown: [], error: '工作流不是对象' }
  }
  const known = new Set(KNOWN_NODE_TYPES)
  const unknown = []
  for (const [id, node] of Object.entries(wf)) {
    const t = node?.class_type
    if (typeof t !== 'string' || !t) {
      unknown.push({ id, type: String(t) })
      continue
    }
    if (!known.has(t)) unknown.push({ id, type: t })
  }
  return { ok: unknown.length === 0, unknown }
}

/**
 * 分析一张工作流，找出每个用途的节点。
 *
 * @param {object} wf 工作流（API 格式，就是提交给 /prompt 的那种）
 * @returns {{
 *   ok:boolean,
 *   roles:Record<string,string[]>,
 *   positive:{id:string,text:string}|null,
 *   negative:{id:string,text:string}|null,
 *   targets:{positive:{id:string,field:string,kind:string}|null,
 *            negative:{id:string,field:string,kind:string}|null},
 *   latent:{id:string,width:number,height:number}|null,
 *   samplers:string[],
 *   saves:string[],
 *   model:{id:string,class:string}|null,
 *   clip:{id:string,class:string,slot:number}|null,
 *   vae:{id:string}|null,
 *   loras:string[],
 *   problems:string[],
 * }}
 */
export function analyze(wf) {
  const problems = []
  if (!wf || typeof wf !== 'object' || Array.isArray(wf)) {
    return {
      ok: false,
      roles: {},
      positive: null,
      negative: null,
      targets: { positive: null, negative: null },
      latent: null,
      samplers: [],
      saves: [],
      model: null,
      clip: null,
      vae: null,
      loras: [],
      problems: ['工作流不是对象'],
    }
  }

  const roles = {}
  for (const [id, node] of Object.entries(wf)) {
    const r = roleOfNode(node)
    if (!r) continue
    ;(roles[r] ??= []).push(id)
  }

  const samplers = roles.sampler ?? []
  const saves = roles.save ?? []
  const loras = [...(roles.lora ?? []), ...(roles.powerLora ?? [])]

  if (!samplers.length) problems.push('没有采样器（KSampler），这不是一张能出图的工作流')
  if (!saves.length) problems.push('没有 SaveImage，出图拿不到文件')

  /* --- 正负提示词：跟着采样器的连线走 --- */
  const posIds = new Set()
  const negIds = new Set()
  for (const sid of samplers) {
    const ins = wf[sid]?.inputs ?? {}
    if (isLink(ins.positive)) posIds.add(ins.positive[0])
    else problems.push(`采样器 ${sid} 没有 positive 连线`)
    if (isLink(ins.negative)) negIds.add(ins.negative[0])
    else problems.push(`采样器 ${sid} 没有 negative 连线`)
  }

  // 同一张图里多个采样器（比如先快速后精修）必须指向同一段文本，
  // 否则说明这张模板被改过，正负两边失配 —— 这种图出来总是怪的。
  if (posIds.size > 1) {
    problems.push(`positive 指向了多个节点（${[...posIds].join(',')}），模板可能被改坏了`)
  }
  if (negIds.size > 1) {
    problems.push(`negative 指向了多个节点（${[...negIds].join(',')}），模板可能被改坏了`)
  }
  const firstOf = (set) => (set.size ? [...set][0] : null)
  // 有的模板在采样器与文本节点之间夹了一层条件包装（比如姿势分支的
  // FluxKontextMultiReferenceLatentMethod），positive/negative 先指向包装节点，
  // 包装节点再用 conditioning 连到真正的文本编码。顺着链往下找，找到能写提示词的为止。
  const COND_PASSTHROUGH = new Set(['FluxKontextMultiReferenceLatentMethod'])
  const followCond = (id, depth = 0) => {
    if (!id || depth > 4) return id
    const n = wf[id]
    if (!n || !COND_PASSTHROUGH.has(n.class_type)) return id
    const ref = n.inputs?.conditioning
    return isLink(ref) ? followCond(ref[0], depth + 1) : id
  }
  const posId = followCond(firstOf(posIds))
  const negId = followCond(firstOf(negIds))

  // 提示词不一定写在 CLIPTextEncode 上：duo 写在 Composer，scene 写进 FramingV1Prompt。
  // 认不出是 null（注入层记 skipped + problem），不是「随便挑个节点写」。
  const positiveTarget = promptTarget(wf, posId, 'positive')
  const negativeTarget = promptTarget(wf, negId, 'negative')
  if (posId && !positiveTarget) {
    problems.push(`认不出 positive 的提示词节点（${wf[posId]?.class_type ?? '不存在'}），注入会被跳过`)
  }
  if (negId && !negativeTarget) {
    problems.push(`认不出 negative 的提示词节点（${wf[negId]?.class_type ?? '不存在'}），注入会被跳过`)
  }
  // 同一节点当正负是 Composer 的正常形态：base_prompt 与 negative_prompt
  // 是同一个节点上的两个字段，不算模板被改坏。
  const overlap = [...posIds].filter((x) => negIds.has(x))
  if (overlap.length) {
    const splitFields =
      positiveTarget && negativeTarget &&
      positiveTarget.id === negativeTarget.id &&
      positiveTarget.field !== negativeTarget.field
    if (!splitFields) problems.push(`同一节点同时当正负（${overlap.join(',')}）`)
  }
  const currentText = (t) => (t ? String(wf[t.id].inputs?.[t.field] ?? '') : '')
  const positive = positiveTarget ? { id: positiveTarget.id, text: currentText(positiveTarget) } : null
  const negative = negativeTarget ? { id: negativeTarget.id, text: currentText(negativeTarget) } : null

  /* --- 尺寸：从采样器一路找到 EmptyLatentImage（duo 要穿过 Composer） --- */
  let latent = null
  for (const sid of samplers) {
    const ref = wf[sid]?.inputs?.latent_image
    if (!isLink(ref)) continue
    let targetId = ref[0]
    let t = wf[targetId]
    if (t && isTypeOf(t, 'composer')) {
      const inner = t.inputs?.latent
      if (isLink(inner)) {
        targetId = inner[0]
        t = wf[targetId]
      }
    }
    if (t && NODE_ROLES.latent.includes(t.class_type)) {
      latent = {
        id: targetId,
        width: Number(t.inputs?.width) || 0,
        height: Number(t.inputs?.height) || 0,
      }
      break
    }
  }
  if (!latent && samplers.length) {
    problems.push('找不到 EmptyLatentImage，改不了尺寸')
  }

  /* --- 加载器 --- */
  const modelId = (roles.model ?? []).find((id) => roleOfNode(wf[id]) !== 'clip') ?? null
  const model = modelId
    ? { id: modelId, class: wf[modelId].class_type }
    : (problems.push('找不到主模型加载器（UNETLoader / CheckpointLoader）'), null)

  // clip 源优先用专门的 CLIPLoader；没有再从 checkpoint 里取。
  // 注意不能直接读 roles.clip —— CheckpointLoaderSimple 同时是 model 源，
  // ROLE_OF 建表时先注册的角色胜出，它会落在 model 里而不是 clip 里。
  // sd15_txt2img.json 就是这种：只用一行 CheckpointLoaderSimple。
  const CLIP_CAPABLE = ['CLIPLoader', 'DualCLIPLoader', 'TripleCLIPLoader', 'CheckpointLoaderSimple', 'CheckpointLoader']
  const dedicated = CLIP_CAPABLE.slice(0, 3)
  const fromCheckpoint = CLIP_CAPABLE.slice(3)
  const clipIds = Object.entries(wf)
    .filter(([, n]) => CLIP_CAPABLE.includes(n?.class_type))
    .sort((a, b) => {
      const aDed = dedicated.includes(a[1].class_type) ? 0 : 1
      const bDed = dedicated.includes(b[1].class_type) ? 0 : 1
      return aDed - bDed
    })
    .map(([id]) => id)
  const clipId = clipIds[0] ?? null
  if (!clipId) problems.push(`找不到 CLIP 源（${CLIP_CAPABLE.join(' / ')}），LoRA 没法接 clip`)
  const clip = clipId
    ? { id: clipId, class: wf[clipId].class_type, slot: CLIP_SLOT[wf[clipId].class_type] ?? 0 }
    : null

  const vaeId = (roles.vae ?? [])[0] ?? null

  return {
    // 没有采样器就是不能出图，这算硬失败；其余问题允许带病跑，但要报出去
    ok: samplers.length > 0,
    roles,
    positive,
    negative,
    // 真正该写的字段：{id, field, kind}；build() 只认它，不猜 inputs.text
    targets: { positive: positiveTarget, negative: negativeTarget },
    latent,
    samplers,
    saves,
    model,
    clip,
    vae: vaeId ? { id: vaeId } : null,
    loras,
    problems,
  }
}

/**
 * 往工作流里插一个标准 LoraLoader。
 *
 * 为什么自己插而不是靠 rgthree：
 *   `Power Lora Loader (rgthree)` 是动态节点，槽位是界面上点「➕ Add Lora」长出来的。
 *   在 API 里凭空写 `lora_1` 属于猜它的内部结构，不同版本可能不认；
 *   而猜错的后果是静默不生效 —— 又回到「画出来不像她」。
 *   所以只要模板里没有现成的标准 LoRA 节点，就自己接一个，行为确定。
 *
 * @param {object} wf
 * @param {{name:string, strengthModel?:number, strengthClip?:number}} lora
 * @param {ReturnType<typeof analyze>} info
 */
export function insertLora(wf, lora, info) {
  if (!info.model) return { ok: false, error: '没有主模型加载器，接不了 LoRA' }

  const id = nextId(wf)
  const node = {
    class_type: 'LoraLoader',
    inputs: {
      lora_name: lora.name,
      strength_model: lora.strengthModel ?? 1,
      strength_clip: lora.strengthClip ?? lora.strengthModel ?? 1,
      model: [info.model.id, 0],
    },
  }
  if (info.clip) node.inputs.clip = [info.clip.id, info.clip.slot]

  // 把所有「读主模型槽 0」的地方改读 LoRA 的输出（槽 0）。
  //
  // 必须连槽位一起比，不能只比节点 id。
  // CheckpointLoaderSimple 一个节点同时提供 model(0)/clip(1)/vae(2)，
  // 只按 id 匹配会把 VAEDecode 的 vae:["1",2] 也改成 LoRA 输出 ——
  // 于是 VAE 位置塞了个模型，ComfyUI 报类型不匹配，还指不回这里。
  const modelRef = `${info.model.id}:0`
  for (const node2 of Object.values(wf)) {
    for (const [k, v] of Object.entries(node2.inputs ?? {})) {
      if (isLink(v) && `${v[0]}:${v[1]}` === modelRef) {
        node2.inputs[k] = [id, 0]
      }
    }
  }
  // 只改模型不改 clip 是常见错误：LoRA 里学的文本特征就不会进来。
  // 同理要精确到槽位，否则会撞上 checkpoint 的 model/vae 槽。
  if (info.clip) {
    const clipRef = `${info.clip.id}:${info.clip.slot}`
    for (const node2 of Object.values(wf)) {
      for (const [k, v] of Object.entries(node2.inputs ?? {})) {
        if (isLink(v) && `${v[0]}:${v[1]}` === clipRef) {
          node2.inputs[k] = [id, 1]
        }
      }
    }
  }

  wf[id] = node
  return { ok: true, id }
}

/**
 * 按用途把运行时值灌进工作流。
 *
 * @param {object} template 工作流模板（不会被改）
 * @param {{
 *   prompt?:string,
 *   negative?:string,
 *   width?:number,
 *   height?:number,
 *   seed?:number,
 *   filenamePrefix?:string,
 *   loras?:Array<{name:string,strength?:number}>,
 *   steps?:number,
 *   cfg?:number,
 * }} values
 * @returns {{ok:boolean, workflow?:object, report?:object, error?:string}}
 */
export function build(template, values = {}) {
  const info = analyze(template)
  if (!info.ok) {
    return { ok: false, error: `工作流不可用：${info.problems[0] ?? '未知原因'}`, report: info }
  }

  const wf = clone(template)
  const applied = []
  const skipped = []

  /* --- 主模型文件名：按配置底模覆盖模板 loader（换底模不用重做五份模板） --- */
  if (values.modelFile) {
    let hit = 0
    for (const id of info.roles.model ?? []) {
      const node = wf[id]
      const cls = node?.class_type
      if (!node?.inputs) continue
      if (cls === 'UNETLoader' || cls === 'UnetLoaderGGUF') {
        node.inputs.unet_name = String(values.modelFile)
        hit += 1
      } else if (cls === 'CheckpointLoaderSimple' || cls === 'CheckpointLoader') {
        node.inputs.ckpt_name = String(values.modelFile)
        hit += 1
      }
    }
    if (hit) applied.push('model')
  }

  /* --- VAE 文件名：换 VAE 不用改模板 --- */
  if (values.vaeName && info.vae) {
    const node = wf[info.vae.id]
    if (node?.inputs && 'vae_name' in node.inputs) {
      node.inputs.vae_name = String(values.vaeName)
      applied.push('vae')
    }
  }

  /* --- 正负提示词：写到 analyze 认出的目标字段（text / base_prompt / scene） --- */
  if (values.prompt !== undefined) {
    const t = info.targets?.positive
    if (t) {
      wf[t.id].inputs[t.field] = String(values.prompt)
      applied.push('prompt')
    } else {
      skipped.push('prompt')
    }
  }
  if (values.negative !== undefined) {
    const t = info.targets?.negative
    if (t) {
      wf[t.id].inputs[t.field] = String(values.negative)
      applied.push('negative')
    } else {
      skipped.push('negative')
    }
  }

  /* --- 尺寸 --- */
  if (values.width && values.height) {
    if (info.latent) {
      const n = wf[info.latent.id]
      n.inputs.width = Math.round(Number(values.width))
      n.inputs.height = Math.round(Number(values.height))
      // batch_size 必须存在且是数字，某些自定义节点要求它
      if (n.inputs.batch_size === undefined) n.inputs.batch_size = 1
      applied.push('size')
    } else {
      skipped.push('size')
    }
  }

  /* --- 原生直出：2K 及以上不放大，第二段采样留在原生分辨率 ---
   *
   * 2026-12-08 主人要求「原生直出」：底模支持 2K 直出，别靠 LatentUpscaleBy 1.5× 拉大。
   * 精修/动漫分支的 1.5× 放大在 2K 画布上会到 3K~4K（慢且容易糊），所以长边 ≥2048 时
   * 把 scale_by 收到 1：第二段 KSampler（denoise 0.39）原地细修，出来的就是原生 2K。
   * 1K 草稿仍按 1.5× 放大，不然小图细节不够。
   */
  if (values.width && values.height && Math.max(Number(values.width), Number(values.height)) >= 2048) {
    let n = 0
    for (const id of Object.keys(wf)) {
      const node = wf[id]
      if (node?.class_type === 'LatentUpscaleBy' && node.inputs && 'scale_by' in node.inputs) {
        node.inputs.scale_by = 1
        n += 1
      }
    }
    if (n) applied.push('native')
  }

  /* --- 种子：所有采样器一起改，不然精修阶段还是老种子 --- */
  if (values.seed !== undefined && Number.isFinite(Number(values.seed))) {
    const seed = Math.floor(Number(values.seed))
    let n = 0
    for (const sid of info.samplers) {
      const ins = wf[sid].inputs
      if (ins.seed !== undefined) {
        ins.seed = seed
        n++
      } else if (ins.noise_seed !== undefined) {
        ins.noise_seed = seed
        n++
      }
    }
    if (n) applied.push('seed')
    else skipped.push('seed')
  }

  /* --- 步数 / CFG（可选，不传就不碰） --- */
  if (values.steps !== undefined && Number.isFinite(Number(values.steps))) {
    let n = 0
    for (const sid of info.samplers) {
      if (wf[sid].inputs.steps !== undefined) {
        wf[sid].inputs.steps = Math.round(Number(values.steps))
        n++
      }
    }
    if (n) applied.push('steps')
    else skipped.push('steps')
  }
  if (values.cfg !== undefined && Number.isFinite(Number(values.cfg))) {
    let n = 0
    for (const sid of info.samplers) {
      if (wf[sid].inputs.cfg !== undefined) {
        wf[sid].inputs.cfg = Number(values.cfg)
        n++
      }
    }
    if (n) applied.push('cfg')
    else skipped.push('cfg')
  }

  /* --- 输出文件名前缀 --- */
  if (values.filenamePrefix) {
    let n = 0
    for (const sid of info.saves) {
      wf[sid].inputs.filename_prefix = String(values.filenamePrefix)
      n++
    }
    if (n) applied.push('prefix')
    else skipped.push('prefix')
  }

  /* --- LoRA --- */
  // 这里修过一个「图糊掉」的真 bug（2026-12-08，主人报「质量不对，是不是细节 LoRA 冲突」）：
  // krea2_master_fast.json 等模板自带一个 Power Lora Loader(rgthree)，里面烘焙着 5 条
  //（Detailer 1.75、天魔 0.7、风情 1.0、TextFusion 1.0、photoreal 0.4）。
  // 老逻辑只往链上插标准 LoraLoader，从不关这些槽位 —— 同一条 LoRA 被挂两次，
  // Detailer 实际 3.5、TextFusion 2.0。表现就是细节过载/塑料感/脸糊，而且查不出来。
  //
  // 2026-12-08 第二版（主人报「画风也不对」）：第一版做成「传进来的列表就是全部要挂的」，
  // 结果把动漫模板自带的 Flat_anime 风格条也关了 —— 动漫分支出来变成半写实。
  // 现在的口径：**模板槽位默认保留**（那是模板作者的推荐档），只关两类：
  //   · `disableLoras` 点名的（被禁用的 Detailer、动漫分支让位的写实条）；
  //   · 与传入列表同名的就地改强度（不重复插）。
  // 传入列表里模板没有的，再插标准节点；空壳 rgthree 仍然不写私有槽位。
  const loras = Array.isArray(values.loras) ? values.loras.filter((l) => l?.name) : []
  const templateLoras = { kept: [], left: [], off: [] }
  {
    const norm = (s) => String(s ?? '').toLowerCase().replace(/\.safetensors$/i, '')
    const pending = loras.map((l) => ({ name: String(l.name), strength: l.strength ?? 1 }))
    const disable = new Set((Array.isArray(values.disableLoras) ? values.disableLoras : []).map((s) => norm(s)))
    // 禁用条要独立生效：即使 loras 为空也要关（模板槽位烘焙的 Detailer 就在这类里）
    for (const pid of info.roles.powerLora ?? []) {
      for (const [k, v] of Object.entries(wf[pid].inputs ?? {})) {
        if (!/^lora_\d+$/.test(k) || !v || typeof v !== 'object' || v.on !== true || !v.lora) continue
        const hit = pending.findIndex((l) => norm(l.name) === norm(v.lora))
        if (hit >= 0) {
          // 同一条：改幅度就行，保留在原槽位（槽位连线已经在链上）
          v.lora = pending[hit].name
          v.strength = pending[hit].strength
          templateLoras.kept.push(v.lora)
          pending.splice(hit, 1)
        } else if (disable.has(norm(v.lora))) {
          // 点名要关：不关 = 白挂一条，还会和列表里的同类打架
          v.on = false
          templateLoras.off.push(String(v.lora))
        } else {
          // 模板自带、又没被点名：保留（风格条就靠这个活着）
          templateLoras.left.push(String(v.lora))
        }
      }
    }
    if (templateLoras.kept.length || templateLoras.off.length || templateLoras.left.length) applied.push('template-lora')

    // 模板里已有标准 LoraLoader：复用第一个，改它的参数（只处理没被槽位接走的那条）
    const stdId = (info.roles.lora ?? [])[0]
    if (stdId && pending.length) {
      const want = pending[0]
      wf[stdId].inputs.lora_name = want.name
      wf[stdId].inputs.strength_model = want.strength
      wf[stdId].inputs.strength_clip = want.strength
      pending.splice(0, 1)
      applied.push('lora')
      if (pending.length) skipped.push('lora-extra')
    }
    if (pending.length) {
      // 剩下的自己插。插多个要串起来，所以每次插完重算 info
      let cur = info
      let okAll = true
      for (const l of pending) {
        const r = insertLora(wf, { name: l.name, strengthModel: l.strength }, cur)
        if (!r.ok) {
          okAll = false
          skipped.push('lora')
          break
        }
        cur = analyze(wf)
      }
      if (okAll) applied.push('lora')
    }
  }

  /* --- 二采：Steppe latent 2× + 小重绘（2026-12-08 18:20 主人给的头发药方） --- */
  let twoStage = null
  if (values.twoStage) {
    const r = applyTwoStage(wf, analyze(wf), values.twoStage === true ? {} : values.twoStage)
    if (r.ok) {
      applied.push('two-stage')
      twoStage = r.detail
    } else {
      skipped.push('two-stage')
    }
  }

  // 交出去之前自己再看一遍：注入之后结构必须仍然完整。
  // 这一步能抓住「插节点把线接断了」这类错误 —— 否则要到 ComfyUI 那才报，
  // 而 ComfyUI 的报错只说某个节点缺输入，指不回是这里。
  const after = analyze(wf)
  if (!after.ok) {
    return { ok: false, error: `注入后工作流坏了：${after.problems[0]}`, report: after }
  }

  return {
    ok: true,
    workflow: wf,
    report: {
      applied,
      skipped,
      problems: after.problems,
      positiveId: after.positive?.id ?? null,
      negativeId: after.negative?.id ?? null,
      latentId: after.latent?.id ?? null,
      samplers: after.samplers,
      saves: after.saves,
      loraStrategy: (info.roles.lora ?? []).length ? 'existing' : loras.length ? (templateLoras.kept.length ? 'template-slots' : 'inserted') : 'none',
      templateLoras,
      loraCount: loras.length,
      twoStage,
    },
  }
}

/**
 * 「二采」：Steppe latent 2× 上采样 + 小重绘。
 *
 * 2026-12-08 18:20 主人转述视频配方（原话）：
 *   「krea2必须latent上采样加二采头发才没问题……装个steppe节点上采样，
 *     然后接个二采，两步降噪0.15左右进行小幅度重绘，细节毫无瑕疵」
 *
 * 为什么单采不行：Krea2 的头发是"一片面"上糊出来的，4 步蒸馏 + 1024 画布下
 * 发丝只有轮廓没有分层（实测 hair_laplacian 35.13）。先在**一半画布**上采，
 * 再用 Steppe（Krea2 与 Wan2.1 共用 VAE 空间）把潜伏放大 2×，最后用 2 步、
 * denoise≈0.15 的小重绘把发丝/织物纹理补出来：实测 62.72（+79%），
 * edge_density 4.46% → 7.35%，肉眼就是"发丝根根分明"。
 *
 * 代价：43s → ~130s。所以默认关，配置 `draw.twoStage` 打开，或单次说「二采」。
 *
 * @param {object} wf 工作流（就地改）
 * @param {object} info analyze(wf) 的结果
 * @param {object} [opts] { model?, denoise?, steps? }
 * @returns {{ok:boolean, reason?:string, detail?:object}}
 */
export const TWO_STAGE_DEFAULTS = Object.freeze({
  model: 'steppe_wan_2_1_200M_1step.safetensors',
  denoise: 0.15,
  steps: 2,
})

export function applyTwoStage(wf, info, opts = {}) {
  const model = String(opts.model ?? TWO_STAGE_DEFAULTS.model)
  const denoise = Number.isFinite(Number(opts.denoise)) ? Number(opts.denoise) : TWO_STAGE_DEFAULTS.denoise
  const steps = Math.max(1, Math.round(Number(opts.steps ?? TWO_STAGE_DEFAULTS.steps) || TWO_STAGE_DEFAULTS.steps))

  const latentId = info?.latent?.id
  if (!latentId) return { ok: false, reason: '没有空潜伏节点' }
  const samplerId = (info.samplers ?? []).find((sid) => {
    const li = wf[sid]?.inputs?.latent_image
    return isLink(li) && String(li[0]) === String(latentId)
  })
  if (!samplerId) return { ok: false, reason: '找不到主采样器' }

  const first = wf[samplerId].inputs
  const lat = wf[latentId].inputs
  const w = Math.max(128, Math.round((Number(lat.width) || 1024) / 2))
  const h = Math.max(128, Math.round((Number(lat.height) || 1024) / 2))
  lat.width = Math.round(w / 8) * 8
  lat.height = Math.round(h / 8) * 8

  // 新节点 id 不能撞：模板里是数字串，这里用 t1/t2/t3
  const used = new Set(Object.keys(wf))
  const idOf = () => {
    for (let n = 1; ; n++) {
      const id = `t${n}`
      if (!used.has(id)) {
        used.add(id)
        return id
      }
    }
  }
  const loadId = idOf()
  const upId = idOf()
  const sampId = idOf()

  wf[loadId] = {
    class_type: 'SteppeLoadUpscaler',
    inputs: { model_name: model, dtype: 'auto', compile: false },
  }
  wf[upId] = {
    class_type: 'SteppeUpscaleLatent',
    inputs: {
      upscaler: [loadId, 0],
      latent: [samplerId, 0],
      spatial: true,
      temporal: false,
      hff: -1,
      guidance: 1,
      steps: 0,
      seed: 0,
    },
  }
  wf[sampId] = {
    class_type: 'KSampler',
    inputs: {
      model: first.model,
      positive: first.positive,
      negative: first.negative,
      latent_image: [upId, 0],
      seed: Number(first.seed) || 0,
      steps,
      cfg: Number(first.cfg) || 1,
      sampler_name: first.sampler_name ?? 'euler_ancestral',
      scheduler: first.scheduler ?? 'beta',
      denoise,
    },
  }

  // 第一段的产物不再直接给解码：把吃 samplerId 输出的节点改接第二段
  let rewired = 0
  for (const [id, node] of Object.entries(wf)) {
    if (id === sampId || id === upId || !node?.inputs) continue
    for (const [k, v] of Object.entries(node.inputs)) {
      if (isLink(v) && String(v[0]) === String(samplerId)) {
        node.inputs[k] = [sampId, 0]
        rewired += 1
      }
    }
  }
  if (!rewired) return { ok: false, reason: '第一段采样没有下游可接' }

  return {
    ok: true,
    detail: { model, denoise, steps, latentWidth: lat.width, latentHeight: lat.height },
  }
}

/**
 * 做一个可复用的构造器（draw.js 要的就是 `(ctx) => workflow` 这个形状）。
 *
 * @param {object} template
 * @param {object} [defaults] 每次注入都会带的默认值
 */
export function createBuilder(template, defaults = {}) {
  return function builder(ctx = {}) {
    const r = build(template, {
      ...defaults,
      prompt: ctx.prompt ?? defaults.prompt,
      negative: ctx.negative ?? defaults.negative,
      width: ctx.canvas?.width ?? defaults.width,
      height: ctx.canvas?.height ?? defaults.height,
      seed: ctx.seed ?? defaults.seed ?? randomSeed(),
      loras: ctx.loras ?? defaults.loras,
      disableLoras: ctx.disableLoras ?? defaults.disableLoras,
      filenamePrefix: ctx.filenamePrefix ?? defaults.filenamePrefix,
      modelFile: ctx.modelFile ?? defaults.modelFile,
      vaeName: ctx.vaeName ?? defaults.vaeName,
      steps: ctx.steps ?? defaults.steps,
      cfg: ctx.cfg ?? defaults.cfg,
      twoStage: ctx.twoStage ?? defaults.twoStage,
    })
    if (!r.ok) throw new Error(r.error)
    // 把注入报告挂在工作流上，方便上层把它塞进审计
    return Object.assign(r.workflow, { __report: r.report })
  }
}

/** 随机种子（ComfyUI 用 64 位整数，这里取安全整数范围） */
export function randomSeed() {
  return Math.floor(Math.random() * 1e15)
}

/**
 * Qwen-Image 2.1 Turbo 专用注入器（2026-12-11 主人下好模型后接入）。
 *
 * 和 Krea2 模板结构不同：没有 KSampler 的 positive/negative/latent_image 三件套，
 * 而是 TextEncodeQwenImage21GH 一个节点同时出 positive/negative/latent（槽 0/1/2），
 * 采样走 SamplerCustomAdvanced + RandomNoise + CFGGuider + ManualSigmas(9 步)。
 * analyze() 认不出这种形状，所以这里不走 build()，直接把「提示词/尺寸/种子/前缀」写到
 * 固定字段上；认不出节点一律抛错，不静默出一张没注入的图。
 *
 * @param {object} template assets/comfyui/qwen21_turbo.json 的 API 对象
 * @param {{qwenClip?:string, filenamePrefix?:string, negative?:string, width?:number, height?:number}} defaults
 */
export function qwenBuilder(template, defaults = {}) {
  return function builder(ctx = {}) {
    const wf = clone(template)
    const applied = []
    const skipped = []
    const prompt = ctx.prompt ?? defaults.prompt
    const negative = ctx.negative ?? defaults.negative
    const width = Math.round(Number(ctx.canvas?.width ?? defaults.width ?? 0))
    const height = Math.round(Number(ctx.canvas?.height ?? defaults.height ?? 0))
    const seed = ctx.seed ?? defaults.seed ?? randomSeed()
    const prefix = ctx.filenamePrefix ?? defaults.filenamePrefix

    const encodeId = Object.keys(wf).find((id) => wf[id]?.class_type === 'TextEncodeQwenImage21GH')
    if (!encodeId) throw new Error('Qwen 模板里没有 TextEncodeQwenImage21GH')
    const enc = wf[encodeId].inputs
    if (prompt !== undefined) {
      enc.prompt = String(prompt)
      applied.push('prompt')
    } else skipped.push('prompt')
    if (negative !== undefined) {
      enc.negative_prompt = String(negative)
      applied.push('negative')
    } else skipped.push('negative')
    if (width && height) {
      // 16 的倍数：Qwen 文本编码节点的 latent 宽高按 16 取整最稳
      enc.latent_width = Math.max(256, Math.round(width / 16) * 16)
      enc.latent_height = Math.max(256, Math.round(height / 16) * 16)
      applied.push('size')
    } else skipped.push('size')

    const noiseId = Object.keys(wf).find((id) => wf[id]?.class_type === 'RandomNoise')
    if (noiseId && Number.isFinite(Number(seed))) {
      wf[noiseId].inputs.noise_seed = Math.floor(Number(seed))
      applied.push('seed')
    } else skipped.push('seed')

    let saveHit = 0
    for (const id of Object.keys(wf)) {
      if (wf[id]?.class_type === 'SaveImage') {
        wf[id].inputs.filename_prefix = String(prefix ?? 'QW21')
        saveHit += 1
      }
    }
    if (saveHit) applied.push('prefix')
    else skipped.push('prefix')

    const clipId = Object.keys(wf).find((id) => wf[id]?.class_type === 'CLIPLoader')
    if (clipId && defaults.qwenClip) {
      wf[clipId].inputs.clip_name = String(defaults.qwenClip)
      applied.push('clip')
    }

    return Object.assign(wf, {
      __report: { engine: 'qwen-image-2.1', applied, skipped, problems: skipped.length ? [`未注入：${skipped.join(', ')}`] : [] },
    })
  }
}

export function qwenEditBuilder(template, defaults = {}) {
  return function builder(ctx = {}) {
    const wf = clone(template)
    const applied = []
    const skipped = []
    const prompt = ctx.prompt ?? defaults.prompt
    const negative = ctx.negative ?? defaults.negative
    const seed = ctx.seed ?? defaults.seed ?? randomSeed()
    const prefix = ctx.filenamePrefix ?? defaults.filenamePrefix

    const encodeId = Object.keys(wf).find((id) => wf[id]?.class_type === 'TextEncodeQwenImage21GH')
    if (!encodeId) throw new Error('Qwen 编辑模板里没有 TextEncodeQwenImage21GH')
    const enc = wf[encodeId].inputs
    // 参考图必须真的挂到编码器上：GH 节点的图入口是 image_01…image_10（单个 IMAGE socket），
    // 不是数组。draw() 已经把聊天里那张图传到 ComfyUI/input 并改了 LoadImage；
    // 这里找不到 LoadImage 或编码器没挂 image_01，就明确报错 —— 不然会静默退化成「纯文字生成」，
    // 输出一张跟原图无关的新图（2026-12-11 第一次真跑就是这么翻的）。
    const loadImageId = Object.keys(wf).find((id) => wf[id]?.class_type === 'LoadImage')
    const imageWired = Number.isFinite(Number(enc.image_01?.[0]))
    if (!loadImageId || !imageWired) {
      throw new Error(`编辑工作流没接上参考图（LoadImage ${loadImageId ? '有' : '缺'}，image_01 ${imageWired ? '已接' : '没接'}）`)
    }
    applied.push('image_01')
    // 出图尺寸：2048 宽上编辑 9 步容易「改不动」（实测 2048×1152 出来还是原衣服），
    // 长边默认压到 1536 以内既能改对、细节也够；脸最后由 faceLock 贴回原图，所以不用为脸硬撑 2K。
    // 例外：带遮罩的局部编辑只动一小块，把长边放宽到 2048（defaults.maxSide），
    // 否则整张图按 1536 重画一遍，人会被画细/拉长（2026-12-13 主人：「人变形了」）。
    const cap = Number(defaults.maxSide) > 0 ? Number(defaults.maxSide) : 1536
    if (ctx.canvas && Number(ctx.canvas.width) > 0 && Number(ctx.canvas.height) > 0) {
      const cw = Number(ctx.canvas.width)
      const ch = Number(ctx.canvas.height)
      const k = Math.min(1, cap / Math.max(cw, ch))
      enc.latent_width = Math.max(256, Math.round((cw * k) / 16) * 16)
      enc.latent_height = Math.max(256, Math.round((ch * k) / 16) * 16)
      enc.mode = enc.mode ?? '裁剪'
      applied.push('canvas')
    }
    if (prompt !== undefined) {
      enc.prompt = String(prompt)
      applied.push('prompt')
    } else skipped.push('prompt')
    if (negative !== undefined) {
      enc.negative_prompt = String(negative)
      applied.push('negative')
    } else skipped.push('negative')

    const noiseId = Object.keys(wf).find((id) => wf[id]?.class_type === 'RandomNoise')
    if (noiseId && Number.isFinite(Number(seed))) {
      wf[noiseId].inputs.noise_seed = Math.floor(Number(seed))
      applied.push('seed')
    } else skipped.push('seed')

    let saveHit = 0
    for (const id of Object.keys(wf)) {
      if (wf[id]?.class_type === 'SaveImage') {
        wf[id].inputs.filename_prefix = String(prefix ?? 'QWEDIT')
        saveHit += 1
      }
    }
    if (saveHit) applied.push('prefix')
    else skipped.push('prefix')

    // 像素级局部编辑（2026-12-13 主人要「只改这一块、别的地方别动」）：
    // 模板里有一个 LoadImageMask（默认不接、图像文件名随便），只有这次真带了遮罩才挂上去。
    // 遮罩节点自己的 image 由 draw() 上传后改好；这里只负责把它的 MASK 输出接到 enc.mask。
    const maskId = Object.keys(wf).find((id) => wf[id]?.class_type === 'LoadImageMask')
    const maskName = ctx.maskName ?? defaults.maskName
    if (maskId && maskName) {
      wf[maskId].inputs = { ...(wf[maskId].inputs ?? {}), image: String(maskName), channel: wf[maskId].inputs?.channel ?? 'red' }
      enc.mask = [maskId, 0]
      applied.push('mask')
    } else if (maskId) skipped.push('mask')

    const clipId = Object.keys(wf).find((id) => wf[id]?.class_type === 'CLIPLoader')
    if (clipId && defaults.qwenClip) {
      wf[clipId].inputs.clip_name = String(defaults.qwenClip)
      applied.push('clip')
    }

    return Object.assign(wf, {
      __report: { engine: 'qwen-image-2.1-edit', applied, skipped, problems: skipped.length ? [`未注入：${skipped.join(', ')}`] : [] },
    })
  }
}

/* ---------------- 自检 ---------------- */

/** 造一张最简工作流，测试用 */
function tinyWf() {
  return {
    1: {
      class_type: 'UNETLoader',
      inputs: { unet_name: 'm.safetensors', weight_dtype: 'default' },
    },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: 'c.safetensors' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: 'v.safetensors' } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: 'old pos', clip: ['2', 0] } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: 'old neg', clip: ['2', 0] } },
    6: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    7: {
      class_type: 'KSampler',
      inputs: {
        seed: 1,
        steps: 8,
        cfg: 1,
        model: ['1', 0],
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['6', 0],
      },
    },
    8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    9: { class_type: 'SaveImage', inputs: { filename_prefix: 'x', images: ['8', 0] } },
  }
}

export function selfTest() {
  const cases = []
  const push = (name, pass, got) => cases.push({ name, pass, got })

  /* --- 1 分析 --- */
  const info = analyze(tinyWf())
  push('能认出正负提示词（顺着采样器连线找，不猜）', info.positive?.id === '4' && info.negative?.id === '5', `${info.positive?.id}/${info.negative?.id}`)
  push('注入目标带字段名（普通模板 text）', info.targets?.positive?.field === 'text' && info.targets?.negative?.field === 'text', JSON.stringify(info.targets))
  push('能认出尺寸节点', info.latent?.id === '6' && info.latent.width === 512)
  push('能认出采样器和输出', info.samplers.length === 1 && info.saves.length === 1)
  push('最简模板没有 problem', info.problems.length === 0, info.problems.join(';'))

  /* --- 2 正负反了也要能认出来 --- */
  // 关键：不靠节点 ID 顺序、不靠「先出现的当正」，而是看连线。
  const swapped = tinyWf()
  swapped[4].inputs.text = 'A'
  swapped[5].inputs.text = 'B'
  swapped[7].inputs.positive = ['5', 0]
  swapped[7].inputs.negative = ['4', 0]
  const si = analyze(swapped)
  push('正负对调后仍按连线认', si.positive?.text === 'B' && si.negative?.text === 'A', `${si.positive?.text}/${si.negative?.text}`)

  /* --- 3 注入 --- */
  const b = build(tinyWf(), {
    prompt: '画你唱歌',
    negative: 'lowres',
    width: 768,
    height: 1024,
    seed: 12345,
    filenamePrefix: 'her',
  })
  push('注入成功', b.ok === true, b.error)
  push('提示词进去了', b.workflow['4'].inputs.text === '画你唱歌')
  push('负面也进去了', b.workflow['5'].inputs.text === 'lowres')
  push('尺寸改了', b.workflow['6'].inputs.width === 768 && b.workflow['6'].inputs.height === 1024)
  push('种子改了', b.workflow['7'].inputs.seed === 12345)
  push('文件名前缀改了', b.workflow['9'].inputs.filename_prefix === 'her')
  push('不动原模板（纯函数）', tinyWf()['4'].inputs.text === 'old pos')

  /* --- 3b 原生直出：2K 不放大，1K 照旧 1.5× --- */
  const hiWf = tinyWf()
  hiWf[10] = { class_type: 'LatentUpscaleBy', inputs: { upscale_method: 'bicubic', scale_by: 1.5, samples: ['7', 0] } }
  const b2k = build(hiWf, { prompt: 'p', width: 2048, height: 1152 })
  push('2K 画布把 1.5× 放大收到 1（原生直出）', b2k.ok && b2k.workflow['10'].inputs.scale_by === 1, `scale_by=${b2k.workflow['10']?.inputs?.scale_by}`)
  push('报告里记了 native', (b2k.report.applied ?? []).includes('native'), JSON.stringify(b2k.report.applied))
  const b1k = build(hiWf, { prompt: 'p', width: 1024, height: 576 })
  push('1K 草稿仍放大 1.5×', b1k.workflow['10'].inputs.scale_by === 1.5, `scale_by=${b1k.workflow['10']?.inputs?.scale_by}`)

  /* --- 4 LoRA 自己插，不靠模板有没有 --- */
  const withLora = build(tinyWf(), {
    prompt: 'p',
    loras: [{ name: 'her.safetensors', strength: 0.85 }],
  })
  push('模板没 LoRA 节点时自己插一个', withLora.ok === true, withLora.error)
  push('报告里说清是插入的', withLora.report.loraStrategy === 'inserted', withLora.report.loraStrategy)

  const li = analyze(withLora.workflow)
  const newId = li.roles.lora?.[0]
  push('插进去的是标准 LoraLoader', withLora.workflow[newId]?.class_type === 'LoraLoader', withLora.workflow[newId]?.class_type)
  push('LoRA 名字与强度对', withLora.workflow[newId]?.inputs.lora_name === 'her.safetensors' && withLora.workflow[newId]?.inputs.strength_model === 0.85)

  // 接线的核心断言：采样器必须从 LoRA 拿模型，而不是还从 UNET 拿
  push(
    '采样器改成从 LoRA 读模型',
    withLora.workflow['7'].inputs.model[0] === newId && withLora.workflow['7'].inputs.model[1] === 0,
    JSON.stringify(withLora.workflow['7'].inputs.model),
  )
  // 文本编码器必须从 LoRA 的 clip 输出拿，槽位是 1 不是 0
  push(
    '文本编码器改成从 LoRA 读 clip（槽 1）',
    withLora.workflow['4'].inputs.clip[0] === newId && withLora.workflow['4'].inputs.clip[1] === 1,
    JSON.stringify(withLora.workflow['4'].inputs.clip),
  )
  push('注入后结构仍完整', withLora.report.problems.length === 0, withLora.report.problems.join(';'))

  /* --- 5 模板已有标准 LoRA 时复用，不重复插 --- */
  const preset = tinyWf()
  preset['20'] = {
    class_type: 'LoraLoader',
    inputs: { lora_name: 'old', strength_model: 1, strength_clip: 1, model: ['1', 0], clip: ['2', 0] },
  }
  preset['7'].inputs.model = ['20', 0]
  const reuse = build(preset, { prompt: 'p', loras: [{ name: 'her.safetensors', strength: 0.7 }] })
  push('已有标准 LoRA 时复用不新增', reuse.report.loraStrategy === 'existing', reuse.report.loraStrategy)
  push('复用那个节点', Object.values(reuse.workflow).filter((n) => n.class_type === 'LoraLoader').length === 1)
  push('复用节点参数被改', reuse.workflow['20'].inputs.lora_name === 'her.safetensors')

  /* --- 6 rgthree 动态节点不许瞎猜 --- */
  // 旧库 krea2_hires.json 里就有一个槽位全空的 Power Lora Loader。
  // 往它里面凭空塞 lora_1 是猜内部结构，猜错就是静默画错人。
  const rg = tinyWf()
  rg['30'] = {
    class_type: 'Power Lora Loader (rgthree)',
    inputs: { PowerLoraLoaderHeaderWidget: { type: 'PowerLoraLoaderHeaderWidget' }, '➕ Add Lora': '', model: ['1', 0] },
  }
  rg['7'].inputs.model = ['30', 0]
  const rgBuilt = build(rg, { prompt: 'p', loras: [{ name: 'her.safetensors', strength: 0.8 }] })
  push('空壳 rgthree 不写它的私有槽位', !JSON.stringify(rgBuilt.workflow).includes('lora_1'))
  const rgInfo = analyze(rgBuilt.workflow)
  const rgLora = (rgInfo.roles.lora ?? [])[0]
  push('改成插标准 LoraLoader 代替', Boolean(rgLora), String(rgLora))
  push('rgthree 仍留在链上（没被删）', rgBuilt.workflow['30']?.class_type === 'Power Lora Loader (rgthree)')

  /* --- 6b 模板槽位里烘焙了 LoRA：同名就地改、点名的关掉、其余保留，绝不叠两次 --- */
  // 2026-12-08 主人报「质量不对，是不是细节 LoRA 冲突」：fast 模板的槽位烘焙了
  // Detailer@1.75 等 5 条，老逻辑还额外插一条 Detailer@1.75 → 实际 3.5，图就糊了。
  // 第二版：没传进来的槽位不一律关（动漫模板的 Flat_anime 风格条被关过，画风跑偏），
  // 只关 disableLoras 点名的。
  const baked = tinyWf()
  baked['30'] = {
    class_type: 'Power Lora Loader (rgthree)',
    inputs: {
      PowerLoraLoaderHeaderWidget: { type: 'PowerLoraLoaderHeaderWidget' },
      '➕ Add Lora': '',
      model: ['1', 0],
      lora_1: { on: true, lora: 'detail.safetensors', strength: 1.75 },
      lora_2: { on: true, lora: 'unwanted.safetensors', strength: 1 },
      lora_3: { on: true, lora: 'flat_anime.safetensors', strength: 0.6 },
    },
  }
  baked['7'].inputs.model = ['30', 0]
  const bk = build(baked, {
    prompt: 'p',
    loras: [
      { name: 'detail.safetensors', strength: 0.5 },
      { name: 'her.safetensors', strength: 0.8 },
    ],
    disableLoras: ['unwanted.safetensors'],
  })
  const bkSlot1 = bk.workflow['30'].inputs.lora_1
  push(
    '槽位同名就地改强度，不重复挂',
    bk.ok === true && bkSlot1.on === true && bkSlot1.strength === 0.5 && bkSlot1.lora === 'detail.safetensors',
    JSON.stringify(bkSlot1),
  )
  push('点名的槽位被关掉', bk.workflow['30'].inputs.lora_2.on === false, JSON.stringify(bk.workflow['30'].inputs.lora_2))
  push('没点名的模板槽位保留（风格条不能误关）', bk.workflow['30'].inputs.lora_3.on === true, JSON.stringify(bk.workflow['30'].inputs.lora_3))
  push('没被槽位接走的那条才插标准节点', bk.report.loraStrategy === 'template-slots' && (analyze(bk.workflow).roles.lora ?? []).length === 1, `${bk.report.loraStrategy}/${(analyze(bk.workflow).roles.lora ?? []).length}`)
  push('报告里点名关掉了哪条', bk.report.templateLoras.off.includes('unwanted.safetensors'), JSON.stringify(bk.report.templateLoras))
  push('报告里记了保留的模板槽位', bk.report.templateLoras.left.includes('flat_anime.safetensors'), JSON.stringify(bk.report.templateLoras))

  /* --- 6c VAE 覆盖（2026-12-08 主人要「测试完自动用效果最好的 VAE」） --- */
  const vaeTpl = tinyWf()
  const vb = build(vaeTpl, { prompt: 'p', vaeName: 'sharp_vae_plus_bf16.safetensors' })
  push('vaeName 写到 VAELoader', vb.workflow['3'].inputs.vae_name === 'sharp_vae_plus_bf16.safetensors', JSON.stringify(vb.workflow['3'].inputs))
  push('报告里记了 vae 生效', vb.report.applied.includes('vae'), JSON.stringify(vb.report.applied))

  /* --- 6d 二采：Steppe latent 2× + 小重绘（2026-12-08 18:20 主人给的头发药方） --- */
  const ts = build(tinyWf(), { prompt: 'p', width: 1024, height: 1536, twoStage: { denoise: 0.15, steps: 2 } })
  const tsWf = ts.workflow
  const stLoad = Object.values(tsWf).find((n) => n.class_type === 'SteppeLoadUpscaler')
  const stUp = Object.values(tsWf).find((n) => n.class_type === 'SteppeUpscaleLatent')
  const stSamp = Object.values(tsWf).find((n) => n.class_type === 'KSampler' && n.inputs?.denoise === 0.15)
  push('二采：注入了 Steppe 上采样', Boolean(stLoad && stUp), String(Boolean(stLoad && stUp)))
  push('二采：报告里记了 two-stage', (ts.report.applied ?? []).includes('two-stage') && ts.report.twoStage?.denoise === 0.15, JSON.stringify(ts.report.twoStage))
  push('二采：第一段画布减半', tsWf['6'].inputs.width === 512 && tsWf['6'].inputs.height === 768, `${tsWf['6'].inputs.width}x${tsWf['6'].inputs.height}`)
  push('二采：第二段 2 步 0.15 小重绘', stSamp?.inputs?.steps === 2 && stSamp?.inputs?.denoise === 0.15, JSON.stringify(stSamp?.inputs ?? {}).slice(0, 80))
  const stSampId = Object.keys(tsWf).find((k) => tsWf[k] === stSamp)
  push('二采：解码改接第二段', tsWf['8'].inputs.samples[0] === stSampId, JSON.stringify(tsWf['8'].inputs.samples))
  push('二采：注入后结构仍完整', ts.ok === true && ts.report.problems.length === 0, (ts.report.problems ?? []).join(';'))


  /* --- 7 多个采样器（先快后精）一起改种子 --- */
  const two = tinyWf()
  two['11'] = {
    class_type: 'KSamplerAdvanced',
    inputs: {
      noise_seed: 999,
      steps: 10,
      cfg: 1,
      model: ['1', 0],
      positive: ['4', 0],
      negative: ['5', 0],
      latent_image: ['6', 0],
    },
  }
  const tb = build(two, { prompt: 'p', seed: 555 })
  push('两个采样器的种子都改了', tb.workflow['7'].inputs.seed === 555 && tb.workflow['11'].inputs.noise_seed === 555)

  /* --- 8 坏模板要明确报错，不许带病跑 --- */
  const noSampler = { 1: { class_type: 'SaveImage', inputs: {} } }
  const nb = build(noSampler, { prompt: 'x' })
  push('没有采样器 → 明确失败', nb.ok === false && /采样器/.test(nb.error), nb.error)

  const noSave = tinyWf()
  delete noSave['9']
  const ns = analyze(noSave)
  push('没有 SaveImage 会记成 problem', ns.problems.some((p) => /SaveImage/.test(p)), ns.problems.join(';'))

  // 正负指向同一个节点 —— 这种模板出来的图总是怪，但很难想到是这个原因
  const same = tinyWf()
  same['7'].inputs.negative = ['4', 0]
  push('正负同节点被抓出来', analyze(same).problems.some((p) => /同时当正负/.test(p)))

  // 尺寸节点缺失不能静默
  const noLatent = tinyWf()
  delete noLatent['6']
  push('缺 EmptyLatentImage 会报出来', analyze(noLatent).problems.some((p) => /EmptyLatentImage/.test(p)))

  /* --- 9 createBuilder 形状对得上 draw.js --- */
  const builder = createBuilder(tinyWf(), { negative: 'bad', filenamePrefix: 'her' })
  const wf2 = builder({ prompt: '画你', canvas: { width: 640, height: 960 }, loras: [{ name: 'L.safetensors', strength: 0.9 }] })
  push('构造器能直接给 draw 用', wf2 && typeof wf2 === 'object')
  push('构造器带出注入报告', Boolean(wf2.__report?.applied?.length), JSON.stringify(wf2.__report?.applied))
  push('构造器应用了画布', wf2['6'].inputs.width === 640)

  /* --- 10 checkpoint 单节点模板（sd15 那种）也要能接 LoRA --- */
  // 真实模板 sd15_txt2img.json 只有一个 CheckpointLoaderSimple，
  // 早先它被归到 model 里，clip 就找不到了 —— 这条是真跑旧库模板才发现的。
  const ckpt = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'anything.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'p', clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1', 1] } },
    4: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 768, batch_size: 1 } },
    5: {
      class_type: 'KSampler',
      inputs: { seed: 1, steps: 20, cfg: 7, model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0] },
    },
    6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    7: { class_type: 'SaveImage', inputs: { filename_prefix: 'x', images: ['6', 0] } },
  }
  const ci = analyze(ckpt)
  push('checkpoint 模板认得出 clip 槽 1', ci.clip?.id === '1' && ci.clip.slot === 1, `${ci.clip?.id}/${ci.clip?.slot}`)
  push('checkpoint 模板不该报缺 CLIP', !ci.problems.some((p) => /CLIP 源/.test(p)), ci.problems.join(';'))

  const cb = build(ckpt, { prompt: '画你', loras: [{ name: 'her.safetensors', strength: 0.8 }] })
  const cbLora = (analyze(cb.workflow).roles.lora ?? [])[0]
  push('checkpoint 模板能插 LoRA', cb.ok === true && Boolean(cbLora), cb.error)
  // checkpoint 同时出 model/vae/clip：插 LoRA 时 vae 那条线不能跟着改
  const vaeRef = cb.workflow['6'].inputs.vae
  push('插 LoRA 不该动 VAE 连线', Array.isArray(vaeRef) && vaeRef[0] === '1' && vaeRef[1] === 2, JSON.stringify(vaeRef))

  // 坏模板通过构造器要抛，不能返回半个工作流
  let threw = false
  try {
    createBuilder(noSampler)({ prompt: 'x' })
  } catch {
    threw = true
  }
  push('坏模板构造时抛错', threw)

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
