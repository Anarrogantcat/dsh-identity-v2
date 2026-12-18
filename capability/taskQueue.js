/**
 * P5 插件层批量任务表：参数矩阵、批量任务、断点续跑、失败重试、自动归档、暂停守卫。
 * 状态原子写入 draw-tasks.json（可用 cfg.draw.taskStateFile 覆盖给测试/探针用）；
 * 每个任务仍调用现有 draw 主链，所以队列/落盘/历史/模型规则都走统一出口。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { draw, resolveOutDir } from './draw.js'
import { parseSeedMatrixArgs } from './drawMatrix.js'
import { readJson } from '../core/infra/store.js'
import { updateJson } from '../core/infra/writequeue.js'

const MAX_BATCH = 10
const MAX_MATRIX = 12

export function parseMatrixArgs(args = '') {
  const raw = String(args ?? '').trim()
  const m = /^([^|｜]+?)\s*[|｜]\s*([\d,，、\s]+?)\s+([\s\S]+)$/.exec(raw)
  if (!m) return { ok: false, error: '用法：#参数矩阵 <种子列表> | <步数列表> <描述>（如 #参数矩阵 101,202 | 4,6 768x1024 窗边少女）' }
  const sp = parseSeedMatrixArgs(`${m[1].trim()} 占位`)
  if (!sp.ok) return { ok: false, error: sp.error.replace(/描述|缺少描述/g, '种子列表') }
  const stepParts = String(m[2]).split(/[,，、\s]+/).filter(Boolean).map((x) => Number(x))
  if (!stepParts.length || stepParts.length > 3 || stepParts.some((n) => !Number.isInteger(n) || n < 1 || n > 40)) return { ok: false, error: '步数列表需要 1–3 个 1–40 的整数，例如 4,6' }
  const steps = [...new Set(stepParts)]
  const prompt = m[3].trim()
  if (!prompt) return { ok: false, error: '缺少描述' }
  if (sp.seeds.length * steps.length > MAX_MATRIX) return { ok: false, error: `参数矩阵最多 ${MAX_MATRIX} 张（当前 ${sp.seeds.length * steps.length}）` }
  return { ok: true, seeds: sp.seeds, steps, prompt }
}

export function parseBatchArgs(args = '') {
  const items = String(args ?? '').split(/[;；\n]+/).map((x) => x.trim()).filter(Boolean)
  if (!items.length) return { ok: false, error: '用法：#批量任务 <描述1> ; <描述2> [; <描述3> ...]（最多 10 条）' }
  if (items.length > MAX_BATCH) return { ok: false, error: `批量任务一次最多 ${MAX_BATCH} 条（当前 ${items.length}）` }
  return { ok: true, prompts: items }
}

export function taskStatePath(cfg = {}) {
  const custom = String(cfg?.draw?.taskStateFile ?? '').trim()
  if (custom) return path.resolve(custom)
  return path.resolve(cfg?.draw?.dataDir ?? '', 'draw-tasks.json')
}

async function stateFileOf(cfg) {
  // dataPath 是延迟 import 的：避免测试/纯解析路径去触碰数据目录初始化。
  const custom = String(cfg?.draw?.taskStateFile ?? '').trim()
  if (custom) return path.resolve(custom)
  const { dataPath } = await import('../core/infra/store.js')
  return dataPath('draw-tasks.json')
}

async function readState(file) {
  const { data } = await readJson(file, { version: 1, tables: [] })
  return { version: 1, tables: Array.isArray(data?.tables) ? data.tables : [] }
}

async function saveTable(file, table) {
  const r = await updateJson(file, (cur) => {
    const tables = Array.isArray(cur?.tables) ? cur.tables : []
    const i = tables.findIndex((t) => t.id === table.id)
    const next = [...tables]
    if (i >= 0) next[i] = table
    else next.push(table)
    return { version: 1, tables: next.slice(-40) }
  }, { version: 1, tables: [] })
  return r?.ok !== false
}

export function newTable({ kind = 'batch', title = '', owner = '', scope = '', scene = 'web', groupKey = '', tasks = [] } = {}) {
  const id = `bt-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
  return {
    id, kind, title, owner, scope, scene, groupKey,
    createdAt: Date.now(), updatedAt: Date.now(), status: 'queued', pausedReason: null,
    tasks: tasks.map((t, i) => ({
      id: i + 1, label: t.label || `task-${i + 1}`, prompt: t.prompt, seed: t.seed ?? null, steps: t.steps ?? null,
      status: 'pending', attempts: 0, path: null, archivePath: null, error: null, ms: null,
    })),
  }
}

async function defaultRunTask(table, task, cfg) {
  const isMatrix = table.kind === 'matrix'
  const input = {
    text: /^#画(?:\s|#)/.test(task.prompt) ? task.prompt : `#画 ${task.prompt}`,
    cfg, seed: task.seed ?? undefined, scene: table.scene || 'web', userKey: table.owner || 'batch', groupKey: table.groupKey || '',
    scope: table.scope || '', source: isMatrix ? 'param-matrix' : 'batch-table', target: 'none', who: table.owner || 'batch',
  }
  if (isMatrix) {
    input.cfg = { ...cfg, draw: { ...(cfg?.draw ?? {}), steps: Number(task.steps) || undefined } }
    input.branch = 'fast'
    input.twoStage = false
  }
  const r = await draw(input)
  if (!r?.ok) return { ok: false, error: r?.error ?? r?.data?.say ?? '未知错误' }
  return { ok: true, saved: r.data?.saved ?? null, ms: r.data?.ms ?? null }
}

function safetySlug(s) {
  return String(s ?? '').replace(/[^\w\u4e00-\u9fa5.-]+/g, '_').slice(0, 48) || 'task'
}

async function archiveTask(cfg, table, task) {
  if (!task.path) return null
  try {
    const root = resolveOutDir(cfg?.draw ?? {})
    const dir = path.join(root, 'archive', table.id)
    await fs.mkdir(dir, { recursive: true })
    const ext = path.extname(task.path) || '.png'
    const dst = path.join(dir, `${String(task.id).padStart(2, '0')}-${safetySlug(task.label)}${ext}`)
    await fs.copyFile(task.path, dst)
    return dst
  } catch {
    return null
  }
}

export async function pauseReason(cfg = {}, opts = {}) {
  const q = cfg?.draw?.taskQueue ?? cfg?.draw?.queue ?? {}
  const night = q.nightPause
  if (night && night.enabled !== false && Number.isFinite(Number(night.from)) && Number.isFinite(Number(night.to))) {
    const h = new Date().getHours()
    const from = Number(night.from), to = Number(night.to)
    const inside = from <= to ? (h >= from && h < to) : (h >= from || h < to)
    if (inside) return `夜间静默时段 ${from}:00–${to}:00，任务已暂停；时段外发 #续跑 <任务id> 继续`
  }
  const minMb = Number(q.minFreeVramMb)
  if (minMb > 0 && opts.vramProbe !== false) {
    try {
      const base = String(cfg?.draw?.serviceUrl ?? 'http://127.0.0.1:8188').replace(/\/+$/, '')
      const res = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(4000) })
      if (res.ok) {
        const st = await res.json()
        const dev = Array.isArray(st?.devices) ? st.devices[0] : null
        const freeMb = Number(dev?.vram_free) / 1048576
        if (Number.isFinite(freeMb) && freeMb < minMb) return `显存余量 ${freeMb.toFixed(0)}MB 低于阈值 ${minMb}MB，任务已暂停；显存释放后发 #续跑 <任务id> 继续`
      }
    } catch { /* 探不到显存时不阻断任务 */ }
  }
  return null
}

/**
 * 跑/续跑一张任务表。已完成任务永远跳过；running（上次中断）重置 pending；failed/pending 执行。
 * @param {object} cfg @param {object} table @param {{runTask?:Function, retries?:number, vramProbe?:boolean, stateFile?:string, archive?:boolean}} opts
 */
export async function runTable(cfg, table, opts = {}) {
  const file = opts.stateFile ?? await stateFileOf(cfg)
  const runTask = opts.runTask ?? defaultRunTask
  const retries = Number.isInteger(Number(opts.retries)) ? Math.max(0, Number(opts.retries)) : 1
  const archive = opts.archive !== false
  const started = Date.now()
  for (const t of table.tasks) {
    if (t.status === 'done') continue
    if (t.status === 'running') t.status = 'pending'
  }
  table.status = 'running'; table.pausedReason = null; table.updatedAt = Date.now()
  await saveTable(file, table)
  for (const task of table.tasks) {
    if (task.status === 'done') continue
    const pause = await pauseReason(cfg, opts)
    if (pause) {
      table.status = 'paused'; table.pausedReason = pause; table.updatedAt = Date.now()
      await saveTable(file, table)
      return { ok: false, paused: true, reason: pause, table, ...summarize(table, started) }
    }
    let ok = false
    let lastErr = null
    for (let attempt = 0; attempt <= retries; attempt++) {
      task.attempts = (Number(task.attempts) || 0) + 1
      task.status = 'running'; task.error = null; table.updatedAt = Date.now()
      await saveTable(file, table)
      try {
        const r = await runTask(table, task, cfg)
        if (r?.ok && r.saved?.path) {
          task.status = 'done'; task.path = r.saved.path; task.ms = r.ms ?? null; task.error = null
          task.archivePath = archive ? await archiveTask(cfg, table, task) : null
          ok = true
        } else {
          lastErr = r?.error ?? '任务没有产出落盘文件'
        }
      } catch (err) {
        lastErr = String(err?.message ?? err)
      }
      if (ok) break
      task.error = lastErr
      if (attempt < retries) task.status = 'pending'
      table.updatedAt = Date.now()
      await saveTable(file, table)
    }
    if (!ok) { task.status = 'failed'; task.error = lastErr ?? '未知错误' }
    table.updatedAt = Date.now()
    await saveTable(file, table)
  }
  const failed = table.tasks.filter((t) => t.status === 'failed').length
  table.status = failed ? 'partial' : 'done'; table.pausedReason = null; table.updatedAt = Date.now()
  await saveTable(file, table)
  return { ok: failed === 0, table, ...summarize(table, started) }
}

function summarize(table, started) {
  const done = table.tasks.filter((t) => t.status === 'done')
  const failed = table.tasks.filter((t) => t.status === 'failed')
  return {
    total: table.tasks.length, doneCount: done.length, failCount: failed.length,
    ms: Date.now() - started,
    media: done.filter((t) => t.path).map((t) => ({ type: 'image', path: t.path, name: `${t.label}.png` })),
    text: `任务表 ${table.id}：${done.length}/${table.tasks.length} 完成${failed.length ? `，${failed.length} 失败` : ''}${table.status === 'paused' ? `，已暂停（${table.pausedReason}）` : ''}`,
  }
}

async function persistNewTable(cfg, table) {
  const file = await stateFileOf(cfg)
  await saveTable(file, table)
  return file
}

export async function runMatrixCommand(cfg = {}, params = {}) {
  const p = parseMatrixArgs(params?.text ?? '')
  if (!p.ok) return { ok: false, code: 'bad_request', error: p.error }
  const ev = params?.ev ?? {}
  const scene = params?.scene ?? ev.scene ?? 'web'
  const owner = String(params?.userKey ?? ev.who ?? 'matrix')
  const groupKey = String(params?.groupKey ?? (scene === 'group' ? String(ev.scope ?? '').replace(/^group:/, '') : ''))
  const tasks = []
  for (const seed of p.seeds) for (const steps of p.steps) tasks.push({ label: `seed${seed}-step${steps}`, prompt: p.prompt, seed, steps })
  const table = newTable({ kind: 'matrix', title: `参数矩阵 ${p.seeds.join(',')} × steps ${p.steps.join(',')}`, owner, scope: params?.scope ?? ev.scope ?? '', scene, groupKey, tasks })
  await persistNewTable(cfg, table)
  const r = await runTable(cfg, table, { retries: Number(cfg?.draw?.taskQueue?.retries ?? 1) })
  return {
    ok: r.doneCount > 0, code: r.doneCount > 0 ? undefined : (r.paused ? 'paused' : 'matrix_failed'),
    error: r.doneCount > 0 ? undefined : (r.paused ? `${r.reason}（任务表 ${table.id}）` : (r.text ?? '参数矩阵失败')),
    data: { say: `参数矩阵完成：${r.doneCount}/${r.total} 张成功${r.failCount ? `，${r.failCount} 张失败` : ''}（任务 ${table.id}）。${r.paused ? r.reason : ''}`, media: r.media, tableId: table.id },
  }
}

export async function runBatchCommand(cfg = {}, params = {}) {
  const p = parseBatchArgs(params?.text ?? '')
  if (!p.ok) return { ok: false, code: 'bad_request', error: p.error }
  const ev = params?.ev ?? {}
  const scene = params?.scene ?? ev.scene ?? 'web'
  const owner = String(params?.userKey ?? ev.who ?? 'batch')
  const groupKey = String(params?.groupKey ?? (scene === 'group' ? String(ev.scope ?? '').replace(/^group:/, '') : ''))
  const tasks = p.prompts.map((prompt, i) => ({ label: `任务${i + 1}`, prompt, seed: (Date.now() + i * 7919) % 2147483647 }))
  const table = newTable({ kind: 'batch', title: p.prompts[0]?.slice(0, 40) ?? '批量任务', owner, scope: params?.scope ?? ev.scope ?? '', scene, groupKey, tasks })
  await persistNewTable(cfg, table)
  const r = await runTable(cfg, table, { retries: Number(cfg?.draw?.taskQueue?.retries ?? 1) })
  return {
    ok: r.doneCount > 0, code: r.doneCount > 0 ? undefined : (r.paused ? 'paused' : 'batch_failed'),
    error: r.doneCount > 0 ? undefined : (r.paused ? `${r.reason}（任务表 ${table.id}）` : (r.text ?? '批量任务失败')),
    data: { say: `批量任务：${r.doneCount}/${r.total} 张成功${r.failCount ? `，${r.failCount} 张失败` : ''}（任务表 ${table.id}）。${r.paused ? r.reason : ''}`, media: r.media, tableId: table.id },
  }
}

export async function taskTableCommand(cfg = {}, params = {}) {
  const id = String(params?.text ?? '').trim()
  const file = await stateFileOf(cfg)
  const st = await readState(file)
  if (!st.tables.length) return { ok: false, code: 'not_found', error: '还没有批量任务记录。' }
  const table = id ? st.tables.find((t) => t.id === id) : [...st.tables].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]
  if (!table) return { ok: false, code: 'not_found', error: `没有任务表 ${id}。` }
  const lines = [`任务表 ${table.id} · ${table.kind === 'matrix' ? '参数矩阵' : '批量任务'} · 状态：${table.status}${table.pausedReason ? `（${table.pausedReason}）` : ''}`]
  for (const t of table.tasks) lines.push(`${t.id}. ${t.label} · ${t.status}${t.steps != null ? ` · steps=${t.steps}` : ''}${t.path ? ` · ${t.path}` : ''}${t.archivePath ? ` · 归档 ${t.archivePath}` : ''}${t.error ? ` · 错误：${t.error}` : ''}`)
  const media = table.tasks.filter((t) => t.status === 'done' && t.path).map((t) => ({ type: 'image', path: t.path, name: `${t.label}.png` }))
  return { ok: true, data: { say: lines.join('\n'), media, tableId: table.id } }
}

export async function resumeCommand(cfg = {}, params = {}) {
  const id = String(params?.text ?? '').trim()
  const file = await stateFileOf(cfg)
  const st = await readState(file)
  const table = id ? st.tables.find((t) => t.id === id) : [...st.tables].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).find((t) => t.status !== 'done')
  if (!table) return { ok: false, code: 'not_found', error: id ? `没有任务表 ${id}` : '没有需要续跑的任务表。' }
  const r = await runTable(cfg, table, { retries: Number(cfg?.draw?.taskQueue?.retries ?? 1) })
  return {
    ok: r.doneCount > 0 && !r.paused, code: r.paused ? 'paused' : (r.doneCount > 0 ? undefined : 'resume_failed'),
    error: r.paused ? `${r.reason}（任务表 ${table.id}）` : (r.doneCount > 0 ? undefined : (r.text ?? '续跑失败')),
    data: { say: `续跑 ${table.id}：${r.doneCount}/${r.total} 完成${r.failCount ? `，${r.failCount} 失败` : ''}${r.paused ? `；${r.reason}` : ''}。`, media: r.media, tableId: table.id },
  }
}
