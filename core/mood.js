/**
 * 情绪：七维 + 衰减 + 文本评估。
 *
 * 这一章合并了旧库两个模块，**不是简单丢弃 moodlocal**（方案 §2.5.2 的重大更正）：
 *
 *   moodv2     提供七维状态机 + 衰减          ← 保留为主状态
 *   moodlocal  提供「群聊文本 → 情绪信号」    ← appraise() 的关键词规则原样搬来
 *
 * 旧库把 moodlocal 标成「弃」是错的：它被 6 个文件引用，
 * 其中 mood.js 的 readMood() 是整个情绪出口。
 * 弃掉的只是「9 维各存一份状态文件」，不是关键词打分逻辑。
 *
 * 关键规则（方案 §4.1）：
 *   单次事件增量 ±0.15 上限
 *   正面半衰 12h，负面 24h
 *   道歉 anger/sorrow 降 30%
 *   同类事件连续触发 ×0.7^n
 *   每次 handle 前必调 decay()   ← 旧库缺的就是这个
 */
import { dataPath, readJson } from './infra/store.js'
import { putJson } from './infra/writequeue.js'
import { audit } from './infra/audit.js'
import { loadConfig } from './infra/config.js'
import {
  SEVEN,
  NEEDS,
  OPPOSITE,
  HALF_LIFE_HOURS,
  EVENT_CAP,
  REPEAT_DECAY,
  APOLOGY_DISCOUNT,
  BASELINE,
  ROLE_WEIGHT,
  valenceOf,
  clamp01,
  decayed,
} from './weights.js'

/** 状态文件 */
function moodPath() {
  return dataPath('mood.json')
}

/* ---------------- 关键词打分（旧库 moodlocal.appraise 原样搬来） ---------------- */

/**
 * 旧库的 9 维 → 七情的映射。
 * 旧：happy calm sweet heartache worry sad jealous anger pride
 * 新：joy anger sorrow fear love disgust desire
 */
const OLD_TO_SEVEN = Object.freeze({
  happy: 'joy',
  calm: null, // 平静不是情绪，是基线，丢掉
  sweet: 'love',
  heartache: 'sorrow',
  worry: 'fear',
  sad: 'sorrow',
  jealous: 'anger',
  anger: 'anger',
  pride: 'joy',
})

/** 关键词规则表：从旧库 moodlocal.js:62-68 逐条搬，一个字没改。 */
export const APPRAISE_RULES = Object.freeze([
  {
    re: /谢谢|感谢|厉害|好棒|优秀|靠谱|好耶|绝了|牛啊|牛哇/,
    add: { joy: 1.5, love: 0.6 },
  },
  {
    re: /可爱|抱抱|贴贴|喜欢你|亲亲|摸摸/,
    add: { love: 1.8, joy: 0.6 },
  },
  {
    re: /笨蛋|蠢|废物|垃圾|没用|烦死|讨厌|滚啊|闭嘴/,
    add: { sorrow: 1.2, anger: 1.6, joy: -1.2, disgust: 0.3 },
  },
  {
    re: /骗|忽悠|耍我|戏弄|耍赖/,
    add: { anger: 1.2, fear: 0.4 },
  },
  {
    re: /难过|emo|好累|累死|不开心|崩了|想哭|委屈|压力大/,
    add: { sorrow: 1.5, fear: 1.0 },
  },
  {
    re: /大肥鱼|肥鱼|鲸鱼娘|鱼鱼/,
    add: { love: 0.8 },
  },
  {
    re: /怎么办|来不及|着急|救命|紧急/,
    add: { fear: 1.2 },
  },
])

/**
 * 评估一条消息该给什么情绪（纯函数，方便单测）。
 *
 * 旧库返回 9 维原始增量（0~2 量级），这里直接归到七情并**缩放到 0~1 增量空间**：
 * 旧库 MAX_PER_EVENT 是 2.0（0~10 刻度），新刻度是 0~1，所以除以 10 再交给 EVENT_CAP 裁。
 *
 * @param {string} text
 * @param {{role?:string}} opts
 * @returns {{delta:object, hits:number}}
 */
export function appraise(text, opts = {}) {
  const t = String(text ?? '')
  const w = ROLE_WEIGHT[opts.role] ?? ROLE_WEIGHT.stranger
  const raw = {}
  for (const rule of APPRAISE_RULES) {
    if (!rule.re.test(t)) continue
    for (const [dim, v] of Object.entries(rule.add)) {
      raw[dim] = (raw[dim] ?? 0) + v
    }
  }
  // 旧刻度 0~10 → 新刻度 0~1
  const delta = {}
  let hits = 0
  for (const [dim, v] of Object.entries(raw)) {
    if (!SEVEN.includes(dim)) continue
    const scaled = Number(((v * w) / 10).toFixed(4))
    if (scaled !== 0) {
      delta[dim] = scaled
      hits++
    }
  }
  return { delta, hits }
}

/* ---------------- 状态读写 ---------------- */

function zeroSeven() {
  return Object.fromEntries(SEVEN.map((k) => [k, BASELINE]))
}
function zeroNeeds() {
  return Object.fromEntries(NEEDS.map((k) => [k, 0.5]))
}

function freshState(at = Date.now()) {
  return {
    version: 1,
    seven: zeroSeven(),
    needs: zeroNeeds(),
    at,
    hits: 0,
    events: 0,
    // 同类事件连续触发计数：dim → n
    streak: {},
  }
}

/** 读状态。损坏或首次 → 返回基线（不是 0） */
export async function load() {
  const { data } = await readJson(moodPath(), null)
  if (!data || typeof data !== 'object' || !data.seven) return freshState()
  const out = freshState(Number(data.at) || Date.now())
  for (const k of SEVEN) out.seven[k] = clamp01(data.seven[k] ?? BASELINE)
  for (const k of NEEDS) out.needs[k] = clamp01(data.needs[k] ?? 0.5)
  out.hits = Number(data.hits) || 0
  out.events = Number(data.events) || 0
  out.streak = data.streak && typeof data.streak === 'object' ? { ...data.streak } : {}
  return out
}

async function save(state) {
  const p = moodPath()
  const payload = { ...state, version: 1, at: state.at }
  return putJson(p, payload)
}

/* ---------------- 衰减 ---------------- */

/**
 * 把七维按半衰期回落到基线。
 * 注意：回落目标是基线，不是 0 —— 0 意味着「没有情绪」，那不像活的。
 */
export function decaySeven(seven, elapsedMs, halfLife = HALF_LIFE_HOURS) {
  const out = {}
  for (const k of SEVEN) {
    const v = clamp01(seven[k] ?? BASELINE)
    const hl = halfLife[k] ?? 12
    const fell = decayed(v, elapsedMs, hl)
    // 往基线收敛：高于基线往下，低于基线往上
    if (v > BASELINE) out[k] = Number(Math.max(BASELINE, fell).toFixed(4))
    else if (v < BASELINE) {
      // 反向也按半衰往基线走
      const gap = BASELINE - v
      const back = decayed(gap, elapsedMs, hl)
      out[k] = Number(Math.min(BASELINE, BASELINE - back).toFixed(4))
    } else out[k] = BASELINE
  }
  return out
}

/**
 * 回落（每次 handle 前必调）。旧库缺的就是这一步，导致七维全高不落。
 * @returns {{ok:boolean, data:{seven:object, elapsedMs:number, changed:boolean}}}
 */
export async function decay(opts = {}) {
  const at = Number(opts.now) || Date.now()
  const state = opts.state ?? (await load())
  const elapsed = Math.max(0, at - (Number(state.at) || at))
  if (elapsed < 1000) {
    return { ok: true, data: { seven: state.seven, elapsedMs: elapsed, changed: false } }
  }
  const next = decaySeven(state.seven, elapsed, opts.halfLife ?? HALF_LIFE_HOURS)
  const changed = SEVEN.some((k) => Math.abs(next[k] - state.seven[k]) > 1e-4)

  if (changed) {
    const after = { ...state, seven: next, at, needs: state.needs }
    await save(after)
    void audit('mood.decay', { elapsedMs: elapsed, changed })
  } else {
    // 没变化也要推进 at，否则每次都要重算同样一段
    await save({ ...state, at })
  }
  return { ok: true, data: { seven: next, elapsedMs: elapsed, changed } }
}

/* ---------------- 施加事件 ---------------- */

/**
 * 应用一次情绪刺激。
 * @param {{delta:object, kind?:string, who?:string, at?:number}} input
 */
export async function apply(input = {}) {
  const at = Number(input.at) || Date.now()
  const cfg = await loadConfig()
  const state = await load()
  // 先回落，再加增量（顺序不能反：先加再回落会把刚有的情绪当旧的衰减）
  const elapsed = Math.max(0, at - (Number(state.at) || at))
  const decayedSeven = elapsed > 0 ? decaySeven(state.seven, elapsed, cfg?.mood?.halfLifeHours) : { ...state.seven }

  const cap = Number(cfg?.mood?.eventCap) || EVENT_CAP
  const repeatDecay = Number(cfg?.mood?.repeatDecay) || REPEAT_DECAY
  const streak = { ...state.streak }
  const next = { ...decayedSeven }
  const changes = {}

  for (const [dim, rawDelta] of Object.entries(input.delta ?? {})) {
    if (!SEVEN.includes(dim)) continue
    let d = Number(rawDelta) || 0
    if (d === 0) continue

    // 同类事件连续触发，增量 ×0.7^n
    if (d > 0) {
      const n = Number(streak[dim] ?? 0)
      d = d * Math.pow(repeatDecay, n)
      streak[dim] = n + 1
    } else {
      streak[dim] = 0
    }

    // 单次增量上限
    d = Math.max(-cap, Math.min(cap, d))
    const before = next[dim]
    next[dim] = Number(clamp01(before + d).toFixed(4))
    changes[dim] = { from: Number(before.toFixed(4)), to: next[dim] }
  }

  // 对立面让步：涨 1 点，对家按 0.6 退
  for (const [dim, c] of Object.entries(changes)) {
    const rise = c.to - c.from
    if (rise <= 0) continue
    const opp = OPPOSITE[dim]
    if (opp && next[opp] > 0) {
      const before = next[opp]
      next[opp] = Number(Math.max(0, before - rise * 0.6).toFixed(4))
      changes[opp] = { from: Number(before.toFixed(4)), to: next[opp], byOpposite: true }
    }
    // 开心/被爱把怒气往下压（不是对立面，但人就是这么运作的）
    if ((dim === 'joy' || dim === 'love') && next.anger > 0) {
      const before = next.anger
      next.anger = Number(Math.max(0, before - rise * 0.5).toFixed(4))
      changes.anger = { from: Number(before.toFixed(4)), to: next.anger, byOpposite: true }
    }
  }

  const after = {
    ...state,
    seven: next,
    at,
    hits: state.hits + 1,
    events: state.events + 1,
    streak,
  }
  await save(after)

  const real = Object.entries(changes).filter(([, c]) => Math.abs(c.to - c.from) > 1e-4)
  if (real.length) {
    void audit('mood.change', {
      kind: input.kind ?? 'event',
      who: input.who ?? null,
      changes: Object.fromEntries(real),
    })
  }

  return { ok: true, data: { seven: next, changes, elapsedMs: elapsed } }
}

/**
 * 从一条消息里提情绪并施加。
 * @param {string} text
 * @param {{role?:string, at?:number, who?:string}} opts
 */
export async function fromText(text, opts = {}) {
  const { delta, hits } = appraise(text, opts)
  if (!hits) return { ok: true, data: { applied: false, seven: (await load()).seven } }
  const r = await apply({ delta, kind: 'text', who: opts.who, at: opts.at })
  return { ok: true, data: { applied: true, ...r.data } }
}

/**
 * 道歉：anger / sorrow 降 30%
 */
// gate:deferred: 道歉反馈回路阶段 1 落地
export async function apologize(opts = {}) {
  const state = await load()
  const discount = Number((await loadConfig())?.mood?.apologyDiscount) || APOLOGY_DISCOUNT
  const at = Number(opts.now) || Date.now()
  const next = { ...state.seven }
  const changes = {}
  for (const dim of ['anger', 'sorrow']) {
    const before = next[dim]
    next[dim] = Number((before * (1 - discount)).toFixed(4))
    if (Math.abs(next[dim] - before) > 1e-4) changes[dim] = { from: before, to: next[dim] }
  }
  await save({ ...state, seven: next, at })
  if (Object.keys(changes).length) void audit('mood.change', { kind: 'apology', changes })
  return { ok: true, data: { seven: next, changes } }
}

/** 需求变化（精力/社交/好奇） */
// gate:deferred: 需求反馈回路阶段 1 落地
export async function adjustNeeds(patch = {}, opts = {}) {
  const state = await load()
  const next = { ...state.needs }
  for (const [k, v] of Object.entries(patch)) {
    if (!NEEDS.includes(k)) continue
    next[k] = Number(clamp01(v).toFixed(4))
  }
  await save({ ...state, needs: next, at: Number(opts.now) || Date.now() })
  return { ok: true, data: { needs: next } }
}

/* ---------------- 读 ---------------- */

/** 快照（不衰减，纯读） */
export async function snapshot(opts = {}) {
  const at = Number(opts.now) || Date.now()
  const state = await load()
  const elapsed = Math.max(0, at - (Number(state.at) || at))
  return {
    seven: state.seven,
    needs: state.needs,
    at: state.at,
    elapsedMs: elapsed,
    valence: valenceOf(state.seven),
    intensity: intensityOf(state.seven),
  }
}

/** 强度：七维偏离基线的平均幅度（0~1） */
export function intensityOf(seven = {}) {
  const vals = SEVEN.map((k) => Math.abs(clamp01(seven[k]) - BASELINE))
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length
  // 最大偏差是 0.7，归一到 0~1
  return Number(Math.min(1, avg / 0.7).toFixed(4))
}

/** 综合分 0~100（旧库 localScore 的等价物，接话倍率在用） */
// gate:deferred: 情绪打分供阶段 1 反馈回路用，当前无人消费
export function scoreOf(seven = {}) {
  const j = clamp01(seven.joy)
  const l = clamp01(seven.love)
  const d = clamp01(seven.desire)
  const s = clamp01(seven.sorrow)
  const f = clamp01(seven.fear)
  const a = clamp01(seven.anger)
  // 旧库：50 + 3*happy + 2*sweet + 1*calm + 1.5*pride - 3*sad - 2*worry - 2*heartache - 3*jealous - 2.5*anger
  const raw = 50 + 3 * j * 10 + 2 * l * 10 + 1.5 * j * 10 - 3 * s * 10 - 2 * f * 10 - 2 * s * 10 - 3 * a * 10 - 2.5 * a * 10
  // 上面是旧刻度（0~10 维）写法，这里直接按 0~1 重算以避免放大错误
  const score = 50 + 30 * j + 20 * l + 15 * d - 30 * s - 20 * f - 25 * a
  return Math.max(0, Math.min(100, Math.round(score)))
}

/**
 * 生成注入提示词的情绪行（一句话，别长篇）。
 * 心情只是语气，不是任务。
 */
// 阶段 3.6（v12 §7.7.3 / N14）：基线 0.30、偏离 ≥0.15 才说，无偏离说「平静」——
// 心情不许是空串（没有情绪也是「平静」）。情绪只是语气，不是任务。
const MOOD_BASE = 0.3
const MOOD_DELTA = 0.15
/** 纯函数：七维 → 心情行（测试/人设共用） */
export function moodText(s = {}) {
  const parts = moodParts(s)
  if (!parts.length) return '现在心情：平静。'
  return `现在心情：${parts.join('、')}（${speechStyle(s)}）。`
}

/** 情绪只给出名字，不带说话方式 —— 说话方式由 speechStyle 单独决定 */
function moodParts(s = {}) {
  const v = (k) => (typeof s[k] === 'number' ? s[k] : MOOD_BASE)
  const parts = []
  if (v('joy') >= MOOD_BASE + MOOD_DELTA) parts.push('开心')
  if (v('love') >= MOOD_BASE + MOOD_DELTA) parts.push('亲近')
  if (v('desire') >= MOOD_BASE + MOOD_DELTA) parts.push('想要')
  if (v('anger') >= MOOD_BASE + MOOD_DELTA) parts.push('有点气')
  if (v('sorrow') >= MOOD_BASE + MOOD_DELTA) parts.push('低落')
  if (v('fear') >= MOOD_BASE + MOOD_DELTA) parts.push('不安')
  if (v('disgust') >= MOOD_BASE + MOOD_DELTA) parts.push('嫌弃')
  return parts
}

/**
 * §7.6：情绪要影响**怎么说话**，不是只贴一个情绪标签。
 * 只写能看出来的差别（句长/语气词/要不要哄人），别写「保持积极」这种空话。
 */
export function speechStyle(s = {}) {
  const v = (k) => (typeof s[k] === 'number' ? s[k] : MOOD_BASE)
  const hot = MOOD_BASE + MOOD_DELTA
  if (v('anger') >= hot || v('disgust') >= hot) {
    // 生气/嫌弃：话短、不哄、不道歉
    return '话短一点，直接说，别道歉别哄人'
  }
  if (v('sorrow') >= hot || v('fear') >= hot) {
    return '句子再短些，少用感叹号，别硬撑着说漂亮话'
  }
  if (v('joy') >= hot || v('love') >= hot || v('desire') >= hot) {
    return '可以多说半句，带点语气，别像在念稿'
  }
  return '语气正常，别用力'
}

export async function line(opts = {}) {
  const snap = await snapshot(opts)
  return moodText(snap.seven)
}

/** 重置到基线（面板「重置情绪」用） */
export async function reset(opts = {}) {
  const at = Number(opts.now) || Date.now()
  await save(freshState(at))
  return { ok: true, data: { seven: zeroSeven() } }
}

/** 注册 tick（阶段 1 落地） */
export function registerTicks(scheduler) {
  const r = scheduler.registerTick({
    id: 'mood.decay',
    everyMs: 30 * 60 * 1000,
    catchUp: true,
    run: async ({ now }) => {
      const out = await decay({ now })
      return out.data
    },
  })
  return r
}

/** 自检 */
export async function selfTest() {
  const cases = []

  // 1 关键词能抽出情绪
  const a = appraise('谢谢大肥鱼，好厉害')
  cases.push({ name: '夸她能抽到 joy/love', pass: (a.delta.joy ?? 0) > 0 && a.hits > 0, got: a.delta })

  const b = appraise('你是不是笨蛋啊')
  cases.push({
    name: '骂她能抽到 anger',
    pass: (b.delta.anger ?? 0) > 0 && (b.delta.sorrow ?? 0) > 0,
    got: b.delta,
  })

  // 2 无关文本不抽
  const c = appraise('今天天气不错')
  cases.push({ name: '无关文本零增量', pass: c.hits === 0 })

  // 3 增量不超过 cap
  const d = appraise('可爱可爱可爱可爱抱抱贴贴喜欢你')
  const maxDelta = Math.max(...Object.values(d.delta).map(Math.abs))
  cases.push({ name: '增量不超 0.15', pass: maxDelta <= EVENT_CAP, got: maxDelta })

  // 4 衰减往基线走
  const high = Object.fromEntries(SEVEN.map((k) => [k, 1]))
  const fell = decaySeven(high, 24 * 3600_000)
  cases.push({
    name: '24h 后从 1.0 回落',
    pass: SEVEN.every((k) => fell[k] < 1 && fell[k] >= BASELINE),
    got: fell.joy,
  })

  // 5 负面留得久：24h 后 anger 比 joy 高
  cases.push({ name: '负面比正面留得久', pass: fell.anger > fell.joy, got: { anger: fell.anger, joy: fell.joy } })

  // 6 基线不是 0
  cases.push({ name: '基线 0.3 不是 0', pass: BASELINE === 0.3 })

  // 7 强度计算
  const quiet = Object.fromEntries(SEVEN.map((k) => [k, BASELINE]))
  cases.push({ name: '基线时强度为 0', pass: intensityOf(quiet) === 0 })

  // 8 阶段 3.6：心情行基线是「平静」不是空串（v12 §7.7.6 第 1 条）
  cases.push({ name: '基线心情是「平静」不是空串', pass: moodText(quiet) === '现在心情：平静。' })
  // 9 阶段 3.6：偏离 0.15 后出现对应形容（joy 0.50 → 开心）
  cases.push({
    name: '偏离 0.15 后出现形容',
    pass: moodText({ ...quiet, joy: 0.5 }).includes('开心') && moodText({ ...quiet, joy: 0.5 }).includes('现在心情：'),
    got: moodText({ ...quiet, joy: 0.5 }),
  })

  // 10 §7.6：情绪影响说话方式（不是只有一个标签）
  const hot = { ...quiet, anger: 0.55 }
  const low = { ...quiet, sorrow: 0.55 }
  const up = { ...quiet, joy: 0.55 }
  cases.push({
    name: '生气时说话变短、不哄人',
    pass: /短/.test(speechStyle(hot)) && /别道歉|别哄/.test(speechStyle(hot)),
    got: speechStyle(hot),
  })
  cases.push({
    name: '低落时句子更短、少感叹',
    pass: /短/.test(speechStyle(low)) && /感叹/.test(speechStyle(low)),
    got: speechStyle(low),
  })
  cases.push({
    name: '开心时不念稿',
    pass: /多说|语气/.test(speechStyle(up)) && /念稿/.test(speechStyle(up)),
    got: speechStyle(up),
  })

  return { ok: cases.every((x) => x.pass), cases }
}
