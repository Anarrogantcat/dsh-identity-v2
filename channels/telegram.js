/**
 * Telegram 通道（Bot API 长轮询）。
 *
 * 位置：channels/telegram.js
 *   与 qq.js / qq-link.js 同构：
 *     normalizeUpdate() 只管「更新长什么样」（纯函数，可测）
 *     createLink()      只管「怎么连、怎么发」（有状态）
 *     adapter           注册进 registry，面板读「通道能力」
 *
 * 边界：不认识 mood / memory / intent / persona。
 * 不引第三方依赖：fetch / FormData / Blob 都是 Node 18+ 自带。
 *
 * 取舍（写清理由）：
 *   1. 用长轮询（getUpdates）而不是 Webhook —— 本机没有公网入口，
 *      让主人再开个内网穿透接 webhook 不现实；长轮询零额外基础设施。
 *   2. 入站图片只带 Telegram 的 file_id（remote:true），
 *      要像素时由上层调 getFile 再下载 —— 这里不替上层决定下载不下载。
 */

import { readFileSync } from 'node:fs'
import { toEvent } from './base.js'

export const CHANNEL = 'telegram'

/** 默认 API 根；测试可换成假服务器 */
const API_BASE = 'https://api.telegram.org'

/** bot token 只出现在请求里，不许进日志/审计 */
function maskToken(token) {
  const t = String(token ?? '')
  if (t.length <= 8) return t ? '***' : ''
  return `***${t.slice(-4)}`
}

/**
 * Telegram update → Event。纯函数。
 * 群/频道消息算 group 域；私聊算 dm 域（scope 用发送者 id，和 QQ 私聊一致）。
 */
export function normalizeUpdate(update = {}) {
  if (!update || typeof update !== 'object') {
    return { ok: false, code: 'not_allowed', error: 'update 不是对象' }
  }
  const m = update.message ?? update.edited_message ?? update.channel_post ?? update.edited_channel_post ?? null
  if (!m || typeof m !== 'object') {
    return { ok: false, code: 'not_allowed', error: '不是消息更新' }
  }
  const chat = m.chat ?? {}
  const from = m.from ?? {}
  const chatType = String(chat.type ?? 'private')
  const isGroup = chatType === 'group' || chatType === 'supergroup'
  // 私聊/群都可能没有 text（纯图/语音），caption 兜底；都没有就空串
  const text = String(m.text ?? m.caption ?? '')
  const media = []
  if (Array.isArray(m.photo) && m.photo.length) {
    const p = m.photo[m.photo.length - 1] ?? {}
    media.push({
      type: 'image',
      ref: String(p.file_id ?? ''),
      remote: true,
      width: Number(p.width) || null,
      height: Number(p.height) || null,
      via: 'telegram',
    })
  }
  if (m.voice || m.audio) media.push({ type: 'voice', ref: String((m.voice ?? m.audio).file_id ?? ''), remote: true, via: 'telegram' })
  if (m.video) media.push({ type: 'video', ref: String(m.video.file_id ?? ''), remote: true, via: 'telegram' })
  if (m.document) media.push({ type: 'file', ref: String(m.document.file_id ?? ''), remote: true, via: 'telegram' })

  const id = String(from.id ?? chat.id ?? '')
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || String(from.username ?? '')
  const scope = isGroup ? `group:${chat.id}` : `dm:${id}`
  const msgId = Number(m.message_id) || null
  const ev = toEvent({
    channel: CHANNEL,
    scope,
    scene: isGroup ? 'group' : 'c2c',
    who: id,
    senderName: name,
    text,
    at: (Number(m.date) || 0) * 1000 || undefined,
    media,
    channelCaps: { text: true, images: true, videoOut: true, fileOut: true, voice: false, recall: false, react: false },
  })
  if (!ev.ok) return ev
  // 语音转写这类「平台已经给了答案」的字段原样带上，不在这里猜
  if (msgId) ev.data.msgId = msgId
  if (update.update_id != null) ev.data.updateId = Number(update.update_id)
  return ev
}

/**
 * 造一个 Telegram 连接器。不自动连，要显式 start()。
 *
 * @param {{
 *   token:string, apiBase?:string,
 *   pollTimeoutMs?:number, retryMs?:number,
 *   onEvent:(event:object)=>void, onStatus?:(s:object)=>void,
 *   logger?:object, fetchImpl?:typeof fetch,
 * }} opts
 */
export function createLink(opts = {}) {
  const token = String(opts.token ?? '').trim()
  const base = String(opts.apiBase ?? API_BASE).replace(/\/+$/, '')
  const pollTimeoutMs = Math.max(1, Number(opts.pollTimeoutMs) || 25) * 1000
  const retryMs = Number(opts.retryMs) || 5000
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {}
  const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : () => {}
  const logger = opts.logger ?? console
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch

  let running = false
  let loopPromise = null
  let offset = 0
  let attempts = 0
  let lastError = ''
  let bot = null
  let session = null

  function url(method) {
    return `${base}/bot${token}/${method}`
  }

  function setStatus(extra = {}) {
    try {
      onStatus({
        channel: CHANNEL,
        state: running ? 'open' : 'closed',
        attempts,
        lastError,
        offset,
        bot,
        ...extra,
      })
    } catch {
      /* 状态回调不许炸连接 */
    }
  }

  /** 调一个 Bot API 方法；非 2xx 或 ok:false 都 reject，绝不假成功 */
  async function call(method, payload, { form, signal } = {}) {
    if (!token) throw new Error('缺 bot token')
    const ctl = signal ?? session?.signal
    const init = form
      ? { method: 'POST', body: form, ...(ctl ? { signal: ctl } : {}) }
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload ?? {}), ...(ctl ? { signal: ctl } : {}) }
    const res = await fetchImpl(url(method), init)
    let j = null
    try {
      j = await res.json()
    } catch {
      /* 非 JSON 响应 */
    }
    if (!res.ok || !j?.ok) {
      const why = j?.description || `${method} HTTP ${res.status}`
      throw new Error(String(why).slice(0, 200))
    }
    return j.result
  }

  async function getMe() {
    const r = await call('getMe', {})
    bot = { id: r.id, username: r.username, name: r.first_name }
    return bot
  }

  async function tick() {
    const updates = await call('getUpdates', {
      offset: offset || undefined,
      timeout: Math.floor(pollTimeoutMs / 1000),
      allowed_updates: ['message', 'edited_message', 'channel_post', 'edited_channel_post'],
    })
    // stop() 会 abort 在途 fetch；即使底层 fetch 仍然 resolve，也不许继续投递旧更新。
    if (!running) return
    for (const u of Array.isArray(updates) ? updates : []) {
      const id = Number(u.update_id)
      if (Number.isFinite(id) && id >= offset) offset = id + 1
      const ev = normalizeUpdate(u)
      if (ev.ok) {
        try {
          onEvent(ev.data)
        } catch (err) {
          logger.warn?.('[telegram] 事件处理抛错：', String(err?.message ?? err))
        }
      }
    }
  }

  async function loop() {
    while (running) {
      try {
        await tick()
        attempts = 0
        lastError = ''
        setStatus()
      } catch (err) {
        if (!running) break
        lastError = String(err?.message ?? err)
        attempts += 1
        setStatus()
        if (attempts === 1) logger.warn?.('[telegram] 长轮询失败，会重试：', lastError)
        await new Promise((resolve) => {
          const s = session?.signal
          if (!running || s?.aborted) return resolve()
          const t = setTimeout(done, retryMs)
          t.unref?.()
          function done() {
            s?.removeEventListener('abort', onAbort)
            resolve()
          }
          function onAbort() {
            clearTimeout(t)
            done()
          }
          s?.addEventListener('abort', onAbort, { once: true })
        })
      }
    }
  }

  return {
    get state() {
      return running ? 'open' : 'closed'
    },
    async start() {
      if (!token) return { ok: false, code: 'not_configured', error: '缺 teleprot token' }
      try {
        await getMe()
      } catch (err) {
        lastError = String(err?.message ?? err)
        setStatus()
        return { ok: false, code: 'connect_failed', error: lastError }
      }
      running = true
      session = new AbortController()
      setStatus()
      loopPromise = loop()
      return { ok: true }
    },
    async stop() {
      running = false
      try { session?.abort() } catch { /* ignore */ }
      await loopPromise?.catch(() => {})
      loopPromise = null
      session = null
      setStatus({ state: 'idle' })
    },
    status() {
      return { channel: CHANNEL, state: running ? 'open' : 'closed', attempts, lastError, offset, bot }
    },
    /**
     * 与 qq-link 同形的发送入口：{text, images, videos, files} + {groupId|userId}。
     * where 里的 id 就是 Telegram chat_id（群 id 是负数）。
     */
    async send(reply = {}, where = {}) {
      const chatId = where.groupId != null ? String(where.groupId) : String(where.userId ?? '')
      if (!chatId) throw new Error('没有发送目标')
      const text = String(reply.text ?? '')
      const images = Array.isArray(reply.images) ? reply.images : []
      const videos = Array.isArray(reply.videos) ? reply.videos : []
      const files = Array.isArray(reply.files) ? reply.files : []
      const sent = []

      async function sendFile(field, method, p, name) {
        const form = new FormData()
        form.set('chat_id', chatId)
        if (text) form.set('caption', text.slice(0, 1000))
        form.set(field, new Blob([readFileSync(p)]), name)
        return call(method, null, { form })
      }

      for (const p of images) {
        if (typeof p === 'string' && /^https?:\/\//.test(p)) {
          sent.push(await call('sendPhoto', { chat_id: chatId, photo: p, caption: text || undefined }))
        } else if (typeof p === 'string') {
          sent.push(await sendFile('photo', 'sendPhoto', p, 'image.png'))
        }
      }
      for (const p of videos) {
        if (typeof p === 'string' && /^https?:\/\//.test(p)) {
          sent.push(await call('sendVideo', { chat_id: chatId, video: p, caption: text || undefined }))
        } else if (typeof p === 'string') {
          sent.push(await sendFile('video', 'sendVideo', p, 'video.mp4'))
        }
      }
      for (const f of files) {
        if (f && typeof f === 'object' && f.file) {
          sent.push(await sendFile('document', 'sendDocument', String(f.file), String(f.name || 'file.bin')))
        }
      }
      if (text.trim() && sent.length === 0) {
        sent.push(await call('sendMessage', { chat_id: chatId, text }))
      }
      return { ok: true, sent: sent.length }
    },
  }
}

/** 注册给 registry 的适配器：inbound/outbound 都是纯函数，连接由 createLink 负责 */
export const adapter = {
  id: CHANNEL,
  capabilities: { text: true, image: true, voice: false, recall: false, react: false },
  describe() {
    return 'Telegram Bot API（长轮询）：私聊 dm:<id>，群 group:<chat_id>；支持文字/图片/视频/文件'
  },
  inbound: normalizeUpdate,
  /**
   * Reply → 发送动作（同 qq.outbound 的形状）：只决定发到哪、带什么。
   * 真正发网络请求的是 createLink().send()。
   */
  outbound(reply = {}, where = {}) {
    const text = String(reply.text ?? '')
    const isGroup = where.groupId != null
    const target = isGroup ? { type: 'group', id: String(where.groupId) } : { type: 'private', id: String(where.userId ?? '') }
    if (!target.id) return { ok: false, code: 'not_allowed', error: '没有发送目标' }
    const media = Array.isArray(reply.media) ? reply.media : []
    const images = media.filter((m) => m && (m.kind === 'image' || m.type === 'image')).map((m) => String(m.path ?? m.url ?? m.ref ?? '')).filter(Boolean)
    const videos = media.filter((m) => m && (m.kind === 'video' || m.type === 'video')).map((m) => String(m.path ?? m.url ?? m.ref ?? '')).filter(Boolean)
    const files = media.filter((m) => m && (m.kind === 'file' || m.type === 'file')).map((m) => ({ file: String(m.path ?? m.url ?? m.ref ?? ''), name: String(m.name ?? '') })).filter((f) => f.file)
    if (!text.trim() && images.length === 0 && videos.length === 0 && files.length === 0) {
      return { ok: false, code: 'empty', error: '空回复不发' }
    }
    return { ok: true, data: { chatId: target.id, text, images, videos, files } }
  },
  selfTest() {
    const cases = []
    const ok = (name, pass, got) => cases.push({ name, pass, got })

    const p = normalizeUpdate({ update_id: 1, message: { message_id: 5, chat: { id: 42, type: 'private' }, from: { id: 42, first_name: '鱼', last_name: '主人' }, text: '你好', date: 1765400000 } })
    ok('私聊 → dm:<id> / scene=c2c', p.ok && p.data.scope === 'dm:42' && p.data.scene === 'c2c', p.data?.scope)
    ok('发送者名字带过来', p.data.senderName === '鱼 主人', p.data.senderName)
    ok('消息时间转毫秒', p.data.at === 1765400000000, p.data.at)

    const g = normalizeUpdate({ update_id: 2, message: { message_id: 6, chat: { id: -1001234, type: 'supergroup' }, from: { id: 9, first_name: 'A' }, text: '', photo: [{ file_id: 'small' }, { file_id: 'big', width: 1280, height: 720 }], date: 1765400001 } })
    ok('群 → group:<chat_id>', g.ok && g.data.scope === 'group:-1001234' && g.data.scene === 'group', g.data?.scope)
    ok('图片取最大尺寸 file_id', g.data.media?.[0]?.type === 'image' && g.data.media?.[0]?.ref === 'big', JSON.stringify(g.data?.media))

    const bad = normalizeUpdate({ update_id: 3, callback_query: { id: 'x' } })
    ok('非消息更新拒绝', bad.ok === false && bad.code === 'not_allowed', JSON.stringify(bad))

    const o = adapter.outbound({ text: '画好了', media: [{ kind: 'image', path: 'C:\\a.png' }] }, { groupId: '-1001234' })
    ok('outbound 带图带字', o.ok && o.data.chatId === '-1001234' && o.data.images.length === 1, JSON.stringify(o.data))
    const e = adapter.outbound({}, { userId: '42' })
    ok('空回复不发', e.ok === false && e.code === 'empty', JSON.stringify(e))

    return { ok: cases.every((c) => c.pass), cases, count: cases.length }
  },
}
