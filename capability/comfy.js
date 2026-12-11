/**
 * ComfyUI 客户端：只负责「把任务交出去、等结果、拿回文件」。
 *
 * 边界（跟方案 §3 一致）：
 *   这里不认识情绪/记忆/人设，只认识 workflow JSON 和文件。
 *   画什么由上层决定，这里只负责送和取。
 *
 * 三条硬规矩，都是踩过的坑：
 *   1 超时必须真的中断，不能只是不等了
 *      只 reject 不打断的话，ComfyUI 那头还在跑，下一次任务排在后面，
 *      表现是「越用越慢最后卡死」。
 *   2 失败要带出原因，不要只给「出图失败」
 *      ComfyUI 的错误常在 /history 的 status.messages 里，不读就永远不知道错在哪。
 *   3 排队/取消都要有明确结果
 *      提交成功但没排上的任务，等再久也不会出图，必须能查出来。
 */

/** 默认超时：8 分钟（旧库 480000ms 的经验值） */
export const DEFAULT_TIMEOUT_MS = 480_000
/** 轮询间隔 */
export const POLL_MS = 1200

/**
 * 造一个客户端。不自动连，每次调用自己做 HTTP。
 *
 * @param {{baseUrl:string, clientId?:string, fetchImpl?:Function, now?:()=>number}} opts
 */
export function createClient(opts = {}) {
  const baseUrl = String(opts.baseUrl ?? '').replace(/\/+$/, '')
  const clientId = String(opts.clientId ?? `dsh-${Math.random().toString(36).slice(2, 10)}`)
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch?.bind(globalThis)
  const now = opts.now ?? (() => Date.now())

  function url(p) {
    return `${baseUrl}${p}`
  }

  async function json(path, init) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('运行时没有 fetch')
    }
    const res = await fetchImpl(url(path), {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    })
    if (!res || !res.ok) {
      const body = await safeText(res)
      throw new Error(`${path} 返回 ${res?.status ?? '?'}：${body.slice(0, 200)}`)
    }
    return res.json()
  }

  /** 探活：ComfyUI 在就返回版本信息 */
  async function ping(timeoutMs = 5000) {
    if (!baseUrl) return { ok: false, code: 'not_configured', error: '没配 ComfyUI 地址' }
    try {
      const r = await withTimeout(json('/system_stats', { method: 'GET' }), timeoutMs, 'ping')
      return { ok: true, data: r }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /**
   * 提交一个 workflow，等它跑完，拿回输出文件。
   *
   * @param {{
   *   workflow:object,
   *   timeoutMs?:number,
   *   onProgress?:(p:object)=>void,
   *   signal?:AbortSignal,
   * }} req
   */
  async function run(req = {}) {
    if (!baseUrl) {
      return { ok: false, code: 'not_configured', error: '没配 ComfyUI 地址' }
    }
    const workflow = req.workflow
    if (!workflow || typeof workflow !== 'object') {
      return { ok: false, code: 'not_allowed', error: 'workflow 不是对象' }
    }
    const timeoutMs = Number(req.timeoutMs) || DEFAULT_TIMEOUT_MS
    const started = now()
    let promptId = null
    let aborted = false

    try {
      // 1 提交
      const queued = await withTimeout(
        json('/prompt', { method: 'POST', body: JSON.stringify({ prompt: workflow, client_id: clientId }) }),
        15000,
        'submit',
      )
      promptId = queued?.prompt_id
      if (!promptId) {
        // 提交被拒时 ComfyUI 会给 node_errors，务必带出来
        const detail = extractSubmitError(queued)
        return { ok: false, code: 'error', error: `提交被拒：${detail}` }
      }
      req.onProgress?.({ stage: 'queued', promptId })

      // 2 等结果
      const done = await waitFor(promptId, { timeoutMs, started, onProgress: req.onProgress, signal: req.signal })

      if (done.status === 'timeout') {
        // 关键：超时不只是不等，要真的把它断掉
        aborted = true
        await interrupt().catch(() => {})
        void deleteQueued(promptId).catch(() => {})
        return {
          ok: false,
          code: 'timeout',
          error: `出图超时（${Math.round(timeoutMs / 1000)}s），已请求中断`,
          promptId,
        }
      }
      if (done.status === 'aborted') {
        return { ok: false, code: 'aborted', error: '被取消', promptId }
      }
      if (done.status === 'error') {
        return { ok: false, code: 'error', error: done.error, promptId }
      }

      // 3 拿文件
      const files = collectOutputFiles(done.history)
      if (!files.length) {
        return { ok: false, code: 'empty', error: '任务跑完但没有任何输出文件', promptId }
      }

      return {
        ok: true,
        data: {
          promptId,
          files,
          ms: now() - started,
          // 第一张作为主图
          primary: files[0],
        },
      }
    } catch (err) {
      // 网络层失败也要说清楚是哪一步
      if (promptId) void deleteQueued(promptId).catch(() => {})
      return {
        ok: false,
        code: aborted ? 'aborted' : 'error',
        error: String(err?.message ?? err),
        promptId,
      }
    }
  }

  /** 轮询 history 直到完成 / 超时 / 报错 / 被取消 */
  async function waitFor(promptId, o) {
    while (true) {
      if (o.signal?.aborted) return { status: 'aborted' }
      if (now() - o.started > o.timeoutMs) return { status: 'timeout' }

      let hist
      try {
        hist = await withTimeout(json(`/history/${promptId}`, { method: 'GET' }), 8000, 'history')
      } catch {
        // 单次查询失败不算整体失败，继续等；连不上会在超时后统一报
        await sleep(POLL_MS)
        continue
      }

      const entry = hist?.[promptId]
      if (entry) {
        // status.completed = 跑完了；status_str = 'error' 表示执行出错
        const st = entry.status ?? {}
        const statusStr = String(st.status_str ?? '').toLowerCase()
        const completed = st.completed === true

        if (statusStr === 'error') {
          return { status: 'error', error: extractExecError(entry), history: entry }
        }
        if (completed) {
          // 跑完但可能是空的
          return { status: 'done', history: entry }
        }
      }

      o.onProgress?.({ stage: 'running', promptId, waitedMs: now() - o.started })
      await sleep(POLL_MS)
    }
  }

  /** 中断当前执行（只影响正在跑的那个） */
  async function interrupt() {
    try {
      await withTimeout(
        fetchImpl(url('/interrupt'), { method: 'POST', headers: { 'content-type': 'application/json' } }),
        5000,
        'interrupt',
      )
      return { ok: true }
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) }
    }
  }

  /** 从队列里删掉（超时后清理，避免堵住后面） */
  async function deleteQueued(promptId) {
    try {
      await fetchImpl(url('/queue'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ delete: [promptId] }),
      })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) }
    }
  }

  /** 看队列里还有多少在跑/在等 */
  async function queueState() {
    try {
      const r = await withTimeout(json('/queue', { method: 'GET' }), 5000, 'queue')
      return {
        ok: true,
        data: {
          running: Array.isArray(r?.queue_running) ? r.queue_running.length : 0,
          pending: Array.isArray(r?.queue_pending) ? r.queue_pending.length : 0,
        },
      }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /** 取一个输出文件 */
  async function fetchFile(file) {
    if (!file?.filename) return { ok: false, code: 'not_allowed', error: '没有文件名' }
    const q = new URLSearchParams({
      filename: file.filename,
      subfolder: file.subfolder ?? '',
      type: file.type ?? 'output',
    })
    try {
      const res = await withTimeout(fetchImpl(url(`/view?${q}`)), 30000, 'view')
      if (!res?.ok) return { ok: false, code: 'error', error: `取文件失败 ${res?.status}` }
      const buf = Buffer.from(await res.arrayBuffer())
      return { ok: true, data: { filename: file.filename, bytes: buf } }
    } catch (err) {
      return { ok: false, code: 'error', error: String(err?.message ?? err) }
    }
  }

  /**
   * 把本地图片塞进 ComfyUI 的 input 目录，返回可用于 LoadImage 的文件名。
   *
   * 图生视频绕不开这一步：LoadImage 只认 input 目录里的文件名（或子目录/文件名），
   * 直接把绝对路径写进工作流会被拒。同名文件会被覆盖（overwrite=true），
   * 这样同一个文件名反复用也不会在 input 里堆垃圾。
   *
   * @param {string} filePath 本地图片绝对路径
   * @param {{subfolder?:string, overwrite?:boolean}} o
   */
  async function uploadImage(filePath, o = {}) {
    if (!baseUrl) return { ok: false, code: 'not_configured', error: '没配 ComfyUI 地址' }
    if (typeof FormData !== 'function' || typeof Blob !== 'function') {
      return { ok: false, code: 'error', error: '运行时没有 FormData/Blob，传不了图' }
    }
    try {
      const { readFile } = await import('node:fs/promises')
      const path = await import('node:path')
      const bytes = await readFile(filePath)
      const name = path.basename(filePath)
      const fd = new FormData()
      fd.append('image', new Blob([bytes]), name)
      fd.append('overwrite', o.overwrite === false ? 'false' : 'true')
      const sub = String(o.subfolder ?? '').trim()
      if (sub) fd.append('subfolder', sub)
      const res = await withTimeout(fetchImpl(url('/upload/image'), { method: 'POST', body: fd }), 60000, 'upload')
      if (!res?.ok) return { ok: false, code: 'error', error: `上传图片失败 ${res?.status}` }
      const data = await res.json()
      const stored = String(data?.name ?? name)
      const folder = String(data?.subfolder ?? sub)
      return { ok: true, data: { name: folder ? `${folder}/${stored}` : stored, subfolder: folder } }
    } catch (err) {
      return { ok: false, code: 'error', error: `上传图片失败：${String(err?.message ?? err)}` }
    }
  }

  return { ping, run, interrupt, queueState, fetchFile, uploadImage, deleteQueued, baseUrl }
}

/* ---------------- 纯函数部分（可单测） ---------------- */

/** 从 history 条目里挑出输出文件 */
export function collectOutputFiles(entry) {
  const out = []
  const outputs = entry?.outputs
  if (!outputs || typeof outputs !== 'object') return out

  for (const nodeOut of Object.values(outputs)) {
    if (!nodeOut || typeof nodeOut !== 'object') continue
    for (const key of ['images', 'gifs', 'videos']) {
      const arr = nodeOut[key]
      if (!Array.isArray(arr)) continue
      for (const f of arr) {
        if (f && typeof f.filename === 'string' && f.filename) {
          out.push({
            filename: f.filename,
            subfolder: String(f.subfolder ?? ''),
            type: String(f.type ?? 'output'),
          })
        }
      }
    }
  }
  return out
}

/** 提交被拒时把 node_errors 里的原因挖出来 */
export function extractSubmitError(resp) {
  if (!resp) return '无响应'
  if (typeof resp.error === 'string' && resp.error) return resp.error
  const nev = resp.node_errors
  if (nev && typeof nev === 'object') {
    const parts = []
    for (const [nodeId, info] of Object.entries(nev)) {
      const msgs = Array.isArray(info?.errors)
        ? info.errors.map((e) => String(e?.message ?? e?.details ?? '')).filter(Boolean)
        : []
      if (msgs.length) parts.push(`${nodeId}: ${msgs.join('; ')}`)
    }
    if (parts.length) return parts.join(' | ')
  }
  try {
    return JSON.stringify(resp).slice(0, 200)
  } catch {
    return '未知错误'
  }
}

/** 执行出错时把 status.messages 里的信息挖出来 */
export function extractExecError(entry) {
  const msgs = entry?.status?.messages
  if (Array.isArray(msgs)) {
    const bad = msgs.find((m) => Array.isArray(m) && String(m[0]).includes('error'))
    if (bad) {
      const detail = bad[1]
      if (typeof detail === 'string') return detail
      if (detail && typeof detail === 'object') {
        return String(detail.exception_message ?? detail.message ?? JSON.stringify(detail)).slice(0, 300)
      }
    }
  }
  return '执行出错（ComfyUI 没给详细信息）'
}

/* ---------------- 小工具 ---------------- */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** 给 promise 加超时，超时 reject */
function withTimeout(p, ms, label) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms)
    if (typeof t?.unref === 'function') t.unref()
    Promise.resolve(p).then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

async function safeText(res) {
  try {
    return String(await res?.text?.() ?? '')
  } catch {
    return ''
  }
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []

  // 没配地址要明确报错
  const bare = createClient({ baseUrl: '' })
  cases.push({ name: '没配地址时 client 知道自己是空的', pass: bare.baseUrl === '' })

  // collectOutputFiles：正常
  const files = collectOutputFiles({
    outputs: {
      9: { images: [{ filename: 'a.png', subfolder: '', type: 'output' }] },
      12: { images: [{ filename: 'b.png', subfolder: 'sub', type: 'temp' }] },
    },
  })
  cases.push({ name: '能收集多个节点的输出', pass: files.length === 2, got: String(files.length) })
  cases.push({ name: '文件名正确', pass: files[0].filename === 'a.png' && files[1].filename === 'b.png' })

  // collectOutputFiles：畸形不抛
  cases.push({ name: '输出结构畸形不抛', pass: collectOutputFiles(null).length === 0 })
  cases.push({ name: '输出里没文件时返回空', pass: collectOutputFiles({ outputs: {} }).length === 0 })

  // 提交被拒的错误提取
  const submitErr = extractSubmitError({
    error: { type: 'prompt_outputs_failed_validation' },
    node_errors: { 4: { errors: [{ message: 'ckpt_name 不存在' }] } },
  })
  cases.push({ name: '提交被拒能挖出节点错误', pass: /ckpt_name/.test(submitErr), got: submitErr })

  const submitErr2 = extractSubmitError({ error: '队列已满' })
  cases.push({ name: '提交错误是字符串时直接用', pass: submitErr2 === '队列已满' })

  // 执行错误提取
  const execErr = extractExecError({
    status: { messages: [['execution_error', { exception_message: 'CUDA out of memory' }]] },
  })
  cases.push({ name: '执行出错能挖出原因', pass: /CUDA out of memory/.test(execErr), got: execErr })

  cases.push({
    name: '没有详细信息时给兜底说明',
    pass: /没给详细信息/.test(extractExecError({})),
  })

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
