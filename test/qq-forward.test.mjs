// 合并转发：内联内容 + 展开后格式化。以前只有「壳」，内容和图片都看不见（用户实测投诉点）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseRaw, toChannelEvent } from '../channels/qq.js'
import { formatForwardNodes } from '../channels/qq-link.js'

const groupRaw = (segments) => ({
  post_type: 'message',
  message_type: 'group',
  self_id: 10000,
  group_id: 3379408820,
  user_id: 20001,
  time: 1796830500,
  sender: { card: 'IEEE Xplore', nickname: 'IEEE' },
  message: segments,
})

test('id 形式：still keeps the shell marker + the id', () => {
  const r = parseRaw(groupRaw([{ type: 'text', data: { text: '看这个' } }, { type: 'forward', data: { id: 'fw-1' } }]))
  assert.equal(r.ok, true)
  assert.equal(r.data.forward.id, 'fw-1')
  assert.match(r.data.text, /\[合并转发\]/)
})

test('内联节点：把每一段内容和昵称抠到正文里', () => {
  const r = parseRaw(groupRaw([{
    type: 'node',
    data: {
      name: '全迦希里',
      content: [
        { type: 'text', data: { text: '第一行的内容' } },
        { type: 'image', data: { file: 'x.png' } },
      ],
    },
  }, {
    type: 'node',
    data: { nickname: 'IEEE', content: [{ type: 'text', data: { text: '第二行' } }] },
  }]))
  assert.equal(r.ok, true)
  assert.match(r.data.text, /全迦希里：第一行的内容\[图片\]/)
  assert.match(r.data.text, /IEEE：第二行/)
})

test('内联节点没内容：退回 [合并转发] 占位，不吞消息', () => {
  const r = parseRaw(groupRaw([{ type: 'node', data: { name: 'X', content: [] } }]))
  assert.equal(r.ok, true)
  assert.match(r.data.text, /\[合并转发\]/)
})

test('展开后的节点格式化：昵称 + 多行 + 空节点过滤', () => {
  const text = formatForwardNodes([
    { name: '甲', text: '你好' },
    { name: '', text: '  世界  ' },
    { name: '丙', text: '' },
  ])
  assert.equal(text, '甲：你好\n世界')
})

test('超长内容截断到上限并带省略号', () => {
  const long = 'x'.repeat(5000)
  const text = formatForwardNodes([{ name: '甲', text: long }], 100)
  assert.equal(text.length, 101)
  assert.ok(text.endsWith('…'))
})

test('空数组/非数组：给空串，不抛', () => {
  assert.equal(formatForwardNodes([]), '')
  assert.equal(formatForwardNodes(null), '')
  assert.equal(formatForwardNodes(undefined), '')
})

test('toChannelEvent：forward 不在 Event 白名单里，正文只留占位（内容由连接层展开后塞回 text）', () => {
  const ev = toChannelEvent(groupRaw([{ type: 'forward', data: { id: 'fw-9' } }]))
  assert.equal(ev.ok, true)
  assert.match(ev.data.text, /\[合并转发\]/)
  // 连接层要能从 raw.message 里找到 id，不能依赖 ev.data.forward
  assert.equal(ev.data.raw.message.find((s) => s.type === 'forward').data.id, 'fw-9')
})
