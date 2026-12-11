/**
 * 出图自检（2026-12-11 主人：「四层补完整」的第 1 层：画完自己先看一眼）。
 *
 * 为什么要有它：现在「画好了」就发出去，构图跑偏、多出一个人、手画崩了，
 * 也要等主人看完再说。别的同类项目是「生成→检查→重画」，我们缺的就是这一眼。
 *
 * 设计约束：
 *  - 只看**用户原始要求**和**这张图**，不让模型自由发挥（否则变艺术评论，失去判别力）；
 *  - 只输出 JSON：{ok, issues[], fix}，fix 是「下一张怎么改」的一句话；
 *  - 模型/通道不可用时返回 {ok:false}，调用方按「没检查」处理，绝不因为自检失败就不发图；
 *  - 自检失败最多重画一次，仍不合格就如实说，不无限重试烧卡。
 */
import { readFile } from 'node:fs/promises'

export const CHECK_SYSTEM = `你是出图质检员。给你「用户要求」和「已生成的图」，判断这张图能不能交。
只输出 JSON，不要解释、不要代码块：
{"ok":true|false,"issues":["问题1","问题2"],"fix":"下一张怎么改的一句话（不超过 60 字）"}

判 ok=false 的情况（只判显眼错误，不挑风格品味）：
1. 主体不对：要求画单人却出现多个人；要求画 A 却画成 B；要求没有人物却硬塞了人；
2. 构图不对：要求远景/大场景/留白，画面却是近景大脸；要求近景却是全身小图；
3. 人体/结构明显崩坏：手指数量异常、多手多脚、脸歪、牙齿糊、头身比例明显错误；
4. 文字/水印/签名/边框/拼图格子；
5. 与要求明显矛盾（季节、室内外、昼夜、地点）。
判 ok=true 时 issues 必须为空数组。
fix 要给可执行的改法（如「改回极远景、人物放右下角、环境占九成画面」），不要写「提高质量」这种空话。`

/** 拼质检问题的正文（纯函数，单测直接调） */
export function buildCheckPrompt({ text, canvas } = {}) {
  const t = String(text ?? '').trim()
  const size = canvas && Number(canvas.width) > 0 ? `${canvas.width}x${canvas.height}` : '未知'
  return [
    `用户要求：${t || '（没写具体要求，按「能交」的标准看）'}`,
    `画面尺寸：${size}`,
    '请看图并给结论。',
  ].join('\n')
}

const BAD_FIX = /(提高|提升|增强|优化)(画质|质量|效果|细节)/

/** 解析模型的 JSON；失败返回 {ok:false,error}（不是抛异常，让调用方决定降级） */
export function parseCheck(raw = '') {
  let s = String(raw ?? '').trim()
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim()
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return { ok: false, error: '不是 JSON' }
  let obj
  try {
    obj = JSON.parse(s.slice(start, end + 1))
  } catch {
    return { ok: false, error: 'JSON 解析失败' }
  }
  const issues = (Array.isArray(obj?.issues) ? obj.issues : [])
    .map((x) => String(x ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 5)
    .map((x) => x.slice(0, 60))
  const pass = obj?.ok === true
  let fix = String(obj?.fix ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
  if (BAD_FIX.test(fix)) fix = ''
  // 判定冲突：说 ok 却列了问题，或说不行却没问题 —— 以「能不能交」为准，但把矛盾写进 error
  if (pass && issues.length) return { ok: true, data: { ok: true, issues: [], fix: '', warn: '模型判通过又列了问题，按通过处理' } }
  if (!pass && !issues.length) return { ok: true, data: { ok: false, issues: ['说不清哪里不对'], fix } }
  return { ok: true, data: { ok: pass, issues: pass ? [] : issues, fix } }
}

/**
 * 真正调用模型看图。
 * @param {{generate:Function, imagePath:string, text:string, canvas?:object, timeoutMs?:number}} opts
 * @returns {Promise<{ok:boolean, data?:{ok:boolean,issues:string[],fix:string}, error?:string}>}
 */
export async function judgeDraw(opts = {}) {
  const gen = typeof opts.generate === 'function' ? opts.generate : null
  if (!gen) return { ok: false, error: 'no-llm' }
  const path = String(opts.imagePath ?? '')
  if (!path) return { ok: false, error: 'no-image' }
  let bytes
  try {
    bytes = await readFile(path)
  } catch (err) {
    return { ok: false, error: `read-${String(err?.code ?? err)}` }
  }
  if (!bytes?.length || bytes.length > 8 * 1024 * 1024) return { ok: false, error: 'image-too-big-or-empty' }
  const low = path.toLowerCase()
  const mimeType = low.endsWith('.jpg') || low.endsWith('.jpeg') ? 'image/jpeg' : 'image/png'
  const user = buildCheckPrompt({ text: opts.text, canvas: opts.canvas })
  try {
    const res = await gen({
      system: CHECK_SYSTEM,
    purpose: 'draw',
      user,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: user },
            { type: 'image', data: bytes.toString('base64'), mimeType },
          ],
        },
      ],
      timeoutMs: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20000,
      ev: { scene: 'draw-check' },
    })
    if (!res?.ok) return { ok: false, error: String(res?.error ?? res?.code ?? '模型没回') }
    const parsed = parseCheck(res.text ?? '')
    return parsed
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err).slice(0, 120) }
  }
}

export function selfTest() {
  const cases = []
  const t = (name, fn) => {
    try {
      cases.push({ name, pass: Boolean(fn()) })
    } catch (err) {
      cases.push({ name, pass: false, error: String(err?.message ?? err) })
    }
  }
  t('通过：ok=true、issues 空', () => {
    const r = parseCheck('{"ok":true,"issues":[],"fix":""}')
    return r.ok && r.data.ok === true && r.data.issues.length === 0
  })
  t('不合格：保留问题与改法', () => {
    const r = parseCheck('{"ok":false,"issues":["出现两个人","构图变成近景"],"fix":"改回极远景、人物放右下角"}')
    return r.ok && r.data.ok === false && r.data.issues.length === 2 && r.data.fix.includes('极远景')
  })
  t('带代码块也能解析', () => {
    const r = parseCheck('```json\n{"ok":true,"issues":[],"fix":""}\n```')
    return r.ok && !r.data.ok ? false : r.ok && r.data.ok === true
  })
  t('空话 fix 被丢掉', () => {
    const r = parseCheck('{"ok":false,"issues":["脸崩"],"fix":"提高画质"}')
    return r.ok && r.data.fix === ''
  })
  t('说通过却列问题 → 按通过并给 warn', () => {
    const r = parseCheck('{"ok":true,"issues":["构图偏近"],"fix":""}')
    return r.ok && r.data.ok === true && Boolean(r.data.warn)
  })
  t('烂输出返回失败', () => parseCheck('画得挺好').ok === false)
  t('buildCheckPrompt 带要求与尺寸', () => {
    const s = buildCheckPrompt({ text: '远景留白', canvas: { width: 2048, height: 1152 } })
    return s.includes('远景留白') && s.includes('2048x1152')
  })
  return { ok: cases.every((c) => c.pass), count: cases.length, cases }
}
