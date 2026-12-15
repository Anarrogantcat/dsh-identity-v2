/**
 * 写入队列：按路径串行 + 原子写（.tmp → rename）。
 *
 * 为什么必须有：多个来源同时写同一个 peer 的记忆会互相覆盖。旧项目踩过。
 *
 * 规则：
 *   同一路径   → 串行，后一个等前一个
 *   不同路径   → 并行
 *   写入方式   → 先写 .tmp 再 rename（原子）
 *   失败       → 重试一次，还失败记审计，不阻塞别的写
 */
import { promises as fsp } from 'node:fs'
import { readJson } from './store.js'

/** path → Promise 链 */
const chains = new Map()
/** 失败计数，仅供诊断 */
const failures = new Map()

let auditHook = null
export function setAuditHook(fn) {
  auditHook = typeof fn === 'function' ? fn : null
}
function report(evt, data) {
  try {
    if (auditHook) auditHook(evt, data)
  } catch {
    /* ignore */
  }
}

/**
 * 投递一次写。
 * @param {string} file   目标路径（串行键）
 * @param {() => Promise<any>|any} producer  返回新内容或直接落盘的函数
 * @returns {Promise<{ok:boolean, data?:any, error?:string}>}
 */
/**
 * 投递一次写。
 *
 * producer 有两种合法写法：
 *   A. 自己落盘，返回 undefined 或目标路径字符串   → 本模块只做串行，不重复写
 *   B. 返回内容对象/字符串                          → 本模块负责原子写
 *
 * 判据：**返回对象才走 B**。因为「自己落盘」的写法不可能返回一个 JSON 内容对象
 * ——踩过的坑：早期版本把对象也当成「已落盘」，导致 add() 返回成功但文件不存在。
 *
 * @param {string} file   目标路径（串行键）
 * @param {() => Promise<any>|any} producer
 * @returns {Promise<{ok:boolean, data?:any, error?:string}>}
 */
/** 内部：把一个 async 任务接到该文件的串行链上（stored tail 永不 reject）。 */
function runExclusive(key, task) {
  const prev = chains.get(key) ?? Promise.resolve()
  const run = prev.then(
    () => task(),
    () => task(),
  )
  const tail = run.catch(() => {})
  chains.set(key, tail)
  tail.finally(() => {
    if (chains.get(key) === tail) chains.delete(key)
  })
  return run
}

export function enqueue(file, producer) {
  const key = String(file)
  return runExclusive(key, () => doWrite(key, producer, 0))
}

/**
 * 在指定文件的串行临界区里执行整段异步逻辑。
 * fn 内部需要写盘时直接使用 writeJsonNow/atomicWrite（不要再 putJson 同一文件，会自锁）。
 * 适用于一次要改多个共享结构的复杂读改写（traits、thinking 索引等）。
 */
export function withFileLock(file, fn) {
  return runExclusive(String(file), fn)
}

async function doWrite(file, producer, attempt) {
  try {
    const out = await producer()
    // 唯一约定：producer 自己落盘并返回 undefined。
    // 早期版本尝试从返回值猜「是内容还是已落盘」，猜错过两次：
    //   返回路径字符串 → 被当成内容写进去（mood 坏掉）
    //   返回带 path 的对象 → 被当成已落盘（memory 从不落盘）
    // 猜不出来的东西就不该猜。要写内容请用 putJson/putText。
    if (out !== undefined) {
      throw new Error(`enqueue producer 必须返回 undefined（收到了 ${typeof out}）；要写内容请用 putJson/putText`)
    }
    return { ok: true }
  } catch (err) {
    if (attempt < 1) {
      return doWrite(file, producer, attempt + 1)
    }
    const msg = String(err?.message ?? err)
    failures.set(file, (failures.get(file) ?? 0) + 1)
    report('store.corrupt', { path: file, error: msg, phase: 'write' })
    return { ok: false, error: msg }
  }
}

/** 原子写 JSON（串行） */
export function putJson(file, value) {
  return enqueue(file, async () => {
    await atomicWrite(file, JSON.stringify(value, null, 2))
    return undefined
  })
}

/** 原子写文本（串行） */
export function putText(file, text) {
  return enqueue(file, async () => {
    await atomicWrite(file, String(text))
    return undefined
  })
}

/**
 * 整个「读 → 改 → 写」都在同一文件的串行临界区里执行。
 *
 * putJson 只串行最终写入；bond.change / memory.add / saveConfig 这类
 * 先读旧值再改再写的路径，仍然会并发互相覆盖（2026-12-15 审查实测丢更新）。
 * mutator 返回 undefined 表示不改盘；返回新对象则原子覆盖。
 * 文件损坏时拒绝覆盖，避免把唯一一份数据冲掉。
 */
export function updateJson(file, mutator, fallback = null) {
  return enqueue(file, async () => {
    const current = await readJson(file, fallback)
    if (current.corrupt) {
      const err = new Error(`存储文件损坏，拒绝覆盖：${file}`)
      err.code = 'store_corrupt'
      throw err
    }
    const next = await mutator(current.data)
    if (next === undefined) return undefined
    await atomicWrite(file, JSON.stringify(next, null, 2))
    return undefined
  })
}

/**
 * 原子写：先写同目录 .tmp，再 rename 覆盖。
 * rename 在同一分区上是原子的，读者永远看不到半份文件。
 *
 * 注意：**必须先建父目录**。早期版本漏了这一步，写 .tmp 直接 ENOENT，
 * 而 enqueue 又把错误吞成 {ok:false}，导致「add 成功但文件不存在」。
 */
export async function atomicWrite(file, content) {
  const { dirname } = await import('node:path')
  await fsp.mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2)
  await fsp.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 })
  try {
    await fsp.rename(tmp, file)
  } catch (err) {
    // Windows 上 rename 覆盖偶尔 EPERM，重试一次再放弃
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      await new Promise((r) => setTimeout(r, 20))
      await fsp.rename(tmp, file)
    } else {
      await fsp.unlink(tmp).catch(() => {})
      throw err
    }
  }
  // 收紧已有/新文件权限；Windows 上 chmod 可能是 no-op，不让它影响主流程。
  await fsp.chmod(file, 0o600).catch(() => {})
  return file
}

/** 队列状态（测试/诊断用） */
export function queueStats() {
  return {
    pending: chains.size,
    failures: Object.fromEntries(failures),
  }
}

/** 等所有队列落定（测试收尾用） */
export async function drain() {
  await Promise.allSettled([...chains.values()])
}

/** 清空队列状态（测试间隔离） */
// gate:test-only
export function resetQueue() {
  chains.clear()
  failures.clear()
}
