// 2026-12-15 主人拍板：画图默认只认指令（command），保留 auto 开关；
// 补齐原来只在自然语言里命中的分支入口，并同步帮助卡。
// 本文件覆盖：触发模式、指令路由、带图缺图提示、持久画图历史、上下文压缩与帮助卡一致性。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHarness } from './harness.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const llmRequests = []
const h = await createHarness({
  llm: {
    name: 'capture-llm',
    async generate(req) {
      llmRequests.push(req)
      return { ok: true, data: { text: '嗯，我听着。', reasoning: '', toolCalls: [] } }
    },
  },
})
const mind = await import('../core/mind.js')
const commands = await import('../core/commands.js')
const registry = await import('../core/registry.js')
const drawMode = await import('../core/drawMode.js')
const proactive = await import('../core/proactive.js')
const drawRecent = await import('../core/drawRecent.js')
const drawHistory = await import('../core/drawHistory.js')
const drawCapability = await import('../capability/draw.js')
const { capabilityEntries } = await import('../capability/builtin.js')
const reply = await import('../core/reply.js')
const budget = await import('../core/contextBudget.js')
const { drain } = await import('../core/infra/writequeue.js')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms = 4000) {
  const t0 = Date.now()
  while (!fn() && Date.now() - t0 < ms) await sleep(50)
  return fn()
}

after(async () => {
  drawRecent.clearDraws()
  await h.cleanup()
})

test('默认配置是 command；非法值收紧，auto 可显式恢复', () => {
  assert.equal(h.cfg.draw.mode, 'command')
  assert.equal(drawMode.drawModeOf(h.cfg), 'command')
  assert.equal(drawMode.drawModeOf({ draw: { mode: 'command' } }), 'command')
  assert.equal(drawMode.drawModeOf({ draw: { mode: 'auto' } }), 'auto')
  assert.equal(drawMode.drawModeOf({ draw: { mode: 'garbage' } }), 'command')
  const tools = drawMode.effectiveAllowedTools(h.cfg)
  assert.equal(tools.includes('draw_image'), false)
  assert.equal(tools.includes('speak'), true)
  const autoTools = drawMode.effectiveAllowedTools({ draw: { mode: 'auto' }, llm: h.cfg.llm })
  assert.equal(autoTools.includes('draw_image'), true)
  assert.equal(drawMode.selfTest().ok, true)
})

test('command 模式下：主人普通说「画猫」只聊天，模型工具清单里也没有 draw_image', async () => {
  llmRequests.length = 0
  let drawCalls = 0
  const drawStub = async () => {
    drawCalls += 1
    return { ok: true, data: { saved: { path: 'D:/tmp/should-not-draw.png' } } }
  }
  const ev = {
    id: 'ev-mode-chat',
    scope: 'group:mode-chat',
    source: 'chat',
    channel: 'fake',
    who: 'u-mode',
    senderName: '测试员',
    text: '画一只戴围巾的橘猫',
    mentionsMe: true,
    toMe: true,
    at: Date.now(),
  }
  const r = await mind.handle(ev, { cfg: structuredClone(h.cfg), draw: drawStub, deliver: async () => ({ ok: true }), now: Date.now() })
  await sleep(120)
  assert.equal(r.ok, true)
  assert.equal(drawCalls, 0, 'command 模式自然语言不能触发出图')
  assert.ok(llmRequests.length >= 1, '应继续走普通聊天')
  const req = llmRequests.at(-1)
  assert.ok(Array.isArray(req.messages))
  assert.equal((req.tools ?? []).some((t) => (t.name ?? t.function?.name) === 'draw_image'), false)
})

test('auto 模式仍保留自然语言画图（旧行为不丢）', async () => {
  const autoCfg = structuredClone(h.cfg)
  autoCfg.draw.mode = 'auto'
  autoCfg.presence = { ...(autoCfg.presence ?? {}), enabled: false }
  autoCfg.proactive = { ...(autoCfg.proactive ?? {}), enabled: false }
  let got = null
  const drawStub = async (o) => {
    got = o
    return {
      ok: true,
      data: {
        images: [{ path: 'D:/tmp/auto-mode.png', source: 'file' }],
        saved: { files: ['D:/tmp/auto-mode.png'], path: 'D:/tmp/auto-mode.png' },
        ms: 1,
        seed: 1,
        branch: 'fast',
      },
    }
  }
  await mind.handle(
    {
      id: 'ev-mode-auto', scope: 'dm:u-auto', source: 'chat', channel: 'fake', who: 'u-auto',
      text: '画一只戴围巾的橘猫', mentionsMe: true, at: Date.now(),
    },
    { cfg: autoCfg, draw: drawStub, deliver: async () => ({ ok: true }), now: Date.now() },
  )
  await waitFor(() => got)
  assert.ok(got, 'auto 模式自然语言应触发 draw')
  assert.match(String(got.text), /橘猫/)
})

test('command 模式主动自画/夜间自画被关掉；auto 仍能通过原条件', async () => {
  const now = new Date(2026, 11, 19, 12, 0, 0).getTime()
  const base = {
    draw: { mode: 'command', enabled: true },
    llm: { allowedTools: ['draw_image'] },
    proactive: { enabled: true, silenceMinutes: 1, cooldownMinutes: 1, chance: 1, minTurns: 2, drawChance: 1, drawMaxPerDay: 5 },
  }
  const st = { lastEventAt: now - 60000, drawDay: '2000-1-1', drawN: 0 }
  assert.equal(proactive.selfDrawWanted({ cfg: base, st, now, rng: () => 0 }).reason, 'command-only')
  assert.equal(proactive.nightDrawWanted({ cfg: base, st, now }).reason, 'command-only')
  const auto = { ...base, draw: { ...base.draw, mode: 'auto' } }
  assert.equal(proactive.selfDrawWanted({ cfg: auto, st, now, rng: () => 0 }).ok, true)

  let drawCalls = 0
  const r = await mind.handle(
    {
      id: 'ev-selfdraw-command', scope: 'group:mode-self', source: 'chat', channel: 'fake', who: 'u-self',
      text: '画点什么', selfDraw: true, proactive: true, at: Date.now(),
    },
    {
      cfg: structuredClone(h.cfg),
      draw: async () => { drawCalls += 1; return { ok: true, data: {} } },
      deliver: async () => ({ ok: true }),
      now: Date.now(),
    },
  )
  assert.equal(r.ok, true)
  assert.equal(r.data, null, 'command 模式下路由层塞进来的 selfDraw 也不该出图')
  assert.equal(drawCalls, 0)
})

test('所有补齐的画图指令把正确分支和正文交给能力层；别名同样生效', async () => {
  const original = registry.getCapability('画')
  const seen = []
  registry.registerCapability({
    id: '画',
    timeoutMs: 1000,
    run: async ({ params }) => {
      seen.push(params)
      return { ok: true, data: { say: '画好了。', saved: { path: 'D:/tmp/command-stub.png' } } }
    },
  })
  const cases = [
    ['图生图', 'img2img', '图生图 测试正文'],
    ['参考图', 'reference', '测试正文'],
    ['改图', 'edit', '测试正文'],
    ['姿势', 'pose', '测试正文'],
    ['深度', 'depth', '测试正文'],
    ['动漫', 'anime', '测试正文'],
    ['快动漫', 'animeFast', '测试正文'],
    ['精修', 'fine', '测试正文'],
    ['双人', 'duo', '测试正文'],
    ['双人精修', 'duoFine', '测试正文'],
    ['场景', 'scene', '测试正文'],
    ['海报', 'qwen', '测试正文'],
    ['快画', 'fast', '测试正文'],
    ['省显存', 'fastNvfp4', '测试正文'],
    ['img2img', 'img2img', '图生图 测试正文'],
    ['编辑', 'edit', '测试正文'],
    ['动作', 'pose', '测试正文'],
    ['景深', 'depth', '测试正文'],
    ['二次元', 'anime', '测试正文'],
    ['高清', 'fine', '测试正文'],
    ['草稿', 'fast', '测试正文'],
  ]
  try {
    for (const [name, branch, expectedText] of cases) {
      seen.length = 0
      const r = await commands.dispatch({
        ev: { text: `#${name} 测试正文`, scope: 'group:cmd-route', who: 'u-route' },
        cfg: h.cfg,
      })
      assert.equal(r.handled, true, name)
      assert.equal(r.ok, true, `${name}: ${r.say ?? r.code ?? ''}`)
      assert.equal(seen.length, 1, `${name} 应调用一次画图能力`)
      assert.equal(seen[0].branch, branch, name)
      assert.equal(seen[0].text, expectedText, name)
      assert.equal(seen[0].ev.scope, 'group:cmd-route', name)
      assert.equal(r.media?.[0]?.ref, 'D:/tmp/command-stub.png', name)
    }
    for (const alias of ['出片', '电影感']) {
      seen.length = 0
      const r = await commands.dispatch({
        ev: { text: `#${alias} 海边的猫`, scope: 'group:cmd-route', who: 'u-route' },
        cfg: h.cfg,
      })
      assert.equal(r.ok, true, alias)
      assert.equal(seen[0].text, '出片 海边的猫', '别名不能丢掉成片关键词')
      assert.equal(drawCapability.branchFromText(seen[0].text), 'fine')
    }
    seen.length = 0
    await commands.dispatch({ ev: { text: '#画 测试正文', scope: 'group:cmd-route', who: 'u-route' }, cfg: h.cfg })
    assert.equal(seen[0].branch, null)
    assert.equal(seen[0].text, '测试正文')

    drawRecent.clearDraws()
    drawRecent.rememberDraw('group:cmd-redraw', { text: '一只动漫少女', target: 'none', branch: 'anime', at: Date.now() })
    seen.length = 0
    const rr = await commands.dispatch({
      ev: { text: '#重画 把背景换成夜景，人物不变', scope: 'group:cmd-redraw', who: 'u-route' },
      cfg: h.cfg,
    })
    assert.equal(rr.ok, true)
    assert.equal(seen[0].branch, 'anime')
    assert.equal(seen[0].text, '一只动漫少女，把背景换成夜景，人物不变')
  } finally {
    drawRecent.clearDraws()
    if (original) registry.registerCapability(original)
    else registry.unregisterCapability('画')
  }
})

test('带图指令没带图时直说要补什么，不再显示「未知原因」', async () => {
  // harness 不注册内置能力；这条走真的 builtin「画」入口（应在任何 ComfyUI 调用前就报缺图）。
  const builtinDraw = capabilityEntries().find((x) => x.id === '画')
  registry.registerCapability(builtinDraw)
  const cases = [
    ['#改图 去掉背景里的路人', 'need_media_edit', /原图/],
    ['#姿势 让她坐在窗边', 'need_media_pose', /参考图/],
    ['#深度 换成雨夜街道', 'need_media_depth', /参考图/],
    ['#图生图 改成水彩风', 'need_media_img2img', /参考图/],
    ['#参考图 白色连衣裙', 'need_media_reference', /参考图/],
  ]
  try {
    for (const [text, code, hint] of cases) {
      const r = await commands.dispatch({
        ev: { text, scope: 'group:cmd-no-media', who: 'u-no-media', scene: 'group' },
        cfg: structuredClone(h.cfg),
      })
      assert.equal(r.ok, false, text)
      assert.equal(r.code, code, text)
      assert.match(String(r.say), hint, text)
      assert.doesNotMatch(String(r.say), /未知原因/, text)
    }
  } finally {
    registry.unregisterCapability('画')
  }
})

test('持久画图历史：并发不丢、按会话隔离、倒序编号、重启回填与 6 小时过期', async () => {
  drawRecent.clearDraws()
  const scope = 'group:history-unit'
  const base = Date.now() - 1000
  await Promise.all(Array.from({ length: 12 }, (_, i) => drawHistory.recordDraw({
    at: base + i,
    scope,
    request: `画图请求${i}`,
    prompt: `最终提示词${i}`,
    path: `D:/tmp/history-${i}.png`,
    seed: 9000 + i,
    branch: i === 11 ? 'anime' : 'fast',
    source: 'test',
  })))
  await drain()
  const list = await drawHistory.history({ scope, limit: 5 })
  assert.equal(list.items.length, 5)
  assert.equal(list.count, 12)
  assert.equal(list.items[0].request, '画图请求11', '最新一条排最前')
  assert.equal(list.items[0].branch, 'anime')
  const one = await drawHistory.history({ scope, index: 1 })
  assert.equal(one.item.request, '画图请求11')
  const oldest = await drawHistory.history({ scope, index: 12 })
  assert.equal(oldest.item.request, '画图请求0')
  const missing = await drawHistory.history({ scope, index: 13 })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'not_found')
  assert.equal((await drawHistory.history({ scope: 'dm:other' })).items.length, 0)
  assert.match(drawHistory.formatHistory({ item: oldest.item }), /最终提示词0/)
  assert.equal((await drawHistory.recordDraw({})).code, 'empty')

  drawRecent.clearDraws()
  await drawHistory.hydrateRecentDraws({ now: base + 10_000 })
  const revived = drawRecent.recallDraw(scope, base + 10_000)
  assert.equal(revived?.text, '画图请求11')
  assert.equal(revived?.branch, 'anime')
  assert.equal(drawRecent.recallDraw('group:not-there', base + 10_000), null)
  drawRecent.clearDraws()
  await drawHistory.hydrateRecentDraws({ now: base + 7 * 3600_000 })
  assert.equal(drawRecent.recallDraw(scope, base + 7 * 3600_000), null, '超过 6 小时不恢复')
})

test('真实 draw() 成功落盘后留原话/最终提示词/seed/分支，并能回忆起上一张', async () => {
  const scope = 'group:actual-draw'
  drawRecent.clearDraws()
  const cfg = structuredClone(h.cfg)
  cfg.draw.outDir = path.join(h.tmpDir, 'draw-out')
  cfg.draw.selfCheck = false
  cfg.privacy = { ...(cfg.privacy ?? {}), fileRoots: [...new Set([...(cfg.privacy?.fileRoots ?? []), h.tmpDir])] }
  const client = {
    baseUrl: 'http://fake',
    async run() {
      return {
        ok: true,
        data: {
          promptId: 'p-history', files: [{ filename: 'draw.png' }], primary: { filename: 'draw.png' },
          ms: 1, width: 64, height: 64,
        },
      }
    },
    async fetchFile() { return { ok: true, data: { filename: 'draw.png', bytes: Buffer.from('fake-png-bytes') } } },
  }
  const inputText = '一个穿红裙的女孩，在雪地里回头'
  const r = await drawCapability.draw({
    text: inputText,
    cfg,
    scope,
    source: 'command',
    scene: 'group',
    who: 'u-draw',
    userKey: 'u-draw',
    groupKey: 'actual-draw',
    seed: 424242,
    workflow: ({ prompt }) => ({ 1: { class_type: 'SaveImage', inputs: { text: prompt } } }),
    client,
    queue: { submit: async (job) => job.run() },
  })
  assert.equal(r.ok, true, r.error)
  assert.ok(r.data?.saved?.path && fs.existsSync(r.data.saved.path), '图应真实写到隔离目录')
  const hist = await drawHistory.history({ scope, limit: 8 })
  const item = hist.items.find((x) => x.path === r.data.saved.path)
  assert.ok(item, '成功出图后必须有历史记录')
  assert.equal(item.request, inputText)
  assert.ok(item.prompt.length > 0)
  assert.equal(item.seed, 424242)
  assert.equal(item.source, 'command')
  assert.equal(item.branch, r.data.branch)
  const recent = drawRecent.recallDraw(scope)
  assert.equal(recent?.text, inputText)
  assert.equal(recent?.branch, r.data.branch)
})

test('上下文预算：估算保守，超了从最旧历史丢并带摘要，没超原样不动', () => {
  assert.equal(budget.contextBudgetFor({}).contextWindow, 32000)
  const c = budget.contextBudgetFor({ llm: { contextWindow: 1024, maxTokens: 100 } })
  assert.equal(c.contextWindow, 1024)
  assert.equal(c.outputReserve, 256)
  assert.equal(c.inputTokens, 768)
  assert.ok(budget.estimateTextTokens('中文测试') >= 4)
  assert.ok(budget.estimateTextTokens('a'.repeat(30)) < budget.estimateTextTokens('中'.repeat(30)))
  assert.equal(budget.truncateToTokens('一二三四五六', 3), '一二三')
  assert.equal(budget.isContextOverflow("This model's maximum context length is 1048576 tokens"), true)
  assert.equal(budget.isContextOverflow('CONTEXT_WINDOW_EXCEEDED'), true)
  assert.equal(budget.isContextOverflow('上下文超出限制'), true)
  assert.equal(budget.isContextOverflow('network timeout'), false)

  const small = [{ text: '你好呀', name: '甲', mine: false }, { text: '在呢。', mine: true }]
  const same = budget.fitHistory({ history: small, system: '你是大肥鱼。', user: '在吗', maxTokens: 2000 })
  assert.equal(same.compacted, false)
  assert.equal(same.history.length, 2)
  assert.equal(same.summary, '')

  const many = Array.from({ length: 20 }, (_, i) => ({ text: `第${i}条：${'旧事细节'.repeat(80)}`, name: '群友甲', mine: false }))
  const fit = budget.fitHistory({ history: many, system: '保持人设。'.repeat(50), user: '现在说重点', maxTokens: 768 })
  assert.equal(fit.compacted, true)
  assert.ok(fit.droppedHistory > 0)
  assert.ok(fit.history.length < many.length)
  assert.match(fit.summary, /更早对话已自动压缩/)
  assert.ok(fit.afterTokens <= 768, `压缩后仍超预算：${fit.afterTokens}`)
})

test('工具循环预算：先截旧工具结果，再丢最旧历史；当前 user 和原对象都不动', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '旧消息'.repeat(30) }] },
    { role: 'assistant', content: [{ type: 'text', text: '收到。' }] },
    { role: 'user', content: [{ type: 'text', text: '当前问题不能丢' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'lookup', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '结'.repeat(3000) }] },
  ]
  const beforeTool = messages.at(-1).content[0].text.length
  const fitted = budget.fitMessagesToBudget({ messages, system: '', tools: null, maxTokens: 700, historyCount: 2 })
  assert.ok(fitted.clippedTools >= 1)
  assert.ok(fitted.tokens <= 700, `token=${fitted.tokens}`)
  assert.ok(fitted.messages.some((m) => m.role === 'user' && m.content?.[0]?.text === '当前问题不能丢'))
  assert.ok(fitted.messages.at(-1).content[0].text.length < 500, '旧工具结果应被截短')
  assert.equal(messages.at(-1).content[0].text.length, beforeTool, '不能改调用方原 messages')
})

test('reply.compose 发送前真的压缩超长历史并带摘要，请求不超过预算', async () => {
  let seen = null
  const llm = {
    name: 'compact-check',
    async generate(req) {
      seen = req
      return { ok: true, data: { text: '我还记得。', reasoning: '', toolCalls: [] } }
    },
  }
  const history = Array.from({ length: 12 }, (_, i) => ({
    text: `第${i}条旧事：${'细节'.repeat(120)}`, name: '群友甲', mine: i % 3 === 0, at: Date.now() - (12 - i) * 1000,
  }))
  const cfg = { llm: { contextWindow: 1024, maxTokens: 100 } }
  const r = await reply.compose({
    ev: { scope: 'group:compact-check', text: '刚才说到哪了？', channel: 'fake', at: Date.now() },
    cfg,
    persona: '你是大肥鱼，回答简短。',
    history,
    llm,
  })
  assert.ok(seen, '应调用模型')
  const current = seen.messages.at(-1)
  assert.equal(current.role, 'user')
  assert.match(current.content[0].text, /更早对话已自动压缩/)
  assert.match(current.content[0].text, /刚才说到哪了/)
  assert.ok(seen.messages.length < history.length + 1, '旧历史应被丢掉一部分')
  const used = budget.estimateMessagesTokens(seen.messages, { system: seen.system, tools: seen.tools })
  assert.ok(used <= budget.contextBudgetFor(cfg).inputTokens, `used=${used}`)
  assert.equal(r.code, undefined)
})

test('上游报上下文超限时，预算减半压缩历史并只重试一次', async () => {
  const seen = []
  const calls = []
  const overflow = "This model's maximum context length is 1048576 tokens. However, you requested 1502873 tokens (CONTEXT_WINDOW_EXCEEDED)."
  const llm = {
    name: 'overflow-check',
    async generate(req) {
      seen.push(req)
      calls.push(1)
      if (calls.length === 1) return { ok: false, code: 'CONTEXT_WINDOW_EXCEEDED', error: overflow }
      return { ok: true, data: { text: '好，我接着。', reasoning: '', toolCalls: [] } }
    },
  }
  const cfg = { llm: { contextWindow: 1024, maxTokens: 100 } }
  const history = [
    { text: '甲'.repeat(250), name: '甲', at: 1 },
    { text: '乙'.repeat(250), name: '乙', at: 2 },
  ]
  const r = await reply.compose({
    ev: { scope: 'group:overflow-check', text: '继续', channel: 'fake', at: Date.now() },
    cfg,
    persona: '人设短',
    history,
    llm,
  })
  assert.equal(calls.length, 2)
  assert.equal(r.text, '好，我接着。')
  assert.ok(seen[1].messages.length < seen[0].messages.length, '第二次请求应丢掉最旧历史')
  const used = budget.estimateMessagesTokens(seen[1].messages, { system: seen[1].system, tools: seen[1].tools })
  assert.ok(used <= 512, `重试预算 512，实际估算 ${used}`)

  let alwaysCalls = 0
  const alwaysFail = {
    name: 'always-overflow',
    async generate() {
      alwaysCalls += 1
      return { ok: false, code: 'CONTEXT_WINDOW_EXCEEDED', error: overflow }
    },
  }
  const bad = await reply.compose({
    ev: { scope: 'group:overflow-check', text: '继续', channel: 'fake', at: Date.now() },
    cfg,
    persona: '人设短',
    history,
    llm: alwaysFail,
  })
  assert.equal(alwaysCalls, 2, '只重试一次，不无限重试')
  assert.equal(bad.code, 'CONTEXT_WINDOW_EXCEEDED')
})

test('帮助卡同步：补齐指令都在画图卡里，文案与默认指令模式一致，PNG 可读', () => {
  for (const name of Object.keys(commands.DRAW_BRANCH_COMMANDS)) {
    assert.ok(fs.readFileSync(path.join(ROOT, 'docs/help/draw-help.html'), 'utf8').includes(`#${name}`), `draw-help 漏了 #${name}`)
  }
  const drawHtml = fs.readFileSync(path.join(ROOT, 'docs/help/draw-help.html'), 'utf8')
  const mainHtml = fs.readFileSync(path.join(ROOT, 'docs/help/help-main.html'), 'utf8')
  const statusHtml = fs.readFileSync(path.join(ROOT, 'docs/help/status-help.html'), 'utf8')
  assert.match(drawHtml, /画图只认指令/)
  assert.match(drawHtml, /auto/)
  assert.doesNotMatch(drawHtml, /像素级/)
  assert.match(mainHtml, /#图生图 \/ #参考图/)
  assert.match(mainHtml, /#改图 \/ #重画/)
  assert.doesNotMatch(mainHtml, /说一句就挂/)
  assert.match(statusHtml, /#重画 \[修改要求\]/)
  for (const file of ['draw-help.png', 'help-main.png']) {
    const png = fs.readFileSync(path.join(ROOT, 'assets/help', file))
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${file} 不是 PNG`)
    assert.equal(png.readUInt32BE(16), 900, `${file} 宽度应为 900`)
    assert.ok(png.readUInt32BE(20) > 500, `${file} 高度异常`)
  }
})
