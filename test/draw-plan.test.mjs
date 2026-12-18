import test from 'node:test'
import assert from 'node:assert/strict'
import { pickCanvas } from '../capability/draw.js'
import { canvasPlan, enginePlan, resolutionPlan, buildDrawPlan } from '../capability/drawPlan.js'

const samples = [
  '', '画个女孩', '2560x1440 桌面壁纸', '16:9 风景', '21:9 宽银幕', '9:16 手机壁纸',
  '3:4 半身', '1:1 头像', '2:3 封面竖版', '2K 特写', '1K 草稿', '横屏 海报', '一张图，三个女孩，全身',
]

test('CanvasPlan 与旧 pickCanvas 输出一致（迁移双跑）', () => {
  for (const text of samples) {
    const a = canvasPlan(text, { longEdge: 2048 })
    const b = pickCanvas(text, { longEdge: 2048 })
    assert.equal(a.width, b.width, text)
    assert.equal(a.height, b.height, text)
    assert.equal(a.why, b.why, text)
  }
})

test('CanvasPlan 默认 1536×2048，显式像素/比例优先', () => {
  assert.deepEqual([canvasPlan('画个女孩').width, canvasPlan('画个女孩').height], [1536, 2048])
  assert.equal(canvasPlan('2560x1440 桌面壁纸').width, 2560)
  assert.equal(canvasPlan('2560x1440 桌面壁纸').height, 1440)
  assert.equal(canvasPlan('9:16 手机壁纸').width, 1152)
  assert.equal(canvasPlan('9:16 手机壁纸').height, 2048)
})

test('EnginePlan 优先级：显式/配置/文本意图/默认', () => {
  assert.equal(enginePlan({ text: '画猫', draw: { engine: 'krea2' }, input: {} }), 'krea2')
  assert.equal(enginePlan({ text: '用 MOSS 画猫', draw: { engine: 'krea2' }, input: {} }), 'moss')
  assert.equal(enginePlan({ text: '画猫', draw: { engine: 'moss' }, input: { engine: 'krea2' } }), 'krea2')
  assert.equal(enginePlan({ text: '画猫', draw: { engine: 'qwen' }, input: {}, branch: '' }), 'qwen')
  assert.equal(enginePlan({ text: '画猫', draw: { engine: 'qwen' }, input: {}, branch: 'img2img' }), 'krea2')
  assert.equal(enginePlan({ text: '画猫', draw: { engine: 'krea2' }, input: {}, branch: 'qwen' }), 'qwen')
})

test('ResolutionPlan：MOSS 默认直出；二采/快档/Krea2 two-stage 可解释', () => {
  const c = { width: 1536, height: 2048 }
  assert.equal(resolutionPlan({ engine: 'moss', branch: 'moss', draw: {}, canvas: c, moss: { fast: false, twoPass: false } }).mode, 'moss-direct')
  assert.equal(resolutionPlan({ engine: 'moss', branch: 'moss', draw: {}, canvas: c, moss: { fast: false, twoPass: true } }).mode, 'two-pass')
  assert.equal(resolutionPlan({ engine: 'krea2', branch: 'fast', draw: { twoStage: true }, canvas: c }).mode, 'two-stage')
  assert.equal(resolutionPlan({ engine: 'krea2', branch: 'img2img', draw: { twoStage: true }, canvas: c }).mode, 'direct')
})

test('buildDrawPlan 稳定 planId、带 LoRA 账本与版本', () => {
  const p = buildDrawPlan({ text: '画个女孩', draw: { engine: 'krea2', workflowVersion: 'v2' }, input: {}, branch: 'fast', canvas: { width: 1536, height: 2048, why: 'default' }, loras: [{ name: 'a.safetensors', strength: 0.7 }] })
  assert.match(p.planId, /^dp-[0-9a-f]{12}$/)
  assert.equal(p.engine, 'krea2')
  assert.equal(p.loras.count, 1)
  assert.equal(p.loras.keep[0].name, 'a.safetensors')
  assert.equal(p.workflowVersion, 'v2')
  assert.equal(p.resolution.width, 1536)
})
