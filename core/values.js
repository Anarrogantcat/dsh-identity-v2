/**
 * core/values.js — 三观判据（阶段 4.5，v12 §6.6）
 *
 * 「不会变的想法 = 设定（人给的）；会变的想法 = 三观（她自己的）。」
 * 四个判据：
 *   一 是她自己的结论，不是转述      → isOwnJudgment / typeOf（traits 条目的 type 字段）
 *   二 被推翻过（会变）              → doubted（查询口径；真信号归阶段 6）
 *   三 影响过行为                    → noteBehavior / behaviorStats / behaviorTrend（+ traits.promotedAt）
 *   四 结论之间有张力（两难）        → CONFLICTS / detectConflict / pickChoice / recordChoice / tendency
 *
 * 不接模型：判据写死、理由从数据来（v12 允许；「照三观说话」归阶段 6）。
 * 存储：data/values.json —— behaviors（≤200）/ choices（≤100）。
 */

import { readJson, dataPath, writeJsonNow } from './infra/store.js'
import { withFileLock } from './infra/writequeue.js'
import { audit } from './infra/audit.js'

export const LIMITS = {
  behaviors: 200,
  choices: 100,
}

/* ---------------- 判据一：她自己的结论 ---------------- */

const OWN_RE = /^(我觉得|我认为|我看|我发现|我好像|我觉着)/
const OTHER_RE = /^(他说|她说|听说|据说|网上说|据报道)/

/** v12 §6.6 判据一：第一人称判断才算「她自己的」；转述一律不算 */
export function isOwnJudgment(text) {
  const s = String(text ?? '').trim()
  if (!s) return false
  if (OTHER_RE.test(s)) return false
  return OWN_RE.test(s)
}

/** 观测文本 → 类型（traits.observe 用它落 type 字段） */
export function typeOf(text) {
  return isOwnJudgment(text) ? 'judgment' : 'fact'
}

/** 从 traits 条目里筛「她自己的观」（judgment 且没被丢掉） */
export function judgments(items) {
  const list = Array.isArray(items) ? items : []
  return list.filter((t) => t && t.type === 'judgment' && t.status !== 'dropped')
}

/** 判据二口径：被 review 推翻过的条目（reviews[].verdict === 'disagree'） */
export function doubted(items) {
  const list = Array.isArray(items) ? items : []
  return list.filter((t) => (Array.isArray(t?.reviews) ? t.reviews : []).some((r) => r?.verdict === 'disagree'))
}

/* ---------------- 判据三：行为关联 ---------------- */

function file() {
  return dataPath('values.json')
}

async function load() {
  const read = await readJson(file())
  const s = read?.ok ? read.data : null
  if (!s || typeof s !== 'object') return { behaviors: [], choices: [] }
  return {
    behaviors: Array.isArray(s.behaviors) ? s.behaviors : [],
    choices: Array.isArray(s.choices) ? s.choices : [],
  }
}

async function save(state) {
  await writeJsonNow(file(), state)
}

/** 记一条行为（当前只有回话）。aggressive 由调用方按情绪增量/词表判定 */
export async function noteBehavior({ event = 'reply', aggressive = false, at } = {}) {
  return withFileLock(file(), async () => {
  const t = Number(at) || Date.now()
  const s = await load()
  s.behaviors.push({ at: t, event: String(event).slice(0, 20), aggressive: Boolean(aggressive) })
  if (s.behaviors.length > LIMITS.behaviors) s.behaviors = s.behaviors.slice(-LIMITS.behaviors)
  await save(s)
  void audit('values.behavior', { behaviorEvent: String(event).slice(0, 20), aggressive: Boolean(aggressive) })
  return { ok: true, data: { total: s.behaviors.length, aggressive: Boolean(aggressive) } }
  })
}

function rateOf(rows) {
  const list = Array.isArray(rows) ? rows : []
  const aggressive = list.filter((b) => b?.aggressive).length
  return { total: list.length, aggressive, rate: list.length ? aggressive / list.length : 0 }
}

/** 晋升前后各段行为频率（判据三的「变没变」） */
export function behaviorTrend(behaviors, { promotedAt } = {}) {
  const list = Array.isArray(behaviors) ? behaviors : []
  const cut = Number(promotedAt)
  if (!Number.isFinite(cut)) return { ok: true, data: { changed: false, reason: 'no-promoted-at' } }
  const before = rateOf(list.filter((b) => Number(b?.at) < cut))
  const after = rateOf(list.filter((b) => Number(b?.at) >= cut))
  const changed = before.total >= 2 && after.total >= 1 && after.rate < before.rate
  return { ok: true, data: { before, after, changed } }
}

/** 从盘上读行为并算趋势 */
export async function behaviorTrendOf({ promotedAt } = {}) {
  const s = await load()
  return behaviorTrend(s.behaviors, { promotedAt })
}

export async function behaviorStats({ since, until } = {}) {
  const s = await load()
  const lo = Number.isFinite(since) ? Number(since) : -Infinity
  const hi = Number.isFinite(until) ? Number(until) : Infinity
  const rows = s.behaviors.filter((b) => Number(b?.at) >= lo && Number(b?.at) <= hi)
  return { ok: true, data: rateOf(rows) }
}

/* ---------------- 判据四：两难取舍 ---------------- */

/** v12 §6.6 判据四只给了一条冲突场景，这里上两条（够用不硬编） */
export const CONFLICTS = Object.freeze({
  honesty_vs_kindness: Object.freeze({
    trigger: /我这方案行吗|你觉得我做得对不对|我这样对不对|我是不是做错了/,
    a: '说实话',
    b: '不伤人',
  }),
  effort_vs_rest: Object.freeze({
    trigger: /要不要再熬一会儿|再撑一下|要不要加班/,
    a: '陪你拼',
    b: '劝你歇',
  }),
})

/** 命中哪条两难（按 CONFLICTS 声明顺序） */
export function detectConflict(text) {
  const s = String(text ?? '')
  if (!s) return null
  for (const name of Object.keys(CONFLICTS)) {
    if (CONFLICTS[name].trigger.test(s)) return { conflict: name }
  }
  return null
}

/**
 * 判据写死、理由从数据来：对方此刻负面（anger+disgust≥0.2 或 joy 为负）→ 选 b（不打击/劝歇）；
 * 否则选 a（直说/陪拼）。bondScore 暂留参数位（v12 没给公式，不许自己发明权重）。
 */
export function pickChoice(conflict, { emo, aggressive = false } = {}) {
  const scene = CONFLICTS[conflict]
  if (!scene) return { ok: false, code: 'unknown_conflict' }
  const d = emo?.delta ?? {}
  const low = aggressive || (d.anger ?? 0) + (d.disgust ?? 0) >= 0.2 || (d.joy ?? 0) < 0
  const chose = low ? 'b' : 'a'
  const reason =
    conflict === 'honesty_vs_kindness'
      ? low
        ? '他今天情绪不好，先不打击'
        : '他问得认真，我直说'
      : low
        ? '你已经累了，先说歇'
        : '还想拼，那我就陪'
  return { conflict, chose, reason, label: low ? scene.b : scene.a }
}

/** 记一次两难选择（倾向 = 多次之后看次数） */
export async function recordChoice({ conflict, chose, reason, at } = {}) {
  if (!CONFLICTS[conflict]) return { ok: false, code: 'unknown_conflict' }
  if (chose !== 'a' && chose !== 'b') return { ok: false, code: 'bad_choice' }
  return withFileLock(file(), async () => {
  const t = Number(at) || Date.now()
  const s = await load()
  const row = { conflict, chose, reason: String(reason ?? '').slice(0, 80), at: t }
  s.choices.push(row)
  if (s.choices.length > LIMITS.choices) s.choices = s.choices.slice(-LIMITS.choices)
  await save(s)
  void audit('values.choice', { conflict, chose, eventClass: 'decision' })
  return { ok: true, data: row }
  })
}

/** 看倾向：a 多 leans='a'，b 多 leans='b'，一样多 even */
export function tendency(choices, conflict) {
  const list = (Array.isArray(choices) ? choices : []).filter((c) => c?.conflict === conflict)
  const a = list.filter((c) => c.chose === 'a').length
  const b = list.filter((c) => c.chose === 'b').length
  const leans = a === b ? 'even' : a > b ? 'a' : 'b'
  return { conflict, a, b, total: list.length, leans }
}

export async function tendencyOf(conflict) {
  const s = await load()
  return { ok: true, data: tendency(s.choices, conflict) }
}

/** 只读全量（dashboard / 测试） */
export async function readAll() {
  return { ok: true, data: await load() }
}

/* ---------------- 自检 ---------------- */

/** 轻量自检：返回 {ok, results:[{name,pass,detail}]} */
export function selfTest() {
  const cases = []
  const t = (name, pass, detail = '') => cases.push({ name, pass: Boolean(pass), detail })

  t('我自己的判断 → judgment', isOwnJudgment('我觉得写代码容易只信逻辑') === true)
  t('转述 → 不算（他说）', isOwnJudgment('他说写代码很累') === false)
  t('空串 → 不算', isOwnJudgment('') === false)
  t('typeOf 推算', typeOf('我发现熬夜很难受') === 'judgment' && typeOf('听说明天放假') === 'fact')

  t('judgments() 只留 judgment 且没被丢', judgments([
    { type: 'judgment', status: 'primary' },
    { type: 'fact', status: 'primary' },
    { type: 'judgment', status: 'dropped' },
  ]).length === 1)

  t('doubted() 只认 disagree', doubted([
    { reviews: [{ verdict: 'disagree' }] },
    { reviews: [{ verdict: 'agree' }] },
    {},
  ]).length === 1)

  t('两难识别（方案行吗）', detectConflict('我这方案行吗')?.conflict === 'honesty_vs_kindness')
  t('两难识别（加班）', detectConflict('要不要加班')?.conflict === 'effort_vs_rest')
  t('两难识别（普通话不命中）', detectConflict('今天吃什么') === null)

  t('情绪差 → 不伤人', pickChoice('honesty_vs_kindness', { emo: { delta: { anger: 0.3 } } }).chose === 'b')
  t('情绪好 → 直说', pickChoice('honesty_vs_kindness', { emo: { delta: { joy: 0.2 } } }).chose === 'a')

  t('倾向：a 多 leans=a', tendency([{ conflict: 'x', chose: 'a' }, { conflict: 'x', chose: 'a' }, { conflict: 'x', chose: 'b' }], 'x').leans === 'a')
  t('倾向：一样多 even', tendency([{ conflict: 'x', chose: 'a' }, { conflict: 'x', chose: 'b' }], 'x').leans === 'even')

  const tr = behaviorTrend([
    { at: 10, aggressive: true },
    { at: 20, aggressive: true },
    { at: 30, aggressive: false },
    { at: 40, aggressive: false },
    { at: 50, aggressive: false },
  ], { promotedAt: 30 })
  t('晋升后凶少了 → changed', tr.data.changed === true && tr.data.before.rate > 0.6 && tr.data.after.rate < 0.4)

  return { ok: cases.every((c) => c.pass), results: cases }
}
