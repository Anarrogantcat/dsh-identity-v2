/**
 * 指令层：以 # 开头的短命令。#绑定 / #状态 / #帮助 / #白名单。
 *
 * 为什么单独一层而不是塞进 mind：
 *   指令是**确定的**（输入决定输出），不该走模型，也不该被情绪、记忆、
 *   白名单（除绑定本身）影响。放在这里，测试能一条条断言，
 *   而且模型挂了指令照样能用 —— 这是「她坏了我还能救」的最后一根绳。
 *
 * 这一层不认识 QQ：只吃 Event，吐一句回复文本。通道层负责发出去。
 */
import { redeemCode, issueCode, codeStats, PURPOSE, PURPOSE_TEXT } from './gate.js'

/** 命令前缀。只认这两种，别的当普通聊天 */
export const PREFIXES = Object.freeze(['#', '＃'])

/** 命令表。name 之外还接受别名 */
export const COMMANDS = Object.freeze([
  { name: '绑定', alias: ['bind'], usage: '#绑定 <8位绑定码>', desc: '用面板生成的码把自己/本群加进白名单' },
  { name: '状态', alias: ['status'], usage: '#状态', desc: '看她现在的状态' },
  { name: '帮助', alias: ['help', '?'], usage: '#帮助', desc: '列出所有命令' },
  { name: '白名单', alias: ['whitelist'], usage: '#白名单', desc: '看当前白名单（只给主人）' },
])

/**
 * 把一条文本拆成 {name, args}。
 * 不是指令返回 {ok:false, code:'not-command'}，调用方据此放行给聊天。
 */
export function parse(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return { ok: false, code: 'empty' }
  const first = raw[0]
  if (!PREFIXES.includes(first)) return { ok: false, code: 'not-command' }

  // 去掉前缀后按空白切；中文习惯不打空格，所以「#绑定ABCD1234」也要能拆
  const body = raw.slice(1).trim()
  if (!body) return { ok: false, code: 'no-name' }

  const m = body.match(/^(\S+?)(?:\s+([\s\S]*))?$/)
  const head = (m?.[1] ?? '').trim()
  const rest = (m?.[2] ?? '').trim()

  // 形如「#绑定ABCD1234」：把已知命令名从头部摘出来，剩下的当参数
  for (const c of COMMANDS) {
    const names = [c.name, ...(c.alias ?? [])]
    for (const n of names) {
      if (head === n) return { ok: true, name: c.name, args: rest, raw }
      // 中文命令后直接跟参数（没有空格）
      if (head.startsWith(n) && head.length > n.length && /[^\x00-\x7F]/.test(n)) {
        return { ok: true, name: c.name, args: head.slice(n.length).trim() || rest, raw }
      }
    }
  }
  return { ok: false, code: 'unknown-command', name: head, raw }
}

/** 帮助文本 */
export function helpText() {
  const lines = ['可用命令：']
  for (const c of COMMANDS) lines.push(`  ${c.usage}  — ${c.desc}`)
  return lines.join('\n')
}

/** 简洁状态文本（不查磁盘，只回答「在不在」这类基本问题） */
export function statusText(ctx = {}) {
  const g = codeStats()
  const parts = [
    `主人：${ctx.owners?.length ? ctx.owners.length + ' 位' : '还没认主'}`,
    `群白名单：${ctx.groups?.length ?? 0}`,
    `私聊白名单：${ctx.dmUsers?.length ?? 0}`,
    `待用绑定码：${g.live}`,
  ]
  return `状态：${parts.join('，')}`
}

/**
 * 执行一条指令。
 *
 * @param {{ev:object, cfg:object, save?:Function, now?:number}} req
 * @returns {Promise<{handled:boolean, ok:boolean, code?:string, say?:string}>}
 */
export async function dispatch(req = {}) {
  const ev = req.ev ?? {}
  const cfg = req.cfg ?? {}
  const p = parse(ev.text)
  if (!p.ok) {
    // 「带了 # 但名字不认识」仍然是指令 —— 要回帮助，不能当聊天放过去，
    // 否则用户打错命令会得到一段莫名其妙的闲聊回复。
    if (p.code === 'unknown-command') {
      return { handled: true, ok: false, code: 'unknown-command', say: `不认识的命令。${helpText()}` }
    }
    return { handled: false, ok: false, code: p.code }
  }

  switch (p.name) {
    case '帮助':
      return { handled: true, ok: true, say: helpText() }

    case '状态':
      return {
        handled: true,
        ok: true,
        say: statusText({
          owners: cfg?.roles?.owners,
          groups: cfg?.scope?.groups,
          dmUsers: cfg?.scope?.dmUsers,
        }),
      }

    case '白名单': {
      const owners = cfg?.roles?.owners ?? []
      const who = ev.who == null ? '' : String(ev.who)
      const isOwner = owners.some((o) => String(o) === who)
      if (!isOwner) {
        // 不给名单本身：告诉了陌生人就有社工价值
        return { handled: true, ok: false, code: 'not-allowed', say: '这个只有主人能看。' }
      }
      const fmt = (arr) => (Array.isArray(arr) && arr.length ? arr.join('、') : '（空）')
      return {
        handled: true,
        ok: true,
        say: [
          `主人：${fmt(owners)}`,
          `群白名单：${fmt(cfg?.scope?.groups)}`,
          `私聊白名单：${fmt(cfg?.scope?.dmUsers)}`,
        ].join('\n'),
      }
    }

    case '绑定': {
      const code = String(p.args ?? '').trim()
      if (!code) {
        return {
          handled: true,
          ok: false,
          code: 'bad_request',
          say: '用法：#绑定 <8 位绑定码>（在面板里生成）',
        }
      }
      const r = await redeemCode({ code, ev, cfg, save: req.save, now: req.now })
      if (!r.ok) {
        const map = {
          not_found: '绑定码不对。',
          expired: '绑定码过期了，去面板重新生成一个。',
          bad_scope: '这个码不能在这里用。',
          write_failed: '码是对的，但保存失败，稍后再试。',
        }
        return { handled: true, ok: false, code: r.code, say: map[r.code] ?? `绑定失败：${r.error ?? r.code}` }
      }
      const what = PURPOSE_TEXT[r.data.purpose] ?? r.data.purpose
      return {
        handled: true,
        ok: true,
        say: r.data.already ? `已经绑过了（${what}）。` : `绑定成功：${what}。现在可以发 #帮助 看命令。`,
      }
    }

    default:
      return { handled: true, ok: false, code: 'unknown-command', say: `不认识的命令。${helpText()}` }
  }
}

/** 自检 */
export async function selfTest() {
  const cases = []
  const c = (name, pass, got) => cases.push({ name, pass, got })

  // ---- parse ----
  c('普通聊天不算指令', parse('今天天气不错').code === 'not-command')
  c('空文本不算', parse('   ').code === 'empty')
  c('#帮助 能认', parse('#帮助').ok === true && parse('#帮助').name === '帮助')
  c('全角 # 也认', parse('＃状态').ok === true && parse('＃状态').name === '状态')
  c('别名 help 能认', parse('#help').name === '帮助')
  c('带空格参数', parse('#绑定 ABCD2345').name === '绑定' && parse('#绑定 ABCD2345').args === 'ABCD2345')
  c('不带空格的中文参数', parse('#绑定ABCD2345').name === '绑定' && parse('#绑定ABCD2345').args === 'ABCD2345')
  c('未知命令要报出来', parse('#拉黑他').code === 'unknown-command')
  c('只有井号', parse('#').code === 'no-name')

  // ---- 帮助 ----
  c('帮助里有绑定和状态', /#绑定/.test(helpText()) && /#状态/.test(helpText()))

  // ---- dispatch：不需要配置的 ----
  {
    const r = await dispatch({ ev: { text: '#帮助' }, cfg: {} })
    c('帮助能执行', r.handled === true && r.ok === true && /#绑定/.test(r.say))
  }
  {
    const r = await dispatch({ ev: { text: '闲聊' }, cfg: {} })
    c('非指令不接管（交回聊天）', r.handled === false)
  }
  {
    const r = await dispatch({ ev: { text: '#状态' }, cfg: { roles: { owners: ['a'] }, scope: { groups: ['1'], dmUsers: [] } } })
    c('状态能报出数量', r.ok === true && /群白名单：1/.test(r.say), r.say)
  }

  // ---- 白名单只有主人能看 ----
  {
    const cfg = { roles: { owners: ['boss'] }, scope: { groups: ['g1'], dmUsers: ['u1'] } }
    const mine = await dispatch({ ev: { text: '#白名单', who: 'boss' }, cfg })
    c('主人能看白名单', mine.ok === true && /g1/.test(mine.say), mine.say)
    const other = await dispatch({ ev: { text: '#白名单', who: 'stranger' }, cfg })
    c('陌生人看不到名单内容', other.ok === false && !/g1/.test(other.say ?? ''), other.say)
  }

  // ---- 绑定不带码 ----
  {
    const r = await dispatch({ ev: { text: '#绑定', who: 'u', scope: 'dm:u' }, cfg: { roles: {}, scope: {} } })
    c('不带码给用法提示', r.ok === false && /用法/.test(r.say), r.say)
  }

  // ---- 绑定：真的写进配置 ----
  {
    const issued = issueCode({ purpose: 'dm' })
    const cfg = { roles: { owners: ['boss'] }, scope: { groups: [], dmUsers: [], enforce: true } }
    const r = await dispatch({
      ev: { text: `#绑定 ${issued.data.code}`, who: 'newbie', scope: 'dm:newbie' },
      cfg,
      save: async () => ({ ok: true }),
    })
    c('绑定成功后进私聊名单', r.ok === true && cfg.scope.dmUsers.includes('newbie'), JSON.stringify(cfg.scope.dmUsers))
    c('回话说绑定成功', /绑定成功/.test(r.say ?? ''), r.say)
  }

  // ---- 绑定：错码 ----
  {
    const r = await dispatch({
      ev: { text: '#绑定 ZZZZZZZZ', who: 'x', scope: 'dm:x' },
      cfg: { roles: {}, scope: {} },
    })
    c('错码要说码不对', r.ok === false && /不对/.test(r.say), r.say)
  }

  // ---- 绑定：群码在私聊里用要拒 ----
  {
    const issued = issueCode({ purpose: 'group' })
    const r = await dispatch({
      ev: { text: `#绑定${issued.data.code}`, who: 'x', scope: 'dm:x' },
      cfg: { roles: { owners: ['b'] }, scope: { groups: [], dmUsers: [] } },
    })
    c('群码不能在私聊用', r.ok === false && /不能在这里用/.test(r.say), r.say)
  }

  // ---- 未知命令给帮助 ----
  {
    const r = await dispatch({ ev: { text: '#拉黑他' }, cfg: {} })
    c('未知命令回帮助', r.handled === true && r.ok === false && /#帮助|命令/.test(r.say), r.say)
  }

  return { ok: cases.every((x) => x.pass), cases }
}
