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
import * as video from './video.js'
import { audit } from '../core/infra/audit.js'
import { drawModeOf } from '../core/drawMode.js'

/** 内网/本机地址判定（read_url 的兜底 fetch 不能变成 SSRF）。 */
function isPrivateHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1') return true
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true
  if (/^(fc|fd|fe80:)/.test(host)) return true
  return false
}

/** 人设里那段「我会什么」的公共部分。只写会不会，不写实现与权限。 */
export const ABILITY_LINES = Object.freeze([
  '我会录语音：说「语音说…」或让我念一段',
  '我会看图：群里的图带一句话发我，我能接着描述',
  '我会上网：能搜东西、能打开网页看；查不到就说查不到，不编',
  '我记得住人和事：群友、聊过的话题、答应过的事；重要的跟我说「记住」',
  '我能查自己：画状态、画历史、底模、引擎、定妆、角色',
])

const DRAW_ABILITY_COMMAND = '我会画图、改图：发 # 指令（#画、#换装；线稿/群像/壁纸/超分/材质/批量也行）。带图说「编辑换成ol套装」自动转；普通聊天「画个猫」不开画。全表见 #画帮助/#场景帮助。'
const DRAW_ABILITY_AUTO = '我会画图、改图和批量出图：普通聊天说「画个…」或发 # 指令都行；带图可以说换装、换背景、去掉某物、修手/脸等。还能做壁纸/封面/卡牌/九宫格/超分/材质、参数矩阵/批量任务、多图参考/风格混合、白模渲染和室内/产品/建筑概念图；完整说明发 #画帮助 / #场景帮助。'

export function abilitiesText(cfg = {}) {
  const drawLine = drawModeOf(cfg) === 'command' ? DRAW_ABILITY_COMMAND : DRAW_ABILITY_AUTO
  return `我会的事：${drawLine}；${ABILITY_LINES.join('；')}。`
}

/**
 * command 模式的能力补充：只在人设预算有富余时追加（不挤掉三观/情绪/立场/主人段）。
 * 预算紧时由 persona 丢掉整段，不截断成半句；完整图卡始终是 #画帮助 / #场景帮助。
 */
export function abilitiesDetail(cfg = {}) {
  if (drawModeOf(cfg) !== 'command') return ''
  return '还能：线稿/边缘锁/区域/细节增强，三视图/群像/街景群像/主次景深/差分，电脑/手机壁纸/宽银幕/卡牌立绘/轻小说封面/卡牌排版/九宫格/超分/无字净图/材质，参数矩阵/批量任务/任务表/续跑，多图参考/风格迁移/风格混合/白模渲染/室内/产品/建筑概念图。'
}

/**
 * 工具规格：name（给模型的英文名）→ 插件能力 id。
 * 只放「能被一句话调用」的能力；定妆（要图）、引擎（要参数）暂不做成工具。
 */
export const TOOL_SPECS = Object.freeze({
  draw_image: {
    cap: '画',
    description: '画一张图。text 里写画面描述（主体/动作/场景/光线/镜头/风格/质感七项，各一句，别堆形容词）；用户发了参考图并说照着/仿/同款时，先按这七项把参考图拆出来再写 text。count 可指定张数（默认 1）。text 原样传用户原话：别删减、别概括、别截断（多长都整段传，细节就是画质）',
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
  // 联网两条：执行端走宿主的 web 服务（插件自己不发 http 请求）。
  // 不挂 registry cap —— 它们不是 #命令，是模型循环里的工具。
  web_search: {
    cap: null,
    description: '上网搜东西：给一句查询词，返回几条结果的标题、链接和摘要',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' }, max: { type: 'integer' } },
      required: ['query'],
    },
    toParams: (args = {}) => ({ query: String(args.query ?? ''), max: Number(args.max ?? 5) || 5 }),
  },
  read_url: {
    cap: null,
    description: '打开一个网页看内容：给 http(s) 链接，返回正文文本（太长会截断）',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    toParams: (args = {}) => ({ url: String(args.url ?? '') }),
  },
  // 视频：同样不挂 registry cap，走 capability/video.js 的 makeVideo。
  // 给 image = 图生（拿一张图当首帧），不给 = 文生。描述里写清「5 秒、480p、要几分钟」，
  // 否则模型会拿它当秒出的图来用。
  make_video: {
    cap: null,
    description: '生成一段短视频（默认 5 秒、832×480、自动带配音音效；seconds 可到 10 秒，10 秒更慢）。prompt 原样传用户原话，别删减/概括/截断。给 image（本地图片路径）就是图生视频：拿它当首帧；不给就是文生视频。prompt 写画面动作与运镜；要几分钟，别连环调用。尺寸时长可改：seconds/width/height',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        negative: { type: 'string' },
        image: { type: 'string', description: '首帧图片的本地路径（可选）' },
        seconds: { type: 'number' },
        width: { type: 'integer' },
        height: { type: 'integer' },
        seed: { type: 'integer' },
      },
      required: ['prompt'],
    },
    toParams: (args = {}) => ({
      prompt: String(args.prompt ?? ''),
      negative: String(args.negative ?? ''),
      image: String(args.image ?? ''),
      seconds: Number(args.seconds) || undefined,
      width: Number(args.width) || undefined,
      height: Number(args.height) || undefined,
      seed: Number.isFinite(Number(args.seed)) && args.seed !== undefined && args.seed !== null ? Number(args.seed) : undefined,
    }),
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

/**
 * 取宿主 web 服务。
 *
 * 接线在 index.js/mind.js：impl.web 是个惰性函数（web 服务可能晚一拍才 attach），
 * 所以这里两种形状都认。没有就返回 null —— 工具那边明确说「这次没法上网」，
 * 不许假装搜过了（她跟主人说过「我这边没有联网能力」，那是没接服务时的实话）。
 */
function webOf(ctx) {
  const w = typeof ctx?.web === 'function' ? ctx.web() : ctx?.web
  return w && typeof w.search === 'function' && typeof w.fetch === 'function' ? w : null
}

/**
 * 取「官方服务端联网」实例（core/websearch-native.js）。
 * 宿主 llm 的 web 服务可能没配 search provider，这条线直接用 DeepSeek 账号打官方
 * Messages 接口，声明 deepseek_web_search / deepseek_read_url（服务端执行）。
 */
function nativeOf(ctx) {
  try {
    const n = typeof ctx?.webNative === 'function' ? ctx.webNative() : ctx?.webNative
    return n && typeof n.search === 'function' && typeof n.readUrl === 'function' ? n : null
  } catch {
    return null
  }
}

function stripHtml(html = '') {
  return String(html)
    .replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&ensp;/g, ' ')
    .replace(/&#\d+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 解 HTML 实体（搜索结果页的链接里常有 &amp; 和数字实体） */
function decodeEntities(s = '') {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

/** 搜索引擎结果页兜底（宿主 fetch → Bing HTML → 解析 b_algo 块） */
async function searchViaPage(web, query, maxResults = 5) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=10&setlang=zh-Hans`
  const r = await web.fetch({ url })
  const status = Number(r?.statusCode ?? 0)
  if (status && (status < 200 || status >= 300)) return { ok: false, error: `搜索页打不开（HTTP ${status}）` }
  const html = String(r?.body?.content ?? '')
  if (!html) return { ok: false, error: '搜索页没返回内容' }
  const items = []
  for (const block of html.match(/<li class="b_algo"[\s\S]*?<\/li>/gi) || []) {
    if (items.length >= maxResults) break
    const a = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
    if (!a) continue
    const title = stripHtml(a[2])
    if (!title) continue
    const link = decodeEntities(a[1])
    const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i)
    const snippet = p ? stripHtml(p[1]).slice(0, 120) : ''
    items.push(`${title}${link ? ` — ${link}` : ''}${snippet ? `｜${snippet}` : ''}`)
  }
  if (!items.length) return { ok: false, error: '搜索页里没解析出结果' }
  return { ok: true, text: items.join('\n').slice(0, 2400) }
}

/**
 * 执行一次 tool call：转调插件能力，返回给模型看的一句话。
 *
 * 外面这层只管记账：每次工具执行都写一条 audit('tool.call')。
 * 以前**一条工具审计都没有**——联网失败只在她的话里，开发侧拿不到
 * 是「没配 key」还是「宿主没服务」还是「超时」，22:59 那次就是这么瞎的。
 */
export async function runTool(name, args, ctx = {}) {
  const started = Date.now()
  let out
  try {
    out = await runToolInner(name, args, ctx)
  } catch (err) {
    out = { ok: false, error: String(err?.message ?? err) }
  }
  const ms = Date.now() - started
  let brief = ''
  try {
    const argObj = args && typeof args === 'object' ? args : {}
    // 审计只记参数形状，不落原始参数（私聊里的 remember 文本、画图提示词
    // 都可能含隐私原话；以前 args 字符串会绕过私聊摘要化）。
    brief = `keys=${Object.keys(argObj).slice(0, 12).join(',')} bytes=${JSON.stringify(args ?? {}).length}`
  } catch {
    brief = 'keys=?'
  }
  void audit(
    'tool.call',
    {
      name,
      scope: String(ctx?.ev?.scope ?? ''),
      ok: out?.ok === true,
      ms,
      args: brief,
      ...(out?.ok === true ? {} : { error: String(out?.error ?? out?.code ?? '失败').slice(0, 160) }),
    },
    { eventClass: 'decision' },
  )
  // 视频成功单独记一条（2026-12-11）：面板要看「今日出了几段、总共多长」。
  // tool.call 只留了 ok，没有秒数；失败继续在 tool.call 的 error 里查。
  if (out?.ok === true && (name === 'make_video' || name === '视频')) {
    void audit(
      'video.ok',
      {
        scope: String(ctx?.ev?.scope ?? ''),
        seconds: Number(out?.data?.seconds) || Number(args?.seconds) || 0,
        ms,
        image: Boolean(args?.image),
        eventClass: 'state-change',
      },
      { eventClass: 'state-change' },
    )
  }
  return out
}

/** runTool 的真实实现（审计只在外层，避免每处 return 都要记一遍） */
async function runToolInner(name, args, ctx = {}) {
  const spec = TOOL_SPECS[name]
  if (!spec) return { ok: false, error: `没有这个工具：${name}` }

  // 联网：结果拼成一段话回给模型；失败给一句可读的原因（模型会照着说，不编结果）
  // 顺序：官方服务端搜索（账号可用时）→ 宿主 web 服务（search provider 配好时）。
  // 两条都可能没有：官方没登录账号、宿主没配 key，这时把两边的原因都告诉她。
  if (name === 'web_search') {
    const query = String(args?.query ?? '').trim()
    if (!query) return { ok: false, error: '没给要搜什么' }
    const maxResults = Math.max(1, Math.min(8, Number(args?.max) || 5))
    const tries = []
    const native = nativeOf(ctx)
    if (native) {
      try {
        const r = await native.search(query, { max: maxResults })
        if (r?.ok) return { ok: true, text: String(r.text).slice(0, 2400) }
        tries.push(`官方：${String(r?.error ?? r?.code ?? '失败').slice(0, 100)}`)
      } catch (err) {
        tries.push(`官方：${String(err?.message ?? err).slice(0, 100)}`)
      }
    }
    const web = webOf(ctx)
    if (web) {
      let r
      try {
        r = await web.search({ query, maxResults, llmProvider: ctx?.cfg?.llm?.provider })
      } catch (err) {
        tries.push(`宿主：${String(err?.message ?? err).slice(0, 100)}`)
      }
      if (r) {
        const sources = Array.isArray(r?.sources) ? r.sources : []
        const lines = []
        if (r?.content) lines.push(String(r.content).slice(0, 800))
        for (const s of sources.slice(0, 5)) {
          const head = String(s?.title || s?.url || '').trim()
          const link = String(s?.url ?? '').trim()
          const snip = String(s?.snippet ?? '').slice(0, 120)
          lines.push(`${head}${link ? ` — ${link}` : ''}${snip ? `｜${snip}` : ''}`)
        }
        if (lines.length) return { ok: true, text: lines.join('\n').slice(0, 2400) }
        tries.push('宿主：没返回结果')
      }
      // 宿主的 search provider 要 key（没配时整条挂）；退而求其次抓一次搜索引擎结果页。
      // 这条只借宿主的 fetch（能连外网），不声明成「官方搜索」，也不会编结果。
      try {
        const page = await searchViaPage(web, query, maxResults)
        if (page?.ok) return page
        tries.push(`页面：${String(page?.error ?? '没解析出结果').slice(0, 80)}`)
      } catch (err) {
        tries.push(`页面：${String(err?.message ?? err).slice(0, 80)}`)
      }
    }
    if (tries.length) return { ok: false, error: `没搜成：${tries.join('；')}` }
    return { ok: false, error: '这次没法上网（宿主没有联网服务）' }
  }
  if (name === 'read_url') {
    const url = String(args?.url ?? '').trim()
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: '要 http(s) 开头的链接' }
    try {
      if (isPrivateHostname(new URL(url).hostname)) {
        return { ok: false, error: '不能读取本机或内网地址（只读公网页面）' }
      }
    } catch {
      return { ok: false, error: '链接格式不对' }
    }
    const tries = []
    const native = nativeOf(ctx)
    if (native) {
      try {
        const r = await native.readUrl(url)
        if (r?.ok) return { ok: true, text: String(r.text).slice(0, 4000) }
        tries.push(`官方：${String(r?.error ?? r?.code ?? '失败').slice(0, 100)}`)
      } catch (err) {
        tries.push(`官方：${String(err?.message ?? err).slice(0, 100)}`)
      }
    }
    const web = webOf(ctx)
    if (web) {
      let r
      try {
        r = await web.fetch({ url })
      } catch (err) {
        tries.push(`宿主：${String(err?.message ?? err).slice(0, 100)}`)
        return { ok: false, error: `没打开：${tries.join('；')}` }
      }
      const status = Number(r?.statusCode ?? 0)
      if (status && (status < 200 || status >= 300)) return { ok: false, error: `打不开（HTTP ${status}）` }
      const kind = String(r?.body?.kind ?? '')
      const raw = String(r?.body?.content ?? '')
      const text = kind === 'html' ? stripHtml(raw) : raw.replace(/\s+/g, ' ').trim()
      if (!text) return { ok: true, text: '（页面没有可读的正文）' }
      return { ok: true, text: text.slice(0, 4000) }
    }
    if (tries.length) return { ok: false, error: `没打开：${tries.join('；')}` }
    return { ok: false, error: '这次没法上网（宿主没有联网服务）' }
  }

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

  // 视频：跑完把落盘路径给模型（发不发得出去由宿主决定，插件只保证文件在）
  if (name === 'make_video') {
    const r = await video.makeVideo(
      {
        prompt: String(args?.prompt ?? ''),
        negative: String(args?.negative ?? ''),
        image: String(args?.image ?? ''),
        seconds: Number(args?.seconds) || undefined,
        width: Number(args?.width) || undefined,
        height: Number(args?.height) || undefined,
        seed: args?.seed !== undefined && args?.seed !== null && Number.isFinite(Number(args.seed)) ? Number(args.seed) : undefined,
      },
      ctx,
    )
    if (!r?.ok) return { ok: false, error: String(r?.error ?? r?.code ?? '生成视频失败') }
    const d = r.data ?? {}
    const mb = (Number(d.bytes || 0) / 1048576).toFixed(1)
    const cost = Math.round(Number(d.ms || 0) / 1000)
    const kind = d.mode === 'i2v' ? '图生视频' : '文生视频'
    const path = String(d.path ?? '').trim()
    return {
      ok: true,
      text: `${kind}好了：${path}（${d.seconds ?? '?'} 秒 / ${d.width ?? '?'}×${d.height ?? '?'} / ${mb} MB / 用时 ${cost} 秒）`,
      ...(path ? { media: [{ kind: 'video', path }] } : {}),
    }
  }

  const ev = ctx?.ev
  const scene = ev?.scene
  const r = await registry.runCapability(spec.cap, {
    params: {
      ...spec.toParams(args),
      ...(ev ? {
        ev,
        scene,
        scope: ev.scope,
        userKey: ev.who,
        groupKey: scene === 'group' ? String(ev.scope ?? '').replace(/^group:/, '') : '',
      } : {}),
      // 工具出图也走同一条历史/重画链路；source 只用于审计里区分来自指令还是模型工具。
      source: 'tool',
    },
  }, ctx)
  if (r?.ok) {
    const d = r.data ?? {}
    const say = d.say ?? d.text ?? ''
    // 工具结果不只回模型一句文字：能力层产出的媒体要原样带出，
    // 由 reply.js 的工具循环累计到最终 Reply.media，再交给 sendOut。
    // 图片/视频只带落盘路径，不带 Buffer/base64（避免被 JSON.stringify 塞回模型上下文）。
    if (spec.cap === '画') {
      const saved = String(d.saved?.path ?? '').trim()
      return {
        ok: true,
        text: String(say || '画好了'),
        ...(saved ? { media: [{ kind: 'image', path: saved }] } : {}),
      }
    }
    if (spec.cap === '语音' && d.voice) {
      return { ok: true, text: String(say || '语音准备好了'), voice: String(d.voice) }
    }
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
  cases.push({ name: '上网工具在清单里且不挂 cap', pass: ['web_search', 'read_url'].every((n) => TOOL_NAMES.includes(n) && TOOL_SPECS[n].cap === null) })
  cases.push({ name: '上网工具能进白名单', pass: toolsFor(['web_search', 'read_url']).map((t) => t.name).join() === 'web_search,read_url' })
  cases.push({ name: '能力话术里有「上网」', pass: /上网/.test(abilitiesText()) })
  cases.push({ name: '视频工具在清单里且不挂 cap', pass: TOOL_NAMES.includes('make_video') && TOOL_SPECS.make_video.cap === null })
  cases.push({ name: '视频工具能进白名单且带参数', pass: toolsFor(['make_video']).length === 1 && toolsFor(['make_video'])[0].parameters.required[0] === 'prompt' })
  cases.push({ name: '视频工具带 image（图生视频）', pass: !!TOOL_SPECS.make_video.parameters.properties.image })
  return { count: cases.length, ok: cases.every((c) => c.pass), cases }
}
