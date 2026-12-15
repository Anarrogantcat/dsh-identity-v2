/**
 * 存储底座：读写 JSON / jsonl + version 字段 + 损坏兜底。
 *
 * 铁律：
 *   · 所有写入必须走 writequeue，本模块不直接暴露裸写
 *   · JSON 读取失败 → 返回默认值 + 记 store.corrupt 审计，绝不抛
 *   · 每个文件带 version，便于以后迁移
 *   · 数据目录可用 IDENTITY_V2_DATA 覆盖（测试用）
 *
 * 这一层不认识任何业务概念。它只知道「路径 → 内容」。
 */
import { promises as fsp, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

/** 当前存储格式版本。改结构时 +1 并写迁移。 */
export const STORE_VERSION = 1

/** 旧位置：~/.dsh/storages/dsh-identity-v2（C 盘）。只作为默认与迁移来源。 */
export function legacyDataRoot(home = homedir()) {
  return join(home, '.dsh', 'storages', 'dsh-identity-v2')
}

/**
 * 根目录解析（纯函数，便于测试）：
 *   env(IDENTITY_V2_DATA) > 旧目录里的 data-root.txt 指针 > 旧目录
 * 指针是迁移脚本写的：把数据搬到 D 盘后，插件按指针读，不用改任何业务代码。
 */
export function resolveDataRoot({ env = process.env.IDENTITY_V2_DATA, pointer = '', home = homedir() } = {}) {
  if (env && String(env).trim()) return resolve(String(env).trim())
  if (pointer && String(pointer).trim()) return resolve(String(pointer).trim())
  return legacyDataRoot(home)
}

let cachedPointer = undefined
/** 读旧目录里的指针（同步一次，缓存在进程里；指针变了要重启） */
export function dataRootPointer(home = homedir()) {
  if (cachedPointer !== undefined) return cachedPointer
  try {
    cachedPointer = readFileSync(join(legacyDataRoot(home), 'data-root.txt'), 'utf8').trim()
  } catch {
    cachedPointer = ''
  }
  return cachedPointer
}

/** 根目录：环境变量 > 指针 > 旧位置 */
export function dataRoot() {
  return resolveDataRoot({ pointer: dataRootPointer() })
}

/** 子路径解析。所有业务模块都用它，不许自己拼 join(dataRoot(), ...) */
export function dataPath(...parts) {
  return join(dataRoot(), ...parts)
}

/** 审计回调注入点。store 自己不 import audit，避免循环依赖。 */
let auditHook = null
export function setAuditHook(fn) {
  auditHook = typeof fn === 'function' ? fn : null
}
function reportCorrupt(path, err) {
  try {
    if (auditHook) auditHook('store.corrupt', { path, error: String(err?.message ?? err) })
  } catch {
    /* 审计失败不影响读 */
  }
}

/** 确保目录存在 */
export async function ensureDir(path) {
  await fsp.mkdir(path, { recursive: true, mode: 0o700 })
  return path
}

/** 确保文件所在目录存在 */
async function ensureParent(file) {
  await ensureDir(dirname(file))
}

/**
 * 读 JSON。失败一律返回 fallback，不抛。
 * @returns {Promise<{ok:boolean, data:any, corrupt:boolean}>}
 */
export async function readJson(file, fallback = null) {
  try {
    const raw = await fsp.readFile(file, 'utf8')
    if (!raw.trim()) return { ok: true, data: fallback, corrupt: false }
    const parsed = JSON.parse(raw)
    return { ok: true, data: parsed, corrupt: false }
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, data: fallback, corrupt: false }
    reportCorrupt(file, err)
    return { ok: true, data: fallback, corrupt: true }
  }
}

/**
 * 直接写 JSON（内部用，外部请走 writequeue）。
 * 原子性：先写同目录临时文件，再 rename 覆盖目标（阶段 9 G46，借鉴「存储写原子」）。
 * 崩溃在写临时文件时不会留下半截 JSON；rename 是原子操作。
 */
export async function writeJsonNow(file, value) {
  await ensureParent(file)
  const payload =
    value && typeof value === 'object' && !Array.isArray(value)
      ? { version: value.version ?? STORE_VERSION, ...value }
      : value
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
  try {
    await fsp.rename(tmp, file)
  } catch (err) {
    try { await fsp.unlink(tmp) } catch { /* 临时文件清不掉就留给系统 */ }
    throw err
  }
  return file
}

/** 追加一行 jsonl。append 本身就是原子的（单次 write）。 */
export async function appendJsonl(file, record) {
  await ensureParent(file)
  await fsp.appendFile(file, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 })
  return file
}

/**
 * 读 jsonl。逐行解析，坏行跳过并计数（不整份报废）。
 * @returns {Promise<{ok:boolean, lines:any[], corrupt:number}>}
 */
export async function readJsonl(file, { tail = 0 } = {}) {
  let raw = ''
  try {
    raw = await fsp.readFile(file, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, lines: [], corrupt: 0 }
    reportCorrupt(file, err)
    return { ok: true, lines: [], corrupt: 1 }
  }
  const all = raw.split('\n').filter((l) => l.trim())
  const picked = tail > 0 ? all.slice(-tail) : all
  const lines = []
  let corrupt = 0
  for (const line of picked) {
    try {
      lines.push(JSON.parse(line))
    } catch {
      corrupt++
    }
  }
  return { ok: true, lines, corrupt }
}

/** 文件是否存在 */
export async function exists(file) {
  try {
    await fsp.access(file)
    return true
  } catch {
    return false
  }
}

/** 文件 mtime（毫秒）。不存在返回 0。用于 config 热加载。 */
export async function mtimeOf(file) {
  try {
    const st = await fsp.stat(file)
    return st.mtimeMs
  } catch {
    return 0
  }
}

/** 列目录（只文件名）。不存在返回空数组。 */
export async function listDir(dir) {
  try {
    return await fsp.readdir(dir)
  } catch {
    return []
  }
}

/** 删文件（迁移/清理用）。不存在不算错。 */
export async function removeFile(file) {
  try {
    await fsp.unlink(file)
    return true
  } catch (err) {
    if (err?.code === 'ENOENT') return true
    return false
  }
}

/** 改名（迁移用 .legacy）。 */
// gate:deferred: 数据迁移（阶段 2 改名流程）才用得上
export async function renameFile(from, to) {
  await ensureParent(to)
  await fsp.rename(from, to)
  return to
}

/** 读原始文本（审计日志回读用） */
export async function readText(file, fallback = '') {
  try {
    return await fsp.readFile(file, 'utf8')
  } catch (err) {
    if (err?.code !== 'ENOENT') reportCorrupt(file, err)
    return fallback
  }
}
