import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const oldData = process.env.IDENTITY_V2_DATA
const oldLora = process.env.IDENTITY_V2_LORA_DIR
const tmp = await mkdtemp(path.join(os.tmpdir(), 'lora-delete-sync-'))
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
const { scanLoras, readLocalLoraBook } = await import('../capability/loraIntake.js')
const { catalog } = await import('../capability/lora-catalog.js')

after(async () => {
  if (oldData === undefined) delete process.env.IDENTITY_V2_DATA; else process.env.IDENTITY_V2_DATA = oldData
  if (oldLora === undefined) delete process.env.IDENTITY_V2_LORA_DIR; else process.env.IDENTITY_V2_LORA_DIR = oldLora
  await rm(tmp, { recursive: true, force: true })
})

test('删除已扫描的 LoRA 文件后，整目录重扫会清理旧登记（指定子集扫描不误删）', async () => {
  const a = path.join(loraDir, 'NSS_MOSS_v2.safetensors')
  const b = path.join(loraDir, 'Moss-nai5-其三.safetensors')
  for (const [f, name] of [[a, 'a'], [b, 'b']]) await writeFile(f, safetensorsBuffer({ 'modelspec.architecture': 'moss/lora', name }))
  const r1 = await scanLoras({ dir: loraDir })
  assert.equal(r1.ok, true)
  assert.equal(r1.added, 2)
  assert.equal(r1.removed, 0)
  assert.ok((await readLocalLoraBook()).items['NSS_MOSS_v2.safetensors'])

  await rm(a, { force: true })
  // 指定 names 的子集扫描不能把未涉及的条目误删
  const subset = await scanLoras({ dir: loraDir, names: ['Moss-nai5-其三.safetensors'] })
  assert.equal(subset.removed, 0)
  assert.ok((await readLocalLoraBook()).items['NSS_MOSS_v2.safetensors'], '子集扫描不应删未扫条目')

  const r2 = await scanLoras({ dir: loraDir })
  assert.equal(r2.ok, true)
  assert.equal(r2.total, 1)
  assert.equal(r2.removed, 1, '整目录扫描应清理已删除文件')
  const book = await readLocalLoraBook()
  assert.equal(book.items['NSS_MOSS_v2.safetensors'], undefined)
  assert.ok(book.items['Moss-nai5-其三.safetensors'])
})

test('ComfyUI 在线清单是文件存在性的硬事实：已删除的 notes 条目不再出现在 catalog；离线仍保留说明兜底', async () => {
  const realFetch = globalThis.fetch
  const original = await readLocalLoraBook()
  const names = Object.keys(original.items)
  assert.deepEqual(names, ['Moss-nai5-其三.safetensors'])
  // 模拟 ComfyUI 的 object_info 只列出现存文件（不含已删除的 Detailer-KREA2）
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/object_info')) {
      return { ok: true, status: 200, json: async () => ({ LoraLoader: { input: { required: { lora_name: [names, {}] } } } }) }
    }
    throw new Error('unexpected fetch ' + url)
  }
  try {
    const online = await catalog('http://fake-local-comfy')
    assert.equal(online.localOk, true)
    assert.equal(online.entries.some((e) => e.name === 'Detailer-KREA2.safetensors'), false, '已删除文件不该再列出')
    assert.ok(online.entries.some((e) => e.name === 'Moss-nai5-其三.safetensors'))
    // 离线时仍可用说明表兜底；它只是说明，不代表文件存在（total=null, localOk=false）
    globalThis.fetch = async () => { throw new Error('offline') }
    const offline = await catalog('http://127.0.0.1:1')
    assert.equal(offline.localOk, false)
    assert.equal(offline.total, null)
    assert.ok(offline.entries.some((e) => e.name === 'Detailer-KREA2.safetensors'), '离线说明表兜底仍可见')
  } finally {
    globalThis.fetch = realFetch
  }
})
