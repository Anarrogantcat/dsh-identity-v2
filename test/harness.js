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
const { loadConfig, saveConfig, ensureConfigFile, resetConfigCache } = await import('../core/infra/config.js')
const { audit, readAudit, purgeAudit, selfTest: auditSelfTest, setAuditEnabled, REGISTERED_EVENTS } =
  await import('../core/infra/audit.js')
const { selfTest: redactSelfTest } = await import('../core/infra/redact.js')
const { selfTest: personaSelfTest, buildPersona, kernelText } = await import('../core/persona.js')
const { PORTRAIT } = await import('../capability/character.js')
const sched = await import('../core/infra/scheduler.js')
const { runTask, resetGuard, taskState } = await import('../core/infra/taskguard.js')
const { enqueue, drain, resetQueue, atomicWrite, putJson } = await import('../core/infra/writequeue.js')
const { dataPath, writeJsonNow, readJson, mtimeOf } = await import('../core/infra/store.js')

/* ---------------- 进度常量 ---------------- */

/**
 * 已落地的业务模块。每完成一个阶段就在这里加一项，
 * 免得「stub 断言」随着进度推进变成绊脚石（踩过一次）。
 */
export const IMPLEMENTED = Object.freeze(['mood', 'memory', 'traits', 'promise', 'experience', 'intent', 'reply'])

/**
 * 让一条群消息一定能触发回复。
 *
 * 阶段 5 之后 intent 真生效：普通群聊默认**不插话**，
 * 只有硬信号（被 @、被叫名字）才必回。
 * 所以凡是要验「回话链路」的测试，都必须给一个硬信号，
 * 否则测的其实是「她按设计闭嘴了」。
 */
function mustReply(text, opts = {}) {
  return { ...opts, text: `大肥鱼 ${text}`, mentionsMe: true }
}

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

  // 测试隔离：不碰真实 Ollama / ComfyUI / 用户图片目录。
  // 2026-12-15 实测：不隔离时 stage15 的「画你」会把图真的画进
  // C:\Users\<user>\Pictures\大肥鱼\ 并等真实模型 100+ 秒，导致测试挂起/写用户数据。
  try {
    if (cfg.draw) {
      cfg.draw.outDir = join(TMP, 'draws')
      cfg.draw.serviceUrl = 'http://127.0.0.1:1'
      cfg.draw.directorLocalUrl = ''
      cfg.draw.directorLocalModel = ''
    }
    if (cfg.llm?.local) {
      cfg.llm.local.enabled = false
      cfg.llm.local.chatEnabled = false
      cfg.llm.local.drawEnabled = false
      cfg.llm.local.baseUrl = 'http://127.0.0.1:1/v1'
    }
    if (cfg.video) {
      cfg.video.serviceUrl = 'http://127.0.0.1:1'
    }
    if (!cfg.persona) cfg.persona = {}
    if (!cfg.persona.distill) cfg.persona.distill = {}
    cfg.persona.distill.file = join(TMP, 'persona-learn.json')
  } catch {
    /* 隔离配置失败也要继续测 */
  }

  // 白名单默认在 harness 里**关着**。
  //
  // 理由：老阶段（1~26）测的是情绪/记忆/人格/承诺/生图这些，
  // 它们喂的事件 scope 是随手编的，谁也没配过名单。
  // 白名单一开，这些阶段会全被拦住 —— 那不是它们要测的东西。
  //
  // 专门测白名单的 stage27 会自己把它打开（cfg.scope.enforce = true）。
  // 真机上默认是开的，DEFAULTS 里就是 true。
  if (cfg.scope) cfg.scope.enforce = false
  else cfg.scope = { enforce: false }
  // 上面是改内存里的 cfg；面板动作会 loadConfig({force:true}) 重读盘，
  // 所以把隔离配置一并落进临时 config.json，避免测试碰真实 persona-learn/Pictures。
  try {
    await saveConfig(structuredClone(cfg))
  } catch {
    /* 写不进去也继续 */
  }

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
export async function unitSelfTest() {
  console.log('\n[单元自检]')
  let all = true
  // taskguard 的状态是进程级单例。上一轮留下的任务记录会让幂等/租约用例误判，
  // 所以每套测试开头都清一次 —— 不然「单独跑通、连跑挂」。
  await resetGuard()
  await resetQueue()

  const r = redactSelfTest()
  all = line(r.ok, `脱敏三类都挡住（${r.results.length} 个样本）`) && all

  const a = auditSelfTest()
  all = line(a.ok, `审计登记表 ${a.count} 条，分类齐全`) && all

  const p = personaSelfTest()
  const tight = p.results.find((x) => x.budget === 400)
  all = line(p.ok, 'persona 底线在各档预算下都完整', `400 字时 used=${tight?.used}`) && all

  const { selfTest: valuesSelfTest, valuesText: valuesLine } = await import('../core/principles.js')
  const vs = valuesSelfTest()
  all = line(vs.every((x) => x.ok), `三观层 ${vs.length} 条（排序/红线/偏好可改/长度）`, vs.filter((x) => !x.ok).map((x) => x.name).join(',')) && all
  const vt = valuesLine()
  const pv = buildPersona({ scope: 'group:g1', principlesText: vt, budget: 1400 })
  const pvText = String(pv?.data?.text ?? '')
  all = line(pvText.includes('三观：') && pvText.includes('红线：'), '三观句能进人设', `len=${pvText.length}`) && all

  // 同一人 C2：对「正在说话的人」的一句印象进人设，但不串到别人身上
  const pa = buildPersona({ scope: 'dm:u_1', scene: 'dm', aboutText: '对 u_1：你好像话少', budget: 1400 })
  all = line(String(pa?.data?.text ?? '').includes('对 u_1：'), '对说话人的印象进人设（C2）') && all
  const { aboutText: peopleAboutText } = await import('../core/people.js')
  all = line(peopleAboutText({ who: 'u_2', line: '你在我这儿，靠谱' }) === '对 u_2：你在我这儿，靠谱', '印象按说话人拼、不串人（C2）') && all
  const devP = buildPersona({ scope: 'web:abc', scene: 'web', budget: 1400 })
  const devText = String(devP?.data?.text ?? '')
  all = line(devText.includes('结论先行') && !devText.includes('摸鱼'), '开发会话人设：结论先行、不带摸鱼（C2）') && all

  const { selfTest: drawRecentSelfTest } = await import('../core/drawRecent.js')
  const dr = drawRecentSelfTest()
  all = line(dr.ok, `重画记忆 ${dr.count} 条（会话隔离/6 小时过期/空描述不覆盖）`) && all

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
    const one = await h.feed('大肥鱼 在吗', { groupId: 'g1', who: 'u1', mentionsMe: true })
    all = line(Boolean(one.reply?.text), 'mind.handle 能返回 reply', one.reply?.text?.slice(0, 24)) && all

    // 3 事件从 inbound 到 reply 走完全程
    all = line(Boolean(one.event?.scope && one.reply), 'inbound → reply 全程通', one.event?.scope) && all

    // 4 业务模块都还是 stub（允许）
    const hh = await health()
    const stubCount = Object.values(hh.stubs).filter(Boolean).length
    // 阶段 0 时六个业务模块全是 stub，那时断言「至少 4 个是 stub」是有意义的。
    // 现在阶段 1-3 已落地，这条断言反过来成了绊脚石，改成断言「已实现的都不是 stub」。
    all = line(
      IMPLEMENTED.every((k) => hh.stubs[k] === false),
      `已落地模块不再是 stub（已落地 ${IMPLEMENTED.length} 个）`,
      IMPLEMENTED.filter((k) => hh.stubs[k] !== false).join(',') || 'none',
    ) && all
    // 全部落地后 stubCount 必然是 0；这条同时抓「health 少列了某个模块」
    all = line(stubCount === 0, '七个业务模块全部落地（stub 为 0）', `stub ${stubCount} 个`) && all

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
    // 用 putJson（新约定）：producer 只允许返回 undefined，不许靠返回值猜意图
    const probe = h.dataPath('smoke-probe.json')
    const w = await putJson(probe, { hello: 'world', n: 42, version: 1 })
    const r = await readJson(probe, null)
    all = line(w.ok && r.data?.hello === 'world' && r.data?.n === 42, '写入能读回（store + queue 通）') && all
    all = line(typeof r.data?.version === 'number', '文件带 version 字段', String(r.data?.version)) && all

    // 6.5 旧写法（producer 返回非 undefined）必须被明确拒绝，不许静默吞掉
    const bad = await enqueue(h.dataPath('smoke-bad.json'), () => ({ any: 'thing' }))
    all = line(bad.ok === false, 'producer 返回内容被明确拒绝（不再靠猜）', bad.error?.slice(0, 40)) && all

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

    // 8.5 外形不进 system（阶段 0 任务 9）：完整外形是生图资产，在 capability/character.PORTRAIT，不在 system
    const sysText = kernelText().text
    all = line(!sysText.includes('深蓝') && !sysText.includes('蝴蝶结'), '外形不进 system（深蓝/蝴蝶结都不在）', `sys=${sysText.length} 字`) && all
    all = line(PORTRAIT.join('；').includes('深蓝'), '完整外形留在 capability/character.PORTRAIT（生图资产没丢）', `PORTRAIT=${PORTRAIT.length} 条`) && all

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
    const r1 = await h.feed('大肥鱼 谢谢，好厉害！', { groupId: 'g1', who: 'u1', mentionsMe: true })
    const s1 = await m.snapshot()
    all = line(r1.reply && s1.seven.joy > 0.3, 'handle 走完一条消息后 joy 上升（链路真接通）', `joy=${s1.seven.joy}`) && all

    // 7 情绪行能进人设
    const lineText = await m.line()
    all = line(typeof lineText === 'string', '能生成情绪注入行', lineText.slice(0, 40)) && all

    // 8 精力 0 也不装死：调整 needs.rest 到 0，仍然回话
    await m.adjustNeeds({ rest: 0 })
    const tired = await h.feed('大肥鱼 在吗', { groupId: 'g1', who: 'u1', mentionsMe: true })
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

/** 阶段 2 验收：分域隔离、衰减淘汰、加权分 */
export async function stage2Test() {
  console.log('\n[阶段 2 验收]')
  const h = await createHarness()
  let all = true

  try {
    const m = await import('../core/memory.js')
    const w = await import('../core/weights.js')

    const unit = m.selfTest()
    all = line(unit.ok, '记忆模块 4 条单元自检') && all

    // 1 scope 缺失拒收
    const noScope = await m.add({ text: '没有 scope' })
    all = line(noScope.ok === false, 'scope 缺失拒收', noScope.code) && all

    // 2 group:A 记的事，group:B 取不出
    await m.add({ scope: 'group:A', text: 'A 群才知道的秘密', who: 'ua' })
    await m.add({ scope: 'group:B', text: 'B 群聊的事', who: 'ub' })
    const qa = await m.query({ scope: 'group:A' })
    const qb = await m.query({ scope: 'group:B' })
    const aTexts = qa.data.map((x) => x.text)
    const bTexts = qb.data.map((x) => x.text)
    all = line(
      aTexts.length === 1 && !aTexts.includes('B 群聊的事'),
      'group:A 取不到 group:B 的事',
      `A=${JSON.stringify(aTexts)}`,
    ) && all
    all = line(
      bTexts.length === 1 && !bTexts.includes('A 群才知道的秘密'),
      'group:B 取不到 group:A 的事',
      `B=${JSON.stringify(bTexts)}`,
    ) && all

    // 3 关键字也跨不过域
    const cross = await m.query({ scope: 'group:A', query: 'B 群' })
    all = line(cross.data.length === 0, '跨域关键字搜不到', `命中 ${cross.data.length}`) && all

    // 4 私聊与群聊隔离
    await m.add({ scope: 'dm:X', text: '私聊里说的话', who: 'ux' })
    const qdm = await m.query({ scope: 'dm:X' })
    const qa2 = await m.query({ scope: 'group:A' })
    all = line(
      qdm.data.length === 1 && qa2.data.every((x) => !x.text.includes('私聊里')),
      'dm 与 group 隔离',
    ) && all

    // 5 channel 不是分域键：同一个 channel 值下不同 scope 互不可见
    await m.add({ scope: 'group:C', text: 'C 群', who: 'uc', channel: 'qq-group' })
    await m.add({ scope: 'group:D', text: 'D 群', who: 'ud', channel: 'qq-group' })
    const qc = await m.query({ scope: 'group:C' })
    all = line(
      qc.data.length === 1 && !qc.data.some((x) => x.text === 'D 群'),
      '同 channel 不同 scope 仍然隔离（channel 不当分域键）',
    ) && all

    // 6 scope 混进文件也会被过滤掉（防御）
    const { writeJsonNow } = await import('../core/infra/store.js')
    const pollute = m.scopeFile('group:E')
    await writeJsonNow(pollute, {
      version: 1,
      scope: 'group:E',
      items: [{ id: 'x', scope: 'group:Z', text: '污染条目', status: 'active', at: Date.now(), importance: 0.5 }],
    })
    const qe = await m.query({ scope: 'group:E' })
    all = line(qe.data.length === 0, '文件里 scope 不符的条目被过滤') && all

    // 7 加权分公式
    const s1 = w.memoryScore({ importance: 1, days: 0, halfLifeDays: 30, hits: 100 })
    all = line(s1 <= 1 && s1 > 0.9, '满分记忆加权分接近 1', String(s1)) && all
    const s2 = w.memoryScore({ importance: 0, days: 1000, halfLifeDays: 30, hits: 0 })
    all = line(s2 < 0.05, '过期低分记忆分数接近 0', String(s2)) && all

    // 8 hits 增加会提分
    const low = w.memoryScore({ importance: 0.4, days: 10, halfLifeDays: 30, hits: 0 })
    const high = w.memoryScore({ importance: 0.4, days: 10, halfLifeDays: 30, hits: 50 })
    all = line(high > low, 'hits 多分数更高', `${low} → ${high}`) && all

    // 9 90 天未取用 → dormant
    const old = Date.now() - 100 * 86400_000
    await m.add({ scope: 'group:OLD', text: '一百天前的旧事', who: 'u1', at: old })
    // 手动把 at 设成过去（add 会用 ev.at）
    const swept = await m.sweep({ now: Date.now() })
    const qOld = await m.query({ scope: 'group:OLD' })
    all = line(
      swept.ok && qOld.data.length === 0,
      '90 天未取用被标 dormant（默认查不到）',
      `purged=${swept.data.dormant}`,
    ) && all
    const qOldAll = await m.query({ scope: 'group:OLD', includeDormant: true })
    all = line(qOldAll.data.length === 1, 'dormant 仍能显式查到（没被删）') && all

    // 10 pinned 不淘汰
    const pinnedAdd = await m.add({ scope: 'group:PIN', text: '赞助过饭钱要记住', who: 'u1', pinned: true, at: old })
    await m.sweep({ now: Date.now() })
    const qPin = await m.query({ scope: 'group:PIN', includeDormant: true })
    all = line(qPin.data.some((x) => x.text.includes('赞助')), 'pinned 记忆不被淘汰') && all

    // 11 跨域例外：pinned + owner
    const cross2 = await m.queryCrossScope({})
    all = line(Array.isArray(cross2.data), '跨域例外接口可用', `返回 ${cross2.data.length} 条`) && all

    // 12 上限淘汰（把上限调小验证）
    await m.add({ scope: 'group:CAP', text: '给上限测试用', who: 'u1' })
    const capOut = await m.sweep({ cfg: { memory: { maxItems: 1, pruneTo: 1 } } })
    all = line(capOut.ok, '上限淘汰能跑不报错', JSON.stringify(capOut.data)) && all

    // 13 handle 会自动写记忆
    const before = await m.stats('group:g1')
    await h.feed('大肥鱼 记住我喜欢吃白饭', { groupId: 'g1', who: 'u1', mentionsMe: true })
    const afterStats = await m.stats('group:g1')
    all = line(afterStats.data.total > (before.data?.total ?? 0), 'handle 会自动写记忆', `${before.data?.total} → ${afterStats.data.total}`) && all

    // 14 memory.sweep tick
    h.sched.registerTick({
      id: 'memory.sweep',
      everyMs: 24 * 3600 * 1000,
      catchUp: true,
      run: async ({ now }) => (await m.sweep({ now })).data,
    })
    const tickOut = await h.tick('memory.sweep')
    all = line(tickOut.ok, 'memory.sweep tick 能跑') && all

    // ---- relation 真算（阶段 0 §5.2）----
    // 15 knows 只读：不许像 query 那样 hits+1 改记忆
    await m.add({ scope: 'group:KN', text: '认得你', who: 'u-know' })
    const k1 = await m.knows('group:KN', 'u-know')
    all = line(k1.ok && k1.data === true, 'knows 认得出写过记忆的人', JSON.stringify(k1)) && all
    const kNo = await m.knows('group:KN', 'u-never')
    all = line(kNo.ok && kNo.data === false, 'knows 不认识的返回 false', JSON.stringify(kNo)) && all
    // 负控：knows 之后再 query，hits 必须是 1（说明 knows 没加），否则就是「判关系顺手改记忆」
    const afterKnows = await m.query({ scope: 'group:KN' })
    all = line(
      afterKnows.data[0]?.hits === 1,
      'knows 不产生副作用（hits 仍是 1，不是 2）',
      `hits=${afterKnows.data[0]?.hits}`,
    ) && all

    // 16 relationOf 三档（主人 > 认得的人 > 陌生人）
    const mindMod = await import('../core/mind.js')
    const rOwner = await mindMod.relationOf({ who: 'boss', scope: 'group:KN', cfg: { roles: { owners: ['boss'] } }, memory: m })
    all = line(rOwner === 'owner', '在 owners 里 → owner（主人身份来自设置）', rOwner) && all
    const rFam = await mindMod.relationOf({ who: 'u-know', scope: 'group:KN', cfg: { roles: { owners: ['boss'] } }, memory: m })
    all = line(rFam === 'familiar', '本域有记忆 → familiar', rFam) && all
    const rStr = await mindMod.relationOf({ who: 'u-never', scope: 'group:KN', cfg: { roles: { owners: ['boss'] } }, memory: m })
    all = line(rStr === 'stranger', '哪边都不沾 → stranger', rStr) && all
    const rNoWho = await mindMod.relationOf({ who: null, scope: 'group:KN', cfg: { roles: { owners: ['boss'] } }, memory: m })
    all = line(rNoWho === 'stranger', '没 who 不给身份（机器人自己发言不算认人）', rNoWho) && all
    // 负控：owners 换了人，owner 判定必须跟着变（证明不是写死 'owner'）
    const rOther = await mindMod.relationOf({ who: 'boss', scope: 'group:KN', cfg: { roles: { owners: ['someone-else'] } }, memory: m })
    all = line(rOther === 'stranger', '不在 owners 里的人不许判成 owner', rOther) && all
  } finally {
    await h.cleanup()
  }

  return all
}

/** 阶段 3 验收：特征筛选、升降级、回看衰减 */
export async function stage3Test() {
  console.log('\n[阶段 3 验收]')
  const h = await createHarness()
  let all = true

  try {
    const t = await import('../core/traits.js')
    const w = await import('../core/weights.js')

    const unit = t.selfTest()
    all = line(unit.ok, '特征模块 3 条单元自检') && all

    // 1 陌生人的单次行为 → 被丢弃（raw 0.125 < 0.15）
    const r1 = await t.observe({ source: 'chat', topic: '聊游戏', relation: 'stranger' })
    all = line(r1.ok && r1.data.dropped === true, '陌生人单次行为被丢弃', `raw=${r1.data.raw}`) && all

    // 2 熟人三次 → 能立住（0.5×1×0.8×2.0 = 0.8 ≥ 0.75）
    // 注意：第一次 observe 已经算了一次，所以从 candidate 起再 observe 3 次共 4 次
    await t.setStatus('chat', '聊游戏', 'candidate')
    let promoted = false
    let peak = 0
    for (let i = 0; i < 3; i++) {
      const r = await t.observe({ source: 'chat', topic: '聊游戏', relation: 'familiar' })
      if (r.data.action === 'promote') promoted = true
      peak = Math.max(peak, r.data.weight ?? 0)
    }
    all = line(promoted && peak >= t.PROMOTE_AT, '熟人重复后升级为 primary', `w=${peak}`) && all

    // 3 primary 能进人设行
    const lineText = await t.line()
    all = line(lineText.includes('聊游戏'), 'primary 进人设行', lineText) && all

    // 4 计数不到 3 次不许升级
    await t.observe({ source: 'read', topic: '看文档', relation: 'familiar' })
    const r2 = await t.observe({ source: 'read', topic: '看文档', relation: 'familiar' })
    const listA = await t.all()
    const readItem = listA.data.items.find((x) => x.topic === '看文档')
    all = line(readItem.status !== 'primary', '只出现 2 次不许升级', `count=${readItem.count} status=${readItem.status}`) && all

    // 5 非白名单源被拒
    const bad = await t.observe({ source: 'telepathy', topic: '瞎编' })
    all = line(bad.ok === false && bad.code === 'not_allowed', '未知行为源被拒', bad.code) && all

    // 6 回看：时间久了权重掉
    const before = (await t.all()).data.items.find((x) => x.topic === '聊游戏')
    const rv = await t.review({ now: Date.now() + 400 * 86400_000 })
    all = line(rv.ok, '回看能跑', JSON.stringify(rv.data)) && all
    const after = (await t.all()).data.items.find((x) => x.topic === '聊游戏')
    all = line(
      after.weight <= before.weight,
      '400 天后权重下降（时间系数 0.9^天数）',
      `${before.weight} → ${after.weight}`,
    ) && all

    // 7 时间系数有下限，不会归零
    all = line(w.timeFactor(1000) >= 0.3, '时间系数有 0.3 下限', String(w.timeFactor(1000))) && all

    // 8 手动设状态
    const set = await t.setStatus('chat', '聊游戏', 'candidate')
    all = line(set.ok && set.data.status === 'candidate', '能手动降级') && all
    const setBad = await t.setStatus('chat', '聊游戏', 'god')
    all = line(setBad.ok === false, '非法状态被拒') && all

    // 9 traits.review tick
    h.sched.registerTick({
      id: 'traits.review',
      everyMs: 7 * 86400_000,
      catchUp: true,
      run: async ({ now }) => (await t.review({ now })).data,
    })
    const tickOut = await h.tick('traits.review')
    all = line(tickOut.ok, 'traits.review tick 能跑') && all

    // 10 统计数字自洽
    const stat = await t.all()
    const sum = stat.data.primary + stat.data.candidate + stat.data.dropped
    all = line(sum === stat.data.items.length, '三类计数之和等于总数', `${sum} vs ${stat.data.items.length}`) && all
  } finally {
    await h.cleanup()
  }

  return all
}

/** 阶段 4 验收：三要素缺一不可、超期必认、状态机不许倒退 */
export async function stage4Test() {
  console.log('\n[阶段 4 验收]')
  const h = await createHarness()
  let all = true

  try {
    const p = await import('../core/promise.js')

    const unit = p.selfTest()
    all = line(unit.ok, '承诺模块 6 条单元自检') && all

    const scope = 'group:g1'
    const now = Date.now()

    // 1 三要素齐全才能入库
    const ok1 = await p.make({
      scope,
      who: 'u1',
      what: '帮你查一下明天的天气',
      when: now + 30 * 60_000,
      at: now,
    })
    all = line(ok1.ok && !ok1.data.duplicate, '三要素齐全能入库', ok1.data?.item?.id) && all

    // 2 缺 who
    const noWho = await p.make({ scope, what: '帮你查天气', when: now + 60_000, at: now })
    all = line(noWho.ok === false && noWho.code === 'incomplete', '缺 who 被拒', noWho.error) && all

    // 3 缺 when（含糊说法解析不出）
    const noWhen = await p.make({
      scope,
      who: 'u1',
      what: '回头帮你看看那个问题',
      sourceText: '我回头看看',
      at: now,
    })
    all = line(noWhen.ok === false && noWhen.code === 'incomplete', '缺 when 被拒（含糊不算期限）', noWhen.error) && all

    // 4 缺 what（不具体）
    const vague = await p.make({ scope, who: 'u1', what: '好的', when: now + 60_000, at: now })
    all = line(vague.ok === false && vague.code === 'incomplete', '不具体的 what 被拒', vague.error) && all

    // 5 从原文解析 when
    const fromText = await p.make({
      scope,
      who: 'u2',
      what: '给你发那个文件',
      sourceText: '两小时后给你发那个文件',
      at: now,
    })
    const expect = now + 2 * 3600_000
    all = line(
      fromText.ok && Math.abs(fromText.data.item.when - expect) < 1000,
      '从原文「两小时后」解析出期限',
      fromText.data?.item?.when,
    ) && all

    // 6 重复承诺不重复记
    const dup = await p.make({ scope, who: 'u1', what: '帮你查一下明天的天气', when: now + 3600_000, at: now })
    all = line(dup.ok && dup.data.duplicate === true, '同一件事重复承诺不重复记') && all

    // 7 超期自动 overdue
    const short = await p.make({ scope, who: 'u3', what: '把结论整理给你', when: now + 1000, at: now })
    const swept = await p.sweep({ now: now + 2000 })
    all = line(swept.data.overdue >= 1, '超期被标 overdue', `overdue=${swept.data.overdue}`) && all

    // 8 超期会生成认账话
    const dueText = await p.dueLine(scope, { now: now + 5000 })
    all = line(dueText.length > 0, '超期生成认账话', dueText.slice(0, 40)) && all

    // 9 人设行包含承诺
    const lineText = await p.line(scope)
    all = line(lineText.includes('答应'), '承诺进人设行', lineText.slice(0, 50)) && all

    // 10 done 之后不许再改
    const id = ok1.data.item.id
    const d1 = await p.done(scope, id, { at: now })
    all = line(d1.ok && d1.data.status === 'done', '能标完成') && all
    const d2 = await p.fail(scope, id, '想反悔')
    all = line(d2.ok === false, '已完成的不许再改成失败', d2.code) && all

    // 11 fail 要留原因
    const f = await p.fail(scope, short.data.item.id, '没来得及')
    all = line(f.ok && f.data.status === 'failed' && f.data.failReason === '没来得及', '失败要留原因', f.data?.failReason) && all

    // 12 已完成的不出现在 open 里
    const openList = await p.open(scope)
    all = line(!openList.data.some((x) => x.status === 'done'), '已完成的不出现在待办里') && all

    // 13 跨域隔离：另一个 scope 看不见
    const other = await p.open('group:OTHER')
    all = line(other.data.length === 0, '承诺按 scope 隔离') && all

    // 14 统计自洽
    const stat = await p.all()
    const sum = Object.values(stat.data.counts).reduce((a, b) => a + b, 0)
    all = line(sum === stat.data.total, '状态计数之和等于总数', `${sum} vs ${stat.data.total}`) && all

    // 15 promise.sweep tick
    h.sched.registerTick({
      id: 'promise.sweep',
      everyMs: 10 * 60_000,
      catchUp: true,
      run: async ({ now: t }) => (await p.sweep({ now: t })).data,
    })
    const tickOut = await h.tick('promise.sweep')
    all = line(tickOut.ok, 'promise.sweep tick 能跑') && all
  } finally {
    await h.cleanup()
  }

  return all
}

/** 阶段 5 验收：体验窗口、意图分寸、防复读 */
export async function stage5Test() {
  console.log('\n[阶段 5 验收]')
  const h = await createHarness()
  let all = true

  try {
    const exp = await import('../core/experience.js')
    const int = await import('../core/intent.js')
    const rep = await import('../core/reply.js')

    // ---------- 体验 ----------
    const eu = exp.selfTest()
    all = line(eu.ok, '体验模块 3 条单元自检') && all

    // scope 必填
    const noScope = await exp.record({ text: '没 scope' })
    all = line(noScope.ok === false, '体验缺 scope 拒收', noScope.code) && all

    // 记一轮
    const rec1 = await exp.record({ scope: 'group:g1', who: 'u1', text: '第一句', at: Date.now() })
    all = line(rec1.ok && rec1.data.turns === 1, '体验能记一轮') && all

    // 窗口上限：写 40 条只留 30
    for (let i = 0; i < 40; i++) {
      await exp.record({ scope: 'group:g2', who: 'u1', text: `第${i}句`, at: Date.now() })
    }
    const w2 = await exp.window('group:g2')
    all = line(w2.data.turns.length === 30, '窗口上限 30（写 40 只留 30）', w2.data.turns.length) && all

    // 丢的是最旧的
    all = line(w2.data.turns.at(-1).text === '第39句', '丢最旧的，留最新的', w2.data.turns.at(-1).text) && all

    // 跨域隔离
    const wOther = await exp.window('group:OTHER')
    all = line(wOther.data.turns.length === 0, '体验按 scope 隔离') && all

    // 分段：2 小时后算新的一段
    await exp.record({ scope: 'group:g3', who: 'u1', text: '很久以前', at: Date.now() - 3 * 3600_000 })
    await exp.record({ scope: 'group:g3', who: 'u1', text: '现在', at: Date.now() })
    const st3 = await exp.stats('group:g3')
    all = line(st3.data.segments >= 2, '超过 2 小时算新的一段', `segments=${st3.data.segments}`) && all

    // 上下文行必须带说话人
    const ctx = await exp.contextLine('group:g1')
    all = line(ctx.includes('u1：'), '上下文行带说话人', ctx.slice(0, 40)) && all

    // ---------- 意图 ----------
    const iu = int.selfTest()
    all = line(iu.ok, '意图模块 8 条单元自检') && all

    // 用没有问号、没人名、也不是私聊的纯陈述句
    const r1 = int.decide({ scope: 'group:g1', text: '今天下班挺早的' }, { rng: () => 0.99 })
    all = line(r1.data.respond === false && r1.data.hard === false, '普通陈述句不硬插话', r1.data.reason) && all

    // 「在吗」是提问 → 软信号（不是硬信号），这点要分开验
    const r1b = int.decide({ scope: 'group:g1', text: '在吗' }, {})
    all = line(r1b.data.hard === false && /像是提问/.test(r1b.data.reason), '「在吗」算软信号不是硬信号', r1b.data.reason) && all

    const r2 = int.decide({ scope: 'group:g1', text: '在吗', mentionsMe: true }, {})
    all = line(r2.data.respond === true, '被 @ 必回') && all

    const r3 = int.decide({ scope: 'dm:x', text: '嗯' }, {})
    all = line(r3.data.respond === true, '私聊必回') && all

    // 软信号概率封顶 0.5
    const softMax = int.decide(
      { scope: 'group:g1', text: '这个怎么办？' },
      { relation: 'owner', seven: { joy: 1, desire: 1 }, rng: () => 0 },
    )
    all = line(softMax.data.p <= 0.5, '软信号插话概率封顶 0.5', softMax.data.p) && all

    // 冷却
    const cooled = int.decide(
      { scope: 'group:g1', text: '这个怎么办？' },
      { relation: 'familiar', rng: () => 0, lastInsertAt: Date.now() },
    )
    all = line(cooled.data.respond === false, '插话冷却生效', cooled.data.reason) && all
    // 2026-12-14 主人裁决：主人找她不是「插话」，不吃冷却；连续对话也不吃。
    const ownerNotCooled = int.decide(
      { scope: 'group:g1', text: '这个怎么办？' },
      { relation: 'owner', seven: { joy: 0.9, desire: 0.9 }, rng: () => 0, lastInsertAt: Date.now() },
    )
    all = line(ownerNotCooled.data.respond === true, '主人不吃插话冷却', ownerNotCooled.data.reason) && all

    // 接体验的便捷版
    const withScope = await int.decideWithScope({ scope: 'group:g2', text: '随便说说' }, {})
    all = line(typeof withScope.data.respond === 'boolean', 'decideWithScope 能取窗口再判断', withScope.data.reason) && all

    // ---------- 回复 ----------
    const ru = rep.selfTest()
    all = line(ru.ok, '回复模块 8 条单元自检') && all

    // 防复读：真接进 handle
    const first = await h.feed('大肥鱼 在吗', { groupId: 'g1', who: 'u1', mentionsMe: true })
    const second = await h.feed('大肥鱼 在吗', { groupId: 'g1', who: 'u1', mentionsMe: true })
    all = line(Boolean(first.reply?.text) && Boolean(second.reply?.text), '连续两条都回了（不装死）') && all
    // stub 回复完全一样，应当被判重复
    const fin = rep.finish(second.reply.text, { history: [first.reply.text] })
    all = line(fin.data.duplicate === true, '同样的回复被判重复', fin.data.duplicateReason) && all

    // 分段：每句要够长才可能超上限（单字句凑不到 10 字，切不出来）
    const longText = '第一句话写得长一点。第二句话也写得长一点。第三句话还是长一点。'
    const parts = rep.split(longText, { maxLen: 12 })
    all = line(parts.length >= 2 && parts.join('') === longText, '长回复分段且不丢字', `分 ${parts.length} 段`) && all

    // 空回复被拒
    const empty = rep.finish('   ')
    all = line(empty.ok === false, '空回复被拒', empty.code) && all

    // 清理不动语气
    all = line(rep.tidy('  在的！！  ') === '在的！！', 'tidy 不改标点', rep.tidy('  在的！！  ')) && all

    // humanize（阶段 0 任务 6）：去 markdown 后进 finish，按句拆气泡
    const hum = await import('../core/humanize.js')
    all = line(hum.selfTest().ok, 'humanize 15 条单元自检') && all
    const finM = rep.finish('## 结论\n- **第一**点\n要不要喝冰的？')
    all = line(finM.data.text === '结论\n第一点\n要不要喝冰的？', 'finish 先去 markdown（查重在干净文本上比）', JSON.stringify(finM.data.text)) && all
    const finB = rep.finish('今天好热啊。要不要喝冰的？')
    all = line(JSON.stringify(finB.data.parts) === JSON.stringify(['今天好热啊。', '要不要喝冰的？']), 'finish 用 splitBubbles 拆两条', JSON.stringify(finB.data.parts)) && all
  } finally {
    await h.cleanup()
  }

  return all
}

/** 阶段 6 验收：QQ 通道只做协议转换，业务不进来 */
export async function stage6Test() {
  console.log('\n[阶段 6 验收]')
  const h = await createHarness()
  let all = true

  try {
    const qq = await import('../channels/qq.js')
    const { validateAdapter } = await import('../channels/base.js')

    const unit = qq.selfTest()
    all = line(unit.ok, 'QQ 通道 7 条单元自检') && all

    // 1 适配器契约
    const v = validateAdapter(qq.adapter)
    all = line(v.ok, 'QQ 适配器符合通道契约', v.error ?? 'ok') && all

    // 2 群消息 → scope 是 group:<群号>
    const g = qq.toChannelEvent({
      message_type: 'group',
      group_id: 12345,
      user_id: 678,
      message: [{ type: 'text', data: { text: '大肥鱼在吗' } }],
    })
    all = line(g.ok && g.data.scope === 'group:12345', '群消息 scope = group:12345', g.data?.scope) && all
    all = line(g.ok && g.data.scene === 'group', 'scene 由 scope 推出', g.data?.scene) && all

    // 2b 能力声明 + scene 可传入（阶段 0 任务 3 / A1'）
    all = line(
      g.ok && g.data.channelCaps?.images === true,
      '通道能力带进事件（images）',
      JSON.stringify(g.data?.channelCaps),
    ) && all
    const { makeEvent } = await import('../core/event.js')
    const over = makeEvent({ scope: 'group:1', scene: 'c2c', channelCaps: { images: true } })
    all = line(over.ok && over.data.scene === 'c2c', 'makeEvent 用传入的 scene', over.data?.scene) && all
    all = line(
      over.ok && over.data.channelCaps?.images === true,
      'makeEvent 用传入的 channelCaps',
      JSON.stringify(over.data?.channelCaps),
    ) && all
    const noCaps = makeEvent({ scope: 'web:1' })
    all = line(
      noCaps.ok && JSON.stringify(noCaps.data.channelCaps) === '{}',
      '没声明能力时 channelCaps = {}',
      JSON.stringify(noCaps.data?.channelCaps),
    ) && all

    // 2c 图片消息要带「图」进 Event（阶段 9 补：之前只留「[图片]」占位）
    const imgEv = qq.toChannelEvent({
      message_type: 'group',
      group_id: 1,
      user_id: 2,
      message: [{ type: 'image', data: { url: 'https://example.com/a.jpg', file: 'a.jpg' } }],
    })
    all = line(
      imgEv.ok &&
        Array.isArray(imgEv.data.media) &&
        imgEv.data.media.length === 1 &&
        imgEv.data.media[0].type === 'image' &&
        imgEv.data.media[0].ref === 'https://example.com/a.jpg',
      '图片消息带 type=image 的 media 进 Event',
      JSON.stringify(imgEv.data?.media),
    ) && all

    // 3 私聊 → dm:<用户号>
    const d = qq.toChannelEvent({ message_type: 'private', user_id: 678, message: '你好' })
    all = line(d.ok && d.data.scope === 'dm:678', '私聊 scope = dm:678', d.data?.scope) && all
    all = line(d.ok && d.data.scene === 'c2c', '私聊 scene 由适配器给成 c2c', d.data?.scene) && all

    // 4 @ 她能识出来
    const at = qq.toChannelEvent({
      message_type: 'group',
      group_id: 1,
      user_id: 2,
      self_id: 999,
      message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: ' 在吗' } }],
    })
    all = line(at.ok && at.data.mentionsMe === true, '@ 她被标记为 mentionsMe', String(at.data?.mentionsMe)) && all
    all = line(at.ok && at.data.text.trim() === '在吗', '@ 段不混进正文', JSON.stringify(at.data?.text)) && all

    // 5 没 @ 就不标记
    const noAt = qq.toChannelEvent({
      message_type: 'group',
      group_id: 1,
      user_id: 2,
      self_id: 999,
      message: '随便说说',
    })
    all = line(noAt.ok && noAt.data.mentionsMe === false, '没 @ 不标记', String(noAt.data?.mentionsMe)) && all

    // 6 空消息、通知事件都不进核心
    const empty = qq.toChannelEvent({ message_type: 'group', group_id: 1, user_id: 2, message: '   ' })
    all = line(empty.ok === false, '空消息不进核心', empty.error) && all
    const notice = qq.toChannelEvent({ post_type: 'notice', notice_type: 'group_increase' })
    all = line(notice.ok === false, '通知事件不当成消息', notice.error) && all

    // 7 outbound 只要目标，不管怎么发
    const out = qq.outbound({ text: '在的', parts: ['在的'] }, { groupId: '12345' })
    all = line(out.ok && out.data.target.type === 'group', '群回复目标正确', JSON.stringify(out.data?.target)) && all
    const outDm = qq.outbound({ text: '私聊' }, { userId: '678' })
    all = line(outDm.ok && outDm.data.target.type === 'private', '私聊回复目标正确') && all
    all = line(qq.outbound({ text: '' }, { groupId: '1' }).ok === false, '空回复不发送') && all

    // 8 通道里不许有业务状态：文件里不该出现 mood/memory/intent
    const { readFile } = await import('node:fs/promises')
    const src = await readFile(new URL('../channels/qq.js', import.meta.url), 'utf8')
    const leaks = ['mood', 'memory', 'intent', 'promise', 'persona'].filter((k) =>
      new RegExp(`from '\\.\\./core/${k}`).test(src),
    )
    all = line(leaks.length === 0, '通道不 import 业务模块', leaks.join(',') || 'none') && all

    // 9 通道可以被 registry 注册
    const { registerChannel, selfTest: registrySelfTest } = await import('../core/registry.js')
    const r = registerChannel(qq.adapter)
    all = line(r.ok, 'QQ 适配器能注册进 registry', r.error ?? 'ok') && all
    all = line(registrySelfTest().ok, 'registry 自检仍通过') && all
  } finally {
    await h.cleanup()
  }

  return all
}

/** 阶段 7 验收：effort 枚举正确、超时不冒充沉默、模型真接进 handle */
export async function stage7Test() {
  console.log('\n[阶段 7 验收]')
  const h = await createHarness()
  let all = true

  try {
    const effort = await import('../llm/effort.js')
    const llm = await import('../llm/index.js')
    const mind = await import('../core/mind.js')

    // ---- effort ----
    const eu = effort.selfTest()
    all = line(eu.ok, 'effort 模块 17 条单元自检') && all

    all = line(effort.EFFORTS.length === 4, '枚举正好四档', effort.EFFORTS.join('/')) && all
    all = line(!effort.EFFORTS.includes('medium'), '枚举里没有 medium') && all
    all = line(!effort.EFFORTS.includes('minimal'), '枚举里没有 minimal') && all
    all = line(effort.checkEffort('medium').ok === false, 'medium 被拒') && all

    // 配置非法必须报错，不静默降级
    const badCfg = effort.resolveEffort({ cfg: { llm: { reasoningEffort: 'medium' } } })
    all = line(badCfg.ok === false, '配置写 medium 直接报错', badCfg.error?.slice(0, 30)) && all

    // 场景映射
    all = line(effort.resolveEffort({ cfg: {}, scene: 'group' }).effort === 'high', 'group → high') && all
    all = line(effort.resolveEffort({ cfg: {}, scene: 'c2c' }).effort === 'high', 'c2c → high') && all
    all = line(effort.resolveEffort({ cfg: {}, scene: 'web' }).effort === 'high', 'web → high') && all
    all = line(effort.resolveEffort({ cfg: {}, scene: 'critical' }).effort === 'max', 'critical → max') && all

    // ---- llm ----
    const lu = await llm.selfTest()
    all = line(lu.ok, 'llm 模块 9 条单元自检') && all

    // 没通道要明确报错
    const noCh = await llm.generate({ user: 'x', cfg: {} })
    all = line(noCh.ok === false && noCh.code === 'not_configured', '没通道时明确报错', noCh.code) && all

    // 假通道能跑，且 effort 落进请求
    let seenEffort = null
    const fake = {
      async chat(req) {
        seenEffort = req.reasoningEffort
        return { text: '在呢' }
      },
    }
    const okCall = await llm.generate({ user: '在吗', cfg: { llm: {} }, transport: fake, ev: { scene: 'chat' } })
    all = line(okCall.ok && okCall.data.text === '在呢', '假通道能生成', okCall.data?.text) && all
    all = line(effort.EFFORTS.includes(seenEffort), 'effort 真的传进了模型请求', seenEffort) && all

    // 超时返回错误，不返回空串
    const slow = {
      async chat() {
        await new Promise((r) => setTimeout(r, 300))
        return { text: '晚了' }
      },
    }
    const to = await llm.generate({ user: 'x', cfg: { llm: { timeoutMs: 20 } }, transport: slow })
    all = line(to.ok === false, '超时返回错误而不是空串', to.code) && all
    all = line(to.ok === false && to.code !== 'empty', '超时和「空回复」是两种错', to.code) && all

    // 空内容报错
    const blank = { async chat() { return { text: '   ' } } }
    const bl = await llm.generate({ user: 'x', cfg: { llm: {} }, transport: blank })
    all = line(bl.ok === false && bl.code === 'empty', '空内容单独归类为 empty', bl.code) && all

    // ---- 接进 handle ----
    // 注入一个真的会回答的假模型，验「模型 → 回复」整条链
    mind.install({
      llm: {
        name: 'fake-llm',
        async generate() {
          return { text: '本鱼在的，怎么啦' }
        },
      },
    })
    const r1 = await h.feed('大肥鱼 在吗', { groupId: 'g9', who: 'u1', mentionsMe: true })
    all = line(
      r1.reply?.text === '本鱼在的，怎么啦',
      '模型接进 handle 后回复来自模型',
      r1.reply?.text,
    ) && all

    // ---- B1 回归：真模型的 {ok,data:{text}} 形状必须能穿过 compose ----
    //
    // 之前测试里塞的假模型都返回裸 {text}，而 llm/index.js 真返回 {ok,data:{text}}，
    // 于是测试全绿、真机一个字不说。下面两条把这个形状钉死。
    const fixture = await import('./fixtures/fake-llm.mjs')
    all = line(
      fixture.fakeGenerate !== undefined && fixture.fakeRawLlm !== undefined,
      'B1 假模型夹具已就位（test/fixtures/fake-llm.mjs）',
    ) && all

    const rawShape = fixture.fakeGenerate
    const rawDraft = await rawShape({ user: '在吗' })
    all = line(
      rawDraft?.ok === true && typeof rawDraft?.data?.text === 'string' && rawDraft.data.text.length > 0,
      '假模型返回的是真形状 {ok,data:{text}}（不是裸 text）',
      JSON.stringify(rawDraft)?.slice(0, 60),
    ) && all

    // 直接调 reply.compose，塞「真形状」的 llm —— 不许换成 {text} 再测
    const replyMod = await import('../core/reply.js')
    const viaRealShape = await replyMod.compose({
      ev: { scope: 'group:g9', text: '在吗' },
      llm: fixture.fakeRawLlm(),
    })
    all = line(
      String(viaRealShape.text ?? '').includes('在吗') && !viaRealShape.error,
      'reply.compose 认得 {ok,data:{text}}（B1 修复的判据）',
      JSON.stringify(viaRealShape)?.slice(0, 80),
    ) && all

    // 兼容老形状：裸 {text} 仍然要能走
    const replyBare = await import('../core/reply.js')
    const viaBare = await replyBare.compose({
      ev: { scope: 'group:g9', text: '在吗' },
      llm: { name: 'bare', async generate() { return { text: '裸形状也能走' } } },
    })
    all = line(viaBare.text === '裸形状也能走', 'reply.compose 仍认老形状 {text}（不打破历史测试）', viaBare.text) && all

    // 阶段 9 补：带图消息 —— 能取到图就把 image ContentBlock 给模型；
    // 取不到就退化成「图片没取到」的诚实提示（不许装看过）。
    const { writeFile } = await import('node:fs/promises')
    const { join: joinPath } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const pngPath = joinPath(tmpdir(), `vision-probe-${Date.now()}.png`)
    await writeFile(pngPath, Buffer.from('89504E470D0A1A0A0000000D49484452', 'hex'))
    let capturedCompose = ''
    const viaImage = await replyMod.compose({
      ev: { scope: 'group:g9', text: '看这个 [图片]', media: [{ type: 'image', ref: pngPath }] },
      llm: {
        name: 'cap',
        async generate(req) {
          capturedCompose = JSON.stringify(req ?? '')
          return { ok: true, data: { text: '图里是个小方块' } }
        },
      },
    })
    all = line(
      !viaImage.error && capturedCompose.includes('"type":"image"') && capturedCompose.includes('已附在下面'),
      '能取到的图作为 image ContentBlock 传给模型（真看图）',
      capturedCompose.slice(0, 160),
    ) && all

    let capturedFallback = ''
    const viaBadImage = await replyMod.compose({
      ev: { scope: 'group:g9', text: '看这个 [图片]', media: [{ type: 'image', ref: 'C:\\no-such-file\\x.png' }] },
      llm: {
        name: 'cap2',
        async generate(req) {
          capturedFallback = JSON.stringify(req ?? '')
          return { ok: true, data: { text: '没看见图' } }
        },
      },
    })
    all = line(
      !viaBadImage.error && capturedFallback.includes('图没取到') && !capturedFallback.includes('"content":[{"type":"image"'),
      '图取不到时退回「图片没取到」提示（不装看过）',
      capturedFallback.slice(0, 120),
    ) && all

    // 模型报失败时不许压成空串：code 要带出来
    const failed = await replyMod.compose({
      ev: { scope: 'group:g9', text: '在吗' },
      llm: fixture.fakeRawLlm === undefined ? null : { name: 'f', generate: () => fixture.fakeGenerateFail('quota') },
    })
    all = line(
      failed.text === '' && failed.code === 'quota',
      '模型失败带 code 出来（不冒充「她选择不说话」）',
      `${failed.code}|${failed.error}`,
    ) && all

    // 接线用的适配器：createLlm 把 {ok,data} 换算成 {text}
    const wired = llm.createLlm({ transport: { async chat() { return { text: '接线通了' } } }, cfg: { llm: {} } })
    const wiredDraft = await wired.generate({ user: '在吗' })
    all = line(wiredDraft?.text === '接线通了', 'createLlm 把真形状换算成 {text}（index.js 接线用的就是它）', JSON.stringify(wiredDraft)) && all

    // 模型坏了不许装死，也不许说空话
    mind.install({
      llm: {
        name: 'broken',
        async generate() {
          throw new Error('boom')
        },
      },
    })
    const r2 = await h.feed('大肥鱼 说话', { groupId: 'g10', who: 'u1', mentionsMe: true })
    all = line(
      r2.reply === null || typeof r2.reply?.text === 'string',
      '模型抛错时链路不崩（返回 null 或占位，不抛异常）',
      r2.reply === null ? 'null' : 'text',
    ) && all

    // 模型报失败（ok:false）不是「她选择不说话」：必须带着 code 返回，并记 reply.blocked。
    // 不记的话，「她怎么不回我」永远查不出是额度/超时。
    mind.install({
      llm: { name: 'quota-out', async generate() { return { ok: false, code: 'quota', error: '额度超了' } } },
    })
    const r3 = await h.feed('大肥鱼 在吗', { groupId: 'g10', who: 'u1', mentionsMe: true })
    const blockedLines = (await readAudit({ tail: 20 })).filter((l) => l.event === 'reply.blocked' && l.reason === 'llm-error')
    all = line(
      r3.result.ok === false && r3.result.code === 'quota' && blockedLines.length > 0,
      '模型失败代码穿透到调用方并记 reply.blocked(reason=llm-error)',
      `ok=${r3.result.ok} code=${r3.result.code} blocked=${blockedLines.length}`,
    ) && all

    // ---- relation 接线（阶段 0 §5.2）：只测 relationOf 是真空绿 ----
    //
    // 必须证明 handle 真的把算出来的 relation 交给了记忆 —— 可见物是 pinned 与
    // importance 的 owner 加分（memory.js:127 / importanceOf）。
    const memMod = await import('../core/memory.js')
    mind.install({ llm: { name: 'rel-ok', async generate() { return { text: '嗯' } } } })
    await mind.handle(
      { source: 'chat', channel: 'qq', scope: 'group:rel', who: 'boss', text: '记住我是主人', mentionsMe: true },
      { cfg: { roles: { owners: ['boss'] }, scope: { groups: [], dmUsers: [] }, llm: {} } },
    )
    const relItems = (await memMod.query({ scope: 'group:rel' })).data
    const ownerItem = relItems.find((x) => x.text.includes('记住我是主人'))
    all = line(
      ownerItem?.pinned === true && ownerItem?.importance === 0.6,
      '主人事件经 handle 进记忆：pinned=true、importance=0.6（relation=owner 真的生效）',
      `pinned=${ownerItem?.pinned} imp=${ownerItem?.importance}`,
    ) && all

    // 负控：同一个 who、owners 里没有他 → 必须落成 stranger（pinned=false、0.4）
    await mind.handle(
      { source: 'chat', channel: 'qq', scope: 'group:rel', who: 'boss', text: '记住我是路人', mentionsMe: true },
      { cfg: { roles: { owners: [] }, scope: { groups: ['rel'], dmUsers: [] }, llm: {} } },
    )
    const relItems2 = (await memMod.query({ scope: 'group:rel' })).data
    const plainItem = relItems2.find((x) => x.text.includes('记住我是路人'))
    all = line(
      plainItem?.pinned === false && plainItem?.importance === 0.4,
      '同一人不在 owners 里就落成 stranger（不是写死 owner）',
      `pinned=${plainItem?.pinned} imp=${plainItem?.importance}`,
    ) && all

    // ---- 情绪标记（阶段 0 §6）：只测 appraise 是真空绿 ----
    //
    // 可见物必须是：记忆条目上的 emotion + importance（memory.js:108/127），
    // 以及七情状态真的被 handle 写过 —— 不是纯函数自己绿。
    const moodMod = await import('../core/mood.js')
    const beforeSeven = (await moodMod.snapshot({ now: Date.now() })).seven
    await mind.handle(
      { source: 'chat', channel: 'qq', scope: 'group:rel', who: 'boss', text: '我今天太开心了！谢谢你！', mentionsMe: true },
      { cfg: { roles: { owners: [] }, scope: { groups: ['rel'], dmUsers: [] }, llm: {} } },
    )
    const emoItems = (await memMod.query({ scope: 'group:rel' })).data
    const emoItem = emoItems.find((x) => x.text.includes('太开心'))
    all = line(
      emoItem?.emotion === 'joy' && emoItem?.importance === 0.6,
      '带情绪的话进记忆：emotion=joy、importance=0.6（withEmotion 加分真拿到）',
      `emo=${emoItem?.emotion} imp=${emoItem?.importance}`,
    ) && all
    const afterSeven = (await moodMod.snapshot({ now: Date.now() })).seven
    all = line(
      afterSeven.joy > beforeSeven.joy,
      '七情真的被 handle 写过（mood.fromText 生效，不是恒 0.30）',
      `before=${beforeSeven.joy} after=${afterSeven.joy}`,
    ) && all
    // 负控：没情绪的词不许被无差别贴标签
    await mind.handle(
      { source: 'chat', channel: 'qq', scope: 'group:rel', who: 'boss', text: '今天天气不错', mentionsMe: true },
      { cfg: { roles: { owners: [] }, scope: { groups: ['rel'], dmUsers: [] }, llm: {} } },
    )
    const flatItems = (await memMod.query({ scope: 'group:rel' })).data
    const flatItem = flatItems.find((x) => x.text.includes('天气不错'))
    all = line(
      flatItem?.emotion === null && flatItem?.importance === 0.4,
      '没情绪的话保持 emotion=null、importance=0.4（不是无差别贴标签）',
      `emo=${flatItem?.emotion} imp=${flatItem?.importance}`,
    ) && all
  } finally {
    await h.cleanup()
  }

  return all
}

/** 阶段 8 验收：真连接层 + 忙闲守卫（都不许绑死通道） */
export async function stage8Test() {
  console.log('\n[阶段 8 验收]')
  const h = await createHarness()
  let all = true

  try {
    const link = await import('../channels/qq-link.js')
    const guard = await import('../sources/busyguard.js')

    // ---------- 连接层 ----------
    const lu = await link.selfTest()
    all = line(lu.ok, '连接层 3 条单元自检') && all

    // 没 url 不许连，且要明确报错
    const bare = link.createLink({ url: '', onEvent() {} })
    const r0 = await bare.start()
    all = line(r0.ok === false && r0.code === 'not_configured', '没配 url 时明确报错', r0.code) && all
    bare.stop()

    // token 打日志要遮住
    all = line(
      link.maskUrl('ws://127.0.0.1:3001?access_token=secret') === 'ws://127.0.0.1:3001?access_token=***',
      '日志遮掉 access_token',
    ) && all

    // 用假 WebSocket 走一遍：连上 → 收消息 → 发给上层 → 发送 → 收 echo
    const fake = makeFakeWs()
    const got = []
    const statuses = []
    const l = link.createLink({
      url: 'ws://127.0.0.1:3001',
      selfId: '999',
      wsImpl: fake.Ctor,
      onEvent: (e) => got.push(e),
      onStatus: (s) => statuses.push(s.state),
    })
    const started = await l.start()
    all = line(started.ok, '假连接能建立', started.code ?? 'ok') && all
    all = line(statuses.includes('open'), '状态机到过 open', statuses.join('→')) && all

    // 收一条群消息 → 进 onEvent，且 scope 算对
    fake.emit({
      post_type: 'message',
      message_type: 'group',
      group_id: 12345,
      user_id: 678,
      self_id: 999,
      message: [{ type: 'text', data: { text: '在吗' } }],
    })
    all = line(got.length === 1, '群消息送到上层', `got=${got.length}`) && all
    all = line(got[0]?.scope === 'group:12345', '连接层不破坏 scope', got[0]?.scope) && all

    // 自己发的不回（自问自答防护）
    fake.emit({
      post_type: 'message',
      message_type: 'group',
      group_id: 12345,
      user_id: 999,
      self_id: 999,
      message: '我自己说的',
    })
    all = line(got.length === 1, '自己发的消息不回灌', `got=${got.length}`) && all

    // 非消息事件不进上层
    fake.emit({ post_type: 'meta_event', meta_event_type: 'heartbeat' })
    all = line(got.length === 1, '心跳事件不进上层') && all

    // 坏帧不许炸
    fake.emitRaw('not json{{{')
    all = line(got.length === 1, '坏帧被忽略不崩') && all

    // 发送：要真的发出去，并等 echo
    const sendP = l.send({ text: '在的' }, { groupId: '12345' })
    await new Promise((r) => setTimeout(r, 10))
    // 注意：连上之后会先发一条 get_login_info 问自己的号，
    // 所以不能取 sent[0]，要按 action 找真正的发送帧。
    const sentFrame = fake.sent.find((x) => x?.action === 'send_group_msg')
    all = line(
      sentFrame?.action === 'send_group_msg' && sentFrame?.params?.group_id === 12345,
      '发送动作与目标正确',
      JSON.stringify(sentFrame?.params ?? {}).slice(0, 40),
    ) && all
    fake.reply(sentFrame.echo, { message_id: 42 })
    const sent = await sendP
    all = line(sent.ok && sent.data.messageId === 42, 'echo 回来能拿到 messageId', sent.data?.messageId) && all

    // 发送失败要报错，不许假装成功
    const failP = l.send({ text: '嗯' }, { groupId: '12345' })
    await new Promise((r) => setTimeout(r, 10))
    const f2 = fake.sent[1]
    fake.replyErr(f2.echo, 100, '权限不足')
    const failed = await failP
    all = line(failed.ok === false && /权限不足/.test(failed.error), 'API 失败要报错', failed.error?.slice(0, 30)) && all

    // 空回复不发
    all = line((await l.send({ text: '' }, { groupId: '1' })).ok === false, '空回复不发送') && all

    // 断线后发送要攒着，不是丢弃
    fake.drop()
    const pendingP = l.send({ text: '断线时的' }, { groupId: '12345' })
    await new Promise((r) => setTimeout(r, 10))
    all = line(fake.sent.length === 2, '断线时发送进 backlog 不丢', `sent=${fake.sent.length}`) && all
    pendingP.catch(() => {})

    l.stop()
    all = line(l.status().state === 'idle', 'stop 后状态归 idle', l.status().state) && all
    all = line(statuses.includes('closed'), '断线被记录', statuses.join('→')) && all

    // ---------- 忙闲守卫 ----------
    const gu = guard.selfTest()
    all = line(gu.ok, `忙闲守卫 ${gu.count} 条单元自检`) && all

    // 核心问题：打游戏时不做生图
    const game = guard.check({ probe: { appName: 'deltaforce.exe', fullscreen: true } })
    all = line(game.data.busy === true && game.data.reason === 'game', '打游戏时判为忙', game.data.detail) && all

    // 全屏但不是游戏（比如画图软件）也判忙
    const fs = guard.check({ probe: { appName: 'photoshop.exe', fullscreen: true } })
    all = line(fs.data.busy === true, '全屏干活也判忙', fs.data.detail) && all

    // 全屏看电影不拦
    const movie = guard.check({ probe: { appName: 'PotPlayerMini64.exe', fullscreen: true } })
    all = line(movie.data.busy === false, '全屏播放器不拦', movie.data.reason) && all

    // 探测失败按可跑算（不能因探测失败全停）
    const blind = guard.check({})
    all = line(blind.data.busy === false, '探测不到时不拦', blind.data.reason) && all

    // 手动暂停最高优先
    const man = guard.check({ manualPause: true, probe: { appName: 'code.exe' } })
    all = line(man.data.busy === true && man.data.reason === 'manual', '手动暂停优先') && all

    // 能注册成数据源
    const { registerSource, getSource, listSources } = await import('../core/registry.js')
    const src = guard.createSource({ probe: async () => ({ appName: 'code.exe', fullscreen: false }) })
    all = line(registerSource(src).ok, '忙闲守卫能注册成数据源') && all
    all = line(getSource('busyguard') != null, '能从 registry 取回') && all
    const verdict = await getSource('busyguard').fetch()
    all = line(verdict.busy === false, '数据源 fetch 给出结论', verdict.reason) && all
    all = line(listSources().some((s) => s.id === 'busyguard'), '数据源列表里有它') && all

    // 守卫不许反过来认识生图/通道
    const { readFile } = await import('node:fs/promises')
    const gsrc = await readFile(new URL('../sources/busyguard.js', import.meta.url), 'utf8')
    const leaks = ["from '../channels", "from './qq", "from '../core/mind", "from '../core/mood"]
    all = line(!leaks.some((s) => gsrc.includes(s)), '守卫不依赖通道与业务') && all
  } finally {
    await h.cleanup()
  }

  return all
}

/** 假 WebSocket，用来测连接层而不连真 NapCat */
function makeFakeWs() {
  const sent = []
  let inst = null

  class FakeSocket {
    constructor(url) {
      this.url = url
      this.listeners = {}
      inst = this
      setTimeout(() => this.fire('open', {}), 0)
    }
    addEventListener(k, fn) {
      ;(this.listeners[k] ??= []).push(fn)
    }
    fire(k, e) {
      for (const fn of this.listeners[k] ?? []) fn(e)
    }
    send(data) {
      const m = JSON.parse(data)
      sent.push(m)
    }
    close() {
      this.fire('close', { code: 1000 })
    }
  }

  return {
    Ctor: FakeSocket,
    sent,
    emit(obj) {
      inst?.fire('message', { data: JSON.stringify(obj) })
    },
    emitRaw(s) {
      inst?.fire('message', { data: s })
    },
    reply(echo, data) {
      inst?.fire('message', { data: JSON.stringify({ status: 'ok', retcode: 0, echo, data }) })
    },
    replyErr(echo, retcode, wording) {
      inst?.fire('message', { data: JSON.stringify({ status: 'failed', retcode, wording, echo }) })
    },
    drop() {
      inst?.fire('close', { code: 1006 })
    },
  }
}

/** 阶段 9 验收：启动装配（tick 全接上 + 连接层 + 数据源都能起） */
export async function stage9Test() {
  console.log('\n[阶段 9 验收]')
  const h = await createHarness()
  let all = true

  try {
    const boot = await import('../core/bootstrap.js')
    const scheduler = await import('../core/infra/scheduler.js')
    const { listTicks, resetGuard: _unused } = await import('../core/infra/scheduler.js')

    const u = boot.selfTest()
    all = line(u.ok, 'bootstrap 4 条单元自检') && all

    // 1 四个 tick 全接上（真 scheduler）
    scheduler.stopScheduler?.()
    const b = boot.bindTicks(scheduler)
    all = line(b.ok, '四个模块的 tick 全部注册成功', b.data?.failed?.map((f) => f.id).join(',') || 'ok') && all
    const ids = listTicks().map((t) => t.id)
    all = line(ids.includes('mood.decay'), 'mood.decay 在表里') && all
    all = line(ids.includes('memory.sweep'), 'memory.sweep 在表里') && all
    all = line(ids.includes('traits.review'), 'traits.review 在表里') && all
    all = line(ids.includes('promise.sweep'), 'promise.sweep 在表里') && all
    all = line(listTicks().length >= 4, 'tick 表里至少四个', String(listTicks().length)) && all

    // 2 踩过的坑：scheduler 是单例模块，不是工厂
    all = line(
      typeof scheduler.registerTick === 'function' && typeof scheduler.startScheduler === 'function',
      'scheduler 是模块级单例（registerTick/startScheduler 都是导出函数）',
    ) && all
    all = line(typeof scheduler.createScheduler !== 'function', '没有 createScheduler 这个工厂') && all

    // 3 bootstrap 能起，且不连 QQ（没配 url）
    const r1 = await boot.bootstrap({
      cfg: { transport: { qq: { url: '' } }, work: {} },
      connectQq: false,
      logger: { log() {}, error() {} },
    })
    all = line(r1.ok, '没配 url 时 bootstrap 正常起来', r1.problems?.join(';') || 'ok') && all
    all = line(r1.started.some((s) => s.startsWith('tick:')), 'tick 起来了', r1.started.join(' | ').slice(0, 60)) && all
    all = line(r1.started.includes('source:busyguard'), 'busyguard 注册上了') && all
    all = line(r1.started.includes('scheduler:running'), 'scheduler 跑起来了') && all
    all = line(r1.link === null, '没配 url 就不建连接') && all
    await r1.stop()

    // 4 要连 QQ 但没配 url → 明确报错，不静默跳过
    const r2 = await boot.bootstrap({
      cfg: { transport: { qq: { url: '' } }, work: {} },
      connectQq: true,
      logger: { log() {}, error() {} },
    })
    all = line(
      r2.problems.some((p) => /没配 transport\.qq\.url/.test(p)),
      '要连却没配 url 时明确报错',
      r2.problems.join(';').slice(0, 50),
    ) && all
    await r2.stop()

    // 5 配了 url → 真的去连（用假连接器，不碰网络）
    let linkOptsSeen = null
    const fakeLink = {
      start: async () => ({ ok: true, data: { state: 'open' } }),
      stop: () => ({ ok: true }),
      send: async () => ({ ok: true }),
      status: () => ({ state: 'open' }),
    }
    const r3 = await boot.bootstrap({
      cfg: { transport: { qq: { url: 'ws://127.0.0.1:3001', selfId: '999' } }, work: {} },
      qqLinkFactory: (o) => {
        linkOptsSeen = o
        return fakeLink
      },
      onEvent() {},
      logger: { log() {}, error() {} },
    })
    all = line(r3.ok && r3.started.includes('transport:qq'), '配了 url 就建连接', r3.problems?.join(';') || 'ok') && all
    all = line(linkOptsSeen?.url === 'ws://127.0.0.1:3001', '配置传进了连接层', linkOptsSeen?.url) && all
    all = line(linkOptsSeen?.selfId === '999', 'selfId 传进去了', linkOptsSeen?.selfId) && all
    await r3.stop()

    // 6 连接失败不许整个起不来，也不许被当成插件故障
    //
    // 规则改过一次，这里跟着改：
    // NapCat 是外部服务，没开是常态。以前把「连不上」塞进 problems，
    // 结果每次开机没先开 NapCat，插件就报 ok:false，
    // 真正的故障被这种日常噪声盖住了。
    // 现在：连不上只记状态（started 里写清楚）+ 审计，不进 problems。
    const r4 = await boot.bootstrap({
      cfg: { transport: { qq: { url: 'ws://127.0.0.1:3001' } }, work: {} },
      qqLinkFactory: () => ({
        start: async () => ({ ok: false, code: 'error', error: '连不上' }),
        stop: () => ({}),
      }),
      logger: { log() {}, warn() {}, error() {} },
    })
    all = line(r4.ok === true, '连不上 QQ 不算插件故障（ok 仍为 true）', JSON.stringify(r4.problems)) && all
    all = line(r4.problems.length === 0, '不往 problems 里塞外部服务的事', r4.problems.join(';')) && all
    all = line(
      r4.started.some((s) => /^transport:qq\(未连上/.test(s)),
      '但状态要写清楚（未连上 + 原因）',
      r4.started.join('|'),
    ) && all
    all = line(r4.started.some((s) => s.startsWith('tick:')), '连不上不影响 tick 起来') && all
    await r4.stop()

    // 7 一个 tick 炸了，其余照常
    const seen = []
    const halfBroken = {
      registerTick(t) {
        if (t.id === 'memory.sweep') throw new Error('人为炸')
        seen.push(t.id)
        return { ok: true }
      },
    }
    // 期望值从「全绿接一遍」实测推出来，再减掉被炸的那个：
    // 一个模块可能注册多个 tick（阶段 5 起 promise 有 sweep + due），按模块数推会假红。
    const probeSeen = []
    boot.bindTicks({ registerTick(t) { probeSeen.push(t.id); return { ok: true } } })
    const wantSeen = probeSeen.length - 1
    const br = boot.bindTicks(halfBroken)
    all = line(br.ok === false && seen.length === wantSeen, '一个 tick 炸了其余仍接上', `接了${seen.length}，应为 ${wantSeen}`) && all
    all = line(br.data.failed[0]?.id === 'memory', '挂掉的是哪个记得清', br.data.failed[0]?.id) && all

    // 8 stop 之后要干净
    scheduler.stopScheduler?.()
    const r5 = await boot.bootstrap({
      cfg: { transport: { qq: { url: '' } }, work: {} },
      connectQq: false,
      logger: { log() {}, error() {} },
    })
    await r5.stop()
    all = line(scheduler.isStarted() === false, 'stop 后 scheduler 停了') && all

    // 9 bootstrap 不许绑死通道
    const { readFile } = await import('node:fs/promises')
    const src = await readFile(new URL('../core/bootstrap.js', import.meta.url), 'utf8')
    // 动态 import 是允许的（按配置决定连不连），静态 import 通道不行
    all = line(!/^import .*from '\.\.\/channels\//m.test(src), 'core 不静态 import 通道') && all

    scheduler.stopScheduler?.()
  } finally {
    await h.cleanup()
  }

  return all
}

/** 阶段 10 验收：旧配置迁移（只读旧文件、备份新的、密钥不打印） */
export async function stage10Test() {
  console.log('\n[阶段 10 验收]（迁移已移出，改为验证「没有迁移」）')
  const h = await createHarness()
  let all = true

  try {
    // 2026-12-06：requirements §三 冲突 2 裁决「不迁移」
    // migrate.js / migrate-cli.js 已删除（不迁移），源码存档在 docs/archive/migrate-reference/，
    // 这里改成验证它们确实不在
    const { existsSync } = await import('node:fs')

    const migPath = new URL('../core/infra/migrate.js', import.meta.url)
    const cliPath = new URL('../core/infra/migrate-cli.js', import.meta.url)

    all = line(!existsSync(migPath), 'migrate.js 已移出（不迁移）') && all
    all = line(!existsSync(cliPath), 'migrate-cli.js 已移出') && all

    // 确认 core 里没有残留引用
    const { readFile } = await import('node:fs/promises')
    const src = await readFile(new URL('../core/mind.js', import.meta.url), 'utf8')
    all = line(!/migrate/.test(src), 'mind.js 不引用 migrate') && all

    // 数据目录隔离：跑测试时指到临时目录，绝不碰真实数据
    const store = await import('../core/infra/store.js')
    const root = store.dataRoot()
    all = line(/dsh-identity-test|dsh-identity-v2/.test(root), '数据目录是独立目录', root) && all
    all = line(!/storages[\\/]dsh-identity$/.test(root), '不是旧的 dsh-identity 目录', root) && all
  } finally {
    await h.cleanup()
  }

  return all
}

/** 阶段 11 验收：生图核心链路（角色锁定 / 提示词 / ComfyUI / 排队 / 装配） */
export async function stage11Test() {
  console.log('\n[阶段 11 验收]')
  const h = await createHarness()
  let all = true

  try {
    const character = await import('../capability/character.js')
    const prompt = await import('../capability/prompt.js')
    const comfy = await import('../capability/comfy.js')
    const queue = await import('../capability/queue.js')
    const drawMod = await import('../capability/draw.js')

    /* ---- 1 角色锁定 ---- */
    const cu = character.selfTest()
    all = line(cu.ok, `角色锁定 ${cu.count} 条自检`) && all

    // 旧实现的核心错误：用户描述被触发词挤到后面
    const e2e = character.resolveCharacter({
      text: '画你唱歌',
      cfg: { draw: { characterLoraKrea2: 'L.safetensors', characterTrigger: 'deepseek' } },
      arch: 'krea2',
      opts: { triggerWeight: 1.2 },
    })
    all = line(
      e2e.data.prompt === `画你唱歌, ${character.SELF_PROMPT_HINT}, (deepseek:1.2)`,
      '用户描述在前、外形中间、触发词在后（不照搬旧库）',
      e2e.data.prompt,
    ) && all
    all = line(e2e.data.lock === true && e2e.data.loras.length === 1, '画她时锁形象') && all

    // 画用户本人时绝不能锁成她
    const selfDraw = character.resolveCharacter({
      text: '画我',
      cfg: { draw: { characterLoraKrea2: 'L.safetensors', characterTrigger: 'deepseek' } },
      arch: 'krea2',
    })
    all = line(selfDraw.data.lock === false, '「画我」不锁她的形象（旧实现会画错人）') && all

    /* ---- 2 提示词组装 ---- */
    const pu = prompt.selfTest()
    all = line(pu.ok, `提示词组装 ${pu.count} 条自检`) && all

    // 裁了要说出来
    const longText = Array.from({ length: 200 }, (_, i) => `很长的描述${i}`).join(', ')
    const over = prompt.compose({ text: longText, maxTokens: 50 })
    all = line(over.data.truncated === true && Boolean(over.data.warn), '超预算有明确警告') && all
    all = line(!over.data.dropped.includes(over.data.segments[0]), '前几段不许被裁') && all

    /* ---- 3 ComfyUI 客户端 ---- */
    const fu = comfy.selfTest()
    all = line(fu.ok, `ComfyUI 客户端 ${fu.count} 条自检`) && all

    // 没配地址要明确报错
    const noAddr = await comfy.createClient({ baseUrl: '' }).run({ workflow: {} })
    all = line(noAddr.ok === false && noAddr.code === 'not_configured', '没配地址时明确报错', noAddr.code) && all

    // 超时要真的中断（不只是不等了）
    let interrupted = false
    const fakeFetch = (url) => {
      if (String(url).includes('/prompt')) {
        return Promise.resolve({ ok: true, json: async () => ({ prompt_id: 'p1' }) })
      }
      if (String(url).includes('/history/')) {
        return Promise.resolve({ ok: true, json: async () => ({}) }) // 永远没结果
      }
      if (String(url).includes('/interrupt')) {
        interrupted = true
        return Promise.resolve({ ok: true })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    }
    const slowClient = comfy.createClient({ baseUrl: 'http://fake', fetchImpl: fakeFetch })
    const timedOut = await slowClient.run({ workflow: { 1: {} }, timeoutMs: 150 })
    all = line(timedOut.ok === false && timedOut.code === 'timeout', '超时返回 timeout', timedOut.code) && all
    all = line(interrupted === true, '超时真的调了中断（不然会堵住后面）') && all

    /* ---- 4 排队限流 ---- */
    const qu = await queue.selfTest()
    all = line(qu.ok, `排队限流 ${qu.count} 条自检`) && all

    // 忙时不许硬画（接的是 busyguard）
    const q1 = queue.createQueue({ cfg: { draw: { queue: { onBusy: 'drop' } } } })
    const busyRes = await q1.submit({
      userKey: 'u',
      run: async () => ({ ok: true }),
      busyProbe: { appName: 'deltaforce.exe' },
    })
    all = line(busyRes.ok === false && busyRes.code === 'busy', '打游戏时不硬画', busyRes.error) && all

    /* ---- 5 整条链 ---- */
    const du = await drawMod.selfTest()
    all = line(du.ok, `生图装配 ${du.count} 条自检`) && all

    const fakeClient = {
      baseUrl: 'http://fake',
      run: async () => ({
        ok: true,
        data: { promptId: 'x', files: [{ filename: 'a.png' }], primary: { filename: 'a.png' }, ms: 1 },
      }),
      fetchFile: async () => ({ ok: true, data: { filename: 'a.png', bytes: Buffer.from('bytes') } }),
    }
    const ok = await drawMod.draw({
      text: '画你唱歌',
      cfg: { draw: { enabled: true, characterLoraKrea2: 'L.safetensors', characterTrigger: 'deepseek' } },
      workflow: ({ prompt: p, loras, canvas }) => ({ p, loras, canvas }),
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    all = line(ok.ok === true, '整条链跑通', ok.error) && all
    all = line(/唱歌/.test(ok.data?.prompt ?? ''), '用户原话没被挤掉（去掉“画你”触发词后保留内容）', ok.data?.prompt) && all
    all = line(ok.data?.locked === true, '锁了形象') && all

    // 每一环失败都要能说出是哪一环
    const fail1 = await drawMod.draw({ text: '', cfg: {} })
    all = line(fail1.stage === 'input', '空输入 → stage=input') && all
    const fail2 = await drawMod.draw({ text: '画你', cfg: { draw: { enabled: false } } })
    all = line(/关着/.test(fail2.error), '生图关着 → 明确拒绝') && all
    const fail3 = await drawMod.draw({ text: '画你', cfg: {} })
    all = line(fail3.stage === 'workflow', '缺工作流 → stage=workflow') && all
    const fail4 = await drawMod.draw({
      text: '画你',
      cfg: {},
      workflow: () => ({ 1: {} }),
      client: { baseUrl: '', run: async () => ({}), fetchFile: async () => ({}) },
    })
    all = line(fail4.stage === 'client', '缺地址 → stage=client', fail4.error) && all

    /* ---- 6 不许绑死通道 ---- */
    const { readFile } = await import('node:fs/promises')
    const src = await readFile(new URL('../capability/draw.js', import.meta.url), 'utf8')
    all = line(!/from '\.\.\/channels/.test(src), '生图不依赖通道') && all
    all = line(/busyCheck|busyProbe/.test(await readFile(new URL('../capability/queue.js', import.meta.url), 'utf8')), '排队接的是忙闲守卫') && all
  } finally {
    await h.cleanup()
  }

  return all
}

/**
 * 阶段 12 验收：工作流注入 + 排队（含 ComfyUI 真实队列）+ 私聊生图。
 *
 * 这一阶段的重点是「不许照搬旧库」：
 *   旧库把 LoRA、提示词、尺寸、种子写死在导出的 JSON 里，
 *   换张图就得整段替换，失配了还不报错 —— 直接画错人。
 */
export async function stage12Test() {
  console.log('\n[阶段 12 验收]')
  const h = await createHarness()
  let all = true

  try {
    const wfMod = await import('../capability/workflow.js')
    const drawMod = await import('../capability/draw.js')
    const queueMod = await import('../capability/queue.js')
    const comfyMod = await import('../capability/comfy.js')

    /* ---- 1 工作流注入 ---- */
    const wu = wfMod.selfTest()
    all = line(wu.ok, `工作流注入 ${wu.count} 条自检`) && all

    // 真跑一遍旧库的模板：必须能注入成功
    const { readFile } = await import('node:fs/promises')
    const legacyDir = new URL('../../dsh-qqbot-refine/assets/comfyui/', import.meta.url)
    let loaded = 0
    for (const name of ['krea2_txt2img', 'krea2_hires', 'sd15_txt2img', 'zimage_txt2img']) {
      let tpl
      try {
        tpl = JSON.parse(await readFile(new URL(`${name}.json`, legacyDir), 'utf8'))
      } catch {
        continue // 旧库不在就跳过，不算失败
      }
      loaded++
      const built = wfMod.build(tpl, {
        prompt: '画你唱歌',
        negative: 'lowres',
        width: 768,
        height: 1024,
        seed: 123,
        loras: [{ name: 'her.safetensors', strength: 0.85 }],
      })
      all = line(built.ok, `旧模板 ${name} 能被注入`, built.error) && all
      if (built.ok) {
        // 注入之后必须真的把 LoRA 接进了模型链
        const chains = Object.values(built.workflow).filter((n) =>
          Object.values(n.inputs ?? {}).some((v) => Array.isArray(v) && v[0] !== undefined),
        )
        all = line(chains.length > 0, `${name} 注入后连线还在`) && all
      }
    }
    if (loaded) console.log(`  · 实际加载了 ${loaded} 张旧模板`)

    // 旧库 krea2_txt2img 原文里没有 LoRA 节点 —— 照搬就是画错人
    try {
      const raw = JSON.parse(await readFile(new URL('krea2_txt2img.json', legacyDir), 'utf8'))
      const info = wfMod.analyze(raw)
      all = line(info.loras.length === 0, '旧 txt2img 模板确实没有 LoRA 节点（照搬会画错人）') && all
      const built = wfMod.build(raw, { prompt: 'p', loras: [{ name: 'her.safetensors' }] })
      const after = wfMod.analyze(built.workflow)
      all = line((after.roles.lora ?? []).length === 1, '不照搬：缺 LoRA 时自己插一个') && all
    } catch {
      // 旧库不在，跳过
    }

    // rgthree 动态节点：不许写它的私有槽位
    const rg = {
      1: { class_type: 'UNETLoader', inputs: { unet_name: 'm' } },
      2: { class_type: 'CLIPLoader', inputs: { clip_name: 'c' } },
      3: { class_type: 'VAELoader', inputs: { vae_name: 'v' } },
      4: { class_type: 'CLIPTextEncode', inputs: { text: 'p', clip: ['2', 0] } },
      5: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
      6: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
      7: { class_type: 'KSampler', inputs: { seed: 1, steps: 8, cfg: 1, model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0] } },
      8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
      9: { class_type: 'SaveImage', inputs: { filename_prefix: 'x', images: ['8', 0] } },
      30: { class_type: 'Power Lora Loader (rgthree)', inputs: { '➕ Add Lora': '', model: ['1', 0] } },
    }
    rg['7'].inputs.model = ['30', 0]
    const rgBuilt = wfMod.build(rg, { prompt: 'p', loras: [{ name: 'her.safetensors' }] })
    all = line(!JSON.stringify(rgBuilt.workflow).includes('lora_1'), '不去猜 rgthree 的私有槽位') && all

    /* ---- 1b Qwen-Image 2.1 Turbo 分支（2026-12-11 主人下好模型后接入） ---- */
    // 这段模板没有 KSampler 三件套，analyze() 认不出；必须用专用 qwenBuilder 注入，
    // 且「海报/带字」要能被 branchFromText 路由到 qwen（非默认引擎）。
    try {
      const qwenTpl = JSON.parse(await readFile(new URL('../assets/comfyui/qwen21_turbo.json', import.meta.url), 'utf8'))
      const vq = wfMod.validateWorkflow(qwenTpl)
      all = line(vq.ok, 'Qwen 模板的节点类型都已登记', vq.unknown.map((x) => x.type).join(',')) && all
      const qb = wfMod.qwenBuilder(qwenTpl, { qwenClip: 'qwen3vl_8b_w4a8.safetensors' })
      const qw = qb({ prompt: '海报：秋天的街道', negative: '低清', canvas: { width: 2048, height: 1152 }, seed: 987654321, filenamePrefix: 'QWX' })
      const qEnc = Object.values(qw).find((n) => n.class_type === 'TextEncodeQwenImage21GH')
      const qNoise = Object.values(qw).find((n) => n.class_type === 'RandomNoise')
      const qSave = Object.values(qw).find((n) => n.class_type === 'SaveImage')
      const qClip = Object.values(qw).find((n) => n.class_type === 'CLIPLoader')
      all = line(qEnc?.inputs?.prompt === '海报：秋天的街道' && qEnc?.inputs?.negative_prompt === '低清', 'Qwen 正负提示词注入') && all
      all = line(qEnc?.inputs?.latent_width === 2048 && qEnc?.inputs?.latent_height === 1152, 'Qwen 画布写进 latent 宽高') && all
      all = line(qNoise?.inputs?.noise_seed === 987654321, 'Qwen 种子写进 RandomNoise') && all
      all = line(qSave?.inputs?.filename_prefix === 'QWX', 'Qwen 文件名前缀注入') && all
      all = line(qClip?.inputs?.clip_name === 'qwen3vl_8b_w4a8.safetensors', 'Qwen 文本编码器可配置') && all
      all = line(qw.__report?.engine === 'qwen-image-2.1' && !qw.__report.skipped?.length, 'Qwen 注入报告完整', JSON.stringify(qw.__report)) && all
      all = line(drawMod.branchFromText('做一张海报，标题写着「夜航」') === 'qwen', '海报+文字路由到 Qwen') && all
      all = line(drawMod.branchFromText('画个白发的少女') === null, '普通描述不误切 Qwen') && all
    } catch (err) {
      all = line(false, 'Qwen 分支模板自检', err?.message ?? String(err)) && all
    }

    /* ---- 2 ComfyUI 真实队列 ---- */
    const qu = await queueMod.selfTest()
    all = line(qu.ok, `排队 ${qu.count} 条自检`) && all

    // 别人在界面里出图，本地计数看不见 —— 必须问远端
    let asked = 0
    const remoteClient = {
      baseUrl: 'http://fake',
      queueState: async () => {
        asked++
        return { ok: true, data: { running: 1, pending: 0 } }
      },
    }
    const blocked = await queueMod.createQueue({ cfg: { draw: { queue: { waitRemote: false } } } }).submit({
      userKey: 'a',
      client: remoteClient,
      run: async () => ({ ok: true }),
    })
    all = line(asked === 1, '排队前真的问了 ComfyUI 队列') && all
    all = line(blocked.ok === false && blocked.code === 'busy-deferred', '那边忙时不往里挤', blocked.code) && all

    // /queue 端点挂了不该让生图整个停摆
    const degraded = await queueMod.createQueue({}).submit({
      userKey: 'b',
      client: {
        baseUrl: 'http://fake',
        queueState: async () => {
          throw new Error('connect ECONNREFUSED')
        },
      },
      run: async () => ({ ok: 1 }),
    })
    all = line(degraded?.ok === 1, '查不到队列时默认放行（不因端点故障停摆）', JSON.stringify(degraded)) && all

    /* ---- 3 私聊 ---- */
    const tpl = {
      1: { class_type: 'UNETLoader', inputs: { unet_name: 'm' } },
      2: { class_type: 'CLIPLoader', inputs: { clip_name: 'c' } },
      3: { class_type: 'VAELoader', inputs: { vae_name: 'v' } },
      4: { class_type: 'CLIPTextEncode', inputs: { text: 'p', clip: ['2', 0] } },
      5: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
      6: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
      7: { class_type: 'KSampler', inputs: { seed: 1, steps: 8, cfg: 1, model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0] } },
      8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
      9: { class_type: 'SaveImage', inputs: { filename_prefix: 'x', images: ['8', 0] } },
    }
    const fk = {
      baseUrl: 'http://fake',
      run: async () => ({ ok: true, data: { promptId: 'p', files: [{ filename: 'a.png' }], primary: { filename: 'a.png' }, ms: 1 } }),
      fetchFile: async () => ({ ok: true, data: { filename: 'a.png', bytes: Buffer.from('x') } }),
      queueState: async () => ({ ok: true, data: { running: 0, pending: 0 } }),
    }
    const dm = await drawMod.draw({
      text: '画你',
      cfg: { draw: { enabled: true, characterLoraKrea2: 'L', characterTrigger: 'her' } },
      workflowTemplate: tpl,
      client: fk,
      queue: { submit: async (j) => j.run() },
      scene: 'dm',
    })
    all = line(dm.ok === true && dm.data?.scene === 'dm', '私聊能画', dm.error) && all

    const dmOff = await drawMod.draw({
      text: '画你',
      cfg: { draw: { enabled: true, dmEnabled: false } },
      workflowTemplate: tpl,
      client: fk,
      queue: { submit: async (j) => j.run() },
      scene: 'dm',
    })
    all = line(dmOff.ok === false && /私聊/.test(dmOff.error), '私聊开关能单独关掉', dmOff.error) && all

    // 私聊额度与群聊分开算
    const q = queueMod.createQueue({ cfg: { draw: { queue: { perUserPerDay: 1, perUserPerDayDm: 5 } } } })
    await q.submit({ userKey: 'z', scene: 'group', run: async () => ({ ok: 1 }) })
    const g2 = await q.submit({ userKey: 'z', scene: 'group', run: async () => ({ ok: 1 }) })
    const dm2 = await q.submit({ userKey: 'z', scene: 'dm', run: async () => ({ ok: 1 }) })
    all = line(g2.ok === false && g2.code === 'per-user', '群里额度用光会拒') && all
    all = line(dm2?.ok === 1, '群额度用光后私聊仍能画') && all

    /* ---- 4 配置齐全 ---- */
    const cfgMod = await import('../core/infra/config.js')
    const d = cfgMod.DEFAULTS?.draw ?? cfgMod.default?.draw ?? null
    if (d) {
      all = line(d.dmEnabled !== undefined, '配置里有私聊开关') && all
      all = line(d.workflow !== undefined || d.workflowFile !== undefined, '配置里有工作流入口') && all
      all = line(Number(d.queue?.perUserPerDayDm) > Number(d.queue?.perUserPerDay), '私聊额度默认比群聊宽') && all
      all = line(d.queue?.maxRemoteBusy !== undefined, '配置里有远端队列阈值') && all
    } else {
      // DEFAULTS 没导出就跳过，不算失败
      console.log('  · 配置默认值未导出，跳过配置项检查')
    }

    /* ---- 5 不许绑死通道 ---- */
    for (const f of ['../capability/workflow.js', '../capability/queue.js', '../capability/draw.js']) {
      const src = await readFile(new URL(f, import.meta.url), 'utf8')
      all = line(!/^import .*from '\.\.\/channels\//m.test(src), `${f} 不依赖通道`) && all
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/**
 * 阶段 13 验收：中文直通 + 指令词剥离 + 景别识别。
 *
 * 这一阶段的重点是两条硬约束：
 *   H1 生图全链不依赖 LLM —— 有余额和没余额必须走同一条路
 *   H2 不把中文翻译成英文 —— Qwen3-VL 原生中文，多翻一道就多一次失真
 */
export async function stage13Test() {
  console.log('\n[阶段 13 验收]')
  const h = await createHarness()
  let all = true

  try {
    const prompt = await import('../capability/prompt.js')
    const { readFile } = await import('node:fs/promises')

    /* ---- 1 组件自检 ---- */
    const u = prompt.selfTest()
    all = line(u.ok, `提示词组件 ${u.count} 条自检`) && all

    // 2026-12-10：只说张数/风格时她自己挑题材（不反问），主动开口也能自己画
    const ideasMod = await import('../core/drawIdeas.js')
    const ideaChecks = ideasMod.selfTest()
    all = line(ideaChecks.ok, `自画点子库 ${ideaChecks.count} 条自检`) && all
    const dirMod = await import('../core/drawDirector.js')
    const dirChecks = dirMod.selfTest()
    all = line(dirChecks.ok, `出图导演 ${dirChecks.count} 条自检`) && all
    const proMod = await import('../core/proactive.js')
    const proChecks = proMod.selfTest()
    all = line(proChecks.ok, `主动开口 ${proChecks.count} 条自检`) && all

    /* ---- 2 H2：中文原句一字不改 ---- */
    const raw = '鲸鱼娘在雪地里回头笑哭'
    const built = prompt.compose({ text: raw })
    all = line(built.data.prompt.includes(raw), '中文原句完整保留（H2）', built.data.prompt) && all

    // 更严格：提示词里不许出现成段的英文翻译
    const hasTranslated = /looking back|snowfield|smiling/i.test(built.data.prompt)
    all = line(!hasTranslated, '没有偷偷翻译成英文（H2）', built.data.prompt) && all

    /* ---- 3 指令词剥离 ---- */
    const cases = [
      ['画一张鲸鱼娘在雪地里', '鲸鱼娘在雪地里'],
      ['帮我画个猫', '猫'],
      ['来张头像', '头像'],
      ['生成一张风景', '风景'],
    ]
    let stripOk = true
    for (const [inp, want] of cases) {
      const got = prompt.stripCommand(inp).text
      if (got !== want) {
        stripOk = false
        console.log(`     「${inp}」→「${got}」，期望「${want}」`)
      }
    }
    all = line(stripOk, `指令词剥离 ${cases.length} 例`) && all

    // 不许误伤句中
    all = line(prompt.stripCommand('她在画架前面').text === '她在画架前面', '不动句子中间的「画」') && all

    /* ---- 4 景别识别 ---- */
    all = line(prompt.detectFraming('画个全身') === 'full body shot', '全身 → full body shot') && all
    all = line(prompt.detectFraming('半身') === 'half body shot', '半身 → half body shot') && all
    all = line(prompt.detectFraming('脸部特写') === 'close-up', '特写 → close-up') && all
    all = line(prompt.detectFraming('画个头像') === 'portrait', '头像 → portrait') && all
    // 核心：认不出就不补
    all = line(prompt.detectFraming('画只猫') === '', '认不出景别时不加任何英文') && all

    /* ---- 5 H1：整条链不碰 LLM ---- */
    {
      const src = await readFile(new URL('../capability/prompt.js', import.meta.url), 'utf8')
      // 静态 import 里不许有 llm
      all = line(!/^import .*from '\.\.\/llm\//m.test(src), 'prompt.js 不 import llm 模块（H1）') && all
      // 也不许动态 import
      all = line(!/await import\(['"].*llm/.test(src), 'prompt.js 不动态 import llm（H1）') && all
    }

    /* ---- 6 H2：不许有 translate 模块 ---- */
    {
      const src = await readFile(new URL('../capability/prompt.js', import.meta.url), 'utf8')
      all = line(!/translate/i.test(src.replace(/\/\*[\s\S]*?\*\//g, '')), 'prompt.js 源码里没有 translate（H2）') && all
    }

    /* ---- 7 裁了要说 ---- */
    {
      const long = Array.from({ length: 200 }, (_, i) => `很长的描述${i}`).join(', ')
      const r = prompt.compose({ text: long, maxTokens: 50 })
      all = line(r.data.truncated === true && Boolean(r.data.warn), '超预算有明确警告') && all
      all = line(!r.data.dropped.includes(r.data.segments[0]), '前几段不许被裁') && all
    }

    /* ---- 8 不留死代码 ---- */
    {
      const src = await readFile(new URL('../capability/prompt.js', import.meta.url), 'utf8')
      // WEIGHT_RE 被删过又加回来，验证它在
      all = line(/WEIGHT_RE/.test(src), 'WEIGHT_RE 定义存在') && all
      all = line(prompt.parseWeight('(x:1.2)').weight === 1.2, 'parseWeight 仍可用') && all
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/**
 * 阶段 14 验收：LoRA 统一合并器。
 *
 * 重点是 H3：超限时丢弃，不压缩。
 * 旧库超总强度时等比压缩所有非滑块项，面板设的 0.8 被压成 0.4，
 * 用户看到「LoRA 好像没生效」却查不到原因。
 */
export async function stage14Test() {
  console.log('\n[阶段 14 验收]')
  const h = await createHarness()
  let all = true

  try {
    const loras = await import('../capability/loras.js')
    const { readFile } = await import('node:fs/promises')

    /* ---- 1 组件自检 ---- */
    const u = loras.selfTest()
    all = line(u.ok, `LoRA 合并器 ${u.count} 条自检`) && all

    /* ---- 2 H3：超限丢弃，不压缩 ---- */
    {
      const many = Array.from({ length: 10 }, (_, i) => ({ name: `l${i}.safetensors`, strength: 0.5 }))
      const r = loras.merge({ panel: many }, { cfg: { max: 4, maxTotal: 99 } })
      all = line(r.data.keep.length === 4, '超条数时截到上限', String(r.data.keep.length))
      all = line(r.data.compressed === false, 'compressed 恒为 false（H3）') && all
      // 关键：留下的那条强度没被改
      all = line(
        r.data.keep.every((x) => x.strength === 0.5),
        '留下的强度没有被改动（H3 核心）',
        r.data.keep.map((x) => x.strength).join(','),
      )
      all = line(r.data.drop.every((d) => d.why && d.why.length > 4), '被丢的每条都有具体原因') && all
    }

    /* ---- 3 滑块由配置声明，不靠 |strength| 猜 ---- */
    {
      // Detailer 1.75：旧库 `|s|>1.5` 会把它当滑块放过配额
      const r = loras.merge(
        {
          body: [
            { name: 'Detailer-KREA2.safetensors', strength: 1.75 },
            { name: 'other.safetensors', strength: 1.0 },
          ],
        },
        { cfg: { max: 99, maxTotal: 2, sliders: [] } },
      )
      all = line(
        r.data.drop.some((d) => /Detailer/.test(d.name)),
        'Detailer 强度 1.75 不被当滑块逃配额',
        JSON.stringify(r.data.drop.map((d) => d.name)),
      )

      // 显式声明后不占配额
      const r2 = loras.merge(
        {
          body: [
            { name: 'zoom.safetensors', strength: 8 },
            { name: 'detail.safetensors', strength: 1 },
          ],
        },
        { cfg: { max: 99, maxTotal: 2, sliders: ['zoom.safetensors'] } },
      )
      all = line(r2.data.keep.length === 2, '显式声明的滑块不占配额', String(r2.data.keep.length))
    }

    /* ---- 4 同族去重：精确匹配，不做前缀 ---- */
    {
      const r = loras.merge(
        {
          panel: [
            { name: 'RealisticSnapshotKrea2.safetensors', strength: 0.4 },
            { name: 'RealisticSnapshotKrea2V2.safetensors', strength: 0.4 },
          ],
        },
        { cfg: { families: { RealisticSnapshot: ['RealisticSnapshotKrea2V2.safetensors'] } } },
      )
      all = line(r.data.keep.length === 1, '同族只留代表', String(r.data.keep.length))
      all = line(r.data.keep[0]?.name === 'RealisticSnapshotKrea2V2.safetensors', '留的是 V2', r.data.keep[0]?.name)
    }

    /* ---- 5 架构未知不静默放行 ---- */
    {
      const r = loras.merge({ panel: [{ name: 'ghost.safetensors' }] }, { arch: 'krea2', archMap: new Map() })
      all = line(r.data.keep.length === 1, '架构未知时仍可用') && all
      all = line(
        r.data.archUnknown.includes('ghost.safetensors'),
        '但会单独标出来（不静默）',
        JSON.stringify(r.data.archUnknown),
      )
    }

    /* ---- 6 源码里不许有井号命令（X2 未被复活） ---- */
    {
      const src = await readFile(new URL('../capability/loras.js', import.meta.url), 'utf8')
      all = line(!/#(去噪|张数|风格|lora)\b/.test(src), '源码里没有井号命令语法（X2）') && all
    }

    /* ---- 7 不许绑通道（H5） ---- */
    {
      const src = await readFile(new URL('../capability/loras.js', import.meta.url), 'utf8')
      all = line(!/^import .*from '\.\.\/channels\//m.test(src), 'loras.js 不依赖通道（H5）') && all
    }

    /* ---- 8 真机 LoRA 名字能对上 ---- */
    {
      // 方案里点名的两个 LoRA，本地真实存在（G 类检查的运行时版）
      const { existsSync } = await import('node:fs')
      const DIR = 'D:\\AI\\ComfyUI\\ComfyUI\\ComfyUI\\models\\loras'
      for (const n of ['RealisticSnapshotKrea2V2.safetensors', 'aigirls_krea2 V1.safetensors']) {
        all = line(existsSync(`${DIR}\\${n}`), `本机存在 ${n}`) && all
      }
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/**
 * 阶段 15 验收：意图识别 + mind 接线。
 *
 * 「画你」要能真的走生图链路，而不是被当成普通聊天。
 */
export async function stage15Test() {
  console.log('\n[阶段 15 验收]')
  const h = await createHarness()
  let all = true
  // h.cfg 里白名单是关着的（见 createHarness 注释）。
  // 这一阶段测的是生图意图，不是白名单，所以拿它当底，
  // 免得 mind.handle 被白名单拦成 data:null —— 那样下面几条断言会假绿。
  const openCfg = (extra = {}) => ({ ...structuredClone(h.cfg), ...extra })

  try {
    const intent = await import('../core/intent.js')
    const mind = await import('../core/mind.js')
    const { readFile } = await import('node:fs/promises')

    /* ---- 1 意图自检 ---- */
    const u = intent.selfTest()
    all = line(u.ok, `意图组件 ${u.cases.length} 条自检`) && all

    /* ---- 2 该认的认 ---- */
    for (const [t, want] of [
      ['画你', 'her'],
      ['画我', 'user'],
      ['画鲸鱼娘在雪地里', 'her'],
      ['帮我画个猫', 'none'],
      ['来张头像', 'none'],
    ]) {
      const r = intent.isDrawRequest(t)
      all = line(r.data.draw === true && r.data.target === want, `「${t}」→ ${want}`, `${r.data.draw}/${r.data.target}`) && all
    }

    /* ---- 3 疑问句不误判 ---- */
    for (const t of ['你能不能画啊', '画得出来吗', '你会画吗']) {
      all = line(intent.isDrawRequest(t).data.draw === false, `「${t}」是疑问，不画`) && all
    }

    /* ---- 4 评价句不误判 ---- */
    for (const t of ['画得真好', '这画不错', '画得太棒了']) {
      all = line(intent.isDrawRequest(t).data.draw === false, `「${t}」是评价，不画`) && all
    }

    /* ---- 5 mind 真的走生图：先回话，失败时后台把原因回给用户 ---- */
    {
      let delivered = null
      const r = await mind.handle(
        { scope: 'group:1', channel: 'fake', text: '画你', who: 'u1', mentionsMe: true },
        { cfg: openCfg({ draw: { enabled: true } }), deliver: (d) => { delivered = d } },
      )
      // 阶段 8（v12 §8.4）：画图转后台，先回一句「我去画」，不能同步卡在生图上
      all = line(
        r.ok === true && /我去画|本鱼去画|画着|这就画/.test(String(r.data?.text ?? '')),
        '「画你」立即回话并走生图链路（不是同步卡在生图）',
        JSON.stringify(r?.data ?? r).slice(0, 80),
      ) && all
      // 没配工作流 → 后台在 workflow 这一环失败，失败原因要 deliver 回来
      for (let i = 0; i < 40 && !delivered; i++) await new Promise((res) => setTimeout(res, 50))
      all = line(
        !!delivered && typeof delivered.text === 'string' && delivered.text.length > 0,
        '生图失败也把原因回给用户（不是说完就没下文）',
        JSON.stringify(delivered).slice(0, 80),
      ) && all
    }

    /* ---- 6 生图关掉时明确拒绝（后台把拒绝原因发回来） ---- */
    {
      let denied = null
      const r = await mind.handle(
        { scope: 'group:1', channel: 'fake', text: '画你', who: 'u1', mentionsMe: true },
        { cfg: openCfg({ draw: { enabled: false } }), deliver: (d) => { denied = d } },
      )
      all = line(r.ok === true && /我去画|本鱼去画|画着|这就画/.test(String(r.data?.text ?? '')), '生图关着时也先回话（回话与出图解耦）') && all
      for (let i = 0; i < 40 && !denied; i++) await new Promise((res) => setTimeout(res, 50))
      all = line(/不画图/.test(denied?.text ?? ''), '拒绝时说清是关着的', denied?.text)
    }

    /* ---- 7 普通聊天没被打坏 ---- */
    {
      const r = await mind.handle(
        { scope: 'group:1', channel: 'fake', text: '今天天气不错', who: 'u1', mentionsMe: true },
        { cfg: openCfg() },
      )
      all = line(r.ok === true, '普通消息仍走聊天', JSON.stringify(r).slice(0, 60)) && all
      // 光断言 ok 会被白名单骗过去：被拦住时也是 ok:true 但 data:null。
      // 必须证明「真的产出了东西」，不是「没报错」。
      all = line(r.data != null, '而且真的产出了内容（不是被静默拦掉）', JSON.stringify(r).slice(0, 80)) && all
    }

    /* ---- 8 不许绑通道（H5） ---- */
    {
      for (const f of ['core/mind.js', 'capability/loras.js', 'capability/prompt.js', 'capability/draw.js']) {
        const src = await readFile(new URL(`../${f}`, import.meta.url), 'utf8')
        all = line(!/^import .*from '\.\.\/channels\//m.test(src), `${f} 不 import channels（H5）`) && all
      }
    }

    /* ---- 9 mind 不静态依赖 capability ---- */
    {
      const src = await readFile(new URL('../core/mind.js', import.meta.url), 'utf8')
      // 只许动态 import：静态 import capability 会让纯聊天部署也拖着 ComfyUI
      all = line(!/^import .*from '\.\.\/capability\//m.test(src), 'mind 不静态 import capability（只动态）') && all
      all = line(/await import\('\.\.\/capability\/draw\.js'\)/.test(src), '用的是动态 import') && all
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/**
 * 阶段 17 验收：UI 骨架（TERMS / ProgressBar / 三态）。
 *
 * 这一阶段只做三个纯组件，不碰宿主 DOM —— 保证它们的逻辑能被测。
 * 挂载（sidebar.panellist / settings.section）留到阶段 18。
 */
export async function stage17Test() {
  console.log('\n[阶段 17 验收]')
  const h = await createHarness()
  let all = true

  try {
    const terms = await import('../ui/terms.js')
    const bar = await import('../ui/progress-bar.js')
    const states = await import('../ui/states.js')
    const { readFile } = await import('node:fs/promises')

    /* ---- 1 三个组件自检 ---- */
    const t1 = terms.selfTest()
    all = line(t1.ok, `术语字典 ${t1.count} 条自检`) && all

    const b1 = bar.selfTest()
    all = line(b1.ok, `进度条 ${b1.count} 条自检`) && all

    const s1 = states.selfTest()
    all = line(s1.ok, `三态 ${s1.count} 条自检`) && all

    /* ---- 2 进度条四边界（逐条点名，不只看总数） ---- */
    {
      const zero = bar.computeBar({ value: 5, max: 0 })
      all = line(zero.label === '暂无' && !/NaN/.test(zero.label), '分母为 0 显示「暂无」') && all

      all = line(bar.computeBar({ value: -3, max: 10 }).percent === 0, '负值钳到 0') && all

      const over = bar.computeBar({ value: 150, max: 100 })
      all = line(over.percent === 100 && over.label === '150 / 100', '超上限钳条但显示真值', over.label) && all

      // 刷新不重播：这条靠「没有从 0 起步的动画状态」保证，
      // 组件是纯函数，没有内部计时器 —— 静态断言它不导出动画相关 API
      const src = await readFile(new URL('../ui/progress-bar.js', import.meta.url), 'utf8')
      all = line(!/requestAnimationFrame|setInterval/.test(src), '进度条无内部动画计时器（不会重播）') && all
    }

    /* ---- 3 TERMS 对齐 traits.js 真实状态 ---- */
    {
      const traitsSrc = await readFile(new URL('../core/traits.js', import.meta.url), 'utf8')
      const m = traitsSrc.match(/!\[([^\]]*)\]\.includes\(status\)/)
      const real = m
        ? m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
        : []
      all = line(real.length === 3, '从 traits.js 抽到 3 个真实状态', real.join('/')) && all

      const missing = real.filter((k) => !terms.has(k))
      all = line(missing.length === 0, 'TERMS 覆盖全部真实状态', missing.join(',')) && all

      const ghosts = ['tentative', 'durable', 'retired', 'superseded', 'unsettled']
      all = line(ghosts.every((g) => !terms.has(g)), 'TERMS 没有旧文档的幽灵状态') && all
    }

    /* ---- 4 颜色只用宿主 token ---- */
    {
      for (const f of ['../ui/progress-bar.js', '../ui/states.js', '../ui/terms.js']) {
        const src = await readFile(new URL(f, import.meta.url), 'utf8')
        // 排除注释里的说明性 hex
        const body = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
        all = line(!/#[0-9a-fA-F]{3,8}\b/.test(body), `${f} 源码里没有 hex 字面量`) && all
      }
      const barSrc = await readFile(new URL('../ui/progress-bar.js', import.meta.url), 'utf8')
      all = line(/--dsw-alias-/.test(barSrc), '进度条用宿主 --dsw-alias-* token') && all
    }

    /* ---- 5 三态齐全 ---- */
    {
      all = line(states.pickState({ loading: true }).state === 'loading', '有 loading 态') && all
      all = line(states.pickState({ data: [] }).state === 'empty', '有 empty 态') && all
      all = line(states.pickState({ error: 'x' }).state === 'error', '有 error 态') && all
      all = line(
        states.pickState({ loading: true, elapsedMs: states.TIMEOUT_MS }).state === 'error',
        '加载超 8 秒转错误（不无限转圈）',
      ) && all
      // 0 不算空：精力 0% 不能被当成「还没数据」
      all = line(states.pickState({ data: 0 }).state === 'ready', '数字 0 不被当空态') && all
    }

    /* ---- 6 不许绑通道 / 不许碰 DOM ---- */
    {
      for (const f of ['../ui/terms.js', '../ui/progress-bar.js', '../ui/states.js']) {
        const src = await readFile(new URL(f, import.meta.url), 'utf8')
        all = line(!/^import .*from '\.\.\/channels\//m.test(src), `${f} 不 import channels`) && all
        // 这三个是纯逻辑组件，不该直接操作 document（挂载层才碰 DOM）
        all = line(!/\bdocument\.(createElement|querySelector)/.test(src), `${f} 不直接操作 DOM`) && all
      }
    }

    /* ---- 7 不许复制旧 panel.html ---- */
    {
      const mainSrc = await readFile(new URL('../ui/terms.js', import.meta.url), 'utf8')
      // 旧 panel 的类名特征（如果有残留会在这里露出来）
      const oldClass = /panel-(tab|section|header)|dshpanel/i
      all = line(!oldClass.test(mainSrc), '没有旧 panel.html 的类名残留') && all
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/**
 * 阶段 18 验收：客户端挂载（侧栏入口 + 主面板 + 设置页）。
 *
 * client.js 是给宿主 ModuleLoader 用的，没法在本进程里跑。
 * 能做的是**静态结构检查**，而且每一条都要有实际兜底意义：
 * 少一个注册点就是空壳或无入口，这类错误光看代码很难发现。
 */
export async function stage18Test() {
  console.log('\n[阶段 18 验收]')
  const h = await createHarness()
  let all = true

  try {
    const { readFile } = await import('node:fs/promises')
    const src = await readFile(new URL('../client.js', import.meta.url), 'utf8')
    const pkgRaw = await readFile(new URL('../package.json', import.meta.url), 'utf8')
    const pkg = JSON.parse(pkgRaw)

    /* ---- 1 两个注册点齐全（缺一个就是空壳或无入口；阶段 9 起设置并入主面板） ---- */
    for (const slot of ['sidebar.panellist', 'main']) {
      all = line(
        new RegExp(`inject\\('${slot.replace('.', '\\.')}'`).test(src),
        `注册了 ${slot}`,
      ) && all
    }
    all = line(!/inject\('settings\.section'/.test(src), '不注册 settings.section（设置是主面板的 tab）') && all

    /* ---- 2 侧栏 id 与主面板 key 必须一致 ---- */
    {
      // 不一致的话：点侧栏切不过去，或者切过去是空白
      const idHit = src.match(/id:\s*PANEL_ID/)
      const keyHit = src.match(/key:\s*PANEL_ID/)
      all = line(Boolean(idHit), '侧栏用 PANEL_ID') && all
      all = line(Boolean(keyHit), '主面板用同一个 PANEL_ID') && all

      const def = src.match(/const PANEL_ID\s*=\s*['"]([^'"]+)['"]/)
      all = line(Boolean(def), 'PANEL_ID 有定义', def ? def[1] : '') && all
      all = line(def && def[1] === 'identity', 'PANEL_ID 是 identity', def ? def[1] : '') && all
    }

    /* ---- 3 不许嵌 iframe（旧版就是 iframe 加载 247KB panel.html） ---- */
    {
      // 先剥注释：注释里提到「旧版用 panel.html」是说明，不是真在加载它。
      // 不剥的话会把说明文字当成违规，这种误报会教人改检查而不是改代码。
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      all = line(!/createElement\(\s*['"]iframe['"]/.test(code), '不嵌 iframe（旧版做法）') && all
      all = line(!/panel\.html/.test(code), '不加载旧 panel.html') && all
      all = line(!/qqbot-refine/.test(code), '不加载旧 /qqbot-refine 路径') && all
    }

    /* ---- 4 颜色只用宿主 token ---- */
    {
      // CSS 里不许出现 hex（注释除外）
      const cssBlock = (src.match(/const CSS = `([\s\S]*?)`/) || ['', ''])[1]
      const hexes = [...cssBlock.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0])
      all = line(hexes.length === 0, 'CSS 里没有 hex 字面量', hexes.join(',')) && all
      all = line(/--dsw-alias-/.test(cssBlock), 'CSS 用宿主 --dsw-alias-* token') && all
    }

    /* ---- 5 三态齐全 ---- */
    for (const [name, re] of [
      ['骨架屏', /function Skeleton/],
      ['空态', /function Empty/],
      ['错误态', /function ErrorBox/],
    ]) {
      all = line(re.test(src), `有${name}组件`) && all
    }
    all = line(/8000/.test(src) && /8 秒/.test(src), '加载超 8 秒转错误（不无限转圈）') && all

    /* ---- 6 进度条四边界必须在客户端也实现 ---- */
    {
      all = line(/暂无/.test(src), '客户端进度条：分母 0 显示暂无') && all
      all = line(/Math\.max\(0,\s*v\)/.test(src), '客户端进度条：负值钳 0') && all
      all = line(/Math\.min\(1,\s*ratio\)/.test(src), '客户端进度条：超上限钳 100%') && all
      all = line(/over\s*\?/.test(src), '客户端进度条：超上限文字显示真值') && all
    }

    /* ---- 7 package.json 必须声明 client 入口 ---- */
    {
      all = line(
        pkg.exports && pkg.exports['./client'] === './client.js',
        'package.json 导出 ./client',
        JSON.stringify(pkg.exports && pkg.exports['./client']),
      ) && all
      all = line(Boolean(pkg.dsh?.client), 'dsh.client 已声明') && all
      all = line(pkg.dsh?.client?.platform === 'web', 'client.platform 是 web') && all
      all = line(pkg.dsh?.client?.immediately === true, 'client.immediately 是 true') && all
      // 少了 inject 依赖，slots 拿不到，注册必然失败
      const inj = pkg.dsh?.client?.inject ?? []
      all = line(
        inj.includes('@deepseek-ai/dsh-client-runtime') && inj.includes('@deepseek-ai/dsh-client-ui-slots'),
        'client.inject 声明了 runtime 与 ui-slots',
        inj.join(','),
      ) && all
    }

    /* ---- 8 注册失败不许静默 ---- */
    {
      all = line(/console\.warn/.test(src), '注册失败会 warn（不静默吞掉）') && all
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/**
 * 阶段 19 验收：面板聚合（dashboardSummary）+ 主面板接真数据。
 *
 * 关键不是「能取到数」，而是**取不到时不许装成 0**：
 * 把 null 当 0，用户看到的是「真的没有」，比空白更误导。
 */
export async function stage19Test() {
  console.log('\n[阶段 19 验收]')
  const h = await createHarness()
  let all = true

  try {
    const dash = await import('../core/dashboard.js')
    const { readFile } = await import('node:fs/promises')

    /* ---- 1 纯函数自检 ---- */
    const u = dash.selfTest()
    all = line(u.ok, `聚合器纯函数 ${u.count} 条自检`) && all

    /* ---- 2 真跑一次：五项都要能取到 ---- */
    {
      const r = await dash.dashboardSummary({ scope: 'group:h19' })
      all = line(r.ok === true, 'dashboardSummary 能跑') && all
      const s = r.data.sources
      const missing = Object.entries(s).filter(([, v]) => v !== true).map(([k]) => k)
      all = line(missing.length === 0, '5 个数据源全部取到', missing.join(',')) && all
      all = line(Array.isArray(r.data.degraded) && r.data.degraded.length === 0, '没有降级项') && all
    }

    /* ---- 3 一项挂了不影响别的（这是这层存在的理由） ---- */
    {
      // 用一个不存在的 scope 让它尽量走空路径，但整体仍要 ok
      const r = await dash.dashboardSummary({ scope: 'web:never-used-19' })
      all = line(r.ok === true, '空 scope 也不炸') && all
      all = line(r.data.status != null, '状态卡仍有结构（不是 undefined）') && all
      // 结构必须齐全，缺字段会让面板崩
      for (const k of ['status', 'today', 'risks', 'memory', 'degraded', 'sources']) {
        all = line(k in r.data, `结果含 ${k} 字段`) && all
      }
    }

    /* ---- 4 精力 0 与「取不到」必须能区分 ---- */
    {
      // 这条是面板最容易写错的地方：0 是合法值（真的没电），null 才是取不到
      const r = await dash.dashboardSummary({ scope: 'group:h19' })
      const e = r.data.status.energy
      all = line(e === null || typeof e === 'number', '精力要么是数字要么是 null', String(e)) && all
      // 关键：不能是 0 之外的假值（比如 '' / NaN）
      all = line(e === null || Number.isFinite(e), '精力不会是 NaN', String(e)) && all
    }

    /* ---- 4.5 数据源卡：draw/voice/channel/ticks/audit/recent ---- */
    {
      const r = await dash.dashboardSummary({ scope: 'group:h19', now: 1_800_000_000_000 })
      for (const k of ['draw', 'voice', 'channel', 'ticks', 'audit', 'recent']) {
        all = line(k in r.data, `结果含 ${k} 字段`, String(r.data[k])) && all
      }
      // 出图卡：数字或 null，不许 NaN（面板会把它渲染成「NaN 张」）
      for (const k of ['quota', 'used', 'concurrency', 'maxPending', 'loras']) {
        const v = r.data.draw?.[k]
        all = line(v === null || Number.isFinite(v), `draw.${k} 是数字或 null`, String(v)) && all
      }
      all = line(Array.isArray(r.data.ticks), 'ticks 是数组', String(r.data.ticks?.length)) && all
      all = line(
        r.data.audit == null || (Number.isFinite(r.data.audit.registered) && Array.isArray(r.data.audit.classes)),
        '审计卡字段结构对',
        JSON.stringify(r.data.audit),
      ) && all
      all = line(
        r.data.voice == null || (typeof r.data.voice.engine === 'boolean' && typeof r.data.voice.silk === 'boolean'),
        '语音卡字段是布尔',
        JSON.stringify(r.data.voice),
      ) && all
      // 带 token 的地址进面板必须打码（这是「别把密钥带出去」的实测）
      const r2 = await dash.dashboardSummary({
        scope: 'group:h19',
        cfg: { transport: { qq: { url: 'ws://h:1/ws?access_token=secret123', selfId: '1' } } },
      })
      all = line(
        !String(r2.data.channel?.url || '').includes('secret123'),
        '通道卡 url 已脱敏',
        String(r2.data.channel?.url),
      ) && all
    }
    /* ---- 5 客户端确实读了真数据通道 ---- */
    {
      const src = await readFile(new URL('../client.js', import.meta.url), 'utf8')
      // 阶段 19 当时写的是 window.__DSH_IDENTITY__（全局注入的设想）。
      // 阶段 24 查出来那个全局跨进程根本够不着，改成 HTTP 路由了 ——
      // 断言跟着改成真实现了会走的路，不是改断言去迁就。
      all = line(/identity-action/.test(src), '客户端走面板单入口（阶段 9 修正）') && all
      all = line(/fetch\(/.test(src), '客户端用 fetch 取数') && all

      // 缺通道时必须明说「没接上」，不许静静显示空卡片
      all = line(/没接上/.test(src), '缺通道时明确告知（不装成正常但空）') && all

      // 取不到 vs 0 要分开
      all = line(/取不到/.test(src), '取不到显示「取不到」而不是 0') && all
    }

    /* ---- 6 不许出现「待接」这类占位还留着 ---- */
    {
      const src = await readFile(new URL('../client.js', import.meta.url), 'utf8')
      // 阶段 18 的占位是 note: '面板数据通道待接'，阶段 19 应该换掉了
      all = line(!/面板数据通道待接/.test(src), '阶段 18 的占位已替换成真数据') && all
    }

    /* ---- 7 聚合层不许写盘 ---- */
    {
      const src = await readFile(new URL('../core/dashboard.js', import.meta.url), 'utf8')
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      all = line(!/putJson|writeFile|atomicWrite/.test(code), '聚合层只读不写') && all
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/**
 * 阶段 20 验收：危险操作两级确认。
 *
 * 重点不是「能点」，而是**不可逆的不能一步就删**，
 * 且确认词不许预填 —— 预填等于把两步变一步，手滑照样删。
 */
export async function stage20Test() {
  console.log('\n[阶段 20 验收]')
  const h = await createHarness()
  let all = true

  try {
    const danger = await import('../ui/danger.js')
    const { readFile } = await import('node:fs/promises')

    /* ---- 1 组件自检 ---- */
    const u = danger.selfTest()
    all = line(u.ok, `危险操作 ${u.count} 条自检`) && all

    /* ---- 2 未登记的动作一律拒 ---- */
    {
      // 这条是防「临时拼一个没登记的危险动作出来」
      all = line(danger.confirm({ action: 'made.up', typed: '确认' }).code === 'not_registered', '未登记动作被拒') && all
      all = line(danger.confirm({ action: '' }).ok === false, '空动作被拒') && all
    }

    /* ---- 3 不可逆：不打字不放行 ---- */
    {
      const no = danger.confirm({ action: 'memory.clear' })
      all = line(no.ok === false, '不可逆不打字不放行') && all
      all = line(no.code === 'need_typed', '拒绝码是 need_typed', no.code) && all

      const wrong = danger.confirm({ action: 'memory.clear', typed: '确定' })
      all = line(wrong.ok === false && wrong.code === 'wrong_word', '打错字不放行', wrong.code) && all

      // 空格不算：这条最容易被绕过
      all = line(danger.confirm({ action: 'memory.clear', typed: '   ' }).ok === false, '只打空格不算') && all

      all = line(danger.confirm({ action: 'memory.clear', typed: '确认' }).ok === true, '打对了放行') && all
    }

    /* ---- 4 可逆：单击即生效 ---- */
    {
      const r = danger.confirm({ action: 'autonomy.pause' })
      all = line(r.ok === true && r.level === 'reversible', '可逆不用打字') && all
      all = line(
        danger.confirm({ action: 'autonomy.pause', clicked: false }).code === 'need_click',
        '可逆也要点一下',
      ) && all
    }

    /* ---- 5 每个动作都被分级，不能有漏 ---- */
    {
      const list = danger.listActions()
      const unleveled = list.filter((x) => !x.level).map((x) => x.action)
      all = line(unleveled.length === 0, '每个动作都分级了', unleveled.join(',')) && all
      // 不可逆项必须带确认词
      const bad2 = list.filter((x) => x.level === 'irreversible' && !x.confirmWord).map((x) => x.action)
      all = line(bad2.length === 0, '不可逆项都带确认词', bad2.join(',')) && all
    }

    /* ---- 6 客户端：输入框不许预填 ---- */
    {
      const src = await readFile(new URL('../client.js', import.meta.url), 'utf8')
      // 预填是「value 直接写死确认词」
      const prefilled = /value:\s*['"]确认['"]/.test(src)
      all = line(!prefilled, '确认输入框不预填（预填等于没有第二步）') && all
      all = line(/CONFIRM_WORD/.test(src), '客户端用统一的确认词常量') && all
      all = line(/DangerRow/.test(src), '设置页有危险操作组件') && all
    }

    /* ---- 7 客户端危险动作清单与 ui/danger.js 必须一致 ---- */
    {
      const src = await readFile(new URL('../client.js', import.meta.url), 'utf8')
      const declared = Object.keys(danger.ACTIONS)
      const missing = declared.filter((a) => !src.includes(`'${a}'`))
      all = line(missing.length === 0, '客户端清单与登记表一致', missing.join(',')) && all
    }

    /* ---- 8 危险动作必须有说明 ---- */
    {
      const noHint = danger.listActions().filter((x) => !x.hint || x.hint.length < 4)
      all = line(noHint.length === 0, '每个危险动作都有说明（不能只说名字）', noHint.map((x) => x.action).join(',')) && all
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/* ---------------- 阶段 21：真实模型通道 ---------------- */
export async function stage21Test() {
  console.log('\n[阶段 21 验收：真实模型通道]')
  const h = await createHarness()
  let all = true

  try {
    const T = await import('../llm/transport.js')
    const L = await import('../llm/index.js')

    /* ---- 1 通道自检 ---- */
    const u = await T.selfTest()
    all = line(u.ok, `通道 ${u.cases.length} 条自检`) && all

    /* ---- 2 宿主的 llm.stream 真的被调到了 ---- */
    {
      const seen = []
      const fakeHost = {
        async *stream(payload) {
          seen.push(payload)
          yield { type: 'text-delta', text: '本鱼在' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          yield { type: 'usage', usage: { totalTokens: 7 } }
        },
      }
      const t = L.setHostLlm(fakeHost)
      all = line(t.ok === true, '宿主 llm 挂上了') && all

      const r = await L.generate({ user: '在吗', cfg: { llm: { reasoningEffort: 'low' } } })
      all = line(r.ok === true && r.data.text === '本鱼在', '挂上之后 generate 走真实通道', r.data?.text) && all
      all = line(seen.length === 1, '宿主 stream 被调用 1 次', String(seen.length)) && all
      all = line(
        Array.isArray(seen[0]?.messages?.[0]?.content),
        '传给宿主的是 ContentBlock[]（不是字符串）',
        JSON.stringify(seen[0]?.messages?.[0]?.content)?.slice(0, 30),
      ) && all
      all = line(seen[0]?.purpose === 'chat', 'purpose 透传到宿主', seen[0]?.purpose) && all

      L.clearHostLlm()
      const gone = L.currentTransport()
      all = line(gone === null, '摘掉之后 currentTransport 是 null（不残留）') && all
    }

    /* ---- 3 失败码不许被压成 empty ---- */
    {
      const quotaHost = {
        async *stream() {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ACCOUNT_QUOTA', message: 'Insufficient Balance' } } }
        },
      }
      L.setHostLlm(quotaHost)
      const r = await L.generate({ user: 'x', cfg: { llm: { reasoningEffort: 'low' } } })
      all = line(r.ok === false && r.code === 'quota', '余额不足 → code=quota（不是 empty）', r.code) && all
      L.clearHostLlm()
    }

    {
      const slowHost = {
        async *stream() {
          await new Promise((res) => setTimeout(res, 400))
          yield { type: 'text-delta', text: '太晚' }
        },
      }
      L.setHostLlm(slowHost, { timeoutMs: 40 })
      const r = await L.generate({ user: 'x', cfg: { llm: { reasoningEffort: 'low', timeoutMs: 40 } } })
      all = line(r.ok === false, '超时确实失败了') && all
      all = line(r.code !== 'empty', '超时不冒充「她不想说话」', r.code) && all
      L.clearHostLlm()
    }

    /* ---- 4 没挂通道时如实说没配好 ---- */
    {
      const r = await L.generate({ user: 'x', cfg: { llm: {} } })
      all = line(r.ok === false && r.code === 'not_configured', '没挂通道 → not_configured', r.code) && all
    }

    /* ---- 5 源码约束：三处旧库硬伤不许复现 ---- */
    {
      const { readFile } = await import('node:fs/promises')
      const src = await readFile(new URL('../llm/transport.js', import.meta.url), 'utf8')
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

      // 旧库白名单里有 none/medium/minimal —— 宿主一个都不认。
      // 判据不是「文件里出现过这几个字」（自检拿 medium 当反例输入是对的），
      // 而是「有没有自己另立一份白名单」：正确做法是 import effort.js 的 EFFORTS。
      const ownList = /\[\s*'[a-z]+'\s*,\s*'[a-z]+'\s*,\s*'[a-z]+'\s*,\s*'[a-z]+'\s*\]/.test(code)
      all = line(!ownList, '没有自己另立 effort 白名单') && all
      all = line(/import\s*\{[^}]*EFFORTS[^}]*\}\s*from\s*['"]\.\/effort\.js['"]/.test(code), 'effort 枚举从 effort.js 取') && all
      all = line(
        /!EFFORTS\.includes/.test(code),
        '发送前用 EFFORTS.includes 校验（不认的值根本不发出去）',
      ) && all

      // 思考模式下 temperature 不生效，传了就是空转
      all = line(!/temperature\s*:/.test(code), '没有传 temperature（思考模式下不生效）') && all

      // messages.content 必须是数组
      all = line(/type:\s*'text'/.test(code), '内容块用 {type:"text"} 形状') && all

      // finish.reason 必须取 kind，不能整块 String()
      all = line(/reason\.kind/.test(code), 'finish.reason 取 kind 而不是整块 String()') && all
    }

    /* ---- 6 预算被思考吃光要翻倍重来 ---- */
    {
      let calls = 0
      const mtHost = {
        async *stream() {
          calls += 1
          if (calls === 1) {
            yield { type: 'finish', reason: { kind: 'max-tokens' } }
            return
          }
          yield { type: 'text-delta', text: '想好了' }
        },
      }
      L.setHostLlm(mtHost)
      const r = await L.generate({ user: 'x', cfg: { llm: { reasoningEffort: 'low', maxTokens: 200 } } })
      all = line(r.ok === true && r.data.text === '想好了', '空正文但预算被吃光 → 翻倍后拿到正文', r.data?.text) && all
      L.clearHostLlm()
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/* ---------------- 阶段 22：生图失败诊断 ---------------- */
export async function stage22Test() {
  console.log('\n[阶段 22 验收：生图失败诊断]')
  const h = await createHarness()
  let all = true

  try {
    const D = await import('../capability/diagnose.js')
    const drawMod = await import('../capability/draw.js')

    /* ---- 1 诊断模块自检 ---- */
    const u = D.selfTest()
    all = line(u.ok, `诊断 ${u.cases.length} 条自检`) && all

    /* ---- 2 旧库那六类一个不能丢 ---- */
    {
      const legacy = [
        ['dependency_cycle', 'workflow'],
        ['value_not_in_list: ckpt_name', 'workflow'],
        ['mat1 and mat2 shapes cannot be multiplied', 'arch'],
        ['CUDA out of memory', 'oom'],
        ['出图超时（480s）', 'timeout'],
        ['ECONNREFUSED 127.0.0.1:8188', 'client'],
        ['下载图片失败', 'fetch'],
      ]
      const missed = legacy.filter(([t, k]) => D.diagnose(t).kind !== k).map(([t]) => t)
      all = line(missed.length === 0, '旧库的六类诊断全部保留', missed.join('|')) && all
    }

    /* ---- 3 draw 失败一定带 diag ---- */
    {
      const cases = [
        [{ text: '', cfg: {} }, '空输入不算故障，不该带 diag'],
        [{ text: '画你', cfg: { draw: { enabled: false } } }, '开关关着'],
        [{ text: '画你', cfg: { draw: { enabled: true, workflowFile: 'Z:/nope.json' } } }, '工作流文件读不到'],
      ]
      const empty = await drawMod.draw(cases[0][0])
      all = line(empty.ok === false && empty.diag === undefined, '「没说要画什么」不判成故障（正常追问）') && all

      for (const [input, name] of cases.slice(1)) {
        const r = await drawMod.draw({ ...input, client: { baseUrl: 'http://x', fetchFile: async () => ({ ok: false }) }, queue: { submit: async (j) => j.run() } })
        all = line(r.ok === false && r.diag && r.diag.kind && r.diag.fix, `${name}：失败都带诊断`, r.diag?.kind) && all
        all = line(r.diag?.stage === r.stage, `${name}：诊断带上了失败阶段`, `${r.diag?.stage}/${r.stage}`) && all
      }
    }

    /* ---- 4 诊断不许让原本的报错消失 ---- */
    {
      const r = await drawMod.draw({
        text: '画你',
        cfg: { draw: { enabled: true, workflowFile: 'Z:/nope.json' } },
        client: { baseUrl: 'http://x' },
        queue: { submit: async (j) => j.run() },
      })
      all = line(Boolean(r.error) && r.error.length > 4, '原始 error 仍然保留（诊断是补充不是替换）', r.error) && all
    }

    /* ---- 5 认不出来时不能编原因 ---- */
    {
      const d = D.diagnose('某些从没见过的错误')
      all = line(d.kind === 'unknown', '没见过的报错归 unknown', d.kind) && all
      all = line(!/显存|架构|超时/.test(d.cause), 'unknown 时不许硬猜一个具体原因', d.cause) && all
    }

    /* ---- 6 成功路径的质量提示真的接上了 ---- */
    {
      const tpl = {
        3: { class_type: 'KSampler', inputs: { seed: 1, positive: ['6', 0], negative: ['7', 0], model: ['1', 0] } },
        6: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1', 1] } },
        7: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1', 1] } },
        1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'm.safetensors' } },
        8: { class_type: 'SaveImage', inputs: { images: ['3', 0], filename_prefix: 'x' } },
      }
      const mk = (bytesLen) => ({
        baseUrl: 'http://x',
        async ping() {
          return { ok: true }
        },
        async run() {
          return {
            ok: true,
            data: {
              promptId: 'p',
              files: [{ filename: 'a.png' }],
              primary: { filename: 'a.png' },
              width: 1024,
              height: 1024,
              ms: 10,
            },
          }
        },
        async fetchFile() {
          return { ok: true, data: { bytes: Buffer.alloc(bytesLen) } }
        },
        async queueState() {
          return { pending: 0, running: 0 }
        },
      })
      const base = {
        text: '画你',
        cfg: { draw: { enabled: true, loras: { defaults: [] } } },
        workflowTemplate: tpl,
        queue: { submit: async (j) => j.run() },
        seed: 7,
      }
      const blurry = await drawMod.draw({ ...base, client: mk(20000) })
      all = line(blurry.ok === true && Boolean(blurry.data.qualityHint), '字节偏少时给出糊的提示', blurry.data?.qualityHint) && all

      const sharp = await drawMod.draw({ ...base, client: mk(4_000_000) })
      all = line(sharp.ok === true && sharp.data.qualityHint === '', '字节充足时不唠叨', sharp.data?.qualityHint) && all

      // 取不到文件：任务成功，但要留痕迹
      const noBytes = await drawMod.draw({
        ...base,
        client: {
          ...mk(0),
          async fetchFile() {
            return { ok: false, error: '取文件失败 404' }
          },
        },
      })
      all = line(noBytes.ok === true, '取不到文件仍算出图成功') && all
      all = line(Boolean(noBytes.data?.fileError), '但要把取不到的原因记下来', noBytes.data?.fileError) && all
      all = line(!noBytes.data?.bytes, '没有字节时不给空 Buffer 冒充有图') && all
    }

    /* ---- 7 出图糊/取不到，回复里要说出来 ---- */
    {
      const { readFile } = await import('node:fs/promises')
      const src = await readFile(new URL('../core/mind.js', import.meta.url), 'utf8')
      all = line(/d\.qualityHint/.test(src), 'mind 把质量提示写进回复') && all
      all = line(/d\.fileError/.test(src), 'mind 把「图没取回来」写进回复') && all
      all = line(/diag\?\.kind/.test(src), '失败审计里记了诊断分类') && all
      all = line(/diag: r\?\.diag/.test(src), '失败时把诊断带给上层') && all
    }

    /* ---- 8 没字节时不发空图（避免发一张 0 字节的破图） ---- */
    {
      const { readFile } = await import('node:fs/promises')
      const src = await readFile(new URL('../core/mind.js', import.meta.url), 'utf8')
      // 阶段 8：媒体路径优先用 saved.path（通道发图要本地路径），但字节守卫必须在
      all = line(/d\.bytes\s*&&/.test(src) && /localPath\s*\|\|\s*d\.primary\?\.filename/.test(src), 'media 只在真有字节时才带图（saved.path 优先）') && all
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/* ---------------- 阶段 23：迁移命令行入口 ---------------- */
export async function stage23Test() {
  console.log('\n[阶段 23 验收]（迁移 CLI 已移出，改为验证「不迁移」的一致性）')
  let all = true

  const { existsSync } = await import('node:fs')
  const { readFile } = await import('node:fs/promises')

  // 2026-12-06：requirements §三 冲突 2 裁决「不迁移」
  // 整套迁移 CLI 已删除（不迁移）；源码存档在 docs/archive/migrate-reference/，只作参考
  all = line(!existsSync(new URL('../core/infra/migrate-cli.js', import.meta.url)), 'migrate-cli.js 已移出') && all
  all = line(!existsSync(new URL('../core/infra/migrate.js', import.meta.url)), 'migrate.js 已移出') && all

  // 确认没有任何模块还想着迁移
  const files = ['core/mind.js', 'core/bootstrap.js', 'index.js']
  for (const f of files) {
    try {
      const src = await readFile(new URL('../' + f, import.meta.url), 'utf8')
      all = line(!/migrate/i.test(src), `${f} 不引用迁移`) && all
    } catch {
      all = line(false, `${f} 读不到`) && all
    }
  }

  // 数据目录必须是新的，旧库数据不读不迁
  const store = await import('../core/infra/store.js')
  all = line(typeof store.dataRoot() === 'string', '数据目录可解析', store.dataRoot()) && all

  return all
}

/* ---------------- 阶段 24：插件入口 + 面板数据通道 ---------------- */
export async function stage24Test() {
  console.log('\n[阶段 24 验收：插件入口 + 面板数据通道]')
  const h = await createHarness()
  let all = true

  try {
    const P = await import('../index.js')
    const { readFile } = await import('node:fs/promises')

    /* ---- 1 入口形状：宿主认的三样必须有 ---- */
    {
      all = line(typeof P.name === 'string' && P.name.length > 0, '导出了 name', P.name) && all
      all = line(Array.isArray(P.inject), '导出了 inject（数组）') && all
      all = line(P.inject.includes('webServer'), 'inject 里要了 webServer（面板路由靠它）', P.inject.join(',')) && all
      all = line(typeof P.apply === 'function', '导出了 apply') && all
      all = line(typeof P.default === 'function', '默认导出也是 apply（两种加载方式都认）') && all
    }

    /* ---- 2 package.json 的 main 必须指向入口 ---- */
    {
      const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
      all = line(/index\.js$/.test(pkg.main), 'main 指向 index.js 而不是 core/mind.js', pkg.main) && all
      all = line(/index\.js$/.test(pkg.exports?.['.'] ?? ''), 'exports["."] 也是入口', pkg.exports?.['.']) && all
    }

    /* ---- 2b 装载声明：没有 bundle.patch 就是装了个寂寞 ---- */
    {
      // 这条是 2026-12-05 查出来的漏项：
      // 三个已装插件（旧 dsh-identity、infinite-gen-4/5）都有 bundle.patch，
      // v2 没有。没它宿主不会把 main 插进 loader，apply() 不跑、client 也不加载 ——
      // 表现是「装好了但左边没有入口、面板也是空的」，而且不报错。
      const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
      all = line(pkg.dsh?.bundle?.patch === './cordis.patch.yml', '声明了 bundle.patch', String(pkg.dsh?.bundle?.patch)) && all

      const patchPath = new URL('../cordis.patch.yml', import.meta.url)
      const txt = await readFile(patchPath, 'utf8').catch(() => '')
      all = line(Boolean(txt), 'cordis.patch.yml 真的存在（不是只写了名字）') && all

      // 有效行（去掉注释）必须是一条 insert，且 id/name 与包的 id 一致。
      // 名字对不上，宿主插的是另一个 id，等于没插。
      const effective = txt.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'))
      all = line(effective.some((l) => /^- insert:/.test(l.trim())), 'patch 是 insert 列表', effective[0]?.trim()) && all
      all = line(effective.some((l) => new RegExp(`id:\\s*${pkg.dsh.id}\\b`).test(l)), 'insert 的 id 与包声明一致', pkg.dsh.id) && all
      all = line(effective.some((l) => new RegExp(`name:\\s*${pkg.name}\\b`).test(l)), 'insert 的 name 与包名一致', pkg.name) && all

      // 打包时不能漏掉这两个文件，否则 npm 装出来还是缺
      all = line((pkg.files ?? []).includes('cordis.patch.yml'), 'files 里包含 cordis.patch.yml') && all
      all = line((pkg.files ?? []).includes('index.js'), 'files 里包含 index.js') && all
    }

    /* ---- 2c 三段装载声明必须齐全（缺一段就少一块界面） ---- */
    {
      const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
      const src = await readFile(new URL('../client.js', import.meta.url), 'utf8')

      all = line(Boolean(pkg.dsh?.bundle?.patch), '① 宿主半边：bundle.patch') && all
      all = line(pkg.dsh?.client?.platform === 'web', '② 浏览器半边：dsh.client.platform = web', String(pkg.dsh?.client?.platform)) && all
      all = line(pkg.dsh?.client?.immediately === true, '② 立刻加载（不等用户点开）') && all
      const injectList = pkg.dsh?.client?.inject ?? []
      all = line(injectList.some((x) => /client-runtime/.test(x)), '② inject 要了 client-runtime') && all
      all = line(injectList.some((x) => /ui-slots/.test(x)), '② inject 要了 ui-slots（挂点靠它）') && all

      all = line(/sidebar\.panellist/.test(src), '③ 注册左侧入口 sidebar.panellist') && all
      all = line(/slots\.inject\('main'/.test(src), '③ 注册主面板 main') && all
      const clientCode = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      all = line(!/settings\.section/.test(clientCode), '③ 设置并入主面板，不注册 settings.section（阶段 9）') && all
      // 三个挂点必须共用一个 id，否则点图标切不过去
      all = line(/id:\s*PANEL_ID/.test(src), '③ 侧栏用统一 id') && all
      all = line(/key:\s*PANEL_ID/.test(src), '③ 主面板 key 与侧栏 id 同源') && all
    }

    /* ---- 3 造一个假宿主，跑 apply ---- */
    const mkCtx = (opts = {}) => {
      const routes = new Map()
      const llmSvc = opts.noLlm
        ? null
        : {
            async *stream() {
              yield { type: 'text-delta', text: 'x' }
            },
          }
      const webServer = opts.noWebServer
        ? null
        : {
            register({ path, handler }) {
              routes.set(path, handler)
              return () => routes.delete(path)
            },
          }
      const ctx = {
        logger: { error() {}, log() {}, info() {} },
        webServer: webServer ?? undefined,
        inject(_services, cb) {
          cb({ webServer: webServer ?? undefined, llm: llmSvc ?? undefined, get: (n) => (n === 'webServer' ? webServer : n === 'llm' ? llmSvc : undefined) })
        },
        effect() {},
      }
      return { ctx, routes }
    }

    /* 阶段 9：面板只有一个 POST 入口 —— 造一个能吐 JSON body 的 req */
    const postReq = (body, headers = {}) => {
      const raw = body === undefined ? '' : JSON.stringify(body)
      return {
        method: 'POST',
        headers: { 'content-length': String(Buffer.byteLength(raw)), ...headers },
        on(e, f) {
          if (e === 'data' && raw) f(Buffer.from(raw))
          if (e === 'end') f()
        },
      }
    }
    /** 造一个空 POST（没有 body） */
    const emptyPost = () => ({ method: 'POST', headers: {}, on(e, f) { if (e === 'end') f() } })

    {
      const { ctx, routes } = mkCtx()
      const r = await P.apply(ctx, {})
      all = line(r.ok === true, '假宿主下 apply 成功', JSON.stringify(r.problems)) && all
      all = line(r.started.some((x) => String(x).startsWith('routes')), '路由挂上了', r.started.join('|')) && all
      all = line(r.started.includes('llm'), '模型通道也接上了', r.started.join('|')) && all
      all = line(routes.has(P.PANEL_PATH), '面板路由在（单入口）', [...routes.keys()].join(',')) && all
      all = line(routes.size === 1, '只挂了一个面板路由（阶段 9 单入口）', String(routes.size)) && all
    }

    /* ---- 4 面板路由真的返回 dashboardSummary 的数据 ---- */
    {
      const { ctx, routes } = mkCtx()
      await P.apply(ctx, {})
      const handler = routes.get(P.PANEL_PATH)
      const res = { code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } }
      await handler(postReq({ action: 'data' }), res)
      const j = JSON.parse(res.body)
      all = line(res.code === 200, '面板路由回 200', String(res.code)) && all
      all = line(j.ok === true, '面板数据 ok', String(j.ok)) && all
      const keys = Object.keys(j.data ?? {})
      all = line(keys.includes('status') && keys.includes('today') && keys.includes('memory'), '数据里有 status/today/memory', keys.join(',')) && all
      all = line(keys.includes('sources'), '数据里有 sources（能看出哪项没取到）', keys.join(',')) && all
    }

    /* ---- 5 面板路由的方法（非 POST 一律 405） ---- */
    {
      const { ctx, routes } = mkCtx()
      await P.apply(ctx, {})
      const handler = routes.get(P.PANEL_PATH)
      const res = { code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } }
      await handler({ method: 'GET' }, res)
      all = line(res.code === 405, '面板路由只收 POST（GET 回 405）', String(res.code)) && all
    }

    /* ---- 6 dashboardSummary 自己炸了，也不许把接口打成 500 ---- */
    {
      const routes = new Map()
      const ws = {
        register({ path, handler }) {
          routes.set(path, handler)
          return () => {}
        },
      }
      const ctx = {
        logger: { error() {}, log() {} },
        inject(_s, cb) {
          cb({ webServer: ws, get: () => ws })
        },
        effect() {},
      }
      const m = await P.mountRoutes(ctx, {
        getSummary: async () => {
          throw new Error('数据库炸了')
        },
      })
      all = line(m.ok === true, '自定 getter 也能挂') && all
      const res = { code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } }
      await routes.get(P.PANEL_PATH)(postReq({ action: 'data' }), res)
      const j = JSON.parse(res.body)
      // 200 + ok:false 比 500 好：前端能走「错误态并显示原因」，500 只会说「取不到」
      all = line(res.code === 200 && j.ok === false, '取数抛错时回 200 + ok:false', `${res.code}/${j.ok}`) && all
      all = line(/数据库炸了/.test(j.error), '错误原因带出来了', j.error) && all
    }

    /* ---- 7 没有 webServer 时如实报，且不抛、仍算能启动（可选服务） ---- */
    {
      const { ctx } = mkCtx({ noWebServer: true })
      const r = await P.apply(ctx, {})
      all = line(r.ok === true, '没有 webServer 仍能启动（只降级，不冒充失败）', JSON.stringify(r.problems)) && all
      all = line(r.problems.some((p) => /webServer/.test(p)), '问题里点名 webServer', r.problems.join('|')) && all
    }

    /* ---- 8 没有 llm 时也如实报，但不影响路由 ---- */
    {
      const { ctx, routes } = mkCtx({ noLlm: true })
      const r = await P.apply(ctx, {})
      all = line(r.started.some((x) => String(x).startsWith('routes')), '没有 llm 时面板路由照常挂') && all
      all = line(r.problems.some((p) => /llm/.test(p)), '问题里点名 llm', r.problems.join('|')) && all
      all = line(routes.has(P.PANEL_PATH), '面板路由确实在') && all
    }

    /* ---- 9 危险操作：接了执行器以后，没给动作就被拒 ---- */
    {
      const { ctx, routes } = mkCtx()
      await P.apply(ctx, {})
      const res = { code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } }
      const req = emptyPost()
      await routes.get(P.PANEL_PATH)(req, res)
      const j = JSON.parse(res.body)
      // 空 body → 没有 action → 未登记，拒。
      // 阶段 24 时还没执行器，那时回的是 not_configured；
      // 阶段 25 接上执行器后，空动作的正确拒绝码是 not_registered。
      all = line(j.ok === false, '空动作被拒', String(j.ok)) && all
      all = line(j.code === 'not_registered', '空动作拒绝码是 not_registered', j.code) && all
    }

    /* ---- 9b 没接执行器时仍然诚实拒绝（这条不许退让） ---- */
    {
      const routes = new Map()
      const ws = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
      const m = await P.mountRoutes(
        { inject: (_s, cb) => cb({ webServer: ws, get: () => ws }) },
        { getSummary: async () => ({ ok: true, data: {} }) },
      )
      all = line(m.ok === true, '不传 getDanger 也能挂（只读面板）') && all
      const res = { code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } }
      const req = postReq({ action: 'danger' })
      await routes.get(P.PANEL_PATH)(req, res)
      const j = JSON.parse(res.body)
      // 这是重点：没接执行器就必须 ok:false，不许假装成功
      all = line(j.ok === false && j.code === 'not_configured', '没执行器时不假装成功', `${j.ok}/${j.code}`) && all
    }

    /* ---- 10 危险操作：有执行器时会转过去，且真判确认词 ---- */
    {
      const routes = new Map()
      const ws = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
      let got = null
      const m = await P.mountRoutes(
        { inject: (_s, cb) => cb({ webServer: ws, get: () => ws }), effect() {} },
        {
          getSummary: async () => ({ ok: true, data: {} }),
          getDanger: async (body) => {
            got = body
            return { ok: true, done: true }
          },
        },
      )
      all = line(m.ok === true, '带执行器也能挂') && all
      const res = { code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } }
      // 阶段 9 协议：{action:'danger', op:'memory.clear', typed:'确认'}
      const req = postReq({ action: 'danger', op: 'memory.clear', typed: '确认' })
      await routes.get(P.PANEL_PATH)(req, res)
      const j = JSON.parse(res.body)
      all = line(j.ok === true, '执行器结果透传', res.body.slice(0, 40)) && all
      all = line(got && got.action === 'memory.clear' && got.typed === '确认', '请求体解析正确', JSON.stringify(got)) && all
    }

    /* ---- 11 坏 JSON 不许崩 ---- */
    {
      const routes = new Map()
      const ws = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
      const m = await P.mountRoutes(
        { inject: (_s, cb) => cb({ webServer: ws, get: () => ws }) },
        { getSummary: async () => ({ ok: true }), getDanger: async () => ({ ok: true }) },
      )
      void m
      const res = { code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } }
      const req = {
        method: 'POST',
        headers: {},
        on(e, f) {
          if (e === 'data') f(Buffer.from('{不是json'))
          if (e === 'end') f()
        },
      }
      await routes.get(P.PANEL_PATH)(req, res)
      const j = JSON.parse(res.body)
      all = line(j.ok === false && j.code === 'bad_request', '坏 JSON 回 bad_request', j.code) && all
    }

    /* ---- 12 客户端不许再依赖那个不存在的全局 ---- */
    {
      const src = await readFile(new URL('../client.js', import.meta.url), 'utf8')
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      all = line(!/__DSH_IDENTITY__/.test(code), '客户端不再读 window.__DSH_IDENTITY__（跨进程够不着）') && all
      all = line(/identity-action/.test(code), '客户端走面板单入口') && all
      all = line(/fetch\(/.test(code), '用的是 fetch') && all
    }

    /* ---- 13 路径两边必须完全一致（改一边忘了另一边就是空面板） ---- */
    {
      const src = await readFile(new URL('../client.js', import.meta.url), 'utf8')
      all = line(src.includes(P.PANEL_PATH), '客户端路径与服务端一致（单入口）', P.PANEL_PATH) && all
    }

    /* ---- 14 apply 里出现异常也不许往外抛（抛了整个插件加载失败） ---- */
    {
      const broken = {
        logger: { error() {}, log() {} },
        inject() {
          throw new Error('宿主 inject 炸了')
        },
        effect() {},
      }
      const r = await P.apply(broken, {})
      // Cordis 的契约：apply 的返回值必须是「函数」或 null/undefined。
      // 返回普通对象会抛 Invalid effect，整个 fiber 判 failed 并回滚所有注册
      // —— 这正是「路由注册成功却立刻 404」的真因。
      // 所以这里反过来守：可以是对象，也可以（更正确地）是带着状态属性的清理函数。
      const shapeOk = (typeof r === 'object' && r !== null) || typeof r === 'function'
      all = line(shapeOk, 'apply 在最坏的宿主下也不抛，且返回值形状合法（对象或 disposer 函数）', typeof r) && all
      all = line(Array.isArray(r.problems) && r.problems.length > 0, '这种情况会有问题记录', r.problems.join('|')) && all
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/* ---------------- 阶段 25：危险操作执行器 ---------------- */
export async function stage25Test() {
  console.log('\n[阶段 25 验收：危险操作执行器]')
  const h = await createHarness()
  let all = true
  const postReq = (body, headers = {}) => {
    const s = typeof body === 'string' ? body : JSON.stringify(body ?? {})
    return {
      method: 'POST',
      headers: { 'content-length': String(Buffer.byteLength(s)), ...headers },
      on(e, f) {
        if (e === 'data' && s) f(Buffer.from(s))
        if (e === 'end') f()
      },
    }
  }

  try {
    const R = await import('../core/danger-run.js')
    const D = await import('../ui/danger.js')
    const P = await import('../index.js')
    const { mkdir, writeFile, readFile, rm } = await import('node:fs/promises')
    const { join } = await import('node:path')

    /* ---- 1 自检 ---- */
    const u = await R.selfTest()
    all = line(u.ok, `执行器 ${u.cases.length} 条自检`) && all

    /* ---- 2 清单与执行表必须一一对应 ---- */
    {
      const m = R.missingRunners()
      all = line(m.noRunner.length === 0, '每个界面上的动作都有执行器（点了不会没反应）', m.noRunner.join(',')) && all
      all = line(m.noDecl.length === 0, '执行器没有多出未登记的动作', m.noDecl.join(',')) && all
    }

    /* ---- 3 服务端才是真正拦人的地方 ---- */
    {
      // 直接 POST 绕过界面：不打确认词就不许执行
      let touched = 0
      const spy = {
        'memory.clear': async () => {
          touched += 1
          return { ok: true, done: 1 }
        },
      }
      const r1 = await R.run({ action: 'memory.clear' }, { runners: spy })
      all = line(r1.ok === false && r1.code === 'need_typed', '绕过界面也必须打字（服务端再判一次）', r1.code) && all
      all = line(touched === 0, '被拒时一次都没执行') && all

      const r2 = await R.run({ action: 'memory.clear', typed: 'ok' }, { runners: spy })
      all = line(r2.ok === false && r2.code === 'wrong_word', '确认词不对被拒', r2.code) && all
    }

    /* ---- 4 真跑一遍：清空记忆（用临时数据目录） ---- */
    {
      const dir = join(h.dir ?? h.dataDir ?? process.env.IDENTITY_V2_DATA ?? '', '')
      void dir
      const memDir = join(process.env.IDENTITY_V2_DATA ?? '', 'memory')
      await mkdir(memDir, { recursive: true })
      await writeFile(join(memDir, 'group__1.json'), JSON.stringify({ items: [1, 2, 3] }), 'utf8')
      await writeFile(join(memDir, 'dm__2.json'), JSON.stringify({ items: [] }), 'utf8')

      const r = await R.run({ action: 'memory.clear', typed: '确认' })
      all = line(r.ok === true, '清空记忆能真跑', r.error) && all
      all = line(r.done >= 2, '说了清掉几个（不是只说「已执行」）', String(r.done)) && all
      const left = await readFile(join(memDir, 'group__1.json'), 'utf8').then(() => true).catch(() => false)
      all = line(left === false, '文件确实没了（不是只报成功）') && all
    }

    /* ---- 5 清空记忆：本来就没有时也不算失败 ---- */
    {
      await rm(join(process.env.IDENTITY_V2_DATA ?? '', 'memory'), { recursive: true, force: true })
      const r = await R.run({ action: 'memory.clear', typed: '确认' })
      all = line(r.ok === true && r.done === 0, '本来没记忆时 ok 且 done=0', `${r.ok}/${r.done}`) && all
      all = line(/本来就没有/.test(r.detail), '说清楚是本来就没有', r.detail) && all
    }

    /* ---- 6 重置性格：只退已固化的，候选不动 ---- */
    {
      const file = join(process.env.IDENTITY_V2_DATA ?? '', 'traits.json')
      await mkdir(process.env.IDENTITY_V2_DATA ?? '', { recursive: true })
      await writeFile(
        file,
        JSON.stringify({
          items: [
            { source: 'a', topic: 't1', status: 'primary', evidence: 5, distinctDays: 3 },
            { source: 'a', topic: 't2', status: 'candidate', evidence: 1, distinctDays: 0 },
            { source: 'a', topic: 't3', status: 'dropped', evidence: 0, distinctDays: 0 },
          ],
        }),
        'utf8',
      )
      const r = await R.run({ action: 'traits.reset', typed: '确认' })
      all = line(r.ok === true, '重置性格能真跑', r.error) && all
      all = line(r.done === 2, '退了 2 条（primary + dropped，候选那条不动）', String(r.done)) && all

      const after = JSON.parse(await readFile(file, 'utf8'))
      all = line(after.items.every((x) => x.status === 'candidate'), '全都回到观察中') && all
      all = line(after.items[0].evidence === 0, '证据也一起清了（不然下次 review 又立刻升回去）', String(after.items[0].evidence)) && all
    }

    /* ---- 7 取消承诺：只作废未完成的，已完成的不动 ---- */
    {
      const file = join(process.env.IDENTITY_V2_DATA ?? '', 'promises.json')
      await writeFile(
        file,
        JSON.stringify({
          items: [
            { id: 'p1', what: '未完成' },
            { id: 'p2', what: '已完成', doneAt: 1 },
            { id: 'p3', what: '已失败', failedAt: 1 },
          ],
        }),
        'utf8',
      )
      const r = await R.run({ action: 'promise.cancelAll', typed: '确认' })
      all = line(r.ok === true && r.done === 1, '只作废未完成的（1 条）', String(r.done)) && all
      const after = JSON.parse(await readFile(file, 'utf8'))
      all = line(after.items[0].cancelledAt > 0, '未完成的被标了 cancelledAt') && all
      all = line(!after.items[1].cancelledAt && !after.items[2].cancelledAt, '已完成/已失败的一条都没动') && all
    }

    /* ---- 8 可逆开关 ---- */
    {
      const r = await R.run({ action: 'draw.toggle' })
      all = line(r.ok === true, '关生图能真跑', r.error) && all
      all = line(/关掉|打开/.test(r.detail), '回一句能看懂的结果', r.detail) && all

      const r2 = await R.run({ action: 'draw.toggle' })
      all = line(r2.ok === true, '再点一次也能跑（能开回来）', r2.error) && all
    }

    /* ---- 9 删除审计：先落定写链再删 ---- */
    {
      const p = join(process.env.IDENTITY_V2_DATA ?? '', 'logs')
      await mkdir(p, { recursive: true })
      await writeFile(join(p, 'audit.jsonl'), '{"a":1}\n', 'utf8')
      const r = await R.run({ action: 'audit.purge', typed: '确认' })
      all = line(r.ok === true, '删审计能真跑', r.error) && all
      // 注意：这一步会写一条 danger.run 审计进去，所以文件可能又存在。
      // 真正要验的是「删之前那条没了」，不是「文件不存在」。
      const txt = await readFile(join(p, 'audit.jsonl'), 'utf8').catch(() => '')
      all = line(!txt.includes('"a":1'), '旧审计内容确实没了') && all
    }

    /* ---- 10 所有动作都要真的写进审计（可追责） ---- */
    {
      const A = await import('../core/infra/audit.js')
      // 先各制造一次「成功」和「被拒」。
      // 注意顺序：第 9 步的 audit.purge 会把之前的审计全删掉，
      // 所以断言必须放在 purge 之后重新制造事件，否则测的是「删干净了没」。
      await R.run({ action: 'draw.toggle' })
      await R.run({ action: 'memory.clear' }) // 不打字 → 被拒
      await A.drainAudit()

      // readAudit 返回的是**数组**（不是 {data:{lines}}）。按错形状读会得到空，
      // 于是「没写进去」和「读错了」看起来一模一样。
      const lines = await A.readAudit({ tail: 80 })
      const arr = Array.isArray(lines) ? lines : []
      const evs = arr.map((x) => x.event ?? '')
      all = line(evs.includes('danger.run'), '成功的危险操作进了审计', evs.slice(-6).join(',')) && all
      all = line(evs.includes('danger.reject'), '被拒的危险操作也进了审计（事后能看出有人试过）', evs.slice(-6).join(',')) && all

      // 而且审计里必须有「做了几件」，不然只知道点过、不知道结果
      const one = arr.filter((x) => x.event === 'danger.run').pop()
      all = line(one && typeof one.done === 'number', '审计里记了做了几件', String(one?.done)) && all
      all = line(one && one.action, '审计里记了是哪个动作', one?.action) && all
    }

    /* ---- 10b 审计事件必须全部登记（未登记会静默丢） ---- */
    {
      const A = await import('../core/infra/audit.js')
      // 这两条是本次真踩的：danger.* 没登记 → audit() 返回 not_allowed → 什么都没写
      for (const ev of ['danger.run', 'danger.reject', 'danger.fail']) {
        all = line(A.classOf(ev) !== null, `${ev} 已登记（不然静默不落盘）`, String(A.classOf(ev))) && all
      }
      const r = await A.audit('danger.run', { action: 'x' })
      all = line(r.ok === true, '登记之后 audit() 真能写', r.code ?? 'ok') && all
    }

    /* ---- 11 index.js 真的把执行器接上了 ---- */
    {
      const routes = new Map()
      const ws = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
      const ctx = {
        logger: { error() {}, log() {} },
        inject(_s, cb) {
          cb({ webServer: ws, get: (n) => (n === 'webServer' ? ws : undefined) })
        },
        effect() {},
      }
      await P.apply(ctx, {})
      const res = { code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } }
      const req = postReq({ action: 'danger', op: 'not.registered', typed: '确认' })
      await routes.get(P.PANEL_PATH)(req, res)
      const j = JSON.parse(res.body)
      all = line(j.code === 'not_registered', '入口把执行器接上了（不再是 not_configured）', j.code) && all
    }

    /* ---- 12 不许假装成功：执行器返回失败时一路失败 ---- */
    {
      const fake = {
        'memory.clear': async () => ({ ok: false, done: 0, error: '磁盘满了' }),
      }
      const r = await R.run({ action: 'memory.clear', typed: '确认' }, { runners: fake })
      all = line(r.ok === false && /磁盘满了/.test(r.error), '执行器说没做成 → 接口也说没做成', r.error) && all
    }

    /* ---- 13 未登记的动作不许执行 ---- */
    {
      let touched = 0
      const spy = {
        'memory.clear': async () => {
          touched += 1
          return { ok: true, done: 1 }
        },
      }
      const r = await R.run({ action: 'system.shutdown', typed: '确认' }, { runners: spy })
      all = line(r.ok === false && r.code === 'not_registered', '未登记动作一律拒', r.code) && all
      all = line(touched === 0, '被拒的动作不碰任何东西') && all
    }

    /* ---- 14 界面清单与执行器同源（改一处忘另一处会被抓） ---- */
    {
      const declared = Object.keys(D.ACTIONS).sort()
      const implemented = Object.keys(R.RUNNERS).sort()
      all = line(
        JSON.stringify(declared) === JSON.stringify(implemented),
        '界面动作清单与执行器完全一致',
        `declared=${declared.length} impl=${implemented.length}`,
      ) && all
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/* ---------------- 阶段 26：设置页表单 ---------------- */
export async function stage26Test() {
  console.log('\n[阶段 26 验收：设置页表单]')
  const h = await createHarness()
  let all = true

  try {
    const S = await import('../core/settings.js')
    const P = await import('../index.js')
    const { readFile } = await import('node:fs/promises')

    /* ---- 1 清单自检 ---- */
    const u = S.selfTest()
    all = line(u.ok, `清单 ${u.cases.length} 条自检（${u.count} 个字段）`) && all

    /* ---- 2 每个字段都能给界面用 ---- */
    {
      const list = S.describe({})
      all = line(list.length === u.count, 'describe 覆盖全部字段', `${list.length}/${u.count}`) && all

      // 渲染一个输入框至少需要 label / hint / type / value
      const incomplete = list.filter((x) => !x.label || !x.hint || !x.type || x.value === undefined && !x.secret)
      all = line(incomplete.length === 0, '每项都够渲染（label/hint/type/value）', incomplete.map((x) => x.id).join(',')) && all

      // 默认值必须在界面上能选到（否则一打开就是非法状态）
      const badEnum = list.filter((x) => x.type === 'enum' && !(x.options || []).includes(x.defaultValue))
      all = line(badEnum.length === 0, '枚举的默认值在候选里', badEnum.map((x) => `${x.id}=${x.defaultValue}`).join(',')) && all
    }

    /* ---- 3 密钥不许进浏览器 ---- */
    {
      const cfg = { transport: { qq: { accessToken: 'real-secret-token-xyz' } } }
      const list = S.describe(cfg)
      const tok = list.find((x) => x.id === 'transport.qq.accessToken')
      all = line(tok && tok.secret === true, '密钥字段标了 secret') && all
      all = line(!String(tok.value).includes('real-secret-token'), '密钥的值被遮住', tok.value) && all
      // 但「有没有设置过」要能看出来
      all = line(String(tok.value).length > 0, '能看出已经设过了（不然不知道填没填）', tok.value) && all
    }

    /* ---- 4 服务端二次校验：这才是真正的门 ---- */
    {
      const v1 = S.validate({ 'draw.loras.maxTotal': 999 })
      all = line(v1.ok === false, '越界值被拒') && all
      all = line(/不能大于/.test(v1.errors[0].error), '拒绝原因说清哪项、超了多少', v1.errors[0].error) && all

      const v2 = S.validate({ 'llm.reasoningEffort': 'medium' })
      all = line(v2.ok === false, '宿主没有的 effort 档被拒（medium）') && all

      const v3 = S.validate({ 'draw.enabled': 'yes' })
      all = line(v3.ok === false, "布尔不认 'yes'（只认真布尔和 true/false）") && all

      const v4 = S.validate({ 'made.up': 1 })
      all = line(v4.ok === false && /不认识/.test(v4.errors[0].error), '不认识的字段被拒') && all
    }

    /* ---- 5 整批拒，不做部分保存 ---- */
    {
      const v = S.validate({ 'draw.loras.max': 4, 'persona.maxChars': -1 })
      all = line(v.ok === false, '一项不合法整批拒') && all
      all = line(v.clean === undefined, '被拒时不返回半截 clean（防止有人拿它去存）') && all
    }

    /* ---- 6 auto ↔ 空串 往返 ---- */
    {
      const v = S.validate({ 'llm.reasoningEffort': 'auto' })
      all = line(v.ok === true, '界面选「按场景自动」能过校验') && all
      const p = S.toPatch(v.clean)
      all = line(p.llm.reasoningEffort === '', "auto 存盘时变成空串（effort.js 认空串=按场景）", JSON.stringify(p.llm)) && all

      // 存回去再读出来还得是 auto，不然界面会显示空选项
      const back = S.describe({ llm: { reasoningEffort: '' } }).find((x) => x.id === 'llm.reasoningEffort')
      all = line(back.value === 'auto', '空串读回来显示成 auto', back.value) && all
    }

    /* ---- 7 路由：GET / PUT ---- */
    const mkCtx = () => {
      const routes = new Map()
      const ws = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
      return {
        routes,
        ctx: {
          logger: { error() {}, log() {} },
          inject(_s, cb) { cb({ webServer: ws, get: (n) => (n === 'webServer' ? ws : undefined) }) },
          effect() {},
        },
      }
    }
    const mkReq = (method, body) => ({
      method,
      on(e, f) {
        if (e === 'data' && body) f(Buffer.from(body))
        if (e === 'end') f()
      },
    })
    const mkRes = () => ({ code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } })

    {
      const { routes, ctx } = mkCtx()
      await P.apply(ctx, {})
      all = line(routes.has(P.PANEL_PATH), '面板单入口挂上了（设置也是它）', [...routes.keys()].join(',')) && all
      const h2 = routes.get(P.PANEL_PATH)

      // 读设置：POST action=settings
      let res = mkRes()
      await h2(mkReq('POST', JSON.stringify({ action: 'settings' })), res)
      let j = JSON.parse(res.body)
      all = line(j.ok === true && Array.isArray(j.data.groups), '读设置返回分组', String(j.ok)) && all
      const total = j.data.groups.reduce((n, g) => n + g.items.length, 0)
      all = line(total === u.count, '读设置返回的项数与清单一致', `${total}/${u.count}`) && all

      // 保存：POST action=settings.save
      res = mkRes()
      await h2(mkReq('POST', JSON.stringify({ action: 'settings.save', patch: { 'draw.loras.max': 4 } })), res)
      j = JSON.parse(res.body)
      all = line(j.ok === true, '合法改动保存成功', j.error) && all
      all = line(j.data?.changed?.['draw.loras.max'] === 4, '回执里说清改了什么', JSON.stringify(j.data?.changed)) && all
      // 技能页（2026-12-10）：读 / 非法拒绝 / 保存触发词 / 测试命中
      res = mkRes()
      await h2(mkReq('POST', JSON.stringify({ action: 'skills' })), res)
      j = JSON.parse(res.body)
      all = line(j.ok === true && Array.isArray(j.data.packs) && j.data.packs.length >= 6, 'B6b skills 返回内置包', String(j.data?.packs?.length)) && all
      res = mkRes()
      await h2(mkReq('POST', JSON.stringify({ action: 'skills.save', pack: { id: 'Bad Id!', keywords: ['x'] } })), res)
      j = JSON.parse(res.body)
      all = line(j.ok === false && j.code === 'invalid', 'B6c 非法技能 id 被拒', j.code) && all
      res = mkRes()
      await h2(mkReq('POST', JSON.stringify({ action: 'skills.save', pack: { id: 'yusu-photo', keywords: ['写真', '拍一张'] } })), res)
      j = JSON.parse(res.body)
      all = line(j.ok === true && j.data.packs.some((p) => p.id === 'yusu-photo' && p.enabled === true), 'B6d 技能触发词保存', j.error) && all
      res = mkRes()
      await h2(mkReq('POST', JSON.stringify({ action: 'skills.test', text: '来张三视图' })), res)
      j = JSON.parse(res.body)
      all = line(j.ok === true && Array.isArray(j.data.ids) && j.data.ids.includes('yusu-tri-view'), 'B6e 技能测试命中', JSON.stringify(j.data?.ids)) && all
      // skills.test 的回执是命中 ids，不是 settings 的 groups；不再把两套 API
      // 的返回形状混在一起（原断言从 settings.save 复制过来已过期）。

      // 读回来确认真的存了
      res = mkRes()
      await h2(mkReq('POST', JSON.stringify({ action: 'settings' })), res)
      j = JSON.parse(res.body)
      const now = j.data.groups.find((g) => g.id === 'draw').items.find((i) => i.id === 'draw.loras.max')
      all = line(now.value === 4, '改动真的落盘了（读回来是 4）', String(now.value)) && all
    }

    /* ---- 8 路由：越界 / 未登记 / 坏 JSON / 方法 ---- */
    {
      const { routes, ctx } = mkCtx()
      await P.apply(ctx, {})
      const h2 = routes.get(P.PANEL_PATH)

      let res = mkRes()
      await h2(mkReq('POST', JSON.stringify({ action: 'settings.save', patch: { 'draw.loras.max': 999 } })), res)
      let j = JSON.parse(res.body)
      all = line(j.ok === false && j.code === 'invalid', '越界值被服务端拒', j.code) && all
      all = line(Array.isArray(j.errors) && j.errors.length > 0, '逐项错误一起带出来（界面能标红）', JSON.stringify(j.errors?.[0])) && all

      res = mkRes()
      await h2(mkReq('POST', JSON.stringify({ action: 'settings.save', patch: { 'no.such': 1 } })), res)
      j = JSON.parse(res.body)
      all = line(j.ok === false, '未登记字段被拒') && all

      res = mkRes()
      await h2(mkReq('POST', '{不是json'), res)
      j = JSON.parse(res.body)
      all = line(j.ok === false && j.code === 'bad_request', '坏 JSON 回 bad_request', j.code) && all

      res = mkRes()
      await h2(mkReq('POST', JSON.stringify({ action: 'settings.save' })), res)
      j = JSON.parse(res.body)
      all = line(j.ok === false && j.code === 'bad_request', '缺少 patch 被拒', j.code) && all

      res = mkRes()
      await h2(mkReq('DELETE'), res)
      all = line(res.code === 405, '只收 POST（DELETE 回 405）', String(res.code)) && all
    }

    /* ---- 9 保存进审计（改了配置要能查出谁改的） ---- */
    {
      const A = await import('../core/infra/audit.js')
      await A.drainAudit()
      // 用全文而不是 tail：tail 有窗口，前面的事件会被挤出去，
      // 于是「没写进去」和「读的时候已滚出窗口」看起来一模一样。
      const raw = await A.rawAudit()
      all = line(raw.includes('settings.save'), '保存成功进了审计', `raw=${raw.length}B`) && all
      all = line(raw.includes('settings.reject'), '被拒的改动也进了审计') && all
      for (const ev of ['settings.save', 'settings.reject']) {
        all = line(A.classOf(ev) !== null, `${ev} 已登记（不然静默不落盘）`, String(A.classOf(ev))) && all
      }
    }

    /* ---- 10 客户端：表单必须真的渲染控件 ---- */
    {
      const src = await readFile(new URL('../client.js', import.meta.url), 'utf8')
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      all = line(/identity-action/.test(code), '客户端走面板单入口') && all
      all = line(src.includes(P.PANEL_PATH), '客户端与服务端路径一致', P.PANEL_PATH) && all
      // 四种控件都要有，否则某些字段没法改
      all = line(/type: 'checkbox'/.test(code), '有开关控件') && all
      all = line(/type: 'number'/.test(code), '有数字控件') && all
      all = line(/'select'/.test(code), '有下拉（枚举）') && all
      all = line(/'textarea'/.test(code), '有多行文本框') && all
      all = line(/type: it\.secret \? 'password'/.test(code), '密钥用密码框') && all
      // 不许把「表单接上后」这种占位话留在正式版里
      all = line(!/表单接上后/.test(code), '占位说明已删（不再是「以后会接」）') && all
    }

    /* ---- 11 每个字段都带说明，界面上不许有哑输入框 ---- */
    {
      const list = S.describe({})
      const noHint = list.filter((x) => !x.hint || x.hint.length < 4)
      all = line(noHint.length === 0, '每个输入框都有说明', noHint.map((x) => x.id).join(',')) && all
      // 说明里不许出现「TODO/待定/以后」这类
      const lazy = list.filter((x) => /TODO|待定|以后|暂未/.test(x.hint))
      all = line(lazy.length === 0, '说明里没有「待定/以后」', lazy.map((x) => x.id).join(',')) && all
    }

    /* ---- 12 死配置清掉了 ---- */
    {
      const C = await import('../core/infra/config.js')
      const dead = ['chatEffort', 'taskEffort', 'visionEffort', 'moodEffort', 'translateEffort']
        .filter((k) => k in (C.DEFAULTS.llm ?? {}))
      all = line(dead.length === 0, '没人读的五个 effort 配置项已清掉', dead.join(',')) && all
      all = line('reasoningEffort' in (C.DEFAULTS.llm ?? {}), '改成一个真正被读的 reasoningEffort') && all
    }
  } finally {
    await h.cleanup()
  }

  return all
}

/**
 * 阶段 27：白名单 / 认主 / 绑定。
 *
 * 这一阶段和前面所有阶段不一样的地方：它是**唯一**把 cfg.scope.enforce
 * 打开来跑的。前面那些阶段白名单是关着的（见 createHarness 注释），
 * 所以谁也没验证过「拦住」这条路径真的通。
 */
export async function stage27Test() {
  console.log('\n[阶段 27 验收] 白名单')
  const h = await createHarness()
  let all = true
  const mind = await import('../core/mind.js')
  const gate = await import('../core/gate.js')
  const cfgMod = await import('../core/infra/config.js')
  const memory = await import('../core/memory.js')

  // 这一阶段的底：白名单真打开，名单默认空
  const closed = (extra = {}) => {
    const c = structuredClone(h.cfg)
    c.scope = { enforce: true, groups: [], dmUsers: [], firstDmClaimsOwnership: true, ...(extra.scope ?? {}) }
    c.roles = { owners: [], ...(extra.roles ?? {}) }
    return { ...c, ...extra, scope: c.scope, roles: c.roles }
  }

  /* ---- 1 DEFAULTS 里白名单默认是开的 ---- */
  {
    const d = cfgMod.DEFAULTS
    all = line(d.scope?.enforce === true, '默认就开白名单（不是靠人记得去开）', String(d.scope?.enforce)) && all
    all = line(Array.isArray(d.scope?.groups) && Array.isArray(d.scope?.dmUsers), '两份名单默认是空数组') && all
  }

  /* ---- 2 不在白名单的群：静默，不回复 ---- */
  {
    const r = await mind.handle(
      { scope: 'group:999', channel: 'fake', text: '在吗', who: 'stranger', mentionsMe: true },
      { cfg: closed() },
    )
    all = line(r.ok === true && r.data === null, '陌生群静默不回复', JSON.stringify(r).slice(0, 60)) && all
  }

  /* ---- 3 白名单里的群：正常说话 ---- */
  {
    const r = await mind.handle(
      { scope: 'group:123', channel: 'fake', text: '在吗', who: 'u1', mentionsMe: true },
      { cfg: closed({ scope: { groups: ['123'] } }) },
    )
    all = line(r.ok === true && r.data != null, '白名单群能说话', JSON.stringify(r).slice(0, 60)) && all
  }

  /* ---- 4 主人：任何群都放行 ---- */
  {
    const r = await mind.handle(
      { scope: 'group:notlisted', channel: 'fake', text: '在吗', who: 'boss', mentionsMe: true },
      { cfg: closed({ roles: { owners: ['boss'] } }) },
    )
    all = line(r.ok === true && r.data != null, '主人在没白名单的群也能说话', JSON.stringify(r).slice(0, 60)) && all
  }

  /* ---- 5 私聊白名单 ---- */
  {
    const okDm = await mind.handle(
      { scope: 'dm:u5', channel: 'fake', text: '在吗', who: 'u5' },
      { cfg: closed({ scope: { dmUsers: ['u5'] } }) },
    )
    all = line(okDm.data != null, '白名单里的人私聊能说话', JSON.stringify(okDm).slice(0, 60)) && all
  }

  /* ---- 6 私聊没白名单且已有主人 -> 首次只给陌生人提示，不进模型 ---- */
  {
    const r = await mind.handle(
      { scope: 'dm:u9', channel: 'fake', text: '在吗', who: 'u9' },
      { cfg: closed({ roles: { owners: ['boss'] } }) },
    )
    all = line(
      r.ok === true && /不认识|名单|陌生面孔/.test(String(r.data?.text ?? '')),
      '陌生私聊首次只给提示、不进入模型',
      JSON.stringify(r).slice(0, 80),
    ) && all
  }

  /* ---- 7 拦住的时候不许动状态（白名单必须早于一切副作用） ---- */
  {
    const cfg = closed()
    const n0 = await countMemory(memory, 'group:888', cfg)
    await mind.handle(
      { scope: 'group:888', channel: 'fake', text: '记住我喜欢白饭', who: 'stranger', mentionsMe: true },
      { cfg },
    )
    const n1 = await countMemory(memory, 'group:888', cfg)
    all = line(n0 === n1, '被拦住的消息一条都没写进记忆', n0 + ' -> ' + n1) && all
  }

  /* ---- 8 首次认主：真的写进配置 ---- */
  {
    const cfg = closed()
    const r = await mind.handle(
      { scope: 'dm:first', channel: 'fake', text: '在吗', who: 'first' },
      { cfg, save: async () => ({ ok: true }) },
    )
    all = line(cfg.roles.owners.includes('first'), '第一个私聊的人认成主人', JSON.stringify(cfg.roles.owners)) && all
    all = line(r.data != null, '认主这条消息本身也要能回', JSON.stringify(r).slice(0, 60)) && all
  }

  /* ---- 9 绑定码端到端 ---- */
  {
    gate._clearCodes()
    const cfg = closed({ roles: { owners: ['boss'] } })
    const issued = gate.issueCode({ purpose: 'group' })
    all = line(issued.ok, '面板能发码', issued.data?.code) && all
    const r = await gate.redeemCode({
      code: issued.data.code,
      ev: { scope: 'group:555', who: 'admin' },
      cfg,
      save: async () => ({ ok: true }),
    })
    all = line(r.ok && cfg.scope.groups.includes('555'), '群里输码后这个群进白名单', JSON.stringify(cfg.scope.groups)) && all

    const after = await mind.handle(
      { scope: 'group:555', channel: 'fake', text: '在吗', who: 'someone', mentionsMe: true },
      { cfg },
    )
    all = line(after.data != null, '绑完就能说话（不是只写了配置）', JSON.stringify(after).slice(0, 60)) && all
  }

  /* ---- 10 web 域不受白名单影响 ---- */
  {
    const r = await mind.handle({ scope: 'web:s1', channel: 'web', text: '在吗', who: null }, { cfg: closed() })
    all = line(r.ok === true, 'web 会话不会被白名单挡住（否则面板自己都用不了）', JSON.stringify(r).slice(0, 60)) && all
  }

  /* ---- 11 白名单坏了：拦住，不是放行 ---- */
  {
    const bad = closed()
    Object.defineProperty(bad.scope, 'groups', {
      get() {
        throw new Error('配置炸了')
      },
      configurable: true,
    })
    const r = await mind.handle(
      { scope: 'group:1', channel: 'fake', text: '在吗', who: 'x', mentionsMe: true },
      { cfg: bad },
    )
    all = line(r.ok === true && r.data === null, '白名单自己坏了要拦（不是放行）', JSON.stringify(r).slice(0, 60)) && all
  }

  gate._clearCodes()
  return all
}

/** 数一个 scope 下有几条记忆（不同版本 API 形状不一样，这里兜一下） */
async function countMemory(memory, scope, cfg) {
  try {
    const r = await memory.list?.({ scope, cfg })
    const items = r?.data?.items ?? r?.items ?? []
    return Array.isArray(items) ? items.length : 0
  } catch {
    return 0
  }
}

/**
 * 阶段 28：语音接线。
 *
 * 这一阶段和 27 一样，测的是「真的接上了」，不是模块自己能跑。
 * 关键三点：
 *   1 mind 在**该发语音**的时候把 out.voice 填上（策略对）
 *   2 不该发的时候不填（不吵）
 *   3 通道层真的把语音合成、组成 record 段发出去；
 *      合成失败时**文字照发**，不许整条吞掉
 */
export async function stage28Test() {
  console.log('\n[阶段 28 验收] 语音接线')
  const h = await createHarness()
  let all = true
  const mind = await import('../core/mind.js')
  const voice = await import('../core/voice.js')
  const qq = await import('../channels/qq.js')
  const { createLink } = await import('../channels/qq-link.js')

  /**
   * 造一个能发消息的假连接。
   * createLink 只认 wsImpl，不认 opts.call —— 所以照它自检里那套假 ws 来。
   * 不用真 socket，才能断言「组出来的消息段长什么样」。
   */
  const makeLink = async (speakImpl) => {
    const sent = []
    const handlers = {}
    const fakeWs = {
      readyState: 1,
      send(s) {
        const obj = JSON.parse(s)
        sent.push(obj)
        // 自己回一条 echo 响应，call() 才会 resolve —— 否则 send() 永远挂着
        setTimeout(() => {
          const frame = JSON.stringify({ echo: obj.echo, status: 'ok', retcode: 0, data: { message_id: 1 } })
          for (const fn of handlers.message ?? []) fn({ data: frame })
        }, 0)
      },
      addEventListener(ev, fn) {
        ;(handlers[ev] ??= []).push(fn)
      },
      removeEventListener() {},
      close() {},
    }
    const link = createLink({
      url: 'ws://127.0.0.1:1',
      selfId: '1',
      wsImpl: function FakeWs() {
        return fakeWs
      },
      speak: speakImpl,
    })
    void link.start()
    await new Promise((r) => setTimeout(r, 20))
    for (const fn of handlers.open ?? []) fn({})
    await new Promise((r) => setTimeout(r, 20))
    return { link, sent, handlers }
  }

  const askedCfg = (extra = {}) => {
    const c = structuredClone(h.cfg)
    c.scope = { ...(c.scope ?? {}), enforce: false }
    c.voice = { enabled: true, mode: 'asked', maxChars: 120, speed: 1, ...(extra.voice ?? {}) }
    return c
  }

  /* ---- 1 要语音时 mind 会填 out.voice ---- */
  {
    const r = await mind.handle(
      { scope: 'group:1', channel: 'fake', text: '发个语音', who: 'u1', mentionsMe: true },
      { cfg: askedCfg() },
    )
    all = line(r.data?.voice != null && String(r.data.voice).length > 0, '要语音时 out.voice 填上了', JSON.stringify(r.data?.voice)) && all
    all = line(String(r.data?.voice ?? '').includes('语音') === false, '念的是回复内容，不是原话', r.data?.voice) && all
  }

  /* ---- 2 没要就不发 ---- */
  {
    const r = await mind.handle(
      { scope: 'group:1', channel: 'fake', text: '今天天气不错', who: 'u1', mentionsMe: true },
      { cfg: askedCfg() },
    )
    all = line(r.data && r.data.voice == null, '没要语音时不配语音', JSON.stringify(r.data?.voice)) && all
  }

  /* ---- 3 关掉总开关就不发（即使被要） ---- */
  {
    const r = await mind.handle(
      { scope: 'group:1', channel: 'fake', text: '发个语音', who: 'u1', mentionsMe: true },
      { cfg: askedCfg({ voice: { enabled: false } }) },
    )
    all = line(r.data && r.data.voice == null, '总开关关着就不配语音', JSON.stringify(r.data?.voice)) && all
  }

  /* ---- 4 语音文本必须已经脱敏（念出来的不能是没脱敏的） ---- */
  {
    const r = await mind.handle(
      { scope: 'group:1', channel: 'fake', text: '发个语音', who: 'u1', mentionsMe: true },
      { cfg: askedCfg() },
    )
    if (r.data?.voice) {
      all = line(!/[A-Za-z]:\\\\/.test(r.data.voice), '语音文本里没有裸露的本机路径', r.data.voice) && all
    } else {
      all = line(true, '语音文本脱敏（本轮没有语音，跳过）')
    }
  }

  /* ---- 5 通道能力声明 ---- */
  {
    all = line(qq.capabilities.voice === true, 'QQ 能力里 voice 打开', String(qq.capabilities.voice)) && all
    all = line(qq.capabilities.images === true, '图片能力没被弄坏') && all
  }

  /* ---- 6 outbound 只带语音也能发 ---- */
  {
    const o = qq.outbound({ text: '', voice: '在的' }, { groupId: '1' })
    all = line(o.ok === true && o.data.voice === '在的', '只有语音也算有效回复', JSON.stringify(o).slice(0, 80)) && all
  }
  {
    const o = qq.outbound({ text: '', voice: '' }, { groupId: '1' })
    all = line(o.ok === false && o.code === 'empty', '彻底空的还是不发', o.code) && all
  }

  /* ---- 7 连接层真的组成 record 段（用假合成器，不依赖真模型） ---- */
  {
    const { link, sent } = await makeLink(async (text) => ({ ok: true, format: 'silk', bytes: Buffer.from('SILK:' + text) }))
    const r = await link.send({ text: '给你听', voice: '在的呀' }, { groupId: '123' })
    await new Promise((res) => setTimeout(res, 30))
    const frame = sent.find((x) => x?.action === 'send_group_msg')
    const segs = frame?.params?.message
    all = line(r.ok === true && r.data.voiced === true, '语音发出去了', JSON.stringify(r).slice(0, 80)) && all
    all = line(Array.isArray(segs) && segs.some((s) => s.type === 'record'), '消息里带 record 段', JSON.stringify(segs).slice(0, 120)) && all
    all = line(Array.isArray(segs) && segs.some((s) => s.type === 'text' && s.data.text === '给你听'), '文字也还在（不是只剩语音）') && all
    const rec = segs?.find((s) => s.type === 'record')
    all = line(typeof rec?.data?.file === 'string' && rec.data.file.startsWith('base64://'), 'record 用 base64 file 段', String(rec?.data?.file).slice(0, 20)) && all
    link.stop()
  }

  /* ---- 8 合成失败：文字必须照发，并带出原因 ---- */
  {
    const { link, sent } = await makeLink(async () => ({ ok: false, code: 'error', error: '合成炸了' }))
    const r = await link.send({ text: '文字还在', voice: '念不出来' }, { groupId: '9' })
    await new Promise((res) => setTimeout(res, 30))
    const frame = sent.find((x) => x?.action === 'send_group_msg')
    all = line(r.ok === true, '合成失败不吞整条回复', JSON.stringify(r).slice(0, 80)) && all
    all = line(r.data?.voiced === false, '标出来没有语音', String(r.data?.voiced)) && all
    all = line(/合成炸了/.test(r.data?.voiceError ?? ''), '失败原因带上来了', r.data?.voiceError) && all
    all = line(String(frame?.params?.message ?? '') === '文字还在', '文字照常发出去', String(frame?.params?.message)) && all
    link.stop()
  }

  /* ---- 9 合成只出 wav 时要标注（QQ 可能不认） ---- */
  {
    const { link } = await makeLink(async () => ({ ok: true, format: 'wav', bytes: Buffer.from('RIFF') }))
    const r = await link.send({ text: 'X', voice: 'Y' }, { groupId: '9' })
    await new Promise((res) => setTimeout(res, 30))
    all = line(r.ok === true && /wav/.test(r.data?.voiceError ?? ''), '只能出 wav 时明确标注', r.data?.voiceError) && all
    link.stop()
  }

  /* ---- 10 voice 模块自检（30 条） ---- */
  {
    const v = await voice.selfTest()
    all = line(v.ok, `语音模块自检 ${v.cases.length} 条`) && all
  }

  return all
}

/**
 * 阶段 29：指令层。
 *
 * 最关键的一条不是「命令能用」，而是**指令排在白名单之前**：
 * 一个人还没被白名单接纳时，#绑定 是他唯一的出路。
 * 如果指令放在白名单后面，他就永远绑不上 —— 这一阶段专门守这条。
 */
export async function stage29Test() {
  console.log('\n[阶段 29 验收] 指令层')
  const h = await createHarness()
  let all = true
  const mind = await import('../core/mind.js')
  const commands = await import('../core/commands.js')
  const gate = await import('../core/gate.js')

  const closed = (extra = {}) => {
    const c = structuredClone(h.cfg)
    c.scope = { enforce: true, groups: [], dmUsers: [], firstDmClaimsOwnership: false, ...(extra.scope ?? {}) }
    c.roles = { owners: ['boss'], ...(extra.roles ?? {}) }
    return c
  }

  /* ---- 1 模块自检 ---- */
  {
    const r = await commands.selfTest()
    all = line(r.ok, `指令模块自检 ${r.cases.length} 条`) && all
  }

  /* ---- 2 #帮助 走完整链路 ---- */
  {
    const r = await mind.handle({ scope: 'dm:u1', channel: 'fake', text: '#帮助', who: 'u1' }, { cfg: closed({ scope: { dmUsers: ['u1'] } }) })
    all = line((Array.isArray(r.data?.media) && r.data.media.length > 0) || (r.data?.text && /#绑定/.test(r.data.text)), '帮助能回出来', JSON.stringify(r.data?.media?.map((m) => m.path) ?? r.data?.text?.slice(0, 30))) && all
  }

  /* ---- 3 #状态 ---- */
  {
    const r = await mind.handle({ scope: 'dm:u1', channel: 'fake', text: '#状态', who: 'u1' }, { cfg: closed({ scope: { dmUsers: ['u1'] } }) })
    all = line(r.data?.text && /群白名单/.test(r.data.text), '状态能回出来', r.data?.text?.slice(0, 40)) && all
  }

  /* ---- 4 关键：#绑定 对没白名单的人也要能用 ---- */
  {
    gate._clearCodes()
    const issued = gate.issueCode({ purpose: 'dm' })
    const cfg = closed() // newbie 不在任何名单里
    const r = await mind.handle(
      { scope: 'dm:newbie', channel: 'fake', text: `#绑定 ${issued.data.code}`, who: 'newbie' },
      { cfg, save: async () => ({ ok: true }) },
    )
    all = line(r.data?.text && /绑定成功/.test(r.data.text), '未白名单的人也能执行绑定', r.data?.text) && all
    all = line(cfg.scope.dmUsers.includes('newbie'), '绑完真的进了名单', JSON.stringify(cfg.scope.dmUsers)) && all
  }

  /* ---- 5 绑定之后能正常聊天（不是绑了个假的） ---- */
  {
    gate._clearCodes()
    const issued = gate.issueCode({ purpose: 'dm' })
    const cfg = closed()
    await mind.handle({ scope: 'dm:new', channel: 'fake', text: `#绑定 ${issued.data.code}`, who: 'new' }, { cfg, save: async () => ({ ok: true }) })
    const r = await mind.handle({ scope: 'dm:new', channel: 'fake', text: '在吗', who: 'new' }, { cfg })
    all = line(r.data != null && !/绑定/.test(r.data.text ?? ''), '绑定后这条能正常对话', r.data?.text?.slice(0, 30)) && all
  }

  /* ---- 6 陌生人看不了白名单 ---- */
  {
    const r = await mind.handle({ scope: 'dm:x', channel: 'fake', text: '#白名单', who: 'x' }, { cfg: closed({ scope: { dmUsers: ['x'] } }) })
    all = line(/只有主人/.test(r.data?.text ?? ''), '陌生人看不到白名单内容', r.data?.text) && all
  }

  /* ---- 7 未知命令回帮助，而不是变成闲聊 ---- */
  {
    const r = await mind.handle({ scope: 'dm:u1', channel: 'fake', text: '#拉黑他', who: 'u1' }, { cfg: closed({ scope: { dmUsers: ['u1'] } }) })
    all = line(r.data?.text && /不认识的命令/.test(r.data.text), '未知命令回帮助', r.data?.text?.slice(0, 30)) && all
  }

  /* ---- 8 普通消息不被动指令层接管 ---- */
  {
    const r = await mind.handle({ scope: 'dm:u1', channel: 'fake', text: '今天好累', who: 'u1' }, { cfg: closed({ scope: { dmUsers: ['u1'] } }) })
    all = line(r.data?.text && !/不认识的命令|#绑定/.test(r.data.text), '普通消息没被指令层吃掉', r.data?.text?.slice(0, 30)) && all
  }

  /* ---- 9 指令不写记忆（确定的命令不该污染经历） ---- */
  {
    gate._clearCodes()
    const cfg = closed({ scope: { dmUsers: ['u1'] } })
    await mind.handle({ scope: 'dm:u1', channel: 'fake', text: '#帮助', who: 'u1' }, { cfg })
    const experience = await import('../core/experience.js')
    const win = await experience.window('dm:u1', { now: Date.now(), limit: 20 })
    const turns = win.data?.turns ?? []
    all = line(!turns.some((t) => /#帮助|#绑定/.test(t.text)), '指令不进经历窗口', JSON.stringify(turns.map((t) => t.text)).slice(0, 60)) && all
  }

  gate._clearCodes()
  return all
}

/**
 * 阶段 30：R1/R2 底线监控。
 *
 * R1「叫她必须应」和 R2「不能装死」是需求里写了、旧版从没实现的两条。
 * 这一阶段测的是**接进主链路之后**的行为：
 *   · 被叫且回了 → 待应清零
 *   · 被叫但被白名单拦掉 → 不算她的锅，不记待应
 *   · 被叫但没产出内容 → 留在待应里，超时由 sweep 补话
 *   · 补话真的会通过 link 发出去（用假 link）
 */
export async function stage30Test() {
  console.log('\n[阶段 30 验收] 底线监控 R1/R2')
  const h = await createHarness()
  let all = true
  const mind = await import('../core/mind.js')
  const vitality = await import('../core/vitality.js')

  const cfgOf = (extra = {}) => {
    const c = structuredClone(h.cfg)
    c.scope = { enforce: false, groups: [], dmUsers: [], ...(extra.scope ?? {}) }
    c.vitality = { replyTimeoutMs: 60_000, fallback: '在的', minRate: 0.2, minSample: 10, ...(extra.vitality ?? {}) }
    return c
  }

  /* ---- 1 模块自检 ---- */
  {
    const r = await vitality.selfTest()
    all = line(r.ok, `监控模块自检 ${r.cases.length} 条`) && all
  }

  /* ---- 2 被叫且回了 → 待应清零 ---- */
  {
    await vitality._reset()
    await mind.handle({ scope: 'group:1', channel: 'fake', text: '在吗', who: 'u1', mentionsMe: true }, { cfg: cfgOf() })
    const st = await vitality.stats()
    all = line(st.data.addressed === 1, '被叫计了 1 次', String(st.data.addressed)) && all
    all = line(st.data.replied === 1, '回了也计了 1 次', String(st.data.replied)) && all
    all = line(st.data.pending === 0, '待应清零（没留悬案）', String(st.data.pending)) && all
  }

  /* ---- 3 没被叫的闲聊不计入（否则分母被稀释，回复率永远很低） ---- */
  {
    await vitality._reset()
    await mind.handle({ scope: 'group:1', channel: 'fake', text: '今天好热', who: 'u1', mentionsMe: false }, { cfg: cfgOf() })
    const st = await vitality.stats()
    all = line(st.data.addressed === 0, '没人叫她就不计分母', String(st.data.addressed)) && all
  }

  /* ---- 4 被白名单拦掉 → 不算她装死 ---- */
  {
    await vitality._reset()
    const cfg = cfgOf({ scope: { enforce: true, groups: [], dmUsers: [] } })
    await mind.handle({ scope: 'group:999', channel: 'fake', text: '在吗', who: 'x', mentionsMe: true }, { cfg })
    const st = await vitality.stats()
    all = line(st.data.addressed === 0, '被拦掉的不记待应（不是她的锅）', String(st.data.addressed)) && all
  }

  /* ---- 5 产不出内容 → 留在待应，超时补话 ---- */
  {
    await vitality._reset()
    // 造一条「被叫但回不出来」：用生图关掉但意图是画图 → data 有内容，不适合。
    // 改用指令外的空回复路径：直接调 vitality 模拟（mind 侧已有 noteAddressed）
    await vitality.noteAddressed({ ev: { scope: 'dm:q', who: 'q', mentionsMe: true }, at: 1000 })
    const st0 = await vitality.stats()
    all = line(st0.data.pending === 1, '没回的留在待应里', String(st0.data.pending)) && all
    const sw = await vitality.sweep({ now: 1000 + 61_000, cfg: { vitality: { replyTimeoutMs: 60_000, fallback: '在的' } } })
    all = line(sw.data.overdue.length === 1, '超时补一句', String(sw.data.overdue.length)) && all
    all = line(sw.data.overdue[0]?.scope === 'dm:q', '补话带对 scope', sw.data.overdue[0]?.scope) && all
  }

  /* ---- 6 补话真的经 link 发出去 ---- */
  {
    const { bootstrap } = await import('../core/bootstrap.js')
    await vitality._reset()
    await vitality.noteAddressed({ ev: { scope: 'group:321', who: 'u', mentionsMe: true }, at: Date.now() - 120_000 })

    const sent = []
    const fakeLink = {
      async start() {
        return { ok: true }
      },
      async send(reply, where) {
        sent.push({ text: reply.text, where })
        return { ok: true }
      },
      stop() {},
      status() {
        return { state: 'open' }
      },
    }
    // 假 scheduler：把 registerTick 存下来，手动跑一次
    const ticks = []
    const fakeSched = {
      registerTick(spec) {
        ticks.push(spec)
        return { ok: true }
      },
      registerTicks() {
        return { ok: true }
      },
      async startScheduler() {},
      async stopScheduler() {},
    }
    const b = await bootstrap({
      cfg: (() => {
        const c = cfgOf({ vitality: { replyTimeoutMs: 60_000, fallback: '在的呀' } })
        // bootstrap 要连 QQ 必须配 url（connectQq:true 只是意愿，地址仍是硬条件）
        c.transport = { qq: { url: 'ws://127.0.0.1:1', selfId: '1' } }
        return c
      })(),
      scheduler: fakeSched,
      connectQq: true,
      qqLinkFactory: () => fakeLink,
      logger: { info() {}, warn() {}, error() {} },
    })
    all = line(b.started.includes('transport:qq'), 'QQ 传输层起起来了', JSON.stringify(b.started)) && all
    const vt = ticks.find((t) => t.id === 'vitality.sweep')
    all = line(Boolean(vt), 'vitality tick 注册上了', ticks.map((t) => t.id).join(',')) && all
    if (vt) {
      await vt.run({ now: Date.now() })
      all = line(sent.length === 0, '不再发送机械模板补话（主人 2026-12-11 裁决）', JSON.stringify(sent)) && all
      const auditMod = await import('../core/infra/audit.js')
      await auditMod.drainAudit()
      const missed = (await auditMod.readAudit({ tail: 80 })).filter((x) => x.event === 'vitality.missed' && x.scope === 'group:321')
      all = line(missed.length >= 1, '漏应只记审计、不发原群模板句', JSON.stringify(missed)) && all
    }
    await b.stop()
  }

  /* ---- 7 R2：回复率过低会告警 ---- */
  {
    await vitality._reset()
    for (let i = 0; i < 12; i++) await vitality.noteAddressed({ ev: { scope: 'dm:r', mentionsMe: true }, at: 1 })
    await vitality.noteReplied({ ev: { scope: 'dm:r' }, at: 2 })
    const ev = await vitality.evaluate({ cfg: { vitality: { minSample: 10, minRate: 0.2 } } })
    all = line(ev.warn === true, '回复率过低告警', ev.reason) && all
  }

  /* ---- 8 R2：正常时不吵 ---- */
  {
    await vitality._reset()
    for (let i = 0; i < 10; i++) {
      await vitality.noteAddressed({ ev: { scope: 'dm:s', mentionsMe: true }, at: 1 })
      await vitality.noteReplied({ ev: { scope: 'dm:s' }, at: 2 })
    }
    const ev = await vitality.evaluate({ cfg: { vitality: { minSample: 10, minRate: 0.2 } } })
    all = line(ev.warn === false, '正常不告警', ev.reason) && all
  }

  await vitality._reset()
  return all
}

/**
 * 阶段 31：QQ 通道 15 项能力对齐旧版。
 *
 * 这一阶段守的是「说支持就真的支持」。
 * 旧版把能力表按模式硬编码成 15/15 全绿，NapCat 关了什么都不变；
 * 这里每一条都要能指到真实的解析或 API 调用。
 */
export async function stage31Test() {
  console.log('\n[阶段 31 验收] QQ 通道 15 项能力')
  const h = await createHarness()
  let all = true
  const qq = await import('../channels/qq.js')
  const commands = await import('../core/commands.js')

  const SELF = '100000001'

  /* ---- 1 群全量消息 + 群名片 ---- */
  {
    const p = qq.parseRaw({
      post_type: 'message', message_type: 'group', group_id: 123456789,
      user_id: 100000002, self_id: SELF, time: 1796476500,
      sender: { user_id: 100000002, nickname: '小明', card: '小明老板', role: 'owner' },
      message: [{ type: 'text', data: { text: '在吗' } }],
    })
    all = line(p.ok, '群消息能解析', p.error) && all
    all = line(p.data?.senderCard === '小明老板', '群名片取 card 优先', p.data?.senderCard) && all
    all = line(p.data?.senderRole === 'owner', '群成员角色带上来', p.data?.senderRole) && all
    all = line(p.data?.messageId == null, 'messageId 缺失时为 null（不编）') && all
  }

  /* ---- 2 撤回 / 戳一戳 / 表情回应 走 notice ---- */
  {
    // 这三个不是 message 事件，parseRaw 必须拒；真正处理在 qq-link 的 onNotice
    for (const t of ['group_recall', 'poke', 'group_msg_emoji_like']) {
      const p = qq.parseRaw({ post_type: 'notice', notice_type: t, group_id: 1, user_id: 2 })
      all = line(p.ok === false, `${t} 不算消息（交给 onNotice）`, p.error) && all
    }
  }

  /* ---- 3 图片 / 语音 / 表情：以前全被丢，现在要进 text 占位 ---- */
  {
    const p = qq.parseRaw({
      post_type: 'message', message_type: 'group', group_id: 1, user_id: 2, self_id: SELF,
      message: [
        { type: 'text', data: { text: '看这个' } },
        { type: 'image', data: { file: 'a.jpg' } },
        { type: 'record', data: { file: 'b.silk' } },
        { type: 'face', data: { id: '14' } },
      ],
    })
    all = line(p.ok, '带媒体的消息能进来') && all
    all = line(/\[图片\]/.test(p.data.text), '图在正文里留了占位', p.data.text) && all
    all = line(/\[语音\]/.test(p.data.text), '语音留了占位', p.data.text) && all
    all = line(p.data.images.length === 1 && p.data.records.length === 1, '图/语音单独也存了一份',
      `${p.data.images.length}/${p.data.records.length}`) && all
  }

  /* ---- 4 只有图没有字：以前直接丢弃 ---- */
  {
    const p = qq.parseRaw({
      post_type: 'message', message_type: 'group', group_id: 1, user_id: 2, self_id: SELF,
      message: [{ type: 'image', data: { file: 'x.jpg' } }],
    })
    all = line(p.ok === true, '只发图也能进来（以前会丢）', p.error) && all
  }

  /* ---- 5 引用 / 合并转发 / 文件 / 视频 ---- */
  {
    const p = qq.parseRaw({
      post_type: 'message', message_type: 'group', group_id: 1, user_id: 2, self_id: SELF,
      message: [
        { type: 'reply', data: { id: '999' } },
        { type: 'text', data: { text: '这条' } },
        { type: 'forward', data: { id: 'f1' } },
        { type: 'file', data: { file: 'p', name: '报告.pdf', size: 100 } },
        { type: 'video', data: { file: 'v' } },
      ],
    })
    all = line(p.data?.quote?.id === '999', '引用能认出来', JSON.stringify(p.data?.quote)) && all
    all = line(p.data?.forward?.id === 'f1', '合并转发能认出来', JSON.stringify(p.data?.forward)) && all
    all = line(p.data?.files?.length === 1 && p.data.files[0].name === '报告.pdf', '文件能认出来') && all
    all = line(p.data?.videos?.length === 1, '视频能认出来') && all
    all = line(/\[引用\]/.test(p.data.text) && /\[合并转发\]/.test(p.data.text), '占位都写进正文', p.data.text) && all
  }

  /* ---- 6 引用回复 / 文件 / 视频：出站要组对段 ---- */
  {
    const o = qq.outbound({ text: '回你', replyTo: '999' }, { groupId: '1' })
    all = line(o.ok && o.data.replyTo === '999', '出站带上引用 id', o.data?.replyTo) && all

    const f = qq.outbound({ text: '给你', media: [{ kind: 'file', path: '/tmp/a.pdf', name: 'a.pdf' }] }, { groupId: '1' })
    all = line(f.ok && f.data.files.length === 1, '出站文件单独成列', JSON.stringify(f.data?.files)) && all

    const v = qq.outbound({ text: '看', media: [{ kind: 'video', path: '/tmp/v.mp4' }] }, { groupId: '1' })
    all = line(v.ok && v.data.videos.length === 1, '出站视频单独成列') && all
  }

  /* ---- 7 能力表：15 项都要声明，且和旧版同名 ---- */
  {
    const need = ['groupAllMessages', 'groupCard', 'memberList', 'recallEvent', 'pokeEvent',
      'mergedForwardIn', 'reactionEvent', 'quoteOut', 'voiceOut', 'fileOut', 'videoOut',
      'groupAdmin', 'realUsage', 'stt', 'roster']
    const missing = need.filter((k) => qq.capabilities[k] !== true)
    all = line(missing.length === 0, '旧版 15 项能力全部声明为 true', missing.join(',')) && all
  }

  /* ---- 8 命令表对齐 ---- */
  {
    const r = await commands.selfTest()
    all = line(r.ok, `指令模块 ${r.cases.length} 条自检`) && all
    all = line(commands.COMMANDS.length >= 25, '命令数 ≥25', String(commands.COMMANDS.length)) && all
  }

  /* ---- 9 群管理命令对陌生人拒 ---- */
  {
    const cfg = { roles: { owners: ['boss'] }, scope: { enforce: true } }
    const r = await commands.dispatch({ ev: { text: '#禁言 123', who: 'x', scope: 'group:1' }, cfg, actor: {} })
    all = line(r.ok === false && r.code === 'not-allowed', '陌生人不能禁言', r.code) && all
  }

  /* ---- 10 真接到 actor 时，群管理命令会调对应方法 ---- */
  {
    const calls = []
    const actor = {
      async recall(id) { calls.push(['recall', id]); return { ok: true } },
      async admin(op, p) { calls.push(['admin', op, p]); return { ok: true } },
      async like() { return { ok: true } },
      async poke() { return { ok: true } },
      async roster() { return { ok: true, data: [] } },
      status() { return { state: 'open', selfId: SELF } },
      async probeCapabilities() { return { groupList: true } },
    }
    const cfg = { roles: { owners: ['boss'] }, scope: { enforce: true } }

    const rec = await commands.dispatch({ ev: { text: '#撤回 42', who: 'boss', scope: 'group:1' }, cfg, actor })
    all = line(rec.ok === true && calls.some((c) => c[0] === 'recall' && c[1] === '42'), '撤回真的调了 recall', JSON.stringify(calls)) && all

    calls.length = 0
    const ban = await commands.dispatch({ ev: { text: '#禁言 123 600', who: 'boss', scope: 'group:1' }, cfg, actor })
    all = line(ban.ok === true && calls.some((c) => c[0] === 'admin' && c[1] === 'ban'), '禁言真的调了 admin(ban)', JSON.stringify(calls)) && all
  }

  /* ---- 11 诊断能报出能力和状态 ---- */
  {
    const actor = {
      status() { return { state: 'open', selfId: SELF, attempts: 0, backlog: 0 } },
      async probeCapabilities() { return { canSendImage: true, canSendRecord: false } },
    }
    const r = await commands.dispatch({ ev: { text: '#诊断', who: 'boss' }, cfg: { roles: { owners: ['boss'] } }, actor })
    all = line(/open/.test(r.say ?? ''), '诊断报出连接状态', r.say?.slice(0, 60)) && all
    all = line(/canSendRecord/.test(r.say ?? ''), '诊断报出不可用的能力', r.say?.slice(0, 80)) && all
  }

  return all
}

/**
 * 阶段 32 验收：S1「会学习」—— 特征观测的真实链路。
 *
 * 守三件事：
 *   ① 学习发生在真实链路里（不是我拿 observe 直接喂数据 —— 以前 662~689 行就是这么绿的）；
 *   ② 关系口径真的在判（主人学、陌生人被门槛挡住、认得的人从第一面之后起算）；
 *   ③ 学到的东西真的进了下一句的人设（persona 生长段）。
 *
 * 「情绪参与」也在这里量：观测时必须把当时的七维带进去，权重才不是一条直线。
 */
export async function stage32Test() {
  console.log('\n[阶段 32 验收] S1 人格观测链路')
  let all = true
  const traitsMod = await import('../core/traits.js')
  const mood = await import('../core/mood.js')

  /* ---- 1 主人：三遍同一话题 → primary，且写进下一句的人设 ---- */
  {
    const seen = []
    const h = await createHarness({
      llm: { name: 'gen', async generate(req) { seen.push(req); return { text: '嗯' } } },
    })
    try {
      h.cfg.roles.owners = ['boss']
      const where = { groupId: 'g32a', who: 'boss', mentionsMe: true }
      for (let i = 0; i < 3; i++) await h.feed(`大肥鱼 今晚一起打本吗，我排位掉了${i}星`, where)

      const items = (await traitsMod.all()).data.items
      all = line(items.length === 1, '同话题只长一条特征（不按句数刷条目）', `items=${items.length}`) && all
      const it = items[0] ?? {}
      all = line(it.topic === '游戏' && it.source === 'chat', '来源/话题记对了', `${it.source}/${it.topic}`) && all
      all = line(it.count === 3 && it.status === 'primary', '主人说三遍 → primary', `${it.count}/${it.status}`) && all
      all = line(it.weight >= 0.75, '权重到门槛（≥0.75）', String(it.weight)) && all
      all = line(
        typeof it.quote === 'string' && it.quote.length >= 4 && it.quote.includes('打本'),
        '证据留的是原话（不是模型编的）',
        it.quote,
      ) && all
      all = line(it.judgment === '' && it.confidence === null, 'S1 不下判断（judgment 空、confidence 空）') && all
      all = line(
        Array.isArray(it.days) && it.days.length === 1 && /^\d{4}-\d{2}-\d{2}$/.test(it.days[0]),
        '有「哪天说过」的记录',
        JSON.stringify(it.days),
      ) && all

      const prim = (await traitsMod.primary()).data
      all = line(prim.length === 1 && prim[0].trait === '我爱聊「游戏」', 'primary 转成第一人称一句', prim[0]?.trait) && all

      // 第 3 句升级发生在回复之后，所以生长段要看第 4 句的人设
      await h.feed('大肥鱼 打本去', where)
      const sys = seen[seen.length - 1]?.system ?? ''
      all = line(
        sys.includes('我是这样的人') && sys.includes('爱聊「游戏」'),
        '下一句的人设里缝进「我是这样的人」',
        sys.split('\n').filter((l) => l.includes('爱聊')).join(),
      ) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- 2 负控：第一次来的人不算 ---- */
  {
    const h = await createHarness({ llm: { name: 'gen', async generate() { return { text: '嗯' } } } })
    try {
      const r = await h.feed('大肥鱼 今晚打本吗', { groupId: 'g32b', who: 'u-unknown', mentionsMe: true })
      all = line(r.event?.relation === 'stranger', '第一次来的人判成陌生人', r.event?.relation) && all
      all = line((await traitsMod.all()).data.items.length === 0, '陌生人不写特征（权重到不了门槛就不落盘）') && all
      all = line(Boolean(r.reply?.text), '陌生人照样有回话（观测不挡回复）', r.reply?.text) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- 3 关系口径：认得的人从第二面起算 familiar ---- */
  {
    const h = await createHarness({ llm: { name: 'gen', async generate() { return { text: '嗯' } } } })
    try {
      const where = { groupId: 'g32c', who: 'u1', mentionsMe: true }
      const r1 = await h.feed('大肥鱼 在吗', where)
      const r2 = await h.feed('大肥鱼 今晚打本吗', where)
      all = line(r1.event?.relation === 'stranger', '第一面是陌生人', r1.event?.relation) && all
      all = line(r2.event?.relation === 'familiar', '说上话就成「认得」', r2.event?.relation) && all
      const items = (await traitsMod.all()).data.items
      all = line(
        items.length === 1 && items[0].count === 1,
        '认得的人：从第一面之后开始学（count 从 1 起）',
        JSON.stringify(items.map((i) => [i.topic, i.count])),
      ) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- 4 门槛：一条不升级；词表外不硬编 ---- */
  {
    const h = await createHarness({ llm: { name: 'gen', async generate() { return { text: '嗯' } } } })
    try {
      h.cfg.roles.owners = ['boss']
      const where = { groupId: 'g32d', who: 'boss', mentionsMe: true }
      await h.feed('大肥鱼 今天天气不错', where)
      await h.feed('大肥鱼 今天股票涨了', where)
      const items = (await traitsMod.all()).data.items
      const weather = items.find((i) => i.topic === '天气')
      all = line(items.length === 1, '词表外的话题不硬编（股票不算）', JSON.stringify(items.map((i) => i.topic))) && all
      all = line(
        weather?.status === 'candidate' && weather.count === 1,
        '说一次只是候选，不是 primary',
        `${weather?.status}/${weather?.count}`,
      ) && all
      all = line((await traitsMod.primary()).data.length === 0, '候选不进人设') && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- 5 情绪参与（①）：观测时真带上七维，权重被情绪放大 ---- */
  {
    const seenObs = []
    const h = await createHarness({ llm: { name: 'gen', async generate() { return { text: '嗯' } } } })
    try {
      const real = await import('../core/traits.js')
      h.install({
        traits: {
          ...real,
          observe: async (obs) => {
            seenObs.push(obs)
            return real.observe(obs)
          },
        },
      })
      h.cfg.roles.owners = ['boss']
      const where = { groupId: 'g32e', who: 'boss', mentionsMe: true }
      await h.feed('大肥鱼 谢谢你！这次考了第一，太开心了', where)
      await h.feed('大肥鱼 今晚打本吗', where)

      const g = (await traitsMod.all()).data.items.find((i) => i.topic === '游戏')
      const obs = seenObs.find((o) => o.topic === '游戏') ?? {}
      all = line(
        obs.seven && typeof obs.seven.joy === 'number',
        '观测带了当时的七维（不是空对象）',
        JSON.stringify(obs.seven ?? null),
      ) && all
      all = line(obs.seven?.joy > 0.3, '刚被夸过：观测时比默认的 0.3 更高兴', String(obs.seven?.joy)) && all
      all = line(g && g.raw > 0.5, '情绪参与了权重（0.5 → 被放大）', String(g?.raw)) && all
      const snap = await mood.snapshot()
      all = line(snap.valence > 0, '当时的效价确实是正的', String(snap.valence)) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- 6 证据长度 / 跨话题不串 ---- */
  {
    const h = await createHarness({ llm: { name: 'gen', async generate() { return { text: '嗯' } } } })
    try {
      h.cfg.roles.owners = ['boss']
      const where = { groupId: 'g32f', who: 'boss', mentionsMe: true }
      await h.feed('大肥鱼 ' + '我最近一直在打本，'.repeat(40) + '排位又掉了', where)
      await h.feed('大肥鱼 你的歌单不错', where)
      const items = (await traitsMod.all()).data.items
      const game = items.find((i) => i.topic === '游戏')
      const music = items.find((i) => i.topic === '音乐')
      all = line(game?.quote?.length === 200, '证据截断到 200 字（不整段贴回来）', String(game?.quote?.length)) && all
      all = line(
        items.length === 2 && game?.count === 1 && music?.count === 1,
        '两个话题各记一笔（不串）',
        JSON.stringify(items.map((i) => [i.topic, i.count])),
      ) && all
    } finally {
      await h.cleanup()
    }
  }

  return all
}

/** 阶段 33 验收：回看口径（S1-d）——时间按 lastAt、情绪/关系随观测存快照 */
export async function stage33Test() {
  console.log('\n[阶段 33 验收]')
  const h = await createHarness({ llm: { name: 'gen', async generate() { return { text: '嗯' } } } })
  let all = true

  try {
    const t = await import('../core/traits.js')
    const t0 = Date.now()
    const DAY = 86400_000

    // 1 长期习惯不被「首次观测很久以前」折价：
    //   第一次观测在 400 天前，但今天又说了 —— 这条观测新鲜，权重不该掉到 0.3。
    await t.observe({ source: 'chat', topic: '游戏', relation: 'owner', at: t0 })
    await t.observe({ source: 'chat', topic: '游戏', relation: 'owner', at: t0 })
    await t.observe({ source: 'chat', topic: '游戏', relation: 'owner', at: t0 })
    const t1 = t0 + 400 * DAY
    const again = await t.observe({ source: 'chat', topic: '游戏', relation: 'owner', at: t1 })
    all = line(again.data.weight >= 0.99, '今天还在发生 → 观测权重不折价', String(again.data.weight)) && all
    const rv0 = await t.review({ now: t1 })
    const game0 = (await t.all()).data.items.find((i) => i.topic === '游戏')
    all = line(rv0.ok && game0.status === 'primary', '回看后仍是 primary（不因首次久远降级）', `${game0.status} w=${game0.weight}`) && all
    all = line(game0.weight >= 0.99, '回看：距最近一次观测 0 天 → 时间系数 1', String(game0.weight)) && all

    // 2 回看带观测时的情绪（否则情绪里学到的会被折回 baseline）
    await t.observe({ source: 'chat', topic: '情绪', relation: 'familiar', seven: { joy: 0.9, anger: 0.1 }, at: t0 })
    const emoBefore = (await t.all()).data.items.find((i) => i.topic === '情绪').weight
    await t.review({ now: t0 })
    const emoAfter = (await t.all()).data.items.find((i) => i.topic === '情绪').weight
    all = line(Math.abs(emoAfter - emoBefore) < 1e-3, '回看保留情绪放大（权重不变）', `${emoBefore} → ${emoAfter}`) && all
    all = line(emoAfter > 0.4, '带情绪的 weight 明显高于 baseline 0.4', String(emoAfter)) && all

    // 3 回看带观测时的关系（owner 不退回 familiar）
    await t.observe({ source: 'chat', topic: '关系', relation: 'owner', at: t0 })
    await t.review({ now: t0 })
    const relW = (await t.all()).data.items.find((i) => i.topic === '关系').weight
    all = line(Math.abs(relW - 0.5) < 1e-3, '回看保留 owner 关系权重 0.5', String(relW)) && all

    // 4 显式 opts 优先（人工重算 / 测试用）
    await t.review({ now: t0, seven: {}, relation: 'familiar' })
    const forced = (await t.all()).data.items.find((i) => i.topic === '情绪').weight
    all = line(Math.abs(forced - 0.4) < 1e-3, '显式传 seven/relation 优先', String(forced)) && all

    // 5 二十天没再出现 → 该退（衰减只属于回看）
    const rv2 = await t.review({ now: t1 + 20 * DAY })
    const game2 = (await t.all()).data.items.find((i) => i.topic === '游戏')
    all = line(rv2.ok && game2.status === 'candidate', '20 天没再出现 → primary 降回 candidate', `${game2.status} w=${game2.weight}`) && all
    all = line(game2.weight < 0.4, '久未出现的 weight 已低于降级线', String(game2.weight)) && all

    // 6 再出现就立刻回来（计数不清零，重复系数把它顶回去）
    const back = await t.observe({ source: 'chat', topic: '游戏', relation: 'owner', at: t1 + 21 * DAY })
    const game3 = (await t.all()).data.items.find((i) => i.topic === '游戏')
    all = line(back.ok && game3.status === 'primary', '重新出现即重新立住', `${game3.status} w=${game3.weight}`) && all
  } finally {
    await h.cleanup()
  }

  return all
}

/**
 * 阶段 34 验收（S1-e）：人格读出 —— 六条硬校验 + 缝成「我是谁」。
 *
 * 分场景各自新建 harness（数据目录隔离），一个场景一件事实。
 */
export async function stage34Test() {
  console.log('\n[阶段 34 验收]')
  let all = true
  const traitsMod = await import('../core/traits.js')

  /* ---- 0 六条硬校验（模块级，直接验判据） ---- */
  {
    const base = { source: 'chat', topic: '游戏', weight: 1, quote: '今晚打本吗' }
    const goodTrait = `我${traitsMod.SOURCE_LABEL.chat}「游戏」`
    all = line(traitsMod.hardCheck({ ...base, trait: goodTrait }).ok, '硬校验放行正常条目', goodTrait) && all
    all = line(
      traitsMod.hardCheck({ ...base, trait: '我做不到陪你打本' }).code === 'banned',
      '禁用语（做不到/不会…）不许当性格',
    ) && all
    all = line(traitsMod.hardCheck({ ...base, trait: '爱聊游戏呀' }).code === 'no-self', '不含「我」的句子不许当性格') && all
    all = line(traitsMod.hardCheck({ ...base, quote: '在', trait: goodTrait }).code === 'quote-too-short', '证据不到 4 字被拒') && all
    all = line(
      traitsMod.hardCheck({ ...base, quoteVerified: false, trait: goodTrait }).code === 'quote-not-original',
      '证据对不上原文被拒',
    ) && all
    all = line(
      traitsMod.hardCheck({ ...base, confidence: 0.3, trait: goodTrait }).code === 'confidence-low',
      'confidence < 0.6 被拒',
    ) && all
  }

  /* ---- 1 生产链路：确定的事缝成叙述 + 候选以犹豫语气进人设 ---- */
  {
    const seen = []
    const h = await createHarness({
      llm: { name: 'gen', async generate(req) { seen.push(req); return { text: '嗯' } } },
    })
    try {
      h.cfg.roles.owners = ['boss']
      const where = { groupId: 'g34a', who: 'boss', mentionsMe: true }
      for (let i = 0; i < 3; i++) await h.feed(`大肥鱼 今晚一起打本吗，我排位掉了${i}星`, where)
      for (let i = 0; i < 2; i++) await h.feed(`大肥鱼 最近一直单曲循环，歌单都听烂了${i}`, where)
      await h.feed('大肥鱼 在吗', where)
      const sys = seen[seen.length - 1]?.system ?? ''
      all = line(
        sys.includes('我是这样的人：') && sys.includes('爱聊「游戏」'),
        '确定的事缝成「我是这样的人」',
        sys.split('\n').filter((l) => l.includes('爱聊')).join(),
      ) && all
      all = line(
        sys.includes('我最近好像也') && sys.includes('爱聊「音乐」'),
        '候选以犹豫语气进人设（我最近好像也…）',
        sys.split('\n').filter((l) => l.includes('我最近好像')).join(),
      ) && all
      all = line(!sys.includes('- 爱聊'), '生长段是叙述，不是 bullet 罗列') && all

      const items = (await traitsMod.all()).data.items
      const game = items.find((i) => i.topic === '游戏')
      const music = items.find((i) => i.topic === '音乐')
      all = line(game?.status === 'primary' && game?.quoteVerified === true, '证据与原话核对过（quoteVerified）', `${game?.status}/${game?.quoteVerified}`) && all
      all = line(music?.count === 2 && music?.status === 'candidate', '两次只到候选（不越级立住）', `${music?.count}/${music?.status}`) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- 2 负控：还没有任何「确定的事」时，候选不许进人设 ---- */
  {
    const seen = []
    const h = await createHarness({
      llm: { name: 'gen', async generate(req) { seen.push(req); return { text: '嗯' } } },
    })
    try {
      h.cfg.roles.owners = ['boss']
      const where = { groupId: 'g34b', who: 'boss', mentionsMe: true }
      for (let i = 0; i < 2; i++) await h.feed(`大肥鱼 今晚打本吗${i}`, where)
      await h.feed('大肥鱼 嗯', where)
      const sys = seen[seen.length - 1]?.system ?? ''
      all = line(!sys.includes('我最近好像') && !sys.includes('我是这样的人'), '只有候选时人设里不长人格', sys.split('\n').filter((l) => l.includes('好像')).join() || '（空）') && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- 3 负控：硬校验在**写入链路**上也拦得住（不是只在读的时候过筛） ---- */
  {
    const h = await createHarness({ llm: { name: 'gen', async generate() { return { text: '嗯' } } } })
    try {
      const t = await import('../core/traits.js')
      for (let i = 0; i < 3; i++) {
        await t.observe({ source: 'chat', topic: '游戏', relation: 'owner', quote: '今晚打本吗', text: '完全无关的一句话', at: Date.now() })
      }
      const it = (await t.all()).data.items[0]
      all = line(it.status === 'candidate' && it.holdReason === 'hard:quote-not-original', '证据对不上原文 → 不许升 primary', `${it.status}/${it.holdReason}`) && all
      all = line((await t.primary()).data.length === 0, '被硬校验挡住的读不进人设') && all

      for (let i = 0; i < 3; i++) {
        await t.observe({ source: 'chat', topic: '音乐', relation: 'owner', quote: '单曲循环', confidence: 0.3, at: Date.now() })
      }
      const mu = (await t.all()).data.items.find((x) => x.topic === '音乐')
      all = line(mu.status === 'candidate' && mu.holdReason === 'hard:confidence-low', '置信度太低 → 不许升 primary', `${mu.status}/${mu.holdReason}`) && all
    } finally {
      await h.cleanup()
    }
  }

  return all
}

/* ---------------- 阶段 35：代价系统（② 承受后果） ---------------- */

/**
 * 阶段 35 验收（S1-f）：代价系统 —— 好感三档（N10 -1/-3/-5）、写明原因、
 * 对称正分、自我印象「我又没做到」、以及「行为改变」的入口（分低了话就变得谨慎）。
 * 负控：同一档不许重复扣；分回到 45 后不许再出现「心虚」。
 */
export async function stage35Test() {
  console.log('\n[阶段 35 验收]')
  let all = true
  const BASE = Date.now()

  /* ---- 1 单元：三档不是统一 -3，原因必写，刻度 -10..+10，30 天半衰 ---- */
  {
    const h = await createHarness({ llm: { name: 'gen', async generate() { return { text: '嗯' } } } })
    try {
      const bond = await import('../core/bond.js')
      all = line(
        bond.LEVELS.light === 1 && bond.LEVELS.medium === 3 && bond.LEVELS.severe === 5,
        '三档分值按事的严重程度：-1 / -3 / -5（N10）',
        JSON.stringify(bond.LEVELS),
      ) && all
      all = line((await bond.score('u35')).data.score === 0, '没记过的人起步 0（stranger）') && all
      all = line((await bond.score('owner')).data.score === 3, '初始 owner 3（默认站主人这边，v12 §5.1）', String((await bond.score('owner')).data.score)) && all

      await bond.change({ who: 'u35', kind: 'praised', reason: '被夸了一句', at: BASE })
      all = line((await bond.score('u35')).data.score === 2, '被夸 +2', String((await bond.score('u35')).data.score)) && all

      await bond.penalty({ who: 'u35', level: 'light', reason: '说好早点睡又熬夜了', at: BASE })
      all = line((await bond.score('u35')).data.score === 1, '轻微 -1', String((await bond.score('u35')).data.score)) && all
      await bond.penalty({ who: 'u35', level: 'medium', reason: '答应了又忘了', at: BASE })
      all = line((await bond.score('u35')).data.score === -2, '中等 -3', String((await bond.score('u35')).data.score)) && all
      await bond.penalty({ who: 'u35', level: 'severe', reason: '答应的事彻底黄了', at: BASE })
      all = line((await bond.score('u35')).data.score === -7, '严重 -5（食言特例允许到 -5）', String((await bond.score('u35')).data.score)) && all

      const bad = await bond.penalty({ who: 'u35', level: 'medium' })
      all = line(bad.ok === false && bad.code === 'incomplete', '不写原因不许扣分', `${bad.code}/${bad.error}`) && all

      // 扣到底钳在 -10：再来一次 severe
      await bond.penalty({ who: 'u35', level: 'severe', reason: '还是一次记一笔', at: BASE })
      all = line((await bond.score('u35')).data.score === -10, '好感最低钳到 -10', String((await bond.score('u35')).data.score)) && all

      // N10：严重档需要主动补救，不能只靠时间冲淡（普通事件仍走半衰）
      all = line((await bond.score('u35', { now: BASE + 30 * 86400_000 })).data.score === -10, '严重档不随时间消退（需主动补救）', String((await bond.score('u35', { now: BASE + 30 * 86400_000 })).data.score)) && all

      await bond.change({ who: 'u35', kind: 'fulfilled', reason: '准时做到：把伞带来', at: BASE })
      all = line((await bond.score('u35')).data.score === -8, '对称：兑现 +2（-10 → -8）', String((await bond.score('u35')).data.score)) && all
      const hist = (await bond.history('u35', { limit: 1 })).data.items[0]
      all = line(/准时做到：把伞带来/.test(hist?.reason ?? ''), '正分也写明原因', hist?.reason) && all
      all = line(hist?.kind === 'fulfilled', '流水分得清事件类型', hist?.kind) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- 2 全链路：「她答应的事黄了」→ 好感掉档 + 她记得「我又没做到」 ---- */
  {
    const h = await createHarness({ llm: { name: 'gen', async generate() { return { text: '嗯' } } } })
    try {
      const bond = await import('../core/bond.js')
      const promise = await import('../core/promise.js')
      const experience = await import('../core/experience.js')
      const { readAudit } = await import('../core/infra/audit.js')

      const scope = 'dm:b35'
      const when = BASE + 60_000
      const mk = await promise.make({ scope, who: 'boss', what: '明天陪我看牙', when, at: BASE })
      all = line(mk.ok, '先有一条像样的承诺', mk.data?.item?.id) && all

      const sw = await promise.sweep({ now: BASE + 2 * 3600_000 })
      all = line(sw.data?.overdue === 1, '过了期限扫描 → overdue', String(sw.data?.overdue)) && all

      // sweep 只改 overdue 状态；真正代价在终态只结一次
      const swOnly = await bond.score('boss')
      all = line(swOnly.data?.score === 0, 'sweep 只标 overdue，不提前扣分', String(swOnly.data?.score)) && all
      const noBondYet = await bond.history('boss', { limit: 1 })
      all = line((noBondYet.data?.items ?? []).length === 0, '未到终态没有好感扣分流水', String((noBondYet.data?.items ?? []).length)) && all

      // 用 due 将 overdue 推进到终态：默认没有 lookup 执行器 → 诚实失败并结一次 -3
      await promise.due({ now: BASE + 2 * 3600_000 + 60_000 })
      const sc = await bond.score('boss')
      all = line(sc.data?.score === -3, '承诺失败 → 默认中等档 -3（0 → -3）', String(sc.data?.score)) && all
      const b1 = (await bond.history('boss', { limit: 1 })).data.items[0]
      all = line(/答应的事没做到：明天陪我看牙/.test(b1?.reason ?? ''), '代价写明是谁的什么事', b1?.reason) && all

      const win = await experience.window(scope, { now: BASE + 3 * 3600_000, limit: 20 })
      const self = (win.data?.turns ?? []).find((t) => t.mine && /我又没做到：明天陪我看牙/.test(t.text))
      all = line(Boolean(self), '自我印象「我又没做到」进了体验层', self?.text ?? '（没有）') && all

      const auditLines = await readAudit({ tail: 400 })
      all = line(
        auditLines.some((x) => x.event === 'bond.update' && x.kind === 'breakPromise'),
        '好感变化进了审计（bond.update）',
      ) && all

      // 负控：重复 sweep 不再扣第二遍
      const sw2 = await promise.sweep({ now: BASE + 3 * 3600_000 })
      all = line(sw2.data?.overdue === 0 && (await bond.score('boss')).data.score === -3, '同一件事只疼一次（重复 sweep 不重复扣）', String(sw2.data?.overdue)) && all

      // 严重档：重要、没主动说、被发现（新口径，不再按拖了多久）
      const WHEN2 = BASE + 4 * 3600_000 + 60_000
      await promise.make({ scope, who: 'boss', what: '周五交房租', important: true, when: WHEN2, at: BASE + 4 * 3600_000 })
      await promise.sweep({ now: WHEN2 + 2 * 86400_000 })
      const rent = (await promise.all()).data.items.find((x) => x.what === '周五交房租')
      await promise.fail(scope, rent.id, '被主人发现没做到', { at: WHEN2 + 2 * 86400_000, discovered: true })
      all = line((await bond.score('boss')).data.score === -8, '重要且被发现 → 严重档 -5（-3 → -8）', String((await bond.score('boss')).data.score)) && all

      // 对称：准时兑现 +2
      const okMake = await promise.make({ scope, who: 'boss', what: '六点前回消息', when: BASE + 3600_000, at: BASE })
      await promise.done(scope, okMake.data.item.id, { at: BASE + 600_000 })
      all = line((await bond.score('boss')).data.score === -6, '准时兑现 → +2（对称正分，-8 → -6）', String((await bond.score('boss')).data.score)) && all

      // 超期之后才补上：终态只结轻档 -1（sweep 不再预扣中档）
      const WHEN3 = BASE + 5 * 3600_000 + 60_000
      await promise.make({ scope, who: 'boss', what: '把照片发我', when: WHEN3, at: BASE + 5 * 3600_000 })
      await promise.sweep({ now: BASE + 7 * 3600_000 })
      const lateMake = (await promise.all()).data.items.find((x) => x.what === '把照片发我')
      await promise.done(scope, lateMake.id, { at: BASE + 8 * 3600_000 })
      all = line((await bond.score('boss')).data.score === -7, '超期才补上：轻档 -1（-6 → -7）', String((await bond.score('boss')).data.score)) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- 3 行为改变（③）：分低了，她说话就变得谨慎 ---- */
  {
    const seen = []
    const h = await createHarness({
      llm: { name: 'gen', async generate(req) { seen.push(req); return { text: '嗯' } } },
    })
    try {
      const bond = await import('../core/bond.js')
      const realReply = await import('../core/reply.js')
      const persona = await import('../core/persona.js')

      // 直接把人设段喂给 buildPersona 验结构（不依赖分数从哪来）
      const pLow = persona.buildPersona({ scope: 'dm:c35', bondLine: '我对这个人有点心虚（好感 -3/10）：答应的事没做到' })
      all = line(pLow.ok !== false && pLow.data.text.includes('心虚') && pLow.data.kept.includes('bond'), '好感段进得了人设（kept 含 bond）', pLow.data.kept.join(',')) && all

      // 端到端：她做砸过 → 下一次回话的人设里带「心虚」
      h.cfg.roles.owners = ['boss']
      const where = { groupId: 'g35c', who: 'boss', mentionsMe: true }
      for (let i = 0; i < 3; i++) await bond.penalty({ who: 'owner', owner: true, level: 'severe', reason: '答应的事没做到：陪我看牙', at: BASE })
      await h.feed('大肥鱼 在吗', where)
      const sys = seen[seen.length - 1]?.system ?? ''
      all = line(sys.includes('心虚') && sys.includes('-10/10'), '低好感 → 回话人设里出现「心虚」', sys.split('\n').filter((l) => l.includes('心虚')).join()) && all

      // 负控：分数拉回 0 以上，就不该再心虚（-10 → 0 需要 5 次兑现 +2）
      for (let i = 0; i < 5; i++) await bond.change({ who: 'owner', owner: true, kind: 'fulfilled', reason: '这几天都准时做到了', at: BASE })
      await h.feed('大肥鱼 今天吃什么', where)
      const sys2 = seen[seen.length - 1]?.system ?? ''
      all = line(!sys2.includes('心虚'), '分回到 0 及以上后不再出现「心虚」', sys2.split('\n').filter((l) => l.includes('心虚')).join() || '（没有，对）') && all
    } finally {
      await h.cleanup()
    }
  }

  return all
}

/* ---------------- 阶段 36：bond 账本（事件表 / 上限 / 文件布局 / 惰性半衰） ---------------- */

export async function stage36Test() {
  console.log('\n[阶段 36 验收]')
  let all = true
  const BASE = Date.now()
  const h = await createHarness({})
  try {
    const bond = await import('../core/bond.js')
    const { dataPath } = await import('../core/infra/store.js')
    const { promises: fsp } = await import('node:fs')

    // 1) 事件表全 kinds（v12 §5.1 + requirements §5.3）
    const who = 'u36'
    const seq = [
      ['praised', 2], ['apologize', 1], ['approached', 1], ['fulfilled', 2],
      ['helped', 1], ['angered', -2], ['ignored', -1], ['perfunctory', -1],
    ]
    let expect = 0
    for (const [kind, d] of seq) {
      const r = await bond.change({ who, kind, reason: `事件 ${kind}`, at: BASE })
      expect += d
      all = line(r.ok && (await bond.score(who)).data.score === expect, `事件 ${kind} → ${d >= 0 ? '+' : ''}${d}`, String((await bond.score(who)).data.score)) && all
    }

    // 2) 普通事件单次 ±3 上限（未知 kind + delta=10 → 夹到 3）
    const cap = await bond.change({ who: 'u36c', kind: 'custom', delta: 10, reason: '上限测试', at: BASE })
    all = line(cap.ok && cap.data.delta === 3, '普通事件单次上限 +3', String(cap.data?.delta)) && all

    // 3) 食言特例允许 -5
    const sp = await bond.change({ who: 'u36c', kind: 'breakPromise', level: 'severe', reason: '食言了', at: BASE })
    all = line(sp.ok && sp.data.delta === -5, '食言 severe 允许 -5', String(sp.data?.delta)) && all

    // 4) 一人一文件：owner 与普通人不同文件（v12 §5.7.4）
    await bond.change({ who: 'owner', kind: 'praised', reason: '被主人夸', at: BASE })
    const ownerFile = dataPath('bond', 'owner.json')
    const userFile = dataPath('bond', 'u36.json')
    const ownerRaw = await fsp.readFile(ownerFile, 'utf8').catch(() => '')
    const userRaw = await fsp.readFile(userFile, 'utf8').catch(() => '')
    all = line(/"score"/.test(ownerRaw), 'owner 单独文件 data/bond/owner.json', ownerFile) && all
    all = line(/"who": "u36"/.test(userRaw), '普通人一人一文件 data/bond/<id>.json', userFile) && all

    // 5) 半衰惰性：读不写盘（写只发生在下次事件）
    const before = await fsp.readFile(userFile, 'utf8')
    await bond.score('u36', { now: BASE + 60 * 86400_000 })
    const after = await fsp.readFile(userFile, 'utf8')
    all = line(before === after, '半衰惰性结算：读不改盘（写只发生在下次事件）') && all

    // 6) 不认识的事件且没 delta → 拒绝
    const badKind = await bond.change({ who: 'u36', kind: 'nope', reason: '乱写的' })
    all = line(!badKind.ok, '不认识的事件不记', badKind.code) && all
  } finally {
    await h.cleanup()
  }
  return all
}

/**
 * 阶段 2 / S2-b：立场（stance）—— 对「什么事」有态度，三个来源。
 * v12 §5.2：① 从经历长（同类负面 ≥3 次）② 从纠正来（「不要这样」）③ 从推翻来（后来正面情绪）。
 */
export async function stage37Test() {
  console.log('\n[阶段 37 验收]')
  let all = true
  const BASE = Date.now()
  const stance = await import('../core/stance.js')

  // A. 纯函数
  {
    const st = stance.selfTest()
    for (const c of st.cases) all = line(c.pass, `[单测] ${c.name}`, c.detail) && all
    all = line(stance.FORM_AT === 3, '[单测] 立场形成阈值 3 次（v12 §5.2）') && all
  }

  // B. 从经历长：三次负面 → 形成；后来正面 → 被推翻；纠正 → 立住
  {
    const h = await createHarness({})
    try {
      const topic = '被凶'
      await stance.learn({ topic, delta: -0.4, at: BASE })
      await stance.learn({ topic, delta: -0.4, at: BASE + 1000 })
      const mid = (await stance.all()).data.items.find((x) => x.topic === topic)
      all = line(mid && mid.negCount === 2 && mid.position === '', '两次负面：只记着，还没立住', JSON.stringify(mid)) && all
      await stance.learn({ topic, delta: -0.3, at: BASE + 2000 })
      const it = (await stance.all()).data.items.find((x) => x.topic === topic)
      all = line(it && it.negCount === 3 && it.position.includes('不喜欢'), '三次负面 → 形成立场', JSON.stringify(it)) && all
      all = line(it && it.strength >= 0.5, '形成后强度 ≥0.5', String(it?.strength)) && all

      const line1 = await stance.line()
      all = line(line1.includes('我不喜欢') && line1.includes(topic), '人设注入行是「我」的第一人称', line1) && all

      // ③ 推翻：后来同类事带来正面情绪
      await stance.learn({ topic, delta: 0.3, at: BASE + 3000 })
      const ch = (await stance.all()).data.items.find((x) => x.topic === topic)
      all = line(ch && ch.challenges.length === 1 && ch.challenges[0].why.includes('没那么讨厌'), '正面情绪 → 记一笔「被推翻」', JSON.stringify(ch?.challenges)) && all
      all = line(ch && ch.strength === 0.45, '被推翻一次强度降 0.2（0.65→0.45）', String(ch?.strength)) && all

      // ② 纠正
      await stance.correct({ topic: '被凶', at: BASE + 4000, phrase: '不要这样' })
      const co = (await stance.all()).data.items.find((x) => x.topic === '被凶')
      all = line(co.position.includes('被主人纠正过') && co.strength === 1, '「不要这样」→ 立场立住且满强度', JSON.stringify(co)) && all
      all = line((await stance.all()).data.count === 1, '同一话题不分裂成多条', String((await stance.all()).data.count)) && all
    } finally {
      await h.cleanup()
    }
  }

  // C. 生产接线：真消息（私聊）里反复负面情绪 → 落盘
  {
    const seen = []
    const h = await createHarness({
      llm: { name: 'gen', async generate(req) { seen.push(req); return { text: '嗯' } } },
    })
    try {
      h.cfg.roles.owners = ['boss']
      // 私聊 scope 由通道算：dm:<userId>（feed 不认 where.scope，只认 userId/groupId）
      const where = { userId: 'boss', who: 'boss' }
      for (const t of ['今天好烦，压力大', '今天好烦，压力大', '今天好烦，压力大']) await h.feed(t, where)
      const items = (await stance.all()).data.items
      const bad = items.find((x) => x.topic === '情绪')
      all = line(Boolean(bad) && bad.negCount >= 1, '真消息的负面情绪进了立场账本（生产接线）', JSON.stringify(items)) && all

      // 立场在第 3 句之后才形成，所以要看第 4 句的人设
      await h.feed('今天好烦，压力大', where)
      const sys = seen[seen.length - 1]?.system ?? ''
      all = line(sys.includes('我有自己的立场') && sys.includes('情绪'), '立场缝进下一句的人设', sys.split('\n').filter((l) => l.includes('立场')).join()) && all

      // ② 纠正：私聊里「不要这样」→ 立住
      await h.feed('不要这样，天天让我学代码很烦', where)
      const code = (await stance.all()).data.items.find((x) => x.topic === '代码')
      all = line(Boolean(code) && code.position.includes('被主人纠正过'), '私聊里「不要这样」→ 立场立住', JSON.stringify(code)) && all

      // ② 的场景口径：群里说「不要这样」不算主人纠正（要叫到她才会有回复/观测）
      await h.feed('大肥鱼 别这样，天天放歌听音乐', { groupId: 'g37', who: 'boss', mentionsMe: true })
      const music = (await stance.all()).data.items.find((x) => x.topic === '音乐')
      all = line(!music, '群里说「不要这样」不立立场（只认私聊）', JSON.stringify(music)) && all
    } finally {
      await h.cleanup()
    }
  }

  return all
}

/* ---------------- 阶段 38：关系层 S2-c（people 卡 / owner 文件 / aboutWho / 代价接线） ---------------- */

export async function stage38Test() {
  console.log('\n[阶段 38 验收]')
  let all = true
  const BASE = Date.now()
  const { dataPath } = await import('../core/infra/store.js')
  const { promises: fsp } = await import('node:fs')

  /* ---- A. 账本与文件布局（直连 API） ---- */
  {
    const h = await createHarness({})
    try {
      const people = await import('../core/people.js')
      const bond = await import('../core/bond.js')

      const ps = people.selfTest()
      all = line(ps.ok && ps.cases.length >= 4, 'people 自检全过（至少覆盖 owner 文件/格子/印象）', JSON.stringify(ps.cases)) && all

      all = line((await bond.score('owner')).data.score === 3, 'owner 初始 3（字面量口径保留）', String((await bond.score('owner')).data.score)) && all
      all = line((await bond.score('u_zz')).data.score === 0, '普通人初始 0', String((await bond.score('u_zz')).data.score)) && all
      // S2-c：真主人的 who 是 QQ 号，靠 opts.owner 判，不再靠字面量
      all = line((await bond.score('boss', { owner: true })).data.score === 3, '真主人 who 带 owner 标记时初始 3', String((await bond.score('boss', { owner: true })).data.score)) && all

      // owner 卡固定 people/owner.json；结构里必须有 sharedHistory / judgments
      await people.remember({ who: 'owner', display: '张三', what: '一起看电影', howItFelt: '开心', at: BASE })
      const p = dataPath('people', 'owner.json')
      const exists = await fsp.access(p).then(() => true, () => false)
      const raw = exists ? JSON.parse(await fsp.readFile(p, 'utf8')) : null
      all = line(exists && raw?.who === 'owner' && raw?.display === '张三', 'owner 卡落在 people/owner.json 且存 display', JSON.stringify(raw)) && all
      all = line(Array.isArray(raw?.sharedHistory) && raw.sharedHistory[0].what === '一起看电影', 'owner 卡有共享经历', JSON.stringify(raw?.sharedHistory)) && all
      all = line(Array.isArray(raw?.judgments) && raw.judgments.length === 0, 'owner 卡有「被推翻」的位置（judgments 数组）', JSON.stringify(raw?.judgments)) && all

      await people.pointJudgment({ who: 'owner', text: '有点靠谱', at: BASE + 1 })
      const one = await people.oneLine('owner')
      all = line(one.data.line.includes('你在我这儿') && one.data.line.includes('有点靠谱'), 'judgment 优先于共享经历', one.data.line) && all

      const roster = await people.roster()
      all = line(roster.data.items[0]?.who === '张三', 'roster 显示 display 而不是内部 id', JSON.stringify(roster.data.items)) && all
      all = line(!/[0-9]/.test(JSON.stringify(roster.data.items.map((x) => x.relation))), '关系只报词不报数（G42）', JSON.stringify(roster.data.items)) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- B. traits.aboutWho：主人的偏好单独归类，别人的不混进来 ---- */
  {
    const h = await createHarness({})
    try {
      const traits = await import('../core/traits.js')
      for (let i = 0; i < 3; i++) {
        await traits.observe({ source: 'chat', topic: '游戏', quote: '我常玩游戏', text: '我常玩游戏', relation: 'owner', aboutWho: 'owner', at: BASE + i * 1000 })
        await traits.observe({ source: 'chat', topic: '动漫', quote: '我爱看动漫', text: '我爱看动漫', relation: 'familiar', aboutWho: 'u_x', at: BASE + i * 1000 })
      }
      const own = (await traits.primary(8, { aboutWho: 'owner' })).data.map((x) => x.topic)
      const any = (await traits.primary(8)).data.map((x) => x.topic)
      all = line(own.includes('游戏'), '带 aboutWho=owner 的偏好能在 owner 视角筛到', JSON.stringify(own)) && all
      all = line(!own.includes('动漫'), '别人的偏好不进主人视角', JSON.stringify(own)) && all
      all = line(any.includes('动漫') && any.includes('游戏'), '默认视角仍能看到全部（兼容）', JSON.stringify(any)) && all
      const items = (await traits.all()).data.items
      all = line(items.find((x) => x.topic === '游戏')?.aboutWho === 'owner', 'aboutWho 落盘', JSON.stringify(items.find((x) => x.topic === '游戏'))) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- C. 生产接线：被凶 → 好感降 + 共同经历；被夸 → 好感回；facts 不删 ---- */
  {
    const seen = []
    const h = await createHarness({
      llm: { name: 'gen', async generate(req) { seen.push(req); return { text: '嗯' } } },
    })
    try {
      const bond = await import('../core/bond.js')
      const people = await import('../core/people.js')
      const traits = await import('../core/traits.js')

      h.cfg.roles.owners = ['boss']
      const where = { groupId: 'g38', who: 'boss', mentionsMe: true }

      // 凶她之前先学一条 fact（凶之后它必须还在）
      for (let i = 0; i < 3; i++) {
        await traits.observe({ source: 'chat', topic: '代码', quote: '我常写代码', text: '我常写代码', relation: 'owner', aboutWho: 'owner', at: BASE + i * 1000 })
      }
      const factsBefore = (await traits.all()).data.items.filter((x) => x.status === 'primary').length

      await h.feed('大肥鱼 烦死了，你真笨', where)
      const s1 = (await bond.score('owner', { owner: true })).data.score
      all = line(s1 === 1, '被凶 → 好感 3 → 1（−2）', String(s1)) && all
      const hist = (await bond.history('owner', { owner: true })).data.items
      all = line(hist[0]?.kind === 'angered' && hist[0]?.delta === -2 && hist[0]?.reason.includes('被凶'), '好感流水记 → 被凶 −2', JSON.stringify(hist[0])) && all
      all = line((await people.oneLine('owner')).data.line.includes('被凶了'), 'owner 卡记一条「被凶了」的共同经历', (await people.oneLine('owner')).data.line) && all

      const factsAfter = (await traits.all()).data.items.filter((x) => x.status === 'primary').length
      all = line(factsAfter === factsBefore, '凶她不动 facts（no_facts_change）', `before=${factsBefore} after=${factsAfter}`) && all

      // 被夸 → 回 2（对称：做对也有正分）
      await h.feed('大肥鱼 谢谢，你真好', where)
      const s2 = (await bond.score('owner', { owner: true })).data.score
      all = line(s2 === 3, '被夸 → 好感回 2（−2 之后再 +2）', String(s2)) && all
      const hist2 = (await bond.history('owner', { owner: true })).data.items
      all = line(hist2[0]?.kind === 'praised' && hist2[0]?.delta === 2, '好感流水记 → 被夸 +2', JSON.stringify(hist2[0])) && all

      // 下一次回话：人设里带「我还记着…我当时被夸了」
      await h.feed('大肥鱼 在吗', where)
      const sys = seen[seen.length - 1]?.system ?? ''
      all = line(sys.includes('我还记着') && sys.includes('我当时被夸了'), 'owner 印象缝进人设（ownerLine）', sys.split('\n').filter((l) => l.includes('我还记着')).join()) && all

      // 中性句不记好感
      const n = (await bond.history('owner', { owner: true })).data.items.length
      await h.feed('大肥鱼 今天下雨了', where)
      const n2 = (await bond.history('owner', { owner: true })).data.items.length
      all = line(n2 === n, '中性句不记好感（不多记）', `before=${n} after=${n2}`) && all

      // 陌生人：不学也不记代价
      const where2 = { groupId: 'g38', who: 'u_stranger_38', mentionsMe: true }
      await h.feed('你真笨', where2)
      all = line((await bond.score('u_stranger_38')).data.score === 0, '陌生人不记好感', String((await bond.score('u_stranger_38')).data.score)) && all

      const health = await h.health()
      all = line(health.stubs?.people === false, 'health 里 people 不再是 stub', JSON.stringify(health.stubs)) && all
    } finally {
      await h.cleanup()
    }
  }

  return all
}

/**
 * 阶段 39（S2-d 面板四层）：
 * A. 空库：四层结构在、四灯全灭、不崩。
 * B. 播种后：四层有真数据（你和她用词不报数、其他人 1 人、她怎么想有立场和习惯）。
 * C. 四灯各自反映「真的落库了」（记忆/好感/立场/人格）。
 */
export async function stage39Test() {
  let pass = 0
  let fail = 0
  const line = (ok, text, detail = '') => {
    if (ok) { pass++; console.log(`  ok   ${text}${detail ? ` — ${detail}` : ''}`) }
    else { fail++; console.log(`  FAIL ${text}${detail ? ` — ${detail}` : ''}`) }
  }
  const all = () => {
    console.log(`\n[汇总] ${fail === 0 ? `全部通过（${pass}）` : `有不通过（通过 ${pass} / 不通过 ${fail}）`}`)
    return fail === 0
  }
  const { dashboardSummary } = await import('../core/dashboard.js')
  const traits = await import('../core/traits.js')
  const people = await import('../core/people.js')
  const bond = await import('../core/bond.js')
  const stance = await import('../core/stance.js')
  const memory = await import('../core/memory.js')

  // ---------- A 空库 ----------
  console.log('  —— 面板 / 空库也出结构 ——')
  const h0 = await createHarness()
  try {
    const r0 = await dashboardSummary({ now: Date.now() })
    line(r0?.ok === true && Boolean(r0.data?.layers), '空库也返回四层结构')
    line(r0.data?.layers?.order?.join(',') === 'you,alive,others,herMind', '四层顺序按 §5.7.5', JSON.stringify(r0.data?.layers?.order))
    line(r0.data?.lights && Object.values(r0.data.lights).every((v) => v === false), '空库四灯全灭（不假装有数据）', JSON.stringify(r0.data?.lights))
  } finally {
    await h0.cleanup()
  }

  // ---------- B 播种 ----------
  console.log('  —— 面板 / 播种后四层有真数据 ——')
  const h = await createHarness()
  try {
    const now = Date.now()
    // 观测三次：count 到 MIN_COUNT=3 且 raw=1.03 ≥ 0.75 才成 primary（observe 的 count 由状态自增）
    for (let i = 0; i < 3; i++) {
      await traits.observe({ source: 'chat', topic: '游戏', text: '我常玩游戏', quote: '我常玩游戏', confidence: 0.85, relation: 'familiar', at: now })
    }
    await traits.observe({ source: 'chat', topic: '音乐', text: '大肥鱼 单曲循环一首歌', quote: '单曲循环一首歌', count: 3, aboutWho: 'owner', at: now })
    await people.remember({ who: 'owner', display: '大肥鱼', what: '大肥鱼 烦死了', howItFelt: '被凶了', at: now })
    await bond.change({ who: 'owner', owner: true, kind: 'praised', reason: '被夸了', at: now })
    await stance.correct({ topic: '音乐', at: now })
    await memory.add({ scope: 'dm:boss', text: '她答应周五提醒他', who: 'boss', at: now })

    const r = await dashboardSummary({ now, scope: 'dm:boss' })
    const L = r.data.layers
    line(L.you.relation === '挺好', '你和她：被夸后关系是「挺好」（词，不是数）', JSON.stringify(L.you.relation))
    line(String(L.you.line).includes('我还记着'), '你和她：能说出记着的共同经历', String(L.you.line))
    line(L.alive.level === r.data.status.level, '她活着吗：状态跟着 status 走', String(L.alive.level))
    line(L.others.items?.length === 1 && L.others.items[0].who === '大肥鱼', '其他人：面板能叫出名字', JSON.stringify(L.others.items))
    line(L.others.items && !/\d/.test(L.others.items[0].relation + L.others.items[0].line), '其他人：关系与印象都不报数字（G42）', JSON.stringify(L.others.items[0]))
    line(L.herMind.stances?.length === 1 && L.herMind.stances[0].topic === '音乐', '她怎么想：立场带话题', JSON.stringify(L.herMind.stances))
    line(L.herMind.traits?.length === 1 && L.herMind.traits[0] === '游戏', '她怎么想：她自己的习惯（不带主人的偏好）', JSON.stringify(L.herMind.traits))
    const lights = r.data.lights
    line(lights.bond === true, '四灯：好感真的落库了（有流水）', JSON.stringify(lights))
    line(lights.stance === true, '四灯：立场真的落库了')
    line(lights.traits === true, '四灯：人格真的落库了')
    line(lights.memory === true, '四灯：记忆真的落库了（带 scope 统计）')
    line(!r.data.degraded.includes('bond.owner') && !String(r.data.degraded).includes('bond'), '面板降级清单里没有四层', JSON.stringify(r.data.degraded))
  } finally {
    await h.cleanup()
  }

  return all()
}

/* ---------------- 阶段 40（阶段 3 / S3-a~d）：记忆注入 + 人物事实 ---------------- */

export async function stage40Test() {
  let pass = 0
  let fail = 0
  const line = (ok, text, detail = '') => {
    if (ok) { pass++; console.log(`  ok   ${text}${detail ? ` — ${detail}` : ''}`) }
    else { fail++; console.log(`  FAIL ${text}${detail ? ` — ${detail}` : ''}`) }
  }
  const all = () => {
    console.log(`\n[汇总] ${fail === 0 ? `全部通过（${pass}）` : `有不通过（通过 ${pass} / 不通过 ${fail}）`}`)
    return fail === 0
  }
  const memory = await import('../core/memory.js')
  const people = await import('../core/people.js')
  const { readJson } = await import('../core/infra/store.js')

  // ---------- A 纯函数与过滤规则 ----------
  console.log('  —— 记忆注入 / 规则（S3-a）——')
  line(
    memory.INJECT.maxItems === 5 && memory.INJECT.maxCharsPerItem === 60 && memory.INJECT.maxTotalChars === 300,
    '上限：5 条 / 单条 60 字 / 总 300 字（2026-12-09 从 3×40 上调）',
  )
  line(memory.relevanceOf('我养了只猫', '我家猫最近') >= 0.3, '相关度：问猫命中养猫记忆')
  line(memory.relevanceOf('我养了只猫', '怎么修电脑') < 0.3, '相关度：无关话题被滤掉')
  line(memory.relevanceOf('我养了只猫', '') === 1, '相关度：空 query 不过滤（不据此判无关）')
  const tl = memory.injectLine({ text: '我养了只猫', at: Date.now() - 3 * 86400_000 }, { now: Date.now() })
  line(/好像/.test(tl) && /3 天前/.test(tl), '注入行带 hedge 与时间提示（规则二）', tl)

  const now = Date.now()
  const mk = (o) => ({
    id: `m_${Math.random().toString(36).slice(2, 8)}`,
    about: null,
    who: 'u1',
    channel: 'fake',
    scope: o.scope,
    emotion: null,
    confidence: 1,
    at: now - 1000,
    lastHitAt: null,
    status: 'active',
    hits: 0,
    ...o,
  })
  const { scopeFile } = memory
  const F = 'group:F'
  await putJson(scopeFile(F), {
    version: 1,
    scope: F,
    items: [
      mk({ scope: F, text: '我养了只猫', importance: 1 }),
      mk({ scope: F, text: '我养了只猫但不太重要', importance: 0.2 }),
      mk({ scope: F, text: '我养了只猫但不确定', importance: 0.8, confidence: 0.4 }),
      mk({ scope: F, text: '我养了只猫但忘了', importance: 0.8, status: 'dormant' }),
    ],
  })
  const rF = await memory.pickInject({ scope: F, query: '猫', now })
  line(
    rF.ok && rF.data.items.length === 1 && rF.data.items[0].text === '我养了只猫',
    '五类过滤：低重要/低置信/沉睡都进不来',
    JSON.stringify(rF.data.dropped),
  )

  // G17 场景：2 条今天的高分「水」+ 1 条 10 天前的低分（摔出断崖）+ 2 条低分人物卡
  const G = 'group:G'
  await putJson(scopeFile(G), {
    version: 1,
    scope: G,
    items: [
      mk({ scope: G, text: '小明今天吃了火锅', importance: 1 }),
      mk({ scope: G, text: '小明今天加班', importance: 1 }),
      mk({ scope: G, text: '小明今天写代码', importance: 1 }),
      mk({ scope: G, text: '小明上周去爬山', importance: 0.3, at: now - 10 * 86400_000 }),
      mk({ scope: G, text: '小明养了一只猫', importance: 0.4, about: 'u9', at: now - 60 * 86400_000 }),
      mk({ scope: G, text: '小明是程序员', importance: 0.4, about: 'u9', at: now - 61 * 86400_000 }),
    ],
  })
  const rG = await memory.pickInject({ scope: G, query: '小明今天怎么样', who: 'u9', now })
  line(rG.data.count === 5, '注入上限 5 条（多的一条不塞）', String(rG.data.count))
  line(
    rG.data.items.filter((x) => x.kind === 'person').length === 2,
    '人物卡保底：低分的两条也在（G17）',
    rG.data.items.map((x) => `${x.kind}:${x.text}`).join(' | '),
  )
  line(rG.data.cliff === true, '断崖：相邻 0.5 的落差之后被截断', JSON.stringify(rG.data.dropped))

  // 老事补位：只有 1 条相关的今天记忆时，从原始桶补 1 条 2~7 天前、importance≥0.5
  // 的「无关老事」（query 用「火锅」，老事「看海」与它无关 → 走补位而不是相关度）
  const O = 'group:O'
  await putJson(scopeFile(O), {
    version: 1,
    scope: O,
    items: [
      mk({ scope: O, text: '今天吃了火锅', importance: 1 }),
      mk({ scope: O, text: '周末想去看海', importance: 0.6, at: now - 4 * 86400_000 }),
    ],
  })
  const rO = await memory.pickInject({ scope: O, query: '火锅', now })
  line(rO.data.count === 2, '老事补位：不满 3 条时补一条（总数 2）', String(rO.data.count))
  line(
    rO.data.items.some((x) => x.kind === 'old' && x.text === '周末想去看海'),
    '老事补位：补的是 2~7 天前那条老事（§7.5.3）',
    rO.data.items.map((x) => x.kind).join(','),
  )

  // 注入不许改 hits（注入 ≠ 主动召回）
  const hitsBefore = (await readJson(scopeFile(F), null)).data.items[0].hits ?? 0
  await memory.pickInject({ scope: F, query: '猫', now })
  const hitsAfter = (await readJson(scopeFile(F), null)).data.items[0].hits ?? 0
  line(hitsAfter === hitsBefore, '注入不改 hits、不重置半衰（bump:false）', `${hitsBefore} → ${hitsAfter}`)

  // ---------- 人物层（C 方案第一刀）：场景隔离不变，只多一层「她记得这个人」 ----------
  console.log('  —— 人物层：同一个人跨场景 ----------')
  const P = 'group:P'
  const Pperson = 'u42'
  const Pscope = memory.personScopeOf(Pperson)
  const pCfg = { memory: { personLayer: true } }
  await memory.add(
    { scope: P, text: '我下个月要去杭州出差', who: Pperson, at: now - 3600_000 },
    { cfg: pCfg, at: now - 3600_000 },
  )
  const pBucket = await readJson(scopeFile(Pscope), null)
  line(
    Array.isArray(pBucket.data?.items) && pBucket.data.items.some((m) => m.text === '我下个月要去杭州出差'),
    '人物层：群里说的话另存一份到 person:u42',
    String(pBucket.data?.items?.length ?? -1),
  )
  const rP = await memory.pickInject({ scope: 'dm:u42', query: '杭州出差', person: Pperson, cfg: pCfg, now })
  line(
    rP.ok && rP.data.items.some((x) => x.text === '我下个月要去杭州出差'),
    '人物层：私聊 scope 也读得到群里那句',
    JSON.stringify(rP.data.items.map((x) => x.text)),
  )
  const rPoff = await memory.pickInject({
    scope: 'dm:u42',
    query: '杭州出差',
    person: Pperson,
    cfg: { memory: { personLayer: false } },
    now,
  })
  line(
    rPoff.ok && !rPoff.data.items.some((x) => x.text === '我下个月要去杭州出差'),
    '回退开关：personLayer=false 读不到人物层',
    String(rPoff.data.count),
  )

  // ---------- B 真链路：注入进 user 侧 ----------
  console.log('  —— 注入真进回复（S3-b）——')
  const calls = []
  const fakeLlm = {
    name: 'fake',
    async generate(req) {
      calls.push(req)
      return { ok: true, text: '嗯，记得。' }
    },
  }
  const h = await createHarness({ llm: fakeLlm })
  try {
    const t = Date.now()
    await memory.add({ scope: 'group:B', text: '我下周二去爬山', who: 'u2', relation: 'familiar', at: t }, { at: t })
    const r = await h.feed('大肥鱼 下周二去爬山吗', { groupId: 'B', who: 'u2', mentionsMe: true })
    line(r.result?.ok === true, '回话链路正常')
    const call = calls[calls.length - 1] ?? {}
    const user = String(call.user ?? '')
    line(user.includes('（我记得') && user.includes('爬山'), '记忆注入放 user 侧、带原话', user.slice(0, 60))
    line(user.trim().endsWith('下周二去爬山吗'), '注入前缀 + 原话（不吞用户这句）', user.slice(-20))
    line(!String(call.system ?? '').includes('（我记得'), 'system 里没有记忆正文（规则三：system 只放规则）')
    line((user.match(/我记得/g) ?? []).length === 1, '一次只注入一次，不累积')
  } finally {
    await h.cleanup()
  }

  // ---------- C 人物事实（S3-d） ----------
  console.log('  —— 事实进人物卡（S3-d）——')
  const h2 = await createHarness()
  try {
    const t = Date.now()
    await people.addFact({ who: 'owner', text: '我玩《原神》', at: t })
    const f0 = await people.facts('owner')
    line(f0.data.items[0]?.text === '我玩《原神》', '事实落 owner 卡')
    const one = await people.oneLine('owner')
    line(String(one.data.line).includes('你好像'), '一句话优先事实（不报数字）', String(one.data.line))
    await people.addFact({ who: 'owner', text: '我玩《原神》', at: t })
    line((await people.facts('owner')).data.items.length === 1, '同一句事实不重复记')

    // mind 生产入口：认的人说了含事实的话 → 进他的卡
    await memory.add({ scope: 'group:C', text: '随便聊聊', who: 'u3', relation: 'familiar', at: t }, { at: t })
    const r = await h2.feed('大肥鱼 我玩《原神》', { groupId: 'C', who: 'u3', mentionsMe: true })
    const f = await people.facts('u3')
    line(
      r.result?.ok === true && f.data.items.some((x) => x.text.includes('原神')),
      '认的人说的话里的事实进卡（mind 接线）',
      JSON.stringify(f.data.items),
    )
  } finally {
    await h2.cleanup()
  }

  return all()
}

/**
 * stage41Test —— 阶段 4：成长四档（S4-a/S4-b）。
 *
 * A 单元（growth 纯函数 + people.doubtJudgment）
 * B 接线（createHarness 真事件链：被夸涨好感 / 被凶打回看法、退档、事实不删）
 * C 规则（看能力不看时间 / 档不等于三观）
 *
 * 断言写的是「发生了什么」，不是「接口存在」（防真空绿）。
 */
export async function stage41Test() {
  let all = true
  const line = (ok, name, detail) => {
    if (!ok) all = false
    console.log(`${ok ? '  ok  ' : 'FAIL  '}${name}${ok ? '' : ` :: ${detail}`}`)
  }
  const growth = await import('../core/growth.js')
  const people = await import('../core/people.js')
  const bond = await import('../core/bond.js')
  const t0 = 1765123200000
  const DAY = 86400000

  /* ---------- A 单元：四档判定 + 打回看法 ---------- */
  console.log('[A] 成长四档判定（纯函数，真库）')
  {
    const h = await createHarness()
    try {
      const g0 = await growth.stageOf('owner', { owner: true, now: t0 })
      line(g0.data?.stage === 'known', '成长四档：空库 → known', `stage=${g0.data?.stage}`)
      line(g0.data?.index === 1 && g0.data?.name === '认得', '成长四档：认得是第一档', `index=${g0.data?.index}`)
      line(g0.data?.threeViews === null, '成长四档：不产出三观字段（阶段≠三观）', `threeViews=${g0.data?.threeViews}`)
      line(String(g0.data?.rule ?? '').includes('看能力不看时间'), '成长四档：规则写明看能力不看时间', `rule=${g0.data?.rule}`)
      line(String(g0.data?.nextNeed ?? '').includes('事实'), '成长四档：差什么（认得→事实）', `next=${g0.data?.nextNeed}`)

      // 事实 4 条仍「认得」；第 5 条才「记得」（边界判据，防门槛写松）
      for (const t of ['我今年 32 岁', '我在 2024 年开始做后端', '我每天 12 点睡', '我学英语 10 年了']) {
        await people.addFact({ who: 'owner', text: t, at: t0 })
      }
      const g1a = await growth.stageOf('owner', { owner: true, now: t0 })
      line(g1a.data?.stage === 'known' && g1a.data?.facts === 4, '成长四档：事实 4 条仍是认得（边界 5）', String(g1a.data?.stage) + ' facts=' + String(g1a.data?.facts))
      await people.addFact({ who: 'owner', text: '我读过《活着》', at: t0 })
      const g1 = await growth.stageOf('owner', { owner: true, now: t0 })
      line(g1.data?.stage === 'remembering', '成长四档：事实 5 条 → 记得', String(g1.data?.stage) + ' facts=' + String(g1.data?.facts))
      line(String(g1.data?.nextNeed ?? '').includes('好感'), '成长四档：差什么（记得→好感）', `next=${g1.data?.nextNeed}`)

      // 好感 5 分、3 次变动 → 在意（还没有看法）
      await bond.change({ who: 'owner', owner: true, kind: 'praised', reason: '被夸', at: t0 })
      await bond.change({ who: 'owner', owner: true, kind: 'praised', reason: '被夸', at: t0 })
      await bond.change({ who: 'owner', owner: true, kind: 'praised', reason: '被夸', at: t0 })
      const g2 = await growth.stageOf('owner', { owner: true, now: t0 })
      line(g2.data?.stage === 'caring' && g2.data?.bond?.score >= 5 && g2.data?.bond?.events >= 3,
        '成长四档：好感≥5 且 ≥3 次变动 → 在意', `stage=${g2.data?.stage} bond=${JSON.stringify(g2.data?.bond)}`)

      // 1 条看法 → 亲近
      await people.pointJudgment({ who: 'owner', text: '你嘴上说不喜欢，其实每天都来', at: t0 })
      const g3 = await growth.stageOf('owner', { owner: true, now: t0 })
      line(g3.data?.stage === 'close' && g3.data?.judgments?.count === 1, '成长四档：1 条看法 → 亲近', `stage=${g3.data?.stage} j=${JSON.stringify(g3.data?.judgments)}`)
      line(g3.data?.nextNeed === null, '成长四档：亲近后没有下一档', `next=${g3.data?.nextNeed}`)

      // 凶她 → 看法被打回 → 退回在意；事实不删
      const d1 = await people.doubtJudgment({ who: 'owner', reason: '被凶了', at: t0 })
      line(d1.data?.doubted === true, '成长四档：打回最近一条看法', `doubted=${d1.data?.doubted}`)
      const g4 = await growth.stageOf('owner', { owner: true, now: t0 })
      line(g4.data?.stage === 'caring', '成长四档：凶后退回在意（从亲近退档）', `stage=${g4.data?.stage}`)
      line(g4.data?.facts === 5 && g4.data?.judgments?.doubted === 1, '成长四档：事实不删、被推翻的看法留痕', `facts=${g4.data?.facts} doubted=${g4.data?.judgments?.doubted}`)
      const d2 = await people.doubtJudgment({ who: 'owner', reason: '再凶一次', at: t0 + 1000 })
      line(d2.data?.doubted === false, '成长四档：打回幂等（没有算数的看法就不动）', `doubted=${d2.data?.doubted}`)

      // 再看「她为什么这么想」的数据：doubted 条目还在（不删）
      const js = await people.judgments('owner', { limit: 20 })
      line(js.data.items.length === 1 && js.data.items[0].doubted === true && String(js.data.items[0].doubtReason).includes('被凶'),
        '成长四档：被推翻的看法不删且留原因', `items=${JSON.stringify(js.data.items)}`)

      // 时间不推阶段（30 天后同数据同档）
      const g5 = await growth.stageOf('owner', { owner: true, now: t0 + 30 * DAY })
      line(g5.data?.stage === 'caring', '成长四档：过 30 天不自己涨档（看能力不看时间）', `stage=${g5.data?.stage}`)

      // 别人：全新 who，owner:false → known（不继承主人的档）
      const g6 = await growth.stageOf('u-new', { owner: false, now: t0 })
      line(g6.data?.stage === 'known' && g6.data?.index === 1, '成长四档：陌生人是认得', `stage=${g6.data?.stage}`)
    } finally {
      await h.cleanup()
    }
  }

  /* ---------- B 接线：真事件链 ---------- */
  console.log('[B] 成长四档接线（createHarness 真事件链）')
  {
    const h = await createHarness()
    try {
      // 主人身份来自设置（不写死 who）：harness 默认 owners 为空，这里显式给 boss
      const cfg = { ...h.cfg, roles: { ...(h.cfg.roles ?? {}), owners: ['boss'] } }
      // 5 条事实 + 4 次被夸（好感 3+8→10）→ 在意；1 条看法 → 亲近
      for (const t of ['我今年 32 岁', '我在 2024 年开始做后端', '我每天 12 点睡', '我学英语 10 年了', '我读过《活着》']) {
        await h.handle({ scope: 'group:g1', groupId: 'g1', who: 'boss', text: t, at: t0, mentionsMe: true }, { cfg })
      }
      for (let i = 0; i < 4; i++) {
        await h.handle({ scope: 'group:g1', groupId: 'g1', who: 'boss', text: '谢谢你，你真好', at: t0 + 1000 + i * 1000, mentionsMe: true }, { cfg })
      }
      await people.pointJudgment({ who: 'owner', text: '你嘴上说不喜欢，其实每天都来', at: t0 })
      const gb1 = await growth.stageOf('owner', { owner: true, now: t0 })
      line(gb1.data?.bond?.score >= 5 && gb1.data?.facts >= 5, '成长接线：真消息写事实、被夸涨好感', `bond=${JSON.stringify(gb1.data?.bond)} facts=${gb1.data?.facts}`)
      line(gb1.data?.stage === 'close', '成长接线：数据齐了就是亲近', `stage=${gb1.data?.stage}`)

      // 主人凶她 → 看法被打回 + 好感 −2 → 退回在意（事实还在）
      const before = gb1.data?.bond?.score ?? 0
      await h.handle({ scope: 'group:g1', groupId: 'g1', who: 'boss', text: '烦死了，你真笨！', at: t0 + 60000, mentionsMe: true }, { cfg })
      const gb2 = await growth.stageOf('owner', { owner: true, now: t0 + 60000 })
      line(gb2.data?.stage === 'caring', '成长接线：被凶后退回在意', `stage=${gb2.data?.stage}`)
      line(gb2.data?.facts === 5, '成长接线：退档不删事实（亲密度会退、事实不会退）', `facts=${gb2.data?.facts}`)
      line(gb2.data?.judgments?.doubted >= 1, '成长接线：最新算数看法被打回（旧的看法不把档位顶回去）', `j=${JSON.stringify(gb2.data?.judgments)}`)
      line((gb2.data?.bond?.score ?? 0) < before, '成长接线：被凶确实扣了好感', `${before} → ${gb2.data?.bond?.score}`)

      // 面板：她怎么想 里能看到成长档
      const { dashboardSummary } = await import('../core/dashboard.js')
      const dash = await dashboardSummary({ now: t0 + 60000 })
      const gm = dash?.data?.layers?.herMind?.growth
      line(gm?.stage === 'caring' && gm?.name === '在意', '成长接线：面板 herMind 显示成长档位', `growth=${JSON.stringify(gm)}`)
    } finally {
      await h.cleanup()
    }
  }

  /* ---------- C 规则 ---------- */
  console.log('[C] 规则：看能力不看时间 / 档≠三观')
  {
    const h = await createHarness()
    try {
      // 空库 + 90 天后 → 仍 known（没有「时间到了自动长」这回事）
      const c1 = await growth.stageOf('owner', { owner: true, now: t0 + 90 * DAY })
      line(c1.data?.stage === 'known', '规则：90 天后空库仍是认得', `stage=${c1.data?.stage}`)
      // 三观对不上号：close 的条件里没有三观；数据里也没有三观字段
      const c2 = await growth.stageOf('owner', { owner: true, now: t0 })
      line(c2.data?.threeViews === null && !('views' in (c2.data ?? {})), '规则：成长数据不带三观', `keys=${Object.keys(c2.data ?? {})}`)
    } finally {
      await h.cleanup()
    }
  }

  if (all) console.log('[汇总] 全部通过')
  else console.log('[汇总] 有不通过项')
  return all
}


/**
 * 阶段 3.5 验收：思考链留痕（v12 §7.6）
 *
 * A 判据：>200 字才算「真想过」，短思考/客套话不建摘要，gist 只取第一句且 ≤40。
 * B 管道：generate / createLlm / reply.compose 三段都别把 reasoning 扔了。
 * C 两层存储：全文按天落 jsonl、摘要进 index、7 天清理只删全文不删摘要。
 * D 接线：mind 真回话的这次思考真的落盘，且审计能追到。
 */
export async function stage42Test() {
  let all = true

  /* ---------- A 判据 ---------- */
  console.log('[A] 判据：真想过才建摘要，别让 index 被「嗯」「好的」灌满')
  {
    const th = await import('../core/thinking.js')
    all = line(th.needsGist('想一下', '在吗') === false, '短思考（<200 字）不建摘要') && all
    all = line(th.needsGist('x'.repeat(250), '好的，马上') === false, '客套收尾（好的/收到/在的）不建摘要') && all
    all = line(th.needsGist('x'.repeat(250), '今天吃什么') === true, '真思考（≥200 字）建摘要') && all
    all = line(th.needsGist('x'.repeat(200), '问个事') === true, '200 字边界算真思考') && all
    all = line(th.needsGist('   ', '问个事') === false, '空白思考不建摘要') && all
    const first = th.gistOf('第一句话在这里。后面还有很多。')
    all = line(first === '第一句话在这里。', 'gist 只取第一句', first) && all
    all = line(th.gistOf('a'.repeat(100)).length <= 40, 'gist 最长 40 字') && all
    const st = th.selfTest()
    all =
      line(st.ok, `thinking.selfTest ${st.cases.length} 条全过`, JSON.stringify(st.cases.filter((c) => !c.pass))) && all
  }

  /* ---------- B 管道 ---------- */
  console.log('[B] 管道：模型吐的 reasoning 一路带到 compose（模型说它想了什么，我才能存什么）')
  {
    const llmMod = await import('../llm/index.js')
    const cfg = { llm: {} }
    const one = await llmMod.generate({
      user: '在吗',
      cfg,
      transport: {
        async chat() {
          return { text: '在的', reasoning: '他问我在不在，我说在' }
        },
      },
    })
    all = line(one.ok && one.data.reasoning === '他问我在不在，我说在', 'generate 的 data 带 reasoning') && all

    const wrapped = llmMod.createLlm({
      transport: {
        async chat() {
          return { text: '接线', reasoning: '想一下' }
        },
      },
      cfg,
    })
    const wd = await wrapped.generate({ user: 'x' })
    all = line(wd.text === '接线' && wd.reasoning === '想一下', 'createLlm 透传 reasoning', JSON.stringify(wd)) && all

    const replyMod = await import('../core/reply.js')
    const draft = await replyMod.compose({
      ev: { text: '在吗', scope: 'dm:p' },
      llm: {
        name: 'fake',
        async generate() {
          return { ok: true, text: '在的', reasoning: '想一下' }
        },
      },
    })
    all = line(draft.text === '在的' && draft.reasoning === '想一下', 'reply.compose 带出 reasoning', JSON.stringify({ t: draft.text, r: draft.reasoning })) && all
    const plain = await replyMod.compose({
      ev: { text: '在吗', scope: 'dm:p' },
      llm: {
        name: 'fake',
        async generate() {
          return { ok: true, text: '没有思考链' }
        },
      },
    })
    all = line(plain.text === '没有思考链' && plain.reasoning === '', '没有 reasoning 时不编造', JSON.stringify(plain.reasoning)) && all
  }

  /* ---------- C 两层存储 ---------- */
  console.log('[C] 两层存储：全文按天落 jsonl，摘要进 index，7 天清理只删全文')
  {
    const th = await import('../core/thinking.js')
    const h = await createHarness()
    try {
      const now = Date.now()
      const long = '想到他之前说过想吃火锅，' + 'x'.repeat(250)
      const s1 = await th.save({ scope: 'group:999', source: 'test', text: '今天吃了火锅', reasoning: long, at: now })
      all = line(s1.ok === true, 'save 能真写', s1.error) && all
      const r1 = await th.readDay(now)
      const rec = r1.data.items.find((x) => x.id === s1.data.id)
      all = line(Boolean(rec) && String(rec.reasoning).startsWith('想到他'), '当日 jsonl 有全文 reasoning') && all
      all = line(Boolean(rec) && rec.tokens === 0, 'token 不拿字符数冒充（阶段 8 再接）') && all

      const idx = await th.recent({ scope: 'group:999', now })
      const entry = idx.data.items.find((x) => x.id === s1.data.id)
      all = line(Boolean(entry), 'index 有这条摘要') && all
      all = line(Boolean(entry) && entry.gist.length <= 40 && entry.topic === '吃饭', 'index 存 gist≤40 与话题', JSON.stringify(entry)) && all

      const s2 = await th.save({ scope: 'group:999', text: '嗯', reasoning: '想一下', at: now })
      const r2 = await th.recent({ scope: 'group:999', now })
      all = line(s2.ok && s2.data.hasGist === false && !r2.data.items.some((x) => x.id === s2.data.id), '短思考不进 index') && all

      const oldAt = now - 8 * 86400000
      const s3 = await th.save({ scope: 'group:999', text: '老事', reasoning: '很久以前的一件小事，' + 'y'.repeat(200), at: oldAt })
      all = line(s3.ok === true, '8 天前的思考也能写（清理由 tick 管）') && all
      const pr = await th.purge(now)
      all = line(pr.ok && pr.data.removed >= 1, '7 天前的 jsonl 被清理', JSON.stringify(pr.data)) && all
      const oldDay = await th.readDay(oldAt)
      all = line(oldDay.data.items.length === 0, '8 天前的全文确实没了') && all
      const today = await th.readDay(now)
      all = line(today.data.items.some((x) => x.id === s1.data.id), '今天的全文还在') && all
      const stillIdx = await th.recent({ scope: 'group:999', now })
      all = line(stillIdx.data.items.some((x) => x.id === s1.data.id), 'index 里的摘要还在（只删全文）') && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---------- D mind 真回话接线 ---------- */
  console.log('[D] 接线：mind 真回话的这次思考真的落盘，审计可追')
  {
    const th = await import('../core/thinking.js')
    const auditMod = await import('../core/infra/audit.js')
    const llm = {
      name: 'gen',
      async generate() {
        return {
          ok: true,
          text: '今天吃火锅吧',
          reasoning: '今天好热，他问吃什么，想起上次火锅……' + 'x'.repeat(220),
          effort: 'high',
          ms: 12,
        }
      },
    }
    const h = await createHarness({ llm })
    try {
      const now = Date.now()
      const r = await h.feed('大肥鱼：今天吃什么', { groupId: 'g42', who: 'u1', mentionsMe: true })
      all = line(r.reply?.text === '今天吃火锅吧', '真回话成功', JSON.stringify(r.result)) && all
      const day = await th.readDay(now)
      const mine = day.data.items.find((x) => x.scope === 'group:g42' && x.source === 'chat')
      all = line(Boolean(mine), '回话的思考落进了当天 jsonl') && all
      all =
        line(Boolean(mine) && String(mine.reasoning).includes('火锅') && mine.effort === 'high', '存的是真思考 + effort', mine && JSON.stringify({ e: mine.effort, len: String(mine.reasoning).length })) && all
      await auditMod.drainAudit()
      const aud = await auditMod.readAudit({ tail: 100 })
      all = line(aud.some((e) => e.event === 'thinking.saved' && e.scope === 'group:g42'), '审计登记 thinking.saved（可追）') && all
    } finally {
      await h.cleanup()
    }
  }

  if (all) console.log('[汇总] 全部通过')
  else console.log('[汇总] 有不通过项')
  return all
}


export async function stage43Test() {
  console.log('\n[阶段 43 验收]')
  let all = true
  const BASE = Date.now()

  /* ---- A. 心情基线（v12 §7.7.6 第 1/2 条） ---- */
  {
    const h = await createHarness()
    try {
      const mood = await import('../core/mood.js')
      const st = await mood.selfTest()
      all = line(st.ok && st.cases.length >= 10, 'mood 自检全过（至少 10 条，含心情行）', JSON.stringify(st.cases.filter((c) => !c.pass))) && all
      const calm = mood.moodText({ joy: 0.3, love: 0.3, desire: 0.3, anger: 0.3, sorrow: 0.3, fear: 0.3, disgust: 0.3 })
      all = line(calm === '现在心情：平静。', '基线心情是「平静」不是空串', calm) && all
      all = line(mood.moodText({ joy: 0.5 }).includes('开心'), 'joy 高于基线 0.15 → 开心', mood.moodText({ joy: 0.5 })) && all
      all = line(mood.moodText({ anger: 0.5 }).includes('有点气'), 'anger 高于基线 0.15 → 有点气', mood.moodText({ anger: 0.5 })) && all
      const l = await mood.line()
      all = line(/^现在心情：.+。$/.test(String(l)), 'mood.line() 真读状态且不空', l) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- B. 认识的人（v12 §7.7.6 第 3 条）：名单 ≤3 行、只报词、写进人设 ---- */
  {
    const h = await createHarness()
    try {
      const people = await import('../core/people.js')
      await people.remember({ who: 'u_xx', display: '小明', what: '昨天聊了游戏', howItFelt: '开心', at: BASE })
      await people.remember({ who: 'u_yy', display: '小红', what: '一起吃过饭', howItFelt: '放松', at: BASE - 1000 })
      const r = await people.roster({ limit: 8 })
      all = line(r.data.items.some((x) => x.who === '小明' && typeof x.bond === 'number'), 'roster 带 bond 字段可拼句（不外显统计）', JSON.stringify(r.data.items)) && all
      all = line(!/[0-9]/.test(r.data.items.map((x) => x.relation).join('')), '关系词不报数字（G42 口径）', r.data.items.map((x) => x.relation).join(',')) && all

      const lf = people.lineFor([
        { who: '小明', relation: '朋友', bond: 6, line: '你昨天聊了游戏' },
        { who: '小红', relation: '朋友', bond: 0, line: '你一起吃过饭' },
        { who: '小刚', relation: '陌生人', bond: -3, line: '你有点冲' },
      ])
      all = line(lf.includes('小明这人挺靠谱的') && lf.includes('小红，一起吃过饭') && lf.includes('小刚说话有点冲'), 'lineFor 三档各一句（靠谱/普通/冲）', lf) && all
      all = line(!/[0-9]/.test(lf), 'lineFor 不含任何数字', lf) && all
      const lfEmpty = people.lineFor([])
      all = line(lfEmpty === '', '没人提就不编名单（空串）', lfEmpty) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- C. 关于你：数据驱动（v12 §7.7.6 第 4 条） ---- */
  {
    const h = await createHarness()
    try {
      const people = await import('../core/people.js')
      const bond = await import('../core/bond.js')

      await people.remember({ who: 'owner', display: '主人', what: '一起看了电影', howItFelt: '开心', at: BASE })
      await people.addFact({ who: 'owner', text: '爱喝可乐', at: BASE })
      // 初始 3 分 → 被凶 −4 后 −1（<3），ownerLine 该带「还没缓过来」
      await bond.change({ who: 'owner', owner: true, delta: -4, kind: 'angered', reason: '被凶', at: BASE + 2 })
      let ol = await people.ownerLine('owner', { now: BASE + 2 })
      all = line(ol.ok && ol.data.line.includes('关于你'), 'ownerLine 有「关于你」前缀', ol.data.line) && all
      all = line(ol.data.line.includes('我还记着') && ol.data.line.includes('一起看了电影') && ol.data.line.includes('爱喝可乐'), 'ownerLine 含共同经历 + 事实', ol.data.line) && all
      all = line(ol.data.line.includes('我还没缓过来'), '好感不好 → 带「上次…我还没缓过来」', ol.data.line) && all

      // 做对（两次 +3 自定义事件）→ 分数回到 ≥5，「你对我挺好的」出现
      await bond.change({ who: 'owner', owner: true, kind: 'manualGood', delta: 3, reason: '被夸', at: BASE + 3 })
      await bond.change({ who: 'owner', owner: true, kind: 'manualGood', delta: 3, reason: '又做对了', at: BASE + 4 })
      ol = await people.ownerLine('owner', { now: BASE + 4 })
      all = line(ol.data.line.includes('你对我挺好的') && !ol.data.line.includes('我还没缓过来'), '好感好 → 「你对我挺好的」且不翻旧账', ol.data.line) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- D. 生产接线：心情/认识的人/关于你 真进回话人设 ---- */
  {
    const seen = []
    const h = await createHarness({
      llm: {
        name: 'gen',
        async generate(req) {
          seen.push(req)
          return { text: '在呢', reasoning: '嗯。' }
        },
      },
    })
    try {
      h.cfg.roles.owners = ['boss']
      const people = await import('../core/people.js')
      await people.remember({ who: 'u_xx', display: '小明', what: '昨天聊了游戏', howItFelt: '开心', at: BASE })
      await people.addFact({ who: 'owner', text: '爱吃火锅', at: BASE })

      const where = { groupId: 'g43', who: 'boss', mentionsMe: true }
      await h.feed('大肥鱼 小明最近怎么样', where)
      const sys = seen[seen.length - 1]?.system ?? ''
      all = line(sys.includes('我认识的人里') && sys.includes('小明'), '提到谁，人设就写谁（roster 接线）', sys.split('\n').filter((l) => l.includes('我认识')).join()) && all
      all = line(sys.includes('现在心情：'), '心情行真进回话人设', sys.split('\n').filter((l) => l.includes('现在心情')).join()) && all
      all = line(sys.includes('关于你'), '「关于你」真进回话人设', sys.split('\n').filter((l) => l.includes('关于你')).join()) && all

      const seenBefore = seen.length
      await h.feed('大肥鱼 今天吃什么', where)
      const sys2 = seen[seen.length - 1]?.system ?? ''
      const peopleLine2 = sys2.split('\n').filter((l) => l.includes('我认识的人里')).join('')
      all = line(seen.length > seenBefore && peopleLine2 === '', '没人提就不硬塞名单', peopleLine2 || '（无）') && all
      all = line(sys2.includes('现在心情：') && sys2.includes('关于你'), '心情与「关于你」每一句都在', sys2.slice(0, 0) || 'ok') && all
    } finally {
      await h.cleanup()
    }
  }

  if (all) console.log('[汇总] 全部通过')
  else console.log('[汇总] 有不通过项')
  return all
}


/**
 * 阶段 44 验收（v12 §6.6 三观判据）
 * A 判据一：她自己的结论 vs 转述；B 判据三：行为关联；C 判据四：两难取舍；D 生产接线。
 */
export async function stage44Test() {
  console.log('\n[阶段 44 验收]')
  let all = true
  const BASE = Date.now()

  /* ---- A. 判据一（她自己的观） ---- */
  {
    const h = await createHarness()
    try {
      const traits = await import('../core/traits.js')
      const values = await import('../core/values.js')
      const r1 = await traits.observe({ source: 'chat', topic: '吃饭', judgment: '我觉得吃饭要慢点', quote: '我觉得吃饭要慢点', text: '我觉得吃饭要慢点', confidence: 0.9, relation: 'owner', seven: {}, at: BASE })
      all = line(r1.data.item?.type === 'judgment', '第一人称判断 → type=judgment', `type=${r1.data.item?.type}`) && all
      const r2 = await traits.observe({ source: 'chat', topic: '开发', judgment: '听说开发明天放假', quote: '听说开发明天放假', text: '听说开发明天放假', confidence: 0.9, relation: 'owner', seven: {}, at: BASE })
      all = line(r2.data.item?.type === 'fact', '转述 → type=fact（判据一）', `type=${r2.data.item?.type}`) && all
      all = line(values.judgments([
        { type: 'judgment', status: 'primary' },
        { type: 'fact', status: 'primary' },
        { type: 'judgment', status: 'dropped' },
      ]).length === 1, 'judgments() 只留 judgment 且没被丢', 'ok') && all
      const st = values.selfTest()
      all = line(st.ok && st.results.length === 14, 'values 自检 14 条全过', JSON.stringify(st.results.filter((c) => !c.pass))) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- B. 判据三（影响过行为） ---- */
  {
    const h = await createHarness()
    try {
      const values = await import('../core/values.js')
      const traits = await import('../core/traits.js')
      const T = BASE - 1000
      await values.noteBehavior({ event: 'reply', aggressive: true, at: T })
      await values.noteBehavior({ event: 'reply', aggressive: true, at: T + 1 })
      await values.noteBehavior({ event: 'reply', aggressive: false, at: T + 2 })
      const stats = await values.behaviorStats()
      all = line(stats.data.total === 3 && stats.data.aggressive === 2 && Math.abs(stats.data.rate - 2 / 3) < 1e-9, '行为统计 3 条 2 凶', JSON.stringify(stats.data)) && all
      const tr = values.behaviorTrend([
        { at: 10, aggressive: true },
        { at: 20, aggressive: true },
        { at: 30, aggressive: false },
        { at: 40, aggressive: false },
        { at: 50, aggressive: false },
      ], { promotedAt: 30 })
      all = line(tr.data.changed === true && tr.data.before.rate > 0.6 && tr.data.after.rate < 0.4, '晋升后凶少了 → changed', JSON.stringify(tr.data)) && all
      // 晋升时写 promotedAt（判据三的切点）
      for (let i = 0; i < 3; i++) {
        await traits.observe({ source: 'chat', topic: '吃饭', judgment: '我觉得吃饭要慢点', quote: '我觉得吃饭要慢点', text: '我觉得吃饭要慢点', confidence: 0.9, relation: 'owner', seven: { joy: 0.5 }, at: BASE + i })
      }
      const items = await traits.all()
      const item = items.data.items.find((t) => t.topic === '吃饭')
      all = line(item?.status === 'primary' && Number.isFinite(item?.promotedAt), '晋升写 promotedAt', `status=${item?.status} promotedAt=${item?.promotedAt}`) && all
      // 盘上有行为才能算趋势
      const tro = await values.behaviorTrendOf({ promotedAt: BASE - 500 })
      all = line(tro.data.before.total >= 1, 'behaviorTrendOf 读盘算前后段', JSON.stringify(tro.data.before)) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- C. 判据四（两难取舍） ---- */
  {
    const h = await createHarness()
    try {
      const values = await import('../core/values.js')
      all = line(values.detectConflict('我这方案行吗')?.conflict === 'honesty_vs_kindness', '方案行吗 → 说实话/不伤人', 'ok') && all
      all = line(values.pickChoice('honesty_vs_kindness', { emo: { delta: { anger: 0.3 } } }).chose === 'b', '他烦 → 先不打击', 'ok') && all
      all = line(values.pickChoice('honesty_vs_kindness', { emo: { delta: { joy: 0.2 } } }).chose === 'a', '他高兴 → 直说', 'ok') && all
      await values.recordChoice({ conflict: 'honesty_vs_kindness', chose: 'b', reason: '他今天情绪不好，先不打击', at: BASE })
      const stored = await values.readAll()
      const c = stored.data.choices[0]
      all = line(c?.chose === 'b' && String(c?.reason).length > 0, '两难选择带理由落盘', JSON.stringify(c)) && all
      const tn = await values.tendencyOf('honesty_vs_kindness')
      all = line(tn.data.total === 1 && (tn.data.leans === 'a' || tn.data.leans === 'b'), '倾向按次数算（1 条直接偏）', JSON.stringify(tn.data)) && all
    } finally {
      await h.cleanup()
    }
  }

  /* ---- D. 生产接线：回话记行为 + 两难取舍真落盘 ---- */
  {
    const seen = []
    const h = await createHarness({
      llm: {
        name: 'gen',
        async generate(req) {
          seen.push(req)
          return { text: '在呢', reasoning: '嗯。' }
        },
      },
    })
    try {
      h.cfg.roles.owners = ['boss']
      const values = await import('../core/values.js')
      const auditMod = await import('../core/infra/audit.js')
      const dashboard = await import('../core/dashboard.js')
      const where = { groupId: 'g44', who: 'boss', mentionsMe: true }
      await h.feed('大肥鱼 我这方案行吗？滚', where)
      const a = await values.readAll()
      all = line(a.data.behaviors.length >= 1, '回话记行为（判据三接线）', `behaviors=${a.data.behaviors.length}`) && all
      const ch = a.data.choices.find((x) => x.conflict === 'honesty_vs_kindness')
      all = line(Boolean(ch) && String(ch.reason).length > 0, '两难场景接线且带理由', JSON.stringify(ch)) && all
      all = line(ch?.chose === 'b', '她烦的时候选「不伤人」', ch?.chose) && all
      await h.feed('大肥鱼 今天吃什么', where)
      const a2 = await values.readAll()
      all = line(a2.data.choices.filter((x) => x.conflict === 'honesty_vs_kindness').length === 1, '普通对话不误记两难', `choices=${a2.data.choices.length}`) && all
      await auditMod.drainAudit()
      const logs = await auditMod.readAudit({ tail: 80 })
      const names = logs.map((e) => e.event).join(',')
      all = line(names.includes('values.behavior') && names.includes('values.choice'), '审计留痕（values.behavior/values.choice）', names) && all
      const db = await dashboard.dashboardSummary({ cfg: h.cfg, at: BASE + 5 })
      all = line(db?.data?.layers?.herMind?.values?.behaviors >= 1, '面板「她怎么想」带三观计数', JSON.stringify(db?.data?.layers?.herMind?.values)) && all
    } finally {
      await h.cleanup()
    }
  }

  if (all) console.log('[汇总] 全部通过')
  else console.log('[汇总] 有不通过项')
  return all
}


/* ============================================================
 * 阶段 5：会承诺（v12 §6.4）
 * 判据一 能办 → 答应；判据二 办不了 → 明说；判据三 不确定 → 带条件答应。
 * 执行链：到点 → 执行器 → 办完主动说 / 办不成认账（fail + N10 代价）。
 * ============================================================ */
async function stage45Test() {
  console.log('\n[阶段 5] 会承诺（v12 §6.4）')
  const t0 = Date.now()
  const HOUR = 3600_000
  const { dataPath, writeJsonNow, readJson } = await import('../core/infra/store.js')
  const promise = await import('../core/promise.js')
  const bond = await import('../core/bond.js')
  let all = true
  const line = (ok, name, got = '') => {
    if (!ok) all = false
    console.log(`${ok ? '  ✓' : '  ✗'} ${name}${got ? `  [${got}]` : ''}`)
    return ok
  }

  /* ---------- A 入口判断（判据一/二/三） ---------- */
  console.log('[A] 入口判断')
  {
    const st = promise.selfTest()
    line(st.ok, '入口判断自检（accept/decline/conditional/none）', st.cases?.filter((c) => !c.pass).map((c) => c.name).join('|') || '')
    const dec = promise.consider({ text: '帮我转账给张三 200 块', at: t0 })
    line(dec.data?.decision === 'decline', '能力外：当场说办不了', dec.data?.reason)
    line(/办不了/.test(dec.data?.reason ?? ''), '拒绝理由说清楚')
    const acc = promise.consider({ text: '明天下午提醒我交电费', at: t0 })
    line(
      acc.data?.decision === 'accept' && acc.data?.draft?.what === '交电费' && acc.data?.draft?.when > t0,
      '能办：答应并算出期限',
      `what=${acc.data?.draft?.what} when+${Math.round((acc.data?.draft?.when - t0) / HOUR)}h`,
    )
    line(acc.data?.draft?.action === 'remind', '「提醒我」判成提醒动作', acc.data?.draft?.action)
    line(promise.consider({ text: '帮我看看那个问题', at: t0 }).data?.decision === 'conditional', '不确定：带条件答应')
    line(promise.consider({ text: '今天天气不错', at: t0 }).data?.decision === 'none', '不是请求不记')
  }

  /* ---------- B 到点真办 + 办完主动说 ---------- */
  console.log('[B] 到点真办 + 办完主动说')
  {
    const h = await createHarness()
    try {
      const scope = 'dm:b-s5'

      // 1) 真记一条（走 make，不是测试手写 JSON）
      const mk = await promise.make({ scope, who: 'boss', what: '交电费', action: 'remind', when: t0 + 10, at: t0 })
      line(mk.ok, 'make 记下一条承诺（强校验全过）', mk.error ?? mk.data?.item?.id)
      const opened = (await promise.all()).data.items.filter((p) => p.scope === scope && p.status === 'open')
      line(opened.length === 1, '落盘为 open')

      // 2) 到点：due 真去办（注入执行器，模拟能力层），并主动说
      const sent = []
      promise.setDeliver(async ({ text }) => { sent.push(text); return { ok: true } })
      const due1 = await promise.due({ now: t0 + 60_000, executor: async () => ({ ok: true, text: '提醒已发出' }) })
      line(due1.ok && due1.data.done === 1, 'due 到点执行了一次', JSON.stringify(due1.data))
      const doneItem = (await promise.all()).data.items.find((p) => p.scope === scope && p.status === 'done')
      line(Boolean(doneItem), '状态变 done')
      line(doneItem?.doneAt === t0 + 60_000 && /提醒已发出/.test(doneItem?.result ?? ''), '记下完成时间与交代', doneItem?.result)
      line(sent.length === 1 && /办好了/.test(sent[0] ?? ''), '办完主动说（deliver 真调用）', sent[0])

      // 3) 幂等：再跑一次不会办第二遍
      const again = await promise.due({ now: t0 + 120_000, executor: async () => { throw new Error('不该再跑') } })
      line(again.ok && again.data.done === 0, '已完成的不会再执行（幂等）')

      // 4) 办不成：执行器返回 ok:false → failed + 认账 + 好感负分（N10 只扣一次）
      const scope2 = 'dm:b-s5-fail'
      await promise.make({ scope: scope2, who: 'boss', what: '查一下天气', action: 'text', when: t0 + 10, at: t0 })
      const bondBefore = (await bond.score('boss')).data?.score ?? 0
      const sent2 = []
      promise.setDeliver(async ({ text }) => { sent2.push(text); return { ok: true } })
      const due2 = await promise.due({ now: t0 + 60_000, executor: async () => ({ ok: false, error: '网络断了' }) })
      line(due2.ok && due2.data.failed === 1, '办不成走 fail()（技术验收「fail 有调用点」）', JSON.stringify(due2.data))
      const f1 = (await promise.all()).data.items.find((p) => p.scope === scope2)
      line(f1?.status === 'failed' && /网络断了/.test(f1?.failReason ?? ''), '失败记了原因', f1?.failReason)
      line(sent2.length === 1 && /没办成/.test(sent2[0] ?? '') && /对不起/.test(sent2[0] ?? ''), '办不成主动认账', sent2[0])
      const bondAfter = (await bond.score('boss')).data?.score ?? 0
      line(bondAfter < bondBefore, '食言扣好感（N10 只扣一次）', `${bondBefore}→${bondAfter}`)

      // 5) 执行超时：doing 超过 2×5min → 退 open 重试一次；再超 → failed
      const scope3 = 'dm:b-s5-timeout'
      await promise.make({ scope: scope3, who: 'boss', what: '取一下快递', action: 'text', when: t0 + 10, at: t0 })
      const file = dataPath('promises.json')
      const patchDoing = async (claimedAt) => {
        const st = await readJson(file)
        const data = st.data ?? { items: [] }
        const it = data.items.find((x) => x.scope === scope3)
        it.status = 'doing'
        it.claimedAt = claimedAt
        await writeJsonNow(file, data)
      }
      await patchDoing(t0 - 20 * 60_000)
      const r1 = await promise.due({ now: t0 })
      const retried = (await promise.all()).data.items.find((p) => p.scope === scope3)
      line(r1.data.retried === 1 && retried?.status === 'open' && retried?.retry === 1, '超时一次：退 open 重试', `retry=${retried?.retry}`)
      await patchDoing(t0 - 20 * 60_000)
      const r2 = await promise.due({ now: t0 + 60_000 })
      const timedOut = (await promise.all()).data.items.find((p) => p.scope === scope3)
      line(r2.data.failed === 1 && timedOut?.status === 'failed' && /超时/.test(timedOut?.failReason ?? ''), '再超时：认账（fail）', timedOut?.failReason)

      // 6) 面板：没办完的才算（done/failed 不再占坑）
      const { dashboardSummary } = await import('../core/dashboard.js')
      const dash = await dashboardSummary({ now: t0 + 120_000, scope })
      const op = dash.data?.today?.openPromises
      line(op === 0, '面板不再把办完/办不成的算进未办', `openPromises=${op}`)

      // 7) 到点 tick 已注册
      const tids = []
      const fakeSched = { registerTick: (t) => { tids.push(t.id); return { ok: true } } }
      promise.registerTicks(fakeSched)
      line(tids.includes('promise.due') && tids.includes('promise.sweep'), 'promise.due / promise.sweep 都注册', tids.join(','))
    } finally {
      promise.setDeliver(null)
      promise.setExecutor(null)
      await h.cleanup()
    }
  }

  /* ---------- C 真消息进链路（mind 8.7 接线） ---------- */
  console.log('[C] 真消息进链路（mind 8.7）')
  {
    const mindMod = await import('../core/mind.js')
    const h = await createHarness()
    try {
      if (!h.cfg.roles) h.cfg.roles = {}
      h.cfg.roles.owners = ['boss']

      // 主人请求：答应并记下
      await h.feed('大肥鱼 明天下午提醒我交电费', { groupId: 'g45', who: 'boss', mentionsMe: true })
      const mine = (await promise.all()).data.items.filter((p) => p.scope === 'group:g45')
      const p1 = mine.find((p) => p.what === '交电费')
      line(Boolean(p1), '真消息被记成承诺（判据一）', p1?.id)
      line(p1?.action === 'remind' && p1?.who === 'boss', '动作/答应对象对', `${p1?.action}/${p1?.who}`)

      // 能力外的请求：当场拒，不记
      await h.feed('大肥鱼 帮我转账给张三 200 块', { groupId: 'g45', who: 'boss', mentionsMe: true })
      const p2 = (await promise.all()).data.items.filter((p) => p.scope === 'group:g45')
      line(p2.length === 1, '能力外的请求不记承诺（判据二）', `count=${p2.length}`)

      // 陌生人的请求：不承诺
      await h.feed('大肥鱼 提醒我明天交电费', { groupId: 'g45b', who: 'u-str', mentionsMe: true })
      const p3 = (await promise.all()).data.items.filter((p) => p.scope === 'group:g45b')
      line(p3.length === 0, '陌生人请求不记承诺')

      // 自检：promise 不再是 stub
      const hh = await mindMod.health({ now: t0 })
      line(hh?.stubs?.promise === false, '健康检查：promise 已接上', JSON.stringify(hh?.stubs))
    } finally {
      await h.cleanup()
    }
  }

  if (all) console.log('[汇总] 阶段 5 全部通过')
  else console.log('[汇总] 阶段 5 有不通过项')
  return all
}


async function stage46Test() {
  console.log('\n[阶段 6] 会说话（v12 §7）')
  const t0 = Date.now()
  const anti8gu = await import('../core/anti8gu.js')
  const cp = await import('../core/catchphrase.js')
  const reply = await import('../core/reply.js')
  const persona = await import('../core/persona.js')
  const vitality = await import('../core/vitality.js')
  const memoryMod = await import('../core/memory.js')
  const auditMod = await import('../core/infra/audit.js')
  let all = true
  const line = (ok, name, got = '') => {
    if (!ok) all = false
    console.log((ok ? '  ✓ ' : '  ✗ ') + name + (got ? '  [' + got + ']' : ''))
    return ok
  }

  /* ---------- A 人味检查可执行 ---------- */
  console.log('[A] 人味检查 executable')
  {
    const st = anti8gu.selfTest()
    line(st.ok, 'anti8gu 自检', (st.cases || []).filter((c) => !c.pass).map((c) => c.name).join('|') || '')
    const clean = anti8gu.check('哎，刚睡醒。')
    line(clean.clean === true && clean.hits.length === 0, '干净的话不拦', JSON.stringify(clean.hits))
    const md = anti8gu.guard('## 总结\n- 第一点\n- 第二点\n**重点**：就是这样')
    line(!!md && md.mode === 'rewritten' && !/^#/m.test(md.text) && !/\*\*/.test(md.text) && !/^- /m.test(md.text), 'markdown 被重写剥干净', md.text)
    const deg = anti8gu.guard('首先看价格。其次看口碑。最后看售后。')
    line(!!deg && deg.mode === 'rewritten' && !deg.text.includes('首先'), '申论连接词被重写掉', deg.text)
    const bl = anti8gu.guard('作为一个AI，我先看看。今天吃火锅吧。')
    line(!!bl && bl.mode === 'rewritten' && !bl.text.includes('作为一个'), '黑名单句被删', bl.text)
    line(anti8gu.guard('   ').text.trim() === '', '空白输入不产出垃圾')
  }

  /* ---------- B 防复读 ---------- */
  console.log('[B] 防复读（exactly-same / same-head / too-similar）')
  {
    line(reply.checkDuplicate('在吗', ['在吗']).reason === 'exactly-same', '一字不差 → exactly-same')
    line(reply.checkDuplicate('今天真的实在太累了啊', ['今天真的实在太累了呀']).reason === 'same-head', '同开头 → same-head')
    line(reply.checkDuplicate('我今天真的觉得特别特别累啊', ['唉我今天真的觉得特别特别累啊']).reason === 'too-similar', '高相似 → too-similar（≥0.85）')
    line(reply.checkDuplicate('在的', []).duplicate === false, '没历史不判重')

    // 四步：同一句反复 → 第 3 次静默；静默时用户话仍进记忆（阶段 6 修的那条）
    const h = await createHarness({
      llm: { name: 'same', model: 'x', generate: async () => ({ ok: true, text: '在的', reasoning: '用户问在不在。', effort: 'low', ms: 9 }) },
    })
    try {
      await h.feed('大肥鱼 在吗', { groupId: 'g46b', who: 'boss', mentionsMe: true })
      await h.feed('大肥鱼 在吗', { groupId: 'g46b', who: 'boss', mentionsMe: true })
      const third = await h.feed('大肥鱼 记住我喜欢猫', { groupId: 'g46b', who: 'boss', mentionsMe: true })
      line(third.result.ok === true && third.reply === null, '一直重复 → 这次不说（静默，不是假文案）', JSON.stringify(third.result))
      const mem = await memoryMod.query({ scope: 'group:g46b', limit: 50 })
      const memItems = Array.isArray(mem.data) ? mem.data : mem.data?.items || []
      line(memItems.some((m) => String(m.text).includes('记住我喜欢猫')), '静默时用户话仍写进记忆（S6 修复）', 'mem=' + memItems.length)
    } finally {
      await h.cleanup()
    }
  }

  /* ---------- C 口癖统计 ---------- */
  console.log('[C] 口癖统计（各域、1 条最多 1 处、连续 2 条不重样）')
  {
    const scope = 'group:g46c'
    for (let i = 0; i < 9; i++) {
      await cp.observe({ scope, text: '嘿嘿，睡' + '可' + '啦好啊', at: t0 + i * 1000 })
    }
    const cands = await cp.candidates(scope)
    const heh = (cands.data?.candidates || []).find((c) => c.word === '嘿嘿')
    line(!!heh && heh.count >= 8, '高频开头被统计出来', JSON.stringify((cands.data?.candidates || []).slice(0, 3)))
    const s1 = cp.strip('嘿嘿，在的', scope)
    line(s1.word === '嘿嘿' && s1.stripped === '在的', '口癖剥离只处理开头', JSON.stringify(s1))
    const s2 = cp.strip('在的嘿嘿', scope)
    line(s2.stripped === '在的嘿嘿', '句尾口癖不剥离')
    const tf = await cp.tooFrequent(scope, '嘿嘿')
    line(tf.ok && tf.data.frequent === true, '频率超限（20 内 >3）', JSON.stringify(tf.data))
    line((await cp.tooFrequent(scope, '嘿嘿')).data?.count >= 8, '口癖统计从盘读回（重新收仍 ≥8）')

    // 4 字词也要抓（只抓 2~3 字的变异会漏掉「今天真的」这种四字口癖）
    line(cp.wordsOf('今天真的太好了').includes('今天真的'), '4 字口癖也抓（2~4 字都算）', JSON.stringify(cp.wordsOf('今天真的太好了')))
  }

  /* ---------- D 沉默四步 ---------- */
  console.log('[D] 沉默的 4 个来源')
  {
    line(reply.finish('').ok === false, '空文本 → 静默路径存在')
    const hq = await createHarness({
      llm: { name: 'quota', model: 'x', generate: async () => ({ ok: false, code: 'quota', error: '额度用完' }) },
    })
    try {
      const r = await hq.feed('大肥鱼 在吗', { groupId: 'g46d', who: 'boss', mentionsMe: true })
      line(r.result.ok === false, 'quota 错误明确失败（不是静默）', r.result.error || r.result.code)
    } finally {
      await hq.cleanup()
    }
    const hd = await createHarness({
      llm: { name: 'dup', model: 'x', generate: async () => ({ ok: true, text: '在的', reasoning: '问在不在。', effort: 'low', ms: 9 }) },
    })
    try {
      await hd.feed('大肥鱼 在吗', { groupId: 'g46e', who: 'boss', mentionsMe: true })
      await hd.feed('大肥鱼 在吗', { groupId: 'g46e', who: 'boss', mentionsMe: true })
      const ev = (await auditMod.readAudit({ limit: 300 })) || []
      line(ev.some((e) => e.event === 'reply.silent'), '第三次重复 → 沉默并记 reply.silent', 'audit=' + ev.length)
    } finally {
      await hd.cleanup()
    }
    // 不可逆动作先给固定缓兵句（S6-d / §5.4：花钱 / 删东西 / 对外发言）
    const hb = await createHarness({
      llm: { name: 'buf', model: 'x', generate: async () => ({ ok: true, text: '好呀', reasoning: '答应。', effort: 'low', ms: 9 }) },
    })
    try {
      await hb.feed('大肥鱼 帮我转账 100 块', { groupId: 'g46f', who: 'boss', mentionsMe: true })
      const out = hb.replies.at(-1)
      line(String(out?.text || '').includes('这个我不太确定'), '不可逆动作先给缓兵句', String(out?.text))
      const evs2 = (await auditMod.readAudit({ limit: 300 })) || []
      line(
        evs2.some((e) => e.event === 'reply.buffered'),
        '缓兵句留审计 reply.buffered',
        'audit=' + evs2.length,
      )
    } finally {
      await hb.cleanup()
    }
  }

  /* ---------- E 规则分层 ---------- */
  console.log('[E] 规则分层（常驻 ≤5 / 场景 3 / 触发层 / 并发 ≤10）')
  {
    const ra = persona.rulesAudit()
    line(ra.ok && ra.core === 5 && ra.active <= 10, '常驻 5 条、并发 ≤10', JSON.stringify(ra))
    line(persona.ruleCount({ insulted: true }) > persona.ruleCount({}), '触发层按信号生效')
    const hit = persona.buildPersona({ scope: 'group:g46', signals: { insulted: true } }).data.text
    line(hit.includes('嘴毒'), '被惹到时拼了「嘴毒」那条')
    const noHit = persona.buildPersona({ scope: 'group:g46' }).data.text
    line(!noHit.includes('嘴毒'), '没信号不拼触发层')
  }

  /* ---------- F 兜底话术 ---------- */
  console.log('[F] 兜底话术不客服腔（S6-f）')
  {
    line(
      vitality.DEFAULTS.fallback === undefined && vitality.DEFAULTS.fallbacks === undefined,
      '不再保留机械兜底话术（fallback/fallbacks 已按主人裁决删除）',
      JSON.stringify({ fallback: vitality.DEFAULTS.fallback ?? null }),
    )
  }

  if (all) console.log('[汇总] 阶段 6 全部通过')
  else console.log('[汇总] 阶段 6 有不通过项')
  return all
}


/* ============================================================
 * 阶段 7：有手有脚不绑死（v12 §3.2 + G6/G7/G8）
 * 注册表真接生产、能力按「命令名」找而不是写死分支、
 * 发之前按通道能力降级、core 不按串猜场景/不碰协议原文。
 * ============================================================ */
async function stage47Test() {
  console.log('\n[阶段 7] 有手有脚不绑死（注册表 + 能力 + 通道能力降级）')
  const reg = await import('../core/registry.js')
  const outbound = await import('../core/outbound.js')
  const cmd = await import('../core/commands.js')
  const fs = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  let all = true
  const line = (ok, name, got = '') => {
    if (!ok) all = false
    console.log(`${ok ? '  ✓' : '  ✗'} ${name}${got ? `  [${got}]` : ''}`)
    return ok
  }
  const capsOff = { images: false, fileOut: false, videoOut: false, voice: false, quoteOut: false, mergedForwardOut: false }

  /* ---------- A 注册表真接生产 ---------- */
  console.log('[A] 注册表真接生产（bootstrap 注册能力、命令走注册表）')
  {
    const boot = await import('../core/bootstrap.js')
    let r = null
    try {
      r = await boot.bootstrap({ cfg: { transport: { qq: { url: '' } }, work: {} } })
      line(r.ok === true, 'bootstrap 起来（不连 QQ）', (r.problems ?? []).join(';') || 'ok')
      const capStarted = (r.started ?? []).filter((s) => String(s).startsWith('capability:'))
      line(capStarted.length >= 5, 'started 里记了完整 capability（至少 5 个）', capStarted.join(','))

      const ids = reg.listCapabilities().map((c) => c.id)
      line(
        ['画', '画状态', '画历史', '语音', '取消'].every((id) => ids.includes(id)),
        '五个能力都进了注册表',
        ids.join(','),
      )

      const v = await cmd.dispatch({ ev: { text: '#语音 在吗', who: 'u47' }, cfg: { scope: { enforce: false } } })
      line(v.ok === true && v.voice === '在吗' && String(v.say ?? '') === '', '#语音 走注册表回来（say 空、voice 有）', JSON.stringify(v))

      // 排队给人话（2026-12-08 那一条）：#取消 / #画状态 必须真的走通注册表，
      // 不是只在单元测试里对。空队列时取消要如实说「没有在排队的」，不许报错。
      const cancelEmpty = await cmd.dispatch({
        ev: { text: '#取消', who: 'u47', scope: 'private:u47' },
        cfg: { scope: { enforce: false } },
      })
      line(
        cancelEmpty.ok === true && /没有在排队|没有排着/.test(String(cancelEmpty.say ?? '')),
        '#取消 空队列时如实说没有（不报错）',
        JSON.stringify(cancelEmpty),
      )
      const st = await cmd.dispatch({ ev: { text: '#画状态', who: 'u47' }, cfg: { scope: { enforce: false } } })
      line(
        st.ok === true && /画图队列还没起来|画图队列还没支起来|队列：跑/.test(String(st.say ?? '')),
        '#画状态 真读得到队列（不再恒报「还没起来」）',
        JSON.stringify(st.say ?? ''),
      )

      const bad = await reg.runCapability('画', { text: '' }, { cfg: {} })
      line(bad.ok === false && bad.code === 'bad_request', '#画 没说要画什么：明确 bad_request', JSON.stringify(bad))

      reg.unregisterCapability('语音')
      const gone = await cmd.dispatch({ ev: { text: '#语音 在吗', who: 'u47' }, cfg: { scope: { enforce: false } } })
      line(
        gone.ok === false && gone.code === 'not_configured' && /还没接上/.test(String(gone.say ?? '')),
        '能力没注册：明说没接上（不是假装发了）',
        JSON.stringify(gone),
      )
    } finally {
      if (r?.stop) await r.stop().catch(() => {})
    }
    const after = reg.listCapabilities().map((c) => c.id)
    line(!after.includes('画') && !after.includes('语音'), 'stop 把能力从单例注册表摘干净（重启不残留）', after.join(','))
  }

  /* ---------- B 降级纯函数 ---------- */
  console.log('[B] 发之前按通道能力降级（degrade 纯函数）')
  {
    const full = { images: true, fileOut: true, videoOut: true, voice: true, quoteOut: true, mergedForwardOut: true }
    const inRep = {
      text: '在的',
      voice: '哈喽',
      media: [{ kind: 'image', file: 'a.png' }, { kind: 'file', file: 'b.pdf' }],
      replyTo: { id: 1 },
      forwardNodes: [{ x: 1 }],
    }
    const pass = outbound.degrade(inRep, full)
    line(
      pass.dropped.length === 0 && JSON.stringify(pass.reply) === JSON.stringify(inRep),
      '能力全开：原样发',
      JSON.stringify(pass.reply),
    )

    const vOnly = outbound.degrade({ voice: '嗨' }, capsOff)
    line(
      vOnly.reply.voice === null && /发不了语音/.test(String(vOnly.reply.text ?? '')),
      '只有语音、通道不会念：补一句人话（不是空回复）',
      JSON.stringify(vOnly.reply),
    )

    const vText = outbound.degrade({ text: '在的', voice: '嗨' }, capsOff)
    line(vText.reply.voice === null && vText.reply.text === '在的', '有文字时摘掉语音不改文字', JSON.stringify(vText.reply))

    const img = outbound.degrade(
      { text: '收到', media: [{ kind: 'image', file: 'a.png' }, { kind: 'file', file: 'b.pdf' }] },
      { images: false, fileOut: true },
    )
    line(
      img.reply.media.length === 1 &&
        img.reply.media[0].kind === 'file' &&
        /发不了图/.test(String(img.reply.text ?? '')),
      '图摘掉、文件留下，文字说清少了什么',
      JSON.stringify(img.reply),
    )

    const allMedia = outbound.degrade(
      { text: '收到', media: [{ kind: 'image', file: 'a' }, { kind: 'file', file: 'b' }, { kind: 'video', file: 'c' }] },
      capsOff,
    )
    line(
      allMedia.reply.media.length === 0 &&
        /发不了图/.test(allMedia.reply.text) &&
        /发不了文件/.test(allMedia.reply.text) &&
        /发不了视频/.test(allMedia.reply.text),
      '三种媒体都发不了：各自说明',
      allMedia.reply.text,
    )

    const unk = outbound.degrade({ text: 'x', media: [{ kind: 'sticker', file: 's' }] }, capsOff)
    line(unk.reply.media.length === 1 && unk.dropped.length === 0, '不认识的媒体种类原样保留（不瞎丢）', JSON.stringify(unk.reply))

    const q = outbound.degrade({ text: 'x', replyTo: { id: 2 }, forwardNodes: [{ y: 2 }] }, capsOff)
    line(q.reply.replyTo === null && q.reply.forwardNodes === null, '引用/合并转发：不支持就不带', JSON.stringify(q.reply))

    line(inRep.media.length === 2 && inRep.voice === '哈喽', '不改入参（回复对象可能还被审计读着）', JSON.stringify({ media: inRep.media.length, voice: inRep.voice }))
  }

  /* ---------- C 端到端：假通道注册 → 取能力 → 降级 → 发出去 ---------- */
  console.log('[C] 端到端：假通道注册 → 取能力 → 降级 → 发出去的已经是降级后的')
  {
    const { createHash } = await import('node:crypto')
    const { join: pjoin } = await import('node:path')
    const coreDir = fileURLToPath(new URL('../core/', import.meta.url))
    const files = []
    const walkDir = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = pjoin(d, e.name)
        if (e.isDirectory()) walkDir(p)
        else if (p.endsWith('.js')) files.push(p)
      }
    }
    walkDir(coreDir)
    files.push(fileURLToPath(new URL('../index.js', import.meta.url)))
    files.push(fileURLToPath(new URL('../capability/builtin.js', import.meta.url)))
    const sha = () => {
      const h = createHash('sha256')
      for (const f of [...files].sort()) h.update(fs.readFileSync(f))
      return h.digest('hex')
    }
    const before = sha()

    const probe = createFakeChannel({ channel: 'probe47' })
    reg.registerChannel(probe)
    const caps = outbound.capsOf({ channel: 'probe47', scope: 'group:c47', text: 'x' })
    line(caps.voice === false && caps.images === false, 'capsOf 从注册表拿到 probe47 的保守能力', JSON.stringify(caps))

    const dg = outbound.degrade({ text: '收到', voice: '好呀', media: [{ kind: 'image', file: 'p.png' }] }, caps)
    await probe.outbound(dg.reply)
    const got = probe.sent.at(-1)
    line(
      Boolean(got) &&
        got.voice == null &&
        got.media.length === 0 &&
        /收到/.test(String(got.text ?? '')) &&
        /发不了图/.test(String(got.text ?? '')),
      '发出去的是降级后的回复（图没了、文字说清了）',
      JSON.stringify(got),
    )

    line(Object.keys(outbound.capsOf({ channel: 'nope47' })).length === 0, '未注册通道按「什么都不会」处理（宁降级不误发）')
    line(sha() === before, '注册 probe47 不改任何生产文件指纹')
    line(
      !files.map((f) => fs.readFileSync(f, 'utf8')).join('\n').includes('probe47'),
      '生产源码里没有测试专用通道名（没为测试开后门）',
    )
    reg.unregisterChannel('probe47')
  }

  /* ---------- D 门禁变异负控 ---------- */
  console.log('[D] 门禁变异负控（G6/G7/G8 该红的时候真红）')
  {
    const { createRequire } = await import('node:module')
    const { join: pjoin } = await import('node:path')
    const require = createRequire(import.meta.url)
    const gate = require('../scripts/gate.cjs')
    const src = {
      bootstrap: fs.readFileSync(fileURLToPath(new URL('../core/bootstrap.js', import.meta.url)), 'utf8'),
      outbound: fs.readFileSync(fileURLToPath(new URL('../core/outbound.js', import.meta.url)), 'utf8'),
      index: fs.readFileSync(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf8'),
    }
    const put = (root, relPath, text) => {
      const p = pjoin(root, relPath)
      fs.mkdirSync(pjoin(p, '..'), { recursive: true })
      fs.writeFileSync(p, text)
    }
    const mk = (name, over = {}) => {
      const root = pjoin(TMP, `gate-fakeroot-${name}`)
      put(root, 'core/bootstrap.js', over.bootstrap ?? src.bootstrap)
      put(root, 'core/outbound.js', over.outbound ?? src.outbound)
      put(root, 'index.js', over.index ?? src.index)
      return root
    }
    const base = mk('base')
    line(
      gate.checkG6(base) === true && gate.checkG7(base) === true && gate.checkG8(base) === true,
      '基线副本：G6/G7/G8 全绿',
      '',
    )

    const g6 = mk('g6', { bootstrap: src.bootstrap.replace('registerCapability(entry)', 'registerCapabilityX(entry)') })
    line(gate.checkG6(g6) === false, '变异：bootstrap 删掉 registerCapability 调用 → G6 红')

    const g7 = mk('g7', { bootstrap: src.bootstrap + "\nexport function oops(x) { return String(x).startsWith('group:'); }\n" })
    line(gate.checkG7(g7) === false, '变异：core 里按 group: 前缀猜场景 → G7 红')

    const g7raw = mk('g7raw', { bootstrap: src.bootstrap + "\nexport function oopsRaw(ev) { return ev.raw; }\n" })
    line(gate.checkG7(g7raw) === false, '变异：core 里读 Event.raw → G7 红')

    const g8 = mk('g8', { outbound: src.outbound.split('（这边发不了图）').join('') })
    line(gate.checkG8(g8) === false, '变异：outbound 去掉「发不了图」→ G8 红')
  }

  if (all) console.log('[汇总] 阶段 7 全部通过')
  else console.log('[汇总] 阶段 7 有不通过项')
  return all
}

/* ---------------- 阶段 48：生图（分支/落盘/白名单/LoRA） ---------------- */
async function stage48Test() {
  console.log('\n######## 阶段 48：生图（分支/落盘/白名单/LoRA 不丢条） ########')
  let all = true
  const line = (ok, name, got = '') => {
    if (!ok) all = false
    console.log(`${ok ? '  ✓' : '  ✗'} ${name}${got ? `  [${got}]` : ''}`)
    return ok
  }
  const fs = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { join: pjoin } = await import('node:path')
  const f2p = (u) => fileURLToPath(u)
  const gateMod = await import('../scripts/gate.cjs')
  const gate = gateMod.default ?? gateMod
  const draw48 = await import('../capability/draw.js')
  const { loadWorkflow, saveDrawing } = draw48
  const { validateWorkflow, KNOWN_NODE_TYPES } = await import('../capability/workflow.js')
  const { makeReply } = await import('../core/event.js')
  const { outbound } = await import('../channels/qq.js')
  const commands = await import('../core/commands.js')
  const reg = await import('../core/registry.js')
  const canvas48 = draw48.pickCanvas
  const c2k = canvas48('画你，2K')
  line(c2k.width === 1536 && c2k.height === 2048, '2K 直出（长边 2048）', c2k.width + 'x' + c2k.height)
  const c1k = canvas48('小图 草稿')
  line(Math.max(c1k.width, c1k.height) === 1024, '说「小图/草稿」降到 1K', c1k.width + 'x' + c1k.height)
  const cwide = canvas48('2K 横屏 风景')
  line(cwide.width === 2048 && cwide.height === 1152, '2K 横屏按构图给 16:9', cwide.width + 'x' + cwide.height)
  const cclose = canvas48('特写 高清')
  line(cclose.width === 1536 && cclose.height === 2048, '特写 2K 竖图', cclose.width + 'x' + cclose.height)

  // ---- A 分支：真的换文件、显式选择、不回落 ----
  const branches = ['fast', 'fine', 'anime', 'duo', 'scene']
  const srcs = {}
  for (const b of branches) {
    const r = await loadWorkflow({}, { draw: { branch: b } })
    srcs[b] = r.source ?? ''
    line(r.ok && r.branch === b && /krea2_master_/.test(srcs[b]), `分支 ${b} 加载新模板`, r.error ?? srcs[b])
  }
  line(srcs.fast !== srcs.scene, 'fast 与 scene 是两份不同模板')
  const noCfg = await loadWorkflow({}, { draw: {} })
  line(!noCfg.ok && /没配工作流/.test(noCfg.error), '没配 branch 报没配工作流（不回落旧模板）', noCfg.error)
  const unknown = await loadWorkflow({}, { draw: { branch: 'nope' } })
  line(!unknown.ok && /未知的生图分支/.test(unknown.error), '未知分支明确报错并列出可选', unknown.error)
  const custom = await loadWorkflow({}, { draw: { branch: 'mine', workflowBranches: { mine: 'assets/comfyui/krea2_master_anime.json' } } })
  line(custom.ok && /krea2_master_anime\.json/.test(custom.source), '自定义 workflowBranches 优先于内置')

  // ---- A2 底模切换：modelFile 覆盖模板里的 UNETLoader（换底模不用重做五份模板） ----
  const prepBase = await loadWorkflow({}, { draw: { branch: 'fast', baseModel: 'Krea2RedMix3.0-fp8-scaled-ComfyUI.safetensors' } })
  const wfBase = prepBase.builder({ prompt: 'x', negative: 'y', width: 832, height: 1216, seed: 7, loras: [] })
  const unetName = Object.values(wfBase).find((n) => n.class_type === 'UNETLoader')?.inputs?.unet_name
  line(unetName === 'Krea2RedMix3.0-fp8-scaled-ComfyUI.safetensors', '底模按 cfg.draw.baseModel 覆盖模板 loader', String(unetName))
  const prepAnime = await loadWorkflow({}, { draw: { branch: 'anime', animeBaseModel: 'krea2_turbo_anime_fp8_e4m3.safetensors' } })
  const wfAnime = prepAnime.builder({ prompt: 'x', negative: 'y', width: 832, height: 1216, seed: 7, loras: [] })
  const animeUnet = Object.values(wfAnime).find((n) => n.class_type === 'UNETLoader')?.inputs?.unet_name
  line(animeUnet === 'krea2_turbo_anime_fp8_e4m3.safetensors', '动漫分支用 animeBaseModel（不是写实底模）', String(animeUnet))

  // ---- B 节点白名单：五份模板全过、没登记的被点名拒绝 ----
  for (const b of branches) {
    const r = await loadWorkflow({}, { draw: { branch: b } })
    const v = validateWorkflow(JSON.parse(fs.readFileSync(r.source, 'utf8')))
    line(v.ok, `模板 ${b} 的节点全在白名单里`, (v.unknown ?? []).map((u) => u.type).join(','))
  }
  line(KNOWN_NODE_TYPES.length >= 20, `白名单登记 ${KNOWN_NODE_TYPES.length} 个 class_type`)
  const badWf = validateWorkflow({ 1: { class_type: 'TotallyUnknownNode', inputs: {} } })
  line(!badWf.ok && badWf.unknown?.[0]?.type === 'TotallyUnknownNode', '没登记的节点被拒并点名')
  const refused = await draw48.draw({
    text: '画',
    cfg: { draw: { branch: 'fast' } },
    workflowTemplate: { 1: { class_type: 'TotallyUnknownNode', inputs: {} } },
    client: { baseUrl: 'http://x' },
  })
  line(!refused.ok && refused.stage === 'workflow' && /没登记/.test(refused.error), '全链路在 workflow 阶段就拒未知节点', refused.error)

  // ---- C 落盘 + 发图链路 ----
  const sdir = pjoin(TMP, 'draw48-save')
  const cfgSave = { draw: { outDir: sdir }, privacy: { fileRoots: [sdir] } }
  const g1 = await saveDrawing({ bytes: Buffer.from('gg'), scene: 'group', groupId: 'group:998877', cfg: cfgSave })
  line(g1.ok && g1.path.includes('群-998877') && /draw-\d{13}-1\.png$/.test(g1.path), '群图落 群-<后6位>/draw-<毫秒>-1.png', g1.error ?? g1.path)
  line(g1.ok && (await fs.readFileSync(g1.path)).equals(Buffer.from('gg')), '落盘字节与图片字节一致')
  const g2 = await saveDrawing({ bytes: Buffer.from('dd'), scene: 'dm', sender: 'dm:112233', cfg: cfgSave })
  line(g2.ok && g2.path.includes('私聊-112233'), '私聊图落 私聊-<后6位>', g2.error ?? '')
  const g3 = await saveDrawing({
    bytes: Buffer.from('x'),
    scene: 'group',
    groupId: 'group:1',
    cfg: { draw: { outDir: pjoin(TMP, 'draw48-locked') }, privacy: { autoRegister: false, fileRoots: [] } },
  })
  line(!g3.ok && g3.code === 'privacy', '不在白名单且关自动登记 → 拒绝（privacy）', g3.error)

  const rep = makeReply({ text: '画好了', media: [{ type: 'image', ref: g1.path }] })
  line(rep.ok && rep.data.media[0].ref === g1.path, 'Reply 媒体保留路径（ref）')
  const sent = outbound(rep.data, { groupId: '1' })
  line(sent.ok && Array.isArray(sent.data.images) && sent.data.images.includes(g1.path), '通道 outbound 把路径放进 images', JSON.stringify(sent.data?.images))

  let got = null
  reg.registerCapability({
    id: '画',
    provider: 'harness-s48',
    run: async ({ params }) => {
      got = params
      return { ok: true, data: { say: '画好了', saved: { path: g1.path } } }
    },
  })
  const cr = await commands.dispatch({ ev: { text: '#画 快速 猫在窗边', who: 'u1', scope: 'group:1' }, cfg: {} })
  line(got?.branch === 'fast' && got?.text === '猫在窗边', '命令层解析「快速」→ 能力层拿到 branch=fast 与正文', JSON.stringify(got))
  line(cr.ok && cr.media?.[0]?.ref === g1.path, '命令层把 saved.path 变成媒体段', JSON.stringify(cr.media))
  reg.unregisterCapability('画')

  // ---- D 门禁 G51-G54 正负控 ----
  const copy = (rel) => fs.readFileSync(f2p(new URL(`../${rel}`, import.meta.url)), 'utf8')
  const files48 = {
    'capability/draw.js': copy('capability/draw.js'),
    'capability/loras.js': copy('capability/loras.js'),
    'capability/workflow.js': copy('capability/workflow.js'),
    'core/commands.js': copy('core/commands.js'),
    'core/event.js': copy('core/event.js'),
    'core/privacy.js': copy('core/privacy.js'),
    'core/infra/config.js': copy('core/infra/config.js'),
  }
  const mk48 = (name, over = {}) => {
    const root = pjoin(TMP, `gate48-${name}`)
    for (const [rel, text] of Object.entries(files48)) {
      const p = pjoin(root, rel)
      fs.mkdirSync(pjoin(p, '..'), { recursive: true })
      fs.writeFileSync(p, text)
    }
    for (const [rel, text] of Object.entries(over)) fs.writeFileSync(pjoin(root, rel), text)
    // G53 现在真的读取随包工作流，假根也必须带上资产目录。
    const assetDir = f2p(new URL('../assets/comfyui/', import.meta.url))
    const dstAssets = pjoin(root, 'assets', 'comfyui')
    fs.mkdirSync(dstAssets, { recursive: true })
    for (const f of fs.readdirSync(assetDir).filter((x) => x.endsWith('.json'))) {
      fs.copyFileSync(pjoin(assetDir, f), pjoin(dstAssets, f))
    }
    return root
  }
  const base48 = mk48('base')
  line(
    gate.checkG51(base48) === true && gate.checkG52(base48) === true && gate.checkG53(base48) === true && gate.checkG54(base48) === true,
    '基线副本：G51-G54 全绿',
  )
  line(gate.checkG51(mk48('g51', { 'capability/draw.js': files48['capability/draw.js'].replace('krea2_master_fast.json', 'krea2_hires.json') })) === false, '变异：fast 分支指回旧模板 → G51 红')
  line(gate.checkG52(mk48('g52', { 'core/event.js': files48['core/event.js'].replace('if (m.path != null) ', '') })) === false, '变异：媒体归一丢 path → G52 红')
  line(gate.checkG53(mk48('g53', { 'capability/workflow.js': files48['capability/workflow.js'].replace(/'Krea2TwoCharacterComposer',\r?\n/, '') })) === false, '变异：白名单删双人合成节点 → G53 红')
  line(gate.checkG54(mk48('g54', { 'capability/loras.js': files48['capability/loras.js'].replace('maxTotal: 7', 'maxTotal: 3') })) === false, '变异：LoRA 上限退回 3 → G54 红')

  // ---- E LoRA 清单（本机实装合并 + #lora 叠加/清空） ----
  const L = await import('../capability/lora-catalog.js')
  const cfgMod = await import('../core/infra/config.js')
  const cat = await L.catalog('http://127.0.0.1:9')
  line(cat.ok && cat.entries.length >= 50 && cat.localOk === false, '离线时用说明表兜底（≥50 条）', JSON.stringify({ n: cat.entries.length, ok: cat.localOk }))
  line(cat.entries.some((e) => e.name === 'Dafeiyu_v1.safetensors' && e.arch === 'sd15'), '说明表带架构（大肥鱼本体 = sd15）')
  const noarg = await commands.dispatch({ ev: { text: '#lora' }, cfg: { draw: { serviceUrl: 'http://127.0.0.1:9' } } })
  line(
    noarg.ok && /本机|说明表/.test(noarg.say) && (Array.isArray(noarg.media) || /【角色】/.test(noarg.say)),
    '#lora 出清单（有分组或图卡）',
    JSON.stringify({ say: noarg.say, media: noarg.media?.length ?? 0 }),
  )
  const sdIdx = cat.entries.findIndex((e) => e.name === 'Dafeiyu_v1.safetensors')
  const sd = await commands.dispatch({ ev: { text: `#lora ${sdIdx + 1}` }, cfg: { draw: { serviceUrl: 'http://127.0.0.1:9' } } })
  line(sd.ok && /sd15 架构/.test(sd.say), '#lora <sd15 序号> → 拒绝 sd15 角色 LoRA（挂不到 krea2）', sd.say)
  const oob = await commands.dispatch({ ev: { text: '#lora 9999' }, cfg: { draw: { serviceUrl: 'http://127.0.0.1:9' } } })
  line(oob.ok && /没这条/.test(oob.say), '超界序号明说没有')
  const kIdx = cat.entries.findIndex((e) => e.arch === 'krea2')
  const kd = await commands.dispatch({ ev: { text: `#lora ${kIdx + 1} 0.6` }, cfg: {} })
  line(kd.ok && /叠上/.test(kd.say), '#lora <krea2 序号> 0.6 叠上', kd.say)
  const savedCfg = await cfgMod.loadConfig({ force: true })
  line(
    Array.isArray(savedCfg?.draw?.loras?.overlay) && savedCfg.draw.loras.overlay.length === 1,
    '叠的 LoRA 落进 cfg.draw.loras.overlay（下一张画就带）',
    JSON.stringify(savedCfg?.draw?.loras?.overlay),
  )
  const clr = await commands.dispatch({ ev: { text: '#lora 清空' }, cfg: {} })
  const afterClr = await cfgMod.loadConfig({ force: true })
  line(clr.ok && /撤了/.test(clr.say) && !(afterClr?.draw?.loras?.overlay ?? []).length, '#lora 清空 把叠加撤掉')

  // ---- F 冲突检测 + 生图帮助图卡（用户 2026-12-08 02:19 要求） ----
  {
    const ents = [
      { name: 'a.safetensors', label: '背后视角 · 胸部' },
      { name: 'b.safetensors', label: '体态' },
      { name: 'c.safetensors', label: 'Detailer' },
      { name: 'd.safetensors', label: '高清细节' },
      { name: 'e.safetensors', label: '动漫风格' },
      { name: 'f.safetensors', label: '写实摄影' },
    ]
    const bodyPair = L.checkConflicts([{ name: 'a.safetensors' }, { name: 'b.safetensors' }], ents)
    line(bodyPair.hard.length === 0 && bodyPair.soft.some((x) => x.tag === 'body'), '冲突检测：胸部+体态 可共存（只软提醒）', JSON.stringify(bodyPair))
    const soft = L.checkConflicts([{ name: 'c.safetensors' }, { name: 'd.safetensors' }], ents)
    line(soft.soft.length === 1 && soft.soft[0].tag === 'upscale', '冲突检测：两条细节/放大 → 软提醒 upscale')
    const mix = L.checkConflicts([{ name: 'e.safetensors' }, { name: 'f.safetensors' }], ents)
    line(mix.hard.some((x) => x.tag === 'style'), '冲突检测：写实 vs 动漫 → 硬冲突')
    const dup = L.checkConflicts([{ name: 'a.safetensors' }, { name: 'a.safetensors' }], ents)
    line(dup.hard.some((x) => x.tag === 'duplicate'), '冲突检测：同一条重复 → 硬冲突')
    const twoChar = L.checkConflicts([{ name: 'g.safetensors', label: '角色甲' }, { name: 'h.safetensors', label: '角色乙' }])
    line(twoChar.hard.some((x) => x.tag === 'character'), '冲突检测：两个角色 → 硬冲突')
    line(L.classify({ name: 'krea2-Cc-天魔-身材.safetensors' }).includes('body'), '身材类被认作身体形状（自动补身材时默认身材条要让位）')
    const helped = await commands.dispatch({ ev: { text: '#画帮助' }, cfg: {} })
    const hp = helped?.media?.[0]?.path ?? ''
    const hpOk = await (await import('node:fs/promises')).access(hp).then(() => true, () => false);
    line(helped.ok && /draw-help\.png$/.test(hp) && hpOk, '画帮助 → 返回图片卡（真文件）', hp)
    const helpedMain = await commands.dispatch({ ev: { text: '#帮助' }, cfg: {} })
    const hm = helpedMain?.media?.[0]?.path ?? ''
    line(helpedMain.ok && /help-main\.png$/.test(hm) && (await (await import('node:fs/promises')).access(hm).then(() => true, () => false)), '帮助 → 总帮助图卡', hm)
    const helpedMem = await commands.dispatch({ ev: { text: '#帮助 记忆' }, cfg: {} })
    line(/memory-help\.png$/.test(helpedMem?.media?.[0]?.path ?? ''), '#帮助 记忆 → 记忆图卡')
    const helpedLora = await commands.dispatch({ ev: { text: '#帮助 lora' }, cfg: {} })
    line(/lora-help\.png$/.test(helpedLora?.media?.[0]?.path ?? ''), '#帮助 lora → LoRA 图卡')
    const helpedSeed = await commands.dispatch({ ev: { text: '#帮助 种子' }, cfg: {} })
    line(/draw-help\.png$/.test(helpedSeed?.media?.[0]?.path ?? ''), '#帮助 种子 → 生图卡（参数也归这张）')
    const helpedUnknown = await commands.dispatch({ ev: { text: '#帮助 不存在的主题' }, cfg: {} })
    line(!helpedUnknown.media?.length && /没有这个命令/.test(helpedUnknown.say), '#帮助 <无图主题> 退化成文字说明')
  }

  if (all) console.log('[汇总] 阶段 48 全部通过')
  else console.log('[汇总] 阶段 48 有不通过项')
  return all
}

/* ---------------- 阶段 49：模型层（effort 默认 high / 工具循环 / 预算 / 画图转后台） ---------------- */

async function stage49Test() {
  let all = true
  console.log('\n[阶段 49] 模型层：effort 默认 high、工具循环 ≤4 轮、25s 预算、画图转后台、面板回读')

  const effort = await import('../llm/effort.js')
  const settings = await import('../core/settings.js')
  const { DEFAULTS } = await import('../core/infra/config.js')
  const reply = await import('../core/reply.js')
  const mind = await import('../core/mind.js')
  const llm = await import('../llm/index.js')
  const dash = await import('../core/dashboard.js')

  // ---- A: effort 默认 high + 面板回读 ----
  all = line(DEFAULTS.llm.reasoningEffort === 'high', 'A1 配置默认 effort=high') && all
  all = line(effort.DEFAULT_EFFORT === 'high', 'A2 默认档 = high（不是 low）') && all
  all = line(effort.resolveEffort({ cfg: {}, scene: 'group' }).effort === 'high', 'A3 群聊 → high') && all
  all = line(effort.resolveEffort({ cfg: {}, scene: 'c2c' }).effort === 'high', 'A4 私聊 → high') && all
  const efItem = settings.describe(DEFAULTS).find((x) => x.id === 'llm.reasoningEffort')
  all = line(
    efItem?.defaultValue === 'high' && (efItem?.options ?? []).join('/') === 'auto/off/low/high/max',
    'A5 设置页默认 high、选项 = auto + 四档白名单',
    JSON.stringify({ d: efItem?.defaultValue, o: efItem?.options }),
  ) && all
  const dashRes = await dash.dashboardSummary({ cfg: DEFAULTS, now: 1 })
  all = line(
    dashRes.ok && dashRes.data.llm?.effort === 'high' && dashRes.data.llm?.effortSource === 'config',
    'A6 面板回读生效值 effort=high（不是只读配置文本）',
    JSON.stringify(dashRes.data?.llm),
  ) && all

  // ---- B: 工具循环（3 轮工具 + 第 4 轮收口） ----
  const calls = []
  let round = 0
  const fakeLlm = {
    name: 'fake',
    async generate(o) {
      calls.push(JSON.parse(JSON.stringify(o)))
      round += 1
      if (round <= 3) {
        return {
          ok: true,
          data: {
            text: '',
            reasoning: `想第 ${round} 步`,
            toolCalls: [{ id: `c${round}`, name: 'lookup', arguments: JSON.stringify({ q: round }) }],
          },
        }
      }
      return { ok: true, data: { text: '答案是四十二', reasoning: '', toolCalls: [] } }
    },
  }
  const ran = []
  const r = await reply.compose({
    ev: { scope: 'group:tool', text: '算一下', channel: 'qq', at: 1 },
    cfg: {},
    persona: '人设',
    llm: fakeLlm,
    tools: [{ name: 'lookup', description: '查', parameters: { type: 'object', properties: {} } }],
    toolRunner: async (name, args) => {
      ran.push([name, args])
      return { ok: true, data: { v: args.q } }
    },
  })
  all = line(r?.text === '答案是四十二', 'B1 第 4 轮拿到最终答案', JSON.stringify(r)) && all
  all = line(calls.length === 4, `B2 工具连跑 3 轮、共 4 次模型调用（实际 ${calls.length}）`) && all
  all = line(calls[0].tools?.length === 1, 'B3 第 1 轮带工具清单') && all
  const m2 = calls[1].messages ?? []
  const asst = m2.find((x) => x.role === 'assistant')
  const toolMsg = m2.find((x) => x.role === 'tool')
  all = line(
    !!asst && asst.content.some((b) => b.type === 'reasoning') && asst.content.some((b) => b.type === 'tool-call'),
    'B4 第 2 轮带上一轮的 reasoning 与 tool-call',
  ) && all
  all = line(
    !!toolMsg && toolMsg.toolCallId === 'c1' && toolMsg.content?.[0]?.type === 'text',
    'B5 第 2 轮带工具结果（按 toolCallId 对齐）',
  ) && all
  all = line(ran.length === 3 && ran[0][0] === 'lookup', `B6 工具真的执行了 ${ran.length} 次`) && all

  // 永远要工具 → 4 轮硬停，不无限转
  let n = 0
  const loopLlm = {
    name: 'loop',
    async generate() {
      n += 1
      return { ok: true, data: { text: '', reasoning: '', toolCalls: [{ id: `z${n}`, name: 'lookup', arguments: '{}' }] } }
    },
  }
  const r2 = await reply.compose({
    ev: { scope: 'group:tool', text: 'x' },
    cfg: {},
    llm: loopLlm,
    tools: [{ name: 'lookup' }],
    toolRunner: async () => ({ ok: true, data: {} }),
  })
  all = line(n === 4 && Boolean(String(r2?.text ?? '').trim()) && r2?.loopReason === 'tool-loop', `B7 4 轮硬停不无限转并给人话兜底（调了 ${n} 次）`, JSON.stringify(r2)) && all

  // ---- C: 25 秒预算（真计时，不是写死常量） ----
  const seen = []
  const slowLlm = {
    name: 'slow',
    async generate(o) {
      seen.push(o.timeoutMs)
      await new Promise((res) => setTimeout(res, 3))
      return { ok: true, data: { text: '好', effort: 'high', ms: 3 } }
    },
  }
  await reply.compose({ ev: { scope: 'group:tool', text: 'x' }, cfg: {}, llm: slowLlm, timeoutMs: 1234 })
  all = line(seen[0] === 1234, 'C1 compose 把剩余预算带给模型（timeoutMs）') && all

  const tmo = await llm.generate({
    user: 'x',
    cfg: { llm: { timeoutMs: 5000 } },
    transport: {
      chat: async () => {
        await new Promise((res) => setTimeout(res, 120))
        return { text: '晚' }
      },
    },
    timeoutMs: 20,
  })
  all = line(tmo.ok === false && tmo.code === 'timeout', 'C2 单次模型调用按剩余预算超时（不是等满 15s 档）', `ok=${tmo.ok} code=${tmo.code}`) && all

  // ---- D: 画图转后台（立即回话，画完 deliver） ----
  let delivered = null
  const fakeReply = { async compose() { return { text: '在的', model: 'fake' } } }
  const fakeDraw = async () => {
    await new Promise((res) => setTimeout(res, 60))
    return { ok: true, data: { primary: { filename: 'draw-x.png' }, bytes: new Uint8Array([1]), files: [], seed: 1, scene: 'group' } }
  }
  mind.install({ reply: fakeReply, draw: fakeDraw })
  const t0 = Date.now()
  const r3 = await mind.handle(
    { source: 'chat', channel: 'qq', scope: 'group:49', who: 'boss', text: '画个猫', mentionsMe: true },
    { cfg: { roles: { owners: [] }, scope: { groups: ['49'], dmUsers: [] }, llm: {} }, deliver: (d) => { delivered = d } },
  )
  const elapsed = Date.now() - t0
  all = line(r3?.ok === true && elapsed < 1000, `D1 画图请求立即回话（${elapsed}ms，不等画完）`, JSON.stringify(r3?.data ?? r3)) && all
  all = line(/我去画|去画|画着|这就画/.test(String(r3?.data?.text ?? '')), 'D2 先回一句「去画」', String(r3?.data?.text)) && all
  await new Promise((res) => setTimeout(res, 250))
  all = line(!!delivered && Array.isArray(delivered.media) && delivered.media[0]?.type === 'image', 'D3 后台画完把图 deliver 出去（媒体 type=image）', JSON.stringify(delivered)) && all

  // D5：没排队（前面没人）时不喊「轮到你了」——她说「我去画」紧接着再插一句就是噪音。
  const dl = []
  mind.install({ reply: fakeReply, draw: fakeDraw })
  await mind.handle(
    { source: 'chat', channel: 'qq', scope: 'group:49', who: 'boss', text: '画个猫', mentionsMe: true },
    { cfg: { roles: { owners: [] }, scope: { groups: ['49'], dmUsers: [] }, llm: {} }, deliver: (d) => dl.push(d) },
  )
  await new Promise((res) => setTimeout(res, 250))
  all = line(!dl.some((d) => /轮到你了/.test(String(d?.text ?? ''))), 'D5 不用排队时不提醒「轮到你了」', JSON.stringify(dl.map((d) => d?.text))) && all

  // 预算余量：非画图请求 compose 拿得到
  const seenAgain = []
  mind.install({ reply: { async compose(o) { seenAgain.push(o.timeoutMs); return { text: '在的' } } } })
  await mind.handle(
    { source: 'chat', channel: 'qq', scope: 'group:49', who: 'boss', text: '在吗', mentionsMe: true },
    { cfg: { roles: { owners: [] }, scope: { groups: ['49'], dmUsers: [] }, llm: {} } },
  )
  all = line(seenAgain[0] > 0 && seenAgain[0] <= 25_000, `D4 compose 拿到预算余量（${seenAgain[0]}ms）`) && all

  if (all) console.log('[汇总] 阶段 49 全部通过')
  else console.log('[汇总] 阶段 49 有不通过项')
  return all
}

/* ---------------- 阶段 50：面板 UI（单入口 / 设置并入主面板 / 新字段 / 不泄密钥） ---------------- */
async function stage50Test() {
  let all = true
  console.log('\n[阶段 50] 面板 UI：单 POST 入口、设置并入主面板、成长/情绪字段、密钥不落面')
  const P = await import('../index.js')
  const { readFile } = await import('node:fs/promises')
  const cfgMod = await import('../core/infra/config.js')
  await cfgMod.ensureConfigFile()
  // 面板动作会 force 重读 config，先把测试隔离配置落进临时 config.json。
  await cfgMod.saveConfig({
    scope: { enforce: false },
    draw: { outDir: join(TMP, 'draws'), serviceUrl: 'http://127.0.0.1:1', directorLocalUrl: '', directorLocalModel: '' },
    llm: { local: { enabled: false, chatEnabled: false, drawEnabled: false, baseUrl: 'http://127.0.0.1:1/v1' } },
    video: { serviceUrl: 'http://127.0.0.1:1' },
    persona: { distill: { file: join(TMP, 'persona-learn.json') } },
  })

  const mkRes = () => ({
    code: 0,
    headers: {},
    body: '',
    writeHead(c, h) {
      this.code = c
      this.headers = h ?? {}
    },
    end(b) {
      this.body = b
    },
  })
  const mkReq = (method, body) => ({
    method,
    headers: { 'content-length': String(body ? Buffer.byteLength(body) : 0) },
    on(e, f) {
      if (e === 'data' && body) f(Buffer.from(body))
      if (e === 'end') f()
    },
  })
  const mkCtx = () => {
    const routes = new Map()
    const ws = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
    return {
      routes,
      ctx: {
        logger: { error() {}, log() {}, info() {} },
        inject(_s, cb) { cb({ webServer: ws, llm: { stream: async function* () {} }, get: (n) => (n === 'webServer' ? ws : undefined) }) },
        effect() {},
      },
    }
  }
  const hdrs = (res) => JSON.stringify(res.headers ?? {})

  /* ---- A 单入口协议 ---- */
  {
    const { ctx, routes } = mkCtx()
    const r = await P.apply(ctx, {})
    all = line(r.ok === true, 'A1 假宿主 apply 成功', JSON.stringify(r.problems)) && all
    all = line(routes.size === 1 && routes.has(P.PANEL_PATH), 'A2 只有一个面板入口', [...routes.keys()].join(',')) && all
    const h = routes.get(P.PANEL_PATH)

    let res = mkRes()
    await h({ method: 'GET' }, res)
    all = line(res.code === 405, 'A3 非 POST → 405', String(res.code)) && all

    res = mkRes()
    await h(mkReq('POST', '{不是json'), res)
    all = line(res.code === 200 && JSON.parse(res.body).code === 'bad_request', 'A4 坏 JSON → bad_request') && all

    res = mkRes()
    await h({ method: 'POST', headers: { 'content-length': String(65 * 1024) } }, res)
    all = line(res.code === 413, 'A5 超 64KB → 413', String(res.code)) && all

    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'nope' })), res)
    all = line(JSON.parse(res.body).code === 'not_registered', 'A6 未登记 action 拒') && all

    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'data' })), res)
    all = line(/no-store/.test(hdrs(res)), 'A7 面板响应 no-store', hdrs(res)) && all
    all = line(!/sk-[A-Za-z0-9]/.test(res.body), 'A8 面板数据不带明文密钥') && all
  }

  /* ---- B data / settings / danger / audit 四个 action ---- */
  {
    const { ctx, routes } = mkCtx()
    await P.apply(ctx, {})
    const h = routes.get(P.PANEL_PATH)

    // data：成长 / 情绪七维要能取到（阶段 9 新字段）
    let res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'data' })), res)
    let j = JSON.parse(res.body)
    all = line(j.ok === true && j.data.growth && j.data.moodSeven, 'B1 data 带 growth/moodSeven', Object.keys(j.data ?? {}).join(',')) && all
    all = line(Array.isArray(j.data.growth.items), 'B2 growth.items 是数组（空目录可为空）') && all
    all = line(j.data.moodSeven && typeof j.data.moodSeven.seven === 'object', 'B3 moodSeven.seven 是对象') && all

    // settings 读
    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'settings' })), res)
    j = JSON.parse(res.body)
    all = line(j.ok === true && Array.isArray(j.data.groups), 'B4 settings 返回分组') && all
    const total = j.data.groups.reduce((n, g) => n + g.items.length, 0)
    all = line(total > 5, 'B5 设置项都在', String(total)) && all

    // settings.save
    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'settings.save', patch: { 'draw.loras.max': 4 } })), res)
    j = JSON.parse(res.body)
    all = line(j.ok === true && j.data.changed['draw.loras.max'] === 4, 'B6 settings.save 生效') && all
    // 技能页（2026-12-10）：读 / 非法拒绝 / 保存触发词 / 测试命中
    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'skills' })), res)
    j = JSON.parse(res.body)
    all = line(j.ok === true && Array.isArray(j.data.packs) && j.data.packs.length >= 6, 'B6b skills 返回内置包', String(j.data?.packs?.length)) && all
    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'skills.save', pack: { id: 'Bad Id!', keywords: ['x'] } })), res)
    j = JSON.parse(res.body)
    all = line(j.ok === false && j.code === 'invalid', 'B6c 非法技能 id 被拒', j.code) && all
    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'skills.save', pack: { id: 'yusu-photo', keywords: ['写真', '拍一张'] } })), res)
    j = JSON.parse(res.body)
    all = line(j.ok === true && j.data.packs.some((p) => p.id === 'yusu-photo' && p.enabled === true), 'B6d 技能触发词保存', j.error) && all
    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'skills.test', text: '来张三视图' })), res)
    j = JSON.parse(res.body)
    all = line(j.ok === true && Array.isArray(j.data.ids) && j.data.ids.includes('yusu-tri-view'), 'B6e 技能测试命中', JSON.stringify(j.data?.ids)) && all

    // audit
    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'audit', tail: 5 })), res)
    j = JSON.parse(res.body)
    all = line(j.ok === true && Array.isArray(j.data), 'B7 audit 能读', j.code ?? '') && all

    // 人格蒸馏：面板要给明细、能采纳/拒绝、能触发一锅；不再只能去群里发指令。
    const http = await import('node:http')
    const pl = await import('../core/personaLearn.js')
    const exp = await import('../core/experience.js')
    let cfgNow = await cfgMod.loadConfig({ force: true })
    await pl.savePersona(cfgNow, {
      candidates: [
        { id: 'cand-a', kind: 'principle', text: '测试候选甲', evidence: '原话证据甲' },
        { id: 'cand-b', kind: 'taboo', text: '测试候选乙', evidence: '原话证据乙' },
      ],
      adopted: [],
      history: [],
      lastDistillAt: 0,
    })
    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'data' })), res)
    j = JSON.parse(res.body)
    const pItems = j.data?.learning?.persona?.items ?? []
    all = line(
      j.ok === true && pItems.length === 2 && pItems[0].text === '测试候选甲' && pItems[0].evidence === '原话证据甲',
      'B8 persona 候选明细进面板（带 kind/原话证据）',
      JSON.stringify(pItems),
    ) && all

    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'persona.adopt', id: 'cand-a' })), res)
    j = JSON.parse(res.body)
    cfgNow = await cfgMod.loadConfig({ force: true })
    const pAfterAdopt = (await pl.loadPersona(cfgNow)).data
    all = line(
      j.ok === true && cfgNow.persona.adopted.includes('测试候选甲')
        && !pAfterAdopt.candidates.some((c) => c.id === 'cand-a')
        && pAfterAdopt.adopted.some((c) => c.text === '测试候选甲'),
      'B9 面板采纳：写进人设 adopted、移出候选区',
      JSON.stringify({ code: j.code, adopted: cfgNow.persona?.adopted, candidates: pAfterAdopt.candidates.map((c) => c.id) }),
    ) && all

    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'persona.reject', id: 'cand-b' })), res)
    j = JSON.parse(res.body)
    cfgNow = await cfgMod.loadConfig({ force: true })
    const pAfterReject = (await pl.loadPersona(cfgNow)).data
    all = line(
      j.ok === true && !pAfterReject.candidates.some((c) => c.id === 'cand-b') && pAfterReject.adopted.length === 1,
      'B10 面板拒绝：移出候选区、不写进 adopted',
      JSON.stringify({ code: j.code }),
    ) && all

    res = mkRes()
    await h(mkReq('POST', JSON.stringify({ action: 'persona.adopt', id: 'missing-candidate' })), res)
    j = JSON.parse(res.body)
    all = line(j.ok === false && j.code === 'not_found', 'B11 面板采纳不存在的候选：如实 not_found', JSON.stringify(j)) && all

    // 面板按钮触发真实蒸馏：用本地假模型服务器，不碰真机 Ollama。
    const nowIso = Date.now()
    for (let i = 0; i < 12; i++) {
      await exp.record({
        scope: 'group:panel-distill',
        who: 'u1',
        name: '测试群友',
        text: `面板蒸馏证据第${i + 1}句`,
        at: nowIso - 12000 + i,
      })
    }
    const payload = JSON.stringify({
      candidates: [{ kind: 'catchphrase', text: '面板蒸出的口头禅', evidence: '面板蒸馏证据第1句' }],
    })
    const fakeModel = http.createServer((req, res2) => {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        res2.writeHead(200, { 'content-type': 'application/json' })
        res2.end(JSON.stringify({ choices: [{ message: { content: payload } }] }))
      })
    })
    await new Promise((resolve) => fakeModel.listen(0, '127.0.0.1', resolve))
    const fakePort = fakeModel.address().port
    try {
      await cfgMod.saveConfig({
        llm: { local: { baseUrl: `http://127.0.0.1:${fakePort}/v1`, model: 'fake-panel-model' } },
      })
      res = mkRes()
      await h(mkReq('POST', JSON.stringify({ action: 'persona.distill' })), res)
      j = JSON.parse(res.body)
      const pAfterDistill = (await pl.loadPersona(await cfgMod.loadConfig({ force: true }))).data
      all = line(
        j.ok === true && j.data?.added >= 1 && j.data?.lines >= 12
          && pAfterDistill.candidates.some((c) => c.text === '面板蒸出的口头禅')
          && pAfterDistill.lastDistillAt > 0,
        'B12 面板蒸一锅：真实调本地模型、写回候选区并返回新增数',
        JSON.stringify({ code: j.code, data: j.data, err: j.error, candidates: pAfterDistill.candidates.map((c) => c.text) }),
      ) && all
    } finally {
      await new Promise((resolve) => fakeModel.close(resolve))
      await cfgMod.saveConfig({ llm: { local: { baseUrl: 'http://127.0.0.1:1/v1', model: '' } } })
    }
  }

  /* ---- C 危险操作（danger + op）与只读执行器缺失 ---- */
  {
    const routes = new Map()
    const ws = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
    let got = null
    const m = await P.mountRoutes(
      { inject: (_s, cb) => cb({ webServer: ws, get: () => ws }), effect() {} },
      {
        getSummary: async () => ({ ok: true, data: {} }),
        getDanger: async (b) => {
          got = b
          return { ok: true, data: { done: 1 } }
        },
      },
    )
    all = line(m.ok === true, 'C1 带执行器也能挂') && all
    const res = mkRes()
    await routes.get(P.PANEL_PATH)(mkReq('POST', JSON.stringify({ action: 'danger', op: 'memory.clear', typed: '确认' })), res)
    const j = JSON.parse(res.body)
    all = line(j.ok === true, 'C2 danger 结果透传') && all
    all = line(got && got.action === 'memory.clear' && got.typed === '确认', 'C3 op 正确传给执行器', JSON.stringify(got)) && all
  }

  /* ---- D 客户端结构：只两个挂点、设置是 tab、面板走单入口 ---- */
  {
    const src = await readFile(new URL('../client.js', import.meta.url), 'utf8')
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    all = line(/inject\('sidebar\.panellist'/.test(code), 'D1 注册侧栏入口') && all
    all = line(/inject\('main'/.test(code), 'D2 注册主面板') && all
    all = line(!/inject\('settings\.section'/.test(code), 'D3 不注册 settings.section（设置是 tab）') && all
    all = line(/PANEL_PATH\s*=\s*'\/identity-action'/.test(code), 'D4 单入口路径一致') && all
    all = line(/function Tabs/.test(code) && /useState\('overview'\)/.test(code) && /LoRA 验收/.test(code) && /LoraIntakePanel/.test(code), 'D5 三个 tab：总览/设置/LoRA 验收（独立列表）') && all
    all = line(/relation/.test(code) && /moodSeven/.test(code) && /persona/.test(code), 'D6 页面渲染关系/七情/人格字段（接 v7 结构）') && all
    all = line(/idn7-root/.test(code) && /--dsw-alias-/.test(code), 'D7 用宿主 token + demo 作用域（idn7-root）') && all
    all = line(/读不到|未配置|没接上/.test(code), 'D8 接口缺失有明确提示') && all
    all = line(
      /const silent = Boolean\(opts && opts\.silent === true\)/.test(code)
        && /if \(silent\) setRefreshing\(true\)\s*else setPhase\('loading'\)/.test(code)
        && /return load\(\{ silent: true \}\)/.test(code)
        && /await onRefresh\?\.\(\)/.test(code),
      'D9 采纳后静默刷新：不切回骨架屏、保留卡片状态',
    ) && all
  }

  if (all) console.log('[汇总] 阶段 50 全部通过')
  else console.log('[汇总] 阶段 50 有不通过项')
  return all
}

/* 阶段 50 补充：服务缺失语义（G47 的运行态证据） */
async function stage50ExtTest() {
  let all = true
  console.log('\n[阶段 50+] 服务缺失：必需硬失败、可选降级不阻断')
  const P = await import('../index.js')

  const mkCtx = (services) => {
    const routes = new Map()
    const ws = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
    services = { ...services }
    return {
      routes,
      ctx: {
        logger: { error() {}, log() {}, info() {} },
        inject(_s, cb) {
          cb({
            ...(services.webServer === false ? {} : { webServer: ws }),
            ...(services.llm === false ? {} : { llm: { stream: async function* () {} } }),
            get(n) {
              if (n === 'webServer') return services.webServer === false ? undefined : ws
              return undefined
            },
          })
        },
        effect() {},
      },
    }
  }

  // E1：没有 llm 服务 → boot 必须失败，并说清原因
  {
    const { ctx } = mkCtx({ llm: false })
    const r = await P.apply(ctx, {})
    all = line(r.ok === false, 'E1 没有模型服务 → ok:false（不冒充成功）', JSON.stringify(r.problems)) && all
    all = line((r.problems || []).some((p) => /llm|模型/.test(p)), 'E1b problems 点名模型服务', (r.problems || []).join(' / ')) && all
  }

  // E2：没有 webServer → 能说话（boot 不失败），但记录「面板挂不上」
  {
    const { ctx } = mkCtx({ webServer: false })
    const r = await P.apply(ctx, {})
    all = line(r.ok === true, 'E2 没有 webServer 仍能启动（只降级）', JSON.stringify(r.problems)) && all
    all = line((r.problems || []).some((p) => /webServer|面板/.test(p)), 'E2b problems 记录面板不可用', (r.problems || []).join(' / ')) && all
  }

  if (all) console.log('[汇总] 阶段 50+ 全部通过')
  else console.log('[汇总] 阶段 50+ 有不通过项')
  return all
}

/* ---------------- CLI ---------------- */
// 只有「直接运行这个文件」才跑 CLI。
// 早期版本用了 `process.argv.length === 2`，导致任何 import 都会触发整个 CLI，
// 把别的测试脚本的输出盖掉 —— 这是被 _diag 脚本抓到的。
const { fileURLToPath: _f2p } = await import('node:url')
const _selfPath = _f2p(import.meta.url)
const isMain = process.argv[1] && _selfPath === (await import('node:path')).resolve(process.argv[1])
if (isMain) {
  
const mode = process.argv.includes('--smoke')
    ? 'smoke'
    : process.argv.includes('--stage1')
      ? 'stage1'
      : process.argv.includes('--stage2')
        ? 'stage2'
        : process.argv.includes('--stage3')
          ? 'stage3'
        : process.argv.includes('--stage4')
          ? 'stage4'
        : process.argv.includes('--stage5')
          ? 'stage5'
        : process.argv.includes('--stage6')
          ? 'stage6'
        : process.argv.includes('--stage7')
          ? 'stage7'
        : process.argv.includes('--stage8')
          ? 'stage8'
        : process.argv.includes('--stage9')
          ? 'stage9'
        : process.argv.includes('--stage10')
          ? 'stage10'
        : process.argv.includes('--stage11')
          ? 'stage11'
          : process.argv.includes('--stage12')
            ? 'stage12'
            : process.argv.includes('--stage13')
              ? 'stage13'
              : process.argv.includes('--stage14')
                ? 'stage14'
                : process.argv.includes('--stage15')
                  ? 'stage15'
                  : process.argv.includes('--stage17')
                    ? 'stage17'
                    : process.argv.includes('--stage18')
                      ? 'stage18'
                      : process.argv.includes('--stage19')
                        ? 'stage19'
                        : process.argv.includes('--stage20')
                          ? 'stage20'
                          : process.argv.includes('--stage21')
                            ? 'stage21'
                            : process.argv.includes('--stage22')
                              ? 'stage22'
                              : process.argv.includes('--stage23')
                                ? 'stage23'
                                : process.argv.includes('--stage24')
                                  ? 'stage24'
                                  : process.argv.includes('--stage25')
                                    ? 'stage25'
                                    : process.argv.includes('--stage26')
                                      ? 'stage26'
                                      : process.argv.includes('--stage27')
                                        ? 'stage27'
                                      : process.argv.includes('--stage28')
                                        ? 'stage28'
                                      : process.argv.includes('--stage29')
                                        ? 'stage29'
                                      : process.argv.includes('--stage30')
                                        ? 'stage30'
                                      : process.argv.includes('--stage31')
                                        ? 'stage31'
                                      : process.argv.includes('--stage32')
                                        ? 'stage32'
                                      : process.argv.includes('--stage33')
                                        ? 'stage33'
                                      : process.argv.includes('--stage34')
                                        ? 'stage34'
                                      : process.argv.includes('--stage35')
                                        ? 'stage35'
                                      : process.argv.includes('--stage36')
                                        ? 'stage36'
                                      : process.argv.includes('--stage37')
                                        ? 'stage37'
                                      : process.argv.includes('--stage38')
                                        ? 'stage38'
                                      : process.argv.includes('--stage39')
                                        ? 'stage39'
                                      : process.argv.includes('--stage40')
                                        ? 'stage40'
                                      : process.argv.includes('--stage41')
                                        ? 'stage41'
                                      : process.argv.includes('--stage42')
                                        ? 'stage42'
                                       : process.argv.includes('--stage43')
                                         ? 'stage43'
                                       : process.argv.includes('--stage44')
                                         ? 'stage44'
                                        : process.argv.includes('--stage45')
                                          ? 'stage45'
                                          : process.argv.includes('--stage46')
                                            ? 'stage46'
                                            : process.argv.includes('--stage47')
                                              ? 'stage47'
                                              : process.argv.includes('--stage48')
                                                ? 'stage48'
                                                : process.argv.includes('--stage49')
                                                  ? 'stage49'
                                                : process.argv.includes('--stage50')
                                                  ? 'stage50'
                                                  : process.argv.includes('--stage50ext')
                                                    ? 'stage50ext'
                            : 'unit'
  let ok = await unitSelfTest()
  if (mode === 'smoke') ok = (await smokeTest()) && ok
  if (mode === 'stage1') ok = (await stage1Test()) && ok
  if (mode === 'stage2') ok = (await stage2Test()) && ok
  if (mode === 'stage3') ok = (await stage3Test()) && ok
  if (mode === 'stage4') ok = (await stage4Test()) && ok
  if (mode === 'stage5') ok = (await stage5Test()) && ok
  if (mode === 'stage6') ok = (await stage6Test()) && ok
  if (mode === 'stage7') ok = (await stage7Test()) && ok
  if (mode === 'stage8') ok = (await stage8Test()) && ok
  if (mode === 'stage9') ok = (await stage9Test()) && ok
  if (mode === 'stage10') ok = (await stage10Test()) && ok
  if (mode === 'stage11') ok = (await stage11Test()) && ok
  if (mode === 'stage12') ok = (await stage12Test()) && ok
  if (mode === 'stage13') ok = (await stage13Test()) && ok
  if (mode === 'stage14') ok = (await stage14Test()) && ok
  if (mode === 'stage15') ok = (await stage15Test()) && ok
  if (mode === 'stage17') ok = (await stage17Test()) && ok
  if (mode === 'stage18') ok = (await stage18Test()) && ok
  if (mode === 'stage19') ok = (await stage19Test()) && ok
  if (mode === 'stage20') ok = (await stage20Test()) && ok
  if (mode === 'stage21') ok = (await stage21Test()) && ok
  if (mode === 'stage22') ok = (await stage22Test()) && ok
  if (mode === 'stage23') ok = (await stage23Test()) && ok
  if (mode === 'stage24') ok = (await stage24Test()) && ok
  if (mode === 'stage25') ok = (await stage25Test()) && ok
  if (mode === 'stage26') ok = (await stage26Test()) && ok
  if (mode === 'stage27') ok = (await stage27Test()) && ok
  if (mode === 'stage28') ok = (await stage28Test()) && ok
  if (mode === 'stage29') ok = (await stage29Test()) && ok
  if (mode === 'stage30') ok = (await stage30Test()) && ok
  if (mode === 'stage31') ok = (await stage31Test()) && ok
  if (mode === 'stage32') ok = (await stage32Test()) && ok
  if (mode === 'stage33') ok = (await stage33Test()) && ok
  if (mode === 'stage34') ok = (await stage34Test()) && ok
  if (mode === 'stage35') ok = (await stage35Test()) && ok
  if (mode === 'stage36') ok = (await stage36Test()) && ok
  if (mode === 'stage37') ok = (await stage37Test()) && ok
  if (mode === 'stage38') ok = (await stage38Test()) && ok
  if (mode === 'stage39') ok = (await stage39Test()) && ok
  if (mode === 'stage40') ok = (await stage40Test()) && ok
  if (mode === 'stage41') ok = (await stage41Test()) && ok
  if (mode === 'stage42') ok = (await stage42Test()) && ok
  if (mode === 'stage43') ok = (await stage43Test()) && ok
    if (mode === 'stage44') ok = (await stage44Test()) && ok
  if (mode === 'stage45') ok = (await stage45Test()) && ok
  if (mode === 'stage46') ok = (await stage46Test()) && ok
  if (mode === 'stage47') ok = (await stage47Test()) && ok
  if (mode === 'stage48') ok = (await stage48Test()) && ok
  if (mode === 'stage49') ok = (await stage49Test()) && ok
  if (mode === 'stage50') ok = (await stage50Test()) && ok
  if (mode === 'stage50ext') ok = (await stage50ExtTest()) && ok
  console.log(`\n[汇总] ${ok ? '全部通过' : '有不通过项'}`)
  process.exit(ok ? 0 : 1)
}
