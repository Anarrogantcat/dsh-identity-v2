import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 用临时数据根，别写到主人的 D:\AI 上
process.env.IDENTITY_V2_DATA = mkdtempSync(join(tmpdir(), 'ix-'))
const bond = await import('../core/bond.js')
const people = await import('../core/people.js')
const growth = await import('../core/growth.js')
const ix = await import('../core/interaction.js')

const ev = (text, who = 'owner', relation = 'owner') => ({ text, who, relation })

test('自检全过', () => {
  const r = ix.selfTest()
  assert.ok(r.ok, JSON.stringify(r.cases))
})

test('被道歉：记一笔，10 分钟内不重复', async () => {
  const now = Date.now()
  const a = await ix.noteIncoming(ev('对不起，刚才我说话太冲了'), { bond, people, at: now })
  assert.ok(a.data.events.includes('apologize'), JSON.stringify(a.data.events))
  const b = await ix.noteIncoming(ev('对不起嘛'), { bond, people, at: now + 60_000 })
  assert.ok(!b.data.events.includes('apologize'), JSON.stringify(b.data.events))
})

test('被主动找：隔 6 小时才算一起，连着说两句不刷好感', async () => {
  const t = Date.now()
  const first = await ix.noteIncoming(ev('在吗', '90001', 'familiar'), { bond, people, at: t })
  assert.ok(first.data.events.includes('approached'), JSON.stringify(first.data.events))
  const second = await ix.noteIncoming(ev('刚才那个问题再说一下', '90001', 'familiar'), { bond, people, at: t + 61_000 })
  assert.ok(!second.data.events.includes('approached'), JSON.stringify(second.data.events))
})

test('两次被夸立一条看法「爱夸人」，不重复立', async () => {
  const t = Date.now()
  await ix.noteIncoming(ev('谢谢你，好可爱', '90002', 'familiar'), { bond, people, at: t })
  const r = await ix.noteIncoming(ev('真的厉害，喜欢你这样的', '90002', 'familiar'), { bond, people, at: t + 11 * 60_000 })
  assert.ok(r.data.events.includes('judgment:爱夸人'), JSON.stringify(r.data.events))
  const j = await people.judgments('90002', { limit: 6 })
  assert.equal(j.data.items.filter((x) => String(x.text).includes('爱夸人')).length, 1)
})

test('好感→成长：事实 5 + 好感 5 + 3 次变动 → 记得住；加 1 条看法 → 亲近', async () => {
  // 事实（owner）：5 条
  for (let i = 0; i < 5; i += 1) {
    await people.addFact({ who: 'owner', text: `关于主人的第 ${i + 1} 件事`, at: Date.now() })
  }
  const before = await growth.stageOf('owner')
  assert.equal(before.data.stage, 'remembering', JSON.stringify(before.data))

  // 记录三次真实事件：被夸两次 + 被主动找一次（间隔足够，避开去重）
  const t = Date.now()
  await ix.noteIncoming(ev('谢谢你，真可爱'), { bond, people, at: t })
  await ix.noteIncoming(ev('辛苦啦，抱抱'), { bond, people, at: t + 11 * 60_000 })
  await ix.noteIncoming(ev('在干嘛'), { bond, people, at: t + 6 * 3600_000 + 1 })
  const mid = await growth.stageOf('owner')
  assert.ok(['caring', 'close'].includes(mid.data.stage), JSON.stringify(mid.data))
  assert.ok(mid.data.bond.score >= 5 && mid.data.bond.events >= 3, JSON.stringify(mid.data))

  const j = await people.judgments('owner', { limit: 6 })
  assert.ok(j.data.items.some((x) => String(x.text).includes('爱夸人')), '两次被夸后要有一条看法')
  const after = await growth.stageOf('owner')
  assert.equal(after.data.stage, 'close', JSON.stringify(after.data))
})
