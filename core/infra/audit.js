/**
 * 审计：一行一条 jsonl，落盘前必过 redact。
 *
 * 铁律（方案 §3.6.4 / §3.6.4.1）：
 *   · 每条必须带 eventClass（state-change / decision / noise），缺了拒写
 *   · 事件名必须在登记表里，否则拒写（防止随手记垃圾）
 *   · 落盘前先 redact，凭据/路径/私聊一律不落原样
 *   · 记不上不影响主流程，吞掉
 *   · 不 fsync，断电可能丢最后几条，可接受
 *
 * 为什么 eventClass 必须在阶段 0 就有：审计是 append-only，
 * 事后补字段 = 历史日志全无分类，UI 时间轴上线第一天只能是空的。
 */
import { dataPath, appendJsonl, readJsonl, readText } from './store.js'
import { atomicWrite, withFileLock } from './writequeue.js'
import { redact, privateRecord } from './redact.js'
import { sceneOf } from '../event.js'

/** 三个合法分类 */
export const EVENT_CLASSES = Object.freeze(['state-change', 'decision', 'noise'])

/**
 * 审计的容量上限（方案 §12 G 表第 9 行：日志/历史必须有容量上限 + 淘汰）。
 *
 * 为什么三个闸都要有：
 *   · keepDays 管「旧不旧」——但一天灌 10 万行的话，7 天也是 700 万行
 *   · maxLines 管「行多不多」——但一行 30KB 的长文本（脱敏后的转发）1000 行就 30MB
 *   · maxBytes 管「占多大」——这是唯一能保证磁盘不被吃掉的闸
 * 所以三个都要，任何一条超了都从最旧的删。淘汰顺序固定：先按天，再按行，最后按字节。
 */
export const AUDIT_LIMITS = Object.freeze({
  keepDays: 7,
  maxLines: 20000,
  maxBytes: 2 * 1024 * 1024,
})

/** 必须记的事件登记表（方案 §3.6.4，19 条）。新增必须登记，否则拒写。 */
export const REGISTERED_EVENTS = Object.freeze({
  'mood.change': 'state-change',
  'mood.decay': 'noise',
  'memory.add': 'state-change',
  'memory.drop': 'state-change',
  // 注入是「她这次带了哪些记忆进回复」的决策留痕（阶段 3 / S3-a）。
  // 只看条数与丢了几条，不看正文（正文进审计就是隐私事故）。
  'memory.inject': 'decision',
  'trait.observe': 'state-change',
  'trait.promote': 'state-change',
  'trait.demote': 'state-change',
  'trait.review': 'state-change',
  'promise.add': 'state-change',
  'promise.done': 'state-change',
  'promise.failed': 'state-change',
  // 阶段 5 执行链真正在写的事件名（以前只登记了 add/done/failed，
  // 代码里写的却是 make/settle —— 不登记就一个字节都不落，等于承诺全程无账）。
  'promise.make': 'state-change',
  'promise.settle': 'state-change',
  'promise.claim': 'state-change',
  'promise.retry': 'state-change',
  'promise.deliver': 'state-change',
  'promise.decline': 'decision',
  'bond.update': 'state-change',
  // 思考链留痕（阶段 3.5）。noise：一次回话一条，不该淹没时间轴；
  // 但必须可查——「她想了什么」的落盘动作本身要有账。
  'thinking.saved': 'noise',
  'thinking.purged': 'noise',
  // S4.5 三观判据（行为关联 / 两难取舍）
  'values.behavior': 'decision',
  'values.choice': 'decision',
  'reply.out': 'decision',
  'reply.blocked': 'decision',
  // 她主动选择不说（N1 有立场）。必须与 reply.blocked 分开：
  // 混在一起时「回复率 = reply.out / 总数」会因为她的立场而下降，看起来像她坏了。
  // 拆开后 回复率 = out/(out+silent)，故障率 = blocked/总数，只有后者该告警。（方案 §7.4）
  'reply.silent': 'decision',
  'reply.compacted': 'decision',
  // 反八股出口（S6-a）：被机械重写/降级的话要可查，但一次几十条，只进 noise。
  'reply.rewritten': 'noise',
  'reply.degraded': 'noise',
  // 阶段 6 / S6-d：场合判定与不可逆缓兵 —— 是她的选择，不是故障。
  'reply.correction_denied': 'decision',
  'reply.buffered': 'decision',
  // 面板自己来拉数据。一次刷新好几条，只进 noise，绝不该进时间轴。
  'panel.summary': 'noise',
  // 审计自身的清理。删日志这件事必须留痕，否则「记录怎么少了」说不清。
  'audit.purge': 'noise',
  // 发送/处理失败。必须登记 —— 不登记就是「调了 audit 但一个字节都不写」，
  // 而这类失败恰恰最需要留痕（消息进来了却没回出去）。
  'reply.fail': 'decision',
  'persona.build': 'decision',
  'persona.distill': 'state-change',
  'persona.adopt': 'state-change',
  'persona.reject': 'state-change',
  'tick.fail': 'noise',
  'tick.catchup': 'noise',
  'health.alert': 'state-change',
  'desktop.act': 'state-change',
  'store.corrupt': 'noise',
  // 危险操作三件：这三条不登记的话，执行器里的 audit 调用会静默返回
  // not_allowed，什么都写不进去 —— 表现是「操作做了但事后查不到」。
  // 危险操作恰恰是最需要留痕的，少了它等于没有追责链。
  'danger.run': 'state-change',
  'danger.reject': 'decision',
  'danger.fail': 'decision',
  // 设置项读写。不登记就是「改了配置但查不到是谁改的」
  'settings.save': 'state-change',
  'settings.reject': 'decision',
  // 语音
  'voice.synth': 'noise',
  'voice.fail': 'decision',
  'voice.send': 'state-change',
  // 白名单 / 认主 / 绑定
  'gate.claimOwner': 'state-change',
  'gate.issueCode': 'decision',
  'gate.bind': 'state-change',
  'gate.blocked': 'decision',
  // 底线监控 R1/R2
  'vitality.missed': 'state-change',
  'vitality.lowRate': 'decision',
  // 插件启动与生图链路（阶段 21~24 新增的调用点）
  'plugin.boot': 'decision',
  'boot': 'decision',
  // 停机对账：写队列还剩多少、配置缓存状态、注册表摘除（bootstrap.stop 写）
  'shutdown': 'state-change',
  'transport.status': 'noise',
  'transport.offline': 'noise',
  // 撤回 / 戳一戳 / 表情回应 这类 notice。不进业务流，但要能查。
  'transport.notice': 'noise',
  'draw.request': 'decision',
  'draw.ok': 'state-change',
  'draw.fail': 'decision',
  'draw.blocked': 'decision',
  'draw.loraDrop': 'decision',
  'draw.plan': 'decision',
  // 2026-12-11：以下事件一直在写、但没登记，被静默丢弃（复盘时查不到）
  'draw.prompt': 'decision',
  'draw.author': 'decision',
  'draw.check': 'decision',
  'draw.selfIdea': 'decision',
  'draw.skill': 'decision',
  'draw.autoLora': 'decision',
  'draw.retry': 'decision',
  'draw.dropped': 'decision',
  'draw.queued': 'noise',
  'draw.heal': 'decision',
  'experience.record': 'decision',
  'llm.call': 'decision',
  // 她调工具（联网/看图/记账/画图…）每次一条：成功失败都留，失败原因要能查。
  // 以前一条都没有，22:59 联网失败只能靠她的话猜。
  'tool.call': 'decision',
  // 视频成功一条（2026-12-11）：面板「今日出视频 / 视频时长」原来永远是 null ——
  // 视频只在 tool.call 里留个 ok，没有任何画完/时长可数。这里补上。
  'video.ok': 'state-change',
  // 2026-12-15 审查扫描出 26 个生产调用点以前一直未登记、因此静默不落盘。
  'busyguard.wire.fail': 'decision',
  'draw.animeStyle': 'decision',
  'draw.blank': 'decision',
  'draw.character.missing': 'decision',
  'draw.character.use': 'decision',
  'draw.distill': 'state-change',
  'draw.edit': 'decision',
  'draw.facelock': 'decision',
  'draw.media.unresolved': 'decision',
  'draw.media.upload': 'noise',
  'draw.media.use': 'noise',
  'draw.registerRoot': 'noise',
  'draw.saveFile': 'noise',
  'gate.notice': 'decision',
  'media.inbound': 'decision',
  'presence.away': 'decision',
  'presence.button': 'decision',
  'presence.error': 'decision',
  'presence.quiet': 'decision',
  'proactive.fail': 'decision',
  'proactive.fire': 'decision',
  'reply.slow': 'noise',
  'skills.save': 'state-change',
  'stance.update': 'state-change',
  'traits.update': 'state-change',
  'vitality.silent': 'decision',
})

/** 允许在登记表之外追加的类型（运行时 register），但仍要带 eventClass */
const extra = new Map()

/** 审计文件路径 */
export function auditPath() {
  return dataPath('logs', 'audit.jsonl')
}

let enabled = true

/** 关掉审计（测试里有时要） */
// gate:test-only
export function setAuditEnabled(v) {
  enabled = Boolean(v)
}

/**
 * 登记一个新事件类型。运行时可用，但必须显式给分类。
 * @param {string} name
 * @param {'state-change'|'decision'|'noise'} cls
 */
export function registerEvent(name, cls) {
  if (!/^[a-z]+\.[a-z]+$/.test(String(name))) {
    return { ok: false, code: 'not_allowed', error: '事件名必须是 xxx.yyy 形式' }
  }
  if (!EVENT_CLASSES.includes(cls)) {
    return { ok: false, code: 'not_allowed', error: `eventClass 必须是 ${EVENT_CLASSES.join(' / ')}` }
  }
  extra.set(name, cls)
  return { ok: true, data: { name, cls } }
}

/** 查某事件的默认分类 */
export function classOf(name) {
  return REGISTERED_EVENTS[name] ?? extra.get(name) ?? null
}

/**
 * 记一条审计。
 * @param {string} event  xxx.yyy
 * @param {object} data   附加字段（可为空）
 * @param {{eventClass?:string, now?:number}} opts
 * @returns {Promise<{ok:boolean, code?:string, error?:string}>}
 */
export async function audit(event, data = {}, opts = {}) {
  if (!enabled) return { ok: true, data: null }

  const name = String(event ?? '')
  const registered = classOf(name)
  if (!registered) {
    return {
      ok: false,
      code: 'not_allowed',
      error: `未登记的事件类型：${name}（先 registerEvent 或写进 REGISTERED_EVENTS）`,
    }
  }

  const cls = opts.eventClass ?? registered
  if (!EVENT_CLASSES.includes(cls)) {
    return {
      ok: false,
      code: 'not_allowed',
      error: `eventClass 非法：${cls}（只能是 ${EVENT_CLASSES.join(' / ')}）`,
    }
  }

  const safeData = scrub(name, data)
  const record = {
    ...safeData,
    at: opts.now ?? Date.now(),
    event: name,
    eventClass: cls,
  }

  // 与 purgeAudit 共用同一个文件队列；以前 append 走 writeChain、purge 走
  // writequeue.enqueue，两套串行互不等待，清理会把并发新增的审计覆盖掉。
  try {
    await withFileLock(auditPath(), async () => {
      await appendJsonl(auditPath(), record)
    })
    return { ok: true, data: record }
  } catch (err) {
    // 审计坏了不许把主流程带崩（调用方多是 void audit）
    return { ok: false, code: 'write_failed', error: String(err?.message ?? err) }
  }
}

/** 同步版：不等待落盘（给热路径用，实现上还是排进队列） */
export function auditSync(event, data = {}, opts = {}) {
  void audit(event, data, opts)
  return { ok: true }
}

/** 落盘前清洗：私聊内容只留摘要，其余走 redact */
function scrub(event, data) {
  if (!data || typeof data !== 'object') return {}
  const out = {}
  for (const [k, v] of Object.entries(data)) {
    if (k === 'text' || k === 'content' || k === 'said' || k === 'original') {
      // 原话类字段：私聊只留长度+哈希，群聊脱敏后保留
      out[k] = typeof v === 'string' && sceneOf(data.scope) === 'c2c'
        ? privateRecord(v, data.scope)
        : redact(v)
    } else {
      out[k] = redact(v)
    }
  }
  return out
}

/**
 * 清理超期审计（audit.purge tick 调）。
 *
 * 三道闸，顺序固定：先按天 → 再按行 → 最后按字节。
 * 为什么是这个顺序：按天是最容易解释的（「7 天前的不要了」），
 * 行和字节是在「7 天内就已经太多」时兜底，永远从最旧的开始丢。
 *
 * @param {number} keepDays
 * @param {{maxLines?:number, maxBytes?:number, now?:number}} opts
 * @returns {Promise<{ok:boolean, data:{purged:number, kept:number, bytes:number, by:{days:number, lines:number, bytes:number}, corrupt:number}}>}
 */
export async function purgeAudit(keepDays, opts = {}) {
  const limits = { ...AUDIT_LIMITS, ...opts }
  const days = Number(keepDays) > 0 ? Number(keepDays) : limits.keepDays
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now()
  const cutoff = now - days * 86400_000
  const p = auditPath()
  // 读、筛、重写全程持有同一个文件锁；append 也走这个锁，所以清理期间
  // 新到的审计不会被旧快照覆盖。
  return withFileLock(p, async () => {
    try {
      const { lines: rawLines, corrupt } = await readJsonl(p)
      const lines = (rawLines ?? []).filter(Boolean)
      if (!lines.length) {
        return { ok: true, data: { purged: 0, kept: 0, bytes: 0, by: { days: 0, lines: 0, bytes: 0 }, corrupt: corrupt ?? 0 } }
      }

      const by = { days: 0, lines: 0, bytes: 0 }
      let kept = lines.filter((l) => Number(l?.at ?? 0) >= cutoff)
      by.days = lines.length - kept.length

      if (kept.length > limits.maxLines) {
        by.lines = kept.length - limits.maxLines
        kept = kept.slice(kept.length - limits.maxLines)
      }

      // 字节闸：每条的大小算一次，再从最旧的开始丢到总量达标为止（保留最新的至少 1 行）
      const sizes = kept.map((l) => byteLen(l))
      let total = sizes.reduce((a, b) => a + b, 0)
      let start = 0
      while (start < kept.length - 1 && total > limits.maxBytes) {
        total -= sizes[start]
        start += 1
      }
      if (start > 0) {
        by.bytes = start
        kept = kept.slice(start)
      }

      const purged = by.days + by.lines + by.bytes + (corrupt ?? 0)
      if (purged === 0 && kept.length === lines.length) {
        return { ok: true, data: { purged: 0, kept: kept.length, bytes: total, by, corrupt: corrupt ?? 0 } }
      }

      // 重写整份（append 语义保证不了原子替换，这里走 atomicWrite）
      const body = kept.map((l) => JSON.stringify(l)).join('\n') + (kept.length ? '\n' : '')
      await atomicWrite(p, body)
      return { ok: true, data: { purged, kept: kept.length, bytes: total, by, corrupt: corrupt ?? 0 } }
    } catch (err) {
      return { ok: false, code: 'write_failed', error: String(err?.message ?? err) }
    }
  })
}

/** 一条记录落盘后大约占多少字节（换行算 1） */
function byteLen(obj) {
  try {
    return Buffer.byteLength(JSON.stringify(obj), 'utf8') + 1
  } catch {
    return 1
  }
}

let statsCache = { at: 0, data: null }

/**
 * 日志自身有多大、里面都是什么（面板「日志」区块用）。
 *
 * 为什么缓存 30 秒：面板一次刷新要拉一次，而读整份 JSONL 是 O(文件大小) 的。
 * 不缓存的话，面板开着 = 每几秒把 2MB 读一遍，反而变成新的负担。
 *
 * @param {{ttlMs?:number}} opts
 */
export async function auditStats(opts = {}) {
  const ttl = Number(opts.ttlMs) >= 0 ? Number(opts.ttlMs) : 30_000
  const now = Date.now()
  if (statsCache.data && now - statsCache.at < ttl) return statsCache.data

  const { lines, corrupt } = await readJsonl(auditPath())
  const list = (lines ?? []).filter(Boolean)
  let bytes = 0
  const byEvent = {}
  const byClass = {}
  for (const l of list) {
    bytes += byteLen(l)
    const e = String(l?.event ?? 'unknown')
    byEvent[e] = (byEvent[e] ?? 0) + 1
    const c = String(l?.eventClass ?? 'unknown')
    byClass[c] = (byClass[c] ?? 0) + 1
  }
  const at = list.map((l) => Number(l?.at ?? 0)).filter((n) => n > 0)

  // 今日计数：面板「今日出图 / 今日开口」原来都是 null（没人读审计）。
  // 用本地零点切，不用 UTC —— 不然晚上 8 点以后算到「明天」去。
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  const since = midnight.getTime()
  const today = {}
  // 今日视频秒数（2026-12-11）：video.ok 里带 seconds，面板要显示「视频总时长」。
  // 只累加数字，不碰正文。
  let videoSeconds = 0
  for (const l of list) {
    if (Number(l?.at ?? 0) < since) continue
    const e = String(l?.event ?? 'unknown')
    today[e] = (today[e] ?? 0) + 1
    if (e === 'video.ok') videoSeconds += Number(l?.seconds) || 0
  }

  const data = {
    lines: list.length,
    bytes,
    corrupt: corrupt ?? 0,
    oldestAt: at.length ? Math.min(...at) : null,
    newestAt: at.length ? Math.max(...at) : null,
    todaySince: since,
    today,
    todayVideoSeconds: Math.round(videoSeconds * 10) / 10,
    byEvent,
    byClass,
    limits: { ...AUDIT_LIMITS },
    // 超了哪条闸：给面板直接显示，不用它自己算
    over: bytes > AUDIT_LIMITS.maxBytes ? 'bytes' : list.length > AUDIT_LIMITS.maxLines ? 'lines' : null,
  }
  statsCache = { at: now, data }
  return data
}

/**
 * 清掉缓存（测试/清空日志后调，不然面板 30 秒内还显示旧数字）
 */
export function resetAuditStats() {
  statsCache = { at: 0, data: null }
}

/**
 * 注册清理 tick。six 小时一次。
 *
 * 为什么 catchUp 是 false：错过一次就错过，补跑没有意义，
 * 而且 catchUp 会连着跑多次，等于反复重写整份日志。
 *
 * @param {object} scheduler 模块级 scheduler（有 registerTick 就行）
 */
export function registerTicks(scheduler) {
  if (!scheduler || typeof scheduler.registerTick !== 'function') {
    return { ok: false, code: 'not_allowed', error: 'registerTicks 需要一个有 registerTick 的 scheduler' }
  }
  return scheduler.registerTick({
    id: 'audit.purge',
    everyMs: 6 * 60 * 60 * 1000,
    catchUp: false,
    run: async () => {
      const r = await purgeAudit()
      const d = r?.data ?? null
      // 只有真删过才留痕，没删就不写（否则每次 tick 都加一行噪声）
      if (d && d.purged > 0) {
        void audit('audit.purge', { purged: d.purged, kept: d.kept, bytes: d.bytes, by: d.by })
        resetAuditStats()
      }
      return d
    },
  })
}

/**
 * 读审计（面板/时间轴用）。
 * @param {{tail?:number, eventClass?:string, since?:number}} opts
 */
export async function readAudit(opts = {}) {
  const { lines } = await readJsonl(auditPath(), { tail: opts.tail ?? 0 })
  let out = lines
  if (opts.eventClass) out = out.filter((l) => l?.eventClass === opts.eventClass)
  if (opts.since) out = out.filter((l) => Number(l?.at ?? 0) >= opts.since)
  // 旧日志没有 eventClass 的，标 unknown，UI 显示「未分类」，不报错
  return out.map((l) => (l.eventClass ? l : { ...l, eventClass: 'unknown' }))
}

/** 原始文本（诊断用） */
// gate:test-only
export async function rawAudit() {
  return readText(auditPath(), '')
}

/** 等审计写链落定（测试收尾用） */
export async function drainAudit() {
  await withFileLock(auditPath(), async () => {}).catch(() => {})
}

/** 自检：拒写路径是否真的拒 */
export function selfTest() {
  const cases = []
  // 未登记事件
  cases.push({
    name: '未登记事件被拒',
    pass: classOf('not.registered') === null,
  })
  // 全部登记事件都有合法分类
  const bad = Object.entries(REGISTERED_EVENTS).filter(([, c]) => !EVENT_CLASSES.includes(c))
  cases.push({ name: '登记事件分类全部合法', pass: bad.length === 0, detail: bad })
  // 分类齐全
  cases.push({
    name: '三个分类都用到',
    pass: EVENT_CLASSES.every((c) => Object.values(REGISTERED_EVENTS).includes(c)),
  })
  // 「她选择不说」与「被故障拦住」必须是两个事件（N1 / 方案 §7.4）
  cases.push({
    name: 'reply.silent 与 reply.blocked 分开登记',
    pass: classOf('reply.silent') === 'decision' && classOf('reply.blocked') === 'decision',
  })
  // 容量上限三道闸必须都在，且关系合理（行闸×单行 应大于字节闸，否则行闸永远先触发）
  const lim = AUDIT_LIMITS
  cases.push({
    name: '容量上限三道闸齐全',
    pass: lim.keepDays > 0 && lim.maxLines > 0 && lim.maxBytes > 0,
    detail: lim,
  })
  return { ok: cases.every((c) => c.pass), cases, count: Object.keys(REGISTERED_EVENTS).length }
}
