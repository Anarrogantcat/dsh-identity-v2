// 触发词体检（主人 2026-12-11 要求：所有指令/触发词/关键词跑一遍）。
// 用法：node scripts/trigger-audit.mjs
// 只读：不碰 ComfyUI、不写配置、不发消息。
import { isDrawRequest } from '../core/intent.js'
import { parse } from '../core/commands.js'
import {
  branchFromText, k2BranchOf, pickCanvas, clothGuardFor, ambientSceneOf,
  wantsHerFace, wantsOwnFace, mossEngine, CINEMATIC_RE, TWO_STAGE_RE, K2_STRUCT_RISK_RE,
} from '../capability/draw.js'
import { resolveIntents } from '../capability/lora-catalog.js'
import { resolvePacks } from '../capability/promptPacks.js'

let fails = 0
let total = 0
const bad = []
function eq(kind, input, got, want) {
  total++
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) { fails++; bad.push(`${kind} | ${input} | 得到 ${JSON.stringify(got)} ≠ 期望 ${JSON.stringify(want)}`) }
}

// ── 1. isDrawRequest：该画的 / 不该画的
const DRAWS = [
  ['画一张猫', true], ['帮我画一只狗', true], ['来张图：雨夜街头', true], ['给我画一张猫', true],
  ['出片：海边晚霞', true], ['出图', true],
  ['整两张赛博朋克', true], ['搞几张二次元', true], ['来两张海边', true],
  ['画个背影', true], ['照着这个姿势画', true], ['按这个动作画一张', true],
  ['画大肥鱼', true], ['画我', true], ['用Krea2画', true], ['来一张全身立绘', true],
]
const NOT_DRAWS = [
  '画质怎么样', '画风不错', '画面感很强', '画展在哪', '画家是谁', '画廊在哪', '画室出租',
  '这张画不错', '你会画图吗', '画得真好看', '画过猫', '我画了一下午', '刚才那张画呢',
  '图片发我', '这画的是谁', '抽卡', '好的', '今天好累',
]
for (const [t, want] of DRAWS) eq('isDrawRequest(应画)', t, isDrawRequest(t).data.draw, want)
for (const t of NOT_DRAWS) eq('isDrawRequest(不应画)', t, isDrawRequest(t).data.draw, false)

eq('target', '画大肥鱼', isDrawRequest('画大肥鱼').data.target, 'her')
eq('target', '画我', isDrawRequest('画我').data.target, 'user')
eq('target', '画她', isDrawRequest('画她').data.target, 'her')

// ── 2. 分支路由
const BR = [
  ['浅景深人像', null], ['85mm 大光圈 浅景深', null], ['深度图控制', 'depth'], ['构图控制', 'depth'],
  ['画个动漫少女，快出', 'animeFast'], ['动漫，少女', 'anime'],
  ['海报，标题字：深海', 'qwen'], ['用千问画个招牌', 'qwen'], ['分镜：雨夜追车', 'scene'],
  ['双人拥抱', 'duo'], ['国风水墨侠女', null], ['省显存', 'fastNvfp4'], ['精修', 'fine'],
  ['成片，电影感', null],
]
for (const [t, want] of BR) eq('branchFromText', t, branchFromText(t), want)
eq('k2Branch', '国风水墨侠女', k2BranchOf('国风水墨侠女').branch, '')
eq('k2Branch', '成片，电影感', k2BranchOf('成片，电影感').branch, 'fine')
eq('k2Risk', '双手合十', K2_STRUCT_RISK_RE.test('双手合十'), true)

// ── 3. 画布（默认长边 2048）
const CV = [
  ['画一个横穿马路的女孩', [1536, 2048]],
  ['画风清爽的少女', [1536, 2048]],
  ['全身立绘', [1536, 2048]],
  ['手机壁纸，星空', [1152, 2048]],
  ['电脑壁纸，宇宙星云', [2048, 1152]],
  ['海报，深海标题', [2048, 1152]],
  ['头像一个女孩', [2048, 2048]],
  ['16:9 横版', [2048, 1152]],
  ['画一张 1K 草稿', [768, 1024]],
]
for (const [t, want] of CV) {
  const c = pickCanvas(t)
  eq('pickCanvas', t, [c.width, c.height], want)
}

// ── 4. 穿着护栏 / 场景
eq('cloth', '露背装', clothGuardFor('一位女性穿露背装站在窗边'), '')
eq('cloth', '普通', clothGuardFor('一位女性在路边走') !== '', true)
eq('cloth', '裸体', clothGuardFor('一位裸体女性站在窗边'), '')
eq('scene', '路边', ambientSceneOf('一位女性在路边走') !== '', true)

// ── 5. 锁脸 / 本人
eq('wantsHerFace', '画我的样子', wantsHerFace('画我的样子'), true)
eq('wantsOwnFace', '画我', wantsOwnFace('画我'), true)
eq('wantsOwnFace', '画我的小说', wantsOwnFace('画我的小说角色'), true)
eq('wantsOwnFace', '我的照片', wantsOwnFace('画我的照片'), false)
// 2026-12-11 实测：这两个「我」是修饰语，别把主人脸塞进猫/话里
eq('wantsOwnFace', '画我家猫', wantsOwnFace('画我家猫'), false)
eq('wantsOwnFace', '画我说的话', wantsOwnFace('画我说的话'), false)
// 句中出现「画质/画风」不该把后半句整句否掉（同一次实测）
eq('isDrawRequest', '画质拉满，画一张赛博朋克', isDrawRequest('画质拉满，画一张赛博朋克').data.draw, true)
eq('isDrawRequest', '画风跟上次一样，再来一张', isDrawRequest('画风跟上次一样，再来一张').data.draw, true)
eq('isDrawRequest', '只有画质评价', isDrawRequest('你看这个画质为什么糊').data.draw, false)

// ── 6. LoRA 意图
const entries = [
  { label: '背后视角 · 胸部', name: 'pov_back', arch: 'krea2' },
  { label: '超写实 v6', name: 'real_v6', arch: 'krea2' },
  { label: '发长', name: 'hair_long', arch: 'krea2' },
]
eq('lora', '画背影', resolveIntents('画背影', entries).map((x) => x.name), [])
eq('lora', '背后视角', resolveIntents('背后视角', entries).map((x) => x.name), ['pov_back'])
eq('lora', '超写实', resolveIntents('超写实', entries).map((x) => x.name), ['real_v6'])
eq('lora', '长发', resolveIntents('长发', entries).map((x) => x.name), ['hair_long'])

// ── 7. 命令解析
const CMD = [
  ['#出片 海边', '画'], ['#电影感 海边', '画'], ['#画 状态', '画'], ['#画状态', '画状态'],
  ['#画帮助', '画帮助'], ['#帮助 画', '帮助'], ['#lora 3 0.8', 'lora'], ['#引擎 moss', '引擎'],
  ['#好图', '好图'], ['#记得 明天带伞', '记得'], ['#人设 列表', '人设'], ['#定妆 列表', '定妆'],
  ['#角色 林月：黑长直', '角色'], ['#底模', '底模'], ['#抽卡', '抽卡'], ['#画9:16', '画'],
  ['#视频 她走进雨夜', '视频'],
]
for (const [t, want] of CMD) eq('parse', t, parse(t)?.name ?? null, want)
eq('parse', '画一张猫（非命令）', parse('画一张猫').code, 'not-command')

// ── 8. 提示词包 / 其它触发
eq('pack', '三视图', resolvePacks('来一套三视图', []).ids, ['yusu-tri-view'])
eq('pack', '无关', resolvePacks('今天天气不错', []).ids, [])
eq('cinematic', '成片', CINEMATIC_RE.test('成片'), true)
eq('twoStage', '二采', TWO_STAGE_RE.test('二采一下'), true)
eq('moss', '引擎', mossEngine('画猫', { engine: 'moss' }, {}), 'moss')
eq('moss', '用MOSS', mossEngine('用 MOSS 画猫', {}, {}), 'moss')
eq('moss', '普通', mossEngine('画猫', {}, {}), 'krea2')

console.log(`触发词体检：${total - fails}/${total} 通过`)
if (bad.length) {
  console.log('\n不符预期的项：')
  for (const b of bad) console.log(' - ' + b)
}
process.exit(fails ? 1 : 0)
