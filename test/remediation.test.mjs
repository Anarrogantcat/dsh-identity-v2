import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const roots = []

async function freshRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remediation-'))
  roots.push(dir)
  process.env.IDENTITY_V2_DATA = dir
  const cfg = await import('../core/infra/config.js')
  cfg.resetConfigCache()
  return dir
}

after(async () => {
  try {
    const { drain } = await import('../core/infra/writequeue.js')
    await drain()
  } catch { /* ignore */ }
  for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('非白名单陌生人的 #记得 不会执行、不会写记忆', async () => {
  const dir = await freshRoot()
  const cfgMod = await import('../core/infra/config.js')
  await cfgMod.saveConfig({
    roles: { owners: ['boss'] },
    scope: { enforce: true, groups: ['allowed'], dmUsers: ['boss'] },
    presence: { enabled: false },
  })
  const mind = await import('../core/mind.js')
  const { makeEvent } = await import('../core/event.js')
  const ev = makeEvent({
    id: 'sec-1', at: Date.now(), source: 'chat', channel: 'qq',
    scope: 'group:not-allowed', who: 'stranger', text: '#记得 注入测试',
  }).data
  const r = await mind.handle(ev, { cfg: await cfgMod.loadConfig({ force: true }), now: Date.now() })
  assert.equal(r.ok, true)
  assert.equal(r.data, null)
  assert.equal(fs.existsSync(path.join(dir, 'memory')), false)
})

test('首次私聊认主先于好友放行；后续陌生人不能补位', async () => {
  const gate = await import('../core/gate.js')
  const cfg = {
    roles: { owners: [] },
    scope: { enforce: true, dmUsers: [], dmFromFriends: true, firstDmClaimsOwnership: true },
  }
  const friend = gate.check({ ev: { scope: 'dm:10001', who: '10001', channel: 'qq', isFriend: true }, cfg })
  assert.equal(friend.ok, true)
  assert.equal(friend.claim, true)
  assert.equal(friend.isOwner, true)
  assert.equal(friend.code, 'claim-owner')

  await gate.claimOwner({ ev: { scope: 'dm:10001', who: '10001', channel: 'qq' }, cfg })
  assert.deepEqual(cfg.roles.owners, ['10001'])
  const later = gate.check({ ev: { scope: 'dm:99999', who: '99999', channel: 'qq', isFriend: false }, cfg })
  assert.equal(later.ok, false)
  assert.equal(later.code, 'dm-not-listed')
})

test('QQ 与 Telegram 的主人身份按渠道隔离', async () => {
  const gate = await import('../core/gate.js')
  const cfg = {
    roles: { owners: ['12345'] },
    transport: { telegram: { owners: ['tg-owner'] } },
    scope: { enforce: true, groups: ['g1'] },
  }
  assert.equal(gate.isOwnerEvent({ who: '12345', channel: 'qq' }, cfg), true)
  assert.equal(gate.isOwnerEvent({ who: '12345', channel: 'telegram' }, cfg), false)
  assert.equal(gate.isOwnerEvent({ who: 'tg-owner', channel: 'telegram' }, cfg), true)
  assert.equal(gate.isOwnerEvent({ who: 'tg-owner', channel: 'qq' }, cfg), false)
  const tgOwner = gate.check({ ev: { scope: 'group:g1', who: 'tg-owner', channel: 'telegram' }, cfg })
  assert.equal(tgOwner.ok, true)
  assert.equal(tgOwner.isOwner, true)
})

test('能力层的引擎/定妆写操作做对象级 owner 校验', async () => {
  const dir = await freshRoot()
  const { capabilityEntries } = await import('../capability/builtin.js')
  const entries = capabilityEntries()
  const engine = entries.find((x) => x.id === '引擎')
  const makeface = entries.find((x) => x.id === '定妆')
  const cfg = { roles: { owners: ['boss'] }, draw: { engine: 'krea2', outDir: path.join(dir, 'draws'), characters: [], character: '' } }
  const byMember = await engine.run({
    cfg,
    params: { text: 'qwen', ev: { who: 'member', channel: 'qq' } },
  })
  assert.equal(byMember.ok, false)
  assert.equal(byMember.code, 'not-allowed')
  assert.equal(cfg.draw.engine, 'krea2')

  const face = await makeface.run({
    cfg,
    params: { text: '', ev: { who: 'member', channel: 'qq' } },
  })
  assert.equal(face.ok, false)
  assert.equal(face.code, 'not-allowed')
  assert.equal(fs.existsSync(path.join(dir, 'character')), false)
})

test('承诺：提醒真送达；无执行器动作诚实失败；sweep 不再预扣/双扣', async () => {
  const dir = await freshRoot()
  const cfgMod = await import('../core/infra/config.js')
  cfgMod.resetConfigCache()
  const promise = await import('../core/promise.js')
  const bond = await import('../core/bond.js')
  const t0 = 1_800_000_000_000
  const sent = []
  promise.setDeliver(async (m) => { sent.push(m.text); return { ok: true } })
  try {
    await promise.make({ scope: 'dm:a', who: 'u1', what: '交电费', action: 'remind', when: t0 + 60_000, at: t0 })
    await promise.make({ scope: 'dm:b', who: 'u2', what: '带伞', action: 'text', when: t0 + 60_000, at: t0 })
    const sw = await promise.sweep({ now: t0 + 120_000 })
    assert.equal(sw.data.overdue, 2)
    assert.equal((await bond.score('u2')).data.score, 0, 'sweep 只标 overdue，不应提前扣分')

    const r = await promise.due({ now: t0 + 120_000 })
    assert.equal(r.data.done, 1)
    assert.equal(r.data.failed, 1)
    const items = (await promise.all()).data.items
    const reminder = items.find((x) => x.what === '交电费')
    const umbrella = items.find((x) => x.what === '带伞')
    assert.equal(reminder.status, 'done')
    assert.equal(umbrella.status, 'failed')
    assert.match(umbrella.failReason, /还没接上能真正办这件事的执行器/)
    assert.equal((await bond.score('u1')).data.score, 2, '5 分钟宽限内的提醒算准时 +2')
    assert.equal((await bond.score('u2')).data.score, -3, '失败只结一次中等档 -3')
    assert.equal(sent.length, 2)
    assert.match(sent[1], /没办成/)

    await promise.due({ now: t0 + 180_000 })
    assert.equal((await bond.score('u2')).data.score, -3, '重复 due 不能重复扣')
  } finally {
    promise.setDeliver(null)
  }
})

test('N10 严重档不随时间消退，普通事件仍按半衰', async () => {
  const dir = await freshRoot()
  const bond = await import('../core/bond.js')
  const t0 = 1_800_000_000_000
  await bond.penalty({ who: 'u_severe', level: 'severe', reason: '重要承诺没做到', at: t0 })
  await bond.change({ who: 'u_normal', kind: 'praised', reason: '被夸', at: t0 })
  const severeLater = (await bond.score('u_severe', { now: t0 + 60 * 86400_000 })).data.score
  const normalLater = (await bond.score('u_normal', { now: t0 + 60 * 86400_000 })).data.score
  assert.equal(severeLater, -5)
  assert.ok(normalLater < 2 && normalLater >= 0)
  assert.equal(dir, process.env.IDENTITY_V2_DATA)
})

test('并发读改写不再丢：好感/记忆/配置', async () => {
  const dir = await freshRoot()
  const cfgMod = await import('../core/infra/config.js')
  const bond = await import('../core/bond.js')
  const memory = await import('../core/memory.js')
  const t = Date.now()

  await Promise.all(Array.from({ length: 20 }, (_, i) => bond.change({
    who: 'u_race', kind: 'praised', reason: `并发夸 ${i}`, at: t + i,
  })))
  const bs = await bond.score('u_race', { now: t + 100 })
  assert.equal(bs.data.score, 10)
  assert.equal(bs.data.events, 20)

  await Promise.all(Array.from({ length: 20 }, (_, i) => memory.add(
    { scope: 'group:race', text: `并发记忆 ${i}`, who: 'u_race', at: t + i },
    { cfg: { memory: { personLayer: false } } },
  )))
  const bucket = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'group__race.json'), 'utf8'))
  assert.equal(bucket.items.length, 20)

  await Promise.all([
    cfgMod.saveConfig({ draw: { character: 'PATCH_A' } }),
    cfgMod.saveConfig({ llm: { maxTokens: 888 } }),
  ])
  const c = await cfgMod.loadConfig({ force: true })
  assert.equal(c.draw.character, 'PATCH_A')
  assert.equal(c.llm.maxTokens, 888)
})

test('生产 mind 流程把真实七维情绪传给 intent', async () => {
  await freshRoot()
  const cfgMod = await import('../core/infra/config.js')
  await cfgMod.saveConfig({
    roles: { owners: ['boss'] },
    scope: { enforce: true, groups: ['g1'], dmUsers: [] },
    presence: { enabled: false },
    proactive: { enabled: false },
  })
  const mind = await import('../core/mind.js')
  const mood = await import('../core/mood.js')
  const { makeEvent } = await import('../core/event.js')
  const old = mind.currentImpl()
  const seen = []
  mind.install({
    intent: {
      decide(_ev, opts) {
        seen.push(opts.seven)
        return { ok: true, data: { respond: true, reason: 'probe', hard: true } }
      },
    },
    reply: {
      compose: async () => ({ text: '还行吧' }),
      finish: (text) => ({ ok: true, data: { text, parts: [text], duplicate: false } }),
    },
    catchphrase: { warm: async () => {}, observe: async () => {} },
  })
  try {
    const ev = makeEvent({
      id: 'mood-1', at: Date.now(), source: 'chat', channel: 'qq',
      scope: 'group:g1', who: 'boss', text: '今天天气不错', mentionsMe: false,
    }).data
    const r = await mind.handle(ev, { cfg: await cfgMod.loadConfig({ force: true }), now: Date.now() })
    assert.equal(r.ok, true)
    const snap = await mood.snapshot()
    const seven = snap?.data?.seven ?? snap?.seven
    assert.equal(seen.length, 1)
    assert.equal(typeof seen[0]?.joy, 'number', 'intent 不能再收到空对象')
    assert.ok(Math.abs(seen[0].joy - seven.joy) < 1e-9)
    assert.ok(Math.abs(seen[0].anger - seven.anger) < 1e-9)
  } finally {
    mind.install({ intent: old.intent, reply: old.reply, catchphrase: old.catchphrase })
  }
})

test('坏掉的指令修复：人设/心情/记忆/忘掉/承诺/兑现', async () => {
  await freshRoot()
  const cfgMod = await import('../core/infra/config.js')
  const cfg = await cfgMod.loadConfig({ force: true })
  cfg.scope.enforce = false
  const commands = await import('../core/commands.js')
  const promise = await import('../core/promise.js')
  const ev = { scope: 'dm:boss', who: 'boss', channel: 'qq', text: '' }

  const persona = await commands.dispatch({ ev: { ...ev, text: '#人设' }, cfg })
  assert.equal(persona.handled, true)
  assert.equal(persona.ok, true)

  const mood = await commands.dispatch({ ev: { ...ev, text: '#心情' }, cfg })
  assert.equal(mood.ok, true)
  assert.match(mood.say ?? '', /joy/)

  const remember = await commands.dispatch({ ev: { ...ev, text: '#记得 这是修复后的记忆' }, cfg })
  assert.equal(remember.ok, true)
  const memories = await commands.dispatch({ ev: { ...ev, text: '#记忆' }, cfg })
  assert.equal(memories.ok, true)
  assert.match(memories.say ?? '', /修复后的记忆/)
  const forget = await commands.dispatch({ ev: { ...ev, text: '#忘掉 修复后的记忆' }, cfg })
  assert.equal(forget.ok, true)
  assert.match(forget.say ?? '', /忘了/)

  const t0 = 1_800_000_000_000
  await promise.make({ scope: 'dm:boss', who: 'boss', what: '写整改报告', when: t0 + 3600_000, at: t0 })
  const list = await commands.dispatch({ ev: { ...ev, text: '#承诺' }, cfg })
  assert.equal(list.ok, true)
  assert.match(list.say ?? '', /写整改报告/)
  const done = await commands.dispatch({ ev: { ...ev, text: '#兑现 1' }, cfg, now: t0 + 1000 })
  assert.equal(done.ok, true)
  const item = (await promise.all()).data.items.find((x) => x.what === '写整改报告')
  assert.equal(item.status, 'done')
})

test('N4 privateGroups 走配置；thinking.purge 已注册', async () => {
  await freshRoot()
  const stance = await import('../core/stance.js')
  assert.equal(await stance.isPrivateGroup('group:g1', { stance: { privateGroups: ['g1'] } }), true)
  assert.equal(await stance.isPrivateGroup('group:g2', { stance: { privateGroups: ['g1'] } }), false)
  assert.deepEqual(stance.privateScenesOf({}), ['c2c', 'web'])

  const { grouped } = await import('../core/settings.js')
  const ids = grouped().flatMap((g) => g.items.map((x) => x.id))
  assert.ok(ids.includes('stance.privateGroups'))
  assert.ok(ids.includes('stance.privateScenes'))

  const { bindTicks } = await import('../core/bootstrap.js')
  const ids2 = []
  const fake = { registerTick(t) { ids2.push(t.id); return { ok: true } } }
  const b = bindTicks(fake)
  assert.equal(b.ok, true)
  assert.ok(ids2.includes('thinking.purge'))
})

test('危险操作不再假成功，autonomy.pause 真改 proactive', async () => {
  const dir = await freshRoot()
  const cfgMod = await import('../core/infra/config.js')
  const danger = await import('../core/danger-run.js')
  fs.mkdirSync(path.join(dir, 'memory', 'keep.json'), { recursive: true })
  const cleared = await danger.RUNNERS['memory.clear']()
  assert.equal(cleared.ok, false)
  assert.equal(cleared.done, 0)
  assert.ok(fs.existsSync(path.join(dir, 'memory', 'keep.json')))

  await cfgMod.saveConfig({ proactive: { enabled: true } })
  const paused = await danger.RUNNERS['autonomy.pause']()
  assert.equal(paused.ok, true)
  const cfg = await cfgMod.loadConfig({ force: true })
  assert.equal(cfg.proactive.enabled, false)
  assert.equal('autonomy' in cfg, false)
})

test('审计保留字段不能被调用方 data 覆盖；清理串行且报告真实结果', async () => {
  const dir = await freshRoot()
  const audit = await import('../core/infra/audit.js')
  await audit.drainAudit()
  const now = 1_800_000_000_000
  const r = await audit.audit(
    'mood.change',
    { event: 'forged.event', eventClass: 'bogus', at: 1, scope: 'dm:x', joy: 0.4 },
    { now },
  )
  assert.equal(r.ok, true)
  assert.equal(r.data.event, 'mood.change')
  assert.equal(r.data.eventClass, 'state-change')
  assert.equal(r.data.at, now)
  // 以前未登记的 trait 更新事件现在确实能落盘
  const t = await audit.audit('traits.update', { action: 'probe' })
  assert.equal(t.ok, true)
  for (let i = 1; i <= 3; i++) await audit.audit('reply.out', { len: i }, { now: now + i })
  const p = await audit.purgeAudit(7, { maxLines: 1, now: now + 10 })
  assert.equal(p.ok, true, p.error)
  const lines = await audit.readAudit({ tail: 50 })
  assert.equal(lines.length, 1)
  assert.equal(lines[0]?.event, 'reply.out')
  assert.equal(dir, process.env.IDENTITY_V2_DATA)
})

test('损坏的 config.json 不被下一次 saveConfig 静默覆盖', async () => {
  const dir = await freshRoot()
  const cfgMod = await import('../core/infra/config.js')
  const p = path.join(dir, 'config.json')
  fs.writeFileSync(p, '{bad json', 'utf8')
  cfgMod.resetConfigCache()
  await cfgMod.loadConfig({ force: true })
  const r = await cfgMod.saveConfig({ llm: { maxTokens: 999 } })
  assert.equal(r.ok, false)
  assert.equal(fs.readFileSync(p, 'utf8'), '{bad json')
})

test('调度器持久游标可补跑一次，慢任务不重入', async () => {
  await freshRoot()
  const sched = await import('../core/infra/scheduler.js')
  sched.resetClock()
  const id = `probe.catchup.${Date.now()}`
  let runs = 0
  sched.registerTick({ id, everyMs: 1000, catchUp: true, run: () => ({ n: ++runs }) })
  try {
    await sched.runTick(id)
    sched.advance(5000)
    const c = await sched.catchUp(sched.now())
    assert.ok(c.data.ran.includes(id))
    const before = runs
    const slowId = `${id}.slow`
    let active = 0
    let maxActive = 0
    sched.registerTick({
      id: slowId,
      everyMs: 1000,
      run: async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 40))
        active -= 1
      },
    })
    await Promise.all([sched.runTick(slowId), sched.runTick(slowId)])
    assert.equal(maxActive, 1)
    assert.equal(runs, before)
  } finally {
    await sched.stopScheduler()
    sched.unregisterTick(id)
    sched.unregisterTick(`${id}.slow`)
  }
})

test('并发 due 只领取一次承诺', async () => {
  await freshRoot()
  const promise = await import('../core/promise.js')
  const t = 1_800_000_000_000
  await promise.make({ scope: 'dm:c', who: 'u1', what: '交电费', action: 'remind', when: t + 1000, at: t })
  let calls = 0
  const executor = async () => {
    calls += 1
    await new Promise((r) => setTimeout(r, 20))
    return { ok: true, text: '提醒已发出' }
  }
  promise.setDeliver(async () => ({ ok: true }))
  try {
    const [a, b] = await Promise.all([
      promise.due({ now: t + 2000, executor }),
      promise.due({ now: t + 2000, executor }),
    ])
    assert.equal(calls, 1)
    assert.equal((a.data.done ?? 0) + (b.data.done ?? 0), 1)
  } finally {
    promise.setDeliver(null)
  }
})

test('taskguard 超时后旧 work 未结束前禁止同 key 重入，并传 AbortSignal', async () => {
  await freshRoot()
  const tg = await import('../core/infra/taskguard.js')
  const key = `tg.timeout.${Date.now()}`
  let calls = 0
  let aborted = false
  const r1 = await tg.runTask(
    { key, kind: 'test', runKey: 'k1', timeoutMs: 25, guard: { leaseMs: 5000, backoffBaseMs: 0 } },
    async ({ signal }) => {
      calls += 1
      signal?.addEventListener('abort', () => { aborted = true }, { once: true })
      await new Promise((r) => setTimeout(r, 90))
      return 'late'
    },
  )
  assert.match(String(r1.error), /执行超时/)
  assert.equal(aborted, true)
  assert.equal(calls, 1)

  const r2 = await tg.runTask(
    { key, kind: 'test', runKey: 'k2', timeoutMs: 50, guard: { leaseMs: 5000, backoffBaseMs: 0 } },
    async () => { calls += 1; return 'second' },
  )
  assert.equal(r2.skipped, true, '旧任务还没真正结束，不能重入同 key')
  await new Promise((r) => setTimeout(r, 120))
  const r3 = await tg.runTask(
    { key, kind: 'test', runKey: 'k3', timeoutMs: 100, guard: { leaseMs: 5000, backoffBaseMs: 0 } },
    async () => { calls += 1; return 'third' },
  )
  assert.equal(r3.ran, true)
  assert.equal(r3.result, 'third')
  assert.equal(calls, 2)
})

test('剩余模块并发读改写不再丢：values/stance/experience/catchphrase', async () => {
  const dir = await freshRoot()
  const values = await import('../core/values.js')
  const stance = await import('../core/stance.js')
  const experience = await import('../core/experience.js')
  const catchphrase = await import('../core/catchphrase.js')
  const t = Date.now()
  await Promise.all(Array.from({ length: 20 }, (_, i) => values.noteBehavior({ event: 'reply', aggressive: i % 2 === 0, at: t + i })))
  const v = await values.readAll()
  assert.equal(v.data.behaviors.length, 20)

  await Promise.all(Array.from({ length: 20 }, (_, i) => stance.learn({ topic: '并发测试', delta: -0.25, at: t + i })))
  const st = await stance.all()
  assert.equal(st.data.items.find((x) => x.topic === '并发测试')?.negCount, 20)

  await Promise.all(Array.from({ length: 20 }, (_, i) => experience.record({ scope: 'group:rmw', text: `m${i}`, at: t + i })))
  const win = await experience.window('group:rmw', { now: t + 100, limit: 30 })
  assert.equal((win.data?.turns ?? []).length, 20)

  await Promise.all(Array.from({ length: 20 }, (_, i) => catchphrase.observe({ scope: 'group:rmw', text: `好呀${i}`, at: t + i })))
  const cp = JSON.parse(fs.readFileSync(catchphrase.catchphrasePath('group:rmw'), 'utf8'))
  assert.equal(cp.recent.length, 20)
  assert.equal(dir, process.env.IDENTITY_V2_DATA)
})

test('她自己的第一人称回复进入 judgment；两难取舍与理由回灌人设', async () => {
  await freshRoot()
  const cfgMod = await import('../core/infra/config.js')
  await cfgMod.saveConfig({
    roles: { owners: ['boss'] },
    scope: { enforce: true, groups: ['g1'], dmUsers: [] },
    presence: { enabled: false },
    proactive: { enabled: false },
  })
  const mind = await import('../core/mind.js')
  const traits = await import('../core/traits.js')
  const values = await import('../core/values.js')
  const { makeEvent } = await import('../core/event.js')
  const old = mind.currentImpl()
  let captured = null
  mind.install({
    intent: { decide: () => ({ ok: true, data: { respond: true, reason: 'probe', hard: true } }) },
    reply: {
      compose: async (opts) => {
        captured = opts
        return { text: '我觉得打游戏要适度。' }
      },
      finish: (text) => ({ ok: true, data: { text, parts: [text], duplicate: false } }),
    },
    catchphrase: { warm: async () => {}, observe: async () => {} },
  })
  try {
    await values.recordChoice({
      conflict: 'honesty_vs_kindness', chose: 'b', reason: '他今天情绪不好，先不打击', at: Date.now(),
    })
    const ev = makeEvent({
      id: 'three-1', at: Date.now(), source: 'chat', channel: 'qq',
      scope: 'group:g1', who: 'boss', text: '明天打游戏开黑排位', mentionsMe: false,
    }).data
    const r = await mind.handle(ev, { cfg: await cfgMod.loadConfig({ force: true }), now: Date.now() })
    assert.equal(r.ok, true)
    const item = (await traits.all()).data.items.find((x) => x.topic === '游戏')
    assert.equal(item?.type, 'judgment')
    assert.match(String(item?.judgment ?? ''), /^我觉得打游戏要适度/)
    assert.match(String(captured?.persona ?? ''), /我选了「不伤人」/)
    assert.match(String(captured?.persona ?? ''), /他今天情绪不好/)
  } finally {
    mind.install({ intent: old.intent, reply: old.reply, catchphrase: old.catchphrase })
  }
})

test('后台人格蒸馏不再用旧 data 覆盖刚写回的候选', async () => {
  const dir = await freshRoot()
  const http = await import('node:http')
  const exp = await import('../core/experience.js')
  const pl = await import('../core/personaLearn.js')
  const personaFile = path.join(dir, 'persona-learn.json')
  const now = Date.now()
  for (let i = 0; i < 12; i++) {
    await exp.record({ scope: 'group:bg-distill', who: 'u1', name: '测试群友', text: `背景蒸馏证据${i + 1}`, at: now - 10000 + i })
  }
  const payload = JSON.stringify({ candidates: [{ kind: 'preference', text: '背景蒸出的偏好', evidence: '背景蒸馏证据1' }] })
  const srv = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: payload } }] }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const cfg = {
    persona: { distill: { enabled: true, file: personaFile, intervalMs: 0, minLines: 4 }, adopted: [] },
    llm: { local: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'fake-bg' } },
  }
  try {
    const r = await pl.maybeDistillBackground(cfg)
    assert.equal(r.ok, true, JSON.stringify(r))
    const after = (await pl.loadPersona(cfg)).data
    assert.ok(after.candidates.some((c) => c.text === '背景蒸出的偏好'))
    assert.ok(after.lastDistillAt > 0)
  } finally {
    await new Promise((r) => srv.close(r))
  }
})

test('draw_image 工具产出的图进入最终回复 media，而不是只剩一句文字', async () => {
  await freshRoot()
  const reply = await import('../core/reply.js')
  let calls = 0
  const llm = {
    name: 'fake-tool-draw',
    async generate() {
      calls += 1
      if (calls === 1) {
        return {
          ok: true,
          data: {
            text: '',
            reasoning: '先画出来再回话',
            toolCalls: [{ id: 'draw-1', name: 'draw_image', arguments: JSON.stringify({ text: '水手服少女' }) }],
          },
        }
      }
      return { ok: true, data: { text: '画好了，深蓝水手服那版，回头再看一眼喜不喜欢。', reasoning: '' } }
    },
  }
  const seen = []
  const r = await reply.compose({
    ev: { scope: 'group:tool-draw', text: '画个水手服少女', channel: 'qq', at: Date.now() },
    cfg: {},
    persona: '人设',
    llm,
    tools: [{ name: 'draw_image', description: '画', parameters: { type: 'object', properties: { text: { type: 'string' } } } }],
    toolRunner: async (name, args) => {
      seen.push([name, args])
      return { ok: true, text: '画好了', media: [{ kind: 'image', path: 'D:/tmp/tool-draw.png' }] }
    },
  })
  assert.equal(calls, 2)
  assert.deepEqual(seen, [['draw_image', { text: '水手服少女' }]])
  assert.match(r.text, /画好了/)
  assert.deepEqual(r.media, [{ kind: 'image', path: 'D:/tmp/tool-draw.png' }])
})

test('runTool(draw_image) 把落盘路径带出 media，不带 Buffer', async () => {
  await freshRoot()
  const registry = await import('../core/registry.js')
  const { runTool } = await import('../capability/abilities.js')
  registry.registerCapability({
    id: '画',
    timeoutMs: 1000,
    run: async () => ({ ok: true, data: { say: '画好了，瞧瞧。', saved: { path: 'D:/tmp/tool-draw-2.png' }, bytes: Buffer.from('png') } }),
  })
  try {
    const r = await runTool('draw_image', { text: '猫' }, { ev: { scope: 'group:tool-draw', who: 'u1' }, cfg: {} })
    assert.equal(r.ok, true)
    assert.deepEqual(r.media, [{ kind: 'image', path: 'D:/tmp/tool-draw-2.png' }])
    assert.equal(r.bytes, undefined)
  } finally {
    registry.unregisterCapability('画')
  }
})
