import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseCoverArgs, parseCardLayoutArgs, parseMaterialArgs, materialPrompt, buildGridWorkflow, buildUpscaleWorkflow } from '../capability/drawTemplates.js'
import { buildCoverHtml, buildCardHtml } from '../capability/layoutRender.js'
import { makePng } from '../core/imagecheck.js'
import { capabilityEntries } from '../capability/builtin.js'
import { dispatch, parse, COMMANDS } from '../core/commands.js'
import { registerCapability, unregisterCapability, getCapability } from '../core/registry.js'

const P4_IDS = ['电脑壁纸', '手机壁纸', '电影宽银幕', '卡牌立绘', '轻小说封面', '卡牌排版', '九宫格', '超分', '无字净图', '材质']

test('P4: 封面/卡牌/材质参数解析', () => {
  const c = parseCoverArgs('星海书店 | 夏夜与鲸 | 雨夜窗前看书的蓝发少女')
  assert.equal(c.ok, true)
  assert.equal(c.title, '星海书店'); assert.equal(c.author, '夏夜与鲸'); assert.equal(c.desc, '雨夜窗前看书的蓝发少女')
  assert.equal(parseCoverArgs('星海书店 | 只有描述').author, '')
  assert.equal(parseCoverArgs('只有书名').ok, false)
  const k = parseCardLayoutArgs('林月 | SSR | 月下持剑的银发少女')
  assert.equal(k.ok, true); assert.equal(k.name, '林月'); assert.equal(k.subtitle, 'SSR')
  assert.equal(parseCardLayoutArgs('林月').ok, false)
  for (const type of ['黑丝', '金属', '皮革', '丝绸', '战损', '真实皮肤']) {
    const p = parseMaterialArgs(`${type} 细节特写`)
    assert.equal(p.ok, true, type)
    assert.equal(p.type, type)
    assert.ok(materialPrompt(type, '测试').includes('测试'))
  }
  assert.equal(parseMaterialArgs('木头 测试').ok, false)
  assert.match(materialPrompt('黑丝'), /尼龙/)
  assert.match(materialPrompt('真实皮肤'), /毛孔/)
})

test('P4: 九宫格与 4x 超分 workflow 接线', () => {
  const g = buildGridWorkflow({ prompt: 'detective in rain', seed: 7 })
  assert.equal(g['4'].inputs.batch_size, 9)
  assert.equal(g['20'].class_type, 'ImageFromBatch')
  assert.equal(g['28'].inputs.batch_index, 8)
  assert.deepEqual(g['29'].inputs.image9, ['28', 0])
  assert.deepEqual(g['30'].inputs.images, ['29', 0])
  assert.equal(g['5'].inputs.seed, 7)
  const u = buildUpscaleWorkflow({ sourceName: 'a.png' })
  assert.equal(u['2'].inputs.model_name, '4x-UltraSharp.pt')
  assert.equal(u['3'].class_type, 'ImageUpscaleWithModel')
  assert.deepEqual(u['3'].inputs.image, ['1', 0])
})

test('P4: 本地封面/卡牌 HTML 版式与中文文本', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-p4-layout-test-'))
  try {
    const art = path.join(dir, 'art.png')
    await writeFile(art, makePng({ width: 16, height: 16, colorType: 2, fill: () => [30, 60, 90] }))
    const cover = await buildCoverHtml({ artPath: art, title: '星海书店', author: '夏夜与鲸' })
    assert.match(cover, /星海书店/)
    assert.match(cover, /夏夜与鲸/)
    assert.match(cover, /data:image\/png;base64,/)
    assert.match(cover, /width:1024px;height:1536px/)
    const card = await buildCardHtml({ artPath: art, name: '林月', subtitle: 'SSR' })
    assert.match(card, /林月/)
    assert.match(card, /SSR/)
    assert.match(card, /border:7px solid #e7c779/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('P4: 10 个模板命令已注册，缺参报错明确', async () => {
  const entries = new Map(capabilityEntries().map((x) => [x.id, x]))
  for (const id of P4_IDS) {
    assert.ok(COMMANDS.some((x) => x.name === id), `COMMANDS 缺 ${id}`)
    assert.ok(entries.get(id), `builtin 缺 ${id}`)
  }
  for (const s of ['电脑壁纸 星空', '手机壁纸 星空', '电影宽银幕 雨夜', '卡牌立绘 银发少女', '轻小说封面 书名 | 描述', '卡牌排版 林月 | 描述', '九宫格 雨夜', '超分', '无字净图', '材质 黑丝 特写']) {
    const p = parse('#' + s); assert.equal(p.ok, true, s); assert.ok(P4_IDS.includes(p.name), s)
  }
  const originals = new Map(P4_IDS.map((id) => [id, getCapability(id)]))
  try {
    for (const id of P4_IDS) registerCapability(entries.get(id))
    const msg = async (text) => dispatch({ ev: { text, who: 'u', scope: 'dm:u' }, cfg: {} })
    assert.equal((await msg('#轻小说封面 只有书名')).code, 'bad_request')
    assert.equal((await msg('#材质 木头 测试')).code, 'bad_request')
    assert.equal((await msg('#超分')).code, 'need_image')
    assert.equal((await msg('#无字净图')).code, 'need_image')
    assert.equal((await msg('#九宫格')).code, 'bad_request')
    assert.equal((await msg('#电脑壁纸')).code, 'bad_request')
  } finally {
    for (const id of P4_IDS) { const o = originals.get(id); if (o) registerCapability(o); else unregisterCapability(id) }
  }
})
