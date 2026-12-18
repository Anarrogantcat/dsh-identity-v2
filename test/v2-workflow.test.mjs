import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DEFAULTS } from '../core/infra/config.js'
import { buildMoss, MOSS_SPECTRUM_DEFAULTS, stripMossSpectrum } from '../capability/moss.js'
import { validateWorkflow, analyze } from '../capability/workflow.js'
import { catalog } from '../capability/lora-catalog.js'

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

test('M0: 单次关 Spectrum 或快档时不插 Spectrum，也不改默认 50 步', () => {
  const off = buildMoss(TEMPLATE, { prompt: 'test', negative: 'bad', width: 1024, height: 1280, seed: 1, model: 'dirty', spectrum: false, loras: [] })
  assert.equal(off.ok, true)
  assert.equal(off.detail.steps, 50)
  assert.equal(off.detail.spectrum.enabled, false)
  assert.equal(Object.values(off.workflow).some((n) => n.class_type === 'SpectrumMOSSImageAdaptive'), false)
  const fast = buildMoss(TEMPLATE, { prompt: 'test', negative: 'bad', width: 1024, height: 1280, seed: 1, model: 'dirty', fast: true, loras: [] })
  assert.equal(fast.ok, true)
  assert.equal(fast.detail.steps, 8)
  assert.equal(fast.detail.spectrum.enabled, false)
  assert.equal(fast.detail.chain.includes('dmd2'), true)
})
