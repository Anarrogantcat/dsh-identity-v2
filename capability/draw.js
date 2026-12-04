/**
 * 生图能力入口：把四个零件装成一条完整链路。
 *
 * 链路：
 *   文本 → 角色锁定（谁被画） → 提示词组装 → 排队 → ComfyUI → 文件
 *
 * 这一层只做装配，不做决策：
 *   怎么判断画谁 → character.js
 *   怎么拼提示词 → prompt.js
 *   谁先画、忙不忙 → queue.js
 *   怎么跟 ComfyUI 说话 → comfy.js
 *
 * 每一个失败点都要能说清是哪一环：
 *   「画不出来」这四个字对排查毫无用处。
 */

import { resolveCharacter } from './character.js'
import { compose } from './prompt.js'
import { createClient } from './comfy.js'
import { createQueue } from './queue.js'

/** 画布预设：按构图猜，猜不出用默认 */
export const CANVAS = Object.freeze({
  portrait: { width: 768, height: 1024, why: '竖图' },
  landscape: { width: 1024, height: 768, why: '横图' },
  square: { width: 896, height: 896, why: '方图' },
  default: { width: 768, height: 1024, why: '默认竖图' },
})

/** 判断构图的关键词 */
const LANDSCAPE_WORDS = ['风景', '全景', '横', '场景', 'landscape', 'background', 'cityscape']
const SQUARE_WORDS = ['头像', '方图', '正方形', 'avatar', 'icon']
const PORTRAIT_WORDS = ['立绘', '全身', '半身', '人像', 'portrait', '全身像']

/**
 * 猜画布。猜不出就给默认，并说明理由。
 * @param {string} text
 * @param {{width?:number,height?:number}} override
 */
export function pickCanvas(text, override = {}) {
  if (Number(override.width) && Number(override.height)) {
    return { width: Number(override.width), height: Number(override.height), why: '显式指定' }
  }
  const t = String(text ?? '').toLowerCase()
  if (LANDSCAPE_WORDS.some((w) => t.includes(w))) return { ...CANVAS.landscape }
  if (SQUARE_WORDS.some((w) => t.includes(w))) return { ...CANVAS.square }
  if (PORTRAIT_WORDS.some((w) => t.includes(w))) return { ...CANVAS.portrait }
  return { ...CANVAS.default }
}

/**
 * 把配置 + 文本，变成一次完整的生图调用。
 *
 * @param {{
 *   text:string,
 *   cfg:object,
 *   arch?:string,
 *   userKey?:string,
 *   groupKey?:string,
 *   workflow?:(ctx:object)=>object,   工作流构造器（上层给）
 *   client?:object,
 *   queue?:object,
 *   busyProbe?:object,
 *   canvas?:{width:number,height:number},
 *   opts?:object,
 * }} input
 * @returns {Promise<{ok:boolean, code?:string, error?:string, data?:object, stage?:string}>}
 */
export async function draw(input = {}) {
  const text = String(input.text ?? '').trim()
  if (!text) return { ok: false, stage: 'input', code: 'not_allowed', error: '没说要画什么' }

  const cfg = input.cfg ?? {}
  const d = cfg.draw ?? cfg

  // 1 开关
  if (d.enabled === false) {
    return { ok: false, stage: 'gate', code: 'not_allowed', error: '生图功能是关着的' }
  }

  // 2 角色锁定 + 提示词
  const char = resolveCharacter({
    text,
    cfg,
    arch: input.arch,
    existingLoras: input.opts?.existingLoras,
    opts: input.opts,
  })

  const built = compose({
    text: char.data.prompt,
    quality: d.quality ?? [],
    styleWords: d.styleWords ?? [],
    // 触发词已经在 char.data.prompt 里按正确位置放好了，这里不再重复塞
    triggers: [],
    negative: d.negative ?? [],
    maxTokens: Number(d.maxTokens) || undefined,
  })
  if (!built.ok) {
    return { ok: false, stage: 'prompt', code: built.code, error: built.error }
  }

  // 3 画布
  const canvas = pickCanvas(text, input.canvas ?? {})

  // 4 工作流（必须由上层给，这里不编造）
  if (typeof input.workflow !== 'function') {
    return {
      ok: false,
      stage: 'workflow',
      code: 'not_configured',
      error: '没有提供工作流构造器',
      data: { prompt: built.data.prompt, canvas },
    }
  }

  let workflow
  try {
    workflow = input.workflow({
      prompt: built.data.prompt,
      negative: built.data.negative,
      loras: char.data.loras,
      canvas,
      arch: input.arch ?? 'krea2',
      cfg,
    })
  } catch (err) {
    return { ok: false, stage: 'workflow', code: 'error', error: `工作流构造失败：${err?.message ?? err}` }
  }
  if (!workflow || typeof workflow !== 'object') {
    return { ok: false, stage: 'workflow', code: 'error', error: '工作流构造器没返回对象' }
  }

  // 5 客户端
  const client = input.client ?? createClient({ baseUrl: d.serviceUrl ?? '' })
  // 不管是注入的还是自建的，没有地址就是不能用。
  // 早先写成 `!client.baseUrl && !input.client`，注入一个空地址的假 client 时会漏检，
  // 一路跑到 ComfyUI 层才报「结构不对」—— 报错指向了错误的地方。
  if (!client || !client.baseUrl) {
    return {
      ok: false,
      stage: 'client',
      code: 'not_configured',
      error: '没配 ComfyUI 地址（draw.serviceUrl）',
    }
  }

  // 6 排队（含忙闲）
  const queue = input.queue ?? createQueue({ cfg, busyProbe: input.busyProbe })
  let result
  try {
    result = await queue.submit({
      userKey: input.userKey,
      groupKey: input.groupKey,
      busyProbe: input.busyProbe,
      run: () => client.run({ workflow, timeoutMs: Number(d.timeoutMs) || undefined }),
    })
  } catch (err) {
    return { ok: false, stage: 'run', code: 'error', error: `出图失败：${err?.message ?? err}` }
  }

  // 排队层拒绝（忙/超频/队满）
  // 注意：不能靠「有没有 data.files」来判断是谁拒的 —— ComfyUI 失败时也没有 files，
  // 会被误判成排队问题，stage 全错。排队层拒绝只有它自己的 code，且一定没有 promptId。
  const QUEUE_CODES = ['busy', 'busy-deferred', 'per-user', 'per-group', 'queue-full']
  if (result && result.ok === false && QUEUE_CODES.includes(result.code)) {
    return { ok: false, stage: 'queue', code: result.code, error: result.error, data: result.data }
  }

  // ComfyUI 层失败
  if (!result || result.ok === false) {
    return {
      ok: false,
      stage: 'comfy',
      code: result?.code ?? 'error',
      error: result?.error ?? '出图失败',
      data: { promptId: result?.promptId },
    }
  }

  // 成功了但没有 data —— 说明返回值形状不对（自定义 client 写错、或版本不匹配）。
  // 这种情况必须明确报出来，不能直接往下读 result.data.promptId 而崩掉。
  if (!result.data || typeof result.data !== 'object') {
    return {
      ok: false,
      stage: 'comfy',
      code: 'error',
      error: '出图返回的结构不对：成功但没有 data',
    }
  }

  // 7 取文件
  let bytes = null
  try {
    const f = await client.fetchFile(result.data.primary)
    if (f.ok) bytes = f.data.bytes
  } catch {
    // 拿不到文件不算整体失败：任务本身是成功的，文件可以重取
  }

  return {
    ok: true,
    data: {
      prompt: built.data.prompt,
      negative: built.data.negative,
      canvas,
      loras: char.data.loras,
      locked: char.data.lock,
      promptId: result.data.promptId,
      files: result.data.files,
      primary: result.data.primary,
      bytes,
      ms: result.data.ms,
      // 裁过提示词要带出去
      warn: built.data.warn,
    },
  }
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []

  // 画布
  cases.push({
    name: '风景判横图',
    pass: pickCanvas('画一片风景').width > pickCanvas('画一片风景').height,
    got: `${pickCanvas('画一片风景').width}x${pickCanvas('画一片风景').height}`,
  })
  cases.push({
    name: '头像判方图',
    pass: pickCanvas('来个头像').width === pickCanvas('来个头像').height,
  })
  cases.push({
    name: '立绘判竖图',
    pass: pickCanvas('画个立绘').height > pickCanvas('画个立绘').width,
  })
  cases.push({
    name: '猜不出给默认并说明',
    pass: pickCanvas('随便画画').why === '默认竖图',
    got: pickCanvas('随便画画').why,
  })
  cases.push({
    name: '显式画布优先',
    pass: pickCanvas('画风景', { width: 512, height: 512 }).why === '显式指定',
  })

  return (async () => {
    const cfg = {
      draw: {
        enabled: true,
        characterLoraKrea2: 'aigirls_krea2 V1.safetensors',
        characterTrigger: 'deepseek',
        characterStrength: 0.85,
      },
    }

    // 空输入
    const e1 = await draw({ text: '', cfg })
    cases.push({ name: '没说要画什么 → 明确报错', pass: e1.ok === false && e1.stage === 'input' })

    // 开关关掉
    const e2 = await draw({ text: '画你', cfg: { draw: { enabled: false } } })
    cases.push({ name: '生图关着 → 明确拒绝', pass: e2.ok === false && /关着/.test(e2.error) })

    // 没给工作流
    const e3 = await draw({ text: '画你', cfg })
    cases.push({
      name: '没给工作流 → 说清楚缺什么',
      pass: e3.ok === false && e3.stage === 'workflow' && /工作流/.test(e3.error),
    })
    cases.push({
      name: '缺工作流时仍返回已算好的提示词（方便排查）',
      pass: /画你/.test(e3.data?.prompt ?? ''),
      got: e3.data?.prompt,
    })

    // 没配 ComfyUI 地址
    const e4 = await draw({
      text: '画你',
      cfg,
      workflow: () => ({ 1: {} }),
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: '没配地址 → 说清楚没配',
      pass: e4.ok === false && e4.stage === 'client' && /ComfyUI 地址/.test(e4.error),
    })

    // 全链路成功（假 client）
    const fakeClient = {
      baseUrl: 'http://fake',
      run: async () => ({
        ok: true,
        data: { promptId: 'p1', files: [{ filename: 'x.png' }], primary: { filename: 'x.png' }, ms: 100 },
      }),
      fetchFile: async () => ({ ok: true, data: { filename: 'x.png', bytes: Buffer.from('png') } }),
    }
    const ok = await draw({
      text: '画你唱歌',
      cfg,
      workflow: ({ prompt, loras, canvas }) => ({ prompt, loras, canvas }),
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
      busyProbe: { appName: 'code.exe', fullscreen: false },
    })
    cases.push({ name: '全链路成功', pass: ok.ok === true, got: ok.error })
    cases.push({
      name: '成功时锁了形象',
      pass: ok.data?.locked === true && ok.data?.loras?.length === 1,
    })
    cases.push({
      name: '成功时提示词没被挤坏',
      pass: /画你唱歌/.test(ok.data?.prompt ?? ''),
      got: ok.data?.prompt,
    })
    cases.push({ name: '成功时拿到文件字节', pass: ok.data?.bytes?.length > 0 })

    // 排队层拒绝
    const busy = await draw({
      text: '画你',
      cfg,
      workflow: () => ({ 1: {} }),
      client: fakeClient,
      queue: { submit: async () => ({ ok: false, code: 'busy', error: '在打游戏' }) },
      busyProbe: { appName: 'deltaforce.exe' },
    })
    cases.push({
      name: '排队层拒绝时 stage 是 queue',
      pass: busy.ok === false && busy.stage === 'queue' && busy.code === 'busy',
      got: busy.stage,
    })

    // 工作流构造抛错
    const badWf = await draw({
      text: '画你',
      cfg,
      workflow: () => {
        throw new Error('模板坏了')
      },
      client: fakeClient,
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: '工作流抛错有明确 stage',
      pass: badWf.ok === false && badWf.stage === 'workflow' && /模板坏了/.test(badWf.error),
    })

    // ComfyUI 失败
    const comfyFail = await draw({
      text: '画你',
      cfg,
      workflow: () => ({ 1: {} }),
      client: { baseUrl: 'http://fake', run: async () => ({ ok: false, code: 'timeout', error: '超时了' }), fetchFile: async () => ({ ok: false }) },
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: 'ComfyUI 失败时 stage 是 comfy 且带原因',
      pass: comfyFail.ok === false && comfyFail.stage === 'comfy' && /超时/.test(comfyFail.error),
      got: comfyFail.error,
    })

    // 取文件失败不影响整体成功
    const noFile = await draw({
      text: '画你',
      cfg,
      workflow: () => ({ 1: {} }),
      client: {
        baseUrl: 'http://fake',
        run: async () => ({ ok: true, data: { promptId: 'p2', files: [{ filename: 'y.png' }], primary: { filename: 'y.png' }, ms: 1 } }),
        fetchFile: async () => ({ ok: false, error: '取不到' }),
      },
      queue: { submit: async (j) => j.run() },
    })
    cases.push({
      name: '取文件失败但任务算成功（可重取）',
      pass: noFile.ok === true && noFile.data?.bytes === null,
    })

    return { ok: cases.every((c) => c.pass), cases, count: cases.length }
  })()
}
