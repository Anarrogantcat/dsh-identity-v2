import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { learnFilePath, DEFAULT_LEARN_FILE, loadLearn, saveLearn, normalizeLearn, writeLearnFile, readLearnFile, legacyLearn } from '../core/learnStore.js'
import { pushEntry, sanitize, pushNegative, topExamples } from '../core/drawExperience.js'

test('默认学习文件在 D 盘，配置可覆盖', () => {
  assert.match(learnFilePath({}), /^D:/)
  assert.equal(learnFilePath({}), DEFAULT_LEARN_FILE)
  assert.equal(learnFilePath({ draw: { learnFile: 'E:/x/learn.json' } }), 'E:/x/learn.json')
})

test('老 config 数据首次读取时迁到文件，且只迁一次', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ls-'))
  try {
    const p = join(dir, 'a.json')
    const cfg = { draw: { learnFile: p, experience: [{ text: '老经验' }], experienceNegatives: [{ text: '老反例' }], learnedPacks: [{ name: '老卡' }], lastDistillAt: 9 } }
    const first = await loadLearn(cfg)
    assert.equal(first.migrated, true)
    assert.equal(first.experience.length, 1)
    assert.equal(first.negatives.length, 1)
    assert.equal(first.learned.length, 1)
    const second = await loadLearn(cfg)
    assert.equal(second.migrated, false)
    assert.equal(second.experience[0].text, '老经验')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('文件坏了不当空库（不覆盖原文件）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ls-'))
  try {
    const p = join(dir, 'bad.json')
    await writeFile(p, '{not json', 'utf8')
    const r = await readLearnFile(p)
    assert.equal(r.ok, false)
    assert.equal(r.corrupt, true)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('saveLearn 只覆盖传入字段', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ls-'))
  try {
    const p = join(dir, 'p.json')
    await writeLearnFile(p, { experience: [{ text: 'A' }], negatives: [{ text: 'B' }], learned: [{ name: 'C' }], lastDistillAt: 1 })
    const r = await saveLearn({ draw: { learnFile: p } }, { learned: [{ name: 'D' }], lastDistillAt: 2 })
    assert.equal(r.ok, true)
    const back = (await readLearnFile(p)).data
    assert.equal(back.experience[0].text, 'A')
    assert.equal(back.negatives[0].text, 'B')
    assert.equal(back.learned[0].name, 'D')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('纯函数：上限与清理仍然成立', () => {
  let list = []
  for (let i = 0; i < 45; i++) list = pushEntry(list, { text: `句子${i}` })
  assert.equal(list.length, 40)
  assert.equal(sanitize([{ text: '画 [图片]' }, { text: '雨夜霓虹反光' }]).length, 1)
  assert.equal(topExamples([{ text: 'x', checked: 'pass' }]).length, 1)
  const neg = normalizeLearn({ learned: Array.from({ length: 30 }, (_, i) => ({ name: `${i}` })) })
  assert.equal(neg.learned.length, 24)
  const legacy = legacyLearn({ draw: { experienceNegatives: [{ text: 'n' }] } })
  assert.equal(legacy.negatives.length, 1)
})
