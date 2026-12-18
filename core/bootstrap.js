/**
 * 启动装配：把所有该活起来的东西接上。
 *
 * 为什么单独一个文件：
 *   mind.js 只管「一条消息怎么走完」，不管「进程起来时要做什么」。
 *   把 bootstrap 塞进 mind 会让核心模块同时管两件事，测试也难分开。
 *
 * 这里只做装配，不做决策：
 *   · 起 scheduler，把四个模块的 tick 全接上
 *   · 按配置决定要不要连 QQ
 *   · 把 busyguard 注册成数据源
 *
 * 一条铁律：任何一项失败都不许整个进程起不来。
 * 报错要说清楚哪一项没起来，但其余的照常跑。
 * 静默吞掉和全体崩溃都是错的。
 */
import { loadConfig } from './infra/config.js'
import * as schedulerMod from './infra/scheduler.js'
import { audit } from './infra/audit.js'
import * as auditMod from './infra/audit.js'
import * as mood from './mood.js'
import * as memory from './memory.js'
import * as traits from './traits.js'
import * as thinking from './thinking.js'
import * as promise from './promise.js'
import { registerChannel, registerSource, registerCapability, unregisterCapability } from './registry.js'

/**
 * 最近一次 QQ 传输状态。
 *
 * 连接层（qq-link）的状态只在它自己的闭包里，bootstrap 建完 link 就把句柄
 * 丢在返回值里了；面板拿不到，只能看审计猜。这里存一份最近快照，
 * 给面板「通道」卡读 —— 没连过就是 null，不编一个 idle 骗人。
 */
let transportStatus = null

/** 取最近一次传输状态；没连过返回 null */
export function getTransportStatus() {
  return transportStatus
}

/**
 * 有 tick 的模块。顺序即注册顺序，方便日志对照。
 *
 * audit 排最前：它是日志自己的清理，越早起越好——
 * 不然插件跑了一整天才开始淘汰，白天的写入已经堆满。
 */
export const TICK_MODULES = Object.freeze([
  ['audit', auditMod],
  ['mood', mood],
  ['memory', memory],
  ['traits', traits],
  ['thinking', thinking],
  ['promise', promise],
])

/**
 * 把所有模块的 tick 接到 scheduler 上。
 *
 * 注意：scheduler 是**模块级单例**（导出的是 registerTick / startScheduler 函数），
 * 不是工厂。早先按 createScheduler() 写，运行时直接 undefined。
 * 这里接受一个「长得像 scheduler 的对象」，方便测试注入。
 *
 * @param {object} scheduler  默认用真 scheduler 模块
 * @returns {{ok:boolean, data?:{registered:string[], failed:{id:string,error:string}[]}}}
 */
export function bindTicks(scheduler = schedulerMod) {
  if (!scheduler || typeof scheduler.registerTick !== 'function') {
    return { ok: false, code: 'not_allowed', error: 'bindTicks 需要一个有 registerTick 的 scheduler' }
  }

  const registered = []
  const failed = []

  for (const [name, mod] of TICK_MODULES) {
    if (typeof mod.registerTicks !== 'function') {
      failed.push({ id: name, error: '模块没有 registerTicks' })
      continue
    }
    try {
      const r = mod.registerTicks(scheduler)
      // registerTick 可能返回 {ok:false}
      if (r && r.ok === false) {
        failed.push({ id: name, error: r.error ?? '注册被拒' })
      } else {
        registered.push(name)
      }
    } catch (err) {
      failed.push({ id: name, error: String(err?.message ?? err) })
    }
  }

  return { ok: failed.length === 0, data: { registered, failed } }
}

/**
 * 启动。返回一个可 stop 的句柄。
 *
 * @param {{
 *   cfg?:object,
 *   scheduler?:object,
 *   connectQq?:boolean,          显式覆盖：false 就不连
 *   qqLinkFactory?:(opts:object)=>object,
 *   onEvent?:(ev:object)=>void,
 *   busyProbe?:()=>Promise<object>,
 *   logger?:object,
 *   now?:number,
 * }} opts
 */
export async function bootstrap(opts = {}) {
  const logger = opts.logger ?? console
  const cfg = opts.cfg ?? (await loadConfig())
  const started = []
  const problems = []

  // ---- 1 scheduler + tick ----
  // scheduler 是模块级单例：注册与启停都是模块导出函数，没有实例对象。
  const sched = opts.scheduler ?? schedulerMod
  const bound = bindTicks(sched)
  if (bound.ok) {
    started.push(`tick:${bound.data.registered.join(',')}`)
  } else {
    // 部分成功也是成功：把起来的列出来，挂掉的报出来
    if (bound.data.registered.length) started.push(`tick:${bound.data.registered.join(',')}`)
    for (const f of bound.data.failed) problems.push(`tick ${f.id} 未注册：${f.error}`)
  }

  // ---- 2 busyguard 数据源 ----
  try {
    const { createSource } = await import('../sources/busyguard.js')
    const src = createSource({ probe: opts.busyProbe, cfg })
    const r = registerSource(src)
    if (r.ok) started.push('source:busyguard')
    else problems.push(`busyguard 未注册：${r.error}`)
  } catch (err) {
    problems.push(`busyguard 加载失败：${String(err?.message ?? err)}`)
  }

  // ---- 2.5 能力注册 ----
  // 命令层只说「我要画」，注册表负责找谁跑。
  // 这里必须**动态** import：core 静态依赖 capability/ 会被 G7 判红 ——
  // core 认识的是「能力」这个概念，不认识 draw/ComfyUI。
  const capabilityIds = []
  try {
    const { capabilityEntries } = await import('../capability/builtin.js')
    const entries = typeof capabilityEntries === 'function' ? capabilityEntries() : []
    for (const entry of entries) {
      const r = registerCapability(entry)
      if (r.ok) {
        capabilityIds.push(entry.id)
        started.push(`capability:${entry.id}`)
      } else {
        problems.push(`能力 ${entry.id} 未注册：${r.error}`)
      }
    }
  } catch (err) {
    problems.push(`能力层加载失败：${String(err?.message ?? err)}`)
  }

  // ---- 3 QQ 连接 ----
  // 配了 url 且没被显式关掉才连。没配就是「不连」，不是错误。
  const qq = cfg?.transport?.qq ?? {}
  const wantQq = opts.connectQq ?? Boolean(String(qq.url ?? '').trim())
  let link = null

  if (wantQq) {
    if (!String(qq.url ?? '').trim()) {
      problems.push('要连 QQ 但没配 transport.qq.url')
    } else {
      // 适配器注册进 registry：面板读「通道能力」要有地方取。
      // 以前只在测试里注册，生产进程 registry 永远是空的。
      try {
        const { adapter } = await import('../channels/qq.js')
        const rc = registerChannel(adapter)
        if (rc.ok) started.push(`channel:${adapter.id}`)
        else problems.push(`qq 适配器未注册：${rc.error}`)
      } catch (err) {
        problems.push(`qq 适配器加载失败：${String(err?.message ?? err)}`)
      }
      try {
        const factory =
          opts.qqLinkFactory ?? (await import('../channels/qq-link.js')).createLink
        link = factory({
          url: qq.url,
          accessToken: qq.accessToken,
          selfId: qq.selfId,
          reconnectMs: qq.reconnectMs,
          heartbeatMs: qq.heartbeatMs,
          maxBacklog: qq.maxBacklog,
          onEvent: opts.onEvent ?? (() => {}),
          onNotice: opts.onNotice ?? ((n) => {
            // 没接上层时至少记一笔，别让撤回/戳一戳这些彻底消失在黑洞里
            void audit('transport.notice', { kind: n.kind, scope: n.groupId ? `group:${n.groupId}` : (n.userId ? `dm:${n.userId}` : ''), eventClass: 'noise' })
          }),
          onStatus: (s) => {
            // 留一份给面板；状态变化也记审计（失败不影响连接）
            transportStatus = { ...s, at: Date.now() }
            void audit('transport.status', { ...s, eventClass: 'noise' })
          },
          logger,
        })
        const r = await link.start()

        // 承诺办完的「主动说」得真发得出去：把 link.send 接给 promise。
        // 没连 QQ 时不接 —— 执行链照跑，只是最后说不了话（deliver 记 sent:false）。
        if (typeof promise.setDeliver === 'function') {
          promise.setDeliver(async ({ scope, text, id }) => {
            const m = /^(group|dm):(.+)$/.exec(String(scope ?? ''))
            if (!m) return { ok: false, error: 'scope 不合法' }
            const where = m[1] === 'group' ? { groupId: m[2] } : { userId: m[2] }
            try {
              await link.send({ text }, where)
              return { ok: true, id }
            } catch (err) {
              return { ok: false, error: String(err?.message ?? err).slice(0, 80) }
            }
          })
          started.push('promise:deliver')
        }
        // 连上/没连上都把最新状态存一份（面板读得到），
        // 且不依赖 onStatus —— 假连接器/某些状态跃迁不触发回调。
        try {
          const st = link?.status?.()
          if (st && typeof st === 'object') transportStatus = { ...st, at: Date.now() }
        } catch {
          /* 拿不到状态不影响启动 */
        }
        if (r.ok) started.push('transport:qq')
        else {
          // 连不上**不算插件故障**。
          //
          // 理由：NapCat 是外部服务，没开就是没开 —— 那是常态，不是错误。
          // 以前这里塞进 problems，会让 apply 报 ok:false，
          // 于是每次开机只要没先开 NapCat，插件就"有问题"，
          // 真正的问题反而被这种日常噪声盖住了。
          //
          // 现在：记审计 + 记进 started 里说明状态，但不进 problems。
          // 连接层自己会按 reconnectMs 重连，NapCat 起来后自动接上。
          const why = r?.error || r?.code || '未知原因'
          started.push(`transport:qq(未连上：${why})`)
          void audit('transport.offline', { url: String(qq.url ?? ''), why, eventClass: 'noise' })
          logger.warn?.('[boot] QQ 暂未连上（NapCat 可能没启动），会继续重试：', why)
        }
      } catch (err) {
        problems.push(`QQ 连接层加载失败：${String(err?.message ?? err)}`)
      }
    }
  } else {
    started.push('transport:qq(未配置，跳过)')
  }

  // ---- 3.5 Telegram 通道 ----
  // 令牌有了就连；「关了开关」或「没令牌」都算没配，不是错误。
  // 长轮询零公网入口，和 QQ 的正向 ws 互不干扰，可以同时在线。
  let tgLink = null
  const tg = cfg?.transport?.telegram ?? {}
  const tgToken = String(tg.token ?? '').trim()
  const wantTg = (opts.connectTelegram ?? Boolean(tgToken)) && tg.enabled !== false
  if (wantTg) {
    if (!tgToken) {
      problems.push('要连 Telegram 但没配 transport.telegram.token')
    } else {
      try {
        const { adapter, createLink: makeTgLink } = await import('../channels/telegram.js')
        const rc = registerChannel(adapter)
        if (rc.ok) started.push(`channel:${adapter.id}`)
        else problems.push(`telegram 适配器未注册：${rc.error}`)
        tgLink = makeTgLink({
          token: tgToken,
          onEvent: opts.onEvent ?? (() => {}),
          onStatus: (s) => {
            // 与 QQ 共用一份快照：qq 放顶层保持原形状，telegram 单独一栏
            transportStatus = { ...(transportStatus ?? {}), telegram: { ...s, at: Date.now() } }
            void audit('transport.status', { channel: 'telegram', ...s, eventClass: 'noise' })
          },
          logger,
        })
        const r = await tgLink.start()
        if (r.ok) started.push('transport:telegram')
        else {
          started.push(`transport:telegram(未连上：${r.error})`)
          void audit('transport.offline', { channel: 'telegram', why: String(r.error ?? ''), eventClass: 'noise' })
        }
      } catch (err) {
        problems.push(`Telegram 通道加载失败：${String(err?.message ?? err)}`)
      }
    }
  } else {
    started.push('transport:telegram(未配置，跳过)')
  }

  // 主动说（promise.setDeliver）：先 QQ，发不出去再看 Telegram。
  // 两个通道的 scope 都是 group:/dm: + 数字 id，形状一致；
  // 发错通道会直接抛错，不会静默吞掉。
  if (tgLink && typeof promise.setDeliver === 'function') {
    const prev = typeof promise.getDeliver === 'function' ? promise.getDeliver() : null
    promise.setDeliver(async ({ scope, text, id }) => {
      const m = /^(group|dm):(.+)$/.exec(String(scope ?? ''))
      if (!m) return { ok: false, error: 'scope 不合法' }
      const where = m[1] === 'group' ? { groupId: m[2] } : { userId: m[2] }
      if (prev) {
        try {
          const r = await prev({ scope, text, id })
          if (r?.ok) return r
        } catch {
          /* 换下一个通道 */
        }
      }
      try {
        await tgLink.send({ text }, where)
        return { ok: true, id, via: 'telegram' }
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err).slice(0, 80) }
      }
    })
    started.push('promise:deliver(telegram)')
  }
  // Telegram 一人也能跑：补话/主动回话没有 QQ link 时用 telegram
  if (!link && tgLink) {
    link = {
      send: (reply, where) => tgLink.send(reply, where),
      status: () => tgLink.status(),
    }
  }

  // ---- 4 起 scheduler ----
  try {
    // R1 的漏应检测：只记审计，不发任何模板话（主人 2026-12-11：禁止机械和模板回复）。
    try {
      const vitality = await import('./vitality.js')
      const r = vitality.registerTicks(sched, { cfg })
      if (r?.ok === false) problems.push(`vitality tick 未注册：${r.error}`)
      else started.push('tick:vitality.sweep')
    } catch (err) {
      // 注意：这条消息**不要**只有 message —— 宿主的模块解析错误常带
      // code / path / stack，只留 message 会被脱敏成「Cannot find module '[路径]'」，
      // 什么都看不出来。把 code 和 stack 头几行一起带上，写进单独的诊断文件（不脱敏）。
      const detail = {
        at: Date.now(),
        stage: 'vitality',
        message: String(err?.message ?? err),
        code: err?.code ?? null,
        path: err?.path ?? null,
        stack: String(err?.stack ?? '').split('\n').slice(0, 6).join('\n'),
        dir: import.meta.url,
      }
      problems.push(`vitality 接线失败：${String(err?.message ?? err)}${err?.code ? `（code=${err.code}）` : ''}`)
      try {
        const { dataPath } = await import('./infra/store.js')
        const { putJson } = await import('./infra/writequeue.js')
        await putJson(dataPath('boot-error.json'), detail)
      } catch {
        /* 诊断写不下去也不能挡住启动 */
      }
    }

    // 画图历史在磁盘上留了「用户原话」；启动时把 6 小时内的最近一张回填到内存，
    // 这样重启后「重来一张，这张人体构造有点不行」仍能接上上一版。
    try {
      const { hydrateRecentDraws } = await import('./drawHistory.js')
      const hydrated = await hydrateRecentDraws()
      if (hydrated?.ok) started.push(`draw-history:${hydrated.count}`)
    } catch (err) {
      logger.warn?.('[boot] 画图历史回填失败', String(err?.message ?? err))
    }

    if (typeof sched.startScheduler === 'function') {
      await sched.startScheduler({ cfg })
      started.push('scheduler:running')
    } else {
      problems.push('scheduler 没有 startScheduler')
    }
  } catch (err) {
    problems.push(`scheduler 启动失败：${String(err?.message ?? err)}`)
  }

  void audit('boot', {
    ok: problems.length === 0,
    started,
    problems,
    eventClass: 'decision',
  })

  for (const p of problems) logger.error?.('[boot]', p)

  return {
    ok: problems.length === 0,
    scheduler: sched,
    link,
    tgLink,
    started,
    problems,
    async stop() {
      try {
        await link?.stop?.()
      } catch {
        /* 停不下来也没别的办法 */
      }
      try {
        // Telegram 是独立于 QQ 的连接；以前只停 link（QQ 或包装对象），
        // tgLink 的长轮询永远不会停，卸载后还会继续处理更新。
        await tgLink?.stop?.()
      } catch {
        /* 同上 */
      }
      try {
        if (typeof sched.stopScheduler === 'function') await sched.stopScheduler()
      } catch {
        /* 同上 */
      }
      // 停机对账：进程退出前把「还有没有没写完的」和「缓存状态」记一笔，
      // 顺带把通道/数据源从注册表摘掉 —— 否则重启后注册表里半截状态还在。
      // 写队列里剩没写完的会写进审计，夜间任务出问题时有据可查。
      try {
        const { queueStats } = await import('./infra/writequeue.js')
        const { configStats } = await import('./infra/config.js')
        const reg = await import('./registry.js')
        reg.unregisterChannel?.('qq')
        reg.unregisterChannel?.('telegram')
        // 只摘真正登记过的源：getSource 顺带当「在不在」的判据，摘不存在的反而是噪声
        if (reg.getSource?.('busyguard')) reg.unregisterSource?.('busyguard')
        // 能力同理：停一次就摘干净，否则同一个进程里再 bootstrap 会看到上一轮残留
        // （registry 是模块级单例，测试和重启都吃这个亏）
        for (const id of capabilityIds) reg.unregisterCapability?.(id)
        await audit('shutdown', {
          queue: queueStats(),
          config: configStats(),
          eventClass: 'state-change',
        })
      } catch {
        /* 对账失败不许挡住退出 */
      }
      return { ok: true }
    },
  }
}

/** 自检 */
export function selfTest() {
  const cases = []

  // 没有 scheduler 要明确报错
  const bare = bindTicks(null)
  cases.push({
    name: '没有 scheduler 时明确报错',
    pass: bare.ok === false && /scheduler/.test(bare.error),
  })

  // 用假 scheduler 验全部 tick 都接上（promise 两个 + thinking 清理）
  const seen = []
  const fake = {
    registerTick(t) {
      seen.push(t.id)
      return { ok: true }
    },
  }
  const b = bindTicks(fake)
  cases.push({ name: '所有模块的 tick 全接上（含 thinking.purge）', pass: b.ok && seen.length === 7, got: seen.join(',') })
  cases.push({
    name: 'tick id 与模块对应',
    pass:
      seen.includes('audit.purge') &&
      seen.includes('mood.decay') &&
      seen.includes('memory.sweep') &&
      seen.includes('traits.review') &&
      seen.includes('thinking.purge') &&
      seen.includes('promise.sweep') &&
      seen.includes('promise.due'),
    got: seen.join(','),
  })
  // 日志清理必须排第一：它最该早起，晚起等于白天写的一整天没人管
  cases.push({
    name: 'audit.purge 排在最前',
    pass: seen[0] === 'audit.purge',
    got: seen[0] ?? 'none',
  })

  // 某个模块抛错时，其余仍要接上（不许一个坏全死）
  const seen2 = []
  const fake2 = {
    registerTick(t) {
      if (t.id === 'mood.decay') throw new Error('boom')
      seen2.push(t.id)
      return { ok: true }
    },
  }
  const b2 = bindTicks(fake2)
  cases.push({
    name: '一个 tick 炸了其余照常接',
    pass: b2.ok === false && seen2.length === 6 && b2.data.failed.length === 1,
    got: `接了 ${seen2.length}`,
  })

  // 注册被拒也要被记下来
  const fake3 = { registerTick: () => ({ ok: false, error: '名额满了' }) }
  const b3 = bindTicks(fake3)
  cases.push({
    name: '注册被拒要报出来',
    pass: b3.ok === false && b3.data.failed.length === 6,
    got: b3.data.failed[0]?.error,
  })

  return { ok: cases.every((c) => c.pass), cases }
}
