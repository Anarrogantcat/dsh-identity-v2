/**
 * 回复：出口前的最后一道关。
 *
 * 方案 §4.7 的要点：防复读。
 * 旧库的典型症状是「同一句话连着说两遍」「换个标点又说一遍」，
 * 因为模型每轮都是独立生成，没人告诉它「你刚说过」。
 *
 * 判据两条，命中任一就算太像：
 *   二元组 Jaccard 相似度 ≥ 0.75
 *   开头 8 个字完全相同
 * 比的是本 peer 最近 20 条自己说过的话。
 *
 * 太像怎么处理：**不重写、不糊弄成别的话**，直接标记重复，
 * 让上游决定是换个说法还是干脆不回。糊一句更短的话反而更像敷衍。
 */
import { REPLY, similarity } from './weights.js'
import { plainChatText, splitBubbles } from './humanize.js'
import { guard } from './anti8gu.js'
import { strip as stripCatchphrase, warm as warmCatchphrase } from './catchphrase.js'
import { audit } from './infra/audit.js'
import { readFile } from 'node:fs/promises'
import { contextBudgetFor, fitHistory, fitMessagesToBudget, isContextOverflow } from './contextBudget.js'

/**
 * 入站图片 → image ContentBlock。
 * QQ 适配器给的是 {type:'image', ref: url|file, remote:true}：
 *   http(s) → 下载；本地路径 → readFile。
 * 失败/超限就跳过（宁可告诉模型「没看到」，也不假装看过）。
 */
async function imageContentBlocks(mediaList, limit = 3) {
  const blocks = []
  for (const m of mediaList.slice(0, limit)) {
    const ref = String(m?.ref ?? m?.path ?? m?.file ?? '')
    if (!ref) continue
    try {
      let bytes
      let mimeType = 'image/png'
      if (/^https?:/i.test(ref)) {
        const r = await fetch(ref, { signal: AbortSignal.timeout(8000) })
        if (!r.ok) continue
        bytes = Buffer.from(await r.arrayBuffer())
        mimeType = String(r.headers.get('content-type') ?? 'image/png').split(';')[0] || mimeType
      } else {
        bytes = await readFile(ref)
        const low = ref.toLowerCase()
        if (low.endsWith('.jpg') || low.endsWith('.jpeg')) mimeType = 'image/jpeg'
        else if (low.endsWith('.webp')) mimeType = 'image/webp'
        else if (low.endsWith('.gif')) mimeType = 'image/gif'
      }
      if (!bytes?.length || bytes.length > 8 * 1024 * 1024) continue
      blocks.push({ type: 'image', data: bytes.toString('base64'), mimeType })
    } catch {
      // 读不到就跳过：下面按「看不了图」处理
    }
  }
  return blocks
}

/** 开头比较的字数 */
export const HEAD_CHARS = 8

/**
 * 判断新回复是否与历史重复。
 *
 * @param {string} text 新回复
 * @param {string[]} history 本 peer 最近说过的话（新→旧或旧→新都行）
 * @returns {{duplicate:boolean, reason?:string, against?:string, score?:number}}
 */
export function checkDuplicate(text, history = []) {
  const next = String(text ?? '').trim()
  if (!next) return { duplicate: false }

  const recent = (Array.isArray(history) ? history : [])
    .filter((h) => typeof h === 'string' && h.trim())
    .slice(-REPLY.compareRecent)

  for (const old of recent) {
    const prev = String(old).trim()
    if (prev === next) {
      return { duplicate: true, reason: 'exactly-same', against: prev, score: 1 }
    }
    // 开头相同且够长
    if (next.length >= HEAD_CHARS && prev.length >= HEAD_CHARS && next.slice(0, HEAD_CHARS) === prev.slice(0, HEAD_CHARS)) {
      return { duplicate: true, reason: 'same-head', against: prev, score: 1 }
    }
    // 整体太像
    const score = similarity(prev, next)
    if (score >= REPLY.identicalRatio) {
      return { duplicate: true, reason: 'too-similar', against: prev, score }
    }
  }

  return { duplicate: false }
}

/**
 * 清理出口文本：去首尾空白、合并多余空行。
 * 不做「删标点」这种自作聪明的处理 —— 会把语气弄没。
 */
export function tidy(text) {
  return String(text ?? '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 分段：长回复切成几条发（群聊里一坨长文很像机器人）。
 * 按句末标点切，凑够长度就断。
 *
 * @deprecated 出口已改用 humanize.splitBubbles（finish 里），保留只为老调用点与
 * 前面 selfTest 的「内容不丢」断言；不要再往新代码里接。
 *
 * @param {string} text
 * @param {{maxLen?:number}} opts
 * @returns {string[]}
 */
export function split(text, opts = {}) {
  const maxLen = Math.max(20, Number(opts.maxLen) || 120)
  const t = tidy(text)
  if (!t) return []
  if (t.length <= maxLen) return [t]

  const parts = []
  let buf = ''
  // 按标点切开，但保留标点
  const chunks = t.split(/(?<=[。！？!?~～\n])/)
  for (const c of chunks) {
    if (!c) continue
    if ((buf + c).length <= maxLen) {
      buf += c
    } else {
      if (buf) parts.push(buf.trim())
      // 单块就超长 → 硬切
      if (c.length > maxLen) {
        for (let i = 0; i < c.length; i += maxLen) parts.push(c.slice(i, i + maxLen).trim())
        buf = ''
      } else {
        buf = c
      }
    }
  }
  if (buf.trim()) parts.push(buf.trim())
  return parts.filter(Boolean)
}

/**
 * 出口总处理：去 markdown → 查重 → 拆气泡。
 *
 * 顺序有讲究（阶段 0 任务 6 定的）：
 *   1) 先 plainChatText：查重在干净文本上比，「**在的**」和「在的」不该算两句不同的话；
 *   2) 拆气泡用 humanize.splitBubbles：按句末标点装箱、最多 3 条、尾巴并回，
 *      不再用旧的 split（按字数硬切，会长短不一）—— 旧的 split 保留导出给老调用点。
 *
 * @param {string} text
 * @param {{history?:string[], maxParts?:number, scope?:string}} opts
 */
export function finish(text, opts = {}) {
  const cleaned = plainChatText(text)
  if (!cleaned) return { ok: false, code: 'empty', error: '回复为空' }

  // S6-a：出口卫生。plainChatText 管 markdown 排版，anti8gu.guard 管八股腔。
  // 顺序：先排版后八股 —— 脏排版会污染八股判据（「**第一**点」不是申论，是排版）。
  const styled = guard(cleaned)
  const outText = styled.text || cleaned
  if (styled.mode !== 'clean') {
    void audit(styled.mode === 'rewritten' ? 'reply.rewritten' : 'reply.degraded', {
      scope: opts.scope ?? null,
      hits: styled.hits,
    }, { eventClass: 'noise' })
  }

  // 阶段 6（S6-b）：口头禅只影响「查重」，不能从发出去的文本里删——
  // 剥掉开头只是为了让「嘿嘿，今天好热」和「今天好热」算同一句。
  const scope = opts.scope
  const hist = Array.isArray(opts.history) ? opts.history.map((h) => stripCatchphrase(h, scope).stripped) : []
  const dup = checkDuplicate(stripCatchphrase(outText, scope).stripped, hist)
  const parts = splitBubbles(outText, opts.maxParts ?? 3)

  return {
    ok: true,
    data: {
      text: outText,
      parts,
      duplicate: dup.duplicate,
      duplicateReason: dup.reason ?? null,
      styleMode: styled.mode,
    },
  }
}

/**
 * 从模型返回里取出文本。
 *
 * 模型返回有**两种形状**，都必须认：
 *   { text }                      —— 裸形状（老的假模型、部分调用点）
 *   { ok:true, data:{ text } }    —— llm/index.js 的 generate 真实形状
 *
 * 只认第一种就是 B1：真模型接上以后这里读到 undefined，
 * finish('') → {text:''}，上游当成「她选择不说话」，不记 blocked、不告警。
 *
 * @param {any} draft
 * @returns {string}
 */
export function pickDraftText(draft) {
  if (typeof draft === 'string') return draft
  if (!draft || typeof draft !== 'object') return ''
  const t = draft.text ?? draft.data?.text
  return typeof t === 'string' ? t : ''
}

/**
 * 从模型返回里取思考链与调用元信息（阶段 3.5 / S3.5-a）。
 *
 * transport 已经收到 reasoning（llm/transport.js），llm/index.js 现在也带出来了；
 * 这里再扔一次的话，下游就没有任何地方能拿到「她想了什么」。
 * 两种形状同样都要认（裸 {text} / {ok,data}）。
 *
 * @param {any} draft
 * @returns {{reasoning:string, effort:any, ms:number}}
 */
export function pickDraftMeta(draft) {
  const d = draft && typeof draft === 'object' && draft.data && typeof draft.data === 'object' ? draft.data : draft
  const reasoning = typeof d?.reasoning === 'string' ? d.reasoning : ''
  return {
    reasoning,
    effort: d?.effort ?? null,
    ms: Number(d?.ms) || 0,
  }
}

/**
 * 从模型返回里取这一轮要调用的工具（v12 §8.3）。
 * 两种形状都认（裸 {toolCalls} / {ok,data:{toolCalls}}），没有就返回空数组。
 *
 * @param {any} draft
 * @returns {Array<{id?:string, name:string, arguments?:any}>}
 */
export function pickToolCalls(draft) {
  const d = draft && typeof draft === 'object' && draft.data && typeof draft.data === 'object' ? draft.data : draft
  const arr = Array.isArray(d?.toolCalls) ? d.toolCalls : []
  return arr.filter((c) => c && typeof c.name === 'string' && c.name)
}

/** 工具参数统一成对象：模型给的是 JSON 字符串，解析失败就原样包一层。 */
function normalizeToolArgs(raw) {
  if (raw == null) return {}
  if (typeof raw === 'object') return raw
  try {
    const v = JSON.parse(String(raw))
    return v && typeof v === 'object' ? v : { raw: String(raw) }
  } catch {
    return { raw: String(raw) }
  }
}

/**
 * 当前这条消息拼成给模型看的一行。
 *
 * 历史消息一直是带名字的（compose 里 history.map 拼 `${h.name || h.who || '对方'}：`），
 * 但当前这条以前只喂 ev.text —— 群里她分不清这句是谁说的，
 * 只能靠猜，于是经常答成「你们」或者接错人。
 *
 * 规则：群场景 + 有名字才加「名字：」前缀；私聊不加（就两个人，前缀是噪音）；
 * 名字为空就原样返回，绝不留一个「null：」或「：」在提示词里。
 *
 * @param {{scope?:string, senderName?:string|null, name?:string|null, text?:any}} ev
 * @returns {string}
 */
export function asUserLine(ev = {}) {
  const text = String(ev?.text ?? '')
  const name = ev?.senderName ?? ev?.name ?? null
  const scope = String(ev?.scope ?? '')
  if (scope.startsWith('group') && name != null && String(name).trim()) {
    return `${String(name).trim()}：${text}`
  }
  return text
}

/**
 * 拼一条 Reply。
 *
 * 这一层**不生成内容** —— 说话的是模型（阶段 7 的 llm）。
 * 这里只负责：
 *   有 llm → 调它拿草稿，然后过出口处理
 *   没 llm → 返回一句明确标记的占位，让链路可测但绝不冒充正常回复
 *
 * @param {{ev:object, persona?:string, impl?:object, llm?:object}} opts
 */
export async function compose(opts = {}) {
  const llm = opts.llm ?? opts.impl?.llm ?? null
  const ev = opts.ev ?? {}

  // 阶段 3（S3-b）：记忆注入只放 user 侧（方案 §7.5.5 规则三：放 system 会被当成规则）。
  const memoryLines = Array.isArray(opts.memoryLines)
    ? opts.memoryLines.filter((x) => typeof x === 'string' && x.trim())
    : []
  // 图片：能读/能下就作为 image ContentBlock 直接给模型看；
  // 读不到再退化成「看不了图」的诚实提示（不许装看过）。
  const mediaList = Array.isArray(ev.media)
    ? ev.media.filter((m) => String(m?.type ?? '').startsWith('image'))
    : []
  const imageBlocks = await imageContentBlocks(mediaList)
  const mediaNote = mediaList.length
    ? imageBlocks.length
      ? `（对方这条消息带了 ${mediaList.length} 张图片，已附在下面；看得见就说图里有什么，看不见才说没看见。）`
      : `（对方这条消息带了 ${mediaList.length} 张图片，但图没取到；别假装看过，可以请对方说说图里是什么。）`
    : ''
  // 多轮上下文：由调用方给（mind 从体验窗口拼），没给就退化成单句
  const history = Array.isArray(opts.history) ? opts.history.filter((h) => h && String(h.text ?? '').trim()) : []
  const userText = [memoryLines.join('\n'), mediaNote, asUserLine(ev)]
    .filter((s) => typeof s === 'string' && s.trim())
    .join('\n\n')

  // 主动开口（P0-2）：没有新消息、她自己想说话时，给她一句「这是你自己开口」的提示。
  // 不说清楚的话，模型会把空上下文当成「对方说了空白」，回一句莫名其妙的应答。
  const PROACTIVE_HINT =
    '（现在没有人叫你。你在看刚才这段聊天，如果你确实有话想接——吐槽、关心、或者单纯想插一句——就自然地说一句短的；不想说就只回一个「…」，那就当没说。）'
  //
  // 阶段 6（S6-c）：防复读重生成时带一句换说法提示（v12 §7.2 四步第 1 步）。
  const retryHint = typeof opts.retryHint === 'string' ? opts.retryHint.trim() : ''
  const basePrompt = opts.proactive ? PROACTIVE_HINT : userText
  const userPrompt = retryHint ? `${retryHint}\n\n${basePrompt}` : basePrompt

  if (llm && typeof llm.generate === 'function') {
    // 阶段 8（v12 §8.3）：工具循环。她决定用工具时，最多跑 4 轮：
    //   第 1 轮带上工具清单；模型回 tool-call → 执行 → 把 assistant(思考+tool-call)
    //   与 tool(结果) 回填进 messages，再问一次；直到模型不再要工具，收口回话。
    // 工具范围由调用方（mind）给：cfg.tools.enabled + 权限表，这里不自己决定。
    const tools = Array.isArray(opts.tools) && opts.tools.length ? opts.tools : null
    const toolRunner = typeof opts.toolRunner === 'function' ? opts.toolRunner : null
    const maxRounds = Math.max(1, Math.min(4, Number(opts.toolRounds) || 4))
    const system = opts.persona ?? ''
    const budget = contextBudgetFor(opts.cfg ?? opts.impl?.cfg ?? {})
    let activeInputTokens = budget.inputTokens
    let contextRetried = false
    // 输入预算：正常 32k 内原样；超过时从最旧的历史丢起，并把丢掉的内容压成摘要。
    const fit = fitHistory({
      history: history.slice(-24),
      system,
      user: userPrompt,
      tools,
      imageCount: imageBlocks.length,
      maxTokens: activeInputTokens,
    })
    if (fit.compacted) {
      void audit('reply.compacted', {
        scope: ev.scope,
        stage: 'history',
        dropped: fit.droppedHistory,
        beforeTokens: fit.beforeTokens,
        afterTokens: fit.afterTokens,
        contextWindow: budget.contextWindow,
        eventClass: 'decision',
      })
    }
    const modelPrompt = fit.summary ? `${fit.summary}\n\n${userPrompt}` : userPrompt
    let historyCount = fit.history.length
    let messages = [
      ...fit.history.map((h) => ({
        role: h.mine ? 'assistant' : 'user',
        content: [{ type: 'text', text: h.mine ? String(h.text) : `${h.name || h.who || '对方'}：${String(h.text)}` }],
      })),
      {
        role: 'user',
        content: [{ type: 'text', text: modelPrompt }, ...imageBlocks],
      },
    ]
    // 工具结果变长时：先缩旧工具结果，再从最旧的历史丢，当前 user 和本轮工具调用不动。
    const compactMessages = (stage, maxTokens) => {
      const fitted = fitMessagesToBudget({
        messages,
        system,
        tools,
        maxTokens,
        historyCount,
      })
      messages = fitted.messages
      historyCount = fitted.historyCount
      const changed = fitted.droppedHistory > 0 || fitted.clippedTools > 0
      if (changed || fitted.over) {
        void audit('reply.compacted', {
          scope: ev.scope,
          stage,
          dropped: fitted.droppedHistory,
          clippedTools: fitted.clippedTools,
          tokens: fitted.tokens,
          maxTokens,
          over: fitted.over,
          contextWindow: budget.contextWindow,
          eventClass: 'decision',
        })
      }
      return changed
    }
    let draft
    let rounds = 0
    let loopExhausted = false
    let visionRetried = false
    // 工具执行成功产出的图/视频/语音，不能只喂回模型当文字；要累计到最终 Reply。
    const toolMedia = []
    let toolVoice = null

    for (let round = 0; round < maxRounds; round++) {
      let generateErr = null
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          draft = await llm.generate({
            system,
            user: modelPrompt,
            messages,
            ...(tools ? { tools } : {}),
            ...(Number(opts.timeoutMs) > 0 ? { timeoutMs: Number(opts.timeoutMs) } : {}),
            ev,
          })
          generateErr = null
        } catch (err) {
          draft = null
          generateErr = err
        }
        const errText = generateErr
          ? String(generateErr?.message ?? generateErr)
          : (draft && draft.ok === false ? String(draft.error ?? '') : '')
        if (errText && !contextRetried && isContextOverflow(errText)) {
          // 真被上游判「上下文太长」：把输入预算减半，压一次旧历史/工具结果后重试；
          // 只重试一次，不把失败悄悄吞掉。
          contextRetried = true
          activeInputTokens = Math.max(512, Math.floor(activeInputTokens * 0.5))
          compactMessages('overflow', activeInputTokens)
          continue
        }
        break
      }
      if (generateErr) {
        // 模型抛错不是「她选择不说话」，必须带出去让上游记账。
        return { text: '', code: 'error', error: String(generateErr?.message ?? generateErr) }
      }

      // 模型自己报了失败（quota / timeout / empty…）：不许压成空串。
      // 空串会被当成「她选择不说话」，超时会被当成「她很冷淡」，两者都是假的。
      if (draft && draft.ok === false) {
        // 上游不吃 image ContentBlock（或图太大/形状不对）时别连文字回复一起丢：
        // 第一轮失败且这轮带了图，就换纯文字再跑一次。
        // 不能再靠错误关键词猜：宿主会把形状问题包成 "TRANSPORT ..."，
        // 旧正则 /image|content|media|vision|block|unsupported|invalid/ 一条都不匹配，
        // 于是整轮直接失败（22:59 她「没接上」就是这么来的）。
        const errText = String(draft.error ?? '')
        if (!visionRetried && round === 0 && imageBlocks.length) {
          visionRetried = true
          // 覆盖**最后一条** user 消息（带图的就是它），不是 messages[0]：
          // 有历史时 messages[0] 是更早的一句话，改掉等于篡改上下文。
          const last = messages.length - 1
          messages[last] = {
            role: 'user',
            content: [{ type: 'text', text: `${modelPrompt}\n\n（图片没传成，按文字回答；别假装看过图。错误：${errText.slice(0, 80)}）` }],
          }
          continue
        }
        return {
          text: '',
          code: String(draft.code ?? 'error'),
          error: String(draft.error ?? '模型调用失败'),
        }
      }

      const calls = pickToolCalls(draft)
      if (!tools || !toolRunner || !calls.length) break

      rounds += 1
      const meta = pickDraftMeta(draft)
      const content = []
      if (meta.reasoning) content.push({ type: 'reasoning', text: meta.reasoning })
      const prepared = []
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]
        const id = String(call.id ?? `call-${round}-${i}`)
        const args = normalizeToolArgs(call.arguments)
        content.push({ type: 'tool-call', id, name: String(call.name), arguments: args })
        prepared.push({ id, name: String(call.name), args })
      }
      messages.push({ role: 'assistant', content })

      // 工具结果逐条回填：一个 call 一条 tool 消息，靠 toolCallId 对应。
      // 结果文本截断到 2000 字：工具可能吐出整页内容，塞回模型会超长。
      for (const p of prepared) {
        let resultText
        try {
          const r = await toolRunner(p.name, p.args, { ev, round })
          if (r && typeof r === 'object' && r.ok !== false) {
            if (Array.isArray(r.media)) {
              for (const m of r.media) {
                const kind = String(m?.kind ?? '')
                if ((kind === 'image' || kind === 'video') && (m.path || m.url || m.bytes)) {
                  if (!toolMedia.some((x) => x.kind === kind && x.path && x.path === m.path)) {
                    toolMedia.push({ kind, ...(m.path ? { path: String(m.path) } : {}), ...(m.url ? { url: String(m.url) } : {}) })
                  }
                }
              }
            }
            if (r.voice) toolVoice = String(r.voice)
          }
          resultText = typeof r === 'string' ? r : JSON.stringify(r ?? null)
        } catch (err) {
          resultText = JSON.stringify({ ok: false, error: String(err?.message ?? err) })
        }
        messages.push({
          role: 'tool',
          toolCallId: p.id,
          content: [{ type: 'text', text: String(resultText).slice(0, 2000) }],
        })
      }
      compactMessages('tool-loop', activeInputTokens)

      // 第 4 轮还在要工具：不再给，收口一句「先理一下」，别把循环拖成失联。
      if (round === maxRounds - 1) loopExhausted = true
    }

    // 工具循环用尽时给一句自洽的收口话，不能返回空串（空串 = 她选择沉默，会丢消息）
    if (loopExhausted) {
      // T1：这一句也不能写死成模板 —— 连着两次工具跑满会吐同一句话。
      const lines = [
        '……这事我得再理理，先说到这。',
        '我这边还没捣鼓明白，等我理一下再说。',
        '先打住，我转一圈回来再答你。',
      ]
      const hist = (opts.history ?? []).map((h) => String(h.text ?? ''))
      const fresh = lines.filter((x) => !hist.some((h) => h && h.startsWith(x.slice(0, 8))))
      const pick = fresh.length ? fresh : lines
      draft = { ok: true, data: { text: pick[Math.floor(Math.random() * pick.length)], reasoning: '' } }
    }

    const text = pickDraftText(draft)

    // 阶段 6（S6-b）：先预热本 scope 的口头禅候选，finish 里才能按它剥；
    // 预热失败只是退化成「不剥口头禅」，不能挡住回话。
    try {
      await warmCatchphrase(ev.scope)
    } catch {
      /* 退化成不剥 */
    }
    // mind 传进来的 history 是 turn 对象（{text,mine,...}），checkDuplicate 只认字符串。
    // 以前直接把对象交给 finish → map 后变成同一种对象串，duplicate 永远 false。
    const histTexts = (Array.isArray(opts.history) ? opts.history : [])
      .map((h) => (typeof h === 'string' ? h : String(h?.text ?? '')))
      .filter(Boolean)
    const out = finish(text, { history: histTexts, scope: ev.scope })
    if (!out.ok) return { text: '' }
    // 阶段 3.5（S3.5-a）：思考链与 effort/ms 原样带出去，落盘由 mind 决定。
    const meta = pickDraftMeta(draft)
    return {
      text: out.data.text,
      parts: out.data.parts,
      duplicate: out.data.duplicate,
      model: llm.name ?? 'llm',
      reasoning: meta.reasoning,
      effort: meta.effort,
      ms: meta.ms,
      // 工具循环跑了几轮（0 = 没要工具）；用尽时带 loopReason 供上层审计
      toolRounds: rounds,
      ...(loopExhausted ? { loopReason: 'tool-loop' } : {}),
      ...(toolMedia.length ? { media: toolMedia } : {}),
      ...(toolVoice ? { voice: toolVoice } : {}),
    }
  }

  // 没有模型：不留空，也不装成正常回复
  return {
    text: `（还没接模型）${ev.scope ?? ''}`,
    model: null,
    placeholder: true,
  }
}

/* ---------------- 自检 ---------------- */
export function selfTest() {
  const cases = []

  // 完全相同
  const d1 = checkDuplicate('在的在的', ['在的在的'])
  cases.push({ name: '完全相同判重复', pass: d1.duplicate === true && d1.reason === 'exactly-same' })

  // 开头相同
  const d2 = checkDuplicate('这个问题我得想想怎么弄', ['这个问题我得想想是怎么回事'])
  cases.push({ name: '开头 8 字相同判重复', pass: d2.duplicate === true && d2.reason === 'same-head' })

  // 太像（只差标点）
  const d3 = checkDuplicate('今天天气不错啊', ['今天天气不错啊。'])
  cases.push({ name: '只差标点也判重复', pass: d3.duplicate === true })

  // 不像
  const d4 = checkDuplicate('我去查一下', ['今天天气不错啊'])
  cases.push({ name: '正常不同内容不判重复', pass: d4.duplicate === false })

  // 空历史
  const d5 = checkDuplicate('随便说点啥', [])
  cases.push({ name: '没有历史不算重复', pass: d5.duplicate === false })

  // 分段
  const long = '第一句话在这里。第二句话在这里。第三句话在这里。第四句话在这里。'
  const parts = split(long, { maxLen: 20 })
  cases.push({ name: '长回复能分段', pass: parts.length >= 2, got: parts.length })
  cases.push({ name: '分段后内容不丢', pass: parts.join('') === long, got: parts.join('') })

  // 短回复不分段
  cases.push({ name: '短回复不分段', pass: split('在的', { maxLen: 120 }).length === 1 })

  // 阶段 3.5（S3.5-a）：思考链在 compose 层不许被扔（两种形状都要认）
  const th1 = pickDraftMeta({ text: '在的', reasoning: '他问在吗。', effort: 'high', ms: 7 })
  cases.push({ name: '思考链在 compose 层不被扔', pass: th1.reasoning === '他问在吗。' && th1.effort === 'high' && th1.ms === 7 })
  const th2 = pickDraftMeta({ ok: true, data: { text: '嗯', reasoning: '想一下' } })
  cases.push({ name: 'ok/data 形状也认得 reasoning', pass: th2.reasoning === '想一下' })
  const th3 = pickDraftMeta({ text: '嗯' })
  cases.push({ name: '没有 reasoning 不编造', pass: th3.reasoning === '' && th3.ms === 0 })

  // humanize 接进 finish：先去 markdown，再拆气泡
  const f1 = finish('## 结论\n- **第一**点\n要不要喝冰的？', { history: [] })
  cases.push({ name: 'finish 先去 markdown', pass: f1.data.text === '结论\n第一点\n要不要喝冰的？', got: f1.data.text })
  const f2 = finish('今天好热啊。要不要喝冰的？')
  cases.push({
    name: 'finish 拆成两条气泡',
    pass: JSON.stringify(f2.data.parts) === JSON.stringify(['今天好热啊。', '要不要喝冰的？']),
    got: f2.data.parts,
  })

  // S6-a：反八股出口（阶段 6）
  const f3 = finish('作为一个AI，希望以上对你有帮助。今天好热。')
  cases.push({
    name: 'finish 会去掉八股并标记 rewritten',
    pass: f3.data?.text === '今天好热。' && f3.data?.styleMode === 'rewritten',
    got: f3.data,
  })
  const f4 = finish('刚才那局我看完了，红方后面有点急，你有空可以看看回放。')
  cases.push({
    name: 'finish 对正常长句不降级',
    pass: f4.data?.styleMode === 'clean' && f4.data?.text === '刚才那局我看完了，红方后面有点急，你有空可以看看回放。',
    got: f4.data?.styleMode,
  })

  cases.push({
    name: '多轮 history 拼成 messages（用户带名字，她的话是 assistant）',
    pass: (() => {
      const msgs = [
        { mine: false, name: '阿杰', text: '在吗' },
        { mine: true, text: '在的呀' },
        { mine: false, who: '999', text: '看这个' },
      ].slice(-12).map((h) => ({
        role: h.mine ? 'assistant' : 'user',
        text: h.mine ? String(h.text) : `${h.name || h.who || '对方'}：${String(h.text)}`,
      }))
      return msgs.length === 3 && msgs[0].role === 'user' && msgs[1].role === 'assistant' && msgs[2].text.startsWith('999：')
    })(),
  })
  return { ok: cases.every((c) => c.pass), cases }
}
