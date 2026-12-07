/**
 * 承诺：她答应的事。
 *
 * 核心规则（方案 §4.4）：三要素缺一不可
 *   who     答应谁（scope 内的具体人）
 *   what    答应什么（必须可判定完成与否）
 *   when    什么时候前完成
 *
 * 缺任何一个都**不入库** —— 旧库的毛病正是收了大量
 * 「我回头看看」「稍后帮你问」这种既没对象也没期限的话，
 * 结果承诺表越攒越长，一件都没兑现。
 *
 * 状态机：
 *   open → done（做完）/ failed（超期自己认）/ cancelled（双方都同意作罢）
 *   open 超过 when → 自动标 overdue，并生成一句「该认账了」
 *
 * 关键：**超期不许悄悄消失**。要么做，要么认。
 */
import { dataPath, readJson } from './infra/store.js'
import { putJson } from './infra/writequeue.js'
import { audit } from './infra/audit.js'
import { loadConfig } from './infra/config.js'
import * as bond from './bond.js'
import * as experience from './experience.js'

/** 承诺状态 */
export const STATUS = Object.freeze(['open', 'overdue', 'done', 'failed', 'cancelled'])

/** 允许的 when 解析结果上限：一年。超过一律当「没说清」 */
const MAX_HORIZON_MS = 366 * 24 * 3600_000

function promisePath() {
  return dataPath('promises.json')
}

function fresh() {
  return { version: 1, items: [], at: Date.now() }
}

let seq = 0
function nextId() {
  seq = (seq + 1) % 1e9
  return `p_${Date.now().toString(36)}_${seq.toString(36)}`
}

async function load() {
  const { data } = await readJson(promisePath(), null)
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) return fresh()
  return { version: 1, items: data.items.filter((x) => x && STATUS.includes(x.status)), at: Number(data.at) || Date.now() }
}

async function save(state) {
  return putJson(promisePath(), { ...state, version: 1 })
}

/* ---------------- 时间解析 ---------------- */

const UNIT_MS = Object.freeze({
  m: 60_000,
  min: 60_000,
  分钟: 60_000,
  h: 3600_000,
  小时: 3600_000,
  点: 3600_000,
  d: 86400_000,
  天: 86400_000,
  日: 86400_000,
  w: 7 * 86400_000,
  周: 7 * 86400_000,
})

/**
 * 从文本里抠出「什么时候」。
 * 只认明确说法，认不出就返回 null —— 不许瞎猜。
 *
 * 支持：30分钟后 / 两小时后 / 明天 / 后天 / 今晚 / 三天后 / 明天下午
 * @returns {number|null} 绝对时间戳
 */
export function parseWhen(text, now = Date.now()) {
  const t = String(text ?? '')
  if (!t) return null

  // 「N 个单位后」
  const num = t.match(/(\d+)\s*(分钟|小时|天|周|日|min|h|d|w)\s*(?:之?后|以后|内)/)
  if (num) {
    const ms = UNIT_MS[num[2]]
    if (ms) {
      const at = now + Number(num[1]) * ms
      return at - now <= MAX_HORIZON_MS ? at : null
    }
  }

  // 中文数字：一二三四五六七八九十 天后
  // 注意「三十」是两位数，早期版本只取一位，把「三十分钟后」读成 10 分钟 —— 抓过这个 bug
  const cn = t.match(/([一二两三四五六七八九十]{1,3})\s*(分钟|小时|天|周|日)\s*(?:之?后|以后|内)/)
  if (cn) {
    const n = parseCnNumber(cn[1])
    const ms = UNIT_MS[cn[2]]
    if (n && ms) {
      const at = now + n * ms
      return at - now <= MAX_HORIZON_MS ? at : null
    }
  }

  // 今晚 = 今天 23:00
  if (/今晚|今天晚上/.test(t)) {
    const d = new Date(now)
    d.setHours(23, 0, 0, 0)
    return d.getTime() > now ? d.getTime() : d.getTime() + 86400_000
  }

  // 明天 / 后天（默认当天 12:00 前）
  if (/后天/.test(t)) {
    const d = new Date(now + 2 * 86400_000)
    d.setHours(12, 0, 0, 0)
    return d.getTime()
  }
  if (/明天/.test(t)) {
    const d = new Date(now + 86400_000)
    d.setHours(12, 0, 0, 0)
    return d.getTime()
  }

  return null
}

/** 中文数字转阿拉伯（支持 一/十/二十/三十/两 这类，范围 1~99） */
export function parseCnNumber(s) {
  const map = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const t = String(s ?? '').trim()
  if (!t) return 0
  if (t === '十') return 10
  // 二十 / 三十一
  const m = t.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/)
  if (m) {
    const tens = m[1] ? map[m[1]] : 1
    const ones = m[2] ? map[m[2]] : 0
    return tens * 10 + ones
  }
  // 单个数字
  if (t.length === 1 && map[t]) return map[t]
  return 0
}

/** 「什么」是否说得清：至少 2 个字，且不是纯语气词/纯拖延词 */
export function looksConcrete(what) {
  const s = String(what ?? '').trim()
  if (s.length < 2) return false
  // 纯语气词
  if (/^(好的?|嗯+|行吧?|可以|哦+|喔+|知道了?)[啊呀哦喔。！？]*$/.test(s)) return false
  // 纯拖延词：光说「回头看看」「我看看再说」等于没说
  // 逐个列全，不靠模糊匹配 —— 早期版本漏了「回头看看」里的重复动词
  const stall = [
    '回头', '回头看看', '回头看一下', '回头再讲', '稍后', '稍后看', '待会', '待会再说',
    '等会', '等会儿', '有空', '有空再说', '再说', '看看', '再看看', '我看看', '我想想',
    '我看看再说', '我想想再说', '研究下', '研究一下', '想想',
  ]
  if (stall.includes(s)) return false
  return true
}

/* ---------------- 写入 ---------------- */

/**
 * 记一条承诺。三要素缺一 → 拒收。
 *
 * @param {{scope:string, who?:string, what:string, when?:number, at?:number, sourceText?:string}} p
 */
export async function make(p = {}) {
  const scope = String(p.scope ?? '')
  if (!scope) return { ok: false, code: 'not_allowed', error: '承诺必须带 scope' }

  const who = String(p.who ?? '').trim()
  if (!who) return { ok: false, code: 'incomplete', error: '缺 who：答应谁' }

  const what = String(p.what ?? '').trim()
  if (!looksConcrete(what)) {
    return { ok: false, code: 'incomplete', error: `缺 what：答应的事不具体（${what || '空'}）` }
  }

  const at = Number(p.at) || Date.now()
  const when = Number(p.when) || parseWhen(p.sourceText ?? what, at)
  if (!when) return { ok: false, code: 'incomplete', error: '缺 when：没有可判定的期限' }
  if (when <= at) return { ok: false, code: 'incomplete', error: 'when 在过去，不构成承诺' }

  const state = await load()

  // 同 scope 同 who 同 what 且还开着 → 不重复记，只刷新期限
  const dup = state.items.find(
    (x) => x.scope === scope && x.who === who && x.what === what && (x.status === 'open' || x.status === 'overdue'),
  )
  if (dup) {
    dup.when = Math.min(dup.when, when)
    await save(state)
    return { ok: true, data: { duplicate: true, item: dup } }
  }

  const item = {
    id: nextId(),
    scope,
    who,
    what,
    when,
    at,
    status: 'open',
    sourceText: String(p.sourceText ?? '').slice(0, 200),
    doneAt: null,
    failReason: null,
  }
  state.items.push(item)
  await save(state)

  void audit('promise.make', { id: item.id, scope, who, what, when, eventClass: 'state-change' })
  return { ok: true, data: { duplicate: false, item } }
}

/* ---------------- 代价记账（S1-f） ---------------- */

const DAY = 86400000

/**
 * 承诺落定时的代价：做错要疼，做对也有正分（v12 §六 代价系统 / TQ-3 三档）。
 *
 * 这一步是「自己疼」，不是「被告知后果」：
 *   · 没做到/超期 → bond 按拖多久分三档：当天 -3（medium）、跨天 -5（severe）；
 *   · 做过期之后才补上 → -1（light，丢面子但不是没做到）；
 *   · 准时做到 → +2（v12 §5.1 兑现 +2；对称：做对也有正分）；
 *   · 记账失败绝不许挡承诺流转 —— 外面 try/catch 吞掉。
 */
async function settleCost(item, to, at) {
  try {
    const when = Number(item.when) || 0
    const lateMs = Math.max(0, at - when)

    if (to === 'done') {
      if (at <= when) {
        // 阶段 2 口径（v12 §5.1）：兑现 +2，不是 +1
        await bond.change({ who: item.who, kind: 'fulfilled', reason: `准时做到：${item.what}`, at })
      } else {
        await bond.penalty({ who: item.who, level: 'light', reason: `拖到超时才算做到：${item.what}`, at })
      }
      return
    }

    if (to !== 'failed' && to !== 'overdue') return

    // 三档按拖了多久，不按心情（TQ-3）；食言特例允许到 -5（v12 §5.1 按 N10 分档）
    const level = lateMs >= DAY ? 'severe' : 'medium'
    await bond.penalty({ who: item.who, level, reason: `答应的事没做到：${item.what}`, at })
    // 自我印象：她自己记一笔「我又没做到」，下次回放时看得见（§六 ②）
    await experience.record({
      scope: item.scope,
      who: 'self',
      text: `我又没做到：${item.what}`,
      mine: true,
      at,
    })
  } catch {
    /* 记账失败不影响承诺本身 */
  }
}

/* ---------------- 状态流转 ---------------- */

async function transition(scope, id, to, patch = {}) {
  const state = await load()
  const item = state.items.find((x) => x.id === id && x.scope === scope)
  if (!item) return { ok: false, code: 'not_found', error: '没有这条承诺' }
  if (item.status === 'done' || item.status === 'cancelled') {
    return { ok: false, code: 'not_allowed', error: `已经 ${item.status}，不能再改` }
  }
  item.status = to
  Object.assign(item, patch)
  await save(state)
  void audit('promise.settle', { id, scope, status: to, eventClass: 'state-change', ...patch })
  await settleCost(item, to, Number(item.doneAt) || Date.now())
  return { ok: true, data: item }
}

/** 做完了 */
export function done(scope, id, opts = {}) {
  return transition(scope, id, 'done', { doneAt: Number(opts.at) || Date.now() })
}

/** 没做到，自己认 */
export function fail(scope, id, reason, opts = {}) {
  return transition(scope, id, 'failed', {
    doneAt: Number(opts.at) || Date.now(),
    failReason: String(reason ?? '没做到').slice(0, 120),
  })
}

/** 双方都同意作罢 */
// gate:deferred: 「双方同意作罢」要接对话入口（阶段 1）
export function cancel(scope, id, opts = {}) {
  return transition(scope, id, 'cancelled', { doneAt: Number(opts.at) || Date.now() })
}

/* ---------------- 超期检查 ---------------- */

/**
 * 扫一遍：open 且过了 when → overdue。
 * 这一步必须跑，否则承诺会无声无息地烂在表里。
 */
export async function sweep(opts = {}) {
  const now = Number(opts.now) || Date.now()
  const state = await load()
  const overdue = []
  for (const item of state.items) {
    if (item.status === 'open' && item.when <= now) {
      item.status = 'overdue'
      overdue.push(item)
      void audit('promise.settle', {
        id: item.id,
        scope: item.scope,
        status: 'overdue',
        lateMs: now - item.when,
        eventClass: 'state-change',
      })
    }
  }
  await save(state)
  // 每一条新超期的都要疼一次：她把事拖黄了，好感掉档、自己记一笔
  for (const item of overdue) await settleCost(item, 'overdue', now)
  return { ok: true, data: { overdue: overdue.length, items: overdue } }
}

/**
 * 该认账的承诺，转成一句话让她说。
 * 不许装作没这回事 —— 做不到就认。
 */
// gate:deferred: 到期提醒要接定时任务（阶段 1）
export async function dueLine(scope, opts = {}) {
  const now = Number(opts.now) || Date.now()
  const state = await load()
  const over = state.items.filter((x) => x.scope === scope && x.status === 'overdue')
  if (!over.length) return ''
  const first = over[0]
  const lateMin = Math.max(0, Math.round((now - first.when) / 60_000))
  const who = first.who ? `${first.who}` : '人家'
  return `答应${who}的「${first.what}」已经超了 ${lateMin} 分钟，得说一句。`
}

/** 当前开着的承诺（人设注入用） */
export async function open(scope, opts = {}) {
  const state = await load()
  const items = state.items
    .filter((x) => x.scope === scope && (x.status === 'open' || x.status === 'overdue'))
    .sort((a, b) => a.when - b.when)
    .slice(0, Math.max(1, Number(opts.limit) || 5))
  return { ok: true, data: items }
}

/** 人设注入行 */
export async function line(scope) {
  const { data } = await open(scope, { limit: 3 })
  if (!data.length) return ''
  const parts = data.map((x) => {
    const hhmm = new Date(x.when).toLocaleString('zh-CN', { hour12: false })
    const late = x.status === 'overdue' ? '（已超期）' : ''
    return `${x.what}（答应${x.who}的，${hhmm} 前${late}）`
  })
  return `还答应着的事：${parts.join('；')}。`
}

/** 全部（面板用） */
export async function all() {
  const state = await load()
  const counts = Object.fromEntries(STATUS.map((s) => [s, 0]))
  for (const x of state.items) counts[x.status] = (counts[x.status] ?? 0) + 1
  return { ok: true, data: { items: state.items, counts, total: state.items.length } }
}

/** 注册 tick */
export function registerTicks(scheduler) {
  return scheduler.registerTick({
    id: 'promise.sweep',
    everyMs: 10 * 60 * 1000, // 10 分钟查一次，超期不拖
    catchUp: true,
    run: async ({ now }) => (await sweep({ now })).data,
  })
}

/** 自检 */
export function selfTest() {
  const cases = []
  const now = new Date('2026-12-05T00:00:00+08:00').getTime()

  // 时间解析
  const w1 = parseWhen('三十分钟后给你', now)
  cases.push({ name: '解析「三十分钟后」', pass: w1 === now + 30 * 60_000, got: w1 && (w1 - now) / 60000 })

  const w2 = parseWhen('明天吧', now)
  cases.push({ name: '解析「明天」', pass: typeof w2 === 'number' && w2 > now })

  const w3 = parseWhen('我回头看看', now)
  cases.push({ name: '含糊说法解析不出时间', pass: w3 === null })

  // 具体性
  cases.push({ name: '「帮你查一下天气」算具体', pass: looksConcrete('帮你查一下天气') === true })
  cases.push({ name: '「回头看看」不算具体', pass: looksConcrete('回头看看') === false })
  cases.push({ name: '「好的」不算具体', pass: looksConcrete('好的') === false })

  return { ok: cases.every((c) => c.pass), cases }
}
