/**
 * ComfyUI 自愈（2026-12-11 主人：「把能做的都做了」）。
 *
 * 只做两件事：探活 /system_stats；没起就按 config.draw.comfyStartCmd 拉起来并等它。
 * 拉不起来绝不影响聊天：draw 会把错误原样报给用户。
 */
export async function ping(serviceUrl, timeoutMs = 2500) {
  const base = String(serviceUrl ?? '').replace(/\/+$/, '')
  if (!base) return false
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), timeoutMs)
    const r = await fetch(base + '/system_stats', { signal: ctl.signal })
    clearTimeout(timer)
    return r.ok
  } catch {
    return false
  }
}

export async function healComfy({ cfg = {}, waitMs = 90000 } = {}) {
  const d = cfg?.draw ?? {}
  const url = String(d.serviceUrl ?? 'http://127.0.0.1:8000')
  if (await ping(url)) return { ok: true, already: true }
  const cmd = String(d.comfyStartCmd ?? '').trim()
  if (!cmd) return { ok: false, error: '未配置 draw.comfyStartCmd' }
  try {
    const { spawn } = await import('node:child_process')
    const child = spawn(cmd, { cwd: d.comfyCwd || undefined, detached: true, stdio: 'ignore', shell: true })
    child.unref()
  } catch (err) {
    return { ok: false, error: '启动失败：' + String(err?.message ?? err).slice(0, 120) }
  }
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000))
    if (await ping(url, 2000)) return { ok: true, started: true }
  }
  return { ok: false, error: '启动后 ' + Math.round(waitMs / 1000) + 's 内没等到 ' + url }
}

/** 不联网也能自测的纯逻辑 */
export function selfTest() {
  const cases = [
    ['ping 空地址为假', async () => (await ping('')) === false],
    ['未配置启动命令明确拒绝', async () => {
      const r = await healComfy({ cfg: { draw: {} }, waitMs: 10 })
      return r.ok === false && /comfyStartCmd/.test(String(r.error))
    }],
  ]
  return Promise.all(cases.map(async ([name, fn]) => ({ name, pass: await fn() }))).then((list) => ({ list, ok: list.every((c) => c.pass), count: list.length }))
}
