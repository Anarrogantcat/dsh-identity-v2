import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness } from './harness.js'

const llmRequests = []
const h = await createHarness({
  llm: {
    name: 'capture-llm-awareness',
    async generate(req) {
      llmRequests.push(req)
      return { ok: true, data: { text: '嗯', reasoning: '', toolCalls: [] } }
    },
  },
})
const mind = await import('../core/mind.js')
const registry = await import('../core/registry.js')
const { naturalEditRoute, selfTest } = await import('../core/naturalEdit.js')
const { abilitiesText, abilitiesDetail } = await import('../capability/abilities.js')
const { buildPersona } = await import('../core/persona.js')
mind.install({ abilities: await import('../capability/abilities.js') })

test('自然改图转接纯逻辑：截图同款编辑换成ol套装 -> #换装 ol套装', () => {
  const cfg = { draw: { mode: 'command' } }
  const media = [{ type: 'image', path: 'D:/tmp/ol-src.png' }]
  assert.equal(naturalEditRoute({ text: '编辑换成ol套装', scope: 'dm:1', media }, cfg)?.text, '#换装 ol套装')
  assert.equal(naturalEditRoute({ text: '把背景换成海边', scope: 'dm:1', media }, cfg)?.text, '#换背景 海边')
  assert.equal(naturalEditRoute({ text: '去掉背景里的路人', scope: 'dm:1', media }, cfg)?.text, '#消除 背景里的路人')
  assert.equal(naturalEditRoute({ text: '帮我修一下手', scope: 'dm:1', media }, cfg)?.text.startsWith('#修手'), true)
  assert.equal(naturalEditRoute({ text: '换成下雪的冬夜', scope: 'dm:1', media }, cfg)?.text, '#换天气 下雪的冬夜')
  assert.equal(naturalEditRoute({ text: '扩图 16:9 补全窗外', scope: 'dm:1', media }, cfg)?.text, '#扩图 16:9 补全窗外')
  // 负控：无图 / 群里没 @ / 普通闲聊 / auto 都不抢
  assert.equal(naturalEditRoute({ text: '编辑换成ol套装', scope: 'dm:1', media: [] }, cfg), null)
  assert.equal(naturalEditRoute({ text: '编辑换成ol套装', scope: 'group:1', media, mentionsMe: false }, cfg), null)
  assert.equal(naturalEditRoute({ text: '今天天气不错', scope: 'dm:1', media }, cfg), null)
  assert.equal(naturalEditRoute({ text: '编辑换成ol套装', scope: 'dm:1', media }, { draw: { mode: 'auto' } }), null)
  assert.equal(selfTest().ok, true)
})

test('能力说明与模式一致，并覆盖新增绘图/改图/批量/收口能力', () => {
  const cmd = abilitiesText({ draw: { mode: 'command' } })
  for (const k of ['#画', '#换装', '线稿', '群像', '壁纸', '超分', '材质', '批量', '编辑换成ol套装']) {
    assert.ok(cmd.includes(k), `command 能力段漏了 ${k}`)
  }
  const detail = abilitiesDetail({ draw: { mode: 'command' } })
  for (const k of ['线稿', '三视图', '群像', '壁纸', '九宫格', '超分', '材质', '参数矩阵', '批量任务', '多图参考', '风格混合', '白模渲染', '建筑概念图']) {
    assert.ok(detail.includes(k), `command 能力补充漏了 ${k}`)
  }
  assert.equal(abilitiesDetail({ draw: { mode: 'auto' } }), '')
  assert.match(cmd, /编辑换成ol套装/)
  assert.match(cmd, /普通聊天.*不开画/)
  const auto = abilitiesText({ draw: { mode: 'auto' } })
  assert.match(auto, /普通聊天说「画个…」/)
  assert.ok(!auto.includes('#参数矩阵'), 'auto 文案不应把 command 指令清单塞满')
  const p = buildPersona({ abilitiesText: cmd, abilitiesDetail: detail, budget: 1400 })
  assert.ok(p.data.used <= 1400)
  assert.ok(p.data.text.includes('建筑概念图'), '宽裕预算应加入完整能力补充')
  assert.ok(p.data.text.includes('参数矩阵'))
})

test('command 模式真实入口：带图说编辑换成ol套装 走 #换装 能力（不落普通聊天）', async () => {
  const original = registry.getCapability('换装')
  const seen = []
  registry.registerCapability({
    id: '换装',
    timeoutMs: 1000,
    async run({ params }) {
      seen.push(params)
      return { ok: true, data: { say: '换装完成。', saved: { path: 'D:/tmp/ol-out.png' } } }
    },
  })
  try {
    const cfg = structuredClone(h.cfg)
    assert.equal(cfg.draw.mode, 'command')
    const before = llmRequests.length
    const r = await mind.handle({
      id: 'ev-natural-edit', scope: 'dm:u-ol', source: 'chat', channel: 'fake', who: 'u-ol',
      text: '编辑换成ol套装 [图片]', mentionsMe: false, media: [{ type: 'image', path: 'D:/tmp/ol-src.png', name: 'ol-src.png' }],
      at: Date.now(),
    }, { cfg, deliver: async () => ({ ok: true }), now: Date.now() })
    assert.equal(seen.length, 1, '换装能力应被调用一次')
    assert.equal(seen[0].text, 'ol套装')
    assert.equal(seen[0].ev.media.length, 1, '原图要一起进编辑')
    assert.equal(r.ok, true)
    assert.match(String(r.data?.text ?? ''), /换装完成/)
    assert.ok(Array.isArray(r.data?.media) && r.data.media.length === 1)
    assert.equal(llmRequests.length, before, '自然改图转接后不应再走普通聊天 LLM')
  } finally {
    if (original) registry.registerCapability(original)
    else registry.unregisterCapability('换装')
  }
})

test('command 模式实际 LLM prompt 含完整能力认知（她知道自己会画什么、怎么说）', async () => {
  llmRequests.length = 0
  await mind.handle({
    id: 'ev-awareness-chat', scope: 'dm:u-aware', source: 'chat', channel: 'fake', who: 'u-aware',
    text: '你会画什么图？', mentionsMe: true, at: Date.now(),
  }, { cfg: structuredClone(h.cfg), deliver: async () => ({ ok: true }), now: Date.now() })
  assert.ok(llmRequests.length >= 1)
  const req = llmRequests.at(-1)
  const prompt = `${req.system ?? ''}\n${JSON.stringify(req.messages ?? [])}`
  assert.match(prompt, /我会画图、改图/)
  assert.match(prompt, /#换装/)
  assert.match(prompt, /线稿/)
  assert.match(prompt, /群像/)
  assert.match(prompt, /批量/)
  assert.match(prompt, /#画帮助/)
  assert.match(prompt, /编辑换成ol套装/)
  assert.doesNotMatch(prompt, /说「画个…」就行/)
})

test.after?.(async () => { await h.cleanup() })
