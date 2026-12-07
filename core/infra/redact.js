/**
 * 脱敏：凭据 / 路径 / 私聊内容 三类。
 *
 * 两处都要用：
 *   · 审计落盘前（audit.js 调 redact）
 *   · 她要发出去的话（reply 出口再调一次，防止她把配置念出来）
 *
 * 原则：宁可多脱，不可漏脱。
 */

import { sceneOf } from '../event.js'

/** 凭据类键名（大小写不敏感） */
const CRED_KEYS = [
  'apikey', 'api_key', 'token', 'access_token', 'refresh_token',
  'appsecret', 'app_secret', 'secret', 'password', 'passwd', 'pwd',
  'cookie', 'sessdata', 'bili_jct', 'authorization', 'bearer',
  'privatekey', 'private_key', 'sessionkey', 'session_key',
]

/** 值形态像凭据的（出现即遮） */
const VALUE_PATTERNS = [
  // sk-xxxx / ghp_xxxx / Bearer xxxx
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, '[凭据已隐藏]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[凭据已隐藏]'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi, 'Bearer [凭据已隐藏]'],
  // 纯长十六进制串（32+）
  [/\b[0-9a-f]{32,}\b/gi, '[凭据已隐藏]'],
  // 形如 key=value 的敏感赋值
  [/\b([a-z_]*(?:api[_-]?key|secret|token|password|sessdata))\s*[=:]\s*["']?([^\s"',;}]{6,})["']?/gi,
    (m, k) => `${k}=[凭据已隐藏]`],
]

/** 绝对路径（含 Windows 盘符与 Unix home） */
const PATH_PATTERNS = [
  // Windows: C:\Users\xxx\... 或带空格的路径
  [/\b[A-Za-z]:\\[^\s"'<>|]*/g, '[路径]'],
  // UNC
  [/\\\\[^\s"'<>|]+/g, '[路径]'],
  // Unix 家目录与常见绝对路径
  [/(?:\/Users|\/home|\/root|\/var|\/etc|\/opt|\/srv)\/[^\s"'<>:]*/g, '[路径]'],
]

/**
 * 脱敏文本。
 * @param {string} text
 * @param {{keepShape?:boolean}} opts keepShape=true 时保留长度信息（日志用）
 */
export function redactText(text, opts = {}) {
  if (typeof text !== 'string' || !text) return text
  let out = text

  for (const [re, rep] of VALUE_PATTERNS) {
    out = out.replace(re, typeof rep === 'function' ? rep : rep)
  }
  for (const [re, rep] of PATH_PATTERNS) {
    out = out.replace(re, rep)
  }
  return out
}

/** 键名看着像凭据，就整个遮掉 */
export function isCredKey(key) {
  const k = String(key ?? '').toLowerCase().replace(/[-.]/g, '_')
  return CRED_KEYS.some((c) => k === c || k.endsWith('_' + c) || k.includes(c))
}

/**
 * 深度脱敏任意值。对象/数组递归；字符串走 redactText。
 * @param {any} value
 * @param {{hash?: (s:string)=>string}} opts
 */
export function redact(value, opts = {}) {
  if (value == null) return value
  if (typeof value === 'string') return redactText(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((v) => redact(v, opts))
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (isCredKey(k)) {
        out[k] = '[凭据已隐藏]'
      } else {
        out[k] = redact(v, opts)
      }
    }
    return out
  }
  return String(value)
}

/**
 * 私聊内容：日志里不记原话，只记长度 + 哈希前缀。
 * @param {string} text
 * @returns {{len:number, hash:string}}
 */
export function digestPrivate(text) {
  const s = String(text ?? '')
  // 轻量 FNV-1a，够用来去重/对齐，不需要抗碰撞
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return { len: s.length, hash: h.toString(16).padStart(8, '0').slice(0, 8) }
}

/**
 * 私聊场景下的记法：不记原话，只记摘要。
 * @param {string} text
 * @param {string} scope
 */
export function privateRecord(text, scope) {
  const isDm = sceneOf(scope) === 'c2c'
  if (!isDm) return { text: redactText(text) }
  return digestPrivate(text)
}

/** 出口脱敏：她要发出去的话，含凭据就替换 */
export function redactOutbound(text, cfg) {
  if (cfg?.priv?.redactOutbound === false) return text
  return redactText(text)
}

/** 自检：三类各造一个样本，确认都被挡住 */
export function selfTest() {
  const samples = [
    { in: 'apiKey=sk-abcdefghijklmnopqrstuvwxyz123456', tag: '凭据' },
    // 用中性样本，不写死具体用户名/路径（2026-12-06 清理）
    { in: 'C:\\Users\\username\\.dsh\\storages\\dsh-identity\\settings.json', tag: '路径' },
    { in: '/home/user/secret/config.json', tag: '路径' },
    { in: 'Bearer eyJhbGciOiJIUzI1NiJ9abcdefghij', tag: '凭据' },
  ]
  const results = samples.map((s) => ({
    tag: s.tag,
    before: s.in,
    after: redactText(s.in),
    blocked: redactText(s.in) !== s.in,
  }))
  return { ok: results.every((r) => r.blocked), results }
}
