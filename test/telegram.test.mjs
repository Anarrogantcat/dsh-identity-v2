// Telegram 通道：更新→事件、发送目标、以及「群名片不被丢」的两处关键透传。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adapter, normalizeUpdate, CHANNEL } from '../channels/telegram.js'
import { toChannelEvent } from '../channels/qq.js'

test('telegram 自检全过', () => {
  const r = adapter.selfTest()
  assert.equal(r.ok, true, r.cases.filter((c) => !c.pass).map((c) => `${c.name}: ${c.got}`).join('\n'))
  assert.ok(r.count >= 8)
})

test('私聊 → dm:<id>，带 senderName', () => {
  const r = normalizeUpdate({
    update_id: 1,
    message: {
      message_id: 2,
      chat: { id: 42, type: 'private' },
      from: { id: 42, first_name: '鱼', last_name: '主人' },
      text: '你好',
      date: 1765400100,
    },
  })
  assert.equal(r.ok, true)
  assert.equal(r.data.scope, 'dm:42')
  assert.equal(r.data.channel, CHANNEL)
  assert.equal(r.data.senderName, '鱼 主人')
  assert.equal(r.data.text, '你好')
})

test('群 → group:<chat_id>，图片取最大尺寸 file_id', () => {
  const r = normalizeUpdate({
    update_id: 2,
    message: {
      message_id: 3,
      chat: { id: -100999, type: 'supergroup' },
      from: { id: 7, first_name: 'A' },
      photo: [{ file_id: 'small' }, { file_id: 'big', width: 1280, height: 720 }],
      caption: '看图',
      date: 1765400200,
    },
  })
  assert.equal(r.ok, true)
  assert.equal(r.data.scope, 'group:-100999')
  assert.equal(r.data.scene, 'group')
  assert.equal(r.data.media[0].ref, 'big')
  assert.equal(r.data.text, '看图')
})

test('非消息更新拒绝（callback_query 不是聊天）', () => {
  const r = normalizeUpdate({ update_id: 3, callback_query: { id: 'x' } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'not_allowed')
})

test('outbound：有图有字、空回复不发、没目标不发', () => {
  const ok = adapter.outbound({ text: '画好了', media: [{ kind: 'image', path: 'C:\\a.png' }] }, { groupId: -100999 })
  assert.equal(ok.ok, true)
  assert.equal(ok.data.chatId, '-100999')
  assert.equal(ok.data.images.length, 1)
  assert.equal(adapter.outbound({}, { userId: '42' }).code, 'empty')
  assert.equal(adapter.outbound({ text: 'hi' }, {}).code, 'not_allowed')
})

test('群名片两处透传没被丢：qq 与 telegram 事件都带 senderName', () => {
  // 这是「人卡显示 QQ 号」的根因：makeEvent/toEvent 不认这个字段，通道带了也白带。
  const qq = toChannelEvent({
    post_type: 'message',
    message_type: 'group',
    group_id: 830148935,
    user_id: 1572260731,
    sender: { nickname: '斜月', card: '奇希' },
    message: [{ type: 'text', data: { text: 'hi' } }],
  })
  assert.equal(qq.ok, true)
  assert.equal(qq.data.senderName, '奇希')
  assert.equal(qq.data.senderCard, '奇希')

  const tg = normalizeUpdate({ update_id: 9, message: { message_id: 9, chat: { id: 1, type: 'private' }, from: { id: 1, first_name: '甲' }, text: 'x', date: 1 } })
  assert.equal(tg.ok, true)
  assert.equal(tg.data.senderName, '甲')
})

import { check, claimOwner } from '../core/gate.js'

test('Telegram 主人走 tg-owner 放行（QQ 名单里有别人也照样放行）', () => {
  const ev = { scope: 'dm:1837841933', who: '1837841933', channel: 'telegram' }
  const cfg = {
    scope: {},
    roles: { owners: ['123456'] },
    transport: { telegram: { token: 'x', enabled: true, owners: ['1837841933'] } },
  }
  const r = check({ ev, cfg })
  assert.equal(r.ok, true)
  assert.equal(r.code, 'tg-owner')
  assert.equal(r.isOwner, true)
})

test('Telegram 陌生人还是被拦（不能因为加了 tg 主人就全放）', () => {
  const ev = { scope: 'dm:999', who: '999', channel: 'telegram' }
  const cfg = {
    scope: {},
    roles: { owners: ['123456'] },
    transport: { telegram: { token: 'x', enabled: true, owners: ['1837841933'] } },
  }
  const r = check({ ev, cfg })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'dm-not-listed')
})

test('claimOwner 在 telegram 事件上写 transport.telegram.owners，不写 QQ 名单', async () => {
  const cfg = { scope: {}, roles: { owners: [] }, transport: { telegram: {} } }
  const r = await claimOwner({ ev: { who: '9', channel: 'telegram', scope: 'dm:9' }, cfg, save: async () => ({ ok: true }) })
  assert.equal(r.changed, true)
  assert.deepEqual(cfg.transport.telegram.owners, ['9'])
  assert.equal(cfg.roles.owners.length, 0)
})
