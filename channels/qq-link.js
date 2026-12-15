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

import { parseRaw, parseMessage, toChannelEvent, outbound, CHANNEL } from './qq.js'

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
  sendGroupForward: 'send_group_forward_msg',
  sendPrivateForward: 'send_private_forward_msg',
  sendLike: 'send_like',
  setEmojiLike: 'set_msg_emoji_like',
  deleteMsg: 'delete_msg',
  getMsg: 'get_msg',
  getForwardMsg: 'get_forward_msg',
  getGroupMemberInfo: 'get_group_member_info',
  getGroupMemberList: 'get_group_member_list',
  getGroupList: 'get_group_list',
  getFriendList: 'get_friend_list',
  getGroupInfo: 'get_group_info',
  getStrangerInfo: 'get_stranger_info',
  setGroupBan: 'set_group_ban',
  setGroupKick: 'set_group_kick',
  setGroupWholeBan: 'set_group_whole_ban',
  setGroupCard: 'set_group_card',
  setGroupName: 'set_group_name',
  uploadGroupFile: 'upload_group_file',
  uploadPrivateFile: 'upload_private_file',
  setRestart: 'set_restart',
  getImage: 'get_image',
  getRecord: 'get_record',
  getCookies: 'get_cookies',
  canSendImage: 'can_send_image',
  canSendRecord: 'can_send_record',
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
  /** 撤回 / 戳一戳 / 表情回应这类 notice：不是"消息"，走单独回调 */
  const onNotice = typeof opts.onNotice === 'function' ? opts.onNotice : () => {}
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
        const maxBacklog = Math.max(1, Number(cfg.maxBacklog) || 200)
        if (backlog.length >= maxBacklog) {
          const dropped = backlog.shift()
          clearTimeout(dropped?.timer)
          // 以前直接 shift 只丢对象不 reject：调用方的 Promise 永久挂起，
          // index.js 的 scope 锁随后永远不释放（审查实测）。
          try { dropped?.reject?.(new Error(`断线积压已满，丢弃：${dropped.action}`)) } catch { /* ignore */ }
        }
        const item = { action, params, resolve, reject, timeoutMs }
        const timer = setTimeout(() => {
          const i = backlog.indexOf(item)
          if (i >= 0) backlog.splice(i, 1)
          reject(new Error(`OneBot 调用超时：${action}`))
        }, timeoutMs)
        if (typeof timer?.unref === 'function') timer.unref()
        item.timer = timer
        backlog.push(item)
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
      clearTimeout(it.timer)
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

    // 2.5) notice 事件：撤回 / 戳一戳 / 表情回应 / 群成员变动
    //
    // v2 以前完全不管这些，于是：
    //   别人撤回了一条她说过的消息 → 她还当那条在
    //   有人戳她 → 她一点反应都没有
    //   有人给她贴表情 → 不知道
    // 这些不进核心的 Event 管道（它们不是"消息"），而是走单独的回调，
    // 由上层决定要不要理 —— 保持 core 不认识 QQ 事件类型这条铁律。
    if (msg.post_type === 'notice') {
      const kind = String(msg.notice_type ?? msg.sub_type ?? '')
      const n = {
        kind,
        subType: String(msg.sub_type ?? ''),
        groupId: msg.group_id != null ? String(msg.group_id) : null,
        userId: msg.user_id != null ? String(msg.user_id) : null,
        operatorId: msg.operator_id != null ? String(msg.operator_id) : null,
        targetId: msg.target_id != null ? String(msg.target_id) : null,
        messageId: msg.message_id != null ? String(msg.message_id) : null,
        at: Number(msg.time) ? Number(msg.time) * 1000 : Date.now(),
        raw: msg,
      }
      try {
        onNotice(n)
      } catch (err) {
        logger.error?.('[qq-link] onNotice 炸了：', err?.message ?? err)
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

      const deliver = (extra = {}) => {
        try {
          onEvent({ ...ev.data, ...extra, channelId: CHANNEL })
        } catch (err) {
          logger.error?.('[qq-link] 上层处理炸了：', err?.message ?? err)
        }
      }

      // 引用消息：对方常常「引用一张图 + 就写几个字」。
      // 图不在当前 message 段里，必须回头问 NapCat 要原消息（get_msg），否则
      // 她只能看到「看看这个」四个字，图永远丢（用户实测投诉点）。
      const quoteId = ev.data.quote?.id
      if (quoteId && !(Array.isArray(ev.data.media) && ev.data.media.length)) {
        void (async () => {
          let extra = {}
          try {
            const data = await call(ACTIONS.getMsg, { message_id: Number(quoteId) }, 8000)
            const segments = Array.isArray(data?.message) ? data.message : []
            if (segments.length) {
              const parsedQuote = parseMessage(segments, cfg.selfId)
              const images = Array.isArray(parsedQuote.images) ? parsedQuote.images : []
              const media = images
                .map((im) => ({ type: 'image', ref: im.url || im.file, remote: true }))
                .filter((m) => m.ref)
              if (media.length) extra = { media, quote: { ...ev.data.quote, text: parsedQuote.text ?? '' } }
              else if (parsedQuote.text) extra = { quote: { ...ev.data.quote, text: parsedQuote.text } }
            }
          } catch (err) {
            logger.log?.('[qq-link] 取引用消息失败：', err?.message ?? err)
          }
          deliver(extra)
        })()
        return
      }

      // 合并转发：message 段里只有一个 {type:'forward', data:{id}} 的壳，
      // 内容在另一处。以前只把壳标出来，她看到的是「合并转发（空的）」——
      // 对方转发的聊天记录、图片全看不见（用户实测投诉点）。
      //
      // 注意：不能从 ev.data.forward 读 id —— Event 的字段是有白名单的，
      // forward 根本不在里面（core/event.js 的 makeEvent 只带认识的字段），
      // 所以这里直接看原始 message 段。
      const fwdData = (Array.isArray(msg.message) ? msg.message : [])
        .find((s) => s?.type === 'forward')?.data
      if (fwdData?.id) {
        void (async () => {
          let extra = {}
          try {
            const r = await forwardContent(String(fwdData.id))
            const nodes = r.ok && Array.isArray(r.data) ? r.data : []
            if (nodes.length) {
              const text = formatForwardNodes(nodes)
              const media = []
              for (const n of nodes) {
                for (const im of Array.isArray(n.images) ? n.images : []) {
                  media.push({ type: 'image', ref: im.url || im.file, remote: true })
                }
              }
              extra = {
                media: [...(ev.data.media ?? []), ...media],
                // 正文里也要带上内容：核心只认 Event.text，光给 forward 字段她仍然只看到「[合并转发]」。
                // 先去掉 parse 阶段留下的空壳占位，避免「[合并转发] [合并转发] ...」。
                text: [String(ev.data.text ?? '').replace(/\[合并转发\]/g, '').trim(), `[合并转发]\n${text}`]
                  .filter((s) => String(s ?? '').trim())
                  .join('\n'),
              }
            }
          } catch (err) {
            logger.log?.('[qq-link] 展开合并转发失败：', err?.message ?? err)
          }
          deliver(extra)
        })()
        return
      }

      // 私聊来自「她在的群」吗？这件事只有连接层查得动（要问 NapCat）。
      // 判出来标进 Event，核心再按 dmFromGroupMembers 决定放不放行。
      //
      // handleFrame 不是 async，而且不能被网络往返卡住（后面还有帧要处理），
      // 所以查证走异步，查完再投递。查不到按 false —— 宁可让人绑一次码，也不凭空放行。
      if (ev.data.scene === 'c2c') {
        // 查证失败也**必须投递**：两条查证里任何一条抛错，Promise.all 就整体 reject，
        // 这条私聊会被彻底吞掉 —— 对方看到的是「她完全不回」，比放错人更难查。
        // 所以各自兜底，查不到按 false（宁可让人绑一次码，也不凭空放行）。
        //
        // 另外两条只按配置需要才查：都不需要时立刻投递，
        // 否则每条私聊都要先等好友列表/群成员网络往返（最长 8 秒）才进核心。
        const needGroup = opts.cfg?.scope?.dmFromGroupMembers === true
        const needFriend = opts.cfg?.scope?.dmFromFriends !== false
        if (!needGroup && !needFriend) {
          deliver({ inListedGroup: false, isFriend: false })
          return
        }
        void Promise.all([
          needGroup ? fromListedGroup(msg).catch(() => false) : Promise.resolve(false),
          needFriend ? fromFriendList(msg).catch(() => false) : Promise.resolve(false),
        ]).then(([listed, friend]) => deliver({ inListedGroup: listed, isFriend: friend }))
        return
      }
      deliver()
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
        logger.log?.('[qq-link] 已连上', maskUrl(cfg.url))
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
      void call('get_status', {}, 5000).catch((err) => {
        if (stopped) return
        lastError = `心跳失败：${String(err?.message ?? err)}`
        // 半开连接不会自己发 close 事件；主动 close 触发已有重连逻辑。
        try { ws?.close?.() } catch { /* ignore */ }
      })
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
    for (const it of items) {
      clearTimeout(it.timer)
      it.reject(new Error('连接已停止'))
    }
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
    const videos = Array.isArray(o.data.videos) ? o.data.videos.filter(Boolean) : []
    const files = Array.isArray(o.data.files) ? o.data.files.filter(Boolean) : []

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

    // 组装消息段。顺序：引用 → 文字 → 语音 → 图 → 视频
    // 引用必须排第一，OneBot 规定 reply 段要在最前面。
    const segs = []
    if (o.data.replyTo) segs.push({ type: 'reply', data: { id: String(o.data.replyTo) } })
    if (o.data.text) segs.push({ type: 'text', data: { text: o.data.text } })
    if (record) segs.push({ type: 'record', data: { file: record } })
    for (const f of images) segs.push({ type: 'image', data: { file: f } })
    for (const v of videos) segs.push({ type: 'video', data: { file: v } })
    for (const f of files) segs.push({ type: 'file', data: { file: f.file, name: f.name || undefined } })

    // 只有纯文字且没有任何附加段时，保持字符串形式（老行为，最省事也最兼容）
    const message = segs.length === 1 && segs[0].type === 'text' ? o.data.text : segs

    const params = {
      message,
      auto_escape: false,
    }
    if (o.data.target.type === 'group') params.group_id = Number(o.data.target.id)
    else params.user_id = Number(o.data.target.id)

    try {
      const res = await call(action, params)
      // P0-4：记下发出去的 id，别人引用它时才知道「在回她」
      try {
        const { rememberSelfMessage } = await import('./qq.js')
        rememberSelfMessage(res?.message_id)
      } catch {
        /* 记不上不影响发送 */
      }
      return {
        ok: true,
        data: {
          messageId: res?.message_id ?? res?.message_id === 0 ? res?.message_id : null,
          images: images.length,
          videos: videos.length,
          files: files.length,
          quoted: Boolean(o.data.replyTo),
          voiced: Boolean(record),
          voiceError,
          raw: res,
        },
      }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /* ---------------- 其余能力（对齐旧版 15 项）---------------- */

  /** 撤回。只能撤自己发的，或管理员撤别人的。 */
  async function recall(messageId) {
    try {
      await call(ACTIONS.deleteMsg, { message_id: Number(messageId) })
      return { ok: true }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /** 给一条消息贴表情（默认 76 = 点赞）。 */
  async function react(messageId, code = 76) {
    try {
      await call(ACTIONS.setEmojiLike, { message_id: Number(messageId), emoji_id: String(code), set: true })
      return { ok: true }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /** 点头像赞（一天有次数限制，NapCat 会拒）。 */
  async function like(userId, times = 1) {
    try {
      await call(ACTIONS.sendLike, { user_id: Number(userId), times: Number(times) || 1 })
      return { ok: true }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /** 戳一戳。需要 OneBot 实现支持 send_poke 或 group_poke。 */
  async function poke(userId, groupId) {
    const act = groupId ? 'group_poke' : 'friend_poke'
    const params = groupId
      ? { group_id: Number(groupId), user_id: Number(userId) }
      : { user_id: Number(userId) }
    try {
      await call(act, params)
      return { ok: true }
    } catch (err) {
      // 有些实现只认 send_poke（带 message_type），再试一次
      try {
        await call('send_poke', { ...params, ...(groupId ? { group_id: Number(groupId) } : {}) })
        return { ok: true }
      } catch {
        return { ok: false, code: 'error', error: String(err?.message ?? err) }
      }
    }
  }

  /** 展开一条合并转发，拿到里面每个节点的内容。 */
  async function forwardContent(id) {
    try {
      const res = await call(ACTIONS.getForwardMsg, { id: String(id) })
      const nodes = Array.isArray(res?.messages) ? res.messages : (Array.isArray(res) ? res : [])
      return {
        ok: true,
        data: nodes.map((n) => {
          const p = n?.sender ?? {}
          const segs = Array.isArray(n?.message) ? n.message : []
          const images = segs
            .filter((s) => s?.type === 'image')
            .map((s) => ({ url: s?.data?.url ? String(s.data.url) : null, file: s?.data?.file ? String(s.data.file) : null }))
            .filter((im) => im.url || im.file)
          return {
            name: String(p.card || p.nickname || ''),
            userId: p.user_id != null ? String(p.user_id) : null,
            time: Number(n?.time) || null,
            text: typeof n?.message === 'string'
              ? n.message
              : segs.map((s) => (s?.type === 'text' ? String(s.data?.text ?? '') : (s?.type === 'image' ? '[图片]' : `[${s?.type}]`))).join(''),
            images,
          }
        }),
      }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /** 取一条消息的原始内容（撤回事件里常要用它找回原文）。 */
  async function messageContent(messageId) {
    try {
      const res = await call(ACTIONS.getMsg, { message_id: Number(messageId) })
      return { ok: true, data: res ?? null }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /** 群成员列表 / 群列表 / 好友列表（名册能力）。 */
  async function roster(kind = 'group', id) {
    try {
      if (kind === 'members') {
        const res = await call(ACTIONS.getGroupMemberList, { group_id: Number(id) })
        return { ok: true, data: Array.isArray(res) ? res : [] }
      }
      if (kind === 'friends') {
        const res = await call(ACTIONS.getFriendList, {})
        return { ok: true, data: Array.isArray(res) ? res : [] }
      }
      if (kind === 'groups') {
        const res = await call(ACTIONS.getGroupList, {})
        return { ok: true, data: Array.isArray(res) ? res : [] }
      }
      if (kind === 'member') {
        // id 形如 [groupId, userId]
        const [g, u] = Array.isArray(id) ? id : String(id).split(',')
        const res = await call(ACTIONS.getGroupMemberInfo, { group_id: Number(g), user_id: Number(u), no_cache: false })
        return { ok: true, data: res ?? null }
      }
      return { ok: false, code: 'bad_request', error: `未知名册类型：${kind}` }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /** 群管理：禁言 / 踢人 / 全体禁言 / 改名片 / 改群名。 */
  async function admin(op, params = {}) {
    const map = {
      ban: ACTIONS.setGroupBan,
      kick: ACTIONS.setGroupKick,
      wholeBan: ACTIONS.setGroupWholeBan,
      card: ACTIONS.setGroupCard,
      rename: ACTIONS.setGroupName,
    }
    const action = map[op]
    if (!action) return { ok: false, code: 'bad_request', error: `未知管理操作：${op}` }
    try {
      await call(action, params)
      return { ok: true }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /** 发文件（群/私聊）。只接受本机路径或 URL。 */
  async function sendFile(target, file, name) {
    const isGroup = target?.groupId != null
    const action = isGroup ? ACTIONS.uploadGroupFile : ACTIONS.uploadPrivateFile
    const params = isGroup
      ? { group_id: Number(target.groupId), file: String(file), name: String(name || ''), folder: '' }
      : { user_id: Number(target.userId), file: String(file), name: String(name || '') }
    try {
      await call(action, params)
      return { ok: true }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /** 发合并转发。nodes: [{ name, userId, text }] */
  async function sendForward(target, nodes) {
    if (!Array.isArray(nodes) || nodes.length === 0) {
      return { ok: false, code: 'bad_request', error: '没有节点可转发' }
    }
    const messages = nodes.map((n) => ({
      type: 'node',
      data: {
        name: String(n.name ?? '鲸鱼娘'),
        uin: Number(n.userId ?? cfg.selfId ?? 0),
        content: String(n.text ?? ''),
      },
    }))
    const isGroup = target?.groupId != null
    const action = isGroup ? ACTIONS.sendGroupForward : ACTIONS.sendPrivateForward
    const params = isGroup
      ? { group_id: Number(target.groupId), messages }
      : { user_id: Number(target.userId), messages }
    try {
      const res = await call(action, params)
      return { ok: true, data: { messageId: res?.message_id ?? null } }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /**
   * 能力探测：问 NapCat 到底支不支持这几样。
   *
   * 为什么不写死：旧版把能力表按模式硬编码成 15/15 全绿，
   * NapCat 那边关了什么它也不知道，面板看着全可用、实际发不出去。
   * 这里真的去问，拿不到就当 false。
   */
  async function probeCapabilities() {
    const out = {}
    const safe = async (key, fn) => {
      try {
        const r = await fn()
        out[key] = Boolean(r)
      } catch {
        out[key] = false
      }
    }
    await safe('canSendImage', async () => {
      const r = await call(ACTIONS.canSendImage, {}, 3000)
      return r?.yes === true
    })
    await safe('canSendRecord', async () => {
      const r = await call(ACTIONS.canSendRecord, {}, 3000)
      return r?.yes === true
    })
    await safe('groupList', async () => {
      const r = await call(ACTIONS.getGroupList, {}, 5000)
      return Array.isArray(r)
    })
    await safe('friendList', async () => {
      const r = await call(ACTIONS.getFriendList, {}, 5000)
      return Array.isArray(r) || (r && typeof r === 'object')
    })
    return out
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
  /** 好友列表缓存：整份列表查一次就够，一个人一个人问太慢（NapCat 有 10 秒级开销）。 */
  const friendCache = { at: 0, ids: new Set() }
  async function fromFriendList(msg) {
    if (opts.cfg?.scope?.dmFromFriends === false) return false
    const uid = String(msg.user_id ?? '')
    if (!uid) return false
    const now = Date.now()
    if (now - friendCache.at < 10 * 60_000) return friendCache.ids.has(uid)
    let ids = new Set()
    try {
      const r = await call(ACTIONS.getFriendList, {}, 5000)
      const list = Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : []
      ids = new Set(list.map((f) => String(f?.user_id ?? f?.uin ?? '')).filter(Boolean))
    } catch {
      // 查不到当不是好友：宁可让人绑一次码，也不凭空放行
      ids = new Set()
    }
    friendCache.at = now
    friendCache.ids = ids
    return ids.has(uid)
  }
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
    // selfId 必须带上：上层判断「有人戳的是不是我」要用它。
    // 以前这里没给，导致所有戳一戳都被当成"戳别人"，一点反应都没有。
    return {
      state,
      attempts,
      lastError,
      backlog: backlog.length,
      url: cfg.url ? maskUrl(cfg.url) : '',
      selfId: cfg.selfId || null,
    }
  }

  return {
    start,
    stop,
    send,
    status,
    call,
    // ---- 对齐旧版 15 项能力的接口 ----
    recall, // 撤回
    react, // 表情回应
    like, // 名片赞
    poke, // 戳一戳
    forwardContent, // 展开合并转发
    messageContent, // 取消息原文
    roster, // 群/好友/成员名册
    admin, // 群管理：ban / kick / wholeBan / card / rename
    sendFile, // 发文件
    sendForward, // 发合并转发
    probeCapabilities, // 真的去问 NapCat 支持什么
  }
}

/**
 * 合并转发的节点 → 可读正文。
 * 纯函数，独立导出是为了能单测（网络部分测不了）。
 * @param {Array<{name?:string, text?:string}>} nodes
 * @param {number} maxChars 截断上限
 */
export function formatForwardNodes(nodes, maxChars = 2000) {
  const lines = (Array.isArray(nodes) ? nodes : [])
    .filter((n) => String(n?.text ?? '').trim())
    .map((n) => {
      const body = String(n?.text ?? '').trim()
      const name = String(n?.name ?? '').trim()
      return name ? `${name}：${body}` : body
    })
  const text = lines.join('\n')
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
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
