/**
 * 能力清单（G-1 像人 / 她要知道自己会什么）。
 *
 * 以前她能画图却不知道自己会画图：`core/persona.js` 内核明写「不解释自己的能力」，
 * 人设里也没有能力段落；模型侧 tools 白名单也一直是空的。
 * 这份文件是「能力」的唯一来源，同时供三处用：
 *   1. abilitiesText() —— 拼进人设，让她知道自己会什么（不说原理/权限）
 *   2. toolsFor()      —— 给模型的 function 定义（受 cfg.llm.allowedTools 白名单约束）
 *   3. runTool()       —— 把 tool call 转成插件已有的能力（画图走排队与额度，不另起一套）
 */
import * as registry from '../core/registry.js'
import * as memory from '../core/memory.js'

/** 人设里那段「我会什么」。只写会不会，不写实现与权限。 */
export const ABILITY_LINES = Object.freeze([
  '我会画图：说「画个…」就行，要 2K/横图/竖图说清楚；也可以说「画你」「画我」「抽卡」',
  '我会录语音：说「语音说…」或让我念一段',
  '我会看图：群里的图带一句话发我，我能接着描述',
  '我记得住人和事：群友、聊过的话题、答应过的事；重要的跟我说「记住」',
  '我能查自己：画状态、画历史、底模、引擎、定妆、角色',
])

export function abilitiesText() {
  return `我会的事：${ABILITY_LINES.join('；')}。`
}

/**
 * 工具规格：name（给模型的英文名）→ 插件能力 id。
 * 只放「能被一句话调用」的能力；定妆（要图）、引擎（要参数）暂不做成工具。
 */
export const TOOL_SPECS = Object.freeze({
  draw_image: {
    cap: '画',
    description: '画一张图。text 里写画面描述；count 可指定张数（默认 1）',
    parameters: { type: 'object', properties: { text: { type: 'string' }, count: { type: 'integer' } }, required: ['text'] },
    toParams: (args = {}) => ({ text: String(args.text ?? ''), count: Number(args.count ?? 1) || 1 }),
  },
  speak: {
    cap: '语音',
    description: '把一段话录成语音发出去。text 是要念的内容',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    toParams: (args = {}) => ({ text: String(args.text ?? '') }),
  },
  draw_status: {
    cap: '画状态',
    description: '看当前画图状态：ComfyUI 开没开、额度、排队、默认参数',
    parameters: { type: 'object', properties: {} },
    toParams: () => ({}),
  },
  draw_history: {
    cap: '画历史',
    description: '看最近画过的图（可给 index 看第 N 张）',
    parameters: { type: 'object', properties: { index: { type: 'integer' } } },
    toParams: (args = {}) => ({ index: Number(args.index ?? 0) || 0 }),
  },
  cancel_draw: {
    cap: '取消',
    description: '取消还没开始画的那张',
    parameters: { type: 'object', properties: {} },
    toParams: () => ({}),
  },
  remember: {
    cap: null,
    description: '把一件值得记的事记下来（谁说的、什么事），跟聊天里说「记住…」等价',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    toParams: (args = {}) => ({ text: String(args.text ?? '') }),
  },
  recall: {
    cap: null,
    description: '想一下自己记过什么：给一段关键词，返回相关的几条记忆；不给关键词就回想最近的',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    toParams: (args = {}) => ({ query: String(args.query ?? '') }),
  },
})

export const TOOL_NAMES = Object.freeze(Object.keys(TOOL_SPECS))

/** 白名单 → 模型工具定义（空数组 = 不给工具） */
export function toolsFor(allowed = []) {
  const list = Array.isArray(allowed) ? allowed.filter((x) => typeof x === 'string') : []
  return list
    .filter((name) => TOOL_SPECS[name])
    .map((name) => ({ name, description: TOOL_SPECS[name].description, parameters: TOOL_SPECS[name].parameters }))
}

/** 执行一次 tool call：转调插件能力，返回给模型看的一句话 */
export async function runTool(name, args, ctx = {}) {
  const spec = TOOL_SPECS[name]
  if (!spec) return { ok: false, error: `没有这个工具：${name}` }

  // 记忆类工具不走 registry（没有对应的 #命令 能力），直接走同一条写入/查询路径
  if (name === 'remember') {
    const text = String(args?.text ?? '').trim()
    if (!text) return { ok: false, error: '没说要记什么' }
    const ev = { ...(ctx.ev ?? {}), text }
    const r = await memory.add(ev, { cfg: ctx.cfg, now: ctx.now })
    if (!r?.ok) return { ok: false, error: String(r?.error ?? r?.code ?? '写记忆失败') }
    return { ok: true, text: `记住了：${text.slice(0, 40)}` }
  }
  if (name === 'recall') {
    const scope = String(ctx.ev?.scope ?? '')
    if (!scope) return { ok: false, error: '不知道这是哪个场景，取不了记忆' }
    const r = await memory.query({ scope, query: String(args?.query ?? ''), limit: 5, bump: false, now: ctx.now })
    if (!r?.ok) return { ok: false, error: String(r?.error ?? r?.code ?? '取记忆失败') }
    const items = Array.isArray(r.data) ? r.data : (r.data?.items ?? [])
    if (!items.length) return { ok: true, text: '没想起相关的。' }
    return { ok: true, text: items.map((m) => `- ${String(m.text ?? '').slice(0, 120)}`).join('\n') }
  }

  const r = await registry.runCapability(spec.cap, { params: spec.toParams(args) }, ctx)
  if (r?.ok) {
    const say = r.data?.say ?? r.data?.text ?? ''
    return { ok: true, text: String(say || '好了') }
  }
  return { ok: false, error: String(r?.error ?? r?.code ?? '执行失败') }
}

export function selfTest() {
  const cases = []
  cases.push({ name: '能力话术说得出画图/语音/记忆', pass: /画图/.test(abilitiesText()) && /语音/.test(abilitiesText()) && /记得住/.test(abilitiesText()) })
  cases.push({ name: '白名单为空 = 不给工具', pass: toolsFor([]).length === 0 })
  cases.push({ name: '白名单只放行已知工具', pass: toolsFor(['draw_image', 'nope']).map((t) => t.name).join() === 'draw_image' })
  cases.push({ name: '工具定义带 parameters', pass: toolsFor(['draw_image'])[0]?.parameters?.type === 'object' })
  cases.push({ name: '记忆工具默认在白名单里', pass: ['remember', 'recall'].every((n) => TOOL_NAMES.includes(n)) })
  cases.push({ name: '记忆工具定义带 parameters', pass: toolsFor(['remember', 'recall']).length === 2 && toolsFor(['recall'])[0].parameters.type === 'object' })
  cases.push({ name: '记忆类工具不挂 registry cap', pass: TOOL_SPECS.remember.cap === null && TOOL_SPECS.recall.cap === null })
  return { count: cases.length, ok: cases.every((c) => c.pass), cases }
}
