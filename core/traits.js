/**
 * 性格特征：从行为里长出来的稳定偏好，不是模型自己贴的标签。
 *
 * 关键规则（方案 §4.3）：
 *   raw = base × 情绪 × 关系 × 重复 × 时间
 *   **先判 raw < 0.15 丢掉，再 clamp(0.15, 1.0)**
 *   顺序不能反 —— 反了就是「什么都留，什么都弱」，等于没有筛选。
 *
 *   一次两次不算特征，要 3 次以上的重复
 *   ≥ 0.75 升级为 primary（进人设），< 0.4 降级回 candidate
 *
 * 旧库的病：traits 里存的是模型随口写的形容词（"温柔""爱撒娇"），
 * 既不可验证也不可衰减。这里只存「源 + 计数 + 权重」，
 * 形容词由别人看数据自己得出来。
 */
import { dataPath, readJson, writeJsonNow } from './infra/store.js'
import { withFileLock } from './infra/writequeue.js'
import { audit } from './infra/audit.js'
import { loadConfig } from './infra/config.js'
import * as weights from './weights.js'
import { typeOf, behaviorTrendOf } from './values.js'
import { clamp01 } from './weights.js'

/** 允许的源（行为种类）。不许自由发挥。 */
export const SOURCES = Object.freeze(['think', 'act', 'chat', 'read', 'watch'])

/** 升级门槛 */
export const PROMOTE_AT = 0.75
export const DEMOTE_AT = 0.4
export const MIN_COUNT = 3

function traitsPath() {
  return dataPath('traits.json')
}

function fresh() {
  return { version: 1, items: [], at: Date.now() }
}

/** 读 */
export async function load() {
  const { data } = await readJson(traitsPath(), null)
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) return fresh()
  const items = data.items.filter(
    (t) => t && SOURCES.includes(t.source) && typeof t.weight === 'number',
  )
  return { version: 1, items, at: Number(data.at) || Date.now() }
}

async function save(state) {
  // 调用方都在 withFileLock(traitsPath()) 内；这里直接原子写，避免再次入队自锁。
  return writeJsonNow(traitsPath(), { ...state, version: 1 })
}

/** 去重键：同一个源 + 同一个话题 + 同一个人（S2-c：aboutWho 只有 owner 才带值） */
function keyOf(source, topic, aboutWho) {
  return `${source}::${String(topic ?? '').trim().toLowerCase()}::${String(aboutWho ?? '').trim()}`
}

/** 观测发生在哪一天（UTC 日期）。用来数「不同的天」——条件 ④ 时间间隔的证据 */
function noteDay(days, at) {
  const d = new Date(at).toISOString().slice(0, 10)
  const arr = Array.isArray(days) ? days.slice() : []
  if (!arr.includes(d)) arr.push(d)
  return arr.slice(-30)
}

/**
 * 观测到一次行为。这是唯一的写入入口。
 *
 * 阶段 1 补上留痕（requirements §六 ③）：
 *   quote   —— 她听到的原话（证据，能被推翻时用来对账）
 *   judgment—— 她对这件事的判断（阶段 1 留空，模型侧判断归阶段 4/6）
 *   days    —— 出现过这个行为的日期（最多留 30 天）
 *
 * @param {{source:string, topic?:string, relation?:string, seven?:object, at?:number,
 *          quote?:string, judgment?:string, confidence?:number,
 *          aboutWho?:string}} obs
 */
export async function observe(obs = {}) {
  return withFileLock(traitsPath(), async () => {
  const source = String(obs.source ?? '')
  if (!SOURCES.includes(source)) {
    return { ok: false, code: 'not_allowed', error: `未知的行为源：${source}` }
  }
  const topic = String(obs.topic ?? '').trim()
  const at = Number(obs.at) || Date.now()
  const quote = String(obs.quote ?? '').trim().slice(0, 200)
  const judgment = String(obs.judgment ?? '').trim().slice(0, 200)
  const confidence = Number.isFinite(obs.confidence) ? obs.confidence : null
  // S4.5（v12 §6.6 判据一）：这条是她自己的结论（judgment）还是听来的（fact）。
  // 显式给了就认显式；没给就按第一人称/转述正则推。
  const type = obs.type === 'judgment' || obs.type === 'fact' ? obs.type : typeOf(judgment)
  // S2-c：这条习惯是「在谁面前」的。目前只有 owner 会带值（其他人不记人际偏好）
  const aboutWho = String(obs.aboutWho ?? '').trim().slice(0, 40) || null
  const state = await load()
  const k = keyOf(source, topic, aboutWho)

  let item = state.items.find((t) => keyOf(t.source, t.topic, t.aboutWho) === k)
  if (!item) {
    item = {
      source,
      topic,
      aboutWho,
      count: 0,
      weight: 0,
      status: 'candidate', // candidate | primary | dropped
      type: 'fact', // fact | judgment（v12 §6.6 判据一）
      firstAt: at,
      lastAt: at,
      quote: '',
      firstQuote: '',
      judgment: '',
      confidence: null,
      days: [],
    }
    state.items.push(item)
  }

  item.count += 1
  item.lastAt = at
  // 证据：最近一次原话 + 第一次原话都留着（推翻时能追到源头）
  if (quote) {
    if (!item.firstQuote) item.firstQuote = quote
    item.quote = quote
    // 六条硬校验之一「quote 必须是原文字串」：调用方给了原文就当场验，
    // 没给就留 undefined（不误杀模块级调用）。
    if (typeof obs.text === 'string') item.quoteVerified = obs.text.includes(quote)
  }
  if (judgment) item.judgment = judgment
  item.type = type
  if (confidence != null) item.confidence = confidence
  item.days = noteDay(item.days, at)
  // S1-d（2026-12-07 拍板）：把「当时的情绪」和「当时的关系」随观测一起存下来。
  // review 每次重算时情绪窗口不为空、关系口径不丢 —— 否则回看会把情绪里学到的折价。
  if (obs.seven && typeof obs.seven === 'object') item.seven = { ...obs.seven }
  if (obs.relation) item.relation = String(obs.relation)

  // 时间系数：观测发生的那一秒，这条观测是「新鲜」的（days=0）。
  // 衰减只属于回看（review 用 lastAt 算「多久没再出现」）——
  // 旧实现用 firstAt 算 days，会让长期习惯仅因「第一次听说很久以前」被折价（S1-d 修）。
  const days = 0
  const { drop, w, raw } = weights.traitWeight({
    source,
    seven: obs.seven ?? {},
    relation: obs.relation ?? 'stranger',
    count: item.count,
    days,
  })

  if (drop) {
    // 权重不够 → 不收。但如果之前已经收过，这次只是不加强，不抹掉
    if (item.status === 'candidate' && item.count === 1) {
      item.status = 'dropped'
      item.dropReason = `raw=${raw} < ${weights.TRAIT_DROP_BELOW}`
    }
    item.raw = raw
    await save(state)
    void audit('traits.update', { source, topic, action: 'drop', raw, count: item.count, eventClass: 'decision' })
    return { ok: true, data: { dropped: true, raw, item } }
  }

  item.weight = w
  item.raw = raw
  if (item.status === 'dropped') item.status = 'candidate'

  // 升级 / 降级
  let action = 'update'
  if (item.count >= MIN_COUNT && w >= PROMOTE_AT && item.status !== 'primary') {
    // 六条硬校验：过不了就不许进人设（留在候选，记下为什么卡住）
    const hc = hardCheck(item)
    if (hc.ok) {
      item.status = 'primary'
      item.promotedAt = at // 判据三的「晋升时间」：行为趋势按它切前后段
      delete item.holdReason
      action = 'promote'
      // 判据三：晋升那一刻记趋势基线（after 段此刻为空；复盘时行为日志会补上）
      const trend = await behaviorTrendOf({ promotedAt: at }).catch(() => null)
      if (trend?.ok) item.trend = trend.data
    } else {
      item.status = 'candidate'
      item.holdReason = `hard:${hc.code}`
      action = 'hold'
    }
  } else if (item.status === 'primary' && w < DEMOTE_AT) {
    item.status = 'candidate'
    action = 'demote'
  }

  await save(state)
  void audit('traits.update', {
    source,
    topic,
    action,
    weight: w,
    raw,
    count: item.count,
    eventClass: 'decision',
  })
  return { ok: true, data: { dropped: false, action, weight: w, raw, item } }
  })
}

/** 一条特征→人设里的一句话（显示串放这里，persona 保持通用）
 *
 * S1-e（requirements §6.3 硬校验之「trait 必须含我」）：必须是一句第一人称的话，
 * 人设里才能缝成「我是这样的人：爱聊「游戏」。」，不能是裸名词。
 */
function traitText(t, { tentative = false } = {}) {
  const label = SOURCE_LABEL[t.source] ?? ''
  const topic = String(t.topic ?? '').trim()
  const core = topic ? `${label}「${topic}」` : label
  if (!core) return ''
  return tentative ? `我最近好像${core}` : `我${core}`
}

/**
 * requirements §6.3 六条硬校验（v9 写了，代码零命中 —— 这是防止重演
 * 旧库「162 条里 149 条是我做不到 X」的唯一手段）。
 */
export const HARD = Object.freeze({
  quoteMin: 4, // quote 必须是原文字串，且 ≥ 4 字
  confidenceMin: 0.6, // confidence ≥ 0.6
  minLen: 6, // trait ≥ 6 字
  mustInclude: '我', // trait 必须含「我」
  banned: Object.freeze(['做不到', '不会', '上不了', '生成不了']), // 不许把这些说成性格
})

/**
 * 一条特征能不能进人设。任一不过 → 不收进人设（primary / tentative 都不收）。
 *
 * 口径「有证据就验，没证据不误杀」：
 *   · quote 带 `quoteVerified === false`（原文里找不到这句）→ 拒
 *   · quote 存在但 < 4 字 → 拒；quote 为空 → 不拒（模块级调用可以不带证据，
 *     生产链路上 mind 总会带 quote 和原文）
 *   · confidence（没填就用 weight）< 0.6 → 拒
 *   · trait 不含「我」/ 含禁用词 / < 6 字 → 拒
 */
export function hardCheck(item, opts = {}) {
  const trait = String(item?.trait ?? traitText(item, opts))
  const quote = String(item?.quote ?? '')
  const conf = Number.isFinite(item?.confidence) ? item.confidence : Number(item?.weight) || 0
  if (item?.quoteVerified === false) return { ok: false, code: 'quote-not-original' }
  if (quote && quote.length < HARD.quoteMin) return { ok: false, code: 'quote-too-short' }
  if (!(conf >= HARD.confidenceMin)) return { ok: false, code: 'confidence-low' }
  if (!trait.includes(HARD.mustInclude)) return { ok: false, code: 'no-self' }
  if (HARD.banned.some((w) => trait.includes(w))) return { ok: false, code: 'banned' }
  if (trait.length < HARD.minLen) return { ok: false, code: 'too-short' }
  return { ok: true, code: 'ok' }
}

/**
 * 只取已立住的特征（进人设用）。过不了六条硬校验的不进人设。
 * S2-c：给 aboutWho 时，连同「不限定人的」一起返回（主人的偏好 + 她自己的习惯），
 * 但不把别人的偏好混进来 —— 现在只有 owner 会带 aboutWho。
 * @param {number} limit
 * @param {{aboutWho?:string}} opts
 */
export async function primary(limit = 8, opts = {}) {
  const aboutWho = String(opts?.aboutWho ?? '').trim()
  const state = await load()
  const items = state.items
    .filter((t) => t.status === 'primary')
    .filter((t) => !aboutWho || !t.aboutWho || t.aboutWho === aboutWho)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, limit)
    // trait 是给人设渲染用的显示串（如「我爱聊『游戏』」）；原始字段一个不动
    .map((t) => ({ ...t, trait: traitText(t) }))
    .filter((t) => hardCheck(t).ok)
  return { ok: true, data: items }
}

/**
 * 还没立住、但已经有点样子的（人选设的「犹豫」段用）。
 *
 * S1-e：候选也必须过六条硬校验，否则「刚说过一嘴」会被写成「我最近好像……」。
 * 何时真进人设由 mind 决定：只有已经至少有一条 primary 时才带 tentative 进 system。
 */
export async function tentative(limit = 3) {
  const state = await load()
  const items = state.items
    .filter((t) => t.status === 'candidate')
    .sort((a, b) => b.weight - a.weight)
    .map((t) => ({ ...t, trait: traitText(t, { tentative: true }) }))
    .filter((t) => hardCheck(t, { tentative: true }).ok)
    .slice(0, limit)
  return { ok: true, data: items }
}

/** 全部（面板用） */
export async function all() {
  const state = await load()
  return {
    ok: true,
    data: {
      items: [...state.items].sort((a, b) => b.weight - a.weight),
      primary: state.items.filter((t) => t.status === 'primary').length,
      candidate: state.items.filter((t) => t.status === 'candidate').length,
      dropped: state.items.filter((t) => t.status === 'dropped').length,
    },
  }
}

/**
 * 人设注入行（简短）。没有 primary 就返回空串 —— 不硬凑。
 */
export async function line() {
  const { data } = await primary(6)
  if (!data.length) return ''
  const words = data.map((t) => t.topic || SOURCE_LABEL[t.source] || t.source)
  return `稳定习惯：${words.join('、')}。`
}

export const SOURCE_LABEL = Object.freeze({
  think: '爱琢磨',
  act: '爱动手',
  chat: '爱聊',
  read: '爱看',
  watch: '爱旁观',
})

/**
 * 回看：把旧记录重新算一遍权重。
 *
 * S1-d（2026-12-07 拍板）两条口径：
 *   1) 时间系数按「距最近一次观测」算（lastAt），不再按 firstAt ——
 *      「久远观测权重低」指的是这条观测旧了，不是这个习惯存在得久。
 *      所以：昨天还说过 → days≈0 不折价；三周没再出现 → 该退。
 *   2) 情绪/关系取观测时存下的快照（item.seven / item.relation）；
 *      opts.seven / opts.relation 显式传入时优先（测试与人工重算用）。
 */
export async function review(opts = {}) {
  return withFileLock(traitsPath(), async () => {
  const at = Number(opts.now) || Date.now()
  const state = await load()
  const report = { reviewed: 0, promoted: 0, demoted: 0, dropped: 0 }

  for (const item of state.items) {
    report.reviewed++
    const lastAt = Number.isFinite(item.lastAt) ? item.lastAt : Number(item.firstAt) || at
    const days = Math.max(0, (at - lastAt) / 86400_000)
    const { drop, w } = weights.traitWeight({
      source: item.source,
      seven: opts.seven ?? item.seven ?? {},
      relation: opts.relation ?? item.relation ?? 'familiar',
      count: item.count,
      days,
    })
    if (drop) {
      if (item.status !== 'primary') {
        item.status = 'dropped'
        report.dropped++
      }
      continue
    }
    item.weight = w
    if (item.count >= MIN_COUNT && w >= PROMOTE_AT && item.status !== 'primary') {
      // 回看走同一道硬校验：回看也绝不能把「我做不到 X」重新改成 primary
      const hc = hardCheck({ ...item, trait: traitText(item) })
      if (hc.ok) {
        item.status = 'primary'
        report.promoted++
      } else {
        item.holdReason = `hard:${hc.code}`
      }
    } else if (item.status === 'primary' && w < DEMOTE_AT) {
      item.status = 'candidate'
      item.reviews = Array.isArray(item.reviews) ? item.reviews : []
      item.reviews.push({
        at,
        verdict: 'disagree',
        by: 'review',
        note: `weight ${Number(w).toFixed(2)} < ${DEMOTE_AT}，旧结论不再成立`,
      })
      if (item.reviews.length > 20) item.reviews = item.reviews.slice(-20)
      report.demoted++
    }
  }

  state.at = at
  await save(state)
  void audit('traits.update', { action: 'review', ...report, eventClass: 'decision' })
  return { ok: true, data: report }
  })
}

/** 手动钉住 / 撤销（面板用） */
// gate:test-only
export async function setStatus(source, topic, status) {
  if (!['candidate', 'primary', 'dropped'].includes(status)) {
    return { ok: false, code: 'not_allowed', error: '状态只能是 candidate/primary/dropped' }
  }
  return withFileLock(traitsPath(), async () => {
    const state = await load()
    const k = keyOf(source, topic)
    const item = state.items.find((t) => keyOf(t.source, t.topic) === k)
    if (!item) return { ok: false, code: 'not_found', error: '没有这个特征' }
    item.status = status
    await save(state)
    return { ok: true, data: item }
  })
}

/** 注册 tick */
export function registerTicks(scheduler) {
  return scheduler.registerTick({
    id: 'traits.review',
    everyMs: 7 * 24 * 60 * 60 * 1000, // 每周一次
    catchUp: true,
    run: async ({ now }) => (await review({ now })).data,
  })
}

/** 自检 */
export function selfTest() {
  const cases = []

  // 顺序正确性：raw < 0.15 必须被丢弃，且拿到的是 drop 不是 clamp 后的 0.15
  const w1 = weights.traitWeight({ source: 'chat', seven: {}, relation: 'stranger', count: 1, days: 0 })
  cases.push({
    name: '先判丢弃再夹取（陌生人单次 raw 0.125 被丢）',
    pass: w1.drop === true && w1.raw < 0.15,
    got: { raw: w1.raw, drop: w1.drop },
  })

  // 三次才够
  const w2 = weights.traitWeight({ source: 'chat', seven: {}, relation: 'stranger', count: 3, days: 0 })
  cases.push({
    name: '三次重复 weight 提升',
    pass: w2.drop === false && w2.w > w1.raw,
    got: w2.w,
  })

  // 源白名单
  cases.push({ name: '未知行为源被拒（常量表 5 个）', pass: SOURCES.length === 5 })

  // 六条硬校验（§6.3）：旧库「162 条里 149 条是我做不到 X」就是缺了这道门
  const base = { source: 'chat', topic: '游戏', weight: 1, quote: '今晚打本吗' }
  const good = { ...base, trait: traitText(base) }
  cases.push({ name: '硬校验：正常条目通过', pass: hardCheck(good).ok === true, got: good.trait })
  cases.push({ name: '硬校验：禁用语被拒', pass: hardCheck({ ...base, trait: '我做不到陪你打本' }).code === 'banned' })
  cases.push({ name: '硬校验：不含「我」被拒', pass: hardCheck({ ...base, trait: '爱聊游戏呀' }).code === 'no-self' })
  cases.push({ name: '硬校验：证据太短被拒', pass: hardCheck({ ...base, quote: '在', trait: good.trait }).code === 'quote-too-short' })
  cases.push({ name: '硬校验：证据对不上原文被拒', pass: hardCheck({ ...base, quoteVerified: false, trait: good.trait }).code === 'quote-not-original' })
  cases.push({ name: '硬校验：confidence 太低被拒', pass: hardCheck({ ...base, confidence: 0.3, trait: good.trait }).code === 'confidence-low' })

  return { ok: cases.every((c) => c.pass), cases }
}
