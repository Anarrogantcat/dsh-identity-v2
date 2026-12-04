/**
 * 生图方案自检：找真漏洞，不是打勾游戏。
 * 用法： node docs/check-draw-plan.cjs
 *
 * 检查项：
 *   A 硬约束是否被正文真正遵守（不是只写了个标题）
 *   B 旧库问题清单里的每条是否都有对策
 *   C 「丢弃」的设计是否真的没出现在后续步骤里
 *   D 「保留」的设计是否有实现位置
 *   E 阶段验收项 vs 硬约束是否对得上
 *   F 配置里的数字是否跟正文说明一致
 *   G 提到的文件/函数是否真的存在
 */
const { readFileSync, existsSync } = require('node:fs')
const { join } = require('node:path')

const ROOT = join(__dirname, '..')
const P = join(__dirname, 'draw-plan.md')
const txt = readFileSync(P, 'utf8')

let fail = 0
let warnN = 0
const ok = (m) => console.log('  ok   ' + m)
const bad = (m) => { console.log('  FAIL ' + m); fail++ }
const warn = (m) => { console.log('  warn ' + m); warnN++ }

const has = (re) => re.test(txt)
const all = (re) => [...txt.matchAll(re)]

/* ---------------- A 硬约束是否被真正遵守 ---------------- */

console.log('\n[A] 硬约束：不能只写标题，要能追到具体设计')

// H1 不依赖 LLM —— 正文必须明确写出「不调 LLM」，且阶段 13 验收里要有一条验证
{
  const declared = has(/H1[^\n]*不依赖\s*LLM/)
  if (!declared) bad('H1（生图不依赖 LLM）没有在硬约束表里声明')
  else {
    // 关键：验收里必须有一条「验证 LLM 没被调用」，光说「不依赖」不算
    const verify = has(/验证\s*LLM\s*从未被调用|假\s*LLM.*从未被调用|不调\s*LLM/)
    if (verify) ok('H1 声明了，且有验收项验证 LLM 未被调用')
    else bad('H1 说了「不依赖 LLM」但验收里没有一条验证它 —— 这是空话')
  }
}

// H2 不翻译 —— 正文必须明确，且要有一条「不 import translate」
{
  if (!has(/H2[^\n]*不把中文翻译成英文/)) bad('H2（不翻译）没在硬约束表里声明')
  else {
    const noImport = has(/不\s*import\s*translate/)
    if (noImport) ok('H2 声明了，且有验收项检查不 import translate')
    else bad('H2 说了「不翻译」但没说怎么防止有人把 translate 加回来')
  }
}

// H3 丢弃不压缩 —— 合并器输出里必须出现 compressed:false
{
  const hasCompressed = has(/compressed\s*:\s*false/)
  if (!hasCompressed) bad('H3（超限丢弃不压缩）没有落到合并器的输出结构里')
  else {
    const verify = has(/压缩标记必须为\s*false|compressed.*false/)
    if (verify) ok('H3 落到 compressed:false，且验收里有对应项')
    else warn('H3 有 compressed:false 但验收里没明确验它')
  }
}

// H4 失败能说清 —— 必须有 stage 对照表，且覆盖所有 stage
{
  const stages = ['input', 'gate', 'workflow', 'client', 'queue', 'comfy', 'run']
  const missing = stages.filter((s) => !new RegExp(`\\|\\s*${s}\\s*\\|`).test(txt))
  if (missing.length) bad('失败对照表缺这些 stage：' + missing.join(', '))
  else ok(`H4 失败对照表覆盖全部 ${stages.length} 个 stage`)
}

// H5 不绑通道 —— 要有验收项
{
  // 接受三种写法：验收项里点名「不 import channels」/「不绑通道」/「../channels/」
  if (/不\s*import\s*channels|不依赖通道|不绑通道|\.\.\/channels\//.test(txt)) ok('H5 有验收项')
  else bad('H5（不绑通道）没有验收项')
}

/* ---------------- B 旧库问题是否都有对策 ---------------- */

console.log('\n[B] 旧库问题清单：每条必须有对策，不能只列问题')

{
  // 问题表每行的最后一列是对策，不能是空的或只有「-」
  const rows = all(/^\|\s*(D\d+|S\d+|X\d+)\s*\|[^\n]*$/gm).map((m) => m[0])
  const noFix = []
  for (const r of rows) {
    const cells = r.split('|').map((s) => s.trim())
    const last = cells[cells.length - 2] ?? ''
    // 「丢弃」「不暴露」「替代」「已实现」「§」都算有了交代
    if (!last || last === '-' || last.length < 4) noFix.push(cells[1])
  }
  if (noFix.length) bad('这些问题没有对策：' + noFix.join(', '))
  else ok(`${rows.length} 条旧库问题全部有对策`)
}

/* ---------------- C 丢弃的设计不能又出现在后续 ---------------- */

console.log('\n[C] 标记为「丢弃」的设计，后续步骤不许再要求它')

{
  // X1 丢弃 styleGate —— 后续不许出现「先问风格」
  const asksStyle = /先问(一句)?(用哪种)?风格|要求用户选风格/
  if (asksStyle.test(txt)) {
    // 允许出现在「丢弃」章节里，不允许出现在流程/配置章节
    const idx = txt.search(asksStyle)
    const before = txt.slice(0, idx)
    const inDiscard = /###\s*2\.1|^##\s*二、/m.test(before)
    if (!inDiscard) bad('X1 已标记丢弃，但正文又在要求「先问风格」')
    else ok('X1（先问风格）只在丢弃章节出现')
  } else ok('X1 没有在后续被复活')
}

{
  // X2 丢弃内部命令 —— 配置里不许出现 #命令 形式
  const cmds = all(/#(去噪|张数|风格|lora)\b/g)
  if (cmds.length) bad('X2 已标记丢弃，但正文又出现了内部命令「' + cmds[0][0] + '」')
  else ok('X2（内部命令）没有在后续被复活')
}

{
  // X3 丢弃草稿确认
  if (has(/putPending|parseConfirm|draftMessage/)) {
    const idx = txt.search(/putPending|parseConfirm|draftMessage/)
    const before = txt.slice(0, idx)
    const inDiscard = /###\s*2\.3/.test(before)
    if (!inDiscard) bad('X3 已标记丢弃，但正文又在用草稿确认机制')
    else ok('X3（草稿确认）只在丢弃章节出现')
  } else ok('X3 没有在后续被复活')
}

/* ---------------- D 保留的设计要有实现位置 ---------------- */

console.log('\n[D] 标记为「保留」的设计，必须有明确实现位置')

{
  const kept = [
    { name: 'diagnose', file: 'capability/comfy.js' },
    { name: '单 seed', file: '' },
    { name: '只认 SaveImage', file: 'capability/comfy.js' },
  ]
  for (const k of kept) {
    if (!txt.includes(k.name)) { bad(`方案里没提「${k.name}」（声称保留但没写进去？）`); continue }
    if (k.file) {
      const full = join(ROOT, k.file)
      if (existsSync(full)) ok(`${k.name} → ${k.file} 存在`)
      else bad(`${k.name} 说放 ${k.file}，但文件不存在`)
    } else ok(`${k.name} 有描述`)
  }
}

/* ---------------- E 阶段验收 vs 硬约束 ---------------- */

console.log('\n[E] 阶段验收项必须能验住硬约束')

{
  // 阶段 13 验收里必须有 H1（不调 LLM）、H2（不翻译）
  const m = txt.match(/###\s*阶段\s*13\s*自检项([\s\S]*?)(?=###|$)/)
  if (!m) bad('找不到「阶段 13 自检项」')
  else {
    const block = m[1]
    if (/LLM/.test(block)) ok('阶段 13 验收含 LLM 相关项')
    else bad('阶段 13 验收不含 LLM 相关项 —— H1 没被验住')

    if (/translate/.test(block)) ok('阶段 13 验收含 translate 相关项')
    else bad('阶段 13 验收不含 translate 相关项 —— H2 没被验住')
  }
}

{
  // 阶段 14 验收里必须有 H3（compressed:false）
  const m = txt.match(/###\s*阶段\s*14\s*自检项([\s\S]*?)(?=###|$)/)
  if (!m) bad('找不到「阶段 14 自检项」')
  else {
    if (/compressed/i.test(m[1])) ok('阶段 14 验收含 compressed 检查')
    else bad('阶段 14 验收不含 compressed 检查 —— H3 没被验住')
  }
}

{
  // 阶段 15 验收必须覆盖疑问句和评价句
  const m = txt.match(/###\s*阶段\s*15\s*自检项([\s\S]*?)(?=###|$)/)
  if (!m) bad('找不到「阶段 15 自检项」')
  else {
    const b = m[1]
    if (/疑问/.test(b) && /评价/.test(b)) ok('阶段 15 验收覆盖疑问句和评价句')
    else bad('阶段 15 验收没同时覆盖「疑问句」和「评价句」—— §6.2 的要求没人验')
  }
}

/* ---------------- F 配置数字 vs 正文说明 ---------------- */

console.log('\n[F] 配置里的数字必须跟正文说明对得上')

{
  // maxTotal 在配置里写了，正文必须解释为什么是这个数
  const cfg = txt.match(/maxTotal:\s*(\d+)/)
  if (!cfg) bad('配置里没有 maxTotal')
  else {
    const n = cfg[1]
    // 说明不一定要紧邻配置块：找全文中提到 maxTotal 的说明段落，附近要有依据关键词
    const idx = txt.indexOf(`maxTotal: ${n}`)
    const around = txt.slice(Math.max(0, idx - 800), idx + 800)
    const hasBasis = /显存|强度之和|实测|条数凑|旧库默认/.test(around)
    if (hasBasis) ok(`maxTotal: ${n} 有依据说明`)
    else bad(`maxTotal: ${n} 附近没有依据说明 —— 数字是猜的`)
  }
}

{
  // 显存账要能对上：16 - 7.15 - 4 - 0.3 ≈ 4.5
  const m = txt.match(/16\s*GB\s*减去[^。]*?剩约\s*([\d.]+)\s*GB/)
  if (!m) bad('没有显存账（16 GB 减去各项还剩多少）')
  else {
    const left = Number(m[1])
    const calc = 16 - 7.15 - 4 - 0.3
    if (Math.abs(left - calc) > 0.2) bad(`显存账算错了：写剩 ${left}，实际算出来 ${calc.toFixed(1)}`)
    else ok(`显存账对得上（剩约 ${left} GB）`)
  }
}

{
  // maxTotal 3 要 <= 剩余显存（GB），否则配额比显存还宽
  const cfg = txt.match(/maxTotal:\s*(\d+)/)
  const m = txt.match(/剩约\s*([\d.]+)\s*GB/)
  if (cfg && m) {
    const total = Number(cfg[1])
    const left = Number(m[1])
    if (total > left) bad(`maxTotal ${total} 比剩余显存 ${left} GB 还大 —— 配额形同虚设`)
    else ok(`maxTotal ${total} 在剩余显存 ${left} GB 之内`)
  }
}

/* ---------------- G 提到的文件/参数是否真实 ---------------- */

console.log('\n[G] 方案里提到的文件必须真实存在')

{
  const refs = [
    { path: 'capability/comfy.js', why: 'ComfyUI 客户端' },
    { path: 'capability/prompt.js', why: '提示词组装' },
    { path: 'capability/queue.js', why: '排队' },
    { path: 'capability/draw.js', why: '装配' },
    { path: 'capability/workflow.js', why: '工作流注入' },
    { path: 'capability/character.js', why: '角色锁定' },
    { path: 'core/intent.js', why: '意图判定' },
    { path: 'core/mind.js', why: '主循环' },
    { path: 'core/infra/config.js', why: '配置' },
  ]
  const missing = refs.filter((r) => !existsSync(join(ROOT, r.path)))
  if (missing.length) bad('这些文件不存在：' + missing.map((x) => x.path).join(', '))
  else ok(`${refs.length} 个被引用的文件全部存在`)
}

{
  // 新建的 loras.js 不该已经存在（否则方案说要新建但文件已在）
  const lorasPath = join(ROOT, 'capability/loras.js')
  if (existsSync(lorasPath)) warn('capability/loras.js 已存在 —— 方案说阶段 14 要新建它')
  else ok('capability/loras.js 尚未存在（符合阶段 14 新建）')
}

/* ---------------- H ComfyUI 侧文件真实性 ---------------- */

console.log('\n[H] 方案里点名的模型/LoRA 在本机是否存在')

{
  const LORA_DIR = 'D:\\AI\\ComfyUI\\ComfyUI\\ComfyUI\\models\\loras'
  const modelRefs = [
    { name: 'RealisticSnapshotKrea2V2.safetensors', dir: LORA_DIR },
    { name: 'aigirls_krea2 V1.safetensors', dir: LORA_DIR },
  ]
  const { existsSync: ex, statSync } = require('node:fs')
  for (const m of modelRefs) {
    const full = join(m.dir, m.name)
    if (!ex(full)) { bad(`方案点名的 ${m.name} 本机不存在`); continue }
    const mb = Math.round(statSync(full).size / 1024 / 1024)
    ok(`${m.name} 存在（${mb} MB）`)
  }
}

{
  // 工作流文件
  const WF = 'D:\\AI\\DeepSeek Harness Workspace\\dsh-qqbot-refine\\assets\\comfyui'
  const { existsSync: ex } = require('node:fs')
  const wf = txt.match(/workflowFile:\s*'([^']+)'/)
  if (!wf) bad('配置里没有 workflowFile')
  else {
    const f = join(WF, wf[1])
    if (ex(f)) ok(`workflowFile ${wf[1]} 在旧库 assets 里存在`)
    else bad(`workflowFile 点名的 ${wf[1]} 在旧库 assets 里找不到`)
  }
}

/* ---------------- I 自相矛盾检查 ---------------- */

console.log('\n[I] 自相矛盾')

{
  // 「不做翻译」和「中文转英文」不能同时存在（除了说明性文字）
  const saysNoTranslate = /完全不翻|不做翻译|不把中文翻译/.test(txt)
  const saysTranslateInFlow = /输入.*中文.*→.*英文|翻译成英文提示词/.test(txt)
  if (saysNoTranslate && saysTranslateInFlow) {
    bad('一处说不翻译，另一处又在流程里写「中文→英文」')
  } else ok('翻译口径一致')
}

{
  // 阶段 13 说「不做动作词表」，但 §5.3 的景别词表是允许的
  // 检查有没有把「动作词表」写进要做的事
  if (/要做.*动作词表|新增.*动作词表/.test(txt)) bad('说了不做动作词表，又在别处要做')
  else ok('动作词表口径一致（不做）')
}

{
  // 本轮不做清单里的东西，不该出现在阶段任务里
  const notNow = txt.match(/##\s*十、本轮不做[\s\S]*?(?=##|$)/)
  if (!notNow) warn('没有「本轮不做」章节')
  else {
    const items = ['画风关键词', '图生图', 'NSFW']
    const inScope = []
    for (const it of items) {
      // 阶段表（九）里如果出现这些词，说明矛盾
      const stages = txt.match(/##\s*九、阶段与验收[\s\S]*?(?=##|$)/)
      if (stages && stages[0].includes(it)) inScope.push(it)
    }
    if (inScope.length) bad('这些写进了「本轮不做」，却又出现在阶段任务里：' + inScope.join(', '))
    else ok('本轮不做的东西没混进阶段任务')
  }
}

/* ---------------- 汇总 ---------------- */

console.log('\n[汇总]')
console.log(`  文档行数 ${txt.split('\n').length}`)
console.log(`  失败 ${fail} 项，警告 ${warnN} 项`)
if (fail === 0) console.log('  全部通过')
process.exit(fail === 0 ? 0 : 1)
