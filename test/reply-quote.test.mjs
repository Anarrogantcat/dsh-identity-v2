import { test } from 'node:test'
import assert from 'node:assert/strict'
import { degrade } from '../core/outbound.js'

// 2026-12-14 主人：群里多人说话时要「回复对消息」。
// 判据：能引用的通道（QQ 的 quoteOut）保留 replyTo；不支持的通道摘掉并记账。

test('能引用的通道保留 replyTo', () => {
  const d = degrade({ text: '嗯', replyTo: '12345' }, { quoteOut: true })
  assert.equal(d.reply.replyTo, '12345')
  assert.ok(!d.dropped.includes('quote'))
})

test('不能引用的通道摘掉 replyTo 并记 dropped', () => {
  const d = degrade({ text: '嗯', replyTo: '12345' }, {})
  assert.equal(d.reply.replyTo, null)
  assert.ok(d.dropped.includes('quote'))
})

test('没有 replyTo 时不受影响', () => {
  const d = degrade({ text: '嗯' }, {})
  assert.ok(!('replyTo' in d.reply) || d.reply.replyTo == null)
  assert.ok(!d.dropped.includes('quote'))
})
