/**
 * 模型层：把「该说什么」交给模型，把「什么时候能跑」交给 taskguard。
 *
 * 边界（方案 §7）：
 *   这里只负责：拼请求、解析回复、落地 effort/enum、超时后返回明确错误
 *   不管：要不要回（intent）、说什么内容（模型）、能不能跑（taskguard）
 *
 * 关键约束：
 *   1. effort 只认四档，非法直接报错
 *   2. 超时必须有上限，且超时后返回 error 而不是空串
 *      —— 空串会被当成「她选择不说话」，超时会被当成「她很冷淡」，
 *         两者都是假的。
 *   3. 没有配置就直接说没配好，不假装能用
 */
import { resolveEffort, EFFORTS, checkEffort } from './effort.js'
import { createTransport } from './transport.js'
import { audit } from '../core/infra/audit.js'
import { loadConfig } from '../core/infra/config.js'
import { runTask } from '../core/infra/taskguard.js'
import { BUDGET_MS } from '../core/weights.js'

/** 默认模型超时（方案 §3.6.6.1 给模型留 15 秒） */
export const MODEL_TIMEOUT_MS = BUDGET_MS.model

/* ---------------- 宿主通道挂载 ----------------
 * 宿主把 llm 服务交给插件，插件在这里接一次，之后所有调用都走它。
 * 为什么用模块级变量而不是每处都传：
 *   mind/reply/mood 这些调用点根本不该知道「通道是怎么来的」，
 *   它们只要一个能 chat 的对象。传参会逼着每个调用点都改。
 */
let hostTransport = null

/**
 * 把宿主的 llm 服务接上。返回通道本身（含 ok/code，便于启动时如实报告）。
 * @param {object} llm 宿主的 llm 服务（有 stream 就够）
 * @param {{timeoutMs?:number}} opts
 */
export function setHostLlm(llm, opts = {}) {
  hostTransport = createTransport({ llm, timeoutMs: opts.timeoutMs })
  return hostTransport
}

/** 当前挂着的通道（没挂就是 null，绝不伪造一个） */
export function currentTransport() {
  return hostTransport
}

/** 图片通道：宿主 attachments.saveImages 的入口，由 index.js 在 attach 时注入 */
export { setHostSaveImage } from './transport.js'

/** 测试用：摘掉 */
export function clearHostLlm() {
  hostTransport = null
}

/**
 * 调用模型。返回 {ok, data:{text, model, effort, ms}} 或 {ok:false, error}。
 *
 * @param {{system?:string, user:string, ev?:object, cfg?:object,
 *          transport?:{chat:(req)=>Promise<any>}, now?:number}} req
 */
export async function generate(req = {}) {
  const started = Number(req.now) || Date.now()
  const cfg = req.cfg ?? (await loadConfig())

  // 1) 有没有通道。顺序：显式传入 > 挂上的宿主通道 > 配置里的对象。
  //    hostTransport 放中间：测试和特殊场景可以显式覆盖，
  //    但正常运行时它就是宿主那一个，不用每个调用点自己拿。
  const transport = req.transport ?? hostTransport ?? cfg?.llm?.transport ?? null
  if (!transport || typeof transport.chat !== 'function') {
    return {
      ok: false,
      code: 'not_configured',
      error: '没有可用的模型通道（宿主 llm 没挂上，也没有传入 transport）',
    }
  }

  // 2) effort 必须合法
  //    v12 §8.2：没给场景时走默认档（high），不能拿 'chat' 冒充场景名
  const scene = req.ev?.scene ?? ''
  const e = resolveEffort({ cfg, scene })
  if (!e.ok) {
    void audit('llm.call', { reason: 'bad-effort', error: e.error, eventClass: 'decision' })
    return { ok: false, code: 'not_allowed', error: e.error }
  }

  // 3) 跑，但受 taskguard 管时限/并发。
  //    注意两点：
  //    a. runTask 的第一个参数是对象，传字符串会被当成「缺少 key」静默跳过
  //    b. 每次调用必须用**独立 key**：同一个 key 会共享租约与熔断计数，
  //       上一次的失败会挡住下一次正常调用（这里踩过一次，五个用例连锁挂掉）
  const callKey = `llm.generate:${started}:${Math.random().toString(36).slice(2, 8)}`
  // v12 §8.4：调用方（mind 的 25 秒总预算）可以收窄单次模型时限。
  const timeoutMs = Math.max(1, Number(req.timeoutMs) || Number(cfg?.llm?.timeoutMs) || MODEL_TIMEOUT_MS)
  const out = await runTask(
    {
      key: callKey,
      kind: 'llm',
      // taskguard 读的是 opts.timeoutMs；execTimeoutMs 属于 guard 默认值，
      // 只写在顶层不生效（这里踩过，超时测试一直挂着）
      timeoutMs,
      guard: { execTimeoutMs: timeoutMs, singleConcurrency: false },
    },
    async () => {
      const res = await transport.chat({
        system: String(req.system ?? ''),
        user: String(req.user ?? ''),
        // v12 §8.3：工具循环要多轮带历史（含 reasoning / tool-call / tool 结果），
        // 只传 user 会每轮从零开始，模型永远接不上上一轮的工具结果。
        ...(Array.isArray(req.messages) && req.messages.length ? { messages: req.messages } : {}),
        ...(Array.isArray(req.tools) && req.tools.length ? { tools: req.tools } : {}),
        ...(req.toolHistory ? { toolHistory: req.toolHistory } : {}),
        reasoningEffort: e.effort,
        maxTokens: Number(cfg?.llm?.maxTokens) || 800,
        // 超时也给通道一份：taskguard 的超时是兜底，通道自己先收场才不会
        // 出现「taskguard 判超时，但流的后台还在跑」这种泄漏。
        timeoutMs,
        // 方案 §4.8.3 该用没用：purpose 区分 chat/task/vision，sessionId 提缓存命中
        // 场景缺省时 purpose 仍是 'chat'（effort 的「没场景」不代表聊天用途变了）
        purpose: req.purpose ?? (scene || 'chat'),
        sessionId: req.sessionId,
        model: req.model ?? cfg?.llm?.model,
        provider: req.provider ?? cfg?.llm?.provider,
      })
      // 通道自己已经分类过失败（quota / timeout / busy / empty）。
      // 这里**不 throw**：runTask 只把异常变成字符串，err.code 会丢，
      // 于是 quota 被记成 error、timeout 被记成 empty。
      // 直接把带 code 的结果交回去，下面按 ok===false 读。
      return res
    },
  )

  const ms = Date.now() - started

  // 2026-12-09 03:1x：主人连着遇到 CodeArts(dsh-codearts) 令牌过期 → 401 invalid token，
  // 插件把原生报错直接甩进群聊、还按超时重试。这里统一收口：
  //   1. 认得出是「令牌/鉴权」问题 → code='auth'，错误文案翻成人话；
  //   2. 配了 llm.fallback（备用通道）就自动换一次，不让整轮失败。
  const fb = cfg?.llm?.fallback ?? {}
  const fbProvider = String(req.provider ?? '').trim()
  const fbReady = Boolean(fb.provider || fb.model) && !req.__retried && (fb.provider || '') !== fbProvider
  const looksAuth = (text) => /401|invalid[_ ]token|unauthorized|令牌|鉴权|auth/i.test(String(text ?? ''))
  const retryWithFallback = async (why) => {
    void audit('llm.call', { ok: false, reason: 'auth-fallback', error: why, eventClass: 'decision' })
    return generate({
      ...req,
      __retried: true,
      provider: fb.provider || req.provider,
      model: fb.model || req.model,
    })
  }
  const shortErr = (x) => String(x ?? '').replace(/\s+/g, ' ').slice(0, 90)
  const authMessage = (err) =>
    `我的模型令牌过期了（401 鉴权失败），去 DSH 里重新登录一下，或者换一条通道再叫我（通道 ${req.provider ?? cfg?.llm?.provider ?? '?'} 报：${shortErr(err)}）`

  // runTask 的返回形状是 { ran, ms, result } 或 { ran, ms, error }，
  // 不是 { ok, data }。按 ok/data 读会永远拿到 undefined（踩过）。
  if (!out || out.ran !== true) {
    const reason = out?.reason ?? 'skipped'
    void audit('llm.call', { ok: false, effort: e.effort, reason, ms, eventClass: 'decision' })
    return { ok: false, code: reason, error: `模型任务被跳过：${reason}` }
  }
  if (out.error) {
    // 超时是「这一轮没来得及」，不是「模型坏了」：把 code 区分出来，
    // 否则 mind 的 25 秒预算超时会被记成 error，面板上永远看不出是超时。
    const isTimeout = /超时|timeout/i.test(String(out.error))
    if (!isTimeout && fbReady && looksAuth(out.error)) return retryWithFallback(out.error)
    const code = isTimeout ? 'timeout' : 'error'
    void audit('llm.call', { ok: false, effort: e.effort, reason: code, error: out.error, ms, eventClass: 'decision' })
    return { ok: false, code, error: looksAuth(out.error) ? authMessage(out.error) : out.error }
  }

  // 通道自己分类的失败：原样带出 code，不许一律压成 empty。
  // （quota 压成 empty，表现就是「余额不足」被当成「她很冷淡」）
  if (out.result && out.result.ok === false) {
    const code = String(out.result.code ?? 'error')
    if (fbReady && looksAuth(out.result.error)) return retryWithFallback(out.result.error)
    void audit('llm.call', { ok: false, effort: e.effort, reason: code, error: out.result.error, ms, eventClass: 'decision' })
    return {
      ok: false,
      code: looksAuth(out.result.error) ? 'auth' : code,
      error: looksAuth(out.result.error) ? authMessage(out.result.error) : String(out.result.error ?? '模型通道报错'),
    }
  }

  const text = pickText(out.result)
  // v12 §8.3：工具调用轮没有正文，只有 tool-call —— 这时也算拿到了结果，
  // 不能当「模型返回空内容」报错，否则工具循环第一轮就断了。
  const toolCalls = Array.isArray(out.result?.toolCalls) ? out.result.toolCalls : []
  if (!text && !toolCalls.length) {
    void audit('llm.call', { ok: false, effort: e.effort, reason: 'empty', ms, eventClass: 'decision' })
    return { ok: false, code: 'empty', error: '模型返回空内容' }
  }

  // 阶段 3.5（S3.5-a）：思考链不再丢 —— transport 已经收到 reasoning，
  // 这里扔了它就等于「她想了什么一个字没存」（v12 §7.6.1）。
  const reasoning = String(out.result?.reasoning ?? '').trim()
  // 2026-12-09：把「这轮带了几条历史 / 其中她自己几句」记进审计，
  // 以后查「她到底记不记得刚才」看 hist 就够，不用再写进程内探针。
  const histMessages = Array.isArray(req.messages) ? req.messages : []
  void audit('llm.call', {
    ok: true,
    effort: e.effort,
    effortSource: e.source,
    ms,
    len: text.length,
    toolCalls: toolCalls.length,
    reasoningLen: reasoning.length,
    hist: histMessages.length,
    histMine: histMessages.filter((m) => m?.role === 'assistant').length,
    eventClass: 'decision',
  })

  return {
    ok: true,
    data: {
      text,
      reasoning,
      model: req.model ?? cfg?.llm?.model ?? 'unknown',
      effort: e.effort,
      ms,
      toolCalls,
      finish: String(out.result?.finish ?? ''),
    },
  }
}

/**
 * 从各种返回形状里抠出文本。认不出就返回空串。
 */
export function pickText(res) {
  if (typeof res === 'string') return res.trim()
  if (!res || typeof res !== 'object') return ''
  // 常见形状
  if (typeof res.text === 'string') return res.text.trim()
  if (typeof res.content === 'string') return res.content.trim()
  if (typeof res.reply === 'string') return res.reply.trim()
  if (Array.isArray(res.choices) && res.choices.length) {
    const c = res.choices[0]
    const t = c?.message?.content ?? c?.text ?? c?.delta?.content
    if (typeof t === 'string') return t.trim()
  }
  return ''
}

/**
 * 造一个可以塞进 mind 的 llm 对象。
 *
 * 这是**唯一**把 `generate` 的 {ok,data:{text}} 转成 reply 认的形状的地方。
 * 接线点（index.js）以前直接塞裸 generate，reply 读 draft.text 拿到 undefined，
 * 表现成「她选择不说话」—— 这就是 B1。
 *
 * @param {{transport?:object, cfg?:object}} opts
 */
export function createLlm(opts = {}) {
  return {
    name: 'dsh-llm',
    async generate(req = {}) {
      // 只在显式传了才覆盖：以前无条件写 transport/cfg 为 undefined，
      // 会把调用方 req 里的配置一起抹掉，逼着每次重新 loadConfig()。
      const r = await generate({
        ...req,
        ...(opts.transport ? { transport: opts.transport } : {}),
        ...(opts.cfg ? { cfg: opts.cfg } : {}),
      })
      // 失败时把 code 一起带出去：quota / timeout / empty 是三种不同的事，
      // 丢掉 code 就只剩一句「没说出话」，上游再也分不清。
      if (!r.ok) return { text: '', code: r.code, error: r.error }
      // 阶段 3.5：reasoning 也要带出去，否则接线层的 compose 永远拿不到。
      // v12 §8.3：工具调用（toolCalls）与结束原因也必须透传，工具循环靠它接棒。
      return {
        text: r.data.text,
        reasoning: r.data.reasoning,
        effort: r.data.effort,
        ms: r.data.ms,
        toolCalls: r.data.toolCalls ?? [],
        finish: r.data.finish ?? '',
      }
    },
  }
}

/** 自检 */
export function selfTest() {
  const cases = []

  // 没有通道要明确报错
  return Promise.resolve().then(async () => {
    const noCh = await generate({ user: 'hi', cfg: {}, now: Date.now() })
    cases.push({
      name: '没有模型通道时明确报错',
      pass: noCh.ok === false && noCh.code === 'not_configured',
      got: noCh.code,
    })

    // 假通道能跑
    const fake = {
      async chat(req) {
        return { text: `收到：${req.user}（effort=${req.reasoningEffort}）` }
      },
    }
    const ok = await generate({ user: '在吗', cfg: { llm: {} }, transport: fake, now: Date.now() })
    cases.push({ name: '假通道能生成', pass: ok.ok && ok.data.text.includes('在吗'), got: ok.data?.text })
    cases.push({
      name: 'effort 落到了请求里',
      pass: ok.ok && EFFORTS.includes(ok.data.effort),
      got: ok.data?.effort,
    })

    // 非法 effort 要报错
    const badEffort = await generate({
      user: 'x',
      cfg: { llm: { reasoningEffort: 'medium' } },
      transport: fake,
    })
    cases.push({
      name: '非法 effort 不静默降级',
      pass: badEffort.ok === false && /medium/.test(badEffort.error),
      got: badEffort.code,
    })

    // 超时返回错误，不是空串
    const slow = {
      async chat() {
        await new Promise((r) => setTimeout(r, 200))
        return { text: '太晚了' }
      },
    }
    const t = await generate({ user: 'x', cfg: { llm: { timeoutMs: 30 } }, transport: slow })
    cases.push({
      name: '超时返回错误（不返回空串冒充沉默）',
      pass: t.ok === false,
      got: t.code,
    })

    // 空内容要报错
    const empty = { async chat() { return { text: '   ' } } }
    const em = await generate({ user: 'x', cfg: { llm: {} }, transport: empty })
    cases.push({ name: '空内容返回错误', pass: em.ok === false && em.code === 'empty' })

    // 阶段 3.5（S3.5-a）：思考链不许在 generate 被扔
    const thinking = { async chat() { return { text: '在的', reasoning: '他问在吗，我回在。' } } }
    const th = await generate({ user: '在吗', cfg: { llm: {} }, transport: thinking })
    cases.push({ name: '思考链在 generate 里保留', pass: th.ok && th.data.reasoning === '他问在吗，我回在。', got: th.data?.reasoning })
    const wrapped = createLlm({
      transport: { async chat() { return { text: '接线通', reasoning: '想一下', effort: 'high' } } },
      cfg: { llm: {} },
    })
    const wd = await wrapped.generate({ user: '在吗' })
    cases.push({ name: 'createLlm 透传 reasoning', pass: wd.text === '接线通' && wd.reasoning === '想一下' })

    // pickText 各形状
    cases.push({ name: 'pickText 认字符串', pass: pickText('hi') === 'hi' })
    cases.push({
      name: 'pickText 认 openai 形状',
      pass: pickText({ choices: [{ message: { content: 'yo' } }] }) === 'yo',
    })
    cases.push({ name: 'pickText 认 text 字段', pass: pickText({ text: 'z' }) === 'z' })

    // checkEffort 兜底
    cases.push({ name: 'checkEffort 拒 medium', pass: checkEffort('medium').ok === false })

    return { ok: cases.every((c) => c.pass), cases }
  })
}
