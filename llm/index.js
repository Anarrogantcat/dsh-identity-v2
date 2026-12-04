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
import { audit } from '../core/infra/audit.js'
import { loadConfig } from '../core/infra/config.js'
import { runTask } from '../core/infra/taskguard.js'
import { BUDGET_MS } from '../core/weights.js'

/** 默认模型超时（方案 §3.6.6.1 给模型留 15 秒） */
export const MODEL_TIMEOUT_MS = BUDGET_MS.model

/**
 * 调用模型。返回 {ok, data:{text, model, effort, ms}} 或 {ok:false, error}。
 *
 * @param {{system?:string, user:string, ev?:object, cfg?:object,
 *          transport?:{chat:(req)=>Promise<any>}, now?:number}} req
 */
export async function generate(req = {}) {
  const started = Number(req.now) || Date.now()
  const cfg = req.cfg ?? (await loadConfig())

  // 1) 有没有通道
  const transport = req.transport ?? cfg?.llm?.transport ?? null
  if (!transport || typeof transport.chat !== 'function') {
    return {
      ok: false,
      code: 'not_configured',
      error: '没有可用的模型通道（llm.transport.chat 不存在）',
    }
  }

  // 2) effort 必须合法
  const scene = req.ev?.scene ?? 'chat'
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
  const timeoutMs = Number(cfg?.llm?.timeoutMs) || MODEL_TIMEOUT_MS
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
        reasoningEffort: e.effort,
        maxTokens: Number(cfg?.llm?.maxTokens) || 800,
      })
      return res
    },
  )

  const ms = Date.now() - started

  // runTask 的返回形状是 { ran, ms, result } 或 { ran, ms, error }，
  // 不是 { ok, data }。按 ok/data 读会永远拿到 undefined（踩过）。
  if (!out || out.ran !== true) {
    const reason = out?.reason ?? 'skipped'
    void audit('llm.call', { ok: false, effort: e.effort, reason, ms, eventClass: 'decision' })
    return { ok: false, code: reason, error: `模型任务被跳过：${reason}` }
  }
  if (out.error) {
    void audit('llm.call', { ok: false, effort: e.effort, reason: 'error', error: out.error, ms, eventClass: 'decision' })
    return { ok: false, code: 'error', error: out.error }
  }

  const text = pickText(out.result)
  if (!text) {
    void audit('llm.call', { ok: false, effort: e.effort, reason: 'empty', ms, eventClass: 'decision' })
    return { ok: false, code: 'empty', error: '模型返回空内容' }
  }

  void audit('llm.call', {
    ok: true,
    effort: e.effort,
    effortSource: e.source,
    ms,
    len: text.length,
    eventClass: 'decision',
  })

  return {
    ok: true,
    data: { text, model: req.model ?? cfg?.llm?.model ?? 'unknown', effort: e.effort, ms },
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
 * @param {{transport?:object, cfg?:object}} opts
 */
export function createLlm(opts = {}) {
  return {
    name: 'dsh-llm',
    async generate(req) {
      const r = await generate({ ...req, transport: opts.transport, cfg: opts.cfg })
      if (!r.ok) return { text: '', error: r.error }
      return { text: r.data.text, effort: r.data.effort, ms: r.data.ms }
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
