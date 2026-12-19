import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8')

test('帮助卡全量同步：场景/主帮助/LoRA/状态/画风/画图卡都含新增能力或面板操作', () => {
  const scene = read('docs/help/scene-help.html')
  const main = read('docs/help/help-main.html')
  const lora = read('docs/help/lora-help.html')
  const status = read('docs/help/status-help.html')
  const style = read('docs/help/style-help.html')
  const draw = read('docs/help/draw-help.html')
  for (const k of ['#换装', '#换背景', '#消除', '#局部重绘', '#扩图', '#抠图', '#线稿上色', '#三视图', '#群像', '#电脑壁纸', '#轻小说封面', '#九宫格', '#超分', '#材质', '#参数矩阵', '#批量任务', '#多图参考', '#风格迁移', '#白模渲染', '#室内概念', '#产品概念', '#建筑概念']) {
    assert.ok(scene.includes(k), `scene-help 漏了 ${k}`)
  }
  assert.match(scene, /编辑换成ol套装/)
  assert.match(scene, /面板 LoRA 验收/)
  assert.match(scene, /不是 GPU 温度|不是精确 3D/)
  for (const k of ['#换装', '#换背景', '#消除', '#参数矩阵', '#批量任务', '#多图参考', '#风格迁移', '#白模渲染', '#建筑概念', '面板 · LoRA 验收']) {
    assert.ok(main.includes(k), `help-main 漏了 ${k}`)
  }
  assert.match(main, /#图生图 \/ #参考图/)
  assert.match(main, /#改图 \/ #重画/)
  assert.match(main, /编辑换成ol套装/)
  assert.match(lora, /现在可直接在面板操作/)
  assert.match(lora, /扫描新文件 \/ 试跑 \/ 采用 \/ 拒绝 \/ 恢复待验收/)
  assert.doesNotMatch(lora, /只读，采用仍走/)
  assert.match(status, /面板与 <code>#lora<\/code> 同源|面板与 #lora 同源/)
  assert.match(status, /可直接扫描新文件/)
  assert.match(style, /#风格迁移/)
  assert.match(draw, /带图例外/)
  assert.match(draw, /编辑换成ol套装/)
  assert.match(draw, /画图只认指令/)
  assert.match(draw, /auto/)
  assert.doesNotMatch(draw, /像素级/)
})

test('帮助卡 PNG 均重渲为 900 宽且高度足够（无白图/截断）', () => {
  const files = ['draw-help.png', 'help-main.png', 'lora-help.png', 'scene-help.png', 'status-help.png', 'style-help.png']
  const dims = {}
  for (const f of files) {
    const png = fs.readFileSync(path.join(ROOT, 'assets/help', f))
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${f} 不是 PNG`)
    assert.equal(png.readUInt32BE(16), 900, `${f} 宽度应为 900`)
    const h = png.readUInt32BE(20)
    assert.ok(h > 500, `${f} 高度异常 ${h}`)
    dims[f] = h
  }
  assert.ok(dims['scene-help.png'] > 2300, 'scene-help 新增内容后应该比旧版更高')
  assert.ok(dims['help-main.png'] > 1600)
  assert.ok(dims['lora-help.png'] > 1400)
  assert.ok(dims['draw-help.png'] > 3700)
})

test('面板 LoRA 卡片已从只读升级为可操作（client 与后端 action 同步）', () => {
  const client = read('client.js')
  const backend = read('index.js')
  for (const k of ['lora.scan', 'lora.adopt', 'lora.reject', 'lora.reset', 'lora.ab']) {
    assert.ok(client.includes(k), `client 漏了 ${k}`)
    assert.ok(backend.includes(k), `index 漏了 ${k}`)
  }
  for (const k of ['扫描新文件', '恢复待验收', '试跑中…', 'onRefresh: refresh', '可在此扫描 / 试跑 / 采用 / 拒绝']) {
    assert.ok(client.includes(k), `client 漏了 ${k}`)
  }
  assert.doesNotMatch(client, /只读列表 · 扫描\/试跑\/采用仍走 #lora 指令/)
})
