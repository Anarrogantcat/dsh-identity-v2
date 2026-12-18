/**
 * 人格蒸馏候选区的回归测试（2026-12-11）。
 *
 * 覆盖：自检用例 + 真正落盘/读回（D 盘路径可覆盖成临时文件）+ 采纳写进 persona.adopted。
 * 只跑一个 node --test 文件：`node --test test/persona-learn.test.mjs`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  selfTest,
  loadPersona,
  savePersona,
  mergeCandidates,
  normalizePersona,
  parseCandidates,
  adoptCandidate,
  rejectCandidate,
  adoptAndPersist,
  personaFilePath,
  DEFAULT_PERSONA_FILE,
} from '../core/personaLearn.js'

test('selfTest 全绿', () => {
  const r = selfTest()
  assert.equal(r.ok, true, JSON.stringify(r.cases.filter((c) => !c.pass)))
  assert.ok(r.count >= 15)
})

test('默认数据文件在 D:/AI 下（不落 C 盘）', () => {
  assert.equal(personaFilePath(), DEFAULT_PERSONA_FILE)
  assert.ok(DEFAULT_PERSONA_FILE.startsWith('D:/AI/'))
})

test('候选能写盘再读回（临时文件，不动真数据）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'persona-learn-'))
  const cfg = { persona: { distill: { file: join(dir, 'persona.json') } } }
  try {
    const state = normalizePersona({
      candidates: [{ id: 'a1', kind: 'catchphrase', text: '哎哟喂呀', evidence: '哎哟喂呀' }],
    })
    const w = await savePersona(cfg, state)
    assert.equal(w.ok, true)
    const back = await loadPersona(cfg)
    assert.equal(back.data.candidates.length, 1)
    assert.equal(back.data.candidates[0].text, '哎哟喂呀')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('采纳写进 persona.adopted（假 saveConfig 记账）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'persona-adopt-'))
  const file = join(dir, 'persona.json')
  const cfg = { persona: { distill: { file }, adopted: [] } }
  try {
    await savePersona(cfg, normalizePersona({ candidates: [{ id: 'a2', kind: 'taboo', text: '别问工资' }] }))
    const calls = []
    const saveConfig = async (patch) => {
      calls.push(patch)
      return { ok: true }
    }
    const r = await adoptAndPersist({ cfg, id: 'a2', saveConfig })
    assert.equal(r.ok, true)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], { persona: { adopted: ['别问工资'] } })
    const back = await loadPersona(cfg)
    assert.equal(back.data.candidates.length, 0)
    assert.equal(back.data.adopted.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('拒绝只动候选区，不进 adopted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'persona-reject-'))
  const cfg = { persona: { distill: { file: join(dir, 'persona.json') } } }
  try {
    const st = normalizePersona({ candidates: [{ id: 'a3', kind: 'preference', text: '喜欢短句' }] })
    await savePersona(cfg, st)
    const d = await loadPersona(cfg)
    const rej = rejectCandidate(d.data, 'a3')
    assert.equal(rej.ok, true)
    assert.equal(rej.state.adopted.length, 0)
    assert.equal(rej.state.candidates.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('解析与去重（坏 JSON / 重复不给过）', () => {
  assert.equal(parseCandidates('不知道').ok, false)
  const st = normalizePersona({ adopted: [{ kind: 'taboo', text: '不提钱' }] })
  const m = mergeCandidates(st, [{ kind: 'taboo', text: '不提钱。' }, { kind: 'principle', text: '别泄露私聊' }])
  assert.equal(m.fresh.length, 1)
  assert.equal(m.fresh[0].text, '别泄露私聊')
  const ad = adoptCandidate(st, 'nope')
  assert.equal(ad.ok, false)
})

test('候选区清理：括号假原话、半句、同证据回声和近义重复不占位', () => {
  const st = normalizePersona({
    candidates: [
      { id: 'bad-ev', kind: 'preference', text: '好友私聊时会说话', evidence: '（好友私聊会说话）' },
      { id: 'bad-tail', kind: 'catchphrase', text: '叫我大肥鱼，我就来一句：', evidence: '喊我大肥鱼，我就来一句：省三十块，那顿得请他喝汤啊' },
      { id: 'old-same', kind: 'catchphrase', text: '被叫大肥鱼就回一句：省三十块', evidence: '喊我大肥鱼，我就来一句：省三十块，那顿得请他喝汤啊' },
      { id: 'new-same', kind: 'catchphrase', text: '被昵称为“大肥鱼”时有固定回应', evidence: '喊我大肥鱼，我就来一句：省三十块，那顿得请他喝汤啊' },
      { id: 'near-1', kind: 'preference', text: '喜欢短句', evidence: '嗯' },
      { id: 'near-2', kind: 'preference', text: '喜欢短句啊', evidence: '好' },
    ],
  })
  assert.deepEqual(st.candidates.map((c) => c.id), ['new-same', 'near-2'])

  const m = mergeCandidates(st, [
    { kind: 'preference', text: '爱看小说', evidence: '我在看这本小说' },
    { kind: 'preference', text: '爱吃辣', evidence: '（好友私聊会说话）' },
  ])
  assert.deepEqual(m.fresh.map((c) => c.text), ['爱看小说'])
  assert.equal(m.candidates.some((c) => c.text === '爱吃辣'), false)
})
