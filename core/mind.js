/**
 * 核心入口：handle(event) → Reply | null
 *
 * 这是整条链路的骨架。阶段 0 的职责：
 *   · 事件从 inbound 走到 reply 全程通
 *   · 四个业务模块（情绪/记忆/人格/承诺）都还是 stub —— 允许
 *   · 真正做事的是基础设施：config / auditor / persona / scheduler / taskguard
 *
 * 铁律：core/ 绝不 import channels/ 或 sources/。
 * 本文件只认 Event 结构，不认「消息从 QQ 来还是从 web 来」。
 */
import { makeEvent, makeReply, validateEvent, validateReply, sceneOf } from './event.js'
import { loadConfig, saveConfig } from './infra/config.js'
import { auditSync, audit } from './infra/audit.js'
import { check as gateCheck, claimOwner, isOwnerEvent } from './gate.js'
import { quietNow, maybeWander } from './presence.js'

/** 陌生人私聊提示的去重表（谁在什么时候被提示过）。24h 一次，避免一开口就刷屏。 */
const strangerNoticeShown = new Map()
const STRANGER_NOTICE_TTL = 24 * 3600 * 1000

/** 测试用：清掉去重记忆。 */
// gate:test-only
export function resetStrangerNotices() {
  strangerNoticeShown.clear()
}

/** 陌生人第一次私聊时，给一句能感知的提示；群里一律保持静默（乱群不能刷）。 */
const STRANGER_NOTICE_LINES = [
  '我不认识你诶。先去跟主人说一声，让他把我加进名单，我就能跟你聊了。',
  '诶，你是谁呀？名单里没有你——让主人加一下再来嘛。',
  '陌生面孔哦。先让主人把我放进你的会话，不然我只能装没看见。',
]

function strangerNoticeFor(ev, cfg, now) {
  if (cfg?.scope?.strangerNotice === false) return ''
  if (sceneOf(ev?.scope) !== 'c2c') return ''
  const who = String(ev?.who ?? '')
  if (!who) return ''
  const last = strangerNoticeShown.get(who) ?? 0
  if (now - last < STRANGER_NOTICE_TTL) return ''
  strangerNoticeShown.set(who, now)
  // 按人轮换：不同陌生人不重样，同一个 24h 内只会看到一次（T1 不机械）
  let h = 0
  for (const ch of who) h = (h * 31 + ch.codePointAt(0)) >>> 0
  return STRANGER_NOTICE_LINES[h % STRANGER_NOTICE_LINES.length]
}
import { buildPersona } from './persona.js'
import { createNativeWeb } from './websearch-native.js'
import * as principles from './principles.js'
import { redactOutbound } from './infra/redact.js'
import * as mood from './mood.js'
import * as memory from './memory.js'
import * as traits from './traits.js'
import * as promise from './promise.js'
import * as bond from './bond.js'
import * as stance from './stance.js'
import * as people from './people.js'
import * as relations from './relations.js'
// 2026-12-14 02:35：好感/看法的生产写入（主人：「好感、看法还没有写入点」）
import * as interaction from './interaction.js'
import * as thinking from './thinking.js'
import { rememberDraw, redrawSpec, isRedrawAsk } from './drawRecent.js'
import { isCommandOnlyDraw, effectiveAllowedTools } from './drawMode.js'
import * as catchphrase from './catchphrase.js'
import * as values from './values.js'
import * as experience from './experience.js'
import * as intent from './intent.js'
import * as reply from './reply.js'
import * as voice from './voice.js'
import * as commands from './commands.js'
import * as vitality from './vitality.js'
import { isDrawRequest, isEditAsk, lockIntent } from './intent.js'
import { naturalEditRoute } from './naturalEdit.js'
import { pickIdea } from './drawIdeas.js'
import { authorPrompts } from './drawDirector.js'
import { topExamples, topNegatives } from './drawExperience.js'
import { loadLearn } from './learnStore.js'
import { topicOf } from './topic.js'
import { BUDGET_MS } from './weights.js'
import * as registry from './registry.js'

/**
 * C 方案（内存层）：这次该读「谁」的人物记忆。
 *
 * 规则：
 *   1 群聊 / 私聊 → 说话人 `ev.who`（同一个人在别的群、别的私聊里也是同一份人物记忆）；
 *   2 开发会话（web/dev/session 等非群非私聊）→ 用 `identity.devPerson` 指的 uid，
 *      这样「在 Web 里跟她聊」和「在群里跟她聊」读的是同一个人的记忆；
 *   3 `memory.personLayer=false` → 一律 null（退回纯 scope 行为）。
 */
function personForScope(ev, cfg) {
  if (cfg?.memory?.personLayer === false) return null
  const scope = String(ev?.scope ?? '')
  const devPerson = String(cfg?.identity?.devPerson ?? '').trim()
  if (devPerson && sceneOf(scope) === 'web') return devPerson
  return String(ev?.who ?? '').trim() || null
}

/* ---------------- 阶段 1~4 的 stub 区 ----------------
 * 这些函数现在都是空实现。接口在、链路通，就算阶段 0 达标。
 * 真实现放到对应阶段，不允许提前注册空的 tick。
 */

/** 情绪（阶段 1 已实现，见 core/mood.js） */
export const moodStub = {
  decay() {
    return {}
  },
  snapshot() {
    return { seven: {}, needs: {} }
  },
  line() {
    return ''
  },
}

/** 记忆（阶段 2 实现） */
export const memoryStub = {
  add() {
    return null
  },
  query() {
    return []
  },
  knows() {
    return { ok: true, data: false }
  },
  sweep() {
    return { dropped: 0 }
  },
}

/** 人格（阶段 3 实现） */
export const traitsStub = {
  pick() {
    return { durable: [], tentative: [] }
  },
  review() {
    return { reviewed: 0 }
  },
}

/** 承诺（阶段 4 实现） */
export const promiseStub = {
  due() {
    return { ran: 0 }
  },
}

/** 意图（阶段 5 实现） */
export const intentStub = {
  decide(ev) {
    // 阶段 0 的占位判断：有人说话就回，够跑通链路
    return { reply: true, reason: 'stub', signal: 'soft' }
  },
}

/** 回复组装（阶段 5 实现） */
export const replyStub = {
  compose({ ev }) {
    return { text: `（stub）收到来自 ${ev.scope} 的一句：${ev.text}` }
  },
}

/* ---------------- 依赖注入 ----------------
 * 阶段 1~5 各自把自己的实现塞进来，mind 不改。
 */
const impl = {
  mood,
  memory,
  traits,
  promise,
  intent,
  reply,
  // 体验层与好感：以前 impl 里没有 experience，mind 里那几处
  // impl.experience.* 全被 try/catch 吞掉 —— 「刚才的对话」「我又没做到」
  // 从来没进过上下文。S1-f 顺手补上（见 open-items）。
  experience,
  bond,
  stance,
  people,
  // 关系层（G-5）：谁和谁常一起出现 —— 只从「接话 + 点名」长，不给数字口径。
  relations,
  // 思考链（阶段 3.5）：回话的 reasoning 落盘。和 experience 一样，
  // 以前 impl 里没有它，接线时忘掉就静默断掉 —— 单元自检拦不住，stage42 拦。
  thinking,
  // 口头禅（阶段 6 / S6-b）：从她说出去的话里按 scope 统计，不预置清单。
  catchphrase,
  // 三观（阶段 4.5）：行为日志 + 两难取舍。判据与接线见 values.js 头注释。
  values,
  llm: null,
  // 宿主 DeepSeek 账号服务（ctx.get('deepseekAccount')）：
  // 官方服务端联网（websearch-native）用它取推理凭证，没登录时为 null。
  account: null,
  capabilities: null,
}

export function install(partial = {}) {
  for (const [k, v] of Object.entries(partial)) {
    if (v != null) impl[k] = v
  }
  return { ok: true, data: Object.keys(impl) }
}

// gate:test-only
export function currentImpl() {
  return { ...impl }
}

/* ---------------- relation 真算 ---------------- */

/**
 * relation 真算（阶段 0 §5.2 的最小版）。
 *
 * 只回答一件事：这个人对她来说是主人、认得的人、还是陌生人。
 * 好感 / 关系四层是阶段 2 的事（v12 §12.1），这里**不做**。
 *
 * 判定顺序（kickoff §5.3「甲」口径）：
 *   1. 没有 who → stranger（机器人自己发的事件不该算认得了谁）
 *   2. who 在 `cfg.roles.owners` 里 → owner（主人身份来自设置，不靠猜）
 *   3. 本域里有过这个人的记忆 → familiar
 *   4. 其余 → stranger
 *
 * 用 `memory.knows` 而不是 `memory.query`：后者会 hits+1 并重置半衰，判关系不该改记忆。
 */
export async function relationOf({ who, scope, channel, cfg, memory } = {}) {
  if (who == null || String(who) === '') return 'stranger'
  if (isOwnerEvent({ who, channel }, cfg)) return 'owner'
  try {
    const k = await memory?.knows?.(scope, who)
    if (k?.ok && k.data) return 'familiar'
  } catch {
    /* 记忆坏了只影响「认得」判断，不许把整条链路带崩 */
  }
  return 'stranger'
}

/* ---------------- 主流程 ---------------- */

/** 失败 stage → 给用户的一句话（方案 §7.2 对照表） */
const DRAW_FAIL_LINE = {
  input: '想画什么呀？',
  gate: '本鱼这会儿不画图哦。',
  workflow: '生图没配好（缺少工作流模板），这事得让主人看一眼。',
  client: '呜，连不上出图的地方，ComfyUI 大概没开。',
  queue: '这会儿排不上啦，等会儿再画？',
  comfy: '出图那边报错了，呜。',
  run: '画到一半出岔子了。',
}

/* ---------------- 画前询问（主人 2026-12-08 定） ---------------- */
// 只说「画」不直接出图：先问尺寸/快慢/张数。下一句补了参数就画；2 分钟内有效。
const drawAsk = new Map()
const ASK_TTL_MS = 120 * 1000
const SPEC_RE = /(\d\s*k|小图|草图|草稿|标清|高清|精修|细画|快跑|优质|高质量|张数|抽卡|画\s*[1-3]\s*张|[1-3]\s*张|种子\s*\d+)/i
const ASK_LINE = '想画什么呀？说清：1K 还是 2K、快跑还是精修、几张（1-3）。说清了本鱼就开画。'

function askKeyOf(ev) {
  return `${ev?.scope ?? ''}|${ev?.who ?? ''}`
}

/**
 * 自然语言画图要不要放行（主人 2026-12-11 20:46 定的规矩）。
 *
 * 私聊：想说就说，不用 @。
 * 群聊：**必须 @ 她（或被点名/她主动）才画**；不 @ 就只能走 #画 / #生图 这类指令。
 * 这条只在自然语言这一层生效；命令层和主动画图（selfDraw/proactive）不受影响。
 */
export function allowNaturalDraw(ev, cfg = null) {
  // command 模式只认显式 #指令：自然语言画图、重画、带图编辑、自然锁脸都不再触发。
  if (cfg && isCommandOnlyDraw(cfg)) return false
  const scope = String(ev?.scope ?? '')
  if (sceneOf(scope) !== 'group') return true
  return ev?.mentionsMe === true || ev?.toMe === true || ev?.proactive === true || ev?.selfDraw === true
}

/** 从一句话里取要画几张：1-3。抽卡没说张数时给 2。 */
export function countOf(text) {
  const s = String(text ?? '')
  const m = s.match(/(?:抽卡\s*|画\s*)?([1-3])\s*张/)
  if (m) return Number(m[1])
  // 中文数字（2026-12-09 审计发现「画两张」只算 1 张）
  const cn = s.match(/(?:画\s*)?([一二两三四五])\s*张/)
  if (cn) return ({ 一: 1, 二: 2, 两: 2, 三: 3, 四: 3, 五: 3 })[cn[1]] ?? 1
  // 抽卡不归我管（2026-12-09 主人报「抽卡完全不对」：那是另一个 bot 的卡面）
  if (/多张/.test(s)) return 2
  return 1
}

/**
 * 执行一次画图请求。
 *
 * 两个设计约束：
 *   1 失败必须说清是哪一环（方案 H4）。只说「画不出来」对排查毫无用处。
 *   2 capability/draw.js 是**动态 import** —— core 静态依赖它会让
 *      「只用聊天」的部署也被迫带着 ComfyUI 那一摊。
 *
 * @param {object} ev
 * @param {{cfg:object, at:number, target?:string}} opts
 */
/**
 * 画图请求：立刻回一句，图在后台画（v12 §8.4 R1/R2）。
 *
 * 为什么必须拆开：画一张图 20~60 秒，而「回一句话」的预算是 25 秒。
 * 画图卡在回复链路上，结果是「她一直不回」——用户看到的是失联，不是出图。
 * 画完以后走 opts.deliver（接线层注入的发送函数）把另一条带图的回复发出去。
 * 没有 deliver（比如测试/无连接）时记 draw.dropped，绝不假装发出去了。
 */
async function replyDrawInBackground(ev, opts = {}) {
  void audit('draw.queued', { scope: ev.scope, target: opts.target ?? 'none', eventClass: 'decision' })
  const count = Math.max(1, Math.min(3, Number(opts.count) || 1))
  /**
   * 「轮到你了」只在**真的排过队**时喊一次。
   *
   * 为什么要喊：现在人看到的是「好，我去画。」然后**沉默**到图出来
   * （20~60 秒）；排在别人后面时这沉默可能是几分钟 —— 那看起来就是丢了。
   * 轮到时说一句，等待就变成可解释的。
   *
   * 为什么不用排队时不喊（2026-12-08 主人要求）：队是空的、或者刚好没人占着时，
   * 她说完「我去画」紧接着就插进来一句「轮到你了，这就画。」——纯噪音，
   * 本来就在画了，读者只会觉得她话多。所以只有 `aheadBefore > 0`（前面还有人）
   * 才值得说；`aheadBefore === 0` 就是直接开跑，不开口。
   *
   * 为什么不按张喊：一次「画 2 张」是第一张到队头就接着画第二张，
   * 中间再喊一次只是噪音。
   */
  let greeted = false
  const onTurn = (info) => {
    if (greeted) return
    greeted = true
    const ahead = Number(info?.aheadBefore) || 0
    // 没排队：直接开跑，不提醒（提醒只用来解释「为什么还没出图」）
    if (ahead <= 0) return
    // 2026-12-08 06:44 主人问「数量会根据排队数量更新吗」：
    // 数字是**排进来那一刻**的快照，不会随队伍滚动刷新（刷屏又慢）；
    // 轮到时报的是「前面都画完了」，不再报一个过时数字。
    const text = `轮到本鱼啦，这就画。`
    deliver(text)
  }
  /**
   * 排上那一刻的确认（ComfyUI 自己在忙时）。
   *
   * 以前这时候什么都不说，人要等几分钟才知道「原来排上了」；
   * 现在排进队立刻回一句，数字是**当时**前面还有几个（快照，不滚动）。
   */
  const onDefer = (info) => {
    const reason = String(info?.reason ?? '')
    if (!reason.endsWith('-queued')) return // 只报「排上了」，纯 defer（没排）走别的文案
    const ahead = Number(info?.ahead) || 0
    deliver(ahead > 0 ? `排上啦，前面还有 ${ahead} 张，轮到本鱼就画。` : `排上啦，这就画。`)
  }
  function deliver(text) {
    if (typeof opts.deliver !== 'function') {
      // 没有出口时如实记一笔，不假装发出去了
      void audit('draw.dropped', { scope: ev.scope, reason: 'no-deliver', eventClass: 'decision' })
      return
    }
    try {
      const r = opts.deliver({ text, media: [] }, ev)
      if (r && typeof r.then === 'function') r.catch(() => {})
    } catch {
      /* 发送失败由 deliver 自己记账 */
    }
  }
  const task = (async () => {
    // 2026-12-10 主人：「她想不出高质量的自然语言提示词、风格还很固定」。
    // 导演层放在**后台任务**里跑：先把「我去画」回出去，不让人等模型写词；
    // 写不出来就回退作者给的 fallback（题材库/原话），绝不阻塞画图。
    let prompts = opts.prompts
    let fallbackText = ev.text
    let authoredStyle = String(opts.style ?? '')
    if (!prompts && opts.author && typeof opts.author === 'object') {
      // 经验/反例在独立学习文件里（2026-12-11 起不写 config）
      const learn = await loadLearn(opts.cfg).catch(() => null)
      const ai = await authorPrompts({
        text: String(opts.author.text ?? ev.text ?? ''),
        count,
        style: opts.author.style,
        cfg: opts.cfg,
        examples: topExamples(learn?.experience, 2),
        negatives: topNegatives(learn?.negatives, 2),
      })
      if (ai.ok) {
        prompts = ai.data.prompts
        authoredStyle = String(ai.data.style ?? '') || authoredStyle
      }
      if (opts.author.fallback) fallbackText = opts.author.fallback
      void audit('draw.author', {
        scope: ev.scope,
        by: ai.ok ? String(ai.data.by ?? 'host') : 'bank',
        style: String(ai.ok ? ai.data.style : opts.author.style ?? '').slice(0, 40),
        prompts: (prompts ?? []).slice(0, 2).map((x) => String(x).slice(0, 120)),
        count,
        error: ai.ok ? '' : String(ai.error ?? '').slice(0, 80),
        eventClass: 'decision',
      })
    }
    for (let i = 0; i < count; i += 1) {
      // 一次多张：导演层给了每张自己的 prompt 就用它的；否则沿用原话/题材库，由 splitMultiDraw 拆
      const perEv = prompts?.[i]
        ? { ...ev, text: prompts[i] }
        : fallbackText !== ev.text
          ? { ...ev, text: fallbackText }
          : ev
      const out = await runDraw(perEv, {
        cfg: opts.cfg,
        at: opts.at,
        target: opts.target,
        draw: opts.draw,
        style: authoredStyle || undefined,
        branch: opts.branch || undefined,
        onTurn,
        // 「第一张…第二张…」这种一次多图：第 i 张只画它自己那句（draw.js 的 splitMultiDraw 拆）
        variantIndex: i,
        variantTotal: count,
      })
      if (!out?.ok || !out.data) {
        // 失败也要有下文：她刚说完「我去画」，用户不能只等到沉默。
        // 把 stage 对应的人话发回去；没有出口时记 drop，不假装发出了。
        const say = String(out?.data?.say ?? '')
        if (say && typeof opts.deliver === 'function') {
          try {
            const r = opts.deliver({ text: say, media: [] }, ev)
            if (r && typeof r.then === 'function') r.catch(() => {})
          } catch {
            /* 发送失败由 deliver 自己记账 */
          }
        } else if (say) {
          void audit('draw.dropped', { scope: ev.scope, reason: 'no-deliver', eventClass: 'decision' })
        }
        break
      }
      if (typeof opts.deliver === 'function') {
        try {
          const r = opts.deliver(out.data, ev)
          if (r && typeof r.then === 'function') r.catch(() => {})
        } catch {
          /* 发送失败由 deliver 自己记账 */
        }
        // 提示词超预算时如实告诉用户「末尾哪几段没塞进去」，
        // 别让她画出来跟你说的不一样还一声不吭（2026-12-08 13:05 主人问「超预算了怎么保证」）。
        const warn = String(out.data?.warn ?? '').trim()
        if (warn) {
          try {
            const r = opts.deliver({ text: `注：${warn}`, media: [] }, ev)
            if (r && typeof r.then === 'function') r.catch(() => {})
          } catch {
            /* 同上 */
          }
        }
      } else {
        void audit('draw.dropped', { scope: ev.scope, reason: 'no-deliver', eventClass: 'decision' })
        break
      }
    }
  })().catch((err) => {
    void audit('draw.fail', { stage: 'background', error: String(err?.message ?? err), eventClass: 'decision' })
  })
  // 明确不 await：这就是「转后台」本身
  void task

  // 2026-12-09 主人嫌机械：同一句话反复出现像机器人。这里改成小随机
  const quickPool = count > 1
    ? [`行，${count} 张，本鱼慢慢画。`, `${count} 张是吧，画着。`, `哼，${count} 张，捯饬起来了。`]
    : ['好，本鱼去画。', '行，这就画。', '画着，等本鱼一会儿。']
  // 2026-12-11 主人嫌「突然来一句好，本鱼去画」莫名其妙：自画（announce:false）不预告，画完直接发图。
  if (opts.announce === false) return { ok: true, data: null }
  const quick = makeReply({ text: quickPool[Math.floor(Math.random() * quickPool.length)] })
  return { ok: true, data: quick.ok ? quick.data : null }
}

/**
 * 工具执行器：只执行配置里明确放行的能力（v12 §8.3 M1）。
 *
 * 默认 allowedTools 为空 = 不给她任何工具：机制在、默认关着，
 * 不因为「接了模型」就悄悄获得执行能力。要开哪些，写进 cfg.llm.allowedTools。
 */
function toolRunnerFor(cfg) {
  const allowed = effectiveAllowedTools(cfg).filter((x) => typeof x === 'string' && x)
  if (!allowed.length) return null
  // ev 必须透传：记忆类工具要靠 ev.scope 才知道该读写哪个群/私聊
  return async (name, args, ctx = {}) => {
    if (!allowed.includes(name)) throw new Error(`工具没放行：${name}`)
    // web 也是惰性注入（index.js 里塞 () => softGet(ctx,'web')）：
    // 宿主没装联网服务时 runTool 会明确回「这次没法上网」，不假装。
    // webNative 同理：官方服务端联网（core/websearch-native.js）需要账号凭证，
    // 每次按当前模型名现造一个实例——宿主 web 没有 search provider 时走这条线。
    if (!impl.abilities) throw new Error('能力表没装配（abilities 未注入）')
    return impl.abilities.runTool(name, args ?? {}, {
      cfg,
      ev: ctx.ev,
      web: impl.web,
      webNative: () => createNativeWeb({ account: impl.account, model: cfg?.llm?.model || 'deepseek-flash' }),
    })
  }
}

/** 给她看的工具清单（ToolSchema 形状，v12 §8.3）。默认空 = 不给工具。 */
/** 能力表是注入的（index.js 塞 impl.abilities），没注入时按需动态加载一次——core 不静态依赖 capability（v12 §12.1 G7）。 */
async function abilitiesMod() {
  if (impl.abilities) return impl.abilities
  try {
    impl.abilities = await import('../capability/abilities.js')
  } catch {
    impl.abilities = null
  }
  return impl.abilities
}

function abilitiesTextSync(cfg = {}) {
  return impl.abilities?.abilitiesText?.(cfg) ?? ''
}

function abilitiesDetailSync(cfg = {}) {
  return impl.abilities?.abilitiesDetail?.(cfg) ?? ''
}

/** 给她看的工具清单（ToolSchema 形状，v12 §8.3）。默认空 = 不给工具。 */
async function toolsFor(cfg) {
  const allowed = effectiveAllowedTools(cfg).filter((x) => typeof x === "string" && x)
  if (!allowed.length) return null
  const ab = await abilitiesMod()
  return ab ? ab.toolsFor(allowed) : null
}

async function runDraw(ev, opts = {}) {
  const cfg = opts.cfg ?? {}
  const scene = sceneOf(ev.scope)
  const userKey = String(ev.who ?? '')
  // 群聊才有 groupKey；私聊不吃每群限额
  const groupKey = scene === 'group' ? String(ev.scope).replace(/^group:/, '') : ''

  void audit('draw.request', {
    scope: ev.scope,
    scene,
    target: opts.target ?? 'none',
    eventClass: 'decision',
  })

  let draw
  try {
    // 注入优先（测试/宿主自定义），默认才是 capability/draw.js。
    // core 不静态 import capability（§8.5/G18），注入的只是个函数。
    draw = typeof opts.draw === 'function' ? opts.draw : (await import('../capability/draw.js')).draw
  } catch (err) {
    // 生图模块本身没装/坏了，不能把聊天也带崩
    void audit('draw.blocked', { reason: 'module', eventClass: 'decision' })
    return { ok: false, code: 'not_configured', error: `生图模块加载失败：${err?.message ?? err}` }
  }

  let r
  const seedM = String(ev.text ?? '').match(/种子\s*(\d{1,12})/)
  const seed = seedM ? Number(seedM[1]) : undefined
  try {
    r = await draw({
      text: ev.text,
      cfg,
      scene,
      scope: ev.scope,
      source: 'mind',
      target: opts.target,
      branch: opts.branch || undefined,
      userKey,
      who: userKey,
      groupKey,
      seed,
      style: opts.style,
      media: Array.isArray(ev.media) ? ev.media : undefined,
      // 一张一批里的第几张：多图描述按句拆，避免两个主体糊进一张
      variantIndex: Number.isFinite(Number(opts.variantIndex)) ? Number(opts.variantIndex) : 0,
      variantTotal: Number.isFinite(Number(opts.variantTotal)) ? Number(opts.variantTotal) : 1,
      // 「轮到你了」的通知一路上传：mind 决定说什么，队列决定什么时候说
      onTurn: typeof opts.onTurn === 'function' ? opts.onTurn : undefined,
      // 排上那一刻的确认（ComfyUI 自己忙时）也由 mind 说
      onDefer: typeof opts.onDefer === 'function' ? opts.onDefer : undefined,
      // 排队/忙闲/ComfyUI 都由 draw 内部按配置构造
    })
  } catch (err) {
    void audit('draw.fail', { stage: 'throw', error: String(err?.message ?? err), eventClass: 'decision' })
    return { ok: false, code: 'error', error: `出图异常：${err?.message ?? err}` }
  }

  // 2026-12-11 第 4 层：失败自愈。ComfyUI 没起、端口断、请求超时这类「等一会儿就好」的错，
  // 自动重试一次（4s 后）；排队/被拦/主动取消不重试（那不是故障）。
  const transient = (() => {
    const err = String(r?.error ?? '')
    const stage = String(r?.stage ?? '')
    if (['queue'].includes(stage)) return false
    return /ECONNREFUSED|ECONNRESET|fetch failed|socket hang up|timed out|timeout|502|503|504/i.test(err)
  })()
  if (!r?.ok && transient && opts._retried !== true) {
    void audit('draw.retry', { scope: ev.scope, stage: r?.stage, error: String(r?.error ?? '').slice(0, 120), eventClass: 'decision' })
    // 重试前先探活；ComfyUI 真没起、又配了启动命令，就拉起来再等（自愈，不影响聊天）
    try {
      const { healComfy } = await import('./comfy-heal.js')
      const healed = await healComfy({ cfg })
      void audit('draw.heal', { scope: ev.scope, ok: Boolean(healed?.ok), started: Boolean(healed?.started), already: Boolean(healed?.already), error: String(healed?.error ?? '').slice(0, 120), eventClass: 'state-change' })
    } catch (err) {
      void audit('draw.heal', { scope: ev.scope, ok: false, error: String(err?.message ?? err).slice(0, 120), eventClass: 'state-change' })
    }
    await new Promise((resolve) => setTimeout(resolve, 4000))
    const retry = await draw({
      text: ev.text,
      cfg,
      scene,
      scope: ev.scope,
      source: 'mind',
      target: opts.target,
      branch: opts.branch || undefined,
      userKey,
      who: userKey,
      groupKey,
      seed,
      style: opts.style,
      media: Array.isArray(ev.media) ? ev.media : undefined,
      variantIndex: Number.isFinite(Number(opts.variantIndex)) ? Number(opts.variantIndex) : 0,
      variantTotal: Number.isFinite(Number(opts.variantTotal)) ? Number(opts.variantTotal) : 1,
      onTurn: typeof opts.onTurn === 'function' ? opts.onTurn : undefined,
      onDefer: typeof opts.onDefer === 'function' ? opts.onDefer : undefined,
      _retried: true,
    }).catch(() => null)
    void audit('draw.retry', { scope: ev.scope, ok: Boolean(retry?.ok), error: String(retry?.error ?? '').slice(0, 120), eventClass: 'state-change' })
    if (retry?.ok) r = retry
  }

  if (!r?.ok) {
    const stage = r?.stage ?? 'run'
    void audit('draw.fail', {
      stage,
      code: r?.code ?? '',
      // 诊断分类一起记：面板问「最近老出什么问题」时靠它统计
      kind: r?.diag?.kind ?? '',
      error: String(r?.error ?? '').slice(0, 120),
      eventClass: 'decision',
    })
    // 把 stage 带出去，上层能据此决定是提示用户还是提醒主人
    return {
      ok: false,
      code: r?.code ?? 'error',
      error: r?.error ?? '出图失败',
      data: {
        stage,
        // 给用户看的那句：一句人话，说哪段坏了。
        //
        // 排队层（stage==='queue'）的报错**本身就是人话、还带数字**
        //（「前面还有 2 个」「今天已经画了 20 张」「这张不画了（已取消）」），
        // 照搬比查表准；查表那句只是没有具体数字时的兜底。
        say: (stage === 'queue' && r?.error ? String(r.error) : DRAW_FAIL_LINE[stage]) ?? '出图没成。',
        // 给要排查的人的那句：原因 + 怎么改。
        // 两句分开是有意的 —— 用户不需要知道 dependency_cycle 是什么，
        // 但主人需要知道该去动哪个文件。
        diag: r?.diag ?? null,
      },
    }
  }

  // 成功：记一笔，回一句带图的回复
  const d = r.data ?? {}

  // 2026-12-11 第 1 层：画完自己先看一眼（不合格重画一次，仍不行就如实说）。
  // 自检本身失败（没通道/超时）只当「没检查」，绝不影响发图。
  let checkLine = ''
  let checkInfo = null
  if (cfg?.draw?.selfCheck !== false) {
    const path0 = String(d.saved?.path ?? '')
    let check = null
    try {
      const [{ judgeDraw }, { generate }] = await Promise.all([
        import('./drawCheck.js'),
        import('../llm/index.js'),
      ])
      check = await judgeDraw({
        generate,
        imagePath: path0,
        text: ev.text,
        canvas: d.canvas,
        timeoutMs: Number(cfg?.draw?.selfCheckTimeoutMs) || 20000,
      })
    } catch (err) {
      check = { ok: false, error: String(err?.message ?? err).slice(0, 80) }
    }
    if (check?.ok) {
      checkInfo = { ok: check.data.ok, issues: check.data.issues, fix: check.data.fix }
      if (check.data.ok === false) {
        void audit('draw.check', {
          scope: ev.scope,
          ok: false,
          issues: check.data.issues,
          fix: check.data.fix,
          eventClass: 'decision',
        })
        let retried = false
        let retryOk = false
        if (cfg?.draw?.selfCheckRetry !== false) {
          retried = true
          const fix = check.data.fix || ''
          const retry = await draw({
            text: fix ? `${ev.text}，${fix}` : String(ev.text ?? ''),
            cfg,
      scene,
      scope: ev.scope,
      source: 'mind',
      target: opts.target,
      branch: opts.branch || undefined,
      userKey,
            who: userKey,
            groupKey,
            style: opts.style,
            media: Array.isArray(ev.media) ? ev.media : undefined,
            variantIndex: Number.isFinite(Number(opts.variantIndex)) ? Number(opts.variantIndex) : 0,
            variantTotal: Number.isFinite(Number(opts.variantTotal)) ? Number(opts.variantTotal) : 1,
            onTurn: typeof opts.onTurn === 'function' ? opts.onTurn : undefined,
            onDefer: typeof opts.onDefer === 'function' ? opts.onDefer : undefined,
          }).catch(() => null)
          if (retry?.ok && retry.data?.saved?.path) {
            r = retry
            retryOk = true
            void audit('draw.check', { scope: ev.scope, ok: true, action: 'retried', eventClass: 'state-change' })
          } else {
            checkLine = '这张没画好，本鱼重画了一次也没救回来。'
          }
        } else {
          checkLine = '这张可能不太对，凑合看看。'
        }
        void audit('draw.check', {
          scope: ev.scope,
          retried,
          retryOk,
          issues: check.data.issues,
          eventClass: 'decision',
        })
      } else {
        void audit('draw.check', { scope: ev.scope, ok: true, eventClass: 'decision' })
      }
    } else {
      void audit('draw.check', { scope: ev.scope, skipped: String(check?.error ?? 'unknown').slice(0, 60), eventClass: 'decision' })
    }
  }
  const dFinal = r.data ?? d

  // 「画得不行，重画一张」不用让用户再把提示词说一遍：记下这次的原话，
  // 重画/再来一张走同一条链路。只记内存，见 core/drawRecent.js。
  rememberDraw(ev.scope, { text: ev.text, target: opts.target, branch: String(opts.branch || dFinal.branch || '') })
  void audit('draw.ok', {
    scope: ev.scope,
    scene,
    seed: dFinal.seed,
    canvas: dFinal.canvas,
    loras: (dFinal.loras ?? []).map((x) => x.name),
    locked: dFinal.locked,
    ms: dFinal.ms,
    checked: checkInfo ? (checkInfo.ok ? 'pass' : 'fail') : 'skipped',
    eventClass: 'state-change',
  })
  // 经验库：记「哪句话 + 什么风格 + 自检结果」，导演层以后可当少样本用（不存图、不存人）；
  // 自检没过时同时记反例（问题清单），下次写词会被提示「别重复这种写法」。
  try {
    const { recordExperience, recordFailure } = await import('./drawExperience.js')
    // 记「最终用的提示词」而不是原始指令：原来记的是 ev.text，带图时只剩「画 [图片]」，
    // 学不到任何写法（2026-12-11 从 config.draw.experience 的 28 条里实测出来的）。
    const recText = String(dFinal.prompt ?? ev.text ?? '').replace(/\s+/g, ' ').trim()
    if (checkInfo && checkInfo.ok === false) {
      void recordFailure({
        text: recText,
        prompt: recText,
        issues: Array.isArray(checkInfo.issues) ? checkInfo.issues.slice(0, 4) : [],
      })
    }
    void recordExperience({
      text: recText,
      style: String(opts.style ?? dFinal.branch ?? ''),
      seed: dFinal.seed,
      checked: checkInfo ? (checkInfo.ok ? 'pass' : 'fail') : 'skipped',
      scope: ev.scope,
      raw: String(ev.text ?? '').slice(0, 160),
    })
    // 经验攒够了就提炼一次「经验卡片」（模型调用，后台跑，不阻塞出图）
    const { shouldDistillLearn, distill } = await import('./drawLearn.js')
    if (await shouldDistillLearn(cfg)) void distill({ cfg })
  } catch { /* 经验库失败不影响出图 */ }

  // 体验记账：她也该记得自己刚才画了什么
  try {
    await impl.experience.record({
      scope: ev.scope,
      who: 'self',
      text: `[画了一张图] ${String(ev.text ?? '').slice(0, 40)}`,
      mine: true,
      at: opts.at,
    })
  } catch {
    /* ignore */
  }

  // Reply 的媒体字段叫 media（不是 image）—— makeReply 只认 media，
  // 传错名字它不会报错，只会静默丢掉这张图。这条踩过一次，记在这。
  //
  // 文字那段：出图糊了、或者图画好了但文件没取回来，都要说出来。
  // 尤其是「没取回来」——不说的话，群里看到「画好了」却没有图，最像鬼故事。
  const tail = []
  if (d.qualityHint) tail.push(d.qualityHint)
  if (d.fileError) tail.push('图出来了，本鱼没捞回来（再发一次多半就好）。')
  // 通道发图按本地路径发：draw 存下的 saved.path 才是真路径，
  // primary.filename 只是 ComfyUI 的输出名（裸文件名，不是本机路径）。
  const localPath = String(d.saved?.path ?? '')
  const replyObj = makeReply({
    // 2026-12-09 主人嫌「画好了。」机械：换着说
    text: `${['喏，画好了，看看。', '画好啦，瞧瞧。', '成了，本鱼的手艺。'][Math.floor(Math.random() * 3)]}${tail.join('')}${d.warn ? d.warn : ''}`,
    media: d.bytes && (localPath || d.primary?.filename)
      ? [{ kind: 'image', path: localPath || d.primary.filename, bytes: d.bytes, meta: { seed: d.seed } }]
      : [],
  })

  const base = replyObj.ok ? replyObj.data : { text: '' }

  return {
    ok: true,
    data: {
      ...base,
      // 图在这儿，通道层负责发出去
      draw: {
        promptId: d.promptId,
        files: d.files,
        primary: d.primary,
        bytes: d.bytes,
        seed: d.seed,
        canvas: d.canvas,
        loras: d.loras,
        locked: d.locked,
        inject: d.inject,
        warn: d.warn,
      },
    },
  }
}

/**
 * 处理一个事件。
 * @param {object} raw  Event 或可构造成 Event 的对象
 * @param {{cfg?:object, now?:number}} opts
 * @returns {Promise<{ok:boolean, data?:object|null, code?:string, error?:string}>}
 */
/**
 * 对外入口：包一层 R1/R2 记账。
 *
 * 为什么包一层而不是在每个 return 前插一行：
 * handleInner 里有七八个返回点（被拦、空回复、生图成功/失败、闲聊、报错）。
 * 挨个插必然漏，而漏掉的那一处就是「装死」真正发生的地方 —— 且不会报错。
 *
 * 规则：
 *   真的被允许说话（过了白名单）且这条在叫她 → handleInner 里记「被叫」
 *   最终产出了内容 → 这里记「应了」
 */
export async function handle(raw, opts = {}) {
  const addressed = raw?.mentionsMe === true || raw?.toMe === true
  const atNum = Number(opts.now)
  const r = await handleInner(raw, opts)
  try {
    if (addressed && r?.ok && r?.data != null) {
      await vitality.noteReplied({
        ev: { scope: String(raw?.scope ?? '') },
        at: Number.isFinite(atNum) ? atNum : Date.now(),
      })
    } else if (addressed && r?.ok === false) {
      // 模型调用失败（quota / timeout / error）：她这次根本没法说话。
      // 必须撤掉「待应」，否则 vitality 60 秒后会拿模板补一句
      // （「哎等下，我刚没接上…」）—— 主人 2026-12-11 明确禁止：
      // 「没有余额了就不说话」。
      await vitality.noteFailed({
        ev: { scope: String(raw?.scope ?? '') },
        code: String(r?.code ?? 'error'),
      })
    }
  } catch {
    /* 记账坏了不许影响回复 */
  }
  return r
}

/** 真正的处理主体。对外请用上面的 handle（它负责 R1/R2 记账）。 */
async function handleInner(raw, opts = {}) {
  // 1) 规范化 + 校验。scope 缺失直接拒，不许进核心。
  const made = raw?.id && raw?.scope ? { ok: true, data: raw } : makeEvent(raw)
  if (!made.ok) {
    void audit('reply.blocked', { reason: made.error, code: made.code, eventClass: 'decision' })
    return { ok: false, code: made.code ?? 'not_allowed', error: made.error }
  }
  const ev = made.data
  // 主动开口：makeEvent 只搬白名单字段，proactive 会被丢掉，这里显式带上。
  if (raw?.proactive === true) ev.proactive = true
  // 自画：同理，selfDraw 不在 makeEvent 的白名单里。
  // 不带这一步，生产里（handleOne 直接把带 flag 的事件传进来）3.4c 永远走不到。
  if (raw?.selfDraw === true) ev.selfDraw = true
  const v = validateEvent(ev)
  if (!v.ok) {
    void audit('reply.blocked', { reason: v.error, code: v.code, eventClass: 'decision' })
    return { ok: false, code: v.code, error: v.error }
  }

  const cfg = opts.cfg ?? (await loadConfig())
  const at = Number(opts.now) || ev.at || Date.now()
  // v12 §8.4：25 秒是「她回一句话」的总预算（门禁/情绪/意图/组装/模型/出口全算）。
  const t0 = Date.now()
  const remaining = () => Math.max(1000, BUDGET_MS.total - (Date.now() - t0))
  const modelTimeout = () => Math.min(remaining(), Number(cfg?.llm?.timeoutMs) || BUDGET_MS.model)

  // 1.3) relation 真算。显式给的照用；没给的按 主人 > 认得的人 > 陌生人 推。
  //      以前这里恒为 'stranger'，所以 memory 的 pinned / importance 的 owner 加分
  //      永远拿不到，面板「谁对她好」也永远「没有人物卡」（阶段 0 §5.1）。
  if (raw?.relation == null) {
    ev.relation = await relationOf({ who: ev.who, scope: ev.scope, channel: ev.channel, cfg, memory: impl.memory })
  }

  // 1.4) 白名单先于除 #绑定 外的全部指令。
  //
  // 2026-12-15 审查整改：以前整个指令层都在白名单之前执行，陌生群员可以
  // #记得 写记忆、#引擎/#lora 改全局配置、#画 触发 GPU。现在只有 #绑定
  // 可以绕过白名单（否则新用户永远绑不上），其余指令必须先过 gate。
  let preGate = null
  const preCmd = commands.parse(ev.text)
  const bindBypass = preCmd.ok && preCmd.name === '绑定'
  if (!bindBypass) {
    try {
      const g = gateCheck({ ev, cfg })
      if (!g.ok) {
        void audit('gate.blocked', {
          scope: ev.scope,
          code: g.code,
          reason: g.reason,
          eventClass: 'decision',
        })
        // 群：静默。不在名单的群不该知道她在这儿，回一句等于告诉她被打中了。
        // 私聊：给一次能感知的提示（24h 一次）—— 陌生人不是「被打中」，
        //       而是需要一句「怎么才能聊上」，否则默认行为看起来就是坏了。
        const notice = strangerNoticeFor(ev, cfg, at)
        if (notice) {
          const said = makeReply({ text: notice })
          void audit('gate.notice', { scope: ev.scope, who: ev.who, eventClass: 'decision' })
          return { ok: true, data: said.ok ? said.data : null }
        }
        return { ok: true, data: null }
      }
      if (g.claim) {
        // 仅当配置显式 firstDmClaimsOwnership:true 时，gate 才返回 claim（默认关闭）。
        await claimOwner({ ev, cfg, save: saveConfig })
      }
      preGate = g
    } catch (err) {
      // 白名单自己坏了：**拦住**并大声记一笔。
      // 放行是更舒服的选择，但那意味着「守卫崩了 = 全开放」，是最坏的一种失败。
      void audit('gate.blocked', { reason: `白名单异常：${err?.message ?? err}`, eventClass: 'decision' })
      return { ok: true, data: null }
    }
  }

  // 1.45) 通过白名单（或 #绑定）后才有资格派发指令。
  //       指令是确定的，不走模型、不写记忆、不改情绪。
  try {
    // actor = 连接层对象。命令里要用（撤回/禁言/名册这些必须真调 OneBot）。
    // 由上层通过 opts.actor 注入 —— core 不 import channels，只收一个长得像连接的接口。
    const cmd = await commands.dispatch({ ev, cfg, save: saveConfig, now: at, actor: opts.actor ?? null })
    if (cmd.handled) {
      void audit('reply.out', { scope: ev.scope, cmd: String(cmd.code ?? 'ok'), eventClass: 'decision' })
      // 命令可能带回媒体（#画 出图）或语音（#语音），一并交给上层
      const made = makeReply({
        text: cmd.say ?? '',
        media: Array.isArray(cmd.media) ? cmd.media : [],
        voice: cmd.voice ?? null,
      })
      // makeReply 对「既没字也没媒体」返回 empty —— 那种情况就是真的不说话
      return { ok: true, data: made.ok ? made.data : null }
    }
  } catch (err) {
    // 指令层坏了自己不能把整条链路带崩，但要说一声，别静默
    void audit('reply.blocked', { reason: `指令层异常：${err?.message ?? err}`, eventClass: 'decision' })
  }

  // 1.47) command 模式下，带图 + 明确改图口语 → 转成现有 # 编辑指令再走一遍命令层。
  //        截图同款「编辑换成ol套装」不再掉进普通聊天；无图/闲聊/群里没 @ 不触发。
  //        普通画图（「画个猫」）仍只认 # 指令，auto 模式保持原链路。
  if (isCommandOnlyDraw(cfg)) {
    const naturalEdit = naturalEditRoute(ev, cfg)
    if (naturalEdit) {
      try {
        const editCmd = await commands.dispatch({
          ev: { ...ev, text: naturalEdit.text },
          cfg, save: saveConfig, now: at, actor: opts.actor ?? null,
        })
        if (editCmd?.handled) {
          void audit('edit.natural', { scope: ev.scope, command: naturalEdit.command, eventClass: 'decision' })
          void audit('reply.out', { scope: ev.scope, cmd: `natural-edit:${naturalEdit.command}`, eventClass: 'decision' })
          const made = makeReply({
            text: editCmd.say ?? '',
            media: Array.isArray(editCmd.media) ? editCmd.media : [],
            voice: editCmd.voice ?? null,
          })
          return { ok: true, data: made.ok ? made.data : null }
        }
      } catch (err) {
        void audit('reply.blocked', { reason: `自然改图转接异常：${err?.message ?? err}`, eventClass: 'decision' })
      }
    }
  }

  // 1.5) 兼容兜底：#绑定 没被指令层接管时再走一次门禁。
  if (!preGate) {
    try {
      const g = gateCheck({ ev, cfg })
      if (!g.ok) {
        void audit('gate.blocked', {
          scope: ev.scope,
          code: g.code,
          reason: g.reason,
          eventClass: 'decision',
        })
        const notice = strangerNoticeFor(ev, cfg, at)
        if (notice) {
          const said = makeReply({ text: notice })
          void audit('gate.notice', { scope: ev.scope, who: ev.who, eventClass: 'decision' })
          return { ok: true, data: said.ok ? said.data : null }
        }
        return { ok: true, data: null }
      }
      if (g.claim) {
        // 同 1.4：只处理显式开启的可选首次认主。
        await claimOwner({ ev, cfg, save: saveConfig })
      }
    } catch (err) {
      void audit('gate.blocked', { reason: `白名单异常：${err?.message ?? err}`, eventClass: 'decision' })
      return { ok: true, data: null }
    }
  }

  // 1.6) R1 记账：**过了白名单**才算「她被叫了」。
  //      被拦掉的人不算 —— 那不是她装死，是规则不让说。
  //      记在产生回复之前，这样「回了」才能把这条待应消掉。
  if (vitality.isAddressed(ev)) {
    try {
      await vitality.noteAddressed({ ev, at })
    } catch {
      /* 记账坏了不许挡住回话 */
    }
  }

  // 2) 情绪回落：每次 handle 前必调（旧库缺的就是这一步）
  try {
    await impl.mood.decay?.({ now: at, cfg })
  } catch {
    /* 情绪坏了不许挡住主流程 */
  }

  // 2.5) 从这条消息里提情绪（关键词打分，阶段 1）
  try {
    if (ev.text) await impl.mood.fromText?.(ev.text, { role: ev.relation, who: ev.who, at })
  } catch {
    /* ignore */
  }

  // 2.6) 情绪标记：给这条事件贴一个情绪名，供记忆的 importance / 半衰期使用。
  //      注意（阶段 0 红线）：词表命中 ≠ 情绪判定的最终口径。
  //      这里只是让「情绪记忆 → 优先级 → 半衰期」这条链路先通；
  //      真正的情绪动力学在阶段 2，用模型「理解」在阶段 6。别把词表当设计。
  if (ev.emotion == null && ev.text) {
    try {
      const { delta } = mood.appraise(ev.text, { role: ev.relation })
      const top = Object.entries(delta).sort(
        (a, b) => Math.abs(b[1]) - Math.abs(a[1]) || String(a[0]).localeCompare(String(b[0])),
      )[0]
      if (top) ev.emotion = top[0]
    } catch {
      /* 标不上情绪就不标：宁可没有标签，也别让这句进不了记忆 */
    }
  }

  // 2.9) 像人一样：演示/睡着/走开时，非 @ 的自然搭话先不接（主人 2026-12-14 03:0x 要的按钮）。
  //   口径：只压自然搭话，@/点名照回 —— 她只是下线，不是坏了。
  try {
    const pr = quietNow(cfg)
    const addressed = ev?.mentionsMe === true || ev?.toMe === true
    if (pr.quiet && !addressed) {
      void audit('presence.quiet', { reason: pr.reason, until: pr.until, eventClass: 'decision' })
      try {
        await impl.experience.record({ scope: ev.scope, who: ev.who, name: ev.senderName ?? ev.name ?? null, text: ev.text, mine: false, at })
      } catch {
        /* 记不进窗口也不挡她下线 */
      }
      return { ok: true, data: null }
    }
    const w = maybeWander(cfg)
    if (w.wandered) {
      await saveConfig({ presence: cfg.presence })
      void audit('presence.away', { until: w.until, eventClass: 'decision' })
    }
  } catch (err) {
    /* presence 坏了不许影响回话 */
    void audit('presence.error', { error: String(err?.message ?? err), eventClass: 'error' })
  }
  // 3) 意图：要不要回。
  // stub 返回 {reply:boolean}，真实模块返回 {ok,data:{respond,reason,hard}} —— 两种都认，
  // 免得「模块换了但调用点还按旧形状读」这种静默失效（踩过一次）。
  let wantReply = true
  let intentReason = 'default'
  // 意图要看到「体验窗口」和「上次插话时间」，否则冷场/冷却两个旋钮全断（审计 P0-2/P0-3）
  let recentWin = null
  try {
    recentWin = (await impl.experience.window?.(ev.scope, { now: at }))?.data ?? null
  } catch {
    recentWin = null
  }
  const lastInsertAt = recentWin?.turns?.length
    ? [...recentWin.turns].reverse().find((t) => t.mine)?.at ?? 0
    : 0
  // A5 的「开口」侧：群里聊到她有立场的事，她更想插一句。
  // 只做加成系数，不改任何硬条件（被 @ 依然是硬信号，冷却照样管）。
  let stanceHit = false
  try {
    if (typeof impl.stance?.all === 'function' && sceneOf(ev.scope) === 'group') {
      const sa = await Promise.resolve(impl.stance.all())
      const topics = (sa?.data?.items ?? [])
        .map((x) => String(x?.topic ?? '').trim())
        .filter((x) => x.length >= 1)
      const text = String(ev.text ?? '')
      stanceHit = topics.some((x) => text.includes(x))
    }
  } catch {
    stanceHit = false
  }
  try {
    const decideFn = impl.intent.decideWithScope ?? impl.intent.decide
    // 冷却时长来自设置（设置→对话→插话冷却秒数）；空/非法回落到权重表里的默认 120s。
    // 2026-12-14 02:49 主人：「冷却的意义在哪？」——让它可调、可关，而不是写死。
    const cooldownSecRaw = Number(cfg?.intent?.cooldownSec)
    const cooldownMs = Number.isFinite(cooldownSecRaw) && cooldownSecRaw >= 0
      ? cooldownSecRaw * 1000
      : undefined
    // 情绪下游：intent 用的必须是 decay + fromText 之后的真实七维。
    // 以前只读 opts.seven（只有测试传），生产永远拿到 {}，情绪对插话概率失效。
    let liveSeven = {}
    try {
      const snap = await impl.mood.snapshot?.({ now: at })
      liveSeven = snap?.data?.seven ?? snap?.seven ?? {}
    } catch {
      liveSeven = {}
    }
    const d = await Promise.resolve(
      decideFn(ev, {
        cfg,
        now: at,
        relation: ev.relation,
        lastInsertAt,
        stanceHit,
        cooldownMs,
        seven: opts.seven ?? liveSeven,
        groupBanterP: cfg?.intent?.groupBanterP,
        ...(impl.intent.decideWithScope ? {} : { window: recentWin }),
      }),
    )
    if (d && typeof d.data?.respond === 'boolean') {
      wantReply = d.data.respond
      intentReason = d.data.reason ?? 'intent'
    } else if (d && typeof d.reply === 'boolean') {
      wantReply = d.reply
      intentReason = d.reason ?? 'intent'
    }
  } catch (err) {
    // 意图出错时**偏向回**：不吭声比多说一句更像坏了
    wantReply = true
    intentReason = `intent-error:${String(err?.message ?? err)}`
  }
  if (ev.proactive === true) wantReply = true
  if (!wantReply) {
    // 她**选择**不说，不是坏了（N1 有立场）。记 reply.silent，不记 reply.blocked。
    // 分开的理由：混在一起时「回复率 = reply.out / 总数」会因为她的立场下降，
    // 看起来像她坏了；拆开后只有 reply.blocked 才算故障率。（方案 §7.4 / G23）
    void audit('reply.silent', { reason: intentReason, scope: ev.scope }, { eventClass: 'decision' })
    // 不回的也要进体验窗口，否则她永远不知道刚才发生过什么
    try {
      await impl.experience.record({
        scope: ev.scope,
        who: ev.who,
        name: ev.senderName ?? ev.name ?? null,
        text: ev.text,
        mine: false,
        at,
      })
    } catch {
      /* ignore */
    }
    return { ok: true, data: null }
  }

  // 3.4c) 主动开口时自己画一张（主人 2026-12-10 要的「A」）。
  //       调度器决定「这次开口顺便自己画」后，提示词由题材库自己挑——没人给她题目。
  //       打游戏时会被排队层 busyguard 拦掉，这里不重复判断。
  if (ev.selfDraw === true) {
    // command 模式没有「主动自画」：就算宿主绕过 proactive 直接塞 selfDraw 事件，也不出图。
    if (isCommandOnlyDraw(cfg)) return { ok: true, data: null }
    const idea = pickIdea('')
    const n = Math.max(1, Math.min(3, Number(idea.count) || 1))
    // 2026-12-10 主人：「她想不出高质量的自然语言提示词、风格还很固定」。
    // 先让模型当导演写（有画面感的自然语言 + 自己选风格），写不出来再回退题材库。
    const learn = await loadLearn(cfg).catch(() => null)
    const ai = await authorPrompts({ text: '', count: n, style: idea.style, cfg, examples: topExamples(learn?.experience, 2), negatives: topNegatives(learn?.negatives, 2) })
    void audit('draw.selfIdea', {
      scope: ev.scope,
      by: ai.ok ? 'llm' : 'bank',
      style: ai.ok ? ai.data.style || idea.style : idea.style,
      subject: idea.subject,
      why: idea.why,
      error: ai.ok ? '' : ai.error,
    })
    const prompts = ai.ok ? ai.data.prompts : null
    return replyDrawInBackground(
      { ...ev, text: prompts ? prompts[0] : idea.text },
      {
        cfg,
        at,
        target: idea.target === 'her' ? 'her' : undefined,
        draw: opts.draw ?? impl.draw,
        deliver: opts.deliver,
        count: n,
        style: ai.ok ? ai.data.style || idea.style : idea.style,
        prompts: prompts ?? undefined,
        announce: false,
      },
    )
  }

  // 3.5) 画图请求：走生图链路，不走聊天。
  //
  // 位置很关键：必须在意图判定之后（不回的话就不用画）、
  // 在组装上下文之前（生图不需要人设/情绪/承诺那一堆）。
  //
  // 生图依赖 capability/，但这里是**动态 import** —— core 静态依赖 capability
  // 会让「只用聊天」的部署也被迫带着 ComfyUI 那一摊。
  if (ev.text && allowNaturalDraw(ev, cfg)) {
    // 2026-12-11 20:46 主人：「画/生图相关除了私聊，群聊之类的必须 @ 才能触发或者 #指令」。
    // #画/#生图 命令层在更上面已经先走了；这里只管自然语言。群里没被点名就只聊天、不画。
    const allowDraw = allowNaturalDraw(ev, cfg)
    const askKey = askKeyOf(ev)
    const pend = drawAsk.get(askKey)
    const hasMedia = Array.isArray(ev.media) && ev.media.some((m) => m && m.type === 'image')
    const spec = SPEC_RE.test(ev.text) || hasMedia
    // 上一句在等参数、这句补了参数（1K/精修/2张）→ 接着画
    if (pend && Date.now() - pend.at < ASK_TTL_MS && spec) {
      drawAsk.delete(askKey)
      return replyDrawInBackground(
        { ...ev, text: `${pend.text}，${ev.text}` },
        {
          cfg,
          at,
          target: pend.target,
          draw: opts.draw ?? impl.draw,
          deliver: opts.deliver,
          count: countOf(ev.text),
        },
      )
    }
    // 3.4) 锁脸 / 解锁（自然语言）：画完满意的一张，说一句「锁住这个」「记住这个角色，叫林月」。
    //      只认主人 —— 群友说同样的话不能改她的脸库。命令渠道 #定妆 仍然可用。
    const li = lockIntent(ev.text)
    if (li.data.action) {
      const owners = cfg?.roles?.owners ?? []
      if (owners.some((o) => String(o) === String(ev.who ?? ''))) {
        try {
          const { capabilityEntries } = await import('../capability/builtin.js')
          const cap = capabilityEntries().find((c) => c.id === '定妆')
          if (cap) {
            const r = await cap.run({ cfg, params: { text: li.data.name, ev } })
            const say = r.ok ? String(r.data?.say ?? '好。') : `没能锁上：${r.error ?? r.code ?? '未知原因'}`
            const out = makeReply({ text: say })
            return { ok: true, data: out.ok ? out.data : null }
          }
        } catch (err) {
          const out = makeReply({ text: `锁脸失败：${String(err?.message ?? err)}` })
          return { ok: true, data: out.ok ? out.data : null }
        }
      }
    }

    // 3.4b) 重画：上一张不满意，说一句就重画，不用再发提示词。
    //       取这个会话最近一次画图请求（6 小时内），换新 seed 重跑同一条链路。
    const lastDraw = allowDraw ? redrawSpec(ev.scope, ev.text) : null
    if (lastDraw) {
      return replyDrawInBackground(
        { ...ev, text: lastDraw.text },
        {
          cfg,
          at,
          target: lastDraw.target === 'none' ? undefined : lastDraw.target,
          branch: lastDraw.branch || undefined,
          draw: opts.draw ?? impl.draw,
          deliver: opts.deliver,
          count: countOf(ev.text),
        },
      )
    }
    if (isRedrawAsk(ev.text)) {
      // T1：这句也是「会被重复看到」的话，别写死一条
      const lines = ['还没画过什么呢。先说想画什么呀？', '画过啥都不记得了——你想画什么，说来听听。']
      const none = makeReply({ text: lines[Math.floor(Math.random() * lines.length)] })
      return { ok: true, data: none.ok ? none.data : null }
    }

    const asked = isDrawRequest(ev.text)
    // 2026-12-11 22:0x 主人真机实测：群里自带图发「编辑/修图，把衣服换成…」被判成聊天，
    //   云端没额度时本机接话，答成一长段自述。带图 + 编辑类词直接算画图（走编辑分支）。
    const hasImg = Array.isArray(ev.media) && ev.media.length > 0
    const d = hasImg && !asked.data.draw && isEditAsk(ev.text)
      ? { ok: true, data: { draw: true, reason: '带图编辑请求', target: 'none' } }
      : asked
    if (d.data.draw && allowDraw) {
      // 2026-12-10（主人要「她想主题、数量、风格」）：没写尺寸/档位（spec）就由她补全。
      //   只说了张数/风格 → 主体+场景+光线+尺寸全都她自己挑；
      //   说了主体（「画一张赛博朋克少女」）→ 沿用主体，只补风格/场景/尺寸。
      // 不再反问「1K 还是 2K」。写了尺寸/档位的照样用主人给的。
      const idea = spec ? null : pickIdea(ev.text)
      // 2026-12-10（主人：「想不出高质量的自然语言提示词、风格还很固定」）：
      //   短句（<80 字）交给导演层在**后台**写自然语言提示词 + 选风格；写不出来回退题材库。
      //   已经写得很长的提示词不重写，避免把主人的具体设定揉掉。
      const plain = String(ev.text ?? '').replace(/\s/g, '')
      const wantAuthor = plain.length < 80
      const count = countOf(ev.text) || idea?.count || 1
      // v12 §8.4：25 秒说的是「回一句话」的预算，画一张图要几十秒。
      // 先回一句「我去画」，图转到后台画完再发 —— 不许把整条回复卡在生图上。
      return replyDrawInBackground(idea && !wantAuthor ? { ...ev, text: idea.text } : ev, {
        cfg,
        at,
        target: idea ? (idea.target === 'her' ? 'her' : d.data.target) : d.data.target,
        draw: opts.draw ?? impl.draw,
        deliver: opts.deliver,
        count: wantAuthor ? Math.max(1, Math.min(3, count)) : count,
        author: wantAuthor
          ? { text: ev.text, style: idea?.style, fallback: idea?.text ?? ev.text }
          : undefined,
      })
    }
  }

  // 4) 组装上下文：情绪 + 生长人格 + 承诺 + 刚才的对话
  let moodLine = ''
  try {
    // mood.line 是异步的（要读快照）；直接当同步用会拿到 Promise
    moodLine = (await impl.mood.line?.({ now: at })) ?? ''
    if (typeof moodLine !== 'string') moodLine = ''
  } catch {
    moodLine = ''
  }

  let traitItems = []
  // S2-c：在主人面前学到的习惯带 aboutWho（其他人不记人际偏好）
  const aboutWho = ev.relation === 'owner' ? 'owner' : null
  try {
    const tr = await Promise.resolve(impl.traits.primary?.(6, { aboutWho }))
    if (tr?.ok && Array.isArray(tr.data)) traitItems = tr.data
    else if (Array.isArray(tr)) traitItems = tr
  } catch {
    /* ignore */
  }
  // S1-e（2026-12-07 拍板）：tentative 只在已经有「确定的事」时才进人设。
  // 否则刚说过一嘴（2 次）就自称「我最近好像爱聊…」，等于把犹豫写成人格。
  let tentativeItems = []
  if (traitItems.length) {
    try {
      const tt = await Promise.resolve(impl.traits.tentative?.(3))
      if (tt?.ok && Array.isArray(tt.data)) tentativeItems = tt.data
      else if (Array.isArray(tt)) tentativeItems = tt
    } catch {
      /* ignore */
    }
  }
  const traits = { durable: traitItems, tentative: tentativeItems }

  let promiseLine = ''
  try {
    promiseLine = (await impl.promise.line?.(ev.scope)) ?? ''
    if (typeof promiseLine !== 'string') promiseLine = ''
  } catch {
    promiseLine = ''
  }

  let recentLine = ''
  try {
    recentLine = (await impl.experience.contextLine?.(ev.scope, { now: at, limit: 12 })) ?? ''
    if (typeof recentLine !== 'string') recentLine = ''
  } catch {
    recentLine = ''
  }

  // 好感段（S1-f → 阶段 2 口径）：负分才出现——不是每句都念叨「我对你几分」，
  // 而是「刚做砸过，有点不敢接话」。这正是代价系统要求的「行为改变」入口。
  // 刻度 -10..+10（v12 §5.1），低于 0 才心虚。
  let bondLine = ''
  try {
    if (ev.who && typeof impl.bond?.score === 'function') {
      const owner = ev.relation === 'owner'
      const bondWho = owner ? 'owner' : ev.who
      const bs = await Promise.resolve(impl.bond.score(bondWho, { owner }))
      const sc = bs?.ok ? bs.data?.score : null
      if (typeof sc === 'number' && sc < 0) {
        let why = ''
        try {
          const h = await Promise.resolve(impl.bond.history?.(bondWho, { limit: 1, owner }))
          const last = (h?.ok ? h.data?.items : h)?.[0] ?? null
          if (last?.reason) why = `：${String(last.reason).slice(0, 40)}`
        } catch {
          /* ignore */
        }
        bondLine = `我对这个人有点心虚（好感 ${sc}/10）${why}`
      }
    }
  } catch {
    bondLine = ''
  }

  // 主人段（S2-c → 阶段 3.6 / v12 §7.7.3）：对「你对我意味着什么」有一句话的印象——
  // 来自 bond/owner 分数 + 卡里的事实 + 最近没缓过来的事，不写死。
  let ownerLine = ''
  try {
    if (ev.relation === 'owner' && typeof impl.people?.ownerLine === 'function') {
      const ol = await Promise.resolve(impl.people.ownerLine('owner', { now: at }))
      ownerLine = ol?.ok ? String(ol.data?.line ?? '').trim() : ''
    }
  } catch {
    ownerLine = ''
  }

  // 认识的人（阶段 3.6 / v12 §7.7.3）：只在当前消息提到名字时出现——
  // 「说到小明才提小明」，不说别人（T3：不复读名单）。
  let peopleLine = ''
  let rosterList = []
  try {
    if (typeof impl.people?.roster === 'function' && typeof impl.people?.lineFor === 'function') {
      const ro = await Promise.resolve(impl.people.roster({ limit: 8 }))
      const list = ro?.ok ? ro.data?.items : ro
      rosterList = Array.isArray(list) ? list : []
      const mentioned = rosterList.filter((it) => it?.who && String(ev.text ?? '').includes(String(it.who)))
      peopleLine = impl.people.lineFor(mentioned)
    }
  } catch {
    peopleLine = ''
  }

  // 关系层（G-5）：每条群聊留一次「接话/点名」证据；人设里只说 0~2 句谁和谁熟。
  // 失败一律静默 —— 关系层坏了不能拖垮回复。
  let relationsLine = ''
  try {
    if (ev.scope && ev.text && typeof impl.relations?.observe === 'function') {
      void Promise.resolve(
        impl.relations.observe({
          scope: ev.scope,
          from: { who: ev.who, name: ev.senderName ?? ev.name ?? null },
          text: ev.text,
          roster: rosterList,
          at,
        }),
      ).catch(() => {})
    }
    if (ev.scope && typeof impl.relations?.lines === 'function') {
      relationsLine = String(await Promise.resolve(impl.relations.lines({ scope: ev.scope, who: ev.who, limit: 2 })) || '')
    }
  } catch {
    relationsLine = ''
  }

  // 关于「正在说话的人」的印象（同一人 C2）：只给这个人，不说给别人听。
  // 旧行为（2026-12-09 撤掉的 peopleLine 版）会把对 X 的印象错说给 Y，这里按说话人取。
  let aboutText = ''
  try {
    const target = ev.relation === 'owner'
      ? 'owner'
      : (String(ev.who ?? '').trim() || (sceneOf(ev.scope) === 'web' ? String(cfg?.identity?.devPerson ?? '').trim() : ''))
    if (cfg?.identity?.aboutLine !== false && target && typeof impl.people?.about === 'function') {
      const a = await Promise.resolve(impl.people.about(target))
      aboutText = a?.ok ? String(a.data?.text ?? '').trim() : ''
    }
  } catch {
    aboutText = ''
  }

  // 立场段（阶段 2 / S2-b）：对「什么事」有态度。没有就空串，不硬凑。
  let stanceLine = ''
  try {
    if (typeof impl.stance?.line === 'function') {
      stanceLine = String(await Promise.resolve(impl.stance.line({ limit: 2 })) ?? '').trim()
    }
  } catch {
    stanceLine = ''
  }

  // 阶段 6（S6-e / §7.5）：规则触发层信号 —— 按这轮用户话判，不靠模型自述。
  //   insulted 被凶 / praised 被夸 / unsure 她自己拿不准（求确认的话）→ 各拼一条触发规则。
  const emoRules = mood.appraise(ev.text, { role: ev.relation })
  const dRules = emoRules?.delta ?? {}
  const signals = {
    insulted: (dRules.anger ?? 0) + (dRules.disgust ?? 0) >= 0.2,
    praised: (dRules.joy ?? 0) + (dRules.love ?? 0) >= 0.2,
    unsure: /不知道|不确定|是不是|可能|也许|大概|猜/.test(ev.text),
  }
  // 三观取舍回灌：最近一次两难选择带理由进入人设；没有记录就空着，不编。
  let choiceLine = ''
  try {
    const allChoices = await impl.values?.readAll?.()
    const choices = Array.isArray(allChoices?.data?.choices) ? allChoices.data.choices : []
    const last = choices[choices.length - 1]
    if (last?.reason) {
      const c = values.CONFLICTS?.[last.conflict]
      const picked = last.chose === 'a' ? c?.a : c?.b
      choiceLine = `上次遇到两难${picked ? `（${c?.a} / ${c?.b}）` : ''}，我选了「${picked ?? last.chose}」：${String(last.reason).slice(0, 40)}。`
    }
  } catch {
    choiceLine = ''
  }
  const persona = buildPersona({
    signals,
    scope: ev.scope,
    scene: sceneOf(ev.scope),
    traits,
    moodLine,
    bondLine,
    stanceLine,
    ownerLine,
    peopleLine,
    relationsText: relationsLine,
    promiseLine,
    recentLine,
    // 「她得知道自己会什么」（用户 m11462 第二点）：能力段由 capability/abilities.js 生成，
    // 白名单里有哪几个工具，就只说哪几个 —— 说了却调不动，比不说更糟。
    abilitiesText: abilitiesTextSync(cfg),
    abilitiesDetail: abilitiesDetailSync(cfg),
    // 三观层：价值排序 + 红线 + 可被主人改的偏好（config.values.prefer）
    principlesText: principles.valuesText({ prefer: cfg?.values?.prefer }) + (choiceLine ? `\n${choiceLine}` : ''),
    // 人格蒸馏采纳层（2026-12-11）：主人从候选区收下的口头禅/雷区，限 3 条
    adoptedLines: Array.isArray(cfg?.persona?.adopted) ? cfg.persona.adopted.slice(-3) : [],
    // 同一人（C2）：对当前说话人的一句印象（不会说给别人听）
    aboutText,
    budget: cfg?.persona?.maxChars ?? 1400,
    baseText: cfg?.persona?.base ?? '',
  })
  void audit('persona.build', {
    scope: ev.scope,
    used: persona.data.used,
    dropped: persona.data.dropped,
    boundariesIntact: persona.data.boundariesIntact,
    eventClass: 'decision',
  })

  // 5) 组装回复
  // 阶段 3（S3-b）：这次带哪些记忆进去（≤5 条、人物保底、断崖、老事补位），只读不 bump。
  // 放 user 侧前缀，不许进 system（方案 §7.5.5 规则三）。
  let memoryLines = []
  try {
    if (typeof impl.memory?.pickInject === 'function') {
      const mi = await Promise.resolve(
        impl.memory.pickInject({
          scope: ev.scope,
          query: ev.text,
          who: ev.who,
          // 人物层（C 方案第一刀）：同一个人换群/换私聊/进开发会话，读的是同一份「她记得这个人」
          person: personForScope(ev, cfg),
          name: ev.relation === 'owner' ? '你' : '他',
          now: at,
          cfg,
        }),
      )
      if (mi?.ok) memoryLines = Array.isArray(mi.data?.lines) ? mi.data.lines : []
    }
  } catch {
    memoryLines = []
  }

  // 阶段 9 补：入站图片留痕（只看得到「有几张图」，读不懂像素 —— 现役模型纯文本）。
  const inboundImages = Array.isArray(ev.media)
    ? ev.media.filter((m) => String(m?.type ?? '').startsWith('image')).length
    : 0
  if (inboundImages) {
    void audit('media.inbound', { count: inboundImages, scope: ev.scope, eventClass: 'decision' })
  }

  let draft
  try {
    draft = await impl.reply.compose({
      ev,
      cfg,
      now: at,
      persona: persona.data.text,
      moodLine,
      traits,
      memoryLines,
      impl,
      // 多轮：最近几轮原样给模型（当前这条已在 ev 里，剔掉避免重复）
      history: (recentWin?.turns ?? [])
        .filter((t) => !(t.at === at && String(t.text ?? '') === String(ev.text ?? '')))
        .slice(-24),
      // v12 §8.3/§8.4：工具清单 + 单次模型时限（不超总预算余量）
      tools: opts.tools ?? (await toolsFor(cfg)),
      proactive: ev.proactive === true,
      toolRunner: opts.toolRunner ?? toolRunnerFor(cfg),
      timeoutMs: modelTimeout(),
    })
  } catch (err) {
    void audit('reply.blocked', {
      reason: 'reply-error',
      scope: ev.scope,
      error: String(err?.message ?? err),
    })
    return { ok: false, code: 'error', error: String(err?.message ?? err) }
  }

  // P0-2：主动开口时模型可以回「…」表示「算了不说了」——这是合法沉默，不是失败。
  if (ev.proactive === true && /^(…|\.{3,}|。)$/.test(String(draft?.text ?? '').trim())) {
    void audit('reply.silent', { reason: 'proactive-declined', scope: ev.scope }, { eventClass: 'decision' })
    return { ok: true, data: null }
  }

  // 模型自己报的失败（quota / timeout / empty / not_configured…）不是「不说话」。
  // compose 现在会把 code/error 带出来，这里必须接住：不接住就又是
  // 「她选择不说话」的静默吞掉，查「她怎么不回我」时什么都看不到。
  // 空文本的成功回复（模型真说了空）仍然是合法的沉默，draft.error 为空。
  if (draft?.error) {
    void audit('reply.blocked', {
      reason: 'llm-error',
      code: draft.code ?? 'error',
      scope: ev.scope,
      error: String(draft.error),
    })
    return { ok: false, code: draft.code ?? 'error', error: String(draft.error) }
  }

  // v12 §8.4：总预算超了要留证据（不是失败，但面板/审计要能看见「这次慢了」）。
  const elapsed = Date.now() - t0
  if (elapsed > BUDGET_MS.total) {
    void audit('reply.slow', {
      scope: ev.scope,
      ms: elapsed,
      budget: BUDGET_MS.total,
      eventClass: 'decision',
    })
  }

  const reply = makeReply(draft ?? {})
  if (!reply.ok) {
    // 空回复是合法的「不说话」，不记 blocked
    return { ok: true, data: null }
  }
  const rv = validateReply(reply.data)
  if (!rv.ok) return { ok: false, code: rv.code, error: rv.error }

  // 6) 出口：脱敏 → 防复读 → 分段
  //
  // 防复读四步（阶段 6 / S6-c / v12 §7.2）：
  //   ① 出口判重（先剥口头禅）；
  //   ② 太像 → 带「换个说法」提示**真的重生成**（模型再调一次；不重生成就是假装在防）；
  //   ③ 第 2 次还像 → 换角度再试一次；
  //   ④ 三次仍像 → 这次不说：reply.silent（reason=repeat），不编一句假文案。
  //      「不说」只吞她的回复；用户说了什么必须照记 —— 沉默分支里补记忆/体验写入。
  // 占位（没接模型/假模型）不做重生成也不吞成沉默：占位文本重复不是「她说重了」。
  let outText = redactOutbound(reply.data.text, cfg)
  let finishData = null
  let gaveUp = false
  // 占位（没接模型/假模型）不做重生成也不吞成沉默：占位文本重复不是「她说重了」。
  // makeReply 只认 Reply 字段，会丢掉 draft 的 placeholder → 两处都看（S6 收口修）。
  const isPlaceholder = reply.data.placeholder === true || draft?.placeholder === true
  try {
    // 拿本 peer 最近说过的话来比，防复读
    const hist = await impl.experience.window(ev.scope, { now: at, limit: 20 })
    const mine = (hist.data?.turns ?? []).filter((t) => t.mine).map((t) => t.text)
    for (let attempt = 0; attempt < 3; attempt++) {
      // S6-b：预热本 scope 的口头禅，查重时先剥开头再比。
      try {
        await impl.catchphrase?.warm?.(ev.scope)
      } catch {
        /* 退化成不剥 */
      }
      const fin = impl.reply.finish(outText, { history: mine, scope: ev.scope })
      if (!fin?.ok) break
      finishData = fin.data
      outText = fin.data.text
      if (!fin.data.duplicate) break
      if (isPlaceholder) break
      if (attempt === 2) {
        gaveUp = true
        break
      }
      // 重生成：把「换说法」提示放进 user 侧（放 system 会被当成规则；§7.5.5 规则三）。
      const last3 = mine.slice(0, 3)
      const retryHint =
        attempt === 0
          ? `刚才你说过：${last3.map((t) => `「${t}」`).join('、')}。这次换个说法，别和刚才一样。`
          : '换个角度说：换一个切入点，别重复刚才的意思。'
      try {
        const again = await impl.reply.compose({
          ev,
          cfg,
          now: at,
          persona: persona.data.text,
          moodLine,
          traits,
          memoryLines,
          impl,
          retryHint,
          // 重生成也要带同一份多轮历史与主动开口标记，不能第二轮突然失忆。
          history: (recentWin?.turns ?? [])
            .filter((t) => !(t.at === at && String(t.text ?? '') === String(ev.text ?? '')))
            .slice(-24),
          proactive: ev.proactive === true,
          // 重生成一样受总预算约束，不额外给满额
          tools: opts.tools ?? (await toolsFor(cfg)),
          toolRunner: opts.toolRunner ?? toolRunnerFor(cfg),
          timeoutMs: modelTimeout(),
        })
        if (again?.error) {
          void audit('reply.blocked', {
            reason: 'regenerate-error',
            scope: ev.scope,
            error: String(again.error),
          })
          return { ok: false, code: again.code ?? 'error', error: String(again.error) }
        }
        draft = again
        const rd = makeReply(again ?? {})
        if (!rd.ok) break
        outText = redactOutbound(rd.data.text, cfg)
      } catch {
        gaveUp = true
        break
      }
    }
  } catch {
    /* 防复读坏了不能挡住回话 */
  }

  if (gaveUp) {
    // 第三次仍像：这次不说。不是「没话说」—— 是有话但重复，记清楚原因。
    // 用户说的话照记（S6 修复：早退曾把这条也跳掉 → 「她怎么不理我」时查不到用户说过什么）。
    void audit('reply.silent', { reason: 'duplicate-3', scope: ev.scope, eventClass: 'decision' })
    try {
      await impl.memory.add?.(ev, { cfg, now: at })
    } catch {
      /* 记忆坏了不影响沉默 */
    }
    try {
      await impl.experience.record({ scope: ev.scope, who: ev.who, name: ev.senderName ?? ev.name ?? null, text: ev.text, mine: false, at })
    } catch {
      /* ignore */
    }
    // 沉默≠没看见：观测/代价/立场/三观/承诺入口照跑（S6 收口修的第二处早退）。
    // 以前这里直接 return，用户说三遍「我排位掉了」她没回话，性格/好感/承诺全没记账。
    await learnFromUser(ev, at, aboutWho, '', cfg)
    return { ok: true, data: null }
  }

  const out = { ...reply.data, text: outText }
  if (finishData) {
    out.parts = finishData.parts
    out.duplicate = finishData.duplicate
  }
  if (out.voice) out.voice = redactOutbound(out.voice, cfg)

  // 6.5) 要不要配语音。只在这里**决定**，合成交给通道层（那边才有 QQ 的 silk 需求）。
  //      放在脱敏之后：念出来的必须和发出去的文本同一份，不然会念出没脱敏的内容。
  //      已经有 voice（模型自己指定的）就不覆盖。
  if (!out.voice) {
    try {
      const dv = voice.decideVoice({ ev, text: out.text, cfg })
      if (dv.ok) out.voice = dv.data.text
    } catch {
      /* 语音判断坏了不许挡住回话 */
    }
  }

  // 6.6) 不可逆动作的缓兵（阶段 6 / S6-d / §5.4 三类不可逆：花钱 / 删东西 / 对外发言）。
  //      不直接答应，也不让模型现编承诺：给一句固定缓兵句，之后由人确认。
  //      审计 reply.buffered（decision，不是故障）。能力层接上之前，这里只保证话术与留痕。
  try {
    if (stance.isIrreversible(ev.text)) {
      const bl = stance.bufferLine()
      if (bl && typeof bl === 'string') {
        out.text = out.text ? `${out.text}${bl}` : bl
        void audit('reply.buffered', { scope: ev.scope, line: bl, eventClass: 'decision' })
      }
    }
  } catch {
    /* 缓兵坏了不挡回话 */
  }

  // 6.8) 思考链留痕（阶段 3.5 / S3.5-c）：模型想了什么，落盘。
  //      放在发出去之前：失败的链更要能查（reply.blocked 只记 code，不记「她想了什么」）。
  //      为什么吞错：留痕是旁路，不许把一次回话带崩 —— 和记忆/观测同一条铁律。
  try {
    const reasoningText = String(draft?.reasoning ?? '').trim()
    if (reasoningText && typeof impl.thinking?.save === 'function') {
      await impl.thinking.save({
        scope: ev.scope,
        source: 'chat',
        text: out.text,
        reasoning: reasoningText,
        effort: draft?.effort ?? null,
        ms: draft?.ms ?? 0,
        at,
      })
    }
  } catch {
    /* 留痕坏了不影响回话 */
  }

  // 7) 记忆写入（阶段 2 落地）。必须 await：
  //    不 await 的话写入还在队列里，调用方立刻读会读到空 —— 踩过这个坑。
  //    但失败绝不许挡住回话，所以包在 try 里吞掉。
  let memoryId = null
  try {
    const mr = await impl.memory.add?.(ev, { cfg, now: at })
    if (mr?.ok) memoryId = mr.data?.id ?? null
  } catch {
    /* 记忆坏了不影响这次回话 */
  }

  // 8) 体验记账：两边都记，回与不回都算「刚才发生过」
  try {
    await impl.experience.record({ scope: ev.scope, who: ev.who, name: ev.senderName ?? ev.name ?? null, text: ev.text, mine: false, at })
    await impl.experience.record({ scope: ev.scope, who: 'self', text: outText, mine: true, at })
  } catch {
    /* ignore */
  }

  // 8.1) 人格蒸馏（挂机学习）：条件不满足立刻返回；失败不挡回话
  try {
    const { maybeDistillBackground } = await import('./personaLearn.js')
    void maybeDistillBackground(cfg)
  } catch {
    /* ignore */
  }

  // 8.2) 口头禅记账（阶段 6 / S6-b）：只从她说出去的话里统计（后天习惯，不预置清单）。
  //      失败只是统计少一笔，不许挡住回话。
  try {
    await impl.catchphrase?.observe?.({ scope: ev.scope, text: out.text, at })
  } catch {
    /* ignore */
  }

  // 8.5–8.7) 用户这一条带来的学习（观测/代价/立场/三观/承诺）。
  //   沉默时也要跑 —— 她没回话，不代表没看见（S6 收口修的那条：以前早退把这段整个跳掉）。
  await learnFromUser(ev, at, aboutWho, outText, cfg)

  void audit('reply.out', {
    scope: ev.scope,
    len: out.text.length,
    parts: finishData?.parts?.length ?? out.splitHint ?? 1,
    duplicate: Boolean(finishData?.duplicate),
    eventClass: 'decision',
  })

  return { ok: true, data: out }
}



/**
 * 用户这一条带来的学习（8.5 人格观测 / 8.6 三观 / 8.7 承诺入口）。
 *
 * 为什么单独成函数：防复读收口（三次重复 → 这次不说）会提前 return，
 * 以前早退把整段一起跳掉 —— 用户说了三遍「我排位掉了」，她没回话，
 * 结果性格、好感、承诺全没记账，「会学习」就断了。沉默时也必须跑。
 */
async function learnFromUser(ev, at, aboutWho, replyText = '', cfg = null) {
  // 判据一：她自己说出的第一人称判断（来自她的回复，不是用户转述）。
  const ownJudgment = (() => {
    const s = String(replyText ?? '').trim()
    if (!s) return ''
    const hit = s.split(/(?<=[。！？!?])/).map((x) => x.trim()).find((x) => /^(我觉得|我认为|我发现|我好像|我看)/.test(x))
    return hit ? hit.slice(0, 200) : ''
  })()
  // 8.5) 人格观测：这是 traits.observe 唯一的**生产**入口（S1-a）。
  //      以前只写体验、不写特征 —— traits.json 永远是空的，所以「会学习」是假的。
  //      三条口径：
  //        · 陌生人不学：0.5×0.25×2×2 = 0.5 < PROMOTE_AT(0.75)，学了也立不住；
  //          不写盘就不会让陌生人刷出候选条目。关系由 relationOf 判，不靠猜。
  //        · 只认封闭词表内的话题（core/topic.js），词表外不硬编。
  //        · 失败不挡回话：观测是旁路，不许把一次回话带崩。
  try {
    if (ev.text && ev.relation !== 'stranger') {
      const cand = topicOf(ev.text)
      const emo = mood.appraise(ev.text, { role: ev.relation })

      // 阶段 2 / S2-c：代价与关系层（四层独立的第三层）。**不依赖话题**：
      // 被凶/被夸不一定带着封闭词表里的事（「烦死了」「谢谢」），代价不能因此漏记。
      //   · 被凶（anger+disgust 够重）→ 好感 −2 + 一条共同经历
      //   · 被夸（joy+love 够重）→ 好感 +2 + 一条共同经历
      //   · owner 的卡固定 people/owner.json，真实名字存 display
      if (ev.who) {
        const owner = ev.relation === 'owner'
        const d = emo.delta ?? {}
        const anger = (d.anger ?? 0) + (d.disgust ?? 0)
        const nice = (d.joy ?? 0) + (d.love ?? 0)
        if (anger >= 0.2) {
          await impl.bond?.change?.({
            who: owner ? 'owner' : ev.who,
            owner,
            kind: 'angered',
            reason: `被凶：${ev.text.slice(0, 20)}`,
            at,
          })
          await impl.people?.remember?.({
            who: owner ? 'owner' : ev.who,
            display: owner ? ev.who : (ev.senderName ?? undefined),
            what: ev.text,
            howItFelt: '被凶了',
            at,
          })
          // 阶段 4 / S4-b：主人凶她 → 最近一条「我看懂了这个人」被打回（留痕不删），
          // 亲近退回去意（§5.5.3「亲密度会退，事实不会退」）。
          if (owner) {
            await impl.people?.doubtJudgment?.({
              who: 'owner',
              reason: `被凶：${ev.text.slice(0, 20)}`,
              at,
            })
          }
        } else if (nice >= 0.2) {
          await impl.bond?.change?.({
            who: owner ? 'owner' : ev.who,
            owner,
            kind: 'praised',
            reason: `被夸：${ev.text.slice(0, 20)}`,
            at,
          })
          await impl.people?.remember?.({
            who: owner ? 'owner' : ev.who,
            display: owner ? ev.who : (ev.senderName ?? undefined),
            what: ev.text,
            howItFelt: '被夸了',
            at,
          })
        }
      }

      // 2026-12-14 02:35：好感/看法的生产写入（主人：「好感、看法还没有写入点，成长档位升不上去」）。
      //   · 被夸/被凶：情绪判据之外，文本里点名的夸/凶也算（10 分钟同类去重，情绪已记的不会再记一遍）
      //   · 被道歉 / 被主动找（隔 ≥6h 再来找她，或第一次来找）
      //   · 同类事件 ≥2 次 → 立一条「看法」（爱夸人/爱凶人；已有同义判断不重复立）
      //   放在情绪块之后：刚记过的事件在历史里去重，一条消息不会记两笔。
      try {
        await interaction.noteIncoming(ev, { bond: impl.bond, people: impl.people, at })
      } catch {}

      // 阶段 3（S3-d）：含明确事实的话记进人物卡（实体层，「三个月后还成立吗？」）。
      //   判据复用 memory.looksFactual（数字/日期/专名/书名号）——语义判断留给将来接模型。
      if (memory.looksFactual(ev.text)) {
        await impl.people?.addFact?.({
          who: ev.relation === 'owner' ? 'owner' : ev.who,
          text: ev.text,
          at,
        })
      }

      if (cand) {
        const snap = await impl.mood.snapshot?.({ now: at })        // snapshot 有裸对象和 {ok,data} 两种返回形状（阶段 0~4 一路改过），两种都认
        const seven = snap?.seven ?? snap?.data?.seven ?? {}
        await impl.traits.observe?.({
          source: 'chat',
          topic: cand.topic,
          quote: cand.quote,
          text: ev.text, // 原文：observe 用它验证「quote 必须是原文字串」
          // 只有她自己的话命中第一人称判断时才标 judgment；否则保持 fact。
          ...(ownJudgment ? { judgment: ownJudgment, confidence: 0.7 } : {}),
          relation: ev.relation,
          seven,
          at,
          aboutWho,
        })
        // 阶段 2 / S2-b：同一条观测也喂立场。
        //   ① 同类事反复负面情绪 → 形成立场；③ 后来正面情绪 → 记一笔「被推翻」。
        //   ② 「不要这样」的纠正：阶段 6（S6-d / N4）按场合判定 —— 私聊（c2c）、
        //      web、或白名单私群（stance.privateGroups）才立；普通群聊说一句不算，
        //      但要记 reply.correction_denied（不是故障，是场合）。
        const valence = stance.deltaValence(emo.delta)
        if (valence !== 0) await impl.stance.learn?.({ topic: cand.topic, delta: valence, at })
        const scene4 = sceneOf(ev.scope)
        const allowCorrect = stance.privateScenesOf(cfg).includes(scene4)
          || (await impl.stance?.isPrivateGroup?.(ev.scope, cfg))
        if (/不要这样|别这样|别总这样/.test(ev.text)) {
          if (allowCorrect) {
            await impl.stance.correct?.({ topic: cand.topic, at, phrase: ev.text.slice(0, 40) })
          } else {
            void audit('reply.correction_denied', { scope: ev.scope, scene: scene4, eventClass: 'decision' })
          }
        }
      }
    }
  } catch {
    /* 观测坏了不影响这次回话 */
  }

  // 8.6) 三观（阶段 4.5，v12 §6.6）：
  //   判据三 行为关联 —— 回话记一条行为（aggressive 由情绪增量/词表判，判据写死不靠模型）；
  //   判据四 两难取舍 —— 命中场景就按当时情绪选一边，并记下理由（理由从数据来）。
  //   values 坏了不影响回话（和上面观测同一个纪律）。
  try {
    // 判据三量的是「她的行为」：看她的回复是否带攻击性，不是把用户来话的情绪
    // 算成她凶了（以前用户骂人她只回“嗯”，也会被记 aggressive:true）。
    const emoReply = mood.appraise(String(replyText ?? ''), { role: 'self' })
    const d4 = emoReply?.delta ?? {}
    const aggressive = (d4.anger ?? 0) + (d4.disgust ?? 0) >= 0.2 || /凶死|烦死|气死|滚|闭嘴|傻|蠢/.test(String(replyText ?? ''))
    await impl.values?.noteBehavior?.({ at, aggressive })
    const hit = values.detectConflict(ev.text)
    if (hit) {
      // 两难取舍按「当时这段对话的刺激」选边；aggressive 仍只量她自己的回复。
      const emoUser = mood.appraise(ev.text, { role: ev.relation })
      const userDistress = (emoUser.delta?.anger ?? 0) + (emoUser.delta?.disgust ?? 0) >= 0.2
        || /滚|烦死|气死|闭嘴|傻|蠢|凶/.test(String(ev.text ?? ''))
      const pick = values.pickChoice(hit.conflict, { emo: emoUser, aggressive: aggressive || userDistress })
      await impl.values?.recordChoice?.({ conflict: hit.conflict, chose: pick.chose, reason: pick.reason, at })
    }
  } catch {
    /* 三观记录坏了不影响回话 */
  }

  // 8.7) 承诺入口（阶段 5，v12 §6.4）：
  //   判据一 能办 → 答应；判据二 办不了 → 明说；判据三 不确定 → 带条件答应。
  //   只对熟人/主人记（陌生人的请求不进承诺；v12 N3 也没要求对陌生人承诺）。
  //   入口坏了不影响回话（和观测同一个纪律）。
  try {
    // PR1'：可以拒绝答应；只有她真的开口且没有明确拒绝，才把请求记成承诺。
    // 以前只看用户文本，模型回“我才不干”也会被记成 open（审查实测）。
    const refusal = /(不答应|不想答应|不干|办不了|做不到|不接这|拒绝|不行[，,。!！]|不帮)/.test(String(replyText ?? ''))
    if (ev.text && ev.relation !== 'stranger' && ev.who && String(replyText ?? '').trim() && !refusal) {
      // 群聊里的消息带「大肥鱼 」前缀（@/叫到她的形式），先剥掉再判断请求，
      // 否则 extractWhat 会把整句当成「要办的事」。
      const ptext = ev.text.replace(/^大肥鱼[\s:：,，]*/, '')
      const dec = promise.consider({ text: ptext, at, who: ev.who, scope: ev.scope })
      if (dec?.ok && (dec.data.decision === 'accept' || dec.data.decision === 'conditional')) {
        const d = dec.data.draft ?? {}
        await impl.promise?.make?.({
          scope: ev.scope,
          who: ev.who,
          owner: ev.relation === 'owner',
          what: d.what,
          action: d.action,
          when: d.when,
          condition: Boolean(d.condition),
          sourceText: ev.text,
          at,
        })
      }
    }
  } catch {
    /* 承诺入口坏了不影响回话 */
  }
}

/** 健康快照（面板用） */
export async function health() {
  return {
    impl: Object.fromEntries(Object.entries(impl).map(([k, v]) => [k, Boolean(v)])),
    // 六个业务模块 + 阶段 5 的体验层。每个都要有明确布尔值：
    // 少了某个键会让测试读到 undefined，看着像「还是 stub」，其实只是没列。
    stubs: {
      mood: impl.mood === moodStub,
      memory: impl.memory === memoryStub,
      traits: impl.traits === traitsStub,
      promise: !impl.promise?.make || !impl.promise?.consider,
      intent: impl.intent === intentStub,
      reply: impl.reply === replyStub,
      // 口径和其他键一致：true = 还是 stub。以前这里算成「有没有 record」，
      // 恰好 impl 里没有 experience 时也返回 false，看着像接好了，其实没接。
      experience: !impl.experience?.record,
      bond: !impl.bond?.score,
      stance: !impl.stance?.learn,
      people: !impl.people?.oneLine,
      thinking: !impl.thinking?.save,
      values: !impl.values?.noteBehavior,
      catchphrase: !impl.catchphrase?.observe,
    },
  }
}
