/**
 * 人物卡（people）—— 阶段 2 / S2-c「会看人」的第三层（v12 §5.3 / §5.4，requirements §5.3）
 *
 * 口径（v12 §5.4，别改）：
 *   · 四层独立存：bond（好感单文件）/ traits（她自己的习惯）/ people（对某个人的认识）/ stance（对什么事的态度）
 *   · 一人一卡：data/people/<id>.json；**owner 单独文件** data/people/owner.json，多两样：
 *       sharedHistory（共同经历，只说发生了什么和当时什么感觉）
 *       judgments（我对这个人的判断，不删，只追加/覆盖）
 *   · 凶她 → 好感退档 + sharedHistory 记一条；**traits 的 facts 不删**（「她记事情不记情绪账」）
 *   · 对外只说人话：`roster()` 只给「谁 + 关系好不好 + 一句话」，**不报数字**（G42）
 *
 * 这一层不认识情绪/心情；只认识「对这个人，我知道什么」。
 */
import { dataPath, readJson } from './infra/store.js'
import { updateJson } from './infra/writequeue.js'
import { topicOf } from './topic.js'

const VERSION = 1
const MAX_SHARED = 50
const MAX_JUDGMENTS = 20
const MAX_FACTS = 20

function safeId(who) {
  return String(who).replace(/[^\w.-]/g, '_').slice(0, 80)
}

/** owner 单独一个文件；其他人一人一卡 */
function cardPath(who) {
  return who === 'owner' ? dataPath('people', 'owner.json') : dataPath('people', `${safeId(who)}.json`)
}

function blank(who) {
  return {
    version: VERSION,
    who,
    kind: who === 'owner' ? 'owner' : 'person',
    facts: [],
    sharedHistory: [],
    judgments: [],
    updatedAt: 0,
  }
}

function normalizeCard(data, who) {
  if (!data || typeof data !== 'object') return blank(who)
  return {
    ...blank(who),
    ...data,
    kind: who === 'owner' ? 'owner' : 'person',
    facts: Array.isArray(data.facts) ? data.facts : [],
    sharedHistory: Array.isArray(data.sharedHistory) ? data.sharedHistory : [],
    judgments: Array.isArray(data.judgments) ? data.judgments : [],
  }
}

async function load(who) {
  const { data } = await readJson(cardPath(who), null)
  return normalizeCard(data, who)
}

/** 整张人物卡的读→改→写都在同一文件临界区内，防并发丢共同经历/事实/判断。 */
async function mutateCard(who, mutator) {
  let out = null
  const r = await updateJson(cardPath(who), (raw) => {
    const card = normalizeCard(raw, who)
    out = mutator(card)
    card.updatedAt = Date.now()
    return { ...card, version: VERSION, who }
  }, null)
  if (!r?.ok) return { ok: false, code: 'write_failed', error: r?.error ?? '人物卡没写进盘' }
  return { ok: true, data: out }
}

function clean(text, max = 40) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * 记一条共同经历（谁、发生了什么、当时什么感觉）。没写 what 不收。
 * S2-c：owner 的卡固定存 people/owner.json（v12 §5.4），真实名字放 display。
 * @param {{who?:string, display?:string, what?:string, howItFelt?:string, at?:number}} opts
 */
export async function remember(opts = {}) {
  const who = clean(opts.who, 40)
  const what = clean(opts.what, 80)
  if (!who) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  if (!what) return { ok: false, code: 'incomplete', error: '要写清发生了什么（what）' }
  const r = await mutateCard(who, (card) => {
    if (opts.display && !card.display) card.display = clean(opts.display, 20)
    card.sharedHistory.unshift({
      at: Number(opts.at) || Date.now(),
      what,
      howItFelt: clean(opts.howItFelt, 20) || null,
      topic: topicOf(what),
    })
    if (card.sharedHistory.length > MAX_SHARED) card.sharedHistory.length = MAX_SHARED
    return { who, kind: card.kind, count: card.sharedHistory.length }
  })
  return r.ok ? { ok: true, data: r.data } : r
}

/**
 * 立一条对这个人的判断（不删旧的：旧判断还在历史里，新判断排最前）。
 * @param {{who?:string, text?:string, at?:number}} opts
 */
// gate:deferred: 「她对你的判断」目前只由测试/面板写入，生产侧还没有推翻路径（阶段 4 三观才产出新判断）
export async function pointJudgment(opts = {}) {
  const who = clean(opts.who, 40)
  const text = clean(opts.text, 80)
  if (!who) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  if (!text) return { ok: false, code: 'incomplete', error: '要写清判断（text）' }
  const r = await mutateCard(who, (card) => {
    card.judgments.unshift({ at: Number(opts.at) || Date.now(), text })
    if (card.judgments.length > MAX_JUDGMENTS) card.judgments.length = MAX_JUDGMENTS
    return { who, count: card.judgments.length }
  })
  return r.ok ? { ok: true, data: r.data } : r
}

/**
 * 这个人的共同经历（最近几条）。没有就空数组，不编。
 * @param {string} who
 * @param {{limit?:number}} opts
 */
export async function sharedHistory(who, opts = {}) {
  const id = clean(who, 40)
  if (!id) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  const limit = Math.max(1, Math.min(MAX_SHARED, Math.round(Number(opts.limit) || 6)))
  const card = await load(id)
  return { ok: true, data: { who: id, items: card.sharedHistory.slice(0, limit) } }
}

/** 我对这个人的判断（最近几条）。面板人物卡段要读，先留接口。 */
// gate:deferred: 面板「人物卡」段（阶段 2 UI 接线时一起用）
export async function judgments(who, opts = {}) {
  const id = clean(who, 40)
  if (!id) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  const limit = Math.max(1, Math.min(MAX_JUDGMENTS, Math.round(Number(opts.limit) || 6)))
  const card = await load(id)
  return { ok: true, data: { who: id, items: card.judgments.slice(0, limit) } }
}

/**
 * 打回最近一条算数的看法（S4-a）：凶她之后，「我看懂了这个人」要被打回。
 * 只打一条、幂等（已 doubted 的不再打）；留痕 doubtedAt/doubtReason，**不删**。
 * 「亲密度会退，事实不会退」——这里只动 judgments，不碰 facts。
 *
 * @param {{who?:string, reason?:string, at?:number}} opts
 * @returns {Promise<{ok:true, data:{who:string, count:number, doubted:boolean}}>}
 */
export async function doubtJudgment(opts = {}) {
  const who = clean(opts.who, 40)
  if (!who) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  const reason = clean(opts.reason ?? '', 30)
  const at = Number(opts.at) || Date.now()
  const r = await mutateCard(who, (card) => {
    const target = card.judgments.find((j) => !j.doubted)
    if (!target) return { who, count: card.judgments.length, doubted: false }
    target.doubted = true
    target.doubtedAt = at
    target.doubtReason = reason || '被凶了'
    return { who, count: card.judgments.length, doubted: true }
  })
  return r.ok ? { ok: true, data: r.data } : r
}

/**
 * 记一条「他是个什么样的人」（实体层，阶段 3 / S3-d）。
 * 判据：「三个月后还成立吗？」——「我养了只猫」成立，「我明天要考试」不成立（那是流水）。
 * @param {{who?:string, text?:string, at?:number}} opts
 */
export async function addFact(opts = {}) {
  const who = clean(opts.who, 40)
  const text = clean(opts.text, 80)
  if (!who) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  if (!text) return { ok: false, code: 'incomplete', error: '要写清事实（text）' }
  const r = await mutateCard(who, (card) => {
    if (card.facts.some((f) => f.text === text)) {
      return { who, count: card.facts.length, duplicate: true }
    }
    card.facts.unshift({ at: Number(opts.at) || Date.now(), text })
    if (card.facts.length > MAX_FACTS) card.facts.length = MAX_FACTS
    return { who, count: card.facts.length }
  })
  return r.ok ? { ok: true, data: r.data } : r
}

/** 这个人的事实（最近几条）。面板人物卡段/注入用。 */
export async function facts(who, opts = {}) {
  const id = clean(who, 40)
  if (!id) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  const limit = Math.max(1, Math.min(MAX_FACTS, Math.round(Number(opts.limit) || 6)))
  const card = await load(id)
  return { ok: true, data: { who: id, items: card.facts.slice(0, limit) } }
}

/**
 * 一句话：她对这个人的印象，能进人设的那种。没东西可记就返回空串（不编）。
 * 只挑最近的一条判断或最近一件事，不报数。
 * @param {string} who
 */
export async function oneLine(who) {
  const id = clean(who, 40)
  if (!id) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  const card = await load(id)
  const judge = card.judgments[0]
  if (judge?.text) return { ok: true, data: { who: id, line: `你在我这儿，${judge.text}` } }
  const fact = card.facts[0]
  if (fact?.text) return { ok: true, data: { who: id, line: `你好像${clean(fact.text, 24)}` } }
  const last = card.sharedHistory[0]
  if (!last) return { ok: true, data: { who: id, line: '' } }
  const felt = last.howItFelt ? `，我当时${last.howItFelt}` : ''
  return { ok: true, data: { who: id, line: `我还记着「${clean(last.what, 24)}」${felt}` } }
}

/** 关系好不好，用词不用分（G42：不报数字） */
const BOND_WORDS = [
  { min: 7, word: '很好' },
  { min: 4, word: '挺好' },
  { min: 1, word: '还行' },
  { min: -2, word: '说不上好' },
  { min: -99, word: '不太妙' },
]

/**
 * 「我认识的人」：谁是谁 + 关系好不好 + 一句话。默认只给最近认识的 3 个。
 * 不报分数、不报条数 —— 人话（G42）。
 * @param {{limit?:number}} opts
 */
export async function roster(opts = {}) {
  const { listDir } = await import('./infra/store.js')
  const { score } = await import('./bond.js')
  const files = await listDir(dataPath('people'))
  const cards = []
  for (const name of files) {
    if (!name.endsWith('.json')) continue
    const { data } = await readJson(dataPath('people', name), null)
    if (!data?.who) continue
    cards.push(data)
  }
  cards.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
  const limit = Math.max(1, Math.min(8, Math.round(Number(opts.limit) || 3)))
  const items = []
  for (const card of cards.slice(0, limit)) {
    const who = String(card.who)
    // owner 卡的文件名是 owner，不是真名；初始度按「主人」算（S2-c）
    const sc = (await score(who, { owner: who === 'owner' })).data?.score ?? 0
    const word = BOND_WORDS.find((x) => sc >= x.min)?.word ?? '还行'
    const line = (await oneLine(who)).data?.line ?? ''
    // bond 只给拼句用（lineFor），人话不报数字（G42）
    items.push({ who: String(card.display ?? who), relation: word, bond: sc, line })
  }
  return { ok: true, data: { items } }
}

/**
 * 阶段 3.6（v12 §7.7.3）：把「认识的人」拼成一句人话——上限 3 人、不报数、带评价。
 * bond≥5「这人挺靠谱的」；bond≤-2「说话有点冲」；否则「某人，{一句话}」。
 * @param {Array<{who?:string,bond?:number,line?:string}>} items roster().data.items 的子集
 */
export function lineFor(items = []) {
  const list = (Array.isArray(items) ? items : []).slice(0, 3)
  const parts = []
  for (const it of list) {
    const who = String(it?.who ?? '').trim()
    if (!who) continue
    const bond = Number(it?.bond)
    if (Number.isFinite(bond) && bond >= 5) parts.push(`${who}这人挺靠谱的`)
    else if (Number.isFinite(bond) && bond <= -2) parts.push(`${who}说话有点冲`)
    else {
      const line = String(it?.line ?? '').trim().replace(/^你/, '')
      parts.push(line ? `${who}，${line}` : who)
    }
  }
  return parts.length ? `我认识的人里：${parts.join('；')}。` : ''
}

/**
 * 阶段 3.6（v12 §7.7.3）：对主人意味着什么——来自 bond/owner 与卡里的记忆，不写死。
 * 好感高低 / 记得的事 / 上次没缓过来，三样按顺序拼进一句。
 * @param {string} ownerId 默认 'owner'（固定卡）
 */
export async function ownerLine(ownerId = 'owner', opts = {}) {
  const id = clean(ownerId, 40) || 'owner'
  const { score, history } = await import('./bond.js')
  const sc = (await score(id, { owner: true, now: opts.now })).data?.score ?? 0
  const card = await load(id)
  const parts = []
  if (sc >= 5) parts.push('你对我挺好的')
  else if (sc <= -2) parts.push('你最近让我有点难受')
  const facts = Array.isArray(card.facts) ? card.facts : []
  const factTexts = facts
    .slice(0, 2)
    .map((f) => clean(f?.text, 20))
    .filter(Boolean)
  if (factTexts.length) parts.push(`我记得你${factTexts.join('、')}`)
  const lastShared = Array.isArray(card.sharedHistory) ? card.sharedHistory[0] : null
  if (lastShared?.what) {
    const felt = lastShared.howItFelt ? `，我当时${clean(lastShared.howItFelt, 12)}` : ''
    parts.push(`我还记着「${clean(lastShared.what, 24)}」${felt}`)
  }
  if (sc < 3) {
    let last = null
    try {
      const h = await history(id, { limit: 3, now: opts.now })
      const items = h?.ok ? h.data?.items : h
      last = (Array.isArray(items) ? items : []).find((e) => Number(e?.delta) < 0) ?? null
    } catch {
      last = null
    }
    if (last?.reason) parts.push(`上次${clean(last.reason, 24)}，我还没缓过来`)
  }
  if (!parts.length) return { ok: true, data: { who: id, line: '' } }
  return { ok: true, data: { who: id, line: `关于你：${parts.join('；')}。` } }
}

/**
 * 同一人（C2）：对「正在说话的人」的一句印象——进人设用，第三人称、不带数字。
 * 与 oneLine 的区别：oneLine 是回给那个人的话（第二人称）；这里是**她自己的笔记**，
 * 只在跟这个人说话时出现在人设里，不会说给别人听。
 * @param {string} who
 */
export async function about(who) {
  const id = clean(who, 40)
  if (!id) return { ok: false, code: 'incomplete', error: '要写清是谁（who）' }
  const ol = await oneLine(id)
  if (!ol.ok) return { ok: false, code: ol.code, error: ol.error }
  const line = String(ol.data?.line ?? '').trim()
  if (!line) return { ok: true, data: { who: id, text: '' } }
  return { ok: true, data: { who: id, text: aboutText({ who: id, line }) } }
}

/** 拼「对某人：一句话」（纯函数，自检直接用） */
export function aboutText({ who, line } = {}) {
  const id = clean(who, 40)
  const l = clean(line, 70)
  if (!id || !l) return ''
  const label = id === 'owner' ? '对你' : `对 ${id}`
  return `${label}：${l}`
}
/** 她认识几个人（测试/面板用，不进人设） */
// gate:test-only
export async function count() {
  const { listDir } = await import('./infra/store.js')
  const files = await listDir(dataPath('people'))
  return { ok: true, data: { count: files.filter((n) => n.endsWith('.json')).length } }
}

/** 清空（测试用） */
// gate:test-only
export async function reset() {
  const { listDir, removeFile } = await import('./infra/store.js')
  for (const name of await listDir(dataPath('people'))) {
    if (name.endsWith('.json')) await removeFile(dataPath('people', name))
  }
  return { ok: true }
}

export function selfTest() {
  const cases = []
  const c = (name, pass, detail = '') => cases.push({ name, pass: !!pass, detail: String(detail) })
  c('owner 单独文件、其他人一人一卡', /[\\/]people[\\/]owner\.json$/.test(cardPath('owner')) && /[\\/]people[\\/]u_1\.json$/.test(cardPath('u_1')))
  c('关系词不报数字（G42 的词表）', BOND_WORDS.every((x) => !/\d/.test(x.word)))
  c('owner 卡片有共同经历与判断两个格子', 'sharedHistory' in blank('owner') && 'judgments' in blank('owner'))
  c('实体层有 facts 格子（阶段 3）', Array.isArray(blank('u_1').facts))
  c('about 不报数字、第三人称（C2）', aboutText({ who: 'u_1', line: '你好像话少' }) === '对 u_1：你好像话少')
  c('about 对主人用「对你」', aboutText({ who: 'owner', line: '你在我这儿，靠谱' }) === '对你：你在我这儿，靠谱')
  return { ok: cases.every((x) => x.pass), cases }
}


