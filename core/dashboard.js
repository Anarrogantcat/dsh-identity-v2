/**
 * 面板聚合：主面板 4 张卡要的数据，一次取齐。
 *
 * 为什么单独一层：
 *   面板如果自己逐个调 mood.snapshot / traits.all / memory.stats /
 *   promise.all / mind.health，会有三个问题：
 *     ① 每张卡一个请求，各自 loading/error，一屏四种状态
 *     ② 某个查询挂了，整块界面白掉
 *     ③ 面板要自己懂每个模块的返回形状 —— 模块一改就全崩
 *
 * 这一层只做聚合，不做判断：
 *   · 每一项独立 try，一个挂了不影响别的
 *   · 失败的那项给 null 并记下原因，面板显示「取不到」而不是白屏
 *   · 只读，不写任何东西
 */

import { audit } from './infra/audit.js'
import { loadConfig } from './infra/config.js'
import { dataPath } from './infra/store.js'
import { readFile } from 'node:fs/promises'
import * as thinking from './thinking.js'
import { normalizePersona } from './personaLearn.js'

/** 关系好不好，用词不用分（G42：面板也不报数字） */
function relationWord(score) {
  if (typeof score !== 'number') return null
  if (score >= 7) return '很好'
  if (score >= 4) return '挺好'
  if (score >= 1) return '还行'
  if (score >= -2) return '说不上好'
  return '不太妙'
}

/** LoRA Intake：把本地 overlay 的验收清单聚合给面板（取数只读；扫描/AB/采用/拒绝走面板独立 action）。 */
async function loraIntakeCard() {
  const mod = await import('../capability/loraIntake.js')
  const book = await mod.readLocalLoraBook()
  let notes = []
  try {
    const raw = JSON.parse(await readFile(new URL('../assets/comfyui/lora-notes.json', import.meta.url), 'utf8'))
    notes = Array.isArray(raw) ? raw : []
  } catch { /* 内置笔记坏不影响 overlay 展示 */ }
  const noteByName = new Map(notes.map((n) => [n?.name, n]))
  const items = Object.values(book?.items ?? {}).map((x) => {
    const n = noteByName.get(x.name) ?? {}
    const ab = x.ab && typeof x.ab === 'object' ? x.ab : null
    return {
      name: String(x.name ?? ''),
      label: String(x.label ?? n.label ?? x.name ?? ''),
      group: String(x.group ?? n.group ?? ''),
      desc: String(x.desc ?? n.desc ?? '').slice(0, 600),
      engine: String(x.engine ?? n.arch ?? ''),
      subBase: String(x.subBase ?? n.subBase ?? ''),
      role: String(x.role ?? n.role ?? ''),
      status: String(x.status ?? 'pending'),
      tested: x.tested === true,
      triggers: Array.isArray(x.triggers) ? x.triggers.map(String).slice(0, 8) : [],
      suggestedStrength: Number.isFinite(Number(x.suggestedStrength)) ? Number(x.suggestedStrength) : null,
      noAccel: x.noAccel === true,
      source: x.source ? String(x.source).slice(0, 80) : '',
      ab: ab ? {
        baseMs: Number.isFinite(Number(ab.baseMs ?? ab.base?.ms)) ? Number(ab.baseMs ?? ab.base?.ms) : null,
        plusMs: Number.isFinite(Number(ab.plusMs ?? ab.plus?.ms)) ? Number(ab.plusMs ?? ab.plus?.ms) : null,
        at: Number(ab.at ?? ab.plus?.at ?? 0) || null,
        basePath: ab.base?.path ? String(ab.base.path) : '',
        plusPath: ab.plus?.path ? String(ab.plus.path) : '',
      } : null,
    }
  }).sort((a, b) => {
    const order = { pending: 0, tested: 0, rejected: 1 }
    return (order[a.status] ?? 2) - (order[b.status] ?? 2) || a.name.localeCompare(b.name)
  })
  const count = {
    total: items.length,
    pending: items.filter((x) => x.status === 'pending').length,
    tested: items.filter((x) => x.status === 'tested').length,
    rejected: items.filter((x) => x.status === 'rejected').length,
  }
  return {
    ok: true,
    count,
    items,
    commands: {
      scan: '#lora 扫描',
      test: '#lora 试 N',
      adopt: '#lora 采用 N',
      reject: '#lora 拒绝 N',
      hint: 'N 是 #lora 清单里的序号；面板「LoRA 验收」也可扫描/试跑/采用/拒绝，与 #lora 同源',
    },
  }
}

/**
 * 取一次面板快照。
 *
 * @param {{
 *   scope?:string,      看哪个域的（缺省看全体）
 *   now?:number,
 *   cfg?:object,
 * }} opts
 * @returns {Promise<{ok:boolean, data:object}>}
 */
export async function dashboardSummary(opts = {}) {
  const at = Number(opts.now) || Date.now()
  const scope = String(opts.scope ?? '')
  const cfg = opts.cfg ?? (await loadConfig().catch(() => ({})))

  /** 跑一项，挂了也不炸整体 */
  const safe = async (name, fn, fallback) => {
    try {
      const v = await fn()
      return v === undefined ? fallback : v
    } catch (err) {
      // 记下来，但要能看出是哪一项挂的 —— 只报「加载失败」对排查没用
      return { __error: `${name}: ${String(err?.message ?? err)}` }
    }
  }

  // 各模块按需引入：面板不该强依赖某个模块存在
  const mood = await import('./mood.js').catch(() => null)
  const traits = await import('./traits.js').catch(() => null)
  const memory = await import('./memory.js').catch(() => null)
  const promise = await import('./promise.js').catch(() => null)
  const mind = await import('./mind.js').catch(() => null)
  const bondMod = await import('./bond.js').catch(() => null)
  const stanceMod = await import('./stance.js').catch(() => null)
  const peopleMod = await import('./people.js').catch(() => null)
  const growthMod = await import('./growth.js').catch(() => null)
  const valuesMod = await import('./values.js').catch(() => null)
  const auditMod = await import('./infra/audit.js').catch(() => null)
  const schedMod = await import('./infra/scheduler.js').catch(() => null)

  const [m, tr, mem, pr, health, logs, recent, draw, voice, channel, video, learning, ticks, ownerBond, ownerLineRes, rosterRes, stanceRes, growthRes, valuesRes, tendencyRes, think] = await Promise.all([
    safe('mood', () => mood?.snapshot?.({ now: at }), null),
    safe('traits', () => traits?.all?.(), null),
    // 不带 scope 时 stats() 返回全库聚合（scopes/total/active）——面板记忆卡要一直有数，
    // 不能因为「当前不知道看哪个域」就整卡变成「取不到」。
    safe('memory', () => memory?.stats?.(scope || undefined), null),
    safe('promise', () => promise?.all?.(), null),
    safe('health', () => mind?.health?.(), null),
    // 日志卡：以前这里是 null，面板只能显示「未接审计」
    safe('audit', () => auditMod?.auditStats?.(), null),
    // 最近 40 条，面板只挑 state-change 显示（noise 会淹没真正有意义的变化）
    safe('audit.recent', () => auditMod?.readAudit?.({ tail: 40 }), null),
    // 出图额度：读频率文件（只读），拿不到就是空 —— 面板显示 0 而不是白屏
    safe('draw', () => drawCard({ cfg, at }), null),
    // TTS：诊断要加载引擎，第一次会慢一点；包在 safe 里，挂了不拖累别的卡
    safe('voice', () => voiceCard(), null),
    // 通道：配置 + 传输状态 + 适配器能力（适配器由 bootstrap 注册进 registry）
    safe('channel', () => channelCard({ cfg, auditMod }), null),
    // 视频：只报配置面（开没开、用的哪套底模、落哪），不主动去 ping ComfyUI
    safe('video', () => videoCard({ cfg }), null),
    // 学习与蒸馏：面板看得见「她在学什么」（出图经验/蒸馏卡片/人格候选）
    safe('learning', () => learningCard({ cfg }), null),
    // tick 表：面板要看清「哪几个定时任务真的挂着、上次几点跑的」
    safe('ticks', () => {
      const t = schedMod?.listTicks?.()
      if (!Array.isArray(t)) throw new Error('scheduler 没有 listTicks')
      return t
    }, null),
    // 四层卡（S2-d）：你和她 / 她活着吗 / 其他人 / 她怎么想（§5.7.5 顺序）
    safe('bond.owner', () => bondMod?.score?.('owner', { owner: true }), null),
    safe('people.ownerLine', () => peopleMod?.ownerLine?.('owner', { now: at }), null),
    safe('people.roster', () => peopleMod?.roster?.({ limit: 8, now: at }), null),
    safe('stance', () => stanceMod?.all?.(), null),
    // 成长档（S4-a）：只读四档判定，面板「她怎么想」层里显示档名与差什么
    safe('growth', () => growthMod?.stageOf?.('owner', { owner: true, now: at }), null),
    // 三观（S4.5）：行为日志 + 两难选择只是计数，面板先给「有没有真的在记」
    safe('values', () => valuesMod?.readAll?.(), null),
    // 判据四的倾向：两次之后看次数（现在只看「说实话 vs 不伤人」这一条）
    safe('values.tendency', () => valuesMod?.tendencyOf?.('honesty_vs_kindness'), null),
    // 「她怎么想」：最近三次真实思考链（读最近两天的全文，不依赖 index 的 40 字摘要）
    safe('thinking', () => thinking?.panelRecent?.({ limit: 3 }), null),
  ])

  // 模型卡（S8）：显示的必须是**生效档位**，不是配置里那串字。
  // 「设置里选了 high，实际跑的是 low」这类事，只有把生效值摊开才看得见（M4）。
  const llmCardRes = await safe('llm', () => llmCard({ cfg }), null)
  const loraIntakeRes = await safe('loraIntake', () => loraIntakeCard(), null)

  /* ---- 状态卡 ---- */
  const seven = m?.data?.seven ?? m?.seven ?? null
  const needs = m?.data?.needs ?? m?.needs ?? null
  const status = {
    // 判断「现在好不好」：不是算总分，而是看有没有明显的坏信号
    level: pickLevel({ seven, health }),
    mood: topMood(seven),
    energy: pickEnergy(needs),
  }

  /* ---- 今日卡 ---- */
  // 数来自审计，不再硬编 null。取不到的项仍然保持 null（不编 0）。
  const t = logs?.today ?? null
  const today = {
    draws: t ? (t['draw.ok'] ?? 0) : null,
    // 视频（2026-12-11）：以前一次都没数过，面板视频卡永远显示「今天还没出过视频」。
    // 只数成功条数与总秒数，失败在 tool.call 里有。
    videos: t ? (t['video.ok'] ?? 0) : null,
    edits: t ? (t['draw.edit'] ?? 0) : null,
    videoSeconds: logs?.todayVideoSeconds ?? null,
    replies: t ? (t['reply.out'] ?? 0) : null,
    // 她选择不说的次数：和「回了多少」并排显示，才不会被误读成「她坏了」
    silents: t ? (t['reply.silent'] ?? 0) : null,
    // 没办完的都算：open（等着）+ overdue（黄了）+ doing（正在办）——
    // 阶段 5 起新增 doing，不把「正在办」漏出这个卡，否则她明明在忙却显示 0。
    openPromises: Array.isArray(pr?.data?.items) ? pr.data.items.filter((p) => ['open', 'overdue', 'doing'].includes(p?.status)).length : null,
  }

  /* ---- 风险卡 ---- */
  const risky = []
  if (health?.stubs) {
    for (const [k, isStub] of Object.entries(health.stubs)) {
      if (isStub) risky.push(`${k} 还是空实现`)
    }
  }
  if (Array.isArray(tr)) {
    const unsettled = tr.filter((t) => t?.status === 'candidate' && (t?.count ?? 0) >= 1).length
    if (unsettled > 0) risky.push(`${unsettled} 条性格还在观察中`)
  }
  const risks = {
    items: risky.slice(0, 6),
    level: risky.length ? 'warn' : 'ok',
  }

  /* ---- 记忆占用 ---- */
  const memData = mem?.data ?? mem ?? null
  const injectedToday = logs && !logs.__error ? (logs.today?.['memory.inject'] ?? 0) : null
  const memCard = memData
    ? {
        count: Number(memData.count ?? memData.total ?? 0) || 0,
        cap: Number(memData.cap ?? memData.limit ?? cfg?.memory?.maxItems ?? 0) || 0,
        // 注入计量：审计里今天的 memory.inject 次数（面板「注入条数/注入率」用它，不硬编 0）
        injectedToday,
      }
    : null
  if (memData && memData.scopes != null && memCard) memCard.scopes = memData.scopes

  /* ---- 四层（S2-d）：§5.7.5 顺序：你和她 → 她活着吗 → 其他人 → 她怎么想 ---- */
  const bondScore = ownerBond?.data?.score ?? null
  const bondEvents = ownerBond?.ok ? Number(ownerBond.data?.events ?? 0) : null
  // 关系四档（v7 ① relation）：认得（说过话）/ 记得（往事召回 ≥1，未接）/
  // 在意（好感 ≥0 且 事件 ≥3）/ 亲近（好感 ≥+5 且 事件 ≥3）。
  // 「记得」要召回计数，dashboard 拿不到就不判 —— 档位只往前推进，不跳档。
  const relationStage = bondEvents == null
    ? null
    : bondEvents >= 3 && bondScore != null && bondScore >= 5
      ? 'close'
      : bondEvents >= 3 && bondScore != null && bondScore >= 0
        ? 'care'
        : bondEvents >= 1
          ? 'know'
          : 'stranger'
  const relation = bondEvents == null
    ? null
    : {
        stage: relationStage,
        events: bondEvents,
        score: bondScore,
        word: relationWord(bondScore),
      }
  // 她活着吗（v7 ① vital）：四格「在变/停着/没有」，答的是「是不是真在活着」，
  // 不是「回复率多少」。每格都带一句为什么 —— 只说红绿等于没说。
  const vital = {
    mood: {
      ok: Boolean(seven),
      note: seven ? '七维 decay 已接' : '取不到情绪快照',
    },
    memory: {
      ok: Boolean(memCard && memCard.count > 0),
      note: memCard ? `账上 ${memCard.count} 条` : '记忆取不到',
    },
    bond: {
      ok: bondEvents != null && bondEvents > 0,
      note: bondEvents != null ? `好感流水 ${bondEvents} 条` : 'bond 未建',
    },
    stance: {
      ok: Boolean(stanceRes?.ok && (stanceRes.data?.count ?? 0) > 0),
      note: stanceRes?.ok ? `${stanceRes.data?.count ?? 0} 条立场` : 'stance 未建',
    },
  }
  // 人格（v7 ④ persona）：三档只给中文 —— 观察中 / 已固化 / 已淘汰。
  // 裸内部值（candidate/primary/dropped）不上页面（ui-plan §6.2）。
  const persona = Array.isArray(tr?.data?.items)
    ? {
        items: tr.data.items.slice(0, 8).map((t) => ({
          topic: t.topic ?? null,
          status: t.status ?? null,
          statusZh: t.status === 'primary' ? '已固化' : t.status === 'dropped' ? '已淘汰' : '观察中',
          count: Number(t.count ?? 0) || 0,
        })),
        counts: {
          primary: tr.data.primary ?? null,
          candidate: tr.data.candidate ?? null,
          dropped: tr.data.dropped ?? null,
        },
      }
    : null
  const ownerLine = ownerLineRes?.data?.line ?? null
  const rosterItems = Array.isArray(rosterRes?.data?.items) ? rosterRes.data.items : null
  const stanceItems = Array.isArray(stanceRes?.data?.items) ? stanceRes.data.items : null
  // 「她自己的习惯」：不带 aboutWho 的 primary（主人偏好另有 ownerLine 那条线）
  const ownTraits = Array.isArray(tr?.data?.items)
    ? tr.data.items.filter((x) => x?.status === 'primary' && !x?.aboutWho).map((x) => x.topic)
    : null
  const judgmentTraits = Array.isArray(tr?.data?.items)
    ? tr.data.items.filter((x) => x?.type === 'judgment')
    : []
  const layers = {
    order: ['you', 'alive', 'others', 'herMind'],
    you: {
      title: '你和她',
      relation: relationWord(bondScore), // 词，不报数（G42）
      line: ownerLine, // 「我还记着…」/「你在我这儿…」，没东西就是空串
    },
    alive: {
      title: '她活着吗',
      level: status.level,
      mood: status.mood,
      energy: status.energy,
      replies: today.replies,
      silents: today.silents,
    },
    others: {
      title: '其他人',
      count: rosterItems?.length ?? null,
      items: rosterItems ?? null, // 谁 + 关系词 + 一句印象
    },
    herMind: {
      title: '她怎么想',
      stances: stanceItems?.map((x) => ({ topic: x.topic, position: x.position })) ?? null,
      traits: ownTraits, // 她自己的习惯（不带人）
      growth: growthRes?.data
        ? {
            stage: growthRes.data.stage,
            name: growthRes.data.name,
            look: growthRes.data.look,
            nextNeed: growthRes.data.nextNeed,
            // 面板「还差什么」要能把分数摊开（2026-12-14 02:34：「现在 3/0」这种话得看得见）
            bond: { score: growthRes.data.bond?.score ?? 0, events: growthRes.data.bond?.events ?? 0 },
            judgments: { count: growthRes.data.judgments?.count ?? 0, doubted: growthRes.data.judgments?.doubted ?? 0 },
          }
        : null,
      values: valuesRes?.data
        ? {
            behaviors: Array.isArray(valuesRes.data.behaviors) ? valuesRes.data.behaviors.length : 0,
            choices: Array.isArray(valuesRes.data.choices) ? valuesRes.data.choices.length : 0,
            tendency: tendencyRes?.data ?? null,
            // 「自己的判断」必须是 traits 里她第一人称说出的判断，不能拿回话日志凑数。
            judgments: judgmentTraits.length,
            judgmentItems: judgmentTraits.slice(-3).reverse().map((x) => ({
              topic: String(x.topic ?? '').slice(0, 40),
              text: String(x.judgment ?? '').slice(0, 80),
              status: x.status ?? null,
            })),
          }
        : null,
    },
  }
  // 四灯：记忆 / 好感 / 立场 / 人格 各自有没有真的落库（不是「接口存在」）
  const lights = {
    memory: Boolean(memCard && memCard.count > 0),
    bond: Boolean(ownerBond?.ok && (ownerBond.data?.events ?? 0) > 0),
    stance: Boolean(stanceRes?.ok && (stanceRes.data?.count ?? 0) > 0),
    traits: Array.isArray(tr?.data?.items) && tr.data.items.length > 0,
  }

  const data = {
    at,
    scope: scope || null,
    status,
    today,
    risks,
    memory: memCard,
    // 学习与蒸馏（2026-12-14 主人在面板找不到蒸馏）：只报计数与时间，不把整库搬进面板
    learning,
    // LoRA Intake 独立列表（面板可直接扫描/试跑/采用/拒绝；与 #lora 指令同源）
    loraIntake: loraIntakeRes,
    // 关系四档（阶段 9，v7 ① relation）：认得/记得/在意/亲近。
    relation,
    // 她活着吗四格（阶段 9，v7 ① vital）
    vital,
    // 人格三档（阶段 9，v7 ④ persona）：只给中文，不给 candidate/primary 裸值
    persona,
    // 成长卡（阶段 9，v7 ③）：观察中/已固化/已淘汰各几条 + 前 5 条词条。
    // 不编数：traits 取不到就整体 null，面板显示「取不到」。
    growth: tr?.data
      ? {
          primary: tr.data.primary ?? null,
          candidate: tr.data.candidate ?? null,
          dropped: tr.data.dropped ?? null,
          items: Array.isArray(tr.data.items)
            ? tr.data.items.slice(0, 5).map((t) => ({
                topic: t.topic ?? null,
                status: t.status ?? null,
                weight: typeof t.weight === 'number' ? Math.round(t.weight * 100) / 100 : null,
              }))
            : null,
        }
      : null,
    // 情绪七维（阶段 9，v7 ⑥）：面板画七维条，不自己猜
    moodSeven: (() => {
      const src = m?.data ?? m
      if (!src || typeof src !== 'object') return null
      return {
        seven: src.seven ?? null,
        needs: src.needs ?? null,
        valence: typeof src.valence === 'number' ? src.valence : null,
        intensity: typeof src.intensity === 'number' ? src.intensity : null,
      }
    })(),
    layers,
    lights,
    // 日志卡：多大、几条、有没有超上限、按分类的事件分布。
    // 面板「日志」区块直接显示，不用它自己算。
    logs: logs && !logs.__error
      ? {
          lines: logs.lines,
          bytes: logs.bytes,
          oldestAt: logs.oldestAt,
          newestAt: logs.newestAt,
          byClass: logs.byClass,
          byEvent: logs.byEvent,
          // 上限字段名对齐面板契约（auditStats 用 maxLines/maxBytes/keepDays）
          limits: logs.limits
            ? { lines: logs.limits.maxLines, bytes: logs.limits.maxBytes, days: logs.limits.keepDays }
            : null,
          over: logs.over,
          // 最近的状态变更：面板「最近」区块要显示的就是这个。
          // 只取 state-change，不取 noise —— 否则时间轴全是面板自己的刷新记录。
          recent: Array.isArray(recent)
            ? recent
                .filter((l) => l?.eventClass === 'state-change')
                .slice(-5)
                .map((l) => ({ at: l.at, event: l.event, data: pick(l) }))
            : null,
        }
      : null,
    draw,
    voice,
    channel,
    video,
    llm: llmCardRes,
    ticks,
    // 「她怎么想」：最近三次思考的永久摘要（没有 gist 的短思考不入 index）
    thoughts: Array.isArray(think?.data?.items)
      ? think.data.items.map((t) => ({ at: t.at, gist: t.gist, topic: t.topic ?? null }))
      : null,
    // 审计卡：事件登记了多少类、日志读不读得到（面板据此显示「未接审计」）
    audit: {
      registered: auditMod?.REGISTERED_EVENTS ? Object.keys(auditMod.REGISTERED_EVENTS).length : null,
      classes: auditMod?.EVENT_CLASSES ?? null,
      readable: Boolean(logs && !logs.__error),
    },
    // 最近 5 条状态变更（顶层，面板「最近」区块用；logs.recent 保留给日志卡）
    recent: Array.isArray(recent)
      ? recent
          .filter((l) => l?.eventClass === 'state-change')
          .slice(-5)
          .map((l) => ({ at: l.at, event: l.event, eventClass: l.eventClass }))
      : null,
    // 哪些项取不到：面板据此显示「取不到」，而不是把 null 当 0
    degraded: [m, tr, mem, pr, health, logs, recent, draw, voice, channel, video, ticks, ownerBond, ownerLineRes, rosterRes, stanceRes, growthRes, valuesRes, tendencyRes, think, loraIntakeRes]
      .filter((x) => x && typeof x === 'object' && x.__error)
      .map((x) => x.__error),
    // 数据来源标注，让面板知道自己拿到的是真数据还是降级结果
    sources: {
      mood: m != null && !m.__error,
      traits: tr != null && !tr.__error,
      memory: mem != null && !mem.__error,
      promise: pr != null && !pr.__error,
      health: health != null && !health.__error,
      audit: logs != null && !logs.__error,
      draw: draw != null && !draw.__error,
      voice: voice != null && !voice.__error,
      channel: channel != null && !channel.__error,
      llm: llmCardRes != null && !llmCardRes.__error,
      video: video != null && !video.__error,
      ticks: Array.isArray(ticks),
      loraIntake: loraIntakeRes != null && !loraIntakeRes.__error,
    },
  }

  // eventClass 是**第三个参数**（opts），不是 data 的字段。
  // 以前写在 data 里 = 没生效还把分类塞进记录；而 panel.summary 当时又没登记，
  // 结果是「调了 audit 但一个字节都没写」。现在两处都修了。
  void audit('panel.summary', { scope: scope || null, degraded: data.degraded.length }, { eventClass: 'noise' })

  return { ok: true, data }
}

/**
 * 从一条审计记录里挑出面板要显示的业务字段。
 *
 * 为什么要挑：记录里混着 at / event / eventClass 这些元信息，
 * 面板已经知道事件名和时间了，再塞一遍是噪声。
 * 只留最多 4 个字段，也顺手挡住「某天有人往 data 里塞了一大坨」把面板挤爆。
 */
function pick(record) {
  const out = {}
  let n = 0
  for (const [k, v] of Object.entries(record ?? {})) {
    if (k === 'at' || k === 'event' || k === 'eventClass') continue
    if (n >= 4) break
    out[k] = typeof v === 'string' && v.length > 80 ? `${v.slice(0, 80)}…` : v
    n += 1
  }
  return out
}

/** 出图额度卡：只读频率文件，不做任何记账 */
/**
 * 学习与蒸馏卡：只读两个 JSON，报计数与「最近一次蒸馏」。
 * 主人 2026-12-14：「面板和设置还看不到蒸馏相关的」——面板要能直接看到学了多少、最后一蒸是什么时候。
 */
async function learningCard({ cfg }) {
  const readJson = async (p) => {
    try {
      return JSON.parse(await readFile(p, 'utf8'))
    } catch {
      return null
    }
  }
  const drawFile = String(cfg?.draw?.learnFile ?? '').trim() || 'D:/AI/大肥鱼/状态/draw-learn.json'
  const personaFile = String(cfg?.persona?.distill?.file ?? '').trim() || 'D:/AI/大肥鱼/状态/persona-learn.json'
  const d = await readJson(drawFile)
  const rawP = await readJson(personaFile)
  // 走同一份 normalize：面板看到的候选与指令看到的一致（坏候选/回声已清掉）。
  const p = rawP ? normalizePersona(rawP) : null
  const cnt = (a) => (Array.isArray(a) ? a.length : 0)
  const ts = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0)
  const cleanCandidate = (c) => ({
    id: String(c?.id ?? '').slice(0, 40),
    kind: String(c?.kind ?? '').slice(0, 20),
    text: String(c?.text ?? '').slice(0, 60),
    evidence: String(c?.evidence ?? '').slice(0, 80),
  })
  return {
    draw: {
      file: drawFile,
      exists: Boolean(d),
      enabled: cfg?.draw?.learnEnabled !== false,
      every: Number(cfg?.draw?.distillEvery) || 12,
      experience: cnt(d?.experience),
      negatives: cnt(d?.negatives),
      learned: cnt(d?.learned),
      lastDistillAt: ts(d?.lastDistillAt),
    },
    persona: {
      file: personaFile,
      exists: Boolean(p),
      enabled: cfg?.persona?.distill?.enabled !== false,
      candidates: cnt(p?.candidates),
      adopted: cnt(p?.adopted),
      lastDistillAt: ts(p?.lastDistillAt),
      // 面板要能直接采纳/拒绝，不能只知道条数；仍是只读快照，写动作走 POST action。
      items: (Array.isArray(p?.candidates) ? p.candidates : []).map((c, index) => ({
        ...cleanCandidate(c),
        createdAt: ts(c?.createdAt),
        // 指令 #人设 采纳 N 用的是存储顺序；面板展示可按时间排序，但编号仍要用它。
        index,
      })),
      adoptedItems: (Array.isArray(p?.adopted) ? p.adopted : []).slice(-5).map(cleanCandidate),
    },
    ok: true,
  }
}

async function drawCard({ cfg, at }) {
  const q = await import('../capability/queue.js').catch(() => null)
  if (!q?.loadQuota || !q?.quotaToObject) return null
  const quotaFile = cfg?.draw?.quotaFile ?? dataPath(q.QUOTA_FILE)
  const obj = q.quotaToObject(q.loadQuota(quotaFile), at)
  const hits = obj?.hits ?? {}
  let used = 0
  for (const arr of Object.values(hits)) used += Array.isArray(arr) ? arr.length : 0
  const defaults = q.QUEUE_DEFAULTS ?? {}
  const qcfg = cfg?.draw?.queue ?? {}
  const pickNum = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb)
  return {
    // 每人每天上限（群聊口径；私聊另有 perUserPerDayDm，面板当前只显示主口径）
    quota: pickNum(qcfg.perUserPerDay ?? defaults.perUserPerDay, null),
    // 24 小时内已记账的请求数（所有 key 合计；不是「今天已用」）
    used,
    concurrency: pickNum(qcfg.concurrency ?? defaults.concurrency, null),
    maxPending: pickNum(qcfg.maxPending ?? defaults.maxPending, null),
    // 同时最多几组 LoRA
    loras: Number(cfg?.draw?.loras?.max) || null,
    // 编辑/改图：不是独立引擎，是 qwen 指令编辑分支；faceLock 管「脸自动贴回原图」
    edit: {
      branch: 'edit',
      faceLock: cfg?.draw?.faceLock?.enabled !== false,
      python: Boolean(cfg?.draw?.faceLock?.pythonPath),
    },
    ok: true,
  }
}

/**
 * 视频卡：只摊配置面，不 ping ComfyUI。
 * 面板「功能状态」要一条灯：开没开、底模三件套填没填、落哪。
 * 真跑通不通由 #视频 自己回话（会带 ComfyUI 的原始错误）。
 */
function videoCard({ cfg }) {
  const v = cfg?.video ?? {}
  const models = v.models ?? {}
  return {
    enabled: v.enabled !== false,
    unetHigh: String(models.unetHigh ?? ''),
    unetLow: String(models.unetLow ?? ''),
    clip: String(models.clip ?? ''),
    vae: String(models.vae ?? ''),
    seconds: Number.isFinite(Number(v.seconds)) ? Number(v.seconds) : null,
    steps: Number.isFinite(Number(v.steps)) ? Number(v.steps) : null,
    width: Number.isFinite(Number(v.width)) ? Number(v.width) : null,
    height: Number.isFinite(Number(v.height)) ? Number(v.height) : null,
    outDir: v.outDir ? String(v.outDir) : null,
    quality: String(v.quality ?? ''),
    fps: Number.isFinite(Number(v.fps)) ? Number(v.fps) : null,
    template: String(v.workflowPath ?? '').split(/[\\\\/]/).pop(),
    loras: { enabled: v.loraEnabled !== false, max: Number.isFinite(Number(v.loraMax)) ? Number(v.loraMax) : null },
    ok: true,
  }
}

/** 语音卡：engine/silk 是否就绪，模型路径给面板显示 */
async function voiceCard() {
  const v = await import('./voice.js').catch(() => null)
  const d = (await v?.diagnose?.()) ?? null
  if (!d) return null
  return {
    engine: d.engine === true,
    silk: d.silk === true,
    model: String(d.model ?? ''),
    sampleRate: Number(d.sampleRate) || null,
    ok: true,
  }
}

/** 模型卡：provider/model + 生效档位（不是配置文本）+ 传输方式 */
async function llmCard({ cfg }) {
  const e = await import('../llm/effort.js').catch(() => null)
  const l = cfg?.llm ?? {}
  const configured = String(l.reasoningEffort ?? '').trim()
  // 群聊是主场景；配置为空时看分档表给的生效值，这正是 M4 要回读的东西
  const eff = e?.resolveEffort ? e.resolveEffort({ cfg, scene: 'group' }) : null
  return {
    provider: String(l.provider ?? ''),
    model: String(l.model ?? ''),
    configured: configured || 'auto',
    effort: eff?.ok ? eff.effort : null,
    effortSource: eff?.ok ? eff.source : null,
    transport: String(l.transport ?? 'host'),
    // 本机模型兜底（2026-12-11）：面板上要看得见它开没开、指向哪个模型
    local: {
      enabled: l.local?.enabled === true,
      model: String(l.local?.model ?? ''),
      baseUrl: String(l.local?.baseUrl ?? ''),
      // 用途是全流程共享的（2026-12-12：面板要把「它到底管什么」写出来）
      uses: ['聊天兜底', '人格蒸馏', '画图提示词扩写', '画风判定'],
      note: '云端没余额/超时才接；画图或学习忙时跳过（GPU 错峰）',
    },
    ok: true,
  }
}

/** 通道卡：配置 + 最近一次传输状态 + 适配器能力（只读，不发起连接） */
async function channelCard({ cfg, auditMod }) {
  const [reg, boot] = await Promise.all([
    import('./registry.js').catch(() => null),
    import('./bootstrap.js').catch(() => null),
  ])
  const qq = cfg?.transport?.qq ?? {}
  const url = String(qq.url ?? '').trim()
  let st = boot?.getTransportStatus?.() ?? null
  let lastSeenAt = Number(st?.at) || null
  // 进程刚起、还没连过时，回审计里找最近一次状态 ——
  // 否则面板会把「上次其实连上了」显示成「未知」，等于让人以为坏了。
  if (!st && url) {
    const lines = (await auditMod?.readAudit?.({ tail: 60 })) ?? []
    const last = [...lines].reverse().find(
      (l) => l?.event === 'transport.status' || l?.event === 'transport.offline',
    )
    if (last) {
      st = last.event === 'transport.offline'
        ? { state: 'offline', ...pick(last) }
        : { ...pick(last) }
      lastSeenAt = Number(last.at) || null
    }
  }
  const chans = reg?.listChannels?.() ?? []
  const qqChan = reg?.getChannel?.('qq') ?? chans.find((c) => c?.id === 'qq') ?? null
  // 能力是对象（text:true, image:true...），面板要的是「开了哪些」的数组；
  // 没连上时 registry 里没有适配器 → null（面板显示「未连接，能力未知」，不是假装有）
  const caps = qqChan?.capabilities && typeof qqChan.capabilities === 'object'
    ? Object.entries(qqChan.capabilities).filter(([, v]) => v).map(([k]) => k)
    : null
  const tg = cfg?.transport?.telegram ?? {}
  const tgSt = (st && typeof st.telegram === 'object' ? st.telegram : null) ?? null
  const tgCapsArr = (() => {
    const a = reg?.getChannel?.('telegram') ?? chans.find((c) => c?.id === 'telegram') ?? null
    return a?.capabilities && typeof a.capabilities === 'object'
      ? Object.entries(a.capabilities).filter(([, v]) => v).map(([k]) => k)
      : null
  })()
  return {
    // 没配 url = 明确 off；配了但没状态可读 = unknown（不是假装正常）
    state: String(st?.state ?? (url ? 'unknown' : 'off')),
    url: maskUrl(url),
    selfId: String(qq.selfId ?? '') || null,
    attempts: Number(st?.attempts) || 0,
    backlog: Number(st?.backlog) || 0,
    // 适配器能力：bootstrap 连 QQ 时注册进 registry；没连上就是 null
    caps,
    lastSeenAt,
    // Telegram：独立一栏，没配 token 就明确 off，不混进 QQ 的状态里
    telegram: {
      configured: Boolean(String(tg.token ?? '').trim()),
      state: String(tgSt?.state ?? (String(tg.token ?? '').trim() ? 'unknown' : 'off')),
      bot: tgSt?.bot?.username ?? null,
      attempts: Number(tgSt?.attempts) || 0,
      lastError: String(tgSt?.lastError ?? '') || null,
      lastSeenAt: Number(tgSt?.at) || null,
      caps: tgCapsArr,
    },
  }
}

/** URL 脱敏：只留协议+主机端口，路径/查询/账号口令全部打码 */
function maskUrl(url) {
  const s = String(url ?? '').trim()
  if (!s) return ''
  const m = /^([a-z]+:\/\/[^/?#]+)([^?#]*)(?:\?[^#]*)?(?:#.*)?$/i.exec(s)
  if (!m) return '…'
  const host = m[1].replace(/\/\/.*@/, '//***@')
  return m[2] ? `${host}/…` : host
}

/** 从七维里挑最突出的那个（绝对值最大） */
function topMood(seven) {
  if (!seven || typeof seven !== 'object') return null
  let best = null
  for (const [k, v] of Object.entries(seven)) {
    const n = Number(v)
    if (!Number.isFinite(n)) continue
    if (!best || Math.abs(n) > Math.abs(best.value)) best = { name: k, value: n }
  }
  return best
}

/** 精力：needs 里找 energy，没有就 null（不编 0） */
function pickEnergy(needs) {
  if (!needs || typeof needs !== 'object') return null
  const raw = needs.energy ?? needs.精力
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

/** 总体状态：只看有没有坏信号，不做加权评分 */
function pickLevel({ seven, health }) {
  if (health?.stubs) {
    const stubbed = Object.values(health.stubs).filter(Boolean).length
    // 超过一半是空实现，说「正常」就是骗人
    if (stubbed > Object.keys(health.stubs).length / 2) return 'warn'
  }
  if (seven) {
    const bad = Math.max(
      Math.abs(Number(seven.fear) || 0),
      Math.abs(Number(seven.anger) || 0),
      Math.abs(Number(seven.sadness) || 0),
    )
    if (bad >= 0.8) return 'warn'
  }
  return 'ok'
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []
  const push = (name, pass, got) => cases.push({ name, pass, got })

  // 纯函数部分
  push('topMood 取绝对值最大的', topMood({ joy: 0.3, fear: -0.9 }).name === 'fear')
  push('topMood 空对象返回 null', topMood({}) === null)
  push('topMood 非对象返回 null', topMood(null) === null)

  push('pickEnergy 读 energy', pickEnergy({ energy: 42 }) === 42)
  push('pickEnergy 缺失返回 null 不编 0', pickEnergy({}) === null)
  push('pickEnergy 非数字返回 null', pickEnergy({ energy: 'x' }) === null)

  push('pickLevel 空实现多时报警', pickLevel({ health: { stubs: { a: true, b: true, c: false } } }) === 'warn')
  push('pickLevel 强负面情绪报警', pickLevel({ seven: { fear: 0.9 } }) === 'warn')
  push('pickLevel 一切正常时 ok', pickLevel({ health: { stubs: { a: false } }, seven: { joy: 0.5 } }) === 'ok')

  // 通道卡脱敏：token/账号口令绝不能出现在面板返回值里
  push('maskUrl 去掉查询串', maskUrl('ws://127.0.0.1:3001/ws?access_token=secret') === 'ws://127.0.0.1:3001/…')
  push('maskUrl 打码账号口令', maskUrl('ws://u:p@host:1/x') === 'ws://***@host:1/…')
  push('maskUrl 空 url 返回空串', maskUrl('') === '')

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
