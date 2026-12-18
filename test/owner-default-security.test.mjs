// PR #22095 安全审查：默认配置不得让第一个私聊的陌生人自动成为 owner。
// 按推荐路径 A：首次私聊认主默认关闭，只在显式 firstDmClaimsOwnership:true 时才启用。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const roots = []
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-owner-default-'))
roots.push(dir)
process.env.IDENTITY_V2_DATA = dir

const cfgMod = await import('../core/infra/config.js')
const gate = await import('../core/gate.js')
const mind = await import('../core/mind.js')
cfgMod.resetConfigCache()

after(() => {
  gate._clearCodes()
  for (const p of roots) {
    try { fs.rmSync(p, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('默认配置：白名单开启、owners 为空，但首次私聊自动认主关闭', async () => {
  assert.equal(cfgMod.DEFAULTS.scope.enforce, true)
  assert.equal(cfgMod.DEFAULTS.scope.firstDmClaimsOwnership, false)
  const cfg = await cfgMod.loadConfig({ force: true })
  assert.equal(cfg.scope.enforce, true)
  assert.deepEqual(cfg.roles.owners, [])
  assert.equal(cfg.scope.firstDmClaimsOwnership, false)
})

test('默认配置下陌生私聊不认主、不写 owner；好友私聊只放行不升权', async () => {
  const cfg = await cfgMod.loadConfig({ force: true })
  const stranger = gate.check({
    ev: { scope: 'dm:stranger', who: 'stranger', channel: 'qq', isFriend: false },
    cfg,
  })
  assert.equal(stranger.ok, false)
  assert.equal(stranger.code, 'dm-not-listed')
  assert.equal(stranger.isOwner, false)
  assert.equal(stranger.claim, undefined)

  const friend = gate.check({
    ev: { scope: 'dm:friend', who: 'friend', channel: 'qq', isFriend: true },
    cfg,
  })
  assert.equal(friend.ok, true)
  assert.equal(friend.code, 'dm-from-friend')
  assert.equal(friend.isOwner, false, '好友白名单不是 owner')
  assert.equal(friend.claim, undefined)

  const tg = gate.check({
    ev: { scope: 'dm:tg', who: '90001', channel: 'telegram' },
    cfg,
  })
  assert.equal(tg.ok, false)
  assert.equal(tg.code, 'dm-not-listed')
  assert.equal(tg.claim, undefined)

  let saveCalled = false
  const r = await mind.handle(
    { id: 'owner-default-1', scope: 'dm:stranger', source: 'chat', channel: 'fake', who: 'stranger', text: '在吗', at: Date.now() },
    {
      cfg,
      save: async () => { saveCalled = true; return { ok: true } },
      now: Date.now(),
    },
  )
  assert.equal(r.ok, true)
  assert.deepEqual(cfg.roles.owners, [], '陌生私聊不得把自己写进 owners')
  assert.equal(saveCalled, false, '默认路径不得为认主保存配置')
})

test('缺字段或非同值 true 都不放行；显式 firstDmClaimsOwnership:true 才是可选旧行为', () => {
  for (const flag of [undefined, false, 'true', 1, 'yes', {}]) {
    const cfg = { roles: { owners: [] }, scope: { enforce: true, groups: [], dmUsers: [], ...(flag === undefined ? {} : { firstDmClaimsOwnership: flag }) } }
    const r = gate.check({ ev: { scope: 'dm:newbie', who: 'newbie', channel: 'qq', isFriend: false }, cfg })
    assert.equal(r.ok, false, `flag=${String(flag)} 不应自动认主`)
    assert.equal(r.isOwner, false)
    assert.equal(r.claim, undefined)
  }
  const optIn = { roles: { owners: [] }, scope: { enforce: true, groups: [], dmUsers: [], firstDmClaimsOwnership: true } }
  const r = gate.check({ ev: { scope: 'dm:newbie', who: 'newbie', channel: 'qq', isFriend: false }, cfg: optIn })
  assert.equal(r.ok, true)
  assert.equal(r.code, 'claim-owner')
  assert.equal(r.isOwner, true)
  assert.equal(r.claim, true)
})

test('已有本地主人仍正常放行；受信任的 owner 绑定码仍可显式认主', async () => {
  const cfg = await cfgMod.loadConfig({ force: true })
  cfg.roles.owners = ['boss']
  const boss = gate.check({ ev: { scope: 'dm:boss', who: 'boss', channel: 'qq' }, cfg })
  assert.equal(boss.ok, true)
  assert.equal(boss.isOwner, true)
  assert.equal(boss.code, 'owner')

  const tgCfg = structuredClone(cfg)
  tgCfg.transport.telegram.owners = ['tg-boss']
  const tg = gate.check({ ev: { scope: 'dm:tg-boss', who: 'tg-boss', channel: 'telegram' }, cfg: tgCfg })
  assert.equal(tg.ok, true)
  assert.equal(tg.isOwner, true)
  assert.equal(tg.code, 'tg-owner')

  gate._clearCodes()
  const empty = structuredClone(cfg)
  empty.roles.owners = []
  empty.scope.dmUsers = []
  const issued = gate.issueCode({ purpose: 'owner' })
  assert.equal(issued.ok, true)
  const redeemed = await gate.redeemCode({
    code: issued.data.code,
    ev: { scope: 'dm:newboss', who: 'newboss', channel: 'qq' },
    cfg: empty,
    save: async () => ({ ok: true }),
  })
  assert.equal(redeemed.ok, true)
  assert.deepEqual(empty.roles.owners, ['newboss'])
  assert.ok(empty.scope.dmUsers.includes('newboss'))
  const afterBind = gate.check({ ev: { scope: 'dm:newboss', who: 'newboss', channel: 'qq' }, cfg: empty })
  assert.equal(afterBind.ok, true)
  assert.equal(afterBind.isOwner, true)
})

test('gate 自检包含 opt-in 与缺字段默认拒绝两项且全过', async () => {
  gate._clearCodes()
  const st = await gate.selfTest()
  assert.equal(st.ok, true)
  assert.ok(st.cases.some((x) => x.name === '显式 true 才启用首次认主' && x.pass))
  assert.ok(st.cases.some((x) => x.name === '缺字段默认不认主' && x.pass))
})
