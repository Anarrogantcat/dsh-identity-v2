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
import { updateJson } from './infra/writequeue.js'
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

/* ---------------- 人物层（C 方案：同一个人一份记忆，跨场景读） ---------------- */

/**
 * 人物层的作用：群聊 / 私聊 / 开发会话的**场景记忆各留一份**（scope 不变、隔离不变），
 * 另外把同一句话再写一份到 `person:<uid>`。
 *
 * 为什么另起一层而不是直接共用 scope：
 *   1 场景记忆还是要分（群里说的不适合原样搬到私聊里播报）；
 *   2 「她记得这个人」要跟场景无关——同一个人换个群、换个窗口，还是同一份记忆。
 */
export const PERSON_PREFIX = 'person:'

/** 谁说的话 → 人物层 scope；没有 who 就没有人物层 */
export function personScopeOf(who) {
  const w = String(who ?? '').trim()
  return w ? `${PERSON_PREFIX}${w}` : ''
}

/** 人物层开关（默认开；设 memory.personLayer=false 可退回纯 scope 记忆） */
export function personLayerOn(cfg) {
  return cfg?.memory?.personLayer !== false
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

/* ---------------- 注入候选（阶段 3 / S3-a，方案 §7.5.5 + §7.5.6） ---------------- */

/**
 * 注入配额（写死，方案 §7.5.6）：
 *   ≤5 条、每条 ≤60 字、总 ≤300 字；必须带时间提示 + 不确定词；人物卡保底 2 条、先于断崖。
 *   2026-12-09：主人拍板把配额从 3×40/120 提到 5×60/300 —— 3 条只够「记得刚才」，
 *   不够「记得这个人」；总量仍受预算约束（角色人设 + 历史窗口 24 条一起算）。
 */
export const INJECT = Object.freeze({
  maxItems: 5,
  maxCharsPerItem: 60,
  maxTotalChars: 300,
  minImportance: 0.3,
  minConfidence: 0.5,
  minRelevance: 0.3,
  cliffGapRatio: 0.5,
  cliffFloor: 0.2,
  personMax: 2,
  oldStoryMinDays: 2,
  oldStoryMaxDays: 7,
  oldStoryMinImportance: 0.5,
})

/** 查询相关度（0~1）：query 里的汉字有多少比例出现在记忆里。query 空 = 1（不据此过滤）。
 *  分母封顶 3：短问句（「小明是谁」）命中两个字就该算相关，否则中文按字算永远过不了 0.3。 */
export function relevanceOf(text, query) {
  const q = String(query ?? '')
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
    .toLowerCase()
  if (!q) return 1
  const uniq = [...new Set(q)]
  const t = String(text ?? '').toLowerCase()
  let hit = 0
  for (const ch of uniq) if (t.includes(ch)) hit++
  return hit ? hit / Math.min(uniq.length, 3) : 0
}

/** 时间提示（注入必须带，方案 §7.5.5 规则二） */
export function timeHint(at, now, name = '你') {
  const days = Math.max(0, Math.floor((Number(now) - Number(at)) / 86400_000))
  if (days <= 0) return '今天说'
  if (days <= 7) return `${days} 天前说`
  return `大概 ${Math.max(2, Math.round(days / 7))} 周前说`
}

/** 拼一条注入行：带「好像/大概」+ 时间；单条截 40 字。 */
export function injectLine(m, { now, name = '你' } = {}) {
  const text = String(m?.text ?? '').trim().slice(0, INJECT.maxCharsPerItem)
  const t = timeHint(m?.at, now)
  return `（我记得${name}好像说过「${text}」，${t.replace('说', '')}）`
}


/* ---------------- 读写 ---------------- */

const DUP_WINDOW_MS = 5 * 60_000

function normalizeBucket(data, scope) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
    return { version: 1, scope, items: [] }
  }
  // 只接受同 scope 的条目（防御：文件被手动改错）
  const items = data.items.filter((m) => m && m.scope === scope)
  return { version: 1, scope, items }
}

async function loadBucket(scope) {
  const { data } = await readJson(scopeFile(scope), null)
  return normalizeBucket(data, scope)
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

  // 整个去重 + 追加都在该 scope 文件的串行临界区里做；
  // 以前先读桶再 putJson，20 个并发 add 会只剩最后一条（审查实测）。
  let duplicate = false
  const wr = await updateJson(scopeFile(scope), (raw) => {
    const bucket = normalizeBucket(raw, scope)
    const dup = bucket.items.find((m) => m.text === text && Math.abs(at - m.at) < DUP_WINDOW_MS)
    if (dup) {
      dup.hits = (dup.hits ?? 0) + 1
      dup.lastHitAt = at
      duplicate = true
      item.id = dup.id
    } else {
      bucket.items.push(item)
    }
    return { version: 1, scope, items: bucket.items }
  }, null)
  if (!wr?.ok) return { ok: false, code: 'write_failed', error: wr?.error ?? '记忆没写进盘' }
  if (duplicate) return { ok: true, data: { duplicate: true, id: item.id } }

  // 人物层：同一条再写一份到 person:<who>（跨场景读）。
  // 失败不影响主流程——场景记忆已经落盘了，人物层只是「换个场景还记得你」。
  const pscope = personScopeOf(ev?.who)
  if (personLayerOn(cfg) && pscope && pscope !== scope) {
    try {
      await updateJson(scopeFile(pscope), (raw) => {
        const pb = normalizeBucket(raw, pscope)
        const dupP = pb.items.find((m) => m?.text === text && Math.abs(Number(m.at) - at) < DUP_WINDOW_MS)
        if (!dupP) pb.items.push({ ...item, id: nextId(), scope: pscope })
        return { version: 1, scope: pscope, items: pb.items }
      }, null)
    } catch {
      // 人物层是可选的，写失败不报错
    }
  }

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
  // 阶段 3：注入/面板要看记忆但不许改记忆（每轮聊天都注入会把这几条「永生」），传 bump:false。
  if (q.bump !== false && picked.length) {
    const hitIds = new Set(picked.map((m) => m.id))
    const wr = await updateJson(scopeFile(scope), (raw) => {
      const fresh = normalizeBucket(raw, scope)
      for (const m of fresh.items) {
        if (!hitIds.has(m.id)) continue
        m.hits = (m.hits ?? 0) + 1
        m.lastHitAt = now
        // 重置半衰 = 把 at 往后推，让 recency 重新算
        m.at = Math.max(m.at, now)
      }
      return { version: 1, scope, items: fresh.items }
    }, null)
    if (wr?.ok) {
      // 返回的是取用后的状态（旧实现原地改 picked）；hits 计数要与落盘一致。
      for (const m of picked) {
        m.hits = (m.hits ?? 0) + 1
        m.lastHitAt = now
        m.at = Math.max(m.at, now)
      }
    }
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

/* ---------------- 注入候选（阶段 3 / S3-a，方案 §7.5.5） ---------------- */

/**
 * 取「这次回复要带进去的记忆」：≤5 条、人物卡保底、断崖截断、老事补位。
 *
 * 规则（写死，方案 §7.5.5）：
 *   五类不注入：importance<0.3 / confidence<0.5 / 非 active / 相关度<0.3 / superseded
 *   人物卡（about=who）保底前 2 条，**不参与断崖**；其余走「地板 + 相邻最大落差」断崖
 *   不满 3 条时补 1 条 2~7 天前、importance≥0.5 的老事（给「上次说的事她主动提」留机会）
 *
 * 只读：不 bump hits、不重置半衰（注入 ≠ 主动召回；每轮都 bump 会让这几条永生）。
 * @param {{scope:string, query?:string, who?:string, name?:string, now?:number, cfg?:object, limit?:number}} q
 */
export async function pickInject(q = {}) {
  const scope = String(q?.scope ?? '')
  if (!scope) return { ok: false, code: 'not_allowed', error: '注入必须给 scope' }

  const now = Number(q?.now) || Date.now()
  const name = String(q?.name ?? '你')
  const cap = Math.min(Math.max(1, Number(q.limit) || INJECT.maxItems), INJECT.maxItems)
  const who = q?.who ? String(q.who) : ''
  const query = String(q?.query ?? '').trim()

  const bucket = await loadBucket(scope)
  const halfLife = Number((await loadConfig())?.memory?.baseHalfLifeDays) || MEMORY.baseHalfLifeDays

  // 人物层：把 person:<who> 也读进来——同一个人换群、换私聊、进开发会话时还是同一份记忆。
  // 场景记忆仍然按 scope 隔离，这里只是「再读一层」，不改写任何人的记忆。
  const allowedScopes = new Set([scope])
  if (personLayerOn(q?.cfg) && q?.person) {
    const pscope = personScopeOf(q.person)
    if (pscope && pscope !== scope) {
      try {
        const pb = await loadBucket(pscope)
        for (const m of pb.items) if (m && m.scope === pscope) bucket.items.push(m)
        allowedScopes.add(pscope)
      } catch {
        // 读不到人物层就当没有
      }
    }
  }

  const dropped = { filter: 0, relevance: 0, cliff: 0, cap: 0 }
  const scored = []
  const seenKeys = new Set()
  for (const m of bucket.items) {
    if (!m || !allowedScopes.has(m.scope)) continue
    // 人物层是场景层的副本（id 不同、内容相同）；合并后必须按内容去重，
    // 否则同一条记忆会在同一轮注入两次（「一次只注入一次，不累积」）。
    const key = `${m.who ?? ''}\u0000${m.text ?? ''}\u0000${Number(m.at) || 0}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    if (m.status !== 'active') {
      dropped.filter++
      continue
    }
    if (!(Number(m.importance) >= INJECT.minImportance)) {
      dropped.filter++
      continue
    }
    if (!(Number(m.confidence ?? 1) >= INJECT.minConfidence)) {
      dropped.filter++
      continue
    }
    // 只滤掉「关于别人」的记忆；不带 about 的通用记忆对谁都可能有用（那是场景层）
    if (who && m.about && m.about !== who) {
      dropped.filter++
      continue
    }
    const rel = relevanceOf(m.text, query)
    if (rel < INJECT.minRelevance) {
      dropped.relevance++
      continue
    }
    const days = Math.max(0, (now - m.at) / 86400_000)
    const hl = m.emotion ? MEMORY.emotionHalfLifeDays : halfLife
    scored.push({ m, rel, days, score: memoryScore({ importance: m.importance, days, halfLifeDays: hl, hits: m.hits }) })
  }
  scored.sort((a, b) => b.score - a.score || b.rel - a.rel)

  // 1) 人物卡保底（方案 §4.2 冲突 D2 裁决：先保底人物，再断崖）
  const persons = who ? scored.filter((s) => s.m.about === who).slice(0, INJECT.personMax) : []
  const personIds = new Set(persons.map((s) => s.m.id))

  // 2) 其余记忆：先过地板，再按相邻最大落差断崖（断崖之后都是陪跑，带进去只稀释注意力）
  const restAll = scored.filter((s) => !personIds.has(s.m.id))
  const rest = restAll.filter((s) => s.score >= INJECT.cliffFloor)
  dropped.cliff += restAll.length - rest.length
  let cutAt = rest.length
  for (let i = 1; i < rest.length; i++) {
    const prev = rest[i - 1].score
    const gap = prev > 0 ? (prev - rest[i].score) / prev : 0
    if (gap >= INJECT.cliffGapRatio) {
      cutAt = i
      break
    }
  }
  dropped.cliff += rest.length - cutAt
  const afterCliff = rest.slice(0, cutAt)

  const picked = [...persons, ...afterCliff].slice(0, cap)
  const pickedIds = new Set(picked.map((p) => p.m.id))

  // 3) 老事补位：候选不满 cap 时补 1 条 2~7 天前的中高重要性记忆。
  //    从**原始桶**里找，不走相关度过滤 —— 这一步是故意「提一句与今天话题无关、
  //    但值得记着的老事」（方案 §7.5.3 的叙事连续）。走 scored 的话这类老事
  //    分数（≥.52）永远不会被断崖切掉、也就永远轮不到补位，分支成了死代码（踩过）。
  if (picked.length < cap) {
    const old = bucket.items
      .filter((m) => {
        if (!m || m.status !== 'active' || pickedIds.has(m.id)) return false
        if (!(Number(m.importance) >= INJECT.oldStoryMinImportance)) return false
        if (!(Number(m.confidence ?? 1) >= INJECT.minConfidence)) return false
        if (who && m.about && m.about !== who) return false
        const days = Math.max(0, (now - m.at) / 86400_000)
        return days >= INJECT.oldStoryMinDays && days <= INJECT.oldStoryMaxDays
      })
      .map((m) => ({ m, days: Math.max(0, (now - m.at) / 86400_000), score: memoryScore({ importance: m.importance, days: Math.max(0, (now - m.at) / 86400_000), halfLifeDays: halfLife }), kind: 'old' }))
      .sort((a, b) => b.score - a.score)[0]
    if (old) {
      picked.push(old)
      pickedIds.add(old.m.id)
    }
  }

  // 4) 拼行 + 硬配额（3 条 / 单条 40 字正文 / 总 120 字），超了记 dropped 不静默
  const items = []
  let chars = 0
  for (const s of picked) {
    if (items.length >= cap) {
      dropped.cap++
      continue
    }
    const kind = s.m.about === who ? 'person' : s.kind === 'old' ? 'old' : 'memory'
    const line = injectLine(s.m, { now, name })
    if (chars + line.length > INJECT.maxTotalChars) {
      dropped.cap++
      continue
    }
    chars += line.length
    items.push({ id: s.m.id, kind, line, score: s.score, days: Math.round(s.days), at: s.m.at, text: s.m.text })
  }

  const lines = items.map((x) => x.line)
  void audit('memory.inject', {
    scope,
    count: items.length,
    chars,
    dropped,
    cliff: cutAt < rest.length,
    eventClass: 'decision',
  })

  return {
    ok: true,
    data: {
      scope,
      items,
      lines,
      text: lines.join('\n'),
      count: items.length,
      chars,
      dropped,
      cliff: cutAt < rest.length,
      cap: { maxItems: cap, maxCharsPerItem: INJECT.maxCharsPerItem, maxTotalChars: INJECT.maxTotalChars },
    },
  }
}

/**
 * 跨域例外：pinned 且 owner 的记忆可以跨域取。
 * 这是写死的唯一例外，不许运行时放宽。
 */
// gate:deferred: 跨域检索等记忆规模上来再开（阶段 2+；目前没有生产入口）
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
    let local = null
    const wr = await updateJson(scopeFile(scope), (raw) => {
      const bucket = normalizeBucket(raw, scope)
      if (!bucket.items.length) return undefined
      const c = { scopes: 1, dormant: 0, dropped: 0, keptOver: 0, audits: [] }

      // 1 先标 dormant：90 天未取用
      for (const m of bucket.items) {
        const last = Number(m.lastHitAt ?? m.at) || now
        const idleDays = (now - last) / 86400_000
        if (m.status === 'active' && idleDays > dormantDays) {
          m.status = 'dormant'
          c.dormant++
          c.audits.push({ id: m.id, scope, reason: 'dormant', idleDays: Math.round(idleDays) })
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
          c.dropped++
          c.audits.push({ id: m.id, scope, reason: 'over-cap', score: null })
        }

        // 4 全被跳过还超 → 只记审计，不硬删
        if (dropped < toDrop) {
          c.keptOver += active.length - dropped - pruneTo
          c.audits.push({ scope, reason: 'all-protected', stillOver: active.length - dropped - pruneTo })
        }
      }

      bucket.items = bucket.items.filter((m) => m.status !== 'dead' || m.pinned)
      local = c
      return { version: 1, scope, items: bucket.items }
    }, null)
    if (wr?.ok && local) {
      report.scopes += local.scopes
      report.dormant += local.dormant
      report.dropped += local.dropped
      report.keptOver += local.keptOver
      for (const evt of local.audits) void audit('memory.drop', evt)
    }
  }

  return { ok: true, data: report }
}

/* ---------------- 其它 ---------------- */

/** 钉住（赞助、重要承诺） */
// gate:deferred: 钉住记忆要接记忆治理入口（阶段 1）
export async function pin(scope, id, pinned = true) {
  let found = null
  const r = await updateJson(scopeFile(scope), (raw) => {
    const bucket = normalizeBucket(raw, scope)
    found = bucket.items.find((x) => x.id === id) ?? null
    if (!found) return undefined
    found.pinned = Boolean(pinned)
    return { version: 1, scope, items: bucket.items }
  }, null)
  if (!r?.ok) return { ok: false, code: 'write_failed', error: r?.error ?? '记忆没写进盘' }
  if (!found) return { ok: false, code: 'not_found', error: '没有这条记忆' }
  return { ok: true, data: found }
}

/** 遗忘（面板用） */
export async function forget(scope, id) {
  let removed = 0
  const r = await updateJson(scopeFile(scope), (raw) => {
    const bucket = normalizeBucket(raw, scope)
    const before = bucket.items.length
    bucket.items = bucket.items.filter((x) => x.id !== id)
    removed = before - bucket.items.length
    return { version: 1, scope, items: bucket.items }
  }, null)
  if (!r?.ok) return { ok: false, code: 'write_failed', error: r?.error ?? '记忆没写进盘' }
  return { ok: true, data: { removed } }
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

  // 注入候选（阶段 3 / S3-a）
  const t0 = 1_700_000_000_000
  cases.push({ name: '相关度：问猫命中养猫记忆', pass: relevanceOf('我养了只猫', '我家猫最近') >= 0.3 })
  cases.push({ name: '相关度：无关话题被滤掉', pass: relevanceOf('我养了只猫', '怎么修电脑') < 0.3 })
  cases.push({ name: '时间提示带天数', pass: timeHint(t0 - 2 * 86400_000, t0) === '2 天前说' })
  cases.push({ name: '时间提示：当天说今天', pass: timeHint(t0, t0) === '今天说' })
  const line = injectLine({ text: '我养了只猫', at: t0 - 3 * 86400_000 }, { now: t0 })
  cases.push({ name: '注入行带「好像」与时间', pass: /好像/.test(line) && /3 天前/.test(line) })
  cases.push({
    name: '注入行正文按 maxCharsPerItem 截断（60 字）',
    pass: (injectLine({ text: '猫'.repeat(80), at: t0 }, { now: t0 }).match(/猫/g) || []).length === INJECT.maxCharsPerItem,
  })

  // 人物层（C 方案）
  cases.push({ name: '人物层 scope 前缀', pass: personScopeOf('u7') === 'person:u7' })
  cases.push({ name: '没有 who 就没有人物层', pass: personScopeOf('') === '' })
  cases.push({ name: '人物层默认开', pass: personLayerOn({}) === true })
  cases.push({ name: 'personLayer=false 可回退', pass: personLayerOn({ memory: { personLayer: false } }) === false })

  return { ok: cases.every((c) => c.pass), cases }
}
