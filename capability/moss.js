/**
 * MOSS-Image 出口（2026-12-08 19:1x 主人要求接入新底模）。
 *
 * 为什么单独一个模块：MOSS 换了架构（UNETLoader + CLIPLoader type=moss_image +
 * flux2-vae_small + EmptyFlux2LatentImage），提示词编码、latent 节点、LoRA 加载方式
 * 都跟 Krea2 不一样；把它塞进 Krea2 的分支判断里会把两边都搞乱。
 *
 * 实测（真机 8188）：
 * - 快档 8 步 + DMD2 LoRA（必须 LoraLoaderBypassModelOnly，合并进 bf16 会被舍入吃掉）：22s
 * - 精档 25 步 er_sde + Mystic 风格条：47s
 */
import { build, analyze, randomSeed } from './workflow.js'

/** 连线引用长什么样：["4", 0]（workflow.js 里同名函数没有导出，这里按同口径判断）。 */
const isLink = (v) => Array.isArray(v) && v.length === 2 && typeof v[0] === 'string'

/** 底模别名 → 服务器上的文件名。主人装了新的动漫特化 MOSS 就加在这里。 */
export const MOSS_MODELS = Object.freeze({
  dirty: 'Dirty-MossV2.safetensors',
  sft: 'OneObsession_MOSS_SFT_v1-BF16.safetensors',
  base: 'OneObsession_MOSS_BASE_v1-BF16.safetensors',
  miao: 'MiaoMiao Harem _MOSS_1.1_FP16.safetensors',
  // 2026-12-08 22:00 主人新装的三个：JibMix（写实最强）、Yogi（二次元干净但偏老）
  jib: 'Jib_Mix_Moss_V3_B_00001-fp8.safetensors',
  jibbf: 'Jib_Mix_Moss_V3_B_00001_.safetensors',
  yogi: 'Realism By Stable Yogi Moss V2.0 INT8-ConvRot C92.safetensors',
  yogi25: 'Realism By Stable Yogi Moss V2.5 Extended INT8-ConvRot C97.safetensors',
  snofs: 'snofsMossv1_1a_base_int8ConvRot.safetensors',
  snofssft: 'snofsMossV1_1a_SFT_int8_convrot.safetensors',
})

export const MOSS_DEFAULTS = Object.freeze({
  model: 'dirty',
  fast: false,
  dmd2: 'moss_pussy_lora_v3.0_8steps_dmd2_only.safetensors',
  style: { name: 'MysticXXX-Moss-V1.safetensors', strength: 0.7 },
  slg: true,
  // MOSS 自己的默认 LoRA 组（2026-12-08 23:5x 定位：MOSS 之前误用 K2 那 7 条，
  // RealisticSnapshot/photoreal/bodyFIT 会把动漫底模压成写实照片；这里只留细节条 + 拒绝词削减条）
  // MOSS 专用 LoRA（2026-12-09 00:05 主人指出：不该拿 K2 的 RealisticSnapshot）：
  // MOSSRealisticSnapshotV1 = MOSS 自己的写实细节条；moss_pussy_lora_v3.0 = MOSS 质感/细节增强。
  loras: [
    { name: 'MOSSRealisticSnapshotV1.safetensors', strength: 1 },
    { name: 'moss_pussy_lora_v3.0.safetensors', strength: 0.6 },
  ],
  fastSteps: 8,
  fastCfg: 1.0,
  fineSteps: 50,
  fineCfg: 3.0,
  fineSampler: 'euler',
  fineScheduler: 'sgm_uniform',
  // 官方 50 步参考工作流：Spectrum 只缓存/预测部分步，KSampler.steps 仍是 50。
  spectrum: true,
  negative: 'nsfw, worst quality, bad anatomy, watermark, jpeg artifact',
})

/** 用户提供的 MOSS-Image-2550-Spectrum 参考节点参数（adaptive 默认手调值）。 */
export const MOSS_SPECTRUM_DEFAULTS = Object.freeze({
  warmup_steps: 8,
  detail_guard_steps: 8,
  tail_actual_steps: 1,
  post_guard_horizon_cap: 6,
  window_size: 2,
  flex_window: 0.5,
  cache_device: 'main_device',
  error_tolerance: 1,
  debug: false,
  warn_unverified_sampler: false,
})

/** 文本里的 MOSS 意图：'dirty' / 'sft' / 'miao' / 'moss' 泛称，其余返回 null。 */
export function mossHint(text = '') {
  const s = String(text || '')
  // 「用 MOSS 生成 / 使用MOSS出图 / MOSS快档生成 / 拿 MOSS 画」都算（2026-12-10 主人两次问：
  // 原来只认「moss 画」，把「生成」「快档」这些最常见的说法漏了）。裸词不放行，避免把「moss 是一种植物」当指令。
  if (/(?:用|使用|拿)?\s*moss\s*(?:画|生成|出图|作图|做|来|跑|渲染|快档|精修|双采|成片)|moss\s*底模|moss\s*工作流/i.test(s)) return 'moss'
  if (/(?:用|使用|拿)?\s*moody\s*(?:画|生成|出图|作图|做|来|跑|渲染|快档|精修|双采|成片)|moody\s*底模/i.test(s)) return 'dirty'
  if (/(?:用|使用|拿)?\s*dirty\s*(?:画|生成|出图|作图|做|来|跑|渲染|快档|精修|双采|成片)|dirty\s*底模/i.test(s)) return 'dirty'
  if (/(?:用|使用|拿)?\s*sft\s*(?:画|生成|出图|作图|做|来|跑|渲染|快档|精修|双采|成片)/i.test(s)) return 'sft'
  if (/(?:用|使用|拿)?\s*base\s*(?:画|生成|出图|作图|做|来|跑|渲染|快档|精修|双采|成片)|oneobsession\s*base/i.test(s)) return 'base'
  if (/(?:用|使用|拿)?\s*jib\s*(?:画|生成|出图|作图|做|来|跑|渲染|快档|精修|双采|成片)|jibmix|jib\s*mix/i.test(s)) return 'jib'
  if (/(?:用|使用|拿)?\s*yogi\s*(?:画|生成|出图|作图|做|来|跑|渲染|快档|精修|双采|成片)|写实\s*蘑菇?|yogi\s*蘑菇?/i.test(s)) return 'yogi'
  if (/(?:用|使用|拿)?\s*miao\s*(?:画|生成|出图|作图|做|来|跑|渲染|快档|精修|双采|成片)|秒秒|喵喵/i.test(s)) return 'miao'
  return null
}

/** 把别名解析成真实文件名；认不出就回默认（并回报别名）。 */
export function modelFile(alias) {
  const key = String(alias || '').toLowerCase()
  const hit = MOSS_MODELS[key]
  return { alias: hit ? key : MOSS_DEFAULTS.model, file: hit ?? MOSS_MODELS[MOSS_DEFAULTS.model] }
}

/**
 * 在模型链上插入 LoRA / SLG：从 UNETLoader 到 KSampler 之间重接。
 * 说明：MOSS 的 DMD2 加速条必须走 bypass 加载器（不合并权重），否则 8 步会糊。
 */
export function applyModelChain(wf, opts = {}) {
  const info = analyze(wf)
  const samplerId = (info.samplers ?? [])[0]
  if (!samplerId) return { ok: false, reason: '没有采样器' }
  const ins = wf[samplerId].inputs
  if (!isLink(ins.model)) return { ok: false, reason: '采样器没有模型连线' }

  const used = new Set(Object.keys(wf))
  const idOf = (prefix) => {
    for (let n = 1; ; n++) {
      const id = `${prefix}${n}`
      if (!used.has(id)) {
        used.add(id)
        return id
      }
    }
  }

  let model = ins.model
  const added = []

  // 提示词/设置里带来的额外 LoRA（draw.loras.defaults + loraRules 命中的）：
  // MOSS 也是 flux2 架构，K2 系条能混挂；但 DMD2 必须最后落，否则 8 步会被打散。
  const extras = Array.isArray(opts.loras) ? opts.loras : []
  for (const l of extras) {
    if (!l?.name) continue
    const id = idOf('lx')
    wf[id] = {
      class_type: 'LoraLoaderBypassModelOnly',
      inputs: { model, lora_name: String(l.name), strength_model: Number(l.strength ?? 0.6) },
    }
    model = [id, 0]
    added.push(`lora:${l.name}`)
  }
  if (opts.dmd2) {
    const id = idOf('ml')
    wf[id] = {
      class_type: 'LoraLoaderBypassModelOnly',
      inputs: { model, lora_name: String(opts.dmd2), strength_model: 1 },
    }
    model = [id, 0]
    added.push('dmd2')
  }
  if (opts.style?.name) {
    const id = idOf('sl')
    wf[id] = {
      class_type: 'LoraLoaderBypassModelOnly',
      inputs: {
        model,
        lora_name: String(opts.style.name),
        strength_model: Number(opts.style.strength ?? 0.7),
      },
    }
    model = [id, 0]
    added.push('style')
  }
  if (opts.slg) {
    const id = idOf('sg')
    wf[id] = {
      class_type: 'SkipLayerGuidanceDiTSimple',
      inputs: { model, double_layers: '', single_layers: '22', start_percent: 0, end_percent: 0.5 },
    }
    model = [id, 0]
    added.push('slg')
  }
  ins.model = model
  return { ok: true, added }
}

/**
 * 在最终模型链（LoRA/SLG 之后）与主 KSampler 之间插入 Spectrum 自适应缓存节点。
 * 只影响 50 步质量档；不改变 steps，也不替代 4/8 步加速 LoRA。
 */
export function applyMossSpectrum(wf, opts = {}) {
  const info = analyze(wf)
  const samplerId = (info.samplers ?? [])[0]
  if (!samplerId) return { ok: false, reason: '没有采样器' }
  const ins = wf[samplerId].inputs
  if (!isLink(ins.model)) return { ok: false, reason: '采样器没有模型连线' }
  const used = new Set(Object.keys(wf))
  let id = null
  for (let n = 1; n < 10000; n++) {
    if (!used.has(`sp${n}`)) { id = `sp${n}`; break }
  }
  if (!id) return { ok: false, reason: '没有可用节点编号' }
  const src = opts?.params && typeof opts.params === 'object' ? opts.params : opts
  const params = {}
  for (const [k, def] of Object.entries(MOSS_SPECTRUM_DEFAULTS)) {
    const v = src?.[k]
    params[k] = v === undefined || v === null ? def : v
  }
  wf[id] = {
    class_type: 'SpectrumMOSSImageAdaptive',
    inputs: { model: ins.model, ...params },
  }
  ins.model = [id, 0]
  // Spectrum-MOSS README：若与 SkipLayerGuidance 同用，SLG 必须覆盖 0.000–1.000；
  // 旧的 0–0.5 会导致 DiT patch signature 切换、预测缓存被清，加速失效。
  for (const node of Object.values(wf)) {
    if (node?.class_type !== 'SkipLayerGuidanceDiTSimple') continue
    node.inputs = { ...node.inputs, start_percent: 0, end_percent: 1 }
  }
  return { ok: true, id, params }
}

/**
 * 去掉 Spectrum 包装并还原 SLG 的旧 0–0.5 区间，生成一张干净的无 Spectrum 回退图。
 * 只用于 Spectrum 运行失败时回退；KSampler.steps/画布不变（仍 50 步）。
 */
export function stripMossSpectrum(wf) {
  let removed = 0
  for (const [id, node] of Object.entries(wf)) {
    if (node?.class_type !== 'SpectrumMOSSImageAdaptive') continue
    const parent = node.inputs?.model
    for (const other of Object.values(wf)) {
      if (!other?.inputs || !isLink(other.inputs.model)) continue
      if (String(other.inputs.model[0]) === String(id)) other.inputs.model = parent
    }
    delete wf[id]
    removed++
  }
  if (removed) {
    for (const node of Object.values(wf)) {
      if (node?.class_type === 'SkipLayerGuidanceDiTSimple') {
        node.inputs = { ...node.inputs, start_percent: 0, end_percent: 0.5 }
      }
    }
  }
  return { ok: removed > 0, removed }
}

/**
 * MOSS 原生双采：一采的 latent 用 bicubic 放大 scale 倍，再从第 startAtStep 步
 * 接着采到 steps（同一个 MOSS 模型链，不加噪改构图，只补细节）。
 *
 * 抄的是 bili_poster 那张工作流（2026-12-08 主人给的 1796727260276.json）：
 * 一采 25 步 cfg2.5 heunpp2/linear_quadratic → LatentUpscaleBy 1.5 → 二采
 * KSamplerAdvanced start_at_step 8 → ImageSmartSharpen+ → SaveImage。
 * 好处：不用 latent translator（MOSS 是 flux2 latent，跨模型换不动），
 * 放大和细化都在 MOSS 自己的 latent 空间里做。
 */
export function applyMossSecondPass(wf, opts = {}) {
  const info = analyze(wf)
  const samplerId = (info.samplers ?? [])[0]
  if (!samplerId) return { ok: false, reason: '没有采样器' }
  const ins = wf[samplerId].inputs
  const keys = Object.keys(wf)
  const decodeId = keys.find(
    (k) => wf[k].class_type === 'VAEDecode' && String(wf[k].inputs?.samples?.[0] ?? '') === String(samplerId),
  )
  if (!decodeId) return { ok: false, reason: '找不到主解码节点' }
  const saveId = keys.find(
    (k) => wf[k].class_type === 'SaveImage' && String(wf[k].inputs?.images?.[0] ?? '') === String(decodeId),
  )

  const steps = Math.max(2, Math.round(Number(opts.steps ?? ins.steps ?? 25) || 25))
  const startAt = Math.min(steps - 1, Math.max(0, Math.round(Number(opts.startAtStep ?? 8) || 8)))
  const used = new Set(keys)
  const idOf = (prefix) => {
    for (let n = 1; ; n++) {
      const id = `${prefix}${n}`
      if (!used.has(id)) {
        used.add(id)
        return id
      }
    }
  }
  const upId = idOf('mu')
  const pass2Id = idOf('mp')

  wf[upId] = {
    class_type: 'LatentUpscaleBy',
    inputs: {
      samples: [samplerId, 0],
      upscale_method: String(opts.upscaleMethod ?? 'bicubic'),
      scale_by: Number(opts.scale ?? 1.5),
    },
  }
  wf[pass2Id] = {
    class_type: 'KSamplerAdvanced',
    inputs: {
      add_noise: 'enable',
      noise_seed: Number.isFinite(Number(opts.seed)) ? Number(opts.seed) : randomSeed(),
      steps,
      cfg: Number(opts.cfg ?? ins.cfg ?? 2.5),
      sampler_name: String(opts.sampler ?? ins.sampler_name ?? 'euler'),
      scheduler: String(opts.scheduler ?? ins.scheduler ?? 'simple'),
      start_at_step: startAt,
      end_at_step: steps,
      return_with_leftover_noise: 'disable',
      model: ins.model,
      positive: ins.positive,
      negative: ins.negative,
      latent_image: [upId, 0],
    },
  }
  wf[decodeId].inputs.samples = [pass2Id, 0]

  // 可选锐化：ImageSmartSharpen+（主人那张工作流 sharpen 5 / noise_radius 7 / preserve_edges 0.75）
  let sharpenId = null
  if (opts.sharpen) {
    const s = typeof opts.sharpen === 'object' ? opts.sharpen : {}
    sharpenId = idOf('ms')
    wf[sharpenId] = {
      class_type: 'ImageSmartSharpen+',
      inputs: {
        image: [decodeId, 0],
        sharpen: Number(s.sharpen ?? 5),
        noise_radius: Number(s.noise_radius ?? 7),
        preserve_edges: Number(s.preserve_edges ?? 0.75),
        ratio: Number(s.ratio ?? 0.5),
      },
    }
    if (saveId) wf[saveId].inputs.images = [sharpenId, 0]
  }
  return { ok: true, upId, pass2Id, sharpenId, steps, startAt, scale: Number(opts.scale ?? 1.5) }
}

/**
 * 造一张 MOSS 工作流。
 * @param {object} template assets/comfyui/moss_base.json
 * @param {object} o {prompt,negative,width,height,seed,model,fast,style,slg,steps,cfg,sampler,scheduler}
 */
export function buildMoss(template, o = {}) {
  const fast = o.fast === undefined ? MOSS_DEFAULTS.fast !== false : o.fast !== false
  const steps = Math.round(Number(o.steps ?? (fast ? MOSS_DEFAULTS.fastSteps : MOSS_DEFAULTS.fineSteps)) || 0)
  const cfg = Number(o.cfg ?? (fast ? MOSS_DEFAULTS.fastCfg : MOSS_DEFAULTS.fineCfg))
  const sampler = o.sampler ?? (fast ? 'euler' : MOSS_DEFAULTS.fineSampler)
  const scheduler = o.scheduler ?? (fast ? 'simple' : MOSS_DEFAULTS.fineScheduler)
  const style = o.style === null || fast ? (o.style ?? null) : (o.style ?? MOSS_DEFAULTS.style)

  const r = build(template, {
    prompt: o.prompt,
    negative: o.negative ?? MOSS_DEFAULTS.negative,
    width: o.width,
    height: o.height,
    seed: o.seed,
    steps,
    cfg,
  })
  if (!r.ok) {
    return { ok: false, error: r.error ?? 'MOSS 模板不可用', report: r.report }
  }

  const wf = r.workflow
  const info = analyze(wf)
  const samplerId = info.samplers[0]
  wf[samplerId].inputs.sampler_name = sampler
  wf[samplerId].inputs.scheduler = scheduler

  const chain = applyModelChain(wf, {
    loras: Array.isArray(o.loras) ? o.loras : [],
    dmd2: fast ? o.dmd2 ?? MOSS_DEFAULTS.dmd2 : null,
    style,
    slg: o.slg !== false && MOSS_DEFAULTS.slg !== false,
  })
  if (!chain.ok) return { ok: false, error: chain.reason }

  // 2026-12-19：官方 50 步参考工作流用 SpectrumMOSSImageAdaptive 包装模型链。
  // 只对非 fast 的质量档启用；调用方传 spectrum:false 可单次关闭。
  let spectrum = { enabled: false, reason: 'fast 档不使用 Spectrum' }
  const spectrumWanted = !fast && o.spectrum !== false && MOSS_DEFAULTS.spectrum !== false
  if (spectrumWanted) {
    const opts = typeof o.spectrum === 'object' && o.spectrum ? o.spectrum : {}
    const sp = applyMossSpectrum(wf, opts)
    spectrum = sp.ok
      ? { enabled: true, id: sp.id, params: sp.params }
      : { enabled: false, reason: sp.reason || 'Spectrum 注入失败' }
  } else if (!fast && o.spectrum === false) {
    spectrum = { enabled: false, reason: '本次显式关闭' }
  }

  const m = modelFile(o.model)
  return {
    ok: true,
    workflow: wf,
    detail: {
      engine: 'moss',
      model: m.file,
      fast,
      steps,
      cfg,
      sampler,
      scheduler,
      chain: chain.added,
      spectrum,
      applied: r.report?.applied ?? [],
    },
  }
}
