/**
 * 无头浏览器跑一次截图，跑完**一定**把整棵进程树杀掉（2026-12-09 事故后加的）。
 *
 * 事故：每张帮助卡/压测卡都 spawn 一个 Chrome，`--screenshot` 跑完进程不一定退；
 * 我们又用 retry 循环反复 spawn → 421 个 chrome.exe、17GB 工作集，把物理/虚拟内存打爆，
 * ComfyUI 跟着 0xC0000005 崩了。所以这里只留一个入口：
 *
 *   const r = await runHeadless({ bin, args, profile, shot, timeoutMs })
 *
 * 责任：
 *   1. spawn 前先清理「同一 profile 前缀」的历史残留（killTree）
 *   2. 等截图文件出现或进程退出，最多 timeoutMs
 *   3. 无论成败，finally 里 taskkill /PID <pid> /T /F（Windows）/ kill(-pid)（POSIX）
 *   4. 返回 { ok, code, error, sec }
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

const isWin = process.platform === 'win32'

/** 杀掉一棵进程树（Windows 用 taskkill /T，POSIX 用进程组） */
export function killTree(pid) {
  if (!pid) return
  try {
    if (isWin) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 8000 })
    } else {
      try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* 已经没了 */ } }
    }
  } catch {
    /* 进程已经退出就无所谓 */
  }
}

/** 找并杀掉带某个标记（通常是 user-data-dir 前缀）的残留无头进程 */
export function reapStale(profilePrefix) {
  if (!isWin || !profilePrefix) return 0
  try {
    const q = spawnSync('powershell', [
      '-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name like '%chrome%' or Name like '%msedge%'" | Where-Object { $_.CommandLine -like '*${profilePrefix}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; 1 } | Measure-Object | Select-Object -ExpandProperty Count`,
    ], { encoding: 'utf8', timeout: 15000, windowsHide: true })
    const n = Number(String(q.stdout ?? '').trim())
    return Number.isFinite(n) ? n : 0
  } catch {
    return 0
  }
}

/**
 * 跑一次无头浏览器。
 * @param {{ bin: string, args: string[], profile: string, shot?: string, timeoutMs?: number, waitMs?: number }} o
 */
export async function runHeadless(o) {
  const timeoutMs = o.timeoutMs ?? 45000
  const t0 = Date.now()
  reapStale(o.profile)
  const child = spawn(o.bin, o.args, { windowsHide: true, stdio: 'ignore', detached: !isWin })
  const pid = child.pid
  let code = null
  let error = null
  let done = false
  child.on('exit', (c) => { code = c; done = true })
  child.on('error', (e) => { error = e.message; done = true })
  try {
    // 满足其一就收工：截图文件出现 / 子进程自己退了 / 超时
    const needShot = Boolean(o.shot)
    while (Date.now() - t0 < timeoutMs) {
      if (done) break
      if (needShot && existsSync(o.shot)) {
        // 截图写完可能还在落盘，等一小会儿再杀
        await sleep(o.waitMs ?? 350)
        break
      }
      await sleep(250)
    }
    const ok = needShot ? existsSync(o.shot) : code === 0 || done
    return { ok, code, error, sec: Math.round((Date.now() - t0) / 1000), pid }
  } finally {
    killTree(pid)
    // 再扫一次：有些子进程会换父进程活下来
    reapStale(o.profile)
  }
}

const sleep = (ms) => new Promise((d) => setTimeout(d, ms))
