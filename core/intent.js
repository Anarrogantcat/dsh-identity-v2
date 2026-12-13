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
import { sceneOf } from './event.js'

/** 硬信号词（被叫到） */
const NAME_PATTERNS = [/大肥鱼/, /肥鱼/, /鲸鱼娘/, /鱼鱼/, /小鲸/i]

/** 明确提问 */
const QUESTION_PATTERNS = [/[?？]\s*$/, /吗\s*[?？]?$/, /呢\s*[?？]?$/, /怎么(办|了|样)/, /为什么/, /是不是/, /能不能/, /要不要/]

/** 冷场判定：最近 N 条没有「我」说的话 */
export const SILENCE_TURNS = 8

/** 已知关系 */
const RELATIONS = Object.freeze(['owner', 'familiar', 'stranger', 'self'])

/* ---------------- 画图意图（阶段 15） ---------------- */

/**
 * 请求式开头。
 * 只认「动词 + 可选量词」在句首，不认句中 —— 「她在画架前面」不是请求。
 */
const DRAW_HEAD = /^(用\s*[^，。,.]{0,10}?\s*)?(帮我|给我|请|麻烦|能不能|可以|来)?\s*(画|绘制|生成|出图|出片|整一?[张个幅]|来[一二两三四五几]?张)\s*(一\s*[张个幅]|一张|一个|张|幅)?/

/** 「画你 / 画我 / 画个猫」这类 */
const DRAW_FINE_START = /^\s*(精画|细画|精修|重绘|重画)\s*\S/
const DRAW_FINE = /(精修|精画|细画|高清重绘|重绘)\s*[^。！？\n]{0,20}(图|张|特写|壁纸|海报|插画|头像|立绘)/
const DRAW_OBJECT = /(画|绘制|生成)\s*(你|我|她|他|自己|本人|个|一只|一张|一幅|只|张|幅)/

/** 「来张 / 来一张 / 整张 / 整两张 / 搞几张」 */
const DRAW_QUANT = /(来|整|搞|弄)\s*(一\s*[张个幅]|[一二两三四五六七八九十几多]+\s*[张个幅]|[张个幅])/

/**
 * 「照着这个姿势画 / 按这个动作画一张」—— 2026-12-11 主人实测漏判。
 * 句首是「照着/按」而不是画，DRAW_HEAD 锚在句首，DRAW_OBJECT 又要求「画」紧跟着对象。
 */
const DRAW_POSE = /^(照着|按照|按|照|根据)\s*(这个|那个|这张|那张|这张图|上图|原图|参考图|刚才那张)?\s*(姿势|动作|构图|姿态)/

/** 「画质/画风/画面/画展/画家/画廊/画室」这些名词出现在哪儿都要先摘掉再判：
 * 同一批名词的「全文版」：这些词出现在句中也要先摘掉再判。
 * 2026-12-11 主人实测：「画质拉满，画一张赛博朋克」「画风跟上次一样，再来一张」
 * 被上面那条句首版整句判成聊天 —— 摘掉名词后后半句明明是要画。
 */
const NOUN_ANY = /画\s*(?:质|风|面|家|廊|展|室|笔|法|师|作|报|集|册|轴|框|板|纸|布|架|像)/g

/**
 * 「画几张 / 画三张 / 画几张图发到群里」这类 —— 2026-12-10 主人实测漏判。
 *
 * 为什么单独一条：DRAW_HEAD 锚在句首（「去使用工具画几张图」开头是「去」），
 * DRAW_OBJECT 要求「画」紧跟对象（「画几张」的「几」不在名单里）。
 * 结果这条请求被判成聊天，她回「刚没接上」—— 不是模型没接上，是意图就漏了。
 * 这条放宽到句中出现「画+数量+张」，不要求句首。
 */
const DRAW_QTY = /(画|绘制|生成|出图|精画|细画)\s*(?:[几多]|[一二两三四五六七八九十]|\d{1,2})\s*张/

/**
 * 「画完了吗 / 画好啦 / 画得不错 / 刚画了一张」—— 说的不是新请求。
 * 不加这条时「画完了吗」会命中 DRAW_HEAD，她会以为要开画（m04805 主人提醒的冲突面）。
 * 「画了/画过/画好/画完」紧跟在动词后都是过去式；请求式只会说「画一张/画个」。
 */
const DRAW_PAST = /^(画|绘制|生成)(完|好|了|过|得)/
/** 句中出现「画了/画过」也是过去式（刚画了一张），不是新请求 */
const DRAW_DONE = /(画|绘制|生成)(了|过)/

/** 明确的确认式 */
const DRAW_GO = /^(画吧|开画|画起来|出图|画呀)[!！。.~～]*$/

/**
 * 必须排除的两类 —— 这两类占误判的绝大多数。
 *
 * 疑问：「你能不能画啊」「画得出来吗」
 * 评价：「画得真好」「这画不错」
 */
const NOT_DRAW_QUESTION = /(能|会|可以|行不行|能不能|会不会).{0,4}画.{0,2}[?？吗呢]|画.{0,4}(得出来|出来吗|好不好)/
const NOT_DRAW_PRAISE = /画.{0,3}(得|的)\s*(真|太|很|好|不错|棒|厉害)|这(幅|张)?画.{0,4}(不错|好看|真棒)/

/**
 * 判断这句话是不是在要求画图。
 *
 * 规则优先，零依赖（H1）。判不出就返回 false —— 宁可漏判走聊天，
 * 也不要把聊天误判成画图（后者代价大：白跑一次 ComfyUI）。
 *
 * @param {string} text
 * @returns {{ok:boolean, data:{draw:boolean, reason:string, target?:'her'|'user'|'none'}}}
 */
const EDIT_ASK = /(编辑|修图|改图|换装|抠图|p\s*图|p\s*成|合成|拼图|换脸|上色|调色|把.{0,18}(换成|改成|改为|变成|去掉|删掉|加上|加个|p\s*掉))/i

/**
 * 带图 + 编辑类词 = 编辑请求（2026-12-11 主人真机踩到：这句以前判成聊天）。
 * 只判文本，带不带图由调用点决定。
 */
export function isEditAsk(text) {
  return EDIT_ASK.test(String(text ?? ''))
}

export function isDrawRequest(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return { ok: true, data: { draw: false, reason: '空' } }

  // 1 排除：疑问与评价优先于一切
  // 2026-12-11：长 prompt 里常带「？」（「…脸颊有被舞？…」），不能因此整句判聊天。
  // 只要出现精修/数量/画图开头这类明确线索，就按画图请求处理。
  if (NOT_DRAW_QUESTION.test(raw) && !(DRAW_FINE.test(raw) || DRAW_QTY.test(raw))) {
    return { ok: true, data: { draw: false, reason: '疑问句，不算请求' } }
  }
  // 「画质/画风」这类名词先摘掉：摘完还像请求就继续判，只剩名词才判成聊天
  const s = raw.replace(NOUN_ANY, ' ').replace(/\s+/g, ' ').trim()
  if (s !== raw.replace(/\s+/g, ' ').trim() && !(DRAW_HEAD.test(s) || DRAW_POSE.test(s) || DRAW_QTY.test(s) || DRAW_OBJECT.test(s) || DRAW_QUANT.test(s) || DRAW_FINE.test(raw))) {
    return { ok: true, data: { draw: false, reason: '说的是画质/画风/画展这类名词，不算请求' } }
  }
  if (NOT_DRAW_PRAISE.test(s)) {
    return { ok: true, data: { draw: false, reason: '评价句，不算请求' } }
  }

  // 2 确认式
  if (DRAW_GO.test(s)) {
    return { ok: true, data: { draw: true, reason: '明确确认', target: 'none' } }
  }

  // 2.5 「照着这个姿势画」
  if (DRAW_POSE.test(s)) {
    return { ok: true, data: { draw: true, reason: '照着参考图/姿势画', target: pickTarget(s) } }
  }

  // 2.5 「精画 A cinematic…」：开头就是精画/细画/精修，直接当画图
  if (DRAW_FINE_START.test(raw)) {
    return { ok: true, data: { draw: true, reason: '精修/精画开头', target: pickTarget(raw) } }
  }

  // 2.6 「2K 精修抽卡三张特写」这类：精修/精画 + 图量词
  if (DRAW_FINE.test(s)) {
    return { ok: true, data: { draw: true, reason: '精修/精画 + 图量词', target: pickTarget(s) } }
  }

  // 3 请求式开头
  if (DRAW_HEAD.test(s)) {
    // 「画完了吗 / 画好啦 / 画得不错」是在说已经画出来的事，不是新的请求
    if (DRAW_PAST.test(s)) {
      return { ok: true, data: { draw: false, reason: '说的是画好的事，不算新请求' } }
    }
    return { ok: true, data: { draw: true, reason: '请求式开头', target: pickTarget(s) } }
  }

  // 3.1 「画几张图发到群里」：句中出现画+数量+张（不要求句首）
  if (DRAW_QTY.test(s)) {
    if (DRAW_DONE.test(s)) {
      return { ok: true, data: { draw: false, reason: '说的是画过的事，不算新请求' } }
    }
    return { ok: true, data: { draw: true, reason: '画+张数', target: pickTarget(s) } }
  }

  // 4 「画你 / 画个猫」
  if (DRAW_OBJECT.test(s)) {
    if (DRAW_DONE.test(s)) {
      return { ok: true, data: { draw: false, reason: '说的是画过的事，不算新请求' } }
    }
    return { ok: true, data: { draw: true, reason: '画+对象', target: pickTarget(s) } }
  }

  // 5 「来张」
  if (DRAW_QUANT.test(s)) {
    return { ok: true, data: { draw: true, reason: '要一张', target: 'none' } }
  }

  return { ok: true, data: { draw: false, reason: '不像画图请求' } }
}

/**
 * 锁脸 / 解锁的自然语言识别（2026-12-08 主人定：画完满意的一张，说一句「锁住这个」就行）。
 *
 * 为什么单独一格而不复用 #定妆：
 *   主人画完一张再回头敲命令是在替系统记事；他要的是「画完 → 说一句 → 以后都认这张脸」。
 *
 * 只认明确带「角色 / 人物 / 这张脸」的说法：
 *   「记住我说过的话」这类不能被当成锁脸 —— 误判会把一张图绑上去，比漏判难删。
 *
 * @param {string} text
 * @returns {{ok:boolean, data:{action:'lock'|'clear'|null, name:string, reason:string}}}
 */
export function lockIntent(text) {
  const s = String(text ?? '').trim()
  const none = { ok: true, data: { action: null, name: '', reason: '不像锁脸' } }
  if (!s || s.length > 40) return none
  // 正在求画图的话，就算带了「记住」也先交给画图链路
  if (/^(画|帮我画|给我画|来一张|来张)/.test(s)) return none
  const subject = /(角色|人物|这张脸|那张脸|这个脸|定妆)/
  const target = /(这个|那个|这张|那张|刚才|上一|一致|同一个)/

  if (/(忘了|忘掉|别再用|取消|删掉|清空)/.test(s) && subject.test(s)) {
    const m = s.match(/(?:叫|名字是|名为|名)\s*([\u4e00-\u9fa5A-Za-z0-9]{1,12})/) || s.match(/[「『"]([\u4e00-\u9fa5A-Za-z0-9]{1,12})[」』"]/)
    return { ok: true, data: { action: 'clear', name: m ? m[1] : '', reason: '说忘了这张脸' } }
  }
  if (/(锁住|锁定|记住|记下|存下|保存)/.test(s) && (subject.test(s) || target.test(s))) {
    const m =
      s.match(/(?:叫|名字是|名为|名)\s*[「『"]?([\u4e00-\u9fa5A-Za-z0-9]{1,12})/) ||
      s.match(/[「『"]([\u4e00-\u9fa5A-Za-z0-9]{1,12})[」』"]/) ||
      null
    return { ok: true, data: { action: 'lock', name: m ? m[1] : '', reason: '说记住这张脸' } }
  }
  return none
}

/**
 * 判画谁。
 *
 * 三种指代都要认，不能只认「你」：
 *   ① 人称代词：画你 / 画我
 *   ② 名字：画鲸鱼娘 / 画大肥鱼  ← 这是最常说的说法
 *   ③ 无指代：画只猫
 */
function pickTarget(s) {
  // 她的名字优先（不然「画大肥鱼」会被当成第三人称）
  if (/(大肥鱼|鲸鱼娘|肥鱼|鱼鱼|小鲸)/.test(s)) {
    // 「画大肥鱼和我」这种同时出现的，按她算
    return 'her'
  }
  if (/画\s*(你|她|自己|本人)/.test(s)) return 'her'
  if (/画\s*(我|咱)/.test(s)) return 'user'
  return 'none'
}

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
  const scene = sceneOf(scope)
  const isDm = scene === 'c2c'
  const isWeb = scene === 'web'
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
  // A5 的「开口」侧：聊到她有立场的事——这也是一个软信号（只加概率，不放宽硬条件）
  const stanceHit = opts.stanceHit === true && scene === 'group'
  if (stanceHit) soft.push('碰到我的立场')

  // 群聊里别人在正常聊天：她可以偶尔搭一句（用户 2026-12-09：不要变成「不 @ 就哑巴」）。
  // 只在没有别的软信号时启用，概率单独一个旋钮，默认比提问低。
  const banterOnly = !soft.length && scene === 'group' && text.trim().length >= 6
  if (banterOnly) soft.push('群里在聊')

  const win = opts.window
  if (win && Array.isArray(win.turns)) {
    const sinceMine = countSinceMine(win.turns)
    if (sinceMine >= SILENCE_TURNS) soft.push('冷场了')
  }

  if (!soft.length) {
    return { ok: true, data: { respond: false, reason: '没有信号', hard: false } }
  }

  // 冷却：刚插过就不再「插话」。
  // 2026-12-14 02:38 真事故：她刚回完「在呢，啥事」，紧接着主人问「你在干啥」，
  // 被这条冷却当成「插话」吞掉（audit: reply.silent reason=插话冷却中）。
  // 冷却只该压「还没轮到你说话时硬搭腔」，不该压「对话里被追问」：
  // 窗口最后一条就是她说的 → 对方是在接她的话，不冷却。
  const winTurns = Array.isArray(win?.turns) ? win.turns : []
  const lastTurn = winTurns.length ? winTurns[winTurns.length - 1] : null
  // 「正在和她聊」的两种形态都不该冷却：
  //  ① 窗口最后一条就是她说的 → 对方在接她（追问）；
  //  ② 窗口最后一条是对方、倒数第二条是她 → 对方在回她（连续对话）。
  // 2026-12-14 02:47 主人：「别人和她连续对话聊天呢，跟个傻逼一样不回话？」——
  // 冷却只该压「别人在聊、她没参与时硬搭腔」，压连续对话毫无意义。
  const lastMine = Boolean(lastTurn && lastTurn.mine)
  const prevMine = winTurns.length >= 2 && Boolean(winTurns[winTurns.length - 2]?.mine)
  const inDialogue = lastMine || prevMine
  const now = Number(opts.now) || Date.now()
  const lastAt = Number(opts.lastInsertAt) || 0
  // 冷却时长可配（设置→对话→插话冷却秒数）：0 = 关掉这条冷却。
  // 主人 2026-12-14 02:5x 明确：「冷却的意义在哪？」——留一个旋钮，让「别人在聊、她硬插」的
  // 抑制强度可调，而不是写死 120 秒。
  const cdMs = opts.cooldownMs == null
    ? INTENT.cooldownMs
    : Math.max(0, Number(opts.cooldownMs) || 0)
  // 主人不受冷却约束：主人找她不属于「插话」。
  // 2026-12-14 02:43 真日志：silent 里「插话冷却中」699 次，是最大的一条静音来源。
  if (cdMs > 0 && lastAt && now - lastAt < cdMs && !inDialogue && relation !== 'owner') {
    return {
      ok: true,
      data: { respond: false, reason: '插话冷却中', hard: false, cooldownLeftMs: cdMs - (now - lastAt) },
    }
  }

  const banterP = Number(opts.groupBanterP ?? INTENT.groupBanterP) || 0
  let p = banterOnly ? Math.min(banterP, INTENT.groupBanterP) : insertProbability({ seven: opts.seven ?? {}, relation })
  // 碰到立场：加成系数（冷却、沉默、硬信号逻辑都不变）
  if (stanceHit) p = Math.min(1, p * 1.25)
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
// gate:deferred: 意图分流要接多场景调度（阶段 1）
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

  // 冷场：窗口里连续 SILENCE_TURNS 条没人接 → 软信号「冷场了」
  const coldTurns = Array.from({ length: SILENCE_TURNS }, (_, i) => ({ who: `u${i}`, text: '嗯', mine: false }))
  const winCold = { turns: coldTurns }
  const rCold = decide({ scope: 'group:1', text: '今天好热' }, { window: winCold, rng: () => 0 })
  cases.push({ name: `窗口里 ${SILENCE_TURNS} 条没人接 → 冷场插话`, pass: rCold.data.reason.includes('冷场') && rCold.data.respond === true, got: rCold.data.reason })
  // 冷却：刚插过就不插
  const rCool = decide({ scope: 'group:1', text: '今天好热' }, { window: winCold, now: 1e12, lastInsertAt: 1e12 - 10_000, rng: () => 0 })
  cases.push({ name: '插话冷却内不再插', pass: rCool.data.respond === false && rCool.data.reason.includes('冷却'), got: rCool.data.reason })
  const winAfterHer = { turns: [...coldTurns.slice(1), { who: 'me', text: '在呢，啥事', mine: true }] }
  const rFollow = decide({ scope: 'group:1', text: '你在干啥' }, { window: winAfterHer, now: 1e12, lastInsertAt: 1e12 - 8_000, relation: 'owner', rng: () => 0 })
  cases.push({ name: '刚说完就被追问 → 不吞', pass: rFollow.data.respond === true, got: rFollow.data.reason })

  // 连续对话：对方回她的话（倒数第二条是她）也不冷却
  const rReplyToHer = decide({ scope: 'group:1', text: '那你吃了吗' }, { window: { turns: [{ mine: true, text: '刚下班' }, { mine: false, text: '那你吃了吗' }] }, lastInsertAt: Date.now() - 5_000, relation: 'stranger', now: Date.now(), rng: () => 0 })
  cases.push({ name: '对方回她的话 → 连续对话不吞', pass: rReplyToHer.data.reason !== '插话冷却中', got: rReplyToHer.data.reason })

  // 主人不受冷却约束（冷却只防「群里话痨」）
  const rOwnerCool = decide({ scope: 'group:1', text: '今天好热' }, { window: winCold, now: 1e12, lastInsertAt: 1e12 - 5_000, relation: 'owner', rng: () => 0 })
  cases.push({ name: '主人在冷却期内照常判', pass: rOwnerCool.data.reason !== '插话冷却中', got: rOwnerCool.data.reason })
  // 冷却秒数可配：0 = 关掉，不再吞任何软信号
  const rCoolOff = decide({ scope: 'group:1', text: '今天好热怎么办' }, { window: winCold, now: 1e12, lastInsertAt: 1e12 - 5_000, relation: 'stranger', cooldownMs: 0, rng: () => 0 })
  cases.push({ name: '冷却秒数=0 → 关掉冷却', pass: rCoolOff.data.reason !== '插话冷却中', got: rCoolOff.data.reason })
  // 概率上限
  cases.push({ name: '软信号概率 ≤ softCap', pass: rCold.data.p <= 0.25 + 1e-9 })

  // A5：「聊到我有立场的事」→ 概率加成、reason 带信号；但冷却照样挡
  const pBase = decide({ scope: 'group:1', text: '今天聊聊加班' }, { rng: () => 0.99 }).data.p
  const pHit = decide({ scope: 'group:1', text: '今天聊聊加班' }, { rng: () => 0.99, stanceHit: true }).data
  cases.push({
    name: '碰到立场 → 概率加成且 ≤ 1',
    pass: pHit.p > pBase && pHit.p <= 1 && pHit.reason.includes('碰到我的立场'),
    got: `${pBase} -> ${pHit.p}`,
  })
  const coolHit = decide(
    { scope: 'group:1', text: '今天聊聊加班' },
    { rng: () => 0, stanceHit: true, window: winCold, now: 1e12, lastInsertAt: 1e12 - 10_000 },
  )
  cases.push({ name: '立场不放宽冷却', pass: coolHit.data.respond === false && coolHit.data.reason.includes('冷却') })

  const r4 = decide({ scope: 'dm:9', text: '随便聊聊' }, {})
  cases.push({ name: '私聊必回', pass: r4.data.respond === true })

  // 不 @ 的群里闲聊：偶尔接一句（用户 2026-12-09「不要变成不@就哑巴」）
  const banter = decide({ scope: 'group:1', text: '今天服务器又抽风了' }, { rng: () => 0.05 })
  cases.push({
    name: '群里闲聊 → 低概率接话',
    pass: banter.data.reason.includes('群里在聊') && banter.data.respond === true && banter.data.p <= 0.2,
    got: `${banter.data.reason} p=${banter.data.p}`,
  })
  const banterOff = decide({ scope: 'group:1', text: '今天服务器又抽风了' }, { groupBanterP: 0, rng: () => 0 })
  cases.push({ name: 'groupBanterP=0 → 不接闲聊', pass: banterOff.data.respond === false, got: banterOff.data.reason })
  const short = decide({ scope: 'group:1', text: '在吗' }, { rng: () => 0 })
  cases.push({ name: '太短的句子不当闲聊', pass: short.data.reason.includes('提问'), got: short.data.reason })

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
  // 冷却只压非主人：主人找她不是「插话」（见 decide 内 relation !== 'owner'）
  const cooled = decide(
    { scope: 'group:1', text: '这个怎么办？' },
    { relation: 'familiar', seven: { joy: 1 }, rng: () => 0, lastInsertAt: Date.now() },
  )
  cases.push({ name: '插话冷却生效', pass: cooled.data.respond === false && cooled.data.reason === '插话冷却中' })

  // 冷场判定
  const turns = Array.from({ length: 10 }, () => ({ mine: false, text: '嗯' }))
  cases.push({ name: '冷场计数正确', pass: countSinceMine(turns) === 10 })
  cases.push({
    name: '我刚说过话冷场为 0',
    pass: countSinceMine([...turns, { mine: true }]) === 0,
  })

  /* ---- 画图意图（阶段 15） ---- */

  // 该认的
  const yes = [
    ['画你', 'her'],
    ['画我', 'user'],
    ['画一张鲸鱼娘在雪地里', 'her'],
    ['帮我画个猫', 'none'],
    ['来张头像', 'none'],
    ['来一张风景', 'none'],
    ['生成一张图', 'none'],
    ['出图', 'none'],
    ['开画', 'none'],
    ['画吧', 'none'],
    ['来两张 银发少女', 'none'],
    ['去使用工具画几张图发到群里', 'none'],
    ['画几张图发到群里', 'none'],
    ['画三张图发群里', 'none'],
  ]
  let yesOk = true
  for (const [t, want] of yes) {
    const r = isDrawRequest(t)
    if (!r.data.draw) {
      yesOk = false
      console.log(`     「${t}」应判为画图请求，实际：${r.data.reason}`)
    } else if (want !== 'none' && r.data.target !== want) {
      yesOk = false
      console.log(`     「${t}」画谁应为 ${want}，实际 ${r.data.target}`)
    }
  }
  cases.push({ name: `该认的 ${yes.length} 句全认对`, pass: yesOk })

  // 抽卡不是我的活（2026-12-09 主人定：那张角色池卡面是另一个 bot 发的）
  // 判据：isDrawRequest 必须说 no，否则她会抢成「画 2 张」；#抽卡 另由 commands.js 走说明文案
  const gacha = ['抽卡', '抽卡 银发少女在窗边看书', '抽两张 银发少女']
  let gOk = true
  for (const t of gacha) {
    if (isDrawRequest(t).data.draw) {
      gOk = false
      console.log(`     「${t}」是抽卡（别人的 bot），不该判成画图`)
    }
  }
  cases.push({ name: '抽卡不判成画图（不抢别人的活）', pass: gOk })

  // 必须排除的：疑问
  const questions = ['你能不能画啊', '画得出来吗', '你会画吗', '画个看看好不好']
  let qOk = true
  for (const t of questions) {
    if (isDrawRequest(t).data.draw) {
      qOk = false
      console.log(`     「${t}」是疑问，不该判成画图`)
    }
  }
  cases.push({ name: '疑问句不误判', pass: qOk })

  // 必须排除的：评价
  const praises = ['画得真好', '这画不错', '画得太棒了', '这张画好看']
  let pOk = true
  for (const t of praises) {
    if (isDrawRequest(t).data.draw) {
      pOk = false
      console.log(`     「${t}」是评价，不该判成画图`)
    }
  }
  cases.push({ name: '评价句不误判', pass: pOk })

  // 必须排除的：句中带「画」的普通话
  const neutral = ['她在画架前面', '这幅画是谁的', '我今天画画了']
  let nOk = true
  for (const t of neutral) {
    if (isDrawRequest(t).data.draw) {
      nOk = false
      console.log(`     「${t}」不是请求，不该判成画图`)
    }
  }
  cases.push({ name: '句中带「画」的普通话不误判', pass: nOk })

  /* ---- 过去式：在说画好的事，不是新请求（2026-12-10 m04805 主人提醒的冲突面） ---- */
  const pastTense = ['画完了吗', '画好啦', '画好了没', '画得挺像', '刚画了一张', '生成好的图发我']
  let ptOk = true
  for (const t of pastTense) {
    if (isDrawRequest(t).data.draw) {
      ptOk = false
      console.log(`     「${t}」在说画好的事，不该判成新请求`)
    }
  }
  cases.push({ name: '说「画完了」不误开画', pass: ptOk })

  /* ---- 锁脸 / 解锁（2026-12-08 主人定：自然语言也能锁） ---- */
  const locks = [
    ['锁住这个角色', 'lock', ''],
    ['记住这张脸，叫林月', 'lock', '林月'],
    ['把这个角色记下来，名字是顾清', 'lock', '顾清'],
    ['忘了这个角色', 'clear', ''],
  ]
  let lOk = true
  for (const [t, action, name] of locks) {
    const got = lockIntent(t).data
    if (got.action !== action || got.name !== name) {
      lOk = false
      console.log(`     「${t}」应为 ${action}/${name}，实际 ${got.action}/${got.name}`)
    }
  }
  cases.push({ name: '锁脸/解锁自然语言认得准', pass: lOk })

  const notLocks = ['记住我说的话', '画这个角色', '帮我记住明天交房租', '这张图不错']
  let nlOk = true
  for (const t of notLocks) {
    if (lockIntent(t).data.action) {
      nlOk = false
      console.log(`     「${t}」不该当成锁脸`)
    }
  }
  cases.push({ name: '不像锁脸的话不误判', pass: nlOk })

  return { ok: cases.every((c) => c.pass), cases }
}
