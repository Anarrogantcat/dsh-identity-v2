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
import { redact, privateRecord } from './redact.js'

/** 三个合法分类 */
export const EVENT_CLASSES = Object.freeze(['state-change', 'decision', 'noise'])

/** 必须记的事件登记表（方案 §3.6.4，19 条）。新增必须登记，否则拒写。 */
export const REGISTERED_EVENTS = Object.freeze({
  'mood.change': 'state-change',
  'mood.decay': 'noise',
  'memory.add': 'state-change',
  'memory.drop': 'state-change',
  'trait.observe': 'state-change',
  'trait.promote': 'state-change',
  'trait.demote': 'state-change',
  'trait.review': 'state-change',
  'promise.add': 'state-change',
  'promise.done': 'state-change',
  'promise.failed': 'state-change',
  'reply.out': 'decision',
  'reply.blocked': 'decision',
  // 发送/处理失败。必须登记 —— 不登记就是「调了 audit 但一个字节都不写」，
  // 而这类失败恰恰最需要留痕（消息进来了却没回出去）。
  'reply.fail': 'decision',
  'persona.build': 'decision',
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
  'transport.status': 'noise',
  'transport.offline': 'noise',
  // 撤回 / 戳一戳 / 表情回应 这类 notice。不进业务流，但要能查。
  'transport.notice': 'noise',
  'draw.request': 'decision',
  'draw.ok': 'state-change',
  'draw.fail': 'decision',
  'draw.blocked': 'decision',
  'draw.loraDrop': 'decision',
  'llm.call': 'decision',
})

/** 允许在登记表之外追加的类型（运行时 register），但仍要带 eventClass */
const extra = new Map()

/** 审计文件路径 */
export function auditPath() {
  return dataPath('logs', 'audit.jsonl')
}

let enabled = true
let writeChain = Promise.resolve()

/** 关掉审计（测试里有时要） */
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
    at: opts.now ?? Date.now(),
    event: name,
    eventClass: cls,
    ...safeData,
  }

  // 串行追加，避免交错写坏行
  writeChain = writeChain.then(
    () => appendJsonl(auditPath(), record).catch(() => {}),
    () => appendJsonl(auditPath(), record).catch(() => {}),
  )
  await writeChain
  return { ok: true, data: record }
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
      out[k] = typeof v === 'string' && String(data.scope ?? '').startsWith('dm:')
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
 * @param {number} keepDays
 */
export async function purgeAudit(keepDays) {
  const days = Number(keepDays) > 0 ? Number(keepDays) : 7
  const cutoff = Date.now() - days * 86400_000
  const p = auditPath()
  const { lines, corrupt } = await readJsonl(p)
  const kept = lines.filter((l) => Number(l?.at ?? 0) >= cutoff)
  if (kept.length === lines.length) return { ok: true, data: { purged: 0, kept: kept.length, corrupt } }

  // 重写整份（原子写由 writequeue 之外的 append 语义保证不了，这里直接覆盖）
  const { enqueue } = await import('./writequeue.js')
  const body = kept.map((l) => JSON.stringify(l)).join('\n') + (kept.length ? '\n' : '')
  await enqueue(p, async () => {
    const { atomicWrite } = await import('./writequeue.js')
    await atomicWrite(p, body)
    return p
  })
  return { ok: true, data: { purged: lines.length - kept.length, kept: kept.length, corrupt } }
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
export async function rawAudit() {
  return readText(auditPath(), '')
}

/** 等审计写链落定（测试收尾用） */
export async function drainAudit() {
  await writeChain.catch(() => {})
}

/** 自检：拒写路径是否真的拒 */
export function selfTest() {
  const cases = []
  // 未登记事件
  cases.push({
    name: '未登记事件被拒',
    pass: classOf('not.registered') === null,
  })
  // 19 条全部有分类且合法
  const bad = Object.entries(REGISTERED_EVENTS).filter(([, c]) => !EVENT_CLASSES.includes(c))
  cases.push({ name: '19 条登记事件分类合法', pass: bad.length === 0, detail: bad })
  // 分类齐全
  cases.push({
    name: '三个分类都用到',
    pass: EVENT_CLASSES.every((c) => Object.values(REGISTERED_EVENTS).includes(c)),
  })
  return { ok: cases.every((c) => c.pass), cases, count: Object.keys(REGISTERED_EVENTS).length }
}
