/**
 * UI 方案自检（第二版，按 DSH 插件真实形态）
 * 用法： node docs/check-ui-plan.cjs
 *
 * 上一版检查脚本只验了「文档内部自洽」，没验「文档说的东西是否存在」。
 * 这一版加三组硬检查：
 *   J 方案点名的每个槽，必须真在探针里存在
 *   K TERMS 必须对齐 core/traits.js 的真实状态值
 *   L 方案里不许再出现被删掉的结构（自定义 token / hash 路由 / 七组导航）
 */
const { readFileSync, existsSync, readdirSync } = require('node:fs')
const { join } = require('node:path')

const ROOT = join(__dirname, '..')
const P = join(__dirname, 'ui-plan.md')
const txt = readFileSync(P, 'utf8')

let fail = 0
let warnN = 0
const ok = (m) => console.log('  ok   ' + m)
const bad = (m) => { console.log('  FAIL ' + m); fail++ }
const warn = (m) => { console.log('  warn ' + m); warnN++ }

console.log('\n[A] 必须明确否掉旧方案的三处结构')

{
  // 旧方案核心是「自己画侧栏 / hash 路由 / 自定义 token」，这三条必须被显式否掉
  const kills = [
    { name: '自己画侧栏', re: /自己画侧栏/, why: '会盖掉宿主导航' },
    { name: 'hash 路由', re: /hash 路由/, why: '宿主用 layout.selectPanel 管' },
    { name: '自定义颜色 token', re: /自定义颜色\s*token|13 个自定义/, why: '切主题会脱节' },
  ]
  const missing = kills.filter((k) => !k.re.test(txt)).map((k) => k.name)
  if (missing.length) bad('没说清要否掉什么：' + missing.join(', '))
  else ok(`${kills.length} 处旧结构都被显式否掉`)
}

{
  // 否掉还不够，要写明为什么
  if (/shadows-shipped-ui/.test(txt)) ok('引用了 replaceRisk 证据，不是空口说')
  else bad('没说清「会盖掉宿主」的依据（replaceRisk）')
}

console.log('\n[B] 保留的旧理念必须说清是哪几条')

{
  const kept = ['克制', '进度条三档', '三态', '危险操作分两级']
  const missing = kept.filter((k) => !txt.includes(k))
  if (missing.length) bad('保留清单缺：' + missing.join(', '))
  else ok(`保留了 ${kept.length} 条真理念`)
}

console.log('\n[C] 每个页面槽必须真实存在（不靠记忆写）')

{
  // 从文档里抓出所有 `xxx.yyy` 形式的槽名，逐个对照探针已知的槽
  const spill = 'C:\\Users\\Ranmi\\AppData\\Local\\Temp\\dsh-spill-JkFxDm\\session-cb31d9886835\\ad6c21bd0f30-cordis_inspect_query.txt'
  if (!existsSync(spill)) {
    warn('探针结果文件不在，跳过槽名验证（可能是新会话）')
  } else {
    const probe = readFileSync(spill, 'utf8')
    const claimed = [...txt.matchAll(/`([a-z][a-zA-Z]*(?:\.[a-zA-Z]+)+)`/g)]
      .map((m) => m[1])
      .filter((s) => !/^(ctx|api|cfg|traits|mood|memory|persona|promise|experience|intent|reply|registry|mind|draw|loras)\./.test(s))
    const uniq = [...new Set(claimed)]
    const fake = uniq.filter((s) => !new RegExp(`"name":\\s*"${s.replace(/\./g, '\\.')}"`).test(probe))
    if (fake.length) bad('这些槽在探针里不存在：' + fake.join(', '))
    else ok(`${uniq.length} 个被点名的槽全部真实存在（${uniq.join(' / ')}）`)
  }
}

console.log('\n[C2] 侧栏入口必须是 sidebar.panellist')

{
  // 这条是实测更正：上一版误以为注册 main 就有侧栏入口，
  // 实际侧栏图标一排是 sidebar.panellist。截图里的「大肥鱼」就在那。
  if (!/sidebar\.panellist/.test(txt)) {
    bad('没写 sidebar.panellist —— 侧栏入口注册不到，用户看不到这个面板')
  } else {
    ok('用了 sidebar.panellist 注册侧栏入口')

    // 必须说清它跟 main 是配对的，不能只注册一个
    if (/main[\s\S]{0,200}sidebar\.panellist|sidebar\.panellist[\s\S]{0,200}main/.test(txt)) {
      ok('说清了 panellist（入口）与 main（内容）的配对关系')
    } else {
      bad('没写清 panellist 与 main 的配对 —— 只注册一个会是空壳或无入口')
    }

    // replaceRisk 必须是 none，否则会盖掉宿主
    const spill2 = 'C:\\Users\\Ranmi\\AppData\\Local\\Temp\\dsh-spill-JkFxDm\\session-cb31d9886835\\ad6c21bd0f30-cordis_inspect_query.txt'
    if (existsSync(spill2)) {
      const p = readFileSync(spill2, 'utf8')
      const i = p.indexOf('"name": "sidebar.panellist"')
      const seg = i >= 0 ? p.slice(i, i + 400) : ''
      if (/"replaceRisk":\s*"none"/.test(seg)) ok('sidebar.panellist 的 replaceRisk 是 none（安全）')
      else if (!seg) warn('探针里找不到 sidebar.panellist 片段')
      else bad('sidebar.panellist 的 replaceRisk 不是 none —— 可能会盖掉宿主')
    }
  }
}

console.log('\n[D] TERMS 必须对齐 core/traits.js 真实状态')

{
  const p = join(ROOT, 'core/traits.js')
  if (!existsSync(p)) bad('core/traits.js 不存在')
  else {
    const src = readFileSync(p, 'utf8')

    // 从 setStatus 白名单里抽真实取值 —— 这是最权威的来源
    const m = src.match(/!\[([^\]]*)\]\.includes\(status\)/)
    const real = m
      ? m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
      : []

    if (!real.length) warn('从 traits.js 抽不出状态白名单，跳过')
    else {
      const block = (txt.match(/export const TERMS[\s\S]*?\n\}/) || [''])[0]
      const missing = real.filter((s) => !new RegExp(`\\b${s}\\s*:`).test(block))
      if (missing.length) bad(`TERMS 缺真实状态：${missing.join(', ')}`)
      else ok(`TERMS 覆盖全部 ${real.length} 个真实状态（${real.join('/')}）`)

      // 反向：TERMS 里不许有多余的状态名（照抄旧文档的症状）
      const keys = [...block.matchAll(/^\s*([a-z][\w]*)\s*:/gm)].map((x) => x[1])
      const extra = keys.filter((k) => !real.includes(k) && k !== 'onebot')
      if (extra.length) bad(`TERMS 有不存在的状态：${extra.join(', ')}`)
      else ok('TERMS 没有幽灵状态')
    }
  }
}

console.log('\n[E] 进度条四边界必须写清')

{
  const need = [
    { re: /分母为\s*0/, name: '分母为 0' },
    { re: /负值/, name: '负值' },
    { re: /超上限|钳到\s*100/, name: '超上限' },
    { re: /禁止从\s*0\s*重播|刷新.*重播/, name: '刷新重播' },
  ]
  const missing = need.filter((n) => !n.re.test(txt)).map((n) => n.name)
  if (missing.length) bad('进度条边界缺：' + missing.join(', '))
  else ok(`${need.length} 个边界都写了`)
}

console.log('\n[F] 颜色必须用宿主 token')

{
  // 方案里可以提到 token 名，但不许自己定义一套 --bg-0 / --accent 这类
  const custom = [...txt.matchAll(/--(bg-[012]|accent[-\d]*|surface[-\d]*|fg(?:-dim)?|line(?:-glow)?)\b/g)]
  if (custom.length) bad('还在用自定义 token：' + [...new Set(custom.map((m) => m[0]))].join(', '))
  else ok('没有自定义颜色 token')

  if (/--dsw-alias-/.test(txt)) ok('用了宿主 --dsw-alias-* token')
  else bad('没用宿主 token，全是空谈')
}

console.log('\n[G] 数据源必须真实存在')

{
  const table = txt.match(/###\s*7\.1[^\n]*\n([\s\S]*?)(?=###|$)/)
  if (!table) bad('找不到 §7.1 数据来源表')
  else {
    const rows = [...table[1].matchAll(/\|\s*[^|]+\|\s*`([a-z][\w]*)\.(\w+)\(\)`/g)]
    const uniq = []
    const seen = new Set()
    for (const r of rows) {
      const k = `${r[1]}.${r[2]}`
      if (!seen.has(k)) { seen.add(k); uniq.push({ mod: r[1], fn: r[2] }) }
    }
    const fake = []
    for (const u of uniq) {
      const p1 = join(ROOT, 'core', `${u.mod}.js`)
      const p2 = join(ROOT, 'capability', `${u.mod}.js`)
      const p = existsSync(p1) ? p1 : existsSync(p2) ? p2 : null
      if (!p) { fake.push(`${u.mod}.js 不存在`); continue }
      const src = readFileSync(p, 'utf8')
      if (!new RegExp(`export (async )?function ${u.fn}\\b|export const ${u.fn}\\b`).test(src)) {
        fake.push(`${u.mod}.${u.fn} 没导出`)
      }
    }
    if (fake.length) bad('假数据源：' + fake.join(', '))
    else ok(`${uniq.length} 个查询函数全部真实存在且已导出`)
  }
}

console.log('\n[H] 阶段验收必须能验住硬约束')

{
  const m = txt.match(/###\s*阶段\s*17\s*自检项([\s\S]*?)(?=###|$)/)
  if (!m) bad('找不到阶段 17 自检项')
  else {
    const b = m[1]
    const need = [
      { re: /分母为\s*0|暂无/, name: '进度条分母 0' },
      { re: /超上限/, name: '进度条超上限' },
      { re: /负值/, name: '进度条负值' },
      { re: /hex|--dsw/, name: '颜色 token' },
      { re: /TERMS/, name: 'TERMS 对齐' },
      { re: /三态/, name: '三态' },
      { re: /channels/, name: '不绑通道' },
      { re: /旧类名|旧页签/, name: '无旧版残留' },
      { re: /槽名|槽/, name: '槽名真实性' },
    ]
    const missing = need.filter((n) => !n.re.test(b)).map((n) => n.name)
    if (missing.length) bad('阶段 17 验收缺：' + missing.join(', '))
    else ok(`阶段 17 验收覆盖 ${need.length} 个必查点`)
  }
}

console.log('\n[I] 不许建没有数据源的页')

{
  const excl = txt.match(/##\s*九、明确排除([\s\S]*?)(?=##|$)/)
  if (!excl) warn('没有「明确排除」章节')
  else if (/没有数据源的页/.test(excl[1])) ok('排除清单点名了「不建无数据源的页」')
  else bad('排除清单没防住空页')
}

console.log('\n[汇总]')
console.log(`  文档行数 ${txt.split('\n').length}`)
console.log(`  失败 ${fail} 项，警告 ${warnN} 项`)
if (fail === 0) console.log('  全部通过')
process.exit(fail === 0 ? 0 : 1)
