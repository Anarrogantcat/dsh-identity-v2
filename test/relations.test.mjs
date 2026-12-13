import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 用临时数据根，别写到主人的 D:\AI 上
process.env.IDENTITY_V2_DATA = mkdtempSync(join(tmpdir(), 'rel-'))
const rel = await import('../core/relations.js')

const ROSTER = [
  { who: '10002', name: '小鱼' },
  { who: '10003', name: '阿梅' },
]

const from = { who: '10001', name: '阿杰' }

test('自检全过', () => {
  const r = rel.selfTest()
  assert.ok(r.ok, JSON.stringify(r.data?.results))
})

test('一次证据不说话，两次才出关系句', async () => {
  await rel.observe({ scope: 'group:1', from, text: '小鱼你也在啊', roster: ROSTER, at: 1_700_000_000_000 })
  assert.equal(await rel.lines({ scope: 'group:1', who: '10001' }), '', '一次证据不该冒关系句')
  await rel.observe({ scope: 'group:1', from, text: '小鱼看这个', roster: ROSTER, at: 1_700_000_060_000 })
  const line = await rel.lines({ scope: 'group:1', who: '10001' })
  assert.ok(line.includes('阿杰') && line.includes('小鱼'), `关系句应点名两人：${line}`)
})

test('同一天最多三次证据（防刷）', async () => {
  const scope = 'group:2'
  for (let i = 0; i < 6; i++) {
    await rel.observe({ scope, from, text: '阿梅你好', roster: ROSTER, at: 1_700_000_000_000 + i * 1000 })
  }
  const snap = await rel.snapshot({ scope })
  const edge = snap.data.items.find((x) => x.a === '阿杰' && x.b === '阿梅') || snap.data.items.find((x) => x.a === '阿梅' && x.b === '阿杰')
  assert.ok(edge, '应有一条阿杰-阿梅的边')
  assert.equal(edge.times, 3, '同一天最多 3 次')
})

test('不同 scope 互不污染', async () => {
  assert.equal(await rel.lines({ scope: 'group:3', who: '10001' }), '')
})
