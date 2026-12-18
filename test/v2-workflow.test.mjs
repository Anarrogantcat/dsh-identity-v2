import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DEFAULTS } from '../core/infra/config.js'
import { buildMoss, MOSS_SPECTRUM_DEFAULTS, MOSS_4STEP_SIGMAS, semanticMossStyle, mossNsfwIntent, stripMossSpectrum, applyMossManualSigmas } from '../capability/moss.js'
import { validateWorkflow, analyze, applyTiledVae } from '../capability/workflow.js'
import { catalog } from '../capability/lora-catalog.js'
import { stripHashDrawPrefix, shouldEnrichPrompt } from '../capability/draw.js'
import { compose } from '../capability/prompt.js'
import { parseSeedMatrixArgs } from '../capability/drawMatrix.js'
import { parseVariantArgs, runVariantSheet } from '../capability/drawVariants.js'

const TEMPLATE = JSON.parse(await readFile(new URL('../assets/comfyui/moss_base.json', import.meta.url), 'utf8'))
const NOTES = JSON.parse(await readFile(new URL('../assets/comfyui/lora-notes.json', import.meta.url), 'utf8'))
const byName = new Map(NOTES.map((x) => [x.name, x]))

test('M0: 内置默认是 Muse V4 fp8 / Dirty 50 步官方参数', () => {
  assert.equal(DEFAULTS.draw.baseModel, 'Muse By Stable Yogi Krea2 V4.0 Extended CIV fp8-scaled C86.safetensors')
  assert.equal(DEFAULTS.draw.engine, 'krea2')
  assert.equal(DEFAULTS.draw.moss.model, 'dirty')
  assert.equal(DEFAULTS.draw.moss.fineSteps, 50)
  assert.equal(DEFAULTS.draw.moss.fineCfg, 3)
  assert.equal(DEFAULTS.draw.moss.fineSampler, 'euler')
  assert.equal(DEFAULTS.draw.moss.fineScheduler, 'sgm_uniform')
  assert.equal(DEFAULTS.draw.moss.spectrum, true)
  assert.equal(DEFAULTS.draw.moss.fastSteps, 25)
  assert.equal(DEFAULTS.draw.moss.style, '')
  assert.ok(DEFAULTS.draw.moss.loras.some((x) => x.name === 'moss_pussy_lora_v3.0.safetensors'))
  assert.equal(DEFAULTS.draw.negative.length, 0)
  assert.equal(DEFAULTS.draw.moss.negative.length, 0)
  const k2Defs = DEFAULTS.draw.loras.defaults.map((x) => x.name)
  assert.equal(k2Defs.some((n) => /RealisticSnapshotKrea2V2|photoreal_epoch_10e9|realism_engine_krea2/.test(n)), false)
  assert.ok(k2Defs.includes('Detailer-KREA2.safetensors'))
})

test('M0: NSS/moss_pussy 不再误标成 zimage；6 个新 LoRA 已登记', () => {
  for (const name of ['NSS_MOSS_v2.safetensors', 'moss_pussy_lora_v3.0.safetensors', 'moss_pussy_lora_v3.0_8steps_dmd2_only.safetensors', 'MOSSRealisticSnapshotV1.safetensors', 'MysticXXX-Moss-V1.safetensors']) {
    const e = byName.get(name)
    assert.ok(e, name)
    assert.equal(e.arch, 'moss', name)
    assert.equal(e.invalid, false, name)
  }
  assert.deepEqual(byName.get('NSS_MOSS_v2.safetensors').triggers, ['@NJSW33T'])
  assert.deepEqual(byName.get('Moss-nai5-其三.safetensors').triggers, ['@painterly cine'])
  assert.deepEqual(byName.get('mossE794BBE9A38EE58D8AE58699E5AE.d0eac36415a470f6b58bb2f3966d8575.safetensors').triggers, ['@neoanime'])
  const accel = [byName.get('moss_base_4step_chk27000_rank_64_lora_comfyui.safetensors'), byName.get('moss_sft_4step_chk60000_rank_64_lora_comfyui.safetensors')]
  assert.deepEqual(accel.map((x) => x.role), ['accel', 'accel'])
  assert.deepEqual(accel.map((x) => x.subBase), ['base', 'sft'])
  assert.deepEqual(accel.map((x) => x.steps), [4, 4])
  assert.equal(byName.get('Moss-nai5-其三.safetensors').noAccel, true)
  assert.equal(byName.get('mossE794BBE9A38EE58D8AE58699E5AE.d0eac36415a470f6b58bb2f3966d8575.safetensors').noAccel, true)
})

test('M0: 旧 probe 不再覆盖新 MOSS 笔记（NSS 不再是 invalid=true）', async () => {
  const cat = await catalog('http://127.0.0.1:1')
  const nss = cat.entries.find((x) => x.name === 'NSS_MOSS_v2.safetensors')
  assert.equal(nss.arch, 'moss')
  assert.equal(nss.invalid, false)
  assert.equal(nss.probe, '待测')
  const accel = cat.entries.find((x) => x.name === 'moss_base_4step_chk27000_rank_64_lora_comfyui.safetensors')
  assert.equal(accel.role, 'accel')
  assert.equal(accel.tested, false)
})

test('M0: MOSS 默认质量档是 50 步 euler/sgm_uniform + Spectrum，KSampler.steps 仍是 50', () => {
  const r = buildMoss(TEMPLATE, { prompt: 'test', negative: 'bad', width: 1536, height: 2048, seed: 1, model: 'dirty', loras: [] })
  assert.equal(r.ok, true)
  assert.equal(r.detail.fast, false)
  assert.equal(r.detail.steps, 50)
  assert.equal(r.detail.cfg, 3)
  assert.equal(r.detail.sampler, 'euler')
  assert.equal(r.detail.scheduler, 'sgm_uniform')
  assert.equal(r.detail.spectrum.enabled, true)
  const ks = Object.values(r.workflow).find((n) => n.class_type === 'KSampler')
  assert.equal(ks.inputs.steps, 50)
  const sp = Object.values(r.workflow).find((n) => n.class_type === 'SpectrumMOSSImageAdaptive')
  assert.ok(sp)
  assert.deepEqual(ks.inputs.model, [r.detail.spectrum.id, 0])
  for (const [k, v] of Object.entries(MOSS_SPECTRUM_DEFAULTS)) assert.equal(sp.inputs[k], v, k)
  const slg = Object.values(r.workflow).find((n) => n.class_type === 'SkipLayerGuidanceDiTSimple')
  assert.equal(slg.inputs.start_percent, 0)
  assert.equal(slg.inputs.end_percent, 1)
  assert.equal(validateWorkflow(r.workflow).ok, true)
  assert.equal(analyze(r.workflow).samplers.length, 1)
  assert.equal(r.detail.chain.includes('dmd2'), false)
})

test('M0: 去掉 Spectrum 时恢复 KSampler 模型链与 SLG 0–0.5，50 步不变', () => {
  const r = buildMoss(TEMPLATE, { prompt: 'test', negative: 'bad', width: 1024, height: 1280, seed: 1, model: 'dirty', loras: [] })
  assert.equal(r.detail.spectrum.enabled, true)
  const strip = stripMossSpectrum(r.workflow)
  assert.equal(strip.ok, true)
  assert.equal(Object.values(r.workflow).some((n) => n.class_type === 'SpectrumMOSSImageAdaptive'), false)
  const ks = Object.values(r.workflow).find((n) => n.class_type === 'KSampler')
  assert.equal(ks.inputs.steps, 50)
  assert.equal(String(ks.inputs.model?.[0] ?? '').startsWith('sp'), false)
  const slg = Object.values(r.workflow).find((n) => n.class_type === 'SkipLayerGuidanceDiTSimple')
  assert.equal(slg.inputs.end_percent, 0.5)
})

test('M3b: 4step profile 可注入 metadata sigmas（ManualSigmas + SamplerCustomAdvanced）', () => {
  const r = buildMoss(TEMPLATE, { prompt: 'test', negative: 'bad', width: 1024, height: 1280, seed: 7, model: 'base', fast: false, steps: 4, cfg: 1, sampler: 'euler', scheduler: 'normal', spectrum: false, loras: [] })
  assert.equal(r.ok, true)
  const ms = applyMossManualSigmas(r.workflow, { sigmas: MOSS_4STEP_SIGMAS, sampler: 'euler', cfg: 1, seed: 7 })
  assert.equal(ms.ok, true)
  assert.equal(Object.values(r.workflow).some((n) => n.class_type === 'KSampler'), false)
  assert.ok(Object.values(r.workflow).some((n) => n.class_type === 'SamplerCustomAdvanced'))
  assert.equal(Object.values(r.workflow).find((n) => n.class_type === 'ManualSigmas').inputs.sigmas, MOSS_4STEP_SIGMAS)
  const decode = Object.values(r.workflow).find((n) => n.class_type === 'VAEDecode')
  assert.equal(String(decode.inputs.samples[0]), ms.samplerId)
  assert.equal(validateWorkflow(r.workflow).ok, true)
})

test('M3b: 自然语言长句语义自动选 MOSS 风格（不要求 @触发词）', () => {
  assert.equal(semanticMossStyle('画成油画那种厚涂质感，油彩笔触明显，湿润的古典氛围', '').id, 'moss.style.painterly')
  assert.equal(semanticMossStyle('半写实CG动画渲染，游戏立绘，PBR皮肤材质，眼睛有高光', '').id, 'moss.style.neoanime')
  assert.equal(semanticMossStyle('电影感数字插画，戏剧性光影，发光眼神，浅景深', '').id, 'moss.style.niji')
  assert.equal(semanticMossStyle('窗边自然光，写实摄影，一位成年女性的半身肖像', '').id, null)
  assert.equal(mossNsfwIntent('她赤裸上身，露点，要求真实皮肤纹理和乳头细节', '').on, true)
  assert.equal(mossNsfwIntent('她穿米白色针织衫站在窗前，自然光', '').on, false)
})

test('M0: 单次关 Spectrum 或快档时不插 Spectrum，也不改默认 50 步', () => {
  const off = buildMoss(TEMPLATE, { prompt: 'test', negative: 'bad', width: 1024, height: 1280, seed: 1, model: 'dirty', spectrum: false, loras: [] })
  assert.equal(off.ok, true)
  assert.equal(off.detail.steps, 50)
  assert.equal(off.detail.spectrum.enabled, false)
  assert.equal(Object.values(off.workflow).some((n) => n.class_type === 'SpectrumMOSSImageAdaptive'), false)
  const fast = buildMoss(TEMPLATE, { prompt: 'test', negative: 'bad', width: 1024, height: 1280, seed: 1, model: 'dirty', fast: true, loras: [] })
  assert.equal(fast.ok, true)
  assert.equal(fast.detail.steps, 25)
  assert.equal(fast.detail.spectrum.enabled, false)
  assert.equal(fast.detail.chain.includes('dmd2'), false)
})

test('M3b: 直接传 #画 的命令词不进最终提示词', () => {
  assert.equal(stripHashDrawPrefix('#画 油画湿润厚涂，少女'), '油画湿润厚涂，少女')
  assert.equal(stripHashDrawPrefix('#画#画 油画'), '油画')
  assert.equal(stripHashDrawPrefix('油画厚涂，少女'), '油画厚涂，少女')
})

test('M5: 自动补充/优化只对简短一句话自然语言生效', () => {
  assert.equal(shouldEnrichPrompt('一位银发少女在雪夜窗边看书', {}), true)
  assert.equal(shouldEnrichPrompt('整幅画用厚重的油彩一层层堆叠，湿润的古典气息，画布上笔触粗粝，一位银发少女在雪夜窗边看书，暖灯，厚涂油彩', {}), false)
  assert.equal(shouldEnrichPrompt('一位少女，站在窗边，看着雪，暖黄灯光，黑色长发，白色毛衣，电影感斜侧光', {}), false)
  assert.equal(shouldEnrichPrompt('masterpiece, 1girl, solo, best quality, long silver hair, snowy window, warm lamp', {}), false)
  assert.equal(shouldEnrichPrompt('一个女孩。一个男孩。两只猫。', {}), false)
  assert.equal(shouldEnrichPrompt('一位银发少女在雪夜窗边看书', { draw: { promptEnrich: false } }), false)
})

test('M5: 长/详细提示词 preserveAll 不按 token 预算截断，尾部仍完整', () => {
  const many = Array.from({ length: 120 }, (_, i) => `细节词${i}`)
  many[119] = '最后一缕光完整尾部'
  const text = many.join('，')
  const c = compose({ text, preserveAll: true, poseRules: false, materialRules: false, faceVary: false })
  assert.equal(c.ok, true)
  assert.equal(c.data.truncated, false)
  assert.ok(c.data.prompt.includes('最后一缕光完整尾部'))
  assert.equal(c.data.segments.length, 120)
})

test('P5: 种子矩阵参数解析（范围、去重、2–6 张限制）', () => {
  const a = parseSeedMatrixArgs('101,202-204 一位银发少女在窗边看书')
  assert.equal(a.ok, true)
  assert.deepEqual(a.seeds, [101, 202, 203, 204])
  assert.equal(a.prompt, '一位银发少女在窗边看书')
  assert.equal(parseSeedMatrixArgs('101 只有一张').ok, false)
  assert.equal(parseSeedMatrixArgs('1,2,3,4,5,6,7 太多了').ok, false)
})

test('P3: 角色差分参数解析要求固定角色并映射四变体', () => {
  const face = parseVariantArgs('表情 画你：坐在窗边看书')
  assert.equal(face.ok, true)
  assert.equal(face.type, '表情')
  assert.equal(face.prompt, '画你：坐在窗边看书')
  assert.equal(face.variants.length, 4)
  assert.deepEqual(parseVariantArgs('服装 画我：在樱花树下').variants, [
    '穿着白色连衣裙', '穿着黑色皮夹克', '穿着米色针织衫', '穿着深蓝色制服',
  ])
  assert.equal(parseVariantArgs('表情 一位银发少女').ok, false)
  assert.equal(parseVariantArgs('姿势 画你：站立').ok, false)
  assert.equal(parseVariantArgs('动作').ok, false)
})

test('P3: 差分通过现有 draw 主链逐张跑完，同 seed、4 张独立结果且不吞失败', async () => {
  const calls = []
  const runDraw = async (input) => {
    calls.push(input)
    if (calls.length === 2) return { ok: false, error: '模拟失败' }
    return { ok: true, data: { saved: { path: `out-${calls.length}.png` }, ms: calls.length * 10 } }
  }
  const r = await runVariantSheet({
    type: '动作', prompt: '画你：在窗边', cfg: { x: 1 }, scene: 'web', userKey: 'u', seed: 777,
    canvas: { width: 512, height: 768 }, runDraw,
  })
  assert.equal(calls.length, 4)
  assert.deepEqual(calls.map((c) => c.seed), [777, 777, 777, 777])
  assert.deepEqual(calls.map((c) => c.source), ['variant-sheet', 'variant-sheet', 'variant-sheet', 'variant-sheet'])
  assert.equal(calls[0].text, '#画 画你：在窗边，安静地站着')
  assert.deepEqual(calls[0].canvas, { width: 512, height: 768 })
  assert.equal(r.ok, true)
  assert.equal(r.okCount, 3)
  assert.equal(r.failCount, 1)
  assert.equal(r.results[1].ok, false)
  assert.equal(r.results[1].error, '模拟失败')
  assert.equal(r.media.length, 3)
  assert.equal(r.media[0].name, '动作-1.png')
})

test('M4: OOM 同档恢复可把 VAEDecode 换成 VAEDecodeTiled 且不降尺寸/步数', () => {
  const wf = { 1: { class_type: 'VAEDecode', inputs: { samples: ['9', 0], vae: ['3', 0] } } }
  const r = applyTiledVae(wf)
  assert.equal(r.ok, true)
  assert.equal(wf['1'].class_type, 'VAEDecodeTiled')
  assert.deepEqual(wf['1'].inputs.samples, ['9', 0])
  assert.equal(wf['1'].inputs.tile_size, 512)
  assert.equal(wf['1'].inputs.overlap, 64)
  assert.equal(validateWorkflow(wf).ok, true)
})
