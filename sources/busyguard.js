/**
 * 忙闲守卫：现在这台机器适不适合跑重任务（生图、批量推理）。
 *
 * 位置：sources/busyguard.js —— 不在 draw 里，也不在任何通道里。
 *   生图模块只问「能跑吗」，不问「你是不是在打游戏」。
 *   以后要换成「电量低就不跑」「开会中不跑」，只换数据源，生图一行不动。
 *
 * 判据（按可信度从高到低）：
 *   1 手动暂停标记          最可靠，人说了算
 *   2 前台是全屏窗口        游戏几乎都是全屏
 *   3 前台进程命中名单      更准，但需要进程列表
 *   4 最近有高频输入         兜底：连续在操作大概率在玩
 *
 * 说清楚做不到的：
 *   · 只有「前台窗口」和「进程名」，没有反作弊/游戏客户端的内部状态
 *   · 全屏判定会误伤浏览器全屏看视频，所以有 allowFullscreen 白名单
 *   · 拿不到桌面信息时（headless/无权限）一律判定为「可以跑」
 *     —— 不能因为探测失败就把功能全停掉，那是另一种谎
 */

/** 探测失败时的兜底：允许跑 */
export const DEFAULT_VERDICT = Object.freeze({
  busy: false,
  reason: 'no-signal',
  detail: '探测不到桌面状态，按可以跑来算',
})

/** 已知游戏进程名片段（小写，含即可）；用户可再追加 */
export const KNOWN_GAMES = Object.freeze([
  'deltaforce',
  'delta force',
  'valorant',
  'league of legends',
  'leagueclient',
  'dota2',
  'cs2',
  'csgo',
  'overwatch',
  'genshinimpact',
  'yuanshen',
  'starrail',
  'zenlesszonezero',
  'naraka',
  'pubg',
  'apex_legends',
  'rainbowsix',
  'escapefromtarkov',
  'lostark',
  'wow',
  'finalfantasyxiv',
  'blackmythwukong',
  'eldenring',
  'baldursgate3',
])

/**
 * 判定现在能不能跑重任务。
 *
 * @param {{
 *   cfg?:object,
 *   manualPause?:boolean,
 *   probe?:{fullscreen?:boolean, process?:string, appName?:string, idleMs?:number},
 * }} opts
 * @returns {{ok:true, data:{busy:boolean, reason:string, detail:string}}}
 */
export function check(opts = {}) {
  const cfg = {
    busyGuard: true,
    pauseWhenFullscreen: true,
    pauseWhenGameRunning: true,
    gameProcesses: [],
    // 默认白名单必须跟 config.js 一致。
    // 这里曾经是空数组，导致「全屏看片」被误判成忙 ——
    // 调用方不传 cfg 时就会踩到，属于默认值两处不一致的经典坑。
    allowFullscreen: ['chrome', 'msedge', 'firefox', 'vlc', 'potplayer', 'mpv'],
    ...(opts.cfg?.work ?? {}),
  }

  // 总开关关掉就一律放行
  if (!cfg.busyGuard) {
    return { ok: true, data: { busy: false, reason: 'guard-off', detail: '忙闲守卫已关闭' } }
  }

  // 1 手动暂停最优先，人能压过一切探测
  if (opts.manualPause) {
    return { ok: true, data: { busy: true, reason: 'manual', detail: '被手动暂停了' } }
  }

  const p = opts.probe
  if (!p || typeof p !== 'object') return { ok: true, data: DEFAULT_VERDICT }

  const appName = String(p.appName ?? p.process ?? '').toLowerCase()

  // 2 游戏进程优先于全屏判断：命中名单就是忙，不问全屏
  if (cfg.pauseWhenGameRunning && appName) {
    const games = [...KNOWN_GAMES, ...(cfg.gameProcesses ?? [])].map((g) => String(g).toLowerCase())
    const hit = games.find((g) => g && appName.includes(g))
    if (hit) {
      return {
        ok: true,
        data: { busy: true, reason: 'game', detail: `前台是游戏：${hit}` },
      }
    }
  }

  // 3 全屏判断，但要放过白名单（浏览器全屏看片不算）
  if (cfg.pauseWhenFullscreen && p.fullscreen === true) {
    const allow = (cfg.allowFullscreen ?? []).map((a) => String(a).toLowerCase())
    const allowed = appName && allow.some((a) => a && appName.includes(a))
    if (!allowed) {
      return {
        ok: true,
        data: { busy: true, reason: 'fullscreen', detail: `前台全屏：${appName || '未知应用'}` },
      }
    }
  }

  return { ok: true, data: { busy: false, reason: 'idle', detail: '前台空闲' } }
}

/**
 * Windows 探测。拿不到就返回空对象，让 check 走兜底。
 * 用 PowerShell 取前台窗口标题与进程名；不依赖原生模块。
 *
 * @returns {Promise<{fullscreen?:boolean, process?:string, appName?:string}>}
 */
export async function probeWindows(runner) {
  const run = runner ?? defaultRunner
  try {
    // 关键：必须用完整的 -TypeDefinition。
    // 用 -MemberDefinition 拼 struct + 方法时，PowerShell 会把它们编到不同的类上，
    // 报「[Q.W+RECT] 不包含 GetForegroundWindow」，只能拿到空对象。
    // 这个坑很隐蔽：函数不报错，只是静默返回 {}，看起来像「探测不到」。
    const script = `
$code = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class DshWin {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static string Probe() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "ERR|no-window";
    RECT r;
    GetWindowRect(h, out r);
    StringBuilder sb = new StringBuilder(512);
    GetWindowTextW(h, sb, 512);
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    return "P|" + pid + "|" + (r.Right - r.Left) + "|" + (r.Bottom - r.Top) + "|" + sb.ToString();
  }
}
'@
Add-Type -TypeDefinition $code -ErrorAction Stop
Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
$line = [DshWin]::Probe()
$parts = $line -split '\\|', 5
if ($parts[0] -ne 'P') { Write-Output 'ERR|probe-failed'; exit }
$procId = [int]$parts[1]
$w = [int]$parts[2]
$hh = [int]$parts[3]
$title = $parts[4]
$proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
# 只回进程名（纯 ASCII，稳定）。
# 窗口标题不走管道：中文经 pwsh -> node 的 stdout 会被按 OEM 码页重编码，
# 试过 base64 也不行（坏在 PowerShell 内部就已经转了），出来必定是乱码。
# 识别游戏靠进程名就够；标题只是给人看的，宁可没有也不能是乱码。
$name = if ($proc) { $proc.ProcessName } else { '' }
$sw = 0; $sh = 0
try { $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $sw = $b.Width; $sh = $b.Height } catch {}
# 容差 64px：窗口带无边框或占满工作区时高度常比屏幕小一截（实测 1408 vs 1440）。
# 只差几像素会漏判「全屏游戏」，所以给宽一点的窗。宁可多拦一次，也别在打游戏时开生图。
$full = ($sw -gt 0) -and ($w -ge ($sw - 64)) -and ($hh -ge ($sh - 64))
'P|' + $name + '|' + $full + '|' + $sw + 'x' + $sh
`.trim()

    const out = String((await run(script, 15000)) ?? '').trim()
    const line = out.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('P|'))
    if (!line) return { error: out.slice(0, 120) || '无输出' }
    const [, process = '', full = '', screen = ''] = line.split('|')

    return {
      process: process.trim(),
      appName: process.trim(),
      title: '',
      fullscreen: full.trim().toLowerCase() === 'true',
      screen: screen.trim(),
    }
  } catch (err) {
    // 探测失败不是错误，是不确定；交给 check 的兜底
    return { error: String(err?.message ?? err).slice(0, 120) }
  }
}

/** 默认执行器：用 pwsh 跑一段脚本，超时就杀掉 */
async function defaultRunner(script, timeoutMs) {
  const { execFile } = await import('node:child_process')
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err) reject(err)
        else resolve(stdout)
      },
    )
  })
}

/**
 * 造一个可以注册进 registry 的数据源。
 * @param {{probe?:()=>Promise<object>, manualPause?:()=>boolean, cfg?:object}} opts
 */
export function createSource(opts = {}) {
  return {
    id: 'busyguard',
    async fetch() {
      const probe = opts.probe ? await opts.probe() : await probeWindows()
      return check({
        cfg: opts.cfg,
        probe,
        manualPause: opts.manualPause ? opts.manualPause() : false,
      }).data
    },
    describe() {
      return { id: 'busyguard', kinds: ['fullscreen', 'game', 'manual'] }
    },
  }
}

/** 自检 */
export function selfTest() {
  const cases = []

  // 总开关关掉一律放行
  const off = check({ cfg: { work: { busyGuard: false } }, probe: { fullscreen: true, appName: 'deltaforce' } })
  cases.push({ name: '守卫关掉就放行', pass: off.data.busy === false })

  // 手动暂停最优先
  const m = check({ manualPause: true, probe: { fullscreen: false, appName: 'code' } })
  cases.push({ name: '手动暂停压过探测', pass: m.data.busy === true && m.data.reason === 'manual' })

  // 游戏进程
  const g = check({ probe: { appName: 'deltaforce.exe', fullscreen: true } })
  cases.push({ name: '三角洲判定为忙', pass: g.data.busy === true && g.data.reason === 'game' })

  // 自定义游戏名
  const cg = check({ cfg: { work: { gameProcesses: ['mygame'] } }, probe: { appName: 'mygame.exe' } })
  cases.push({ name: '自定义游戏名生效', pass: cg.data.busy === true })

  // 全屏非游戏 → 忙
  const f = check({ probe: { appName: 'photoshop.exe', fullscreen: true } })
  cases.push({ name: '全屏非白名单判忙', pass: f.data.busy === true && f.data.reason === 'fullscreen' })

  // 全屏但是在看电影 → 不忙
  const v = check({ probe: { appName: 'PotPlayerMini64.exe', fullscreen: true } })
  cases.push({ name: '全屏播放器不拦', pass: v.data.busy === false })

  // 普通窗口 → 不忙
  const n = check({ probe: { appName: 'code.exe', fullscreen: false } })
  cases.push({ name: '普通窗口放行', pass: n.data.busy === false })

  // 探测不到 → 放行（不能因探测失败全停）
  const noProbe = check({})
  cases.push({ name: '探测不到时按可跑处理', pass: noProbe.data.busy === false && noProbe.data.reason === 'no-signal' })

  // 大小写不敏感
  const uc = check({ probe: { appName: 'DeltaForce.EXE' } })
  cases.push({ name: '进程名大小写不敏感', pass: uc.data.busy === true })

  // 游戏名里带空格的也能命中
  const sp = check({ probe: { appName: 'Delta Force Launcher' } })
  cases.push({ name: '带空格游戏名命中', pass: sp.data.busy === true })

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
