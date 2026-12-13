/**
 * 权重与参数表：所有会调的旋钮集中在这。
 *
 * 为什么单独一个文件：方案 §7.5 说「参数拍错了概率高」，
 * 集中在一处才能热调，不用翻代码。
 *
 * 这一层不认识任何业务状态，只提供**算好的数字**。
 */

/* ---------------- 情绪 ---------------- */

/** 七情 */
export const SEVEN = Object.freeze(['joy', 'anger', 'sorrow', 'fear', 'love', 'disgust', 'desire'])

/** 需求（不是情绪，但同样是状态） */
export const NEEDS = Object.freeze(['social', 'rest', 'curiosity'])

/** 正向 / 负向维度（valence 用） */
export const POSITIVE = Object.freeze(['joy', 'love', 'desire'])
export const NEGATIVE = Object.freeze(['anger', 'sorrow', 'fear', 'disgust'])

/** 对立维度：一边涨，对家按比例退（避免「既开心又难过」同时拉满） */
export const OPPOSITE = Object.freeze({
  joy: 'sorrow',
  sorrow: 'joy',
  anger: 'fear',
  fear: 'anger',
  love: 'disgust',
  disgust: 'love',
  desire: 'disgust',
})

/** 自然回落半衰（小时）：负面留得久 */
export const HALF_LIFE_HOURS = Object.freeze({
  joy: 12,
  anger: 24,
  sorrow: 24,
  fear: 24,
  love: 12,
  disgust: 24,
  desire: 12,
})

/** 单次事件增量上限（防一次炸） */
export const EVENT_CAP = 0.15

/** 同类事件连续触发，增量 ×0.7^n */
export const REPEAT_DECAY = 0.7

/** 道歉让 anger / sorrow 降 30% */
export const APOLOGY_DISCOUNT = 0.3

/** 冷启动基线：七维各 0.3（平静偏正面），不是 0 也不是全高 */
export const BASELINE = 0.3

/* ---------------- 角色权重（旧库 ROLE_W 搬来） ---------------- */

export const ROLE_WEIGHT = Object.freeze({
  owner: 1.2,
  familiar: 1.0,
  stranger: 0.8,
  self: 0.6,
})

/* ---------------- 人格提取权重（方案 §4.3） ---------------- */

/**
 * raw = base × 情绪 × 关系 × 重复 × 时间
 * 先算 raw，raw < 0.15 → 丢弃，再 clamp(0.15, 1.0, raw)
 * 注意顺序：先判丢弃后夹取，否则丢弃条件形同虚设
 */
export const TRAIT_BASE = Object.freeze({
  think: 0.7,
  act: 0.8,
  chat: 0.5,
  read: 0.4,
  watch: 0.3,
})

export const TRAIT_RELATION = Object.freeze({
  owner: 1.0,
  familiar: 0.8,
  stranger: 0.25,
})

export const TRAIT_DROP_BELOW = 0.15
export const TRAIT_CLAMP_MIN = 0.15
export const TRAIT_CLAMP_MAX = 1.0

/* ---------------- 记忆（方案 §4.2） ---------------- */

export const MEMORY = Object.freeze({
  maxItems: 1200,
  pruneTo: 1100,
  baseHalfLifeDays: 30,
  emotionHalfLifeDays: 7,
  dormantAfterDays: 90,
  // score = importance*0.5 + recency*0.3 + hitsBoost*0.2
  wImportance: 0.5,
  wRecency: 0.3,
  wHits: 0.2,
  protectImportance: 0.8,
  protectNewDays: 30,
})

/** importance 的组成（方案 §4.2，0~1，不许模型随口给） */
export const IMPORTANCE = Object.freeze({
  base: 0.4,
  withEmotion: 0.2,
  aboutOwner: 0.2,
  hasFact: 0.1,
  wasReplied: 0.1,
})

/* ---------------- 意图（方案 §4.6） ---------------- */

export const INTENT = Object.freeze({
  softCap: 0.25, // 软信号最多 1/4 机会插话（原 0.5：主人一说话就刷屏）
  groupBanterP: 0.18, // 群里别人在闲聊时的接话率（不 @ 也偶尔搭一句；0 = 恢复「不叫就不说」）
  cooldownMs: 120_000, // 同一 peer 插话后 120 秒内不再软信号插
  bondBoost: Object.freeze({ owner: 1.0, familiar: 0.8, stranger: 0.4 }),
})

/* ---------------- 回复（方案 §4.7） ---------------- */

export const REPLY = Object.freeze({
  identicalRatio: 0.85, // 相似度 ≥ 0.85 算太像（原 0.75：短句几乎必判重 → 三次后自我禁言）
  headSameChars: 8, // 或开头 8 个字完全相同
  compareRecent: 20, // 比本 peer 最近 20 条自己说的话
})

/* ---------------- 超时预算（方案 §3.6.6.1） ---------------- */

export const BUDGET_MS = Object.freeze({
  total: 25_000,
  intent: 3_000,
  assemble: 1_000,
  model: 15_000,
  send: 2_000,
  reserve: 4_000,
})

/* ---------------- 计算函数 ---------------- */

/**
 * 半衰衰减：value × 0.5^(elapsed/halfLife)
 * @param {number} value
 * @param {number} elapsedMs
 * @param {number} halfLifeHours
 */
export function decayed(value, elapsedMs, halfLifeHours) {
  const v = Number(value)
  if (!Number.isFinite(v) || v <= 0) return 0
  const hl = Number(halfLifeHours)
  if (!Number.isFinite(hl) || hl <= 0) return v
  const elapsedH = Math.max(0, Number(elapsedMs) || 0) / 3_600_000
  return v * Math.pow(0.5, elapsedH / hl)
}

/**
 * valence：(正向三维之和 − 负向四维之和) / 4，夹到 -1~+1
 * 旧方案把 curiosity 归 desire，这里同样处理。
 */
export function valenceOf(seven = {}) {
  const p = POSITIVE.reduce((n, k) => n + clamp01(seven[k]), 0)
  const n = NEGATIVE.reduce((s, k) => s + clamp01(seven[k]), 0)
  const v = (p - n) / 4
  return Math.max(-1, Math.min(1, Number(v.toFixed(3))))
}

/**
 * 情绪系数 = 1 + |valence|（0~2）
 * 大悲和大喜一样重，只是方向不同。
 */
export function emotionFactorOf(seven = {}) {
  return Number((1 + Math.abs(valenceOf(seven))).toFixed(3))
}

/**
 * 重复系数 = min(2.0, 1 + log2(n))
 * n=1 → 1.0；n=5 → 2.0（3.32 被夹住）
 */
export function repeatFactor(n) {
  const k = Math.max(1, Number(n) || 1)
  return Math.min(2.0, 1 + Math.log2(k))
}

/** 时间系数：回看时 0.9^天数，下限 0.3 */
export function timeFactor(days) {
  const d = Math.max(0, Number(days) || 0)
  return Math.max(0.3, Math.pow(0.9, d))
}

/**
 * 人格权重 raw（未夹取）
 * @param {{source:string, seven:object, relation:string, count:number, days:number}} p
 */
export function traitRaw({ source = 'chat', seven = {}, relation = 'stranger', count = 1, days = 0 } = {}) {
  const base = TRAIT_BASE[source] ?? TRAIT_BASE.chat
  const emo = emotionFactorOf(seven)
  const rel = TRAIT_RELATION[relation] ?? TRAIT_RELATION.stranger
  const rep = repeatFactor(count)
  const tim = timeFactor(days)
  return Number((base * emo * rel * rep * tim).toFixed(4))
}

/**
 * 人格权重：先判丢弃，再夹取。顺序不能反。
 * @returns {{drop:boolean, w:number, raw:number}}
 */
export function traitWeight(p) {
  const raw = traitRaw(p)
  if (raw < TRAIT_DROP_BELOW) return { drop: true, w: 0, raw }
  const w = Math.max(TRAIT_CLAMP_MIN, Math.min(TRAIT_CLAMP_MAX, raw))
  return { drop: false, w: Number(w.toFixed(4)), raw }
}

/**
 * 记忆加权分（方案 §4.2）
 * score = importance*0.5 + recency*0.3 + hitsBoost*0.2
 */
export function memoryScore({ importance = 0, days = 0, halfLifeDays = 30, hits = 0 } = {}) {
  const recency = Math.pow(0.5, Math.max(0, days) / Math.max(1, halfLifeDays))
  const hitsBoost = Math.min(1, Math.log2(1 + Math.max(0, hits)) / 3)
  const s =
    clamp01(importance) * MEMORY.wImportance +
    recency * MEMORY.wRecency +
    hitsBoost * MEMORY.wHits
  return Number(s.toFixed(4))
}

/**
 * 插话概率 = clamp(0, 0.5, moodBoost × bondBoost)
 * moodBoost = 0.5 + 0.5 × (desire + joy)/2
 */
export function insertProbability({ seven = {}, relation = 'stranger' } = {}) {
  const desire = clamp01(seven.desire)
  const joy = clamp01(seven.joy)
  const moodBoost = 0.5 + 0.5 * ((desire + joy) / 2)
  const bondBoost = INTENT.bondBoost[relation] ?? INTENT.bondBoost.stranger
  const p = Math.max(0, Math.min(INTENT.softCap, moodBoost * bondBoost))
  return Number(p.toFixed(4))
}

/** 夹到 0~1 */
export function clamp01(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(1, n))
}

/**
 * 字符二元组 Jaccard 相似度（防复读用，方案 §4.7）
 */
export function similarity(a, b) {
  const s1 = normalizeForSim(a)
  const s2 = normalizeForSim(b)
  if (!s1 || !s2) return s1 === s2 ? 1 : 0
  if (s1 === s2) return 1
  const grams = (s) => {
    const out = new Set()
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2))
    return out
  }
  const g1 = grams(s1)
  const g2 = grams(s2)
  let inter = 0
  for (const g of g1) if (g2.has(g)) inter++
  const union = g1.size + g2.size - inter
  return union === 0 ? 0 : Number((inter / union).toFixed(4))
}

function normalizeForSim(s) {
  return String(s ?? '')
    .replace(/[\s，。！？、,.!?;；:："'"'（）()【】\[\]]/g, '')
    .toLowerCase()
}

/** 自检：几个已知数算对没 */
export function selfTest() {
  const cases = []

  // 重复系数：1+log2(5)=3.32 会被夹到 2.0（方案里那个算错的例子）
  cases.push({ name: 'repeatFactor(5)=2.0（夹住）', pass: repeatFactor(5) === 2.0, got: repeatFactor(5) })
  cases.push({ name: 'repeatFactor(1)=1.0', pass: repeatFactor(1) === 1.0 })

  // 陌生人单次 → 0.5×1×0.25×1×1 = 0.125 → 丢弃
  const one = traitWeight({ source: 'chat', seven: {}, relation: 'stranger', count: 1, days: 0 })
  cases.push({ name: '陌生人单次 0.125 被丢弃', pass: one.drop === true, got: one.raw })

  // 同一人五次 → 0.5×1×0.25×2.0 = 0.25 → 过关
  const five = traitWeight({ source: 'chat', seven: {}, relation: 'stranger', count: 5, days: 0 })
  cases.push({ name: '同一人五次 0.25 过关', pass: five.drop === false && five.w === 0.25, got: five.w })

  // 主人第一次就 0.5
  const owner = traitWeight({ source: 'chat', seven: {}, relation: 'owner', count: 1, days: 0 })
  cases.push({ name: '主人第一次 0.5', pass: Math.abs(owner.raw - 0.5) < 1e-6, got: owner.raw })

  // valence：joy 0.9 / anger 0.1 → (0.9-0.1)/4 = 0.2
  const v1 = valenceOf({ joy: 0.9, anger: 0.1 })
  cases.push({ name: 'valence joy0.9/anger0.1 = 0.2', pass: Math.abs(v1 - 0.2) < 1e-6, got: v1 })

  // joy 0.2 / anger 0.9 → (0.2-0.9)/4 = -0.175
  const v2 = valenceOf({ joy: 0.2, anger: 0.9 })
  cases.push({ name: 'valence joy0.2/anger0.9 = -0.175', pass: Math.abs(v2 + 0.175) < 1e-6, got: v2 })

  // 大悲和大喜一样重
  cases.push({
    name: '|valence| 对称（大喜大悲同权重）',
    pass: Math.abs(emotionFactorOf({ joy: 0.9 }) - emotionFactorOf({ anger: 0.9 })) < 1e-6,
  })

  // 衰減：半衰 12h，12 小时后减半
  const d = decayed(1, 12 * 3600_000, 12)
  cases.push({ name: '半衰 12h 后减半', pass: Math.abs(d - 0.5) < 1e-6, got: d })

  // 插话概率封顶 0.5
  const p = insertProbability({ seven: { joy: 1, desire: 1 }, relation: 'owner' })
  // softCap 从 0.5 调到 0.25（主人一说话就刷屏）：断言跟常量走，别写死数值
  cases.push({ name: '插话概率封顶 softCap（0.25）', pass: p === INTENT.softCap && INTENT.softCap === 0.25, got: p })

  // 相似度
  cases.push({ name: '完全相同 = 1', pass: similarity('在吗', '在吗') === 1 })
  cases.push({ name: '完全不同 < 0.75', pass: similarity('在吗', '今天天气不错') < 0.75 })

  return { ok: cases.every((c) => c.pass), cases }
}
