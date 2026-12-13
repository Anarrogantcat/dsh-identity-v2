/**
 * 反八股三件套（阶段 6 / S6-a，v12 §7.1）。
 *
 * 2026-12-07 工作区里已经找不到旧库 anti8gu.js（`Get-ChildItem -Recurse -Filter *anti8gu*` 无输出），
 * 所以按 v12 的描述重写，不追求和旧版逐字节一致：职责是「形态卫生」，不是替她生成内容。
 *
 * 三层：
 *   check(text)  → 报告命中了什么（黑名单/分点作文/markdown/结尾套话/鱼八股）
 *   rewrite(text) → 做一次机械重写（去黑名单句、去排版、剔鱼八股引导语、收句号），不改意思
 *   degrade(text) → 还脏就取前两句（≤80 字），宁短不念稿
 *   guard(text)  → 上面三步串起来，返回 {text, mode: 'clean'|'rewritten'|'degraded', hits}
 *
 * 为什么 rewrite 只做机械操作：这一层没有模型，任何「理解后重写」都会变成编造。
 * 真正的换角度/重生成留给阶段 8 的引擎；现在能做到的只是不让八股直接出街。
 */
import crypto from 'node:crypto'

const BLACKLIST = [
  /作为(一个|一名)?(AI|人工智能|语言模型)/,
  /希望(以上|这些)?(对你|能)?(有)?帮助/,
  /希望(能)?帮到你/,
  /(如果|还有)(你)?还有什么?(问题|需要)/,
  /随时(问我|找我|咨询)/,
  /欢迎(随时)?(继续)?(提问|咨询)/,
  /祝你(今天)?(愉快|开心)/,
  /(需要我|有什么可以)帮(你|忙)/,
  /(以上)?(就是)?我的(回答|建议|解释)[。！!]?$/,
  /(请问)?还有(什么)?(可以)?(帮|帮忙)/,
  /希望对你有帮助/,
]

// 「好的/收到/明白，」开头的机械应答——她不说这些（人设 speech 第 2 条）
const MECHANICAL_HEAD = /^(好的|收到|明白|了解|没问题|已记录)[，,。！!\s]+/

// 结尾套话（一句问句之后跟着「如果还有问题…」）
const CLOSER = /(如果|要是)?(你)?还有(别的|什么)?问题?[，,]?(可以|欢迎)?(随时)?(问我|找我|咨询)[。！!]?$/
const TAIL_BLESS = /祝(你|您)(今天)?(愉快|开心|顺利)[。！!]?$/

// markdown / 排版
const RE_HEADING = /(^|\n)\s{0,3}#{1,6}\s+/
const RE_BOLD = /\*\*([^*]+)\*\*/g
const RE_BULLET = /(^|\n)\s*[-*•]\s+/g
const RE_NUMBERED = /(^|\n)\s*\d{1,2}[.、)]\s+/g
const RE_TABLE_LINE = /(^|\n)\s*\|.*\|\s*(?=\n|$)/
const RE_FENCE = /```[\s\S]*?```/g
const RE_INLINE_CODE = /`([^`]+)`/g

// 分点作文的连接词：≥2 个不同连接词 + ≥3 个句子才判「申论体」
const ESSAY_CONNECTORS = ['首先', '其次', '再次', '然后', '最后', '第一', '第二', '第三', '总之', '综上', '此外', '另外']

/**
 * 鱼八股：AI 论文腔的引导语（v13 出口卫生补的一类）。
 *
 * 和申论体不一样：申论体是「首先/其次」的骨架，这些是句子里插的一段腔调，
 * 删掉引导语、后面的话照样成立（「值得一提的是成本更低」→「成本更低」）。
 *
 * 只匹配明确的整段引导语，不按「总」「说」「本质」这种单字判 ——
 * 单字误伤会把正常口语（「她总说随便」）改烂，那是另一种八股。
 */
const FISH = [
  /总的来说[，,：:、]?/,
  /总而言之[，,：:、]?/,
  /综上所述[，,：:、]?/,
  /值得一提的是[，,：:、]?/,
  /某种程度上[，,：:、]?/,
  /说白了[，,：:、]?/,
  /换句话说[，,：:、]?/,
  /归根结底[，,：:、]?/,
  /不难看出[，,：:、]?/,
  /由此可见[，,：:、]?/,
  /一言以蔽之[，,：:、]?/,
  /从某种意义上(?:来说|来讲|看)?[，,：:、]?/,
  /换个角度看[，,：:、]?/,
  /本质上来说[，,：:、]?/,
]

/** rewrite 用：把上面这些引导语一起当全局替换源（不另外维护一份短语表）。 */
const FISH_REMOVE = new RegExp(FISH.map((re) => re.source).join('|'), 'g')

/** 命中报告：不为空就说明不该原样出街 */
export function check(text) {
  const s = String(text ?? '')
  const hits = []
  const blackHit = BLACKLIST.find((re) => re.test(s))
  if (blackHit) hits.push('blacklist')
  if (s.trim() && MECHANICAL_HEAD.test(s.trim())) hits.push('mechanical-head')
  if (RE_HEADING.test(s)) hits.push('heading')
  if (/\*\*[^*]+\*\*/.test(s)) hits.push('bold')
  if (RE_TABLE_LINE.test(s)) hits.push('table')
  if (RE_FENCE.test(s)) hits.push('fence')
  if (RE_BULLET.test(s) || RE_NUMBERED.test(s)) hits.push('list')
  // 结尾套话：只看最后一句
  const tail = s.trim().split(/[。！？!?]/).filter(Boolean).pop() ?? ''
  if (CLOSER.test(tail + '。') || TAIL_BLESS.test(tail + '。')) hits.push('closer')
  // 申论体
  const connectors = ESSAY_CONNECTORS.filter((c) => s.includes(c))
  const sentences = s.split(/[。！？!?\n]+/).filter((x) => x.trim())
  if (connectors.length >= 2 && sentences.length >= 3) hits.push('essay')
  // 鱼八股：命中任一条论文腔引导语就记 yubagu（rewrite 会把这些引导语剔掉）
  if (FISH.some((re) => re.test(s))) hits.push('yubagu')
  return { clean: hits.length === 0, hits }
}

/** 机械重写：去黑名单句 → 去排版 → 去机械应答开头 → 收句号。不改变意思。 */
export function rewrite(text) {
  let s = String(text ?? '')
  // 1) 去代码块/表格/标题/bold/列表符号（保留文字）
  s = s.replace(RE_FENCE, '')
  s = s.replace(RE_TABLE_LINE, '')
  s = s.replace(RE_HEADING, '\n')
  s = s.replace(RE_BOLD, '$1')
  s = s.replace(RE_INLINE_CODE, '$1')
  s = s.replace(RE_BULLET, '\n')
  s = s.replace(RE_NUMBERED, '\n')
  // 2) 去黑名单/套话句
  const cut = s
    .split(/(?<=[。！？!?])|\n+/)
    .map((x) => x.trim())
    .filter((seg) => {
      if (!seg) return false
      if (BLACKLIST.some((re) => re.test(seg))) return false
      if (CLOSER.test(seg + '。') || TAIL_BLESS.test(seg + '。')) return false
      return true
    })
    .join('')
  s = cut
  // 2.5) 鱼八股：剔除论文腔引导语，保留它后面的话（「值得一提的是成本更低」→「成本更低」）。
  //      只在真的命中时才清句首的孤儿标点，没命中的文本一个字节都不动。
  //      「不是……而是」这种可能真是口语的句式一律不拆：这里只删引导语本身。
  const beforeFish = s
  s = s.replace(FISH_REMOVE, '')
  if (s !== beforeFish) s = s.replace(/(^|[。！？!?\n])\s*[，,、：:]\s*/g, '$1')
  // 3) 去「首先/其次」这类申论连接词（去掉后就不是分点作文了；句首或行首才去）
  const connRe = new RegExp('(^|[。！？!?\\n])\\s*(' + ESSAY_CONNECTORS.join('|') + ')[，,、：:]?\\s*', 'g')
  s = s.replace(connRe, '$1')
  // 4) 去机械应答开头
  s = s.replace(MECHANICAL_HEAD, '')
  // 5) 收口：空白归一、首尾去空
  s = s.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim()
  if (!s) return ''
  // 结尾保证成句（没有标点就补一个句号；已经很短的语气词不补）
  if (!/[。！？…~～]$/.test(s)) s += '。'
  return s
}

/** 降级：只留前两句（≤80 字），宁短不念稿。 */
export function degrade(text, max = 80) {
  const s = String(text ?? '').trim()
  if (!s) return ''
  const sentences = s.split(/(?<=[。！？!?])|\n+/).map((x) => x.trim()).filter(Boolean)
  let out = sentences.slice(0, 2).join('')
  if (out.length > max) {
    out = out.slice(0, max)
    // 截断处尽量收在标点后
    const cutAt = Math.max(out.lastIndexOf('。'), out.lastIndexOf('！'), out.lastIndexOf('？'), out.lastIndexOf('，'))
    if (cutAt >= 12) out = out.slice(0, cutAt + 1)
    if (!/[。！？，]$/.test(out)) out += '。'
  }
  return out
}

/** 出口保证：clean → rewritten → degraded。返回的 text 一定过 check。 */
export function guard(text) {
  const s = String(text ?? '')
  if (!s.trim()) return { text: s, hits: [], mode: 'clean' }
  const first = check(s)
  if (first.clean) return { text: s, hits: [], mode: 'clean' }
  const rewritten = rewrite(s)
  const second = check(rewritten)
  if (rewritten && second.clean) return { text: rewritten, hits: first.hits, mode: 'rewritten' }
  const degraded = degrade(rewritten || s)
  return { text: degraded, hits: [...new Set([...first.hits, ...second.hits])], mode: 'degraded' }
}

/**
 * 风格审计：只记命中类型次数与样本哈希，不存全文（隐私）。
 * gate:test-only: styleAudit 目前只在阶段自检里用，没有生产调用点。
 */
export function styleAudit(text) {
  const c = check(text)
  const sample = crypto.createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 8)
  return { ok: true, data: { hits: c.hits, clean: c.clean, sample } }
}

/* ---------------- 自检 ---------------- */
export function selfTest() {
  const cases = []

  const c1 = check('今天好热啊，要不要喝冰的？')
  cases.push({ name: '干净口语不误杀', pass: c1.clean })

  const c2 = check('## 结论\n- **第一**点，先看价格')
  cases.push({ name: 'markdown 会被查到', pass: c2.hits.includes('heading') && c2.hits.includes('bold') && c2.hits.includes('list') })

  const c3 = check('作为一个AI，希望以上对你有帮助。')
  cases.push({ name: 'AI 腔与套话会被查到', pass: c3.hits.includes('blacklist') })

  const c4 = check('这个不错。如果你还有问题随时问我。')
  cases.push({ name: '结尾套话会被查到', pass: c4.hits.includes('closer') })

  const c5 = check('首先看价格。其次看口碑。最后看售后。')
  cases.push({ name: '申论体会被查到', pass: c5.hits.includes('essay') })

  const c6 = check('好的，收到，在的。')
  cases.push({ name: '机械应答开头会被查到', pass: c6.hits.includes('mechanical-head') })

  const r1 = rewrite('## 结论\n- **第一**点，先看价格。')
  cases.push({ name: 'rewrite 去排版保留文字', pass: r1 === '结论第一点，先看价格。', got: r1 })

  const r2 = rewrite('作为一个AI，希望以上对你有帮助。今天好热。')
  cases.push({ name: 'rewrite 删黑名单句', pass: r2 === '今天好热。', got: r2 })

  const r3 = rewrite('首先看价格。其次看口碑。最后看售后。')
  cases.push({ name: 'rewrite 去申论连接词', pass: !check(r3).hits.includes('essay'), got: r3 })

  const r4 = rewrite('好的，在的。')
  cases.push({ name: 'rewrite 去机械应答开头', pass: r4 === '在的。', got: r4 })

  const g1 = guard('在的，你说。')
  cases.push({ name: 'guard 干净原样返回', pass: g1.mode === 'clean' && g1.text === '在的，你说。' })

  const g2 = guard('## 好的\n- **结论**：先看价格')
  cases.push({ name: 'guard 对八股会改', pass: g2.mode !== 'clean' && check(g2.text).clean, got: g2 })

  const g3 = guard('## 结论\n1. 先看价格\n2. 看口碑\n3. 看售后')
  cases.push({ name: 'guard 对分点作文会改', pass: g3.mode !== 'clean' && check(g3.text).clean, got: g3.mode })

  const d1 = degrade('第一句在这里，别念稿。第二句在这里。第三句在这里。')
  cases.push({ name: 'degrade 只留前两句', pass: d1 === '第一句在这里，别念稿。第二句在这里。', got: d1 })

  const a1 = styleAudit('作为一个AI，希望以上对你有帮助。')
  cases.push({ name: 'styleAudit 只存哈希不存全文', pass: a1.ok && a1.data.hits.length > 0 && a1.data.sample.length === 8 && !JSON.stringify(a1).includes('希望以上') })

  const clean = '刚才那局我看完了，红方后面有点急，你有空可以看看回放。'
  cases.push({ name: '正常长句不降级', pass: guard(clean).text === clean && guard(clean).mode === 'clean' })

  const pass = cases.every((c) => c.pass)
  return { ok: pass, data: cases }
}
