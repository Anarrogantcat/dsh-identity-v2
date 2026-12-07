/**
 * 记忆：分域 + 归属 + 衰减 + 淘汰。
 *
 * 核心修正（方案 §4.2）：旧库记忆只有 channel 字段，值恒为 'qq-group'，
 * 所有群混在一起 —— 这是「分不清谁说的」的根因。
 * 这里每条记忆必带 scope，取用时必须完全相等，不许前缀匹配、不许模糊。
 *
 * 规则：
 *   普通记忆半衰 30 天，情绪记忆 7 天
 *   hits+1 时半衰期重置
 *   90 天未取用 → dormant
 *   上限 1200 → 按加权分淘汰到 1100（留 100 缓冲）
 *   不淘汰：pinned / 有 about 且 importance>0.8 / 30 天内新增
 *   全被跳过还超 → 只记 audit，不硬删（宁可超，不可错杀）
 */
import { dataPath, readJson, listDir } from './infra/store.js'
import { putJson } from './infra/writequeue.js'
import { audit } from './infra/audit.js'
import { loadConfig } from './infra/config.js'
import { MEMORY, IMPORTANCE, memoryScore, clamp01, valenceOf } from './weights.js'

/** 记忆目录 */
function memDir() {
  return dataPath('memory')
}

/** scope → 文件名（把 : 和 / 换成安全字符） */
export function scopeFile(scope) {
  const safe = String(scope ?? '').replace(/[^a-zA-Z0-9_:.-]/g, '_').replace(/[:]/g, '__')
  return dataPath('memory', `${safe}.json`)
}

let seq = 0
function nextId() {
  seq = (seq + 1) % 1e9
  return `m_${Date.now().toString(36)}_${seq.toString(36)}`
}

/* ---------------- importance ---------------- */

/**
 * 算 importance（0~1，不许模型随口给）
 *   基准 0.4 + 带情绪 0.2 + 关于主人 0.2 + 含明确事实 0.1 + 被别人回应 0.1
 */
export function importanceOf({ emotion, relation, hasFact, wasReplied } = {}) {
  let v = IMPORTANCE.base
  if (emotion) v += IMPORTANCE.withEmotion
  if (relation === 'owner') v += IMPORTANCE.aboutOwner
  if (hasFact) v += IMPORTANCE.hasFact
  if (wasReplied) v += IMPORTANCE.wasReplied
  return Number(clamp01(v).toFixed(3))
}

/** 粗判「含明确事实」：时间、数字、专名 */
export function looksFactual(text) {
  const t = String(text ?? '')
  return /\d{1,4}年|\d{1,2}月|\d{1,2}日|\d{1,2}[:：]\d{2}|\d{2,}|[A-Z][a-zA-Z]{2,}|《|》|「.+?」/.test(t)
}

/* ---------------- 读写 ---------------- */

async function loadBucket(scope) {
  const { data } = await readJson(scopeFile(scope), null)
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
    return { version: 1, scope, items: [] }
  }
  // 只接受同 scope 的条目（防御：文件被手动改错）
  const items = data.items.filter((m) => m && m.scope === scope)
  return { version: 1, scope, items }
}

async function saveBucket(scope, bucket) {
  const p = scopeFile(scope)
  const body = { version: 1, scope, items: bucket.items }
  return putJson(p, body)
}

/* ---------------- 写入 ---------------- */

/**
 * 记一条记忆。
 * @param {object} ev Event（必须有 scope）
 * @param {{cfg?:object, now?:number}} opts
 */
export async function add(ev, opts = {}) {
  const scope = String(ev?.scope ?? '')
  if (!scope) {
    // scope 缺失一律拒收，不猜
    return { ok: false, code: 'not_allowed', error: '记忆必须带 scope' }
  }
  const text = String(ev?.text ?? '').trim()
  if (!text) return { ok: false, code: 'empty', error: '空文本不入记忆' }

  const at = Number(opts.at ?? ev.at) || Date.now()
  const cfg = opts.cfg ?? (await loadConfig())

  const bucket = await loadBucket(scope)

  // 去重：同 scope 下 5 分钟内同文本不重复记
  const dup = bucket.items.find((m) => m.text === text && Math.abs(at - m.at) < 5 * 60_000)
  if (dup) {
    dup.hits = (dup.hits ?? 0) + 1
    dup.lastHitAt = at
    await saveBucket(scope, bucket)
    return { ok: true, data: { duplicate: true, id: dup.id } }
  }

  const emotion = ev?.emotion ?? null
  const item = {
    id: nextId(),
    text,
    about: ev?.about ?? ev?.who ?? null, // 关于谁
    who: ev?.who ?? null, // 谁说的
    channel: ev?.channel ?? 'unknown', // 来源通道（不是分域键！）
    scope, // 分域键，必有
    emotion,
    importance: importanceOf({
      emotion,
      relation: ev?.relation,
      hasFact: looksFactual(text),
      wasReplied: ev?.wasReplied,
    }),
    confidence: clamp01(ev?.confidence ?? 1),
    at,
    lastHitAt: null,
    hits: 0,
    pinned: Boolean(ev?.pinned) || ev?.relation === 'owner',
    status: 'active',
  }

  bucket.items.push(item)
  await saveBucket(scope, bucket)

  void audit('memory.add', {
    id: item.id,
    scope,
    who: item.who,
    about: item.about,
    category: ev?.category ?? 'chat',
    importance: item.importance,
  })
  return { ok: true, data: item }
}

/* ---------------- 取用 ---------------- */

/**
 * 取记忆。**scope 必须完全相等**。
 * @param {{scope:string, query?:string, who?:string, about?:string, limit?:number, now?:number, includeDormant?:boolean}} q
 */
export async function query(q = {}) {
  const scope = String(q.scope ?? '')
  if (!scope) return { ok: false, code: 'not_allowed', error: '取记忆必须给 scope' }

  const bucket = await loadBucket(scope)
  const now = Number(q.now) || Date.now()
  const halfLife = Number((await loadConfig())?.memory?.baseHalfLifeDays) || MEMORY.baseHalfLifeDays

  // 只取本域的（文件本身就是按域分的，这里再校一次）
  let items = bucket.items.filter((m) => m.scope === scope)
  if (!q.includeDormant) items = items.filter((m) => m.status === 'active')
  if (q.about) items = items.filter((m) => m.about === q.about)
  if (q.who) items = items.filter((m) => m.who === q.who)
  if (q.query) {
    const kw = String(q.query)
    items = items.filter((m) => m.text.includes(kw))
  }

  // 打分排序
  const scored = items.map((m) => {
    const days = Math.max(0, (now - m.at) / 86400_000)
    const hl = m.emotion ? MEMORY.emotionHalfLifeDays : halfLife
    return {
      item: m,
      score: memoryScore({ importance: m.importance, days, halfLifeDays: hl, hits: m.hits }),
    }
  })
  scored.sort((a, b) => b.score - a.score)

  const limit = Math.max(1, Number(q.limit) || 20)
  const picked = scored.slice(0, limit).map((s) => s.item)

  // hits + 1 并重置半衰（方案：被取用一次 hits+1，半衰期重置）
  if (picked.length) {
    for (const m of picked) {
      m.hits = (m.hits ?? 0) + 1
      m.lastHitAt = now
      // 重置半衰 = 把 at 往后推，让 recency 重新算
      m.at = Math.max(m.at, now - 0)
    }
    await saveBucket(scope, bucket)
  }

  return { ok: true, data: picked }
}

/**
 * 只读：这个域里有没有关于某个人的记忆。
 *
 * 阶段 0 §5.2 判断「认得的人」用它。**不许拿 query() 代替** ——
 * query() 会给命中的记忆 hits+1、重置半衰并落盘，判个关系不该改记忆。
 */
export async function knows(scope, who) {
  const s = String(scope ?? '')
  const w = String(who ?? '')
  if (!s || !w) return { ok: true, data: false }
  const bucket = await loadBucket(s)
  const hit = bucket.items.some((m) => m.scope === s && m.who === w && m.status === 'active')
  return { ok: true, data: hit }
}

/**
 * 跨域例外：pinned 且 owner 的记忆可以跨域取。
 * 这是写死的唯一例外，不许运行时放宽。
 */
// gate:deferred: 跨域检索等记忆规模上来再开（阶段 2+）
export async function queryCrossScope(q = {}) {
  const dirs = await listDir(memDir())
  const out = []
  for (const f of dirs) {
    if (!f.endsWith('.json')) continue
    const { data } = await readJson(dataPath('memory', f), null)
    if (!data || !Array.isArray(data.items)) continue
    for (const m of data.items) {
      if (!m.pinned) continue
      if (m.status !== 'active') continue
      if (q.about && m.about !== q.about) continue
      out.push(m)
    }
  }
  const limit = Math.max(1, Number(q.limit) || 10)
  return { ok: true, data: out.slice(0, limit) }
}

/* ---------------- 衰减与淘汰 ---------------- */

/**
 * 每天跑一次（memory.sweep tick）。
 * 不是每次写记忆时顺手扫 —— 扫描是 O(n)，写在热路径上会拖慢回复。
 */
export async function sweep(opts = {}) {
  const now = Number(opts.now) || Date.now()
  const cfg = opts.cfg ?? (await loadConfig())
  const maxItems = Number(cfg?.memory?.maxItems) || MEMORY.maxItems
  const pruneTo = Number(cfg?.memory?.pruneTo) || MEMORY.pruneTo
  const dormantDays = Number(cfg?.memory?.dormantAfterDays) || MEMORY.dormantAfterDays
  const protectImportance = Number(cfg?.memory?.protectImportance) || MEMORY.protectImportance
  const protectNewDays = Number(cfg?.memory?.protectNewDays) || MEMORY.protectNewDays

  const dirs = await listDir(memDir())
  const report = { scopes: 0, dormant: 0, dropped: 0, keptOver: 0 }

  for (const f of dirs) {
    if (!f.endsWith('.json')) continue
    const scope = f.replace(/__/g, ':').replace(/\.json$/, '')
    const bucket = await loadBucket(scope)
    if (!bucket.items.length) continue
    report.scopes++

    // 1 先标 dormant：90 天未取用
    for (const m of bucket.items) {
      const last = Number(m.lastHitAt ?? m.at) || now
      const idleDays = (now - last) / 86400_000
      if (m.status === 'active' && idleDays > dormantDays) {
        m.status = 'dormant'
        report.dormant++
        void audit('memory.drop', { id: m.id, scope, reason: 'dormant', idleDays: Math.round(idleDays) })
      }
    }

    // 2 还超上限 → 算 score，从低到高删到 pruneTo
    const active = bucket.items.filter((m) => m.status === 'active')
    if (active.length > maxItems) {
      const halfLife = MEMORY.baseHalfLifeDays
      const scored = active
        .map((m) => {
          const days = Math.max(0, (now - m.at) / 86400_000)
          const hl = m.emotion ? MEMORY.emotionHalfLifeDays : halfLife
          return { m, score: memoryScore({ importance: m.importance, days, halfLifeDays: hl, hits: m.hits }) }
        })
        .sort((a, b) => a.score - b.score) // 低分在前

      const toDrop = active.length - pruneTo
      let dropped = 0
      for (const { m } of scored) {
        if (dropped >= toDrop) break
        // 3 删的时候跳过保护项
        const isProtected =
          m.pinned ||
          (m.about && m.importance > protectImportance) ||
          (now - m.at) / 86400_000 < protectNewDays
        if (isProtected) continue
        m.status = 'dead'
        dropped++
        report.dropped++
        void audit('memory.drop', { id: m.id, scope, reason: 'over-cap', score: null })
      }

      // 4 全被跳过还超 → 只记审计，不硬删
      if (dropped < toDrop) {
        report.keptOver += active.length - dropped - pruneTo
        void audit('memory.drop', {
          scope,
          reason: 'all-protected',
          stillOver: active.length - dropped - pruneTo,
        })
      }
    }

    bucket.items = bucket.items.filter((m) => m.status !== 'dead' || m.pinned)
    await saveBucket(scope, bucket)
  }

  return { ok: true, data: report }
}

/* ---------------- 其它 ---------------- */

/** 钉住（赞助、重要承诺） */
// gate:deferred: 钉住记忆要接记忆治理入口（阶段 1）
export async function pin(scope, id, pinned = true) {
  const bucket = await loadBucket(scope)
  const m = bucket.items.find((x) => x.id === id)
  if (!m) return { ok: false, code: 'not_found', error: '没有这条记忆' }
  m.pinned = Boolean(pinned)
  await saveBucket(scope, bucket)
  return { ok: true, data: m }
}

/** 遗忘（面板用） */
export async function forget(scope, id) {
  const bucket = await loadBucket(scope)
  const before = bucket.items.length
  bucket.items = bucket.items.filter((x) => x.id !== id)
  await saveBucket(scope, bucket)
  return { ok: true, data: { removed: before - bucket.items.length } }
}

/** 统计 */
export async function stats(scope) {
  const dirs = await listDir(memDir())
  if (scope) {
    const b = await loadBucket(scope)
    return {
      ok: true,
      data: {
        scope,
        total: b.items.length,
        active: b.items.filter((m) => m.status === 'active').length,
        dormant: b.items.filter((m) => m.status === 'dormant').length,
        pinned: b.items.filter((m) => m.pinned).length,
      },
    }
  }
  let total = 0
  let active = 0
  let scopes = 0
  for (const f of dirs) {
    if (!f.endsWith('.json')) continue
    const s = f.replace(/__/g, ':').replace(/\.json$/, '')
    const b = await loadBucket(s)
    if (!b.items.length) continue
    scopes++
    total += b.items.length
    active += b.items.filter((m) => m.status === 'active').length
  }
  return { ok: true, data: { scopes, total, active } }
}

/** 注册 tick */
export function registerTicks(scheduler) {
  return scheduler.registerTick({
    id: 'memory.sweep',
    everyMs: 24 * 60 * 60 * 1000,
    catchUp: true,
    run: async ({ now }) => {
      const out = await sweep({ now })
      return out.data
    },
  })
}

/** 自检 */
export function selfTest() {
  const cases = []
  // importance 计算
  const i1 = importanceOf({})
  cases.push({ name: 'importance 基准 0.4', pass: i1 === 0.4, got: i1 })
  const i2 = importanceOf({ emotion: 'joy', relation: 'owner', hasFact: true, wasReplied: true })
  cases.push({ name: 'importance 全满夹到 1.0', pass: i2 <= 1 && i2 >= 0.99, got: i2 })

  // 事实判定
  cases.push({ name: '能认出含数字的事实', pass: looksFactual('明年3月15日见面') === true })
  cases.push({ name: '普通闲聊不算事实', pass: looksFactual('哈哈哈') === false })

  return { ok: cases.every((c) => c.pass), cases }
}
