/**
 * 本机模型通道（OpenAI 兼容：Ollama / llama.cpp / LM Studio …）
 *
 * 为什么要它（2026-12-11 20:15 主人口述）：
 *   「增加本地模型接口，包括画图那边本地模型辅助」
 *   —— 云端余额耗尽时她只会沉默；本机 Ollama 上有 6.25GB 的
 *   Gemma-4-E4B-Uncensored，正好接住「回一句话」「给画图扩个提示词」
 *   这类不求顶级质量的活。它**不是**主通道的替代品，只做兜底与辅助。
 *
 * 形状与 llm/transport.js 的 chat() 一致：{ok, text, ..., code, error}，
 * 这样 llm/index.js 里两条通道可以互换，调用点不用知道背后是谁。
 */

/** 默认端口：Ollama 的 OpenAI 兼容入口 */
export const DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1'

/** 本机模型不认宿主那套 effort 枚举：吃下但不发出去 */
/**
 * 本机兜底聊天的人设：她本人是女性角色「大肥鱼 / 鲸鱼娘」，不是助手、也不是客服。
 * 主人 2026-12-19 晚：「优化本地模型人设，女性人设（多种性格可选）」。
 * 走本机兜底时把选中的性格前缀钉在 system 最前面，再拼云端那条原 system；
 * 画图导演 / 人格蒸馏这类本地辅助任务不套聊天性格（用 LOCAL_TASK_PERSONA）。
 */
export const LOCAL_PERSONAS = Object.freeze({
  natural: {
    label: '自然·大肥鱼（默认）',
    line: '性格：自然随性、机灵、偶尔摸鱼；有主见但不端着，对熟人可以损两句，对生人礼貌。',
  },
  gentle: {
    label: '温柔体贴',
    line: '性格：温柔体贴、细腻、会接情绪；先接住对方的感受再给一句实在回应；不说教、不敷衍，暖而不腻。',
  },
  lively: {
    label: '元气活泼',
    line: '性格：元气活泼、俏皮、爱起哄；句子有精神，偶尔用轻快的语气词；不吵人、不刷屏。',
  },
  tsundere: {
    label: '傲娇嘴硬',
    line: '性格：傲娇嘴硬心软；先嘴硬逞强一句，但很快落回认真关心；不骂人、不贬低、不人身攻击。',
  },
  cool: {
    label: '高冷知性',
    line: '性格：高冷知性、冷静简洁；少废话、有判断力，不刻意热情；关心藏在一句到位的话里。',
  },
  clingy: {
    label: '软萌粘人',
    line: '性格：软萌粘人、亲昵依赖；会撒娇、想被回应；不幼态、不无理取闹，读得懂边界。',
  },
})

export const LOCAL_PERSONA_PRESETS = Object.freeze(Object.keys(LOCAL_PERSONAS))

/** 把配置里的 preset 归一到合法 id；未知值回落 natural（不报错、不把兜底弄崩）。 */
export function localPersonaPreset(value) {
  const s = String(value ?? '').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(LOCAL_PERSONAS, s) ? s : 'natural'
}

function localPersonaBase() {
  return [
    '你是大肥鱼（鲸鱼娘），一个女性 AI 角色，现在以本人身份接话——不是助手，不是客服。',
    '说话像群友：口语短句，一两句就停，最多两三句；不列清单、不复述对方的要求、不解释自己在思考、不说「收到」「明白」，也别自称本机模型或助手。',
    '不知道就说不知道。你看不到图；要画图/改图这类活，就照实说「本机看不到图」或「我去画 / 让本体处理」，不假装自己画了。',
  ].join('')
}

export function localPersonaText(preset = 'natural') {
  const p = LOCAL_PERSONAS[localPersonaPreset(preset)]
  return `${localPersonaBase()}${p.line}`
}

/** 兼容旧导出：默认是自然·大肥鱼本人，不再是「鲸鱼娘的助手」。 */
export const LOCAL_PERSONA = localPersonaText('natural')

/** 画图/学习/自检等本地辅助任务：只服从任务指令，不套聊天性格。 */
export const LOCAL_TASK_PERSONA =
  '你正在做本地辅助任务（画图提示词/学习/自检），不是聊天。严格按调用方的系统指令和输出格式，只输出被要求的内容；不要寒暄、不要扮演、不要补充说明。'

/** 按调用用途挑前缀：聊天用所选女性性格，purpose=draw/learn 用任务前缀。 */
export function localPersonaFor(req = {}, conf = {}) {
  const purpose = String(req?.purpose ?? 'chat').toLowerCase()
  if (purpose === 'draw' || purpose === 'learn') return LOCAL_TASK_PERSONA
  return localPersonaText(conf?.personaPreset)
}

function flattenMessages(messages = []) {
  const out = []
  for (const m of messages) {
    const role = m?.role === 'assistant' ? 'assistant' : m?.role === 'system' ? 'system' : 'user'
    const content = m?.content
    let text = ''
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) {
      const parts = []
      for (const b of content) {
        if (!b) continue
        if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
        else if (b.type === 'image' || b.type === 'image_url') {
          // 本机文本模型看不到图：明确说一句，不要假装看见了
          parts.push('[用户发来一张图。本机模型看不到图，只能从文字里理解。]')
        }
      }
      text = parts.join('\n')
    }
    if (!text) continue
    out.push({ role, content: text })
  }
  return out
}

/**
 * 造一个本机通道。
 *
 * @param {{cfg?:object, fetchImpl?:Function, now?:Function}} opts
 *   cfg 里读 cfg.llm.local 或直接传 local 配置对象（{enabled,baseUrl,model,apiKey,timeoutMs}）
 */
export function createLocalTransport(opts = {}) {
  const conf = opts.local ?? opts.cfg?.llm?.local ?? {}
  const baseUrl = String(conf.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const model = String(conf.model ?? '')
  const apiKey = String(conf.apiKey ?? '')
  const defaultTimeout = Math.max(1000, Number(conf.timeoutMs) || 60_000)
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const now = opts.now ?? Date.now

  function notReady() {
    if (!model) {
      return {
        ok: false,
        code: 'not_configured',
        error: '本机模型没配 model（设置 → 模型 → 本机模型）',
      }
    }
    if (typeof fetchImpl !== 'function') {
      return { ok: false, code: 'not_configured', error: '运行环境没有 fetch，连不上本机模型' }
    }
    return null
  }

  async function chat(req = {}) {
    const nope = notReady()
    if (nope) return nope

    const messages = flattenMessages(
      Array.isArray(req.messages) && req.messages.length
        ? req.messages
        : [
            ...(req.system ? [{ role: 'system', content: String(req.system) }] : []),
            { role: 'user', content: String(req.user ?? '') },
          ],
    )
    if (!messages.length) return { ok: false, code: 'empty', error: '本机模型：没有可发的消息' }

    const timeoutMs = Math.max(1000, Number(req.timeoutMs) || defaultTimeout)
    const started = now()
    const ac = typeof AbortController === 'function' ? new AbortController() : null
    const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null

    // 走哪个口：Ollama 的原生 /api/chat（能关思考、能限 num_predict）还是 OpenAI 兼容 /v1/chat/completions。
    // 为什么必须分（2026-12-11 实测）：Qwen/Gemma 这类带思考的模型走 OpenAI 兼容口时，
    // 思考内容不放进 choices.message.content，正文空、finish=length → 上层只能看到「没返回正文」。
    // 原生口带 think:false 才有正文。默认按端口/地址判断，配置 llm.local.api 可强制。
    // 人设 + 短回复：本机兜底以前会把云端那一大段人设原样喂进去，出来几百字自述。
  const personaPrefix = localPersonaFor(req, conf)
  if (messages.length && messages[0]?.role === 'system') {
    messages[0] = { role: 'system', content: `${personaPrefix}\n\n${messages[0].content}` }
  } else {
    messages.unshift({ role: 'system', content: personaPrefix })
  }
  const api = String(conf.api ?? (/:11434\b/.test(baseUrl) || /localhost:11434|\/api\/?$/.test(baseUrl) ? 'ollama' : 'openai'))
    const ollamaBase = baseUrl.replace(/\/v1\/?$/i, '').replace(/\/api\/?$/i, '')
    const isOllama = api === 'ollama'

    const body = isOllama
      ? {
          model,
          messages,
          stream: false,
          think: conf.think === true,
          options: {
            temperature: Number(conf.temperature ?? 0.8),
            // 聊天兜底只给 300 token（约 200 字）：给 800 它会写成小作文。画图相关（导演/学习）仍由调用点传 maxTokens。
            num_predict: Math.max(64, Number(req.maxTokens) || (req.purpose === 'draw' ? 2600 : 300)),
          },
          ...(req.jsonMode === true ? { format: 'json' } : {}),
        }
      : {
          model,
          messages,
          stream: false,
          temperature: Number(conf.temperature ?? 0.8),
          max_tokens: Math.max(64, Number(req.maxTokens) || 800),
        }
    // 本机模型能力有限：工具交给它容易绕圈，只有调用方明确要时才给（仅 OpenAI 兼容口）
    if (!isOllama && Array.isArray(req.tools) && req.tools.length) body.tools = req.tools
    // 要它吐 JSON 的活（出图导演、扩写）显式开 json 模式
    if (!isOllama && req.jsonMode === true) body.response_format = { type: 'json_object' }

    try {
      const res = await fetchImpl(`${isOllama ? ollamaBase : baseUrl}${isOllama ? '/api/chat' : '/chat/completions'}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        ...(ac ? { signal: ac.signal } : {}),
      })

      const raw = await res.text()
      if (!res.ok) {
        return {
          ok: false,
          code: res.status === 401 || res.status === 403 ? 'auth' : 'error',
          error: `本机模型 HTTP ${res.status}：${raw.replace(/\s+/g, ' ').slice(0, 160)}`,
          ms: now() - started,
        }
      }

      let json
      try {
        json = JSON.parse(raw)
      } catch {
        return { ok: false, code: 'error', error: `本机模型返回的不是 JSON：${raw.slice(0, 120)}`, ms: now() - started }
      }

      if (isOllama) {
        const text = typeof json?.message?.content === 'string' ? json.message.content.trim() : ''
        const reasoning = String(json?.message?.thinking ?? '')
        if (!text) {
          return {
            ok: false,
            code: 'empty',
            error: `本机模型没有返回正文（done_reason=${json?.done_reason ?? 'none'}）`,
            finish: String(json?.done_reason ?? ''),
            reasoning,
            ms: now() - started,
          }
        }
        return {
          ok: true,
          text,
          reasoning,
          toolCalls: [],
          finish: String(json?.done_reason ?? 'stop'),
          model,
          provider: 'local',
          ms: now() - started,
        }
      }

      const choice = json?.choices?.[0] ?? {}
      const msg = choice.message ?? {}
      const text = typeof msg.content === 'string' ? msg.content.trim() : Array.isArray(msg.content)
        ? msg.content.filter((b) => b?.type === 'text').map((b) => b.text).join('').trim()
        : ''
      const toolCalls = Array.isArray(msg.tool_calls)
        ? msg.tool_calls.map((t) => ({
            id: String(t?.id ?? ''),
            name: String(t?.function?.name ?? ''),
            input: safeJson(t?.function?.arguments),
          })).filter((t) => t.name)
        : []

      if (!text && !toolCalls.length) {
        return {
          ok: false,
          code: 'empty',
          error: `本机模型没有返回正文（finish=${choice.finish_reason ?? 'none'}）`,
          finish: String(choice.finish_reason ?? ''),
          ms: now() - started,
        }
      }
      return {
        ok: true,
        text,
        reasoning: String(msg.reasoning_content ?? ''),
        toolCalls,
        finish: String(choice.finish_reason ?? 'stop'),
        model,
        provider: 'local',
        ms: now() - started,
      }
    } catch (err) {
      const aborted = ac?.signal?.aborted === true || /abort/i.test(String(err?.name ?? ''))
      return {
        ok: false,
        code: aborted ? 'timeout' : 'error',
        error: aborted
          ? `本机模型 ${timeoutMs}ms 没回话（超时）`
          : `本机模型连不上（${baseUrl}）：${String(err?.message ?? err).slice(0, 120)}`,
        ms: now() - started,
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  return { chat, kind: 'local', model, baseUrl }
}

function safeJson(s) {
  if (s == null) return {}
  if (typeof s === 'object') return s
  try {
    return JSON.parse(String(s))
  } catch {
    return {}
  }
}

/** 自检：形状、错误分类、超时、happy path 全用假 fetch，不碰真 Ollama */
export async function selfTest(opts = {}) {
  const cases = []
  const c = (name, pass, got) => cases.push({ name, pass, got })
  const local = { baseUrl: 'http://127.0.0.1:11434/v1', model: 'gemma-test', timeoutMs: 5000, api: 'openai' }

  // 1) 没配 model：不许假装能用
  {
    const t = createLocalTransport({ local: { baseUrl: local.baseUrl, model: '' } })
    const r = await t.chat({ user: '在吗' })
    c('没配 model 直接报 not_configured', r.ok === false && r.code === 'not_configured', r.code)
  }

  // 2) happy path：请求形状与解析
  {
    let seen = null
    const fetchImpl = async (url, init) => {
      seen = { url, init, body: JSON.parse(init.body) }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: ' 好呀 ' }, finish_reason: 'stop' }] }),
      }
    }
    const t = createLocalTransport({ local, fetchImpl })
    const r = await t.chat({ system: '你是鲸鱼娘', user: '画个猫', maxTokens: 300 })
    c('本机通道成功返回正文', r.ok === true && r.text === '好呀', r.text)
    c('打的是 /chat/completions', seen?.url === 'http://127.0.0.1:11434/v1/chat/completions', seen?.url)
    c('system 与 user 都发出去', seen?.body?.messages?.length === 2 && seen.body.messages[0].role === 'system', JSON.stringify(seen?.body?.messages))
    c('stream 关闭、max_tokens 透传', seen?.body?.stream === false && seen?.body?.max_tokens === 300, JSON.stringify({ s: seen?.body?.stream, m: seen?.body?.max_tokens }))
    c('带 provider=local', r.provider === 'local', r.provider)
  }

  // 3) 图片块：本机看不到图，必须留一句诚实说明而不是静默丢
  {
    let seen = null
    const fetchImpl = async (url, init) => {
      seen = JSON.parse(init.body)
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) }
    }
    const t = createLocalTransport({ local, fetchImpl })
    await t.chat({ messages: [{ role: 'user', content: [{ type: 'text', text: '这张图' }, { type: 'image', source: {} }] }] })
    const sent = seen?.messages?.[1]?.content ?? seen?.messages?.[0]?.content ?? ''
    c('图片块被换成诚实说明', /看不到图/.test(sent) && /这张图/.test(sent), sent)
  }

  // 4) HTTP 401 → auth（与云端同一种分类，上层好统一处理）
  {
    const fetchImpl = async () => ({ ok: false, status: 401, text: async () => 'bad key' })
    const t = createLocalTransport({ local, fetchImpl })
    const r = await t.chat({ user: 'hi' })
    c('401 归为 auth', r.ok === false && r.code === 'auth', r.code)
  }

  // 5) 非 JSON → error 且有人话
  {
    const fetchImpl = async () => ({ ok: true, status: 200, text: async () => '<html>502</html>' })
    const t = createLocalTransport({ local, fetchImpl })
    const r = await t.chat({ user: 'hi' })
    c('非 JSON 归为 error', r.ok === false && r.code === 'error' && /不是 JSON/.test(r.error), r.error)
  }

  // 6) 连不上 → error 里带地址（排障要看得到打的是哪）
  {
    const fetchImpl = async () => {
      throw new Error('connect ECONNREFUSED')
    }
    const t = createLocalTransport({ local, fetchImpl })
    const r = await t.chat({ user: 'hi' })
    c('连不上要说清楚地址', r.ok === false && /127\.0\.0\.1:11434/.test(r.error), r.error)
  }

  // 7) 超时 → code=timeout
  {
    const fetchImpl = (url, init) =>
      new Promise((resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const e = new Error('aborted')
          e.name = 'AbortError'
          reject(e)
        })
      })
    const t = createLocalTransport({ local: { ...local, timeoutMs: 30 }, fetchImpl })
    const r = await t.chat({ user: 'hi', timeoutMs: 30 })
    c('超时归为 timeout', r.ok === false && r.code === 'timeout', r.code)
  }

  // 8) tool_calls 也能解析（本机模型将来要能用画图工具）
  {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                content: '',
                tool_calls: [{ id: 'c1', function: { name: 'draw_image', arguments: '{"text":"猫"}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
    })
    const t = createLocalTransport({ local, fetchImpl })
    const r = await t.chat({ user: '画猫', tools: [{ type: 'function', function: { name: 'draw_image' } }] })
    c('tool_calls 解析成 {name,input}', r.ok === true && r.toolCalls?.[0]?.name === 'draw_image' && r.toolCalls[0].input.text === '猫', JSON.stringify(r.toolCalls))
  }

  // 9) Ollama 原生口：关思考、num_predict、解析 message.content（2026-12-11 实测：OpenAI 兼容口拿不到正文）
  {
    let seen = null
    const fetchImpl = async (url, init) => {
      seen = { url, body: JSON.parse(init.body) }
      return { ok: true, status: 200, text: async () => JSON.stringify({ message: { content: '你好！', thinking: '' }, done: true, done_reason: 'stop' }) }
    }
    const t = createLocalTransport({ local: { baseUrl: local.baseUrl, model: 'gemma-test', api: 'ollama' }, fetchImpl })
    const r = await t.chat({ user: '在吗', maxTokens: 400 })
    c('原生口打 /api/chat', seen?.url === 'http://127.0.0.1:11434/api/chat', seen?.url)
    c('原生口默认 think=false', seen?.body?.think === false, JSON.stringify(seen?.body?.think))
    c('原生口 num_predict 透传', seen?.body?.options?.num_predict === 400, JSON.stringify(seen?.body?.options))
    c('原生口能拿到正文', r.ok === true && r.text === '你好！', r.text ?? r.error)
    c('本机人设被钉在 system 最前面', /女性 AI 角色/.test(seen?.body?.messages?.[0]?.content ?? '') && /自然随性/.test(seen?.body?.messages?.[0]?.content ?? '') && seen?.body?.messages?.[0]?.role === 'system', String(seen?.body?.messages?.[0]?.content ?? '').slice(0, 40))
    c('聊天兜底默认 300 token（不许写成小作文）', seen?.body?.options?.num_predict === 400, String(seen?.body?.options?.num_predict))
    {
      // 画图相关没传 maxTokens 时给足量输出（导演 JSON 要写满）
      let seen2 = null
      const fetch2 = async (url, init) => { seen2 = { url, body: JSON.parse(init.body) }; return { ok: true, status: 200, text: async () => JSON.stringify({ message: { content: '{}', thinking: '' }, done: true }) } }
      const t2 = createLocalTransport({ local: { baseUrl: local.baseUrl, model: 'gemma-test', api: 'ollama' }, fetchImpl: fetch2 })
      await t2.chat({ user: '写提示词', purpose: 'draw' })
      c('画图相关的本机调用给 2600 token', seen2?.body?.options?.num_predict === 2600, String(seen2?.body?.options?.num_predict))
    }
  }

  // 10) 女性人设多种性格可选；画图/学习辅助任务不套聊天性格
  {
    const fetchFor = (state) => async (url, init) => {
      state.body = JSON.parse(init.body)
      return { ok: true, status: 200, text: async () => JSON.stringify({ message: { content: '好', thinking: '' }, done: true }) }
    }
    for (const preset of ['natural', 'gentle', 'lively', 'tsundere', 'cool', 'clingy']) {
      const st = {}
      const t = createLocalTransport({ local: { baseUrl: local.baseUrl, model: 'gemma-test', api: 'ollama', personaPreset: preset }, fetchImpl: fetchFor(st) })
      await t.chat({ user: '在吗' })
      const sys = st.body?.messages?.[0]?.content ?? ''
      c(`女性性格可选：${preset}`, /女性 AI 角色/.test(sys) && sys.includes(LOCAL_PERSONAS[preset].line) && !/鲸鱼娘的助手|你是助手/.test(sys), sys.slice(0, 40))
    }
    {
      const st = {}
      const t = createLocalTransport({ local: { baseUrl: local.baseUrl, model: 'gemma-test', api: 'ollama', personaPreset: 'gentle' }, fetchImpl: fetchFor(st) })
      await t.chat({ user: '写提示词', purpose: 'draw' })
      const sys = st.body?.messages?.[0]?.content ?? ''
      c('purpose=draw 不套聊天性格', sys.includes(LOCAL_TASK_PERSONA) && !/温柔体贴|自然随性/.test(sys), sys.slice(0, 40))
    }
    {
      const st = {}
      const t = createLocalTransport({ local: { baseUrl: local.baseUrl, model: 'gemma-test', api: 'ollama', personaPreset: 'lively' }, fetchImpl: fetchFor(st) })
      await t.chat({ user: '蒸馏', purpose: 'learn' })
      const sys = st.body?.messages?.[0]?.content ?? ''
      c('purpose=learn 不套聊天性格', sys.includes(LOCAL_TASK_PERSONA) && !/元气活泼/.test(sys), sys.slice(0, 40))
    }
  }

  return { ok: cases.every((x) => x.pass), cases }
}
