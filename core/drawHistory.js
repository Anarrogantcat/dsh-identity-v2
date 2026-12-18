/**
 * 画图历史：每次成功出图都把「用户原话 / 最终提示词 / 负面词 / seed / 落盘路径 / 会话」
 * 记到 D 盘数据目录。它是重画、纠错和 #画历史 / draw_history 的持久底账。
 *
 * 和 drawRecent 的分工：
 *   drawRecent   = 只记「这个会话上一张要画什么」，内存 + 6 小时，用于秒回「重画一张」
 *   drawHistory  = 完整留底，跨重启、按会话隔离、可查第 N 张的提示词
 */
import { dataPath, readJson } from './infra/store.js'
import { updateJson } from './infra/writequeue.js'
import { rememberDraw } from './drawRecent.js'

const HISTORY_FILE = 'draw-history.json'
const MAX_ITEMS = 160
const RECENT_TTL_MS = 6 * 60 * 60 * 1000

export function drawHistoryPath() {
  return dataPath(HISTORY_FILE)
}

function text(v, max) {
  return String(v ?? '').trim().slice(0, max)
}

function cleanItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const item = {
    id: text(raw.id, 80),
    at: Number(raw.at) || 0,
    scope: text(raw.scope, 160) || 'global',
    scene: text(raw.scene, 20),
    request: text(raw.request, 2000),
    prompt: text(raw.prompt, 2400),
    negative: text(raw.negative, 1200),
    seed: raw.seed == null ? null : Number(raw.seed),
    path: text(raw.path, 600),
    branch: text(raw.branch, 40),
    source: text(raw.source, 40),
    target: text(raw.target, 40) || 'none',
    variantIndex: Number(raw.variantIndex) || 0,
    variantTotal: Number(raw.variantTotal) || 1,
  }
  if (!item.at || (!item.prompt && !item.path && !item.request)) return null
  if (!item.id) item.id = `d_${item.at.toString(36)}_${Math.random().toString(36).slice(2, 7)}`
  return item
}

export async function loadDrawHistory() {
  const { data } = await readJson(drawHistoryPath(), null)
  const items = Array.isArray(data?.items) ? data.items.map(cleanItem).filter(Boolean) : []
  return { version: 1, items }
}

/** 写一条画图历史；并发写入走同一文件队列，不覆盖别的成功图。 */
export async function recordDraw(input = {}) {
  const item = cleanItem({ ...input, at: Number(input.at) || Date.now() })
  if (!item) return { ok: false, code: 'empty' }
  const saved = await updateJson(drawHistoryPath(), (current) => {
    const prev = Array.isArray(current?.items) ? current.items.map(cleanItem).filter(Boolean) : []
    // 同一路径重试（例如 draw 重试同一张）只留最新一条，避免占满上限。
    const next = [...prev.filter((x) => !item.path || x.path !== item.path), item].slice(-MAX_ITEMS)
    return { version: 1, items: next }
  }, { version: 1, items: [] })
  if (!saved?.ok) return { ok: false, code: 'write_failed', error: saved?.error }
  return { ok: true, item }
}

/**
 * 查历史。默认按会话隔离（不给 scope 时只给后台/自检看全量）。
 * index 是「最新在前」的 1-based 序号；0 = 列最近 limit 条。
 */
export async function history({ scope = '', limit = 8, index = 0 } = {}) {
  const all = (await loadDrawHistory()).items
  const wantedScope = String(scope ?? '').trim()
  const scoped = wantedScope ? all.filter((x) => x.scope === wantedScope) : all
  const newest = scoped.slice().reverse()
  const n = Math.max(1, Math.min(20, Number(limit) || 8))
  const idx = Math.max(0, Number(index) || 0)
  if (idx > 0) {
    const item = newest[idx - 1] ?? null
    return { ok: Boolean(item), ...(item ? { item } : { code: 'not_found' }), count: newest.length, total: all.length }
  }
  return { ok: true, items: newest.slice(0, n), count: newest.length, total: all.length }
}

/**
 * 进程重启后从持久历史恢复各会话「上一张画的原始请求」，让重画 / 纠错跨重启仍可用。
 * 只恢复 6 小时内的请求（和 drawRecent 的 TTL 一致）；失败不影响启动。
 */
export async function hydrateRecentDraws({ now = Date.now() } = {}) {
  const { items } = await loadDrawHistory()
  const latest = new Map()
  for (const it of items) {
    if (!it.scope || !it.request || !it.at) continue
    if (now - it.at > RECENT_TTL_MS) continue
    latest.set(it.scope, it)
  }
  for (const it of latest.values()) {
    rememberDraw(it.scope, { text: it.request, target: it.target, branch: it.branch, at: it.at })
  }
  return { ok: true, count: latest.size }
}

export function formatHistory({ items = [], item = null } = {}) {
  const stamp = (at) => (at ? new Date(at).toLocaleString() : '')
  if (item) {
    const lines = [
      `${stamp(item.at)} 的那张`,
      `你当时说：${item.request || '（没留原话）'}`,
      `她的提示词：${item.prompt || '（这条没留提示词）'}`,
    ]
    if (item.negative) lines.push(`负面词：${item.negative}`)
    if (item.seed != null) lines.push(`seed：${item.seed}`)
    if (item.branch) lines.push(`分支：${item.branch}`)
    if (item.path) lines.push(`文件：${item.path}`)
    return lines.join('\n')
  }
  const lines = ['最近画过：']
  for (const [i, it] of items.entries()) {
    lines.push(`${i + 1}. ${String(it.request || it.prompt || '').slice(0, 48)}  ${stamp(it.at)}`)
  }
  lines.push('想看某张的提示词：发「#画历史 N」或调用 draw_history（index=N）。')
  return lines.join('\n')
}
