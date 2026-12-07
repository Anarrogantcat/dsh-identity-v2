/**
 * 发图面的白名单：哪些目录下的文件允许落盘/外发。
 *
 * 为什么要它：
 *   生图落盘有 outDir，而发图走的是通道（qq-link 能按本地路径发文件）。
 *   不设根的话，「配置被改到 D:\临时\某处」也会照发 —— 那是主人自己都没意识到的泄露面。
 *   所以落盘前先问一句：这个目录在 privacy.fileRoots 里吗？
 *
 * 规范（v12 §8.11 / O-11）：
 *   - outDir 必须登记进 privacy.fileRoots，否则拒发；
 *   - fileRoots 是**发送面**白名单，与「群/私聊白名单」（core/gate.js）是两回事，别混。
 *
 * 不做什么：
 *   - 不做加密、不做权限位检查（那是宿主/操作系统的活）；
 *   - 不展开 `~` 之外的花样（`~` 只在路径开头替换成 home）。
 */

import os from 'node:os'
import path from 'node:path'

/**
 * 把配置里的一条根路径规整成绝对路径。
 * @param {string} p
 * @returns {string}
 */
export function normalizeRoot(p) {
  if (typeof p !== 'string' || !p.trim()) return ''
  let s = p.trim().replace(/[\\/]+$/, '')
  if (s === '~') s = os.homedir()
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(2))
  // Windows 上大小写不敏感：统一小写比较（path.normalize 后再转）
  return path.normalize(s)
}

/**
 * 配置里的全部根（去空、去重、规整）。
 * @param {object} cfg
 * @returns {string[]}
 */
export function rootsOf(cfg) {
  const raw = cfg?.privacy?.fileRoots
  if (!Array.isArray(raw)) return []
  const out = []
  for (const r of raw) {
    const n = normalizeRoot(r)
    if (n && !out.includes(n)) out.push(n)
  }
  return out
}

/**
 * 目录/文件是否落在某个根下面（含根本身）。
 * @param {string} p 目录或文件路径
 * @param {object} cfg
 * @returns {boolean}
 */
export function isAllowed(p, cfg) {
  const target = normalizeRoot(p)
  if (!target) return false
  if (process.platform === 'win32') {
    const t = target.toLowerCase()
    return rootsOf(cfg).some((r) => {
      const root = r.toLowerCase()
      return t === root || t.startsWith(root + path.sep)
    })
  }
  return rootsOf(cfg).some((r) => target === r || target.startsWith(r + path.sep))
}

/**
 * 检查一个目录能不能当落盘目录。
 *
 * @param {string} dir
 * @param {object} cfg
 * @returns {{ok:boolean, code?:string, error?:string}}
 */
export function checkRoot(dir, cfg) {
  const root = normalizeRoot(dir)
  if (!root) return { ok: false, code: 'privacy', error: '没给落盘目录' }
  // 显式关掉自动登记时，只认配置里已经写好的根
  if (isAllowed(root, cfg)) return { ok: true }
  const auto = cfg?.privacy?.autoRegister !== false
  if (auto) return { ok: true, registered: false }
  return {
    ok: false,
    code: 'privacy',
    error: `落盘目录不在 privacy.fileRoots 里：${root}（要存图就在配置里加上这个根）`,
  }
}

/**
 * 把目录登记进 roots（原地改 cfg 的运行期副本；持久化由调用方负责）。
 * 返回是否发生变更。
 *
 * @param {object} cfg
 * @param {string} dir
 * @returns {boolean}
 */
export function registerRoot(cfg, dir) {
  const n = normalizeRoot(dir)
  if (!n) return false
  if (!cfg.privacy || typeof cfg.privacy !== 'object') cfg.privacy = { fileRoots: [] }
  if (!Array.isArray(cfg.privacy.fileRoots)) cfg.privacy.fileRoots = []
  if (isAllowed(n, cfg)) return false
  cfg.privacy.fileRoots.push(n)
  return true
}
