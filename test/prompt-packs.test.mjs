// 提示词技能包：面板技能页与出图链路的共享判定（2026-12-10）
import assert from 'node:assert/strict'
import test from 'node:test'

const pk = await import('../capability/promptPacks.js')

test('内置包齐全且 id 唯一', () => {
  const ids = pk.BUILTIN_PACKS.map((p) => p.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.includes('yusu-tri-view'))
  const v = pk.viewPacks([])
  assert.ok(v.length >= 6)
  assert.ok(v.every((p) => p.src === 'builtin'))
  assert.ok(v.every((p) => p.keywordsText.length > 0))
})

test('三视图：触发词命中后给收尾句与单张', () => {
  const r = pk.resolvePacks('来一张三视图', [])
  assert.deepEqual(r.ids, ['yusu-tri-view'])
  assert.match(r.suffix, /横向 ?3:2/)
  assert.equal(r.count, 1)
  assert.ok(r.negative.includes('分割线'))
  assert.equal(pk.resolvePacks('一二三', []).ids.length, 0)
})

test('关闭的包不生效；自建包可覆盖张数', () => {
  const off = [{ id: 'yusu-tri-view', enabled: false }]
  assert.deepEqual(pk.resolvePacks('三视图', off).ids, [])
  const mine = [{ id: 'mine', name: '我的包', keywords: ['赛博'], styleWords: '赛博朋克，霓虹', count: 3 }]
  const r = pk.resolvePacks('画个赛博街景', mine)
  assert.deepEqual(r.ids, ['mine'])
  assert.equal(r.count, 3)
  assert.ok(r.styleWords.includes('霓虹'))
})

test('upsert 校验 id 与触发词，内置 id 仍记 builtin', () => {
  assert.equal(pk.upsertPack([], { id: 'Bad Id!', keywords: ['x'] }).ok, false)
  assert.equal(pk.upsertPack([], { id: 'abc', keywords: [] }).ok, false)
  const r = pk.upsertPack([], { id: 'yusu-photo', keywords: ['写真'] })
  assert.equal(r.ok, true)
  const saved = r.data.find((x) => x.id === 'yusu-photo')
  assert.equal(saved.src, 'builtin')
  assert.deepEqual(saved.keywords, ['写真'])
})

test('testPacks 返回命中与拼装结果', () => {
  const r = pk.testPacks('画张三视图', [])
  assert.equal(r.ok, true)
  assert.deepEqual(r.data.names, ['三视图 · F/B/H（鱼酥版）'])
  assert.match(r.data.suffix, /横向/)
})
