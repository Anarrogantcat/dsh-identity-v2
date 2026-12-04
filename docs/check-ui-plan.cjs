/**
 * UI 方案自检：找真漏洞。
 * 用法： node docs/check-ui-plan.cjs
 *
 * 检查项：
 *   A 硬约束是否落到具体设计（不是只写标题）
 *   B 「禁止使用旧版」是否真有约束力
 *   C 阶段验收能否验住硬约束
 *   D 引用的文件/常量是否真实
 *   E 自相矛盾
 *   F 旧版 UI 的坑是否都有对策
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
const has = (re) => re.test(txt)

console.log('\n[A] 硬约束必须有落地设计')

// U1 禁止复制旧 panel.html
{
  if (!/U1[^\n]*不复制旧/.test(txt)) bad('U1（不复制旧 panel）没在硬约束表里')
  else if (!/无旧类名|无旧页签|不复制旧 panel\.html 任何代码/.test(txt))
    bad('U1 说了不复制，但验收里没有检查「无旧类名/旧页签」')
  else ok('U1 声明了，且验收里有「无旧类名/旧页签」检查')
}

// U2 颜色只用 token
{
  if (!/U2[^\n]*只许用 token/.test(txt)) bad('U2（颜色只用 token）没声明')
  else if (!/无 hex 字面量|无硬编码色/.test(txt)) bad('U2 说了用 token，但验收没有扫 hex 的项')
  else ok('U2 声明了，且验收会扫 hex 字面量')
}

// U3 进度条单一实现
{
  if (!/U3[^\n]*进度条只有一个实现/.test(txt)) bad('U3（进度条单一实现）没声明')
  else ok('U3 已声明')
}

// U4 三态
{
  if (!/U4[^\n]*三态/.test(txt)) bad('U4（每页三态）没声明')
  else {
    const m = txt.match(/###\s*阶段\s*17\s*自检项([\s\S]*?)(?=###|$)/)
    // 三态是阶段 18 的事，阶段 17 不必验它；但方案里必须有三态的验收位置
    if (/每页三态齐全|三态是每个页面组件必须有的/.test(txt)) ok('U4 有验收位置（阶段 18）')
    else bad('U4 说每页三态，但没写谁来验')
  }
}

// U5 术语单一来源
{
  if (!/U5[^\n]*术语来自单一字典/.test(txt)) bad('U5（术语单一来源）没声明')
  else ok('U5 已声明')
}

// U6 不 import channels
{
  if (!/U6[^\n]*不 import channels/.test(txt)) bad('U6（不绑通道）没声明')
  else {
    const m = txt.match(/###\s*阶段\s*17\s*自检项([\s\S]*?)(?=###|$)/)
    if (m && /channels/.test(m[1])) ok('U6 在阶段 17 验收里')
    else bad('U6 声明了但阶段 17 验收没查它')
  }
}

console.log('\n[B] 「禁止使用旧版」必须真的禁止')

{
  // 不能只说禁止，要有实测依据 + 具体拒用理由
  const stats = [/247\.3\s*KB/.test(txt), /254\s*处/.test(txt), /142\s*个/.test(txt)]
  if (stats.every(Boolean)) ok('旧版规模有实测数字（247.3 KB / 254 处 / 142 唯一）')
  else bad('缺少旧版实测数字 —— 「不能用」就成了口号')
}

{
  // 必须说明旧版为什么不能用（模块已不存在），不能只说「旧」
  if (/页签对应的是[^\n]*已经不存在的模块|对应已废弃模块|对应已废弃/.test(txt))
    ok('说明了旧版页签对应已废弃模块')
  else bad('没有说明旧版为什么结构上不能用')
}

{
  // 排除清单里必须有「复用旧 panel」
  const excl = txt.match(/##\s*十、明确排除([\s\S]*?)(?=##|$)/)
  if (!excl) warn('没有「明确排除」章节')
  else if (/panel\.html/.test(excl[1])) ok('排除清单里点名了旧 panel.html')
  else bad('排除清单没点名旧 panel.html')
}

console.log('\n[C] 阶段验收能否验住硬约束')

{
  const m = txt.match(/###\s*阶段\s*17\s*自检项([\s\S]*?)(?=###|$)/)
  if (!m) bad('找不到阶段 17 自检项')
  else {
    const b = m[1]
    const need = [
      { re: /token|13 个颜色/, name: 'token 定义' },
      { re: /hex/, name: '无 hex' },
      { re: /暂无|分母为 0|分母为0/, name: 'ProgressBar 分母 0' },
      { re: /超上限|钳到 100/, name: 'ProgressBar 超上限' },
      { re: /负值/, name: 'ProgressBar 负值' },
      { re: /TERMS/, name: 'TERMS 单一来源' },
      { re: /channels/, name: '不绑通道' },
      { re: /旧类名|旧页签/, name: '无旧版残留' },
    ]
    const missing = need.filter((n) => !n.re.test(b)).map((n) => n.name)
    if (missing.length) bad('阶段 17 验收缺：' + missing.join(', '))
    else ok(`阶段 17 验收覆盖全部 ${need.length} 个必查点`)
  }
}

console.log('\n[D] 引用的东西是否真实')

{
  // TERMS 里的状态必须跟 core/traits.js 真实状态机一致
  // 关键：从源码里抽出真实 status 取值，再核对 TERMS 有没有覆盖它们
  const traitsPath = join(ROOT, 'core/traits.js')
  if (!existsSync(traitsPath)) bad('core/traits.js 不存在')
  else {
    const src = readFileSync(traitsPath, 'utf8')

    // 1) 从 setStatus 的白名单里抽真实取值 —— 这是最权威的来源
    const m = src.match(/!\[([^\]]*)\]\.includes\(status\)/)
    const realStatus = m
      ? m[1].split(',').map(( s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
      : []

    if (!realStatus.length) {
      warn('从 traits.js 抽不出 status 白名单，跳过一致性检查')
    } else {
      // 2) TERMS 块里必须出现这些键
      const termsBlock = (txt.match(/export const TERMS[\s\S]*?\}/) || [''])[0]
      const missing = realStatus.filter((s) => !new RegExp(`\\b${s}\\s*:`).test(termsBlock))
      if (missing.length) bad(`TERMS 缺这些真实状态：${missing.join(', ')}`)
      else ok(`TERMS 覆盖了 traits.js 全部 ${realStatus.length} 个状态（${realStatus.join('/')}）`)

      // 3) TERMS 里不许出现 traits.js 没有的状态名（照抄旧文档的典型症状）
      const termsKeys = [...termsBlock.matchAll(/^\s*([a-z][a-zA-Z0-9_]*)\s*:/gm)]
        .map((x) => x[1])
        .filter((k) => k !== 'export')
      const extra = termsKeys.filter((k) => !realStatus.includes(k) && k !== 'onebot')
      if (extra.length) bad(`TERMS 里有 traits.js 不存在的状态：${extra.join(', ')}`)
      else ok('TERMS 没有多余状态（没照抄旧文档的四词表）')
    }

    // 4) 明确标出被排除的旧词，防止又被加回来
    for (const ghost of ['tentative', 'durable', 'retired', 'superseded', 'unsettled']) {
      // 允许出现在「为什么不能照抄」的说明表里，不许出现在 TERMS 代码块里
      const termsBlock = (txt.match(/export const TERMS[\s\S]*?\n\}/) || [''])[0]
      if (new RegExp(`\\b${ghost}\\s*:`).test(termsBlock)) {
        bad(`TERMS 里出现了不存在的旧状态 ${ghost}`)
      }
    }
    ok('TERMS 代码块里没有幽灵状态')
  }
}

{
  // eventClass 必须真的已实现（方案说阶段 0 做了）
  const auditPath = join(ROOT, 'core/infra/audit.js')
  if (!existsSync(auditPath)) bad('core/infra/audit.js 不存在')
  else {
    const src = readFileSync(auditPath, 'utf8')
    if (/eventClass/.test(src)) ok('eventClass 已在 audit.js 实现')
    else bad('方案说 eventClass 阶段 0 已做，但 audit.js 里没有')
  }
}

{
  // dashboardSummary 必须真的还没有（方案说是待补）
  const files = ['core/mind.js', 'core/registry.js']
  let found = false
  for (const f of files) {
    const p = join(ROOT, f)
    if (existsSync(p) && /dashboardSummary/.test(readFileSync(p, 'utf8'))) found = true
  }
  if (found) warn('dashboardSummary 已存在 —— 方案说它是待补的')
  else ok('dashboardSummary 确实还没实现（符合待补）')
}

console.log('\n[E] 自相矛盾')

{
  // 说「页面数不是 22」，就不能在验收里用 22 当标准
  if (/页面数不是[^\n]*22/.test(txt) && /22\s*页.*全绿/.test(txt)) {
    bad('一处说「页面数不是 22」，另一处又用 22 页当验收标准')
  } else ok('页面数口径一致')
}

{
  // 说 React 是加分项不是目标，就不能在阶段里排 React
  const stages = txt.match(/##\s*九、阶段拆分([\s\S]*?)(?=##|$)/)
  if (stages && /React/.test(stages[0])) bad('说 React 不是目标，阶段表里却排了 React')
  else ok('React 口径一致（不在阶段里）')
}

{
  // 排除清单里的东西不能出现在阶段任务
  const excl = txt.match(/##\s*十、明确排除([\s\S]*?)(?=##|$)/)
  const stages = txt.match(/##\s*九、阶段拆分([\s\S]*?)(?=##|$)/)
  if (excl && stages) {
    const bad2 = []
    for (const kw of ['搜索记忆正文', '一次改全部页面']) {
      if (excl[0].includes(kw) && stages[0].includes(kw)) bad2.push(kw)
    }
    if (bad2.length) bad('排除的东西混进阶段：' + bad2.join(', '))
    else ok('排除清单没混进阶段任务')
  }
}

console.log('\n[F] 旧版 UI 的坑是否都有对策')

{
  const pits = [
    { name: '硬编码色值', re: /254 处|142 个/ },
    { name: '三态缺失', re: /三态/ },
    { name: '术语裸英文', re: /裸\s*`?tentative`?|裸英文/ },
    { name: '白屏/无限 loading', re: /白屏|无限 loading/ },
    { name: '进度条各写一套', re: /各页各写一套|各写一套/ },
  ]
  const missing = pits.filter((p) => !p.re.test(txt)).map((p) => p.name)
  if (missing.length) bad('这些旧版坑没写进方案：' + missing.join(', '))
  else ok(`${pits.length} 个旧版坑全部写进方案`)
}

/* ---------------- J 信息架构真实性（本次新增，最关键） ---------------- */

console.log('\n[J] 信息架构：每个页签必须真有数据源')

{
  // 方案 2.3 节列了「页签 → 唯一数据来源」，逐条验证该来源在 v2 里真实存在
  const table = txt.match(/###\s*2\.3[^\n]*\n([\s\S]*?)(?=###|$)/)
  if (!table) bad('找不到 §2.3「每个页签的数据来源」表')
  else {
    const rows = table[1].match(/^\|\s*([^|]+?)\s*\|\s*`([^`]+)`[^|]*\|/gm) ?? []
    if (!rows.length) bad('§2.3 表里没解析出「页签 | `来源`」行')
    else {
      const checks = []
      for (const r of rows) {
        const m = r.match(/^\|\s*([^|]+?)\s*\|\s*`([^`]+)`/)
        if (!m) continue
        checks.push({ page: m[1].trim(), src: m[2].trim() })
      }
      const bad2 = []
      for (const c of checks) {
        // src 形如 mood.snapshot() / traits.all() / reply.*
        const mm = c.src.match(/^([a-z][\w-]*)\.([\w*]+)/)
        if (!mm) { bad2.push(`${c.page}（来源写法看不懂：${c.src}）`); continue }
        const [, mod, fn] = mm
        const file = join(ROOT, 'core', `${mod}.js`)
        const fileAlt = join(ROOT, 'capability', `${mod}.js`)
        const p = existsSync(file) ? file : existsSync(fileAlt) ? fileAlt : null
        if (!p) { bad2.push(`${c.page}（模块 ${mod}.js 不存在）`); continue }
        const src = readFileSync(p, 'utf8')
        if (fn === '*') {
          // 通配：模块至少要有导出才算有数据源
          if (!/export (async )?function |export const /.test(src)) {
            bad2.push(`${c.page}（${mod}.js 没有任何导出）`)
          }
        } else if (!new RegExp(`export (async )?function ${fn}\\b|export const ${fn}\\b`).test(src)) {
          // 具体函数：必须真的 export
          bad2.push(`${c.page}（${mod}.js 里没有导出 ${fn}）`)
        }
      }
      if (bad2.length) bad('这些页签的数据源是假的：\n        ' + bad2.join('\n        '))
      else ok(`${checks.length} 个页签的数据源全部真实存在且已导出`)
    }
  }
}

console.log('\n[K] 不许建没有数据源的页')

{
  // §2.4 明确不建的页，导航树里不许出现
  const nav = txt.match(/###\s*2\.2[^\n]*\n([\s\S]*?)(?=###|$)/)
  const drop = txt.match(/###\s*2\.4[^\n]*\n([\s\S]*?)(?=###|$)/)
  if (!nav) bad('找不到 §2.2 导航树')
  else if (!drop) bad('找不到 §2.4「明确不建的页」')
  else {
    // 从 2.4 抽出所有「✗ 名字」
    const dropped = [...drop[1].matchAll(/✗\s*(\S+)/g)].map((m) => m[1])
    // 导航树里如果出现这些词，就是自相矛盾
    const offenders = dropped.filter((d) => {
      // 「范围」「频率」可能是别的词的一部分，要求出现为独立词
      return new RegExp(`[├└]\\s*${d}\\s`).test(nav[1])
    })
    if (offenders.length) bad('这些页标了「不建」却出现在导航里：' + offenders.join(', '))
    else ok(`${dropped.length} 个不建的页确实没出现在导航`)
  }
}

console.log('\n[L] 有实现却无入口的模块必须被覆盖')

{
  // v2 有真实实现、但 ui-spec 没给页面的模块，方案必须收录它们
  const must = ['experience', 'intent', 'reply', 'persona', 'registry', 'loras']
  const nav = (txt.match(/###\s*2\.2[^\n]*\n([\s\S]*?)(?=###|$)/) ?? ['', ''])[1]
  const src = txt.match(/###\s*2\.1[^\n]*\n([\s\S]*?)(?=###|$)/)
  const covered = must.filter((m) => nav.includes(m) || (src && src[1].includes(`\`${m}\``)))
  const missing = must.filter((m) => !covered.includes(m))
  if (missing.length) bad('这些有实现的模块没有页面也没有说明：' + missing.join(', '))
  else ok(`${must.length} 个「有实现无入口」的模块全部被覆盖`)
}

console.log('\n[M] 模块清单与真实代码一致')

{
  // §2.1 那张「ui-spec 有但 v2 没有」的表，反过来验证：声称不存在的模块，代码里确实不存在
  const ghosts = ['profile', 'knowledge', 'relation']
  const wrong = ghosts.filter((g) => existsSync(join(ROOT, 'core', `${g}.js`)))
  if (wrong.length) bad('这些模块声称不存在但代码里有：' + wrong.join(', '))
  else ok(`${ghosts.length} 个「声称不存在」的模块，代码里确实没有`)

  // 反过来：真实存在的核心模块，必须在方案的某处被提到，不许漏
  const real = readdirSync(join(ROOT, 'core'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => f.replace(/\.js$/, ''))
    .filter((n) => !['mind', 'bootstrap', 'desktop-audit', 'event', 'weights'].includes(n))
  const unmentioned = real.filter((n) => !txt.includes(n))
  if (unmentioned.length) warn('这些 core 模块在 UI 方案里没被提到：' + unmentioned.join(', '))
  else ok(`${real.length} 个 core 模块全部在方案里出现过`)
}

console.log('\n[汇总]')
console.log(`  文档行数 ${txt.split('\n').length}`)
console.log(`  失败 ${fail} 项，警告 ${warnN} 项`)
if (fail === 0) console.log('  全部通过')
process.exit(fail === 0 ? 0 : 1)
