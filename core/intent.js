/**
 * 意图：这一句，她该不该开口。
 *
 * 这是群里最难的一层分寸。旧库的病是「被 @ 就回，没被 @ 就沉默」，
 * 结果要么太吵（什么都插一句），要么太死（热闹时一句不搭）。
 *
 * 方案 §4.6 的两档判断：
 *   硬信号（直接回，概率 1）：
 *     被 @、被叫名字、私聊、明确提问
 *   软信号（按概率插话，最多 50%）：
 *     话题跟她有关、有人在讨论她、连续冷场、有人情绪明显
 *
 * 软信号必须带冷却：同一 peer 插过一次，120 秒内不再软插。
 * 否则会变成「一直插话」。
 */
import { INTENT, insertProbability } from './weights.js'
import * as experience from './experience.js'

/** 硬信号词（被叫到） */
const NAME_PATTERNS = [/大肥鱼/, /肥鱼/, /鲸鱼娘/, /鱼鱼/, /小鲸/i]

/** 明确提问 */
const QUESTION_PATTERNS = [/[?？]\s*$/, /吗\s*[?？]?$/, /呢\s*[?？]?$/, /怎么(办|了|样)/, /为什么/, /是不是/, /能不能/, /要不要/]

/** 冷场判定：最近 N 条没有「我」说的话 */
export const SILENCE_TURNS = 8

/** 已知关系 */
const RELATIONS = Object.freeze(['owner', 'familiar', 'stranger', 'self'])

/**
 * 判断该不该回。
 *
 * @param {object} ev Event
 * @param {{seven?:object, relation?:string, now?:number, lastInsertAt?:number, rng?:()=>number, window?:object}} opts
 * @returns {{ok:boolean, data:{respond:boolean, reason:string, hard:boolean, p?:number}}}
 */
export function decide(ev = {}, opts = {}) {
  const text = String(ev.text ?? '')
  const scope = String(ev.scope ?? '')
  const isDm = scope.startsWith('dm:')
  const isWeb = scope.startsWith('web:')
  const relation = RELATIONS.includes(opts.relation) ? opts.relation : 'stranger'

  // ---- 硬信号 ----
  if (ev.mentionsMe === true) {
    return { ok: true, data: { respond: true, reason: '被 @', hard: true } }
  }
  if (isDm) {
    return { ok: true, data: { respond: true, reason: '私聊', hard: true } }
  }
  if (isWeb) {
    // web 会话等同私聊：对面就是在跟她说话
    return { ok: true, data: { respond: true, reason: 'web 会话', hard: true } }
  }
  if (NAME_PATTERNS.some((re) => re.test(text))) {
    return { ok: true, data: { respond: true, reason: '被叫名字', hard: true } }
  }
  if (ev.toMe === true) {
    return { ok: true, data: { respond: true, reason: '明确对我说', hard: true } }
  }

  // ---- 软信号 ----
  const soft = []
  if (QUESTION_PATTERNS.some((re) => re.test(text))) soft.push('像是提问')
  if (relation === 'owner') soft.push('主人在说话')

  const win = opts.window
  if (win && Array.isArray(win.turns)) {
    const sinceMine = countSinceMine(win.turns)
    if (sinceMine >= SILENCE_TURNS) soft.push('冷场了')
  }

  if (!soft.length) {
    return { ok: true, data: { respond: false, reason: '没有信号', hard: false } }
  }

  // 冷却：刚插过就不插
  const now = Number(opts.now) || Date.now()
  const lastAt = Number(opts.lastInsertAt) || 0
  if (lastAt && now - lastAt < INTENT.cooldownMs) {
    return {
      ok: true,
      data: { respond: false, reason: '插话冷却中', hard: false, cooldownLeftMs: INTENT.cooldownMs - (now - lastAt) },
    }
  }

  const p = insertProbability({ seven: opts.seven ?? {}, relation })
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random
  const roll = rng()

  return {
    ok: true,
    data: {
      respond: roll < p,
      reason: `${soft.join('、')}（p=${p}）`,
      hard: false,
      p,
    },
  }
}

/** 最近几条里，从「我」说完之后过了多少条 */
export function countSinceMine(turns = []) {
  let n = 0
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].mine) break
    n++
  }
  return n
}

/**
 * 带体验窗口的便捷判断（异步版）。
 */
export async function decideWithScope(ev, opts = {}) {
  const win = await experience.window(ev.scope, { now: opts.now })
  return decide(ev, { ...opts, window: win.data })
}

/** 自检 */
export function selfTest() {
  const cases = []

  // 硬信号：被 @
  const r1 = decide({ scope: 'group:1', text: '在吗' }, {})
  cases.push({ name: '没 @ 没提问 → 不硬回', pass: r1.data.hard === false, got: r1.data.reason })

  const r2 = decide({ scope: 'group:1', text: '在吗', mentionsMe: true }, {})
  cases.push({ name: '被 @ 必回', pass: r2.data.respond === true && r2.data.hard === true })

  const r3 = decide({ scope: 'group:1', text: '大肥鱼你说呢' }, {})
  cases.push({ name: '被叫名字必回', pass: r3.data.respond === true })

  const r4 = decide({ scope: 'dm:9', text: '随便聊聊' }, {})
  cases.push({ name: '私聊必回', pass: r4.data.respond === true })

  const r5 = decide({ scope: 'web:1', text: '改个代码' }, {})
  cases.push({ name: 'web 会话必回', pass: r5.data.respond === true })

  // 软信号：概率封顶
  const always = decide(
    { scope: 'group:1', text: '这个怎么办？' },
    { relation: 'owner', seven: { joy: 1, desire: 1 }, rng: () => 0 },
  )
  cases.push({
    name: '软信号概率不超过 0.5',
    pass: always.data.p <= 0.5,
    got: always.data.p,
  })

  // 冷却生效
  const cooled = decide(
    { scope: 'group:1', text: '这个怎么办？' },
    { relation: 'owner', seven: { joy: 1 }, rng: () => 0, lastInsertAt: Date.now() },
  )
  cases.push({ name: '插话冷却生效', pass: cooled.data.respond === false && cooled.data.reason === '插话冷却中' })

  // 冷场判定
  const turns = Array.from({ length: 10 }, () => ({ mine: false, text: '嗯' }))
  cases.push({ name: '冷场计数正确', pass: countSinceMine(turns) === 10 })
  cases.push({
    name: '我刚说过话冷场为 0',
    pass: countSinceMine([...turns, { mine: true }]) === 0,
  })

  return { ok: cases.every((c) => c.pass), cases }
}
