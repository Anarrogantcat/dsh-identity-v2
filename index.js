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
import { loadConfig, saveConfig } from './core/infra/config.js'
import { grouped, validate, toPatch, describe } from './core/settings.js'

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

/** 面板数据路由前缀。客户端 fetch 这个前缀 */
export const DATA_PATH = '/identity-data'
export const DANGER_PATH = '/identity-danger'
export const SETTINGS_PATH = '/identity-settings'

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
 *   两个 getter 都可以换掉，测试就不用起真模块
 * @returns {{ok:boolean, code?:string, error?:string, dispose?:Function}}
 */
export function mountRoutes(ctx, opts = {}) {
  const logger = opts.logger ?? console
  let ws = null

  // webServer 服务拿法有两代写法，两个都试。
  // 只试一种的话，宿主改一版这里就静默不挂 —— 面板空白但没人报错。
  try {
    ctx.inject?.(['webServer'], (sub) => {
      try {
        ws = sub?.webServer ?? (typeof sub?.get === 'function' ? sub.get('webServer') : undefined)
      } catch {
        ws = undefined
      }
    })
  } catch {
    /* 下面按 ws 为空处理 */
  }

  if (!ws && ctx?.webServer) ws = ctx.webServer
  if (!ws || typeof ws.register !== 'function') {
    return { ok: false, code: 'not_configured', error: '宿主没有可用的 webServer（面板数据接口挂不上）' }
  }

  const getSummary = opts.getSummary ?? dashboardSummary
  const getDanger = opts.getDanger ?? null

  const disposers = []
  const mount = (path, handler) => {
    const d = ws.register({ kind: 'prefix', path, handler })
    if (typeof d === 'function') disposers.push(d)
  }

  try {
    mount(DATA_PATH, async (req, res) => {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '只支持 GET' })
        return
      }
      try {
        const r = await getSummary({})
        // 面板要的是 {ok, data}；summary 本身也是 {ok,data}，别套两层
        sendJson(res, 200, r ?? { ok: false, error: '面板没返回数据' })
      } catch (err) {
        // 面板挂了不能 500 到底：返回一句能看的，前端走错误态
        sendJson(res, 200, { ok: false, error: `面板取数失败：${err?.message ?? err}` })
      }
    })

    mount(DANGER_PATH, async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '只支持 POST' })
        return
      }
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
      const raw = await readBody(req)
      let parsed = {}
      try {
        parsed = raw ? JSON.parse(raw) : {}
      } catch {
        sendJson(res, 200, { ok: false, code: 'bad_request', error: '请求不是合法 JSON' })
        return
      }
      try {
        const r = await getDanger(parsed)
        sendJson(res, 200, r ?? { ok: false, error: '执行器没返回结果' })
      } catch (err) {
        sendJson(res, 200, { ok: false, error: `执行失败：${err?.message ?? err}` })
      }
    })

    // 设置项：GET 读当前值（密钥遮住），PUT 改（服务端再校验一次）
    mount(SETTINGS_PATH, async (req, res) => {
      const getSettings = opts.getSettings ?? (() => loadConfig())
      const putSettings = opts.putSettings ?? saveConfig

      if (req.method === 'GET') {
        try {
          const cfg = await getSettings()
          sendJson(res, 200, { ok: true, data: { groups: grouped(cfg) } })
        } catch (err) {
          sendJson(res, 200, { ok: false, error: `读配置失败：${err?.message ?? err}` })
        }
        return
      }

      if (req.method !== 'PUT' && req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '只支持 GET / PUT' })
        return
      }

      const raw = await readBody(req)
      let body = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        sendJson(res, 200, { ok: false, code: 'bad_request', error: '请求不是合法 JSON' })
        return
      }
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

      try {
        const r = await putSettings(toPatch(v.clean))
        if (r?.ok === false) {
          sendJson(res, 200, { ok: false, code: 'write_failed', error: r.error ?? '写配置失败' })
          return
        }
        void audit('settings.save', { ids: Object.keys(v.clean).join(',').slice(0, 300), eventClass: 'state-change' })
        // 回一次最新的值，界面上改完能立刻看到（也顺便确认真的存进去了）
        const cfg = await getSettings()
        sendJson(res, 200, {
          ok: true,
          data: { changed: v.clean, groups: grouped(cfg) },
        })
      } catch (err) {
        sendJson(res, 200, { ok: false, code: 'error', error: `保存失败：${err?.message ?? err}` })
      }
    })
  } catch (err) {
    logger.error?.('[identity] 路由挂载失败', err)
    return { ok: false, code: 'error', error: `路由挂载失败：${err?.message ?? err}` }
  }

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

  return { ok: true, dispose }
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
      started.push('routes')
      // 卸载：宿主回收插件时要真的摘掉，不然路由还挂着但模块已经乱套。
      // 注意 effect() 只收一个回调 —— 多传第二个参数宿主直接抛
      // 「TypeError: Invalid effect」，而且是在启用那一刻抛，
      // 表现是插件列表里写着启用成功、面板却什么都没有。踩过。
      ctx?.effect?.(() => () => m.dispose?.())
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
    const b = await bootstrap({ logger })
    if (b.started?.length) started.push(...b.started)
    if (b.problems?.length) problems.push(...b.problems)
    // 同上：effect 只收一个回调
    ctx?.effect?.(() => () => b.stop?.())
  } catch (err) {
    problems.push(`boot 失败：${err?.message ?? err}`)
  }

  // ---- 3 模型通道 ----
  // 拿不到就明说，不假装能聊。mind 那边会返回「还没接模型」。
  try {
    let llmSvc = null
    ctx.inject?.(['llm'], (sub) => {
      try {
        llmSvc = sub?.llm ?? (typeof sub?.get === 'function' ? sub.get('llm') : undefined)
      } catch {
        llmSvc = undefined
      }
    })
    if (llmSvc) {
      const { setHostLlm } = await import('./llm/index.js')
      const t = setHostLlm(llmSvc)
      if (t.ok) started.push('llm')
      else problems.push(`模型通道不可用：${t.error}`)
    } else {
      problems.push('宿主没有 llm 服务（模型通道没接上）')
    }
  } catch (err) {
    problems.push(`模型通道接入失败：${err?.message ?? err}`)
  }

  void audit('plugin.boot', {
    ok: problems.length === 0,
    started,
    problems,
    eventClass: 'decision',
  })
  for (const p of problems) logger.error?.('[identity]', p)

  // 注意：**不在 apply 里抛**。抛了就是整个插件加载失败，
  // 主人会连侧栏图标都看不到，而且不知道为什么。
  return { ok: problems.length === 0, started, problems }
}

export default apply
