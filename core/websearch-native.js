/**
 * DeepSeek 官方「全家桶」服务端联网（Messages API）。
 *
 * 为什么需要它：
 *   宿主的 web 服务依赖 providers 里的 search provider，日志里已经出现
 *   「DeepSeek search has no API key」——要么配 API key，要么按路由换成账号服务端搜索。
 *   这条线直接打官方 Messages 端点，声明 deepseek_web_search / deepseek_read_url
 *   两个**服务端工具**（搜索、抓网页都在服务端完成，客户端不执行任何工具），
 *   凭证用宿主的 DeepSeek 账号（ctx.get('deepseekAccount').resolveToken）。
 *
 * 两条官方规则（2026-12 文档）：
 *   1. 服务端工具与客户端工具（function call）互斥，不能同一次请求里混用；
 *      所以这里只发服务端工具，不挂她的记忆/画画工具。
 *   2. 服务端工具不计费，按 token 计费；结果块只用于展示，回传时保留 kind/signature。
 *      我们自己不保存 server 块（搜索结果不入库），只取「正文 + 来源」给她用。
 *
 * 本模块不碰网络以外的状态：输入 query/url，输出 {ok,text,sources} 或 {ok:false,code,error}。
 */

export const DEFAULT_ENDPOINT = 'https://api.deepseek.com/anthropic/v1/messages'

const SEARCH_PROMPT = (query, max) =>
  `帮我上网查一下：${query}\n\n` +
  `要求：只依据检索到的网页回答，回答控制在 300 字以内，按要点写；` +
  `末尾列出最多 ${max} 条用到的来源（标题 + 链接），一条一行。`

const READ_PROMPT = (url) =>
  `请打开这个链接并读一下：${url}\n\n` +
  `要求：用 300 字以内说清它讲了什么，保留标题和几个关键事实；不要编造页面上没有的内容。`

/** 拼一次「联网搜索」的请求体（纯函数，给测试用） */
export function buildSearchBody({ query, max = 5, model = 'deepseek-flash', system, maxTokens = 900 } = {}) {
  return {
    model,
    max_tokens: maxTokens,
    ...(system ? { system } : {}),
    // 一次声明两个服务端工具：搜索 + 读链接（读用户给的 URL 用得到）
    tools: [
      { type: 'deepseek_web_search', name: 'deepseek_web_search' },
      { type: 'deepseek_read_url', name: 'deepseek_read_url' },
    ],
    messages: [{ role: 'user', content: SEARCH_PROMPT(String(query ?? '').trim(), max) }],
  }
}

/** 拼一次「读链接」的请求体（纯函数） */
export function buildReadBody({ url, model = 'deepseek-flash', system, maxTokens = 900 } = {}) {
  return {
    model,
    max_tokens: maxTokens,
    ...(system ? { system } : {}),
    tools: [
      { type: 'deepseek_web_search', name: 'deepseek_web_search' },
      { type: 'deepseek_read_url', name: 'deepseek_read_url' },
    ],
    messages: [{ role: 'user', content: READ_PROMPT(String(url ?? '').trim()) }],
  }
}

/**
 * 从 Messages 返回体里取「正文 + 来源」。
 * 兼容：text 块（带 citations）、web_search_tool_result、web_fetch_tool_result。
 */
export function parseNativeResponse(payload) {
  const content = Array.isArray(payload?.content) ? payload.content : []
  const texts = []
  const sources = []
  const seen = new Set()
  let fetchTitle = null
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      texts.push(block.text.trim())
    }
    if (block.type === 'text' && Array.isArray(block.citations)) {
      for (const c of block.citations) {
        if (c?.url && !seen.has(c.url)) {
          seen.add(c.url)
          sources.push({ url: String(c.url), title: c.title ? String(c.title) : '' })
        }
      }
    }
    if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      for (const r of block.content) {
        if (r?.type === 'web_search_result' && r.url && !seen.has(r.url)) {
          seen.add(r.url)
          sources.push({ url: String(r.url), title: r.title ? String(r.title) : '', snippet: r.snippet ? String(r.snippet) : '' })
        }
      }
    }
    if (block.type === 'web_fetch_tool_result') {
      const ok = block?.content?.type === 'web_fetch_result'
      if (ok) {
        const t = block?.content?.content?.title
        if (t) fetchTitle = String(t)
      } else {
        const code = block?.content?.error_code ?? 'unavailable'
        sources.push({ error: String(code) })
      }
    }
  }
  const stop = String(payload?.stop_reason ?? '')
  return { text: texts.join('\n\n').slice(0, 4000), sources, fetchTitle, stopReason: stop }
}

/** 取凭证：宿主 DeepSeek 账号服务只认推理 origin，别的 origin 返回 undefined */
async function resolveToken(account, endpoint) {
  try {
    const acc = typeof account === 'function' ? await account() : account
    if (!acc || typeof acc.resolveToken !== 'function') return null
    const token = await acc.resolveToken(endpoint)
    return token ? String(token) : null
  } catch {
    return null
  }
}

/**
 * @param {object} opts
 * @param {Function|object} opts.account  宿主 deepseekAccount（或取它的函数）
 * @param {Function} [opts.fetchImpl]
 * @param {string} [opts.endpoint]
 * @param {number} [opts.timeoutMs]
 */
export function createNativeWeb({ account, fetchImpl = globalThis.fetch, endpoint = DEFAULT_ENDPOINT, model = 'deepseek-flash', timeoutMs = 45000 } = {}) {
  async function post(body) {
    const token = await resolveToken(account, endpoint)
    if (!token) return { ok: false, code: 'no_credential', error: '没有可用的 DeepSeek 账号凭证（没登录账号或这个地址不给用）' }
    if (typeof fetchImpl !== 'function') return { ok: false, code: 'no_fetch', error: '运行时没有 fetch' }
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), timeoutMs)
    try {
      const resp = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': token,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: ctl.signal,
      })
      const raw = await resp.text().catch(() => '')
      if (!resp.ok) {
        let msg = raw.slice(0, 200)
        try {
          msg = JSON.parse(raw)?.error?.message ?? msg
        } catch {}
        return { ok: false, code: `http_${resp.status}`, error: String(msg || `HTTP ${resp.status}`).slice(0, 200) }
      }
      let payload = null
      try {
        payload = JSON.parse(raw)
      } catch {
        return { ok: false, code: 'bad_json', error: '返回的不是 JSON' }
      }
      if (payload?.type === 'error') {
        return { ok: false, code: 'api_error', error: String(payload?.error?.message ?? '官方接口报错').slice(0, 200) }
      }
      const parsed = parseNativeResponse(payload)
      if (!parsed.text && !parsed.sources.length) return { ok: false, code: 'empty', error: '官方接口没返回内容' }
      return { ok: true, ...parsed, usage: payload?.usage ?? null }
    } catch (err) {
      const aborted = err?.name === 'AbortError'
      return { ok: false, code: aborted ? 'timeout' : 'network', error: aborted ? `联网超时（${Math.round(timeoutMs / 1000)}s）` : String(err?.message ?? err).slice(0, 160) }
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    async search(query, { max = 5, system } = {}) {
      const q = String(query ?? '').trim()
      if (!q) return { ok: false, code: 'bad_args', error: '没给要搜什么' }
      const r = await post(buildSearchBody({ query: q, max, model, system }))
      if (!r.ok) return r
      return { ok: true, text: format(r, q), sources: r.sources.slice(0, max) }
    },
    async readUrl(url, { system } = {}) {
      const u = String(url ?? '').trim()
      if (!/^https?:\/\//i.test(u)) return { ok: false, code: 'bad_args', error: '要 http(s) 开头的链接' }
      const r = await post(buildReadBody({ url: u, model, system }))
      if (!r.ok) return r
      const head = r.fetchTitle ? `《${r.fetchTitle}》\n` : ''
      return { ok: true, text: (`${head}${r.text || '（读到了，但没提炼出正文）'}`).slice(0, 4000), sources: r.sources }
    },
  }
}

/** 把正文和来源拼成一段可读的结果 */
function format(r, query) {
  const lines = []
  if (r.text) lines.push(r.text)
  if (r.sources.length) {
    lines.push('来源：')
    r.sources.slice(0, 8).forEach((s, i) => {
      const title = s.title || s.url
      lines.push(`${i + 1}. ${title}${s.url && s.url !== title ? ` — ${s.url}` : ''}`)
    })
  }
  return (lines.join('\n') || `搜了「${query}」，没找到像样的结果。`).slice(0, 3000)
}
