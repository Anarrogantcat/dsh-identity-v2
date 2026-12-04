/**
 * 进度条：全站唯一实现。
 *
 * 三档粗细（主条 8px / 细条 4px / 分段条），都吃宿主的 --dsw-alias-* 语义色，
 * 不自定义颜色 —— 宿主切深浅主题时跟着变，不需要我们写两套。
 *
 * 四个必须处理的边界（旧方案和旧代码都漏了）：
 *   ① 分母为 0   → 显示「暂无」，不是 0%，更不是 NaN
 *   ② 负值       → 钳到 0
 *   ③ 超上限     → 条钳到 100%，但文字显示真值并标红
 *   ④ 刷新       → 不从 0 重播动画
 *
 * 第①条实际会碰到：承诺表刚清空时就是 0/0。
 */

/** 三档 */
export const TONE = Object.freeze({
  main: 'main', // 8px
  thin: 'thin', // 4px
  segment: 'segment', // 4px 分段
})

/** 语义档位阈值 */
export const WARN_AT = 0.7
export const DANGER_AT = 0.9

/**
 * 算出该怎么画。
 *
 * 纯函数：不碰 DOM，好测。
 *
 * @param {{
 *   value:number,
 *   max:number,
 *   tone?:string,
 *   invert?:boolean,    反向填充（冷却倒计时用）
 *   unit?:string,
 * }} input
 * @returns {{
 *   ok:boolean,
 *   percent:number,     0..100，已钳制
 *   label:string,       右侧文字
 *   level:'normal'|'warn'|'danger'|'empty',
 *   over:boolean,       是否超上限（文字要标红）
 *   empty:boolean,      分母为 0
 * }}
 */
export function computeBar(input = {}) {
  const rawValue = Number(input.value)
  const rawMax = Number(input.max)
  const tone = input.tone ?? TONE.main

  // ① 分母为 0 / 非法 → 空态。不显示 0%，因为 0% 会被读成「一点都没有」，
  //    而真实含义是「还没有数据」，两件事。
  if (!Number.isFinite(rawMax) || rawMax <= 0) {
    return {
      ok: true,
      percent: 0,
      label: '暂无',
      level: 'empty',
      over: false,
      empty: true,
      tone,
    }
  }

  // ② 负值钳到 0
  const value = Number.isFinite(rawValue) ? Math.max(0, rawValue) : 0

  // ③ 超上限：条只画到 100%，但文字给真值
  const over = value > rawMax
  const ratio = value / rawMax
  const percent = Math.round(Math.max(0, Math.min(1, ratio)) * 100)

  const level = ratio >= DANGER_AT ? 'danger' : ratio >= WARN_AT ? 'warn' : 'normal'

  return {
    ok: true,
    percent,
    // 超上限时文字显示真值：画到顶了但实际更多，这个信息不能丢
    label: over ? `${value} / ${rawMax}` : `${percent}%`,
    level,
    over,
    empty: false,
    tone,
  }
}

/** 档位 → 高度（px） */
export function toneHeight(tone) {
  if (tone === TONE.main) return 8
  if (tone === TONE.thin) return 4
  if (tone === TONE.segment) return 4
  return 4
}

/**
 * 档位 → CSS 变量名（只用宿主 token）。
 * 不返回 hex：返回 hex 就等于自定义颜色了。
 */
export function toneColorVar(level) {
  if (level === 'danger') return '--dsw-alias-state-error-primary'
  if (level === 'warn') return '--dsw-alias-state-warn-primary'
  if (level === 'empty') return '--dsw-alias-bg-layer-2'
  return '--dsw-alias-brand-primary'
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []
  const push = (name, pass, got) => cases.push({ name, pass, got })

  /* ---- ① 分母为 0 ---- */
  const zero = computeBar({ value: 3, max: 0 })
  push('分母为 0 显示「暂无」而不是 0%', zero.label === '暂无', zero.label)
  push('分母为 0 不出 NaN', !/NaN/.test(zero.label), zero.label)
  push('分母为 0 标记为空态', zero.empty === true)
  // max 是 NaN / undefined / 负数，一样当空态
  push('max 是 NaN 也当空态', computeBar({ value: 1, max: NaN }).label === '暂无')
  push('max 是负数也当空态', computeBar({ value: 1, max: -5 }).label === '暂无')

  /* ---- ② 负值 ---- */
  const neg = computeBar({ value: -10, max: 100 })
  push('负值钳到 0', neg.percent === 0, String(neg.percent))
  push('负值不出负数百分比', neg.percent >= 0)

  /* ---- ③ 超上限 ---- */
  const over = computeBar({ value: 150, max: 100 })
  push('超上限时条钳到 100%', over.percent === 100, String(over.percent))
  push('超上限时标记 over', over.over === true)
  // 关键：文字要显示真值，不能只显示 100%
  push('超上限时文字显示真值', over.label === '150 / 100', over.label)
  push('超上限是危险档', over.level === 'danger', over.level)

  /* ---- 正常值 ---- */
  const half = computeBar({ value: 50, max: 100 })
  push('一半算 50%', half.percent === 50 && half.label === '50%', half.label)
  push('50% 是正常档', half.level === 'normal', half.level)

  const warn = computeBar({ value: 75, max: 100 })
  push('75% 进警告档', warn.level === 'warn', warn.level)

  const danger = computeBar({ value: 95, max: 100 })
  push('95% 进危险档', danger.level === 'danger', danger.level)

  // 边界正好踩线
  push('正好 70% 进警告', computeBar({ value: 70, max: 100 }).level === 'warn')
  push('正好 90% 进危险', computeBar({ value: 90, max: 100 }).level === 'danger')

  /* ---- 三档高度 ---- */
  push('主条 8px', toneHeight(TONE.main) === 8)
  push('细条 4px', toneHeight(TONE.thin) === 4)
  push('分段条 4px', toneHeight(TONE.segment) === 4)

  /* ---- 颜色只用宿主变量 ---- */
  const vars = ['normal', 'warn', 'danger', 'empty'].map((l) => toneColorVar(l))
  push('颜色全部是宿主 token', vars.every((v) => v.startsWith('--dsw-')), vars.join(','))
  push('颜色里没有 hex', !vars.some((v) => /#[0-9a-f]{3,8}/i.test(v)))

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
