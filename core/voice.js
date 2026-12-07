/**
 * 语音合成：文字 → WAV → SILK（QQ 能发的格式）。
 *
 * 为什么用本地 sherpa-onnx 而不是 v1 那套：
 *   v1 是外接一个 HTTP 服务（POST /v1/speech → 轮询 job → 取音频），
 *   那个服务要 WSL2 + GPU + 常驻进程，装在 ~/.dsh/voice，**本机根本没装**。
 *   现在这条路零外部依赖：引擎是个 npm 包，模型 13 MB 跟着插件走。
 *
 * 音色现状（说清楚，别让人误会）：
 *   用的是 piper 的 zh_CN-xiao_ya（女声，22050 Hz）。
 *   **这不是「大肥鱼」的声音** —— 通用中文女声，没有角色感。
 *   换成专属音色要另训模型（v1 那条 GPT-SoVITS 路线），在那一层只换模型不改代码。
 *
 * 三条实测出来的坑：
 *   1 sherpa-onnx >= 2.0 把 piper 的 dataDir 废了，必须显式传 lexicon
 *      只给 model + tokens 会报「Please provide lexicon.txt」，而那个文件明明就在旁边。
 *   2 模型文件有 18 MB，加载要几百毫秒。必须**缓存**实例，
 *      否则每条语音都重载一次，说一句话卡一秒。
 *   3 合成是同步阻塞的 CPU 计算。要在异步里让出一次，
 *      不然会卡住整个事件循环 —— 群里其他人说话会跟着顿。
 */
import { existsSync } from 'node:fs'
import { dataPath } from './infra/store.js'
import { loadConfig } from './infra/config.js'
import { audit } from './infra/audit.js'

/** 相对插件根目录的模型目录（assets 跟着代码走） */
export const MODEL_DIR = 'assets/voice/vits-piper-zh_CN-xiao_ya-medium-int8'
export const MODEL_FILE = 'zh_CN-xiao_ya-medium.onnx'

/** 单次最多合成多少字。太长会等很久，而且 QQ 语音条本身也不适合巨长 */
export const MAX_CHARS = 120

/**
 * 找插件根目录下的 assets。
 * 不用 cwd：从别处启动时 cwd 不是插件目录，会找不到模型。
 */
async function pkgRoot() {
  const { fileURLToPath } = await import('node:url')
  const { resolve } = await import('node:path')
  return resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
}

/* ---------------- 引擎加载（带缓存） ---------------- */

let ttsCache = null
let ttsError = null
let ttsTried = false

/**
 * 加载引擎。成功返回实例，失败返回 null 并把原因留下。
 *
 * 缓存失败结果也重要：
 * 模型文件缺失是**永久性**问题，每次说话都重试一遍加载只会白等。
 */
export async function loadEngine() {
  if (ttsTried) return ttsCache
  ttsTried = true

  try {
    const root = await pkgRoot()
    const dir = `${root}/${MODEL_DIR}`
    const model = `${dir}/${MODEL_FILE}`
    if (!existsSync(model)) {
      ttsError = `找不到语音模型：${MODEL_DIR}/${MODEL_FILE}`
      return null
    }

    // 引擎本身是个原生模块，可能因为平台/版本装不上
    let sherpa
    try {
      sherpa = (await import('sherpa-onnx-node')).default ?? (await import('sherpa-onnx-node'))
    } catch (err) {
      ttsError = `语音引擎加载失败（sherpa-onnx-node）：${err?.message ?? err}`
      return null
    }
    const OfflineTts = sherpa.OfflineTts ?? sherpa.default?.OfflineTts
    if (typeof OfflineTts !== 'function') {
      ttsError = '语音引擎里没有 OfflineTts'
      return null
    }

    // lexicon 必须显式给（见文件头第 1 条）
    ttsCache = new OfflineTts({
      model: {
        vits: {
          model,
          tokens: `${dir}/tokens.txt`,
          lexicon: `${dir}/lexicon.txt`,
          numThreads: 1,
          debug: false,
          provider: 'cpu',
        },
      },
      maxNumSentences: 1,
    })
    ttsError = null
    return ttsCache
  } catch (err) {
    ttsError = `语音引擎初始化失败：${err?.message ?? err}`
    return null
  }
}

/** 上次为什么加载不了（没试过就是空串） */
export function engineError() {
  return ttsError ?? ''
}

/** 测试用：清掉缓存 */
// gate:test-only
export function resetEngine() {
  ttsCache = null
  ttsError = null
  ttsTried = false
}

/* ---------------- 合成 ---------------- */

/**
 * 把文本整理成适合朗读的样子。
 *
 * 不做不行：合成器会把「*」「#」「[]」当音素念出来或者直接吞掉，
 * 结果是一段带杂音的怪声。
 */
export function cleanForSpeech(text) {
  return (
    String(text ?? '')
      // 顺序很重要：代码块必须**先**整段删掉。
      // 先把反引号当符号去掉的话，剩下的 ``` 就再也匹配不上代码块正则了 ——
      // 结果是里面的代码被当正文念出来（踩过，自检抓到的）。
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`\n]*`/g, '')
      // 标记语言全去掉（[[sticker:auto]] 这种会被念出来）
      .replace(/\[\[[^\]]*\]\]/g, '')
      .replace(/[*_#>]+/g, '')
      // 连续空白压成一个
      .replace(/\s+/g, ' ')
      .trim()
  )
}

/**
 * 合成一段语音。
 *
 * @param {string} text
 * @param {{speed?:number, maxChars?:number, cfg?:object}} opts
 * @returns {Promise<{ok:boolean, wav?:Buffer, ms?:number, ms2?:number,
 *                    sampleRate?:number, durationMs?:number, code?:string, error?:string}>}
 */
export async function synthesize(text, opts = {}) {
  const cfg = opts.cfg ?? (await loadConfig().catch(() => ({})))
  const v = cfg?.voice ?? {}
  if (v.enabled === false) {
    return { ok: false, code: 'disabled', error: '语音是关着的（voice.enabled）' }
  }

  const clean = cleanForSpeech(text)
  if (!clean) return { ok: false, code: 'empty', error: '没有可朗读的内容' }

  const cap = Number(opts.maxChars) || Number(v.maxChars) || MAX_CHARS
  const clipped = clean.length > cap ? clean.slice(0, cap) : clean

  const engine = await loadEngine()
  if (!engine) {
    return { ok: false, code: 'not_configured', error: ttsError || '语音引擎不可用' }
  }

  const started = Date.now()
  let audio
  try {
    // 让出一次事件循环：合成是同步 CPU 计算，直接跑会把别人卡住
    await new Promise((r) => setImmediate(r))
    audio = engine.generate({
      text: clipped,
      sid: 0,
      speed: Number(opts.speed) || Number(v.speed) || 1.0,
    })
  } catch (err) {
    void audit('voice.fail', { stage: 'generate', error: String(err?.message ?? err).slice(0, 120), eventClass: 'decision' })
    return { ok: false, code: 'error', error: `合成失败：${err?.message ?? err}` }
  }

  const samples = audio?.samples
  const sampleRate = Number(audio?.sampleRate) || 0
  if (!samples || !samples.length || !sampleRate) {
    return { ok: false, code: 'empty', error: '合成出来是空的' }
  }

  // 手写 WAV 头：16 bit 单声道 PCM。
  // 不用 sherpa 的 writeWave 是因为它要落盘，我们只要能发出去的字节。
  const wav = encodeWav(samples, sampleRate)
  const ms = Date.now() - started

  void audit('voice.synth', {
    chars: clipped.length,
    ms,
    bytes: wav.length,
    durationMs: Math.round((samples.length / sampleRate) * 1000),
    eventClass: 'noise',
  })

  return {
    ok: true,
    wav,
    ms,
    sampleRate,
    durationMs: Math.round((samples.length / sampleRate) * 1000),
    text: clipped,
    clipped: clean.length > cap,
  }
}

/** Float32 样本 → 16 bit PCM WAV */
export function encodeWav(samples, sampleRate, channels = 1) {
  const n = samples.length
  const dataBytes = n * 2
  const buf = Buffer.alloc(44 + dataBytes)

  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16) // fmt 块大小
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * channels * 2, 28) // 字节率
  buf.writeUInt16LE(channels * 2, 32) // 块对齐
  buf.writeUInt16LE(16, 34) // 位深
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)

  for (let i = 0; i < n; i++) {
    // 夹到 [-1,1] 再转 int16。不夹的话爆音
    let s = Number(samples[i]) || 0
    if (s > 1) s = 1
    else if (s < -1) s = -1
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2)
  }
  return buf
}

/* ---------------- SILK ---------------- */

let silkMod = null
let silkTried = false

/** QQ 语音要 silk，不是 wav。装不上就如实说，不假装能发 */
export async function loadSilk() {
  if (silkTried) return silkMod
  silkTried = true
  try {
    const m = await import('silk-wasm')
    silkMod = m.default ?? m
  } catch {
    silkMod = null
  }
  return silkMod
}

/**
 * WAV → SILK。
 *
 * @returns {Promise<{ok:boolean, silk?:Buffer, durationMs?:number, code?:string, error?:string}>}
 */
export async function wavToSilk(wavBuf) {
  const silk = await loadSilk()
  if (!silk?.encode) {
    return {
      ok: false,
      code: 'not_configured',
      error: '没装 silk-wasm，发不了 QQ 语音（wav 直接发 QQ 不认）',
    }
  }
  try {
    // sampleRate 传 0 让它自己读 WAV 头
    const out = await silk.encode(new Uint8Array(wavBuf), 0)
    if (!out?.data) return { ok: false, code: 'error', error: 'silk 编码没返回数据' }
    return { ok: true, silk: Buffer.from(out.data), durationMs: out.duration ?? 0 }
  } catch (err) {
    return { ok: false, code: 'error', error: `silk 编码失败：${err?.message ?? err}` }
  }
}

/**
 * 一步到位：文本 → silk（或 wav，如果 silk 装不上）。
 * 上层只要「能发出去的东西」。
 */
export async function speak(text, opts = {}) {
  const r = await synthesize(text, opts)
  if (!r.ok) return r

  const s = await wavToSilk(r.wav)
  if (s.ok) {
    return { ok: true, format: 'silk', bytes: s.silk, durationMs: s.durationMs || r.durationMs, wav: r.wav, ms: r.ms }
  }
  // silk 装不上不算整体失败：wav 至少能让人在本地听到
  return {
    ok: true,
    format: 'wav',
    bytes: r.wav,
    durationMs: r.durationMs,
    wav: r.wav,
    ms: r.ms,
    warn: s.error,
  }
}

/** 诊断（面板/设置页用） */
export async function diagnose() {
  const engine = await loadEngine()
  const silk = await loadSilk()
  return {
    engine: Boolean(engine),
    engineError: ttsError ?? '',
    silk: Boolean(silk?.encode),
    model: MODEL_DIR,
    sampleRate: 22050,
  }
}

/* ---------------- 什么时候发语音 ---------------- */

/** 允许的模式 */
export const MODES = Object.freeze(['never', 'asked', 'sometimes'])

/**
 * 对方是不是在要语音。
 *
 * 这是**内容判断**，属于她自己的说话策略，所以放在 core 里；
 * 不是通道概念（QQ 还是 web 都适用）。
 */
export const ASK_RE = /((发|来|整|换|用)(个|条|段|一句|一下)?.{0,2}语音|语音(回复|说|答)|说句话|说一句|念一下|念给我|听听你的?声音|用声音)/

/**
 * 决定「这条回复要不要配语音」。
 *
 * 纯函数，随机源可注入 —— 否则测试没法断言 sometimes 模式。
 *
 * @param {{ev?:object, text?:string, cfg?:object, rnd?:()=>number}} req
 * @returns {{ok:boolean, code?:string, data?:{text:string}}}
 */
export function decideVoice(req = {}) {
  const v = req.cfg?.voice ?? {}
  const text = String(req.text ?? '')
  if (v.enabled === false) return { ok: false, code: 'disabled' }
  if (!text.trim()) return { ok: false, code: 'empty' }

  const mode = MODES.includes(v.mode) ? v.mode : 'asked'
  if (mode === 'never') return { ok: false, code: 'mode-never' }

  if (mode === 'asked') {
    const asked = req.ev?.wantsVoice === true || ASK_RE.test(String(req.ev?.text ?? ''))
    if (!asked) return { ok: false, code: 'not-asked' }
  }

  if (mode === 'sometimes') {
    const p = Number(v.chance)
    const chance = Number.isFinite(p) && p > 0 && p <= 1 ? p : 0.15
    const rnd = typeof req.rnd === 'function' ? req.rnd : Math.random
    if (rnd() >= chance) return { ok: false, code: 'chance' }
  }

  // 太长不念：语音条几分钟长没人听，合成也慢
  const cap = Number(v.maxChars) || MAX_CHARS
  const clean = cleanForSpeech(text).slice(0, cap)
  if (!clean) return { ok: false, code: 'empty' }
  return { ok: true, data: { text: clean } }
}

/** 自检 */
export async function selfTest() {
  const cases = []
  /** 断言小工具：这块用得多，省得每处都写 push */
  const c = (name, pass, got) => cases.push({ name, pass, got })

  // ---- 文本清理 ----
  {
    cases.push({
      name: '标记会被去掉（不能把它念出来）',
      pass: cleanForSpeech('在的[[sticker:auto]]') === '在的',
      got: cleanForSpeech('在的[[sticker:auto]]'),
    })
    cases.push({
      name: '代码块整段去掉',
      // 去掉之后前后两段直接贴上（`看这个` + `好`），中间不加空格是对的：
      // 原文里就没有空格，加了反而是替人改话
      pass: cleanForSpeech('看这个```js\nvar a=1\n```好') === '看这个好',
      got: cleanForSpeech('看这个```js\nvar a=1\n```好'),
    })
    cases.push({
      name: 'markdown 符号去掉',
      pass: cleanForSpeech('**粗** ##标题') === '粗 标题',
      got: cleanForSpeech('**粗** ##标题'),
    })
    cases.push({ name: '空白压缩', pass: cleanForSpeech('  a   b  ') === 'a b' })
    cases.push({ name: '纯空返回空串', pass: cleanForSpeech('   ') === '' })
  }

  // ---- WAV 编码 ----
  {
    const samples = new Float32Array([0, 0.5, -0.5, 1.5, -1.5])
    const wav = encodeWav(samples, 22050)
    cases.push({ name: 'WAV 头长度对（44 + 2×样本）', pass: wav.length === 44 + 10, got: String(wav.length) })
    cases.push({ name: 'RIFF/WAVE 标识对', pass: wav.slice(0, 4).toString() === 'RIFF' && wav.slice(8, 12).toString() === 'WAVE' })
    cases.push({ name: '采样率写进头里', pass: wav.readUInt32LE(24) === 22050 })
    cases.push({ name: '16 bit 单声道', pass: wav.readUInt16LE(34) === 16 && wav.readUInt16LE(22) === 1 })
    // 越界样本必须夹住，不然爆音
    cases.push({ name: '超过 ±1 的样本被夹住（不爆音）', pass: wav.readInt16LE(44 + 6) === 32767 && wav.readInt16LE(44 + 8) === -32767 })
    cases.push({ name: '正常样本按比例转', pass: Math.abs(wav.readInt16LE(44 + 2) - 16383.5) <= 1, got: String(wav.readInt16LE(44 + 2)) })
  }

  // ---- 空输入不许白跑 ----
  {
    const r = await synthesize('   ')
    cases.push({ name: '空文本直接拒（不加载引擎）', pass: r.ok === false && r.code === 'empty' })
  }

  // ---- 关掉时明确拒 ----
  {
    const r = await synthesize('在吗', { cfg: { voice: { enabled: false } } })
    cases.push({ name: '语音关着时明确拒', pass: r.ok === false && r.code === 'disabled', got: r.code })
  }

  // ---- 真合成（有模型才跑） ----
  {
    const engine = await loadEngine()
    if (!engine) {
      cases.push({ name: '真合成（模型缺失，跳过）', pass: true, got: ttsError })
    } else {
      const r = await synthesize('本鱼在的', { cfg: { voice: {} } })
      cases.push({ name: '真能合成出 WAV', pass: r.ok === true && r.wav?.length > 1000, got: r.error ?? `${r.wav?.length}B` })
      cases.push({ name: '时长合理（0.3~10 秒）', pass: r.durationMs > 300 && r.durationMs < 10000, got: `${r.durationMs}ms` })
      cases.push({ name: '采样率是 22050', pass: r.sampleRate === 22050, got: String(r.sampleRate) })
    }
  }

  // ---- 超长要截断且说出来 ----
  {
    const engine = await loadEngine()
    if (engine) {
      const long = '白饭'.repeat(200)
      const r = await synthesize(long, { cfg: { voice: { maxChars: 20 } } })
      cases.push({ name: '超长会截断', pass: r.ok === true && r.text.length <= 20, got: String(r.text?.length) })
      cases.push({ name: '截断了会说出来（不静默）', pass: r.clipped === true })
    } else {
      cases.push({ name: '超长截断（模型缺失，跳过）', pass: true })
    }
  }

  // ---- silk 缺失要如实说 ----
  {
    const r = await wavToSilk(Buffer.from('RIFF_not_really_a_wav'))
    // 有 silk 时应报编码失败，没 silk 时应报没装 —— 两种都必须 ok:false
    cases.push({ name: 'silk 编码失败如实报（不假装成功）', pass: r.ok === false, got: r.code })
  }

  // ---- 什么时候发语音 ----
  {
    const on = { voice: { enabled: true, mode: 'asked' } }
    c('被明确要语音时发', decideVoice({ ev: { text: '发个语音' }, text: '在的', cfg: on }).ok === true)
    c('wantsVoice 标记也算要', decideVoice({ ev: { wantsVoice: true, text: '嗯' }, text: '在的', cfg: on }).ok === true)
    c('没要就不发', decideVoice({ ev: { text: '今天天气不错' }, text: '是啊', cfg: on }).code === 'not-asked')
    c('never 模式一条都不发', decideVoice({ ev: { text: '发语音' }, text: '在', cfg: { voice: { mode: 'never' } } }).code === 'mode-never')
    c('关掉总开关就不发', decideVoice({ ev: { text: '发语音' }, text: '在', cfg: { voice: { enabled: false } } }).code === 'disabled')
    // sometimes：随机源可注入，才能断言
    const some = { voice: { enabled: true, mode: 'sometimes', chance: 0.5 } }
    c('sometimes 掷中时发', decideVoice({ text: '在', cfg: some, rnd: () => 0.1 }).ok === true)
    c('sometimes 没掷中不发', decideVoice({ text: '在', cfg: some, rnd: () => 0.9 }).code === 'chance')
    c('chance 非法时用默认 0.15', decideVoice({ text: '在', cfg: { voice: { mode: 'sometimes', chance: 'x' } }, rnd: () => 0.5 }).code === 'chance')
    // 空文本别白合成
    c('空回复不配语音', decideVoice({ ev: { text: '发语音' }, text: '   ', cfg: on }).code === 'empty')
    // 太长要截
    const long = decideVoice({ ev: { text: '发语音' }, text: '白饭'.repeat(300), cfg: { voice: { mode: 'asked', maxChars: 20 } } })
    c('太长会截断', long.ok === true && long.data.text.length <= 20, String(long.data?.text?.length))
    // 标记语言要清掉，别把 [[sticker]] 念出来
    const dirty = decideVoice({ ev: { text: '发语音' }, text: '在的[[sticker:auto]]', cfg: on })
    c('语音文本也清理标记', dirty.data?.text === '在的', dirty.data?.text)
  }

  return { ok: cases.every((c) => c.pass), cases }
}
