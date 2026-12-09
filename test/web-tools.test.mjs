// 联网工具回归（web_search / read_url）：工具清单、执行端走宿主 web、失败不假装。
// 跑法：node --test test/web-tools.test.mjs
import { createHarness } from './harness.js'
import * as abilities from '../capability/abilities.js'

const ok = []
const eq = (n, pass, got) => ok.push([n, !!pass, got])

const fakeWeb = {
  calls: [],
  async search(req) {
    this.calls.push(['search', req])
    return {
      content: '今天北京晴，25 度。',
      sources: [
        { title: '天气网', url: 'https://weather.test/bj', snippet: '北京今天晴 25 度' },
        { title: '备用', url: 'https://backup.test/bj' },
      ],
      truncated: false,
    }
  },
  async fetch(req) {
    this.calls.push(['fetch', req])
    if (req.url.includes('404')) return { url: req.url, statusCode: 404, body: { kind: 'text', content: 'not found' } }
    return {
      url: req.url,
      statusCode: 200,
      body: { kind: 'html', content: '<html><head><style>.x{}</style></head><body><h1>标题</h1><script>alert(1)</script><p>正文内容</p></body></html>' },
    }
  },
}

// ---- 1 工具定义与白名单 ----
eq('W1 上网工具在清单里', ['web_search', 'read_url'].every((n) => abilities.TOOL_NAMES.includes(n)), abilities.TOOL_NAMES)
eq('W2 白名单能放行两个上网工具', abilities.toolsFor(['web_search', 'read_url']).length === 2)
eq('W3 web_search 定义带 query 必填', abilities.TOOL_SPECS.web_search.parameters.required.includes('query'))
eq('W4 能力话术里有「上网」', /上网/.test(abilities.abilitiesText()))

// ---- 2 没有联网服务：明确失败，不编结果 ----
{
  const r = await abilities.runTool('web_search', { query: '今天天气' }, {})
  eq('W5 没联网服务 → ok:false', r.ok === false, r)
  eq('W6 失败原因说「没法上网」', /没法上网/.test(String(r.error)), r.error)
  const r2 = await abilities.runTool('web_search', {}, { web: () => fakeWeb })
  eq('W7 空查询词直接拒', r2.ok === false && /没给/.test(String(r2.error)), r2)
  const r3 = await abilities.runTool('read_url', { url: 'ftp://x' }, { web: () => fakeWeb })
  eq('W8 非 http(s) 链接拒', r3.ok === false && /http/.test(String(r3.error)), r3)
}

// ---- 3 执行端：搜索拼结果、读页去标签 ----
{
  const r = await abilities.runTool('web_search', { query: '北京天气', max: 2 }, { web: () => fakeWeb })
  eq('W9 搜索成功', r.ok === true, r)
  eq('W10 结果里有正文与来源链接', /今天北京晴/.test(r.text) && /weather\.test/.test(r.text), r.text)
  eq('W11 传给宿主 maxResults 钳在 8 内', fakeWeb.calls.at(-1)[1].maxResults === 2, fakeWeb.calls.at(-1))

  const rd = await abilities.runTool('read_url', { url: 'https://news.test/a' }, { web: () => fakeWeb })
  eq('W12 读页成功', rd.ok === true, rd)
  eq('W13 html 标签/脚本/样式被清掉', /正文内容/.test(rd.text) && !/<script|alert|\.x\{/.test(rd.text), rd.text)

  const bad = await abilities.runTool('read_url', { url: 'https://news.test/404' }, { web: () => fakeWeb })
  eq('W14 404 明确报打不开', bad.ok === false && /404/.test(String(bad.error)), bad)
}

// ---- 3b 宿主 search provider 没 key：退回抓搜索页，结果仍要能看 ----
{
  const bingHtml = `<ol id="b_results">
    <li class="b_algo"><h2><a href="https://a.test/x?a=1&amp;b=2">日元 兑 人民币</a></h2><div><p>1 日元约 0.0415 人民币&ensp;今日牌价</p></div></li>
    <li class="b_algo"><h2><a href="https://b.test/y">第二页</a></h2><div><p>备用结果</p></div></li>
  </ol>`
  const web = {
    calls: [],
    async search() {
      throw new Error('DeepSeek search has no API key for "DEEPSEEK_API_KEY"')
    },
    async fetch(req) {
      this.calls.push(['fetch', req])
      return { url: req.url, statusCode: 200, body: { kind: 'html', content: bingHtml } }
    },
  }
  const r = await abilities.runTool('web_search', { query: '日元 人民币', max: 3 }, { web })
  eq('W19 搜索 provider 缺 key 时用结果页兜底', r.ok === true && /0\.0415/.test(r.text), r)
  eq('W20 兜底结果保留链接且实体已解码', /a\.test\/x\?a=1&b=2/.test(r.text) && !/&ensp;/.test(r.text), r.text)
  eq('W21 兜底走的是宿主 fetch 而不是自己发 http', web.calls.length === 1 && web.calls[0][0] === 'fetch', web.calls)

  const emptyWeb = { async search() { throw new Error('no key') }, async fetch() { return { statusCode: 200, body: { kind: 'html', content: '<html><body>no results</body></html>' } } } }
  const bad = await abilities.runTool('web_search', { query: '随便搜搜' }, { web: emptyWeb })
  eq('W22 兜底也解析不出 → 说实话不编结果', bad.ok === false && /没搜成/.test(String(bad.error)), bad)
}

// ---- 4 全链路：模型要 web_search → 工具真跑 → 结果回给模型 ----
{
  const calls = []
  let round = 0
  const fakeLlm = {
    name: 'fake',
    async generate(o = {}) {
      calls.push(JSON.parse(JSON.stringify(o)))
      round += 1
      if (round === 1) {
        return { ok: true, data: { text: '', reasoning: '先搜一下', toolCalls: [{ id: 'c1', name: 'web_search', arguments: JSON.stringify({ query: '北京天气' }) }] } }
      }
      return { ok: true, data: { text: '北京今天晴，25 度。', reasoning: '', toolCalls: [] } }
    },
  }

  const h = await createHarness({ llm: fakeLlm })
  try {
    const mind = await import('../core/mind.js')
    const web = { ...fakeWeb, calls: [] }
    mind.install({ web: () => web })
    const cfg = {
      llm: { allowedTools: ['web_search', 'read_url'], timeoutMs: 5000 },
      scope: { enforce: false },
      roles: { owners: [] },
    }
    const r = await mind.handle(
      { id: 'ev-web-1', scope: 'group:web1', source: 'chat', text: '帮我搜一下北京天气', who: 'u1', at: 1, channel: 'fake', mentionsMe: true },
      { cfg, llm: fakeLlm, now: 1 },
    )
    const replyText = String(r?.data?.text ?? r?.data?.reply?.text ?? '')
    eq('W15 最终拿到回复', r?.ok === true && /晴/.test(replyText), r)
    eq('W16 第一次模型调用带上网工具', (calls[0]?.tools ?? []).some((t) => t.name === 'web_search'), calls[0]?.tools)

    const m2 = calls[1]?.messages ?? []
    const toolMsg = m2.find((x) => x.role === 'tool')
    const toolText = String(toolMsg?.content?.[0]?.text ?? '')
    eq('W17 工具结果按 toolCallId 回给模型', toolMsg?.toolCallId === 'c1' && /25 度/.test(toolText), toolMsg)
    eq('W18 工具真调了宿主 web.search', web.calls[0]?.[0] === 'search' && web.calls[0][1].query === '北京天气', web.calls[0])
  } finally {
    await h.cleanup()
  }
}

console.log('=== 联网工具（web_search / read_url）测试 ===')
let fail = 0
for (const [n, pass, got] of ok) {
  console.log((pass ? '\u2705 ' : '\u274c ') + n + (pass ? '' : '   got=' + JSON.stringify(got)))
  if (!pass) fail++
}
console.log(fail ? '失败 ' + fail : '全部通过')
process.exit(fail ? 1 : 0)
