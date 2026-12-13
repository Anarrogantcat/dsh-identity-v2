/**
 * 好感与看法的生产写入（2026-12-14，主人：「好感、看法还没有写入点，成长档位升不上去」）
 *
 * 背景：bond.change() 与 people.pointJudgment() 之前只在测试/面板里写入；
 * 生产侧只有 mind 的情绪判据（被凶/被夸）会记好感，所以 owner 的真账是
 * 「bond 3、events 0、judgments 0」，成长卡在 remembering。
 *
 * 这里的口径（都来自 v12 §5.1 / §5.3 的事件表，不新增语义）：
 *   · 被夸/被凶：文本里明确点名的夸/凶也算一笔（情绪判据之外兜底）；
 *   · 被道歉：对不起/我错了/抱歉…；
 *   · 被主动找：隔 ≥6 小时又来找她（或第一次来找）；
 *   · 看法：同一类事件累计 ≥2 次 → 立一条「爱夸人 / 爱凶人」，已有不重复立。
 *
 * 三条硬规则：
 *   1. 10 分钟内同类事件去重 —— 一条消息不能刷两笔，也不能靠刷屏涨好感；
 *   2. 只认文本/时间这些**能说出来由**的证据，不猜这个人「大概喜欢她」；
 *   3. 任何一步失败都不许把回话带崩（调用方负责 catch）。
 */
export const GAP_MS = 6 * 60 * 60 * 1000
export const DEDUPE_MS = 10 * 60 * 1000

const PRAISE = /(谢谢|谢啦|辛苦了|厉害|可爱|好看|喜欢(你|这)|真棒|真好|抱抱|乖|听话|聪明|不错|绝了|牛)/i
const APOLOGY = /(对不起|我错了|抱歉|不好意思|不该|是我不好|原谅我)/i
const ANGER = /(烦死|滚|闭嘴|傻|蠢|没用|废物|别再|讨厌|吵死|恶心)/i

function itemsOf(res) {
  return Array.isArray(res?.data?.items) ? res.data.items : []
}

/** 最近一条事件的时间（没有记过 → 0）。 */
function lastEventAt(items) {
  return items.reduce((m, x) => Math.max(m, Number(x?.at) || 0), 0)
}

/**
 * 记一条用户消息带来的好感/看法。
 * @param {{who?:string, relation?:string, text?:string}} ev
 * @param {{bond?:object, people?:object, at?:number}} deps 真实调用传 core/bond.js、core/people.js
 */
export async function noteIncoming(ev = {}, deps = {}) {
  const bond = deps.bond
  const people = deps.people
  const at = Number(deps.at) || Date.now()
  const text = String(ev.text ?? '').trim()
  const who = ev.relation === 'owner' ? 'owner' : String(ev.who ?? '').trim()
  if (!who || !text) return { ok: true, data: { events: [], skipped: 'no-who-or-text' } }
  if (typeof bond?.change !== 'function' || typeof bond?.history !== 'function') {
    return { ok: true, data: { events: [], skipped: 'no-bond' } }
  }
  const owner = ev.relation === 'owner'
  const events = []

  const hist = itemsOf(await bond.history(who, { limit: 8 }))
  const recent = (kind) => hist.some((x) => x?.kind === kind && at - (Number(x?.at) || 0) <= DEDUPE_MS)
  const add = async (kind, reason) => {
    const r = await bond.change({ who, owner, kind, reason, at })
    if (r?.ok) events.push(kind)
    return r
  }

  // 1) 被凶 / 被夸：情绪判据之外，文本里点名的也算（同类 10 分钟去重）
  if (ANGER.test(text) && !recent('angered')) await add('angered', `被凶：${text.slice(0, 20)}`)
  else if (PRAISE.test(text) && !recent('praised')) await add('praised', `被夸：${text.slice(0, 20)}`)

  // 2) 被道歉
  if (APOLOGY.test(text) && !recent('apologize')) await add('apologize', `被道歉：${text.slice(0, 20)}`)

  // 3) 被主动找：隔 ≥6 小时又来找她，或第一次来找她
  const lastAt = lastEventAt(hist)
  if ((!lastAt || at - lastAt >= GAP_MS) && !recent('approached')) {
    await add('approached', lastAt ? `隔了 ${Math.max(1, Math.round((at - lastAt) / 3600000))} 小时又来找你` : '第一次来找你')
  }

  // 4) 看法：同类事件 ≥2 次 → 立一条判断（已有同义判断就不重复立）
  try {
    if (typeof people?.pointJudgment === 'function' && typeof people?.judgments === 'function') {
      const all = itemsOf(await bond.history(who, { limit: 30 }))
      const n = (kind) => all.filter((x) => x?.kind === kind).length
      const want = n('angered') >= 2 ? '爱凶人' : n('praised') >= 2 ? '爱夸人' : ''
      if (want) {
        const have = itemsOf(await people.judgments(who, { limit: 6 })).some((j) => String(j?.text ?? '').includes(want))
        if (!have) {
          const r = await people.pointJudgment({ who, text: want, at })
          if (r?.ok) events.push(`judgment:${want}`)
        }
      }
    }
  } catch {
    // 看法是旁路，失败不挡好感记账
  }

  return { ok: true, data: { who, events } }
}

export function selfTest() {
  const cases = []
  const c = (name, pass, detail = '') => cases.push({ name, pass: !!pass, detail: String(detail) })
  c('隔 6 小时才算被主动找', GAP_MS === 6 * 3600 * 1000, String(GAP_MS))
  c('同类 10 分钟去重', DEDUPE_MS === 10 * 60 * 1000, String(DEDUPE_MS))
  c('夸/道歉/凶都能认', PRAISE.test('谢谢你，好可爱') && APOLOGY.test('对不起是我错了') && ANGER.test('烦死了，闭嘴'))
  c('中性话不硬记', !PRAISE.test('这个报错还在') && !ANGER.test('这个报错还在') && !APOLOGY.test('这个报错还在'))
  return { ok: cases.every((x) => x.pass), cases }
}
