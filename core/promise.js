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
import { dataPath, readJson, writeJsonNow } from './infra/store.js'
import { withFileLock } from './infra/writequeue.js'
import { audit } from './infra/audit.js'
import { loadConfig } from './infra/config.js'
import * as bond from './bond.js'
import * as experience from './experience.js'

/** 承诺状态（doing = 执行中占位，防同一条被跑两次；阶段 5 S5-b） */
export const STATUS = Object.freeze(['open', 'doing', 'overdue', 'done', 'failed', 'cancelled'])

/** doing 占位超时：2× 这个值没回来 → 退回 open 重试一次（S5-b） */
export const DOING_TIMEOUT_MS = 5 * 60 * 1000

/** due tick 每 5 分钟一次；在这个宽限内完成算按时，避免正常 tick 永远拿不到 +2。 */
export const DUE_INTERVAL_MS = 5 * 60 * 1000
export const ON_TIME_GRACE_MS = DUE_INTERVAL_MS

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
  // 调用方都在 withFileLock(promisePath()) 内；直接原子写避免再次入队自锁。
  return writeJsonNow(promisePath(), { ...state, version: 1 })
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

/* ---------------- 入口判断（阶段 5 / S5-a，v12 §6.4） ---------------- */

/** 请求词：出现这些才可能是「她在被要求做事」 */
const REQUEST_RE = /(帮我|提醒我|叫我|记得|记着|到时候|替我|拜托)/

/**
 * 能力外 / 危险：这些不是「不确定」，是**办不了**。
 * 写死词表，不做语义猜测（语义判断归阶段 6/8）。
 */
const OUT_OF_REACH_RE =
  /(转账|付钱|付款|打钱|借钱给|帮我买|帮我下单|下单|黑进|破解|盗|帮我删|删掉|删库|攻击|人肉|查开房|查身份证)/

/** 从原文里抠出「答应干什么」：去掉请求词与开头的时间词 */
export function extractWhat(text) {
  let s = String(text ?? '').trim()
  const lead = /^(?:(?:明天|后天|今晚|今天)\s*(?:上午|下午|晚上)?|(?:上午|下午|晚上))?\s*(?:提醒我|帮我|叫我|记得|记着|到时候|替我|拜托)+/
  s = s.replace(lead, '').trim()
  s = s.replace(/^[，,。！？!?：:\s]+|[，,。！？!?：:\s]+$/g, '')
  return s.slice(0, 80)
}

/** 动作推断：写死词表。action 决定到点交给执行器干什么 */
export function inferAction(what) {
  const s = String(what ?? '')
  if (/(提醒|叫我|别忘了|记得)/.test(s)) return 'remind'
  if (/(查|搜|问|找|看看|看下|了解一下)/.test(s)) return 'lookup'
  return 'text'
}

/**
 * 入口判断：收到一句话，先判断「能办吗」。**只判断，不改库。**
 *
 *   accept      能办（说得清 + 有期限）
 *   conditional 不确定 → 答应带条件（没说到时间，默认 24h 内给回音）
 *   decline     办不了（当场说办不了，不记）
 *   none        不是请求 / 说不清（不记）
 *
 * @returns {{ok:true, data:{decision, reason, draft?:{what,when,action,condition}}}}
 */
export function consider(p = {}) {
  const text = String(p.text ?? '').trim()
  const at = Number(p.at) || Date.now()

  if (!text) return { ok: true, data: { decision: 'none', reason: '空消息' } }

  // 只有一条消息里同时有「请求」意味才往下判断；纯陈述/感叹不产生承诺
  if (!REQUEST_RE.test(text)) return { ok: true, data: { decision: 'none', reason: '不是请求' } }

  // 办不了：先拒，不记（v12 §6.4「当场说办不了」）
  if (OUT_OF_REACH_RE.test(text)) {
    return { ok: true, data: { decision: 'decline', reason: '这个我办不了' } }
  }

  const what = extractWhat(text)
  // 说不清干什么（「好的」「回头看看」类）→ 不记
  if (!looksConcrete(what)) {
    return { ok: true, data: { decision: 'none', reason: `没说要做什么（${what || '空'}）` } }
  }

  const when = parseWhen(text, at)
  // 「提醒我/叫我」在请求词里已经被剥掉，但动作本身仍是提醒 —— 从原文判，不从 what 判
  const action = /(提醒|叫我)/.test(text) ? 'remind' : inferAction(what)

  // 说得清、有期限 → 答应
  if (when) {
    return { ok: true, data: { decision: 'accept', reason: '能办', draft: { what, when, action, condition: false } } }
  }

  // 说得清、没期限 → 带条件答应（默认 24h 内给回音）
  return {
    ok: true,
    data: {
      decision: 'conditional',
      reason: '没说到什么时候，我试试，有结果跟你说',
      draft: { what, when: at + 24 * 3600_000, action, condition: true },
    },
  }
}

/* ---------------- 主动回话出口（宿主注入，core 不 import channels） ---------------- */

let deliverFn = null
let executorFn = null

/** 宿主接进来：承诺结果主动说出去（bootstrap 接 link.send；测试接收集器） */
export function setDeliver(fn) {
  deliverFn = typeof fn === 'function' ? fn : null
  return { ok: true }
}

/** 读回当前出口（多通道接力时先试前一个，发不出去再换下一个） */
export function getDeliver() {
  return deliverFn
}

/** 执行器：到点真去做。默认占位（能力层阶段 7 接真通道） */
// gate:test-only
export function setExecutor(fn) {
  executorFn = typeof fn === 'function' ? fn : null
  return { ok: true }
}

function defaultExecutor(item) {
  // 只做默认链路真的能兑现的那一种：到点提醒（真正的动作就是把提醒发出去）。
  // 其余动作没有接上真实执行器时必须诚实失败，绝不能返回假成功。
  if (String(item?.action ?? '') === 'remind') {
    return { ok: true, text: `到点提醒你：${item.what}` }
  }
  return {
    ok: false,
    error: `还没接上能真正办这件事的执行器（${String(item?.action ?? 'unknown')}）`,
  }
}

/* ---------------- 写入 ---------------- */

/**
 * 记一条承诺。三要素缺一 → 拒收。
 *
 * @param {{scope:string, who?:string, what:string, when?:number, at?:number, sourceText?:string}} p
 */
export async function make(p = {}) {
  return withFileLock(promisePath(), async () => {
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
    if (p.owner === true) dup.owner = true
    await save(state)
    return { ok: true, data: { duplicate: true, item: dup } }
  }

  const sourceText = String(p.sourceText ?? what).slice(0, 200)
  const important = p.important === true || /(重要|务必|必须|千万|一定|不能忘|别忘|答应我)/.test(sourceText)
  const costLevel = ['light', 'medium', 'severe'].includes(p.costLevel) ? p.costLevel : null
  const item = {
    id: nextId(),
    scope,
    who,
    what,
    when,
    at,
    status: 'open',
    owner: p.owner === true,
    important,
    costLevel,
    discovered: false,
    costSettledAt: null,
    overdueAt: null,
    // 阶段 5（S5-a）：结构补齐 —— 到点什么去办、谁要的、原请求、是否带条件
    requester: who,
    action: String(p.action ?? '').trim() || inferAction(what),
    asked: sourceText,
    condition: Boolean(p.condition),
    result: null,
    claimedAt: null,
    retry: 0,
    sourceText,
    doneAt: null,
    failReason: null,
  }
  state.items.push(item)
  await save(state)

  void audit('promise.make', { id: item.id, scope, who, what, when, eventClass: 'state-change' })
  return { ok: true, data: { duplicate: false, item } }
  })
}

/* ---------------- 代价记账（S1-f） ---------------- */

/**
 * 承诺落定时的代价：做错要疼，做对也有正分（v12 §六 代价系统 / TQ-3 三档）。
 *
 * 2026-12-15 整改：
 *   · 只在终态（done/failed）结一次账；overdue 只是状态，不再立即扣分，避免 sweep 与 due 双扣。
 *   · 档位按 N10 的语义（重要 + 被发现）而不是拖了多少天；默认 medium（-3）。
 *   · due tick 每 5 分钟一次，5 分钟宽限内完成仍算按时，否则 +2 在正常调度下几乎不可达。
 *   · 主人使用统一账本键 owner，真实 QQ 号不再另开一份好感曲线。
 */
async function settleCost(item, to, at) {
  try {
    const when = Number(item.when) || 0
    const who = item.owner === true ? 'owner' : item.who
    const owner = item.owner === true
    if (to === 'done') {
      if (at <= when + ON_TIME_GRACE_MS) {
        await bond.change({ who, owner, kind: 'fulfilled', reason: `准时做到：${item.what}`, at })
      } else {
        await bond.penalty({ who, owner, level: 'light', reason: `拖到超时才算做到：${item.what}`, at })
      }
      return
    }

    if (to !== 'failed') return

    const explicit = ['light', 'medium', 'severe'].includes(item.costLevel) ? item.costLevel : null
    const level = explicit ?? (item.important === true && item.discovered === true ? 'severe' : 'medium')
    await bond.penalty({ who, owner, level, reason: `答应的事没做到：${item.what}`, at })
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
  return withFileLock(promisePath(), async () => {
  const state = await load()
  const item = state.items.find((x) => x.id === id && x.scope === scope)
  if (!item) return { ok: false, code: 'not_found', error: '没有这条承诺' }
  if (item.status === 'done' || item.status === 'failed' || item.status === 'cancelled') {
    return { ok: false, code: 'not_allowed', error: `已经 ${item.status}，不能再改` }
  }
  const terminal = to === 'done' || to === 'failed' || to === 'cancelled'
  if (terminal && item.costSettledAt) {
    return { ok: false, code: 'not_allowed', error: '这笔承诺的代价已经结过，不能重复结算' }
  }
  item.status = to
  Object.assign(item, patch)
  if (terminal && to !== 'cancelled') item.costSettledAt = Number(item.doneAt) || Date.now()
  await save(state)
  void audit('promise.settle', { id, scope, status: to, eventClass: 'state-change', ...patch })
  if (terminal && to !== 'cancelled') await settleCost(item, to, Number(item.doneAt) || Date.now())
  return { ok: true, data: item }
  })
}

/** 做完了。opts.result = 办完的交代（主动回话说的就是它） */
export function done(scope, id, opts = {}) {
  return transition(scope, id, 'done', {
    doneAt: Number(opts.at) || Date.now(),
    ...(opts.result ? { result: String(opts.result).slice(0, 200) } : {}),
  })
}

/** 没做到，自己认 */
export function fail(scope, id, reason, opts = {}) {
  return transition(scope, id, 'failed', {
    doneAt: Number(opts.at) || Date.now(),
    failReason: String(reason ?? '没做到').slice(0, 120),
    discovered: opts.discovered === true,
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
  return withFileLock(promisePath(), async () => {
  const now = Number(opts.now) || Date.now()
  const state = await load()
  const overdue = []
  for (const item of state.items) {
    if (item.status === 'open' && item.when <= now) {
      item.status = 'overdue'
      item.overdueAt = item.overdueAt ?? now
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
  // overdue 只改状态。真正的代价在 due 走完成/失败终态时只结一次，
  // 不在这里提前扣，否则随后 done/failed 会双扣。
  return { ok: true, data: { overdue: overdue.length, items: overdue } }
  })
}

/* ---------------- 执行链（阶段 5 / S5-b，v12 §6.4） ---------------- */

/**
 * 承诺到点 / 执行中：真去办，办完主动说。
 *
 * 幂等：先占位 doing 再调执行器 —— 同一条承诺不会被跑两次。
 * 超时：doing 超过 2×DOING_TIMEOUT_MS 还没回来 → 退 open 重试一次 → 再超时 failed。
 * 老实：失败走 fail()（技术验收「fail() 有调用点」），认账 + 代价（N10）。
 *
 * @param {{now?:number, scope?:string, executor?:Function}} opts
 *   scope 不传 = 扫全部（tick 用）；测试可只扫一个 scope。
 */
export async function due(opts = {}) {
  const now = Number(opts.now) || Date.now()
  const scopeFilter = opts.scope ? String(opts.scope) : ''
  const exec = typeof opts.executor === 'function' ? opts.executor : (executorFn ?? defaultExecutor)
  // 领取阶段必须原子：两个并发 due 不能同时把同一条从 open 领成 doing 后各执行一次。
  // 执行器与 done/fail 在锁外运行，避免外部慢调用把整个承诺账本卡住。
  const batch = await withFileLock(promisePath(), async () => {
    const state = await load()
    const claimed = []
    const timeouts = []
    let retried = 0

    for (const item of state.items) {
      // 1) 执行中超时：2×超时没回来 → 退 open 重试一次；再超时 → 判失败
      if (item.status === 'doing') {
        const claimedAt = Number(item.claimedAt) || Number(item.when) || now
        if (now - claimedAt <= 2 * DOING_TIMEOUT_MS) continue
        if ((Number(item.retry) || 0) < 1) {
          item.status = 'open'
          item.retry = (Number(item.retry) || 0) + 1
          retried += 1
          void audit('promise.retry', { id: item.id, scope: item.scope, eventClass: 'state-change' })
        } else {
          timeouts.push(item)
        }
        continue
      }

      // 2) 到点：先占位，再真做
      if ((item.status === 'open' || item.status === 'overdue') && Number(item.when) <= now) {
        if (scopeFilter && item.scope !== scopeFilter) continue
        item.status = 'doing'
        item.claimedAt = now
        claimed.push(item)
      }
    }

    await save(state)
    return { claimed, timeouts, retried }
  })
  const { claimed, timeouts, retried } = batch

  for (const item of claimed) {
    void audit('promise.claim', { id: item.id, scope: item.scope, action: item.action, eventClass: 'state-change' })
  }

  const out = { done: 0, failed: 0, retried, delivered: 0 }

  // 3) 超时两次的：认账（fail 有调用点）+ 主动说
  for (const item of timeouts) {
    const f = await fail(item.scope, item.id, '执行超时，两次都没回来', { at: now })
    if (f?.ok) {
      out.failed += 1
      const sent = await deliverResult(item, { ok: false, text: '执行超时，两次都没回来' }, now)
      out.delivered += sent ? 1 : 0
    }
  }

  for (const item of claimed) {
    let result
    try {
      result = await exec(item)
    } catch (err) {
      result = { ok: false, error: String(err?.message ?? err).slice(0, 120) }
    }
    const ok = result?.ok === true
    const text = ok ? String(result?.text ?? `办好了：${item.what}`) : String(result?.error ?? '没办成')
    if (ok) {
      const d = await done(item.scope, item.id, { at: now, result: text })
      if (d.ok) out.done += 1
    } else {
      const f = await fail(item.scope, item.id, text, { at: now })
      if (f.ok) out.failed += 1
    }
    const sent = await deliverResult(item, { ok, text }, now)
    out.delivered += sent ? 1 : 0
  }

  return { ok: true, data: out }
}

/**
 * 主动说结果：办好了/没办成/认账。
 * 出口是宿主注入的 deliverFn（bootstrap 接 link.send；测试接收集器）。
 * 发送失败只记审计，不改承诺状态。
 */
async function deliverResult(item, result, now) {
  const what = String(item.what ?? '').slice(0, 60)
  let text
  if (result.ok) text = `你让我${what}的事，办好了：${result.text}`
  else text = `你让我${what}的事，我没办成：${result.text}。对不起。`

  let sent = false
  try {
    if (typeof deliverFn === 'function') {
      const r = await deliverFn({ scope: item.scope, text, id: item.id })
      sent = r?.ok !== false
    }
  } catch {
    /* 发送失败不影响承诺本身 */
  }
  void audit('promise.deliver', {
    id: item.id,
    scope: item.scope,
    sent,
    text: text.slice(0, 60),
    eventClass: 'state-change',
  })
  return sent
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

/** 注册 tick：扫超期（10 分钟）+ 到点执行（5 分钟）。两个都要有，少一个就是断链。 */
export function registerTicks(scheduler) {
  const a = scheduler.registerTick({
    id: 'promise.sweep',
    everyMs: 10 * 60 * 1000, // 10 分钟查一次，超期不拖
    catchUp: true,
    run: async ({ now }) => (await sweep({ now })).data,
  })
  const b = scheduler.registerTick({
    id: 'promise.due',
    everyMs: 5 * 60 * 1000, // 到点 5 分钟内去办（v12 §6.4）
    catchUp: true,
    run: async ({ now }) => (await due({ now })).data,
  })
  if (a?.ok === false) return a
  if (b?.ok === false) return b
  return { ok: true, data: { registered: ['promise.sweep', 'promise.due'] } }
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

  // 入口判断（阶段 5）
  const dec = consider({ text: '帮我转账给张三', at: now })
  cases.push({ name: '能力外的请求当场拒', pass: dec.data.decision === 'decline', got: dec.data.decision })
  const acc = consider({ text: '明天下午提醒我交电费', at: now })
  cases.push({
    name: '说得清有期限 → 答应',
    pass: acc.data.decision === 'accept' && acc.data.draft.what === '交电费' && acc.data.draft.action === 'remind',
    got: acc.data.draft?.what,
  })
  const cond = consider({ text: '帮我看看那个问题', at: now })
  cases.push({
    name: '没期限 → 带条件答应',
    pass: cond.data.decision === 'conditional' && cond.data.draft.condition === true,
    got: cond.data.decision,
  })
  cases.push({ name: '不是请求不记', pass: consider({ text: '今天天气不错', at: now }).data.decision === 'none' })

  return { ok: cases.every((c) => c.pass), cases }
}
