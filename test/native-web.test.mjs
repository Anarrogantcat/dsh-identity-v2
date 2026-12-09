// 官方服务端联网回归（core/websearch-native.js）：
// 服务端工具声明、返回体解析、凭证、失败不编结果，以及 abilities 的「官方→宿主」回退顺序。
// 跑法：node --test test/native-web.test.mjs
import {
  buildSearchBody,
  buildReadBody,
  parseNativeResponse,
  createNativeWeb,
  DEFAULT_ENDPOINT,
} from '../core/websearch-native.js'
import * as abilities from '../capability/abilities.js'

const ok = []
const eq = (n, pass, got) => ok.push([n, !!pass, got])

const account = { resolveToken: async (url) => (url === DEFAULT_ENDPOINT ? 'sk-test-token' : undefined) }

// ---- 1 请求体：只声明服务端工具，不与客户端工具混用 ----
{
  const b = buildSearchBody({ query: 'DeepSeek V4.1 更新', max: 3, model: 'deepseek-flash' })
  eq('N1 搜索体声明两个服务端工具', b.tools.map((t) => t.type).join() === 'deepseek_web_search,deepseek_read_url', b.tools)
  eq('N2 服务端工具带 name 且不带 input_schema', b.tools.every((t) => t.name && !t.input_schema))
  eq('N3 没有客户端 function 工具', !b.tools.some((t) => t.type === 'custom' || t.input_schema))
  eq('N4 查询词进最后一条 user 消息', /DeepSeek V4\.1/.test(b.messages.at(-1).content) && b.messages.at(-1).role === 'user')
  eq('N5 模型名可覆盖', buildSearchBody({ query: 'x', model: 'm2' }).model === 'm2')
  const rb = buildReadBody({ url: 'https://example.com/' })
  eq('N6 读链接体带着 URL', /https:\/\/example\.com/.test(rb.messages.at(-1).content) && rb.tools.length === 2)
}

// ---- 2 返回体解析：正文、引用、搜索结果、抓取失败 ----
{
  const payload = {
    type: 'message',
    stop_reason: 'end_turn',
    content: [
      { type: 'server_tool_use', id: 's1', name: 'deepseek_web_search', input: { action: 'search', queries: ['q'] }, kind: 'search' },
      {
        type: 'web_search_tool_result',
        tool_use_id: 's1',
        content: [
          { type: 'web_search_result', title: '新闻A', url: 'https://a.test/1', snippet: '摘要A' },
          { type: 'web_search_result', title: '新闻A', url: 'https://a.test/1', snippet: '重复' },
        ],
        kind: 'search',
      },
      { type: 'text', text: '答案第一段。', citations: [{ type: 'web_search_result_location', url: 'https://a.test/1', title: '新闻A' }] },
      { type: 'text', text: '答案第二段。' },
    ],
  }
  const r = parseNativeResponse(payload)
  eq('N7 正文两段拼起来', r.text.includes('答案第一段') && r.text.includes('答案第二段'), r.text)
  eq('N8 来源去重（同 URL 只一次）', r.sources.filter((s) => s.url === 'https://a.test/1').length === 1, r.sources)
  eq('N9 引用也算来源', r.sources.some((s) => s.url === 'https://a.test/1'))
  eq('N10 stop_reason 透出', r.stopReason === 'end_turn')

  const fail = parseNativeResponse({
    content: [{ type: 'web_fetch_tool_result', tool_use_id: 's2', content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_allowed' }, kind: 'read_link' }],
  })
  eq('N11 抓取失败记错误码', fail.sources.some((s) => s.error === 'url_not_allowed'), fail.sources)
}

// ---- 3 请求发送：凭证、头、超时/HTTP 错误 ----
{
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          type: 'message',
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [
            { type: 'text', text: '冰岛人口约 39.4 万。', citations: [{ url: 'https://stats.test/is' }] },
            { type: 'web_search_tool_result', tool_use_id: 's1', content: [{ type: 'web_search_result', title: 'Stats', url: 'https://stats.test/is' }] },
          ],
        }),
    }
  }
  const w = createNativeWeb({ account, fetchImpl: fakeFetch })
  const r = await w.search('冰岛人口', { max: 4 })
  eq('N12 走官方 Messages 端点', calls[0].url === DEFAULT_ENDPOINT, calls[0].url)
  eq('N13 带 x-api-key 与 anthropic-version', calls[0].init.headers['x-api-key'] === 'sk-test-token' && !!calls[0].init.headers['anthropic-version'], calls[0].init.headers)
  eq('N14 搜索成功返回正文+来源', r.ok === true && /39\.4/.test(r.text) && r.sources.length >= 1, r)
  eq('N15 请求体是服务端工具、无客户端工具', calls[0].body.tools.every((t) => t.type.startsWith('deepseek_')))

  const rdCalls = []
  const rd = createNativeWeb({
    account,
    fetchImpl: async (url, init) => {
      rdCalls.push(JSON.parse(init.body))
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            content: [
              { type: 'web_fetch_tool_result', tool_use_id: 's9', content: { type: 'web_fetch_result', url: 'https://ex.test/', content: { type: 'document', title: '示例页' } }, kind: 'read_link', signature: 'sig' },
              { type: 'text', text: '这一页讲的是示例域名。' },
            ],
          }),
      }
    },
  })
  const rr = await rd.readUrl('https://ex.test/')
  eq('N16 读链接返回标题+正文', rr.ok === true && rr.text.includes('示例页') && /示例域名/.test(rr.text), rr)
  eq('N17 读链接体没有客户端工具', rdCalls[0].tools.every((t) => t.type.startsWith('deepseek_')))
}

// ---- 4 凭证与错误：拿不到 token / HTTP 400 都不假装成功 ----
{
  const w = createNativeWeb({ account: { resolveToken: async () => undefined }, fetchImpl: async () => ({ ok: true, text: async () => '{}' }) })
  const r = await w.search('x')
  eq('N18 没凭证 → no_credential', r.ok === false && r.code === 'no_credential', r)

  const w2 = createNativeWeb({
    account,
    fetchImpl: async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: { message: 'model not found' } }) }),
  })
  const r2 = await w2.search('x')
  eq('N19 HTTP 400 → 透出官方报错', r2.ok === false && r2.code === 'http_400' && /model not found/.test(r2.error), r2)

  const w3 = createNativeWeb({ account, fetchImpl: async () => { const e = new Error('boom'); throw e } })
  const r3 = await w3.search('x')
  eq('N20 网络异常 → network', r3.ok === false && r3.code === 'network', r3)
}

// ---- 5 abilities 回退顺序：官方先、宿主兜底、两边失败都报 ----
{
  const nativeCalls = []
  const fakeNative = {
    async search(q) {
      nativeCalls.push(q)
      return { ok: true, text: '官方搜索答案' }
    },
    async readUrl(u) {
      nativeCalls.push(u)
      return { ok: true, text: '官方读链接答案' }
    },
  }
  const r = await abilities.runTool('web_search', { query: '今天新闻' }, { webNative: () => fakeNative })
  eq('N21 官方可用时用官方', r.ok === true && /官方搜索答案/.test(r.text), r)
  eq('N22 官方拿不到时不再调宿主（没宿主）', nativeCalls[0] === '今天新闻')

  const brokenNative = { async search() { return { ok: false, code: 'no_credential', error: '没凭证' } }, async readUrl() { return { ok: false, code: 'no_credential', error: '没凭证' } } }
  const hostWeb = { async search() { return { content: '宿主搜索结果', sources: [] } }, async fetch() { return { statusCode: 200, body: { kind: 'text', content: '宿主读页正文' } } } }
  const r2 = await abilities.runTool('web_search', { query: 'q' }, { webNative: () => brokenNative, web: () => hostWeb })
  eq('N23 官方没凭证 → 回退宿主并成功', r2.ok === true && /宿主搜索结果/.test(r2.text), r2)

  const r3 = await abilities.runTool('web_search', { query: 'q' }, { webNative: () => brokenNative })
  eq('N24 两边都没有 → 失败且带官方原因', r3.ok === false && /没凭证/.test(r3.error), r3)

  const r4 = await abilities.runTool('read_url', { url: 'https://a.test/' }, { webNative: () => brokenNative, web: () => hostWeb })
  eq('N25 读链接同样回退宿主', r4.ok === true && /宿主读页正文/.test(r4.text), r4)
}

// ---- 汇总 ----
const failed = ok.filter(([, pass]) => !pass)
for (const [name, pass, got] of ok) console.log(`${pass ? '✅' : '❌'} ${name}${pass ? '' : ` → ${JSON.stringify(got)}`}`)
console.log(failed.length ? `\n${failed.length} 条不过` : `\n全部通过`)
if (failed.length) process.exitCode = 1
