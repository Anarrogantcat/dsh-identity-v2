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
import { build, analyze } from './workflow.js'

/** 连线引用长什么样：["4", 0]（workflow.js 里同名函数没有导出，这里按同口径判断）。 */
const isLink = (v) => Array.isArray(v) && v.length === 2 && typeof v[0] === 'string'

/** 底模别名 → 服务器上的文件名。主人装了新的动漫特化 MOSS 就加在这里。 */
export const MOSS_MODELS = Object.freeze({
  dirty: 'Dirty-MossV2.safetensors',
  sft: 'OneObsession_MOSS_SFT_v1-BF16.safetensors',
  miao: 'MiaoMiao Harem _MOSS_1.1_FP16.safetensors',
})

export const MOSS_DEFAULTS = Object.freeze({
  model: 'dirty',
  fast: true,
  dmd2: 'moss_pussy_lora_v3.0_8steps_dmd2_only.safetensors',
  style: { name: 'MysticXXX-Moss-V1.safetensors', strength: 0.7 },
  slg: true,
  fastSteps: 8,
  fastCfg: 1.0,
  fineSteps: 25,
  fineCfg: 2.5,
  fineSampler: 'er_sde',
  fineScheduler: 'simple',
  negative: 'nsfw, worst quality, bad anatomy, watermark, jpeg artifact',
})

/** 文本里的 MOSS 意图：'dirty' / 'sft' / 'miao' / 'moss' 泛称，其余返回 null。 */
export function mossHint(text = '') {
  const s = String(text || '')
  if (/用?\s*moss\s*画|moss\s*底模|moss\s*工作流/i.test(s)) return 'moss'
  if (/用?\s*moody\s*画|moody\s*底模/i.test(s)) return 'dirty'
  if (/用?\s*dirty\s*画|dirty\s*底模/i.test(s)) return 'dirty'
  if (/用?\s*sft\s*画/i.test(s)) return 'sft'
  if (/用?\s*miao\s*画|秒秒|喵喵/i.test(s)) return 'miao'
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
 * 造一张 MOSS 工作流。
 * @param {object} template assets/comfyui/moss_base.json
 * @param {object} o {prompt,negative,width,height,seed,model,fast,style,slg,steps,cfg,sampler,scheduler}
 */
export function buildMoss(template, o = {}) {
  const fast = o.fast !== false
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
    dmd2: fast ? o.dmd2 ?? MOSS_DEFAULTS.dmd2 : null,
    style,
    slg: o.slg !== false && MOSS_DEFAULTS.slg !== false,
  })
  if (!chain.ok) return { ok: false, error: chain.reason }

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
      applied: r.report?.applied ?? [],
    },
  }
}
