/**
 * 术语字典：唯一来源。
 *
 * 规矩：页面里不许出现裸 candidate / primary / dropped。
 * 全部从这里取中文。旧库就是因为各写各的，界面上一片裸英文。
 *
 * 键必须与 core/traits.js 的真实 status 取值**完全一致**。
 * 旧文档（ui-spec-2026-11-04-v2）写的是 tentative/durable/retired/
 * superseded/unsettled —— 那五个词在本项目里一个都不存在，
 * 照抄的话面板第一天就会显示不存在的状态。这条被检查脚本盯着。
 */

export const TERMS = Object.freeze({
  // 人格状态（对齐 core/traits.js: candidate | primary | dropped）
  candidate: '观察中',
  primary: '已固化',
  dropped: '已淘汰',

  // 通道
  onebot: 'QQ 通道',
  qq: 'QQ',
})

/**
 * 取一个术语的中文。查不到就原样返回，并在开发模式下提醒。
 * 不 throw：术语缺失不该让页面白屏。
 *
 * @param {string} key
 * @returns {string}
 */
export function t(key) {
  const k = String(key ?? '')
  if (!k) return ''
  const hit = TERMS[k]
  if (hit !== undefined) return hit
  // 查不到：返回原词而不是空，至少还能看出是什么
  if (typeof console !== 'undefined' && console.warn) {
    console.warn(`[terms] 没有收录的术语：${k}`)
  }
  return k
}

/**
 * 术语是否已收录。给自检用。
 * @param {string} key
 */
export function has(key) {
  return Object.prototype.hasOwnProperty.call(TERMS, String(key ?? ''))
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []
  const push = (name, pass, got) => cases.push({ name, pass, got })

  push('已知术语能翻译', t('primary') === '已固化', t('primary'))
  push('三个状态都有中文', ['candidate', 'primary', 'dropped'].every((k) => has(k)))

  // 幽灵状态不许存在
  const ghosts = ['tentative', 'durable', 'retired', 'superseded', 'unsettled']
  const present = ghosts.filter((g) => has(g))
  push('没有旧文档的幽灵状态', present.length === 0, present.join(','))

  // 查不到时返回原词，不返回空（返回空会让界面出现「空白项」，比显英文还难查）
  // 关掉 warn 免得自检刷屏：这条是要验证「未知词不返回空」，必然会触发一次 warn
  const origWarn = console.warn
  console.warn = () => {}
  const unknown = t('nonexistent_xyz')
  console.warn = origWarn
  push('未知术语返回原词', unknown === 'nonexistent_xyz', unknown)

  // 空输入返回空串，不返回 undefined
  push('空输入返回空串', t('') === '', String(t('')))

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
