import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCrowdArgs, parseLeadDepthArgs, buildComposerWorkflow, buildBboxCrowdWorkflow } from '../capability/drawCrowd.js'
import { parseRegionArgs, buildRegionWorkflowFromArgs, buildRegionalWorkflow, buildSd15ControlWorkflow } from '../capability/drawControl.js'
import { characterKeyOf, pickCharacter } from '../capability/draw.js'
import { capabilityEntries } from '../capability/builtin.js'
import { dispatch, parse, COMMANDS } from '../core/commands.js'
import { registerCapability, unregisterCapability, getCapability } from '../core/registry.js'

const P3_IDS = ['线稿上色', '边缘锁', '区域', '细节增强', '三视图', '群像', '街景群像', '主次景深']

test('P3: 群像参数解析要求 N+1 段，2–5 人', () => {
  const a = parseCrowdArgs('3 画室合影 | 红发黄衣少女 | 黑发蓝衣青年 | 银发绿衣老人')
  assert.equal(a.ok, true)
  assert.equal(a.count, 3)
  assert.equal(a.scene, '画室合影')
  assert.deepEqual(a.characters.length, 3)
  assert.equal(parseCrowdArgs('5 街道 | a | b | c | d').ok, false)
  assert.equal(parseCrowdArgs('1 只有一个人').ok, false)
  assert.equal(parseCrowdArgs('3 场景｜a｜b｜c').ok, true)
  const d = parseLeadDepthArgs('雨夜街头 | 近景蓝发少女 | 远处撑伞路人')
  assert.equal(d.ok, true)
  assert.equal(parseLeadDepthArgs('只有场景').ok, false)
})

test('P3: 2/3 人 Composer 与 4/5 人 BBOX workflow 节点接线', () => {
  const two = buildComposerWorkflow({ count: 2, scene: '画室', characters: ['红发', '黑发'], seed: 5 })
  assert.equal(two['12'].class_type, 'Krea2TwoCharacterComposer')
  assert.equal(two['12'].inputs.character_1_prompt, '红发')
  assert.equal(two['12'].inputs.character_2_prompt, '黑发')
  assert.deepEqual(two['9'].inputs.model, ['12', 0])
  assert.equal(two['9'].inputs.steps, 6)
  const three = buildComposerWorkflow({ count: 3, scene: '画室', characters: ['红发', '黑发', '银发'], seed: 6 })
  assert.equal(three['12'].class_type, 'Krea2ThreeCharacterComposer')
  assert.equal(three['12'].inputs.character_3_prompt, '银发')
  const depth = buildComposerWorkflow({ count: 2, scene: '深度场景', characters: ['近', '远'], freeDepth: true })
  assert.equal(depth['12'].inputs.direction, 'Free boxes')
  assert.match(depth['12'].inputs.boxes, /4, 8, 48, 90/)
  const five = buildBboxCrowdWorkflow({ count: 5, scene: '画室', characters: ['a', 'b', 'c', 'd', 'e'], seed: 9 })
  assert.equal(five['20'].class_type, 'Krea2ElementFramingV1Canvas')
  assert.equal(JSON.parse(five['20'].inputs.layout_data).boxes.length, 5)
  assert.equal(five['21'].class_type, 'Krea2ElementFramingV1Prompt')
  assert.equal(five['21'].inputs.red_prompt, 'a, person 1 from the left')
  assert.equal(five['21'].inputs.magenta_prompt, 'e, person 5 from the left')
  assert.equal(five['22'].class_type, 'Krea2ElementJSONExportV1')
  assert.deepEqual(five['7'].inputs.text, ['22', 0])
  assert.deepEqual(five['9'].inputs.model, ['30', 0])
  assert.equal(five['9'].inputs.seed, 9)
})

test('P3: 区域提示解析与 SD15 ControlNet workflow 仅 SD15', () => {
  const r = parseRegionArgs('左边红方块 | 右边蓝球 | 摄影棚桌面')
  assert.equal(r.ok, true)
  assert.equal(r.left, '左边红方块')
  assert.equal(r.right, '右边蓝球')
  assert.equal(r.base, '摄影棚桌面')
  assert.equal(parseRegionArgs('只有左边').ok, false)
  const rr = buildRegionWorkflowFromArgs('左边红方块 | 右边蓝球')
  assert.equal(rr.ok, true)
  assert.equal(rr.workflow['25'].class_type, 'RegionalSampler')
  assert.equal(rr.workflow['20'].class_type, 'RegionalPrompt')
  assert.equal(rr.workflow['22'].inputs.regional_prompts2[0], '21')
  const wf = buildRegionalWorkflow({ left: 'L', right: 'R', base: 'B', seed: 8 })
  assert.equal(wf['25'].inputs.seed, 8)
  assert.equal(wf['20'].inputs.mask[0], '8')
  assert.equal(wf['21'].inputs.mask[0], '9')
  const line = buildSd15ControlWorkflow({ sourceName: 'a.png', kind: 'lineart', prompt: 'p', width: 512, height: 768, seed: 3 })
  assert.equal(line['7'].inputs.control_net_name, 'control_v11p_sd15_lineart_fp16.safetensors')
  assert.equal(line['5'], undefined)
  assert.equal(line['9'].inputs.width, 512)
  const canny = buildSd15ControlWorkflow({ sourceName: 'a.png', kind: 'canny', prompt: 'p', width: 384, height: 384, sourceDims: { width: 1024, height: 1024 }, seed: 4 })
  assert.equal(canny['7'].inputs.control_net_name, 'control_v11p_sd15_canny_fp16.safetensors')
  assert.equal(canny['5'].class_type, 'CannyEdgePreprocessor')
  assert.equal(canny['15'].class_type, 'ImageScale')
  assert.deepEqual(canny['5'].inputs.image, ['15', 0])
})

test('P3: 8 个命令已注册；参数/缺图错误明确', async () => {
  const entries = new Map(capabilityEntries().map((x) => [x.id, x]))
  for (const id of P3_IDS) {
    assert.ok(COMMANDS.some((x) => x.name === id), `COMMANDS 缺 ${id}`)
    assert.ok(entries.get(id), `builtin 缺 ${id}`)
  }
  for (const s of ['线稿上色 abc', '边缘锁 abc', '区域 左 | 右', '细节增强 细节', '三视图 画你', '群像 3 场景 | a | b | c', '街景群像 3 街道 | a | b | c', '主次景深 场景 | 前 | 后']) {
    const p = parse('#' + s)
    assert.equal(p.ok, true, s)
    assert.ok(P3_IDS.includes(p.name), `${s} -> ${p.name}`)
  }
  const originals = new Map(P3_IDS.map((id) => [id, getCapability(id)]))
  try {
    for (const id of P3_IDS) registerCapability(entries.get(id))
    const msg = async (text) => dispatch({ ev: { text, who: 'u', scope: 'dm:u' }, cfg: {} })
    const a = await msg('#群像 3 画室 | 只有两个角色')
    assert.equal(a.ok, false); assert.equal(a.code, 'bad_request')
    const b = await msg('#区域 只有左边')
    assert.equal(b.ok, false); assert.equal(b.code, 'bad_request')
    const c = await msg('#线稿上色 一个少女')
    assert.equal(c.ok, false); assert.equal(c.code, 'need_image')
    const d = await msg('#细节增强 皮肤纹理')
    assert.equal(d.ok, false); assert.equal(d.code, 'need_mask')
    const e = await msg('#三视图')
    assert.equal(e.ok, false); assert.equal(e.code, 'bad_request')
    const f = await msg('#主次景深 只有一个场景')
    assert.equal(f.ok, false); assert.equal(f.code, 'bad_request')
  } finally {
    for (const id of P3_IDS) {
      const o = originals.get(id)
      if (o) registerCapability(o)
      else unregisterCapability(id)
    }
  }
})

test('P3: characterPerScope 的定妆 owner 键口径与选择一致', () => {
  const cfg = { draw: { characterPerScope: true } }
  const key = characterKeyOf(cfg, 'member', 'dm:u1')
  assert.equal(key, 'dm:u1::member')
  const chars = [{ name: '林月', path: 'C:/x.png', owner: key, at: 1 }]
  const hit = pickCharacter('画 林月', chars, key)
  assert.equal(hit?.name, '林月')
  // 另一个会话不能选到该会话私有角色
  assert.equal(pickCharacter('画 林月', chars, 'dm:u2::member'), null)
})
