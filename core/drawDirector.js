/**
 * 「她自己写提示词」的导演层（2026-12-10 主人：「她想不出高质量的自然语言提示词、风格还很固定」）。
 *
 * 以前 pickIdea 是**拼词**：从题材库挑一条模板 + 风格库拼一句。字数是够了，但味道是固定的，
 * 也不会顺着聊天上下文换构图。真人/别的 agent 的做法都是：让模型当导演写一小段自然语言，
 * 再交给画图模型 —— 这里就补这一层。
 *
 * 约束：
 *  - 只输出 JSON：{style, prompts[]}，不夹解说；
 *  - 每条 prompt 是「一段自然语言」，写主体/场景/动作/光线/镜头/季节/材质，
 *    不写「生成一张/2K/分辨率」这类指令词，不写负面词（K2 cfg=1 负向无效）；
 *  - 多条之间场景/时间/角度必须不同，不能换皮同一张；
 *  - 模型写不出来（没通道/超时/JSON 烂）时返回 {ok:false}，调用方回退题材库，绝不阻塞画图。
 */
import { generate } from '../llm/index.js'

export const DIRECTOR_SYSTEM = `你是「大肥鱼」的出图导演。根据用户的一句话，写 1 到 4 条**可以直接交给绘画模型**的中文自然语言提示词。
输出严格 JSON，不要代码块、不要解释：
{"style":"写实摄影|日系胶片|动漫插画|水彩手绘|电影感|国风国潮|赛博朋克","prompts":["…"]}

每条提示词 60~300 字（信息越足越好，不要为凑字数堆空泛标签），必须写清：主体（谁/什么、外貌与穿着）、场景（哪里、季节/天气/时间）、动作神态、光线、镜头与构图（远景/中景/特写、景深、留白）；
人物主体的穿搭是可选细节：用户提了服装就写，没提就按场景给一个不抢戏的默认（日常休闲/街头/古风对应服饰），裸体/NSFW/情趣意图时不写衣服。
可以带一点故事感，但不要写成小说。消息里带参考图时，先把图按七项（主体/动作/场景/光线/镜头/风格/质感）拆一遍再写，不要只复述用户那句要求。不要出现「生成一张」「2K」「分辨率」「壁纸」「提示词」这些指令词；不要写「不要/避免/负面」类词。
多条之间必须换场景、换时间或换镜头，不要只换形容词。用户没给内容时，你自己想一个具体、有画面感的主题。`

const STYLE_NAMES = ['写实摄影', '日系胶片', '动漫插画', '水彩手绘', '电影感', '国风国潮', '赛博朋克']

/** 质量闸门（2026-12-10 23:0x 主人问「怎么保证提示词质量」）：
 *  指令词混进来会污染画面（「生成一张 2K 壁纸」这类词模型会当内容画）；太短信息量不够。 */
const BAD = /(生成一张|分辨率|2K|4K|壁纸|提示词|prompt)/i

/** 行首的「标签：」——模型常常写 `Cinematic: 极远景+低机位，…`。
 *  标签是它自己的分节习惯，进画面词只会变成英文杂词，剥掉。 */
const LABEL = /^(cinematic|style|shot|camera|lens|prompt|image|风格|镜头|构图|画面|提示词|运镜|光线|场景|主体|相机|焦段)\s*[:：]\s*/i

/** 去掉编号/项目符号/引号/代码块围栏，压平空白。 */
function cleanLine(line = '') {
  let t = String(line ?? '')
    .replace(/^\s*```.*$/gm, '')
    .replace(/^\s*[-*•·]\s+/, '')
    .replace(/^\s*\d+\s*[.、)）]\s*/, '')
    .replace(/^["'“”「『]+|["'“”」』]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  // 标签可能叠两层（`Style: Cinematic: …`）
  for (let i = 0; i < 3 && LABEL.test(t); i += 1) t = t.replace(LABEL, '').trim()
  return t
}

function isGoodPrompt(t = '') {
  return t.length >= 20 && t.length <= 240 && !BAD.test(t)
}

/**
 * JSON 烂到不能直接 parse 时的轻修：单引号字符串、尾逗号、中文引号、漏引号。
 * 只做能确定安全的替换，改不好就原样返回（外层还有宽松解析兜底）。
 */
function repairJson(raw = '') {
  let s = String(raw)
  if (!/"\s*:/.test(s) && /'\s*:/.test(s)) s = s.replace(/'/g, '"') // 全是单引号的键
  s = s.replace(/,\s*([}\]])/g, '$1') // 尾逗号
  s = s.replace(/[“”]/g, '"')
  return s
}

/**
 * 宽松解析：模型没按 JSON 写、而是写成「1. … / 2. …」或一行一段时，也把句子捡回来。
 * 交接踩过的坑（2026-12-11 13:2x）：宿主模型回 `Cinematic: 极远景+低机位，…`，
 * 严格 JSON 判死 → 整层回退题材库，风格又变回固定的那几句。
 */
function parseLoose(s = '') {
  const prompts = []
  let style = ''
  for (const rawLine of String(s ?? '').split(/\r?\n/)) {
    // 单独一行写风格：`风格：日系胶片`（要在 cleanLine 之前认，cleanLine 会把标签剥掉）
    const rawStyle = /^\s*["']?(?:style|风格|样式)["']?\s*[:：]\s*(.+?)[,，]?\s*$/i.exec(String(rawLine ?? ''))
    if (rawStyle) {
      const cand = String(rawStyle[1]).replace(/["'“”]/g, '').trim()
      const hit = STYLE_NAMES.find((x) => cand.includes(x))
      if (hit && !style) style = hit
      continue
    }
    const t0 = cleanLine(rawLine)
    if (!t0) continue
    if (isGoodPrompt(t0)) prompts.push(t0)
  }
  // 整段写成一行的（没有换行只有句号/分号）：按句子切
  if (!prompts.length) {
    const whole = cleanLine(s)
    const parts = whole
      .split(/(?<=[。！？；;])\s*/)
      .map((x) => cleanLine(x))
      .filter((x) => isGoodPrompt(x))
    prompts.push(...parts)
  }
  const seen = new Set()
  const uniq = prompts.filter((p) => (seen.has(p) ? false : (seen.add(p), true)))
  if (!uniq.length) return { ok: false, error: '没有可用的 prompt（太短/带指令词/全重复）' }
  return { ok: true, data: { style, prompts: uniq.slice(0, 4) } }
}

export function parseDirector(text = '') {
  let s = String(text ?? '').trim()
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim()
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  // 1) 标准 JSON
  if (start >= 0 && end > start) {
    for (const candidate of [s.slice(start, end + 1), repairJson(s.slice(start, end + 1))]) {
      let obj
      try {
        obj = JSON.parse(candidate)
      } catch {
        continue
      }
      const raw = Array.isArray(obj?.prompts) ? obj.prompts : []
      const prompts = []
      const seen = new Set()
      for (const p of raw) {
        const t = cleanLine(p)
        if (!isGoodPrompt(t)) continue
        if (seen.has(t)) continue
        seen.add(t)
        prompts.push(t)
      }
      if (prompts.length) {
        const style = STYLE_NAMES.includes(String(obj?.style ?? '')) ? String(obj.style) : ''
        return { ok: true, data: { style, prompts }, how: 'json' }
      }
    }
  }
  // 2) 宽松：编号列表 / 一行一段 / 整段
  const loose = parseLoose(s)
  return loose.ok ? { ...loose, how: 'loose' } : { ok: false, error: loose.error }
}

/**
 * 本地「无限制」模型（llama.cpp / Ollama / LM Studio 等 OpenAI 兼容端点）优先：
 * 主人 2026-12-10 问的「能不能用本地无限制模型辅助」。配置在 draw.directorLocal*，
 * 没配/连不上就回退宿主模型，不影响出图。
 */
async function callLocal({ url, model, apiKey, system, user, timeoutMs }) {
  const base = String(url ?? '').replace(/\/+$/, '')
  if (!base || !model) return { ok: false, error: 'local-not-configured' }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, Number(timeoutMs) || 25000))
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: String(model),
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.9,
        max_tokens: 900,
        stream: false,
      }),
      signal: ctrl.signal,
    })
    if (!res.ok) return { ok: false, error: `local-http-${res.status}` }
    const data = await res.json()
    const text = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? ''
    if (!text) return { ok: false, error: 'local-empty' }
    return { ok: true, text: String(text) }
  } catch (err) {
    return { ok: false, error: `local-${String(err?.message ?? err).slice(0, 60)}` }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 让模型写提示词。
 * @returns {Promise<{ok:boolean, data?:{style:string,prompts:string[]}, error?:string}>}
 */
export async function authorPrompts(opts = {}) {
  const text = String(opts.text ?? '').trim()
  const count = Math.max(1, Math.min(4, Number(opts.count) || 1))
  const style = String(opts.style ?? '').trim()
  const gen = typeof opts.generate === 'function' ? opts.generate : generate
  const user = [
    `用户原话：${text || '（没写具体内容，你自己想）'}`,
    `要 ${count} 张，每条 prompt 对应一张。`,
    style ? `风格倾向：${style}（可以微调，但别跑太远）。` : '风格你自己选一个最合适的。',
    '用户没写主体/场景时，你自己想一个具体、有画面感的主题；用户写了主体就沿用，只补场景、光线、镜头。',
  ]
  const examples = (Array.isArray(opts.examples) ? opts.examples : [])
    .map((x) => String(x ?? '').trim())
    .filter(Boolean)
    .slice(0, 3)
  if (examples.length) {
    user.push('下面几句是过去出图后验收通过的写法，只学它的结构和具体度（镜头参数、光线方向、构图），不要照抄内容、不要重复同一个主题：')
    examples.forEach((x, i) => user.push(`${i + 1}. ${x}`))
  }
  const bad = (Array.isArray(opts.negatives) ? opts.negatives : [])
    .map((x) => {
      const p = String(x?.prompt || x?.text || '').trim()
      if (!p) return ''
      const issues = Array.isArray(x?.issues) ? x.issues.filter(Boolean).slice(0, 4) : []
      return `${p}${issues.length ? `（问题：${issues.join('、')}）` : ''}`
    })
    .filter(Boolean)
    .slice(0, 3)
  if (bad.length) {
    user.push('下面几句验收没过，别重复同样的写法：')
    bad.forEach((x, i) => user.push(`${i + 1}. ${x}`))
  }
  user.push('每条 60~300 字，别写「写实摄影」这类空泛标签堆砌。')
  const userText = user.join('\n')
  // 1) 本地端点优先（配置了才走）
  const local = opts.cfg?.draw ?? {}
  const localUrl = String(local.directorLocalUrl ?? '').trim()
  const localModel = String(local.directorLocalModel ?? '').trim()
  if (localUrl && localModel) {
    const out = await callLocal({
      url: localUrl,
      model: localModel,
      apiKey: String(local.directorLocalApiKey ?? ''),
      system: DIRECTOR_SYSTEM,
      user: userText,
      timeoutMs: Number(local.directorLocalTimeoutMs) || 30000,
    })
    if (out.ok) {
      const parsed = parseDirector(out.text)
      if (parsed.ok) {
        return { ok: true, data: { style: parsed.data.style, prompts: parsed.data.prompts.slice(0, count), by: 'local' } }
      }
    }
    // 连不上/输出烂：继续走宿主模型，不让出图卡住
  }
  try {
    const res = await gen({
      system: DIRECTOR_SYSTEM,
      user: userText,
      cfg: opts.cfg ?? undefined,
      ev: { scene: 'draw' },
        purpose: 'draw',
      timeoutMs: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 25000,
      // 本机模型兜底（2026-12-11）：JSON 模式 + 足量输出，
      // 不然 800 token 会被写满一半就 finish=length，整段作废。
      jsonMode: true,
      maxTokens: 2600,
    })
    if (!res?.ok) return { ok: false, error: String(res?.error ?? res?.code ?? '模型没回') }
    const parsed = parseDirector(res.text ?? '')
    if (parsed.ok) {
      return { ok: true, data: { style: parsed.data.style, prompts: parsed.data.prompts.slice(0, count), by: 'host' } }
    }
    // 重试一次：让它把自己刚写的那段改写成 JSON（比重新想一遍便宜，也更接近原意）
    const repair = await gen({
      system: DIRECTOR_SYSTEM,
      user: [
        '把下面这段改写成规定的 JSON（{"style":"…","prompts":["…"]}），提示词原样保留，不要丢细节、不要解释：',
        '---',
        String(res.text ?? '').slice(0, 1200),
        '---',
        `只要 ${count} 条。`,
      ].join('\n'),
      cfg: opts.cfg ?? undefined,
      ev: { scene: 'draw' },
        purpose: 'draw',
      timeoutMs: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 25000,
      jsonMode: true,
      maxTokens: 2600,
    })
    if (repair?.ok) {
      const again = parseDirector(repair.text ?? '')
      if (again.ok) {
        return {
          ok: true,
          data: { style: again.data.style, prompts: again.data.prompts.slice(0, count), by: 'host' },
        }
      }
    }
    return { ok: false, error: parsed.error }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) }
  }
}

export function selfTest() {
  const cases = []
  cases.push({
    name: '解析正常 JSON（去重、过滤太短）',
    pass: (() => {
      const r = parseDirector('{"style":"日系胶片","prompts":["一位少女走在秋天的街道上，路边有行人，午后逆光","一位少女走在秋天的街道上，路边有行人，午后逆光","太短"]}')
      return r.ok && r.data.prompts.length === 1 && r.data.style === '日系胶片'
    })(),
  })
  cases.push({
    name: '带代码块也能解析',
    pass: (() => {
      const r = parseDirector('```json\n{"style":"写实摄影","prompts":["雨夜便利店门口，一位撑伞的女性回头看向镜头，霓虹反光"]}\n```')
      return r.ok && r.data.prompts.length === 1
    })(),
  })
  cases.push({ name: '烂输出返回失败', pass: parseDirector('我不会写').ok === false })

  // 2026-12-11 13:2x 交接：宿主模型回 `Cinematic: 极远景+低机位，…`（非 JSON），
  // 严格解析判死 → 导演层整层作废、回退题材库。宽松解析要能把它捡回来。
  cases.push({
    name: '非 JSON 的「Cinematic: …」一行也收（并剥掉英文标签）',
    pass: (() => {
      const r = parseDirector('Cinematic: 极远景+低机位，一位穿深蓝制服的女性站在巨大的星云前，人物占比不足画面十分之一，冷调逆光')
      return r.ok && r.how === 'loose' && r.data.prompts.length === 1 && !/^\s*cinematic/i.test(r.data.prompts[0])
    })(),
  })
  cases.push({
    name: '编号列表也收，且按行分开',
    pass: (() => {
      const r = parseDirector(
        [
          '好的，我来写：',
          '1. 雨夜便利店门口，一位撑伞的女性回头看向镜头，霓虹在湿地面反光',
          '2. 午后图书馆，一位少女趴在桌上睡着了，窗外梧桐影子落在书页上',
        ].join('\n'),
      )
      return r.ok && r.data.prompts.length === 2 && /便利店/.test(r.data.prompts[0])
    })(),
  })
  cases.push({
    name: '单独一行「风格：」能当 style',
    pass: (() => {
      const r = parseDirector('风格：日系胶片\n一位少女站在海边礁石上，海风吹起裙摆，黄昏逆光，远处有灯塔')
      return r.ok && r.data.style === '日系胶片' && r.data.prompts.length === 1
    })(),
  })
  cases.push({
    name: '单引号 JSON 能修（模型常见手滑）',
    pass: (() => {
      const r = parseDirector("{'style':'电影感','prompts':['雨夜街头的黑伞与霓虹倒影，低机位仰拍，湿地面反光拉长影调'],}")
      return r.ok && r.how === 'json' && r.data.style === '电影感'
    })(),
  })
  cases.push({
    name: '带指令词的句子仍然丢掉（闸门没放松）',
    pass: (() => {
      const r = parseDirector('1. 生成一张 2K 分辨率壁纸，宇宙星云\n2. 一位少女坐在窗边翻书，午后斜射的阳光，胶片质感')
      return r.ok && r.data.prompts.length === 1 && /窗边/.test(r.data.prompts[0])
    })(),
  })
  return { ok: cases.every((c) => c.pass), count: cases.length, cases }
}

