// 2026-12-11 主人真机踩到：「带图说 编辑/修图，把衣服换成…」被判成聊天，掉进本机模型自述。
// 这一层回归盯的是**消息入口**（mind.handle），不是直接调 draw() ——
// 上一轮就是只验了能力层，才漏掉这条（主人原话：「我之前让你检查，你没检查出来？」）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHarness } from './harness.js'

const h = await createHarness({ llm: { async generate() { return { ok: true, data: { text: '嗯', toolCalls: [] } } } } })
const mind = await import('../core/mind.js')

const cfg = {
  llm: { timeoutMs: 3000 },
  scope: { enforce: false },
  roles: { owners: [] },
  // 这批回归锁的是旧的 auto 行为；command 模式见 test/draw-command-context.test.mjs。
  draw: { enabled: true, mode: 'auto', queue: { perUserDaily: 99, privatePerUserDay: 99 } },
}
const media = [{ type: 'image', path: 'D:/tmp/edit-src.png', name: 'edit-src.png' }]
const calls = []
const drawStub = async (o) => {
  calls.push(o)
  return { ok: true, data: { images: [{ path: 'D:/tmp/out.png', source: 'file' }], saved: { files: ['D:/tmp/out.png'] }, ms: 123 } }
}
const deliver = async () => ({ ok: true })

// 后台画图是异步排的，给足时间并轮询，别用固定 400ms 赌
async function waitCalls(n, ms = 4000) {
  const t0 = Date.now()
  while (calls.length < n && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 100))
}

function ev(text, over = {}) {
  return {
    id: 'e-' + Math.random().toString(36).slice(2),
    scope: 'group:edit1',
    source: 'chat',
    text,
    who: 'u1',
    at: 1797000000000,
    channel: 'fake',
    mentionsMe: true,
    media,
    ...over,
  }
}

test('E1 带图说「编辑/修图，把…换成…」要走画图（不再掉进聊天）', async () => {
  calls.length = 0
  const r1 = await mind.handle(ev('编辑/修图，把外套换成白色连衣裙'), { cfg, draw: drawStub, deliver, now: 1797000000000 })
  console.log('[E1 r]', JSON.stringify(r1).slice(0, 300))
  await waitCalls(1)
  assert.equal(calls.length, 1, 'draw 应该被调用一次')
  assert.equal(calls[0].text, '编辑/修图，把外套换成白色连衣裙', '模型看到的文本不能改写')
  assert.ok(Array.isArray(calls[0].media) && calls[0].media.length === 1, '图要跟着进画图')
})

test('E2 带图说「把外套换成白色连衣裙」（没有编辑二字）也算编辑', async () => {
  calls.length = 0
  await mind.handle(ev('把外套换成白色连衣裙'), { cfg, draw: drawStub, deliver, now: 1797000000000 })
  await waitCalls(1)
  assert.equal(calls.length, 1, 'draw 应该被调用')
})

test('E3 负控：带图闲聊不许开画', async () => {
  calls.length = 0
  await mind.handle(ev('今天天气不错啊'), { cfg, draw: drawStub, deliver, now: 1797000000000 })
  await new Promise((r) => setTimeout(r, 1200))
  assert.equal(calls.length, 0, '闲聊不能触发 draw')
})

test('E4 负控：没带图说「编辑一下」不算画图', async () => {
  calls.length = 0
  await mind.handle(ev('编辑/修图，把外套换成白色连衣裙', { media: [] }), { cfg, draw: drawStub, deliver, now: 1797000000000 })
  await new Promise((r) => setTimeout(r, 1200))
  assert.equal(calls.length, 0, '没图不能触发编辑分支')
})

test('E5 群里没 @ 她时，带图编辑也不抢（要 @ 或 #画）', async () => {
  calls.length = 0
  await mind.handle(ev('编辑/修图，把外套换成白色连衣裙', { mentionsMe: false, scope: 'group:edit2' }), { cfg, draw: drawStub, deliver, now: 1797000000000 })
  await new Promise((r) => setTimeout(r, 1200))
  assert.equal(calls.length, 0, '群里没 @ 不许自动画')
})

test('E6 私聊带图说编辑要走画图', async () => {
  calls.length = 0
  await mind.handle(ev('把外套换成白色连衣裙', { scope: 'dm:u1', mentionsMe: false }), { cfg, draw: drawStub, deliver, now: 1797000000000 })
  await waitCalls(1)
  assert.equal(calls.length, 1, '私聊应该自动画')
})

test.after?.(async () => { await h.cleanup() })
