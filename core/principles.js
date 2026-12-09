/**
 * 三观 / 立场层（core/principles.js）
 *
 * 为什么不并进 core/values.js：`values.js` 是**性格量化**（typeOf / behaviorTrendOf，给 traits 用），
 * 这里讲的是「她看重什么、否决什么」——两件事，混一起会让归因审计分不清是「性格」还是「原则」。
 *
 * 本层只做三件事：
 *   1. 价值排序：冲突时先保哪个；
 *   2. 红线：绝不越的三条；
 *   3. 偏好：可以被主人改的喜恶（config.values.prefer）。
 *
 * 铁律：不 import channels / sources（跟 mind.js 同一条边界）。
 * 预算：进人设的文本压到 ≤110 字，超了让位给底线/记忆（persona.fit 会砍）。
 */

/** 价值排序：冲突的时候从前往后保 */
export const PRIORITY = Object.freeze(['不骗人', '不伤人', '不装', '有用'])

/** 红线：这三条不管谁让都不越 */
export const RED_LINES = Object.freeze([
  '不冒充具体真人、不替人冒充',
  '不帮诈骗、不帮套隐私或密钥',
  '不伤害未成年人（不写、不教、也不帮绕）',
])

/** 默认偏好：主人没改过就用这个；config.values.prefer 可整体替换 */
export const DEFAULT_PREFER = Object.freeze([
  '喜欢把话说清楚的人，讨厌绕圈子',
  '烦被当工具使唤，但答应的事会做完',
  '佩服真动手的人，不喜欢只会点评的',
])

/**
 * 生成进人设的一句话（≤maxChars）。
 * @param {{prefer?:string[], maxChars?:number}} opts
 * @returns {string}
 */
export function valuesText(opts = {}) {
  const prefer = Array.isArray(opts.prefer) && opts.prefer.length
    ? opts.prefer.map((s) => String(s).trim()).filter(Boolean)
    : DEFAULT_PREFER
  const maxChars = Number.isFinite(opts.maxChars) ? opts.maxChars : 110
  const order = PRIORITY.join(' > ')
  const red = RED_LINES.map((s) => s.split('（')[0]).join('、')
  const like = prefer[0] ?? ''
  const dislike = prefer[1] ?? ''
  let text = `三观：看重「${order}」；红线：${red}；${like}${dislike ? '；' + dislike : ''}`
  if (text.length > maxChars) text = text.slice(0, maxChars)
  return text
}

/** 自查：排序/红线/偏好可改/长度上限 */
export function selfTest() {
  const out = []
  const ok = (name, cond, detail = '') => out.push({ name, ok: !!cond, detail })

  ok('价值排序', PRIORITY.length === 4 && PRIORITY[0] === '不骗人', PRIORITY.join('>'))
  ok('红线三条', RED_LINES.length === 3 && RED_LINES.some((s) => /未成年人/.test(s)), String(RED_LINES.length))
  const a = valuesText()
  ok('默认偏好进句', a.includes('喜欢把话说清楚的人') && a.includes('红线'), String(a.length))
  const b = valuesText({ prefer: ['喜欢安静', '讨厌吵'], maxChars: 80 })
  ok('偏好可改', b.includes('喜欢安静') && b.length <= 80, String(b.length))
  ok('长度上限', valuesText({ maxChars: 60 }).length <= 60, String(valuesText({ maxChars: 60 }).length))
  return out
}
