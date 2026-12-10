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
    // 显卡占用阈值（%）：超过它就算「有人在高负载用卡」
    gpuThreshold: DEFAULT_GPU_THRESHOLD,
    // 额外要忽略的进程名片段
    gpuIgnore: [],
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

  // 2026-12-10：只认「显卡被高占用」。有 GPU 数据就以它为准，
  // 不再因为「前台全屏」误判（全屏看视频不算忙）。
  if (Array.isArray(p.gpu)) {
    const g = judgeGpu(p.gpu, { threshold: cfg.gpuThreshold, ignore: cfg.gpuIgnore })
    return { ok: true, data: g }
  }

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
 * 只按「显卡被谁高占用」判断忙闲（2026-12-10 主人要求）。
 *
 * 为什么不看前台全屏了：
 *   全屏看视频、全屏浏览器都被当成「在玩」—— 误伤太大。真正该让开的是
 *   那些把 3D 引擎跑满的进程（游戏、渲染器），所以只看 GPU 3D 引擎占用。
 *
 * 数据来源：Windows 性能计数器 Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine。
 *   Name 形如 pid_1234_luid_0x.._phys_0_eng_0_engtype_3D，利用率是百分比。
 *   一个进程可能有多条同类型引擎记录，按 pid 求和。
 *   不用 Get-Counter 的英文路径：中文系统上计数器名会被本地化，路径直接查不到。
 *
 * 自身的出图栈（python/ComfyUI/node）要排除：否则一边画图一边判自己「在忙」，
 * 永远排不上。
 */
export const DEFAULT_GPU_THRESHOLD = 45

/** 自己的生图/宿主进程：它们占显卡是本职，不算「在忙」 */
const OWN_GPU_PROCS = /^(python|pythonw|node|dsh|deepseek|electron|comfy|comfyui)/i

/**
 * 从 GPU 占用行里判断忙不忙（纯函数，可测）。
 * @param {Array<{pid?:number,name?:string,util:number}>} rows
 * @param {{threshold?:number, ignore?:string[]}} [opts]
 */
export function judgeGpu(rows, opts = {}) {
  const threshold = Number.isFinite(opts.threshold) ? opts.threshold : DEFAULT_GPU_THRESHOLD
  const ignore = (opts.ignore ?? []).map((x) => String(x).toLowerCase()).filter(Boolean)
  const list = (Array.isArray(rows) ? rows : []).filter((r) => {
    if (!r || !Number.isFinite(Number(r.util))) return false
    const name = String(r.name ?? '').trim()
    if (!name || OWN_GPU_PROCS.test(name)) return false
    if (ignore.some((i) => name.toLowerCase().includes(i))) return false
    return Number(r.util) >= threshold
  })
  if (!list.length) {
    return { busy: false, reason: 'gpu-idle', detail: '显卡没有被高占用' }
  }
  list.sort((a, b) => Number(b.util) - Number(a.util))
  const top = list[0]
  return {
    busy: true,
    reason: 'gpu',
    detail: `显卡被 ${String(top.name)} 占着（${Math.round(Number(top.util))}%）`,
    process: String(top.name),
  }
}

/**
 * Windows 探测：取各进程的 3D 引擎占用。
 * 拿不到就返回 {error}，让 check 走兜底（放行）—— 探测失败不能把功能停掉。
 *
 * @returns {Promise<{gpu?:Array<{pid:number,name:string,util:number}>, error?:string}>}
 */
export async function probeWindows(runner) {
  const run = runner ?? defaultRunner
  try {
    const script = `
$out = @()
try {
  $rows = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction Stop |
    Where-Object { $_.Name -match '_engtype_3D' -and [double]$_.UtilizationPercentage -gt 0 }
  $agg = @{}
  foreach ($r in $rows) {
    if ($r.Name -match 'pid_(\\d+)_') {
      $p = [int]$Matches[1]
      $agg[$p] = [double]($agg[$p]) + [double]$r.UtilizationPercentage
    }
  }
  foreach ($k in $agg.Keys) {
    $proc = Get-Process -Id $k -ErrorAction SilentlyContinue
    $nm = if ($proc) { $proc.ProcessName } else { '' }
    $out += ('G|{0}|{1}|{2}' -f $k, $nm, [math]::Round($agg[$k],1))
  }
} catch { Write-Output ('ERR|' + $_.Exception.Message) }
$out | ForEach-Object { Write-Output $_ }
Write-Output 'DONE'
`.trim()

    const out = String((await run(script, 20000)) ?? '').trim()
    const lines = out.split(/\r?\n/).map((l) => l.trim())
    const err = lines.find((l) => l.startsWith('ERR|'))
    const gpu = []
    for (const line of lines) {
      if (!line.startsWith('G|')) continue
      const [, pid = '', name = '', util = ''] = line.split('|')
      const n = Number(util)
      if (!Number.isFinite(n) || n <= 0) continue
      gpu.push({ pid: Number(pid) || 0, name: String(name).trim(), util: n })
    }
    if (err && !gpu.length) return { error: err.slice(4).slice(0, 120) }
    return { gpu }
  } catch (e) {
    return { error: String(e?.message ?? e).slice(0, 120) }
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
      return { id: 'busyguard', kinds: ['gpu', 'game', 'manual'] }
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

  /* ---------------- 显卡占用（2026-12-10 起主口径） ---------------- */

  // 高占用：别的进程把卡吃到 80% → 忙
  const gpuBusy = check({ probe: { gpu: [{ pid: 9001, name: 'SomeGame', util: 80 }] } })
  cases.push({ name: '显卡高占用判忙', pass: gpuBusy.data.busy === true && gpuBusy.data.reason === 'gpu' })

  // 桌面空闲（dwm 1%-2%）→ 不忙
  const gpuIdle = check({ probe: { gpu: [{ pid: 9002, name: 'dwm', util: 1 }] } })
  cases.push({ name: '桌面空闲不拦', pass: gpuIdle.data.busy === false && gpuIdle.data.reason === 'gpu-idle' })

  // 自己的出图栈（python/ComfyUI）占满卡也不算忙，否则永远排不上
  const ownBusy = check({ probe: { gpu: [{ pid: 9003, name: 'python', util: 100 }] } })
  cases.push({ name: '自己的出图栈不拦自己', pass: ownBusy.data.busy === false })

  // 宿主本身（DeepSeek Harness）的图形占用也算本职
  const hostBusy = check({ probe: { gpu: [{ pid: 9004, name: 'DeepSeek Harness', util: 60 }] } })
  cases.push({ name: '宿主自身占用不拦', pass: hostBusy.data.busy === false })

  // 阈值可调：30% 就拦
  const gpuLow = check({ cfg: { work: { gpuThreshold: 30 } }, probe: { gpu: [{ pid: 9005, name: 'Banana', util: 35 }] } })
  cases.push({ name: '调低阈值后中等占用也拦', pass: gpuLow.data.busy === true })

  // 忽略名单：名字里带 chrome 的（比如网页版游戏）也放过
  const gpuIgn = check({
    cfg: { work: { gpuIgnore: ['chrome'] } },
    probe: { gpu: [{ pid: 9006, name: 'chrome', util: 90 }] },
  })
  cases.push({ name: '忽略名单生效', pass: gpuIgn.data.busy === false })

  // 空数组 = 桌面空闲，不是「没数据」
  const gpuEmpty = check({ probe: { gpu: [] } })
  cases.push({ name: '空 GPU 数组按空闲处理', pass: gpuEmpty.data.busy === false })

  // 畸形行不抛，按空闲处理
  const gpuBad = check({ probe: { gpu: [null, { name: '', util: 90 }, { name: 'x', util: 'abc' }] } })
  cases.push({ name: '畸形 GPU 行不抛', pass: gpuBad.data.busy === false })

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
