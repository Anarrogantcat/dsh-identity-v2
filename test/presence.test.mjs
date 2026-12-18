import test from 'node:test'
import assert from 'node:assert/strict'
import { state, quietNow, demo, clearDemo, maybeWander, line, PRESENCE_DEFAULTS, selfTest } from '../core/presence.js'

/** 造一个干净配置（不等于默认，方便断言改动） */
function cfg(patch = {}) {
  // 这些用例验证 demo/away/enabled 状态机，不应随真实凌晨睡眠窗口抖动；把 nap 显式关掉。
  return { presence: { ...PRESENCE_DEFAULTS, napFrom: 24, napTo: 24, ...patch } }
}

test('关着的时候从不安静（随时回）', () => {
  const c = cfg({ enabled: false, demoUntil: Date.now() + 60_000 })
  assert.equal(quietNow(c).quiet, false)
  // 关着也不该凭空走开
  const r = maybeWander(cfg({ enabled: false, nextAt: 1 }), Date.now())
  assert.equal(r.wandered, false)
})

test('演示 30 秒：立刻安静，过了就回来，且只压非 @ 的自然搭话', () => {
  const now = Date.now()
  const c = cfg({ enabled: true })
  const r = demo(c, 30, now)
  assert.ok(r.until > now)
  assert.equal(quietNow(c).quiet, true)
  assert.match(line(c), /演示/)
  // 回话口径：安静只压“没被点名”的自然搭话；@/点名由 mind 判 addressed 放行
  assert.equal(quietNow(c, { addressed: true }).quiet, true) // 底层只报状态，放行在 mind
  // 演示过期
  const c2 = cfg({ enabled: true, demoUntil: now - 1 })
  assert.equal(quietNow(c2).quiet, false)
})

test('关掉像人后立刻恢复', () => {
  const now = Date.now()
  const c = cfg({ enabled: true, demoUntil: now + 60_000, awayUntil: now + 60_000 })
  clearDemo(c, now)
  assert.equal(quietNow(c).quiet, false)
})

test('偶尔走开：到点才走，走开期间不叠加，回来后重排下一次', () => {
  const now = Date.now()
  const c = cfg({ enabled: true, nextAt: now - 1 })
  const r = maybeWander(c, now)
  assert.equal(r.wandered, true)
  assert.ok(Number(c.presence.awayUntil) > now)
  // 已经在走开，重复调用不重置
  const again = maybeWander(c, now + 1000)
  assert.equal(again.wandered, false)
  assert.equal(quietNow(c).quiet, true)
  // 走开后 nextAt 已推到回来之后
  assert.ok(Number(c.presence.nextAt) > Number(c.presence.awayUntil))
})

test('selfTest 5 条全过', () => {
  const r = selfTest()
  assert.equal(r.ok, true)
  assert.equal(r.cases.length, 5)
})
