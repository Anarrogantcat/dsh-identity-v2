/**
 * 白名单 / 认主。
 *
 * 这件事的位置很关键：**它必须在 core/ 里，不在 channels/ 里。**
 * 旧库把这套写死在 gate.js（QQ 专用，1704 行，还顺手 import 了记忆、电竞、
 * 表情、管理一堆东西），结果是「谁能让她说话」这个规则跟 QQ 长在了一起。
 * 换成 web 或别的平台就得重写一遍。
 *
 * 这里只认 Event.scope 和 config，不认识 QQ、不认识群号、不认识 NapCat。
 *
 * 三份名单：
 *   roles.owners    主人 —— 永远放行，且能给别人发绑定码
 *   scope.groups    群白名单 —— 不在名单的群，不理
 *   scope.dmUsers   私聊白名单 —— 不在名单的人私聊，不理
 *
 * 默认是**开着**的（scope.enforce = true）。空的名单意味着谁都不理。
 * 首次私聊自动认主默认关闭（scope.firstDmClaimsOwnership = false）：
 *   未配置主人时不会让第一个私聊者成为 owner，必须先在本机配置 roles.owners
 *   （或 Telegram 对应名单）/ 用受信任的绑定码认主。
 * 只有显式设 scope.firstDmClaimsOwnership = true 才启用旧的自动认主；该项是
 * 纯 opt-in，缺字段/写错都按 false 处理，宁可拒绝认主也不误放最高权限。
 */
import { audit } from './infra/audit.js'
import { randomBytes } from 'node:crypto'

/** 绑定码的用途。不一样的地方绑上去，进不一样的名单 */
export const PURPOSE = Object.freeze({
  owner: 'owner',
  group: 'group',
  dm: 'dm',
})

export const PURPOSE_TEXT = Object.freeze({
  owner: 'Owner（最高权限）',
  group: '本群白名单',
  dm: '私聊白名单',
})

/** 绑定码活多久 */
export const CODE_TTL_MS = 10 * 60_000

/**
 * scope 拆成 {kind, id}。
 * 只认 event.js 定义过的三种前缀，别的一律当中断处理 ——
 * 宁可拒一条，也不要让不认识的 scope 混进核心。
 */
export function parseScope(scope) {
  const s = String(scope ?? '')
  const i = s.indexOf(':')
  if (i <= 0) return { ok: false, kind: '', id: '' }
  const kind = s.slice(0, i)
  const id = s.slice(i + 1)
  if (!id) return { ok: false, kind: '', id: '' }
  if (!['group', 'dm', 'web'].includes(kind)) return { ok: false, kind: '', id: '' }
  return { ok: true, kind, id }
}

/** 名单里有没有这个人（宽松比较：数字/字符串都行，空值一律不算） */
function has(list, id) {
  if (!Array.isArray(list)) return false
  const want = String(id ?? '').trim()
  if (!want) return false
  return list.some((x) => String(x ?? '').trim() === want)
}

/**
 * 这个事件里的 who 是不是主人。
 *
 * 身份按渠道隔离：QQ 主人号不能自动成为 Telegram 主人，Telegram 名单里的
 * 真正主人也能被关系层/指令层一致识别。没有 channel 的旧事件按 QQ 处理，
 * 保持原有测试与调用方兼容。
 */
export function isOwnerEvent(ev = {}, cfg = {}) {
  const who = ev?.who == null ? '' : String(ev.who).trim()
  if (!who) return false
  const owners = ev?.channel === 'telegram'
    ? cfg?.transport?.telegram?.owners
    : cfg?.roles?.owners
  return has(owners, who)
}

/**
 * 判断这条事件放不放行。
 *
 * @param {{ev:object, cfg:object}} req
 * @returns {{ok:boolean, code:string, reason:string, isOwner:boolean, kind:string, id:string}}
 *   ok:false 时 code 说明原因，调用方**不要**据此回复用户
 *   （不在名单的人不该知道她在这儿）。
 */
export function check(req = {}) {
  const ev = req.ev ?? {}
  const cfg = req.cfg ?? {}
  const scope = cfg?.scope ?? {}
  const owners = cfg?.roles?.owners

  const p = parseScope(ev.scope)
  const deny = (code, reason) => ({ ok: false, code, reason, isOwner: false, kind: p.kind, id: p.id })

  // scope 都不会拆就别往下走
  if (!p.ok) return deny('bad_scope', `scope 拆不开：${ev.scope}`)

  // 白名单关着 → 全放（旧行为，方便调试）
  if (scope.enforce === false) {
    return { ok: true, code: 'open', reason: '白名单关着', isOwner: has(owners, ev.who), kind: p.kind, id: p.id }
  }

  const who = ev.who == null ? '' : String(ev.who)
  // Telegram 的主人名单单独一份：QQ 的 id 和 Telegram 的 id 是两套号码，
  // 混在一张表里等于永远对不上（2026-12-11 真机：主人 tg 私聊被当陌生人拦）。
  const tgOwners = cfg?.transport?.telegram?.owners
  const tgOwner = ev?.channel === 'telegram' && has(tgOwners, who)
  const isOwner = isOwnerEvent(ev, cfg)

  // 主人永远放行（包括主人所在的任何群）
  if (isOwner) {
    return { ok: true, code: tgOwner ? 'tg-owner' : 'owner', reason: tgOwner ? 'Telegram 主人' : '主人', isOwner: true, kind: p.kind, id: p.id }
  }

  // web 域：谁在操作这台机器就是谁，不让它卡白名单，
  // 否则面板自己都打不开。真正的门在宿主登录态那一层。
  if (p.kind === 'web') {
    return { ok: true, code: 'web', reason: 'web 会话', isOwner: false, kind: p.kind, id: p.id }
  }

  if (p.kind === 'group') {
    if (has(scope.groups, p.id)) {
      return { ok: true, code: 'group-listed', reason: '本群在白名单', isOwner: false, kind: p.kind, id: p.id }
    }
    return deny('group-not-listed', `群 ${p.id} 不在白名单`)
  }

  if (p.kind === 'dm') {
    // 首次认主是可选的（必须显式 true），并且必须先于好友/群成员/dmUsers 放行判断。
    // 以前好友私聊走 dm-from-friend 直接返回 isOwner:false，owners 一直为空；
    // 后来的非好友反而命中 claim-owner，拿走主人权限（2026-12-15 审查整改）。
    const empty = (!Array.isArray(owners) || owners.length === 0) && (!Array.isArray(tgOwners) || tgOwners.length === 0)
    if (empty && scope.firstDmClaimsOwnership === true) {
      return {
        ok: true,
        code: 'claim-owner',
        reason: 'owners 还是空的，第一个私聊的人认成主人',
        isOwner: true,
        kind: p.kind,
        id: p.id,
        claim: true,
      }
    }
    if (has(scope.dmUsers, who)) {
      return { ok: true, code: 'dm-listed', reason: '私聊在白名单', isOwner: false, kind: p.kind, id: p.id }
    }
    // 旧库的 dmFromGroupMembers：群成员私聊过来也算放行。
    // 语义是「她在哪个群被允许，那个群的人私聊她就允许」——
    // 不逐个记人，靠通道在 Event.raw 里标一句 inListedGroup。
    // 这是旧库就有的行为，搬配置时必须一起搬，否则名单里那两个群的人私聊会突然被拦。
    if (scope.dmFromGroupMembers === true && ev.inListedGroup === true) {
      return { ok: true, code: 'dm-from-group', reason: '群成员私聊（dmFromGroupMembers）', isOwner: false, kind: p.kind, id: p.id }
    }
    // 好友私聊：连接层问得到「这人是不是好友」就标 isFriend。
    // 默认开（dmFromFriends !== false）——好友本来就是你允许私聊的人；
    // 非好友仍被拦，不会因为开了这个把陌生人放进来。
    if (scope.dmFromFriends !== false && ev.isFriend === true) {
      return { ok: true, code: 'dm-from-friend', reason: '好友私聊（dmFromFriends）', isOwner: false, kind: p.kind, id: p.id }
    }
    return deny('dm-not-listed', `私聊用户 ${who || '(无)'} 不在白名单`)
  }

  return deny('unknown', '没匹配到规则')
}

/**
 * 真的把「首次认主」写进配置。
 * 不放在 check() 里是因为 check 要纯 —— 判断和写配置分开，测试才好写。
 *
 * @returns {Promise<{ok:boolean, changed:boolean, error?:string}>}
 */
export async function claimOwner({ ev, cfg, save }) {
  const who = ev?.who == null ? '' : String(ev.who)
  if (!who) return { ok: false, changed: false, error: '没有用户 id，认不了主' }
  // Telegram 的主人是它自己那套 id：写进 transport.telegram.owners，
  // 不然写进 QQ 名单等于记了个永远对不上的号码。
  if (ev?.channel === 'telegram') {
    if (!cfg.transport) cfg.transport = {}
    if (!cfg.transport.telegram) cfg.transport.telegram = {}
    const tgKnown = Array.isArray(cfg.transport.telegram.owners) ? cfg.transport.telegram.owners : []
    if (tgKnown.length > 0) return { ok: true, changed: false }
    cfg.transport.telegram.owners = [...tgKnown, who]
    if (typeof save === 'function') {
      const r = await save(cfg)
      if (r?.ok === false) return { ok: false, changed: false, error: r.error ?? '写配置失败' }
    }
    void audit('gate.claimOwner', { who: who.slice(0, 16), channel: 'telegram', eventClass: 'state-change' })
    return { ok: true, changed: true }
  }
  const owners = Array.isArray(cfg?.roles?.owners) ? cfg.roles.owners : []
  if (owners.length > 0) return { ok: true, changed: false }
  if (!cfg.roles) cfg.roles = {}
  cfg.roles.owners = [...owners, who]
  if (typeof save === 'function') {
    const r = await save(cfg)
    if (r?.ok === false) return { ok: false, changed: false, error: r.error ?? '写配置失败' }
  }
  void audit('gate.claimOwner', { who: who.slice(0, 16), eventClass: 'state-change' })
  return { ok: true, changed: true }
}

/* ---------------- 绑定码 ---------------- */

/**
 * 绑定码存在内存里。
 * 这是有意的：码的寿命是 10 分钟，重启就该全失效，
 * 落盘反而会让「重启后旧码还能用」变成漏洞。
 */
const codes = new Map() // code -> { purpose, expiresAt }

/** 8 位，够短能念，够长不至于瞎猜中 */
function newCode() {
  // 去掉 0/O/1/I 这些念起来会搞混的
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const buf = randomBytes(8)
  let out = ''
  for (let i = 0; i < 8; i++) out += alphabet[buf[i] % alphabet.length]
  return out
}

/**
 * 生成一个绑定码（面板调）。
 * @param {{purpose:string, now?:number, ttlMs?:number}} req
 */
export function issueCode(req = {}) {
  const purpose = String(req.purpose ?? '')
  if (!Object.values(PURPOSE).includes(purpose)) {
    return { ok: false, code: 'not_allowed', error: `未知用途：${purpose || '(空)'}` }
  }
  const now = Number(req.now) || Date.now()
  const ttlMs = Number(req.ttlMs) || CODE_TTL_MS
  // 顺手清掉过期的，别让 Map 长虫子
  for (const [k, v] of codes) if (v.expiresAt <= now) codes.delete(k)
  const code = newCode()
  codes.set(code, { purpose, expiresAt: now + ttlMs })
  void audit('gate.issueCode', { purpose, eventClass: 'decision' })
  return { ok: true, data: { code, purpose, expiresAt: now + ttlMs, text: PURPOSE_TEXT[purpose] } }
}

/**
 * 用掉一个绑定码。成功就把对应的 id 写进名单。
 *
 * @param {{code:string, ev:object, cfg:object, now?:number, save?:Function}} req
 */
export async function redeemCode(req = {}) {
  const now = Number(req.now) || Date.now()
  const code = String(req.code ?? '').trim().toUpperCase()
  const ev = req.ev ?? {}
  const cfg = req.cfg ?? {}
  const p = parseScope(ev.scope)

  if (!code) return { ok: false, code: 'bad_request', error: '没给绑定码' }
  if (!p.ok) return { ok: false, code: 'bad_scope', error: 'scope 拆不开' }

  const rec = codes.get(code)
  if (!rec) return { ok: false, code: 'not_found', error: '绑定码不对' }
  if (rec.expiresAt <= now) {
    codes.delete(code)
    return { ok: false, code: 'expired', error: '绑定码过期了' }
  }

  const who = ev.who == null ? '' : String(ev.who)
  if (!cfg.scope) cfg.scope = {}
  if (!cfg.roles) cfg.roles = {}
  if (!Array.isArray(cfg.scope.groups)) cfg.scope.groups = []
  if (!Array.isArray(cfg.scope.dmUsers)) cfg.scope.dmUsers = []
  if (!Array.isArray(cfg.roles.owners)) cfg.roles.owners = []

  const added = []
  if (rec.purpose === PURPOSE.owner) {
    if (!who) return { ok: false, code: 'bad_scope', error: '私聊才认主，拿不到用户 id' }
    if (!has(cfg.roles.owners, who)) {
      cfg.roles.owners.push(who)
      added.push('roles.owners')
    }
    if (!has(cfg.scope.dmUsers, who)) {
      cfg.scope.dmUsers.push(who)
      added.push('scope.dmUsers')
    }
  } else if (rec.purpose === PURPOSE.group) {
    if (p.kind !== 'group') return { ok: false, code: 'bad_scope', error: '这个码只能在群里用' }
    if (!has(cfg.scope.groups, p.id)) {
      cfg.scope.groups.push(p.id)
      added.push('scope.groups')
    }
    // 顺便把发码的人认进私聊名单，省得他私聊还要再绑一次
    if (who && !has(cfg.scope.dmUsers, who)) {
      cfg.scope.dmUsers.push(who)
      added.push('scope.dmUsers')
    }
  } else if (rec.purpose === PURPOSE.dm) {
    if (!who) return { ok: false, code: 'bad_scope', error: '拿不到用户 id' }
    if (!has(cfg.scope.dmUsers, who)) {
      cfg.scope.dmUsers.push(who)
      added.push('scope.dmUsers')
    }
  }

  // 用掉就删：一个码只能用一次
  codes.delete(code)

  if (typeof req.save === 'function' && added.length) {
    const r = await req.save(cfg)
    if (r?.ok === false) return { ok: false, code: 'write_failed', error: r.error ?? '写配置失败' }
  }

  void audit('gate.bind', { purpose: rec.purpose, added: added.join(','), eventClass: 'state-change' })
  return {
    ok: true,
    data: {
      purpose: rec.purpose,
      text: PURPOSE_TEXT[rec.purpose] ?? rec.purpose,
      added,
      // 已经绑过也算成功，但要能说清是「本来就在」
      already: added.length === 0,
    },
  }
}

/** 测试用：清空所有码 */
// gate:test-only
export function _clearCodes() {
  codes.clear()
}

/** 诊断用：还有几个码、都是干什么的（不吐码本身） */
export function codeStats(now = Date.now()) {
  let live = 0
  const byPurpose = {}
  for (const [, v] of codes) {
    if (v.expiresAt <= now) continue
    live += 1
    byPurpose[v.purpose] = (byPurpose[v.purpose] ?? 0) + 1
  }
  return { live, byPurpose }
}

/* ---------------- 自检 ---------------- */

export async function selfTest() {
  const cases = []
  const c = (name, pass, got) => cases.push({ name, pass, got })

  const baseCfg = () => ({ roles: { owners: ['owner1'] }, scope: { enforce: true, groups: ['g1'], dmUsers: ['u1'] } })
  const evOf = (scope, who) => ({ scope, who })

  // ---- 拆 scope ----
  c('group scope 拆得开', parseScope('group:123').id === '123' && parseScope('group:123').kind === 'group')
  c('dm scope 拆得开', parseScope('dm:abc').kind === 'dm' && parseScope('dm:abc').id === 'abc')
  c('没有冒号算非法', parseScope('group123').ok === false)
  c('空 id 算非法', parseScope('group:').ok === false)
  c('不认识的前缀算非法', parseScope('qq:123').ok === false, parseScope('qq:123').kind)
  c('空字符串算非法', parseScope('').ok === false)

  // ---- 主人 ----
  {
    const r = check({ ev: evOf('group:notlisted', 'owner1'), cfg: baseCfg() })
    c('主人在任何群都放行', r.ok === true && r.code === 'owner', r.code)
  }

  // ---- 群白名单 ----
  {
    const r = check({ ev: evOf('group:g1', 'stranger'), cfg: baseCfg() })
    c('名单里的群放行', r.ok === true && r.code === 'group-listed', r.code)
  }
  {
    const r = check({ ev: evOf('group:g2', 'stranger'), cfg: baseCfg() })
    c('名单外的群拦住', r.ok === false && r.code === 'group-not-listed', r.code)
  }

  // ---- 私聊白名单 ----
  {
    const r = check({ ev: evOf('dm:u1', 'u1'), cfg: baseCfg() })
    c('名单里的私聊放行', r.ok === true && r.code === 'dm-listed', r.code)
  }
  {
    const r = check({ ev: evOf('dm:u9', 'u9'), cfg: baseCfg() })
    c('名单外的私聊拦住', r.ok === false && r.code === 'dm-not-listed', r.code)
  }

  // ---- 群成员私聊（dmFromGroupMembers，从旧库搬过来的语义）----
  {
    const cfg = () => ({ roles: { owners: ['boss'] }, scope: { enforce: true, groups: ['g1'], dmUsers: [], dmFromGroupMembers: true } })
    const inG = check({ ev: { scope: 'dm:u1', who: 'u1', inListedGroup: true }, cfg: cfg() })
    c('群成员私聊放行', inG.ok === true && inG.code === 'dm-from-group', inG.code)
    const notIn = check({ ev: { scope: 'dm:u2', who: 'u2', inListedGroup: false }, cfg: cfg() })
    c('非群成员私聊拦住', notIn.ok === false && notIn.code === 'dm-not-listed', notIn.code)
    const off = cfg()
    off.scope.dmFromGroupMembers = false
    const disabled = check({ ev: { scope: 'dm:u1', who: 'u1', inListedGroup: true }, cfg: off })
    c('开关关掉就不放行', disabled.ok === false, disabled.code)
    // 缺字段一律当 false：宁可让人绑一次码，也不凭空放行
    const missing = check({ ev: { scope: 'dm:u1', who: 'u1' }, cfg: cfg() })
    c('没有 inListedGroup 标记时按不放行', missing.ok === false, missing.code)
  }

  // ---- 好友私聊（dmFromFriends，默认开）----
  {
    const cfg = () => ({ roles: { owners: ['boss'] }, scope: { enforce: true, groups: ['g1'], dmUsers: [] } })
    const friend = check({ ev: { scope: 'dm:u1', who: 'u1', isFriend: true }, cfg: cfg() })
    c('好友私聊默认放行', friend.ok === true && friend.code === 'dm-from-friend', friend.code)
    const notFriend = check({ ev: { scope: 'dm:u2', who: 'u2', isFriend: false }, cfg: cfg() })
    c('非好友私聊拦住', notFriend.ok === false && notFriend.code === 'dm-not-listed', notFriend.code)
    const off = cfg()
    off.scope.dmFromFriends = false
    const disabled = check({ ev: { scope: 'dm:u1', who: 'u1', isFriend: true }, cfg: off })
    c('dmFromFriends 关掉就不放行', disabled.ok === false, disabled.code)
    const missing = check({ ev: { scope: 'dm:u1', who: 'u1' }, cfg: cfg() })
    c('没有 isFriend 标记时按不放行', missing.ok === false, missing.code)
  }

  // ---- web 域不卡白名单 ----
  {
    const r = check({ ev: evOf('web:s1', 'nobody'), cfg: baseCfg() })
    c('web 会话不卡白名单（否则面板自己也进不来）', r.ok === true && r.code === 'web', r.code)
  }

  // ---- 首次认主（必须显式 opt-in；缺字段不放行）----
  {
    const cfg = { roles: { owners: [] }, scope: { enforce: true, groups: [], dmUsers: [], firstDmClaimsOwnership: true } }
    const r = check({ ev: evOf('dm:newbie', 'newbie'), cfg })
    c('显式 true 才启用首次认主', r.ok === true && r.claim === true, r.code)
  }
  {
    const cfg = { roles: { owners: [] }, scope: { enforce: true, groups: [], dmUsers: [] } }
    const r = check({ ev: evOf('dm:newbie', 'newbie'), cfg })
    c('缺字段默认不认主', r.ok === false && r.code === 'dm-not-listed' && !r.claim, r.code)
  }
  {
    const cfg = { roles: { owners: [] }, scope: { enforce: true, firstDmClaimsOwnership: false } }
    const r = check({ ev: evOf('dm:newbie', 'newbie'), cfg })
    c('关掉首次认主后就不认', r.ok === false && r.code === 'dm-not-listed', r.code)
  }
  {
    const cfg = { roles: { owners: ['already'] }, scope: { enforce: true, groups: [], dmUsers: [] } }
    const r = check({ ev: evOf('dm:newbie', 'newbie'), cfg })
    c('已经有主人时不许再认', r.ok === false, r.code)
  }

  // ---- 白名单关掉 ----
  {
    const cfg = { roles: { owners: [] }, scope: { enforce: false } }
    const r = check({ ev: evOf('group:anything', 'x'), cfg })
    c('enforce=false 时全放（旧行为）', r.ok === true && r.code === 'open', r.code)
  }

  // ---- 名单是脏数据也不许误放 ----
  {
    const cfg = { roles: { owners: null }, scope: { enforce: true, groups: 'not-an-array', dmUsers: [null, ''] } }
    const r = check({ ev: evOf('group:g1', 'x'), cfg })
    c('groups 不是数组时按空处理（宁可拒，不可放）', r.ok === false, r.code)
  }
  {
    const cfg = { roles: { owners: ['123'] }, scope: { enforce: true } }
    const r = check({ ev: evOf('group:123', 'x'), cfg })
    c('群号当 id 用时不会被误当成主人', r.ok === false, r.code)
  }
  {
    const cfg = { roles: { owners: [123] }, scope: { enforce: true } }
    const r = check({ ev: evOf('dm:123', '123'), cfg })
    c('数字 id 和字符串 id 能对上', r.ok === true && r.isOwner === true, r.code)
  }

  // ---- 认主真的写进去 ----
  {
    _clearCodes()
    const cfg = { roles: { owners: [] }, scope: {} }
    const r = await claimOwner({ ev: evOf('dm:newbie', 'newbie'), cfg })
    c('认主后 owners 里有他', r.changed === true && cfg.roles.owners.includes('newbie'), JSON.stringify(cfg.roles.owners))
    c('已有主人时不重复认', (await claimOwner({ ev: evOf('dm:x', 'x'), cfg })).changed === false)
  }
  {
    const r = await claimOwner({ ev: evOf('dm:newbie', ''), cfg: { roles: { owners: [] }, scope: {} } })
    c('没有 who 就认不了主', r.ok === false, r.code ?? r.error)
  }

  // ---- 绑定码 ----
  {
    _clearCodes()
    const i = issueCode({ purpose: 'group', now: 1000 })
    c('发码成功', i.ok === true && /^[A-Z0-9]{8}$/.test(i.data.code), i.data?.code)
    c('码里没有容易看错的字符', !/[01OI]/.test(i.data.code), i.data?.code)
  }
  {
    _clearCodes()
    c('未知用途不许发码', issueCode({ purpose: 'admin' }).ok === false)
  }
  {
    _clearCodes()
    const cfg = { roles: { owners: ['o'] }, scope: { enforce: true, groups: [], dmUsers: [] } }
    const i = issueCode({ purpose: 'group', now: 1000 })
    const r = await redeemCode({ code: i.data.code, ev: evOf('group:g7', 'someone'), cfg, now: 1001 })
    c('群码把群写进名单', r.ok === true && cfg.scope.groups.includes('g7'), JSON.stringify(cfg.scope.groups))
    c('同时把发码人加进私聊名单', cfg.scope.dmUsers.includes('someone'))
    // 用过就不能再用
    const again = await redeemCode({ code: i.data.code, ev: evOf('group:g8', 'x'), cfg, now: 1002 })
    c('一个码只能用一次', again.ok === false && again.code === 'not_found', again.code)
  }
  {
    _clearCodes()
    const cfg = { roles: { owners: ['o'] }, scope: { enforce: true, groups: [], dmUsers: [] } }
    const i = issueCode({ purpose: 'group', now: 1000 })
    const r = await redeemCode({ code: i.data.code, ev: evOf('dm:u5', 'u5'), cfg, now: 1001 })
    c('群码不能在私聊里用', r.ok === false && r.code === 'bad_scope', r.code)
  }
  {
    _clearCodes()
    const cfg = { roles: { owners: ['o'] }, scope: { enforce: true, groups: [], dmUsers: [] } }
    const i = issueCode({ purpose: 'dm', now: 1000, ttlMs: 10 })
    const r = await redeemCode({ code: i.data.code, ev: evOf('dm:u6', 'u6'), cfg, now: 1011 })
    c('过期的码不能用', r.ok === false && r.code === 'expired', r.code)
  }
  {
    _clearCodes()
    const cfg = { roles: { owners: [], }, scope: { enforce: true, groups: [], dmUsers: [] } }
    const i = issueCode({ purpose: 'owner', now: 1000 })
    const r = await redeemCode({ code: i.data.code, ev: evOf('dm:boss', 'boss'), cfg, now: 1001 })
    c('owner 码把人和私聊都加进去', r.ok === true && cfg.roles.owners.includes('boss') && cfg.scope.dmUsers.includes('boss'))
  }
  {
    _clearCodes()
    c('小写也能用（人不会照抄大小写）', (await redeemCode({
      code: (issueCode({ purpose: 'dm', now: 1 }).data.code || '').toLowerCase(),
      ev: evOf('dm:u', 'u'),
      cfg: { roles: { owners: [] }, scope: {} },
      now: 2,
    })).ok === true)
  }
  {
    _clearCodes()
    const cfg = { roles: { owners: [] }, scope: {} }
    const i = issueCode({ purpose: 'dm', now: 1000 })
    const r1 = await redeemCode({ code: i.data.code, ev: evOf('dm:u', 'u'), cfg, now: 1001 })
    // 第二个码把同一个人再绑一次，要说「本来就在」而不是假装加了什么
    const i2 = issueCode({ purpose: 'dm', now: 1000 })
    const r2 = await redeemCode({ code: i2.data.code, ev: evOf('dm:u', 'u'), cfg, now: 1001 })
    c('第一次绑有 added', r1.data.added.length > 0, JSON.stringify(r1.data.added))
    c('重复绑标成 already 且 added 为空', r2.ok === true && r2.data.already === true, JSON.stringify(r2.data))
  }
  {
    _clearCodes()
    c('没给码直接拒', (await redeemCode({ ev: evOf('dm:u', 'u'), cfg: {} })).code === 'bad_request')
  }
  {
    _clearCodes()
    c('码不存在说 not_found', (await redeemCode({ code: 'ZZZZZZZZ', ev: evOf('dm:u', 'u'), cfg: { roles: {}, scope: {} } })).code === 'not_found')
  }
  {
    _clearCodes()
    issueCode({ purpose: 'dm', now: 1000 })
    c('过期码会被顺手清掉', codeStats(1000 + CODE_TTL_MS + 1).live === 0, JSON.stringify(codeStats(1000 + CODE_TTL_MS + 1)))
    c('没过期的还在', codeStats(1000 + 1000).live === 1)
  }

  // ---- 列表脏数据 ----
  {
    const cfg = { roles: { owners: ['a', null, '', '  b  '] }, scope: { enforce: true } }
    c('前后空格不影响匹配', check({ ev: evOf('dm:b', 'b'), cfg }).isOwner === true)
    c('null 空串不会把人放进来', check({ ev: evOf('dm:', ''), cfg }).ok === false)
  }

  _clearCodes()
  return { ok: cases.every((x) => x.pass), cases }
}
