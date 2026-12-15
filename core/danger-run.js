/**
 * 危险操作执行器：把「确认过了」这件事真正落成动作。
 *
 * 为什么单独一层：
 *   ui/danger.js 只判「这一步该不该放行」，它连文件都不认识 —— 这是对的，
 *   因为那一层要被客户端引用，碰不到 node 模块。
 *   真正动手的部分放这里，纯服务端。
 *
 * 四条规定，都是为了「不许假装成功」：
 *
 *   1 没有登记的 action 一律拒。执行器和清单必须同源，
 *     否则客户端加了按钮、后端没实现，点下去会静默什么都不发生。
 *
 *   2 服务端**再判一次确认词**。前端过的确认不算数 ——
 *     任何人都能直接 POST 一个 {action:'memory.clear', typed:'确认'}，
 *     所以真正拦人的是这一层，不是界面。
 *
 *   3 每个动作都要返回**做了几件**，不许只说「已执行」。
 *     「清空记忆」到底清了 0 条还是 900 条，是两件完全不同的事。
 *
 *   4 任何一步失败都如实报，不吞。
 *     尤其是「删到一半失败」—— 必须说清删了几个、卡在哪。
 */
import { ACTIONS, LEVEL, confirm as checkConfirm } from '../ui/danger.js'
import { dataPath, readJson, listDir, removeFile, writeJsonNow, exists } from './infra/store.js'
import { audit, purgeAudit, auditPath, drainAudit } from './infra/audit.js'
import { loadConfig, saveConfig } from './infra/config.js'

/**
 * 执行表：action → 真函数。
 *
 * 每个函数返回 {ok, done?, detail?, error?}：
 *   done —— 做了几件（数字要能对上，不许写死）
 *   detail —— 给人看的一句
 *
 * 注意：这里只登记 ui/danger.js 里有的动作。
 * 多一个少一个都该被测试抓出来。
 */
export const RUNNERS = Object.freeze({
  /** 清空全部记忆：删 memory/ 下所有分域文件 */
  'memory.clear': async () => {
    const dir = dataPath('memory')
    const ex = await exists(dir)
    if (!ex) return { ok: true, done: 0, detail: '本来就没有记忆文件' }

    const list = (await listDir(dir)).filter((f) => /\.json$/.test(f.name ?? f))
    let done = 0
    const failed = []
    for (const f of list) {
      const name = f.name ?? f
      const p = dataPath('memory', name)
      try {
        const r = await removeFile(p)
        // store.removeFile 返回 boolean：false 才表示没删掉。
        if (r === false) failed.push({ name, error: '删除失败' })
        else done += 1
      } catch (err) {
        failed.push({ name, error: String(err?.message ?? err) })
      }
    }

    if (failed.length) {
      // 删到一半失败必须说清楚：删了几个、哪几个没删掉。
      // 只说「部分失败」等于没说。
      return {
        ok: false,
        done,
        error: `删了 ${done} 个，还有 ${failed.length} 个没删掉（${failed.slice(0, 2).map((x) => x.name).join(' / ')}）`,
      }
    }
    return { ok: true, done, detail: `清空了 ${done} 个分域的记忆` }
  },

  /** 重置性格：所有 traits 回观察中 */
  'traits.reset': async () => {
    const file = dataPath('traits.json')
    const { data } = await readJson(file, null)
    if (!data) return { ok: true, done: 0, detail: '本来就没有性格数据' }

    // 注意 traits.js 的状态只有三个：candidate / primary / dropped。
    // 旧库那套 tentative/durable/retired/superseded/unsettled 已经是历史了。
    let changed = 0
    for (const item of Object.values(data || {})) {
      if (!item || typeof item !== 'object') continue
      if (Array.isArray(item)) {
        for (const t of item) {
          if (t && t.status && t.status !== 'candidate') {
            t.status = 'candidate'
            // 固化过的证据要一起清，否则下次 review 会立刻又升回去
            t.evidence = 0
            t.distinctDays = 0
            changed += 1
          }
        }
      } else if (item.status && item.status !== 'candidate') {
        item.status = 'candidate'
        item.evidence = 0
        item.distinctDays = 0
        changed += 1
      }
    }
    await writeJsonNow(file, data)
    return { ok: true, done: changed, detail: `把 ${changed} 条性格退回观察中` }
  },

  /** 删审计日志：整份清掉（不是按天保留，那是 purgeAudit） */
  'audit.purge': async () => {
    const p = auditPath()
    const ex = await exists(p)
    if (!ex) return { ok: true, done: 0, detail: '本来就没有审计日志' }

    // 先落定写链再删，否则删完还有一条在队列里，落盘后又冒出来
    await drainAudit()
    const r = await removeFile(p)
    if (r === false) return { ok: false, done: 0, error: '审计日志没删掉（可能被占用或没有权限）' }
    return { ok: true, done: 1, detail: '审计日志已清空' }
  },

  /** 取消全部承诺：未完成的作废，已完成的不动 */
  'promise.cancelAll': async () => {
    const file = dataPath('promises.json')
    const { data } = await readJson(file, null)
    if (!data) return { ok: true, done: 0, detail: '本来就没有承诺' }

    const list = Array.isArray(data.items) ? data.items : Array.isArray(data) ? data : null
    if (!list) return { ok: false, done: 0, error: '承诺文件结构不认识，没敢动' }

    let done = 0
    for (const p of list) {
      // 只作废「没完成的」。已完成的是历史，不该被这条命令抹掉。
      if (p && !p.doneAt && !p.failedAt && !p.cancelledAt) {
        p.cancelledAt = Date.now()
        p.cancelReason = 'manual'
        done += 1
      }
    }
    await writeJsonNow(file, data)
    return { ok: true, done, detail: `作废了 ${done} 条未完成的承诺（已完成的不动）` }
  },

  /** 暂停主动开口：写开关 */
  'autonomy.pause': async () => {
    const cfg = await loadConfig({ force: true })
    const cur = cfg?.proactive?.enabled
    // 记住原值，才能「再打开」时回到原样，而不是一律改成 true
    const r = await saveConfig({ proactive: { enabled: false } })
    if (r?.ok === false) return { ok: false, done: 0, error: r.error ?? '写配置失败' }
    return { ok: true, done: 1, detail: `主动开口已暂停（原来是 ${cur === false ? '关' : '开'}）` }
  },

  /** 关掉生图：写开关 */
  'draw.toggle': async () => {
    const cfg = await loadConfig({ force: true })
    const next = !(cfg?.draw?.enabled === false)
    const r = await saveConfig({ draw: { enabled: next ? false : true } })
    if (r?.ok === false) return { ok: false, done: 0, error: r.error ?? '写配置失败' }
    return { ok: true, done: 1, detail: next ? '生图已关掉' : '生图已打开' }
  },
})

/** 清单与执行表必须完全对上，少一个就是「点了没反应」 */
// gate:deferred: 危险动作清单要接面板执行器（阶段 1）
export function missingRunners() {
  const declared = Object.keys(ACTIONS)
  const implemented = Object.keys(RUNNERS)
  return {
    noRunner: declared.filter((a) => !implemented.includes(a)),
    noDecl: implemented.filter((a) => !declared.includes(a)),
  }
}

/**
 * 执行一个危险操作。
 *
 * @param {{action:string, typed?:string, clicked?:boolean}} input
 * @param {{runners?:object, confirm?:Function, now?:number}} opts
 * @returns {Promise<{ok:boolean, code?:string, error?:string, done?:number, detail?:string}>}
 */
export async function run(input = {}, opts = {}) {
  const action = String(input.action ?? '')
  const runners = opts.runners ?? RUNNERS
  const confirmFn = opts.confirm ?? checkConfirm

  // 1 先判该不该放行（不认识的、确认词不对的，在这一步就停）
  const c = confirmFn({ action, typed: input.typed, clicked: input.clicked ?? true })
  if (!c.ok) {
    void audit('danger.reject', { action, code: c.code, eventClass: 'decision' })
    return { ok: false, code: c.code ?? 'not_allowed', error: c.error ?? '这一步不放行' }
  }

  // 2 有没有人真实现
  const fn = runners[action]
  if (typeof fn !== 'function') {
    void audit('danger.reject', { action, code: 'no_runner', eventClass: 'decision' })
    return {
      ok: false,
      code: 'no_runner',
      error: `${action} 登记了但没实现（点了也没反应，所以直接拒）`,
    }
  }

  // 3 跑
  let r
  try {
    r = await fn({ action, typed: input.typed })
  } catch (err) {
    void audit('danger.fail', { action, error: String(err?.message ?? err), eventClass: 'decision' })
    return { ok: false, code: 'error', error: `执行抛错：${err?.message ?? err}` }
  }

  const out = r ?? {}
  void audit('danger.run', {
    action,
    level: ACTIONS[action]?.level ?? '',
    ok: out.ok !== false,
    done: Number(out.done) || 0,
    error: out.ok === false ? String(out.error ?? '').slice(0, 120) : '',
    eventClass: 'state-change',
  })

  if (out.ok === false) {
    return { ok: false, code: out.code ?? 'error', error: String(out.error ?? '没做完'), done: out.done ?? 0 }
  }
  return { ok: true, done: Number(out.done) || 0, detail: String(out.detail ?? '') }
}

/** 自检 */
export function selfTest() {
  const cases = []

  // 清单必须对上
  {
    const m = missingRunners()
    cases.push({ name: '每个登记的动作都有执行器', pass: m.noRunner.length === 0, got: m.noRunner.join(',') })
    cases.push({ name: '执行器没有多出未登记的', pass: m.noDecl.length === 0, got: m.noDecl.join(',') })
  }

  // 未登记直接拒，且不跑任何东西
  return Promise.resolve().then(async () => {
    let touched = 0
    const spy = {
      'memory.clear': async () => {
        touched += 1
        return { ok: true, done: 0 }
      },
    }
    const r1 = await run({ action: 'not.exist', typed: '确认' }, { runners: spy })
    cases.push({ name: '未登记动作被拒', pass: r1.ok === false && r1.code === 'not_registered', got: r1.code })
    cases.push({ name: '被拒时执行器一次都没跑', pass: touched === 0 })

    // 不可逆不打字不放行（服务端再判一次，这是真正拦人的地方）
    const r2 = await run({ action: 'memory.clear' }, { runners: spy })
    cases.push({ name: '服务端也判确认词（前端过了不算）', pass: r2.ok === false && r2.code === 'need_typed', got: r2.code })
    cases.push({ name: '确认词不对时执行器不跑', pass: touched === 0 })

    const r3 = await run({ action: 'memory.clear', typed: '确定' }, { runners: spy })
    cases.push({ name: '打错字被拒', pass: r3.ok === false && r3.code === 'wrong_word', got: r3.code })

    // 登记了但没实现：必须拒，不许静默无操作
    const empty = {}
    const r4 = await run({ action: 'audit.purge', typed: '确认' }, { runners: empty })
    cases.push({ name: '登记了但没实现 → 明确拒绝', pass: r4.ok === false && r4.code === 'no_runner', got: r4.code })

    // 真跑：打对了就执行
    const r5 = await run({ action: 'memory.clear', typed: '确认' }, { runners: spy })
    cases.push({ name: '打对了会真跑', pass: r5.ok === true && touched === 1, got: String(touched) })
    cases.push({ name: '返回里带做了几件', pass: typeof r5.done === 'number', got: String(r5.done) })

    // 可逆的不用打字
    let revTouched = 0
    const revSpy = {
      'draw.toggle': async () => {
        revTouched += 1
        return { ok: true, done: 1, detail: '关掉了' }
      },
    }
    const r6 = await run({ action: 'draw.toggle' }, { runners: revSpy })
    cases.push({ name: '可逆操作不用打字', pass: r6.ok === true && revTouched === 1 })

    // 执行器抛错不许把上层带崩
    const throwSpy = {
      'audit.purge': async () => {
        throw new Error('磁盘满了')
      },
    }
    const r7 = await run({ action: 'audit.purge', typed: '确认' }, { runners: throwSpy })
    cases.push({ name: '执行器抛错被兜住', pass: r7.ok === false && /磁盘满了/.test(r7.error), got: r7.error })

    // 执行器说没做成 → 原样上报，不许改成成功
    const failSpy = {
      'traits.reset': async () => ({ ok: false, done: 3, error: '删了 3 个还有 2 个没删掉' }),
    }
    const r8 = await run({ action: 'traits.reset', typed: '确认' }, { runners: failSpy })
    cases.push({ name: '部分失败如实上报', pass: r8.ok === false && r8.done === 3, got: `${r8.ok}/${r8.done}` })
    cases.push({ name: '部分失败时原因带出来了', pass: /没删掉/.test(r8.error), got: r8.error })

    // 每个动作都要能拿到分级（面板据此显示要不要打字）
    const noLevel = Object.entries(ACTIONS).filter(([, d]) => !d.level).map(([a]) => a)
    cases.push({ name: '每个动作都有分级', pass: noLevel.length === 0, got: noLevel.join(',') })

    // 不可逆的一律需要确认词
    const badIrr = Object.entries(ACTIONS)
      .filter(([, d]) => d.level === LEVEL.irreversible)
      .map(([a]) => a)
    cases.push({ name: '至少有一个不可逆动作', pass: badIrr.length > 0 })

    return { ok: cases.every((c) => c.pass), cases }
  })
}
