/**
 * 门禁：`node docs/gate.cjs`
 *
 * 阶段 0 只做三项（v12 §十 的 G1~G54 完整版以后再说）：
 *   G3  每个导出有生产调用点（抓「定义了没人用」——全绿但不对的第一来源）
 *   G4  假模型与真实签名同形状（抓 B1 那类「假模型和真模型长得不一样」）
 *   G18 生图不依赖模型（锁住「生图不烧模型」这条线）
 *
 * 为什么是 `.cjs`：仓库 package.json 是 `"type": "module"`，`.js` 走 ESM。
 * `.cjs` 里写 `import` 会直接 SyntaxError，只能用 require（同 docs/check-plan.cjs）。
 *
 * 口径必须写死，否则门禁自己就是假的：
 *   生产调用点 = 除 test/、docs/、node_modules/ 外、且不在任何 selfTest 函数体内的引用。
 *   只扣掉导出定义自己那一次；同文件内的生产调用算数。
 *   属性访问（x.parseScope(...)）算调用点。
 *
 * 两类豁免标记（写在导出定义行上，或紧贴上一行）：
 *   `// gate:test-only`        天生只给测试用的辅助（自检/重置/时间控制），豁免且计入统计。
 *   `// gate:deferred: <原因>` 还没到接线的阶段（预留接口），原因必须非空；豁免但单列成 deferred，
 *                             不计失败 —— 原因是「现在不接线的理由」，空原因照样判红。
 *   这不是对 kickoff 骨架的放宽：新增死代码、以及「原因说不清」的导出仍然会红。
 */

const { readFileSync, readdirSync } = require('node:fs')
const { join } = require('node:path')

const ROOT = process.cwd()
let fail = 0
const ok = (m) => console.log('  \u2713 ' + m)
const bad = (m) => { console.log('  \u2717 ' + m); fail++ }

// ---------- 工具 ----------
function walk(d, out = []) {
  try {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p, out)
      else out.push(p)
    }
  } catch { /* 目录不存在 */ }
  return out
}
const rel = (p) => p.replace(ROOT, '').replace(/\\/g, '/').replace(/^\//, '')
const stripSelfTest = (src) => src.split(/^(?:export\s+)?(?:async\s+)?function selfTest\b/m)[0]

// 剥掉 JS 注释（块注释和行注释）。G4 用：假模型文件的 JSDoc 里也写着 data:{...}，
// 不剥的话正则先匹配到注释，字段被误读成只剩 text（首跑就踩了这个）。
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

// ---------- G3: 每个导出有生产调用点 ----------
function checkG3() {
  console.log('\n[G3] 每个导出有生产调用点')
  const all = walk(ROOT).filter(f => /\.(js|mjs|cjs)$/.test(f))
  const prod = all
    .filter((f) => {
      // 只认根生产代码。runtime/ 是旧快照，scripts/ 是门禁/开发脚本，
      // 它们里出现同名标识符不能让根导出“看起来有人调用”（审查实测）。
      const r = rel(f).replace(/\\/g, '/')
      if (/^(test|docs|scripts|runtime|node_modules|storages|exports|assets|\.tmp|\.dsh-scratch|tmp-edit)\//.test(r)) return false
      if (/^tmp-/.test(r)) return false
      return true
    })
    .filter(f => !f.includes('.gate-probe'))
  const coreFiles = prod.filter(f => rel(f).replace(/\\/g, '/').startsWith('core/'))
  const prodSrc = prod.map(f => stripSelfTest(readFileSync(f, 'utf8'))).join('\n')

  const missing = []
  const deferred = []
  let testOnly = 0
  for (const f of coreFiles) {
    const lines = stripSelfTest(readFileSync(f, 'utf8')).split('\n')
    for (let i = 0; i < lines.length; i++) {
      // Windows 工作区是 CRLF；不剥 \r 时 /gate:deferred.*$/ 永远匹配不到，
      // 这些注释豁免会被误判成零调用（2026-12-15 实测）。
      const line = lines[i].replace(/\r$/, '')
      const m = line.match(/^export (?:async )?function (\w+)/)
      if (!m) continue
      // 标记可以写在定义行上，也可以紧贴上一行（多行 JSDoc 之后常见）
      const tags = line + ' ' + (lines[i - 1] ?? '').replace(/\r$/, '')
      if (/gate:test-only/.test(tags)) { testOnly++; continue }
      const df = tags.match(/gate:deferred:?\s*(.*)$/)
      if (df) {
        const why = df[1].replace(/\*\/.*$/, '').trim()
        if (why) { deferred.push(`${rel(f)}: ${m[1]} —— ${why}`); continue }
        // 空原因不豁免，落到下面照常判红
      }
      const name = m[1]
      if (name === 'selfTest') continue
      const re = new RegExp(`(?<![\\w$])${name}(?![\\w$])`, 'g')
      const hits = [...prodSrc.matchAll(re)].length
      const defHits = 1 // 只扣掉定义自己那一次；同文件内的生产调用算数
      if (hits - defHits <= 0) missing.push(`${rel(f)}: ${name}`)
    }
  }
  if (missing.length === 0) ok(`全部有调用点（test-only ${testOnly}、deferred ${deferred.length}）`)
  else {
    bad(`${missing.length} 个导出零调用（只被自身 selfTest 或 test/ 用过）`)
    missing.slice(0, 15).forEach(x => console.log('      ' + x))
    if (missing.length > 15) console.log(`      …… 另外 ${missing.length - 15} 个`)
  }
  if (deferred.length) {
    console.log(`  · deferred ${deferred.length} 个（预留接口，未到接线阶段）：`)
    deferred.forEach(x => console.log('      ' + x))
  }
}

// 从源码里找出 `data: { ... }` 那个对象的**顶层**字段名。
// 不能用 /data:\s*\{([^}]+)\}/：字段值里只要有模板字符串（`…${user}…`），
// 第一个 } 会在插值处提前截断，字段被误读成只剩 text（首跑踩过）。
function dataBlockFields(src) {
  const s = String(src)
  const out = new Set()
  const re = /data:\s*\{/g
  let mm
  while ((mm = re.exec(s))) {
    const i = s.indexOf('{', mm.index)
    if (i < 0) break
    let depth = 0
    let quote = ''
    let end = -1
    for (let k = i; k < s.length; k++) {
      const c = s[k]
      if (quote) {
        if (c === '\\') { k++; continue }
        if (c === quote) quote = ''
        continue
      }
      if (c === '"' || c === "'" || c === '`') { quote = c; continue }
      if (c === '{') depth++
      else if (c === '}') { depth--; if (depth === 0) { end = k; break } }
    }
    if (end < 0) break
    const body = s.slice(i + 1, end)
    let d2 = 0
    let q2 = ''
    let fStart = 0
    const push = (seg) => {
      const name = String(seg).split(':')[0].trim()
      if (/^[A-Za-z_$][\w$]*$/.test(name)) out.add(name)
    }
    for (let k = 0; k <= body.length; k++) {
      const c = body[k]
      if (k === body.length) { push(body.slice(fStart)); break }
      if (q2) { if (c === '\\') { k++; continue } if (c === q2) q2 = ''; continue }
      if (c === '"' || c === "'" || c === '`') { q2 = c; continue }
      if (c === '{' || c === '[' || c === '(') d2++
      else if (c === '}' || c === ']' || c === ')') d2--
      else if (c === ',' && d2 === 0) { push(body.slice(fStart, k)); fStart = k + 1 }
    }
    re.lastIndex = end + 1
  }
  return [...out]}

// ---------- G4: 假模型与真实签名 ----------
function checkG4() {
  console.log('\n[G4] 假模型与真实签名同形状')
  const real = readFileSync(join(ROOT, 'llm/index.js'), 'utf8')
  const realFields = dataBlockFields(stripComments(real))
  if (realFields.length === 0) return bad('找不到 generate 的返回结构')

  const fixturePath = join(ROOT, 'test/fixtures/fake-llm.mjs')
  let fixtureSrc = ''
  try { fixtureSrc = readFileSync(fixturePath, 'utf8') } catch { /* 可能还没有 */ }

  if (!fixtureSrc) {
    bad('test/fixtures/fake-llm.mjs 不存在（任务 1 要建）')
    return
  }
  const fakeFields = dataBlockFields(stripComments(fixtureSrc))
  // 「完全一致」是双向的：真模型新增字段假模型必须有；假模型多造字段同样算不一致
  const same = realFields.length === fakeFields.length && realFields.every(f => fakeFields.includes(f))
  if (same) ok(`字段一致: ${realFields.join(',')}`)
  else bad(`真实有 [${realFields}]，假模型有 [${fakeFields}]`)
}

// ---------- G18: 生图不依赖模型 ----------
function checkG18() {
  console.log('\n[G18] 生图不依赖模型')
  const dir = join(ROOT, 'capability')
  const bads = walk(dir).filter(f => f.endsWith('.js'))
    .filter(f => /^import .*\bllm\b/m.test(readFileSync(f, 'utf8')))
  if (bads.length === 0) ok('capability/ 零 import llm')
  else bads.forEach(f => bad(`${rel(f)} import 了 llm`))
}

// ---------- G31: 思考链不丢 ----------
// 阶段 3.5 的硬判据（v12 §7.6.7）：transport 收到的 reasoning 必须在
// llm/index.js 的返回里活着，并且 mind 真的去落盘。任一处断掉，
// 「她想了什么」就又是一句空话——这正好是当年被扔掉的 B1 同类问题。
function checkG31() {
  console.log('\n[G31] 思考链不丢')
  const src = stripComments(readFileSync(join(ROOT, 'llm/index.js'), 'utf8'))
  const fields = dataBlockFields(src)
  if (fields.includes('reasoning')) ok('llm/index.js 的返回带 reasoning')
  else bad('llm/index.js 的 data 里没有 reasoning —— 她想了什么会被扔掉')
  let mind = ''
  try {
    mind = stripComments(readFileSync(join(ROOT, 'core/mind.js'), 'utf8'))
  } catch { /* 下面统一报 */ }
  if (/impl\.thinking\?\.save/.test(mind)) ok('mind 在回话后调用 thinking.save')
  else bad('mind 没有调用 thinking.save（思考链落不了盘）')
}

// ---------- G32: 三观判据在链上 ----------
// 阶段 4.5 的硬判据（v12 §6.6）：① traits 观测落 type；② values 有四个函数；
// ③ mind 真的调 noteBehavior / recordChoice。断一处，三观就只是文档里的词。
function checkG32() {
  console.log('\n[G32] 三观判据在链上')
  let traitsSrc = ''
  let valuesSrc = ''
  let mind = ''
  try { traitsSrc = stripComments(readFileSync(join(ROOT, 'core/traits.js'), 'utf8')) } catch { /* 下面统一报 */ }
  try { valuesSrc = stripComments(readFileSync(join(ROOT, 'core/values.js'), 'utf8')) } catch { /* 下面统一报 */ }
  try { mind = stripComments(readFileSync(join(ROOT, 'core/mind.js'), 'utf8')) } catch { /* 下面统一报 */ }
  if (/item\.type = type/.test(traitsSrc) && /typeOf\(/.test(traitsSrc)) ok('traits 观测落 type（判据一）')
  else bad('traits 没有落 type —— 判据一断在源头')
  for (const fn of ['isOwnJudgment', 'noteBehavior', 'detectConflict', 'recordChoice']) {
    if (new RegExp(`function ${fn}\\b`).test(valuesSrc)) ok(`values.${fn} 存在`)
    else bad(`values 缺 ${fn}`)
  }
  if (/impl\.values\?\.noteBehavior/.test(mind)) ok('mind 调 noteBehavior（判据三）')
  else bad('mind 没有调 noteBehavior（行为关联断）')
  if (/impl\.values\?\.recordChoice/.test(mind)) ok('mind 调 recordChoice（判据四）')
  else bad('mind 没有调 recordChoice（两难取舍断）')
}

// ---------- G33: 反八股在出口链上（阶段 6 / S6-a） ----------
// v12 §7.1：anti8gu 必须真的接在回复出口上，不能只是库里一个没人调的模块。
// 缺这条，「不八股」就只是文档里的词。
function checkG33() {
  console.log('\n[G33] 反八股接在回复出口')
  let reply = ''
  let anti = ''
  try { reply = stripComments(readFileSync(join(ROOT, 'core/reply.js'), 'utf8')) } catch { /* 下面统一报 */ }
  try { anti = stripComments(readFileSync(join(ROOT, 'core/anti8gu.js'), 'utf8')) } catch { /* 下面统一报 */ }
  if (/export function guard\b/.test(anti)) ok('anti8gu.guard 存在')
  else bad('anti8gu 缺 guard')
  if (/from '\.\/anti8gu\.js'/.test(reply)) ok('reply 引用了 anti8gu')
  else bad('reply 没引用 anti8gu —— 出口没接')
  if (/guard\(cleaned\)/.test(reply)) ok('finish 里真的调 guard')
  else bad('finish 没有调 guard')
  if (/reply\.rewritten/.test(reply) && /reply\.degraded/.test(reply)) ok('重写/降级有审计')
  else bad('重写/降级没留账')
}

// ---------- G34: 口头禅是长出来的、查重前先剥（阶段 6 / S6-b） ----------
// v12 §7.3：口头禅必须来自她自己的话（数据文件 + 计数），且剥开头后再查重。
// 预置一串口头禅 = 人设模板，等于没长出来。
function checkG34() {
  console.log('\n[G34] 口头禅从数据长出、查重前先剥')
  let cp = ''
  let reply = ''
  let mind = ''
  try { cp = stripComments(readFileSync(join(ROOT, 'core/catchphrase.js'), 'utf8')) } catch { /* 下面统一报 */ }
  try { reply = stripComments(readFileSync(join(ROOT, 'core/reply.js'), 'utf8')) } catch { /* 下面统一报 */ }
  try { mind = stripComments(readFileSync(join(ROOT, 'core/mind.js'), 'utf8')) } catch { /* 下面统一报 */ }
  if (/dataPath\('catchphrase'/.test(cp) && /recent/.test(cp)) ok('统计落盘在 data/catchphrase/<scope>.json')
  else bad('catchphrase 没有落盘数据源 —— 口头禅没地方长')
  if (/minCount/.test(cp) && /CLIMITS/.test(cp)) ok('频率门槛是参数化的（CLIMITS.minCount）')
  else bad('catchphrase 没有频率门')
  if (/export async function observe\b/.test(cp)) ok('observe 收她说过的话')
  else bad('catchphrase 缺 observe')
  if (/stripCatchphrase\(outText, scope\)/.test(reply)) ok('finish 查重前剥口头禅')
  else bad('reply 查重前没剥口头禅 —— 「嘿嘿，今天好热」和「今天好热」算两句')
  if (/impl\.catchphrase\?\.observe|catchphrase\.observe/.test(mind)) ok('mind 回话后喂 observe')
  else bad('mind 没喂 observe —— 口头禅永远空')
}

// ---------- G35: 防复读四步在 mind 里（阶段 6 / S6-c） ----------
// v12 §7.2：只标记不处理 = 没防。mind 必须有 重生成→换角度→第三次不说 的执行链。
function checkG35() {
  console.log('\n[G35] 防复读四步')
  let mind = ''
  let reply = ''
  try { mind = stripComments(readFileSync(join(ROOT, 'core/mind.js'), 'utf8')) } catch { /* 下面统一报 */ }
  try { reply = stripComments(readFileSync(join(ROOT, 'core/reply.js'), 'utf8')) } catch { /* 下面统一报 */ }
  if (/for \(let attempt = 0; attempt < 3/.test(mind)) ok('mind 有三次尝试')
  else bad('mind 没有三次尝试 —— 防复读只标记没处理')
  if (/换个说法/.test(mind)) ok('重生成带换说法提示')
  else bad('重生成没带换说法提示')
  if (/retryHint/.test(reply)) ok('compose 支持 retryHint')
  else bad('compose 不支持 retryHint —— 提示进不了模型')
  if (/duplicate-3/.test(mind)) ok('第三次仍重复 → 不说')
  else bad('一直重复时没有「这次不说」的出口')
}

// ---------- G5: 承诺真会办、办完真会说 ----------
// 阶段 5 的硬判据（v12 §6.4）：① mind 有入口判断（consider）+ 真记承诺（make）；
// ② due 有执行器、失败有 fail 调用点；③ bootstrap 把「主动说」接到通道上。
// 缺一条，「会承诺」就只是文档里的词。
function checkG5() {
  console.log('\n[G5] 承诺入口与执行链')
  let mind = ''
  let prom = ''
  let boot = ''
  try { mind = stripComments(readFileSync(join(ROOT, 'core/mind.js'), 'utf8')) } catch { /* 下面统一报 */ }
  try { prom = stripComments(readFileSync(join(ROOT, 'core/promise.js'), 'utf8')) } catch { /* 下面统一报 */ }
  try { boot = stripComments(readFileSync(join(ROOT, 'core/bootstrap.js'), 'utf8')) } catch { /* 下面统一报 */ }
  if (/promise\.consider\(/.test(mind)) ok('mind 有入口判断（consider）')
  else bad('mind 没有入口判断 —— 「能答应/不能答应」没进链路')
  if (/impl\.promise\?\.make/.test(mind)) ok('mind 真记承诺（impl.promise.make）')
  else bad('mind 没有调用 impl.promise.make')
  if (/export async function due/.test(prom)) ok('promise.due 存在')
  else bad('promise 缺 due（到点没人办）')
  if (/\bfail\(/.test(prom)) ok('失败会走 fail()')
  else bad('promise 没有 fail() 调用点（食言没账）')
  if (/setDeliver\?\.\(|promise\.setDeliver\(/.test(boot) || /promise\.setDeliver/.test(boot)) ok('bootstrap 接了主动说')
  else bad('bootstrap 没接 promise.setDeliver —— 办完的话发不出去')
  if (/registerTick\(\{[\s\S]{0,80}id: 'promise\.due'/.test(prom) || /id: 'promise\.due'/.test(prom)) ok('promise.due 注册了 tick')
  else bad('promise.due 没有 tick')
}

// ---------- G36: 场合判定（§5.4） ----------
// 「不要这样」只在 c2c / web / 私有群白名单群里立规矩；群里说一句不算。
// 不可逆请求（花钱/删/对外发言）附固定缓兵句，不许当场答应。
function checkG36() {
  console.log('\n[G36] 场合判定与不可逆缓兵')
  let mind = ''
  let stance = ''
  try { mind = stripComments(readFileSync(join(ROOT, 'core/mind.js'), 'utf8')) } catch { /* 下面统一报 */ }
  try { stance = stripComments(readFileSync(join(ROOT, 'core/stance.js'), 'utf8')) } catch { /* 下面统一报 */ }
  if (/stance\.privateScenesOf\(cfg\)\.includes\(scene4\)/.test(mind) && /impl\.stance\?\.isPrivateGroup\?\.\(ev\.scope, cfg\)/.test(mind)) ok('mind 按配置的私聊场景 + 私有群判定')
  else bad('mind：stance.correct 没按场合判定（群里纠正了？）')
  if (/reply\.correction_denied/.test(mind)) ok('被拒的纠正记了 audit')
  else bad('mind：群里被拒的纠正没记 reply.correction_denied')
  if (/stance\.isIrreversible\(ev\.text\)/.test(mind) && /stance\.bufferLine\(\)/.test(mind)) ok('不可逆请求附缓兵句')
  else bad('mind：不可逆请求没附 bufferLine（当场答应了不该答应的？）')
  if (/export function bufferLine\(\)/.test(stance)) ok('stance 导出 bufferLine')
  else bad('stance 缺 bufferLine')
  if (/export async function isPrivateGroup\(scope, cfg = null\)/.test(stance)) ok('stance 导出 isPrivateGroup（支持 config 覆盖）')
  else bad('stance 缺 isPrivateGroup')
  if (/export function isIrreversible\(text\)/.test(stance)) ok('stance 导出 isIrreversible')
  else bad('stance 缺 isIrreversible')
}
// ---------- G37: 规则分层（§7.5） ----------
// 常驻 ≤5、场景 3、触发层按信号、并发 ≤10。少任何一层，规则就会无限膨胀成规范文档。
function checkG37() {
  console.log('\n[G37] 规则分层 ≤5/≤10')
  let persona = ''
  let mind = ''
  try { persona = stripComments(readFileSync(join(ROOT, 'core/persona.js'), 'utf8')) } catch { /* 下面统一报 */ }
  try { mind = stripComments(readFileSync(join(ROOT, 'core/mind.js'), 'utf8')) } catch { /* 下面统一报 */ }
  if (/export const CORE_RULES/.test(persona)) ok('persona 有常驻规则 CORE_RULES')
  else bad('persona 缺 CORE_RULES（规则还在 speech 里全量常驻？）')
  if (/export const TRIGGERED_RULES/.test(persona)) ok('persona 有触发层 TRIGGERED_RULES')
  else bad('persona 缺 TRIGGERED_RULES')
  if (/export function activeRules/.test(persona) && /export function rulesAudit/.test(persona)) ok('activeRules/rulesAudit 存在')
  else bad('activeRules/rulesAudit 缺失')
  if (/\btotal\b.*<= *10|active\.length.*<= *10|active *<= *10|core *<= *5 && active *<= *10/.test(persona)) ok('有 ≤5/≤10 的并发自检')
  else bad('没有并发规则数自检（≤10）')
  if (/opts\.signals\?\.\[key\]/.test(persona)) ok('buildPersona 按 signals 拼触发层')
  else bad('buildPersona 没读 signals —— 触发层永远进不去')
  if (/signals,/.test(mind) && /buildPersona\(\{[\s\S]{0,200}signals/.test(mind)) ok('mind 把本轮信号传给 buildPersona')
  else bad('mind 没传 signals')
}
// ---------- G6: 注册表有生产调用点（阶段 7） ----------
function checkG6(root = ROOT) {
  console.log('\n[G6] 注册表有生产调用点')
  const failBefore = fail
  let boot = ''
  try { boot = stripComments(readFileSync(join(root, 'core/bootstrap.js'), 'utf8')) } catch { /* 下面统一报 */ }
  // 只数「调用」：import 行里没有 "("，?.() 也要算
  const countCalls = (src, name) => (src.match(new RegExp('\\b' + name + '\\s*\\??\\.?\\s*\\(', 'g')) ?? []).length

  const ch = countCalls(boot, 'registerChannel')
  const cap = countCalls(boot, 'registerCapability')
  if (ch >= 1) ok(`bootstrap 注册通道（${ch} 处 registerChannel）`)
  else bad('core/bootstrap.js 没有 registerChannel 调用点 —— 通道注册表没接生产')
  if (cap >= 1) ok(`bootstrap 注册能力（${cap} 处 registerCapability）`)
  else bad('core/bootstrap.js 没有 registerCapability 调用点 —— 能力注册表只是装饰')

  const un = countCalls(boot, 'unregisterCapability')
  if (un >= 1) ok('stop 时摘掉能力')
  else bad('bootstrap.stop 没摘能力（registry 是单例，跨轮会残留）')
  return fail === failBefore
}

// ---------- G7: 核心不按串猜场景、不碰协议、不依赖上层（阶段 7） ----------
// 口径（2026-12-07 阶段 7 实测修正，原稿「core 0 处 startsWith / 0 处 .raw」是错的前提）：
//   · 推 scene 只许一个地方：core/event.js 的 sceneOf。别处再按 group:/dm:/web: 前缀猜 = 两套真相。
//   · Event.raw 只在 event.js 的构造器里落（input.raw）；核心任何地方读它 = 核心开始认识协议。
//   · 动态 import('../channels/…') 是允许的接线方式（bootstrap 注册适配器）；静态 import 才算依赖上层。
function checkG7(root = ROOT) {
  console.log('\n[G7] 核心不按串猜场景、不碰协议、不依赖上层')
  const failBefore = fail
  const rel2 = (p) => p.replace(root, '').replace(/\\/g, '/').replace(/^\//, '')
  const coreFiles = walk(join(root, 'core')).filter((f) => f.endsWith('.js'))
  const scene = []
  const rawRead = []
  const imp = []
  for (const f of coreFiles) {
    let src = ''
    try { src = stripComments(readFileSync(f, 'utf8')) } catch { continue }
    const isEvent = rel2(f) === 'core/event.js'
    if (!isEvent && /startsWith\(\s*['"](?:group|dm|web):['"]/.test(src)) scene.push(rel2(f))
    if (!isEvent && /\b(?:ev|event|m|msg|input|data)\.raw\b/.test(src)) rawRead.push(rel2(f))
    // 静态 import 才判红：动态 import('../capability/…') 是允许的接线方式
    if (/^import\b[^;]*?from\s+['"](?:\.\.?\/)+(?:channels|sources|capability)\//m.test(src)) imp.push(rel2(f))
  }
  if (!scene.length) ok('core/ 只有一个地方从 scope 推 scene（core/event.js·sceneOf）')
  else bad(`core/ 又在按 group:/dm:/web: 前缀猜场景：${scene.join(', ')}（推 scene 只该走 event.js 的 sceneOf）`)
  if (!rawRead.length) ok('core/ 不读协议原文 raw（Event.raw 只在 event.js 里落）')
  else bad(`core/ 读了 Event.raw：${rawRead.join(', ')}（协议原文核心不该看见）`)
  if (!imp.length) ok('core/ 没有静态 import channels/sources/capability')
  else bad(`core/ 静态依赖了上层（该走注册表）：${imp.join(', ')}`)
  return fail === failBefore
}

// ---------- G8: 发之前按通道能力降级（阶段 7） ----------
function checkG8(root = ROOT) {
  console.log('\n[G8] 发之前按通道能力降级')
  const failBefore = fail
  let out = ''
  let idx = ''
  try { out = stripComments(readFileSync(join(root, 'core/outbound.js'), 'utf8')) } catch { /* 下面统一报 */ }
  try { idx = stripComments(readFileSync(join(root, 'index.js'), 'utf8')) } catch { /* 下面统一报 */ }

  if (/export function capsOf\b/.test(out)) ok('core/outbound.js 有 capsOf')
  else bad('core/outbound.js 缺 capsOf —— 拿不到通道能力就无从降级')
  if (/export function degrade\b/.test(out)) ok('core/outbound.js 有 degrade')
  else bad('core/outbound.js 缺 degrade')
  if (/这边发不了图/.test(out)) ok('降级文案在模块里（不是发空、不是静默丢）')
  else bad('降级没有「（这边发不了图）」—— 又回到发空或静默丢')
  if (/capsOf\s*\(/.test(idx) && /degrade\s*\(/.test(idx)) ok('index.js 出站前调用 capsOf + degrade')
  else bad('index.js 没在发之前降级 —— G8 形同虚设')
  if (/audit\(\s*['"]reply\.degraded['"]/.test(idx)) ok('降级记审计（能查为什么少发了）')
  else bad('降级没记审计，面板看不到')
  return fail === failBefore
}

// ---------- G51: 分支真的换文件（阶段 7.5） ----------
function checkG51(root = ROOT) {
  console.log('\n[G51] 分支真的换文件（不回落）')
  const failBefore = fail
  let src = ''
  try { src = stripComments(readFileSync(join(root, 'capability/draw.js'), 'utf8')) } catch { /* 下面统一报 */ }
  const names = ['fast', 'fine', 'anime', 'duo', 'scene']
  const missing = names.filter((n) => !new RegExp(`\\b${n}\\b`).test(src))
  if (/BRANCH_FILES/.test(src) && !missing.length) ok('draw.js 声明五个内置分支')
  else bad(`draw.js 缺分支表（缺 ${missing.join(', ') || 'BRANCH_FILES'}）`)

  const files = names.filter((n) => new RegExp(`krea2_master_${n}\\.json`).test(src))
  if (files.length === 5) ok('五个分支都指向 krea2_master_*.json')
  else bad(`分支没全指向 master 文件：缺 ${names.filter((n) => !files.includes(n)).join(', ')}`)

  if (/未知分支/.test(src)) ok('未知分支明确报错（不回落）')
  else bad('未知分支没有明确报错 —— 会静默回落到别的模板')
  if (/没配工作流/.test(src)) ok('没配 branch 不编默认（报没配工作流）')
  else bad('没配分支没有报错 —— 可能静默用旧模板兜底')
  if (!/krea2_hires\.json/.test(src)) ok('draw.js 不引用旧模板（旧 8 步模板不再兜底）')
  else bad('draw.js 还引用 krea2_hires.json —— 分支可能被旧路径顶掉')
  return fail === failBefore
}

// ---------- G52: 图落盘 + 发图路径通 ----------
function checkG52(root = ROOT) {
  console.log('\n[G52] 图落盘 + 发图链路通')
  const failBefore = fail
  let draw = ''
  let cmds = ''
  let ev = ''
  let priv = ''
  let loras = ''
  try { draw = stripComments(readFileSync(join(root, 'capability/draw.js'), 'utf8')) } catch { /* 报 */ }
  try { cmds = stripComments(readFileSync(join(root, 'core/commands.js'), 'utf8')) } catch { /* 报 */ }
  try { ev = stripComments(readFileSync(join(root, 'core/event.js'), 'utf8')) } catch { /* 报 */ }
  try { priv = stripComments(readFileSync(join(root, 'core/privacy.js'), 'utf8')) } catch { /* 报 */ }
  try { loras = stripComments(readFileSync(join(root, 'capability/loras.js'), 'utf8')) } catch { /* 报 */ }

  if (/export async function saveDrawing\b/.test(draw)) ok('draw.js 有 saveDrawing（落盘）')
  else bad('draw.js 没有 saveDrawing —— 图只停在内存里')
  if (/群-/.test(draw) && /私聊-/.test(draw)) ok('落盘子目录按群/私聊分（群-xxxx / 私聊-xxxx）')
  else bad('落盘没有群/私聊子目录 —— 图的来源分不清')
  if (/draw-/.test(draw) && /\.png/.test(draw)) ok('文件名带 draw-<时间戳>-<序号>.png')
  else bad('落盘文件名没有 draw-<时间戳>-<序号>.png')
  if (/outDir/.test(draw) && /privacy/.test(draw)) ok('落盘看 draw.outDir 且过 privacy 闸')
  else bad('落盘没接 privacy 闸（配到别处也会发图 = 泄露）')

  if (/export function rootsOf\b/.test(priv) && /export function checkRoot\b/.test(priv) && /export function registerRoot\b/.test(priv)) ok('core/privacy.js 有 rootsOf/checkRoot/registerRoot')
  else bad('core/privacy.js 缺 privacy 闸原语')
  if (/isAllowed\b/.test(priv) && /autoRegister/.test(priv)) ok('privacy 有 isAllowed 与 autoRegister 开关')
  else bad('privacy 没有 isAllowed/autoRegister')

  if (/if \(d\.saved\?\.path\)/.test(cmds)) ok('命令层按 saved.path 拼媒体段')
  else bad('命令层没把落盘路径变成媒体段 —— 图发了但没带图')
  if (/m\.path != null/.test(ev)) ok('event.js 媒体归一保留 path（不只剩 type/ref）')
  else bad('event.js 媒体归一丢了 path —— 到通道就发空')
  if (/maxTotal: 7/.test(loras)) ok('LoRA 默认上限 7（默认组 6.45 全挂上不丢条）')
  else bad('LoRA 默认上限还是旧值（会静默丢默认组）')
  return fail === failBefore
}

// ---------- G53: 节点白名单覆盖五份模板 ----------
function checkG53(root = ROOT) {
  console.log('\n[G53] 节点白名单覆盖五份模板')
  const failBefore = fail
  let wf = ''
  let draw = ''
  try { wf = stripComments(readFileSync(join(root, 'capability/workflow.js'), 'utf8')) } catch { /* 报 */ }
  try { draw = stripComments(readFileSync(join(root, 'capability/draw.js'), 'utf8')) } catch { /* 报 */ }

  const m = wf.match(/KNOWN_NODE_TYPES\s*=\s*(?:Object\.freeze\()?\s*\[([\s\S]*?)\n\]/)
  const types = m ? (m[1].match(/'[^']+'/g) ?? []).map((s) => s.slice(1, -1)) : []
  if (types.length >= 20) ok(`节点白名单登记 ${types.length} 个 class_type`)
  else bad(`节点白名单太少（${types.length}）—— 五份模板的整合节点会漏`)

  const must = ['Krea2TwoCharacterComposer', 'EmptySD3LatentImage', 'SaveImage', 'CLIPTextEncode', 'Krea2ElementJSONExportV1']
  const lack = must.filter((t) => !types.includes(t))
  if (!lack.length) ok('白名单覆盖双人/画布/SD3 潜空间/JSON 导出等关键整合节点')
  else bad(`白名单缺关键节点：${lack.join(', ')}`)

  if (/export function validateWorkflow\b/.test(wf)) ok('workflow.js 有 validateWorkflow')
  else bad('workflow.js 缺 validateWorkflow')
  if (/validateWorkflow\s*\(/.test(draw)) ok('draw.js 加载模板时校验节点白名单')
  else bad('draw.js 没校验白名单 —— 白名单只是装饰')
  if (/没登记/.test(draw)) ok('没登记的节点会点名报错')
  else bad('没登记的节点没有点名报错')
  // 不只查“声明了白名单”，真的把随包工作流 JSON 逐个对照白名单。
  // 非工作流的样式/笔记 JSON（没有 class_type 节点）跳过。
  try {
    const dir = join(root, 'assets/comfyui')
    const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    let workflows = 0
    const badFiles = []
    for (const f of files) {
      let obj = null
      try { obj = JSON.parse(readFileSync(join(dir, f), 'utf8')) } catch { badFiles.push(`${f}: 坏 JSON`); continue }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
      const nodes = Object.values(obj).filter((n) => n && typeof n === 'object' && typeof n.class_type === 'string')
      if (!nodes.length) continue
      workflows++
      const unknown = [...new Set(nodes.map((n) => n.class_type).filter((t) => !types.includes(t)))]
      if (unknown.length) badFiles.push(`${f}: ${unknown.join(', ')}`)
    }
    if (!workflows) bad('assets/comfyui 没找到可校验的 API 工作流资产')
    else if (badFiles.length) bad(`随包工作流有白名单外节点（${badFiles.join('；')}）`)
    else ok(`随包 ${workflows} 份 API 工作流资产全部通过白名单`)
  } catch (err) {
    bad(`无法读取 assets/comfyui 工作流资产：${String(err?.message ?? err).slice(0, 80)}`)
  }
  return fail === failBefore
}

// ---------- G54: LoRA 上限不静默丢条 ----------
function checkG54(root = ROOT) {
  console.log('\n[G54] LoRA 上限不静默丢条')
  const failBefore = fail
  let loras = ''
  let draw = ''
  let cfg = ''
  try { loras = stripComments(readFileSync(join(root, 'capability/loras.js'), 'utf8')) } catch { /* 报 */ }
  try { draw = stripComments(readFileSync(join(root, 'capability/draw.js'), 'utf8')) } catch { /* 报 */ }
  try { cfg = stripComments(readFileSync(join(root, 'core/infra/config.js'), 'utf8')) } catch { /* 报 */ }

  if (/maxTotal: 7/.test(loras)) ok('loras 默认 maxTotal 7（默认组 6.45 全挂上）')
  else bad('loras 默认 maxTotal 不是 7 —— 默认组会被静默丢条')
  if (/总强度超/.test(loras)) ok('超上限时说明原因（不是静默丢）')
  else bad('超上限没有说明原因')
  if (/loraDrop/.test(draw)) ok('丢条进审计（draw.loraDrop）')
  else bad('丢条没进审计 —— 查不到「为什么少了一条」')
  if (/maxTotal: 7/.test(cfg)) ok('配置默认 draw.loras.maxTotal 也是 7')
  else bad('配置默认 maxTotal 与代码常量不一致')
  return fail === failBefore
}

// ---------- G19: 推理强度默认 high，场景键对齐 sceneOf ----------
function checkG19(root = ROOT) {
  console.log('\n[G19] 推理强度默认 high（不是设了不生效）')
  const failBefore = fail
  let effort = ''
  let cfg = ''
  try { effort = stripComments(readFileSync(join(root, 'llm/effort.js'), 'utf8')) } catch { /* 报 */ }
  try { cfg = stripComments(readFileSync(join(root, 'core/infra/config.js'), 'utf8')) } catch { /* 报 */ }

  if (/DEFAULT_EFFORT = 'high'/.test(effort)) ok('effort 默认档 = high（v12 §8.2）')
  else bad('effort 默认档不是 high —— 等于没设')
  for (const k of ['group', 'c2c', 'web']) {
    const re = new RegExp(`${k}: 'high'`)
    if (re.test(effort)) ok(`场景键 ${k} 在分档表里 → high`)
    else bad(`场景键 ${k} 不在分档表里 —— sceneOf 产出只有 group/c2c/web，键名对不上就是死表`)
  }
  if (/chat: 'low'|dm: 'low'/.test(effort)) bad('分档表还留着 chat/dm 旧键 —— 真实场景永远走默认')
  else ok('没有 chat/dm 旧键残留')
  if (/reasoningEffort: 'high'/.test(cfg)) ok('配置默认 reasoningEffort=high')
  else bad('配置默认 reasoningEffort 不是 high')
  if (/默认 high/.test(readFileSync(join(root, 'core/settings.js'), 'utf8'))) ok('设置页说明写清默认 high')
  else bad('设置页没说默认值 —— 用户不知道生效的是哪档')
  return fail === failBefore
}

// ---------- G44: M4 设置可调 + 白名单拒绝 + 生效值回读 ----------
function checkG44(root = ROOT) {
  console.log('\n[G44] 推理强度设置可调、非法值拒、生效值可回读')
  const failBefore = fail
  let effort = ''
  let settings = ''
  let dash = ''
  try { effort = stripComments(readFileSync(join(root, 'llm/effort.js'), 'utf8')) } catch { /* 报 */ }
  try { settings = stripComments(readFileSync(join(root, 'core/settings.js'), 'utf8')) } catch { /* 报 */ }
  try { dash = stripComments(readFileSync(join(root, 'core/dashboard.js'), 'utf8')) } catch { /* 报 */ }

  const m = /export const EFFORTS = Object\.freeze\(\[([^\]]*)\]\)/.exec(effort)
  const list = m ? m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean) : []
  if (list.join('/') === 'off/low/high/max') ok('白名单恰好四档（宿主只认真实能力）')
  else bad(`白名单不是 off/low/high/max：${list.join('/') || '读不到'}`)
  if (/reasoningEffort/.test(settings) && /EFFORTS/.test(settings)) ok('设置页选项来自同一份白名单（不另抄一份）')
  else bad('设置页选项没接白名单 —— 两边迟早不一致')
  if (/effortSource/.test(dash)) ok('面板回读生效值来源（不是配置文本）')
  else bad('面板没有回读生效值 —— 「改了没反应」查不出来')
  if (/resolveEffort/.test(dash)) ok('面板用 resolveEffort 算生效档')
  else bad('面板没算生效档')
  return fail === failBefore
}

// ---------- G45: 借鉴清单「先验证」5 条有实测结论 ----------
function checkG45(root = ROOT) {
  console.log('\n[G45] 借鉴清单「先验证」5 条：实测结论（不是「值得借鉴」四个字）')
  const failBefore = fail
  let doc = ''
  try { doc = readFileSync(join(root, 'docs/borrow-verify.md'), 'utf8') } catch { /* 报 */ }

  if (!doc) { bad('docs/borrow-verify.md 不存在 —— 5 条先验证没有实测结论'); return fail === failBefore }
  ok('docs/borrow-verify.md 存在')
  if (/1234567890123456800/.test(doc) && /safe|安全整数|精度/.test(doc)) ok('① lossless JSON：有实测（大整数精度丢失）')
  else bad('① lossless JSON 假设没有实测数字（要写出丢精度的具体值）')
  if (/key.*id|id.*key/.test(doc) && /PANEL_ID/.test(doc)) ok('② key/id 同值：有现状实测（PANEL_ID 两处注册）')
  else bad('② key/id 同值没量过')
  if (/查数手册/.test(doc)) ok('③ 查数手册：只抄形态的结论在')
  else bad('③ 查数手册没结论')
  if (/日期游标/.test(doc) && /单飞/.test(doc)) ok('④ 纯函数判定 + 日期游标、不抄单飞布尔：有结论')
  else bad('④ 纯函数判定/单飞布尔没结论')
  if (/宿主没有 llm 服务/.test(doc) && /webServer/.test(doc)) ok('⑤ 必需服务硬失败、可选服务降级：有结论')
  else bad('⑤ 必需/可选服务语义没结论')
  return fail === failBefore
}

// ---------- G46: 存储写原子（临时文件 + rename） ----------
function checkG46(root = ROOT) {
  console.log('\n[G46] JSON 落盘原子：先写临时文件再 rename（崩溃不留半截 JSON）')
  const failBefore = fail
  let store = ''
  try { store = stripComments(readFileSync(join(root, 'core/infra/store.js'), 'utf8')) } catch { /* 报 */ }

  if (/writeFile\(tmp,/.test(store) && /rename\(tmp, file\)/.test(store)) ok('writeJsonNow 走临时文件 + rename')
  else bad('writeJsonNow 直接写目标文件 —— 进程被杀会留半截 JSON（G46）')
  if (/\.tmp-/.test(store)) ok('临时文件名带随机后缀（并发/杀进程不互相踩）')
  else bad('临时文件名没有随机后缀')
  return fail === failBefore
}

// ---------- G47: 必需服务硬失败、可选服务降级不阻断 ----------
function checkG47(root = ROOT) {
  console.log('\n[G47] 必需服务缺了报错、可选服务缺了仍能说话')
  const failBefore = fail
  let index = ''
  try { index = stripComments(readFileSync(join(root, 'index.js'), 'utf8')) } catch { /* 报 */ }

  if (/宿主没有 llm 服务/.test(index)) ok('模型服务（必需）缺失 → 明确失败文案')
  else bad('模型服务缺失被静默吞 —— 她看着「正常」其实一个字都说不出')
  if (/宿主没有可用的 webServer/.test(index)) ok('webServer（可选）缺失 → 记录原因，不阻断')
  else bad('可选服务缺失没有降级记录')
  if (/problems\.push\(`模型通道不可用/.test(index) || /模型通道不可用/.test(index)) ok('模型通道挂载失败也进 problems（不冒充成功）')
  else bad('模型通道挂载失败没记录')
  return fail === failBefore
}

// ---------- G48: 工具循环（v12 §8.3；面板单入口的单入口要求在 G55） ----------
function checkG48(root = ROOT) {
  console.log('\n[G48] 工具循环：≤4 轮 + reasoning/tool 结果回填')
  const failBefore = fail
  let reply = ''
  let llm = ''
  try { reply = stripComments(readFileSync(join(root, 'core/reply.js'), 'utf8')) } catch { /* 报 */ }
  try { llm = stripComments(readFileSync(join(root, 'llm/index.js'), 'utf8')) } catch { /* 报 */ }

  if (/maxRounds/.test(reply) && /Math\.min\(4/.test(reply)) ok('循环上限硬性 4 轮')
  else bad('没有 4 轮上限 —— 工具调用能无限转')
  if (/type: 'tool-call'/.test(reply)) ok('assistant 消息回填 tool-call 块')
  else bad('没有回填 tool-call 块 —— 第 2 轮模型看不到自己调过什么')
  if (/role: 'tool'/.test(reply) && /toolCallId/.test(reply)) ok('tool 结果按 toolCallId 回填')
  else bad('tool 结果没回填')
  if (/\{ type: 'reasoning'/.test(reply)) ok('reasoning 块随 assistant 消息回填（工具轮次不丢思考）')
  else bad('reasoning 没回填 —— 第 2 轮起模型「忘了自己想了什么」')
  if (/tools/.test(llm) && /toolHistory/.test(llm)) ok('llm 层把 tools/toolHistory 透传到 transport')
  else bad('llm 层没透传 tools/toolHistory')
  return fail === failBefore
}

// ---------- G49: 25 秒预算真计时 ----------
function checkG49(root = ROOT) {
  console.log('\n[G49] 25 秒预算真计时（不是只写在权重表里）')
  const failBefore = fail
  let mind = ''
  let llm = ''
  try { mind = stripComments(readFileSync(join(root, 'core/mind.js'), 'utf8')) } catch { /* 报 */ }
  try { llm = stripComments(readFileSync(join(root, 'llm/index.js'), 'utf8')) } catch { /* 报 */ }

  if (/BUDGET_MS/.test(mind) && /Date\.now\(\) - t0/.test(mind)) ok('mind 真的从 t0 计时')
  else bad('mind 没有计时 —— 25 秒只是权重表里的一个数')
  if (/reply\.slow/.test(mind)) ok('超预算留审计（reply.slow）')
  else bad('超预算无证据')
  if (/req\.timeoutMs/.test(llm)) ok('llm 单次调用接受剩余预算（req.timeoutMs 优先）')
  else bad('llm 层不认 req.timeoutMs —— 剩余预算传不下去')
  return fail === failBefore
}

// ---------- G50: 画图不占 25 秒回复链路 ----------
function checkG50(root = ROOT) {
  console.log('\n[G50] 画图转后台（先回话，图稍后发）')
  const failBefore = fail
  let mind = ''
  try { mind = stripComments(readFileSync(join(root, 'core/mind.js'), 'utf8')) } catch { /* 报 */ }

  if (/replyDrawInBackground/.test(mind)) ok('画图请求走后台函数')
  else bad('画图请求仍在回复链路上阻塞')
  if (/draw\.queued/.test(mind) && /draw\.dropped/.test(mind)) ok('转后台/无出口都有审计')
  else bad('转后台没有审计 —— 丢图查不出来')
  if (/return await runDraw\(/.test(mind)) bad('还有同步 await 画图 —— 25 秒预算会被一张图吃掉')
  else ok('没有同步 await 画图')
  return fail === failBefore
}

// ---------- G55: 面板只有一个 POST 入口（v12 §9.4 A.10/A.11，即计划里 G48 的语义） ----------
function checkG55(root = ROOT) {
  console.log('\n[G55] 面板单入口：/identity-action + no-store + 64KB + action 分流')
  const failBefore = fail
  let index = ''
  let client = ''
  try { index = stripComments(readFileSync(join(root, 'index.js'), 'utf8')) } catch { /* 报 */ }
  try { client = stripComments(readFileSync(join(root, 'client.js'), 'utf8')) } catch { /* 报 */ }

  if (/const PANEL_PATH = '\/identity-action'/.test(index)) ok('服务端面板路径收敛为 /identity-action')
  else bad('服务端面板路径不是单入口')
  if (/mount\(\s*PANEL_PATH/.test(index)) ok('只挂了一个面板路由（mount(PANEL_PATH)）')
  else bad('面板路由没走 PANEL_PATH')
  if (/mount\((DATA_PATH|DANGER_PATH|SETTINGS_PATH|AUDIT_PATH)/.test(index)) bad('还留着旧的多条面板路由 —— 不符合「一个 POST 入口」')
  else ok('旧的 /identity-data|danger|settings|audit 路由已收掉')
  if (/req\.method !== 'POST'/.test(index)) ok('非 POST 一律拒绝（405）')
  else bad('没有拒绝 GET/PUT')
  if (/64 \* 1024/.test(index) && /too_large/.test(index)) ok('请求体上限 64KB，超限回 too_large（413）')
  else bad('没有请求体上限，或错误码不是 too_large')
  if (/cache-control.*no-store/i.test(index)) ok('响应带 Cache-Control: no-store')
  else bad('响应没禁缓存 —— 面板会显示旧数据')
  const actions = ['data', 'danger', 'settings', 'settings.save', 'audit', 'persona.distill', 'persona.adopt', 'persona.reject']
  const lack = actions.filter((a) => !new RegExp(`['"]${a}['"]`).test(index))
  if (!lack.length) ok('action 白名单：data / danger / settings / settings.save / audit / persona.distill|adopt|reject')
  else bad(`action 白名单缺：${lack.join(', ')}`)
  if (/panelPost\('data'\)/.test(client) && /panelPost\('settings.save'/.test(client) && /panelPost\('danger'/.test(client)) ok('客户端只走 panelPost(action) 一个通道')
  else bad('客户端没用统一的 panelPost(action)')
  if (/identity-data|identity-danger|identity-settings/.test(client)) bad('客户端还留着旧路径常量')
  else ok('客户端没有旧路径残留')
  return fail === failBefore
}

// ---------- G56: 面板数字与 dashboardSummary 同源 ----------
function checkG56(root = ROOT) {
  console.log('\n[G56] 面板数字与 dashboardSummary 同源（不在浏览器里自己算）')
  const failBefore = fail
  let dash = ''
  let client = ''
  let v7 = ''
  try { dash = stripComments(readFileSync(join(root, 'core/dashboard.js'), 'utf8')) } catch { /* 报 */ }
  try { client = stripComments(readFileSync(join(root, 'client.js'), 'utf8')) } catch { /* 报 */ }
  try { v7 = readFileSync(join(root, 'docs/ui-demo-v7.html'), 'utf8') } catch { /* 报 */ }

  if (/\bgrowth: /.test(dash) && /\bmoodSeven: /.test(dash)) ok('dashboard 新增 growth / moodSeven 两个字段（阶段 9）')
  else bad('dashboard 没有 growth/moodSeven —— 面板会去自己猜')
  if (/sum\.growth/.test(client) && /sum\.moodSeven/.test(client)) ok('面板渲染 growth / moodSeven（v7 ③⑥）')
  else if (/sum\.moodSeven/.test(client)) ok('面板渲染 moodSeven（七情 ⑥）；growth 是数据层字段，v7 没有独立块，不强制渲染')
  else bad('面板没有渲染 moodSeven —— 加了也没人看')
  if (/data-field="/.test(v7)) ok('v7 规格稿每块标了 data-field（可追溯）')
  else bad('v7 规格稿没有 data-field 标注')
  // 反例：面板不得自己拼「出图数」这类数字（只准读 dashboard 字段）
  if (/draws\s*\+\+|draws\s*\+/.test(client)) bad('面板在浏览器里自己算数字 —— 与 dashboard 会漂移')
  else ok('面板没有自己算统计数字')
  return fail === failBefore
}

// ---------- G57: 密钥面只回布尔/遮罩，不进浏览器 ----------
function checkG57(root = ROOT) {
  console.log('\n[G57] 密钥不外泄：设置项遮罩，模型/通道只回布尔或打码地址')
  const failBefore = fail
  let settings = ''
  let dash = ''
  let client = ''
  let index = ''
  try { settings = stripComments(readFileSync(join(root, 'core/settings.js'), 'utf8')) } catch { /* 报 */ }
  try { dash = stripComments(readFileSync(join(root, 'core/dashboard.js'), 'utf8')) } catch { /* 报 */ }
  try { client = stripComments(readFileSync(join(root, 'client.js'), 'utf8')) } catch { /* 报 */ }
  try { index = stripComments(readFileSync(join(root, 'index.js'), 'utf8')) } catch { /* 报 */ }

  if (/export function maskSecret\b/.test(settings) && /masked/.test(settings)) ok('设置项 secret 值读出去前遮罩（settings.js maskSecret）')
  else bad('secret 值没遮罩 —— 密钥会进浏览器')
  if (/secret: true/.test(settings)) ok('至少一个 secret 字段登记了 secret 标记')
  else bad('没有 secret 字段登记')
  if (/maskUrl/.test(dash)) ok('通道地址打码（maskUrl 去掉账号口令/查询串）')
  else bad('通道地址没打码')
  if (/configured:/.test(dash) || /hasKey/.test(dash)) ok('模型配置只回布尔（configured/hasKey），不回密钥')
  else bad('模型配置没有布尔化 —— 形状不对')
  if (/sk-[A-Za-z0-9]{16,}/.test(index + client)) bad('代码/响应里出现疑似硬编码密钥')
  else ok('前端与路由没有硬编码密钥')
  return fail === failBefore
}

// ---------- 主流程 ----------
function runAll() {
  checkG3(); checkG4(); checkG18(); checkG31(); checkG32(); checkG33(); checkG34(); checkG35(); checkG36(); checkG37(); checkG6(); checkG7(); checkG8(); checkG51(); checkG52(); checkG53(); checkG54(); checkG5()
  checkG19(); checkG44(); checkG45(); checkG46(); checkG47(); checkG48(); checkG49(); checkG50()
  checkG55(); checkG56(); checkG57()
  const implemented = ['G3','G4','G5','G6','G7','G8','G18','G19','G31','G32','G33','G34','G35','G36','G37','G44','G45','G46','G47','G48','G49','G50','G51','G52','G53','G54','G55','G56','G57']
  const missing = Array.from({ length: 57 }, (_, i) => `G${i + 1}`).filter((g) => !implemented.includes(g))
  console.log('\n覆盖说明：已执行 ' + implemented.length + '/57 个检查编号；未实现：' + missing.join('、'))
  console.log('注意：部分编号（如 G5/G32/G48/G49/G50）的实现语义已随迭代调整，不等于旧计划表原义；本门禁通过只代表以上已实现检查通过。')
  console.log('\n' + (fail ? `失败 ${fail} 项` : '全部通过'))
  process.exit(fail ? 1 : 0)
}

// 只有直接跑才执行：test/harness 要 require 这个文件拿 G6~G8 做变异负控，
// 一 require 就跑完整门禁会把自己的输出搅在一起。
if (require.main === module) runAll()

module.exports = { checkG6, checkG7, checkG8, checkG51, checkG52, checkG53, checkG54, checkG19, checkG44, checkG45, checkG46, checkG47, checkG48, checkG49, checkG50, checkG55, checkG56, checkG57, runAll }
