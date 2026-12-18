/**
 * 插件侧的上下文预算。
 *
 * 模型上下文不是条数：24 条历史 × 每句 500 字，加上人设、记忆、工具清单和
 * 工具结果，遇到窗口小的模型仍可能超。这里用保守的字符估算做软预算：
 *   - 正常时不动任何内容；
 *   - 超预算时从最旧的历史开始丢，并压成一行摘要塞回当前 user 提示；
 *   - 工具循环继续变长时，再压旧工具结果 / 丢旧历史；
 *   - 真收到 context-overflow 错误时，reply.js 会把预算减半再重试。
 *
 * 没有模型 tokenizer 可用，所以中文按 1 字 ≈ 1 token、英文按 3~4 字符/token；
 * 宁可略早修剪，也不要把请求打到模型后才报「上下文太长」。
 */

export const DEFAULT_CONTEXT_WINDOW = 32000
export const IMAGE_TOKEN_ESTIMATE = 768
export const MAX_TOOL_RESULT_CHARS = 2000

const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/

/** 保守估算一段文本的 token 数。 */
export function estimateTextTokens(text) {
  const s = String(text ?? '')
  if (!s) return 0
  let n = 0
  for (const ch of s) {
    if (/\s/.test(ch)) n += 0.15
    else if (CJK_RE.test(ch)) n += 1
    else n += 0.3
  }
  return Math.ceil(n)
}

function estimateBlockTokens(block) {
  if (!block) return 0
  if (typeof block === 'string') return estimateTextTokens(block)
  if (block.type === 'image') return IMAGE_TOKEN_ESTIMATE
  if (typeof block.text === 'string') return estimateTextTokens(block.text)
  if (block.arguments !== undefined) {
    try { return estimateTextTokens(JSON.stringify(block.arguments)) } catch { return 20 }
  }
  return estimateTextTokens(JSON.stringify(block))
}

export function estimateToolsTokens(tools) {
  if (!Array.isArray(tools) || !tools.length) return 0
  try { return estimateTextTokens(JSON.stringify(tools)) } catch { return 0 }
}

export function estimateMessageTokens(m) {
  if (!m || typeof m !== 'object') return 0
  let n = 6
  if (typeof m.content === 'string') n += estimateTextTokens(m.content)
  else if (Array.isArray(m.content)) for (const b of m.content) n += estimateBlockTokens(b)
  return n
}

export function estimateMessagesTokens(messages, { system = '', tools = null } = {}) {
  let n = 12 + estimateTextTokens(system) + estimateToolsTokens(tools)
  for (const m of Array.isArray(messages) ? messages : []) n += estimateMessageTokens(m)
  return n
}

/** 从插件配置算输入预算；`llm.contextWindow` 可选（token），否则保守按 32k。 */
export function contextBudgetFor(cfg = {}) {
  const raw = Number(cfg?.llm?.contextWindow ?? cfg?.llm?.context_window)
  const contextWindow = Number.isFinite(raw) && raw >= 512 ? Math.floor(raw) : DEFAULT_CONTEXT_WINDOW
  const out = Math.max(Number(cfg?.llm?.maxTokens) || 800, 400)
  const outputReserve = Math.min(out, Math.max(128, Math.floor(contextWindow * 0.25)))
  return {
    contextWindow,
    outputReserve,
    inputTokens: Math.max(256, contextWindow - outputReserve),
  }
}

/** 按估算 token 截断文本（不切坏代理对）。 */
export function truncateToTokens(text, maxTokens) {
  const s = String(text ?? '')
  if (maxTokens <= 0 || !s) return ''
  if (estimateTextTokens(s) <= maxTokens) return s
  const chars = Array.from(s)
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTextTokens(chars.slice(0, mid).join('')) <= maxTokens) lo = mid
    else hi = mid - 1
  }
  return chars.slice(0, lo).join('')
}

function asHistoryMessage(h) {
  return {
    role: h?.mine ? 'assistant' : 'user',
    content: [{
      type: 'text',
      text: h?.mine ? String(h.text ?? '') : `${h?.name || h?.who || '对方'}：${String(h.text ?? '')}`,
    }],
  }
}

function summaryFor(dropped) {
  if (!dropped.length) return ''
  const lines = dropped.slice(-8).map((t) => {
    const who = t?.mine ? '我' : String(t?.name || t?.who || '有人').slice(0, 12)
    const text = String(t?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 34)
    return `${who}：${text}`
  })
  return `【更早对话已自动压缩，共 ${dropped.length} 条；下面只是摘要】${lines.join('；').slice(-320)}`
}

/** 只处理 history → 保留最近能放下的若干条，并把丢掉的内容压成摘要。 */
export function fitHistory({
  history = [],
  system = '',
  user = '',
  tools = null,
  imageCount = 0,
  maxTokens = DEFAULT_CONTEXT_WINDOW,
} = {}) {
  const turns = (Array.isArray(history) ? history : [])
    .filter((h) => h && String(h.text ?? '').trim())
  const fixed = 12
    + estimateTextTokens(system)
    + estimateTextTokens(user)
    + estimateToolsTokens(tools)
    + Math.max(0, Number(imageCount) || 0) * IMAGE_TOKEN_ESTIMATE
    + 8
  const historyCost = (arr) => arr.reduce((n, h) => n + estimateMessageTokens(asHistoryMessage(h)), 0)
  const summaryCost = (s) => (s ? estimateMessageTokens({ role: 'user', content: [{ type: 'text', text: s }] }) : 0)
  const beforeTokens = fixed + historyCost(turns)
  const kept = turns.slice()
  const dropped = []
  while (kept.length && fixed + historyCost(kept) + summaryCost(summaryFor(dropped)) > maxTokens) {
    dropped.push(kept.shift())
  }
  let summary = summaryFor(dropped)
  if (summary && fixed + historyCost(kept) + summaryCost(summary) > maxTokens) {
    const room = Math.max(0, maxTokens - fixed - historyCost(kept) - 8)
    summary = truncateToTokens(summary, room)
  }
  const afterTokens = fixed + historyCost(kept) + summaryCost(summary)
  return {
    history: kept,
    droppedHistory: dropped.length,
    summary,
    beforeTokens,
    afterTokens,
    compacted: dropped.length > 0,
  }
}

function clampToolMessage(m, maxChars) {
  if (!m || m.role !== 'tool' || !Array.isArray(m.content)) return false
  let changed = false
  const content = m.content.map((b) => {
    if (b && b.type === 'text' && typeof b.text === 'string' && b.text.length > maxChars) {
      changed = true
      return { ...b, text: `${b.text.slice(0, maxChars)}…` }
    }
    return b
  })
  if (changed) m.content = content
  return changed
}

/**
 * 针对已经拼好的 messages 做保底修剪（工具循环每轮调用）：
 * 先截旧的 tool 结果，再从最旧的普通历史消息开始丢；当前 user 永远保留。
 */
export function fitMessagesToBudget({
  messages = [],
  system = '',
  tools = null,
  maxTokens = DEFAULT_CONTEXT_WINDOW,
  historyCount = messages.length,
} = {}) {
  const out = messages.map((m) => ({
    ...m,
    ...(Array.isArray(m?.content) ? { content: m.content.map((b) => (b && typeof b === 'object' ? { ...b } : b)) } : {}),
  }))
  let hc = Math.max(0, Math.min(out.length, Number(historyCount) || 0))
  let droppedHistory = 0
  let clippedTools = 0
  const tokensNow = () => estimateMessagesTokens(out, { system, tools })
  let tokens = tokensNow()
  if (tokens <= maxTokens) return { messages: out, historyCount: hc, droppedHistory, clippedTools, tokens, over: false }
  // 1) tool 结果先 1200 → 600 → 240 字逐级截（从最旧的结果开始）
  for (const cap of [1200, 600, 240]) {
    if (tokens <= maxTokens) break
    for (const m of out) {
      if (tokens <= maxTokens) break
      if (clampToolMessage(m, cap)) {
        clippedTools++
        tokens = tokensNow()
      }
    }
  }
  // 2) 再丢最旧的历史消息（不会动当前 user / 本轮 tool 调用）
  while (tokens > maxTokens && hc > 0) {
    out.shift()
    hc--
    droppedHistory++
    tokens = tokensNow()
  }
  return { messages: out, historyCount: hc, droppedHistory, clippedTools, tokens, over: tokens > maxTokens }
}

/** 识别上游的上下文超限错误（不同 host 包装方式不一，只看关键特征）。 */
export function isContextOverflow(err) {
  const s = typeof err === 'string'
    ? err
    : [err?.code, err?.error, err?.message, err?.reason].filter(Boolean).join(' ')
  return /(context[ _-]?(length|window|limit)|context_length_exceeded|maximum context|too many tokens|prompt is too long|input.*too long|token.*(limit|exceeded)|exceed.*context|context.*exceed|上下文.{0,6}(过长|超限|太长|超出)|(超出|超过).{0,6}(上下文|token)|token.{0,6}(超限|超出))/i.test(s)
}
