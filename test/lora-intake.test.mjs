import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseSafetensorsHeader, classifyLoraMetadata, scanLoras, readLocalLoraBook, setLoraStatus, defaultLoraDir } from '../capability/loraIntake.js'
import { catalog } from '../capability/lora-catalog.js'
import { buildLoraAbConfigs } from '../capability/loraAb.js'

function safetensorsBuffer(metadata = {}) {
  const head = JSON.stringify({ __metadata__: metadata, weight: { dtype: 'F32', shape: [1], data_offsets: [0, 0] } })
  const b = Buffer.from(head, 'utf8')
  const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(b.length))
  return Buffer.concat([len, b])
}

test('LoRA Intake: safetensors 头与 metadata 硬分类', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lora-head-'))
  const file = path.join(dir, 'moss_sft_4step_test.safetensors')
  await writeFile(file, safetensorsBuffer({
    'modelspec.architecture': 'moss/lora', ss_base_model_version: 'moss_image',
    base: 'OpenMOSS-Team/MOSS-Image-SFT', steps: '4', method: 'eDMD + LADD',
    sigmas: '1.0,0.91,0.717,0.024,0.0',
  }))
  const h = await parseSafetensorsHeader(file)
  assert.equal(h.ok, true)
  const c = classifyLoraMetadata(path.basename(file), h.metadata)
  assert.equal(c.engine, 'moss')
  assert.equal(c.subBase, 'sft')
  assert.equal(c.role, 'accel')
  assert.equal(c.steps, 4)
  assert.equal(c.scheduler, 'normal')
  assert.match(c.sigmas || '', /^1\.0/)
  await rm(dir, { recursive: true, force: true })
})

test('LoRA Intake: 扫描幂等、pending 不自动、采用后才 tested，并且不覆盖新目录', async () => {
  const oldData = process.env.IDENTITY_V2_DATA
  const oldLora = process.env.IDENTITY_V2_LORA_DIR
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'lora-intake-'))
  const loraDir = path.join(tmp, 'loras')
  await mkdir(loraDir)
  process.env.IDENTITY_V2_DATA = path.join(tmp, 'data')
  process.env.IDENTITY_V2_LORA_DIR = loraDir

  const meta = {
    'modelspec.architecture': 'moss/lora', ss_base_model_version: 'moss_image', ss_network_dim: '32',
    ss_tag_frequency: JSON.stringify({ '1_': { '@NJSW33T': 1 } }),
  }
  const nss = path.join(loraDir, 'NSS_MOSS_v2.safetensors')
  const sft4 = path.join(loraDir, 'moss_sft_4step_test.safetensors')
  await writeFile(nss, safetensorsBuffer(meta))
  await writeFile(sft4, safetensorsBuffer({ 'modelspec.architecture': 'moss/lora', base: 'OpenMOSS-Team/MOSS-Image-SFT', steps: '4', method: 'eDMD + LADD' }))

  const r1 = await scanLoras({ dir: loraDir })
  assert.equal(r1.ok, true)
  assert.equal(r1.total, 2)
  assert.equal(r1.added, 2)
  const book = await readLocalLoraBook()
  const n = book.items['NSS_MOSS_v2.safetensors']
  assert.equal(n.engine, 'moss')
  assert.equal(n.status, 'pending')
  assert.equal(n.tested, false)
  assert.equal(n.role, 'style') // 来自内置 notes 的人工分类
  assert.equal(n.subBase, 'base')
  assert.ok(n.triggers.includes('@NJSW33T'))
  assert.ok(n.sha256 && n.sha256.length === 64)
  const s = book.items['moss_sft_4step_test.safetensors']
  assert.equal(s.role, 'accel')
  assert.equal(s.subBase, 'sft')

  const c1 = await catalog('http://127.0.0.1:1')
  const e1 = c1.entries.find((e) => e.name === 'NSS_MOSS_v2.safetensors')
  assert.equal(e1.invalid, false)
  assert.equal(e1.tested, false)
  assert.equal(e1.role, 'style')

  const r2 = await scanLoras({ dir: loraDir })
  assert.equal(r2.unchanged, 2)
  assert.equal(r2.added, 0)

  const adopt = await setLoraStatus('NSS_MOSS_v2.safetensors', 'tested')
  assert.equal(adopt.ok, true)
  const c2 = await catalog('http://127.0.0.1:1')
  assert.equal(c2.entries.find((e) => e.name === 'NSS_MOSS_v2.safetensors').tested, true)
  const reject = await setLoraStatus('moss_sft_4step_test.safetensors', 'rejected')
  assert.equal(reject.ok, true)
  assert.equal((await readLocalLoraBook()).items['moss_sft_4step_test.safetensors'].tested, false)

  assert.equal((await setLoraStatus('missing.safetensors', 'tested')).ok, false)
  if (oldData === undefined) delete process.env.IDENTITY_V2_DATA; else process.env.IDENTITY_V2_DATA = oldData
  if (oldLora === undefined) delete process.env.IDENTITY_V2_LORA_DIR; else process.env.IDENTITY_V2_LORA_DIR = oldLora
  await rm(tmp, { recursive: true, force: true })
})

test('LoRA A/B 配置：从 base 移除候选，plus 手动加回，固定同一 prompt/seed', () => {
  const cfg = { draw: { engine: 'krea2', loras: { overlay: [] }, moss: { model: 'dirty', loras: [{ name: 'NSS_MOSS_v2.safetensors', strength: 0.6 }, { name: 'keep.safetensors', strength: 1 }], style: { name: 'NSS_MOSS_v2.safetensors', strength: 0.7 }, spectrum: true } } }
  const entry = { name: 'NSS_MOSS_v2.safetensors', engine: 'moss', subBase: 'base', role: 'style', suggestedStrength: 0.7 }
  const a = buildLoraAbConfigs(cfg, entry)
  assert.equal(a.engine, 'moss')
  assert.equal(a.base.draw.engine, 'moss')
  assert.equal(a.base.draw.loras.overlay.length, 0)
  assert.equal(a.plus.draw.loras.overlay.length, 1)
  assert.equal(a.plus.draw.loras.overlay[0].name, entry.name)
  assert.equal(a.plus.draw.loras.overlay[0].strength, 0.7)
  assert.equal(a.plus.draw.loras.overlay[0].engine, 'moss')
  assert.deepEqual(a.base.draw.moss.loras.map((x) => x.name), ['keep.safetensors'])
  assert.equal(a.base.draw.moss.style, false)
  assert.equal(a.base.draw.moss.fast, false)
  assert.equal(a.base.draw.moss.twoPass, false)
  assert.equal(a.base.draw.moss.spectrum, false)
  assert.equal(a.seed, 424242)
})
