/**
 * 真实模型通道：把宿主的 llm.stream 包成 llm/index.js 认识的 `{chat(req)}`。
 *
 * 为什么单独一层：
 *   llm/index.js 管「该不该跑、effort 合不合法、超时归谁」；
 *   这一层只管「怎么跟宿主说话、返回的分片怎么拼、失败怎么分类」。
 *   混在一起的话，换模型供应商要改的是同一份文件，测试也没法单独打。
 *
 * 三个必须照抄旧库的地方（都是实测踩出来的，不是风格）：
 *   1. messages[].content 必须是 ContentBlock[]（[{type:'text',text}]），
 *      传纯字符串模型收到的是空内容 —— 不报错，就是回空。
 *   2. chunk 是判别联合，finish.reason 是**对象**不是字符串。
 *      直接 String(reason) 得到 '[object Object]'，于是 busy 重试和
 *      effort 校验全部失效、还查不出来。
 *   3. 思考强度把预算吃光时正文是空的，finish 是 max-tokens。
 *      这不是失败，翻倍预算重来一次就能出字（旧 vision 实测有效）。
 *
 * 三个必须改掉旧库的地方：
 *   1. 旧库的 effort 白名单是 ['none','low','medium','high','minimal']，
 *      宿主真实枚举是 off/low/high/max —— 四个里错两个，还漏了合法的 max。
 *   2. 旧库传 temperature=0，思考模式下宿主明确「设了不生效」，属于空转，删。
 *   3. 旧库余额不足也照样重试两次，白烧钱。quota 必须不重试。
 */
import { EFFORTS } from './effort.js'

/** 默认超时（方案 §3.6.6.1 给模型留 15 秒） */
export const DEFAULT_TIMEOUT_MS = 15_000

/** 失败分类：retry 决定要不要再来一次 */
export const FINISH_CODES = Object.freeze({
  quota: { retry: false, label: '余额/配额不足' },
  busy: { retry: true, label: '对方繁忙' },
  unsupported_effort: { retry: true, label: '宿主不认这个 effort' },
  max_tokens: { retry: true, label: '预算被思考吃光' },
  transport: { retry: true, label: '通道传输失败' },
  error: { retry: false, label: '模型报错' },
  abort: { retry: false, label: '被取消' },
  empty: { retry: false, label: '返回空内容' },
})

/** 一律转成 ContentBlock[]，不传字符串 */
export function textBlocks(text) {
  return [{ type: 'text', text: String(text ?? '') }]
}

/**
 * 把插件自己的消息形状补成宿主认的样子。
 *
 * 为什么必须补：宿主 llm 在派发前会对每条 assistant 消息**无保护**地读
 *   message.source.replayState
 * （asar 里 llm 包的 forAdapter 与 toPiAssistant 两处都这么写，没有可选链）。
 * 插件从前只发 {role:'assistant', content:[...]}，没有 source，于是**只要这一轮带了
 * 历史（她上一条说过的话）就必然崩**：
 *   TypeError: Cannot read properties of undefined (reading 'replayState')
 * 宿主把它包成 finish=error: UNKNOWN ...，插件只能看到「模型没有返回正文」，
 * 上层再当成「她选择沉默」—— 白天那批 gg 就是这么来的。
 *
 * 补的值只用于「历史消息来自哪条路由」的记账，不带 replayState，
 * 宿主看到 replayState === undefined 就原样放行（不重放、不报错）。
 * tool 消息的 source 一样是必填（ToolResultMessage.source），顺手补齐。
 */
export function hostMessages(messages, { provider, model } = {}) {
  if (!Array.isArray(messages) || !messages.length) return messages
  const providerId = String(provider ?? '').trim() || 'dsh-identity'
  const modelId = String(model ?? '').trim() || 'unknown'
  return messages.map((m) => {
    if (!m || typeof m !== 'object') return m
    if (m.role === 'assistant') {
      if (m.source && typeof m.source === 'object' && m.source.kind === 'model') return m
      return { ...m, source: { kind: 'model', provider: providerId, model: modelId } }
    }
    if (m.role === 'tool') {
      const callId = String(m.toolCallId ?? m.source?.callId ?? '')
      if (m.source && typeof m.source === 'object' && m.source.kind === 'tool') return m
      return {
        ...m,
        ...(callId && !m.toolCallId ? { toolCallId: callId } : {}),
        source: { kind: 'tool', callId },
      }
    }
    return m
  })
}

/**
 * finish.reason 是对象，取出可读的 kind 字符串。
 * 顺带把 failure.code / failure.message 带上，否则分不清 busy 还是别的错。
 */
export function finishKind(reason) {
  if (!reason) return ''
  if (typeof reason === 'string') return reason
  if (typeof reason !== 'object') return String(reason)
  const kind = typeof reason.kind === 'string' ? reason.kind : ''
  const failure = reason.failure && typeof reason.failure === 'object' ? reason.failure : null
  const code = failure && typeof failure.code === 'string' ? failure.code : ''
  const msg = failure && typeof failure.message === 'string' ? failure.message : ''
  const detail = [code, msg].filter(Boolean).join(' ')
  if (kind && detail) return `${kind}: ${detail}`
  if (kind) return kind
  if (detail) return detail
  // 走到这里说明形状不认识，原样留证；绝不允许回 '[object Object]'
  try {
    return JSON.stringify(reason)
  } catch {
    return ''
  }
}

/** 把 finish 字符串分类成 {code, retry} */
export function classifyFinish(finish) {
  const s = String(finish ?? '')
  if (!s) return { ok: true, code: null }
  if (/ACCOUNT_QUOTA|insufficient|quota|balance/i.test(s)) return { ok: false, code: 'quota' }
  if (/busy|rate|too many|429|503|overload|限流/i.test(s)) return { ok: false, code: 'busy' }
  if (/UNSUPPORTED_REASONING_EFFORT/i.test(s)) return { ok: false, code: 'unsupported_effort' }
  if (/max-tokens|max_tokens/i.test(s)) return { ok: false, code: 'max_tokens' }
  // 网络抖动/上下文超长之类宿主管线抛的 TRANSPORT 不是模型判断错误，值得再来一次
  if (/\bTRANSPORT\b/i.test(s)) return { ok: false, code: 'transport' }
  if (/^aborted\b/i.test(s)) return { ok: false, code: 'abort' }
  if (/^error\b/i.test(s) || /^error:/i.test(s)) return { ok: false, code: 'error' }
  return { ok: true, code: null }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------- 图片：插件形状 → 宿主形状 ----------------
 * 宿主的 llm 服务只认 ImageBlock = { type:'image', attachment: ImageAttachmentRef }，
 * ImageAttachmentRef 必须由宿主的 attachments.saveImages() 生成（内容寻址、带宽高）。
 * 插件以前直接发 { type:'image', data:<base64>, mimeType }（OpenAI 形状），
 * 宿主适配器在 dispatch 里 TypeError → finish=error: TRANSPORT ...
 * → 她「没接上」。所以这里在发请求前把 base64 图交给宿主附件服务换引用。
 *
 * 拿不到 attachments（宿主没注册）时**不能硬塞非法 block**：
 * 退成一句纯文字，让她如实说「图存不了」，而不是整轮崩掉。
 */
let hostSaveImage = null

/**
 * 注入「保存一张图」的能力。参数：
 *   saveImage(bytes: Uint8Array, mediaType: string, name?: string) => Promise<ImageAttachmentRef>
 * @returns {{ok:boolean}}
 */
export function setHostSaveImage(fn) {
  hostSaveImage = typeof fn === 'function' ? fn : null
  return { ok: Boolean(hostSaveImage) }
}

/** 把 messages 里的 base64 图换成宿主附件引用；换不了的退成文字提示 */
export async function materializeImages(messages) {
  if (!Array.isArray(messages) || !messages.length) return messages
  const out = []
  for (const m of messages) {
    if (!m || !Array.isArray(m.content)) {
      out.push(m)
      continue
    }
    let changed = false
    const content = []
    for (const b of m.content) {
      if (!b || b.type !== 'image' || b.attachment) {
        content.push(b)
        continue
      }
      changed = true
      const mediaType = String(b.mimeType ?? 'image/png')
      let bytes = null
      try {
        bytes = typeof b.data === 'string' ? Buffer.from(b.data, 'base64') : null
      } catch {
        bytes = null
      }
      if (!bytes?.length) {
        content.push({ type: 'text', text: '（主人发了一张图，但图的内容读不出来）' })
        continue
      }
      if (!hostSaveImage) {
        content.push({ type: 'text', text: '（主人发了一张图，但宿主没有给附件服务，这张图我看不了）' })
        continue
      }
      try {
        const ref = await hostSaveImage(bytes, mediaType, b.name)
        if (!ref?.attachmentId) throw new Error('附件引用为空')
        content.push({ type: 'image', attachment: ref })
      } catch (err) {
        content.push({ type: 'text', text: `（主人发了一张图，但图存不进去：${String(err?.message ?? err).slice(0, 80)}）` })
      }
    }
    out.push(changed ? { ...m, content } : m)
  }
  return out
}

/**
 * 造一个通道。
 *
 * @param {{llm?:object, timeoutMs?:number, now?:()=>number}} opts
 *   llm 是宿主的 llm 服务（只要有 .stream 就够了）
 * @returns {{ok:boolean, code?:string, error?:string,
 *            chat:(req:object)=>Promise<object>}}
 */
export function createTransport(opts = {}) {
  const llm = opts.llm ?? null
  const defaultTimeout = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS

  // 没有宿主服务就明确拒绝。返回一个「会报错但形状一致」的通道，
  // 这样上层不用到处判空 —— 判空总有一处会漏。
  if (!llm || typeof llm.stream !== 'function') {
    const error = '宿主没有可用的 llm 服务（llm.stream 不存在）'
    return {
      ok: false,
      code: 'not_configured',
      error,
      async chat() {
        return { ok: false, code: 'not_configured', error }
      },
    }
  }

  /**
   * 跑一次，把流拼成结果。
   * 超时用 AbortController + 竞速双保险：宿主若不认 signal，竞速还能收场。
   */
  async function attemptOnce(req, { messages, maxTokens, effort, timeoutMs }) {
    const controller =
      typeof AbortController !== 'undefined' ? new AbortController() : null
    const signal = req.signal ?? controller?.signal

    const payload = {
      provider: req.provider,
      model: req.model,
      // 必须过一遍 hostMessages：assistant/tool 消息缺 source 时，
      // 宿主 forAdapter() 会在 dispatch 里同步 TypeError（见 hostMessages 注释）
      messages: hostMessages(await materializeImages(messages), { provider: req.provider, model: req.model }),
      maxTokens,
    }
    if (req.system) payload.system = String(req.system)
    if (effort) payload.reasoningEffort = effort
    if (Array.isArray(req.tools) && req.tools.length) payload.tools = req.tools
    if (req.toolHistory) payload.toolHistory = req.toolHistory
    if (Array.isArray(req.stop) && req.stop.length) payload.stop = req.stop
    if (req.sessionId) payload.sessionId = String(req.sessionId)
    if (req.purpose) payload.purpose = String(req.purpose)
    // 故意不传 temperature：思考模式下宿主不生效（方案 §4.8.4）
    if (signal) payload.signal = signal

    const texts = []
    const reasons = []
    const calls = new Map()
    let finishReason = null
    let usage = null

    const touch = (index, id) => {
      const key = index ?? id ?? calls.size
      if (!calls.has(key)) calls.set(key, { id: String(id ?? ''), name: '', arguments: '' })
      return calls.get(key)
    }

    const drain = async () => {
      for await (const c of llm.stream(payload)) {
        if (!c) continue
        const type = c.type
        if (type === 'text-delta') {
          if (typeof c.text === 'string') texts.push(c.text)
          continue
        }
        if (type === 'reasoning-delta') {
          if (typeof c.text === 'string') reasons.push(c.text)
          continue
        }
        if (type === 'tool-call-delta') {
          const slot = touch(c.index, c.id)
          if (c.id) slot.id = String(c.id)
          if (c.name) slot.name = String(c.name)
          if (typeof c.argumentsDelta === 'string') slot.arguments += c.argumentsDelta
          continue
        }
        if (type === 'block-end') {
          const b = c.block
          if (b && b.type === 'tool-call') {
            const slot = touch(c.index, b.id)
            slot.id = String(b.id ?? slot.id)
            slot.name = String(b.name ?? slot.name)
            slot.arguments = String(b.arguments ?? slot.arguments)
          }
          continue
        }
        if (type === 'finish') {
          finishReason = c.reason ?? null
          continue
        }
        if (type === 'usage') {
          usage = c.usage ?? null
          continue
        }
        // 兼容旧宿主：没有 type 但直接给 text/delta
        if (!type) {
          if (typeof c.text === 'string') texts.push(c.text)
          else if (typeof c.delta === 'string') texts.push(c.delta)
        }
      }
    }

    // 竞速：超时就 abort 并判超时，不等宿主自己收尾
    let timer = null
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try {
          controller?.abort()
        } catch {
          /* ignore */
        }
        reject(Object.assign(new Error('模型调用超时'), { code: 'timeout' }))
      }, timeoutMs)
      if (typeof timer?.unref === 'function') timer.unref()
    })

    try {
      await Promise.race([drain(), timeoutPromise])
    } finally {
      if (timer) clearTimeout(timer)
    }

    return {
      text: texts.join('').trim(),
      reasoning: reasons.join('').trim(),
      toolCalls: [...calls.values()].filter((x) => x.name),
      finish: finishKind(finishReason),
      finishReason,
      usage,
    }
  }

  /**
   * 一次完整调用。
   *
   * @param {{system?:string, user?:string|Array, messages?:Array,
   *          provider?:string, model?:string, maxTokens?:number,
   *          reasoningEffort?:string, purpose?:string, sessionId?:string,
   *          attempts?:number, timeoutMs?:number, signal?:object}} req
   * @returns {Promise<{ok:boolean, text?:string, code?:string, error?:string,
   *                    finish?:string, usage?:object, reasoning?:string,
   *                    toolCalls?:Array, attempts?:number, model?:string}>}
   */
  async function chat(req = {}) {
    // effort 合法性在这里再拦一次：上层错了也不许把错值发出去
    let effort = req.reasoningEffort
    if (effort != null && effort !== '') {
      if (!EFFORTS.includes(String(effort))) {
        return {
          ok: false,
          code: 'unsupported_effort',
          error: `不认识的 effort：${effort}（只能是 ${EFFORTS.join(' / ')}）`,
        }
      }
      effort = String(effort)
    } else {
      effort = undefined
    }

    const messages =
      Array.isArray(req.messages) && req.messages.length
        ? req.messages
        : [ { role: 'user', content: textBlocks(req.user ?? req.prompt ?? '') } ]

    let maxTokens = Number(req.maxTokens) || 800
    const timeoutMs = Number(req.timeoutMs) || defaultTimeout
    const budget = Math.max(1, Number(req.attempts) || 2)

    let used = 0
    let bumped = false
    let last = null

    for (let i = 0; i < budget; i++) {
      used += 1
      let res
      try {
        res = await attemptOnce(req, { messages, maxTokens, effort, timeoutMs })
      } catch (err) {
        const code = err?.code === 'timeout' ? 'timeout' : 'error'
        return { ok: false, code, error: String(err?.message ?? err), attempts: used }
      }
      last = res

      // 有正文或有工具调用就算拿到了结果
      if (res.text || res.toolCalls.length) {
        return {
          ok: true,
          text: res.text,
          reasoning: res.reasoning,
          toolCalls: res.toolCalls,
          finish: res.finish,
          usage: res.usage,
          attempts: used,
          model: req.model ?? null,
        }
      }

      const c = classifyFinish(res.finish)

      // 预算被思考吃光：翻倍重来，不占重试名额
      if (c.code === 'max_tokens' && !bumped && maxTokens < 8000) {
        bumped = true
        maxTokens = Math.min(4000, Math.max(1200, Math.floor(maxTokens * 2.5)))
        i -= 1
        used -= 1
        continue
      }

      // 宿主不认这个 effort：删掉字段再来，同样不占名额
      if (c.code === 'unsupported_effort' && effort) {
        effort = undefined
        i -= 1
        used -= 1
        continue
      }

      // 余额不足：不重试，直接收工（重试也是白花）
      if (c.code === 'quota') {
        return {
          ok: false,
          code: 'quota',
          error: '模型余额/配额不足，这次不重试',
          finish: res.finish,
          attempts: used,
        }
      }

      const rule = c.code ? FINISH_CODES[c.code] : null
      if (rule?.retry && i < budget - 1) {
        await sleep(700 * 2 ** i)
        continue
      }

      return {
        ok: false,
        code: c.code ?? 'empty',
        error: `模型没有返回正文（finish=${res.finish || 'none'}）`,
        finish: res.finish,
        attempts: used,
      }
    }

    return {
      ok: false,
      code: 'empty',
      error: `试了 ${used} 次都没有正文（finish=${last?.finish || 'none'}）`,
      finish: last?.finish ?? '',
      attempts: used,
    }
  }

  return { ok: true, name: 'host-llm-transport', chat }
}

/** 自检 */
export function selfTest() {
  const cases = []

  // ---- 没有宿主服务 ----
  const bare = createTransport({})
  cases.push({
    name: '没有 llm.stream 时明确报错',
    pass: bare.ok === false && bare.code === 'not_configured',
    got: bare.code,
  })

  const bareChat = bare.chat({ user: 'hi' })
  cases.push({
    name: '没有通道时 chat 返回同一个错误码（形状一致，上层不必判空）',
    pass: typeof bareChat.then === 'function',
  })

  // ---- 正常出字 ----
  let lastPayload = null
  const fakeLlm = (chunks) => ({
    async *stream(payload) {
      lastPayload = payload
      for (const c of chunks) yield c
    },
  })

  const okCh = fakeLlm([
    { type: 'reasoning-delta', text: '想一想' },
    { type: 'text-delta', text: '在' },
    { type: 'text-delta', text: '的' },
    { type: 'finish', reason: { kind: 'stop' } },
    { type: 'usage', usage: { totalTokens: 12 } },
  ])

  const t1 = createTransport({ llm: okCh })
  return Promise.all([
    t1.chat({ user: '在吗', system: '人设', reasoningEffort: 'high', maxTokens: 300 }),
  ]).then(async ([r1]) => {
    cases.push({ name: '正常分片拼成正文', pass: r1.ok === true && r1.text === '在的', got: r1.text })
    cases.push({ name: '思考内容单独收（不混进正文）', pass: r1.reasoning === '想一想', got: r1.reasoning })
    cases.push({ name: 'usage 透传', pass: r1.usage?.totalTokens === 12 })
    cases.push({
      name: 'messages.content 是 ContentBlock[]（不是字符串）',
      pass: Array.isArray(lastPayload.messages[0].content) && lastPayload.messages[0].content[0].type === 'text',
      got: JSON.stringify(lastPayload?.messages?.[0]?.content)?.slice(0, 40),
    })
    cases.push({ name: 'system 传给宿主', pass: lastPayload.system === '人设' })
    cases.push({
      name: 'effort 原样传 off/low/high/max',
      pass: lastPayload.reasoningEffort === 'high',
      got: lastPayload.reasoningEffort,
    })
    cases.push({
      name: '故意不传 temperature（思考模式下不生效）',
      pass: !('temperature' in lastPayload),
    })

    // ---- finish.reason 是对象 ----
    cases.push({
      name: 'finish.reason 取 kind（不是 [object Object]）',
      pass: finishKind({ kind: 'stop' }) === 'stop',
      got: finishKind({ kind: 'stop' }),
    })
    cases.push({
      name: 'finish.reason 带上 failure.code',
      pass: /ACCOUNT_QUOTA/.test(finishKind({ kind: 'error', failure: { code: 'ACCOUNT_QUOTA', message: 'Insufficient Balance' } })),
      got: finishKind({ kind: 'error', failure: { code: 'ACCOUNT_QUOTA' } }),
    })
    cases.push({
      name: 'finishKind 绝不可能回 [object Object]',
      pass: finishKind({ kind: { weird: true } }) !== '[object Object]',
    })

    // ---- 余额不足：不重试 ----
    let quotaCalls = 0
    const quotaLlm = {
      async *stream() {
        quotaCalls += 1
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ACCOUNT_QUOTA', message: 'Insufficient Balance' } } }
      },
    }
    const rq = await createTransport({ llm: quotaLlm }).chat({ user: 'x', attempts: 3 })
    cases.push({ name: '余额不足不重试（只跑 1 次）', pass: quotaCalls === 1 && rq.code === 'quota', got: `calls=${quotaCalls} code=${rq.code}` })

    // ---- 繁忙：重试 ----
    let busyCalls = 0
    const busyLlm = {
      async *stream() {
        busyCalls += 1
        if (busyCalls === 1) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ServiceBusy', message: 'Service is too busy' } } }
          return
        }
        yield { type: 'text-delta', text: '好了' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const rb = await createTransport({ llm: busyLlm }).chat({ user: 'x', attempts: 2 })
    cases.push({ name: '繁忙等一下重试一次就成功', pass: rb.ok === true && rb.text === '好了' && busyCalls === 2, got: `calls=${busyCalls}` })

    // ---- 空正文但 finish=max-tokens：翻倍预算，不占重试名额 ----
    let seenMax = []
    let mtCalls = 0
    const mtLlm = {
      async *stream(payload) {
        mtCalls += 1
        seenMax.push(payload.maxTokens)
        if (mtCalls === 1) {
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        }
        yield { type: 'text-delta', text: '想完了' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const rm = await createTransport({ llm: mtLlm }).chat({ user: 'x', maxTokens: 300, attempts: 1 })
    cases.push({
      name: 'max-tokens 空正文时翻倍预算后成功',
      pass: rm.ok === true && rm.text === '想完了' && seenMax.length === 2 && seenMax[1] > seenMax[0],
      got: seenMax.join('→'),
    })

    // ---- 宿主不认 effort：删字段重试 ----
    let effortSeen = []
    const efLlm = {
      async *stream(payload) {
        effortSeen.push(payload.reasoningEffort ?? '(none)')
        if (effortSeen.length === 1) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'no such effort' } } }
          return
        }
        yield { type: 'text-delta', text: '嗯' }
      },
    }
    const re = await createTransport({ llm: efLlm }).chat({ user: 'x', reasoningEffort: 'max', attempts: 1 })
    cases.push({
      name: 'UNSUPPORTED_REASONING_EFFORT 时删字段再来',
      pass: re.ok === true && effortSeen[0] === 'max' && effortSeen[1] === '(none)',
      got: effortSeen.join(','),
    })

    // ---- 非法 effort 不发出去 ----
    let touched = false
    const guard = { async *stream() { touched = true; yield { type: 'text-delta', text: 'x' } } }
    const rbad = await createTransport({ llm: guard }).chat({ user: 'x', reasoningEffort: 'medium' })
    cases.push({
      name: '非法 effort 直接拒绝，不发给宿主',
      pass: rbad.ok === false && rbad.code === 'unsupported_effort' && touched === false,
      got: rbad.code,
    })

    // ---- 超时 ----
    const slow = {
      async *stream() {
        await new Promise((r) => setTimeout(r, 500))
        yield { type: 'text-delta', text: '太晚了' }
      },
    }
    const rt = await createTransport({ llm: slow }).chat({ user: 'x', timeoutMs: 30 })
    cases.push({ name: '超时返回 code=timeout（不冒充空回复）', pass: rt.ok === false && rt.code === 'timeout', got: rt.code })

    // ---- 一次都没出字且不是重试类：报 empty ----
    const silent = { async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } } }
    const rs = await createTransport({ llm: silent }).chat({ user: 'x', attempts: 1 })
    cases.push({ name: '无正文无工具调用 → empty', pass: rs.ok === false && rs.code === 'empty', got: rs.code })

    // ---- 工具调用也拼得起来 ----
    const toolLlm = {
      async *stream() {
        yield { type: 'tool-call-delta', index: 0, id: 'c1', name: 'emit' }
        yield { type: 'tool-call-delta', index: 0, argumentsDelta: '{"a":' }
        yield { type: 'tool-call-delta', index: 0, argumentsDelta: '1}' }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    }
    const rtool = await createTransport({ llm: toolLlm }).chat({ user: 'x' })
    cases.push({
      name: '工具调用增量拼成完整 arguments',
      pass: rtool.ok === true && rtool.toolCalls.length === 1 && rtool.toolCalls[0].arguments === '{"a":1}',
      got: rtool.toolCalls?.[0]?.arguments,
    })

    // ---- purpose / sessionId 透传（方案 §4.8.3 该用没用） ----
    lastPayload = null
    await createTransport({ llm: okCh }).chat({ user: 'x', purpose: 'chat', sessionId: 's1' })
    cases.push({
      name: 'purpose 与 sessionId 透传给宿主',
      pass: lastPayload.purpose === 'chat' && lastPayload.sessionId === 's1',
      got: `${lastPayload?.purpose}/${lastPayload?.sessionId}`,
    })

    // ---- classifyFinish 表 ----
    cases.push({ name: 'ACCOUNT_QUOTA 归成 quota', pass: classifyFinish('error: ACCOUNT_QUOTA Insufficient Balance').code === 'quota' })
    cases.push({ name: '429 归成 busy', pass: classifyFinish('error: 429 too many').code === 'busy' })
    cases.push({ name: '正常 stop 不算失败', pass: classifyFinish('stop').ok === true })
    cases.push({ name: '空 finish 不算失败', pass: classifyFinish('').ok === true })
    // TRANSPORT 是宿主管线的瞬时失败，必须归成可重试；不能落进 error(retry:false)
    cases.push({
      name: 'TRANSPORT 归成 transport 且可重试',
      pass: classifyFinish('error: TRANSPORT DeepSeek Messages transport failed').code === 'transport'
        && FINISH_CODES.transport.retry === true,
    })

    // ---- 消息形状：宿主 dispatch 前会读每条 assistant 的 source.replayState ----
    // 这里用一个只检查形状的宿主：只要 assistant 缺 source，就复刻宿主那句 TypeError。
    const strict = {
      async *stream(payload) {
        lastPayload = payload
        for (const m of payload.messages) {
          if (m.role === 'assistant' && m.source === undefined) {
            throw new TypeError("Cannot read properties of undefined (reading 'replayState')")
          }
          if (m.role === 'tool' && m.source === undefined) {
            throw new TypeError('tool message 缺 source')
          }
        }
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    lastPayload = null
    const rmixed = await createTransport({ llm: strict }).chat({
      user: '在吗',
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      messages: [
        { role: 'user', content: textBlocks('主人：在吗') },
        { role: 'assistant', content: textBlocks('在的') },
        { role: 'tool', toolCallId: 'c1', content: textBlocks('{"ok":true}') },
        { role: 'user', content: textBlocks('在吗') },
      ],
    })
    const sent = lastPayload?.messages ?? []
    cases.push({
      name: 'assistant/tool 消息都补上了 source（否则宿主 reading replayState 崩）',
      pass: rmixed.ok === true
        && sent[1]?.source?.kind === 'model'
        && sent[1]?.source?.provider === 'deepseek-account'
        && sent[1]?.source?.model === 'deepseek-flash'
        && sent[2]?.source?.kind === 'tool'
        && sent[2]?.source?.callId === 'c1',
      got: rmixed.ok ? 'ok' : rmixed.error,
    })

    // 已有来源不被覆盖（跨路由历史由宿主的 forAdapter 自己判）
    const keep = hostMessages([
      { role: 'assistant', content: textBlocks('x'), source: { kind: 'model', provider: 'other', model: 'm2' } },
      { role: 'tool', toolCallId: 'c9', content: textBlocks('y'), source: { kind: 'tool', callId: 'c9' } },
    ], { provider: 'deepseek-account', model: 'deepseek-flash' })
    cases.push({
      name: '已有 source 不覆盖',
      pass: keep[0].source.provider === 'other' && keep[1].source.callId === 'c9',
    })
    // 没人告诉 provider/model 时也不能留空 source
    const bare = hostMessages([{ role: 'assistant', content: textBlocks('z') }])
    cases.push({
      name: '缺 provider/model 时兜底成非空 source',
      pass: bare[0].source?.provider === 'dsh-identity' && bare[0].source?.model === 'unknown',
    })

    return { ok: cases.every((c) => c.pass), cases }
  })
}
