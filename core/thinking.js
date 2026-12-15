/**
 * core/thinking.js — 思考链留痕（阶段 3.5，v12 §7.6）
 *
 * 为什么要有它：transport 早就收到了模型的 reasoning，但 llm/index.js 一路扔到
 * reply 层就没了。「她想了什么」一个字不存，事后既查不了、也学不到。
 *
 * 两层存储（v12 §7.6.3）：
 *   · data/thinking/<YYYYMMDD>.jsonl —— 全文，留 7 天后由 tick 清理
 *   · data/thinking/index.json       —— 摘要（gist ≤40 字），永久
 *
 * 只有「真的想过」的才进 index（needsGist）：短思考、客套话开头的不建摘要，
 * 否则 index 会被「嗯」「好的」灌满，跟审计日志被 debug 淹没是一个坑。
 *
 * 依赖注入：调度器（registerTicks）由 index.js 注入，和 audit.purge / traits.review 一样。
 */

import { appendJsonl, readJsonl, readJson, listDir, removeFile } from './infra/store.js'
import { updateJson } from './infra/writequeue.js'
import { dataPath } from './infra/store.js'
import { audit } from './infra/audit.js'
import { topicOf } from './topic.js'

const DAY = 86_400_000

/** v12 §7.6.4 的数值，一个都不许改（改就是改判据） */
export const LIMITS = {
  keepDays: 7,
  gistMax: 40,
  reasoningGistMin: 200,
}

/* ---------------- 路径 ---------------- */

function thinkingDir() {
  return dataPath('thinking')
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

/** 本地日期文件名：YYYYMMDD.jsonl（按天分文件，清理时按文件名判新旧） */
function dayFile(at) {
  const d = new Date(Number(at) || Date.now())
  const name = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}.jsonl`
  return dataPath('thinking', name)
}

function indexPath() {
  return dataPath('thinking', 'index.json')
}

/* ---------------- 判据（v12 §7.6.4 原文） ---------------- */

/**
 * 这段思考「值得记摘要」吗？
 * @param {string} reasoning
 * @param {string} text 她说出口的话（客套收尾的不记）
 */
export function needsGist(reasoning, text) {
  const r = String(reasoning ?? '').trim()
  if (r.length < LIMITS.reasoningGistMin) return false
  if (/^(好的|收到|在的)/.test(String(text ?? '').trim())) return false
  return true
}

/** 摘要：取第一句，压成一行，最多 40 字 */
export function gistOf(reasoning) {
  const one = String(reasoning ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!one) return ''
  const m = one.match(/^[^。！？!?]*[。！？!?]?/)
  const g = (m?.[0] ?? one).trim()
  return g.length > LIMITS.gistMax ? `${g.slice(0, LIMITS.gistMax)}` : g
}

/* ---------------- 写 ---------------- */

/**
 * 落一条思考。
 * @param {{scope?:string, source?:string, text?:string, reasoning?:string, effort?:any, tokens?:number, ms?:number, at?:number}} rec
 * @returns {Promise<{ok:boolean, data?:{id:string, hasGist:boolean}, code?:string, error?:string}>}
 */
export async function save(rec = {}) {
  const scope = String(rec.scope ?? '').trim()
  if (!scope) return { ok: false, code: 'invalid', error: '思考必须带 scope' }
  const at = Number(rec.at) > 0 ? Number(rec.at) : Date.now()
  const text = String(rec.text ?? '').trim().slice(0, 500)
  const reasoning = String(rec.reasoning ?? '').trim()
  // 没有 reasoning 就没有思考链可留：别拿空壳污染存储
  if (!reasoning) return { ok: false, code: 'empty', error: '没有 reasoning' }

  const id = `th-${at}-${Math.random().toString(36).slice(2, 8)}`
  const item = {
    id,
    at,
    scope,
    source: String(rec.source ?? 'chat').slice(0, 20),
    text,
    reasoning,
    effort: rec.effort ?? null,
    // v12 说 token 数也记。宿主目前没透传 usage，先存 0 并在文档里写明，
    // 绝不用字符数冒充 token（那会让「成本」这一列假到没法用）。
    tokens: Number(rec.tokens) > 0 ? Number(rec.tokens) : 0,
    ms: Number(rec.ms) > 0 ? Number(rec.ms) : 0,
  }

  await appendJsonl(dayFile(at), item)

  const hasGist = needsGist(reasoning, text)
  if (hasGist) {
    // 摘要索引是并发读改写：不放进队列会丢并发回复的摘要（审查实测 10 只剩 1）。
    const wr = await updateJson(indexPath(), (raw) => {
      const items = Array.isArray(raw?.items) ? raw.items : []
      items.push({
        id,
        at,
        scope,
        topic: topicOf(text)?.topic ?? null,
        gist: gistOf(reasoning),
      })
      // index 是永久摘要（v12 §7.6.3b）。40 字 × 每天几十条 ≈ 每年 1MB 级，
      // 不设上限；真超预期时加归档文件，而不是悄悄删条目。
      return { version: 1, items }
    }, null)
    if (!wr?.ok) return { ok: false, code: 'write_failed', error: wr?.error ?? '思考摘要没写进盘' }
  }

  void audit('thinking.saved', {
    scope,
    len: reasoning.length,
    hasGist,
    ms: item.ms,
    eventClass: 'noise',
  })
  return { ok: true, data: { id, hasGist } }
}

/* ---------------- 读 ---------------- */

/** 读某一天的全文（stage42 与排查用） */
// gate:test-only
export async function readDay(at) {
  const { lines } = await readJsonl(dayFile(at))
  return { ok: true, data: { items: lines.filter(Boolean) } }
}

/** 最近的摘要条目（UI 阶段 9 用；默认 20 条） */
export async function recent({ scope = '', limit = 20, now = Date.now() } = {}) {
  const { data } = await readJson(indexPath(), null)
  let items = Array.isArray(data?.items) ? data.items : []
  if (scope) items = items.filter((x) => x.scope === scope)
  items = items.filter((x) => Number(x.at) <= now)
  items = items.sort((a, b) => Number(b.at) - Number(a.at)).slice(0, Math.max(1, Number(limit) || 20))
  return { ok: true, data: { items } }
}

/** 面板「最近三次」：读最近两天的全文（不是 index），把真实思考链给出来 */
export async function panelRecent({ limit = 3, now = Date.now(), days = 2 } = {}) {
  const out = []
  for (let i = 0; i < Math.max(1, Number(days) || 2); i++) {
    const { lines } = await readJsonl(dayFile(Number(now) - i * 86400000))
    if (Array.isArray(lines)) out.push(...lines)
  }
  const items = out
    .filter((x) => x && String(x.reasoning ?? '').trim())
    .filter((x) => Number(x.at) <= Number(now))
    .sort((a, b) => Number(b.at) - Number(a.at))
    .slice(0, Math.max(1, Number(limit) || 3))
    .map((x) => ({
      at: x.at,
      gist: gistOf(x.reasoning),
      text: String(x.text ?? '').slice(0, 80),
    }))
  return { ok: true, data: { items } }
}

/** 按时间列出（UI 阶段 9 用；可按 scope / since 过滤） */
// gate:deferred: 阶段 9 UI「她怎么想」时间轴接它；本阶段只留 API 与数据（阶段 3.5 §6）
export async function timeline({ since = 0, scope = '', limit = 50, now = Date.now() } = {}) {
  const { data } = await readJson(indexPath(), null)
  let items = Array.isArray(data?.items) ? data.items : []
  items = items.filter((x) => Number(x.at) >= Number(since) && Number(x.at) <= now)
  if (scope) items = items.filter((x) => x.scope === scope)
  items = items.sort((a, b) => Number(a.at) - Number(b.at)).slice(0, Math.max(1, Number(limit) || 50))
  return { ok: true, data: { items } }
}

/* ---------------- 清理 ---------------- */

/**
 * 删掉 7 天前的全文文件（index 不动）。
 * 判新旧按文件名里的日期，不按 mtime —— mtime 会被备份/拷贝改掉。
 */
export async function purge(now = Date.now(), keepDays = LIMITS.keepDays) {
  const cutoff = Number(now) - Math.max(1, Number(keepDays) || LIMITS.keepDays) * DAY
  let files = []
  try {
    files = await listDir(thinkingDir())
  } catch {
    return { ok: true, data: { removed: 0 } }
  }
  let removed = 0
  for (const f of files) {
    const name = String(f.name ?? f).trim()
    const m = name.match(/^(\d{8})\.jsonl$/)
    if (!m) continue
    const y = Number(m[1].slice(0, 4))
    const mo = Number(m[1].slice(4, 6))
    const d = Number(m[1].slice(6, 8))
    // 用本地零点的毫秒数比较：8 天前的文件删掉，今天的留着
    const stamp = new Date(y, mo - 1, d).getTime()
    if (Number.isFinite(stamp) && stamp < cutoff) {
      try {
        await removeFile(thinkingDir() + '/' + name)
        removed++
      } catch {
        /* 单个文件删不掉不挡整体 */
      }
    }
  }
  if (removed > 0) void audit('thinking.purged', { removed, eventClass: 'noise' })
  return { ok: true, data: { removed } }
}

/** 调度器接线：每天清一次（和 audit.purge 同一套注入方式） */
export function registerTicks(scheduler) {
  if (!scheduler || typeof scheduler.registerTick !== 'function') {
    return { ok: false, code: 'not_allowed', error: 'registerTicks 需要一个有 registerTick 的 scheduler' }
  }
  return scheduler.registerTick({
    id: 'thinking.purge',
    everyMs: DAY,
    catchUp: false,
    run: async () => {
      const r = await purge()
      return r.ok
    },
  })
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []
  cases.push({ name: '短思考不建摘要（<200 字）', pass: needsGist('想一想', '在吗') === false })
  cases.push({ name: '客套开头的回复不建摘要', pass: needsGist('x'.repeat(250), '好的，马上来') === false })
  cases.push({ name: '真思考（≥200 字）建摘要', pass: needsGist('x'.repeat(250), '今天吃什么') === true })
  cases.push({ name: '200 字边界也算真思考', pass: needsGist('x'.repeat(200), '问个事') === true })
  const g = gistOf('第一句话在这里。第二句话在这里。' + 'x'.repeat(100))
  cases.push({ name: 'gist 只取第一句', pass: g === '第一句话在这里。', got: g })
  const g2 = gistOf('a'.repeat(100))
  cases.push({ name: 'gist 最多 40 字', pass: g2.length <= LIMITS.gistMax, got: g2.length })
  cases.push({ name: '空思考没有 gist', pass: gistOf('') === '' })
  return { ok: cases.every((c) => c.pass), cases }
}
