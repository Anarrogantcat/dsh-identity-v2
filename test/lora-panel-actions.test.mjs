import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const oldData = process.env.IDENTITY_V2_DATA
const oldLora = process.env.IDENTITY_V2_LORA_DIR
const tmp = await mkdtemp(path.join(os.tmpdir(), 'lora-panel-actions-'))
const loraDir = path.join(tmp, 'loras')
await mkdir(loraDir)
process.env.IDENTITY_V2_DATA = path.join(tmp, 'data')
process.env.IDENTITY_V2_LORA_DIR = loraDir

function safetensorsBuffer(metadata = {}) {
  const head = JSON.stringify({ __metadata__: metadata, weight: { dtype: 'F32', shape: [1], data_offsets: [0, 0] } })
  const b = Buffer.from(head, 'utf8')
  const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(b.length))
  return Buffer.concat([len, b])
}
await writeFile(path.join(loraDir, 'NSS_MOSS_v2.safetensors'), safetensorsBuffer({
  'modelspec.architecture': 'moss/lora', ss_base_model_version: 'moss_image', ss_tag_frequency: JSON.stringify({ '1_': { '@NJSW33T': 1 } }),
}))
await writeFile(path.join(loraDir, 'moss_sft_4step_test.safetensors'), safetensorsBuffer({
  'modelspec.architecture': 'moss/lora', base: 'OpenMOSS-Team/MOSS-Image-SFT', steps: '4', method: 'eDMD + LADD',
}))

const P = await import('../index.js')
const { readLocalLoraBook } = await import('../capability/loraIntake.js')

const routes = new Map()
const ws = { register({ path: p, handler }) { routes.set(p, handler); return () => routes.delete(p) } }
const logger = { error() {}, log() {}, info() {}, warn() {} }
const ctx = { logger, webServer: ws, inject(_services, cb) { cb({ webServer: ws }) }, effect() {} }
const mounted = P.mountRoutes(ctx, { logger })
assert.equal(mounted.ok, true, 'mountRoutes 应成功')

async function post(body) {
  const handler = routes.get(P.PANEL_PATH)
  const raw = JSON.stringify(body)
  const req = {
    method: 'POST', headers: { 'content-length': String(Buffer.byteLength(raw)) },
    on(e, f) { if (e === 'data') f(Buffer.from(raw)); if (e === 'end') f() },
  }
  const res = { code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } }
  await handler(req, res)
  assert.equal(res.code, 200)
  return JSON.parse(res.body)
}

after(async () => {
  try { mounted.dispose?.() } catch {}
  if (oldData === undefined) delete process.env.IDENTITY_V2_DATA; else process.env.IDENTITY_V2_DATA = oldData
  if (oldLora === undefined) delete process.env.IDENTITY_V2_LORA_DIR; else process.env.IDENTITY_V2_LORA_DIR = oldLora
  await rm(tmp, { recursive: true, force: true })
})

test('面板 LoRA：扫描 → 采用 → 拒绝 → 恢复待验收（同一 action 入口）', async () => {
  const scan = await post({ action: 'lora.scan' })
  assert.equal(scan.ok, true, JSON.stringify(scan))
  assert.equal(scan.data.total, 2)
  assert.equal(scan.data.added, 2)
  assert.equal(scan.data.pending, 2)
  let book = await readLocalLoraBook()
  assert.equal(book.items['NSS_MOSS_v2.safetensors'].status, 'pending')

  const adopt = await post({ action: 'lora.adopt', name: 'NSS_MOSS_v2.safetensors' })
  assert.equal(adopt.ok, true, JSON.stringify(adopt))
  assert.equal(adopt.data.item.status, 'tested')
  book = await readLocalLoraBook()
  assert.equal(book.items['NSS_MOSS_v2.safetensors'].tested, true)

  const reject = await post({ action: 'lora.reject', name: 'moss_sft_4step_test.safetensors' })
  assert.equal(reject.ok, true)
  assert.equal(reject.data.item.status, 'rejected')
  assert.equal((await readLocalLoraBook()).items['moss_sft_4step_test.safetensors'].tested, false)

  const reset = await post({ action: 'lora.reset', name: 'NSS_MOSS_v2.safetensors' })
  assert.equal(reset.ok, true)
  assert.equal(reset.data.item.status, 'pending')
  assert.equal((await readLocalLoraBook()).items['NSS_MOSS_v2.safetensors'].tested, false)
})

test('面板 LoRA：缺名/未登记/加速条 A-B 拒绝，不假装成功', async () => {
  assert.equal((await post({ action: 'lora.adopt' })).code, 'bad_request')
  assert.equal((await post({ action: 'lora.reject', name: 'missing.safetensors' })).code, 'not_found')
  const abAccel = await post({ action: 'lora.ab', name: 'moss_sft_4step_test.safetensors' })
  assert.equal(abAccel.ok, false)
  assert.equal(abAccel.code, 'accel_not_supported')
})
