/**
 * 配置：内置默认 + config.json 覆盖 + mtime 热加载。
 *
 * 规则：
 *   · 从 <data>/config.json 读，不存在则用内置默认
 *   · 每次 loadConfig() 前检查 mtime，变了就重读（不用重启）
 *   · 配置项必须写进文档（本文件 DEFAULTS 就是文档），不许散落代码里
 *   · 不合法取值一律回落到默认，并记 config.invalid
 *
 * 注意：热加载归这里，version 归 store。两件事不要混。
 */
import { dataPath, readJson, mtimeOf, writeJsonNow } from './store.js'
import { enqueue } from './writequeue.js'

/** 内置默认。改这里等于改文档。 */
export const DEFAULTS = Object.freeze({
  llm: {
    provider: 'workbuddy',
    model: 'deepseek-v4.1-flash',
    // 宿主真实枚举只有四档：off / low / high / max（2026-12-04 从 app.asar 查到）
    chatEffort: 'high',
    taskEffort: 'high',
    visionEffort: 'high',
    moodEffort: 'low',
    translateEffort: 'low',
    maxTokens: 1200,
    timeoutMs: 15000,
  },
  mood: {
    // 七情半衰（小时）：正面留得短，负面留得长
    halfLifeHours: { joy: 12, anger: 24, sorrow: 24, fear: 24, love: 12, disgust: 24, desire: 12 },
    eventCap: 0.15, // 单次事件增量上限
    repeatDecay: 0.7, // 同类连续触发，增量 ×0.7^n
    apologyDiscount: 0.3, // 道歉让 anger/sorrow 降 30%
    baseline: 0.3, // 冷启动基线
  },
  memory: {
    maxItems: 1200,
    pruneTo: 1100, // 淘汰时留 100 缓冲
    baseHalfLifeDays: 30,
    emotionHalfLifeDays: 7,
    dormantAfterDays: 90,
    protectImportance: 0.8, // importance 超过它且有 about 的不淘汰
    protectNewDays: 30,
  },
  traits: {
    durableCap: 12, // UI 进度条 durable/12 的上限
    minConfidence: 0.6,
    minTraitLen: 6,
    minQuoteLen: 4,
    dropBelowRaw: 0.15,
    durableEvidence: 3,
    durableDistinctDays: 2,
    reviewWindowHours: [24, 72],
    reviewSampleSize: [3, 5],
  },
  promise: {
    overdueDays: 3,
    maxOpen: 50,
  },
  priv: {
    redactOutbound: true,
    auditDays: 7, // 审计保留天数（旧库是 30，这里按方案 §3.6.4 改 7）
  },
  persona: {
    maxChars: 1400,
    // 底线段先扣，不参与截断
    floorReserve: 400,
    traitsDurableMax: 12,
    traitsTentativeMin: 3,
    traitsTentativeMax: 5,
    scenes: ['group', 'c2c', 'web'],
  },
  roles: {
    owners: [], // 主人 id 白名单，只能人填，不许模型猜
  },
  scheduler: {
    catchUpEnabled: true,
    maxCatchUpPerTick: 1,
  },
  transport: {
    enabled: ['qq'], // 阶段 6 才真正用
    qq: {
      // OneBot v11 正向/反向 WebSocket。NapCat 默认 3001 反向、3000 HTTP。
      url: '', // 例：ws://127.0.0.1:3001 —— 空表示不连
      accessToken: '', // 空表示不校验（本机部署常见）
      selfId: '', // 她的 QQ 号，用来判断 @ 与自发消息
      reconnectMs: 5000,
      heartbeatMs: 30000,
      // 断线期间最多缓冲多少条，超出丢最旧（防止重启后一次性刷屏）
      maxBacklog: 200,
    },
  },
  // 重任务（生图、批量跑）的运行窗口：这些时段内不做
  work: {
    busyGuard: true, // 开关
    // 判定「在忙」的依据（全部来自 sources，不绑通道）
    pauseWhenFullscreen: true, // 前台是全屏应用
    pauseWhenGameRunning: true, // 前台进程命中游戏名单
    // 自定义游戏进程名（小写，含即可）
    gameProcesses: [],
    // 全屏判定时不误伤这些（视频播放器、浏览器全屏）
    allowFullscreen: ['chrome', 'msedge', 'firefox', 'vlc', 'potplayer', 'mpv'],
    // 检测不过时是「延后」还是「丢弃」
    onBusy: 'defer', // defer | drop
    maxDeferMs: 600000, // 最多延后 10 分钟，超了就放弃并说明
  },
})

/** 把 a 深合并到 base 上（只合并 plain object） */
function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base
  const out = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v)
    } else if (v !== undefined) {
      out[k] = v
    }
  }
  return out
}

let cached = null
let cachedMtime = -1
let loadErrors = 0

/** 配置文件的绝对路径 */
export function configPath() {
  return dataPath('config.json')
}

/**
 * 读配置（带 mtime 热加载）。
 * @param {{force?:boolean}} opts
 * @returns {Promise<object>} 合并后的配置，永不抛
 */
export async function loadConfig(opts = {}) {
  const file = configPath()
  const mt = await mtimeOf(file)

  if (!opts.force && cached && mt === cachedMtime) return cached

  if (mt === 0) {
    // 文件不存在：用默认，不写盘（首次访问由 selfcheck 决定要不要落盘）
    cached = structuredClone(DEFAULTS)
    cachedMtime = 0
    return cached
  }

  const { data, corrupt } = await readJson(file, null)
  if (corrupt || !data || typeof data !== 'object') {
    loadErrors++
    // 损坏时用默认，不覆盖用户文件（留给人工看）
    cached = structuredClone(DEFAULTS)
    cachedMtime = mt
    return cached
  }

  cached = deepMerge(structuredClone(DEFAULTS), data)
  cachedMtime = mt
  return cached
}

/** 同步取上次加载的配置（未加载过则返回默认）。给不方便 await 的地方用。 */
export function peekConfig() {
  return cached ?? structuredClone(DEFAULTS)
}

/** 写配置（局部合并）。走写队列保证原子。 */
export async function saveConfig(patch) {
  const file = configPath()
  const cur = await loadConfig({ force: true })
  const next = deepMerge(structuredClone(cur), patch ?? {})
  const r = await enqueue(file, () => writeJsonNow(file, next))
  if (r.ok) {
    cached = next
    cachedMtime = await mtimeOf(file)
  }
  return r
}

/** 配置是否需要落盘（首次冷启动用） */
export async function ensureConfigFile() {
  const file = configPath()
  const mt = await mtimeOf(file)
  if (mt > 0) return { ok: true, created: false }
  const defaults = structuredClone(DEFAULTS)
  const r = await enqueue(file, () => writeJsonNow(file, defaults))
  return { ...r, created: r.ok }
}

/** 诊断 */
export function configStats() {
  return { cached: Boolean(cached), mtime: cachedMtime, loadErrors }
}

/** 测试隔离 */
export function resetConfigCache() {
  cached = null
  cachedMtime = -1
  loadErrors = 0
}
