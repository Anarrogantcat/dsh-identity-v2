import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LOCAL_PERSONAS, LOCAL_PERSONA_PRESETS, LOCAL_TASK_PERSONA, LOCAL_PERSONA,
  localPersonaPreset, localPersonaText, localPersonaFor, createLocalTransport, selfTest,
} from '../llm/local.js'
import { SCHEMA, BY_ID, selfTest as settingsSelfTest } from '../core/settings.js'
import { DEFAULTS } from '../core/infra/config.js'

const baseLocal = { baseUrl: 'http://127.0.0.1:11434', model: 'gemma-test', api: 'ollama', timeoutMs: 5000 }

function fakeFetchFor(state) {
  return async (url, init) => {
    state.url = url
    state.body = JSON.parse(init.body)
    return { ok: true, status: 200, text: async () => JSON.stringify({ message: { content: '嗯。', thinking: '' }, done: true }) }
  }
}

test('本机兜底人设：6 种女性性格可选、默认不是助手', () => {
  assert.deepEqual([...LOCAL_PERSONA_PRESETS], ['natural', 'gentle', 'lively', 'tsundere', 'cool', 'clingy'])
  assert.equal(LOCAL_PERSONA_PRESETS.length, 6)
  const lines = new Set()
  for (const id of LOCAL_PERSONA_PRESETS) {
    const p = LOCAL_PERSONAS[id]
    assert.ok(p.label && p.line, id)
    assert.match(p.line, /性格：/, id)
    lines.add(p.line)
    const text = localPersonaText(id)
    assert.match(text, /女性 AI 角色/, id)
    assert.match(text, /大肥鱼（鲸鱼娘）/, id)
    assert.ok(!/鲸鱼娘的助手|你是助手|客服身份/.test(text), `${id} 不应是助手`)
    assert.ok(text.includes(p.line))
  }
  assert.equal(lines.size, 6, '六种性格文本不能重复')
  assert.equal(localPersonaPreset('unknown'), 'natural')
  assert.equal(localPersonaPreset(''), 'natural')
  assert.equal(localPersonaPreset('GENTLE'), 'gentle')
  assert.equal(localPersonaText('bogus'), localPersonaText('natural'))
  assert.equal(LOCAL_PERSONA, localPersonaText('natural'))
})

test('配置与设置面板：llm.local.personaPreset 枚举 + 中文标签 + 默认 natural', () => {
  assert.equal(DEFAULTS.llm.local.personaPreset, 'natural')
  const f = BY_ID['llm.local.personaPreset']
  assert.ok(f, 'settings 缺 llm.local.personaPreset')
  assert.equal(f.type, 'enum')
  assert.deepEqual([...f.options], [...LOCAL_PERSONA_PRESETS])
  for (const id of f.options) assert.ok(f.optionLabels?.[id], `缺中文标签 ${id}`)
  assert.equal(SCHEMA.filter((x) => x.id === 'llm.local.personaPreset').length, 1)
  assert.equal(settingsSelfTest().ok, true)
})

test('聊天请求按所选性格注入 system 最前；每套性格实际发出不同前缀', async () => {
  const seenPrefixes = new Map()
  for (const preset of LOCAL_PERSONA_PRESETS) {
    const st = {}
    const tr = createLocalTransport({ local: { ...baseLocal, personaPreset: preset }, fetchImpl: fakeFetchFor(st) })
    const r = await tr.chat({ system: '原系统人设', user: '在吗' })
    assert.equal(r.ok, true)
    const sys = st.body?.messages?.[0]?.content ?? ''
    assert.match(sys, /女性 AI 角色/)
    assert.ok(sys.includes(LOCAL_PERSONAS[preset].line), `未注入 ${preset}`)
    assert.ok(sys.includes('原系统人设'), '原 system 不能被丢')
    assert.ok(sys.indexOf('女性 AI 角色') < sys.indexOf('原系统人设'), '本机人设要在 system 最前')
    seenPrefixes.set(preset, sys)
  }
  assert.equal(new Set(seenPrefixes.values()).size, LOCAL_PERSONA_PRESETS.length)
  // 不传 preset 时默认 natural
  const st = {}
  const tr = createLocalTransport({ local: baseLocal, fetchImpl: fakeFetchFor(st) })
  await tr.chat({ system: '原系统人设', user: '在吗' })
  assert.ok(st.body.messages[0].content.includes(LOCAL_PERSONAS.natural.line))
})

test('画图/学习/自检用途不套聊天女性性格，改用任务前缀', async () => {
  for (const purpose of ['draw', 'learn']) {
    const st = {}
    const tr = createLocalTransport({ local: { ...baseLocal, personaPreset: 'clingy' }, fetchImpl: fakeFetchFor(st) })
    const r = await tr.chat({ system: '输出 JSON', user: '写提示词', purpose })
    assert.equal(r.ok, true)
    const sys = st.body?.messages?.[0]?.content ?? ''
    assert.ok(sys.includes(LOCAL_TASK_PERSONA), `${purpose} 应使用任务前缀`)
    assert.ok(!/软萌粘人|女性 AI 角色/.test(sys), `${purpose} 不应套聊天性格`)
  }
  assert.equal(localPersonaFor({ purpose: 'draw' }, { personaPreset: 'gentle' }), LOCAL_TASK_PERSONA)
  assert.equal(localPersonaFor({ purpose: 'learn' }, { personaPreset: 'gentle' }), LOCAL_TASK_PERSONA)
  assert.equal(localPersonaFor({ purpose: 'chat' }, { personaPreset: 'gentle' }), localPersonaText('gentle'))
  assert.equal(localPersonaFor({}, { personaPreset: 'cool' }), localPersonaText('cool'))
})

test('local selfTest 全通过（含新手势 presets 与用途分流）', async () => {
  const r = await selfTest()
  assert.equal(r.ok, true, JSON.stringify(r.cases.filter((x) => !x.pass)))
  assert.ok(r.cases.some((x) => /女性性格可选：natural/.test(x.name)))
  assert.ok(r.cases.some((x) => /purpose=draw 不套聊天性格/.test(x.name)))
})

test('帮助卡同步：主帮助 / 人设帮助含本机女性多性格设置', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const main = fs.readFileSync(path.join(root, 'docs/help/help-main.html'), 'utf8')
  const persona = fs.readFileSync(path.join(root, 'docs/help/persona-help.html'), 'utf8')
  for (const html of [main, persona]) {
    assert.match(html, /本机模型人设|本机兜底人设/)
    assert.match(html, /女性/)
    assert.match(html, /温柔体贴+\s*\/|温柔/)
    assert.match(html, /傲娇/)
    assert.match(html, /高冷/)
    assert.match(html, /粘人/)
  }
  assert.match(main, /不是助手/)
})
