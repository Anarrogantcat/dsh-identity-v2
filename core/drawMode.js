/**
 * 画图触发方式：command = 只认显式 # 指令；auto = 兼容旧的自然语言/工具/主动画图。
 *
 * 默认值由 core/infra/config.js 的 DEFAULTS.draw.mode 提供（command）。
 * 这里故意只在显式写了 'command' 时才收紧：测试/宿主经常只传局部 cfg，
 * 没写 mode 的局部对象仍按旧 behavior 走，避免无声改变调用方行为。
 */

export const DRAW_MODES = Object.freeze(['command', 'auto'])

export function drawModeOf(cfg = {}) {
  const raw = cfg?.draw?.mode
  // 配置缺这个键时保留旧调用方的 auto 语义；生产配置经 loadConfig 合并 DEFAULTS，
  // 默认值始终是 command。写了非法值时收紧为 command，不能把坏配置当成全部放行。
  if (raw === undefined || raw === null) return 'auto'
  return raw === 'auto' ? 'auto' : 'command'
}

export function isCommandOnlyDraw(cfg = {}) {
  return drawModeOf(cfg) === 'command'
}

/**
 * 模型实际可用的工具白名单。command 模式摘掉 draw_image（自然语言自画工具），
 * 但保留画图历史/状态/取消/语音等非出图工具。
 */
export function effectiveAllowedTools(cfg = {}) {
  const tools = Array.isArray(cfg?.llm?.allowedTools) ? cfg.llm.allowedTools : []
  return isCommandOnlyDraw(cfg) ? tools.filter((t) => t !== 'draw_image') : tools
}

export function selfTest() {
  const cases = []
  const c = (name, pass) => cases.push({ name, pass: Boolean(pass) })
  c('默认局部对象按旧行为', drawModeOf({}) === 'auto')
  c('显式 command 紧', drawModeOf({ draw: { mode: 'command' } }) === 'command')
  c('显式 auto 放行', drawModeOf({ draw: { mode: 'auto' } }) === 'auto')
  c('非法值收紧为 command', drawModeOf({ draw: { mode: 'garbage' } }) === 'command')
  c('命令模式摘掉 draw_image', !effectiveAllowedTools({ draw: { mode: 'command' }, llm: { allowedTools: ['draw_image', 'remember'] } }).includes('draw_image'))
  c('命令模式保留其他工具', effectiveAllowedTools({ draw: { mode: 'command' }, llm: { allowedTools: ['draw_image', 'remember'] } }).includes('remember'))
  return { ok: cases.every((x) => x.pass), cases, count: cases.length }
}
