import test from 'node:test'
import assert from 'node:assert/strict'
import { buildMultiRefWorkflow } from '../capability/drawExtras.js'
import { capabilityEntries } from '../capability/builtin.js'
import { dispatch, parse, COMMANDS } from '../core/commands.js'
import { registerCapability, unregisterCapability, getCapability } from '../core/registry.js'

const IDS = ['多图参考', '风格迁移', '风格混合', '白模渲染', '室内概念', '产品概念', '建筑概念']

test('P6: 多图参考 workflow 接到 image_01..N 且不足两张报错', () => {
  const wf = buildMultiRefWorkflow({ sourceNames: ['a.png', 'b.png', 'c.png'], prompt: '融合', seed: 7 })
  assert.equal(wf['20'].class_type, 'LoadImage')
  assert.equal(wf['22'].class_type, 'LoadImage')
  assert.equal(wf['5'].class_type, 'TextEncodeQwenImage21GH')
  assert.deepEqual(wf['5'].inputs.image_01, ['20', 0])
  assert.deepEqual(wf['5'].inputs.image_02, ['21', 0])
  assert.deepEqual(wf['5'].inputs.image_03, ['22', 0])
  assert.equal(wf['5'].inputs.latent_width, 768)
  assert.equal(wf['5'].inputs.latent_height, 1024)
  assert.equal(wf['12'].class_type, 'SaveImage')
  assert.throws(() => buildMultiRefWorkflow({ sourceNames: ['a.png'], prompt: 'x' }), /至少需要 2 张/)
})

test('P6: 收口 7 命令已注册，缺图/缺参明确报错', async () => {
  const entries = new Map(capabilityEntries().map((x) => [x.id, x]))
  for (const id of IDS) {
    assert.ok(COMMANDS.some((x) => x.name === id), `COMMANDS 缺 ${id}`)
    assert.ok(entries.get(id), `builtin 缺 ${id}`)
  }
  for (const s of ['多图参考 融合', '风格迁移 水彩', '风格混合 少女', '白模渲染 上色', '室内概念 客厅', '产品概念 耳机', '建筑概念 美术馆']) {
    const p = parse('#' + s); assert.equal(p.ok, true, s); assert.ok(IDS.includes(p.name), s)
  }
  const originals = new Map(IDS.map((id) => [id, getCapability(id)]))
  try {
    for (const id of IDS) registerCapability(entries.get(id))
    const msg = async (text) => dispatch({ ev: { text, who: 'u', scope: 'dm:u' }, cfg: {} })
    assert.equal((await msg('#多图参考 融合')).code, 'need_images')
    assert.equal((await msg('#风格迁移 水彩')).code, 'need_image')
    assert.equal((await msg('#白模渲染 上色')).code, 'need_image')
    assert.equal((await msg('#室内概念')).code, 'bad_request')
    assert.equal((await msg('#产品概念')).code, 'bad_request')
    assert.equal((await msg('#建筑概念')).code, 'bad_request')
  } finally {
    for (const id of IDS) { const o = originals.get(id); if (o) registerCapability(o); else unregisterCapability(id) }
  }
})
