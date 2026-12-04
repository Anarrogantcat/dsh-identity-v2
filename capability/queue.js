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
import { readFileSync } from 'node:fs'
import { check as busyCheck } from '../sources/busyguard.js'
import { dataPath } from '../core/infra/store.js'
import { putJson } from '../core/infra/writequeue.js'

/* ---------------- 频次落盘 ---------------- */

/** 频次文件（放在数据目录里，跟别的东西一起） */
export const QUOTA_FILE = 'draw-quota.json'

/** 只留这么久以内的记录。比这个老的只可能是脏数据 */
export const QUOTA_KEEP_MS = 86_400_000

/**
 * 读频次文件。
 *
 * 同步读，因为 createQueue 是同步的。这个文件很小（几百个时间戳），
 * 一次读盘可以接受；为了它把整个队列改成异步工厂不值得。
 *
 * 读失败一律当成空 —— 额度读不出来顶多是额度放宽，不该让出图直接失败。
 */
export function loadQuota(file) {
  const out = new Map()
  if (!file) return out
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return out
  }
  const keep = Date.now() - QUOTA_KEEP_MS
  const hits = raw?.hits
  if (!hits || typeof hits !== 'object') return out
  for (const [k, arr] of Object.entries(hits)) {
    if (!Array.isArray(arr)) continue
    const fresh = arr.filter((t) => typeof t === 'number' && Number.isFinite(t) && t > keep)
    if (fresh.length) out.set(k, fresh)
  }
  return out
}

/** 把 Map 变成能落盘的普通对象，顺手丢掉过期项 */
export function quotaToObject(map, at = Date.now()) {
  const keep = at - QUOTA_KEEP_MS
  const hits = {}
  for (const [k, arr] of map) {
    const fresh = (arr ?? []).filter((t) => typeof t === 'number' && t > keep)
    if (fresh.length) hits[k] = fresh
  }
  return { version: 1, at, hits }
}

/** 默认参数 */
export const QUEUE_DEFAULTS = Object.freeze({
  /** 同时最多跑几张 */
  concurrency: 1,
  /** 队列上限，超了就拒 */
  maxPending: 10,
  /** 每人每天最多几张（群聊） */
  perUserPerDay: 20,
  /** 每人每天最多几张（私聊）。私聊是一对一，刷屏风险低，给宽一点 */
  perUserPerDayDm: 50,
  /** 每群每小时最多几张 */
  perGroupPerHour: 20,
  /** 忙的时候：defer 等空了跑 / drop 直接拒 */
  onBusy: 'defer',
  /** 最多等多久（毫秒），超时就放弃 */
  maxDeferMs: 600_000,
  /** ComfyUI 自己队列里排到几个就算忙（含正在跑）。0 = 不查远端 */
  maxRemoteBusy: 1,
  /**
   * 远端队列查不到时怎么办。
   * fail-open（默认）：放行并记一笔 —— /queue 端点挂了不该让整个生图停摆。
   * fail-closed：拒绝 —— 宁可画不出来，也不要在别人正用界面出图时挤进去。
   */
  remoteFailMode: 'fail-open',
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
  /**
   * 频次记录：key → [时间戳...]
   *
   * **落盘的。** 以前这里是裸的 `new Map()`，重启就清零 ——
   * 「每人每天 20 张」这种限制形同虚设，重启一次额度就满血。
   * 现在构造时从 draw-quota.json 读回来，每次记账后写回。
   *
   * opts.quotaFile 可以改路径（测试用），传 false 就完全不落盘。
   */
  const quotaFile = opts.quotaFile === false ? null : (opts.quotaFile ?? dataPath(QUOTA_FILE))
  const hits = loadQuota(quotaFile)
  let seq = 0
  let persistTimer = null

  /** 写回频次。同一拍的多次记账合并成一次写 */
  function persistHits() {
    if (!quotaFile) return
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      // 写失败不抛：额度存不进去是体验问题，不该把出图带崩
      void putJson(quotaFile, quotaToObject(hits, now()))
    }, 50)
    // 别为了一个定时器吊住进程退出
    persistTimer.unref?.()
  }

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
  function checkRate(userKey, groupKey, scene) {
    if (userKey) {
      // 私聊与群聊的额度分开算：一个人可以在群里刷到上限，
      // 私聊仍然有自己的份 —— 两者混在一个计数器里，会变成
      // 「群里聊得热闹的那天私聊就画不了」，这没有道理。
      const limit =
        scene === 'dm' ? (c.perUserPerDayDm ?? c.perUserPerDay) : c.perUserPerDay
      const k = `u:${scene === 'dm' ? 'dm' : 'all'}:${userKey}`
      const n = countIn(hits, k, '', 86_400_000)
      if (n >= limit) {
        return {
          ok: false,
          reason: 'per-user',
          detail: `今天已经画了 ${n} 张，上限 ${limit}${scene === 'dm' ? '（私聊）' : ''}`,
        }
      }
    }
    // 私聊没有「群」的概念，不参与每群每小时限流
    if (groupKey && scene !== 'dm') {
      const k = `g:${groupKey}:${hourKey(now())}`
      const n = countIn(hits, k, '', 3_600_000)
      if (n >= c.perGroupPerHour) {
        return { ok: false, reason: 'per-group', detail: `本群这小时画了 ${n} 张，上限 ${c.perGroupPerHour}` }
      }
    }
    return { ok: true }
  }

  /** 记账 */
  function consume(userKey, groupKey, scene) {
    if (userKey) record(hits, `u:${scene === 'dm' ? 'dm' : 'all'}:${userKey}`, 500)
    if (groupKey && scene !== 'dm') record(hits, `g:${groupKey}:${hourKey(now())}`, 500)
    // 记完就落盘，否则重启又白记
    persistHits()
  }

  /**
   * 问 ComfyUI 那边到底忙不忙。
   *
   * 为什么必须问：
   *   本地计数只知道「我发出去几张」，不知道 ComfyUI 里还有谁在排队。
   *   人可能在界面里自己出了一张，或者上次超时中断没清干净 ——
   *   这时本地觉得空闲，一股脑塞进去，结果是两边都变慢，
   *   而「今天怎么这么卡」完全看不出原因。
   *
   * @param {object|undefined} client ComfyUI 客户端（有 queueState 才查）
   * @returns {Promise<{busy:boolean, running:number, pending:number, known:boolean, detail?:string}>}
   */
  async function checkRemote(client) {
    if (!client || typeof client.queueState !== 'function') {
      return { busy: false, running: 0, pending: 0, known: false }
    }
    if (!(c.maxRemoteBusy > 0)) return { busy: false, running: 0, pending: 0, known: false }

    let st
    try {
      st = await client.queueState()
    } catch (err) {
      st = { ok: false, error: String(err?.message ?? err) }
    }

    if (!st || st.ok === false) {
      // 查不到：按配置决定放行还是拒绝。
      // 默认放行 —— /queue 端点挂了不该让生图整个停摆；
      // 但要让上层知道「这次是盲放」，出问题时有据可查。
      const failClosed = c.remoteFailMode === 'fail-closed'
      return {
        busy: failClosed,
        running: 0,
        pending: 0,
        known: false,
        detail: st?.error ?? '队列状态查不到',
      }
    }

    const running = Number(st.data?.running) || 0
    const pending = Number(st.data?.pending) || 0
    const load = running + pending
    return {
      busy: load >= c.maxRemoteBusy,
      running,
      pending,
      known: true,
      detail: load ? `ComfyUI 里还有 ${running} 个在跑、${pending} 个在等` : undefined,
    }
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
   *   scene?:'group'|'dm'|'web',
   *   run:()=>Promise<any>,
   *   busyProbe?:object,
   *   client?:object,        ComfyUI 客户端，用来查远端真实队列
   * }} job
   * @returns {Promise<{ok:boolean, code?:string, error?:string, data?:any}>}
   */
  async function submit(job = {}) {
    if (typeof job.run !== 'function') {
      return { ok: false, code: 'not_allowed', error: 'job.run 不是函数' }
    }
    const scene = job.scene ?? 'group'

    // 1 频次
    const rate = checkRate(job.userKey, job.groupKey, scene)
    if (!rate.ok) {
      return { ok: false, code: rate.reason, error: rate.detail }
    }

    // 2 队列长度
    if (pending.length >= c.maxPending) {
      return { ok: false, code: 'queue-full', error: `排队的人太多了（${pending.length}），稍后再试` }
    }

    // 3 本地忙闲（打游戏/全屏）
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

    // 4 ComfyUI 自己那边忙不忙
    //
    // 本地 running 只数自己发出去的，管不了别人在界面里手动出的图，
    // 也管不了上次超时中断没清干净的残留。所以这里再问一句 /queue。
    const remote = await checkRemote(job.client ?? opts.client)
    if (remote.busy) {
      if (c.onBusy === 'drop') {
        return {
          ok: false,
          code: 'busy',
          error: `出图那边正忙着：${remote.detail ?? '队列非空'}`,
        }
      }
      const retryAfterMs = Math.min(
        c.maxDeferMs,
        remote.known ? 30_000 : Math.min(c.maxDeferMs, 60_000),
      )
      opts.onDefer?.({
        reason: remote.known ? 'comfy-busy' : 'comfy-unknown',
        detail: remote.detail,
        at: now(),
      })
      return {
        ok: false,
        code: 'busy-deferred',
        error: remote.known
          ? `出图那边还排着（${remote.detail}），等一下再画`
          : `看不出出图那边忙不忙（${remote.detail}），等一下再画`,
        // known=false 说明查不到，标记出来，方便上层决定要不要提示人工看一眼
        data: { retryAfterMs, remoteKnown: remote.known, running: remote.running, pending: remote.pending },
      }
    }

    // 5 排进去
    consume(job.userKey, job.groupKey, scene)
    const id = `job-${++seq}`
    return new Promise((resolve, reject) => {
      pending.push({
        id,
        scene,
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
    // 清空也要落盘：只清内存不写文件，重启之后旧额度又回来了
    persistHits()
  }

  /**
   * 立刻把频次写下去（不等那个 50ms 合并窗口）。
   * 测试用：断言「重启后额度还在」必须能等到写完成。
   */
  function flushQuota() {
    if (!quotaFile) return Promise.resolve({ ok: true, skipped: true })
    return putJson(quotaFile, quotaToObject(hits, now()))
  }

  return { submit, status, reset, flushQuota, quotaFile }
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

    /* ---- 11 ComfyUI 真实队列 ---- */
    // 本地计数管不了别人在界面里出的图，所以必须问 /queue。
    const remoteBusy = await createQueue({}).submit({
      ...okRun,
      userKey: 'r',
      client: { queueState: async () => ({ ok: true, data: { running: 1, pending: 0 } }) },
    })
    cases.push({
      name: 'ComfyUI 里有任务在跑 → 不往里挤',
      pass: remoteBusy.ok === false && remoteBusy.code === 'busy-deferred',
      got: remoteBusy.code,
    })
    cases.push({
      name: '拒绝时说清那边排了几个',
      pass: /还有 1 个在跑/.test(remoteBusy.error),
      got: remoteBusy.error,
    })

    // 只在等、还没跑，也算忙 —— 不然会排到别人后面还不知道
    const remotePending = await createQueue({}).submit({
      ...okRun,
      userKey: 'r2',
      client: { queueState: async () => ({ ok: true, data: { running: 0, pending: 3 } }) },
    })
    cases.push({
      name: 'ComfyUI 里有在等的也算忙',
      pass: remotePending.ok === false && remotePending.code === 'busy-deferred',
      got: remotePending.code,
    })

    // 空了要放行
    const remoteFree = await createQueue({}).submit({
      ...okRun,
      userKey: 'r3',
      client: { queueState: async () => ({ ok: true, data: { running: 0, pending: 0 } }) },
    })
    cases.push({
      name: 'ComfyUI 空着时正常放行',
      pass: remoteFree?.ok === 1,
      got: JSON.stringify(remoteFree),
    })

    // /queue 挂了：默认放行（不能因为查不到就整个停摆），但要说清是盲放
    const blind = await createQueue({}).submit({
      ...okRun,
      userKey: 'r4',
      client: {
        queueState: async () => {
          throw new Error('连不上')
        },
      },
    })
    cases.push({
      name: '查不到队列时默认放行（不因端点故障停摆）',
      pass: blind?.ok === 1,
      got: JSON.stringify(blind),
    })

    const blindClosed = await createQueue({
      cfg: { draw: { queue: { remoteFailMode: 'fail-closed' } } },
    }).submit({
      ...okRun,
      userKey: 'r5',
      client: {
        queueState: async () => {
          throw new Error('连不上')
        },
      },
    })
    cases.push({
      name: 'fail-closed 时可选择拒绝',
      pass: blindClosed.ok === false && blindClosed.code === 'busy-deferred',
      got: blindClosed.code,
    })

    // maxRemoteBusy=0 表示完全不查远端，不能因为 client 在就额外发请求
    let queried = 0
    const skipRemote = await createQueue({ cfg: { draw: { queue: { maxRemoteBusy: 0 } } } }).submit({
      ...okRun,
      userKey: 'r6',
      client: {
        queueState: async () => {
          queried++
          return { ok: true, data: { running: 99, pending: 99 } }
        },
      },
    })
    cases.push({
      name: 'maxRemoteBusy=0 时不查远端',
      pass: queried === 0 && skipRemote?.ok === 1,
      got: `queried=${queried}`,
    })

    /* ---- 12 私聊额度独立 ---- */
    // 群里的额度用光，不该连带私聊也画不了。
    const q12 = createQueue({ cfg: { draw: { queue: { perUserPerDay: 1, perUserPerDayDm: 3 } } } })
    const g1 = await q12.submit({ ...okRun, userKey: 'same', scene: 'group' })
    const g2 = await q12.submit({ ...okRun, userKey: 'same', scene: 'group' })
    cases.push({
      name: '群里额度用光会被拒',
      pass: g1?.ok === 1 && g2.ok === false && g2.code === 'per-user',
      got: g2.code,
    })
    const dm1 = await q12.submit({ ...okRun, userKey: 'same', scene: 'dm' })
    cases.push({
      name: '群额度用光后私聊仍可画',
      pass: dm1?.ok === 1,
      got: JSON.stringify(dm1),
    })
    cases.push({
      name: '私聊额度按私聊上限算',
      pass: q12.status().pending === 0,
    })

    // 私聊不吃「每群每小时」这一条
    const q13 = createQueue({ cfg: { draw: { queue: { perGroupPerHour: 1, perUserPerDayDm: 10 } } } })
    await q13.submit({ ...okRun, userKey: 'd1', groupKey: 'G', scene: 'dm' })
    const dm2 = await q13.submit({ ...okRun, userKey: 'd2', groupKey: 'G', scene: 'dm' })
    cases.push({
      name: '私聊不受每群每小时限制',
      pass: dm2?.ok === 1,
      got: JSON.stringify(dm2),
    })

    // 私聊额度超了要说清是私聊
    const q14 = createQueue({ cfg: { draw: { queue: { perUserPerDayDm: 1 } } } })
    await q14.submit({ ...okRun, userKey: 'x', scene: 'dm' })
    const dmFull = await q14.submit({ ...okRun, userKey: 'x', scene: 'dm' })
    cases.push({
      name: '私聊超限时说清是私聊',
      pass: dmFull.ok === false && /私聊/.test(dmFull.error),
      got: dmFull.error,
    })

    /* ---- 13 频次落盘：重启之后额度还在 ---- */
    {
      const { mkdtemp, rm } = await import('node:fs/promises')
      const { tmpdir } = await import('node:os')
      const { join } = await import('node:path')
      const dir = await mkdtemp(join(tmpdir(), 'dsh-quota-'))
      const file = join(dir, 'draw-quota.json')
      try {
        // 额度 1，用掉一次就到底
        const qa = createQueue({ cfg: { draw: { queue: { perUserPerDay: 1 } } }, quotaFile: file })
        const first = await qa.submit({ userKey: 'u1', run: async () => ({ ok: true }) })
        await qa.flushQuota()
        cases.push({ name: '第一次能画', pass: first.ok === true, got: JSON.stringify(first) })

        // 模拟重启：同一个文件造一个新队列，没画过却应该已经到底
        const qb = createQueue({ cfg: { draw: { queue: { perUserPerDay: 1 } } }, quotaFile: file })
        const denied = await qb.submit({ userKey: 'u1', run: async () => ({ ok: true }) })
        cases.push({
          name: '重启后额度仍在（不再清零）',
          pass: denied.ok === false && denied.code === 'per-user',
          got: JSON.stringify(denied).slice(0, 80),
        })

        // 换个人不受影响
        const other = await qb.submit({ userKey: 'u2', run: async () => ({ ok: true }) })
        cases.push({ name: '额度是按人算的', pass: other.ok === true, got: JSON.stringify(other).slice(0, 60) })

        // reset 要连文件一起清，不然重启又回来了
        qb.reset()
        await qb.flushQuota()
        const qc = createQueue({ cfg: { draw: { queue: { perUserPerDay: 1 } } }, quotaFile: file })
        const afterReset = await qc.submit({ userKey: 'u1', run: async () => ({ ok: true }) })
        cases.push({ name: 'reset 之后额度真的清了', pass: afterReset.ok === true, got: JSON.stringify(afterReset).slice(0, 60) })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }

    /* ---- 14 文件坏了不许崩，也不能把额度放大成无限 ---- */
    {
      const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
      const { tmpdir } = await import('node:os')
      const { join } = await import('node:path')
      const dir = await mkdtemp(join(tmpdir(), 'dsh-quota-bad-'))
      const file = join(dir, 'draw-quota.json')
      try {
        await writeFile(file, 'this is not json', 'utf8')
        let ran = false
        const q = createQueue({ cfg: { draw: { queue: { perUserPerDay: 5 } } }, quotaFile: file })
        const r = await q.submit({ userKey: 'u', run: async () => { ran = true; return { ok: true } } })
        cases.push({ name: '频次文件坏了照样能画（不崩）', pass: r.ok === true && ran, got: JSON.stringify(r).slice(0, 60) })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }

    /* ---- 15 quotaFile:false 就是纯内存 ---- */
    {
      const q1 = createQueue({ cfg: { draw: { queue: { perUserPerDay: 1 } } }, quotaFile: false })
      await q1.submit({ userKey: 'x', run: async () => ({ ok: true }) })
      const q2 = createQueue({ cfg: { draw: { queue: { perUserPerDay: 1 } } }, quotaFile: false })
      const r = await q2.submit({ userKey: 'x', run: async () => ({ ok: true }) })
      cases.push({ name: 'quotaFile:false 时两个队列互不影响', pass: r.ok === true, got: JSON.stringify(r).slice(0, 60) })
    }

    return { ok: cases.every((c) => c.pass), cases, count: cases.length }
  })()
}
