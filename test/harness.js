/**
 * 测试台：假通道 + mock 模型 + 临时数据目录 + 可拨时钟。
 * 脱离真实通道跑，不花 token，不碰真数据。
 *
 * 四个动作（缺一个就不算能跑）：
 *   feed(event)      灌一条，拿回 Reply
 *   feedMany([...])  灌一串，验上下文和防复读
 *   tick(id)         手动触发某个定时任务，不靠 wait
 *   advance(ms)      拨快时钟，验衰减和到期
 *
 * 用法：
 *   node test/harness.js           跑自检
 *   node test/harness.js --smoke   跑阶段 0 验收
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 必须在任何 store 调用之前设好数据目录
const TMP = await mkdtemp(join(tmpdir(), 'dsh-identity-test-'))
process.env.IDENTITY_V2_DATA = TMP

const { handle, install, health } = await import('../core/mind.js')
const { createFakeChannel } = await import('../channels/fake.js')
const { registerChannel, resetAll, snapshot } = await import('../core/registry.js')
const { loadConfig, ensureConfigFile, resetConfigCache } = await import('../core/infra/config.js')
const { audit, readAudit, purgeAudit, selfTest: auditSelfTest, setAuditEnabled, REGISTERED_EVENTS } =
  await import('../core/infra/audit.js')
const { selfTest: redactSelfTest } = await import('../core/infra/redact.js')
const { selfTest: personaSelfTest, buildPersona } = await import('../core/persona.js')
const sched = await import('../core/infra/scheduler.js')
const { runTask, resetGuard, taskState } = await import('../core/infra/taskguard.js')
const { enqueue, drain, resetQueue, atomicWrite } = await import('../core/infra/writequeue.js')
const { dataPath, writeJsonNow, readJson, mtimeOf } = await import('../core/infra/store.js')

/* ---------------- mock LLM ---------------- */

/**
 * 假模型：按队列返回预设文本，不花 token。
 * 用完后进入降级：返回一句固定的人话。
 */
export function createMockLlm(script = []) {
  const queue = [...script]
  const calls = []
  return {
    calls,
    async call(req = {}) {
      calls.push(req)
      if (queue.length) return queue.shift()
      return { ok: true, text: '（mock）嗯。' }
    },
    /** 可测的失败注入 */
    async fail(code = 'timeout') {
      calls.push({ injected: code })
      return { ok: false, code, error: `mock ${code}` }
    },
  }
}

/* ---------------- 测试台 ---------------- */

/**
 * 建一个隔离的测试环境。
 * @param {{llm?:object, channel?:object}} opts
 */
export async function createHarness(opts = {}) {
  resetAll()
  resetQueue()
  resetConfigCache()
  resetGuard()
  sched.resetClock()

  const channel = opts.channel ?? createFakeChannel({ channel: 'fake' })
  registerChannel(channel)
  await ensureConfigFile()
  const cfg = await loadConfig({ force: true })

  const llm = opts.llm ?? createMockLlm()
  install({ llm })

  const replies = []

  /**
   * 灌一条事件，跑完整链路，拿回 Reply。
   * @returns {Promise<{reply:object|null, event:object|null, result:object}>}
   */
  async function feed(text, where = {}) {
    const ev = channel.feed(text, where)
    if (!ev) return { reply: null, event: null, result: { ok: false, code: 'bad_event' } }
    const result = await handle(ev, { cfg })
    const reply = result.ok ? result.data : null
    if (reply) {
      replies.push(reply)
      await channel.outbound(reply) // 假通道自己存一份
    }
    return { reply, event: ev, result }
  }

  /** 灌一串，返回每条的结果 */
  async function feedMany(list) {
    const out = []
    for (const item of list) {
      out.push(await feed(item.text ?? item, item.where ?? item))
    }
    return out
  }

  /**
   * 手动触发一个 tick，不靠等。
   * @param {string} id
   */
  async function tick(id, ctx = {}) {
    return sched.runTick(id, ctx)
  }

  /** 拨快时钟 */
  function advance(ms) {
    return sched.advance(ms)
  }

  /** 清场：先等所有写落定，再删目录（否则 Windows 上会 ENOTEMPTY） */
  async function cleanup() {
    sched.stopScheduler()
    await drain()
    try {
      const { drainAudit } = await import('../core/infra/audit.js')
      await drainAudit()
    } catch {
      /* ignore */
    }
    const { drainGuard } = await import('../core/infra/taskguard.js')
    await drainGuard().catch(() => {})
    // 给 fs 一点时间收尾
    for (let i = 0; i < 5; i++) {
      try {
        await rm(TMP, { recursive: true, force: true })
        return
      } catch {
        await new Promise((r) => setTimeout(r, 50))
      }
    }
  }

  return {
    tmpDir: TMP,
    channel,
    cfg,
    llm,
    replies,
    feed,
    feedMany,
    tick,
    advance,
    cleanup,
    // 透传，方便测试直接用
    handle,
    install,
    health,
    sched,
    runTask,
    enqueue,
    dataPath,
  }
}

/* ---------------- 自检 + 冒烟 ---------------- */

function line(ok, label, detail = '') {
  const mark = ok ? 'ok  ' : 'FAIL'
  console.log(`  ${mark} ${label}${detail ? ' — ' + detail : ''}`)
  return ok
}

/** 各模块单元自检（不需要跑真实链路） */
export function unitSelfTest() {
  console.log('\n[单元自检]')
  let all = true
  const r = redactSelfTest()
  all = line(r.ok, `脱敏三类都挡住（${r.results.length} 个样本）`) && all

  const a = auditSelfTest()
  all = line(a.ok, `审计登记表 ${a.count} 条，分类齐全`) && all

  const p = personaSelfTest()
  const tight = p.results.find((x) => x.budget === 400)
  all = line(p.ok, 'persona 底线在各档预算下都完整', `400 字时 used=${tight?.used}`) && all

  const f = createFakeChannel({ channel: 'probe' })
  const ev = f.feed('你好', { groupId: '123', who: 'u1' })
  all = line(Boolean(ev?.scope === 'group:123'), '假通道能算 scope', ev?.scope)

  return all
}

/** 阶段 0 的八条验收 */
export async function smokeTest() {
  console.log('\n[阶段 0 验收]')
  const h = await createHarness()
  let all = true

  try {
    // 1 七个基础设施全在
    const files = ['store.js', 'config.js', 'writequeue.js', 'audit.js', 'redact.js', 'scheduler.js', 'taskguard.js']
    const present = []
    for (const f of files) {
      try {
        await import(`../core/infra/${f}`)
        present.push(f)
      } catch {
        /* 缺就缺 */
      }
    }
    all = line(present.length === 7, `基础设施七项全在`, `${present.length}/7`) && all

    // 2 handle 能返回 reply
    const one = await h.feed('在吗', { groupId: 'g1', who: 'u1' })
    all = line(Boolean(one.reply?.text), 'mind.handle 能返回 reply', one.reply?.text?.slice(0, 24)) && all

    // 3 事件从 inbound 到 reply 走完全程
    all = line(Boolean(one.event?.scope && one.reply), 'inbound → reply 全程通', one.event?.scope) && all

    // 4 业务模块都还是 stub（允许）
    const hh = await health()
    const stubCount = Object.values(hh.stubs).filter(Boolean).length
    all = line(stubCount >= 4, '四个业务模块仍是 stub（阶段 0 允许）', `${stubCount} 个`)

    // 5 零 channels import（静态检查）
    const { readFile, readdir } = await import('node:fs/promises')
    const { fileURLToPath } = await import('node:url')
    const coreDir = fileURLToPath(new URL('../core/', import.meta.url))
    const offenders = []
    async function walk(dir) {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name)
        if (e.isDirectory()) await walk(p)
        else if (e.name.endsWith('.js')) {
          const src = await readFile(p, 'utf8')
          if (/from\s+['"][^'"]*channels\//.test(src) || /from\s+['"][^'"]*sources\//.test(src)) {
            offenders.push(p)
          }
        }
      }
    }
    await walk(coreDir)
    all = line(offenders.length === 0, 'core/ 里零 channels/sources import', offenders.join(', ')) && all

    // 6 写一个文件能读回来
    const probe = h.dataPath('smoke-probe.json')
    const w = await enqueue(probe, () => writeJsonNow(probe, { hello: 'world', n: 42 }))
    const r = await readJson(probe, null)
    all = line(w.ok && r.data?.hello === 'world' && r.data?.n === 42, '写入能读回（store + queue 通）') && all
    all = line(typeof r.data?.version === 'number', '文件带 version 字段', String(r.data?.version)) && all

    // 7 审计能落盘且脱敏生效
    await audit('reply.out', { scope: 'group:g1', text: 'apiKey=sk-abcdefghijklmnop1234567890', len: 3 })
    const log = await readAudit({ tail: 5 })
    const rawText = JSON.stringify(log)
    const leak = /sk-abcdefghijklmnop/.test(rawText)
    const hasClass = log.every((l) => Boolean(l.eventClass))
    all = line(log.length > 0 && !leak, '审计落盘且脱敏生效', `落盘 ${log.length} 条，泄漏=${leak}`) && all
    all = line(hasClass, '每条审计都带 eventClass') && all

    // 拒写检查
    const bad1 = await audit('not.registered', {})
    const bad2 = await audit('reply.out', {}, { eventClass: 'bogus' })
    all = line(bad1.ok === false && bad2.ok === false, '未登记事件 / 非法分类被拒写')

    // 8 persona 预算 400 底线完整
    const p400 = buildPersona({ scope: 'group:g1', budget: 400 })
    all = line(p400.data.boundariesIntact && p400.data.valuesIntact, 'persona 预算 400 时底线仍完整', `used=${p400.data.used}`) && all

    // 9 scheduler 能拨表触发 tick
    let fired = 0
    sched.registerTick({
      id: 'probe.tick',
      everyMs: 60_000,
      catchUp: false,
      run: () => {
        fired++
        return { fired }
      },
    })
    const t1 = await h.tick('probe.tick')
    h.advance(13 * 3600 * 1000)
    const t2 = await h.tick('probe.tick')
    all = line(t1.ok && t2.ok && fired === 2, 'scheduler 拨表能触发 tick', `fired=${fired}`) && all

    // 10 taskguard 幂等能拦重复（同一天同 runKey）
    let ran = 0
    const g1 = await runTask({ key: 'probe.task', kind: 'test', runKey: 'k1' }, async () => {
      ran++
      return 'x'
    })
    const g2 = await runTask({ key: 'probe.task', kind: 'test', runKey: 'k1' }, async () => {
      ran++
      return 'x'
    })
    all = line(g1.ran === true && g2.skipped === true && ran === 1, 'taskguard 幂等能拦重复执行', `ran=${ran}`) && all

    // 11 租约：跑得慢时第二次被挡
    const slow = runTask({ key: 'probe.lease', kind: 'test', runKey: 'k2', guard: { leaseMs: 50 } }, async () => {
      await new Promise((res) => setTimeout(res, 120))
      return 'slow'
    })
    await new Promise((res) => setTimeout(res, 10))
    const blocked = await runTask({ key: 'probe.lease', kind: 'test', runKey: 'k3', guard: { leaseMs: 50 } }, async () => 'fast')
    await slow
    all = line(blocked.skipped === true, 'taskguard 租约能挡并发', blocked.reason) && all

    // 12 scheduler stop 后无残留 timer
    sched.registerTick({ id: 'probe.tick2', everyMs: 60_000, run: () => ({}) })
    sched.startScheduler({ catchUpEnabled: false })
    const before = sched.activeTimers()
    sched.stopScheduler()
    const after = sched.activeTimers()
    all = line(before > 0 && after === 0, 'stopScheduler 后零残留 timer', `${before} → ${after}`) && all

    // 13 scope 缺失被挡在核心外
    const noScope = await handle({ source: 'chat', channel: 'fake', text: 'x' }, { cfg: h.cfg })
    all = line(noScope.ok === false && noScope.code === 'not_allowed', 'scope 缺失进不了核心') && all

    // 14 分域隔离：group:A 与 group:B 各自独立（阶段 2 前只有事件层能验）
    const a = await h.feed('A 群的话', { groupId: 'A', who: 'ua' })
    const b = await h.feed('B 群的话', { groupId: 'B', who: 'ub' })
    all = line(a.event.scope === 'group:A' && b.event.scope === 'group:B', '分域键各自独立', `${a.event.scope} / ${b.event.scope}`) && all

    // 15 审计清理
    const purged = await purgeAudit(7)
    all = line(purged.ok, 'audit.purge 能跑', JSON.stringify(purged.data)) && all
  } finally {
    await h.cleanup()
  }

  return all
}

/** 阶段 1 验收：情绪能起来、能回落、精力 0 也不装死 */
export async function stage1Test() {
  console.log('\n[阶段 1 验收]')
  const h = await createHarness()
  let all = true

  try {
    const m = await import('../core/mood.js')
    const w = await import('../core/weights.js')

    // 1 单元自检
    const unit = await m.selfTest()
    all = line(unit.ok, '情绪模块 8 条单元自检') && all

    const wt = w.selfTest()
    all = line(wt.ok, '权重公式 12 条单元自检（含 3.32 被夹到 2.0）') && all

    // 2 基线：新库不是七维全高
    const base = await m.snapshot()
    all = line(
      w.SEVEN.every((k) => Math.abs(base.seven[k] - 0.3) < 1e-6),
      '冷启动基线七维各 0.3（不是 0，也不是全高）',
      JSON.stringify(base.seven),
    ) && all

    // 3 负面事件 → anger 上升
    const before = (await m.snapshot()).seven.anger
    await m.fromText('你是不是笨蛋啊，烦死了', { role: 'familiar' })
    const after = (await m.snapshot()).seven.anger
    all = line(after > before, '负面事件让 anger 上升', `${before.toFixed(3)} → ${after.toFixed(3)}`) && all

    // 4 拨表 13 小时 → 回落
    const peak = after
    const nowMs = Date.now()
    const fell = m.decaySeven({ ...base.seven, anger: peak }, 13 * 3600 * 1000)
    all = line(fell.anger < peak, '拨表 13 小时 anger 回落', `${peak.toFixed(3)} → ${fell.anger.toFixed(3)}`) && all
    all = line(fell.anger >= 0.3, '回落到底但不低于基线', String(fell.anger)) && all

    // 5 负面留得比正面久：必须从同一起点比（起点不同就没法比剩余值）
    const sameStart = { ...base.seven, joy: 0.8, anger: 0.8 }
    const after13 = m.decaySeven(sameStart, 13 * 3600 * 1000)
    all = line(
      after13.anger > after13.joy,
      '负面留得比正面久（同起点 0.8，13h 后 anger 剩余 > joy 剩余）',
      `joy=${after13.joy} anger=${after13.anger}`,
    ) && all

    // 6 一路 handle：情绪真的被接进主流程（不是只写在模块里）
    await m.reset()
    const r1 = await h.feed('谢谢大肥鱼，好厉害！', { groupId: 'g1', who: 'u1' })
    const s1 = await m.snapshot()
    all = line(r1.reply && s1.seven.joy > 0.3, 'handle 走完一条消息后 joy 上升（链路真接通）', `joy=${s1.seven.joy}`) && all

    // 7 情绪行能进人设
    const lineText = await m.line()
    all = line(typeof lineText === 'string', '能生成情绪注入行', lineText.slice(0, 40)) && all

    // 8 精力 0 也不装死：调整 needs.rest 到 0，仍然回话
    await m.adjustNeeds({ rest: 0 })
    const tired = await h.feed('在吗', { groupId: 'g1', who: 'u1' })
    all = line(Boolean(tired.reply?.text), '精力 0 仍回话（不装死）', tired.reply?.text?.slice(0, 20)) && all

    // 9 mood.decay tick 能注册并跑
    h.sched.registerTick({
      id: 'mood.decay',
      everyMs: 30 * 60 * 1000,
      catchUp: true,
      run: async ({ now }) => (await m.decay({ now })).data,
    })
    const tickOut = await h.tick('mood.decay')
    all = line(tickOut.ok, 'mood.decay tick 能跑') && all

    // 10 道歉降 anger / sorrow
    await m.reset()
    await m.fromText('笨蛋！烦死了！', { role: 'familiar' })
    const angry = (await m.snapshot()).seven
    await m.apologize()
    const calmed = (await m.snapshot()).seven
    all = line(
      calmed.anger < angry.anger && calmed.sorrow <= angry.sorrow,
      '道歉让 anger/sorrow 下降',
      `anger ${angry.anger} → ${calmed.anger}`,
    ) && all

    // 11 同类事件递减（×0.7^n）
    await m.reset()
    const d1 = await m.apply({ delta: { joy: 0.1 } })
    const d2 = await m.apply({ delta: { joy: 0.1 } })
    const delta1 = d1.data.changes.joy.to - d1.data.changes.joy.from
    const delta2 = d2.data.changes.joy ? d2.data.changes.joy.to - d2.data.changes.joy.from : 0
    all = line(delta2 < delta1, '同类事件连续触发增量递减', `${delta1.toFixed(4)} → ${delta2.toFixed(4)}`) && all
  } finally {
    await h.cleanup()
  }

  return all
}

/* ---------------- CLI ---------------- */

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())
if (isMain || process.argv.includes('--smoke') || process.argv.includes('--stage1') || process.argv.length === 2) {
  const mode = process.argv.includes('--smoke')
    ? 'smoke'
    : process.argv.includes('--stage1')
      ? 'stage1'
      : 'unit'
  let ok = unitSelfTest()
  if (mode === 'smoke') ok = (await smokeTest()) && ok
  if (mode === 'stage1') ok = (await stage1Test()) && ok
  console.log(`\n[汇总] ${ok ? '全部通过' : '有不通过项'}`)
  process.exit(ok ? 0 : 1)
}
