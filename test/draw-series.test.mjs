import test from 'node:test'
import assert from 'node:assert/strict'
import { runDrawSeries } from '../capability/drawSeries.js'
import { runSeedMatrix } from '../capability/drawMatrix.js'
import { capabilityEntries } from '../capability/builtin.js'
import { dispatch } from '../core/commands.js'
import { registerCapability, unregisterCapability, getCapability } from '../core/registry.js'

test('P1: 统一批量底座按顺序执行、保留每张落盘与失败原因', async () => {
  const calls = []
  const runDraw = async (input) => {
    calls.push(input)
    if (input.seed === 2) throw new Error('模拟异常')
    if (input.seed === 3) return { ok: false, error: '模拟返回失败' }
    return { ok: true, data: { saved: { path: `D:/out/${input.seed}.png` }, ms: input.seed * 10, plan: { planId: `p${input.seed}` } } }
  }
  const r = await runDrawSeries({
    jobs: [
      { text: '#画 一', seed: 1, source: 'test', fileName: 'a.png', meta: { seed: 1 } },
      { text: '#画 二', seed: 2, source: 'test', fileName: 'b.png', meta: { seed: 2 } },
      { text: '#画 三', seed: 3, source: 'test', fileName: 'c.png', meta: { seed: 3 } },
      { text: '#画 四', seed: 4, source: 'test', canvas: { width: 512, height: 768 }, fileName: 'd.png', meta: { seed: 4 } },
    ],
    cfg: { draw: { x: 1 } }, scene: 'group', userKey: 'u1', groupKey: 'g1', runDraw,
  })
  assert.equal(calls.length, 4)
  assert.deepEqual(calls.map((c) => c.seed), [1, 2, 3, 4])
  assert.ok(calls.every((c) => c.cfg.draw.x === 1 && c.scene === 'group' && c.userKey === 'u1' && c.groupKey === 'g1'))
  assert.deepEqual(calls[3].canvas, { width: 512, height: 768 })
  assert.equal(r.ok, true)
  assert.equal(r.okCount, 2)
  assert.equal(r.failCount, 2)
  assert.deepEqual(r.media.map((m) => m.path), ['D:/out/1.png', 'D:/out/4.png'])
  assert.deepEqual(r.media.map((m) => m.name), ['a.png', 'd.png'])
  assert.equal(r.results[0].planId, 'p1')
  assert.equal(r.results[1].ok, false)
  assert.equal(r.results[1].error, '模拟异常')
  assert.equal(r.results[2].error, '模拟返回失败')
  assert.equal(r.results[3].ms, 40)
})

test('P1: 批量底座空任务明确失败；种子矩阵通过底座映射种子与顺序', async () => {
  const empty = await runDrawSeries({ jobs: [] })
  assert.equal(empty.ok, false)
  assert.equal(empty.okCount, 0)
  const seen = []
  const m = await runSeedMatrix({
    seeds: [202, 101, 202], prompt: '窗边看书', userKey: 'u',
    runDraw: async (x) => { seen.push(x); return { ok: true, data: { saved: { path: `p-${x.seed}.png` }, ms: 5 } } },
  })
  assert.deepEqual(seen.map((x) => x.seed), [202, 101])
  assert.ok(seen.every((x) => x.text === '#画 窗边看书' && x.source === 'seed-matrix'))
  assert.deepEqual(m.results.map((x) => x.seed), [202, 101])
  assert.deepEqual(m.media.map((x) => x.name), ['seed-202.png', 'seed-101.png'])
})

test('P1: 矩阵/差分命令经能力注册表分发，不再绕过注册表', async () => {
  const originalMatrix = getCapability('矩阵')
  const originalVariant = getCapability('差分')
  try {
    registerCapability({ id: '矩阵', provider: 'test', timeoutMs: 1000, run: async () => ({ ok: true, data: { say: '注册表矩阵', media: [{ type: 'image', path: 'a.png' }] } }) })
    registerCapability({ id: '差分', provider: 'test', timeoutMs: 1000, run: async () => ({ ok: true, data: { say: '注册表差分', media: [{ type: 'image', path: 'b.png' }] } }) })
    const m = await dispatch({ ev: { text: '#矩阵 101,202 测试', who: 'u', scope: 'dm:u' }, cfg: {} })
    assert.equal(m.ok, true)
    assert.equal(m.say, '注册表矩阵')
    assert.deepEqual(m.media, [{ type: 'image', path: 'a.png' }])
    const v = await dispatch({ ev: { text: '#差分 表情 画你：测试', who: 'u', scope: 'dm:u' }, cfg: {} })
    assert.equal(v.ok, true)
    assert.equal(v.say, '注册表差分')
    assert.deepEqual(v.media, [{ type: 'image', path: 'b.png' }])
  } finally {
    for (const [id, original] of [['矩阵', originalMatrix], ['差分', originalVariant]]) {
      if (original) registerCapability(original)
      else unregisterCapability(id)
    }
  }
})

test('P1: 内置矩阵/差分能力已注册且参数错误有明确 code 与用法', async () => {
  const entries = capabilityEntries()
  const byId = new Map(entries.map((x) => [x.id, x]))
  assert.ok(byId.get('矩阵'))
  assert.ok(byId.get('差分'))
  assert.ok(byId.get('矩阵').timeoutMs >= 15 * 60_000)
  assert.ok(byId.get('画').timeoutMs >= 15 * 60_000)
  const before = [getCapability('矩阵'), getCapability('差分')]
  try {
    registerCapability(byId.get('矩阵'))
    registerCapability(byId.get('差分'))
    const badM = await dispatch({ ev: { text: '#矩阵 101 只有一张', who: 'u' }, cfg: {} })
    assert.equal(badM.ok, false)
    assert.equal(badM.code, 'matrix_args')
    assert.match(badM.say, /2–6/)
    const badV = await dispatch({ ev: { text: '#差分 表情 一位银发少女', who: 'u' }, cfg: {} })
    assert.equal(badV.ok, false)
    assert.equal(badV.code, 'variant_args')
    assert.match(badV.say, /画你|角色/)
  } finally {
    for (const [id, original] of [['矩阵', before[0]], ['差分', before[1]]]) {
      if (original) registerCapability(original)
      else unregisterCapability(id)
    }
  }
})
