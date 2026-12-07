/**
 * 三个注册表：通道 / 数据源 / 能力。
 *
 * 注册即生效，不用改任何已有文件。加东西 = 新建一个文件 + 调一次注册。
 *
 * 三者接口不同，不许混：
 *   通道    inbound(raw) → Event   +  outbound(reply)
 *   数据源  fetch(query) → Result
 *   能力    run({cfg,params,logger,llm}) → Result
 *
 * 这一层是 core 的，所以它不认识任何具体通道/源/能力实现。
 */

const channels = new Map()
const sources = new Map()
const capabilities = new Map()

/* ---------------- 通道 ---------------- */

/**
 * 注册一个消息通道。
 * @param {{id:string, inbound:(raw:any)=>any, outbound:(reply:any)=>any, capabilities?:object, describe?:()=>any}} adapter
 */
export function registerChannel(adapter) {
  const id = String(adapter?.id ?? '')
  if (!id) return { ok: false, code: 'not_allowed', error: 'registerChannel 缺少 id' }
  if (typeof adapter.inbound !== 'function' || typeof adapter.outbound !== 'function') {
    return { ok: false, code: 'not_allowed', error: `通道 ${id} 必须实现 inbound 与 outbound` }
  }
  channels.set(id, adapter)
  return { ok: true, data: { id } }
}

export function getChannel(id) {
  return channels.get(String(id)) ?? null
}

export function listChannels() {
  return [...channels.values()].map((c) => ({
    id: c.id,
    capabilities: c.capabilities ?? {},
  }))
}

export function unregisterChannel(id) {
  return { ok: true, data: { removed: channels.delete(String(id)) } }
}

/* ---------------- 数据源 ---------------- */

/**
 * 注册一个数据源。
 * @param {{id:string, fetch:(query:any)=>any, describe?:()=>any}} source
 */
export function registerSource(source) {
  const id = String(source?.id ?? '')
  if (!id) return { ok: false, code: 'not_allowed', error: 'registerSource 缺少 id' }
  if (typeof source.fetch !== 'function') {
    return { ok: false, code: 'not_allowed', error: `数据源 ${id} 必须实现 fetch` }
  }
  sources.set(id, source)
  return { ok: true, data: { id } }
}

export function getSource(id) {
  return sources.get(String(id)) ?? null
}

export function listSources() {
  return [...sources.values()].map((s) => ({ id: s.id }))
}

export function unregisterSource(id) {
  return { ok: true, data: { removed: sources.delete(String(id)) } }
}

/* ---------------- 能力 ---------------- */

/**
 * 注册一个能力。能力必须稳定，坏了是事故。
 * @param {{id:string, provider?:string, policyKey?:string, cost?:any, timeoutMs?:number, run:(ctx:any)=>any}} entry
 */
export function registerCapability(entry) {
  const id = String(entry?.id ?? '')
  if (!id) return { ok: false, code: 'not_allowed', error: 'registerCapability 缺少 id' }
  if (typeof entry.run !== 'function') {
    return { ok: false, code: 'not_allowed', error: `能力 ${id} 必须实现 run` }
  }
  capabilities.set(id, {
    id,
    provider: String(entry.provider ?? 'local'),
    policyKey: entry.policyKey ? String(entry.policyKey) : null,
    cost: entry.cost ?? null,
    timeoutMs: Number(entry.timeoutMs) > 0 ? Number(entry.timeoutMs) : 30_000,
    run: entry.run,
  })
  return { ok: true, data: { id } }
}

// gate:deferred: 能力注册表阶段 1 使用
export function getCapability(id) {
  return capabilities.get(String(id)) ?? null
}

export function listCapabilities() {
  return [...capabilities.values()].map((c) => ({
    id: c.id,
    provider: c.provider,
    policyKey: c.policyKey,
    timeoutMs: c.timeoutMs,
  }))
}

// gate:deferred: 能力注册表阶段 1 使用
export function unregisterCapability(id) {
  return { ok: true, data: { removed: capabilities.delete(String(id)) } }
}

/* ---------------- 统一入口 ---------------- */

/**
 * 调能力：超时 + 统一结果。
 * 核心说「我要画图」，不说「调 comfyui」。
 */
export async function runCapability(id, args = {}, ctx = {}) {
  const cap = capabilities.get(String(id))
  if (!cap) return { ok: false, code: 'not_found', error: `没有注册能力：${id}` }

  let timer = null
  try {
    const work = Promise.resolve().then(() =>
      cap.run({
        cfg: ctx.cfg,
        params: args.params ?? args,
        logger: ctx.logger ?? console,
        llm: ctx.llm ?? null,
      }),
    )
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error('能力超时')), cap.timeoutMs)
      if (typeof timer?.unref === 'function') timer.unref()
    })
    const out = await Promise.race([work, timeout])
    if (out && typeof out === 'object' && 'ok' in out) return out
    return { ok: true, data: out }
  } catch (err) {
    const msg = String(err?.message ?? err)
    const code = /超时/.test(msg) ? 'timeout' : 'error'
    return { ok: false, code, error: msg }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 调数据源：核心说「我想知道 X」 */
// gate:deferred: 统一取数入口阶段 1 使用
export async function querySource(id, query, ctx = {}) {
  const src = sources.get(String(id))
  if (!src) return { ok: false, code: 'not_found', error: `没有注册数据源：${id}` }
  try {
    const out = await src.fetch(query, ctx)
    if (out && typeof out === 'object' && 'ok' in out) return out
    return { ok: true, data: out }
  } catch (err) {
    return { ok: false, code: 'error', error: String(err?.message ?? err) }
  }
}

/** 全部注册表快照（面板用） */
export function snapshot() {
  return {
    channels: listChannels(),
    sources: listSources(),
    capabilities: listCapabilities(),
  }
}

/** 清空（测试隔离） */
// gate:test-only
export function resetAll() {
  channels.clear()
  sources.clear()
  capabilities.clear()
}

/** 自检 */
export function selfTest() {
  const r1 = registerChannel({ id: '__probe_ch', inbound: () => null, outbound: () => {} })
  const r2 = registerSource({ id: '__probe_src', fetch: async () => ({ ok: true, data: [] }) })
  const r3 = registerCapability({ id: '__probe_cap', run: async () => ({ ok: true, data: 1 }) })
  const bad = registerChannel({ id: '__bad' })
  const okAll = r1.ok && r2.ok && r3.ok && bad.ok === false
  unregisterChannel('__probe_ch')
  unregisterSource('__probe_src')
  unregisterCapability('__probe_cap')
  return { ok: okAll, detail: { r1: r1.ok, r2: r2.ok, r3: r3.ok, badRejected: bad.ok === false } }
}
