/**
 * dsh-identity v2 —— 宿主半边（插件入口）。
 *
 * 之前 v2 根本没有这个文件：package.json 的 main 指向 core/mind.js，
 * 而 mind.js 只导出 handle/health，没有 name / inject / apply。
 * 宿主拿到它什么也做不了 —— 插件压根不会被加载。
 * 客户端的面板就一直显示「数据通道还没接上」，因为确实没接。
 *
 * 这个文件只做三件事：
 *   1 如实告诉宿主「我叫什么、我要用哪些服务」
 *   2 把 webServer 的两条路由挂上（主面板的数据源）
 *   3 把 bootstrap 起起来（tick / QQ / 数据源）
 *
 * 一条铁律：任何一项失败都不许把宿主带崩。
 * 面板挂不上就少一块 UI，插件照样能跑；插件起不来就是主人的整个 DSH 受影响。
 * 所以这里每一处都包 try，失败写审计，然后继续。
 *
 * 数据为什么走 HTTP 不走全局变量：
 *   早先客户端读 window.__DSH_IDENTITY__，设想的是「服务端挂个全局」。
 *   但插件运行在另一个进程里，浏览器里那个 window 它够不着 ——
 *   没有任何机制能跨进程塞一个全局进去。这是凭空发明的接口。
 *   webServer 路由才是宿主真给的通道，别的插件（比如 ig5）就这么用。
 */
import { dashboardSummary } from './core/dashboard.js'
import { audit } from './core/infra/audit.js'
import { dataPath } from './core/infra/store.js'
import { putJson } from './core/infra/writequeue.js'
import { capsOf, degrade } from './core/outbound.js'
import { demo as presenceDemo, clearDemo as presenceClear, line as presenceLine } from './core/presence.js'

/**
 * 描述一个 webServer 实例，给诊断用。
 * 只读、不抛：诊断自己不能把插件带崩。
 */
function describeWs(ws) {
  if (!ws) return { has: false }
  const out = { has: true, keys: null, origin: null, originError: null, prefixes: null, exact: null, hit: null }
  try {
    out.keys = Object.keys(ws).slice(0, 40)
  } catch {
    out.keys = '拿不到'
  }
  try {
    out.origin = typeof ws.getOrigin === 'function' ? ws.getOrigin() : '没有 getOrigin'
  } catch (err) {
    out.originError = String(err?.message ?? err)
  }
  // 决定性证据：注册完之后，这个实例自己认不认我们这条路由
  try {
    out.prefixes = ws.prefixes instanceof Map ? ws.prefixes.size : typeof ws.prefixes
    out.exact = ws.exact instanceof Map ? ws.exact.size : typeof ws.exact
  } catch {
    /* 读不到就算了 */
  }
  try {
    if (typeof ws.match === 'function') out.hit = ws.match('/identity-action') ? 'hit' : 'miss'
  } catch (err) {
    out.hit = 'match-threw: ' + String(err?.message ?? err)
  }
  return out
}

/**
 * 把挂路由这件事的真实结果写到文件里。
 *
 * 为什么非要落盘：已经连着两次「审计说 routes 启动了、curl 却 404」，
 * 而宿主的报错只有一句「did not activate」，看不到是哪一路、注册返回了什么。
 * 与其继续猜，不如让插件自己把现场写下来。
 *
 * 落点：<data>/routes-diag.json，出问题直接看这个。
 */
async function writeRoutesDiag(info) {
  try {
    await putJson(dataPath('routes-diag.json'), { at: Date.now(), ...info })
  } catch {
    /* 诊断写不下去也不能影响加载 */
  }
}
import { loadConfig, saveConfig } from './core/infra/config.js'
import { grouped, validate, toPatch, describe } from './core/settings.js'

/**
 * 当前活着的 QQ 连接 与 日志器。
 *
 * 为什么用模块级变量：onEvent 是个裸回调，宿主调它时不带任何上下文。
 * 而发回消息需要连接对象 —— 这两个值在 apply() 里才有，
 * 只能在 apply 时写进这里，回调里再读。
 *
 * 只有一份插件实例，不存在多连接并存的问题；
 * 卸载时置空，避免回调拿到已经停掉的连接。
 */
let activeLink = null
// Telegram 连接单独存一份：一条回复必须从「它来的那条通道」发回去。
// 以前只有 activeLink（QQ），Telegram 的私聊回复被当 QQ 号发，OneBot 报 1200。
let activeTgLink = null
let ctxLogger = console

/**
 * 插件 id。
 *
 * 注意这里是 **dsh-identity-v2**，不是 dsh-identity。
 * 旧版（v1.10.6）已装在同一台机器上、id 也叫 dsh-identity —— 撞 id 会让两份
 * 抢同一个 loader 位置，起来谁算谁的。v2 换新 id，两个插件各占一个位置，
 * 想留旧版继续跑也不会被顶掉。
 */
export const name = 'dsh-identity-v2'

/** 宿主服务：webServer 用来挂面板数据接口；llm 用来接模型通道 */
export const inject = ['webServer', 'llm']

/**
 * 面板唯一入口（阶段 9，v12 §9.4 A.11）。
 *
 * 以前面板挂了四条路由（data/danger/settings/audit），客户端要记住四个地址、
 * 四条错误处理分支 —— 也就有四种「改了一边忘了另一边」的机会。
 * 现在只有一个 POST 入口，body 用 action 分流：
 *   data / danger / settings / settings.save / audit
 *
 * 请求体上限 64KB（readBody 默认），响应 Cache-Control: no-store（sendJson 统一加）。
 */
export const PANEL_PATH = '/identity-action'

/**
 * 读请求体。上限兜一下，别让人拿超长 body 把内存打满。
 * @param {object} req
 * @param {number} limit
 */
export function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      resolve(v)
    }
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        // 超限就停，返回空让上层按「没给」处理，不崩
        finish('')
        return
      }
      chunks.push(c)
    })
    req.on('end', () => finish(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => finish(''))
  })
}

/** 发 JSON。头一定要先写，否则 Chrome 那边会一直等 */
export function sendJson(res, code, obj) {
  try {
    const body = JSON.stringify(obj)
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(body)
  } catch (err) {
    try {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`序列化失败：${err?.message ?? err}`)
    } catch {
      /* 连接已经断了，没别的办法 */
    }
  }
}

/**
 * 挂面板数据路由。
 *
 * @param {object} ctx 宿主 ctx
 * @param {{getSummary?:Function, getDanger?:Function, logger?:object}} opts
/**
 * 软取宿主服务。
 *
 * **不要写 ctx.webServer。** Cordis 里对没 inject 过的上下文做属性访问
 * 不会给你 undefined，它**直接抛** `cannot get property "webServer" without inject`。
 * 而且抛在 `??` 的左边，右边的 `ctx.get()` 永远走不到。
 * 真踩过：面板 404，审计里写着这一句。
 *
 * 安全的只有两条路：
 *   · 在 ctx.inject(deps, cb) 的回调里用 sub.xxx（那时依赖已满足）
 *   · 用 ctx.get(name)，拿不到返回 undefined，不抛
 */
function softGet(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const v = ctx.get(name)
      if (v !== undefined) return v
    }
  } catch {
    /* get 本身也可能抛，吞掉当没有 */
  }
  return undefined
}

/**
 * 插件内部：把 webServer 的三条路由挂上去。
 *
 * @param {object} ctx 宿主给的插件上下文
 * @param {{logger?:object, getSummary?:Function, getDanger?:Function,
 *          getSettings?:Function, putSettings?:Function}} opts
 *   两个 getter 都可以换掉，测试就不用起真模块
 * @returns {{ok:boolean, code?:string, error?:string, dispose?:Function}}
 */
export function mountRoutes(ctx, opts = {}) {
  const logger = opts.logger ?? console

  // 先把三个路由「排进队列」，等拿到 webServer 再真的注册。
  //
  // 为什么不在开头就取 ws：宿主拿服务有两种时机 ——
  //   有的版本 apply() 拿到的 ctx 上直接就有 webServer；
  //   有的版本要走 ctx.inject(deps, cb)，而那个回调**是后面某一拍才跑的**。
  // 之前我在开头同步取一次，取不到就 return not_configured，
  // 结果 apply 报告一切正常、插件也在、侧栏图标也在，但接口 404（真踩过）。
  const pending = []
  const disposers = []
  const mount = (path, handler) => pending.push({ path, handler })
  const getSummary = opts.getSummary ?? dashboardSummary
  const getDanger = opts.getDanger ?? null
  // 面板手动蒸馏可能跑很久（本机模型最多 3 分钟），同一时间只跑一锅。
  let personaDistillBusy = false
  // LoRA 面板动作：扫描/AB 都真碰盘/GPU，同一时间只跑一个，避免互相踩 overlay 或抢显存。
  let loraAbBusy = false
  let loraScanBusy = false

  /** 每一路的真实结果，出问题靠它定位 */
  const attempts = []

  /** 最后拿到的服务实例（诊断用） */
  let lastWs = null

  // 出口统一在这里收尾：每个 return 都把现场写进 routes-diag.json。
  // 放在 flush 之前，因为挂载抛错的 catch 也要用它 —— 放后面会踩 TDZ。
  const finish = (r) => {
    void writeRoutesDiag({
      result: r,
      paths: pending.map((p) => p.path),
      attempts,
      // 把服务实例本身也记下来：如果 getOrigin() 报「还没 listen」，
      // 说明我们挂到了一个不服务当前端口的实例上 —— 这正是 404 的一种解释。
      ws: describeWs(lastWs),
    })
    return r
  }

  /**
   * 真注册。**成功返回一个 cleanup 函数，失败返回 null。**
   *
   * 关键一条（官方 references/host-plugin.md）：
   *   Register every resource inside apply with ctx.effect or ctx.on
   *   and return its cleanup.
   *
   * 之前这里返回的是 true/false，register 的 disposer 只是被塞进数组，
   * 从来没交给 Cordis —— 于是注册动作没有被插件上下文接管，
   * 表现出来就是 register 不报错、审计说挂好了、接口却 404。
   * ig5 能用的原因也正是它的 inject 回调 return 了 cleanup。
   */
  const mountAll = (ws) => {
    if (!ws || typeof ws.register !== 'function') {
      attempts.push({ at: 'flush', ok: false, reason: 'ws 不可用', hasWs: Boolean(ws) })
      return null
    }
    // 空队列也算失败：以前这里会直接成功，
    // 于是「零个路由」被报成「挂载成功」—— 报告和现实不一致的根源之一。
    if (pending.length === 0) {
      attempts.push({ at: 'flush', ok: false, reason: 'pending 是空的，没东西可挂' })
      return null
    }
    lastWs = ws
    const mine = []
    let ok = 0
    for (const { path, handler } of pending) {
      try {
        const d = ws.register({ kind: 'prefix', path, handler })
        if (typeof d === 'function') mine.push(d)
        attempts.push({ at: 'register', path, ok: true, disposer: typeof d })
        ok += 1
      } catch (err) {
        attempts.push({ at: 'register', path, ok: false, error: String(err?.message ?? err) })
        logger.error?.('[identity] 路由注册失败', path, err)
      }
    }
    if (ok !== pending.length) {
      // 一路失败就整体回滚，别留半套路由
      for (const d of mine) {
        try {
          d()
        } catch {
          /* 已经没了 */
        }
      }
      return null
    }
    disposers.push(...mine)
    // 这个 cleanup 必须交回给 Cordis（effect 的返回值 / inject 回调的返回值）
    return () => {
      for (const d of mine) {
        try {
          d()
        } catch {
          /* 已经没了 */
        }
      }
    }
  }

  try {
    /**
     * 面板唯一入口：POST + {action, ...}
     *
     * action 白名单：data / danger / settings / settings.save / audit / skills* / presence.* / persona.*。
     * 未登记的 action 一律 not_registered —— 不猜、不静默成功。
     */
    mount(PANEL_PATH, async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '面板接口只收 POST（用 action 分流）' })
        return
      }
      const declared = Number(req.headers?.['content-length'] ?? 0)
      if (Number.isFinite(declared) && declared > 64 * 1024) {
        sendJson(res, 413, { ok: false, code: 'too_large', error: '请求体超过 64KB 上限' })
        return
      }
      let body = {}
      try {
        const raw = await readBody(req)
        body = raw ? JSON.parse(raw) : {}
      } catch {
        sendJson(res, 200, { ok: false, code: 'bad_request', error: '请求不是合法 JSON' })
        return
      }
      const action = String(body?.action ?? '')
      try {
        if (action === 'data') {
          try {
            const r = await getSummary({})
            // 面板要的是 {ok, data}；summary 本身也是 {ok,data}，别套两层
            sendJson(res, 200, r ?? { ok: false, error: '面板没返回数据' })
          } catch (err) {
            // 面板挂了不能 500 到底：返回一句能看的，前端走错误态
            sendJson(res, 200, { ok: false, error: `面板取数失败：${err?.message ?? err}` })
          }
          return
        }
        if (action === 'presence.demo' || action === 'presence.clear') {
          // 像人一样：面板按钮点一下 → 现在先安静 / 立刻回来（主人 2026-12-14 03:0x）
          try {
            const cfg = await loadConfig({ force: true })
            const r = action === 'presence.demo'
              ? presenceDemo(cfg, Number(body?.sec) > 0 ? Number(body.sec) : 30)
              : presenceClear(cfg)
            await saveConfig({ presence: cfg.presence })
            void audit('presence.button', { action: action === 'presence.demo' ? 'demo' : 'clear', until: r?.until ?? 0, eventClass: 'decision' })
            sendJson(res, 200, { ok: true, data: { ...r, line: presenceLine(cfg) } })
          } catch (err) {
            sendJson(res, 200, { ok: false, code: 'presence_failed', error: `像人开关没办成：${err?.message ?? err}` })
          }
          return
        }
        if (action === 'persona.distill') {
          if (personaDistillBusy) {
            sendJson(res, 200, { ok: false, code: 'busy', error: '已经有一锅在蒸了，稍等一下再看候选。' })
            return
          }
          personaDistillBusy = true
          try {
            const cfg = await loadConfig({ force: true })
            const pl = await import('./core/personaLearn.js')
            const r = await pl.distillPersona({ cfg })
            if (!r.ok) {
              sendJson(res, 200, {
                ok: false,
                code: r.code ?? 'distill_failed',
                error: r.reason || r.code || '蒸馏没成',
              })
              return
            }
            const after = await pl.loadPersona(cfg)
            sendJson(res, 200, {
              ok: true,
              data: {
                added: r.added ?? 0,
                total: r.total ?? after.data.candidates.length,
                lines: r.lines ?? 0,
                ms: r.ms ?? 0,
                lastDistillAt: after.data.lastDistillAt,
              },
            })
          } catch (err) {
            sendJson(res, 200, { ok: false, code: 'error', error: `蒸馏失败：${err?.message ?? err}` })
          } finally {
            personaDistillBusy = false
          }
          return
        }
        if (action === 'persona.adopt' || action === 'persona.reject') {
          const id = String(body?.id ?? '').trim().slice(0, 40)
          if (!id) {
            sendJson(res, 200, { ok: false, code: 'bad_request', error: '缺少候选 id' })
            return
          }
          try {
            const cfg = await loadConfig({ force: true })
            const pl = await import('./core/personaLearn.js')
            if (action === 'persona.adopt') {
              const r = await pl.adoptAndPersist({ cfg, id, saveConfig })
              if (!r.ok) {
                sendJson(res, 200, {
                  ok: false,
                  code: r.code ?? 'not_saved',
                  error: r.code === 'not_found' ? '这条候选已经不在候选区了，刷新再看' : (r.error ?? r.code ?? '没存进人设'),
                })
                return
              }
              sendJson(res, 200, { ok: true, data: { adopted: r.adopted } })
            } else {
              const r = await pl.rejectAndPersist({ cfg, id })
              if (!r.ok) {
                sendJson(res, 200, {
                  ok: false,
                  code: r.code ?? 'not_saved',
                  error: r.code === 'not_found' ? '这条候选已经不在候选区了，刷新再看' : (r.error ?? r.code ?? '没删掉'),
                })
                return
              }
              sendJson(res, 200, { ok: true, data: { rejected: r.rejected } })
            }
          } catch (err) {
            sendJson(res, 200, { ok: false, code: 'error', error: `候选操作失败：${err?.message ?? err}` })
          }
          return
        }
        if (action === 'models') {
          // 宿主真实注册了哪些 provider、各自有哪些模型：只读，给设置/排查用。
          // 别猜模型 id（v4.1 还是 v4.1-flash 猜错过一次）。
          const svc = opts.llm ?? ctx?.llm
          if (!svc || typeof svc.listProviders !== 'function') {
            sendJson(res, 200, { ok: false, code: 'not_registered', error: '宿主没有 llm 服务' })
            return
          }
          try {
            const providers = svc.listProviders()
            const models = {}
            for (const p of providers.slice(0, 8)) {
              try {
                models[p.id] = await svc.listModels(p.id)
              } catch (err) {
                models[p.id] = { error: String(err?.message ?? err) }
              }
            }
            sendJson(res, 200, { ok: true, data: { providers, models } })
          } catch (err) {
            sendJson(res, 200, { ok: false, error: `模型列表读取失败：${err?.message ?? err}` })
          }
          return
        }
        if (action === 'danger') {
          if (typeof getDanger !== 'function') {
            // 没有执行器时**明确拒绝**，不许假装成功。
            // 假装成功比拒绝更坏：人会以为记忆真清了。
            sendJson(res, 200, {
              ok: false,
              code: 'not_configured',
              error: '危险操作执行器还没接上（界面能确认，但后端不执行）',
            })
            return
          }
          // body.action 是 'danger' 这个入口名，真正的危险动作在 body.op
          const r = await getDanger({ action: body.op ?? body.danger, typed: body.typed, confirm: body.confirm })
          sendJson(res, 200, r ?? { ok: false, error: '执行器没返回结果' })
          return
        }
        if (action === 'settings') {
          const getSettings = opts.getSettings ?? (() => loadConfig())
          try {
            const cfg = await getSettings()
            // 顺手把「本机到底有哪几档引擎/底模」一起给界面：主人问过「引擎数量不对」，
            // 只给 2 个架构枚举（krea2/moss）确实说明不了机器上真有 13 个底模。
            let models = []
            try {
              const mt = await import('./capability/model-table.js')
              models = typeof mt?.modelRows === 'function' ? mt.modelRows() : []
            } catch { /* 建模表坏了不拖累设置页 */ }
            // 2026-12-11 20:46 主人：「本地模型支持下拉切换，能支持获取识别本地模型吗？」
            // 服务端现问 Ollama 有哪些模型，把「本机模型名」这一项临时改成下拉枚举；
            // 拉不到就保持原来的人工填写，绝不因为本机没开 Ollama 就把设置页打挂。
            const groups = grouped(cfg)
            let localModels = []
            try {
              const base = String(cfg?.llm?.local?.baseUrl ?? 'http://127.0.0.1:11434/v1').replace(/\/+$/, '')
              const root = base.replace(/\/v1$/, '')
              const ac = new AbortController()
              const timer = setTimeout(() => ac.abort(), 1500)
              const tags = await fetch(`${root}/api/tags`, { signal: ac.signal })
              clearTimeout(timer)
              const body = await tags.json().catch(() => ({}))
              localModels = Array.isArray(body?.models) ? body.models.map((m) => String(m?.name ?? '')).filter(Boolean) : []
            } catch { localModels = [] }
            const field = groups.flatMap((g) => g.items).find((x) => x?.id === 'llm.local.model')
            if (field) {
              const cur = String(cfg?.llm?.local?.model ?? '')
              const opts = localModels.length ? [...new Set([...localModels, ...(cur ? [cur] : [])])] : (cur ? [cur] : [])
              if (opts.length) {
                field.type = 'enum'
                field.options = opts
                field.optionLabels = Object.fromEntries(opts.map((o) => [o, o]))
              }
            }
            sendJson(res, 200, { ok: true, data: { groups, models, localModels } })
          } catch (err) {
            sendJson(res, 200, { ok: false, error: `读配置失败：${err?.message ?? err}` })
          }
          return
        }
        if (action === 'settings.save') {
          const getSettings = opts.getSettings ?? (() => loadConfig())
          const putSettings = opts.putSettings ?? saveConfig
          const patch = body?.patch
          if (!patch || typeof patch !== 'object') {
            sendJson(res, 200, { ok: false, code: 'bad_request', error: '缺少 patch 对象' })
            return
          }
          // 服务端**再校验一次**。客户端校验是为了体验，这里是真正的门。
          const v = validate(patch)
          if (!v.ok) {
            void audit('settings.reject', { ids: Object.keys(patch).join(',').slice(0, 200), eventClass: 'decision' })
            sendJson(res, 200, {
              ok: false,
              code: 'invalid',
              error: v.errors.map((e) => `${e.id}: ${e.error}`).join('；'),
              errors: v.errors,
            })
            return
          }
          const r = await putSettings(toPatch(v.clean))
          if (r?.ok === false) {
            sendJson(res, 200, { ok: false, code: 'write_failed', error: r.error ?? '写配置失败' })
            return
          }
          void audit('settings.save', { ids: Object.keys(v.clean).join(',').slice(0, 300), eventClass: 'state-change' })
          // 回一次最新的值，界面上改完能立刻看到（也顺便确认真的存进去了）
          const cfg = await getSettings()
          sendJson(res, 200, { ok: true, data: { changed: v.clean, groups: grouped(cfg) } })
          return
        }
        if (action === 'skills') {
          const getSettings = opts.getSettings ?? (() => loadConfig())
          try {
            const cfg = await getSettings()
            const pp = await import('./capability/promptPacks.js')
            sendJson(res, 200, { ok: true, data: { packs: pp.viewPacks(cfg?.draw?.promptPacks ?? []) } })
          } catch (err) {
            sendJson(res, 200, { ok: false, error: `读技能包失败：${err?.message ?? err}` })
          }
          return
        }
        if (action === 'skills.save') {
          const getSettings = opts.getSettings ?? (() => loadConfig())
          const putSettings = opts.putSettings ?? saveConfig
          const pp = await import('./capability/promptPacks.js')
          try {
            const cfg = await getSettings()
            const cur = Array.isArray(cfg?.draw?.promptPacks) ? cfg.draw.promptPacks : []
            const r = pp.upsertPack(cur, body?.pack ?? {})
            if (!r.ok) {
              sendJson(res, 200, { ok: false, code: 'invalid', error: r.error })
              return
            }
            const w = await putSettings({ draw: { promptPacks: r.data } })
            if (w?.ok === false) {
              sendJson(res, 200, { ok: false, code: 'write_failed', error: w.error ?? '写配置失败' })
              return
            }
            void audit('skills.save', { id: String(body?.pack?.id ?? '').slice(0, 60), eventClass: 'state-change' })
            const after = await getSettings()
            sendJson(res, 200, { ok: true, data: { packs: pp.viewPacks(after?.draw?.promptPacks ?? []) } })
          } catch (err) {
            sendJson(res, 200, { ok: false, error: `保存技能包失败：${err?.message ?? err}` })
          }
          return
        }
        if (action === 'skills.test') {
          const getSettings = opts.getSettings ?? (() => loadConfig())
          try {
            const cfg = await getSettings()
            const pp = await import('./capability/promptPacks.js')
            sendJson(res, 200, pp.testPacks(body?.text ?? '', cfg?.draw?.promptPacks ?? []))
          } catch (err) {
            sendJson(res, 200, { ok: false, error: `测试失败：${err?.message ?? err}` })
          }
          return
        }
        if (action === 'lora.scan' || action === 'lora.adopt' || action === 'lora.reject' || action === 'lora.reset' || action === 'lora.ab') {
          try {
            const cfg = await loadConfig({ force: true })
            if (action === 'lora.scan') {
              if (loraScanBusy) {
                sendJson(res, 200, { ok: false, code: 'busy', error: '正在扫描 LoRA，稍等一下再看。' })
                return
              }
              loraScanBusy = true
              try {
                const { scanLoras } = await import('./capability/loraIntake.js')
                const r = await scanLoras({ dir: cfg?.draw?.loraScanDir || cfg?.draw?.loraDir || undefined })
                if (!r.ok) {
                  sendJson(res, 200, { ok: false, code: 'scan_failed', error: r.error || '扫描失败' })
                  return
                }
                void audit('lora.scan', { source: 'panel', total: r.total, added: r.added, changed: r.changed, errors: r.errors, eventClass: 'state-change' })
                sendJson(res, 200, { ok: true, data: { dir: r.dir, total: r.total, added: r.added, changed: r.changed, removed: r.removed ?? 0, unchanged: r.unchanged, errors: r.errors, pending: r.pending } })
              } finally { loraScanBusy = false }
              return
            }
            const name = String(body?.name ?? '').trim().slice(0, 300)
            if (!name) {
              sendJson(res, 200, { ok: false, code: 'bad_request', error: '缺少 LoRA 名称' })
              return
            }
            const { readLocalLoraBook } = await import('./capability/loraIntake.js')
            const book = await readLocalLoraBook()
            const item = book.items?.[name]
            if (!item) {
              sendJson(res, 200, { ok: false, code: 'not_found', error: '这条 LoRA 不在本地验收表里，先点「扫描新文件」。' })
              return
            }
            if (action === 'lora.ab') {
              if (String(item.role || '') === 'accel') {
                sendJson(res, 200, { ok: false, code: 'accel_not_supported', error: '加速条不能这样裸试；它要同时改底模/步数/scheduler，走对应 profile 后再验收。' })
                return
              }
              if (loraAbBusy) {
                sendJson(res, 200, { ok: false, code: 'busy', error: '已经有一组 LoRA A/B 在跑，等它跑完再看。' })
                return
              }
              loraAbBusy = true
              try {
                const { runLoraAb } = await import('./capability/loraAb.js')
                const r = await runLoraAb({ cfg, entry: item })
                if (!r.ok) {
                  sendJson(res, 200, { ok: false, code: 'ab_failed', error: `A/B 没跑完：${r.error || '未知原因'}。两张都没成功就不算验收。` })
                  return
                }
                void audit('lora.ab', { source: 'panel', name, same: r.same === true, eventClass: 'decision' })
                sendJson(res, 200, {
                  ok: true,
                  data: {
                    name,
                    same: r.same === true,
                    base: { path: r.base?.path ?? null, ms: r.base?.ms ?? null },
                    plus: { path: r.plus?.path ?? null, ms: r.plus?.ms ?? null },
                  },
                })
              } finally { loraAbBusy = false }
              return
            }
            const status = action === 'lora.adopt' ? 'tested' : action === 'lora.reject' ? 'rejected' : 'pending'
            const { setLoraStatus } = await import('./capability/loraIntake.js')
            const r = await setLoraStatus(name, status)
            if (!r.ok) {
              sendJson(res, 200, { ok: false, code: 'not_saved', error: r.error || '没保存' })
              return
            }
            void audit('lora.status', { source: 'panel', name, status, eventClass: 'state-change' })
            sendJson(res, 200, { ok: true, data: { item: { name, status: r.item?.status ?? status, tested: r.item?.tested === true } } })
          } catch (err) {
            sendJson(res, 200, { ok: false, code: 'error', error: `LoRA 面板操作失败：${err?.message ?? err}` })
          }
          return
        }
        if (action === 'audit') {
          // tail 有上限：有人传 999999 不能把内存打满
          const tail = Math.max(1, Math.min(500, Number(body.tail) || 50))
          const cls = String(body.class ?? '')
          const eventClass = ['state-change', 'decision', 'noise'].includes(cls) ? cls : ''
          const auditMod = await import('./core/infra/audit.js')
          const [data, stats] = await Promise.all([
            auditMod.readAudit({ tail, ...(eventClass ? { eventClass } : {}) }),
            auditMod.auditStats(),
          ])
          sendJson(res, 200, { ok: true, data: data ?? [], stats: stats ?? null })
          return
        }
        sendJson(res, 200, {
          ok: false,
          code: 'not_registered',
          error: `不认识的 action：${action || '(空)'}`,
        })
      } catch (err) {
        sendJson(res, 200, { ok: false, code: 'error', error: `面板接口出错：${err?.message ?? err}` })
      }
    })

    // （阶段 9 起：日志读取并进 PANEL_PATH 的 action:'audit'，不再单独挂路由）

    // （阶段 9 起：危险操作并进 PANEL_PATH 的 action:'danger'）

    // （阶段 9 起：设置读写并进 PANEL_PATH 的 action:'settings' / 'settings.save'）
  } catch (err) {
    logger.error?.('[identity] 路由挂载失败', err)
    return finish({ ok: false, code: 'error', error: `路由挂载失败：${err?.message ?? err}` })
  }

  const paths = pending.map((p) => p.path)

  const dispose = () => {
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* 已经没了 */
      }
    }
    disposers.length = 0
  }

  // 注册路径：**同步 inject，回调里注册并返回 cleanup**。
  //
  // 这一版是照着官方模板和 ig5 的真实写法对齐的，两点都别再改回去：
  //   1 不要 await / 包 Promise。
  //      ctx.inject 的回调可能被推迟到 apply 返回之后才跑；
  //      那样注册就落在插件的作用域之外，没人接管，随即被回收 ——
  //      register() 不报错、diag 记录成功、接口 404，全对得上。
  //   2 回调必须 return cleanup（官方 host-plugin.md 第 65 行：
  //      Register every resource inside apply with ctx.effect or ctx.on
  //      and return its cleanup.）
  //
  // 所以这里同步发起，同步返回结果；deferred 的情况由回调自己落 diag。
  let syncOk = false
  let syncErr = ''

  /** 5 秒后复查路由还在不在：这一条能直接定性「注册后被撤销」 */
  const scheduleRecheck = () => {
    const t = setTimeout(() => {
      try {
        const ws = lastWs
        const hit = ws && typeof ws.match === 'function' ? (ws.match('/identity-action') ? 'hit' : 'miss') : 'no-ws'
        void writeRoutesDiag({ phase: 'recheck', hit, ws: describeWs(ws) })
      } catch (err) {
        void writeRoutesDiag({ phase: 'recheck', error: String(err?.message ?? err) })
      }
    }, 5000)
    t.unref?.()
  }

  const registerVia = (sub) => {
    let ws
    try {
      ws = sub?.webServer
    } catch (err) {
      syncErr = `取 webServer 抛错：${err?.message ?? err}`
      attempts.push({ at: 'inject', ok: false, error: syncErr })
      return undefined
    }
    if (!ws && typeof sub?.get === 'function') ws = sub.get('webServer')
    const cleanup = mountAll(ws)
    if (cleanup) {
      syncOk = true
      // **不 return cleanup，改成交给 ctx.effect 持有。**
      //
      // 真机上量到的证据：注册当下 ws.match('/identity-action') 是 hit、
      // prefixes 里有它，但紧接着 HTTP 就是裸 404，而同一台服务器上的
      // /ig5-diag 是 200。也就是「注册成功、随即被撤销」。
      // 原因是把 cleanup 当作 inject 回调的返回值交出去时，Cordis 会在
      // 那个回调作用域结束时立刻执行它 —— 路由当场被摘掉。
      // 官方写法是 register inside apply **with ctx.effect**：
      // 资源归属插件自己的 ctx，只有插件卸载才回收。
      try {
        ctx.effect?.(() => () => cleanup())
      } catch (err) {
        attempts.push({ at: 'effect', ok: false, error: String(err?.message ?? err) })
      }
      void writeRoutesDiag({ result: { ok: true, via: 'inject+effect' }, paths: pending.map((p) => p.path), attempts, ws: describeWs(lastWs) })
      // 5 秒后再验一次：如果那时 match 变成 miss，就是被回收了
      scheduleRecheck()
      return undefined
    }
    syncErr = '回调里拿不到可用的 webServer'
    attempts.push({ at: 'inject', ok: false, error: syncErr })
    void writeRoutesDiag({ result: { ok: false, error: syncErr }, paths: pending.map((p) => p.path), attempts, ws: describeWs(lastWs) })
    return undefined
  }

  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['webServer'], registerVia)
    } catch (err) {
      syncErr = `ctx.inject 报错：${err?.message ?? err}`
      attempts.push({ at: 'inject', ok: false, error: syncErr })
    }

    if (syncOk) return finish({ ok: true, via: 'inject', paths, dispose })

    // 回调是异步的 / 明确失败：先立刻用 ctx.get + ctx.effect 试一次。
    // 这条现在是安全的 —— 注册和 cleanup 都交给了 ctx.effect，属于本插件作用域。
    const wsNow = softGet(ctx, 'webServer')
    let viaEffect = null
    if (wsNow) {
      try {
        ctx.effect?.(() => {
          viaEffect = mountAll(wsNow)
          return viaEffect ?? undefined
        })
      } catch (err) {
        attempts.push({ at: 'effect', ok: false, error: String(err?.message ?? err) })
      }
      if (viaEffect) return finish({ ok: true, via: 'get+effect', paths, dispose })
    }

    // 都还没成：不冒充已挂上。如果回调还没跑，由它自己落 diag。
    if (!syncErr) {
      return finish({
        ok: false,
        code: 'deferred',
        error: 'webServer 注入回调尚未返回结果（见 routes-diag.json）',
      })
    }

    return finish({
      ok: false,
      code: 'not_configured',
      error: `宿主没有可用的 webServer（面板数据接口挂不上）：${syncErr}`,
    })
  }

  return finish({ ok: false, code: 'not_configured', error: '宿主没有可用的 webServer（面板数据接口挂不上）' })
}

/**
 * 一条进来的消息 → 处理 → 发回去。
 *
 * 这是整条链路最后接上的一根线。
 * 之前 bootstrap 收到的 onEvent 默认是 `() => {}`，
 * 于是消息**全都进来了，被扔进空函数**：她不回、审计也不留痕。
 * 这种断法最难查 —— 每一段单独看都正常，只是中间没接。
 *
 * 三条原则：
 *   1 处理失败不许把连接带崩（外面包 try）
 *   2 用回执（echo）确认真的发出去了，不靠"调用没报错"就当成功
 *   3 回执失败要说出来，不能静默
 */
/**
 * 把一条回复真正发回去（组消息段/降级/审计都在这）。
 *
 * handleOne 用它发「即时回复」；mind 的画图转后台也用它发「稍后那条带图的回复」——
 * 两条路径必须是同一个出口，否则降级/审计/回执口径迟早分叉。
 */
async function sendOut(ev, data) {
  const logger = ctxLogger
  // 按事件来源选连接：Telegram 的事件从 Telegram 发回，别从 QQ 发。
  const link = ev?.channel === 'telegram' ? (activeTgLink ?? activeLink) : activeLink
  if (!link || typeof link.send !== 'function') {
    logger?.error?.('[identity] 有回复但没有可用连接，发不出去', ev?.channel ?? '')
    return { ok: false, code: 'no-link' }
  }

  const m = /^(group|dm):(.+)$/.exec(String(ev.scope ?? ''))
  if (!m) {
    logger?.warn?.('[identity] scope 拆不开，不知道发到哪：', ev.scope)
    return { ok: false, code: 'bad-scope' }
  }
  const where = m[1] === 'group' ? { groupId: m[2] } : { userId: m[2] }

  // 出站前按通道能力降级（v12 G8）：这条通道不会念语音、发不了图，
  // 就把那部分换成一句人话，而不是让整条回复在 send 里失败。
  const dg = degrade(data, capsOf(ev))
  if (dg.dropped.length) {
    void audit('reply.degraded', {
      scope: ev.scope,
      channel: ev.channel ?? '',
      dropped: dg.dropped.join(','),
      eventClass: 'noise',
    })
  }

  const sent = await link.send(dg.reply, where)
  if (!sent?.ok) {
    logger?.error?.('[identity] 发送失败：', sent?.code, sent?.error)
    void audit('reply.fail', {
      scope: ev.scope,
      code: sent?.code ?? 'unknown',
      error: String(sent?.error ?? '').slice(0, 120),
      eventClass: 'decision',
    })
  }
  return sent
}

/**
 * 同一个 scope 的事件串行处理（2026-12-09 P0-3）。
 *
 * 为什么：群里连发两句（或一条被拆成两条事件）时，如果并行跑，
 * 后一条的回复可能先发出来 —— 用户看到的是「答错顺序」，很难查。
 * 锁只锁 handle 这一段，发送/生图排队本来就有自己的队列。
 */
const scopeChains = new Map()

export function withScopeLock(scope, fn) {
  const key = String(scope ?? '')
  if (!key) return fn()
  const prev = scopeChains.get(key) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  // 链尾存一个「吞掉错误」的副本：一个事件炸了不能卡死这个 scope 后面所有事件
  const tail = run.then(() => {}, () => {})
  scopeChains.set(key, tail)
  tail.then(() => {
    if (scopeChains.get(key) === tail) scopeChains.delete(key)
  })
  return run
}

async function handleOne(ev) {
  const logger = ctxLogger
  // P0-2：每来一条真事件就记一笔，主动开口调度器靠它算「安静了多久」。
  try {
    const { noteInbound } = await import('./core/proactive.js')
    noteInbound(ev?.scope, Number(ev?.at) || Date.now())
  } catch {
    /* 记不上不影响处理 */
  }
  try {
    const { handle } = await import('./core/mind.js')
    // actor 交给命令层：撤回/禁言/名册这些得真调 OneBot。
    // core 不 import channels，只收一个"长得像连接"的对象。
    // deliver 交给画图转后台（v12 §8.4）：画完以后用同一个出口发带图的那条。
    const r = await withScopeLock(ev.scope, () =>
      handle(ev, {
        actor: activeLink,
        deliver: (data, e) => sendOut(e ?? ev, data),
      }),
    )

    // data 为 null 是合法的「不说话」：被白名单拦、意图判断为不回、空回复
    if (!r?.ok) {
      logger?.warn?.('[identity] 处理失败：', r?.code, r?.error)
      return
    }
    if (r.data == null) return

    // 回复对消息（2026-12-14 主人：群里多人说话时要回得对得上人/消息）：
    // 群聊里回她「正在接的那条」；私聊不 quote（就两个人，引用是噪音）。
    // 通道不支持引用时 degrade 会把它摘掉并记 reply.degraded，不会发坏消息。
    const out = { ...r.data }
    if (!out.replyTo && ev.scope?.startsWith('group:') && ev.messageId) {
      out.replyTo = ev.messageId
    }

    // 发回去。通道层负责组消息段（图/语音/文字）。
    await sendOut(ev, out)
  } catch (err) {
    // 处理一条消息炸了，不许把 WS 连接带崩 —— 下一条还得收
    logger?.error?.('[identity] 处理消息抛错：', String(err?.message ?? err))
    void audit('reply.fail', {
      scope: ev?.scope ?? '',
      error: String(err?.message ?? err).slice(0, 120),
      eventClass: 'decision',
    })
  }
}

/**
 * notice 事件：撤回 / 戳一戳 / 表情回应。
 *
 * 这些不是"消息"，不进 mind 的 Event 管道 —— 保持 core 不认识 QQ 事件类型。
 * 但它们需要被知道，否则：
 *   别人撤回了她说的话 → 她还当那条在
 *   有人戳她 → 一点反应都没有
 *
 * 处理策略：记审计（可查），戳一戳回一个"被戳"的轻量反应（可选，配置控制）。
 */
async function handleNotice(n) {
  const logger = ctxLogger
  try {
    const scene = n.groupId ? `group:${n.groupId}` : (n.userId ? `dm:${n.userId}` : '')
    void audit('transport.notice', {
      kind: n.kind,
      sub: n.subType,
      scope: scene,
      target: n.targetId ?? null,
      operator: n.operatorId ?? null,
      eventClass: 'noise',
    })

    // 戳一戳：她在被戳时轻轻理一下。默认开着，但只在群里/私聊都可能触发。
    if (n.kind === 'poke' || n.kind === 'friend_poke' || n.subType === 'poke') {
      const me = String(activeLink?.status?.()?.selfId ?? '')
      const targetIsMe = n.targetId != null && me && String(n.targetId) === me
      if (!targetIsSelf(n, me) && !targetIsMe) return
      const reply = n.groupId ? { groupId: n.groupId } : { userId: n.userId }
      if (reply.userId || reply.groupId) {
        // 戳一戳不是命令，别每次都同一句（T1 不机械）；按会话+分钟轮换
        const POKE_LINES = ['戳我干嘛。', '干嘛戳我。', '呜——别戳。', '又戳？', '摸一下要收白饭的。']
        const seed = `${n.groupId ?? n.userId ?? ''}:${Math.floor(Date.now() / 60000)}`
        let h = 0
        for (const ch of seed) h = (h * 31 + ch.codePointAt(0)) >>> 0
        await activeLink?.send?.({ text: POKE_LINES[h % POKE_LINES.length] }, reply)
      }
    }
  } catch (err) {
    logger?.error?.('[identity] 处理 notice 抛错：', String(err?.message ?? err))
  }
}

/** 戳一戳的目标是不是她自己（OneBot 各家字段不太一致，两种情况都认） */
function targetIsSelf(n, me) {
  if (!me) return false
  if (n.targetId != null && String(n.targetId) === me) return true
  return false
}

/**
 * 插件入口。
 *
 * @param {object} ctx
 * @param {object} config 宿主传进来的插件配置（目前没用上，配置走 config.js）
 */
export async function apply(ctx, config = {}) {
  void config
  const logger = ctx?.logger ?? console
  const started = []
  const problems = []

  // ---- 1 面板数据路由 ----
  // 危险操作执行器一起接（core/danger-run.js），否则面板能确认但后端不动。
  try {
    const { run: runDanger } = await import('./core/danger-run.js')
    const m = mountRoutes(ctx, { logger, getDanger: runDanger })
    if (m.ok) {
      started.push(`routes:${m.via ?? '?'}`)
      // **不要在这里再 ctx.effect(() => () => m.dispose())**。
      // 路由的 disposer 已经由 mountRoutes 内部的 ctx.effect 持有；
      // 再包一层等于给同一批 disposer 两个所有者，
      // 任何一个作用域结束都会把路由摘掉 —— 这正是「注册成功却 404」的来源之一。
    } else {
      problems.push(m.error)
    }
  } catch (err) {
    problems.push(`路由挂载抛错：${err?.message ?? err}`)
  }

  // ---- 2 boot：tick / busyguard / QQ ----
  // 这一步会连 QQ。没配 url 就是不连，不是错误。
  try {
    const { bootstrap } = await import('./core/bootstrap.js')
    ctxLogger = logger
    const b = await bootstrap({ logger, onEvent: handleOne, onNotice: handleNotice })
    // 让回调用得上这条连接，才能把回复发回去
    activeLink = b.link ?? null
    activeTgLink = b.tgLink ?? null

    if (b.started?.length) started.push(...b.started)
    if (b.problems?.length) problems.push(...b.problems)
    // ---- 忙闲探针接进生产链路（2026-12-10）----
    // 以前「打游戏时先不画」只有测试传 busyProbe，生产 submit 拿 undefined → 永远判不忙。
    // 这里在宿主启动时注册真探针：前台全屏/游戏进程名单一命中，所有画图（含群友请求、主动画）都排队等。
    try {
      if (process.platform === 'win32') {
        const { probeWindows } = await import('./sources/busyguard.js')
        const { setDefaultBusyProbe } = await import('./capability/queue.js')
        setDefaultBusyProbe(() => probeWindows())
      }
    } catch (err) {
      void audit('busyguard.wire.fail', { error: String(err?.message ?? err), eventClass: 'decision' })
    }
    // ---- P0-2 主动开口调度器：冷场够久就让她自己说一句 ----
    // 只在有连接时才有意义（没连接发不出去，还白烧模型调用）。
    let proactive = null
    try {
      const { startProactive } = await import('./core/proactive.js')
      const { window: experienceWindow } = await import('./core/experience.js')
      const moodMod = await import('./core/mood.js').catch(() => null)
      proactive = startProactive({
        logger,
        onFire: (ev) => handleOne(ev),
        windowOf: (scope) => experienceWindow(scope),
        // G-4 第三个消费者：当下的情绪会调「想不想开口」（低落时懒一点，兴头时更想说话）
        sevenOf: moodMod?.snapshot
          ? async () => ((await moodMod.snapshot())?.data?.seven ?? null)
          : null,
      })
      started.push('proactive')
    } catch (err) {
      problems.push(`主动开口调度启动失败：${err?.message ?? err}`)
    }

    // 同上：effect 只收一个回调
    ctx?.effect?.(() => async () => {
      activeLink = null
      activeTgLink = null
      proactive?.stop?.()
      try {
        await b.stop?.()
      } catch {
        /* 停止失败不能阻塞卸载 */
      }
    })
  } catch (err) {
    problems.push(`boot 失败：${err?.message ?? err}`)
  }

  // ---- 3 模型通道 ----
  // 拿不到就明说，不假装能聊。mind 那边会返回「还没接模型」。
  //
  // 和路由同一个坑：不能在 inject 回调之后同步检查 ——
  // 回调可能是后面某一拍才跑的，那时 if(llmSvc) 已经执行过了，
  // 结果永远是「宿主没有 llm 服务」。所以先看 ctx 上有没有，
  // 没有就把接管动作整个放进回调里。
  try {
    const { setHostLlm, clearHostLlm, setHostSaveImage } = await import('./llm/index.js')
    const attach = async (svc) => {
      if (!svc) return false
      const t = setHostLlm(svc)
      if (t?.ok) {
        // 图片通道：宿主 llm 只认 { type:'image', attachment:ImageAttachmentRef }，
        // 引用必须由 attachments.saveImages() 生成。插件自己 base64 塞进去会
        // 在宿主适配器 dispatch 里 TypeError（finish=TRANSPORT）——图整轮丢。
        // 拿不到 attachments 时不报启动失败：transport 会退成纯文字并如实说看不了图。
        try {
          const attSvc = () => softGet(ctx, 'attachments')
          setHostSaveImage(async (bytes, mediaType, name) => {
            const att = attSvc()
            if (!att || typeof att.saveImages !== 'function') throw new Error('宿主没有 attachments 服务')
            const [ref] = await att.saveImages([{ data: bytes, mediaType, ...(name ? { name } : {}) }])
            if (!ref?.attachmentId) throw new Error('attachments.saveImages 没有返回引用')
            return ref
          })
        } catch (err) {
          problems.push(`图片通道没接上：${err?.message ?? err}`)
        }

        // 关键：setHostLlm 只是把通道挂到 llm/index.js 内部，
        // 而 mind 的 reply.compose 是从 impl.llm 取模型的 —— 两张表，得都填。
        // 不填这一步的表现就是：started 里有 llm、检查全绿，
        // 但群里收到的是「（还没接模型）」。
        try {
          const mind = await import('./core/mind.js')
          const { createLlm } = await import('./llm/index.js')
          // 必须塞 createLlm()，不能塞裸 generate：
          // generate 返回的是 {ok, data:{text}}，而 reply.compose 从 impl.llm 取的是
          // {text} —— 直接塞裸 generate 就是 B1，「她一个字都不说」。
          // createLlm 内部调的就是这个闭包（读模块级 hostTransport），
          // 所以卸载时只要 clearHostLlm()，这个对象自然就取不到通道了，不用额外清 impl.llm
          // —— 保留了「想单独替换 impl.llm」的余地。
          const ab = await import('./capability/abilities.js')
          const pp = await import('./capability/promptPacks.js')
          mind.install({
    llm: createLlm(),
    web: () => softGet(ctx, 'web'),
    // 官方服务端联网要账号凭证：挂一个惰性取 deepseekAccount 的函数（没登录时返回 null）
    account: () => softGet(ctx, 'deepseekAccount'),
    abilities: ab,
    promptPacks: pp,
  })
          started.push('llm')
        } catch (err) {
          problems.push(`模型通道挂到 mind 失败：${err?.message ?? err}`)
          return false
        }
      } else {
        problems.push(`模型通道不可用：${t?.error ?? '未知原因'}`)
      }
      return true
    }

    // 顺序：**先 inject**。
    //
    // 为什么不是先 ctx.get：契约里 inject 回调里的 sub.llm 才是宿主给的真服务。
    // ctx.get('llm') 在有些时机能拿到壳对象（有 stream 方法但没有真实现），
    // setHostLlm 会接受它，于是 started 里有 llm、检查全绿，
    // 真正调用时却拿不到回复 —— 和「（还没接模型）」是同一类假绿。
    let mounted = false
    if (typeof ctx?.inject === 'function') {
      try {
        // 回调要**返回 cleanup**，否则接管不被 Cordis 认领（这个坑踩过）。
        //
        // 这里要区分「回调已经同步跑过」和「还没跑」：
        //   跑过了 → 等它的挂载结果（attach 是 async，得 await 一下）
        //   没跑   → 只报尚未就绪，不冒充成功
        let ran = false
        let pending = null
        ctx.inject(['llm'], (sub) => {
          ran = true
          let svc
          try {
            svc = sub?.llm ?? (typeof sub?.get === 'function' ? sub.get('llm') : undefined)
          } catch {
            svc = undefined
          }
          if (!svc) {
            problems.push('宿主没有 llm 服务（模型通道没接上）')
            return undefined
          }
          // 回调必须**同步**返回 cleanup，所以不能直接 await。
          // 挂载动作丢给 async，cleanup 先交出去 —— 卸载时 clearHostLlm 照样有效。
          pending = attach(svc).then((okAttached) => {
            if (okAttached) mounted = true
            return okAttached
          })
          return () => clearHostLlm()
        })
        if (ran && pending) await pending
      } catch (err) {
        problems.push(`模型通道接入失败：${err?.message ?? err}`)
      }
    }

    // inject 没接上时，退 ctx.get 再试一次（有的宿主只走这条路）
    if (!mounted) {
      const got = softGet(ctx, 'llm')
      if (got) {
        const okAttached = await attach(got)
        if (okAttached) mounted = true
      }
    }
    if (!mounted) {
      // 同步 inject 还没跑回来的情况不算错：回调可能晚一拍。
      // 真的彻底没有，前面已经 push 过对应问题；这里只补一条兜底说明。
      const already = problems.some((p) => /llm|模型/.test(p))
      if (!already) problems.push('模型通道尚未就绪（inject 回调未返回，或宿主没有 llm）')
    }
  } catch (err) {
    problems.push(`模型通道接入失败：${err?.message ?? err}`)
  }

  void audit('plugin.boot', {
    ok: problems.length === 0,
    started,
    problems,
    rev: 'apply-return-fix-2',
    eventClass: 'decision',
  })
  for (const p of problems) logger.error?.('[identity]', p)

  // 注意：**不在 apply 里抛**。抛了就是整个插件加载失败，
  // 主人会连侧栏图标都看不到，而且不知道为什么。
  //
  // ⚠ 关键：apply 的返回值会被 Cordis 当作 effect 校验
  //   （@deepseek-ai/cordis/lib/index.js: _execute）。
  //   既不是函数、也不是 null/undefined、也不是 thenable/iterable 的普通对象
  //   会抛 `Invalid effect` → 整个插件 fiber 判 failed → 回滚本插件名下
  //   所有注册（包括刚挂上的 webServer 路由）。这正是「路由注册成功却立刻
  //   404、recheck 里 ws.match 变 miss」的真因（loader 里能看到
  //   fiberPhase:"failed"、diagnostic:"Invalid effect"）。
  //
  //   所以这里返回一个「清理函数」：
  //     · 对 Cordis：apply 是 async，决议值经 _execute 的 safeCollect 校验，
  //       safeCollect 只接受「函数或 null」；返回函数即合法 disposer，fiber 正常激活。
  //     · 对测试/直接调用方：这个函数上挂了 ok / started / problems，
  //       仍然是原先可读的状态对象（只是 typeof 变成 'function'）。
  //   （真正的路由/引导/模型通道清理函数已分别交给 ctx.effect / inject 回调持有，
  //     这个返回的 disposer 是空操作，不会重复卸载。）
  const status = () => {}
  // 必需服务（模型通道）缺了才算启动失败；可选服务（webServer/通道）缺了
  // 只记录原因，她仍然能说话（v12 §4.1 与 G47 的语义）。
  const fatal = problems.filter((p) => /llm|模型/.test(p))
  status.ok = fatal.length === 0
  status.fatal = fatal
  status.started = started
  status.problems = problems
  return status
}

export default apply
