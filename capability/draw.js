/**
 * 生图能力入口：把四个零件装成一条完整链路。
 *
 * 链路：
 *   文本 → 角色锁定（谁被画） → 提示词组装 → 排队 → ComfyUI → 文件
 *
 * 这一层只做装配，不做决策：
 *   怎么判断画谁 → character.js
 *   怎么拼提示词 → prompt.js
 *   谁先画、忙不忙 → queue.js
 *   怎么跟 ComfyUI 说话 → comfy.js
 *   失败了到底为什么 → diagnose.js
 *
 * 每一个失败点都要能说清是哪一环：
 *   「画不出来」这四个字对排查毫无用处。
 *
 * 失败信息的三个层次，缺一个都不行：
 *   stage  —— 哪一段（workflow / client / comfy / run）
 *   error  —— 原始报错文本（给会看的人）
 *   diag   —— 原因 + 怎么改（给不会看的人），由 diagnose.js 认
 *
 * 包一层而不是在每个 return 里手写 diag：失败分支有十来处，
 * 手写必然漏，漏的那处恰好是没人测的分支 —— 这就是「静默丢字段」的常见来源。
 */

import os from 'node:os'
import path from 'node:path'
import { mkdir, mkdtemp, writeFile, copyFile, stat, rm, readFile } from 'node:fs/promises'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveCharacter } from './character.js'
import { compose, stripCommand } from './prompt.js'
import { createClient } from './comfy.js'
import { createQueue, getQueue } from './queue.js'
import { createBuilder, qwenBuilder, qwenEditBuilder, randomSeed, validateWorkflow, applyTiledVae } from './workflow.js'
import { restoreFace } from './faceLock.js'
import { buildMoss, mossHint, MOSS_DEFAULTS, MOSS_4STEP_SIGMAS, semanticMossStyle, mossNsfwIntent, applyMossSecondPass, applyMossManualSigmas, stripMossSpectrum, modelFile, MOSS_MODELS } from './moss.js'
import { merge as mergeLoras } from './loras.js'
import { readNotes, checkConflicts, resolveAuto, resolveIntents, catalog, classify } from './lora-catalog.js'
import { resolvePacks } from './promptPacks.js'
import { diagnose, qualityHint } from './diagnose.js'
import { audit } from '../core/infra/audit.js'
import { checkRoot, registerRoot, isAllowed } from '../core/privacy.js'
import { checkImage, makePng } from '../core/imagecheck.js'
import { loadLearn } from '../core/learnStore.js'
import { recordDraw } from '../core/drawHistory.js'
import { rememberDraw } from '../core/drawRecent.js'
import { buildDrawPlan, canvasPlan } from './drawPlan.js'

/** 包根（模板默认路径按它解析，不按进程 cwd） */
const PKG_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..')

/** 直接把带 `#画` 的文本传给 draw()（调试/内部调用）时也不要让命令词进 CLIP 提示词。 */
export function stripHashDrawPrefix(text = '') {
  return String(text ?? '').trim().replace(/^(?:[#＃]\s*(?:画|生图|出图)\s*)+/i, '').trim()
}

/**
 * krea2 系底模（Qwen-Image 架构）实测能正确解码的 VAE。
 * 实测结论见 docs/comfyui-workflow.md §6.4：ae / flux-ae / wan_2.1_vae 接上去
 * 不报错，但颜色和细节全崩 —— 所以只放白名单，配置里写了别的就回落到 qwen_image_vae。
 */
export const KREA2_VAE_WHITELIST = Object.freeze([
  'qwen_image_vae.safetensors',
  'sharp_vae_plus_bf16.safetensors',
])

/**
 * 「画她自己」的叫法：这些词只认 character（她的脸），永远不抢角色库。
 * 注意不含「画她」——锁过角色之后「画她」指的是角色（见 pickCharacter）。
 */
const HER_WORDS = /画你|画你自己|大肥鱼|自拍|我的样子/

/**
 * 锁脸之后，不用喊名字也能指到「那个角色」的话。
 */
const ROLE_PRONOUNS = /这个角色|这个人物|同一个人|还是她|继续画她|画她|她自己|她本人/

/**
 * 这句要画的是不是某个锁过的角色。名字优先（最长匹配），其次指代最近锁的那个。
 * @param {string} text
 * @param {Array<{name:string,path:string,at?:number}>} characters
 * @returns {{name:string,path:string}|null}
 */
/**
 * 角色卡：给「小说作者」用的一层人设文字。
 * - 有锁脸（角色库）时，按名字取卡，拼在提示词后面；
 * - 没锁脸也行：文里点了这张卡的名字，就把它的人设拼进去（作者只写人设、不需要脸）。
 * 可见性：公共卡（owner 空）+ 自己的卡；同名时取最新的。
 */
export function findRoleCard(cards, name, who) {
  const key = String(who ?? '')
  const list = (Array.isArray(cards) ? cards : []).filter(
    (c) => c && c.name && (!c.owner || String(c.owner) === key),
  )
  const hit = list
    .filter((c) => String(c.name) === String(name))
    .sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0))[0]
  return hit && hit.desc ? hit : null
}

/** 文本里点名了角色卡名（比如「画林月」），返回最长命中的那张卡。 */
export function findRoleCardByText(cards, text, who) {
  const key = String(who ?? '')
  const list = (Array.isArray(cards) ? cards : []).filter(
    (c) => c && c.name && c.desc && (!c.owner || String(c.owner) === key),
  )
  const s = String(text ?? '')
  let best = null
  for (const c of list) {
    const n = String(c.name)
    if (n && s.includes(n) && (!best || n.length > best.name.length)) best = c
  }
  return best
}

export function pickCharacter(text, characters, who = '') {
  const me = String(who ?? '')
  const list = Array.isArray(characters)
    ? characters.filter((c) => c && c.name && c.path && (!c.owner || String(c.owner) === me))
    : []
  if (!list.length) return null
  const s = String(text ?? '')
  const words = s.replace(/\s/g, '')
  // 「画 #2」「画第2个」「画角色2」「画 2」（没跟"张"时）→ 按编号挑（2026-12-09 主人要）
  const byIndex = (() => {
    const m = s.match(/(?:#|角色\s*|第\s*)(\d+)(?:\s*号|\s*个)?/) || (/^画\s*(\d+)\s*$/.test(s) ? s.match(/^画\s*(\d+)\s*$/) : null)
    const n = m ? Number(m[1]) : 0
    if (!n) return null
    if (/张|幅|份/.test(s)) return null
    // 编号口径 = 「#定妆 列表」的顺序（list 已按可见性过滤），不是“仅本人”那一套
    const ordered = [...list].sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0))
    return ordered[n - 1] ?? null
  })()
  if (byIndex) return { name: String(byIndex.name), path: String(byIndex.path), owner: String(byIndex.owner ?? '') }
  let best = null
  for (const c of list) {
    const n = String(c.name).replace(/\s/g, '')
    if (n && words.includes(n) && (!best || n.length > best.name.length)) best = c
  }
  if (best) return { name: String(best.name), path: String(best.path), owner: String(best.owner ?? '') }
  if (!ROLE_PRONOUNS.test(s)) return null
  // 指代词：先认「自己锁的最近一个」，没有才回落到公共角色（2026-12-09 收）
  // 为什么：主人在公共库锁过林月之后，群友说「画这个角色」会被公共的抢走；
  // 自己的脸应该优先——公共只是兜底。
  const rank = (a, b) => (Number(b.at ?? 0) - Number(a.at ?? 0)) || 0
  const mine = list.filter((c) => String(c.owner ?? '') === me).sort(rank)[0]
  const recent = mine ?? [...list].sort(rank)[0]
  return recent ? { name: String(recent.name), path: String(recent.path), owner: String(recent.owner ?? '') } : null
}

/**
 * 「画她自己」的叫法：这些词只认 character（她的脸），永远不抢角色库。
 * 注意不含「画她」——锁过角色之后「画她」指的是角色（见 pickCharacter）。
 */
export function wantsHerFace(text) {
  return HER_WORDS.test(String(text ?? ''))
}

/**
 * 「画我 / 画我的角色」——群友说这句时，用他自己锁的角色，而不是按描述瞎画。
 * 为什么不叫"画我自己"：群友里有很多小说作者，他们要画的是自己写的人物，不是自拍。
 * 所以「画我」= 从你自己的角色库里挑一个（想画自己的脸，就把自己锁成「我」）。
 * 主人说「画我」不锁脸（他锁的是她那张脸，语义容易打架），保持按描述画。
 */
export function wantsOwnFace(text) {
  const s = String(text ?? '')
  // 自拍类：明确说"我的照片/自拍"时不算角色库，留给描述/参考图
  if (/我的?(照片|自拍|长相|脸)/.test(s)) return false
  // 「画我家猫 / 画我说的话 / 画我的猫」里的「我」是修饰语，不是要画自己
  const OWN_FACE = /(画我(?!家|说|们|身边|的?(?:猫|狗|宠物|电脑|手机|房间|书|床|衣服|鞋|手|脚|嘴|眼睛|脸模))|画我自己|我本人|把我画进|画一下我|画我的?角色|画我的?人物|画我的?(女主|男主|主角|人设)|画我的小说)/
  return OWN_FACE.test(s)
}

/**
 * 脸库里的 owner 键：默认就是 QQ 号，跨群共享；开了 characterPerScope 才带上会话维度。
 * @param {object} cfg @param {string} who @param {string} [scope]
 */
export function myCharacters(characters, who = '') {
  const me = String(who ?? '')
  const list = Array.isArray(characters) ? characters.filter((c) => c && c.name && c.path) : []
  return list
    .filter((c) => !c.owner || String(c.owner) === me)
    .sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0))
}

export function characterKeyOf(cfg, who, scope = '') {
  const w = String(who ?? '')
  if (!w) return ''
  const perScope = cfg?.draw?.characterPerScope === true && String(scope ?? '')
  return perScope ? `${String(scope)}::${w}` : w
}

/**
 * 五个生图分支 → master 工作流文件。
 *
 * 为什么是文件而不是内存里拼：diagram 改一版就得重跑一遍五条线，
 * 文件是最小可验证单位（改哪份、真跑哪份、diff 哪份）。
 */
export const BRANCH_FILES = Object.freeze({
  fast: 'assets/comfyui/krea2_master_fast.json',
  fine: 'assets/comfyui/krea2_master_fine.json',
  anime: 'assets/comfyui/krea2_master_anime.json',
  // Turbo Anime 快档（2026-12-09 03:0x 主人要）：8 步 1024 骨架 + latent 1.5× 放大 → 1536x2048，实测 34s
  animeFast: 'assets/comfyui/krea2_anime_fast.json',
  duo: 'assets/comfyui/krea2_master_duo.json',
  duoFine: 'assets/comfyui/krea2_master_duo_fine.json',
  scene: 'assets/comfyui/krea2_master_scene.json',
  // 2026-12-09 13:1x 主人要求把上游 10 个出口全部接上（这三个模板早就有，之前没接到插件里）
  fastNvfp4: 'assets/comfyui/krea2_master_fast_nvfp4.json',
  depth: 'assets/comfyui/krea2_master_depth.json',
  // 2026-12-10 姿势控制：真图 → DWPreprocessor 抠骨架 → Krea2 Ostris Edit + openpose controlnet
  pose: 'assets/comfyui/krea2_pose.json',
  // 2026-12-11 Z-Image Turbo（第三引擎试装）：Qwen3-4B 文本编码 + Flux AE + 8 步 res_multistep，
  // 6B 底模 int8 5.8GB；中文文字与出图速度是它的强项，接成独立分支便于按次/按配置切换。
  zimage: 'assets/comfyui/z_image_turbo.json',
  // 2026-12-11 主人下好 Qwen-Image 2.1 Turbo 后接入：9 步蒸馏、中文文字/复杂指令/海报专用，
  // 非默认，说「海报/带字/标题/招牌」或显式 qwen 才走（见 branchFromText）。
  qwen: 'assets/comfyui/qwen21_turbo.json',
  // 2026-12-11 主人要「完美参考原图」：Qwen-Image 2.1 原生编辑（保原图、按指令只改指定部分），
  // 与重绘型 img2img 不同，像素级改图走这条；必须带图。
  edit: 'assets/comfyui/qwen21_edit.json',
})

/**
 * 按配置挑工作流文件。
 *
 * 优先级：
 *   cfg.draw.workflowBranches[branch]（用户自定义映射）
 *   BRANCH_FILES[branch]（五个内置分支）
 * 两者都没有 → 报错并列出可选值。**不回落**到旧模板：
 * 「配错了分支还照样出图」比报错难查得多。
 *
 * @returns {{ok:boolean, branch?:string, file?:string, error?:string}}
 */
export function branchWorkflowFile(cfg) {
  const d = cfg?.draw ?? cfg ?? {}
  const branch = String(d.branch ?? '').trim()
  if (!branch) {
    return {
      ok: false,
      error: '没配工作流（draw.workflow / draw.workflowFile / draw.branch）',
    }
  }
  const map = d.workflowBranches?.[branch]
  const rel = typeof map === 'string' && map.trim() ? map.trim() : BRANCH_FILES[branch]
  if (!rel) {
    const known = Object.keys(BRANCH_FILES).join(' / ')
    return {
      ok: false,
      branch,
      error: `未知的生图分支「${branch}」（可选 ${known}；要自定义就配 draw.workflowBranches.${branch}）`,
    }
  }
  return {
    ok: true,
    branch,
    file: path.isAbsolute(rel) ? rel : path.resolve(PKG_ROOT, rel),
  }
}

/**
 * 读本机 LoRA 的架构标注（来自 assets/comfyui/lora-notes.json）。
 *
 * 读不到就返回空 Map —— 合并器会把所有条目标成 arch-unknown 但**不丢**，
 * 这样「清单文件坏了」不至于让生图整个停摆，但审计里能看见。
 */
let archCache = null
async function loadLoraArch() {
  if (archCache) return archCache
  const map = new Map()
  try {
    const { readFile } = await import('node:fs/promises')
    const { resolve } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const pkgRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
    const raw = JSON.parse(await readFile(resolve(pkgRoot, 'assets/comfyui/lora-notes.json'), 'utf8'))
    const list = Array.isArray(raw) ? raw : (raw.loras ?? Object.values(raw))
    for (const x of list) {
      if (x?.name && x?.arch) map.set(String(x.name), String(x.arch))
    }
  } catch {
    // 读不到就当全未知，不阻断
  }
  archCache = map
  return map
}

/**
 * 自然语言选出口：句子里的说法 → 分支名（没有就返回 null）。
 *
 * 只做「说了才切」，不猜：猜错的代价是一张图白画。
 * 内置九个出口：fast / fine / anime / animeFast / duo / duoFine / scene / fastNvfp4 / depth。
 * 「参考图 / 图生图 / 深度」要带图，这里只给出名字，真正吃图在 draw() 的媒体落盘那段。
 */
export function branchFromText(text) {
  const s = String(text ?? '')
  if (!s) return null
  // 显式点名引擎
  if (/(qwen\s*(-?\s*image)?|千问)/i.test(s) && /(引擎|画|出图|生图|用|走)/.test(s)) return 'qwen'
  // 海报/封面/招牌上的文字：中文标题这类「要写对字」的活归 Qwen-Image 2.1（K2 文字常崩）
  if (/(海报|封面|广告牌|招牌).{0,10}(字|文字|标题)|文字海报|带字|标题字|文字标题|招牌字|中文文字/.test(s)) return 'qwen'
  // 明确说「编辑/修这张图」：像素级改图走 Qwen-Image 2.1 原生编辑（没图会在 draw() 里明确报「要带原图」）
  if (/(编辑|修图|改图).{0,6}(这张|这张图|照片|一下)|(改|修)这张图/.test(s)) return 'edit'
  const anime = /(动漫|二次元|anime|轻小说|漫画风|动画片?|卡通|chibi)/i.test(s)
  const duo = /(双人|两个人|两人|情侣)/.test(s)
  const fine = /(精修|高清|两段|细修|高质量)/.test(s)
  const quick = /(快出|快画|快点|加速|快档|quick|fast|几秒|秒出)/i.test(s)
  // 显存/省资源：只在不是动漫时切 nvfp4 底模（动漫有自己那套快档）
  if (!anime && /(nvfp4|显存小|省显存|低显存|小显存)/i.test(s)) return 'fastNvfp4'
  // 深度/构图控制：吃一张图（draw() 里没图会明确要图，不会静默换分支）
  // 只认「明确要深度控制」的说法 —— 「浅景深/85mm 大光圈」是摄影词，不是要传深度图（2026-12-11 主人实测误触发）
  if (/(深度图|深度控制|深度信息|深度辅助|depth\s*map|姿态参考|姿势参考|构图控制)/i.test(s)) return 'depth'
  if (anime) return quick ? 'animeFast' : 'anime'
  if (duo) return fine ? 'duoFine' : 'duo'
  if (/(分镜|文字场景|场景图|镜头脚本)/i.test(s)) return 'scene'
  if (fine || CINEMATIC_RE.test(s)) return 'fine'
  return null
}

/** 画布预设：长边 2K（2048），按构图猜；说 1K/小图 降档 */
// 「二采」触发词：说这几个词这一张就加 Steppe latent 2× + 小重绘（头发/织物纹理明显好，但慢 3 倍）
export const TWO_STAGE_RE = /(二采|双采|二次采样|补细节|二遍|重绘一遍|两遍)/
/** 单次关掉二采：「不要二采」「这张单采」。 */
export const TWO_STAGE_OFF_RE = /(不要二采|别二采|不用二采|取消二采|单采|一次采)/
/**
 * MOSS 原生双采（2026-12-08 22:4x，抄主人给的 bili_poster 工作流）：
 * 一采 latent → bicubic 1.5× → 从第 8 步接着采到 25 步 → 可选锐化。
 * 与 K2 的 Steppe 二采是两条路：MOSS 是 flux2 latent，跨模型 translator 换不动，
 * 只能在自己的 latent 空间里放大 + 二次采样。
 */
export const MULTI_RISK_RE = /(双人|多人|两个人|三个人|两人|拥抱|趴着|跪着|抬腿|翘腿|交叉腿|趴|跪|纠缠)/
const MOSS_TWO_PASS_RE = /(moss\s*双采|moss\s*二采|双采一?张?|两遍采|二次采样)/

/**
 * 这次走哪个出图引擎（2026-12-08 19:30 加 MOSS）：
 * - 明确说 `input.engine='moss'`，或配置 `draw.engine==='moss'` → moss
 * - 文本里说「用 MOSS / 用 Moody / 用 Dirty」→ 这一次 moss（mossHint）
 * - 其余仍是 krea2
 * K2 的模板/分支/二采/lora 槽位都不适用于 MOSS，必须走独立出口。
 */
export function mossEngine(text, d = {}, input = {}) {
  const want = String(input.engine ?? '').trim().toLowerCase()
  if (want === 'moss') return 'moss'
  if (want === 'krea2' || want === 'k2') return 'krea2'
  if (String(d.engine ?? '').trim().toLowerCase() === 'moss') return 'moss'
  if (mossHint(String(text ?? ''))) return 'moss'
  return 'krea2'
}

const IMAGE_BRANCHES = new Set(['depth', 'pose', 'reference', 'img2img'])
/** 具体做法类分支：比「换引擎」更具体，配置钉了 qwen 也不该被它盖掉 */
const CONCRETE_BRANCHES = new Set(['depth', 'pose', 'reference', 'img2img', 'edit', 'anime', 'animeFast', 'duo', 'duoFine', 'scene', 'fine', 'zimage', 'moss'])
/**
 * 配置/单次把引擎钉成 qwen（Qwen-Image 2.1 Turbo，第三引擎）时，这次该走哪个分支。
 * 为什么要有：面板 `draw.engine` 一直是二选一（krea2/moss），而 draw.js 早就有 qwen 出口
 * （海报/带字自动路由）——主人在设置里想固定用 Qwen 时根本选不到，这就是 2026-12-11 19:00
 * 「不是三引擎？」的实指。
 * 优先级：显式/具体分支（img2img/动漫/双人/精修…）> 引擎偏好 > 默认。
 */
export function pinnedEngineBranch(engine, branch = '') {
  const e = String(engine ?? '').trim().toLowerCase()
  const b = String(branch ?? '').trim()
  if (e !== 'qwen') return b
  if (CONCRETE_BRANCHES.has(b)) return b
  return 'qwen'
}
/** MOSS 快档/精档：说「精修 / 高清 / 细」走质量档，其余按配置（v2 默认 50 步，非快档）。 */export function mossFast(text, d = {}, input = {}) {
  if (input.mossFast !== undefined) return Boolean(input.mossFast)
  if (CINEMATIC_RE.test(String(text ?? ''))) return false
  if (/(精修|高清|细修|高质量|慢一点)/.test(String(text ?? ''))) return false
  return d.moss?.fast === true
}

/**
 * 「出片 / 电影感 / 海报感 / MJ 风」= 我们自己的成片档（2026-12-08 22:30）。
 *
 * 跟 MJ 工作流学的是**结构**，不是抄它的词：一句描述进来，按八段补全用户没说的部分
 * （构图 / 光 / 质感 / 镜头 / 调色 / 收尾），再配「30 步 + cfg 3.5 + sgm_uniform」精档采样，
 * 最后按需接 K2 第二段（从第 5 步接着采，8 步，18s，只修细节不改构图）。
 *
 * 为什么按段补而不是整句套模板：MOSS/K2 都吃长句，但**重复描述**会让画面变糊；
 * 用户已经说过的段一律不动（见 CINEMATIC_SECTIONS 的正则）。
 */
export const CINEMATIC_RE = /(出片|电影感|海报感|封面感|mj\s*风格|MJ风格|成片)/i

const CINEMATIC_SECTIONS = [
  { re: /(特写|半身|全身|横屏|竖屏|构图|居中|留白|景别|半身像)/, text: '构图完整、主体居中偏左、背景留出呼吸感' },
  { re: /(光|逆光|侧光|窗光|灯光|霓虹|阳光|打光|柔光|顶光|脚光)/, text: '柔和侧逆光、明暗过渡自然、皮肤有透光感' },
  { re: /(胶片|颗粒|质感|皮肤|毛孔|纹理|磨皮)/, text: '真实皮肤纹理与毛孔、胶片颗粒、不过度磨皮' },
  { re: /(mm|镜头|焦段|景深|虚化|光圈|广角|长焦)/i, text: '85mm 人像镜头、f/2.0 浅景深、背景自然虚化' },
  { re: /(调色|色调|冷调|暖调|低饱和|高对比|莫兰迪|青橙)/, text: '电影级调色、肤色自然、暗部保留层次' },
]

/** 反塑料负向：只有 MOSS 精档（cfg 3.5）真的吃负向，K2 快档 cfg=1 会忽略 */
export const CINEMATIC_NEGATIVE = [
  '塑料皮肤',
  '蜡像质感',
  '过度磨皮',
  '油光反光',
  '纯二维平涂',
  '动漫大眼',
]

/**
 * @returns {{on:boolean, extra:string[], negative:string[], steps?:number, cfg?:number, scheduler?:string, refine?:boolean}}
 */
/**
 * 风格 → MOSS 底模 自动路由（2026-12-08 23:2x 主人要）。
 * 只在没指定底模（`input.mossModel` 没有、也没说 `#底模`）时生效，返回 `{model, why}`；
 * 规则里的 `model` 字段是「配置里哪一项」，支持 `animeModel` / `guofengModel` / `model` 三种引用。
 */
/**
 * 「一个人就画一个人」（2026-12-09 00:2x 主人问「两个人以上有没有办法」）：
 * 没写双人/多人、但写了「一位/单人/一个人」时，给正向「单人构图」+ 反多人负向。
 */
export function singleSubjectOf(text = '') {
  const s = String(text ?? '')
  const multi = /(双人|两人|两个人|三个人|多人|一群|合影|她们|她们俩|行人|路人|人群|众人|游客|几位|情侣)/.test(s)
  const single = /(一位|单人|一个人|只有一人|独自|孤身)/.test(s)
  const on = single && !multi
  return {
    on,
    positive: on ? '单人构图，画面里只有一个人，居中主体' : '',
    negative: on
      ? ['two people', 'multiple women', 'twin sisters', 'cloned face', 'duplicate person', 'extra person', 'crowd']
      : [],
  }
}

/**
 * 「没写穿什么」兜底（2026-12-10 22:5x 主人实测「一位女性在路边走」出成裸体）：
 * 只写人物/场景没写衣服时，Krea2 底模会默认裸体；补一句「衣着完整」把群聊/壁纸场景的默认拉回穿衣服。
 * 写了任何服饰词就不插手（用户要什么穿什么）。
 */
const CLOTH_RE =
  /(衣|裙|裤|外套|夹克|衬衫|制服|旗袍|风衣|卫衣|T恤|毛衣|西服|西装|短裤|长裤|牛仔|背心|吊带|内衣|胸衣|泳装|比基尼|丝袜|袜|鞋|靴|帽|围巾|披风|斗篷|盔甲|护甲|战甲|古装|汉服|和服|JK|Dress|装|露背|露肩|深V|开衩|开叉|V领|抹胸)/i
// 2026-12-10 22:5x 主人问「自动加服饰会不会影响 NSFW」：之前只认「有衣服词」，没认「明确裸体」，
// 裸体/情趣类请求会被自动套上针织衫。这里把显式 NSFW/裸体说法也当「用户已表态」，一律不补衣服。
const NSFW_SKIP_RE =
  /(裸|赤裸|全裸|光着|一丝不挂|不穿|脱光|真空|走光|露点|情趣|透视|nude|naked|topless|lingerie|nsfw)/i
const PERSON_RE = /(女性|少女|女人|女孩|女生|男子|男人|男孩|男生|人物|行人|角色|她|他)/

/**
 * 「原话优先」（2026-12-11 主人问「用户提示词会不会被覆盖」后加的）：
 * 用户写得够细（≥60 字、≥2 段、且带外貌/穿搭/构图词）时，不再随机补脸——
 * 补脸会把用户写的长相/气质挤成「换头」，观感上就像被覆盖了。
 * 想关：draw.respectUserPrompt=false。
 */
export function respectUserPrompt(text = '', cfg = {}) {
  if (cfg?.draw?.respectUserPrompt === false) return false
  const s = String(text ?? "")
  if (s.length < 30) return false
  const segs = s.split(/[，,。；;、\n]/).map((x) => x.trim()).filter(Boolean)
  if (segs.length < 2) return false
  return /(脸|五官|眼|眉|鼻|唇|嘴|发|发型|年龄|岁|穿|外套|夹克|裙|衬衫|裤|鞋|气质|神态|表情|构图|镜头|景深|光线)/.test(s)
}

/**
 * 提示词补充/优化只对用户或群友发的「简短一句话自然语言」生效。
 * 长句、多句、标签流或写得很细的提示词一律原样保留（只保留角色 LoRA 等必需锁）。
 */
export function shouldEnrichPrompt(text = '', cfg = {}) {
  if (cfg?.draw?.promptEnrich === false) return false
  const s = String(text ?? '').trim()
  if (!s) return false
  // 标签流（SD/NovelAI 风格）不是自然语言，不自动补。
  if (/(^|[,，\s])(masterpiece|best quality|highres|absurdres|1girl|1boy|solo|score_\d|8k)(?=[,，\s]|$)/i.test(s)) return false
  if (s.length > 36) return false
  // 去掉末尾一个句号后仍有两句以上 → 不是一句话。
  const noTail = s.replace(/[。.!！?？\s]+$/g, '')
  if (/[。！？!?；;\n]/.test(noTail)) return false
  const segs = s.split(/[，,]/).map((x) => x.trim()).filter(Boolean)
  if (segs.length > 4) return false
  if (respectUserPrompt(s, cfg)) return false
  return true
}
export function clothGuardFor(text = '') {
  const s = String(text ?? '')
  if (!PERSON_RE.test(s) || CLOTH_RE.test(s) || NSFW_SKIP_RE.test(s)) return ''
  return '穿着白色针织衫和米色长裤，日常休闲装，衣物完整覆盖身体'
}

/**
 * 「街景/生活场景」判定（2026-12-10 22:3x 主人实测「在路边走、伴有行人、秋天」被画成大头特写）：
 * 有环境、有别的行人时，人物必须全身入镜、和街道同比例，不能继续套「单人构图/居中主体/面部细节」。
 * 也不注入 faceVariation（那组「熟女…大眼…淡妆」会把中景拉回特写）。
 */
export function ambientSceneOf(text = '') {
  const s = String(text ?? '')
  const sceneWord = /(街|路边|路上|行走|走|行人|街头|城市|都市|公园|河边|海边|秋|夏|冬|春|傍晚|清晨|夜景|wallpaper|壁纸)/i.test(s)
  const person = /(女性|少女|女人|女孩|男子|男人|男孩|人物|行人)/.test(s)
  const on = sceneWord && person
  return {
    on,
    positive: on ? '全景构图，人物从头到脚完整入镜、身高占画面一半以下、位于画面偏侧，街道与建筑占画面大部分，背景有其他行人和车辆，自然行走动作，街景纵深，自然光/季节光，生活气息' : '',
    negative: on ? ['close-up portrait', 'headshot', 'large face'] : [],
  }
}

/**
 * 「大场景/远景壁纸」判定（2026-12-10 14:5x 主人实测 2K 壁纸被画成近景人像）：
 * 用户写「宏观大远景 / 广角 / 全景 / 环境叙事 / 人物占比极小 / 负空间」或
 * 「电脑壁纸 + 宇宙/城市/风景」时，画面主体是环境而不是人，画法要反过来：
 * - 不注入 faceVariation（否则「熟女…大眼…淡妆」会把远景拉成近景）
 * - 不追加「单人构图，居中主体」
 * - 补「极远景/广角/人物占比极小/留白」构图词
 * - 面板默认组剔除 body/character 类 LoRA（身材/角色条也往人像近景拉）
 */
export function sceneModeOf(text = '') {
  const s = String(text ?? '')
  const explicit = /(大远景|远景|超广角|广角|全景|环境叙事|环境为主|空镜|负空间|negative\s*space|占比极小|极小)/i.test(s)
  const wallpaper = /(壁纸)/.test(s) && /(宇宙|星云|星空|城市|都市|建筑|街|夜景|风景|风光|山脉|森林|沙漠|海|桥|铁轨|战舰|机甲|飞船)/.test(s)
  const on = explicit || wallpaper
  return {
    on,
    positive: on ? '极远景，广角镜头，环境占画面90%以上，人物只是环境中的小剪影、位于画面边缘、身高不足画面高度十分之一，主体材质细节清晰（金属锈蚀、机械结构、沙尘颗粒），大面积留白，空间纵深' : '',
    negative: on ? ['close-up portrait', 'headshot', 'large face', 'centered person'] : [],
  }
}

/**
 * K2 分支推导（2026-12-09 01:5x 主人问「自动切换到底正常吗」后补齐）：
 * - 动漫词 → anime（RedMix + masterpieces）
 * - 国风词 → 也走 anime（K2 没有国风专用底模，插画出口最接近）
 * - 出片/电影感 → fine（8 步 + 放大 + 4 步），别用 4 步草稿
 * 返回 { branch, why }，branch 为空表示走配置默认。
 */
/**
 * 结构风险：手部/肢体/遮挡/复杂姿势这类在 4 步草稿档里最容易糊成"多手多腿"。
 * 2026-12-09 02:1x 主人报「K2 也出肢体异常」后加：命中就自动升档。
 */
export const K2_STRUCT_RISK_RE = /(双手|手指|手部|交叠|拥抱|抱住|牵|躺|趴|跪|蹲|抬腿|交叉腿|裸|裸露|纠缠|多部位|姿势|动作感)/

/** 命中结构风险时，K2 草稿档升到 6 步、二采补 3 步（没命中就按配置来）。 */
/** K2 草稿档默认步数：配置 draw.steps，缺省 8（v4 风格条需要的步数） */
export function k2DefaultSteps() {
  return 8
}

export function k2RiskStepsOf(text = '', d = {}) {
  const risk = K2_STRUCT_RISK_RE.test(String(text ?? ''))
  return {
    risk,
    steps: risk ? Math.max(Number(d.fastSteps ?? 4) || 4, 6) : undefined,
    twoStageSteps: risk ? Math.max(Number(d.twoStageSteps ?? 2) || 2, 3) : Number(d.twoStageSteps) || 2,
  }
}

export function k2BranchOf(text = '') {
  const s = String(text ?? '')
  const base = branchFromText(s)
  if (base) {
    if (base === 'anime' && /(出片|电影感|海报感|封面感|MJ风格)/i.test(s)) return { branch: 'fast', why: '动漫+出片：仍走 fast 模板，风格条 + 成片提示词' }
    return { branch: base, why: '关键词' }
  }
  if (/(出片|电影感|海报感|封面感|MJ风格|mj\s*风格|成片)/i.test(s)) return { branch: 'fine', why: '出片/电影感：升到 fine（8 步+放大+4 步）' }
  if (/国风|古风|水墨|汉服|山水|国潮|宋制|唐制|旗袍/.test(s)) {
    return { branch: '', why: '国风词：走写实分支 + Krea2_Anything2RealCharacters-V3 lora（0.8）' }
  }
  return { branch: '', why: '' }
}

export function routeMossModel(text, mossCfg = {}) {
  const s = String(text ?? '')
  const routes = Array.isArray(mossCfg.styleRoute) ? mossCfg.styleRoute : []
  for (const r of routes) {
    const when = String(r?.when ?? '')
    if (!when) continue
    if (!new RegExp(when, 'i').test(s)) continue
    const key = String(r.model ?? 'model')
    const model = key === 'animeModel' ? mossCfg.animeModel : key === 'guofengModel' ? mossCfg.guofengModel : mossCfg.model
    if (model) return { model: String(model), why: when }
  }
  return null
}

export function cinematicPlan(text, d = {}) {
  const s = String(text ?? '')
  const cin = d.cinematic ?? {}
  if (cin.enabled === false) return { on: false, extra: [], negative: [] }
  if (!CINEMATIC_RE.test(s)) return { on: false, extra: [], negative: [] }
  const extra = CINEMATIC_SECTIONS.filter((x) => !x.re.test(s)).map((x) => x.text)
  extra.push('画面干净、构图完整、手指自然、无文字水印')
  // 「出片快 / 急 / 草稿」：MOSS 一采走快档（8 步 cfg1），K2 二段照旧 —— 全流程 ~60s
  const quick = /(出片快|快出片|急|草稿|先看)/.test(s)
  return {
    on: true,
    extra,
    negative: CINEMATIC_NEGATIVE,
    steps: quick ? 8 : Number(cin.steps) || 30,
    cfg: quick ? 1 : Number(cin.cfg) || 3.5,
    scheduler: quick ? 'simple' : String(cin.scheduler || 'sgm_uniform'),
    quick,
    refine: cin.refineK2 !== false,
  }
}

/**
 * K2 第二段：拿一采的图当输入，从第 5 步接着采（8 步 er_sde/beta）。
 * 只修细节不改构图 —— MJ 工作流里最值钱的一条（实测 18s，发丝/织物/镜框立刻清楚）。
 */
export function k2RefineGraph(d = {}, o = {}) {
  const rc = d.refine ?? {}
  const lora = String(rc.lora || 'RealisticSnapshotKrea2V2.safetensors')
  const steps = Number(rc.steps) || 8
  const start = Number(rc.startAtStep) || 5
  const g = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: String(rc.model || 'Krea2RedMix3.0-fp8-scaled-ComfyUI.safetensors'), weight_dtype: 'default' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: String(rc.clip || 'qwen3vl_4b_fp8_scaled.safetensors'), type: 'krea2' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: String(rc.vae || 'qwen_image_vae.safetensors') } },
    4: { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(o.prompt || '') } },
    5: { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: '' } },
    6: { class_type: 'LoadImage', inputs: { image: String(o.imageName || '') } },
    7: { class_type: 'VAEEncode', inputs: { pixels: ['6', 0], vae: ['3', 0] } },
    20: { class_type: 'LoraLoaderModelOnly', inputs: { model: ['1', 0], lora_name: lora, strength_model: 1 } },
    8: {
      class_type: 'KSamplerAdvanced',
      inputs: {
        model: ['20', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['7', 0],
        add_noise: 'disable', noise_seed: Number(o.seed) || 0,
        steps, cfg: Number(rc.cfg) || 1,
        sampler_name: String(rc.sampler || 'er_sde'), scheduler: String(rc.scheduler || 'beta'),
        start_at_step: start, end_at_step: 99, return_with_leftover_noise: 'disable',
      },
    },
    9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    10: { class_type: 'SaveImage', inputs: { images: ['9', 0], filename_prefix: String(rc.prefix || 'dsh-refine') } },
  }
  return g
}


export const CANVAS = Object.freeze({
  portrait: { width: 1536, height: 2048, why: '竖图 2K' },
  closeup: { width: 1536, height: 2048, why: '特写 2K' },
  landscape: { width: 2048, height: 1152, why: '横图 2K' },
  square: { width: 1536, height: 1536, why: '方图 2K' },
  default: { width: 1536, height: 2048, why: '默认竖图 2K' },
})

function r32(n) { return Math.max(256, Math.min(2560, Math.round(Number(n) / 32) * 32)) }
/** 显式像素用 8 的倍数就行（latent 要 /8）：1920x1080 别被 32 取整成 1920x1088 */
function r8(n) { return Math.max(256, Math.min(2560, Math.round(Number(n) / 8) * 8)) }
function sized(ratio, longEdge, why, step = 32) {
  const r = step === 8 ? r8 : r32
  const [a, b] = ratio
  const L = Math.max(512, Math.min(2560, Number(longEdge) || 2048))
  return { width: r(a >= b ? L : (L * a) / b), height: r(b >= a ? L : (L * b) / a), why: why + ` · 长边 ${L}` }
}

/** 判断构图的关键词
 *
 * 2026-12-08 主人报「2K 电脑壁纸（2560x1440）16:9」出成竖图 —— 自动画布没认出来。
 * 以前只认「风景/横/场景」这类词，**不认显式像素和比例**，所以「电脑壁纸」「16:9」
 * 全落进默认 3:4。改成分四层，越靠前越硬：
 *   1 显式像素（2560x1440 / 1920×1080）
 *   2 显式比例（16:9 / 21:9 / 9:16 …）
 *   3 竖屏/横屏这类量词（先判竖，再判横：「手机壁纸」别被「壁纸」带成横图）
 *   4 构图词（特写 > 方图 > 人像），最后默认竖图
 */
// 「横屏/横图」是量词（跟竖屏对称），2026-12-11 自检「横屏 特写」露过：只认「横版」不认「横屏」，
// 被「特写」压成 3:4。裸「横」已移除（「横穿马路」会误判），横屏只认这两个词。
const LANDSCAPE_WORDS = ['风景', '全景', '场景', '宽屏', '壁纸', '桌面', '显示器', '横版', '横幅', '横屏', '横图', '海报', 'landscape', 'wallpaper', 'desktop', 'banner', 'cityscape', 'background', 'wide']
const VERTICAL_WORDS = ['竖屏', '竖版', '竖图', '手机壁纸', '手机屏幕', '书封', '封面竖']
const SQUARE_WORDS = ['头像', '方图', '正方形', 'avatar', 'icon']
const PORTRAIT_WORDS = ['立绘', '全身', '半身', '人像', 'portrait', '全身像']

/** 显式比例：先长后短，21:9 别被 16:9 先截走（两者都是独立正则，顺序只影响 why 文案） */
const RATIO_WORDS = [
  { re: /(21\s*[:：]\s*9|超宽|带鱼屏|宽银幕|电影画幅)/, ratio: [21, 9], why: '超宽屏' },
  { re: /(16\s*[:：]\s*9|16比9|一六比九)/, ratio: [16, 9], why: '16:9 横屏' },
  { re: /(9\s*[:：]\s*16|9比16)/, ratio: [9, 16], why: '9:16 竖屏' },
  { re: /(4\s*[:：]\s*3|4比3)/, ratio: [4, 3], why: '4:3' },
  { re: /(3\s*[:：]\s*2|3比2)/, ratio: [3, 2], why: '3:2' },
  { re: /(3\s*[:：]\s*4|3比4)/, ratio: [3, 4], why: '3:4' },
  { re: /(2\s*[:：]\s*3|2比3)/, ratio: [2, 3], why: '2:3' },
  { re: /(1\s*[:：]\s*1|1比1|正方形)/, ratio: [1, 1], why: '1:1 方图' },
]

/**
 * 图生图强度：从话里读「图生图 0.35 / 强度 60% / 重绘 0.2」，读不到看配置 d.img2imgDenoise。
 * 返回 null = 用模板默认 0.45。范围夹在 0.1~0.95（0 不重绘、1 换底图，模型都会崩）。
 * @param {string} text
 * @param {object} d 合并后的 cfg.draw
 * @returns {number|null}
 */
export function img2imgDenoiseOf(text = '', d = {}) {
  const s = String(text ?? '')
  const m = s.match(/(?:图生图|参考强度|重绘强度|重绘|denoise|强度)\s*(?:调到|设为|改成|=|:|：)?\s*(\d+(?:\.\d+)?)\s*%?/i)
  if (m) {
    let n = Number(String(m[1]).replace(/%/g, ''))
    if (Number.isFinite(n) && n <= 100) {
      if (n > 1) n = n / 100
      if (n > 0 && n < 1) return Math.min(0.95, Math.max(0.1, Math.round(n * 100) / 100))
    }
  }
  // 2026-12-11 20:2x 主人「图生图指令和触发词再优化」：中文口语也要能读
  // 三成/五成/八成 = 0.3/0.5/0.8；一半 = 0.5；轻度/中度/重度 分三档。
  const cn = s.match(/([一二三四五六七八九])s*成/)
  if (cn) {
    const n = ({ 一: 0.1, 二: 0.2, 三: 0.3, 四: 0.4, 五: 0.5, 六: 0.6, 七: 0.7, 八: 0.8, 九: 0.9 })[cn[1]]
    if (n) return n
  }
  if (/(一半|对半|半重绘)/.test(s)) return 0.5
  // 没给数字的说法：偏保守（脸/构图别跑） vs 偏改（换风格换氛围）
  if (/(更像原图|更像参考|保留原图|别改脸|不要改脸|脸别变|保持构图|构图别变|只换风格|只换画风|只改画风|微调|轻轻改|轻度|小幅改|改一点点)/.test(s)) return 0.3
  if (/(适中|中度|一般强度|改一半)/.test(s)) return 0.45
  if (/(大改|改多一点|彻底改|随便改|换掉|重度|大幅|狠一点|改得面目全非|完全重画)/.test(s)) return 0.65
  const cfgV = Number(d?.img2imgDenoise)
  if (Number.isFinite(cfgV) && cfgV > 0 && cfgV < 1) return Math.round(cfgV * 100) / 100
  return null
}

/**
 * 把强度写进工作流里的 KSampler.denoise（模板里原本是 0.45）。
 * 只动有 denoise 输入的 KSampler；返回改了几个节点（0 = 这个模板没这项，别硬编）。
 * @param {object} workflow
 * @param {number} denoise
 */
export function applyImg2imgDenoise(workflow, denoise) {
  const v = Number(denoise)
  if (!workflow || typeof workflow !== 'object' || !Number.isFinite(v) || v <= 0 || v >= 1) return 0
  let n = 0
  for (const node of Object.values(workflow)) {
    if (!node || typeof node !== 'object') continue
    if (String(node.class_type ?? '') !== 'KSampler') continue
    if (node.inputs && typeof node.inputs === 'object' && 'denoise' in node.inputs) {
      node.inputs.denoise = v
      n += 1
    }
  }
  return n
}

/**
 * 猜画布。猜不出就给默认，并说明理由。
 * @param {string} text
 * @param {{width?:number,height?:number}} override
 */
export function pickCanvas(text, override = {}) {
  if (Number(override.width) && Number(override.height)) {
    return { width: Number(override.width), height: Number(override.height), why: '显式指定' }
  }
  const t = String(text ?? '').toLowerCase()
  // 「2K / 高清 / 大图」→ 长边 2048（原生上限）；「1K / 小图 / 草稿」→ 1024，省时间
  const wants2k = /(2k|2Ｋ|2千|2048|高清|高分辨率|大图|大尺寸)/i.test(t)
  const wants1k = /(1k|1Ｋ|1024|小图|草稿|低分辨率|省点时间)/i.test(t)
  const longEdge = Number(override.longEdge) || (wants2k ? 2048 : wants1k ? 1024 : 2048)
  const le = Math.max(512, Math.min(2560, longEdge))

  // 1) 显式像素：2560x1440 / 2560×1440 / 1920*1080 —— 长边按说的给（上限 2560），比例照抄
  const px = t.match(/(\d{3,4})\s*[x×*]\s*(\d{3,4})/)
  if (px) {
    const w = Number(px[1])
    const h = Number(px[2])
    if (w >= 256 && h >= 256) return sized([w, h], Math.min(2560, Math.max(w, h)), '显式像素', 8)
  }
  // 2) 显式比例
  const ratio = RATIO_WORDS.find((r) => r.re.test(t))
  if (ratio) return sized(ratio.ratio, le, ratio.why)

  // 3) 竖屏量词要在横屏词前面：「手机壁纸」不能被「壁纸」带走
  if (VERTICAL_WORDS.some((w) => t.includes(w))) return sized([9, 16], le, '竖屏')
  if (LANDSCAPE_WORDS.some((w) => t.includes(w))) return sized([16, 9], le, '横图')

  // 4) 构图词
  if (/(特写|大头|面部|closeup|close-up|headshot)/i.test(t)) return sized([3, 4], le, '特写')
  if (SQUARE_WORDS.some((w) => t.includes(w))) return sized([1, 1], le, '方图')
  if (PORTRAIT_WORDS.some((w) => t.includes(w))) return sized([3, 4], le, '人像竖图')
  return sized([3, 4], le, '默认竖图')
}

/**
 * 从配置里取工作流模板，包成构造器。
 *
 * 模板来源按优先级：
 *   1 input.workflow   调用方直接给（测试、自定义）
 *   2 cfg.draw.workflow  一张 API 格式的工作流对象
 *   3 cfg.draw.branch    五个内置分支之一（fast/fine/anime/duo/scene → assets/comfyui/krea2_master_*.json）
 *   4 cfg.draw.workflowFile  一个 JSON 文件路径（管理面兜底，显式覆盖分支）
 *
 * 全部没有就明确报「没配工作流」，不编一个默认的 ——
 * 编一个出来的后果是「能出图但画错人」，比报错难查得多。
 *
 * @returns {Promise<{ok:boolean, builder?:Function, branch?:string|null, source?:string|null, error?:string}>}
 */
/**
 * 动漫意图时把默认组里「写实画风」类 LoRA 拿掉（2026-12-08 主人）。
 *
 * 判据只认 name/label/desc 能判出 real 标签的条目（RealisticSnapshot / photoreal 这类），
 * 判不出来的一律留着 —— 宁可不关，也不静默丢主人配的东西。
 */
export async function dropRealDefaults(list) {  const items = Array.isArray(list) ? list : []
  if (!items.length) return { kept: items, dropped: [] }
  let entries = []
  try {
    entries = (await readNotes()).map((n) => ({ name: n.name, label: n.label, desc: n.desc, arch: n.arch }))
  } catch {
    entries = []
  }
  const dropped = items.filter((x) => classify(x, entries).includes('real'))
  const kept = items.filter((x) => !dropped.includes(x))
  return { kept, dropped }
}

export async function loadWorkflow(input, cfg) {
  if (typeof input?.workflow === 'function') return { ok: true, builder: input.workflow }

  const d = cfg?.draw ?? cfg ?? {}
  let tpl = d.workflow
  let source = null
  let branch = null

  if (!tpl) {
    let file = null
    // 先按分支挑（五个内置 master）；分支没配再看 workflowFile。
    // 顺序反过来的话，配置文件里留着一个旧 workflowFile 就能把分支静默顶掉。
    // 注意这里**不**在没配 branch 时给默认值 —— 默认值会让「配错了但能跑」静默发生。
    if (d.branch != null) {
      const b = branchWorkflowFile(cfg)
      if (!b.ok) return { ok: false, error: b.error, branch: b.branch }
      file = b.file
      branch = b.branch
    } else if (d.workflowFile) {
      file = String(d.workflowFile)
    } else {
      return { ok: false, error: '没配工作流（draw.branch / draw.workflow / draw.workflowFile）' }
    }
    // 相对路径按包根解析，不按进程 cwd。
    // 按 cwd 解析的话，从别的目录启动进程就找不到模板 ——
    // 那种错报出来是「读不了工作流文件」，看着像配置写错，其实是启动目录不同。
    const { readFile } = await import('node:fs/promises')
    const f = path.isAbsolute(file) ? file : path.resolve(PKG_ROOT, file)
    try {
      tpl = JSON.parse(await readFile(f, 'utf8'))
      source = file
    } catch (err) {
      return { ok: false, error: `读不了工作流文件（${f}）：${err?.message ?? err}`, branch }
    }
  }

  if (!tpl || typeof tpl !== 'object') {
    return { ok: false, error: '没配工作流（draw.workflow 或 draw.workflowFile）', branch }
  }

  // 模板里带 __report 之类的注入痕迹说明传错东西了（传进来的应该是干净模板）
  const clean = Object.fromEntries(Object.entries(tpl).filter(([k]) => !k.startsWith('__')))

  // 节点白名单：认不出的 class_type 一律拒绝，并点名是哪个节点。
  // 放宽等于「静默换模型」：图能出，但画的东西/参数不是你以为的那份。
  const bad = validateWorkflow(clean)
  if (!bad.ok) {
    return {
      ok: false,
      branch,
      error: `工作流里有没登记的节点：${bad.unknown.map((x) => `${x.id}(${x.type})`).join(', ')}（在 capability/workflow.js 的 KNOWN_NODE_TYPES 里登记）`,
    }
  }

  // 带图：把模板里的 LoadImages 指到这次请求的图片目录（参考图/图生图出口）
  if (input.referenceDir) {
    for (const node of Object.values(clean)) {
      if (node?.class_type === 'LoadImages') {
        node.inputs = { ...(node.inputs ?? {}), directory_path: input.referenceDir, start_index: 0, cap: 1 }
      }
    }
  }

  // 图生图模板用的是单文件 LoadImage（模板里写死 1image.png）。
  // 2026-12-08 06:33 实测：以前只改 LoadImages（目录版），LoadImage 永远指向 ComfyUI/input/1image.png ——
  // 于是「图生图」其实是在拿上一次别人留下的图重画，脸当然保不住。
  // 现在把这张参考图真正上传到 ComfyUI 的 input 目录，再把节点指过去。
  if (input.mediaFile) {
    const uploaded = await uploadImageToComfy(d, input.mediaFile)
    if (!uploaded) {
      return { ok: false, branch, error: `把参考图上传到 ComfyUI 失败：${input.mediaFile}` }
    }
    for (const node of Object.values(clean)) {
      if (node?.class_type === 'LoadImage') {
        node.inputs = { ...(node.inputs ?? {}), image: uploaded }
      }
    }
    void audit('draw.media.upload', { file: path.basename(input.mediaFile), as: uploaded, eventClass: 'decision' })
  }

  try {
    // Qwen-Image 2.1：latent 与正负都长在 TextEncodeQwenImage21GH 上，analyze() 认不出，
    // 用专用注入器；也不走 Krea2 的底模/VAE 覆盖（模板自带 2.1 的 unet/vae，换错直接崩）。
    if (branch === 'qwen') {
      return {
        ok: true,
        branch,
        source,
        builder: qwenBuilder(clean, {
          qwenClip: d.qwenClip,
          filenamePrefix: d.filenamePrefix,
          negative: Array.isArray(d.negative) ? d.negative.join(', ') : d.negative,
        }),
      }
    }
    // Qwen-Image 2.1 原生编辑：保原图、按指令改指定部分（像素级，不重绘整张）
    if (branch === 'edit') {
      if (!input.mediaFile) {
        return { ok: false, branch, error: '编辑要带图：先把要改的那张图发出来，再说「把外套换成白色连衣裙」这类话' }
      }
      return {
        ok: true,
        branch,
        source,
        builder: qwenEditBuilder(clean, {
          qwenClip: d.qwenClip,
          filenamePrefix: d.filenamePrefix,
          negative: Array.isArray(d.negative) ? d.negative.join(', ') : d.negative,
        }),
      }
    }
    return {
      ok: true,
      branch,
      source,
      builder: createBuilder(clean, {
        negative: Array.isArray(d.negative) ? d.negative.join(', ') : d.negative,
        filenamePrefix: d.filenamePrefix,
        // Z-Image 自己的底模/VAE 都写在模板里：Krea2 的 baseModel/vaeName 不能覆盖过去，
        // 否则「Krea2 模型 + z-image 文本编码」直接报 conditioning 维度不匹配。
        modelFile:
          branch === 'zimage'
            ? undefined
            : branch === 'anime'
              ? d.animeBaseModel
              : d.baseModel,
        // krea2 系（Qwen-Image 架构）只认 qwen_image_vae 系；换错架构不是报错是画面全崩，
        // 所以这里只放实测过能解码的名单，配置里写别的就静默回落默认。
        vaeName:
          branch === 'zimage'
            ? undefined
            : KREA2_VAE_WHITELIST.includes(String(d.vaeName ?? ''))
              ? d.vaeName
              : 'qwen_image_vae.safetensors',
      }),
    }
  } catch (err) {
    return { ok: false, branch, error: `工作流模板不可用：${err?.message ?? err}` }
  }
}

/**
 * 「画两张 / 第一张…第二张…」这种一次点多图的描述，按句拆开：一张图只吃一句。
 *
 * 为什么要拆：把「红裙少女站在阳台上。第二张白裙少女坐在窗边看书」整段塞给模型，
 * 它会把两个主体融进同一张（复现图 draw-1796729606315：一人两张脸、多出两只手）。
 * 主人 2026-12-08 19:21 就是这么撞上的。
 *
 * @param {string} text
 * @param {number} [total] 这次要画几张（countOf 解析出来的）
 * @returns {string[]|null} 拆出来的逐张描述；不像「多图」就返回 null 表示整段照旧
 */
export function splitMultiDraw(text, total = 1) {
  const t = String(text ?? '').trim()
  if (!t) return null
  // 2026-12-10 主人报「抽卡/多张完全不按提示词」：
  // 旧判据把「要画几张」当成「写了几段不同描述」——一句完整长描述被按句号/分号拆成 8 段，
  // 每张只吃其中一句（主体、尺寸、光全丢了）。现在只认**显式编号**「第一张…第二张…」，
  // 光说「三张」不拆：那三张都吃完整提示词，靠不同随机种子出不同构图。
  const ordRe = /第[一二三四五六七八九\d]+[张幅]/g
  const ords = t.match(ordRe) ?? []
  if (ords.length < 2) return null

  const toks = t.split(/[。；;\n，,]+/).map((s) => s.trim()).filter(Boolean)
  const parts = []
  const skipPreamble = /^(画|抽卡|生成|来|给我)?\s*[0-9一二两三四五六七八九]+\s*[张幅][：:，,]?$/
  for (const tok of toks) {
    const m = tok.match(/^(.*?)第[一二三四五六七八九\d]+[张幅][：:，,\s]*(.*)$/)
    if (m) {
      const before = String(m[1] ?? '').trim()
      const after = String(m[2] ?? '').trim()
      if (before && parts.length) parts[parts.length - 1] = `${parts[parts.length - 1]}，${before}`
      else if (before && !skipPreamble.test(before) && !/^(画|抽卡|生成)/.test(before)) parts.push(before)
      parts.push(after)
    } else if (parts.length) {
      parts[parts.length - 1] = `${parts[parts.length - 1]}，${tok}`
    } else if (!skipPreamble.test(tok) && !/^(画|抽卡|生成|来)[^，。,.]*[张幅]$/.test(tok)) {
      parts.push(tok)
    }
  }
  const clean = parts.map((s) => s.replace(/^[，,、\s]+|[，,、\s]+$/g, '')).filter(Boolean)
  return clean.length >= 2 ? clean : null
}

/**
 * 导演层选出来的风格 → 画面词（2026-12-10 主人：「风格还很固定」）。
 * LoRA 组的切换不在这里：动漫/水彩会走 animeIntent 那条既有逻辑（摘掉写实默认组、
 * 动漫补 Flat_anime）；这里只负责把「风格」翻译成画图模型听得懂的描述词。
 */
export const STYLE_HINTS = {
  写实摄影: '写实摄影，真实光影，自然肤色，浅景深',
  日系胶片: '日系胶片摄影，柯达 Portra 400 颗粒感，柔焦，低饱和暖调',
  动漫插画: '二次元动漫插画，干净线稿，平涂上色，色彩明快',
  水彩手绘: '水彩手绘，水彩纸纹理，湿画法边缘，淡彩晕染',
  电影感: '电影感，宽银幕构图，强侧逆光，空气透视，低饱和高对比调色',
  国风国潮: '国风国潮，工笔线条，朱砂与青绿配色，东方审美',
  赛博朋克: '赛博朋克，霓虹光晕，雨夜湿路面反光，冷蓝与品红撞色',
}

/**
 * 把配置 + 文本，变成一次完整的生图调用。
 *
 * @param {{
 *   text:string,
 *   cfg:object,
 *   arch?:string,
 *   userKey?:string,
 *   groupKey?:string,
 *   scene?:'group'|'dm'|'web',
 *   workflow?:(ctx:object)=>object,   工作流构造器（上层给）
 *   workflowTemplate?:object,         API 格式模板，没给 workflow 时用它
 *   client?:object,
 *   queue?:object,
 *   busyProbe?:object,
 *   canvas?:{width:number,height:number},
 *   seed?:number,
 *   opts?:object,
 * }} input
 * @returns {Promise<{ok:boolean, code?:string, error?:string, data?:object, stage?:string}>}
 */
async function drawOnce(input = {}) {
  const rawText = stripHashDrawPrefix(input.text)
  // 一句话里写了两张图（「第一张…第二张…」）时，别把两个主体糊进同一张：
  // 每张只吃自己那句。主人 2026-12-08 19:21 报「画两张少女，出来的图会崩坏」，
  // 复现（draw-1796729606315）就是红裙+白裙两人融成一个人、多出一双手。
  const split = splitMultiDraw(rawText, input.variantTotal)
  const variantIndex = Number.isFinite(Number(input.variantIndex)) ? Math.max(0, Number(input.variantIndex)) : 0
  const text = split ? split[Math.min(variantIndex, split.length - 1)] : rawText
  if (!text) return { ok: false, stage: 'input', code: 'not_allowed', error: '没说要画什么' }
  const styleName = String(input.style ?? '').trim()
  const shortPrompt = shouldEnrichPrompt(text, input.cfg ?? {})

  const cfg = input.cfg ?? {}
  const baseDraw = cfg.draw ?? cfg
  // 学习数据（经验/反例/蒸馏卡片）在独立文件里，默认 D 盘；读不到就不加卡片，绝不影响出图
  const learn = await loadLearn(cfg).catch(() => null)
  // 分支可以按次传（面板/调试），也可以走配置默认；一次调用只认一个来源。
  let branch = String(input.branch ?? baseDraw.branch ?? '').trim()
  // 需要参考图的分支：没图时不能进。2026-12-10 主人报「生图路径有问题」，
  // 根因就是纯文字里说了「深景深」被切成 depth 分支，depth 模板的 LoadImages
  // 还写着老的本地调试目录 → ComfyUI 直接崩在节点 40。
  // 自然语言先选一轮：说了「精修/动漫/双人/分镜/nvfp4」就切对应出口。
  // 只切「存在（内置或已映射）」的分支，避免文本里一个词把配置切到没配的出口上报错。
  if (!input.branch) {
    const hint = branchFromText(text)
    if (hint && hint !== branch && !(IMAGE_BRANCHES.has(hint) && !input.referenceDir)) {
      const probe = branchWorkflowFile({
        draw: { branch: hint, workflowBranches: baseDraw.workflowBranches ?? {} },
      })
      if (probe.ok) branch = hint
    }
  }
  // 引擎偏好：配置/单次把引擎钉成 qwen 时，没有更具体的做法分支就走 Qwen-Image 2.1 出口。
  // 只认「模板真的在」才切，避免配置写了 qwen 但模板被删时报一句看不懂的错。
  if (!input.branch) {
    const want = pinnedEngineBranch(input.engine ?? baseDraw.engine, branch)
    if (want !== branch && want === 'qwen') {
      const probe = branchWorkflowFile({ draw: { branch: 'qwen', workflowBranches: baseDraw.workflowBranches ?? {} } })
      if (probe.ok) branch = want
    }
  }
  // 2026-12-08 主人定：RedMix 也画动漫（质量够好就用同一个底模）。
  // 实测 RedMix-fp8 走旧动漫模板（krea2_turbo_anime，8+8 步）要 100s；同底模走 fast 模板
  // （4 步）+ 动漫风格条只要 37-43s，动漫味和细节都不差。所以动漫/轻小说意图默认改成
  // fast 模板，靠 draw.animeStyleLora 追加风格条；draw.animeModel='dedicated' 时保留旧
  // 动漫底模模板；用户自己配了 workflowBranches.anime 的也尊重配置，不覆盖。
  // 单次覆盖：说「用动漫底模画」这一张走 dedicated、说「用 RedMix 画」这一张走 redmix。
  const animeMode = String(
    input.animeModel ??
      (/动漫底模|专用动漫底模|用动漫模型/.test(text)
        ? 'dedicated'
        : /redmix|红混/i.test(text)
          ? 'redmix'
          : (baseDraw.animeModel ?? 'redmix')),
  )
  if (branch === 'anime' && !baseDraw.workflowBranches?.anime && animeMode !== 'dedicated') branch = 'fast'

  const d = branch ? { ...baseDraw, branch } : baseDraw
  const scene = input.scene ?? 'group'

  // 需要参考图的分支兜底：配置里写死 depth/reference 但这次没图时，别把
  // 写死目录的 LoadImages 模板提交给 ComfyUI（2026-12-10 的路径报错）。
  if (IMAGE_BRANCHES.has(branch) && !input.referenceDir) {
    const label = { depth: '深度', pose: '姿势', reference: '参考图', img2img: '图生图' }[branch] ?? branch
    const error = branch === 'img2img'
      ? '图生图要一张参考图：把图一起发来，再用 #图生图 <要求>。'
      : branch === 'reference'
        ? '参考图要一张图：把参考图一起发来，再用 #参考图 <描述>。'
        : `${label}要一张参考图：把图一起发来，再用 #${label} <描述>。`
    return {
      ok: false,
      stage: 'input',
      code: `need_media_${branch}`,
      error,
      data: { say: error },
    }
  }

  // 1 开关
  if (d.enabled === false) {
    return { ok: false, stage: 'gate', code: 'not_allowed', error: '生图功能是关着的' }
  }

  // 1.5 私聊开关
  // 私聊是一对一，跟群里刷屏不是一回事，单独给一个开关。
  if (scene === 'dm' && d.dmEnabled === false) {
    return {
      ok: false,
      stage: 'gate',
      code: 'not_allowed',
      error: '私聊里不画图（draw.dmEnabled 关着）',
    }
  }

  // 2 角色锁定 + 提示词
  const char = resolveCharacter({
    text,
    cfg,
    arch: input.arch,
    existingLoras: input.opts?.existingLoras,
    opts: input.opts,
  })

  // 2.2 LoRA 合并：所有来源收进一个账本，一次算清。
  //
  // 这一步之前漏了 —— 只传了 char.data.loras，配置里的 defaults
  //（皮肤细节 RealisticSnapshotKrea2V2）根本没生效，实际只挂了角色那一条。
  // 表现就是「说了默认挂皮肤细节，图出来没那个感觉」，而且查不出来。
  // 画她时角色 LoRA 自带画风：把「被角色替代」的默认组条目先摘掉，
  // 否则 4.85 + 1.0 超 maxTotal，会按优先级静默砍掉两条默认组（不是主人要的）。
  const charLoras = char.data.loras ?? []
  const replaceNames = new Set((d.loras?.characterReplaces ?? []).map(String))
  let panelDefaults = d.loras?.defaults ?? []
  if (charLoras.length && replaceNames.size) {
    const replaced = panelDefaults.filter((x) => replaceNames.has(String(x?.name ?? '')))
    panelDefaults = panelDefaults.filter((x) => !replaceNames.has(String(x?.name ?? '')))
    if (replaced.length) {
      void audit('draw.loraDrop', {
        drop: replaced.map((x) => ({ name: x.name, why: '画她时角色 LoRA 自带画风，风格底子让位' })),
        total: replaced.length,
        eventClass: 'decision',
      })
    }
  }

  // 2026-12-08 主人问「写实的细节 LoRA 画动漫会不会自动关」：之前不关，写实细节跟动漫底模
  // 互相拉扯，出来像半写实。现在只要这次意在画动漫（走 anime 分支，或描述里带动漫/二次元/
  // anime/卡通/chibi/轻小说/漫画风），默认组里「写实画风」类条目自动让位；角色 LoRA 和
  // 用户 #lora 点名的 不动（点名的有冲突检测兜底，不会静默丢）。
  // 动漫分支已改走 fast 模板（见上面分支改写），所以 anime 意图要单独认：看原始文本/显式分支。
  const wantsAnime =
    input.branch === 'anime' ||
    baseDraw.branch === 'anime' ||
    styleName === '动漫插画' ||
    styleName === '水彩手绘' ||
    /(动漫|二次元|anime|卡通|chibi|轻小说|漫画风|动画片?)/i.test(text)
  const animeIntent = wantsAnime
  const animeDropped = animeIntent
    ? await dropRealDefaults(panelDefaults)
    : { kept: panelDefaults, dropped: [] }
  panelDefaults = animeDropped.kept
  if (animeDropped.dropped.length) {
    void audit('draw.loraDrop', {
      drop: animeDropped.dropped.map((x) => ({ name: x.name, why: '动漫分支：写实画风默认组自动让位' })),
      total: animeDropped.dropped.length,
      eventClass: 'decision',
    })
  }
  // 动漫风格条：默认组里追加 animeStyleLora（masterpieces / Flat_anime），没有它 RedMix 只会画半写实。
  // 名字/强度可在设置里改（draw.animeStyleLora），同名不重复挂；dedicated 模式的模板自带风格条，不重复插。
  if (animeIntent && (animeMode !== 'dedicated' || styleName === '动漫插画')) {
    const st = d.animeStyleLora ?? { name: 'Flat_anime_Krea_@.safetensors', strength: 0.6 }
    if (st?.name) {
      panelDefaults = [
        { name: String(st.name), strength: Number(st.strength) || 0.6 },
        ...panelDefaults.filter((x) => String(x?.name ?? '') !== String(st.name)),
      ]
      void audit('draw.animeStyle', { name: st.name, strength: Number(st.strength) || 0.6, eventClass: 'action' })
    }
  }

  // 叠层冲突检测：叠层不能和默认组/角色/风格 LoRA 同类冲突（身体、角色、
  // 文本融合是硬冲突；写实 vs 动漫也算）。冲突时丢叠层那一条并记账，
  // 不能静默把默认组挤掉 —— 用户要的是「叠上去」，不是「换了底子」。
  let overlay = Array.isArray(d.loras?.overlay) ? d.loras.overlay.filter(Boolean) : []
  if (overlay.length) {
    const notes = await readNotes()
    const entries = notes.map((n) => ({ name: n.name, label: n.label, desc: n.desc, arch: n.arch }))
    // 手动 MOSS 条不参与 Krea2 默认组的旧冲突检查；它们由 MOSS 分支按引擎独立挂。
    const conflictOverlay = overlay.filter((x) => x?.engine !== 'moss')
    const base = [...charLoras, ...(input.opts?.loras ?? []), ...(input.opts?.styleLoras ?? []), ...panelDefaults]
    const clash = checkConflicts([...base, ...conflictOverlay], entries)
    if (clash.hard.length) {
      const drop = new Set()
      for (const c of clash.hard) {
        if (conflictOverlay.some((x) => x?.name === c.a)) drop.add(c.a)
        if (conflictOverlay.some((x) => x?.name === c.b)) drop.add(c.b)
      }
      const dropped = overlay.filter((x) => drop.has(x.name))
      overlay = overlay.filter((x) => !drop.has(x.name))
      if (dropped.length) {
        void audit('draw.loraDrop', {
          drop: dropped.map((x) => ({ name: x.name, why: '与已有默认/角色 LoRA 同类冲突，自动跳过' })),
          total: dropped.length,
          eventClass: 'decision',
        })
      }
    }
  }

  // 提示词自动启用：规则命中 → 追加；同一条不重复；arch 不符自动忽略。
  // 2026-12-10 主人问「能不能按群友一句话自动启用」：规则只认手写正则，
  // 再加一层语义意图表（说明表 label → 压实测有效的条目），默认最多 2 条。
  let autoLoras = []
  let catEntries = []
  try {
    const rules = Array.isArray(d.loraRules) ? d.loraRules : []
    const intentOn = d.autoLoraPick !== false
    const autoMax = Math.max(0, Math.min(4, Number(d.autoLoraMax ?? 3) || 3))
    if (rules.length || intentOn) {
      const cat = await catalog({})
      catEntries = cat.entries ?? []
      autoLoras = resolveAuto(input.text ?? '', rules, catEntries)
      if (intentOn && autoLoras.length < autoMax) {
        const byIntent = resolveIntents(input.text ?? '', catEntries).filter(
          (a) => !autoLoras.some((b) => b.name === a.name),
        )
        autoLoras.push(...byIntent.slice(0, autoMax - autoLoras.length))
      }
      autoLoras = autoLoras.filter(
        (a) => !overlay.some((x) => x?.name === a.name) && !charLoras.some((x) => x?.name === a.name),
      )
      // 自动补的角色 LoRA 和已有角色 LoRA 抢主体：留已有的，自动那条让位（两个角色叠必出怪像）
      const autoChar = autoLoras.filter((a) => classify(a, catEntries).includes('character'))
      if (autoChar.length && charLoras.length) {
        autoLoras = autoLoras.filter((a) => !autoChar.includes(a))
        void audit('draw.loraDrop', {
          names: autoChar.map((x) => x.name),
          why: '角色冲突：已有角色 LoRA，自动补的角色让位',
          eventClass: 'decision',
        })
      }
      if (autoLoras.length) {
        // 自动补的几条自己也可能互相打架（一次说了「超写实」又说了「动漫平涂」）：
        // 规则/意图命中多了就会同时挂上写实和动漫两条，画面会变成半写实怪图。
        // 这里只剪「自动补的这几条之间」的硬冲突，不碰面板默认（默认组本身的口径由主人定）。
        const autoClash = checkConflicts(autoLoras, catEntries)
        if (autoClash.hard.length) {
          const drop = new Set()
          for (const c of autoClash.hard) {
            // 留先命中的那条（规则在意图前面），后来的让位
            drop.add(c.b)
          }
          const dropped = autoLoras.filter((x) => drop.has(x.name))
          if (dropped.length) {
            autoLoras = autoLoras.filter((x) => !drop.has(x.name))
            void audit('draw.loraDrop', {
              drop: dropped.map((x) => ({ name: x.name, why: '自动补的几条之间硬冲突，后命中的让位' })),
              total: dropped.length,
              eventClass: 'decision',
            })
          }
        }
        void audit('draw.autoLora', {
          names: autoLoras.map((x) => x.name),
          strengths: autoLoras.map((x) => x.strength),
          // 从哪来：手写规则（rule）/ 语义意图（intent）+ 命中理由
          sources: autoLoras.map((x) => ({ from: x.from ?? 'rule', why: x.why ?? '' })),
          eventClass: 'decision',
        })
      }
    }
  } catch {
    // 规则坏了不影响出图；错误在 draw.loraBad 里另有记录
  }

  // 技能包（2026-12-10）：把三份外部技能里「确定性词库」的部分接进来。
  // 命中就补风格词/收尾句/反向词，不命中零成本；模板类（三视图）还会改写张数。
  let skill = { ids: [], names: [], styleWords: '', suffix: '', negative: [], size: '', count: 0 }
  try {
    skill = resolvePacks(input.text ?? '', [...(d.promptPacks ?? []), ...(Array.isArray(learn?.learned) ? learn.learned.filter((p) => p && p.enabled !== false) : [])])
    if (skill.ids.length) {
      void audit('draw.skill', {
        ids: skill.ids,
        names: skill.names,
        suffix: skill.suffix ? skill.suffix.slice(0, 80) : '',
        eventClass: 'action',
      })
    }
  } catch {
    // 技能包坏了不影响出图
  }

  // 提示词自动补抢额度时，先让最低价值的默认让位（默认让 photoreal），别把 Detailer 挤掉
  // 且：自动补命中「身材类」时，默认的身材条让位（同区域叠两条会放大身体比例/细节，
  // 用户实测胸乳头被画坏就是两类身材条叠出来的）
  const autoReplaces = Array.isArray(d.loras?.autoReplaces) ? d.loras.autoReplaces.map(String) : []
  const autoBodyHit = autoLoras.some((x) => classify(x, catEntries).includes('body'))
  const sceneMode = sceneModeOf(input.text ?? '')
  let panelForMerge = autoLoras.length
    ? panelDefaults.filter((x) => {
        if (autoReplaces.includes(String(x?.name ?? ''))) return false
        if (autoBodyHit && classify(x, catEntries).includes('body')) return false
        return true
      })
    : panelDefaults
  // 大场景/远景：身材、角色类默认条把画面往人像近景拉，整组让位（2026-12-10 实测）
  if (sceneMode.on) {
    panelForMerge = panelForMerge.filter((x) => {
      const tags = classify(x, catEntries)
      return !(tags.includes('body') || tags.includes('character'))
    })
  }

  const merged = mergeLoras(
    {
      // 角色最高优先级：画她时必须锁形
      character: charLoras,
      // 用户显式点名（#lora 叠的 + 调用方传的）
      explicit: [...(input.opts?.loras ?? []), ...overlay.filter((x) => x?.engine !== 'moss')],
      // 画风自带
      style: input.opts?.styleLoras ?? [],
      // 面板默认（含皮肤细节那条）；自动补命中时让出 autoReplaces 里的低价值项
      panel: panelForMerge,
      // 提示词自动补（身材/细节词）
      body: autoLoras,
    },
    { arch: input.arch ?? d.arch, cfg, archMap: await loadLoraArch() },
  )
  const loraList = merged.data.keep
  if (merged.data.drop.length) {
    // 丢了就必须说，不许静默
    void audit('draw.loraDrop', {
      drop: merged.data.drop.slice(0, 8),
      total: merged.data.drop.length,
      eventClass: 'decision',
    })
  }

  // 「一个人就画一个人」（2026-12-09 00:2x）：没写双人/多人、但写了「一位/单人/一个人」时，
  // K2 与 MOSS 共用同一套正向约束 + 反多人负向。
  const single = singleSubjectOf(text)
  const ambient = ambientSceneOf(text)
  const singleSubjectGuard = shortPrompt && single.on && !sceneMode.on && !ambient.on
  const singleSubjectNegative = shortPrompt ? (single.on && !sceneMode.on ? single.negative : sceneMode.negative) : []

  // 「出片 / 电影感」：一句描述进来，按八段补全没说过的部分（构图/光/质感/镜头/调色/收尾）
  const cin = cinematicPlan(text, d)
  // 画自己的提示词里常带着「大肥鱼/画一张」这类指令词，留着会把画风带偏（2026-12-10 主人实测）
  const selfText =
    char.data.subject === 'her'
      ? String(char.data.prompt ?? '').replace(/^(?:请|帮我|给我)?\s*(?:大肥鱼|鲸鱼娘|本鱼)[，,、\s]*/u, '')
      : ''
  const posBase = stripSizeTokens(selfText ? stripCommand(selfText).text || char.data.prompt : char.data.prompt).replace(/^[，,、\\s的]+|[，,、\\s的]+$/g, '')
  const posText = [
    cin.on && shortPrompt ? `${posBase}，${cin.extra.join('，')}` : posBase,
    singleSubjectGuard ? single.positive : '',
    shortPrompt ? sceneMode.positive : '',
    shortPrompt ? ambient.positive : '',
    // 2026-12-10 23:0x 主人：「自动加衣服多余了」——默认不再补，留 draw.clothGuard 开关给需要时
    shortPrompt && d.clothGuard === true ? clothGuardFor(text) : '',
    STYLE_HINTS[styleName] ?? '',
    shortPrompt ? skill.suffix : '',
  ].filter(Boolean).join('，')

  // 脸随机：同一 seed 同一张脸、换 seed 换脸（2026-12-11 主人问「能保证随机性吗」）
  // 之前 seed 在 compose 之后才算，faceVariation 拿到 undefined → 每张都是同一张脸（实测 3 连抽同脸）
  const seed = Number.isFinite(Number(input.seed)) ? Number(input.seed) : randomSeed()
  const built = compose({
    // 尺寸副词（1K/2560x1440/16:9）只给 pickCanvas 用，不进正向提示词
    // 动漫快档（Turbo Anime）：模板是写实口径的 fast，正向必须显式给二次元收尾词，
    // 否则 turbo_anime 会被「照片/写实」的默认约束带成半写实（2026-12-09 03:1x 实测）。
    text: branch === 'animeFast' && shortPrompt ? `${posText}，二次元插画，干净线稿，平涂上色，色彩明快` : posText,
    quality: !shortPrompt ? [] : [
      ...(Array.isArray(d.quality) ? d.quality : []),
      !wantsAnime && !sceneMode.on && (PERSON_RE.test(text) || char.data.subject === 'her') && cfg?.draw?.skinRealism !== false
        ? '未修图肤质，可见毛孔与细纹，自然皮肤光泽'
        : '',
    ].filter(Boolean),
    styleWords: shortPrompt ? [...(d.styleWords ?? []), ...(skill.styleWords ? [skill.styleWords] : [])] : [],
    // 主人/用户说「高清、细节、质感、哑光」这类词时，自动补对应的正向约束（见 detailBoostWords）；
    // 用户自己写了相反诉求（油光/虚化）时以用户为准，那一句「不加约束」则整组关掉
    guardWords: shortPrompt ? filterGuardWords(
      [...(d.guardWords ?? []), ...detailBoostWords(String(input.text ?? ''))],
      String(input.text ?? ''),
    ).filter((w) => !(sceneMode.on && /(皮肤|妆|眼|唇|脸)/.test(String(w)))) : [],
    // 大场景不注入随机脸：远景里脸只有几个像素，注入反而把构图拉成近景；
    // 非人物主体（猫/风景/静物）也不注入脸——2026-12-10 22:5x 实测「雨后的书店和橘猫」
    // 被注入了人脸词，结果硬加了一个女孩进来。
    seed,
    faceVary: shortPrompt && !sceneMode.on && !ambient.on && (PERSON_RE.test(text) || char.data.subject === 'her'),
    // 触发词已经在 char.data.prompt 里按正确位置放好了，这里不再重复塞
    triggers: [],
    negative: [...(d.negative ?? []), ...(shortPrompt ? [...(cin.on ? cin.negative : []), ...singleSubjectNegative, ...ambient.negative, ...skill.negative] : [])],
    maxTokens: Number(d.maxTokens) || undefined,
    // 姿势写作规则（句首方位 / 单人 / 留白 / 双腿等长）：默认开；
    // 大场景/远景里「单人构图/人物完整可见」会把远景拉回人像，整组关掉（2026-12-10）
    poseRules: shortPrompt && d.poseRules !== false && !sceneMode.on,
    materialRules: shortPrompt && d.materialRules !== false,
  })
  if (!built.ok) {
    return { ok: false, stage: 'prompt', code: built.code, error: built.error }
  }
  // 2026-12-10 23:0x 主人问「怎么分辨模型自己想词、怎么保证质量」：把最终提示词写进审计，
  // 复盘时能对照 draw.author（谁写的、什么风格）与这张图实际的词。
  void audit('draw.prompt', {
    text: String(built.data.prompt ?? '').slice(0, 180),
    style: styleName || '',
    branch: String(branch ?? ''),
    eventClass: 'action',
  })

  // 3 画布：显式指定 > 提示词里的 2K/1K/构图 > 配置长边（默认 2K）
  const plannedCanvas = canvasPlan(text, { longEdge: Number(d.canvasLongEdge) || 2048, ...(input.canvas ?? {}) })
  let canvas = { width: plannedCanvas.width, height: plannedCanvas.height, why: plannedCanvas.why }
  // 大场景/远景没写比例时，别掉进默认竖图（2026-12-10 主人问「没有自动画布？」）：
  // 命中远景模式且没有任何横/竖/方/特写/比例线索 → 自动 16:9 横图
  if ((sceneMode.on || ambient.on) && /默认竖图/.test(String(canvas.why))) {
    const le = Math.max(canvas.width, canvas.height)
    const h = Math.round(le / 16 * 9)
    canvas = { width: le, height: h, why: '大场景自动横图' }
  }

  // 4 工作流：显式模板 / 配置模板 / 分支文件，三种来源都要过节点白名单。
  // 「手写模板」尤其不能成为绕过校验的后门 —— 那正是别人塞自定义节点的路径。
  const effCfg = d === baseDraw ? cfg : { ...cfg, draw: d }
  let engine = mossEngine(text, d, input)
  // v2 手动优先：用户用 #lora 点了一条 MOSS 条，下一张 #画 自动走 MOSS（明确的 Qwen/控制/编辑硬分支除外）。
  if (engine === 'krea2' && overlay.some((x) => x?.engine === 'moss') &&
      !['qwen', 'edit', 'zimage', 'img2img', 'reference', 'pose', 'depth', 'anime', 'animeFast', 'duo', 'duoFine', 'scene'].includes(String(branch || ''))) {
    engine = 'moss'
  }
  let resolved
  if (engine === 'moss') {
    // MOSS 走独立模板，不参与 K2 的分支/槽位/二采
    resolved = { ok: true, branch: 'moss', builder: null, moss: true }
  } else if (input.workflowTemplate) {
    const bad = validateWorkflow(input.workflowTemplate)
    if (!bad.ok) {
      return {
        ok: false,
        stage: 'workflow',
        code: 'not_configured',
        error: `工作流里有没登记的节点：${bad.unknown.map((x) => `${x.id}(${x.type})`).join(', ')}（在 capability/workflow.js 的 KNOWN_NODE_TYPES 里登记）`,
        data: { prompt: built.data.prompt, canvas },
      }
    }
    try {
      resolved = {
        ok: true,
        branch: null,
        builder: createBuilder(input.workflowTemplate, {
          negative: Array.isArray(d.negative) ? d.negative.join(', ') : d.negative,
          filenamePrefix: d.filenamePrefix,
        }),
      }
    } catch (err) {
      resolved = { ok: false, error: `工作流模板不可用：${err?.message ?? err}` }
    }
  } else {
    resolved = await loadWorkflow(input, effCfg)
  }

  if (!resolved.ok) {
    return {
      ok: false,
      stage: 'workflow',
      code: 'not_configured',
      error: resolved.error,
      data: { prompt: built.data.prompt, canvas },
    }
  }

  // 画布：二采会先在"一半画布"上采、再由 Steppe 2× 放大回来（减半由
  // capability/workflow.js 的 applyTwoStage 做，只在一处减半，避免叠两次）。
  // 2026-12-08 18:35：默认打开（31s 反而比单采 43s 快，发丝锐度 +79%）；
  // 参考图 / 图生图 / 双人不走二采（重绘会晃脸、双人模板不是单路潜伏）。
  const twoStageWanted =
    input.twoStage !== undefined
      ? Boolean(input.twoStage)
      : Boolean(d.twoStage) || TWO_STAGE_RE.test(text)
  const twoStageBranchOk = !resolved.moss && !['reference', 'img2img', 'double', 'duo', 'duoFine', 'depth', 'scene', 'zimage', 'qwen', 'edit'].includes(String(resolved.branch || input.branch || ''))
  const twoStageAsk = twoStageWanted && twoStageBranchOk && !TWO_STAGE_OFF_RE.test(text)
  let buildCanvas = canvas
  // 编辑分支：画布跟原图比例走。否则默认竖图会把她横着的照片裁掉两边/拉变形。
  if (String(resolved.branch || '') === 'edit' && input.mediaFile) {
    const dims = readImageDims(String(input.mediaFile))
    if (dims && dims.width > 0 && dims.height > 0) {
      buildCanvas = { width: dims.width, height: dims.height, why: '跟原图比例（编辑）' }
    }
  }
  if (twoStageAsk) {
    buildCanvas = { ...buildCanvas, why: `${canvas.why}（二采：半数画布 2× 放大回来）` }
  }
  // 精修分支自带 1.5 倍潜伏放大：底图按目标 2K 反推，别出 3K 巨图
  if ((resolved.branch || '') === 'fine' && Math.max(buildCanvas.width, buildCanvas.height) > 1500) {
    const k = 1365 / Math.max(buildCanvas.width, buildCanvas.height)
    const r = (n) => Math.max(256, Math.round((n * k) / 32) * 32)
    buildCanvas = { ...buildCanvas, width: r(buildCanvas.width), height: r(buildCanvas.height), why: buildCanvas.why + '（底图，放大后 2K）' }
  }
  // 模板槽位里该关掉的：被禁用的（Detailer 那种）+ 动漫分支让位的写实条。
  // 其余槽位（例如动漫模板自带的 Flat_anime 风格条）保留 —— 关掉会让画风跑偏。
  const disableLoras = [
    ...(Array.isArray(d.loras?.banned) ? d.loras.banned : []),
    ...animeDropped.dropped.map((x) => x.name),
  ]
  let workflow
  try {
    if (resolved.moss) {
      const mossCfg = d.moss ?? {}
      const file = String(mossCfg.workflowFile ?? 'assets/comfyui/moss_base.json')
      const tpl = JSON.parse(await readFile(path.resolve(PKG_ROOT, file), 'utf8'))
      const fastWanted = mossFast(text, d, input)
      // MOSS 双采：说「双采/二采」或配置打开；双采必然走精档参数（8 步没有第 8 步可接）
      // 成片档（cinematic）也自动走双采：主人 23:1x 定「成片档 188s 可接受」
      let mossTwoPass = mossCfg.twoPass === true || MOSS_TWO_PASS_RE.test(text) || Boolean(cin && cin.on)
      const route = input.mossModel ? null : routeMossModel(text, mossCfg)
      // v2：MOSS 风格触发词（只在显式 #画 描述里识别）。自动只选一条主风格；
      // 作者要求 noAccel 的风格条强制非快档；手动 #lora 已选了主风格时不再自动叠第二条。
      const profileHint = String(input.mossProfile ?? mossCfg.profile ?? '').trim()
      const forceNsfwFast = profileHint === 'moss.nsfw.fast'
      if (forceNsfwFast) mossTwoPass = false
      const styleDefs = [
        { id: 'moss.style.niji', re: /@NJSW33T\b|niji\s*sweet\s*spot|niji\s*风/i, trigger: '@NJSW33T', lora: 'NSS_MOSS_v2.safetensors', strength: 0.7, helpers: [] },
        { id: 'moss.style.painterly', re: /@painterly\s*cine\b|油画湿润厚涂|nai5\s*其三/i, trigger: '@painterly cine', lora: 'Moss-nai5-其三.safetensors', strength: 1.2, helpers: ['nuanced lighting transitions', 'balanced visual hierarchy', 'moist glossy skin highlight'] },
        { id: 'moss.style.neoanime', re: /@neoanime\b|半写实\s*CG/i, trigger: '@neoanime', lora: 'mossE794BBE9A38EE58D8AE58699E5AE.d0eac36415a470f6b58bb2f3966d8575.safetensors', strength: 0.6, helpers: ['detailed eyes with glossy highlights', 'realistic PBR skin texture', 'realistic material rendering'] },
      ]
      const styleByHint = styleDefs.find((x) => x.id === profileHint || x.lora === profileHint)
      const manualStyle = overlay.some((x) => x?.engine === 'moss' && x?.role === 'style')
      const forcedNonStyle = ['moss.official50', 'moss.nsfw.quality', 'moss.nsfw.fast', 'moss.base.4step', 'moss.sft.4step'].includes(profileHint)
      const promptForIntent = String(built?.data?.prompt ?? '')
      const explicitStyle = styleDefs.find((x) => x.re.test(text)) ?? null
      const semanticStyle = semanticMossStyle(text, promptForIntent)
      const semanticDef = semanticStyle.id ? styleDefs.find((x) => x.id === semanticStyle.id) ?? null : null
      const chosenStyle = styleByHint ?? explicitStyle ?? semanticDef ?? null
      const mossStyle = (manualStyle || forcedNonStyle) ? null : (chosenStyle
        ? {
            ...chosenStyle,
            by: styleByHint ? 'profile' : explicitStyle ? 'trigger' : 'semantic',
            matched: (!styleByHint && !explicitStyle) ? semanticStyle.matched : [],
          }
        : null)
      const accelDef = profileHint === 'moss.base.4step'
        ? { id: 'moss.base.4step', subBase: 'base', lora: 'moss_base_4step_chk27000_rank_64_lora_comfyui.safetensors' }
        : profileHint === 'moss.sft.4step'
          ? { id: 'moss.sft.4step', subBase: 'sft', lora: 'moss_sft_4step_chk60000_rank_64_lora_comfyui.safetensors' }
          : null
      const nsfwIntent = mossNsfwIntent(text, promptForIntent)
      const forceNsfwQuality = profileHint === 'moss.nsfw.quality' || forceNsfwFast || nsfwIntent.on
      let mossModel = input.mossModel ?? (accelDef ? accelDef.subBase : (forceNsfwFast || mossStyle) ? 'base' : route?.model ?? mossCfg.model ?? MOSS_DEFAULTS.model)
      // 写实细节条只在「写实底模」上挂：BASE/SFT/MiaoMiao 是动漫底模，挂 RealisticSnapshot 会把二次元压成照片（2026-12-08 23:4x 实测）
      const isRealMoss = modelFile(String(mossModel)).file === modelFile(String(mossCfg.model ?? MOSS_DEFAULTS.model)).file
      // mossCfg.loras 没配置时**不要**退回 loraList（那是 K2 的 7 条写实组，会把动漫底模压成照片）
      // 动漫档预设：路由到 animeModel 时，套官方推荐参数 + 默认挂 rda 动漫 lora（2026-12-09 00:4x）
      const animeModelRef = mossCfg.animeModel ?? MOSS_DEFAULTS.animeModel
      // mossModel 可能是别名（sft/base/…）也可能是文件名，先统一成文件名再比（2026-12-09 01:0x 修）
      const asMossFile = (x) => (Object.values(MOSS_MODELS).includes(String(x)) ? String(x) : modelFile(x).file)
      const animePresetOn = asMossFile(mossModel) === asMossFile(animeModelRef)
      const animePreset = animePresetOn ? mossCfg.animePreset ?? MOSS_DEFAULTS.animePreset : null
      // K2 专用 LoRA 名（MOSS 底模挂上去要么无效要么串味）：2026-12-09 00:5x
      const MOSS_BAD_LORA = /(RealisticSnapshotKrea2|photoreal|天魔|风情|TextFusion|bodyFIT|breast_size_v2|ass_v2|breasts-view-from-behind|zoom_|detail_slider|masterpieces|TIANMO|TIANYU|Anything2Real|Krea2_-|Krea2-Cc|电影胶片|MJ-影视|xzKrea2|Krea2Muse)/i
      const baseMossLoras = Array.isArray(mossCfg.loras) && mossCfg.loras.length ? mossCfg.loras : MOSS_DEFAULTS.loras
      const mossLoras = (Array.isArray(baseMossLoras) && baseMossLoras.length ? [...baseMossLoras, ...autoLoras] : [])
        .filter((l) => !MOSS_BAD_LORA.test(String(l?.name ?? '')))
        .filter((l) => isRealMoss || !/RealisticSnapshot|photoreal/i.test(String(l?.name ?? '')))
        // 风格档自动停用会把它拉回写实的默认写实/NSFW 条（切换画风不能被它们顶掉）。
        .filter((l) => !((mossStyle || manualStyle) && /MOSSRealisticSnapshotV1|moss_pussy_lora_v3\.0/i.test(String(l?.name ?? ''))))
      // 动漫预设：路由到动漫底模时，追加预设里的 lora（rda 动漫条）
      let mossLorasOut = animePreset && Array.isArray(animePreset.loras)
        ? [...mossLoras, ...animePreset.loras.filter((x) => !mossLoras.some((b) => b.name === x.name))].filter(
            (l) => !MOSS_BAD_LORA.test(String(l?.name ?? '')),
          )
        : mossLoras
      if (accelDef || forceNsfwFast) mossLorasOut = []
      // v2 手动优先：overlay 里属于 MOSS 的条才进 MOSS；同名的默认/自动条让位。
      const archMapNow = await loadLoraArch()
      const manualMoss = overlay
        .filter((x) => x && (x.engine === 'moss' || archMapNow.get(x.name) === 'moss'))
        .map((x) => ({ name: String(x.name), strength: Number(x.strength ?? 0.7) }))
      const autoMoss = []
      if (mossStyle) autoMoss.push({ name: mossStyle.lora, strength: mossStyle.strength })
      if (accelDef) autoMoss.push({ name: accelDef.lora, strength: 1.0 })
      if (forceNsfwQuality && !mossStyle && !manualStyle) {
        autoMoss.push({ name: 'moss_pussy_lora_v3.0.safetensors', strength: 1.0 })
      }
      const mossOverrideNames = new Set([...manualMoss, ...autoMoss].map((x) => x.name))
      const mossLorasFinal = [
        ...manualMoss,
        ...autoMoss.filter((x) => !manualMoss.some((m) => m.name === x.name)),
        ...mossLorasOut.filter((x) => !mossOverrideNames.has(x.name)),
      ]
      // 风格条对动漫底模也有效（实测 Mystic 0.7 能把 OneObsession 拉回插画感），不再按底模屏蔽
      // DMD2 加速条只对训练过的底模有效（实测：挂在 OneObsession 上 8 步会退回写实/糊）→ 只对 fastModels 里的底模开快档
      const fastModels = Array.isArray(mossCfg.fastModels) ? mossCfg.fastModels : []
      // 25 步轻量档不挂 DMD2，任何 MOSS 底模都能用；“快档只对 Dirty”是 8 步 DMD2 时代限制。
      const fastOk = true
      // 多人/复杂动作/肢体纠缠在 8 步快档下最容易出多头多腿（2026-12-08 23:3x 主人反馈）→ 自动升精档
      const riskMulti = MULTI_RISK_RE.test(text)
      const fast = forceNsfwFast || ((mossTwoPass ? false : fastWanted) && fastOk && !riskMulti && !mossStyle && !manualStyle && !accelDef)
      // 双采：一采按目标尺寸 ÷ 放大倍率 起步（1536×2048 目标 → 一采 1024×1365，二段 1.5× 正好落回目标）
      const tpScale = Number(mossCfg.twoPassScale ?? 1.5)
      const pass1W = mossTwoPass ? Math.round(buildCanvas.width / tpScale / 8) * 8 : buildCanvas.width
      const pass1H = mossTwoPass ? Math.round(buildCanvas.height / tpScale / 8) * 8 : buildCanvas.height
      // 「一个人就画一个人」（2026-12-09 00:2x 主人问两人以上怎么办）：
      // 没写「双人/多人」但写了「一位/单人/一个人」时，自动补正向「单人构图」+ 负向反多人词。
      const multiSay = /(双人|两人|两个人|三个人|多人|一群|合影|她们|她们俩)/.test(text)
      const singleSay = /(一位|单人|一个人|只有一人|独自|孤身)/.test(text)
      const singleSubjectGuard = shortPrompt && singleSay && !multiSay
      const singleSubjectNegative = singleSubjectGuard
        ? ['two people', 'multiple women', 'twin sisters', 'cloned face', 'duplicate person', 'extra person', 'crowd']
        : []
      const negList = [
        ...(Array.isArray(d.negative) ? d.negative : built.data.negative ? [built.data.negative] : []),
        ...(Array.isArray(mossCfg.negative) ? mossCfg.negative : []),
      ]
      const negText = [...negList, ...singleSubjectNegative].join(', ')
      let mossPrompt = built.data.prompt
      const mossPromptAdd = []
      if (mossStyle && shortPrompt) {
        for (const w of [mossStyle.trigger, ...(mossStyle.helpers ?? [])]) {
          if (w && !mossPrompt.toLowerCase().includes(String(w).toLowerCase())) mossPromptAdd.push(w)
        }
        if (mossPromptAdd.length) mossPrompt = `${mossPrompt}, ${mossPromptAdd.join(', ')}`
      }
      const mossProfileId = accelDef ? accelDef.id : forceNsfwFast ? 'moss.nsfw.fast' : fast ? 'moss.fast' : mossTwoPass ? 'moss.two-pass' : mossStyle
        ? mossStyle.id
        : manualStyle ? 'moss.style.manual'
          : animePreset ? 'moss.anime50'
            : (autoMoss.some((x) => /moss_pussy_lora_v3\.0/.test(x.name)) ? 'moss.nsfw.quality' : 'moss.official50')
      // 「可吃负向的快档」（2026-12-09 00:1x 主人要）：快档 cfg 1 时负向不参与采样，
      // 所以带负向词还要快时，自动换 12 步 + cfg 2.5（无 DMD2/SLG）：比 25 步快约一半、负向真的生效。
      // 只有「显式要负向」才升 12 步快档；默认负向词表常驻，不能因此把「快」变成 12 步（2026-12-09 00:4x 修）
      // 注意：d 已合并 cfg.draw 的默认负向词表，必须看 input.negative 才算「用户自己给的负向」
      const userNegExplicit = (Array.isArray(input.negative) && input.negative.length > 0) || /(负向|排除|不要.{0,6}出现在画面|去掉)/.test(text)
      const negFastOn = fast && userNegExplicit && negText.trim().length > 0
      const m = buildMoss(tpl, {
        prompt: singleSubjectGuard ? `${mossPrompt}, 单人构图，画面里只有一个人，居中主体` : mossPrompt,
        negative: negText,
        width: pass1W,
        height: pass1H,
        seed,
        model: mossModel,
        fast,
        steps: accelDef ? 4 : animePreset ? Number(animePreset.steps ?? 50) : negFastOn
          ? Number(mossCfg.negFastSteps ?? 12)
          : mossTwoPass
          ? Number(mossCfg.twoPassSteps ?? 20)
          : cin.on && !fast
            ? cin.steps
            : (input.mossSteps ?? mossCfg[fast ? 'fastSteps' : 'fineSteps'] ?? (fast ? MOSS_DEFAULTS.fastSteps : MOSS_DEFAULTS.fineSteps)),
        cfg: accelDef ? 1 : animePreset ? Number(animePreset.cfg ?? 3) : negFastOn
          ? Number(mossCfg.negFastCfg ?? 2.5)
          : mossTwoPass
          ? Number(mossCfg.twoPassCfg ?? 2.5)
          : cin.on && !fast
            ? cin.cfg
            : (input.mossCfg ?? mossCfg[fast ? 'fastCfg' : 'fineCfg'] ?? (fast ? MOSS_DEFAULTS.fastCfg : MOSS_DEFAULTS.fineCfg)),
        sampler: accelDef ? 'euler' : animePreset ? (animePreset.sampler ?? 'er_sde') : negFastOn ? (mossCfg.negFastSampler ?? 'er_sde') : mossTwoPass ? (mossCfg.twoPassSampler ?? 'euler') : mossCfg[fast ? 'fastSampler' : 'fineSampler'],
        scheduler: accelDef ? 'normal' : animePreset ? (animePreset.scheduler ?? 'beta') : mossTwoPass
          ? (mossCfg.twoPassScheduler ?? 'linear_quadratic')
          : cin.on && !fast
            ? cin.scheduler
            : mossCfg[fast ? 'fastScheduler' : 'fineScheduler'],
        dmd2: accelDef ? false : (mossCfg.dmd2 === false ? false : mossCfg.dmd2 ?? MOSS_DEFAULTS.dmd2),
        // MOSS 也吃设置里的默认组 + 提示词规则命中的条（flux2 架构）：
        // 只滤掉明确不是 flux2/未知的（SD1.5 那类挂了会崩），DMD2 由链尾单独接。
        loras: mossLorasFinal.filter((l) => {
          const e = catEntries.find((x) => x?.name === l.name) ?? {}
          const arch = String(e.arch ?? '').toLowerCase()
          // MOSS 底模只认 moss/flux2/未登记；krea2 专用条挂上会串味（2026-12-09 00:5x 实测）
          return !arch || arch === 'flux2' || arch === 'moss'
        }),
        style: (accelDef || mossStyle || manualStyle) ? false : (mossCfg.style === false ? false : mossCfg.style ?? MOSS_DEFAULTS.style),
        slg: accelDef ? false : (mossCfg.slg === false ? false : mossCfg.slg ?? MOSS_DEFAULTS.slg),
        // v2 官方 50 步质量档：非 fast、非二采时用 Spectrum 缓存（默认开，可在配置关）。
        spectrum: mossProfileId === 'moss.official50' && mossCfg.spectrum !== false
          ? (mossCfg.spectrumParams && typeof mossCfg.spectrumParams === 'object' ? mossCfg.spectrumParams : true)
          : false,
      })
      if (!m.ok) {
        return { ok: false, stage: 'workflow', code: 'not_configured', error: m.error, data: { prompt: built.data.prompt, canvas } }
      }
      workflow = m.workflow
      let manualSigmas = null
      if (accelDef) {
        const ms = applyMossManualSigmas(workflow, { sigmas: MOSS_4STEP_SIGMAS, sampler: 'euler', cfg: 1, seed })
        if (ms.ok) manualSigmas = { sigmas: ms.sigmas, sampler: ms.sampler, cfg: ms.cfg }
      }
      const mossDetail = {
        engine: 'moss', ...m.detail, profile: mossProfileId,
        promptAdd: mossPromptAdd,
        ...(manualSigmas ? { manualSigmas } : {}),
        ...(mossStyle ? { styleIntent: { id: mossStyle.id, by: mossStyle.by, matched: mossStyle.matched } } : {}),
        ...(nsfwIntent.on ? { nsfwIntent } : {}),
        loras: mossLorasFinal.filter((l) => {
          const e = catEntries.find((x) => x?.name === l.name) ?? {}
          const arch = String(e.arch ?? '').toLowerCase()
          return !arch || arch === 'flux2' || arch === 'moss'
        }).map((l) => ({ name: String(l.name), strength: Number(l.strength ?? 0.7), from: manualMoss.some((m) => m.name === l.name) ? 'manual' : 'default' })),
      }
      if (mossTwoPass) {
        const sp = applyMossSecondPass(workflow, {
          scale: tpScale,
          startAtStep: Number(mossCfg.twoPassStart ?? 8),
          steps: Number(mossCfg.twoPassSteps ?? 20),
          cfg: Number(mossCfg.twoPassCfg ?? 2.5),
          sampler: mossCfg.twoPassSampler ?? 'euler',
          scheduler: mossCfg.twoPassScheduler ?? 'linear_quadratic',
          sharpen: mossCfg.sharpen ?? false,
          seed: randomSeed(),
        })
        if (!sp.ok) {
          return { ok: false, stage: 'workflow', code: 'not_configured', error: `MOSS 双采接不上：${sp.reason}`, data: { prompt: built.data.prompt, canvas } }
        }
        mossDetail.twoPass = { scale: sp.scale, startAtStep: sp.startAt, steps: sp.steps, sharpen: Boolean(sp.sharpenId), firstPass: `${pass1W}x${pass1H}` }
      }
      workflow.__report = { ...(workflow.__report || {}), inject: mossDetail }
    } else {
      const riskPlan = k2RiskStepsOf(text, d)
      workflow = resolved.builder({
        prompt: built.data.prompt,
        negative: built.data.negative || (Array.isArray(d.negative) ? d.negative.join(', ') : d.negative),
        loras: loraList,
        disableLoras,
        canvas: buildCanvas,
        arch: input.arch ?? d.arch ?? 'krea2',
        seed,
        cfg,
        ...(String(branch || '') === 'fast'
          ? { steps: Math.max(Number(d.steps) || k2DefaultSteps(), riskPlan.steps || 0) }
          : {}),
        twoStage: twoStageAsk
          ? {
              denoise: Number(d.twoStageDenoise) || 0.15,
              steps: riskPlan.twoStageSteps,
              ...(typeof input.twoStage === 'object' && input.twoStage ? input.twoStage : {}),
            }
          : false,
      })
    }
  } catch (err) {
    return { ok: false, stage: 'workflow', code: 'error', error: `工作流构造失败：${err?.message ?? err}` }
  }

  // 图生图强度（2026-12-11 18:4x 主人问「图生图能不能做到完美参考」）：
  // 模板里写死 0.45。想让脸/构图更贴原图就降强度（0.2~0.35），想改更多就升（0.55~0.7）。
  // 只对图生图生效；参考图分支（reference）走编码器参考，不采样重绘，没有强度这回事。
  if (String(branch || '') === 'img2img' && workflow) {
    const wantDenoise = img2imgDenoiseOf(text, d)
    if (wantDenoise != null) {
      const patched = applyImg2imgDenoise(workflow, wantDenoise)
      if (patched > 0) {
        workflow.__report = { ...(workflow.__report || {}), img2img: { denoise: wantDenoise, why: '主人指定强度' } }
      }
    }
  }
  if (!workflow || typeof workflow !== 'object') {
    return { ok: false, stage: 'workflow', code: 'error', error: '工作流构造器没返回对象' }
  }

  // 注入报告挂在 __report 上，取出来给审计用，别一起提交给 ComfyUI
  const inject = workflow.__report ?? null
  if (inject) delete workflow.__report
  // MOSS 的文件系统报告是 { inject: mossDetail }，K2/Qwen 是顶层字段；两种都兼容。
  const inj = inject && typeof inject.inject === 'object' ? inject.inject : inject
  // Spectrum 运行失败的安全网：保留一张完全相同 50 步/画布、但不带 Spectrum 的图。
  // 只在错误明确指向 Spectrum 节点时最多重试一次；不重试 OOM/超时/空白图，也不降步。
  let spectrumFallbackWorkflow = null
  let spectrumFallbackError = null
  if (engine === 'moss' && inj?.spectrum?.enabled) {
    try {
      const clone = structuredClone(workflow)
      const stripped = stripMossSpectrum(clone)
      if (stripped.ok) spectrumFallbackWorkflow = clone
    } catch (err) { spectrumFallbackError = String(err?.message ?? err) }
  }
  // OOM 恢复候选：同画布/同步数、仅把 VAEDecode 换成 VAEDecodeTiled（不降档）。
  let tiledFallbackWorkflow = null
  try {
    const clone = structuredClone(workflow)
    if (applyTiledVae(clone).ok) tiledFallbackWorkflow = clone
  } catch { /* 没有 VAEDecode 或克隆失败就跳过 Tiled 尝试 */ }

  // v2 DrawPlan：只记录确定性事实（引擎/分支/画布/最终模式/LoRA 账本/注入摘要），
  // 不参与随机数、不调用 LLM；画布已经由 drawPlan.canvasPlan 产出。
  const effectiveBranch = resolved.branch ?? branch
  const drawPlan = buildDrawPlan({
    text,
    draw: d,
    input,
    branch: effectiveBranch,
    canvas,
    loras: engine === 'moss' ? (Array.isArray(inj?.loras) ? inj.loras : loraList) : loraList,
    loraDrop: engine === 'moss' ? [] : (merged?.data?.drop ?? []),
    moss: engine === 'moss'
      ? {
          model: inj?.model ?? null,
          profile: inj?.profile ?? null,
          fast: inj?.fast === true,
          steps: inj?.steps ?? null,
          cfg: inj?.cfg ?? null,
          sampler: inj?.sampler ?? null,
          scheduler: inj?.scheduler ?? null,
          twoPass: Boolean(inj?.twoPass),
          spectrum: inj?.spectrum ?? null,
        }
      : null,
  })
  void audit('draw.plan', {
    planId: drawPlan.planId,
    v: drawPlan.v,
    workflowVersion: drawPlan.workflowVersion,
    engine: drawPlan.engine,
    branch: drawPlan.branch,
    canvas: `${drawPlan.canvas.width}x${drawPlan.canvas.height}`,
    mode: drawPlan.resolution.mode,
    loraCount: drawPlan.loras.count,
    spectrum: drawPlan.moss?.spectrum?.enabled ?? null,
    eventClass: 'decision',
  })

  // 5 客户端
  const client = input.client ?? createClient({ baseUrl: d.serviceUrl ?? '' })
  // 不管是注入的还是自建的，没有地址就是不能用。
  // 早先写成 `!client.baseUrl && !input.client`，注入一个空地址的假 client 时会漏检，
  // 一路跑到 ComfyUI 层才报「结构不对」—— 报错指向了错误的地方。
  if (!client || !client.baseUrl) {
    return {
      ok: false,
      stage: 'client',
      code: 'not_configured',
      error: '没配 ComfyUI 地址（draw.serviceUrl）',
    }
  }

  // 6 排队（含忙闲 + ComfyUI 真实队列）
  //
  // 默认走**进程内共享**的队列（getQueue）：以前这里每次调用 createQueue()，
  // 队列活不过一次调用 —— 并发上限恒等于 1、pending 恒为 0、「前面还有几个」
  // 恒报 0、`#取消` 什么都扫不到。三个配置项其实只作用在一张图上。
  const queue = input.queue ?? getQueue({ cfg, busyProbe: input.busyProbe })
  let result
  try {
    result = await queue.submit({
      userKey: input.userKey,
      groupKey: input.groupKey,
      scene,
      busyProbe: input.busyProbe,
      // 轮到了的通知（「轮到你了」）由上层给，队列只负责在对的时候喊一声
      onTurn: input.onTurn,
      // 排队那一刻的通知（「排上了，前面还有 N 张」）—— 2026-12-08 主人问「数量会随队列更新吗」
      onDefer: input.onDefer,
      // 把 client 交给排队层，让它先问一句 /queue 再决定收不收
      client,
      run: async () => {
        const timeoutMs = inj?.twoPass ? 900_000 : Number(d.timeoutMs) || undefined
        const first = await client.run({ workflow, timeoutMs })
        if (!first?.ok && spectrumFallbackWorkflow && /spectrum/i.test(String(first?.error ?? ''))) {
          const retry = await client.run({ workflow: spectrumFallbackWorkflow, timeoutMs })
          if (retry?.ok) {
            const fallback = { reason: 'runtime_error', error: String(first.error ?? '').slice(0, 300), attempt: 2 }
            if (inj?.spectrum) inj.spectrum = { ...inj.spectrum, requested: true, enabled: false, fallback }
            if (drawPlan?.moss?.spectrum) drawPlan.moss.spectrum = inj.spectrum
            return retry
          }
          return { ...retry, ok: false, error: `Spectrum 回退也无成功：${retry?.error ?? '未知原因'}（首错：${String(first.error ?? '').slice(0, 200)}）` }
        }
        // OOM 最小恢复：释放 ComfyUI 缓存模型后，同画布/同步数重试一次；不降尺寸、不降步、不静默。
        if (!first?.ok && /(out of memory|cuda.*memory|allocation.*fail|显存不足)/i.test(String(first?.error ?? ''))) {
          try {
            if (typeof fetch === 'function' && client.baseUrl) {
              await fetch(`${String(client.baseUrl).replace(/\/+$/, '')}/free`, {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ unload_models: true, free_memory: true }),
                signal: AbortSignal.timeout(15000),
              }).catch(() => {})
            }
          } catch { /* 释放失败也继续做同档重试 */ }
          let retry = null
          let usedTiledVae = false
          if (tiledFallbackWorkflow) {
            retry = await client.run({ workflow: tiledFallbackWorkflow, timeoutMs })
            if (retry?.ok) usedTiledVae = true
          }
          if (!retry?.ok) {
            const same = await client.run({ workflow, timeoutMs })
            retry = same?.ok || !retry ? same : retry
          }
          if (retry?.ok) {
            const recovery = { reason: 'cuda_oom', freed: true, tiledVae: usedTiledVae, attempt: 2, stepsKept: inj?.steps ?? null, note: usedTiledVae ? '已 /free 后 Tiled VAE 同画布/同步数解码成功；未降尺寸/步数' : '已 /free 后同画布/同步数重试成功；未自动降尺寸/步数' }
            if (inj && typeof inj === 'object') inj.oomRecovery = recovery
            if (drawPlan) drawPlan.oomRecovery = recovery
            return retry
          }
          return { ...retry, ok: false, error: `显存不足；已 /free 后同档重试仍失败：${retry?.error ?? '未知原因'}` }
        }
        return first
      },
    })
  } catch (err) {
    return { ok: false, stage: 'run', code: 'error', error: `出图失败：${err?.message ?? err}` }
  }

  // 排队层拒绝（忙/超频/队满）
  // 注意：不能靠「有没有 data.files」来判断是谁拒的 —— ComfyUI 失败时也没有 files，
  // 会被误判成排队问题，stage 全错。排队层拒绝只有它自己的 code，且一定没有 promptId。
  const QUEUE_CODES = ['busy', 'busy-deferred', 'per-user', 'per-group', 'queue-full', 'cancelled']
  if (result && result.ok === false && QUEUE_CODES.includes(result.code)) {
    return { ok: false, stage: 'queue', code: result.code, error: result.error, data: result.data }
  }

  // ComfyUI 层失败
  if (!result || result.ok === false) {
    return {
      ok: false,
      stage: 'comfy',
      code: result?.code ?? 'error',
      error: result?.error ?? '出图失败',
      data: { promptId: result?.promptId },
    }
  }

  // 成功了但没有 data —— 说明返回值形状不对（自定义 client 写错、或版本不匹配）。
  // 这种情况必须明确报出来，不能直接往下读 result.data.promptId 而崩掉。
  if (!result.data || typeof result.data !== 'object') {
    return {
      ok: false,
      stage: 'comfy',
      code: 'error',
      error: '出图返回的结构不对：成功但没有 data',
    }
  }

  // 7 取文件
  let bytes = null
  let fileError = null
  try {
    const f = await client.fetchFile(result.data.primary)
    if (f.ok) bytes = f.data.bytes
    else fileError = String(f.error ?? '取文件失败')
  } catch (err) {
    // 拿不到文件不算整体失败：任务本身是成功的，文件可以重取。
    // 但要留一条痕迹 —— 旧库这里直接 catch 掉，于是「图画好了但没发出去」
    // 看起来跟「画好了」一模一样。
    fileError = String(err?.message ?? err)
  }

  // 7.2 成片档二段：MOSS 一采（30 步 cfg3.5）出来后，用 K2 从第 5 步接着采。
  //     只修细节、不改构图（实测 18s；发丝/织物/镜框明显变清楚，见 .tmp/probe-out/mj/）。
  //     二段失败不拦整体 —— 一采的图已经能交付，只把原因记进 inject 供排查。
  let refineInfo = null
  if (cin.on && cin.refine && engine === 'moss' && bytes) {
    try {
      const tmpdir = await mkdtemp(path.join(os.tmpdir(), 'dsh-refine-'))
      const inFile = path.join(tmpdir, 'in.png')
      await writeFile(inFile, bytes)
      const imageName = await uploadImageToComfy(effCfg, inFile)
      if (!imageName) throw new Error('二段：上传一采图失败')
      const r = await client.run({ workflow: k2RefineGraph(d, { imageName, prompt: built.data.prompt, seed }) })
      if (!r.ok) throw new Error(r.error?.message ?? '二段：执行失败')
      const f = await client.fetchFile(r.data.primary, r.data.promptId)
      if (f.ok && f.data?.bytes?.length) {
        bytes = f.data.bytes
        refineInfo = {
          on: true,
          from: 'moss',
          to: 'krea2',
          startAtStep: Number(d.refine?.startAtStep) || 5,
          ms: r.data.ms,
        }
      } else {
        refineInfo = { on: false, error: '二段：取图失败，保留一采图' }
      }
      await rm(tmpdir, { recursive: true, force: true }).catch(() => {})
    } catch (err) {
      refineInfo = { on: false, error: String(err?.message ?? err) }
    }
  }

  // 7.45 废图判据：接口 200 也可能是纯黑/纯白（实测占失败的一半），这种情况算失败、不能发。
  let quality = null
  if (bytes) {
    quality = checkImage(bytes).data
    if (quality.blank) {
      void audit('draw.blank', {
        reason: quality.reason,
        width: quality.width,
        height: quality.height,
        branch: (resolved.branch ?? branch) || null,
        eventClass: 'failure',
      })
      return {
        ok: false,
        stage: 'comfy',
        code: 'blank',
        error: `出图是（x），当作失败`,
        data: { promptId: result.data.promptId, branch: (resolved.branch ?? branch) || null, canvas, quality },
      }
    }
  }

  // 7.5 落盘：通道发图只认本地文件（qq-link 的 sendFile 要路径），
  // 所以「图出来了但没落盘」等于「没发出去」—— 必须算失败，不能拿 bytes 糊过去。
  let saved = null
  let saveError = null
  let faceLock = null
  let faceLockError = null
  if (bytes) {
    try {
      const r = await saveDrawing({
        bytes,
        scene,
        sender: input.userKey,
        groupId: input.groupKey,
        cfg: effCfg,
      })
      if (r.ok) saved = r
      else saveError = r.error
    } catch (err) {
      saveError = String(err?.message ?? err)
    }
    if (saveError) {
      void audit('draw.saveFile', { error: saveError, eventClass: 'failure' })
      return {
        ok: false,
        stage: 'save',
        code: 'save',
        error: `图生成了，但存不下来：${saveError}`,
        data: { promptId: result.data.promptId, branch: (resolved.branch ?? branch) || null, primary: result.data.primary, canvas },
      }
    }
    if (saved?.registered) {
      // 第一次遇到 outDir 时要留痕：白名单被谁、什么时候扩的，能查。
      void audit('draw.registerRoot', { root: saved.root, eventClass: 'decision' })
    }
    // 「今日改图」只数真编辑（Qwen 指令编辑分支），和出图分开算（2026-12-11 面板要显示）
    if (saved?.path && (resolved.branch ?? branch) === 'edit') {
      void audit('draw.edit', { faceLock: Boolean(saved?.faceLockOk), eventClass: 'state-change' })
    }

    // 脸锁：Qwen 编辑能保住背景/姿势/霓虹招牌，脸却会「年轻化」。
    // 实测编辑前后脸框位置一致（1024 宽图上都是 x≈471 y≈83），所以把原图的脸羽化贴回去。
    if (saved?.path && (resolved.branch ?? branch) === 'edit' && input.mediaFile && effCfg?.draw?.faceLock?.enabled !== false) {
      try {
        const fl = await restoreFace({ original: input.mediaFile, edited: saved.path, out: saved.path, cfg: effCfg })
        if (fl?.ok && fl.face) faceLock = { box: fl.box, size: fl.size }
        else if (fl?.error) faceLockError = String(fl.error)
      } catch (err) {
        faceLockError = String(err?.message ?? err)
      }
    }
  }

  // 8 质量提示：只提示，不拦。
  // 尺寸优先用工作流的，其次用请求的画布 —— 两者都可能缺，缺了就不下结论。
  const hint = qualityHint(
    bytes?.length ?? 0,
    Number(result.data.width) || canvas.width,
    Number(result.data.height) || canvas.height,
  )

  return {
    ok: true,
    data: {
      prompt: built.data.prompt,
      negative: built.data.negative,
      canvas,
      loras: loraList,
      locked: char.data.lock,
      seed,
      scene,
      branch: (resolved.branch ?? branch) || null,
      promptId: result.data.promptId,
      files: result.data.files,
      primary: result.data.primary,
      bytes,
      // 脸锁：编辑分支把原图的脸贴回来（没触发就是 null）
      faceLock,
      faceLockError,
      // 存到哪了（通道发图用它；存不下就是上面那个 save 失败）
      saved: saved
        ? { path: saved.path, dir: saved.dir, root: saved.root, registered: saved.registered }
        : null,
      // 取不到文件时把原因带出去（能发就能查）
      fileError,
      ms: result.data.ms,
      // 裁过提示词要带出去
      warn: built.data.warn,
      // 出图偏糊的提示。空串 = 没问题或算不出来
      qualityHint: hint,
      // 废图判据的结论（png 才有 width/height/mean/spread；jpeg/其它 checked:false）
      quality,
      // 工作流注入了什么、跳过了什么，一起带出去给审计看。
      // 「画出来不像她」这种问题全靠这个查。
      inject,
      // 二采（Steppe 2× + 小重绘）开了没有、参数是什么
      twoStage: inject?.twoStage ?? null,
      // 成片档（#出片/电影感）：补了几段、精档参数；以及 K2 二段跑没跑、为什么没跑
      cinematic: cin.on ? { extra: cin.extra.length, steps: cin.steps, cfg: cin.cfg } : null,
      refine: refineInfo,
      // v2 可审计计划（纯本地确定性）
      plan: drawPlan,
    },
  }
}

/**
 * 落盘根目录：`draw.outDir` 展开（支持 `~`），没配就按 spec 落到 ~/Pictures/大肥鱼。
 *
 * 单独抽出来是为了自检能只测路径不落盘 —— 以前默认落在包内，主人找不到图。
 * @param {{outDir?: string}} d
 */
export function resolveOutDir(d = {}) {
  const raw = String(d?.outDir ?? '').trim()
  if (!raw) return path.resolve(path.join(os.homedir(), 'Pictures', '大肥鱼'))
  if (raw === '~') return path.resolve(os.homedir())
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.resolve(path.join(os.homedir(), raw.slice(2)))
  return path.resolve(raw)
}

/**
 * 把图存到 outDir，返回可发给通道的本地路径。
 *
 * 目录：`<outDir>/群-<群号后6位>/`、`<outDir>/私聊-<发送者后6位>/`、`<outDir>/web/`
 *       （分类按 docs/s7-5-spec.md:64；web 面板不混进私聊）
 * 文件名：`draw-<毫秒时间戳>-<序号>.png`
 * 白名单：outDir 不在 privacy.fileRoots 里且 autoRegister 关着 → 拒绝；
 *        默认自动登记（留一条审计 draw.registerRoot，白名单谁来动的能查）。
 *
 * @returns {Promise<{ok:boolean, path?:string, dir?:string, root?:string,
 *   registered?:boolean, code?:string, error?:string}>}
 */
export async function saveDrawing({ bytes, scene = 'group', sender = '', groupId = '', cfg = {} }) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) {
    return { ok: false, code: 'save', error: '没有图片字节' }
  }
  const d = cfg?.draw ?? cfg ?? {}
  const base = resolveOutDir(d)

  const check = checkRoot(base, cfg)
  if (!check.ok) return { ok: false, code: check.code ?? 'privacy', error: check.error }
  const registered = !isAllowed(base, cfg) ? registerRoot(cfg, base) : false

  // groupKey/userKey 可能是 'group:123456'，取冒号后的数字再取后 6 位
  // 分类目录按 spec（s7-5-spec.md:64）：群聊 群-<后6位>、私聊 私聊-<后6位>、web 面板 web。
  // 以前 web 落到「私聊-0」，等于没有分类。
  const id = scene === 'group' ? String(groupId ?? '') : String(sender ?? '')
  const digits = id.replace(/^[^:]*:/, '').replace(/\D/g, '').slice(-6)
  const name = scene === 'group' ? `群-${digits || '0'}` : scene === 'dm' ? `私聊-${digits || '0'}` : 'web'
  const dir = path.join(base, name)
  try {
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, `draw-${Date.now()}-1.png`)
    await writeFile(file, bytes)
    return { ok: true, path: file, dir, root: base, registered }
  } catch (err) {
    return { ok: false, code: 'save', error: `写不进 ${dir}：${err?.message ?? err}` }
  }
}

/**
 * 公开入口：跑一次，失败时补上诊断。
 *
 * 为什么包一层：
 *   drawOnce 里有十来处失败返回，每处都要带 diag 的话必然漏一处，
 *   而漏掉的那处通常就是没人测的分支。集中在一处补，漏不掉。
 *
 * 不带 diag 的情况只有一种：入参就是空的（「没说要画什么」），
 * 那不是故障，不需要诊断。
 */
/**
 * 参考图/图生图出口的内置映射：带图的请求不该先让人去设置里映射一遍。
 * @param {object|null} cfg
 * @returns {object}
 */
function withReferenceBranches(cfg) {
  return {
    ...(cfg ?? {}),
    draw: {
      ...(cfg?.draw ?? {}),
      workflowBranches: {
        ...(cfg?.draw?.workflowBranches ?? {}),
        reference: 'assets/comfyui/krea2_master_reference.json',
        img2img: 'assets/comfyui/krea2_master_img2img.json',
        pose: 'assets/comfyui/krea2_pose.json',
      },
    },
  }
}

/**
 * 把聊天里带进来的图片定位成本地文件。
 *
 * 三种来路：
 *   1. 生图链路自己落的盘：{type:'image', path} —— 直接用；
 *   2. 通道给的 http(s) 地址（QQ 图片 URL）：下载到临时目录；
 *   3. 通道给的本地文件路径：确认存在即可用。
 * 全都拿不到时返回 null，由调用方记一条 draw.media.unresolved（宁可明说，别静默当没图）。
 */
export async function resolveMediaImage(media = []) {
  const imgs = (Array.isArray(media) ? media : []).filter((m) => m && m.type === 'image')
  for (const m of imgs) {
    const direct = m.path ?? (m.file && !/^[0-9a-f]{8,}\.(jpe?g|png|gif|webp)$/i.test(String(m.file)) ? m.file : null)
    if (direct) {
      try {
        const st = await stat(String(direct))
        if (st.isFile()) return String(direct)
      } catch {
        /* 不是本地文件，继续试 ref */
      }
    }
    const ref = String(m.ref ?? m.url ?? '')
    if (/^https?:\/\//i.test(ref)) {
      try {
        const res = await fetch(ref, { signal: AbortSignal.timeout(15_000) })
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer())
          if (buf.length > 0) {
            const dir = path.join(os.tmpdir(), 'dsh-identity-draw', `fetch-${Date.now()}`)
            await mkdir(dir, { recursive: true })
            const ext = /\.(png|jpe?g|webp|gif)$/i.exec(new URL(ref).pathname)?.[1] ?? 'png'
            const dst = path.join(dir, `ref.${ext}`)
            await writeFile(dst, buf)
            return dst
          }
        }
      } catch {
        /* 下载失败：交给调用方报 unresolved */
      }
    } else if (ref) {
      try {
        const st = await stat(ref)
        if (st.isFile()) return ref
      } catch {
        /* 不是路径 */
      }
    }
  }
  return null
}

/**
 * 把一张本地图上传到 ComfyUI 的 input 目录，返回 LoadImage 能直接用的名字。
 * 图生图模板里写死了 `1image.png`，不换名就会拿别人的图 —— 这是「图生图不保脸」的真因。
 */
export async function uploadImageToComfy(d, file) {
  const base = String(d?.serviceUrl ?? 'http://127.0.0.1:8188').replace(/\/+$/, '')
  try {
    const buf = await readFile(file)
    const form = new FormData()
    form.append('image', new Blob([new Uint8Array(buf)]), path.basename(file))
    form.append('overwrite', 'true')
    const res = await fetch(`${base}/upload/image`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) return null
    const data = await res.json()
    const name = data?.name
    if (!name) return null
    return data.subfolder ? `${data.subfolder}/${name}` : name
  } catch {
    return null
  }
}

/**
 * 用户指令里带质量/细节诉求时，自动补对应的正向约束（Krea2 CFG=1，负向不参与采样）。
 * 用户说「高清 / 细节 / 质感 / 哑光」→ 分别补一条，不覆盖设置里的 draw.guardWords。
 */
const DETAIL_BOOST = [
  { re: /(高清|超清|清晰|锐利|4k|8k)/i, words: ['画面清晰、对焦锐利'] },
  { re: /(细节|画细|精致|细腻|纹理)/, words: ['细节丰富、纹理清晰'] },
  { re: /(质感|材质)/, words: ['材质质感真实'] },
  { re: /(哑光|无高光|平涂|赛璐璐)/, words: ['无高光、哑光材质'] },
]

export function detailBoostWords(text) {
  const s = String(text ?? '')
  const out = []
  for (const { re, words } of DETAIL_BOOST) {
    if (re.test(s)) out.push(...words)
  }
  return out
}

/**
 * 用户自己说的话和默认约束冲突时，以用户为准（2026-12-08 主人问「会不会和用户一句话冲突」）。
 *  - 要"油光/水光/汗湿/高光/光泽" → 不塞"哑光皮肤"
 *  - 要"虚化/柔焦/朦胧/景深/柔光" → 不塞"画面干净锐利"
 *  - 一句话想关掉这一张的全部约束：「不加约束 / 不要约束」
 */
const GUARD_CONFLICTS = [
  { re: /(油光|水光|汗|湿润|湿身|高光|光泽|润泽|亮泽|水润)/, drop: ['皮肤质感细腻、哑光皮肤'] },
  { re: /(虚化|柔焦|朦胧|模糊|散景|景深|柔光|梦幻)/, drop: ['画面干净锐利'] },
]

export function filterGuardWords(words, text) {
  const s = String(text ?? '')
  if (/(不要约束|关掉约束|不加约束|别加约束)/.test(s)) return []
  const drop = new Set()
  for (const { re, drop: d } of GUARD_CONFLICTS) {
    if (re.test(s)) for (const w of d) drop.add(w)
  }
  return (Array.isArray(words) ? words : []).filter((w) => !drop.has(String(w)))
}

/**
 * 去掉提示词里的"尺寸副词"：1K/2K、2560x1440、16:9。
 * 这些词 pickCanvas 已经吃掉了，留在正向里只会让 CLIP 分心（2026-12-08 实测：
 * 用户说「1K 手部特写」，提示词里真的带着 "1K" 进了模型）。
 */
export function stripSizeTokens(text) {
  return String(text ?? '')
    .replace(/(^|[\s，,。；;、（(])\d{3,5}\s*[x×]\s*\d{3,5}(?=[\s，,。；;、）)]|$)/g, '$1')
    .replace(/\b\d{1,2}\s*:\s*\d{1,2}\b/g, '')
    .replace(/\b(1|2|4|8)\s*[Kk]\b/g, '')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/[，,]\s*(?=[，,。])/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/([，,。；;])\s+/g, '$1')
    .replace(/\s+([，,。；;])/g, '$1')
    .replace(/^[\s，,]+|[\s，,]+$/g, '')
    .trim()
}

/**
 * 读图片宽高（PNG/JPEG 文件头，够用了；读不到返回 null）。
 * 2026-12-11 21:45：编辑分支要跟原图比例，不然默认竖画布会把横图裁掉两边。
 */
export function readImageDims(file) {
  try {
    const b = readFileSync(file)
    if (b.length > 24 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') {
      return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
    }
    if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
      let i = 2
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue }
        const marker = b[i + 1]
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) }
        }
        i += 2 + b.readUInt16BE(i + 2)
      }
    }
  } catch {}
  return null
}

export async function draw(input = {}) {
  // 历史里要留「用户原话」和「最终提示词」两份：后者在组装后可能被角色卡/LoRA 扩充。
  const historyRequest = String(input.text ?? '').trim()
  // 带图：聊天里发来图 → 落到独立目录，供 reference/img2img 的 LoadImages 用
  // 2026-12-08 06:30：QQ 通道给的是 {type:'image', ref:'https://…'}（只有地址、没有 path），
  // 老判据只认 path/file → 带图说「#画 改成写实画风」被当纯文字画成风景。
  // 现在先下载/定位到本地文件，再走参考图。
  if (!input.referenceDir && (Array.isArray(input.media) || input.mediaFile)) {
    // 2026-12-11 21:34：老判据只认 media 数组，调用方直接传 mediaFile 时会绕过整个带图路由
    // （说「把外套换成白裙子」却按纯文字画成风景）。媒体文件已经在本地就直接用。
    const img = input.mediaFile && existsSync(String(input.mediaFile))
      ? String(input.mediaFile)
      : await resolveMediaImage(input.media)
    if (img) {
      const dir = path.join(os.tmpdir(), 'dsh-identity-draw', `media-${Date.now()}`)
      await mkdir(dir, { recursive: true })
      const name = `ref${path.extname(img) || '.png'}`
      await copyFile(img, path.join(dir, name))
      // 带图默认走参考图；说「改成…画风 / 图生图 / 转风格」这类要求保留构图的重画走 img2img。
      // 2026-12-11 20:22 主人：「图生图指令和触发词/关键词再优化下」。
    // 旧写法把「画风/风格/改成/换成」也算图生图 —— 她写「动漫风格，一个女孩」时
    // 只要聊天里带过图就会被拖去重绘。现在只认**明确指向这张图**的说法。
    const wantsImg2Img = /图生图|img2img|重绘(?:这张|一下这)|(?:把|拿|用|按|照着|基于|以)这(?:张|幅|个)?(?:图|照片)(?:来)?(?:改|画|重绘|换|换成|改成|转|转成|重画|修)|这张(?:图|照片)?(?:改|重绘|换)(?:成|成个|风格)|(?:改|换|转)(?:成|为)?[^，。！？\s]{0,8}(?:画风|风格)|保留构图.{0,6}(?:重画|再画|画一遍)|保持构图.{0,6}(?:重画|再画|画一遍)/i.test(String(input.text ?? ''))
      // 深度控制也是「吃一张图」的出口：说深度/景深/构图控制就交给 depth（模板内部再接 DepthAnythingV2）
      const wantsDepth = /(深度图|深度控制|深度信息|深度辅助|depth\s*map|姿态参考|姿势参考|构图控制)/i.test(String(input.text ?? ''))
      // 姿势控制（2026-12-10）：发一张参考图说「摆这个姿势/照这个动作画」→ pose（模板内部 DWPreprocessor 抠骨架）
      const wantsPose = /(姿势|动作|照着这个姿势|照着这个动作|摆成|摆个|摆这个)/i.test(String(input.text ?? ''))
      // 编辑（像素级改图，2026-12-11）：说「把…换成/去掉/加上…」「编辑这张图」→ Qwen-Image 2.1 原生编辑，
      // 保原图、只改指定处 —— 这是主人要的「完美参考原图再画一遍」，跟重绘型 img2img 是两回事。
      const wantsEdit = /(编辑|修图|改图|p\s*图|ps\s*图|局部改|只改|(把|给).{0,14}(换成|改成|改为|变成|换成个|去掉|删掉|加上|加个|调成)|(去掉|删掉|加上|加个|换掉).{0,14}(背景|衣服|外套|头发|脸|帽子|眼镜|shirt|dress|background|hair|face))/i.test(String(input.text ?? ''))
      const want = input.branch ?? (wantsPose ? 'pose' : wantsDepth ? 'depth' : wantsEdit ? 'edit' : wantsImg2Img ? 'img2img' : 'reference')
      input = { ...input, cfg: withReferenceBranches(input.cfg), referenceDir: dir, mediaFile: path.join(dir, name), branch: want }
      void audit('draw.media.use', { kind: want, src: img, eventClass: 'decision' })
    } else if (input.media.some((m) => m && m.type === 'image')) {
      // 有图但拿不到像素：说出来，别装作没收到
      void audit('draw.media.unresolved', {
        media: input.media.filter((m) => m && m.type === 'image').map((m) => m.ref ?? m.file ?? ''),
        eventClass: 'decision',
      })
    }
  }

  // 深度控制必须带图：没图就说清楚（不然模板里的 LoadImages 会空跑，报一句看不懂的错）
  if (String(input.branch ?? '') === 'depth' && !input.referenceDir) {
    return {
      ok: false,
      stage: 'input',
      code: 'need_media_depth',
      error: '深度控制要一张图：把参考图一起发来，再用 #深度 <描述>。',
      data: { say: '深度控制要一张图：把参考图一起发来，再用 #深度 <描述>。' },
    }
  }

  // 编辑（Qwen-Image 2.1 原生编辑）必须带图：没有原图就谈不上「只改这一处」
  if (String(input.branch ?? '') === 'edit' && !input.mediaFile) {
    return {
      ok: false,
      stage: 'input',
      code: 'need_media_edit',
      error: '改图要带原图：把要改的那张发来，再用 #改图 <要改什么>，我按说明改、其他尽量保持原样。',
      data: { say: '改图要带原图：把要改的那张发来，再用 #改图 <要改什么>，我按说明改、其他尽量保持原样。' },
    }
  }

  // 姿势控制也必须带图（骨架要从图里抠，没有图就没骨架）
  if (String(input.branch ?? '') === 'pose' && !input.referenceDir) {
    return {
      ok: false,
      stage: 'input',
      code: 'need_media_pose',
      error: '姿势控制要一张参考图：把想摆的姿势发来，再用 #姿势 <描述>，我从图里抠骨架。',
      data: { say: '姿势控制要一张参考图：把想摆的姿势发来，再用 #姿势 <描述>，我从图里抠骨架。' },
    }
  }

  // 纯文字说「摆成这个姿势/照这个动作」但没带图 → 明说少了图，别当普通文字画出去
  if (!input.referenceDir && !input.branch && /(摆成|摆个|摆这个姿势|照着这个姿势|照着这个动作|按这个姿势)/i.test(String(input.text ?? ''))) {
    return {
      ok: false,
      stage: 'input',
      code: 'need_media_pose',
      data: { say: '这个姿势得配一张图：把参考图发来，我从图里抠骨架，再画成你要的样子。' },
    }
  }

  // 锁脸：先看角色库（名字 / 指代「这个角色」），再看她的脸（画你 / 大肥鱼）。
  // 带图、或这次明确点了分支（动漫/精修/双人）时让位 —— 用户给了更明确的东西就不猜。
  if (!input.referenceDir && !input.branch) {
    const text = String(input.text ?? '')
    const chars = Array.isArray(input.cfg?.draw?.characters) ? input.cfg.draw.characters : []
    const whoRaw = String(input.who ?? input.userKey ?? '')
    const owners = Array.isArray(input.cfg?.roles?.owners) ? input.cfg.roles.owners.map(String) : []
    const isOwner = owners.length > 0 && owners.includes(whoRaw)
    const whoKey = characterKeyOf(input.cfg, whoRaw, input.scope)
    let role = pickCharacter(text, chars, whoKey)
    // 群友说「画我」→ 用他自己最近锁的那张脸；没有就明确要他去锁，别按描述瞎画
    if (!role && !isOwner && wantsOwnFace(text)) {
      // 一位群友可以锁多个角色（#定妆 名字 可以锁很多条）。
      // 「画我」如果只锁了一个 → 就用它；锁了多个又没点名 → 让他选，别默默挑"最近那个"（会画错人）。
      const mine = myCharacters(chars, whoKey)
      if (mine.length > 1) {
        return {
          ok: false,
          stage: 'input',
          code: 'need_character_choice',
          data: {
            say: `你锁了 ${mine.length} 个角色：${mine.map((c) => String(c.name)).join(' / ')}。说「画我的角色，${String(mine[0].name)}」或者「画 ${String(mine[0].name)}」就行。`,
          },
        }
      }
      role = mine[0] ?? null
    }
    if (!role && !isOwner && wantsOwnFace(text)) {
      return {
        ok: false,
        stage: 'input',
        code: 'need_character',
        data: {
          say: '你还没锁过角色：先发张图 + 「#定妆 角色名」，之后说「画我的角色」或直接说角色名。',
        },
      }
    }
    const face = !role && wantsHerFace(text) ? String(input.cfg?.draw?.character ?? '') : ''
    const anchor = role?.path || face
    if (anchor) {
      try {
        const st = await stat(anchor)
        if (st.isFile()) {
          const dir = path.join(os.tmpdir(), 'dsh-identity-draw', `face-${Date.now()}`)
          await mkdir(dir, { recursive: true })
          const ext = path.extname(anchor) || '.png'
          await copyFile(anchor, path.join(dir, `ref${ext}`))
          input = { ...input, cfg: withReferenceBranches(input.cfg), referenceDir: dir, branch: 'reference' }
          void audit('draw.character.use', {
            name: role?.name ?? '大肥鱼',
            eventClass: 'decision',
          })
        }
      } catch {
        // 图被删了就当作没锁过：不该为了一个可选资产把整次出图打断
        void audit('draw.character.missing', { path: anchor, eventClass: 'decision' })
      }
    }
    // 角色卡：点名了角色（名字/编号）就拼他的人设；没点名但文里写了卡名也行（小说作者，没锁脸也能用）
    const roleCards = input.cfg?.draw?.characterCards
    const roleCard = (role && findRoleCard(roleCards, role.name, whoKey)) || findRoleCardByText(roleCards, text, whoKey)
    if (roleCard?.desc && !/角色设定：/.test(input.text)) {
      input = { ...input, text: `${input.text}，角色设定：${roleCard.desc}` }
    }
  }
  const r = await drawOnce(input)
  if (r?.ok) {
    try {
      const d = r.data ?? {}
      // 显式命令的分支（如 #动漫）在出图时可能被 animeModel 改写成 fast 模板；
      // 历史里要留用户点的那一档，重画时才能再次带上对应的风格 LoRA。
      const wantedBranch = String(input.branch ?? '').trim()
      const savedBranch = wantedBranch || String(d.branch ?? '')
      const scope = String(input.scope ?? input.ev?.scope ?? '').trim()
        || (String(input.groupKey ?? '').trim() ? `group:${String(input.groupKey).trim()}` : '')
        || (String(input.userKey ?? input.who ?? '').trim() ? `dm:${String(input.userKey ?? input.who).trim()}` : 'web')
      const at = Date.now()
      const savedPath = String(d.saved?.path ?? '')
      const historySaved = await recordDraw({
        at,
        scope,
        scene: String(d.scene ?? input.scene ?? ''),
        request: historyRequest,
        prompt: String(d.prompt ?? ''),
        negative: String(d.negative ?? ''),
        seed: d.seed ?? null,
        path: savedPath,
        branch: savedBranch,
        source: String(input.source ?? 'draw'),
        target: String(input.target ?? 'none'),
        variantIndex: Number(input.variantIndex) || 0,
        variantTotal: Number(input.variantTotal) || 1,
        plan: d.plan ?? null,
        loras: Array.isArray(d.loras) ? d.loras.map((x) => `${x.name}×${x.strength}`) : [],
      })
      if (!historySaved?.ok) {
        void audit('draw.history.fail', {
          stage: 'write',
          code: String(historySaved?.code ?? historySaved?.error ?? 'unknown').slice(0, 120),
          eventClass: 'decision',
        })
      }
      // 工具/命令出图也要能说「重画一张」；不能只靠 mind 里旧的那次 rememberDraw。
      if (historyRequest) {
        rememberDraw(scope, {
          text: historyRequest,
          target: String(input.target ?? 'none'),
          branch: savedBranch,
          plan: d.plan ?? null,
          at,
        })
      }
    } catch (err) {
      // 历史写失败不能把已经画好的图弄丢，但留一条审计方便查。
      void audit('draw.history.fail', { error: String(err?.message ?? err).slice(0, 160), eventClass: 'decision' })
    }
    return r
  }
  // 已经带了 diag 就不重复算
  if (r?.diag) return r
  // 「没说要画什么」属于正常的追问，不判成故障
  if (r?.stage === 'input' && r?.code === 'not_allowed') return r
  return { ...r, diag: diagnose(r, { stage: r?.stage }) }
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []

  // 尺寸副词不该进正向提示词
  cases.push({
    name: '尺寸词从提示词里剥掉',
    pass:
      stripSizeTokens('1K 手部特写，双手交叠') === '手部特写，双手交叠' &&
      stripSizeTokens('画一张2K电脑壁纸（2560x1440），16:9宽屏比例') === '画一张电脑壁纸，宽屏比例' &&
      stripSizeTokens('16:9 横构图，8K 画质') === '横构图，画质',
    got: stripSizeTokens('16:9 横构图，8K 画质'),
  })

  // 三引擎：配置里把引擎钉成 qwen 时，这次要真的走 Qwen-Image 2.1（2026-12-11 主人问「不是三引擎？」）
  cases.push({
    name: '引擎钉 qwen：没具体做法就切 qwen 出口',
    pass:
      pinnedEngineBranch('qwen', '') === 'qwen' &&
      pinnedEngineBranch('qwen', 'fast') === 'qwen' &&
      pinnedEngineBranch('qwen', 'branch') === 'qwen' &&
      pinnedEngineBranch('Qwen', null) === 'qwen',
    got: `${pinnedEngineBranch('qwen', '')}/${pinnedEngineBranch('Qwen', null)}`,
  })
  cases.push({
    name: '引擎钉 qwen 也不盖掉具体分支（动漫/图生图/双人）',
    pass:
      pinnedEngineBranch('qwen', 'anime') === 'anime' &&
      pinnedEngineBranch('qwen', 'img2img') === 'img2img' &&
      pinnedEngineBranch('qwen', 'duo') === 'duo' &&
      pinnedEngineBranch('krea2', 'qwen') === 'qwen' &&
      pinnedEngineBranch('moss', '') === '',
    got: `${pinnedEngineBranch('qwen', 'anime')}/${pinnedEngineBranch('krea2', 'qwen')}`,
  })

  // 编辑分支（Qwen-Image 2.1 原生编辑）：模板在盘上、节点全白名单、builder 能注入
  {
    const file = branchWorkflowFile({ draw: { branch: 'edit' } })
    let tpl = null
    try {
      tpl = JSON.parse(readFileSync(file.file, 'utf8'))
    } catch { /* 模板缺失下面会判失败 */ }
    const v = tpl ? validateWorkflow(tpl) : { ok: false, unknown: [{ id: '?', type: 'missing' }] }
    cases.push({
      name: '编辑分支：模板在盘上且节点都登记过',
      pass: file.ok && file.branch === 'edit' && v.ok === true,
      got: JSON.stringify({ ok: file.ok, unknown: v.unknown ?? [] }),
    })
    let built = null
    try {
      const b = qwenEditBuilder(tpl ?? {}, { negative: '模糊', filenamePrefix: 'QWEDIT' })
      built = b({ prompt: '把外套换成白色连衣裙，其他保持原样', seed: 42, filenamePrefix: 'QWEDIT' })
    } catch (e) {
      built = { err: String(e?.message ?? e) }
    }
    const enc = built && !built.err ? Object.values(built).find((n) => n?.class_type === 'TextEncodeQwenImage21GH') : null
    const save = built && !built.err ? Object.values(built).find((n) => n?.class_type === 'SaveImage') : null
    cases.push({
      name: '编辑分支：指令进 prompt、参考图挂 image_01、前缀/种子注入',
      pass:
        !!enc &&
        enc.inputs.prompt === '把外套换成白色连衣裙，其他保持原样' &&
        Number.isFinite(Number(enc.inputs.image_01?.[0])) &&
        save?.inputs?.filename_prefix === 'QWEDIT' &&
        Object.values(built).some((n) => n?.class_type === 'RandomNoise' && n.inputs.noise_seed === 42),
      got: JSON.stringify({ prompt: enc?.inputs?.prompt, image_01: enc?.inputs?.image_01, err: built?.err }),
    })
  }
  cases.push({
    name: '带图说「把外套换成白色连衣裙」→ 编辑（像素级改图），不是重绘',
    pass:
      branchFromText('编辑这张图，把外套换成白色连衣裙') === 'edit' &&
      branchFromText('把外套换成白色连衣裙') === null &&
      /编辑|修图|改图/.test('编辑这张图'),
    got: `${branchFromText('编辑这张图，把外套换成白色连衣裙')}/${branchFromText('把外套换成白色连衣裙')}`,
  })

  // 质量指令 → 自动补约束词
  cases.push({
    name: '质量指令补正向约束',
    pass:
      detailBoostWords('画细点，质感要真实').join('|') === '细节丰富、纹理清晰|材质质感真实' &&
      detailBoostWords('高清无水印').join('|') === '画面清晰、对焦锐利' &&
      detailBoostWords('哑光皮肤').join('|') === '无高光、哑光材质' &&
      detailBoostWords('画个妹子').length === 0,
    got: JSON.stringify(detailBoostWords('高清，画细点')),
  })

  // 用户一句话与默认约束冲突时，以用户为准
  const guards = ['肢体结构正确', '画面干净锐利', '皮肤质感细腻、哑光皮肤']
  cases.push({
    name: '用户要油光/虚化时不硬塞默认约束',
    pass:
      filterGuardWords(guards, '皮肤带汗珠、油光泽，背景虚化').join('|') === '肢体结构正确' &&
      filterGuardWords(guards, '哑光皮肤，画面干净').join('|') === '肢体结构正确|画面干净锐利|皮肤质感细腻、哑光皮肤',
    got: JSON.stringify(filterGuardWords(guards, '皮肤带汗珠、油光泽，背景虚化')),
  })
  cases.push({
    name: '说「不加约束」可整组关掉',
    pass: filterGuardWords(guards, '这张不加约束').length === 0,
  })

  // 结构风险自动升档（2026-12-09 02:1x）
  cases.push({
    name: '结构风险自动升档：手部/裸/躺 命中，普通风景不命中',
    pass:
      k2RiskStepsOf('双手交叠，手指修长').risk === true &&
      k2RiskStepsOf('裸体躺在床上').risk === true &&
      k2RiskStepsOf('雪山日出风景').risk === false &&
      k2RiskStepsOf('双手交叠', { fastSteps: 4, twoStageSteps: 2 }).steps === 6 &&
      k2RiskStepsOf('双手交叠', { fastSteps: 4, twoStageSteps: 2 }).twoStageSteps === 3,
    got: JSON.stringify([k2RiskStepsOf('双手交叠').risk, k2RiskStepsOf('雪山日出风景').risk]),
  })

  // K2 分支推导（2026-12-09 01:5x 补齐：国风/出片/单人）
  cases.push({
    name: 'K2 分支：国风走写实+lora、出片升 fine、双人和动漫不被抢',
    pass:
      k2BranchOf('国风水墨侠女').branch === '' &&
      k2BranchOf('出片，电影感').branch === 'fine' &&
      k2BranchOf('双人拥抱').branch === 'duo' &&
      k2BranchOf('画个动漫少女').branch === 'anime',
    got: JSON.stringify([
      k2BranchOf('国风水墨侠女').branch || 'default',
      k2BranchOf('出片，电影感').branch,
      k2BranchOf('双人拥抱').branch,
      k2BranchOf('画个动漫少女').branch,
    ]),
  })
  cases.push({
    name: '单人约束：一位/单人 开，双人/两位 关',
    pass:
      singleSubjectOf('一位少女躺在床上').on === true &&
      singleSubjectOf('单人照').on === true &&
      singleSubjectOf('双人拥抱').on === false &&
      singleSubjectOf('两位少女').on === false,
    got: JSON.stringify([singleSubjectOf('一位少女躺在床上').on, singleSubjectOf('双人拥抱').on]),
  })
  cases.push({
    name: '没写衣服时不裸（补衣着完整）',
    pass: clothGuardFor('一位女性在路边走，伴有行人') === '穿着白色针织衫和米色长裤，日常休闲装，衣物完整覆盖身体' && clothGuardFor('穿黑色夹克的女性') === '',
    got: `${clothGuardFor('一位女性在路边走，伴有行人')} | ${clothGuardFor('穿黑色夹克的女性')}`,
  })
  cases.push({
    name: '有行人时不再套单人约束（「一位女性在路边走，伴有行人」）',
    pass: singleSubjectOf('一位女性在路边走，伴有行人，秋天').on === false && ambientSceneOf('一位女性在路边走，伴有行人，秋天').on === true,
    got: JSON.stringify([singleSubjectOf('一位女性在路边走，伴有行人，秋天').on, ambientSceneOf('一位女性在路边走，伴有行人，秋天').on]),
  })
  // 画布
  cases.push({
    name: '风景判横图',
    pass: pickCanvas('画一片风景').width > pickCanvas('画一片风景').height,
    got: `${pickCanvas('画一片风景').width}x${pickCanvas('画一片风景').height}`,
  })
  cases.push({
    name: '头像判方图',
    pass: pickCanvas('来个头像').width === pickCanvas('来个头像').height,
  })
  cases.push({
    name: '立绘判竖图',
    pass: pickCanvas('画个立绘').height > pickCanvas('画个立绘').width,
  })
  cases.push({
    name: '猜不出给默认并说明',
    pass: pickCanvas('随便画画').why.startsWith('默认竖图'),
    got: pickCanvas('随便画画').why,
  })
  cases.push({
    name: '显式画布优先',
    pass: pickCanvas('画风景', { width: 512, height: 512 }).why === '显式指定',
  })
  // 2026-12-08 主人问「写实细节 LoRA 画动漫会不会自动关」：判据是 classify 的 real 标签
  cases.push({
    name: '写实细节 LoRA 判成 real（动漫时会被拿掉）',
    pass: classify({ name: 'RealisticSnapshotKrea2V2.safetensors' }).includes('real'),
    got: JSON.stringify(classify({ name: 'RealisticSnapshotKrea2V2.safetensors' })),
  })
  cases.push({
    name: 'photoreal 类也判成 real',
    pass: classify({ name: 'photoreal_epoch_10e9.safetensors' }).includes('real'),
    got: JSON.stringify(classify({ name: 'photoreal_epoch_10e9.safetensors' })),
  })
  cases.push({
    name: '身材/文本融合 LoRA 不会被误判成 real',
    pass: !classify({ name: 'krea2-Cc-天魔-身材.safetensors' }).includes('real') && !classify({ name: 'Krea2_TextFusion_Refusal_Reduction.safetensors' }).includes('real'),
    got: `${classify({ name: 'krea2-Cc-天魔-身材.safetensors' })}|${classify({ name: 'Krea2_TextFusion_Refusal_Reduction.safetensors' })}`,
  })
  // 2026-12-10 主人问「能不能按群友一句话自动启用 LoRA」：语义意图表（群友说俗话，不按规则表说法讲话）
  {
    const fx = [
      { name: 'a.safetensors', label: '超写实 v6', arch: 'krea2', invalid: false },
      { name: 'b.safetensors', label: 'urbantechwear', arch: 'krea2', invalid: false },
      { name: 'c.safetensors', label: 'zy Cinematic Shot K2', arch: 'krea2', invalid: false },
      { name: 'd.safetensors', label: '国风', arch: 'unknown', invalid: true },
    ]
    cases.push({
      name: '一句话自动挑：超写实/毛孔 → 超写实 v6',
      pass: resolveIntents('要那种皮肤毛孔都很清楚的超写实', fx).some((x) => x.name === 'a.safetensors'),
      got: JSON.stringify(resolveIntents('要那种皮肤毛孔都很清楚的超写实', fx).map((x) => x.name)),
    })
    cases.push({
      name: '一句话自动挑：赛博机能风 → urbantechwear',
      pass: resolveIntents('赛博机能风街头', fx).some((x) => x.name === 'b.safetensors'),
      got: JSON.stringify(resolveIntents('赛博机能风街头', fx).map((x) => x.name)),
    })
    cases.push({
      name: '一句话自动挑：电影感大片 → zy Cinematic',
      pass: resolveIntents('电影感大片', fx).some((x) => x.name === 'c.safetensors'),
      got: JSON.stringify(resolveIntents('电影感大片', fx).map((x) => x.name)),
    })
    cases.push({
      name: '压实测同图/秒回、非 krea2 架构的不自动挂',
      pass: !resolveIntents('国风古装美女', fx).some((x) => x.name === 'd.safetensors'),
      got: JSON.stringify(resolveIntents('国风古装美女', fx).map((x) => x.name)),
    })
  }
  // 2026-12-08 主人报「2K 电脑壁纸（2560x1440）16:9」出成竖图：显式像素/比例/壁纸量词都得认
  {
    const c = pickCanvas('画一张2K电脑壁纸（2560x1440），16:9宽屏比例')
    cases.push({ name: '显式像素 2560x1440 照抄', pass: c.width === 2560 && c.height === 1440, got: `${c.width}x${c.height}` })
    const c2 = pickCanvas('16:9 横构图')
    cases.push({ name: '显式比例 16:9 → 2048x1152', pass: c2.width === 2048 && c2.height === 1152, got: `${c2.width}x${c2.height}` })
    const c3 = pickCanvas('画一张电脑壁纸')
    cases.push({ name: '电脑壁纸 → 横图', pass: c3.width === 2048 && c3.height === 1152, got: `${c3.width}x${c3.height}` })
    const c4 = pickCanvas('手机壁纸')
    cases.push({ name: '手机壁纸 → 竖图（不被壁纸带跑）', pass: c4.width === 1152 && c4.height === 2048, got: `${c4.width}x${c4.height}` })
    const c5 = pickCanvas('横屏 特写')
    cases.push({ name: '横屏优先于特写', pass: c5.width === 2048 && c5.height === 1152, got: `${c5.width}x${c5.height}` })
  }

  return (async () => {
    const { mkdtemp, readFile: readF } = await import('node:fs/promises')
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'draw-selftest-'))
    const cfg = {
      draw: {
        enabled: true,
        characterLoraKrea2: 'aigirls_krea2 V1.safetensors',
        characterTrigger: 'deepseek',
        characterStrength: 0.85,
        // 自检不写进仓库：落在系统临时目录，避免污染 storages/
        outDir: tmp,
        // 默认开二采（2026-12-08 18:35 主人拍板）：自检按"默认就是开着"来验
        twoStage: true,
      },
      privacy: { fileRoots: [tmp] },
    }

    // 空输入
    const e1 = await draw({ text: '', cfg })
    cases.push({ name: '没说要画什么 → 明确报错', pass: e1.ok === false && e1.stage === 'input' })

    // 开关关掉
    const e2 = await draw({ text: '画你', cfg: { draw: { enabled: false } } })
    cases.push({ name: '生图关着 → 明确拒绝', pass: e2.ok === false && /关着/.test(e2.error) })

    // 没给工作流
    const e3 = await draw({ text: '画你', cfg })
    cases.push({
      name: '没给工作流 → 说清楚缺什么',
      pass: e3.ok === false && e3.stage === 'workflow' && /工作流/.test(e3.error),
    })
    cases.push({
      name: '缺工作流时仍返回已算好的提示词（方便排查）',
      pass: /圆滚滚的小个子鲸鱼娘/.test(e3.data?.prompt ?? ''),
      got: e3.data?.prompt,
    })

    // 没配 ComfyUI 地址
    const e4 = await draw({
      text: '画你',
      cfg,
      workflow: () => ({ 1: {} }),
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: '没配地址 → 说清楚没配',
      pass: e4.ok === false && e4.stage === 'client' && /ComfyUI 地址/.test(e4.error),
    })

    /* ---- 5 分支：五个内置 + 自定义 + 未知 ---- */
    // 「能出图」不等于「用的就是那分支」：必须真的换文件，且换不成就报错。
    for (const b of Object.keys(BRANCH_FILES)) {
      const r = branchWorkflowFile({ draw: { branch: b } })
      cases.push({
        name: `分支 ${b} → ${BRANCH_FILES[b].split('/').pop()}`,
        pass: r.ok === true && r.file.endsWith(BRANCH_FILES[b].split('/').pop()),
        got: r.error ?? r.file,
      })
    }
    const bUnknown = branchWorkflowFile({ draw: { branch: 'nope' } })
    cases.push({
      name: '未知分支 → 报错并列出可选值（不回落）',
      pass: bUnknown.ok === false && /fast/.test(bUnknown.error) && /scene/.test(bUnknown.error),
      got: bUnknown.error,
    })
    const bMissing = branchWorkflowFile({ draw: {} })
    cases.push({
      name: '没配 branch 也不回落旧模板 → 报没配工作流',
      pass: bMissing.ok === false && /没配工作流/.test(bMissing.error),
      got: bMissing.error,
    })
    const bCustom = branchWorkflowFile({ draw: { branch: 'fast', workflowBranches: { fast: 'assets/comfyui/krea2_master_scene.json' } } })
    cases.push({
      name: '自定义分支映射优先于内置',
      pass: bCustom.ok === true && bCustom.file.endsWith('krea2_master_scene.json'),
      got: bCustom.file,
    })

    const { loadWorkflow } = await import('./draw.js')
    const loaded = {}
    for (const b of Object.keys(BRANCH_FILES)) {
      // 编辑分支必须带图（要先把原图传上 ComfyUI），单测没有图 → 由下面「编辑分支」两条专测覆盖
      if (b === 'edit') continue
      loaded[b] = await loadWorkflow({}, { draw: { branch: b } })
    }
    cases.push({
      name: '内置分支的模板都能加载成构造器（编辑分支单测见下）',
      pass: Object.values(loaded).every((x) => x.ok === true && typeof x.builder === 'function'),
      got: Object.values(loaded).map((x) => x.error ?? 'ok').join(';'),
    })
    cases.push({
      name: '分支真的换了文件（fast ≠ scene）',
      pass: loaded.fast.source !== loaded.scene.source,
      got: `${loaded.fast.source} vs ${loaded.scene.source}`,
    })

    /* ---- 5b 图生图强度（2026-12-11） ---- */
    cases.push({
      name: '图生图强度：话里 0.35 / 60% / 重绘 2 都读对，读不到给 null',
      pass:
        img2imgDenoiseOf('图生图 0.35') === 0.35 &&
        img2imgDenoiseOf('强度调到 60%') === 0.6 &&
        img2imgDenoiseOf('重绘 0.2') === 0.2 &&
        img2imgDenoiseOf('画个妹子') === null &&
        img2imgDenoiseOf('画个妹子', { img2imgDenoise: 0.3 }) === 0.3 &&
        img2imgDenoiseOf('只换风格，更像原图') === 0.3 &&
        img2imgDenoiseOf('彻底改成油画') === 0.65,
      got: JSON.stringify([img2imgDenoiseOf('图生图 0.35'), img2imgDenoiseOf('强度调到 60%'), img2imgDenoiseOf('画个妹子')]),
    })
    cases.push({
      name: '图生图强度夹在 0.1~0.95（0.02 抬到 0.1，150 当无效）',
      pass: img2imgDenoiseOf('图生图 0.02') === 0.1 && img2imgDenoiseOf('强度 150') === null,
      got: JSON.stringify([img2imgDenoiseOf('图生图 0.02'), img2imgDenoiseOf('强度 150')]),
    })
    const fakeWf = { 9: { class_type: 'KSampler', inputs: { denoise: 0.45, seed: 1 } }, 5: { class_type: 'EmptyLatent', inputs: {} } }
    const patchedN = applyImg2imgDenoise(fakeWf, 0.3)
    cases.push({
      name: '强度只写进 KSampler.denoise，别的节点不动',
      pass: patchedN === 1 && fakeWf[9].inputs.denoise === 0.3 && fakeWf[9].inputs.seed === 1 && !('inputs' in fakeWf[5] && 'denoise' in fakeWf[5].inputs),
      got: JSON.stringify({ patchedN, wf: fakeWf }),
    })

    /* ---- 6 落盘 + 白名单 ---- */
    const svGroup = await saveDrawing({ bytes: Buffer.from('png-a'), scene: 'group', groupId: 'group:123456', cfg })
    cases.push({
      name: '群图存进 群-<后6位> 目录',
      pass: svGroup.ok === true && svGroup.path.includes(`群-123456`) && /draw-\d{13}-1\.png$/.test(svGroup.path),
      got: svGroup.path ?? svGroup.error,
    })
    cases.push({
      name: '落盘文件内容就是图片字节',
      pass: svGroup.ok === true && (await readF(svGroup.path)).equals(Buffer.from('png-a')),
    })
    const svDm = await saveDrawing({ bytes: Buffer.from('png-b'), scene: 'dm', sender: 'dm:654321', cfg })
    cases.push({
      name: '私聊图存进 私聊-<后6位> 目录',
      pass: svDm.ok === true && svDm.path.includes(`私聊-654321`),
      got: svDm.path ?? svDm.error,
    })
    const svWeb = await saveDrawing({ bytes: Buffer.from('png-w'), scene: 'web', cfg })
    cases.push({
      name: 'web 面板图单独归 web 目录（不混进私聊）',
      pass: svWeb.ok === true && /[\\/]web[\\/]draw-/.test(svWeb.path),
      got: svWeb.path ?? svWeb.error,
    })
    cases.push({
      name: '默认落盘根是 ~/Pictures/大肥鱼（s7-5-spec.md:64）',
      pass: resolveOutDir({}) === path.resolve(path.join(os.homedir(), 'Pictures', '大肥鱼')),
      got: resolveOutDir({}),
    })
    cases.push({
      name: 'outDir 显式配置优先，~ 能展开',
      pass: resolveOutDir({ outDir: '~/x' }) === path.resolve(path.join(os.homedir(), 'x')),
      got: resolveOutDir({ outDir: '~/x' }),
    })
    const svLocked = await saveDrawing({
      bytes: Buffer.from('x'),
      scene: 'group',
      groupId: 'group:1',
      cfg: { draw: { outDir: path.join(os.tmpdir(), 'dsh-not-allowed') }, privacy: { autoRegister: false, fileRoots: [] } },
    })
    cases.push({
      name: 'autoRegister 关着且目录没登记 → 拒绝（privacy）',
      pass: svLocked.ok === false && svLocked.code === 'privacy' && /fileRoots/.test(svLocked.error),
      got: svLocked.error,
    })
    const autoCfg = { draw: { outDir: path.join(os.tmpdir(), 'dsh-auto-root') }, privacy: { fileRoots: [] } }
    const svAuto = await saveDrawing({ bytes: Buffer.from('y'), cfg: autoCfg })
    cases.push({
      name: '默认自动登记 outDir（registered 标记 + 根里有它）',
      pass: svAuto.ok === true && svAuto.registered === true && autoCfg.privacy.fileRoots.length === 1,
      got: String(svAuto.registered),
    })
    cases.push({
      name: '没有字节就明确报错，不假装存了',
      pass: (await saveDrawing({ bytes: null, cfg })).ok === false,
    })

    /* ---- 7 节点白名单：认不出的节点直接拒 ---- */
    const unk = await draw({
      text: '画你',
      cfg,
      client: { baseUrl: 'http://fake' },
      workflowTemplate: { 1: { class_type: 'TotallyUnknownNode', inputs: {} } },
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: '模板里有没登记的节点 → workflow 拒绝并点名',
      pass: unk.ok === false && unk.stage === 'workflow' && /TotallyUnknownNode/.test(unk.error) && /没登记/.test(unk.error),
      got: unk.error,
    })

    // 全链路成功（假 client）
    const fakeClient = {
      baseUrl: 'http://fake',
      run: async () => ({
        ok: true,
        data: { promptId: 'p1', files: [{ filename: 'x.png' }], primary: { filename: 'x.png' }, ms: 100 },
      }),
      fetchFile: async () => ({ ok: true, data: { filename: 'x.png', bytes: Buffer.from('png') } }),
    }
    const ok = await draw({
      text: '画你唱歌',
      cfg,
      workflow: ({ prompt, loras, canvas }) => ({ prompt, loras, canvas }),
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    cases.push({ name: '全链路成功', pass: ok.ok === true, got: ok.error })
    cases.push({
      name: '成功时锁了形象',
      pass: ok.data?.locked === true && ok.data?.loras?.length === 1,
    })
    cases.push({
      name: '成功时提示词没被挤坏',
      pass: /唱歌/.test(ok.data?.prompt ?? '') && !/画你/.test(ok.data?.prompt ?? ''),
      got: ok.data?.prompt,
    })
    cases.push({ name: '成功时拿到文件字节', pass: ok.data?.bytes?.length > 0 })

    // 大场景/远景（2026-12-10 主人实测「2K 壁纸出成近景人像」）：
    // 远景不能注入随机脸、不能补「居中主体」、面板身材条要让位。
    const cfgScene = {
      ...cfg,
      draw: {
        ...cfg.draw,
        arch: 'krea2',
        loras: {
          defaults: [
            { name: 'RealisticSnapshotKrea2V2.safetensors', strength: 1 },
            { name: 'bodyFIT_Krea2_FINAL_LoRA.safetensors', strength: 0.6 },
            { name: 'breast_size_v2_krea2_loraholic.safetensors', strength: 0.45 },
          ],
        },
      },
    }
    let sceneCaptured = null
    const sceneOut = await draw({
      // 新口径：简短一句话自然语言才自动补；远景测试用短句（长句现在原样保留）。
      text: '大远景，深空星云，庞大星际战舰，身穿深蓝制服的女指挥官',
      cfg: cfgScene,
      workflow: ({ prompt, loras }) => {
        sceneCaptured = { prompt, loras }
        return { prompt, loras }
      },
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    cases.push({ name: '远景壁纸能正常出图', pass: sceneOut.ok === true, got: sceneOut.error })
    cases.push({
      name: '远景不被注入随机脸（没有「淡妆/丹凤眼」这类近景脸词）',
      pass: !/(淡妆|蜜色皮肤|丹凤眼|野生眉|圆润脸|甜美气质)/.test(sceneCaptured?.prompt ?? ''),
      got: sceneCaptured?.prompt,
    })
    cases.push({
      name: '远景补极远景/人物极小的构图词',
      pass: /极远景/.test(sceneCaptured?.prompt ?? '') && /人物.*不足画面高度十分之一/.test(sceneCaptured?.prompt ?? ''),
    })
    cases.push({
      name: '远景不追加「居中主体」',
      pass: !/居中主体/.test(sceneCaptured?.prompt ?? ''),
      got: sceneCaptured?.prompt,
    })
    cases.push({
      name: '远景让位身材类默认 LoRA',
      pass: !(sceneCaptured?.loras ?? []).some((l) => /breast_size|bodyFIT|天魔-身材/.test(String(l?.name ?? ''))),
      got: (sceneCaptured?.loras ?? []).map((l) => l.name).join(','),
    })
    // 2026-12-10 22:5x 主人「风格还很固定」：导演选出的风格要真的进画面词 / LoRA 组
    let styleCaptured = null
    await draw({
      text: '一位少女站在街边',
      cfg: cfgScene,
      style: '日系胶片',
      workflow: ({ prompt, loras }) => {
        styleCaptured = { prompt, loras }
        return { prompt, loras }
      },
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    cases.push({
      name: '风格路由：日系胶片进画面词',
      pass: /日系胶片|胶片摄影/.test(styleCaptured?.prompt ?? ''),
      got: styleCaptured?.prompt,
    })
    let animeStyleCaptured = null
    await draw({
      text: '一位少女站在街边',
      cfg: cfgScene,
      style: '动漫插画',
      workflow: ({ prompt, loras }) => {
        animeStyleCaptured = { prompt, loras }
        return { prompt, loras }
      },
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    cases.push({
      name: '风格路由：动漫插画进二次元词',
      pass: /二次元|动漫插画/.test(animeStyleCaptured?.prompt ?? ''),
      got: animeStyleCaptured?.prompt,
    })
    cases.push({
      name: '风格路由：动漫摘掉写实细节 LoRA',
      pass: !(animeStyleCaptured?.loras ?? []).some((l) => /RealisticSnapshot/i.test(String(l?.name ?? ''))),
      got: (animeStyleCaptured?.loras ?? []).map((l) => l.name).join(','),
    })
    cases.push({ name: 'NSFW：明确裸体不自动补衣服', pass: clothGuardFor('画一位少女，全身赤裸躺在浴缸里') === '' })
    cases.push({ name: '日常：没写衣服才自动补', pass: clothGuardFor('画一位少女站在雪地') !== '' })
    cases.push({ name: '有衣服词不补', pass: clothGuardFor('画一位穿风衣的少女') === '' })
    // 2026-12-10 16:20 主人「生图路径有问题」：纯文字里说「深景深/24mm广角」曾被切成
    // depth 分支，depth 模板的 LoadImages 带着老的本地调试目录 → ComfyUI 直接崩。
    const depthOut = await draw({
      text: '一张2K电影级广角镜头，深景深，24mm 广角，秋天城市大道全景建立镜头',
      cfg: cfgScene,
      workflow: ({ prompt, loras }) => ({ prompt, loras }),
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    cases.push({
      name: '纯文字说「深景深」不会切到需要参考图的 depth 分支',
      pass: depthOut.ok === true && String(depthOut.data?.branch ?? '') !== 'depth',
      got: depthOut.error ?? depthOut.data?.branch,
    })
    const needImg = await draw({
      text: '按参考图画一张',
      branch: 'depth',
      cfg: cfgScene,
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    cases.push({
      name: '明确要 depth 但没参考图 → 友好报错而不是提交 ComfyUI',
      pass: needImg.ok === false && String(needImg.code ?? '') === 'need_media_depth',
      got: needImg.code ?? needImg.error,
    })
    let portraitCaptured = null
    await draw({
      text: '画一张特写，一位穿白裙的少女站在窗边',
      cfg: cfgScene,
      workflow: ({ prompt, loras }) => {
        portraitCaptured = { prompt, loras }
        return { prompt, loras }
      },
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    cases.push({
      name: '非远景仍走单人居中 + 保留身材条',
      pass: /居中主体/.test(portraitCaptured?.prompt ?? '') && (portraitCaptured?.loras ?? []).some((l) => /breast_size|bodyFIT/.test(String(l?.name ?? ''))),
      got: portraitCaptured?.prompt,
    })
    // 自动画布（2026-12-10 主人问「没有自动画布？」）：远景没写比例/壁纸时自动 16:9，
    // 但用户显式说了竖/特写就尊重用户。
    const sceneNoRatio = await draw({
      text: '广角大远景，一片浩瀚沙漠中半埋着巨大的机械头骨，留白充足',
      cfg: cfgScene,
      workflow: ({ prompt }) => ({ prompt }),
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    const sceneCanvas = sceneNoRatio.data?.canvas
    cases.push({
      name: '远景没写比例时自动 16:9 横图',
      pass: sceneCanvas?.why === '大场景自动横图' && Math.abs(sceneCanvas.width / sceneCanvas.height - 16 / 9) < 0.02,
      got: JSON.stringify(sceneCanvas),
    })
    const sceneVertical = await draw({
      text: '广角大远景手机壁纸，一片浩瀚沙漠中半埋着巨大的机械头骨',
      cfg: cfgScene,
      workflow: ({ prompt }) => ({ prompt }),
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    cases.push({
      name: '远景但用户说了手机壁纸 → 保持竖图（用户优先）',
      pass: sceneVertical.data?.canvas?.height > sceneVertical.data?.canvas?.width,
      got: JSON.stringify(sceneVertical.data?.canvas),
    })

    // 排队层拒绝
    const busy = await draw({
      text: '画你',
      cfg,
      workflow: () => ({ 1: {} }),
      client: fakeClient,
      queue: { submit: async () => ({ ok: false, code: 'busy', error: '在打游戏' }) },
      busyProbe: { appName: 'deltaforce.exe' },
    })
    cases.push({
      name: '排队层拒绝时 stage 是 queue',
      pass: busy.ok === false && busy.stage === 'queue' && busy.code === 'busy',
      got: busy.stage,
    })

    // 工作流构造抛错
    const badWf = await draw({
      text: '画你',
      cfg,
      workflow: () => {
        throw new Error('模板坏了')
      },
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: '工作流抛错有明确 stage',
      pass: badWf.ok === false && badWf.stage === 'workflow' && /模板坏了/.test(badWf.error),
    })

    // ComfyUI 失败
    const comfyFail = await draw({
      text: '画你',
      cfg,
      workflow: () => ({ 1: {} }),
      client: { baseUrl: 'http://fake', run: async () => ({ ok: false, code: 'timeout', error: '超时了' }), fetchFile: async () => ({ ok: false }) },
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: 'ComfyUI 失败时 stage 是 comfy 且带原因',
      pass: comfyFail.ok === false && comfyFail.stage === 'comfy' && /超时/.test(comfyFail.error),
      got: comfyFail.error,
    })

    // 取文件失败不影响整体成功
    const noFile = await draw({
      text: '画你',
      cfg,
      workflow: () => ({ 1: {} }),
      client: {
        baseUrl: 'http://fake',
        run: async () => ({ ok: true, data: { promptId: 'p2', files: [{ filename: 'y.png' }], primary: { filename: 'y.png' }, ms: 1 } }),
        fetchFile: async () => ({ ok: false, error: '取不到' }),
      },
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: '取文件失败但任务算成功（可重取）',
      pass: noFile.ok === true && noFile.data?.bytes === null,
    })

    // 废图判据：接口 200 但整张纯黑 → 必须算失败（旧行为会当成功发出去）
    const blankDraw = await draw({
      text: '画你',
      cfg,
      workflow: () => ({ 1: {} }),
      client: {
        baseUrl: 'http://fake',
        run: async () => ({ ok: true, data: { promptId: 'p9', files: [{ filename: 'b.png' }], primary: { filename: 'b.png' }, ms: 1 } }),
        fetchFile: async () => ({ ok: true, data: { bytes: makePng({ fill: () => [0, 0, 0] }) } }),
      },
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: '纯黑图算失败（不发出去）',
      pass: blankDraw.ok === false && blankDraw.code === 'blank' && blankDraw.data?.quality?.blank === true,
      got: blankDraw.error,
    })

    /* ---- 6 真模板注入（不再只能靠调用方给构造器） ---- */
    const tpl = {
      1: { class_type: 'UNETLoader', inputs: { unet_name: 'm.safetensors' } },
      2: { class_type: 'CLIPLoader', inputs: { clip_name: 'c.safetensors' } },
      4: { class_type: 'CLIPTextEncode', inputs: { text: 'old', clip: ['2', 0] } },
      5: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
      6: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
      7: {
        class_type: 'KSampler',
        inputs: { seed: 1, steps: 8, cfg: 1, model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0] },
      },
      8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['9', 0] } },
      9: { class_type: 'VAELoader', inputs: { vae_name: 'v.safetensors' } },
      10: { class_type: 'SaveImage', inputs: { filename_prefix: 'x', images: ['8', 0] } },
    }

    let submitted = null
    const capClient = {
      baseUrl: 'http://fake',
      run: async ({ workflow }) => {
        submitted = workflow
        return { ok: true, data: { promptId: 'p3', files: [{ filename: 'z.png' }], primary: { filename: 'z.png' }, ms: 1 } }
      },
      fetchFile: async () => ({ ok: true, data: { filename: 'z.png', bytes: Buffer.from('png') } }),
      queueState: async () => ({ ok: true, data: { running: 0, pending: 0 } }),
    }
    const tplDraw = await draw({
      text: '画你唱歌',
      cfg,
      workflowTemplate: tpl,
      client: capClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 4242,
    })
    cases.push({ name: '给了模板就能直接出图', pass: tplDraw.ok === true, got: tplDraw.error })
    // 单独再跑一次"单采"，验模板里的尺寸确实被画布盖掉（不受二采减半干扰）
    let tplWf2 = null
    await draw({
      text: '画你唱歌',
      cfg,
      workflowTemplate: tpl,
      client: {
        baseUrl: 'http://fake',
        run: async ({ workflow }) => {
          tplWf2 = workflow
          return { ok: true, data: { promptId: 'p8', files: [{ filename: 'u.png' }], primary: { filename: 'u.png' }, ms: 1 } }
        },
        fetchFile: async () => ({ ok: true, data: { filename: 'u.png', bytes: Buffer.from('png') } }),
        queueState: async () => ({ ok: true, data: { running: 0, pending: 0 } }),
      },
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 4242,
      twoStage: false,
    })
    const tplDraw2 = tplWf2
    cases.push({
      name: '模板提示词被换成用户那句',
      pass: submitted?.['4']?.inputs?.text?.includes('唱歌') && !submitted?.['4']?.inputs?.text?.includes('画你'),
      got: submitted?.['4']?.inputs?.text,
    })
    cases.push({
      // 默认开二采时潜伏会减半（由 applyTwoStage 负责），这里只验"画布盖过模板"，
      // 所以显式关掉二采看模板里写的尺寸被画布覆盖成目标画布。
      name: '模板尺寸被画布覆盖',
      pass: tplDraw2?.['6']?.inputs?.width === 1536 && tplDraw2?.['6']?.inputs?.height === 2048,
      got: `${tplDraw2?.['6']?.inputs?.width}x${tplDraw2?.['6']?.inputs?.height}`,
    })
    cases.push({ name: '种子按传入值写进采样器', pass: submitted?.['7']?.inputs?.seed === 4242, got: String(submitted?.['7']?.inputs?.seed) })
    cases.push({ name: '结果里带 seed 方便复现', pass: tplDraw.data?.seed === 4242 })

    /* ---- 6b 二采触发：「二采/补细节」这一张走 Steppe 2× + 小重绘（主人 12-08 配方） ---- */
    let tsSubmit = null
    const tsClient = {
      baseUrl: 'http://fake',
      run: async ({ workflow }) => {
        tsSubmit = workflow
        return { ok: true, data: { promptId: 'p4', files: [{ filename: 'q.png' }], primary: { filename: 'q.png' }, ms: 1 } }
      },
      fetchFile: async () => ({ ok: true, data: { filename: 'q.png', bytes: Buffer.from('png') } }),
      queueState: async () => ({ ok: true, data: { running: 0, pending: 0 } }),
    }
    const tsDraw = await draw({
      text: '二采 画个猫坐在窗台上',
      cfg,
      workflowTemplate: tpl,
      client: tsClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 77,
    })
    const tsTypes = Object.values(tsSubmit ?? {}).map((n) => n.class_type)
    cases.push({
      name: '说「二采」就注入 Steppe 上采样',
      pass: tsDraw.ok === true && tsTypes.includes('SteppeLoadUpscaler') && tsTypes.includes('SteppeUpscaleLatent'),
      got: tsTypes.join(','),
    })
    cases.push({
      name: '二采时第一段画布减半（最终靠 2× 放大回来）',
      pass: tsSubmit?.['6']?.inputs?.width === 768 && tsSubmit?.['6']?.inputs?.height === 1024,
      got: `${tsSubmit?.['6']?.inputs?.width}x${tsSubmit?.['6']?.inputs?.height}`,
    })
    cases.push({ name: '二采降噪 0.15 / 2 步写进第二段', pass: tsDraw.data?.twoStage?.denoise === 0.15 && tsDraw.data?.twoStage?.steps === 2, got: JSON.stringify(tsDraw.data?.twoStage ?? {}) })

    let plainSubmit = null
    const plainDraw = await draw({
      text: '画个猫坐在窗台上',
      cfg,
      workflowTemplate: tpl,
      client: {
        baseUrl: 'http://fake',
        run: async ({ workflow }) => {
          plainSubmit = workflow
          return { ok: true, data: { promptId: 'p5', files: [{ filename: 'r.png' }], primary: { filename: 'r.png' }, ms: 1 } }
        },
        fetchFile: async () => ({ ok: true, data: { filename: 'r.png', bytes: Buffer.from('png') } }),
        queueState: async () => ({ ok: true, data: { running: 0, pending: 0 } }),
      },
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 78,
    })
    cases.push({
      name: '默认（twoStage=true）就自动二采',
      pass: plainDraw.ok === true &&
        Object.values(plainSubmit ?? {}).some((n) => n.class_type === 'SteppeUpscaleLatent') &&
        plainSubmit?.['6']?.inputs?.width === 768,
      got: `${plainSubmit?.['6']?.inputs?.width}x${plainSubmit?.['6']?.inputs?.height} twoStage=${JSON.stringify(plainDraw.data?.twoStage)}`,
    })

    let offSubmit = null
    const offDraw = await draw({
      text: '画个猫坐在窗台上，不要二采',
      cfg,
      workflowTemplate: tpl,
      client: {
        baseUrl: 'http://fake',
        run: async ({ workflow }) => {
          offSubmit = workflow
          return { ok: true, data: { promptId: 'p6', files: [{ filename: 's.png' }], primary: { filename: 's.png' }, ms: 1 } }
        },
        fetchFile: async () => ({ ok: true, data: { filename: 's.png', bytes: Buffer.from('png') } }),
        queueState: async () => ({ ok: true, data: { running: 0, pending: 0 } }),
      },
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 79,
    })
    cases.push({
      name: '说「不要二采」这一张就单采',
      pass: offDraw.ok === true &&
        !Object.values(offSubmit ?? {}).some((n) => n.class_type === 'SteppeUpscaleLatent') &&
        offSubmit?.['6']?.inputs?.width === 1536,
      got: `${offSubmit?.['6']?.inputs?.width}x${offSubmit?.['6']?.inputs?.height}`,
    })

    const cfgOff = { ...cfg, draw: { ...cfg.draw, twoStage: false } }
    let cfgOffSubmit = null
    await draw({
      text: '画个猫坐在窗台上',
      cfg: cfgOff,
      workflowTemplate: tpl,
      client: {
        baseUrl: 'http://fake',
        run: async ({ workflow }) => {
          cfgOffSubmit = workflow
          return { ok: true, data: { promptId: 'p7', files: [{ filename: 't.png' }], primary: { filename: 't.png' }, ms: 1 } }
        },
        fetchFile: async () => ({ ok: true, data: { filename: 't.png', bytes: Buffer.from('png') } }),
        queueState: async () => ({ ok: true, data: { running: 0, pending: 0 } }),
      },
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 80,
    })
    cases.push({
      name: '关掉设置里的二采 → 单采原生画布',
      pass: !Object.values(cfgOffSubmit ?? {}).some((n) => n.class_type === 'SteppeUpscaleLatent') && cfgOffSubmit?.['6']?.inputs?.width === 1536,
      got: `${cfgOffSubmit?.['6']?.inputs?.width}x${cfgOffSubmit?.['6']?.inputs?.height}`,
    })
    cases.push({
      name: '注入报告带出来给审计',
      pass: Boolean(tplDraw.data?.inject?.applied?.length),
      got: JSON.stringify(tplDraw.data?.inject?.applied),
    })
    cases.push({
      name: '__report 不会被塞进 ComfyUI 工作流',
      pass: submitted !== null && !('__report' in submitted),
    })
    // 画她时要真的插了 LoRA
    cases.push({
      name: '画她时 LoRA 进了工作流',
      pass: Object.values(submitted).some((n) => n.class_type === 'LoraLoader'),
      got: tplDraw.data?.inject?.loraStrategy,
    })
    // 2026-12-08 主人定「RedMix 也能画动漫，那动漫就用它」：动漫意图改走 fast 模板 + Flat_anime，
    // 不再用 krea2_turbo_anime（100s → 37s）。判据看 branch 和实际注入的 LoRA 名单。
    submitted = null
    const animeDraw = await draw({
      text: '画一张日系动漫风少女，二次元插画',
      cfg: { draw: { enabled: true } },
      client: capClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 8,
    })
    cases.push({
      name: '动漫意图改走 fast 模板（不再用 krea2_turbo_anime）',
      pass: animeDraw.ok === true && animeDraw.data?.branch === 'fast',
      got: `${animeDraw.ok} branch=${animeDraw.data?.branch} ${animeDraw.error ?? ''}`,
    })
    const animeGraph = JSON.stringify(submitted ?? {})
    cases.push({
      name: '动漫意图自动挂 Flat_anime 风格条',
      pass: animeGraph.includes('Flat_anime'),
      got: animeDraw.data?.inject?.loraStrategy,
    })
    cases.push({
      name: '显式配了 workflowBranches.anime 时尊重配置（不被改写）',
      name: '动漫+快出 → animeFast（Turbo Anime 快档）',
    pass: branchFromText('画个动漫少女，快出') === 'animeFast' && branchFromText('动漫，一位少女') === 'anime' && Boolean(BRANCH_FILES.animeFast),
    got: `${branchFromText('画个动漫少女，快出')}/${branchFromText('动漫，一位少女')}/${BRANCH_FILES.animeFast}`,
  }, {
    name: '画一张动漫（默认 anime）',
    pass: branchFromText('画一张动漫') === 'anime',
      got: String(branchFromText('画一张动漫')),
    })
    // animeModel='dedicated'：允许切回旧动漫底模模板（主人 12-08 要求「效果不好能切」）
    submitted = null
    const dedicatedDraw = await draw({
      text: '画一张日系动漫风少女',
      cfg: { draw: { enabled: true, animeModel: 'dedicated' } },
      client: capClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 9,
    })
    cases.push({
      name: 'animeModel=dedicated 时走旧动漫模板（branch 仍是 anime）',
      pass: dedicatedDraw.ok === true && dedicatedDraw.data?.branch === 'anime',
      got: `${dedicatedDraw.ok} branch=${dedicatedDraw.data?.branch} ${dedicatedDraw.error ?? ''}`,
    })
    // animeStyleLora 可换（主人 12-08 指定 krea2-masterpieces-v51 @1.5）
    submitted = null
    const styleDraw = await draw({
      text: '画一张动漫风少女',
      cfg: { draw: { enabled: true, animeStyleLora: { name: 'krea2-masterpieces-v51.safetensors', strength: 1.5 } } },
      client: capClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 10,
    })
    cases.push({
      name: 'animeStyleLora 换成 masterpieces 时真的挂上',
      pass: styleDraw.ok === true && JSON.stringify(submitted ?? {}).includes('krea2-masterpieces-v51'),
      got: styleDraw.data?.inject?.loraStrategy,
    })
    // 单次覆盖：说「用动漫底模画」就走 dedicated（哪怕配置是 redmix）
    submitted = null
    const sayDedicated = await draw({
      text: '用动漫底模画一张水手服少女',
      cfg: { draw: { enabled: true } },
      client: capClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 11,
    })
    cases.push({
      name: '说「用动漫底模画」→ 走旧动漫模板（dedicated）',
      pass: sayDedicated.ok === true && sayDedicated.data?.branch === 'anime',
      got: `branch=${sayDedicated.data?.branch} ${sayDedicated.error ?? ''}`,
    })
    // 反向：说「用 RedMix 画」→ 即使配置是 dedicated 也走 fast
    submitted = null
    const sayRedmix = await draw({
      text: '用RedMix画一张动漫风少女',
      cfg: { draw: { enabled: true, animeModel: 'dedicated' } },
      client: capClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 12,
    })
    cases.push({
      name: '说「用 RedMix 画」→ 强制走 fast 模板',
      pass: sayRedmix.ok === true && sayRedmix.data?.branch === 'fast',
      got: `branch=${sayRedmix.data?.branch} ${sayRedmix.error ?? ''}`,
    })

    // 2026-12-08 主人问「动画不算动漫吗？」：动画/卡通/chibi 也算动漫意图
    // —— 既切动漫出口，也让写实细节 LoRA 让位。
    cases.push({
      name: '"动画/卡通/chibi" 也算动漫（branchFromText）',
      pass:
        branchFromText('画一张动画片风格少女') === 'anime' &&
        branchFromText('做个卡通头像') === 'anime' &&
        branchFromText('chibi 小人') === 'anime',
      got: [
        branchFromText('画一张动画片风格少女'),
        branchFromText('做个卡通头像'),
        branchFromText('chibi 小人'),
      ].join(' / '),
    })
    submitted = null
    const animeWord = await draw({
      text: '画一张动画片风格的少女，二次元插画',
      cfg: {
        draw: {
          enabled: true,
          loras: { defaults: [{ name: 'RealisticSnapshotKrea2V2.safetensors', strength: 1.5 }] },
          animeStyleLora: { name: 'krea2-masterpieces-v51.safetensors', strength: 1.5 },
        },
      },
      client: capClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
      seed: 13,
    })
    cases.push({
      name: '说「动画片」也走 fast + 挂动漫风格条 + 写实细节让位',
      pass:
        animeWord.ok === true &&
        animeWord.data?.branch === 'fast' &&
        JSON.stringify(submitted ?? {}).includes('krea2-masterpieces') &&
        !JSON.stringify(submitted ?? {}).includes('RealisticSnapshotKrea2V2'),
      got: `branch=${animeWord.data?.branch} ${animeWord.data?.inject?.drop?.map((x) => x.name)?.join(',') ?? ''}`,
    })

    /* ---- 7 私聊 ---- */
    const dmOff = await draw({
      text: '画你',
      cfg: { draw: { enabled: true, dmEnabled: false } },
      workflowTemplate: tpl,
      client: capClient,
      queue: { submit: async (j) => j.run() },
      scene: 'dm',
    })
    cases.push({
      name: '私聊开关关掉 → 明确拒绝',
      pass: dmOff.ok === false && /私聊/.test(dmOff.error),
      got: dmOff.error,
    })

    const dmOk = await draw({
      text: '画你',
      cfg,
      workflowTemplate: tpl,
      client: capClient,
      queue: { submit: async (j) => j.run() },
      scene: 'dm',
      userKey: 'u1',
    })
    cases.push({ name: '私聊默认能画', pass: dmOk.ok === true, got: dmOk.error })
    cases.push({ name: '结果里标明是私聊场景', pass: dmOk.data?.scene === 'dm', got: dmOk.data?.scene })

    /* ---- 8 模板坏了 / 文件读不到 ---- */
    const badTpl = await draw({
      text: '画你',
      cfg,
      workflowTemplate: { 1: { class_type: 'SaveImage', inputs: {} } },
      client: capClient,
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: '模板不可用时 stage=workflow 并说原因',
      pass: badTpl.ok === false && badTpl.stage === 'workflow' && /采样器/.test(badTpl.error),
      got: badTpl.error,
    })

    const noFileTpl = await draw({
      text: '画你',
      cfg: { draw: { enabled: true, workflowFile: 'Z:/definitely/not/here.json' } },
      client: capClient,
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: '工作流文件读不到 → 明确报读不了',
      pass: noFileTpl.ok === false && /读不了工作流文件/.test(noFileTpl.error),
      got: noFileTpl.error,
    })

    const wantFace = ['画你', '画一张你的自拍', '大肥鱼']
    const noFace = ['画一只猫', '画她自己']
    cases.push({
      name: '她自己的脸只认「画你 / 大肥鱼」，不抢角色',
      pass: wantFace.every((t) => wantsHerFace(t)) && noFace.every((t) => !wantsHerFace(t)),
      got: `${wantFace.map((t) => wantsHerFace(t)).join(',')} / ${noFace.map((t) => wantsHerFace(t)).join(',')}`,
    })
    {
      const chars = [
        { name: '林月', path: 'C:/a.png', at: 1 },
        { name: '林月如', path: 'C:/b.png', at: 2 },
      ]
      cases.push({
        name: '角色名最长匹配（林月如 不会被 林月 抢）',
        pass: pickCharacter('画林月如，在雨里回头', chars)?.path === 'C:/b.png',
        got: pickCharacter('画林月如，在雨里回头', chars)?.path,
      })
      cases.push({
        name: '指代「这个角色 / 画她」锁到最近的那个',
        pass: pickCharacter('继续画这个角色，换个姿势', chars)?.path === 'C:/b.png' && pickCharacter('画她，在窗边', chars)?.path === 'C:/b.png',
        got: `${pickCharacter('继续画这个角色', chars)?.name}`,
      })
      cases.push({
        name: '没锁过角色时指代不生效',
        pass: pickCharacter('画她', []) === null,
        got: String(pickCharacter('画她', [])),
      })
      // 2026-12-08 主人说「群友要有对应的脸库」：按 owner 分库，各人只认自己的 + 公共的
      {
        const lib = [
          { name: '林月', path: 'C:/a.png', at: 1, owner: '' },
          { name: '小鹿', path: 'C:/x.png', at: 2, owner: 'u1' },
          { name: '阿离', path: 'C:/y.png', at: 3, owner: 'u2' },
        ]
        cases.push({
          name: '脸库按 owner 隔离：u1 看不见 u2 的角色',
          pass:
            pickCharacter('画小鹿', lib, 'u1')?.path === 'C:/x.png' &&
            pickCharacter('画小鹿', lib, 'u2') === null &&
            pickCharacter('画小鹿', lib, 'u1')?.owner === 'u1',
          got: `${pickCharacter('画小鹿', lib, 'u1')?.name ?? 'null'}/${pickCharacter('画小鹿', lib, 'u2')?.name ?? 'null'}`,
        })
        cases.push({
          name: '公共角色谁都能用，owner 空的白名单外也能看见',
          pass: pickCharacter('画林月', lib, 'u2')?.path === 'C:/a.png',
          got: String(pickCharacter('画林月', lib, 'u2')?.name),
        })
      }
    }
    cases.push({
      name: '说了其他画风时不抢定妆',
      pass: (await (async () => {
        const r = await draw({
          text: '画你，日系动漫风',
          cfg: { ...cfg, draw: { ...cfg.draw, character: 'Z:/definitely/not/here.png' } },
          client: capClient,
          queue: { submit: async (j) => j.run() },
          branch: 'anime',
        })
        return r.ok === true
      })()),
      got: 'anime 分支不被定妆覆盖',
    })

    // 2026-12-08 「带图不生效」：QQ 只给 http 地址，老判据只认 path/file
    {
      const png = path.join(os.tmpdir(), `resolve-media-${process.pid}-a.png`)
      await writeFile(png, Buffer.from('89504e470d0a1a0a', 'hex'))
      cases.push({
        name: '带图：本地 path 直接可用',
        pass: (await resolveMediaImage([{ type: 'image', path: png }])) === png,
      })
      cases.push({
        name: '带图：ref 是本地文件路径也能定位',
        pass: (await resolveMediaImage([{ type: 'image', ref: png }])) === png,
      })
      cases.push({
        name: '带图：拿不到像素返回 null（不静默当没图）',
        pass: (await resolveMediaImage([{ type: 'image', ref: 'C:/definitely/not/here.png' }])) === null,
      })
      // 带图 + 画风转换词 → 选 img2img（保构图），不是 reference
      {
        const cap = {
          ...capClient,
          async run() {
            return { ok: true, data: { bytes: Buffer.from('img'), seed: 1, workflow: {} } }
          },
        }
        const mediaInput = {
          text: '#画 修改为写实画风',
          media: [{ type: 'image', path: png }],
          cfg: { ...cfg, draw: { ...cfg.draw, outDir: os.tmpdir() } },
          client: cap,
          queue: { submit: async (j) => j.run() },
        }
        const r = await draw(mediaInput)
        cases.push({
          name: '带图 + 「改成…画风」走 img2img 而不是 reference',
          pass: r.ok === true && r.data?.branch === 'img2img',
          got: `${r.ok ? r.data?.branch : r.error}`,
        })
      }
      // 图生图强度真的写进提交的工作流（2026-12-11）：说「图生图 0.3」时 KSampler.denoise 必须是 0.3
      {
        let wfSeen = null
        const capD = {
          ...capClient,
          async run(arg) {
            wfSeen = arg?.workflow ?? arg ?? null
            return { ok: true, data: { bytes: Buffer.from('img'), seed: 1, workflow: {} } }
          },
        }
        const r = await draw({
          text: '#画 图生图 0.3 改成写实画风',
          media: [{ type: 'image', path: png }],
          cfg: { ...cfg, draw: { ...cfg.draw, outDir: os.tmpdir() } },
          client: capD,
          queue: { submit: async (j) => j.run() },
        })
        const ks = wfSeen && Object.values(wfSeen).find((n) => n && n.class_type === 'KSampler' && n.inputs && 'denoise' in n.inputs)
        cases.push({
          name: '说「图生图 0.3」时 KSampler.denoise 真的是 0.3',
          pass: r.ok === true && ks?.inputs?.denoise === 0.3,
          got: JSON.stringify({ ok: r.ok, err: r.error, denoise: ks?.inputs?.denoise }),
        })
      }
      // 图生图：模板里 LoadImage 写死 1image.png，必须把参考图真上传后再指节点；
      // 上传不上去要报错，绝不能拿 ComfyUI/input 里别人的图凑数（2026-12-08 06:33 实测过的坑）。
      {
        const cap2 = {
          ...capClient,
          async run() {
            return { ok: true, data: { bytes: Buffer.from('img'), seed: 1, workflow: {} } }
          },
        }
        const badCfg = {
          ...cfg,
          draw: { ...cfg.draw, outDir: os.tmpdir(), serviceUrl: 'http://127.0.0.1:1' },
        }
        const r = await draw({
          text: '#画 改成动漫风格',
          media: [{ type: 'image', path: png }],
          cfg: badCfg,
          client: cap2,
          queue: { submit: async (j) => j.run() },
        })
        cases.push({
          name: '图生图：参考图上传失败就报错（不偷用 1image.png）',
          pass: r.ok === false && /上传到 ComfyUI 失败/.test(String(r.error)),
          got: r.ok ? `ok:${r.data?.branch}` : String(r.error),
        })
        cases.push({
          name: '图生图：上传失败时 uploadImageToComfy 返回 null',
          pass: (await uploadImageToComfy({ serviceUrl: 'http://127.0.0.1:1' }, png)) === null,
        })
      }
      await rm(png, { force: true })
    }

    // MOSS 出口：引擎判定与快慢档（2026-12-08 19:40 加）
    cases.push({
      name: 'mossEngine：说「用 MOSS 画」走 moss，说「用 RedMix 画」仍是 krea2',
      pass: mossEngine('用 MOSS 画一只猫', {}) === 'moss' && mossEngine('用 RedMix 画一只猫', {}) === 'krea2',
      got: [mossEngine('用 MOSS 画一只猫', {}), mossEngine('用 RedMix 画一只猫', {})].join('/'),
    })
    cases.push({
      name: 'mossEngine：配置 draw.engine=moss 时默认就画 MOSS',
      pass: mossEngine('画一只猫', { engine: 'moss' }) === 'moss',
    })
    // 「用 MOSS 生成/出图」这类最自然的说法也要触发（2026-12-10 主人问出来的缺口）
    const mossPhrases = ['用MOSS生成一张图', '使用MOSS生成一张图', 'MOSS快档生成一张图', '用 moss 出图', '拿MOSS画', '用MOSS渲染', 'moss 底模画']
    const mossOk = mossPhrases.every((t) => mossEngine(t, {}) === 'moss')
    cases.push({
      name: 'mossEngine：用MOSS生成/出图/拿MOSS画/渲染 都触发；「moss 是一种植物」不触发',
      pass: mossOk && mossEngine('moss 是一种植物', {}) === 'krea2',
      got: [mossOk ? 'phrases-ok' : 'phrases-miss', mossEngine('moss 是一种植物', {})].join('/'),
    })
    cases.push({
      name: 'mossFast：v2 默认非快档（50 步），说「精修」也不降步',
      pass: mossFast('画一只猫', {}) === false && mossFast('用 MOSS 精修画一只猫', {}) === false && mossFast('画一只猫', { moss: { fast: true } }) === true,
      got: `${mossFast('画一只猫', {})}/${mossFast('用 MOSS 精修画一只猫', {})}`,
    })

    // 多图描述拆句（2026-12-08 19:35 加；2026-12-10 收紧）：
    // 旧判据把「要画几张」当「写了几段不同描述」，一句长提示词被拆成 8 段，
    // 每张只吃一句 → 主体/尺寸/光全丢（主人报「抽卡完全不按提示词」）。
    // 现在只认显式编号「第一张…第二张…」；光说数量不拆。
    {
      const two = splitMultiDraw('画两张：第一张穿红裙的少女，站在阳台上；第二张穿白裙的少女，坐在窗边看书。')
      cases.push({
        name: 'splitMultiDraw：显式编号两张拆成两条，且各带各的描述',
        pass:
          Array.isArray(two) &&
          two.length === 2 &&
          two[0].includes('红裙') &&
          two[1].startsWith('穿白裙') &&
          !two[1].includes('红裙'),
        got: JSON.stringify(two ?? null),
      })
      cases.push({
        name: 'splitMultiDraw：单张描述不拆',
        pass: splitMultiDraw('画一只猫坐在窗台上') === null,
        got: String(splitMultiDraw('画一只猫坐在窗台上')),
      })
      cases.push({
        name: 'splitMultiDraw：只有数量词的长描述 + count>1 不拆（2026-12-10 回归）',
        pass:
          splitMultiDraw('生成一张2K分辨率（2560x1440）的电影级画面。一位身经百战的女战士站在沙漠里，黑色战术护甲。', 3) === null,
      })
      cases.push({
        name: 'splitMultiDraw：只写「第二张」没有「第一张」不拆',
        pass: splitMultiDraw('画一张红裙少女。第二张白裙少女。', 2) === null,
      })
    }

    // 成片档（#出片 / 电影感）：只补用户没说的段，说了的不重复
    cases.push({
      name: 'cinematicPlan：普通请求不触发',
      pass: cinematicPlan('画一位银发少女在窗边看书', {})?.on === false,
    })
    const cpl = cinematicPlan('出片：一位穿白裙的少女坐在窗边，逆光', {})
    cases.push({
      name: 'cinematicPlan：说「出片」触发，且不重复用户已说的光/构图',
      pass:
        cpl.on === true &&
        cpl.steps === 30 &&
        cpl.cfg === 3.5 &&
        cpl.scheduler === 'sgm_uniform' &&
        cpl.extra.some((x) => x.includes('85mm')) &&
        !cpl.extra.some((x) => x.includes('柔和侧逆光')),
      got: JSON.stringify(cpl.extra),
    })
    cases.push({
      name: 'cinematicPlan：负向带反塑料词（只有精档 cfg3.5 才吃）',
      pass: cpl.negative.includes('塑料皮肤') && cpl.negative.includes('蜡像质感'),
    })
    cases.push({
      name: 'cinematicPlan：draw.cinematic.enabled=false 可整体关掉',
      pass: cinematicPlan('出片 一位少女', { cinematic: { enabled: false } }).on === false,
    })
    const rg = k2RefineGraph({}, { imageName: 'in.png', prompt: 'p', seed: 7 })
    const ks = rg['8'].inputs
    cases.push({
      name: 'k2RefineGraph：第 5 步起采、8 步、不加噪（只修细节不改构图）',
      pass: ks.start_at_step === 5 && ks.steps === 8 && ks.add_noise === 'disable' && ks.cfg === 1,
      got: JSON.stringify(ks),
    })
    cases.push({
      name: 'k2RefineGraph：输入图走 LoadImage，VAE 与 Lora 都是 K2 系',
      pass:
        rg['6'].inputs.image === 'in.png' &&
        /qwen_image_vae/.test(rg['3'].inputs.vae_name) &&
        /RealisticSnapshotKrea2V2/.test(rg['20'].inputs.lora_name),
    })

    // MOSS 原生双采：一采 latent → bicubic 1.5× → 从第 8 步接回 25 步
    const mTpl = {
      '1': { class_type: 'UNETLoader', inputs: { unet_name: 'm.safetensors', weight_dtype: 'default' } },
      '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'c.safetensors', type: 'moss_image' } },
      '3': { class_type: 'VAELoader', inputs: { vae_name: 'v.safetensors' } },
      '4': { class_type: 'CLIPTextEncode', inputs: { text: 'p', clip: ['2', 0] } },
      '5': { class_type: 'CLIPTextEncode', inputs: { text: 'n', clip: ['2', 0] } },
      '6': { class_type: 'EmptyFlux2LatentImage', inputs: { width: 832, height: 1216, batch_size: 1 } },
      '7': {
        class_type: 'KSampler',
        inputs: { seed: 1, steps: 25, cfg: 2.5, sampler_name: 'heunpp2', scheduler: 'linear_quadratic', denoise: 1, model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0] },
      },
      '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
      '9': { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'x' } },
    }
    const mwf = structuredClone(mTpl)
    const tp = applyMossSecondPass(mwf, { startAtStep: 8, steps: 25, scale: 1.5, seed: 3 })
    const wf2 = tp.ok ? mwf : null
    const pass2 = wf2 ? Object.values(wf2).find((n) => n.class_type === 'KSamplerAdvanced') : null
    cases.push({
      name: 'MOSS 双采：latent 1.5× bicubic + 从第 8 步接到 25 步（同模型链、不加噪改构图）',
      pass: Boolean(
        pass2 &&
          pass2.inputs.start_at_step === 8 &&
          pass2.inputs.end_at_step === 25 &&
          pass2.inputs.model[0] === '1' &&
          Object.values(wf2).some((n) => n.class_type === 'LatentUpscaleBy' && n.inputs.scale_by === 1.5 && n.inputs.upscale_method === 'bicubic'),
      ),
      got: JSON.stringify(pass2?.inputs ?? {}).slice(0, 160),
    })
    cases.push({
      name: 'MOSS 双采：解码节点改接二采，SaveImage 仍指同一个解码（可选锐化时才插节点）',
      pass: Boolean(wf2 && wf2['8'].inputs.samples[0] === tp.pass2Id && !tp.sharpenId),
    })

    // 风格 → 底模 自动路由（2026-12-08 23:2x 主人要「自动切换」）
    const routeCfg = { model: 'dirty', animeModel: 'base', guofengModel: 'sft', styleRoute: [
      { when: '动漫|二次元|动画|插图|轻小说|漫画', model: 'animeModel' },
      { when: '国风|古风|水墨|汉服|山水|国潮|宋制|唐制', model: 'guofengModel' },
      { when: '写实|照片|真人|实拍|摄影|cos|COS', model: 'model' },
    ] }
    cases.push({ name: 'routeMossModel：说动漫 → OneObsession-BASE', pass: routeMossModel('画个动漫少女', routeCfg)?.model === 'base' })
    cases.push({ name: 'routeMossModel：说国风水墨 → OneObsession-SFT', pass: routeMossModel('国风水墨山水', routeCfg)?.model === 'sft' })
    cases.push({ name: 'routeMossModel：说写实照片 → Dirty（默认写实档）', pass: routeMossModel('写实照片 一位少女', routeCfg)?.model === 'dirty' })
    cases.push({ name: 'routeMossModel：没风格词就不乱猜（返回 null，用 moss.model）', pass: routeMossModel('一只白猫坐在窗台', routeCfg) === null })

    // 指代词优先自己的角色（公共只兜底）2026-12-09
    cases.push({
      name: '指代词优先自己的角色，公共只兜底',
      pass: (() => {
        const list = [
          { name: '林月', path: 'a.png', owner: '', at: 900 },
          { name: '小南', path: 'b.png', owner: '10001', at: 100 },
        ]
        return pickCharacter('画这个角色', list, '10001')?.name === '小南' &&
          pickCharacter('画这个角色', list, '10002')?.name === '林月'
      })(),
    })
    // 脸库 owner 键 + “画我”回落（2026-12-09）
    cases.push({
      name: 'characterKeyOf：默认跨群共享，开开关才按会话隔离',
      pass:
        characterKeyOf({ draw: {} }, '10001', 'group:1') === '10001' &&
        characterKeyOf({ draw: { characterPerScope: true } }, '10001', 'group:1') === 'group:1::10001' &&
        characterKeyOf({ draw: { characterPerScope: true } }, '10001', '') === '10001',
    })
    cases.push({
      name: '「画我」识别（主人/群友同一句）',
      pass: wantsOwnFace('画我') && wantsOwnFace('画我自己，站在窗前') && !wantsOwnFace('画一只猫'),
    })
    // 角色卡：可见性 / 文本点名（2026-12-09）
    cases.push({
      name: '角色卡：公共卡兜底 / 自己的卡优先 / 别人看不见',
      pass: (() => {
        const cards = [
          { name: '林月', desc: '黑长直、冷感', owner: '', at: 1 },
          { name: '林月', desc: '我的私人版', owner: 'u1', at: 2 },
          { name: '小南', desc: '短发', owner: 'u2', at: 3 },
        ]
        return (
          findRoleCard(cards, '林月', 'u1')?.desc === '我的私人版' &&
          findRoleCard(cards, '林月', 'u3')?.desc === '黑长直、冷感' &&
          findRoleCard(cards, '小南', 'u1') === null &&
          findRoleCardByText(cards, '画林月站在窗边', 'u1')?.name === '林月'
        )
      })(),
    })
    // 原话优先：用户写得够细时不补随机脸（2026-12-11 主人问「会被覆盖吗」）
  cases.push({
    name: '原话够细时不补随机脸',
    pass:
      respectUserPrompt('写实人像：银发女性，冷感脸型，穿黑色机能夹克，雨夜街头，侧逆光', { draw: {} }) === true &&
      respectUserPrompt('画个少女', { draw: {} }) === false &&
      respectUserPrompt('写实人像：银发女性，冷感脸型，穿黑色机能夹克，雨夜街头，侧逆光', { draw: { respectUserPrompt: false } }) === false,
  })

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
  })()
}















/**
 * 让 ComfyUI 卸掉模型缓存、释放显存/内存。
 * 为什么要有：ComfyUI 0.47 的「动态显存加载」会把 Krea2(12.5GB)+TE(5GB) stage 到内存，
 * 连画几十张之后物理内存/显存都会顶满，电脑整机卡顿（2026-12-09 实测）。
 * 对应 ComfyUI 的 POST /free；不动队列、不删文件。
 */
export async function freeComfyMemory(cfg) {
  const base = String(cfg?.comfyui?.baseUrl ?? 'http://127.0.0.1:8188').replace(/\/+$/, '')
  try {
    const res = await fetch(`${base}/free`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
    })
    if (!res.ok) return { ok: false, reason: `ComfyUI 回了 ${res.status}` }
    return { ok: true, say: '显存清完了；下一张要重加载模型，第一张会慢十几秒。' }
  } catch (err) {
    return { ok: false, reason: `连不上 ComfyUI：${err?.message ?? err}` }
  }
}
