/**
 * 调度器：所有定时任务的唯一出口。
 *
 * 与旧库的区别（方案 §2.5.8 / §3.6.9）：
 *   旧 lib/scheduler.js 是「任务闸门」，零 timer；这里才是「调度器」。
 *   两者不合并：本模块决定「什么时候跑」，taskguard 决定「这次能不能跑」。
 *
 * 规则：
 *   集中注册  所有 tick 在一张表里，看得见全貌
 *   单例      startScheduler 幂等
 *   补跑      进程停了 3 天再起，catchUp 任务补跑一次（不是 N 次）
 *   不互相拖  每个 tick 包 try/catch，记 tick.fail
 *   卸载干净  stopScheduler 清掉全部 timer
 *   时间可注入 now() 从本模块拿，测试能拨表
 */
import { audit } from './audit.js'
import { dataPath, readJson } from './store.js'
import { updateJson } from './writequeue.js'

/** tick 注册表：id → {id, everyMs, run, catchUp} */
const ticks = new Map()
/** 运行中的 timer：id → Timeout */
const timers = new Map()
/** 上次成功时间：id → ms */
const lastRun = new Map()

let started = false
/** 可拨的时钟偏移（毫秒） */
let clockOffset = 0
/** 供 tick 判断「上次到这次的间隔」 */
let bootAt = Date.now()
/** 正在执行的 tick：id → Promise（防慢 tick 重入） */
const running = new Map()
let cursorLoaded = false

function cursorPath() {
  return dataPath('scheduler.json')
}

async function loadCursor() {
  if (cursorLoaded) return
  cursorLoaded = true
  try {
    const { data } = await readJson(cursorPath(), null)
    const saved = data && typeof data === 'object' && !Array.isArray(data) ? data.ticks : null
    if (saved && typeof saved === 'object') {
      for (const [id, at] of Object.entries(saved)) {
        if (Number.isFinite(Number(at))) lastRun.set(id, Number(at))
      }
    }
  } catch {
    /* 游标坏了不挡启动；下次成功 tick 会重写 */
  }
}

async function saveCursor(id, at) {
  lastRun.set(id, at)
  try {
    await updateJson(cursorPath(), (raw) => {
      const ticksMap = raw && typeof raw === 'object' && raw.ticks && typeof raw.ticks === 'object' && !Array.isArray(raw.ticks)
        ? { ...raw.ticks }
        : {}
      ticksMap[id] = at
      return { version: 1, ticks: ticksMap }
    }, null)
  } catch {
    /* 游标写失败不影响 tick 本身 */
  }
}

/** 当前时间（含拨表偏移） */
export function now() {
  return Date.now() + clockOffset
}

/** 拨表：测试用。正数往前跳。 */
// gate:test-only
export function advance(ms) {
  clockOffset += Number(ms) || 0
  return now()
}

/** 复位时钟 */
// gate:test-only
export function resetClock() {
  clockOffset = 0
  bootAt = Date.now()
  lastRun.clear()
  cursorLoaded = false
  void updateJson(cursorPath(), () => ({ version: 1, ticks: {} }), null).catch(() => {})
}

/**
 * 注册一个 tick。
 * @param {{id:string, everyMs:number, run:(ctx:object)=>any, catchUp?:boolean}} spec
 */
export function registerTick(spec) {
  const id = String(spec?.id ?? '')
  const everyMs = Number(spec?.everyMs)
  if (!id) return { ok: false, code: 'not_allowed', error: 'registerTick 缺少 id' }
  if (!Number.isFinite(everyMs) || everyMs < 1000) {
    return { ok: false, code: 'not_allowed', error: `tick ${id} 的 everyMs 必须 ≥1000` }
  }
  if (typeof spec.run !== 'function') {
    return { ok: false, code: 'not_allowed', error: `tick ${id} 缺少 run` }
  }
  ticks.set(id, {
    id,
    everyMs: Math.floor(everyMs),
    run: spec.run,
    catchUp: Boolean(spec.catchUp),
  })
  return { ok: true, data: { id, everyMs } }
}

/** 注销 */
// gate:test-only
export function unregisterTick(id) {
  const had = ticks.delete(id)
  const t = timers.get(id)
  if (t) {
    clearInterval(t)
    timers.delete(id)
  }
  lastRun.delete(id)
  return { ok: true, data: { removed: had } }
}

/** 表里所有 tick（面板展示 + 测试断言） */
export function listTicks() {
  return [...ticks.values()].map((t) => ({
    id: t.id,
    everyMs: t.everyMs,
    catchUp: t.catchUp,
    lastRunAt: lastRun.get(t.id) ?? null,
    armed: timers.has(t.id),
  }))
}

/**
 * 手动跑一个 tick（测试/harness 用，不依赖真实等待）。
 * @returns {Promise<{ok:boolean, data?:any, code?:string, error?:string}>}
 */
export async function runTick(id, ctx = {}) {
  const t = ticks.get(id)
  if (!t) return { ok: false, code: 'not_found', error: `没有注册 tick：${id}` }
  if (running.has(id)) return { ok: true, data: { skipped: 'in_flight' } }
  const at = now()
  const job = (async () => {
    const out = await t.run({ id, now: at, ...ctx })
    await saveCursor(id, at)
    return { ok: true, data: out }
  })()
  running.set(id, job)
  try {
    return await job
  } catch (err) {
    const msg = String(err?.message ?? err)
    // 单个失败不影响别的
    void audit('tick.fail', { tick: id, error: msg })
    return { ok: false, code: 'error', error: msg }
  } finally {
    running.delete(id)
  }
}

/**
 * 补跑：进程停过，catchUp 任务各补一次（不是补 N 次）。
 * @param {number} downtimeMs 停机时长
 */
export async function catchUp(restartAt = Date.now()) {
  await loadCursor()
  const ran = []
  for (const t of ticks.values()) {
    if (!t.catchUp) continue
    const last = lastRun.get(t.id)
    // 没有历史游标（全新安装）不猜停机；有游标才按真实间隔补一次。
    if (last == null) continue
    const gap = restartAt - last
    if (gap < t.everyMs) continue
    // 只补一次
    await runTick(t.id, { catchUp: true })
    ran.push(t.id)
    void audit('tick.catchup', { tick: t.id, gapMs: gap })
  }
  return { ok: true, data: { ran } }
}

/**
 * 启动调度。幂等。
 * @param {{catchUpEnabled?:boolean}} opts
 */
export function startScheduler(opts = {}) {
  if (started) return { ok: true, data: { already: true, ticks: ticks.size } }
  started = true
  bootAt = Date.now()

  for (const t of ticks.values()) {
    if (timers.has(t.id)) continue
    const h = setInterval(() => {
      void runTick(t.id)
    }, t.everyMs)
    // 不阻止进程退出（Node 侧；宿主里无所谓）
    if (typeof h?.unref === 'function') h.unref()
    timers.set(t.id, h)
  }

  if (opts.catchUpEnabled !== false) {
    // 先把持久游标读进来，再比较重启时间；不能拿刚设的 bootAt 当停机起点。
    void (async () => {
      await loadCursor()
      await catchUp(Date.now())
    })()
  }

  return { ok: true, data: { started: true, ticks: ticks.size } }
}

/** 停止并清干净。卸载时必须调。 */
export async function stopScheduler() {
  let cleared = 0
  for (const [id, h] of timers) {
    clearInterval(h)
    timers.delete(id)
    cleared++
  }
  started = false
  // 不取消在途 tick（它们没有 AbortSignal 契约），但卸载/测试收尾要等它们落定，
  // 否则旧 tick 还会在「已停止」后继续写盘。
  await Promise.allSettled([...running.values()])
  return { ok: true, data: { cleared } }
}

/** 是否在跑 */
// gate:test-only
export function isStarted() {
  return started
}

/** 残留 timer 数（验收用：stop 后必须是 0） */
// gate:test-only
export function activeTimers() {
  return timers.size
}

/** 自检 */
export function selfTest() {
  return {
    ok: true,
    ticks: ticks.size,
    started,
    activeTimers: activeTimers(),
  }
}
