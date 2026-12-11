// 群聊画图必须 @ 或 #指令（主人 2026-12-11 20:46）
// 只测这一条规则本身：自然的画图在私聊放行、群聊不 @ 就拦、@ 或 #命令放行。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { allowNaturalDraw } from '../core/mind.js'

test('私聊直接说「画个猫」放行', () => {
  assert.equal(allowNaturalDraw({ scope: 'dm:123', text: '画个猫' }), true)
})

test('群聊没 @ 不画（自然语言）', () => {
  assert.equal(allowNaturalDraw({ scope: 'group:830148935', text: '画个猫', mentionsMe: false }), false)
})

test('群聊 @ 了她就画', () => {
  assert.equal(allowNaturalDraw({ scope: 'group:830148935', text: '画个猫', mentionsMe: true }), true)
})

test('群聊被点名（toMe）也画', () => {
  assert.equal(allowNaturalDraw({ scope: 'group:830148935', text: '画个猫', toMe: true }), true)
})

test('她主动/自己画自己不受限制', () => {
  assert.equal(allowNaturalDraw({ scope: 'group:830148935', text: '画个猫', proactive: true }), true)
  assert.equal(allowNaturalDraw({ scope: 'group:830148935', text: '画个猫', selfDraw: true }), true)
})

test('#指令不走这条规则（命令层先消化，不会进来）', () => {
  // 这里只验证「不 @ 的纯自然语言」被拦；#画 由 commands.js 分支处理，与 allowNaturalDraw 无关
  assert.equal(allowNaturalDraw({ scope: 'group:1', text: '#画 猫' }), false)
})
