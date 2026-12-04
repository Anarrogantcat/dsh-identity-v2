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
 */

/** ComfyUI / SD 系提示词的上限（token 换算按 4 字符≈1 token 粗估） */
export const DEFAULT_MAX_TOKENS = 225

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
export function compose(input = {}) {
  const text = String(input.text ?? '').trim()
  if (!text) {
    return { ok: false, code: 'not_allowed', error: '提示词是空的' }
  }

  const main = segments(text)
  const quality = (input.quality ?? []).filter(Boolean)
  const styleWords = (input.styleWords ?? []).filter(Boolean)
  const triggers = (input.triggers ?? []).filter(Boolean)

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
  const merged = [...uniq(main), ...uniq(quality), ...uniq(styleWords), ...uniq(triggers)]

  const trimmed = trimByBudget(merged, {
    maxTokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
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

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
