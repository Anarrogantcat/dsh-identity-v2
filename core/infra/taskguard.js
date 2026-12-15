/**
 * 任务闸门：跑任务之前先过八道闸。
 *
 * 来源：旧库 lib/scheduler.js（178 行）改名搬过来。
 * 它从来不是调度器——没有 timer、没有 tick 表、没有 catchUp。
 * 它干的是「这次能不能跑」：幂等 / 租约 / 退避熔断 / 预算 / 并发 / 超时。
 *
 * 与 scheduler 的分工：
 *   scheduler 决定「什么时候跑」
 *   taskguard 决定「这次能不能跑」
 * 合在一起会把时间和策略耦死，测试也没法单独拨表。
 */
import { join } from 'node:path'
import { dataRoot, readJson, writeJsonNow } from './store.js'
import { audit } from './audit.js'

export const GUARD_DEFAULTS = Object.freeze({
  leaseMs: 90_000,
  execTimeoutMs: 120_000,
  maxFails: 3,
  backoffBaseMs: 60_000,
  allowBotOrigin: false,
})

function statePath() {
  return join(dataRoot(), 'taskguard.json')
}

const pad = (n) => String(n).padStart(2, '0')
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const endOfDay = (now = Date.now()) => {
  const d = new Date(now)
  d.setHours(23, 59, 59, 999)
  return d.getTime()
}

async function loadState() {
  const { data } = await readJson(statePath(), null)
  const base = { version: 1, tasks: {} }
  if (!data || typeof data !== 'object' || !data.tasks || typeof data.tasks !== 'object') return base
  return data
}

async function saveState(s) {
  // 必须等落盘：幂等判据（lastDay/lastRunKey）是读文件的，没写完就返回会让
  // 紧接着的第二次调用读到旧状态、把同一个 runKey 再跑一遍（阶段 9 实测踩到）。
  // 落盘失败不影响正确性（最坏是原本幂等的跑两次），所以吞掉错误。
  try { await writeJsonNow(statePath(), s) } catch { /* 丢了最坏多跑一次 */ }
}

/** 全局单并发：串行队列 */
let chain = Promise.resolve()
/** 本进程内仍在执行的 key（超时后旧 work 没真正 settle 前，不允许同 key 再入） */
const activeTasks = new Set()
function enqueue(fn) {
  const p = chain.then(fn, fn)
  chain = p.catch(() => {})
  return p
}

/** 查某任务的状态 */
// gate:test-only
export async function taskState(key) {
  const s = await loadState()
  return s.tasks[key] ? structuredClone(s.tasks[key]) : null
}

/** 清某任务状态（面板「重置」用） */
// gate:test-only
export async function resetTask(key) {
  const s = await loadState()
  delete s.tasks[key]
  await saveState(s)
  return { ok: true }
}

/**
 * 跑一个任务，先过闸。
 *
 * 注意顺序：**租约/熔断/退避/幂等这几道闸必须在排队之前判**。
 * 否则全局单并发会把第二次调用排到第一次之后，等轮到它时第一次已经
 * finally 清掉租约了 —— 闸形同虚设（这个 bug 在阶段 0 冒烟里被抓到过）。
 *
 * @param {{key:string, kind?:string, origin?:string, runKey?:string, estimate?:number,
 *          budgetCheck?:(ctx:object)=>{allow:boolean,degrade?:boolean,reason?:string},
 *          timeoutMs?:number, allowBotOrigin?:boolean, now?:number, guard?:object}} opts
 * @param {(ctx:object)=>Promise<any>} fn
 */
export async function runTask(opts, fn) {
  const started = Date.now()
  const at = Number(opts.now) || started
  const key = String(opts.key ?? '')
  const kind = String(opts.kind ?? 'task')
  const origin = String(opts.origin ?? 'timer')
  const runKey = String(opts.runKey ?? `${kind}:${today(new Date(at))}`)
  const cfg = { ...GUARD_DEFAULTS, ...(opts.guard ?? {}) }

  if (!key) return { ran: false, skipped: true, reason: '缺少 key' }
  if (activeTasks.has(key)) return { ran: false, skipped: true, reason: '任务正在运行（上一次执行还没真正结束）' }

  // 闸 1 来源
  if (origin === 'bot' && !(opts.allowBotOrigin ?? cfg.allowBotOrigin)) {
    return { ran: false, skipped: true, reason: '来源是 bot，禁止触发自动任务' }
  }

  // ---- 以下闸在排队之前判（关键） ----
  const pre = await checkGates({ key, kind, runKey, at, cfg, opts })
  if (!pre.pass) return pre.reject

  // 只剩真正要跑的才进单并发队列
  return enqueue(async () => {
    // 排队期间可能被别人抢了，进队列后再判一次（双检）
    const again = await checkGates({ key, kind, runKey, at: Number(opts.now) || Date.now(), cfg, opts })
    if (!again.pass) return again.reject
    if (activeTasks.has(key)) return { ran: false, skipped: true, reason: '任务正在运行（上一次执行还没真正结束）' }

    return execute({ key, kind, runKey, at, cfg, opts, fn, started })
  })
}

/** 过闸检查：返回值 {pass:true} 或 {pass:false, reject:{...}} */
async function checkGates({ key, runKey, at, cfg, opts }) {
  const s = await loadState()
  const t = s.tasks[key] ?? {}
  const nowAt = Number(opts?.now) || Date.now()

  // 租约：正在跑且没过期
  if (Number(t.leaseUntil ?? 0) > nowAt) {
    return { pass: false, reject: { ran: false, skipped: true, reason: '任务正在运行（租约未过期）' } }
  }
  // 熔断：今天被禁用
  if (Number(t.disabledUntil ?? 0) > nowAt) {
    return { pass: false, reject: { ran: false, skipped: true, reason: '连续失败已禁用，今天不再跑' } }
  }
  // 退避
  if (Number(t.nextAllowedAt ?? 0) > nowAt) {
    const wait = Math.ceil((t.nextAllowedAt - nowAt) / 1000)
    return { pass: false, reject: { ran: false, skipped: true, reason: `退避中，等 ${wait} 秒` } }
  }
  // 幂等：同一天同 runKey 已成功
  if (t.lastDay === today(new Date(nowAt)) && t.lastRunKey === runKey && t.ok) {
    return { pass: false, reject: { ran: false, skipped: true, reason: '今天已经跑过（幂等）' } }
  }
  // 预算
  if (typeof opts?.budgetCheck === 'function') {
    const b = opts.budgetCheck({ key, estimate: Number(opts?.estimate) || 0, now: nowAt }) || {}
    if (!b.allow) return { pass: false, reject: { ran: false, skipped: true, reason: String(b.reason ?? '预算不足') } }
    if (b.degrade) {
      return {
        pass: false,
        reject: { ran: false, skipped: true, degrade: true, reason: String(b.reason ?? '预算不足，改走降级') },
      }
    }
  }
  return { pass: true, state: s, task: t }
}

/** 真执行：占租约 → 跑 → 收尾 */
async function execute({ key, kind, runKey, at, cfg, opts, fn, started }) {
  activeTasks.add(key)
  let work = null
  let timedOut = false
  try {
    const s = await loadState()
    const t = s.tasks[key] ?? {}
    s.tasks[key] = { ...t, leaseUntil: (Number(opts?.now) || Date.now()) + cfg.leaseMs, running: true }
    await saveState(s)

    const timeout = Number(opts?.timeoutMs) || cfg.execTimeoutMs
    const controller = new AbortController()
    let result
    let error = null
    let timer = null
    try {
      work = Promise.resolve().then(() => fn({ key, kind, runKey, now: at, signal: controller.signal }))
      work.catch(() => {})
      const timeoutPromise = new Promise((_, rej) => {
        timer = setTimeout(() => {
          timedOut = true
          try { controller.abort() } catch { /* ignore */ }
          rej(new Error('执行超时'))
        }, timeout)
        if (typeof timer?.unref === 'function') timer.unref()
      })
      result = await Promise.race([work, timeoutPromise])
    } catch (err) {
      error = String(err?.message ?? err)
    } finally {
      if (timer) clearTimeout(timer)
    }

    const fin = await loadState()
    const cur = fin.tasks[key] ?? {}
    const ms = Date.now() - started

    if (error) {
      const fails = Number(cur.fails ?? 0) + 1
      const disabled = fails >= cfg.maxFails
      fin.tasks[key] = {
        ...cur,
        running: false,
        leaseUntil: 0,
        ok: false,
        fails,
        lastError: error.slice(0, 200),
        lastAt: Date.now(),
        disabledUntil: disabled ? endOfDay(Date.now()) : 0,
        nextAllowedAt: disabled ? 0 : Date.now() + cfg.backoffBaseMs * 2 ** Math.max(0, fails - 1),
      }
      await saveState(fin)
      void audit('tick.fail', { tick: key, error: error.slice(0, 120), ms, fails })
      return { ran: true, error, ms }
    }

    fin.tasks[key] = {
      ...cur,
      running: false,
      leaseUntil: 0,
      ok: true,
      fails: 0,
      lastDay: today(new Date(Number(opts?.now) || Date.now())),
      lastRunKey: runKey,
      lastAt: Date.now(),
      disabledUntil: 0,
      nextAllowedAt: 0,
    }
    await saveState(fin)
    return { ran: true, ms, result }
  } finally {
    // 超时只是不再等结果，不代表旧 work 已停止。旧 work 没真正 settle 前
    // 不能让同 key 再入（否则会并发写状态/重复副作用）；AbortSignal 已递给 fn。
    if (timedOut && work) {
      Promise.resolve(work).then(() => {}, () => {}).finally(() => activeTasks.delete(key))
    } else {
      activeTasks.delete(key)
    }
  }
}

/** 等闸门队列落定（测试收尾） */
// gate:test-only
export async function drainGuard() {
  await chain.catch(() => {})
}

/** 清闸门状态（测试隔离） */
// gate:test-only
export async function resetGuard() {
  // 顺序很关键：必须先等队列落定，再写空状态。
  // 反过来的话，先前某个 fire-and-forget 的 saveState 会在清空之后才落盘，
  // 把已清的状态又写回来 —— 表现就是「单独跑通过、连跑挂」，查了半天。
  await chain.catch(() => {})
  await writeJsonNow(statePath(), { version: 1, tasks: {} })
  chain = Promise.resolve()
}
