/**
 * 出图排队：控制「同一时间只画几张」「谁先画」「忙的时候怎么办」。
 *
 * 为什么单独一层：
 *   旧库把限流写在 draw.js 里，跟业务判断、提示词、HTTP 全混在一起，
 *   结果是「今天怎么画得慢」这种问题没法定位 —— 不知道是卡在限额、卡在忙闲、
 *   还是卡在 ComfyUI 本身。
 *
 * 这一层只管三件事：
 *   1 并发上限（同时最多几张）
 *   2 每人/每群的频次（避免一个人刷屏）
 *   3 忙闲判断（打游戏时先不画，等空了再说）
 *
 * 一条底线：**不许悄悄丢任务**。
 * 拒绝了要说清是哪个原因（忙/超频/队列满），让上层能给人一句话。
 */
import { check as busyCheck } from '../sources/busyguard.js'

/** 默认参数 */
export const QUEUE_DEFAULTS = Object.freeze({
  /** 同时最多跑几张 */
  concurrency: 1,
  /** 队列上限，超了就拒 */
  maxPending: 10,
  /** 每人每天最多几张 */
  perUserPerDay: 20,
  /** 每群每小时最多几张 */
  perGroupPerHour: 20,
  /** 忙的时候：defer 等空了跑 / drop 直接拒 */
  onBusy: 'defer',
  /** 最多等多久（毫秒），超时就放弃 */
  maxDeferMs: 600_000,
})

/**
 * 造一个队列。
 *
 * @param {{
 *   cfg?:object,
 *   busyProbe?:()=>Promise<object>|object,
 *   now?:()=>number,
 *   onDefer?:(info:object)=>void,
 * }} opts
 */
export function createQueue(opts = {}) {
  const c = { ...QUEUE_DEFAULTS, ...(opts.cfg?.draw?.queue ?? {}) }
  const now = opts.now ?? (() => Date.now())

  /** 正在跑的 */
  let running = 0
  /** 等待中的 { id, userKey, groupKey, run, resolve, reject, enqueuedAt } */
  const pending = []
  /** 频次记录：key → [时间戳...] */
  const hits = new Map()
  let seq = 0

  const dayKey = (t) => new Date(t).toISOString().slice(0, 10)
  const hourKey = (t) => new Date(t).toISOString().slice(0, 13)

  function countIn(map, key, prefix, windowMs) {
    const arr = map.get(key) ?? []
    const cut = now() - windowMs
    return arr.filter((t) => t >= cut).length
  }

  function record(m, key, limit) {
    const arr = (m.get(key) ?? []).filter((t) => now() - t < 86_400_000)
    arr.push(now())
    m.set(key, arr)
    // 防止 map 无限长
    if (m.size > limit) {
      const oldest = [...m.entries()].sort((a, b) => (a[1][0] ?? 0) - (b[1][0] ?? 0))[0]
      if (oldest) m.delete(oldest[0])
    }
  }

  /** 检查频次 */
  function checkRate(userKey, groupKey) {
    if (userKey) {
      const k = `u:${userKey}`
      const n = countIn(hits, k, '', 86_400_000)
      if (n >= c.perUserPerDay) {
        return { ok: false, reason: 'per-user', detail: `今天已经画了 ${n} 张，上限 ${c.perUserPerDay}` }
      }
    }
    if (groupKey) {
      const k = `g:${groupKey}:${hourKey(now())}`
      const n = countIn(hits, k, '', 3_600_000)
      if (n >= c.perGroupPerHour) {
        return { ok: false, reason: 'per-group', detail: `本群这小时画了 ${n} 张，上限 ${c.perGroupPerHour}` }
      }
    }
    return { ok: true }
  }

  /** 记账 */
  function consume(userKey, groupKey) {
    if (userKey) record(hits, `u:${userKey}`, 500)
    if (groupKey) record(hits, `g:${groupKey}:${hourKey(now())}`, 500)
  }

  /** 尝试推进队列 */
  async function pump() {
    if (running >= c.concurrency) return
    const next = pending.shift()
    if (!next) return

    running++
    try {
      const out = await next.run()
      next.resolve(out)
    } catch (err) {
      next.reject(err)
    } finally {
      running--
      // 继续下一个，不递归太深
      if (pending.length) setTimeout(() => void pump(), 0)
    }
  }

  /**
   * 提交一个画图任务。
   *
   * @param {{
   *   userKey?:string,
   *   groupKey?:string,
   *   run:()=>Promise<any>,
   *   busyProbe?:object,
   * }} job
   * @returns {Promise<{ok:boolean, code?:string, error?:string, data?:any}>}
   */
  async function submit(job = {}) {
    if (typeof job.run !== 'function') {
      return { ok: false, code: 'not_allowed', error: 'job.run 不是函数' }
    }

    // 1 频次
    const rate = checkRate(job.userKey, job.groupKey)
    if (!rate.ok) {
      return { ok: false, code: rate.reason, error: rate.detail }
    }

    // 2 队列长度
    if (pending.length >= c.maxPending) {
      return { ok: false, code: 'queue-full', error: `排队的人太多了（${pending.length}），稍后再试` }
    }

    // 3 忙闲
    const probe = job.busyProbe ?? (opts.busyProbe ? await opts.busyProbe() : undefined)
    const busy = busyCheck({ cfg: opts.cfg, probe }).data
    if (busy.busy) {
      if (c.onBusy === 'drop') {
        return { ok: false, code: 'busy', error: `现在不方便画：${busy.detail}` }
      }
      // defer：记一笔，等空了再排；这里不阻塞等，交给上层决定多久后重试
      opts.onDefer?.({ reason: busy.reason, detail: busy.detail, at: now() })
      return {
        ok: false,
        code: 'busy-deferred',
        error: `现在在忙（${busy.detail}），等空了再画`,
        data: { retryAfterMs: Math.min(c.maxDeferMs, 60_000) },
      }
    }

    // 4 排进去
    consume(job.userKey, job.groupKey)
    const id = `job-${++seq}`
    return new Promise((resolve, reject) => {
      pending.push({
        id,
        enqueuedAt: now(),
        run: async () => {
          const out = await job.run()
          return out
        },
        resolve,
        reject,
      })
      void pump()
    })
  }

  /** 当前状态（给上层报「前面还有几张」） */
  function status() {
    return { running, pending: pending.length, concurrency: c.concurrency }
  }

  /** 清空（测试用） */
  function reset() {
    running = 0
    pending.length = 0
    hits.clear()
  }

  return { submit, status, reset }
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []

  return (async () => {
    // 1 并发上限：同时只跑 1 个
    const q1 = createQueue({ cfg: { draw: { queue: { concurrency: 1 } } } })
    let active = 0
    let peak = 0
    const make = (n) => ({
      userKey: `u${n}`,
      groupKey: `g${n}`,
      run: async () => {
        active++
        peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 20))
        active--
        return { n }
      },
    })
    await Promise.all([q1.submit(make(1)), q1.submit(make(2)), q1.submit(make(3))])
    cases.push({
      name: '并发上限生效（同时只跑 1 张）',
      pass: peak === 1,
      got: `峰值 ${peak}`,
    })

    // 2 队列上限
    // 注意：submit 会立刻 pump，第一个任务马上 running=1、pending=0。
    // 想压满队列必须让 concurrency 先被占住，再连提 maxPending+1 个。
    const q2 = createQueue({ cfg: { draw: { queue: { concurrency: 1, maxPending: 1 } } } })
    const slowRun = async () => {
      await new Promise((r) => setTimeout(r, 80))
      return { ok: true }
    }
    const p1 = q2.submit({ userKey: 'r1', run: slowRun }) // 占住 running
    await new Promise((r) => setTimeout(r, 10))
    const p2 = q2.submit({ userKey: 'r2', run: slowRun }) // 进 pending（1/1）
    await new Promise((r) => setTimeout(r, 10))
    const p3 = q2.submit({ userKey: 'r3', run: slowRun }) // 该被拒
    const r3 = await p3
    cases.push({
      name: '队列满时明确拒绝',
      pass: r3.ok === false && r3.code === 'queue-full',
      got: r3.code,
    })
    await Promise.all([p1, p2])

    // 3 每人每日上限
    const q3 = createQueue({ cfg: { draw: { queue: { perUserPerDay: 2 } } } })
    const okRun = { run: async () => ({ ok: 1 }) }
    await q3.submit({ ...okRun, userKey: 'same' })
    await q3.submit({ ...okRun, userKey: 'same' })
    const third = await q3.submit({ ...okRun, userKey: 'same' })
    cases.push({
      name: '超每人每日上限被拒',
      pass: third.ok === false && third.code === 'per-user',
      got: third.code,
    })
    cases.push({
      name: '拒绝时说清已画几张',
      pass: /已经画了 2 张/.test(third.error),
      got: third.error,
    })

    // 4 每群每小时上限
    const q4 = createQueue({ cfg: { draw: { queue: { perGroupPerHour: 1 } } } })
    await q4.submit({ ...okRun, groupKey: 'G1' })
    const g = await q4.submit({ ...okRun, groupKey: 'G1' })
    cases.push({
      name: '超每群每时上限被拒',
      pass: g.ok === false && g.code === 'per-group',
      got: g.code,
    })

    // 5 忙时 defer
    const deferred = []
    const q5 = createQueue({
      cfg: { draw: { queue: { onBusy: 'defer' } } },
      onDefer: (i) => deferred.push(i),
    })
    const busyRes = await q5.submit({
      ...okRun,
      userKey: 'b1',
      busyProbe: { appName: 'deltaforce.exe' },
    })
    cases.push({
      name: '忙时返回 defer 而不是硬跑',
      pass: busyRes.ok === false && busyRes.code === 'busy-deferred',
      got: busyRes.code,
    })
    cases.push({
      name: 'defer 有回调记录',
      pass: deferred.length === 1 && deferred[0].reason === 'game',
      got: deferred[0]?.reason,
    })
    cases.push({
      name: 'defer 给出重试时间',
      pass: Number(busyRes.data?.retryAfterMs) > 0,
      got: String(busyRes.data?.retryAfterMs),
    })

    // 6 忙时 drop
    const q6 = createQueue({ cfg: { draw: { queue: { onBusy: 'drop' } } } })
    const dropRes = await q6.submit({
      ...okRun,
      userKey: 'b2',
      busyProbe: { appName: 'deltaforce.exe' },
    })
    cases.push({
      name: 'drop 模式直接拒并说原因',
      pass: dropRes.ok === false && dropRes.code === 'busy' && /游戏/.test(dropRes.error),
      got: dropRes.error,
    })

    // 7 空闲时正常跑
    // 注意：submit 的返回值是 job.run() 的返回值，不是包装过的 {ok:true}。
    // 判成功看 run 返回了什么，别去读 .ok（那是被拒时才有的字段）。
    const q7 = createQueue({})
    const fine = await q7.submit({
      userKey: 'free',
      run: async () => ({ ok: true, image: 'a.png' }),
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    cases.push({
      name: '空闲时正常出图',
      pass: fine?.image === 'a.png',
      got: JSON.stringify(fine),
    })

    // 8 run 抛错要传出来，不吞
    const q8 = createQueue({})
    let caught = null
    try {
      await q8.submit({
        userKey: 'err',
        run: async () => {
          throw new Error('comfy 挂了')
        },
      })
    } catch (e) {
      caught = e
    }
    cases.push({ name: '任务抛错会传出来', pass: /comfy 挂了/.test(String(caught?.message)) })

    // 9 run 不是函数要明确拒
    const bad = await createQueue({}).submit({ userKey: 'x' })
    cases.push({ name: '缺 run 明确报错', pass: bad.ok === false && bad.code === 'not_allowed' })

    // 10 status 能反映排队情况
    const q10 = createQueue({ cfg: { draw: { queue: { concurrency: 1 } } } })
    const s0 = q10.status()
    cases.push({ name: 'status 初始为空', pass: s0.running === 0 && s0.pending === 0 })
    cases.push({ name: 'status 带并发上限', pass: s0.concurrency === 1 })

    return { ok: cases.every((c) => c.pass), cases, count: cases.length }
  })()
}
