import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseOutpaintArgs, computeOutpaintPlan, buildInpaintWorkflow, buildOutpaintWorkflow, buildCutoutWorkflow,
} from '../capability/drawEdit.js'
import { capabilityEntries } from '../capability/builtin.js'
import { dispatch, COMMANDS, parse } from '../core/commands.js'
import { registerCapability, unregisterCapability, getCapability } from '../core/registry.js'

const P2_IDS = ['换装', '换背景', '换天气', '消除', '修手', '修脸', '修丝袜', '重打光', '老图修复', '局部重绘', '扩图', '抠图']

test('P2: 扩图参数解析与目标画布计算', () => {
  const a = parseOutpaintArgs('16:9 延续窗景和室内光影')
  assert.equal(a.ok, true)
  assert.equal(a.ratioKey, '16:9')
  assert.equal(a.hint, '延续窗景和室内光影')
  assert.equal(parseOutpaintArgs('16:10').ok, true)
  assert.equal(parseOutpaintArgs('7:5').ok, false)
  assert.equal(parseOutpaintArgs('').ok, false)
  const p = computeOutpaintPlan({ width: 512, height: 768, ratio: 16 / 9 })
  assert.equal(p.ok, true)
  assert.equal(p.width, 1376)
  assert.equal(p.height, 768)
  assert.equal(p.left + 512 + p.right, p.width)
  assert.equal(p.top + 768 + p.bottom, p.height)
  assert.ok(p.left > 0 && p.right > 0 && p.top === 0 && p.bottom === 0)
  const p2 = computeOutpaintPlan({ width: 512, height: 768, ratio: 16 / 10 })
  assert.equal(p2.width, 1248)
  assert.equal(p2.height, 768)
  const p3 = computeOutpaintPlan({ width: 1024, height: 512, ratio: 16 / 9 })
  assert.equal(p3.width, 1024)
  assert.equal(p3.height, 576)
  assert.ok(p3.top > 0 && p3.bottom > 0)
  assert.equal(computeOutpaintPlan({ width: 512, height: 512, ratio: 1 }).ok, false)
})

test('P2: 局部重绘 workflow 接线与 mask 外回贴原像素', () => {
  const w = buildInpaintWorkflow({ sourceName: 'src.png', maskName: 'mask.png', prompt: '换成金书', width: 512, height: 768, seed: 9 })
  assert.equal(w['4'].class_type, 'LoadImage')
  assert.equal(w['5'].inputs.mask[0], '15')
  assert.equal(w['20'].class_type, 'ImageCompositeMasked')
  assert.deepEqual(w['20'].inputs.destination, ['4', 0])
  assert.deepEqual(w['20'].inputs.source, ['11', 0])
  assert.deepEqual(w['20'].inputs.mask, ['15', 0])
  assert.deepEqual(w['12'].inputs.images, ['20', 0])
  assert.equal(w['6'].inputs.noise_seed, 9)
  const s = buildInpaintWorkflow({ sourceName: 'src.png', maskName: 'mask.png', prompt: 'x', width: 1024, height: 1024, seed: 1, scale: true })
  assert.equal(s['16'].class_type, 'ImageScale')
  assert.deepEqual(s['20'].inputs.destination, ['16', 0])
  assert.deepEqual(s['20'].inputs.mask, ['19', 0])
  assert.equal(s['5'].inputs.latent_width, 1024)
})

test('P2: 扩图 workflow 用原图 padding mask 回贴，抠图 Alpha 输出', () => {
  const w = buildOutpaintWorkflow({ sourceName: 'src.png', prompt: '扩展', width: 1376, height: 768, left: 432, top: 0, right: 432, bottom: 0, feathering: 32, seed: 11 })
  assert.equal(w['13'].class_type, 'ImagePadForOutpaint')
  assert.equal(w['13'].inputs.left, 432)
  assert.equal(w['13'].inputs.feathering, 32)
  assert.equal(w['5'].inputs.latent_width, 1376)
  assert.equal(w['5'].inputs.latent_height, 768)
  assert.deepEqual(w['5'].inputs.mask, ['13', 1])
  assert.deepEqual(w['18'].inputs.destination, ['13', 0])
  assert.deepEqual(w['18'].inputs.source, ['11', 0])
  assert.deepEqual(w['12'].inputs.images, ['18', 0])
  const c = buildCutoutWorkflow({ sourceName: 'src.png' })
  assert.equal(c['2'].inputs.model, 'RMBG-2.0')
  assert.equal(c['2'].inputs.background, 'Alpha')
  assert.equal(c['2'].inputs.refine_foreground, true)
  assert.deepEqual(c['3'].inputs.images, ['2', 0])
})

test('P2: 12 个编辑命令已在 COMMANDS/能力注册表，且缺图/缺 mask 有明确报错', async () => {
  const entries = new Map(capabilityEntries().map((x) => [x.id, x]))
  for (const id of P2_IDS) {
    assert.ok(COMMANDS.some((x) => x.name === id), `COMMANDS 缺少 ${id}`)
    assert.ok(entries.get(id), `builtin 缺少 ${id}`)
    assert.ok(entries.get(id).timeoutMs >= 15 * 60_000)
  }
  const sample = ['换装 白色连衣裙', '换背景 海边', '换天气 下雪', '消除 蝴蝶发饰', '修手', '修脸', '修丝袜', '重打光 黄昏逆光', '老图修复', '局部重绘 换书', '扩图 16:9', '抠图']
  for (const s of sample) {
    const p = parse('#' + s)
    assert.equal(p.ok, true, s)
    assert.ok(P2_IDS.includes(p.name), `${s} -> ${p.name}`)
  }
  const originals = new Map(P2_IDS.map((id) => [id, getCapability(id)]))
  try {
    for (const id of P2_IDS) registerCapability(entries.get(id))
    const msg = async (text) => dispatch({ ev: { text, who: 'u', scope: 'dm:u' }, cfg: {} })
    const a = await msg('#换装 白色连衣裙')
    assert.equal(a.ok, false)
    assert.equal(a.code, 'need_image')
    assert.match(a.say, /带一张原图/)
    const b = await msg('#局部重绘 换成红色的书')
    assert.equal(b.ok, false)
    assert.equal(b.code, 'need_mask')
    assert.match(b.say, /两张图/)
    const c = await msg('#扩图 不存在的比例')
    assert.equal(c.ok, false)
    assert.equal(c.code, 'bad_request')
    assert.match(c.say, /扩图/)
    const d = await msg('#抠图')
    assert.equal(d.ok, false)
    assert.equal(d.code, 'need_image')
  } finally {
    for (const id of P2_IDS) {
      const o = originals.get(id)
      if (o) registerCapability(o)
      else unregisterCapability(id)
    }
  }
})
