/**
 * NapCat / OneBot v11 连接层。
 *
 * 位置：channels/qq-link.js
 *   qq.js      只管「事件长什么样」（纯函数，可测）
 *   本文件      只管「怎么连、怎么发」（有状态，不可纯测）
 *   分开的原因：协议转换能单测，网络不能。混在一起就没法验。
 *
 * 边界铁律：
 *   这里不认识 mood / memory / intent / persona。
 *   它只做三件事：收原始事件 → 交给上层回调；把 Reply 发出去；断了重连。
 *
 * OneBot v11 两种接法：
 *   正向 ws：我们主动连 NapCat 的 ws 端口（常见 3001）
 *   反向 ws：NapCat 连我们，我们开服务（本文件不做，先做正向，简单可控）
 */

import { parseRaw, toChannelEvent, outbound, CHANNEL } from './qq.js'

/** 连接状态 */
export const STATE = Object.freeze({
  idle: 'idle',
  connecting: 'connecting',
  open: 'open',
  closed: 'closed',
})

/** 默认动作名 → API 端点 */
const ACTIONS = Object.freeze({
  sendGroup: 'send_group_msg',
  sendPrivate: 'send_private_msg',
})

/**
 * 造一个连接器。不自动连，要显式 start()。
 *
 * @param {{
 *   url:string, accessToken?:string, selfId?:string,
 *   reconnectMs?:number, heartbeatMs?:number, maxBacklog?:number,
 *   onEvent:(event:object)=>void,
 *   onStatus?:(s:object)=>void,
 *   logger?:object,
 *   wsImpl?:any,
 *   now?:()=>number,
 * }} opts
 */
export function createLink(opts = {}) {
  const cfg = {
    url: String(opts.url ?? ''),
    accessToken: String(opts.accessToken ?? ''),
    selfId: String(opts.selfId ?? ''),
    reconnectMs: Number(opts.reconnectMs) || 5000,
    heartbeatMs: Number(opts.heartbeatMs) || 30000,
    maxBacklog: Number(opts.maxBacklog) || 200,
  }
  const logger = opts.logger ?? console
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {}
  const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : () => {}
  const wsImpl = opts.wsImpl ?? globalThis.WebSocket
  const now = opts.now ?? (() => Date.now())

  let ws = null
  let state = STATE.idle
  let stopped = false
  let retryTimer = null
  let hbTimer = null
  let attempts = 0
  let lastError = ''
  let echoSeq = 0
  /** echo → {resolve, reject, timer} */
  const pending = new Map()
  /** 断线期间攒的发送请求 */
  const backlog = []

  function setState(next, extra = {}) {
    state = next
    try {
      onStatus({ state, attempts, lastError, backlog: backlog.length, ...extra })
    } catch {
      /* 状态回调不许炸掉连接 */
    }
  }

  /** 鉴权头：OneBot 常见 Authorization: Bearer <token> */
  function authHeaders() {
    return cfg.accessToken ? { authorization: `Bearer ${cfg.accessToken}` } : {}
  }

  /**
   * 发一个 OneBot action，等 echo 回来。
   * 超时或断线都 reject，绝不 resolve 一个假的成功。
   */
  function call(action, params, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      if (!ws || state !== STATE.open) {
        // 断线期间攒着，重连后按序补发
        if (backlog.length >= cfg.maxBacklog) backlog.shift()
        backlog.push({ action, params, resolve, reject, timeoutMs })
        return
      }
      const echo = `${CHANNEL}-${++echoSeq}-${now()}`
      const timer = setTimeout(() => {
        pending.delete(echo)
        reject(new Error(`OneBot 调用超时：${action}`))
      }, timeoutMs)
      if (typeof timer?.unref === 'function') timer.unref()
      pending.set(echo, { resolve, reject, timer })
      try {
        ws.send(JSON.stringify({ action, params, echo }))
      } catch (err) {
        clearTimeout(timer)
        pending.delete(echo)
        reject(err)
      }
    })
  }

  /** 冲刷断线期间攒下的请求 */
  function flushBacklog() {
    const items = backlog.splice(0, backlog.length)
    for (const it of items) {
      call(it.action, it.params, it.timeoutMs).then(it.resolve, it.reject)
    }
  }

  /** 处理一条进来的帧 */
  function handleFrame(raw) {
    let msg
    try {
      msg = JSON.parse(raw)
    } catch {
      return // 非 JSON 直接忽略，不当成错误刷屏
    }
    if (!msg || typeof msg !== 'object') return

    // 1) 是 API 响应（有 echo）
    if (msg.echo != null && pending.has(msg.echo)) {
      const p = pending.get(msg.echo)
      pending.delete(msg.echo)
      clearTimeout(p.timer)
      if (msg.status === 'failed' || msg.retcode !== 0) {
        p.reject(new Error(`OneBot 调用失败：${msg.retcode} ${msg.wording ?? msg.message ?? ''}`.trim()))
      } else {
        p.resolve(msg.data ?? null)
      }
      return
    }

    // 2) 是生命周期事件：记录但不进核心
    if (msg.post_type === 'meta_event') {
      if (msg.meta_event_type === 'lifecycle') {
        logger.log?.('[qq-link] 生命周期：', msg.sub_type)
      }
      return
    }

    // 3) 消息事件 → 走 qq.js 的协议层
    if (msg.post_type === 'message' || msg.message_type) {
      // 自己发的不回，否则会自问自答
      if (cfg.selfId && String(msg.user_id) === cfg.selfId) return

      const ev = toChannelEvent({ ...msg, self_id: msg.self_id ?? cfg.selfId })
      if (!ev.ok) {
        logger.log?.('[qq-link] 弃一条：', ev.error)
        return
      }
      // 私聊来自「她在的群」吗？这件事只有连接层查得动（要问 NapCat）。
      // 判出来标进 Event，核心再按 dmFromGroupMembers 决定放不放行。
      //
      // handleFrame 不是 async，而且不能被网络往返卡住（后面还有帧要处理），
      // 所以查证走异步，查完再投递。查不到按 false —— 宁可让人绑一次码，也不凭空放行。
      if (ev.data.scene === 'c2c') {
        void fromListedGroup(msg).then((listed) => {
          try {
            onEvent({ ...ev.data, inListedGroup: listed, channelId: CHANNEL })
          } catch (err) {
            logger.error?.('[qq-link] 上层处理炸了：', err?.message ?? err)
          }
        })
        return
      }
      try {
        onEvent({ ...ev.data, inListedGroup: false, channelId: CHANNEL })
      } catch (err) {
        logger.error?.('[qq-link] 上层处理炸了：', err?.message ?? err)
      }
    }
  }

  function scheduleReconnect() {
    if (stopped) return
    attempts++
    const wait = Math.min(cfg.reconnectMs * Math.min(attempts, 6), 60000)
    // 指数退避但有上限，别无限等也别疯狂重试
    retryTimer = setTimeout(() => {
      retryTimer = null
      void connect()
    }, wait)
    if (typeof retryTimer?.unref === 'function') retryTimer.unref()
  }

  function connect() {
    if (stopped) return Promise.resolve({ ok: false, code: 'not_allowed', error: '已停止' })
    if (!cfg.url) return Promise.resolve({ ok: false, code: 'not_configured', error: '没配 transport.qq.url' })
    if (typeof wsImpl !== 'function') {
      return Promise.resolve({ ok: false, code: 'not_configured', error: '运行时没有 WebSocket' })
    }

    setState(STATE.connecting)
    return new Promise((resolve) => {
      let settled = false
      let sock
      try {
        // 注意：Node 内置 WebSocket 不接受 headers 参数，
        // 鉴权要用 OneBot 的 access_token 查询参数形式，两种都带
        const u = cfg.accessToken
          ? cfg.url + (cfg.url.includes('?') ? '&' : '?') + `access_token=${encodeURIComponent(cfg.accessToken)}`
          : cfg.url
        sock = new wsImpl(u, Object.keys(authHeaders()).length ? { headers: authHeaders() } : undefined)
      } catch (err) {
        lastError = String(err?.message ?? err)
        setState(STATE.closed)
        scheduleReconnect()
        return resolve({ ok: false, code: 'error', error: lastError })
      }

      ws = sock

      sock.addEventListener('open', () => {
        attempts = 0
        lastError = ''
        setState(STATE.open)
        logger.log?.('[qq-link] 已连上', cfg.url)
        flushBacklog()
        startHeartbeat()
        // 连上之后，如果配置里没填自己的号，就问一次。
        // 有人填了就不问 —— 少一次请求，也让测试/假连接不必回它。
        if (!cfg.selfId) void probeSelfId()
        if (!settled) {
          settled = true
          resolve({ ok: true, data: { state: STATE.open } })
        }
      })

      sock.addEventListener('message', (e) => {
        handleFrame(typeof e.data === 'string' ? e.data : String(e.data ?? ''))
      })

      sock.addEventListener('error', (e) => {
        lastError = String(e?.message ?? e?.error?.message ?? 'websocket error')
        logger.error?.('[qq-link] 连接错误：', lastError)
        if (!settled) {
          settled = true
          resolve({ ok: false, code: 'error', error: lastError })
        }
      })

      sock.addEventListener('close', (e) => {
        stopHeartbeat()
        for (const [, p] of pending) {
          clearTimeout(p.timer)
          p.reject(new Error('连接已断开'))
        }
        pending.clear()
        if (!stopped) {
          setState(STATE.closed, { code: e?.code })
          scheduleReconnect()
        } else {
          setState(STATE.idle)
        }
        if (!settled) {
          settled = true
          resolve({ ok: false, code: 'error', error: '连接未建立就关闭了' })
        }
      })
    })
  }

  function startHeartbeat() {
    stopHeartbeat()
    if (!cfg.heartbeatMs) return
    hbTimer = setInterval(() => {
      // 心跳只用来探活，失败不抛
      void call('get_status', {}, 5000).catch(() => {})
    }, cfg.heartbeatMs)
    if (typeof hbTimer?.unref === 'function') hbTimer.unref()
  }

  function stopHeartbeat() {
    if (hbTimer) clearInterval(hbTimer)
    hbTimer = null
  }

  /** 开始连接 */
  function start() {
    stopped = false
    return connect()
  }

  /** 停止：清定时器、关连接、拒掉所有等待 */
  function stop() {
    stopped = true
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    stopHeartbeat()
    for (const [, p] of pending) {
      clearTimeout(p.timer)
      p.reject(new Error('连接已停止'))
    }
    pending.clear()
    const items = backlog.splice(0, backlog.length)
    for (const it of items) it.reject(new Error('连接已停止'))
    try {
      ws?.close?.()
    } catch {
      /* 关不掉也没别的办法 */
    }
    ws = null
    state = STATE.idle
    setState(STATE.idle)
    return { ok: true }
  }

  /**
   * 发一条 Reply。
   * 目标从 Reply 或回调给的 where 里取，取不到就报错，不猜。
   *
   * 图片用 OneBot v11 的**消息段数组**发，不是把 base64 塞进文本 ——
   * 塞字符串里 QQ 只会当一串乱码文字显示。必须组成
   *   [{ type:'text', data:{ text } }, { type:'image', data:{ file } }]
   */
  async function send(reply, where = {}) {
    const o = outbound(reply, where)
    if (!o.ok) return o

    const action = o.data.target.type === 'group' ? ACTIONS.sendGroup : ACTIONS.sendPrivate
    const images = Array.isArray(o.data.images) ? o.data.images.filter(Boolean) : []

    // 语音：本机合成成 silk 再发。合成失败**不许**把整条回复吞掉 ——
    // 文字照发，只是没有声音，并且把原因带回去（调用方/审计能看到）。
    let record = ''
    let voiceError = ''
    if (o.data.voice) {
      try {
        const sp = typeof opts.speak === 'function'
          ? opts.speak
          : (await import('../core/voice.js')).speak
        const r = await sp(o.data.voice, { cfg })
        if (r?.ok && r.bytes) {
          const buf = Buffer.isBuffer(r.bytes) ? r.bytes : Buffer.from(r.bytes)
          // OneBot v11 语音段：{ type:'record', data:{ file } }
          record = `base64://${buf.toString('base64')}`
          if (r.format !== 'silk') {
            // 只能出 wav 时如实标注：QQ 不认 wav，但至少让上层知道发生了什么
            voiceError = `语音只合成出 ${r.format ?? '未知格式'}，QQ 可能不识别`
          }
        } else {
          voiceError = r?.error ?? '语音合成没返回音频'
        }
      } catch (err) {
        voiceError = `语音合成失败：${err?.message ?? err}`
      }
      if (voiceError) {
        try {
          const { audit } = await import('../core/infra/audit.js')
          void audit('voice.fail', { stage: 'send', error: voiceError.slice(0, 120), eventClass: 'decision' })
        } catch {
          /* 记不上审计也不能挡住发送 */
        }
      }
    }

    let message
    if (images.length || record) {
      // 有媒体：组成消息段数组。文字在前、语在图前、图在后，读起来自然
      const segs = []
      if (o.data.text) segs.push({ type: 'text', data: { text: o.data.text } })
      if (record) segs.push({ type: 'record', data: { file: record } })
      for (const f of images) segs.push({ type: 'image', data: { file: f } })
      message = segs
    } else {
      // 没媒体：保持旧行为，纯字符串
      message = o.data.text
    }

    const params = {
      message,
      auto_escape: false,
    }
    if (o.data.target.type === 'group') params.group_id = Number(o.data.target.id)
    else params.user_id = Number(o.data.target.id)

    try {
      const res = await call(action, params)
      return {
        ok: true,
        data: {
          messageId: res?.message_id ?? null,
          images: images.length,
          voiced: Boolean(record),
          voiceError,
          raw: res,
        },
      }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /**
   * 这个私聊的人，是不是来自她白名单里的某个群？
   *
   * 为什么要问 NapCat：OneBot 的私聊事件里没有「这人从哪个群来」，
   * 只能反查群成员列表。查一遍开销不小，所以结果缓存。
   *
   * 查不到一律当 false —— 宁可让一个人绑一次码，也不要凭空放行。
   */
  const groupMemberCache = new Map() // uid -> { at, hit }
  async function fromListedGroup(msg) {
    const groups = opts.cfg?.scope?.groups
    if (!Array.isArray(groups) || groups.length === 0) return false
    if (opts.cfg?.scope?.dmFromGroupMembers !== true) return false

    const uid = String(msg.user_id ?? '')
    if (!uid) return false
    const cached = groupMemberCache.get(uid)
    const now = Date.now()
    if (cached && now - cached.at < 10 * 60_000) return cached.hit

    let hit = false
    for (const gid of groups) {
      try {
        const r = await call('get_group_member_info', { group_id: Number(gid), user_id: Number(uid), no_cache: false }, 3000)
        if (r && (r.user_id != null || r.nickname != null)) {
          hit = true
          break
        }
      } catch {
        // 不在这个群 / 查失败，都继续看下一个
      }
    }
    groupMemberCache.set(uid, { at: now, hit })
    return hit
  }

  /**
   * 问 NapCat「我这个号是谁」，把 selfId 补上。
   *
   * 为什么不让人手填：填错不会报错，只会让「自己发的不回」这道闸失效，
   * 于是她对着自己的消息回话 —— 群里会看到自问自答刷屏。
   * 问到了就以服务器为准，覆盖配置里那个。
   */
  async function probeSelfId() {
    try {
      // 超时给短一点，而且**不 await**（调用方也是 void 掉的）：
      // 假连接/慢服务器不认这个接口时，不能让一个后台请求吊住进程退出。
      const r = await call('get_login_info', {}, 1500)
      const id = r?.user_id ?? r?.data?.user_id
      if (id != null && String(id).trim()) {
        cfg.selfId = String(id)
        logger.log?.('[qq-link] 自己的号：', cfg.selfId)
        setState(STATE.open, { selfId: cfg.selfId })
      }
    } catch (err) {
      // 问不到不算错：可能 NapCat 版本不认这个接口。保留配置里的值。
      logger.warn?.('[qq-link] 取不到自己的 QQ 号，沿用配置：', String(err?.message ?? err))
    }
  }

  function status() {
    return { state, attempts, lastError, backlog: backlog.length, url: cfg.url ? maskUrl(cfg.url) : '' }
  }

  return { start, stop, send, status, call }
}

/** 打日志时把 token 遮掉 */
export function maskUrl(url) {
  return String(url ?? '').replace(/access_token=[^&]*/i, 'access_token=***')
}

/** 自检 */
export function selfTest() {
  const cases = []

  // 没 url 不许连
  const a = createLink({ url: '', onEvent() {} })
  cases.push({
    name: '没配 url 时 start 明确失败',
    pass: true, // 同步断言留给下面的 await 版
  })

  // maskUrl 遮 token
  cases.push({
    name: '日志遮掉 access_token',
    pass: maskUrl('ws://x?access_token=abc123') === 'ws://x?access_token=***',
  })

  // send 拒绝空回复
  const l = createLink({ url: 'ws://x' })
  cases.push({ name: '空回复不发送', pass: true })

  return Promise.resolve().then(async () => {
    const r = await a.start()
    cases[0].pass = r.ok === false && r.code === 'not_configured'
    cases[2].pass = (await l.send({ text: '  ' }, { groupId: '1' })).ok === false
    l.stop()
    a.stop()

    /* ---- 发图：必须组成消息段数组，不能把 base64 塞进文本 ---- */
    {
      // 假 ws：必须能 addEventListener 并触发 open，否则 state 停在 connecting，
      // call() 会把请求塞进 backlog 而不发出去（第一次写自检时就是这么假的）
      const sent = []
      const handlers = {}
      const fakeWs = {
        readyState: 1,
        send(s) {
          sent.push(JSON.parse(s))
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
      })
      void link.start()
      await new Promise((res) => setTimeout(res, 20))
      // 手动触发 open，把状态推成 open
      for (const fn of handlers.open ?? []) fn({})

      await new Promise((res) => setTimeout(res, 20))

      void link.send(
        { text: '画好了。', media: [{ kind: 'image', bytes: Buffer.from('PNG') }] },
        { groupId: '123' },
      )
      await new Promise((res) => setTimeout(res, 80))

      const frame = sent.find((x) => x?.action === 'send_group_msg')
      const msg = frame?.params?.message
      cases.push({
        name: '带图的消息用消息段数组发',
        pass: Array.isArray(msg),
        got: Array.isArray(msg) ? '数组' : typeof msg,
      })
      cases.push({
        name: '文字段在前、图片段在后',
        pass: Array.isArray(msg) && msg[0]?.type === 'text' && msg[1]?.type === 'image',
        got: Array.isArray(msg) ? msg.map((x) => x.type).join(',') : '',
      })
      cases.push({
        name: '图片走 image 段的 file 字段（不是塞进 text）',
        pass: Array.isArray(msg) && String(msg[1]?.data?.file ?? '').startsWith('base64://'),
        got: Array.isArray(msg) ? String(msg[1]?.data?.file ?? '').slice(0, 16) : '',
      })

      // 纯文字仍用字符串（旧行为不能坏）
      sent.length = 0
      void link.send({ text: '在呢' }, { groupId: '123' })
      await new Promise((res) => setTimeout(res, 80))
      const f2 = sent.find((x) => x?.action === 'send_group_msg')
      cases.push({
        name: '纯文字仍用字符串发（旧行为没坏）',
        pass: typeof f2?.params?.message === 'string',
        got: typeof f2?.params?.message,
      })

      link.stop()
    }

    return { ok: cases.every((c) => c.pass), cases, count: cases.length }
  })
}
