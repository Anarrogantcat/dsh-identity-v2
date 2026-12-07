/**
 * 思考强度：把「该想多深」映射成宿主的枚举。
 *
 * 方案 §7.2 的教训：宿主实际只接受 off / low / high / max 四档，
 * 没有 medium，也没有 minimal。
 * 早期方案里写了 medium，实测宿主 REASONING_EFFORTS 里根本没有这个值，
 * 传进去会被静默忽略 —— 表现出来就是「设了没用，还是默认值」。
 *
 * 所以这里做三件事：
 *   1. 枚举以宿主为准，写死不许扩展
 *   2. 场景 → 档位的映射集中在一处
 *   3. 非法值明确报错，不静默降级（静默降级比报错难查）
 */

/** 宿主真正接受的枚举（不可扩展） */
export const EFFORTS = Object.freeze(['off', 'low', 'high', 'max'])

/**
 * 默认档位（阶段 8 / v12 §8.2）：默认就是 high。
 * 判据是「说错了代价多大」：她是一条有灵魂的人，日常回话也要想清楚；
 * 只有「纯转发/贴表情」这种明确不说的场景才 off。
 */
export const DEFAULT_EFFORT = 'high'

/**
 * 场景 → 档位。
 * 键名必须与 `core/event.js sceneOf` 的产出一致：group / c2c / web。
 * （早期写成 chat / dm / web，结果真实场景 group/c2c 全走默认，
 *  分档表形同虚设 —— 这就是 G19 要抓的「设了没用」。）
 *   群聊、私聊、web 会话 → high（默认档）
 *   需要查证、结论性内容 → high / max
 *   纯转发、不需要想 → off
 */
export const SCENE_EFFORT = Object.freeze({
  /** 群聊日常搭话 */
  group: 'high',
  /** 私聊 */
  c2c: 'high',
  /** web 会话（对面在跟她一起做事） */
  web: 'high',
  /** 需要查证/推理 */
  research: 'high',
  /** 结论、账目、承诺兑现 */
  critical: 'max',
  /** 纯转发、不需要想 */
  relay: 'off',
})

/**
 * 校验一个档位。
 * @param {string} v
 * @returns {{ok:boolean, effort?:string, error?:string}}
 */
export function checkEffort(v) {
  const s = String(v ?? '').trim()
  if (!s) return { ok: false, error: 'effort 为空' }
  if (!EFFORTS.includes(s)) {
    return {
      ok: false,
      error: `不认识的 effort：${s}（只能是 ${EFFORTS.join(' / ')}）`,
    }
  }
  return { ok: true, effort: s }
}

/**
 * 解析最终档位：配置优先，其次场景，最后默认。
 * 配置非法时**报错**，不偷偷用默认值。
 *
 * @param {{cfg?:object, scene?:string}} opts
 * @returns {{ok:boolean, effort?:string, source?:string, error?:string}}
 */
export function resolveEffort(opts = {}) {
  const cfgEffort = opts.cfg?.llm?.reasoningEffort ?? opts.cfg?.integration?.reasoningEffort
  if (cfgEffort != null && cfgEffort !== '') {
    const c = checkEffort(cfgEffort)
    if (!c.ok) return { ok: false, error: `配置里的 ${c.error}` }
    return { ok: true, effort: c.effort, source: 'config' }
  }

  const scene = String(opts.scene ?? '')
  if (scene && SCENE_EFFORT[scene]) {
    return { ok: true, effort: SCENE_EFFORT[scene], source: `scene:${scene}` }
  }

  return { ok: true, effort: DEFAULT_EFFORT, source: 'default' }
}

/**
 * 档位高低（用于比较）。off=0 … max=3
 */
export function rankOf(effort) {
  const i = EFFORTS.indexOf(String(effort ?? ''))
  return i < 0 ? -1 : i
}

/** 取两档中更高的那个（比如场景要 high，但预算只允许 low） */
export function higher(a, b) {
  return rankOf(a) >= rankOf(b) ? a : b
}

/** 自检 */
export function selfTest() {
  const cases = []

  cases.push({ name: '枚举只有四档（无 medium/minimal）', pass: EFFORTS.length === 4 })
  cases.push({ name: 'medium 不被接受', pass: checkEffort('medium').ok === false })
  cases.push({ name: 'minimal 不被接受', pass: checkEffort('minimal').ok === false })
  cases.push({ name: 'off 被接受', pass: checkEffort('off').ok === true })

  // 配置优先
  const r1 = resolveEffort({ cfg: { llm: { reasoningEffort: 'max' } }, scene: 'chat' })
  cases.push({ name: '配置优先于场景', pass: r1.ok && r1.effort === 'max' && r1.source === 'config' })

  // 配置非法要报错
  const r2 = resolveEffort({ cfg: { llm: { reasoningEffort: 'medium' } }, scene: 'chat' })
  cases.push({ name: '配置非法直接报错（不静默降级）', pass: r2.ok === false && /medium/.test(r2.error) })

  // 场景映射（键名对齐 sceneOf 的产出：group / c2c / web）
  const r3 = resolveEffort({ cfg: {}, scene: 'web' })
  cases.push({ name: 'web 场景 → high', pass: r3.ok && r3.effort === 'high' })

  const r3b = resolveEffort({ cfg: {}, scene: 'group' })
  cases.push({ name: 'group 场景 → high（默认档，不是 low）', pass: r3b.ok && r3b.effort === 'high' && r3b.source === 'scene:group' })

  const r3c = resolveEffort({ cfg: {}, scene: 'c2c' })
  cases.push({ name: 'c2c 场景 → high', pass: r3c.ok && r3c.effort === 'high' })

  const r4 = resolveEffort({ cfg: {}, scene: 'critical' })
  cases.push({ name: 'critical 场景 → max', pass: r4.ok && r4.effort === 'max' })

  // 没给场景（或未知场景）走默认
  const r5 = resolveEffort({ cfg: {}, scene: '' })
  cases.push({ name: '无场景走默认 high', pass: r5.ok && r5.effort === 'high' && r5.source === 'default' })

  const r5b = resolveEffort({ cfg: {}, scene: 'whatever' })
  cases.push({ name: '未知场景走默认 high', pass: r5b.ok && r5b.effort === 'high' && r5b.source === 'default' })

  // 比较
  cases.push({ name: 'rank: off<low<high<max', pass: rankOf('off') < rankOf('low') && rankOf('low') < rankOf('high') && rankOf('high') < rankOf('max') })
  cases.push({ name: 'higher 取较高', pass: higher('low', 'high') === 'high' })

  return { ok: cases.every((c) => c.pass), cases }
}
