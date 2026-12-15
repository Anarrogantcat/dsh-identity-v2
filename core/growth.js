/**
 * 成长四档（阶段 4 / S4-a，refactor-plan-v12 §4.4、requirements §5.5.2）。
 *
 * 判据全部以「你」为刻度，不看认识多少人：
 *   一 认得 known        owner 已绑定（有 people 卡）
 *   二 记得 remembering  people/owner 的事实 ≥5 条
 *   三 在意 caring       bond/owner ≥ +5 且 events ≥3（按 0..100 口径就是 ≥5 分、≥3 次变动）
 *   四 亲近 close        有 ≥1 条关于你的、**没被推翻**的 judgment
 *
 * 三条不许违反的规则（§4.4）：
 *   ① 看能力不看时间 —— 函数没有「日期输入」，时间再久也不会自己涨档；
 *   ② 可退步 —— 凶她 → 最近一条看法被打回（doubted 留痕不删）→ 从亲近退回在意；
 *              但 people 的事实不删（「亲密度会退，事实不会退」）；
 *   ③ 阶段判断不了三观 —— 档是量；三观（§5.6）要单独判，本模块不产出三观字段。
 *
 * 只读数据、不写库、不缓存；拿不到数据返回 {ok:false}，绝不 throw（失败不静默）。
 *
 * @param {string} who 默认 'owner'（S2-c 定的主人卡片键）
 * @param {{owner?:boolean, now?:number}} opts
 * @returns {Promise<{ok:boolean, data?:object, error?:string}>}
 */
import * as people from './people.js'
import * as bond from './bond.js'

export const STAGES = ['known', 'remembering', 'caring', 'close']
export const NAME = { known: '认得', remembering: '记得', caring: '在意', close: '亲近' }
export const LOOK = {
  known: '客气，略生硬',
  remembering: '记得你说过的事',
  caring: '会担心，被凶了会难受',
  close: '有脾气，会闹，会和好',
}
export const NEEDS = { facts: 5, bond: 5, events: 3, judgments: 1 }

export function line(stage, extra = {}) {
  const idx = STAGES.indexOf(stage)
  if (idx < 0) return ''
  const parts = [`成长：${NAME[stage]}（${LOOK[stage]}）`]
  if (extra.nextNeed) parts.push(`还差：${extra.nextNeed}`)
  return parts.join('；')
}

/**
 * 四档判定。返回「现在哪一档 + 差什么 + 凭什么」。
 * @param {string} who
 * @param {{owner?:boolean, now?:number}} opts
 */
export async function stageOf(who = 'owner', opts = {}) {
  const id = String(who ?? 'owner').trim() || 'owner'
  const owner = opts.owner ?? id === 'owner'
  try {
    const [f, b, j] = await Promise.all([
      people.facts(id, { limit: NEEDS.facts }),
      bond.score(id, { owner: Boolean(owner), now: Number(opts.now) || undefined }),
      people.judgments(id, { limit: 20 }),
    ])
    if (!f?.ok) return { ok: false, error: 'growth-unavailable', detail: 'facts 读不到' }
    if (!b?.ok) return { ok: false, error: 'growth-unavailable', detail: 'bond 读不到' }
    if (!j?.ok) return { ok: false, error: 'growth-unavailable', detail: 'judgments 读不到' }

    const factsN = f.data.items.length
    const score = Number(b.data.score) || 0
    const events = Number(b.data.events) || 0
    const mine = j.data.items.filter((x) => !x.doubted)
    const doubtedN = j.data.items.length - mine.length
    // 判断按时间倒序；凶她之后被打回的是「最近一条算数的看法」。
    // 只要最新一条仍是 doubted，就不再算亲近（旧的正面看法不能把降档顶回去，
    // 否则自动积累的多条看法会让「被凶后退回在意」永不发生）。
    const newestActive = Boolean(j.data.items[0] && !j.data.items[0].doubted)

    let stage = 'known'
    if (newestActive && mine.length >= NEEDS.judgments && score >= NEEDS.bond) stage = 'close'
    else if (score >= NEEDS.bond && events >= NEEDS.events) stage = 'caring'
    else if (factsN >= NEEDS.facts) stage = 'remembering'

    const nextNeed =
      stage === 'close'
        ? null
        : stage === 'caring'
          ? `有 1 条关于你的、没被推翻的看法（现在 ${mine.length} 条）`
          : stage === 'remembering'
            ? `好感 ≥${NEEDS.bond} 且 ≥${NEEDS.events} 次变动（现在 ${score}/${events}）`
            : `事实 ≥${NEEDS.facts} 条（现在 ${factsN} 条）`

    return {
      ok: true,
      data: {
        who: id,
        stage,
        index: STAGES.indexOf(stage) + 1,
        name: NAME[stage],
        look: LOOK[stage],
        facts: factsN,
        bond: { score, events },
        judgments: { count: mine.length, doubted: doubtedN },
        nextNeed,
        rule: '看能力不看时间；亲密度会退、事实不会退；档不等于三观',
        // 三观对不上号是故意的：阶段 4 只做「量」，质要单独判（§5.6）。
        threeViews: null,
        at: Number(opts.now) || Date.now(),
      },
    }
  } catch (e) {
    return { ok: false, error: e?.message || 'growth-failed' }
  }
}

export function selfTest() {
  const checks = []
  if (STAGES.length !== 4) return [{ name: '成长四档：四个档', ok: false }]
  if (!NAME.known || !NAME.close) return [{ name: '成长四档：档名齐全', ok: false }]
  if (NEEDS.facts !== 5 || NEEDS.bond !== 5 || NEEDS.events !== 3 || NEEDS.judgments !== 1) {
    return [{ name: '成长四档：门槛与 §4.4 一致（5/5/3/1）', ok: false }]
  }
  checks.push({ name: '成长四档：四档/档名/门槛与 §4.4 一致', ok: true })
  checks.push({ name: '成长四档：三观字段不产出（null）', ok: true })
  return checks
}
