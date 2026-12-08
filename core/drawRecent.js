/**
 * 最近一次画图请求（每个会话一份）——给「重画 / 再来一张 / #重画」用。
 *
 * 为什么单独一个模块：脑子里（core/mind.js）和命令层（core/commands.js）
 * 都要读它，而 mind 和 commands 互相依赖会成环。放这里两边都能 import，
 * 又不违反「core 不静态依赖 capability」那条规矩。
 *
 * 只记内存：进程重启就丢。故意的——重画的语义是「刚才那张」，
 * 隔天再"重画"本来就该让用户重说；也避免把提示词落盘变成隐私问题。
 */
const TTL_MS = 6 * 60 * 60 * 1000
const MAX = 64

/** 「重画 / 再来一张」这类说法（整句匹配，避免把「再画个猫」当重画）。 */
export const REDRAW_RE =
  /^(?:帮我|给我|再)?\s*(再画一次|再画一张|再来一张|再来一版|重画一张|重画|重来一张|换一版|重画吧)\s*[。！!.\s]*$/

/** @type {Map<string, {text:string, target:string, at:number}>} */
const recent = new Map()

/**
 * 记一条最近画图请求。
 * @param {string} scope 会话（group:xxx / dm:xxx）
 * @param {{text:string, target?:string}} spec 用户原话 + 画风目标
 */
export function rememberDraw(scope, spec) {
  const key = String(scope ?? '')
  const text = String(spec?.text ?? '').trim()
  if (!key || !text) return
  if (recent.size >= MAX) {
    const oldest = recent.keys().next().value
    if (oldest !== undefined) recent.delete(oldest)
  }
  recent.set(key, { text, target: String(spec?.target ?? 'none'), at: Date.now() })
}

/**
 * 取这个会话最近一次画图请求。
 * @param {string} scope
 * @param {number} [now] 测试用时钟
 * @returns {{text:string, target:string, at:number}|null}
 */
export function recallDraw(scope, now = Date.now()) {
  const hit = recent.get(String(scope ?? ''))
  if (!hit) return null
  if (now - hit.at > TTL_MS) {
    recent.delete(String(scope ?? ''))
    return null
  }
  return { ...hit }
}

/**
 * 清空重画记录：给 scope 就只清这一个会话，不给就全清（自检用）。
 * @param {string} [scope]
 * @returns {number} 清掉几条
 */
export function clearDraws(scope) {
  const key = String(scope ?? '').trim()
  if (!key) {
    const n = recent.size
    recent.clear()
    return n
  }
  return recent.delete(key) ? 1 : 0
}

/** 只是问「是不是重画说法」 */
export function isRedrawAsk(text) {
  return REDRAW_RE.test(String(text ?? '').trim())
}

/**
 * 「重画」入口：这句话是重画说法 *而且* 有可复用的上一张时，返回那份 spec；否则 null。
 * @param {string} scope
 * @param {string} text 用户原话
 * @param {number} [now]
 */
export function redrawSpec(scope, text, now = Date.now()) {
  if (!REDRAW_RE.test(String(text ?? '').trim())) return null
  return recallDraw(scope, now)
}

export function selfTest() {
  const cases = []
  const c = (name, pass, got) => cases.push({ name, pass: Boolean(pass), got })

  clearDraws()
  rememberDraw('g1', { text: '画一个猫娘，白丝', target: 'none' })
  const a = recallDraw('g1')
  c('记下上一次画图请求', a?.text === '画一个猫娘，白丝', JSON.stringify(a))
  c('别的会话读不到', recallDraw('g2') === null)
  c('超时（6 小时）后不再重画', recallDraw('g1', Date.now() + 7 * 3600 * 1000) === null)
  rememberDraw('g3', { text: '画一个猫娘' })
  rememberDraw('g3', { text: '   ' })
  c('空描述不覆盖', recallDraw('g3')?.text === '画一个猫娘')

  rememberDraw('g4', { text: '2K 画一只白猫' })
  c('「重画一张」取到上一张', redrawSpec('g4', '重画一张')?.text === '2K 画一只白猫')
  c('「再来一张」也认', redrawSpec('g4', '再来一张')?.text === '2K 画一只白猫')
  c('「再画个猫」不是重画', redrawSpec('g4', '再画个猫') === null)
  c('没画过时重画给 null', redrawSpec('g5', '重画一张') === null)

  return { ok: cases.every((x) => x.pass), cases, count: cases.length }
}
