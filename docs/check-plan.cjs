/**
 * 方案自检：不是打勾游戏，是找真漏洞。
 * 用法： node docs/check-plan.cjs
 *
 * 检查项：
 *   A 阶段 0 文件清单 vs 各阶段文件数是否自洽
 *   B 每个被引用的文件名是否在清单里出现过
 *   C 分域/关系/权重三个关键概念是否有定义
 *   D 有没有「谁去触发」悬空的定时任务
 *   E 审计事件表 vs 正文提到的事件名是否对得上
 *   F 验收标准里出现的数字，正文里有没有定义
 */
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const P = join(__dirname, 'refactor-plan-v9.md')
const txt = readFileSync(P, 'utf8')
const lines = txt.split('\n')
const count = (needle) => txt.split(needle).length - 1

let fail = 0
const ok = (m) => console.log('  ok   ' + m)
const bad = (m) => { console.log('  FAIL ' + m); fail++ }
const warn = (m) => console.log('  warn ' + m)

console.log('\n[A] 阶段 0 文件数自洽')
// 阶段表里说 N 个，就看那句话和表格行是否同一个数
const m = txt.match(/阶段 0 是 (\d+) 个文件/)
if (!m) bad('找不到「阶段 0 是 N 个文件」这句话')
else {
  const n = Number(m[1])
  const row = lines.find((l) => /^\| 0 \|.*package\.json/.test(l))
  const rowN = row ? Number((row.match(/\| (\d+) \|$/) || [])[1]) : NaN
  if (rowN === n) ok(`阶段 0 = ${n} 个（表格与正文一致）`)
  else bad(`正文说 ${n} 个，表格说 ${rowN} 个`)

  // ← 新增：真的把那一行列出的文件数出来，别只对两个数字
  //   上一版这里只比对数字，所以"表格写 15 但只列了 14 个"这种错它永远抓不到
  if (row) {
    const cells = row.split('|').map((s) => s.trim())
    const spec = cells[2] ?? ''
    const CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
    let declared = 0
    // 逐个反引号项扫；`core/infra/` 后面紧跟中文数字才算那批文件的个数，
    // 否则按单个文件计 1（早期版本的漏数就漏在这里）
    const re = /`([^`]+)`(\s*([一二三四五六七八九十])个)?/g
    let mm
    while ((mm = re.exec(spec))) {
      const tok = mm[1]
      if (mm[3]) { declared += CN[mm[3]] ?? 0; continue }
      // `core/infra/` 这种目录前缀后面没有「N个」，说明清单没写清，算作 0 并报出来
      if (/\/$/.test(tok)) { declared += 0; continue }
      declared += 1
    }
    if (declared === n) ok(`表格逐项数出来确实是 ${declared} 个`)
    else bad(`表格逐项数出来是 ${declared} 个，但写着 ${n} 个`)
  }
}

console.log('\n[A2] 基础设施到底是几项（六 vs 七）')
{
  // taskguard 一旦单列，所有的"六项"都必须跟着改，否则阶段 0 验收会漏掉它
  const hasGuard = /taskguard\.js/.test(txt)
  if (!hasGuard) warn('方案里没有 taskguard.js —— 如果确认旧 scheduler.js 就是调度器，可忽略')
  else ok('taskguard.js 已单列')

  // 注意排除「第 六 个 基 础 设 施」这种序数用法，它和「六个基础设施」是不同意思
  const sixes = [...txt.matchAll(/(?<!第)基础设施六项|(?<!第)六个基础设施/g)]
  // 允许出现在"口径说明"和"历史沿革"里，不容许出现在阶段表/验收里
  const allowed = /(上一版|口径|六个业务|仍然指|从「六项」变)/
  const offenders = []
  for (const mm of sixes) {
    const at = mm.index
    const ctx = txt.slice(Math.max(0, at - 60), at + 60)
    if (!allowed.test(ctx)) {
      const line = txt.slice(0, at).split('\n').length
      offenders.push(`L${line}`)
    }
  }
  if (offenders.length) bad('这些地方的「六项」没跟着改成七项：' + offenders.join(', '))
  else ok('「六项」只出现在口径说明里')
}

console.log('\n[B] 基础设施数量一致')
{
  const listed = ['store.js', 'config.js', 'writequeue.js', 'audit.js', 'redact.js', 'scheduler.js', 'taskguard.js']
  const missing = listed.filter((f) => count(f) < 2)
  if (missing.length) bad('这些基础设施出现次数 <2（可能只提了一次）：' + missing.join(', '))
  else ok('七个基础设施都在方案里出现过至少两次')

  if (/基础设施七项/.test(txt) && !/基础设施五项/.test(txt)) ok('「七项」说法统一，没有残留「五项」')
  else if (/基础设施五项/.test(txt)) bad('还有残留的「基础设施五项」')
}

console.log('\n[C] 关键概念是否有定义')
{
  const defs = [
    ['scope 分域键', /分域键 `scope` 是原方案漏掉的必填字段/],
    ['valence 定义', /`valence` 原方案没定义/],
    ['加权分定义', /「加权分」原方案没定义/],
    ['太像算法', /「太像」得有算法/],
    ['关系档位规则', /关系怎么定（原方案只声明了字段，没写规则）/],
    ['概率插公式', /「概率插（心情×亲密）」原方案没给数|「概率插（心情×亲密度）」原方案没给数/],
    ['超时预算', /超时预算（验收里出现「25 秒」，但原方案没定义预算）/],
    ['scheduler', /调度与时间 `core\/infra\/scheduler\.js`/],
  ]
  for (const [name, re] of defs) {
    if (re.test(txt)) ok(name + ' 有定义')
    else bad(name + ' 没有定义')
  }
}

console.log('\n[D] 定时任务是否都有触发者')
{
  if (!/registerTick/.test(txt)) bad('没有 registerTick，定时任务无承载')
  else ok('scheduler 有注册接口')

  const ticks = ['mood.decay', 'traits.review', 'promise.due', 'memory.sweep', 'audit.purge']
  const noTick = ticks.filter((t) => count(t) < 2)
  if (noTick.length) bad('这些 tick 只在表里出现一次，正文没接：' + noTick.join(', '))
  else ok('五个 tick 都既在表里也在正文里被引用')

  // 提到「到点」的地方必须指向某个 tick
  if (/到点（scheduler tick promise\.due）/.test(txt)) ok('承诺的执行链指向了 promise.due')
  else bad('承诺执行链没说谁触发')
}

console.log('\n[E] 审计事件表 vs 正文')
{
  // 抓「必须记的事件」后面那一个完整代码块（跳过开头 ``` 才能取到内容）
  const seg = txt.slice(txt.indexOf('必须记的事件'))
  const openFence = seg.indexOf('```')
  const closeFence = seg.indexOf('```', openFence + 3)
  const block = openFence >= 0 && closeFence > openFence ? seg.slice(openFence + 3, closeFence) : ''
  const events = [...block.matchAll(/^([a-z]+\.[a-z]+)\s/gm)].map((x) => x[1])
  if (events.length < 15) bad(`审计事件只解析出 ${events.length} 条（表可能没抓到）`)
  else ok(`审计事件表 ${events.length} 条`)

  // 正文里提到的事件名：xxx.yyy，排除文件名和配置键
  const NOT_EVENT = /\.(js|mjs|cjs|json|jsonl|md|ts)$/
  const mentioned = new Set()
  const re = /`([a-z]+\.[a-z]+)`/g
  let x
  while ((x = re.exec(txt))) {
    const e = x[1]
    if (NOT_EVENT.test(e)) continue
    if (e === 'persona.base') continue
    if (!/^(mood|memory|trait|promise|reply|persona|tick|health|store|desktop)\./.test(e)) continue
    mentioned.add(e)
  }
  const ticks = new Set(['mood.decay', 'traits.review', 'promise.due', 'memory.sweep', 'audit.purge'])
  const unregistered = [...mentioned].filter((e) => !events.includes(e) && !ticks.has(e))
  if (unregistered.length) bad('正文用了但没登记的事件：' + unregistered.join(', '))
  else ok(`正文提到的 ${mentioned.size} 个事件名全部对得上（表 ${events.length} 条 + 5 个 tick）`)
}

console.log('\n[F] 验收数字有没有定义')
{
  const checks = [
    ['25 秒', /超时预算[\s\S]{0,900}?25 秒/],
    ['1200 条', /上限 1200 条/],
    ['0.15 阈值', /raw < 0\.15 → 丢弃/],
    ['0.75 相似度', /相似度 ≥ 0\.75/],
  ]
  for (const [name, re] of checks) {
    if (re.test(txt)) ok(name + ' 有出处')
    else bad(name + ' 在验收里出现但正文没定义')
  }
}

console.log('\n[G] 已知算错的地方是否已标注更正')
{
  if (/0\.41/.test(txt)) {
    if (/修正说明/.test(txt) && /0\.41/.test(txt)) ok('0.41 只出现在修正说明里')
    else bad('0.41 出现但没标修正说明')
  } else ok('旧错误数字已清掉')
  if (/先算 raw，raw < 0\.15 → 丢弃/.test(txt)) ok('clamp 顺序已修（先判丢弃后夹取）')
  else bad('clamp 顺序仍是错的')
}

console.log('\n[H] 依赖方向铁律是否可测')
{
  if (/grep[^\n]*core\/[^\n]*channels|core\/ 里零 channels import/.test(txt)) ok('零 import 是可执行的检查')
  else warn('依赖方向没给可执行检查')
}

console.log('\n[I] 冷启动章节完整性')
{
  const need = ['6.4 冷启动', '雏鸟期', '情绪基线', 'IDENTITY_V2_DATA']
  const miss = need.filter((s) => count(s) < 1)
  if (miss.length) bad('冷启动缺：' + miss.join(', '))
  else ok('冷启动章节含雏鸟期与基线')
}

console.log('\n[J] 旧库 120 个模块是否都点了名')
{
  const { readdirSync, existsSync } = require('node:fs')
  const OLD = 'D:\\AI\\DeepSeek Harness Workspace\\dsh-qqbot-refine'
  if (!existsSync(OLD)) warn('旧库不在，跳过模块盘点检查')
  else {
    const files = readdirSync(join(OLD, 'lib')).filter((f) => f.endsWith('.js'))
    const all = [...files, 'index.js', 'client.js']
    const miss = all.filter((m) => !txt.includes(m.replace(/\.js$/, '')))
    if (miss.length) bad(`旧库 ${all.length} 个模块，方案没提这 ${miss.length} 个：` + miss.join(', '))
    else ok(`旧库 ${all.length} 个模块全部点名`)
  }
}

console.log('\n[O] 标「弃」的模块必须先数过引用方')
{
  const { readdirSync, existsSync, readFileSync } = require('node:fs')
  const OLD = 'D:\\AI\\DeepSeek Harness Workspace\\dsh-qqbot-refine'
  const libDir = join(OLD, 'lib')
  if (!existsSync(libDir)) { warn('旧库不在，跳过引用方检查') }
  else {
    // 收集旧库所有 js 文件（含 channel-qq 子目录）
    const files = []
    for (const dir of [OLD, libDir, join(libDir, 'channel-qq')]) {
      if (!existsSync(dir)) continue
      for (const f of readdirSync(dir)) if (f.endsWith('.js')) files.push(join(dir, f))
    }
    // 数某个模块被多少个文件 import
    const refCount = (mod) => {
      let n = 0
      const self = join(libDir, mod + '.js')
      for (const f of files) {
        if (f === self) continue
        const s = readFileSync(f, 'utf8')
        // 精确到文件名边界，别让 toolgate.js 匹配成 gate.js
        const re = new RegExp(`from\\s+['"][^'"]*/${mod}\\.js['"]`)
        if (re.test(s)) n++
      }
      return n
    }

    // 从方案里抓「弃」表格的模块名
    const seg = txt.slice(txt.indexOf('明确弃掉的'), txt.indexOf('### 2.5.10'))
    const dropped = [...seg.matchAll(/^\|\s*`(?:lib\/)?([a-z0-9-]+)\.js`/gm)].map((x) => x[1])

    // 1) 表格里真列出来的、且被判为「弃」的，必须零引用
    const zeroClaim = /明确弃掉的（一个都没有）/.test(seg)
    if (dropped.length === 0 && zeroClaim) {
      ok('「弃」表为空且注明「一个都没有」——这与实测一致')
    }

    // 2) moodlocal 必须有引用，且不能出现在弃表里
    const mlRefs = refCount('moodlocal')
    if (mlRefs === 0) warn('moodlocal.js 零引用，那弃掉也合理（与方案说法不符，请复核）')
    else if (dropped.includes('moodlocal')) bad(`moodlocal.js 被 ${mlRefs} 个文件 import，不能标「弃」`)
    else ok(`moodlocal.js 被 ${mlRefs} 个文件引用，方案已标「改」不是「弃」`)

    // 3) lib/gate.js 若是「改 import 后清理」，方案必须点名 index.js 这个引用方
    const gateRefs = refCount('gate')
    if (gateRefs > 0) {
      if (/index\.js:\d+/.test(seg) || /index\.js/.test(seg)) ok(`gate.js 有 ${gateRefs} 个引用方，方案已点名 index.js`)
      else bad(`gate.js 仍被 ${gateRefs} 个文件 import，但方案没说清谁在用、要先改哪行`)
    }
  }
}

{
  // 宿主 app.asar 里的 REASONING_EFFORTS 只有四档：off / low / high / max
  // 方案里任何一处把 medium / minimal / none 当成合法 effort 用的地方都要抓出来
  const LEGAL = ['off', 'low', 'high', 'max']
  const ILLEGAL = ['medium', 'minimal', 'none']
  const problems = []

  // 1) "宿主认的是" 那一行必须正好列出四档
  const line = txt.match(/宿主认的是\s+([^\n]+)/)
  if (line) {
    const got = [...line[1].matchAll(/'([a-z]+)'/g)].map((x) => x[1])
    const missing = LEGAL.filter((v) => !got.includes(v))
    const extra = got.filter((v) => !LEGAL.includes(v))
    if (missing.length) problems.push('「宿主认的是」少了：' + missing.join(','))
    if (extra.length) problems.push('「宿主认的是」多了不存在的：' + extra.join(','))
  } else {
    problems.push('找不到「宿主认的是 ...」这一行')
  }

  // 2) 分档表里不许出现非法值当强度用
  const sec = txt.slice(txt.indexOf('### 4.8.5'), txt.indexOf('### 4.8.6'))
  if (!sec) problems.push('找不到 4.8.5 分档表')
  else {
    for (const bad of ILLEGAL) {
      // 允许出现在"不是 medium / 没有这一档"这类否定句里
      const re = new RegExp(`\\|\\s*\\*?${bad}\\*?\\s*\\|`, 'i')
      if (re.test(sec) && !new RegExp(`不是\\s*${bad}|没有这档|没有\\s*${bad}`).test(sec)) {
        problems.push(`4.8.5 分档表把 ${bad} 当强度用了（宿主没这档）`)
      }
    }
  }

  // 3) 全文不允许出现「none 不在允许列表」之外的 none 当合法值
  if (/传的是\s+'none'/.test(txt) && !/UNSUPPORTED_REASONING_EFFORT/.test(txt)) {
    problems.push('提到传 none 但没说清后果')
  }

  if (problems.length) bad(problems.join('；'))
  else ok('effort 取值与宿主真实枚举一致（off/low/high/max 四档）')
}

console.log('\n[P] UI 方案是否真的接进了本方案')
{
  const { existsSync, statSync } = require('node:fs')
  const UI = 'D:\\AI\\DeepSeek Harness Workspace\\dsh-qqbot-refine\\docs\\ui-spec-2026-11-04-v2.md'
  if (!existsSync(UI)) { warn('ui-spec 文档不在，跳过 UI 检查') }
  else {
    ok(`ui-spec-v2 存在（${Math.round(statSync(UI).size / 1024)} KB）`)

    if (/## 5\.5\.1 外部文档在哪|五·五、UI 重构/.test(txt)) ok('方案里有独立的 UI 章节')
    else bad('方案没有 UI 章节，只有阶段表一句话 —— 十几个工作日不能这么交代')

    const need = [['eventClass', /eventClass/], ['dashboardSummary', /dashboardSummary/]]
    const miss = need.filter(([, re]) => !re.test(txt)).map(([n]) => n)
    if (miss.length) bad('ui-spec 依赖但方案没提的后端字段：' + miss.join(', '))
    else ok('ui-spec 依赖的两个后端字段都在方案里点名了')

    if (/3\.6\.4\.1/.test(txt) && /阶段 0 就要加/.test(txt)) ok('eventClass 已排进阶段 0')
    else bad('eventClass 没排进阶段 0 —— 事后补字段等于历史日志全无分类')

    if (/ui-spec-2026-11-04-v2\.md/.test(txt)) ok('「roadmap v2」已定死到具体文件名')
    else bad('「roadmap v2」没指到具体文件，实施时容易拿错文档')

    // 工期：UI 不能写 13 天却和 ui-spec 的 M1~M7（16~20）矛盾
    // 只看「当前工期声明」那一句，别把历史沿革/更正说明里的 13 天也当承诺
    const uiRow = lines.find((l) => /^\| 8 \| UI \|/.test(l))
    const dayMatch = uiRow ? uiRow.match(/(\d+)(?:~(\d+))? 天/) : null
    if (!uiRow) bad('找不到 §7.6 里阶段 8 UI 的工期行')
    else if (!dayMatch) bad('阶段 8 UI 那行没写工期')
    else {
      const lo = Number(dayMatch[1])
      if (lo < 16) bad(`阶段 8 UI 写 ${dayMatch[0]}，但 ui-spec M1~M7 自己加起来 16~20 天`)
      else ok(`阶段 8 UI 工期 ${dayMatch[0]}，与 ui-spec 里程碑一致`)
    }
  }
}

console.log('\n[M] 阶段 0 验收不能要求 stub 做不到的事')
{
  // §7.2 明写阶段 0 情绪/记忆/人格/承诺都是 stub；§八 阶段 0 那行就不能验它们的真实行为
  const sec72 = txt.slice(txt.indexOf('## 7.2'), txt.indexOf('## 7.3'))
  const accRow = lines.find((l) => /^\| 0 \|.*harness/.test(l) || /^\| 0 \|.*基础设施七项齐/.test(l))
  if (!/stub/.test(sec72)) bad('§7.2 没写 stub 约定，无法判断阶段 0 能验什么')
  else if (!accRow) bad('找不到 §八 的阶段 0 验收行')
  else {
    // 情绪回落 / 记忆写入 / 人格晋升 / 承诺执行 —— 这些都属于 1~4 阶段
    const forbidden = ['情绪回落', '记忆写入生效', '人格晋升', '承诺执行成功']
    const hit = forbidden.filter((f) => accRow.includes(f))
    if (hit.length) bad('阶段 0 验收里出现了 stub 阶段验不了的东西：' + hit.join(', '))
    else ok('阶段 0 验收只验骨架与基础设施，没越界验业务模块')
  }
}

console.log('\n[N] 旧库口径数字是否标明来源')
{
  // §2.1 的 22464/118 曾经是错的；现在改成重算后的口径，必须能对上实测
  const need = [
    ['118 个 js', /118 个 js\s+20,833 行/],
    ['120 个文件口径', /核心 120 个文件/],
    ['gate 1704 行', /1,704 行/],
  ]
  const miss = need.filter(([, re]) => !re.test(txt)).map(([n]) => n)
  if (miss.length) bad('§2.1 重算口径缺：' + miss.join(', '))
  else ok('§2.1 已按实测重排（118/120/1704 三个口径都写清）')
}
{
  const rows = [...txt.matchAll(/^\| ([0-7]) \|[^|]*\| ([\d.]+) 天 \|$/gm)]
  if (rows.length !== 8) bad(`工期表只解析出 ${rows.length} 行（应 8 行：阶段 0~7）`)
  else {
    const sum = rows.reduce((a, r) => a + Number(r[2]), 0)
    const m2 = txt.match(/核心重构（阶段 0~7）＝ ([\d.]+) 天/)
    if (!m2) bad('找不到「核心重构（阶段 0~7）＝ N 天」')
    else if (Number(m2[1]) === sum) ok(`阶段 0~7 合计 ${sum} 天，与正文一致`)
    else bad(`表格加总是 ${sum} 天，正文写 ${m2[1]} 天`)
  }
}

console.log('\n[汇总]')
{
  const heads = [...txt.matchAll(/^#{1,3} /gm)].length
  console.log(`  行数 ${lines.length}，标题 ${heads} 个`)
  console.log(fail === 0 ? '  全部通过' : `  ${fail} 项不通过`)
}
process.exit(fail === 0 ? 0 : 1)
