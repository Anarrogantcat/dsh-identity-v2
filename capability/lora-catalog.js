/**
 * LoRA 目录：把「本机 ComfyUI 真装了的」和「插件自带说明」合成一份清单。
 *
 * 为什么要它：旧插件有一套 #lora 清单卡（lib/card.js + lora-notes.json），
 * 新插件只做了文本命令。用户问「本地装了哪些 LoRA、能不能自动启用」——
 * 本地列表只有 ComfyUI 知道（/object_info 的 LoraLoader.lora_name），
 * 说明只有 assets/comfyui/lora-notes.json 有；两边对不上时不能说「没有」。
 *
 * 约定：
 *   - 有说明的按 lora-notes.json 顺序排（编号与说明稳定）；
 *   - 本机有、说明里没有的排在后面，标「未登记」，不丢；
 *   - ComfyUI 连不上时只用说明表，并如实带 localError。
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { readLocalLoraBook } from './loraIntake.js'

const NOTES_URL = new URL('../assets/comfyui/lora-notes.json', import.meta.url)
// 2026-12-09 的 87 支全压测结果（逐支实跑：有效 / 同图 / 秒回）
// 放 assets/comfyui/ 而不是 assets/data/：data/ 被 .gitignore 的 `data/` 规则忽略，
// 压测结论不跟仓库走 → sync-runtime 只同步 git 跟踪文件 → 运行时永远读不到（12-10 踩过）。
const PROBE_URL = new URL('../assets/comfyui/lora-probe.json', import.meta.url)

/** 读压测结果：name → {verdict, sec}；读不到就是空表（不抛） */
async function readProbe() {
  try {
    const raw = await readFile(fileURLToPath(PROBE_URL), 'utf8')
    const data = JSON.parse(raw)
    const map = new Map()
    for (const it of Array.isArray(data?.items) ? data.items : []) {
      if (it?.name) map.set(String(it.name), { verdict: String(it.verdict || ''), sec: Number(it.sec) || 0 })
    }
    return map
  } catch {
    return new Map()
  }
}

/** 读说明表；读不到返回空数组（不抛） */
export async function readNotes() {
  try {
    const raw = await readFile(fileURLToPath(NOTES_URL), 'utf8')
    const list = JSON.parse(raw)
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/** 把 notes/历史里的大小写别名归一到引擎名。 */
export function normalizeEngine(arch) {
  const a = String(arch ?? '').trim().toLowerCase()
  if (!a) return ''
  if (a === 'k2' || a === 'krea2' || a === 'krea 2') return 'krea2'
  if (a === 'moss' || a === 'flux2' || a === 'flux' || a === 'moss_image' || a === 'moss-image') return 'moss'
  if (a === 'qwen' || a === 'qwen-image') return 'qwen'
  return a
}

/** 某条 LoRA 能否挂到指定引擎（未知架构永远不自动放行；手动另由命令提示）。 */
export function engineAccepts(engine, arch) {
  const e = normalizeEngine(engine)
  const a = normalizeEngine(arch)
  if (!e) return false
  if (e === 'moss') return a === 'moss'
  return a === e
}

/** 问 ComfyUI 要本机 LoRA 名列表 */
export async function localLoraNames(baseUrl, timeoutMs = 5000) {
  const url = String(baseUrl || '').replace(/\/+$/, '')
  if (!url) return { ok: false, names: [], error: '没配 ComfyUI 地址' }
  try {
    const res = await fetch(url + '/object_info', { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return { ok: false, names: [], error: 'ComfyUI 回 ' + res.status }
    const info = await res.json()
    const names = info?.LoraLoader?.input?.required?.lora_name?.[0]
    if (!Array.isArray(names)) return { ok: false, names: [], error: 'LoraLoader 没有 lora_name 列表' }
    return { ok: true, names, error: null }
  } catch (err) {
    return { ok: false, names: [], error: err?.message || String(err) }
  }
}

/**
 * 合并清单。
 * @returns {Promise<{ok:boolean, entries:Array<{name,label,group,desc,arch,tracked}>, total:number|null, localOk:boolean, localError:string|null}>}
 */
export async function catalog(baseUrl) {
  const notes = await readNotes()
  const probe = await readProbe()
  const local = await localLoraNames(baseUrl)
  let localBook = { items: {} }
  try { localBook = await readLocalLoraBook() } catch { /* 本地登记坏了不阻塞内置清单 */ }

  const entries = []
  const seen = new Set()
  // ComfyUI 已实装清单是“文件是否还存在”的硬事实：本地可读时，已删除的 notes 条目不能再冒充可用 LoRA。
  // 离线时保留说明表兜底（面板/诊断仍能看历史说明，但 total=null 已表明读不到本机）。
  const localSet = local.ok ? new Set(local.names) : null
  for (const n of notes) {
    if (!n?.name || n.name === '__nsfw__') continue
    const name = String(n.name)
    if (localSet && !localSet.has(name)) continue
    seen.add(name)
    // 2026-12-19：旧 probe 是 12-09 按旧架构跑的（例如把 MOSS 条误当 Z-Image/K2）。
    // 新 notes 明确标了「待测 + 新日期」时，旧结论不得再覆盖它；NSS 的 同图/1s 旧误判即由此清除。
    const freshPending = n.probe === '待测' && String(n.probeAt || '') >= '2026-12-19'
    const pr = freshPending ? null : probe.get(name)
    const invalid = pr ? pr.verdict !== '有效' : n.invalid === true
    const ov = localBook.items?.[name] || null
    const ovRole = ov && ov.role && ov.role !== 'unknown' ? String(ov.role) : ''
    entries.push({
      name,
      label: String(n.label || name.replace(/\.safetensors$/, '')),
      group: String(n.group || '其它'),
      desc: String(n.desc || ''),
      arch: String((ov && ov.engine) || n.arch || ''),
      tracked: true,
      // 压测结论（有就带）：有效 / 同图 / 秒回
      probe: pr?.verdict ?? n.probe ?? null,
      invalid,
      role: ovRole || String(n.role || ''),
      subBase: String((ov && ov.subBase) || n.subBase || ''),
      triggers: [...new Set([...(Array.isArray(n.triggers) ? n.triggers.map(String) : []), ...(Array.isArray(ov?.triggers) ? ov.triggers.map(String) : [])])],
      helperPrompts: [...new Set([...(Array.isArray(n.helperPrompts) ? n.helperPrompts.map(String) : []), ...(Array.isArray(ov?.helperPrompts) ? ov.helperPrompts.map(String) : [])])],
      suggestedStrength: Number.isFinite(Number(ov?.suggestedStrength)) ? Number(ov.suggestedStrength) : (Number.isFinite(Number(n.suggestedStrength)) ? Number(n.suggestedStrength) : null),
      noAccel: typeof ov?.noAccel === 'boolean' ? ov.noAccel : n.noAccel === true,
      tested: ov ? ov.status === 'tested' || ov.tested === true : (n.tested === true || (!freshPending && n.probe === '有效')),
      status: ov?.status || (n.probe === '有效' || n.tested === true ? 'tested' : (n.invalid === true ? 'rejected' : (n.probe === '待测' ? 'pending' : 'notes'))),
      steps: Number.isFinite(Number(ov?.steps)) ? Number(ov.steps) : (Number.isFinite(Number(n.steps)) ? Number(n.steps) : null),
      source: ov?.source || null,
    })
  }

  // 本地新登记（不在内置 notes 里的）也先进清单，标「本地新登记」；扫描后不需要重启 ComfyUI。
  for (const [name, ov] of Object.entries(localBook.items || {})) {
    if (seen.has(name) || !ov) continue
    if (localSet && !localSet.has(name)) continue
    seen.add(name)
    entries.push({
      name,
      label: String(ov.label || name.replace(/\.safetensors$/, '')),
      group: '本地新登记',
      desc: String(ov.sourceDesc || `本地扫描：${ov.engine || '?'}/${ov.role || '?'}${ov.triggers?.length ? '；触发词 ' + ov.triggers.join(' ') : ''}；${ov.status === 'tested' ? '已采用' : ov.status === 'rejected' ? '已拒绝' : '待验收'}`),
      arch: String(ov.engine || ''),
      tracked: true,
      probe: null,
      invalid: false,
      role: String(ov.role || ''),
      subBase: String(ov.subBase || ''),
      triggers: Array.isArray(ov.triggers) ? ov.triggers.map(String) : [],
      helperPrompts: Array.isArray(ov.helperPrompts) ? ov.helperPrompts.map(String) : [],
      suggestedStrength: Number.isFinite(Number(ov.suggestedStrength)) ? Number(ov.suggestedStrength) : null,
      noAccel: ov.noAccel === true,
      tested: ov.status === 'tested' || ov.tested === true,
      status: ov.status || 'pending',
      steps: Number.isFinite(Number(ov.steps)) ? Number(ov.steps) : null,
      source: ov.source || null,
    })
  }

  if (local.ok) {
    const untracked = local.names
      .filter((name) => !seen.has(name))
      .map((name) => ({
        name,
        label: name.replace(/\.safetensors$/, ''),
        group: '未登记',
        // 未登记也要有压测结论：能用的先说能用，挂了的不让人白试一次
        desc: probe.has(name)
          ? `本机有，说明还没写（12-09 实测：${probe.get(name).verdict}，${probe.get(name).sec}s）`
          : '本机有，说明还没写',
        arch: '',
        tracked: false,
        probe: probe.get(name)?.verdict ?? null,
        invalid: probe.has(name) ? probe.get(name).verdict !== '有效' : false,
        role: '', subBase: '', triggers: [], helperPrompts: [],
        suggestedStrength: null, noAccel: false, tested: false,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
    entries.push(...untracked)
  }

  return {
    ok: entries.length > 0,
    entries,
    total: local.ok ? local.names.length : null,
    localOk: local.ok,
    localError: local.error || null,
  }
}

/** 找一条：先按序号（1 起），再按名字/label 包含 */
export function pick(entries, arg) {
  const list = Array.isArray(entries) ? entries : []
  const m = String(arg ?? '').trim().match(/^(\d+)$/)
  if (m) return list[Number(m[1]) - 1] || null
  const key = String(arg ?? '').trim().toLowerCase()
  if (!key) return null
  return list.find((e) => e.name.toLowerCase().includes(key) || String(e.label).toLowerCase().includes(key)) || null
}

/* ---------------- 冲突检测 ----------------
 * 为什么要它：LoRA 不是「越多越好」。胸部/臀线/体态这类同属「身体形状」，
 * 两条一起挂会互相拉扯；写实和动漫是互斥画风；两档细节/放大同时开也只会
 * 越叠越糊。用户在 #lora 叠的时候就要拦住，不能等出图才发现走形。
 *
 * 分两级：
 *   hard —— 同一类（身体/画风/角色/文本融合）出现两条以上：拒绝保存；
 *   soft —— 不同但会互相稀释（细节+超写实、两档放大）：保存但提醒。
 */

const TAGS = [
  { tag: 'body', re: /胸|臀|体态|身材|身形|腿|腰|腹|bust|breast|butt|hip|body|thigh|waist/i, label: '身体形状' },
  { tag: 'real', re: /写实|真实|超写实|real|photoreal|photography|snapshot|hyperreal/i, label: '写实画风' },
  { tag: 'anime', re: /动漫|二次元|anime|卡通|chibi|画风/i, label: '动漫画风' },
  { tag: 'upscale', re: /细节|放大|超分|detail|upscal|sharpen|sharp/i, label: '细节/放大' },
  { tag: 'character', re: /角色|character|aigirls|大肥鱼|鲸鱼|persona|本鱼/i, label: '角色' },
  { tag: 'text', re: /textfusion|文本融合|t5|文本/i, label: '文本融合' },
]

// 主人 2026-12-08 纠正：身材类（胸/臀/体态）本来就能共存，默认组里就在用。
// 只有「两个角色抢主体」「写实 vs 动漫」「同一条重复」才算真冲突。
const HARD_TAGS = new Set(['character'])

/** 给一条 LoRA 打标签（name/label/desc 都看） */
export function classify(item, entries = null) {
  const name = String(item?.name ?? '')
  const e = entries?.find?.((x) => x.name === name) ?? null
  const text = [name, e?.label ?? item?.label ?? '', e?.desc ?? item?.desc ?? ''].join(' ')
  return TAGS.filter((t) => t.re.test(text)).map((t) => t.tag)
}

/**
 * 查冲突。
 * @param {Array<{name:string,strength?:number}>} items 当前会一起挂的 LoRA
 * @param {Array} entries catalog 条目（用于取 label/desc）
 * @returns {{hard:Array<{a:string,b:string,tag:string,reason:string}>, soft:Array<{a:string,b:string,tag:string,reason:string}>}}
 */
export function checkConflicts(items, entries = null) {
  const list = (Array.isArray(items) ? items : []).filter((x) => x && x.name)
  const hard = []
  const soft = []
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const ta = new Set(classify(list[i], entries))
      const tb = new Set(classify(list[j], entries))
      const common = TAGS.filter((t) => ta.has(t.tag) && tb.has(t.tag))
      for (const t of common) {
        const pair = {
          a: list[i].name,
          b: list[j].name,
          tag: t.tag,
          reason: HARD_TAGS.has(t.tag) ? `${t.label}类只能留一条` : `${t.label}类可以共存，注意总强度别叠过头`,
        }
        if (HARD_TAGS.has(t.tag)) hard.push(pair)
        else soft.push(pair)
      }
      // 同一条重复：真冲突
      if (list[i].name === list[j].name) {
        hard.push({ a: list[i].name, b: list[j].name, tag: 'duplicate', reason: '同一条 LoRA 重复了' })
      }
      // 写实 vs 动漫：直接互斥，算 hard
      if ((ta.has('real') && tb.has('anime')) || (ta.has('anime') && tb.has('real'))) {
        hard.push({ a: list[i].name, b: list[j].name, tag: 'style', reason: '写实和动漫是互斥画风' })
      }
    }
  }
  return { hard, soft }
}

/**
 * 按提示词/自然语言自动挑 LoRA。
 * @param {string} text 用户的画图描述
 * @param {Array<{when:string,lora:string,strength?:number}>} rules 规则表（when 是正则，lora 是文件名或 label）
 * @param {Array} entries catalog 条目
 * @returns {Array<{name:string,strength:number,from:'auto'}>}
 */
/* ---------------- 意图表：自然语言 → 说明表条目 ----------------
 * 2026-12-10 主人问「能不能按用户/群友一句话自动启用 LoRA」。
 * 规则表（draw.loraRules）只认手写正则，群友不会照那套说法讲话；
 * 这一层放「俗话 → 说明表 label」的语义表：命中就按压实测有效的条目自动挂，
 * 强度取保守值。角色类不进来（角色互斥，仍只走规则/点名）。
 */
const CATALOG_INTENTS = [
  { re: /超写实|毛孔|皮肤质感|超清晰|细节拉满|最像照片|照片级/i, label: '超写实 v6', strength: 0.5, why: '要超写实/毛孔级质感' },
  // 「超写实」里也含「写实」：泛写实这条用负向断言避开，别把超写实挤掉
  { re: /(?<!超)写实|真实感|照片感|真人感|快照|像照片|实拍感/i, label: '写实快照 V2', strength: 0.5, why: '要写实照片感' },
  { re: /写实摄影|摄影质感|照片级光影|photoreal/i, label: 'photoreal epoch 10e9', strength: 0.4, why: '要写实摄影/照片级光影' },
  { re: /写实引擎|真实光影|真实光线|摄影质感|实拍质感/i, label: '写实引擎 v3.1', strength: 0.4, why: '要写实引擎/真实光影' },
  { re: /硬光|高对比|光线硬|硬核|打光硬/i, label: '硬核写实 LITE', strength: 0.4, why: '要硬光/高对比' },
  { re: /质感母版|大师质感|质感升级|质感好/i, label: '质感母版 v5.1', strength: 0.5, why: '要质感母版' },
  { re: /平涂|赛璐璐|动漫|二次元|卡通|番剧|日漫/i, label: '平涂动漫', strength: 0.6, why: '要平涂动漫' },
  { re: /电影|电影感|大片|影视感|cinematic/i, label: 'zy Cinematic Shot K2', strength: 0.4, why: '要电影感' },
  { re: /机能|赛博|科技风|街头|机械感|urban/i, label: 'urbantechwear', strength: 0.5, why: '要机能/赛博风' },
  { re: /古风|汉服|国潮|旗袍|古装|唐宋|仕女|国风/i, label: 'yijinggufeng', strength: 0.5, why: '要古风/汉服' },
  { re: /长发|头发更长|及腰|长卷发/i, label: '发长', strength: 0.6, why: '要长发' },
  // 「画背影」是主体的背面，不是这个「背后视角」LoRA（那条是拍胸口视角），所以只认明确视角说法
  { re: /背后视角|背面视角|后视|从背后拍|背后机位|from behind/i, label: '背后视角 · 胸部', strength: 0.5, why: '要背后视角' },
  { re: /丰满|巨乳|大胸|上围傲人/i, label: '胸部尺寸', strength: 0.4, why: '要胸部尺寸' },
  /* ---------------- NSFW：2026-12-11 主人要求「不设限制、按说法自动挂」 ----------------
   * 只在说了具体动作/身体时才挂，纯艺术裸像不碰（避免每张都糊一条 NSFW 上去）。
   */
  { re: /裸体|全裸|一丝不挂|光着身子|脱光|不穿衣服|nude/i, label: 'krea2 nud3', strength: 0.5, why: '要裸体' },
  { re: /自慰|手淫|抠弄|摸自己|masturbat/i, label: 'HMMasturbationV1', strength: 0.6, why: '要自慰动作' },
  { re: /做爱|性交|交合|性爱|抽插|插入|sex position/i, label: 'krea2 sex positions v1', strength: 0.6, why: '要性交/体位' },
  { re: /口交|深喉|吹箫|含住|deepthroat/i, label: 'POV/侧位 深喉', strength: 0.6, why: '要口交/深喉' },
  { re: /骑乘|女上位|骑上去|观音坐莲|cowgirl/i, label: '骑乘场景（MOSS 训）', strength: 0.6, why: '要骑乘' },
  { re: /尼尔森|反向骑乘|抱起来操|full ?nelson/i, label: '全尼尔森 / 反向骑乘', strength: 0.6, why: '要全尼尔森/反向骑乘' },
  { re: /透明衣|湿衣|湿透|透出来/i, label: '透明衣（K2）', strength: 0.5, why: '要透明衣/湿衣' },
  { re: /潮湿|湿漉漉|水光|湿润|wetness/i, label: 'wetness krea2 loraholic', strength: 0.45, why: '要潮湿/水光' },
  { re: /后庭|肛门|菊穴|anal/i, label: 'a-holes（局部）', strength: 0.5, why: '要后庭局部（明确说了才挂）' },
]

/**
 * 按一句话挑 LoRA（语义表 + 说明表）。
 * @param {string} text
 * @param {Array} entries catalog 条目（带 arch/invalid/probe）
 * @returns {Array<{name,strength,from:'intent',why:string}>}
 */
export function resolveIntents(text, entries = []) {
  const s = String(text ?? '')
  const list = Array.isArray(entries) ? entries : []
  const out = []
  for (const it of CATALOG_INTENTS) {
    if (!it.re.test(s)) continue
    const e = list.find((x) => x && x.label === it.label)
    if (!e) continue
    // 底模是 K2；别的架构挂上去要么无效要么画坏
    if (e.arch !== 'krea2') continue
    // 压实测同图/秒回的不自动挂：挂了也等于没装，还会占额度
    if (e.invalid === true) continue
    if (out.some((x) => x.name === e.name)) continue
    out.push({ name: e.name, strength: it.strength, from: 'intent', why: it.why })
  }
  return out
}

export function resolveAuto(text, rules = [], entries = []) {
  const s = String(text ?? '')
  const out = []
  for (const r of Array.isArray(rules) ? rules : []) {
    if (!r || !r.when || !r.lora) continue
    let hit = false
    try {
      hit = new RegExp(String(r.when), 'i').test(s)
    } catch {
      hit = s.includes(String(r.when))
    }
    if (!hit) continue
    const e = (Array.isArray(entries) ? entries : []).find(
      (x) => x && (x.name === r.lora || x.label === r.lora),
    )
    if (!e || e.arch !== 'krea2') continue
    if (out.some((x) => x.name === e.name)) continue
    out.push({ name: e.name, strength: Number(r.strength) > 0 ? Number(r.strength) : 0.5, from: 'auto' })
  }
  return out
}
