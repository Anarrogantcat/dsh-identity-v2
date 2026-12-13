// 像素级局部编辑（2026-12-13）：原图 + 黑白遮罩，白改黑保。
// 这条链路的三个关键点各测一遍：
//   1. 模板里的 LoadImageMask 必须在节点白名单里，否则整个编辑分支会被「没登记的节点」拦死；
//   2. 带了遮罩 → 必须真的把 MASK 接到 TextEncodeQwenImage21GH.mask，而不是静默忽略；
//   3. 没带遮罩 → 不许乱接（否则模板里占位的 edit-mask.png 会被当成遮罩，把人图整片重画）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const wf = await import(pathToFileURL(path.join(root, 'capability/workflow.js')).href)
const { resolveMediaImages } = await import(pathToFileURL(path.join(root, 'capability/draw.js')).href)
const template = JSON.parse(await readFile(path.join(root, 'assets/comfyui/qwen21_edit.json'), 'utf8'))

test('编辑模板里的 LoadImageMask 是登记过的节点（不然编辑分支直接报错）', () => {
  const bad = wf.validateWorkflow(template)
  assert.equal(bad.ok, true, `不该有没登记的节点：${JSON.stringify(bad.unknown ?? [])}`)
  assert.ok(wf.KNOWN_NODE_TYPES.includes('LoadImageMask'))
})

test('带遮罩：LoadImageMask.image 换成上传名，MASK 接到编码器 mask 口', () => {
  const build = wf.qwenEditBuilder(template)
  const out = build({ prompt: '把白裙换成红色', maskName: 'edit-mask-123.png', canvas: { width: 1024, height: 1024 } })
  const maskId = Object.keys(out).find((id) => out[id]?.class_type === 'LoadImageMask')
  assert.ok(maskId, '模板里得有 LoadImageMask')
  assert.equal(out[maskId].inputs.image, 'edit-mask-123.png')
  assert.equal(out[maskId].inputs.channel, 'red', '遮罩默认读红色通道')
  const enc = out[Object.keys(out).find((id) => out[id]?.class_type === 'TextEncodeQwenImage21GH')].inputs
  assert.deepEqual(enc.mask, [maskId, 0], '遮罩必须挂到 mask 口，否则等于没传')
  assert.ok(out.__report.applied.includes('mask'))
})

test('没带遮罩：不接 mask 口，报告里明确 skipped', () => {
  const build = wf.qwenEditBuilder(template)
  const out = build({ prompt: '把白裙换成红色' })
  const enc = out[Object.keys(out).find((id) => out[id]?.class_type === 'TextEncodeQwenImage21GH')].inputs
  assert.equal(enc.mask, undefined, '没遮罩却挂了 mask，会去读模板占位图，输出不可控')
  assert.ok(out.__report.skipped.includes('mask'))
  assert.ok(!out.__report.applied.includes('mask'))
})

test('遮罩只认这次上传的文件名，不吃默认占位名', () => {
  const build = wf.qwenEditBuilder(template, { maskName: 'from-defaults.png' })
  // ctx 优先：显式传了就用显式的
  const a = build({ maskName: 'ctx-wins.png' })
  const aMask = Object.keys(a).find((id) => a[id]?.class_type === 'LoadImageMask')
  assert.equal(a[aMask].inputs.image, 'ctx-wins.png')
  // 没传 ctx 才用 defaults（defaults 来自 draw 上传结果，不是模板里的 edit-mask.png）
  const b = build({})
  const bMask = Object.keys(b).find((id) => b[id]?.class_type === 'LoadImageMask')
  assert.equal(b[bMask].inputs.image, 'from-defaults.png')
  assert.notEqual(b[bMask].inputs.image, 'edit-mask.png')
})

test('带遮罩时画布放宽到 2048（不然整张按 1536 重画，人会被画变形）', () => {
  const canvas = { width: 2048, height: 1152 }
  const capped = wf.qwenEditBuilder(template)({ prompt: 'x', maskName: 'm.png', canvas })
  const wide = wf.qwenEditBuilder(template, { maskName: 'm.png', maxSide: 2048 })({ prompt: 'x', canvas })
  const encOf = (o) => o[Object.keys(o).find((id) => o[id]?.class_type === 'TextEncodeQwenImage21GH')].inputs
  const a = encOf(capped)
  const b = encOf(wide)
  assert.equal(Math.max(a.latent_width, a.latent_height), 1536, '不带 maxSide 时仍按 1536 压')
  assert.equal(Math.max(b.latent_width, b.latent_height), 2048, 'maxSide=2048 时不再压到 1536')
})

test('resolveMediaImages 按顺序取两张本地图，limit 生效', async () => {  const dir = path.join(os.tmpdir(), `mask-test-${Date.now()}`)
  await mkdir(dir, { recursive: true })
  const a = path.join(dir, 'a.png')
  const b = path.join(dir, 'b.png')
  const c = path.join(dir, 'c.png')
  await writeFile(a, 'png')
  await writeFile(b, 'png')
  await writeFile(c, 'png')
  try {
    const got = await resolveMediaImages([
      { type: 'image', path: a },
      { type: 'image', path: b },
      { type: 'image', path: c },
    ])
    assert.deepEqual(got, [a, b], '只取前两张：第一张原图、第二张遮罩')
    const one = await resolveMediaImages([{ type: 'image', path: a }], 1)
    assert.deepEqual(one, [a])
    const none = await resolveMediaImages([{ type: 'text', text: '无关' }])
    assert.deepEqual(none, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
