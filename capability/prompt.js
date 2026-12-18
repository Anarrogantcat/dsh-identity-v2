/**
 * 提示词组装：把「用户说的话」变成能喂给模型的 prompt。
 *
 * 这一层只做**文本处理**，不碰网络、不碰配置里的模型名。
 * 旧库把裁剪、翻译、角色词、画风词、组合词全揉在 draw.js 一个函数里，
 * 出了问题的表现是「不知道哪一步把词吃掉了」。这里拆成能逐步验的纯函数。
 *
 * 一条重要原则：**不许悄悄丢东西**。
 * 裁掉了多少、为什么裁，都要能说出来。旧库裁提示词时静默截断，
 * 结果用户说「画你穿红色裙子唱歌」最后裙子没了，谁也查不出来。
 *
 * ══════════════════════════════════════════════════════════════
 * 硬约束（方案 H1 / H2，改动前先读）：
 *
 *   H1 生图全链不依赖 LLM。
 *      有余额和没余额必须走同一条路。任何在这里调模型的想法都必须放弃 ——
 *      否则同一条命令在有/没余额时出两种结果，且无法复现。
 *
 *   H2 不把中文翻译成英文。
 *      Krea2 的文本端是 Qwen3-VL，原生中文。「回头笑」它读得懂；
 *      翻成 looking back with a smile 反而多一道失真。
 *      旧库 translate.js 的三道兜底最后都退回中文，那道工序白做。
 *
 * 英文只在三处出现，都不是翻译：
 *   ① 角色触发词   LoRA 训练用的 token，必须是英文原样
 *   ② 景别词       英文在训练数据里出现频率比中文高一个量级
 *   ③ 负面提示词   社区英文词表训练出来的
 * ══════════════════════════════════════════════════════════════
 */

/** ComfyUI / SD 系提示词的上限（token 换算按 4 字符≈1 token 粗估） */
export const DEFAULT_MAX_TOKENS = 225

/**
 * 景别词表 —— 唯一的规则表。
 *
 * 只有这四类。不做动作词表、不做场景词表：
 * Qwen 懂中文，手写词表会漏会误伤（旧库 18 条正则就是这么烂掉的）。
 */
export const FRAMING = Object.freeze([
  { keys: ['全身', '立绘', '全身像', 'full body'], en: 'full body shot' },
  { keys: ['半身', '上半身', '胸像', 'half body'], en: 'half body shot' },
  { keys: ['特写', '大头', '脸部特写', 'close-up', 'closeup'], en: 'close-up' },
  { keys: ['头像', 'portrait'], en: 'portrait' },
])

/**
 * 从文本里认景别。认不出返回空串 —— 认不出就不补，不许乱加。
 * @param {string} text
 * @returns {string}
 */
export function detectFraming(text) {
  const t = String(text ?? '').toLowerCase()
  if (!t) return ''
  for (const f of FRAMING) {
    if (f.keys.some((k) => t.includes(k.toLowerCase()))) return f.en
  }
  return ''
}

/**
 * 剥掉开头的祈使句（「画一张」「帮我画个」「来张」）。
 *
 * 只动开头，不改句子中间的任何一个字。
 * 旧库的 sanitizeDrawPrompt 也做这件事，但有 6 条正则叠加，
 * 其中一条会误伤句中的「画」字。这里只留必要的最短匹配。
 *
 * @param {string} text
 * @returns {{text:string, stripped:string[]}}
 */
export function stripCommand(text) {
  let s = String(text ?? '').trim()
  const stripped = []
  if (!s) return { text: '', stripped }

  // 前缀礼貌语 + 可选量词（「来一张」「给我一张」）
  // 注意：「来张头像」里的「来」和「张」要一起吃掉，否则会剩「张头像」。
  const polite = s.match(/^(帮我|给我|请|麻烦|能不能|可以|来)\s*(一\s*[张个幅]|一张|一个|张|幅)?\s*/)
  if (polite) {
    stripped.push(polite[0].trim())
    s = s.slice(polite[0].length)
  }

  // 「画一张 / 画个 / 生成一张 / 出图」
  const cmd = s.match(/^(画|绘制|生成|出图|整|做|来)\s*(一\s*[张个幅]|一张|一个|张|幅)?\s*/)
  if (cmd) {
    stripped.push(cmd[0].trim())
    s = s.slice(cmd[0].length)
  }

  // 残留的量词
  const q = s.match(/^(一\s*[张个幅]|一张|一个|张|个|幅)\s*/)
  if (q) {
    stripped.push(q[0].trim())
    s = s.slice(q[0].length)
  }

  // 开头的「的/个」
  s = s.replace(/^(的|个)\s*/, '').trim()

  // 「画你：…」「画我，…」——祈使句剥完会剩一个悬空主语「你：」，进画面词只是噪音。
  // 只在后面还跟了分隔符时才剥，且剥完不能变成空串（「画你」单独一句要去掉整个词就什么都不剩了）。
  const pronoun = s.match(/^(你|您|我|俺)\s*[:：,，]\s*/)
  if (pronoun) {
    const rest = s.slice(pronoun[0].length).trim()
    if (rest) {
      stripped.push(pronoun[0].trim())
      s = rest
    }
  }

  return { text: s, stripped }
}

/** 权重写法 */
const WEIGHT_RE = /^(.*?):\s*([\d.]+)$/


/**
 * 把提示词切成段。
 * 逗号（中英文）都算分隔符。
 *
 * @param {string} text
 * @returns {string[]}
 */
export function segments(text) {
  return String(text ?? '')
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * 解析一段的权重。没有权重算 1。
 * @param {string} seg
 * @returns {{text:string, weight:number, weighted:boolean}}
 */
export function parseWeight(seg) {
  const raw = String(seg ?? '').trim()
  // (xxx:1.2) 或 (xxx) 两种写法
  const wrapped = raw.match(/^\((.*)\)$/)
  if (wrapped) {
    const inner = wrapped[1].trim()
    const w = inner.match(WEIGHT_RE)
    if (w) {
      const n = Number(w[2])
      if (Number.isFinite(n)) return { text: w[1].trim(), weight: n, weighted: true }
    }
    // 裸括号是 SD 的 ×1.1 语法
    return { text: inner, weight: 1.1, weighted: true }
  }
  return { text: raw, weight: 1, weighted: false }
}

/** 把权重写回文本 */
export function formatWeight(text, weight) {
  const w = Number(weight)
  if (!Number.isFinite(w) || Math.abs(w - 1) < 0.001) return String(text)
  return `(${String(text)}:${Math.round(w * 100) / 100})`
}

/**
 * 按 token 预算裁剪，但**保留权重高的**。
 *
 * 旧库是从尾部砍，结果「唱」这种关键动作词因为排在后面被砍掉，
 * 而前面一大串外貌形容词全留着。这里改成按权重排序后保留，再还原原顺序。
 *
 * @param {string[]} segs
 * @param {{maxTokens?:number, charPerToken?:number, keepFirst?:number}} opts
 * @returns {{kept:string[], dropped:string[], tokens:number, truncated:boolean}}
 */
export function trimByBudget(segs, opts = {}) {
  const maxTokens = Number(opts.maxTokens) || DEFAULT_MAX_TOKENS
  const charPerToken = Number(opts.charPerToken) || 4
  const keepFirst = Number(opts.keepFirst) || 0
  const limitChars = maxTokens * charPerToken

  const list = Array.isArray(segs) ? segs.filter((s) => String(s ?? '').trim()) : []
  const cost = (s) => String(s).length

  let total = list.reduce((n, s) => n + cost(s) + 1, 0)
  if (total <= limitChars) {
    return { kept: list, dropped: [], tokens: Math.ceil(total / charPerToken), truncated: false }
  }

  // 前 keepFirst 段强制保留（通常是主体/动作词）
  const forced = list.slice(0, keepFirst)
  const rest = list.slice(keepFirst)

  // 其余按权重从高到低挑，直到预算满
  const scored = rest.map((s, i) => ({ s, i, w: parseWeight(s).weight }))
  scored.sort((a, b) => b.w - a.w || a.i - b.i)

  let budget = limitChars - forced.reduce((n, s) => n + cost(s) + 1, 0)
  const keepIdx = new Set()
  for (const item of scored) {
    const c = cost(item.s) + 1
    if (c <= budget) {
      keepIdx.add(item.i)
      budget -= c
    }
  }

  const kept = [...forced]
  const dropped = []
  rest.forEach((s, i) => {
    if (keepIdx.has(i)) kept.push(s)
    else dropped.push(s)
  })

  return {
    kept,
    dropped,
    tokens: Math.ceil(kept.reduce((n, s) => n + cost(s) + 1, 0) / charPerToken),
    truncated: dropped.length > 0,
  }
}

/**
 * 组装最终 prompt。
 *
 * 顺序（刻意设计）：
 *   1 subject  —— 主体与动作（用户最想表达的东西，权重最高）
 *   2 quality  —— 画质词
 *   3 style    —— 画风词
 *   4 lora     —— LoRA 触发词（已带权重）
 *   5 negative —— 单独返回，不混进正向
 *
 * @param {{
 *   text:string,
 *   quality?:string[],
 *   styleWords?:string[],
 *   triggers?:string[],
 *   negative?:string[],
 *   maxTokens?:number,
 *   keepFirst?:number,
 * }} input
 * @returns {{ok:boolean, data?:{prompt:string, negative:string, segments:string[],
 *           dropped:string[], tokens:number, truncated:boolean, warn:string}}}
 */
/* ---------------- 姿势写作规则（2026-12-09，依据 krea2-pose-tool 的实测） ---------------- */

// 规则 1：方位词放句首。放句中的「右手抬起…」会被模型左右镜像；
// 「画面右侧，右手…」这种句首方位才稳。
export function leadDirectionFix(text) {
  const m = String(text).match(/^([^，,。；;]{0,8}?)(?:的)?(右|左)(手|臂|腿|脚|肩|眼|脸)/)
  if (!m) return text
  if (/画面\s*(左|右)|镜头\s*(左|右)/.test(String(text).slice(0, 16))) return text
  return `画面${m[2]}侧，${m[2]}${m[3]}${String(text).slice(m[0].length)}`
}

const POSE_RE = /(坐|站|躺|跪|趴|蹲|靠|倚|抱|搂|扶|托|抬|举|伸|屈|曲|交叉|交叠|翘|二郎腿|侧身|背影|回眸|弯腰|俯身|仰头|低头)/
const COMPO_RE = /(全身|半身|特写|全景|远景|中景|近景|留白|构图|占画面|画面里)/
const MULTI_RE = /(双人|两人|两个人|三人|多人|一群|合影|她们|我们俩|行人|路人|人群|众人)/

// 规则 2/3/5/6：只写姿势会把人物画满画面；K2 全模板 CFG=1、负面词无效，
// 所以单人、留白、双腿等长这几条只能补进正向。返回要追加的段落。
export function poseGuides(text) {
  const t = String(text)
  if (!POSE_RE.test(t)) return []
  const out = []
  if (!/画面\s*(左|右)|镜头\s*(左|右)/.test(t)) out.push('方位以画面左右为准')
  if (!COMPO_RE.test(t)) out.push('人物完整可见，头顶与脚下留白')
  if (!MULTI_RE.test(t)) out.push('画面里只有一个人')
  if (/(腿|脚|膝|鞋)/.test(t)) out.push('双腿等长，脚掌朝向自然')
  return out
}

// 规则（2026-12-09）：材质词的自动正向守卫。
// 客户只写「黑丝」不写「哑光」时，4/8 步下容易出塑料反光；K2 负面词无效，
// 所以当出现了材质词、却没写哑光/无塑料时，补一句正向材质句。
const MATERIAL_RE = /(丝袜|连裤袜|黑丝|肉丝|尼龙|皮革|皮衣|皮裙|漆皮)/
const MATTE_RE = /(哑光|无反光|无塑料|雾面|磨砂|绒面)/

export function materialGuides(text) {
  const t = String(text)
  if (!MATERIAL_RE.test(t)) return []
  if (MATTE_RE.test(t)) return []
  if (/(漆皮|亮面|亮皮)/.test(t)) return ['材质哑光自然，避免塑料反光']
  if (/(丝袜|连裤袜|黑丝|肉丝|尼龙)/.test(t)) return ['丝袜呈哑光尼龙质感，透出自然肤色，没有塑料反光']
  return ['材质哑光自然，没有塑料反光']
}


/**
 * 脸不要每张都一样（2026-12-09 13:2x 主人问「出的图脸都差不多」）：
 * Krea2 同一底模 + 同一组写实 LoRA 时，脸会往同一个审美先验收敛（模型先验，不是 bug）。
 * 做法：每次出图按种子从池子里抽 2-3 个「脸的特征」拼进正向提示词——
 * 同 seed 抽到同一组（抽卡多张也一致），换 seed 就换一张脸。
 */
export const FACE_POOL = Object.freeze({
  // 2026-12-11 主人：稍微减少网红脸，增加明星脸/真实脸
  // 网红脸特征（瓜子脸/上挑眼/柳叶眉/小巧挺鼻/小 V 脸/明亮眼妆）各删或减一号，
  // 换成骨相、单眼皮、方圆脸、素颜感、电影感这类更接近真人/明星的选项。
  shape: ['鹅蛋脸', '圆润脸', '小方脸', '长鹅蛋脸', '短圆脸', '方圆脸', '偏长脸'],
  eyes: ['杏眼', '丹凤眼', '圆眼', '内双细长眼', '下垂眼', '单眼皮', '内双'],
  brow: ['细平眉', '微挑的眉', '浓眉', '野生眉', '略粗的眉'],
  nose: ['低鼻梁', '微翘鼻头', '直鼻梁', '鼻头微圆', '略宽鼻翼'],
  lips: ['薄唇', '微厚唇', '小嘴', '唇形自然', '略厚下唇'],
  age: ['19 岁', '22 岁', '26 岁', '28 岁', '30 岁', '34 岁'],
  bone: ['柔和骨相', '立体骨相', '明显下颌角', '高颅顶', '面部留白多'],
  eyeSize: ['大眼', '细长眼'],
  lipShape: ['微笑唇', '唇珠明显', '厚唇', '薄唇'],
  skin: ['白皙', '冷白', '蜜色', '自然肤色', '小麦色'],
  jaw: ['下颌线清晰', '高颧骨', '小巧下巴', '偏方下颌', '柔和下颌线'],
  eyeColor: ['深棕', '墨黑', '琥珀', '浅褐'],
  makeup: ['淡妆', '裸妆', '几乎素颜', '素颜感'],
  hair: ['黑长直', '齐肩内扣', '高马尾', '低盘发', '微卷长发', '短波波头', '半扎公主头'],
  vibe: ['清冷', '甜美', '御姐', '英气', '邻家', '厌世感', '高级脸', '电影感', '疏离感'],
})

/** 用种子做伪随机（同 seed 同结果，便于复现与抽卡一致）。 */
function seedPick(list, seed, salt) {
  let h = 2166136261
  const s = String(seed ?? '') + '|' + salt
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  // 末轮雪崩：只做 FNV 时，不同 salt 的模 4 结果会系统性同余（脸各项全撞成一个），必须打散
  h ^= h >>> 15
  h = Math.imul(h, 2246822507)
  h ^= h >>> 13
  h = Math.imul(h, 3266489909)
  h ^= h >>> 16
  return list[Math.abs(h) % list.length]
}

/**
 * 抽一组脸的特征。seed 不变 → 结果不变；seed 变 → 脸变。
 * style 可指定一个固定气质（如「御姐」），其余随机。
 */
export function faceVariation(seed, style = '') {
  const shape = seedPick(FACE_POOL.shape, seed, 'shape')
  const eyes = seedPick(FACE_POOL.eyes, seed, 'eyes')
  const brow = seedPick(FACE_POOL.brow, seed, 'brow')
  const nose = seedPick(FACE_POOL.nose, seed, 'nose')
  const lips = seedPick(FACE_POOL.lips, seed, 'lips')
  const age = seedPick(FACE_POOL.age, seed, 'age')
  const vibe = style && FACE_POOL.vibe.includes(style) ? style : seedPick(FACE_POOL.vibe, seed, 'vibe')
  const skin = seedPick(FACE_POOL.skin, seed, 'skin')
  const jaw = seedPick(FACE_POOL.jaw, seed, 'jaw')
  const eyeColor = seedPick(FACE_POOL.eyeColor, seed, 'eyeColor')
  const makeup = seedPick(FACE_POOL.makeup, seed, 'makeup')
  const hair = seedPick(FACE_POOL.hair, seed, 'hair')
  const bone = seedPick(FACE_POOL.bone, seed, 'bone')
  const eyeSize = seedPick(FACE_POOL.eyeSize, seed, 'eyeSize')
  const lipShape = seedPick(FACE_POOL.lipShape, seed, 'lipShape')
  return {
    shape, eyes, brow, nose, lips, age, vibe, skin, jaw, eyeColor, makeup, hair,
    text: `${age}，${skin}皮肤，${vibe}气质，${bone}，${shape}，${jaw}，${eyeSize}，${eyes}，${eyeColor}眼睛，${brow}，${nose}，${lipShape}，${makeup}`,
    hairText: hair,
  }
}

export function compose(input = {}) {
  const text = String(input.text ?? '').trim()
  if (!text) {
    return { ok: false, code: 'not_allowed', error: '提示词是空的' }
  }

  // 姿势写作规则：句首方位修正（可用 draw.poseRules=false 关掉，默认开）
  const posedText = input.poseRules === false ? text : leadDirectionFix(text)
  const posGuards = input.poseRules === false ? [] : poseGuides(posedText)
  const matGuards = input.materialRules === false ? [] : materialGuides(posedText)
  const main = segments(posedText)
  // 脸不要每张都一样：这句话没写脸型/五官/年龄/气质时，按 seed 补一组随机脸特征。
  // 同 seed 抽到同一组（抽卡多张一致、可复现）；换 seed 就换一张脸。faceVary=false 可关。
  const faceSaid = /(脸|五官|眼|眉|鼻|唇|嘴|\d+\s*岁|气质|长相|清冷|甜美|御姐|英气)/.test(posedText)
  const faceVary = input.faceVary === false || faceSaid ? null : faceVariation(input.seed, String(input.faceStyle ?? ''))
  const quality = (input.quality ?? []).filter(Boolean)
  const styleWords = (input.styleWords ?? []).filter(Boolean)
  const triggers = (input.triggers ?? []).filter(Boolean)
  // 正向约束词：Krea2 全模板 CFG=1，负向提示词不生效，只能把"要什么"写进正向
  const guardWords = (input.guardWords ?? []).filter(Boolean)

  // 去重（保留先出现的；权重高的位置不动）
  const seen = new Set()
  const uniq = (arr) => {
    const out = []
    for (const s of arr) {
      const k = String(s).toLowerCase()
      if (seen.has(k)) continue
      seen.add(k)
      out.push(s)
    }
    return out
  }

  // 主段落最先登记，避免后面的画质词把用户写的词挤掉
  // 脸的特征要**紧跟主体**（Krea2 越靠前权重越大；放最后拉不动脸，2026-12-09 实测）
  const hairSaid = /(发|马尾|盘发|辫|刘海|短发|长发|波波头|公主头)/.test(posedText)
  const faceText = faceVary ? `${faceVary.text}，${hairSaid ? '发型按描述' : `${faceVary.hairText}发型`}`.replace('发型按描述发型', '发型按描述') : ''
  const head = faceVary ? [main[0], faceText, ...main.slice(1)] : main
  const merged = [...uniq(head), ...uniq(quality), ...uniq(styleWords), ...uniq(triggers), ...uniq(guardWords), ...uniq(posGuards), ...uniq(matGuards)]

  const trimmed = trimByBudget(merged, {
    // 详细/长提示词（或调用方明确要求保留）绝不按 token 预算裁剪。
    maxTokens: input.preserveAll ? Number.MAX_SAFE_INTEGER : (input.maxTokens ?? DEFAULT_MAX_TOKENS),
    // 用户原话至少有前几段不许裁
    keepFirst: input.keepFirst ?? Math.min(main.length, 3),
  })

  const negative = (input.negative ?? []).filter(Boolean).join(', ')

  // 裁了就要说，不许静默
  const warn = trimmed.truncated
    ? `提示词超出预算，去掉了 ${trimmed.dropped.length} 段：${trimmed.dropped.slice(0, 3).join(' / ')}${trimmed.dropped.length > 3 ? ' …' : ''}`
    : ''

  return {
    ok: true,
    data: {
      prompt: trimmed.kept.join(', '),
      negative,
      segments: trimmed.kept,
      dropped: trimmed.dropped,
      tokens: trimmed.tokens,
      truncated: trimmed.truncated,
      warn,
    },
  }
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []

  // 切段：中英文逗号都认
  cases.push({
    name: '中英文逗号都能切',
    pass: segments('a, b，c').length === 3,
    got: String(segments('a, b，c').length),
  })
  cases.push({ name: '空段被丢掉', pass: segments('a,,b,  ,c').length === 3 })

  // 权重解析
  cases.push({ name: '解析 (x:1.2)', pass: parseWeight('(deepseek:1.2)').weight === 1.2 })
  cases.push({ name: '裸括号按 1.1', pass: parseWeight('(masterpiece)').weight === 1.1 })
  cases.push({ name: '无权重算 1', pass: parseWeight('1girl').weight === 1 })
  cases.push({ name: '权重写回', pass: formatWeight('x', 1.2) === '(x:1.2)' })
  cases.push({ name: '权重 1 不加括号', pass: formatWeight('x', 1) === 'x' })

  // 裁剪保留高权重（旧库会砍掉关键动作词）
  // 注意：预算按「字符数」算，maxTokens*charPerToken。60 段短词约 240 字符，
  // 想触发裁剪就得把预算压到它下面，否则测的是「不裁」。
  const many = Array.from({ length: 60 }, (_, i) => `词${i}`)
  many[55] = '(唱歌:1.5)' // 关键动作词排在很后面
  const t = trimByBudget(many, { maxTokens: 30, charPerToken: 4 }) // 预算 120 字符 < 约 240
  cases.push({ name: '超长时会裁', pass: t.truncated === true, got: `保留 ${t.kept.length} / ${many.length}` })
  cases.push({
    name: '关键高权重词不会被砍掉',
    pass: t.kept.includes('(唱歌:1.5)'),
    got: t.dropped.length + ' 段被裁',
  })
  cases.push({ name: '裁掉的能列出来', pass: Array.isArray(t.dropped) && t.dropped.length > 0 })

  // 前几段强制保留
  const t2 = trimByBudget(['画你', '(核心:1.5)', ...Array.from({ length: 80 }, (_, i) => `词${i}`)], {
    maxTokens: 40,
    charPerToken: 4,
    keepFirst: 2,
  })
  cases.push({
    name: '前 N 段强制保留',
    pass: t2.kept[0] === '画你' && t2.kept[1] === '(核心:1.5)',
    got: t2.kept.slice(0, 2).join(' / '),
  })

  // 不超预算就原样
  const t3 = trimByBudget(['a', 'b', 'c'], { maxTokens: 100 })
  cases.push({ name: '不超预算不裁', pass: t3.truncated === false && t3.kept.length === 3 })

  // 组装：空提示词要报错
  cases.push({ name: '空提示词明确报错', pass: compose({ text: '' }).ok === false })

  // 组装顺序：用户词在前
  const c1 = compose({ text: '画你唱歌', quality: ['masterpiece'], styleWords: ['photo'], triggers: ['deepseek'] })
  cases.push({
    name: '用户词在最前',
    pass: c1.data.segments[0] === '画你唱歌',
    got: c1.data.segments.slice(0, 2).join(' | '),
  })
  cases.push({
    name: '画质/画风/触发词按序在后',
    pass:
      c1.data.segments.includes('masterpiece') &&
      c1.data.segments.includes('photo') &&
      c1.data.segments.includes('deepseek'),
    got: c1.data.prompt,
  })

  // 去重
  const c2 = compose({ text: 'masterpiece, 画你', quality: ['masterpiece'], styleWords: ['画你'] })
  const dupCount = c2.data.segments.filter((s) => s === 'masterpiece').length
  cases.push({ name: '重复的词只留一个', pass: dupCount === 1, got: String(dupCount) })

  // negative 单独返回
  const c3 = compose({ text: '画你', negative: ['nsfw', 'lowres'] })
  cases.push({ name: 'negative 单独给', pass: c3.data.negative === 'nsfw, lowres' })
  cases.push({ name: 'negative 不混进正向', pass: !c3.data.prompt.includes('lowres') })

  // 正向约束词（Krea2 CFG=1 时负向无效，只能把"要什么"写进正向）
  const g1 = compose({
    text: '画你，白衬衫',
    styleWords: ['photo'],
    guardWords: ['肢体结构正确', '双手自然'],
  })
  cases.push({
    name: '约束词拼在正向末尾',
    pass:
      g1.data.prompt.endsWith('肢体结构正确, 双手自然') &&
      g1.data.segments[0] === '画你' &&
      g1.data.segments.indexOf('photo') < g1.data.segments.indexOf('肢体结构正确'),
    got: g1.data.prompt,
  })
  const g2 = compose({ text: '画你', guardWords: ['肢体结构正确', '肢体结构正确'] })
  cases.push({
    name: '约束词去重',
    pass: g2.data.segments.filter((s) => s === '肢体结构正确').length === 1,
    got: g2.data.prompt,
  })

  // 裁了必须警告（旧库静默截断）
  const longText = Array.from({ length: 200 }, (_, i) => `很长的一段描述${i}`).join(', ')
  const c4 = compose({ text: longText, maxTokens: 50 })
  cases.push({ name: '超预算有明确警告', pass: c4.data.truncated === true && Boolean(c4.data.warn) })
  cases.push({
    name: '警告里说了去掉几段',
    pass: /去掉了 \d+ 段/.test(c4.data.warn),
    got: c4.data.warn.slice(0, 40),
  })

  // token 估算合理
  const c5 = compose({ text: '画你' })
  cases.push({ name: 'token 估算不为 0', pass: c5.data.tokens > 0, got: String(c5.data.tokens) })

  /* ---------- 中文直通（方案 H1 / H2） ---------- */

  // H2：中文原句一个字都不能少
  {
    const raw = '鲸鱼娘在雪地里回头笑'
    const r = compose({ text: raw })
    cases.push({
      name: '中文原句完整保留（一字不改）',
      pass: r.data.prompt.includes(raw),
      got: r.data.prompt,
    })
  }

  // 指令词剥离：只剥开头
  cases.push({
    name: '「画一张xxx」剥成「xxx」',
    pass: stripCommand('画一张鲸鱼娘在雪地里').text === '鲸鱼娘在雪地里',
    got: stripCommand('画一张鲸鱼娘在雪地里').text,
  })
  cases.push({
    name: '「帮我画个」也剥',
    pass: stripCommand('帮我画个猫').text === '猫',
    got: stripCommand('帮我画个猫').text,
  })
  cases.push({
    name: '剥掉的词能列出来',
    pass: stripCommand('帮我画个猫').stripped.length > 0,
    got: stripCommand('帮我画个猫').stripped.join(' / '),
  })
  // 关键：不能误伤句中的「画」
  cases.push({
    name: '不动句子中间的「画」',
    pass: stripCommand('她在画架前面').text === '她在画架前面',
    got: stripCommand('她在画架前面').text,
  })
  // 2026-12-11：问「画你：…」时剥完剩「你：穿着…」，悬空主语进了画面词
  cases.push({
    name: '「画你：xxx」不留悬空的「你：」',
    pass: stripCommand('画你：穿着白色连衣裙站在海边礁石上').text === '穿着白色连衣裙站在海边礁石上',
    got: stripCommand('画你：穿着白色连衣裙站在海边礁石上').text,
  })
  cases.push({
    name: '「画我，xxx」同理',
    pass: stripCommand('画我，站在雨里的便利店门口').text === '站在雨里的便利店门口',
    got: stripCommand('画我，站在雨里的便利店门口').text,
  })
  cases.push({
    name: '只有「画你」时不剥成空串',
    pass: stripCommand('画你').text === '你',
    got: stripCommand('画你').text,
  })

  // 景别识别
  cases.push({ name: '全身 → full body shot', pass: detectFraming('画个全身') === 'full body shot' })
  cases.push({ name: '半身 → half body shot', pass: detectFraming('来个半身') === 'half body shot' })
  cases.push({ name: '特写 → close-up', pass: detectFraming('脸部特写') === 'close-up' })
  cases.push({ name: '头像 → portrait', pass: detectFraming('画个头像') === 'portrait' })
  // 关键：认不出就不补，不许乱加
  cases.push({
    name: '认不出景别时不加任何英文',
    pass: detectFraming('画只猫') === '',
    got: detectFraming('画只猫'),
  })

  // H1：不依赖 LLM —— 传一个会爆炸的假 LLM，验证从不被碰
  {
    const bomb = new Proxy(
      {},
      {
        get() {
          throw new Error('prompt.js 不许碰 LLM')
        },
      },
    )
    let touched = false
    try {
      // compose 根本不该有 llm 参数；传进去也不该被读
      compose({ text: '画你唱歌', llm: bomb })
    } catch (e) {
      touched = /不许碰 LLM/.test(String(e?.message))
    }
    cases.push({
      name: 'compose 不接触 LLM（H1）',
      pass: touched === false,
      got: touched ? '被摸到了' : '没碰',
    })
  }

  // 姿势写作规则（2026-12-09）
  cases.push({ name: '方位词移到句首', pass: leadDirectionFix('右手抬起，坐着') === '画面右侧，右手抬起，坐着' })
  cases.push({ name: '已经有画面左右就不再改', pass: leadDirectionFix('画面左侧，左手扶着栏杆') === '画面左侧，左手扶着栏杆' })
  cases.push({
    name: '只写姿势 → 自动补留白与单人',
    pass: (() => {
      const g = poseGuides('坐在沙发上')
      return g.includes('人物完整可见，头顶与脚下留白') && g.includes('画面里只有一个人')
    })(),
  })
  cases.push({ name: '非姿势描述不补', pass: poseGuides('一只白猫，窗台').length === 0 })
  cases.push({
    name: '有行人时不补「画面里只有一个人」',
    pass: (() => {
      const g = poseGuides('站在路边，伴有行人')
      return g.includes('方位以画面左右为准') && !g.join().includes('画面里只有一个人')
    })(),
  })
  cases.push({ name: 'poseRules=false 时整组关掉', pass: compose({ text: '坐在沙发上', poseRules: false, faceVary: false }).data.prompt === '坐在沙发上' })

  // 材质守卫（2026-12-09）
  cases.push({ name: '只写黑丝 → 补哑光材质句', pass: materialGuides('黑丝').join() === '丝袜呈哑光尼龙质感，透出自然肤色，没有塑料反光' })
  cases.push({ name: '已经写了哑光就不补', pass: materialGuides('黑丝，哑光尼龙').length === 0 })
  cases.push({ name: '非材质描述不补', pass: materialGuides('白色衬衫').length === 0 })
  cases.push({ name: '默认按 seed 补脸（同 seed 稳定、换 seed 变）', pass: (() => {
    const a = compose({ text: '一位少女', seed: 101 }).data.prompt
    const b = compose({ text: '一位少女', seed: 202 }).data.prompt
    return /气质，/.test(a) && /皮肤/.test(a) && a !== b && a === compose({ text: '一位少女', seed: 101 }).data.prompt
  })() })
  cases.push({ name: '说了脸型/五官就不乱补', pass: compose({ text: '一位鹅蛋脸的少女', seed: 101 }).data.prompt.startsWith('一位鹅蛋脸的少女') && !/气质，/.test(compose({ text: '一位鹅蛋脸的少女', seed: 101 }).data.prompt) })
  cases.push({ name: 'faceVary=false 可关', pass: !/气质，/.test(compose({ text: '一位少女', seed: 101, faceVary: false }).data.prompt) })
  cases.push({ name: 'materialRules=false 不补', pass: compose({ text: '黑丝', materialRules: false, faceVary: false }).data.prompt === '黑丝' })

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
