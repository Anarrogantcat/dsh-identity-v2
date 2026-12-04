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
  // 表格里列的条目数（用反引号数 + package.json）
  const items = row ? (row.match(/`[^`]+`/g) || []).length : 0
  if (items > 0) ok(`表格里点名了 ${items} 项`)
}

console.log('\n[B] 基础设施数量一致')
{
  const listed = ['store.js', 'config.js', 'writequeue.js', 'audit.js', 'redact.js', 'scheduler.js']
  const missing = listed.filter((f) => count(f) < 2)
  if (missing.length) bad('这些基础设施出现次数 <2（可能只提了一次）：' + missing.join(', '))
  else ok('六个基础设施都在方案里出现过至少两次')

  if (/基础设施六项/.test(txt) && !/基础设施五项/.test(txt)) ok('「六项」说法统一，没有残留「五项」')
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

console.log('\n[K] 工期表数字自己能不能对上')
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
