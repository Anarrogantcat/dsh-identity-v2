/**
 * 经验「规则提炼」层（2026-12-11 主人：「收集经验，那会学习吗？」→ 按建议做规则提炼）。
 *
 * 经验库是例句本：会照例句写，还不会总结规律。这一层每隔 N 条成功经验，
 * 让模型读一遍经验（+ 失败反例），提炼成可复用的「经验卡片」：
 *   {name, keywords[], styleWords}
 * 2026-12-11 起和出图经验一起落在独立学习文件（core/learnStore.js，默认 D 盘），
 * 不写 config；命中关键词就像提示词包一样加进提示词。
 *
 * 约束：
 *  - 只从给到的例子里提炼，不许编造；
 *  - 每条 1~4 个关键词（1~8 字），styleWords 30~80 字，必须能直接塞进提示词；
 *  - 模型没通道/超时/JSON 烂 → 返回 {ok:false}，不影响出图；
 *  - 卡片数量上限 8，id 由名字生成，重复名字合并（保最新）。
 */
import { generate } from '../llm/index.js'
import { loadConfig } from './infra/config.js'
import { loadLearn, saveLearn } from './learnStore.js'
import { audit } from './infra/audit.js'

export const MAX_RULES = 8

const SYSTEM = `你是「大肥鱼」的提示词经验提炼器。给你若干条「出图验收通过」的提示词和若干条「验收没过」的反例，请提炼出 2~6 条可复用的写作规则。

输出严格 JSON 数组，不要代码块、不要解释：
[{"name":"晚上霓虹","keywords":["雨夜","霓虹","夜景"],"desc":"夜景人像的光线写法"}]

要求：
- keywords 每个 1~4 个，每个 1~8 个字，必须是用户原话里真的会出现的词；
- styleWords 30~80 字，是能直接拼进中文提示词的具体写法（镜头/光线/材质/构图），不要写「高质量」「写实」这种空泛词；
- 规则必须能从给的例子里看出来，不许编造；例子不够就少给几条；
- 同一条规则不要换个名字重复。`

function normRules(raw, max = MAX_RULES) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  const seen = new Set()
  for (const item of list) {
    const name = String(item?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 20)
    const keywords = (Array.isArray(item?.keywords) ? item.keywords : [])
      .map((k) => String(k ?? '').replace(/\s+/g, '').trim().slice(0, 8))
      .filter((k) => k.length >= 1)
      .slice(0, 4)
    // 本机模型常只给 desc（一句话写法），不给 styleWords —— 这时候用 desc 当风格句，
    // 别因为缺一个字段把整条规则丢掉（2026-12-11 真跑：7 条全被丢 → 「没有可用规则」）。
    const styleWords = String(item?.styleWords ?? item?.style_words ?? item?.desc ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
    if (!name || !keywords.length || styleWords.length < 6) continue
    const key = keywords[0]
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name, keywords, styleWords, desc: String(item?.desc ?? '').slice(0, 80) })
    if (out.length >= max) break
  }
  return out
}

/** 从模型输出里取出 JSON 数组（容忍前后夹字/代码块/整段是个对象） */
export function parseRules(text = '') {
  let s = String(text ?? '').trim()
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim()
  // 本机模型（Ollama）常见：整段先吐一个对象 {rules:[...]} 或单个规则对象 → 先试整段 JSON
  try {
    const whole = JSON.parse(s)
    const arr = Array.isArray(whole)
      ? whole
      : [whole?.rules, whole?.packs, whole?.items, whole?.data].find((x) => Array.isArray(x))
    if (arr) {
      const rules0 = normRules(arr)
      if (rules0.length) return { ok: true, data: { rules: rules0 } }
    }
  } catch { /* 不是整段 JSON，继续按括号切 */ }
  const a = s.indexOf('[')
  const b = s.lastIndexOf(']')
  if (a < 0 || b <= a) {
    // 最后再试一次：整段是单个对象
    try {
      const one = JSON.parse(s)
      if (one && typeof one === 'object') {
        const rules1 = normRules([one])
        if (rules1.length) return { ok: true, data: { rules: rules1 } }
      }
    } catch { /* ignore */ }
    return { ok: false, error: '不是 JSON 数组' }
  }
  let raw
  try {
    raw = JSON.parse(s.slice(a, b + 1))
  } catch (err) {
    return { ok: false, error: 'JSON 解析失败' }
  }
  const rules = normRules(raw)
  if (!rules.length) return { ok: false, error: '没有可用规则' }
  return { ok: true, data: { rules } }
}

export async function authorRules({ experiences = [], negatives = [], gen = generate, timeoutMs = 20000, purpose = 'draw' } = {}) {
  const good = (Array.isArray(experiences) ? experiences : [])
    .map((x) => String(x?.text ?? '').trim())
    .filter(Boolean)
    .slice(0, 10)
  const bad = (Array.isArray(negatives) ? negatives : [])
    .map((x) => `${String(x?.prompt || x?.text || '').trim()}${Array.isArray(x?.issues) && x.issues.length ? `（问题：${x.issues.join('、')}）` : ''}`)
    .filter((x) => x.trim())
    .slice(0, 6)
  if (good.length < 4) return { ok: false, error: '成功样例太少' }
  const user = [
    '【验收通过】',
    ...good.map((x, i) => `${i + 1}. ${x}`),
    bad.length ? '【验收没通过】' : '',
    ...bad.map((x, i) => `${i + 1}. ${x}`),
  ]
    .filter(Boolean)
    .join('\n')
  try {
    const res = await gen({ system: SYSTEM, user, ev: { scene: 'draw' }, purpose, timeoutMs, maxTokens: 2000 })
    if (!res?.ok) return { ok: false, error: String(res?.error ?? res?.code ?? '模型没回') }
    // llm.generate 返回的是信封 {ok, data:{text}}；老写法只读 res.text，
    // 于是「模型明明回了」也报「不是 JSON 数组」——本机兜底接上后这条才暴露。
    const parsed = parseRules(String(res?.text ?? res?.data?.text ?? ''))
    if (!parsed.ok) return { ok: false, error: parsed.error }
    return { ok: true, data: parsed.data }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err).slice(0, 160) }
  }
}

const idOf = (rule) => 'learn-' + String(rule.name).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '').slice(0, 24)

/** 把经验提炼成卡片写进配置（失败不抛） */
export async function distill({ cfg } = {}) {
  try {
    const c = cfg ?? (await loadConfig({ fresh: true }))
    const d = c?.draw ?? {}
    const learn = await loadLearn(c)
    // 蒸馏是后台活：标 learn，让 llm 层在画图跑着的时候跳过它（白天画图时别抢显卡）
    const got = await authorRules({
      experiences: learn.experience,
      negatives: learn.negatives,
      timeoutMs: Math.max(8000, Number(d.distillTimeoutMs) || 20000),
      purpose: 'learn',
    })
    if (!got.ok) return { ok: false, error: got.error }
    const learned = got.data.rules.map((r) => ({ ...r, id: idOf(r), src: 'learned', enabled: true }))
    const seen = new Set(learned.map((x) => x.id))
    const merged = [...learned, ...learn.learned.filter((x) => !seen.has(x.id))].slice(0, MAX_RULES)
    const saved = await saveLearn(c, { learned: merged, lastDistillAt: Date.now() })
    if (!saved.ok) return { ok: false, error: saved.error }
    void audit('draw.distill', { added: learned.length, total: merged.length, eventClass: 'action' })
    return { ok: true, data: { rules: learned, total: merged.length } }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err).slice(0, 160) }
  }
}

/** 纯函数：开关开 + 经验够数 + 距上次超过 6 小时（避免每张图都调一次模型） */
export function shouldDistillFrom({ enabled = true, count = 0, lastAt = 0, every = 12 } = {}) {
  if (enabled === false) return false
  const n = Number(count) || 0
  if (n < Math.max(4, Number(every) || 12)) return false
  return Date.now() - (Number(lastAt) || 0) > 6 * 3600 * 1000
}

/** 兼容旧签名（同步、只吃 cfg.draw 的老字段）；新代码用 shouldDistillLearn */
export function shouldDistill(cfg, learn = null) {
  const d = cfg?.draw ?? {}
  const count = learn ? (Array.isArray(learn.experience) ? learn.experience.length : 0) : (Array.isArray(d.experience) ? d.experience.length : 0)
  const lastAt = learn ? learn.lastDistillAt : d.lastDistillAt
  return shouldDistillFrom({ enabled: d.learnEnabled !== false, count, lastAt, every: d.distillEvery })
}

/** 异步版：从学习文件读条数/上次时间（新数据都在文件里，config 已不再写） */
export async function shouldDistillLearn(cfgOrNull) {
  const cfg = cfgOrNull ?? (await loadConfig({ fresh: true }))
  const learn = await loadLearn(cfg)
  return shouldDistill(cfg, learn)
}

export function selfTest() {
  const cases = []
  const t = (name, fn) => {
    try {
      cases.push({ name, pass: Boolean(fn()) })
    } catch (err) {
      cases.push({ name, pass: false, error: String(err?.message ?? err).slice(0, 80) })
    }
  }
  t('解析正常 JSON 数组', () => {
    const r = parseRules('[{"name":"夜景","keywords":["雨夜","霓虹"],"styleWords":"f/1.4 大光圈浅景深，湿地面反光，霓虹在积水里拉出彩条"}]')
    return r.ok && r.data.rules[0].name === '夜景' && r.data.rules[0].keywords.length === 2
  })
  t('容忍前后夹字', () => {
    const r = parseRules('好的，规则如下：[{"name":"逆光","keywords":["逆光"],"styleWords":"低角度逆光勾出轮廓，镜头光晕轻微，背景过曝一档"}] 以上。')
    return r.ok && r.data.rules.length === 1
  })
  t('坏 JSON 拒绝', () => parseRules('[{"name": 1, ]').ok === false)
  t('缺 keyword 的规则被丢', () => {
    const r = parseRules('[{"name":"空","keywords":[],"styleWords":"一段足够长的写法描述在这里"}]')
    return r.ok === false
  })
  t('短 styleWords 被丢', () => parseRules('[{"name":"短","keywords":["x"],"styleWords":"太短"}]').ok === false)
  t('同关键词去重', () => {
    const r = parseRules('[{"name":"A","keywords":["雨"],"styleWords":"一段足够长的写法描述在这里呀"},{"name":"B","keywords":["雨"],"styleWords":"另一段足够长的写法描述在这里呀"}]')
    return r.ok && r.data.rules.length === 1
  })
  t('shouldDistill 受开关与数量约束', () => {
    const base = { experience: Array.from({ length: 12 }, (_, i) => ({ text: `s${i}` })), lastDistillAt: 0 }
    return shouldDistill({ draw: base }) === true && shouldDistill({ draw: { ...base, learnEnabled: false } }) === false
  })
  t('id 稳定且合法', () => {
    const a = idOf({ name: '夜景 霓虹!' })
    return /^learn-[a-z0-9\u4e00-\u9fa5-]+$/.test(a) && !a.endsWith('-')
  })
  return { ok: cases.every((c) => c.pass), count: cases.length, cases }
}
