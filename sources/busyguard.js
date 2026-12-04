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
 * 判断窗口是不是「盖满某一块屏幕」。
 *
 * 为什么不能只看主屏：
 *   主屏 2560x1440、副屏 1920x1080，游戏开在副屏全屏时窗口是 1920x1080，
 *   拿主屏比就永远不够大 —— 结果是「打着游戏照样开生图」。这是真漏判。
 *
 * 为什么要看坐标而不只看尺寸：
 *   无边框窗口常从 (-8,-8) 开始（实测），尺寸比屏幕大一点点。
 *   如果只比尺寸，「横跨两块屏、每块都没盖满」的窗口也会被误判成全屏。
 *   所以判据是：这个矩形是否**基本覆盖**某一块屏幕的可见范围。
 *
 * 做法：对每一块屏幕算交集覆盖率，任何一块 ≥95% 就算全屏。
 * 容差用比例而不是固定像素 —— 1px 边框和 8px 阴影都该放过，
 * 但「只盖了半屏」必须判得出来。
 *
 * @param {{left:number,top:number,width:number,height:number}} rect 窗口矩形
 * @param {Array<{x:number,y:number,width:number,height:number}>} screens 所有屏幕
 * @param {number} tolerance 单边允许的像素误差（默认 64）
 * @param {number} coverRatio 覆盖率阈值（默认 0.95）
 * @returns {{fullscreen:boolean, screen:object|null, index:number, coverage:number}}
 */
export function judgeFullscreen(rect, screens, tolerance = 64, coverRatio = 0.95) {
  const miss = { fullscreen: false, screen: null, index: -1, coverage: 0 }
  if (!rect || !Array.isArray(screens) || screens.length === 0) return miss

  const w = Number(rect.width ?? Number(rect.right) - Number(rect.left))
  const h = Number(rect.height ?? Number(rect.bottom) - Number(rect.top))
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return miss

  // 尺寸先粗筛：连屏幕大小 64px 都够不上，不必算交集
  const sizeHit = screens.some(
    (s) => s && Number.isFinite(s.width) && w >= s.width - tolerance && h >= s.height - tolerance,
  )
  if (!sizeHit) return miss

  const hasPos = Number.isFinite(rect.left) && Number.isFinite(rect.top)
  if (!hasPos) {
    // 没坐标就只能信尺寸（兼容老探测结果）
    const s = screens.find((x) => x && w >= x.width - tolerance && h >= x.height - tolerance)
    return { fullscreen: Boolean(s), screen: s ?? null, index: s ? screens.indexOf(s) : -1, coverage: 1 }
  }

  const left = Number(rect.left)
  const top = Number(rect.top)
  let best = miss

  for (let i = 0; i < screens.length; i++) {
    const s = screens[i]
    if (!s || !Number.isFinite(s.width) || !Number.isFinite(s.height)) continue
    // 屏幕可见矩形（有些实现 x/y 可能是负的，照用）
    const sx = Number(s.x) || 0
    const sy = Number(s.y) || 0
    const sw = s.width
    const sh = s.height

    const ix = Math.max(0, Math.min(left + w, sx + sw) - Math.max(left, sx))
    const iy = Math.max(0, Math.min(top + h, sy + sh) - Math.max(top, sy))
    const inter = ix * iy
    const cover = inter / (sw * sh)

    if (cover >= coverRatio && cover > best.coverage) {
      best = { fullscreen: true, screen: s, index: i, coverage: Number(cover.toFixed(3)) }
    } else if (cover > best.coverage) {
      best = { fullscreen: false, screen: s, index: i, coverage: Number(cover.toFixed(3)) }
    }
  }

  return best
}

/**
 * 判定现在能不能跑重任务。
 *
 * @param {{
 *   cfg?:object,
 *   manualPause?:boolean,
 *   probe?:{fullscreen?:boolean, process?:string, appName?:string,
 *           rect?:object, screens?:Array, idleMs?:number},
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
    // 全屏容差：无边框窗口常比屏幕小一截（实测 1408 vs 1440），差几像素就漏判
    fullscreenTolerance: 64,
    // 覆盖率阈值：盖住某块屏多少比例才算全屏
    // 0.95 是为了同时放过「1px 边框」和挡住「横跨两屏但每屏都没盖满」
    fullscreenCoverRatio: 0.95,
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
  //
  // 多屏要点：必须对每一块屏幕都试。
  // 只比主屏时，副屏全屏（1920x1080 vs 主屏 2560x1440）永远判不满，游戏照开 —— 真漏判。
  // 也兼容「上层只给了 fullscreen 布尔」的旧探测结果，不让它失效。
  if (cfg.pauseWhenFullscreen) {
    let isFull = p.fullscreen === true
    let whichScreen = null

    if (Array.isArray(p.screens) && p.screens.length && p.rect) {
      const j = judgeFullscreen(p.rect, p.screens, cfg.fullscreenTolerance, cfg.fullscreenCoverRatio)
      isFull = j.fullscreen
      whichScreen = j.screen
      // 探测层给的 explicit fullscreen 仍可覆盖（两者取或）
      if (p.fullscreen === true) isFull = true
    }

    if (isFull) {
      const allow = (cfg.allowFullscreen ?? []).map((a) => String(a).toLowerCase())
      const allowed = appName && allow.some((a) => a && appName.includes(a))
      if (!allowed) {
        const where = whichScreen
          ? `（${whichScreen.width}x${whichScreen.height} @${whichScreen.x},${whichScreen.y}）`
          : ''
        return {
          ok: true,
          data: { busy: true, reason: 'fullscreen', detail: `前台全屏${where}：${appName || '未知应用'}` },
        }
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
    //
    // 多屏：只回主屏尺寸是不够的 —— 游戏开在副屏就漏判。
    // 所以这里回窗口矩形 + **所有**屏幕矩形，由 JS 侧自己比。判断逻辑留在可测的一边。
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
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static string Probe() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "ERR|no-window";
    RECT r;
    GetWindowRect(h, out r);
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    return "W|" + pid + "|" + r.Left + "|" + r.Top + "|" + r.Right + "|" + r.Bottom;
  }
}
'@
Add-Type -TypeDefinition $code -ErrorAction Stop
Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
$w = [DshWin]::Probe()
if (-not $w.StartsWith('W|')) { Write-Output 'ERR|probe-failed'; exit }
$proc = Get-Process -Id ([int](($w -split '\\|')[1])) -ErrorAction SilentlyContinue
# 只回进程名（纯 ASCII，稳定）。
# 窗口标题不走管道：中文经 pwsh -> node 的 stdout 会被按 OEM 码页重编码，
# 试过 base64 也不行（坏在 PowerShell 内部就已经转了），出来必定是乱码。
# 识别游戏靠进程名就够；标题只是给人看的，宁可没有也不能是乱码。
$name = if ($proc) { $proc.ProcessName } else { '' }
# 所有屏幕：每块回 "x,y,w,h"，用分号连。取不到就回空，不 pretending。
$screens = ''
try {
  $screens = ([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
    $b = $_.Bounds
    "$($b.X),$($b.Y),$($b.Width),$($b.Height)"
  }) -join ';'
} catch {}
$w + '|' + $name + '|' + $screens
`.trim()

    const out = String((await run(script, 15000)) ?? '').trim()
    const line = out.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('W|'))
    if (!line) return { error: out.slice(0, 120) || '无输出' }

    const parts = line.split('|')
    const [, pid = '', left = '', top = '', right = '', bottom = '', process = '', screensRaw = ''] = parts
    const rect = {
      left: Number(left),
      top: Number(top),
      right: Number(right),
      bottom: Number(bottom),
    }
    rect.width = rect.right - rect.left
    rect.height = rect.bottom - rect.top

    const screens = screensRaw
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const [x, y, w, h] = s.split(',').map(Number)
        return { x, y, width: w, height: h }
      })
      .filter((s) => Number.isFinite(s.width) && Number.isFinite(s.height) && s.width > 0)

    return {
      process: process.trim(),
      appName: process.trim(),
      title: '',
      pid: Number(pid) || 0,
      rect,
      screens,
      // fullscreen 交给 JS 判定（见 judgeFullscreen），这里不预判 ——
      // 早先在 PowerShell 里只用主屏比，副屏全屏直接漏掉。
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

  /* ---------------- 多屏 ---------------- */

  // 主屏 2560x1440，副屏 1920x1080。游戏在副屏全屏。
  // 只比主屏的老做法会判「不满」→ 打着游戏照样开生图。这条用例就是钉住这个回归。
  const dualScreens = [
    { x: 0, y: 0, width: 2560, height: 1440 },
    { x: 2560, y: 0, width: 1920, height: 1080 },
  ]

  const onSecond = check({
    probe: {
      appName: 'someapp.exe',
      rect: { left: 2560, top: 0, right: 4480, bottom: 1080, width: 1920, height: 1080 },
      screens: dualScreens,
    },
  })
  cases.push({
    name: '副屏全屏也能判出来（多屏核心）',
    pass: onSecond.data.busy === true && onSecond.data.reason === 'fullscreen',
    got: onSecond.data.detail,
  })

  // 同一块副屏，但窗口只占一半 → 不算全屏
  const halfOnSecond = check({
    probe: {
      appName: 'someapp.exe',
      rect: { left: 2560, top: 0, right: 3520, bottom: 1080, width: 960, height: 1080 },
      screens: dualScreens,
    },
  })
  cases.push({
    name: '副屏只占一半不算全屏',
    pass: halfOnSecond.data.busy === false,
    got: String(halfOnSecond.data.busy),
  })

  // 主屏全屏仍然要判出来（别为了修副屏把主屏弄坏）
  const onFirst = check({
    probe: {
      appName: 'someapp.exe',
      rect: { left: 0, top: 0, right: 2560, bottom: 1440, width: 2560, height: 1440 },
      screens: dualScreens,
    },
  })
  cases.push({ name: '主屏全屏仍能判出来', pass: onFirst.data.busy === true })

  // 游戏进程优先：副屏全屏 + 游戏名，reason 应该是 game 不是 fullscreen
  const gameOnSecond = check({
    probe: {
      appName: 'deltaforce.exe',
      rect: { left: 2560, top: 0, right: 4480, bottom: 1080, width: 1920, height: 1080 },
      screens: dualScreens,
    },
  })
  cases.push({
    name: '副屏打游戏 reason 是 game',
    pass: gameOnSecond.data.busy === true && gameOnSecond.data.reason === 'game',
    got: gameOnSecond.data.reason,
  })

  // 副屏全屏但是播放器 → 白名单仍生效
  const movieOnSecond = check({
    probe: {
      appName: 'PotPlayerMini64.exe',
      rect: { left: 2560, top: 0, right: 4480, bottom: 1080, width: 1920, height: 1080 },
      screens: dualScreens,
    },
  })
  cases.push({ name: '副屏全屏播放器不拦', pass: movieOnSecond.data.busy === false })

  // 三块屏，游戏在最右边那块
  const tripleScreens = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: 1920, y: 0, width: 1920, height: 1080 },
    { x: 3840, y: 0, width: 2560, height: 1440 },
  ]
  const third = check({
    probe: {
      appName: 'someapp.exe',
      rect: { left: 3840, top: 0, right: 6400, bottom: 1440, width: 2560, height: 1440 },
      screens: tripleScreens,
    },
  })
  cases.push({ name: '三屏时第三块也能判出来', pass: third.data.busy === true })

  // judgeFullscreen 单独测：没屏或有屏但窗口太小时给 false，不抛
  cases.push({
    name: 'judgeFullscreen 没屏时不抛',
    pass: judgeFullscreen({ width: 100, height: 100 }, []).fullscreen === false,
  })
  cases.push({
    name: 'judgeFullscreen 畸形输入不抛',
    pass: judgeFullscreen(null, dualScreens).fullscreen === false,
  })
  cases.push({
    name: 'judgeFullscreen 返回命中屏幕',
    pass: judgeFullscreen({ width: 1920, height: 1080 }, dualScreens).index === 1,
  })

  // 容差：窗口比屏幕小 32px 仍算满（实测 1408 vs 1440）
  cases.push({
    name: '容差内的小差异仍算全屏',
    pass: judgeFullscreen({ width: 2496, height: 1376 }, dualScreens).fullscreen === true,
  })
  // 差太多就不算
  cases.push({
    name: '差太多不算全屏',
    pass: judgeFullscreen({ width: 1280, height: 720 }, dualScreens).fullscreen === false,
  })

  // 真正横跨两块屏：从 1200 到 3920（宽 2720），两块屏各只盖一部分 → 不算全屏
  // 注意别拿「宽 4480」去横跨：第二块屏正好 2560 宽，会被完全盖满，那不是跨屏而是盖满。
  // （这条用例第一版就是这么写错的，被测试抓出来了）
  const across = judgeFullscreen(
    { left: 1200, top: 0, right: 3920, bottom: 1440, width: 2720, height: 1440 },
    dualScreens,
  )
  cases.push({
    name: '横跨两屏但每屏都没盖满 → 不算全屏',
    pass: across.fullscreen === false,
    got: `覆盖 ${across.coverage}`,
  })

  // 负坐标（无边框窗口从 -8,-8 开始）仍要判成满屏
  const neg = judgeFullscreen(
    { left: -8, top: -8, right: 2552, bottom: 1432, width: 2560, height: 1440 },
    dualScreens,
  )
  cases.push({
    name: '负坐标的无边框窗口仍算全屏',
    pass: neg.fullscreen === true,
    got: `覆盖 ${neg.coverage}`,
  })

  // 真机同形状：窗口 (-8,-8) 到 (2568,1400)，2560x1440 的主屏
  const real = judgeFullscreen(
    { left: -8, top: -8, right: 2568, bottom: 1400, width: 2576, height: 1408 },
    dualScreens,
  )
  cases.push({
    name: '真机形状（-8,-8 / 2576x1408）判为全屏',
    pass: real.fullscreen === true && real.index === 0,
    got: `覆盖 ${real.coverage}`,
  })

  // 屏幕尺寸不一样且副屏在左边（x 为负）
  const leftScreen = [
    { x: -1920, y: 0, width: 1920, height: 1080 },
    { x: 0, y: 0, width: 2560, height: 1440 },
  ]
  const onLeft = judgeFullscreen(
    { left: -1920, top: 0, right: 0, bottom: 1080, width: 1920, height: 1080 },
    leftScreen,
  )
  cases.push({
    name: '副屏在主屏左边（负 x）也能判',
    pass: onLeft.fullscreen === true && onLeft.index === 0,
    got: `index=${onLeft.index}`,
  })

  // 游戏名里带空格的也能命中
  const sp = check({ probe: { appName: 'Delta Force Launcher' } })
  cases.push({ name: '带空格游戏名命中', pass: sp.data.busy === true })

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
