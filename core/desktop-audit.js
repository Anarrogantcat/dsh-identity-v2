/**
 * 电脑操控的动作审计：开 full 之后必须知道她点了什么、敲了什么。
 *
 * 隐私边界：
 *   · 只记「意图」，不记内容 —— 敲字只记长度和目的地，不记打了什么
 *   · 截图只记尺寸，不存图
 *   · 密码/凭据类输入整个动作拒绝记录细节
 *   · 记录保留 7 天，自动滚掉
 */
import { audit } from './infra/audit.js'

const SECRET_TARGET = /(password|passwd|密码|pwd|token|secret|key|验证码|otp)/i
const SECRET_APP = /(1password|keepass|bitwarden|lastpass|vault|钱包|bank|支付)/i

/** 一次桌面动作的可审计摘要（不含敏感内容） */
export function summarizeAction(name, args) {
  const n = String(name || '')
  const a = args && typeof args === 'object' ? args : {}

  // 键盘输入：只记长度和是否敏感，绝不记原文
  if (/type_text|set_value|keypress/.test(n)) {
    const text = String(a.text ?? a.value ?? '')
    const target = String(a.windowTitle ?? a.processId ?? '')
    const sensitive = SECRET_TARGET.test(target) || SECRET_TARGET.test(text.slice(0, 40))
    return {
      kind: 'input',
      chars: text.length,
      keys: Array.isArray(a.keys) ? a.keys.length : 0,
      target: target.slice(0, 40),
      sensitive,          // 敏感输入只留这个布尔，别的都丢
      redacted: sensitive,
    }
  }

  // 点击 / 拖动：只记坐标和元素 id，不记页面内容
  if (/click|double_click|drag|move/.test(n)) {
    return {
      kind: 'pointer',
      x: Number(a.x ?? 0) || 0,
      y: Number(a.y ?? 0) || 0,
      elementId: String(a.elementId ?? '').slice(0, 30),
      window: String(a.windowTitle ?? '').slice(0, 40),
      app: SECRET_APP.test(String(a.windowTitle ?? '')) ? '[敏感应用]' : '',
    }
  }

  // 截图 / OCR：只记结果规模
  if (/screenshot|ocr|accessibility/.test(n)) {
    return { kind: 'read', bytes: Number(a.maxBytes ?? 0), nodes: Number(a.maxNodes ?? 0) }
  }

  // 启动程序：记程序名，不记参数（参数可能含路径/凭据）
  if (/launch_app/.test(n)) {
    const t = String(a.target ?? '')
    return {
      kind: 'launch',
      target: SECRET_APP.test(t) ? '[敏感应用]' : t.slice(0, 60),
      argsDropped: Boolean(a.arguments),   // 有参数就说明丢了，标记一下
    }
  }

  return { kind: 'other', name: n.slice(0, 30) }
}

/** 记录一次桌面动作 */
// gate:deferred: 桌面操控能力尚未建（阶段 1）
export function logDesktopAction(peer, name, args, result) {
  try {
    const s = summarizeAction(name, args)
    audit('desktop.act', {
      peer: String(peer || '').slice(0, 12),
      tool: String(name || '').slice(0, 40),
      ...s,
      ok: result?.ok !== false,
      // 失败时记错误码，不记错误原文（可能带路径）
      code: result?.ok === false ? String(result?.code || result?.error || '').slice(0, 40) : '',
    })
  } catch { /* 记不上不影响动作 */ }
}
