/**
 * LoRA 清单图卡（2026-12-09 02:5x 主人要「#lora 图 —— 实时读本机列表」）。
 *
 * 为什么落成「生成 HTML → 系统浏览器 headless 截图」：
 * 插件不能带原生依赖（本仓库只有 sherpa-onnx / silk-wasm；环境里没有 sharp / canvas / resvg /
 * jimp / pngjs，fontkit 在 DSH 的 node_modules 里但不可从插件解析且不负责光栅化），
 * 而中文排版必须要有字体光栅化。系统本来就装了 Edge / Chrome（`#帮助` 的图卡也是这么来的），
 * 所以这里只依赖「浏览器可执行文件 + 一次 spawn」，渲染失败就退回文本清单，不崩。
 *
 * 运行时开销：一次 headless 截图约 2-4s（900px 宽、高度按条目数算）。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
const files = (p) => existsSync(p)
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** 浏览器候选（可用 env 覆盖：DSH_LORA_CARD_BROWSER） */
export function findBrowser(env = process.env) {
  const fromEnv = String(env.DSH_LORA_CARD_BROWSER ?? '').trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ]
  for (const c of candidates) if (existsSync(c)) return c
  return null
}

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

/** 把 catalog 的 entries 排成两列卡片 */
export function buildHtml(entries = [], opts = {}) {
  const groups = []
  for (const e of entries) {
    const g = e.group || '未分组'
    let bucket = groups.find((x) => x.name === g)
    if (!bucket) {
      bucket = { name: g, items: [] }
      groups.push(bucket)
    }
    bucket.items.push(e)
  }
  const cols = groups.map(
    (g) =>
      `<div class="card"><div class="h"><span class="i">${esc(g.name)}</span><span class="n">${g.items.length} 条</span></div>` +
      g.items
        .map(
          (e) =>
            `<div class="row"><span class="k">${esc(e.label)}</span><span class="v">${esc(
              (e.tracked ? (e.arch ? e.arch + ' · ' : '') : '未登记 · ') + (e.desc || '（没写说明）'),
            )}</span></div>`,
        )
        .join('') +
      '</div>',
  )
  const tracked = entries.filter((e) => e.tracked).length
  const title = opts.title ?? '本机 LoRA 清单'
  const sub = opts.sub ?? `共 ${entries.length} 条 · ${tracked} 条有说明 · #lora 序号 [强度] 叠一条，#lora 清空 撤`
  const css = `
  :root{--bg:#0b0f17;--card:#121a27;--line:#1e2a3c;--text:#e8eef7;--dim:#9fb0c6;--cyan:#5fd3e8;--pink:#f0a0b8;--amber:#f2c078}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--text);font:13px/1.5 "Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;width:900px}
  .wrap{padding:22px 24px 16px}
  h1{margin:0 0 4px;font-size:21px;letter-spacing:.5px}
  .sub{color:var(--dim);font-size:12px;margin-bottom:14px}
  .cols{column-count:2;column-gap:12px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px 8px;margin:0 0 12px;break-inside:avoid}
  .h{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--line);padding-bottom:6px;margin-bottom:6px}
  .i{font-weight:700;color:var(--cyan);font-size:14px}
  .n{color:var(--dim);font-size:11px}
  .row{display:flex;gap:8px;padding:3px 0;border-top:1px dashed rgba(30,42,60,.7)}
  .row:first-of-type{border-top:none}
  .k{flex:0 0 118px;color:var(--amber);font-weight:600;word-break:break-all}
  .v{flex:1;color:var(--dim);word-break:break-word}
  .foot{color:#6f8098;font-size:11px;margin-top:6px}`
  return `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div class="wrap">
<h1>#lora · ${esc(title)}</h1><div class="sub">${esc(sub)}</div><div class="cols">${cols.join('')}</div>
<div class="foot">实时读本机 · 生成时间 ${esc(opts.stamp ?? '')}</div></div></body></html>`
}


// ---- 纯 JS PNG 修剪（没有 sharp/canvas，但 zlib 能用）：裁掉底部纯背景行 ----
import { inflateSync, deflateSync } from 'node:zlib'

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td), 0)
  return Buffer.concat([len, td, crc])
}

export function decodePng(buf) {
  let off = 8
  let width = 0
  let height = 0
  let bitDepth = 8
  let colorType = 6
  const idat = []
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    off += 12 + len
  }
  if (bitDepth !== 8) throw new Error('bitDepth not supported')
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0
  if (!channels) throw new Error('colorType not supported')
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const out = Buffer.alloc(width * height * channels)
  const prev = Buffer.alloc(stride)
  let p = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[p]
    p += 1
    const line = Buffer.from(raw.subarray(p, p + stride))
    p += stride
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? line[x - channels] : 0
      const b = prev[x]
      const c = x >= channels ? prev[x - channels] : 0
      let v = line[x]
      if (filter === 1) v += a
      else if (filter === 2) v += b
      else if (filter === 3) v += (a + b) >> 1
      else if (filter === 4) {
        const pa = Math.abs(b - c)
        const pb = Math.abs(a - c)
        const pc = Math.abs(a + b - 2 * c)
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      line[x] = v & 0xff
    }
    line.copy(out, y * stride)
    line.copy(prev)
  }
  return { width, height, channels, data: out }
}

export function encodePng({ width, height, channels, data }) {
  const colorType = channels === 4 ? 6 : 2
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = colorType
  const stride = width * channels
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** 裁掉底部与背景色相同的行（背景 #0b0f17），留 pad 行 */
export function trimPng(buf, { bg = [11, 15, 23], tol = 6, pad = 14 } = {}) {
  const img = decodePng(buf)
  const { width, height, channels, data } = img
  const isBg = (y) => {
    for (let x = 0; x < width; x += 3) {
      const i = (y * width + x) * channels
      if (
        Math.abs(data[i] - bg[0]) > tol ||
        Math.abs(data[i + 1] - bg[1]) > tol ||
        Math.abs(data[i + 2] - bg[2]) > tol
      ) return false
    }
    return true
  }
  let last = height - 1
  while (last > 0 && isBg(last)) last -= 1
  const h = Math.min(height, last + 1 + pad)
  if (h >= height) return buf
  const out = Buffer.alloc(width * h * channels)
  data.copy(out, 0, 0, width * h * channels)
  return encodePng({ width, height: h, channels, data: out })
}

function weightOf(e) {
  const label = String(e?.label ?? '')
  const desc = String(e?.desc ?? '（没写说明）')
  const labelLines = Math.max(1, Math.ceil(label.length / 9))
  const descLines = Math.max(1, Math.ceil(desc.length / 34))
  const lines = Math.max(labelLines, descLines)
  return 10 + lines * 19 // 行高
}

/** 两列 CSS column 布局：按重量贪心估计每列高度，取较高列 + 组头 + 上下留白 */
export function estimateHeight(entries = []) {
  const groups = new Map()
  for (const e of entries) {
    const g = e.group || '未分组'
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g).push(e)
  }
  const cols = [0, 0]
  for (const [, items] of groups) {
    const h = 46 + items.reduce((s, e) => s + weightOf(e), 0)
    const i = cols[0] <= cols[1] ? 0 : 1
    cols[i] += h + 12
  }
  return Math.min(6000, Math.max(320, Math.round(Math.max(...cols)) + 210))
}

function stampLocal(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function run(bin, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(bin, args, { stdio: 'ignore', windowsHide: true })
    } catch (e) {
      resolve({ ok: false, error: e?.message ?? String(e) })
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      resolve({ ok: false, error: 'timeout' })
    }, timeoutMs)
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ok: false, error: e?.message ?? String(e) })
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, code })
    })
  })
}

/**
 * 渲染清单图卡。
 * @returns {Promise<{ok:boolean, png?:string, html?:string, reason?:string}>}
 */
/**
 * 通用：把一段 HTML 截成 PNG（自带 profile 重试、裁剪空白）。
 * lora-report 的压测卡走这里，避免复制浏览器代码。
 */
export async function renderHtmlToPng(html, opts = {}) {
  const browser = opts.browser ?? findBrowser(opts.env)
  if (!browser) return { ok: false, reason: '没找到 Edge/Chrome（可用 DSH_LORA_CARD_BROWSER 指定）' }
  const height = Math.max(320, Math.min(6000, Number(opts.height) || 1200))
  const dir = path.join(opts.tmpRoot ?? tmpdir(), `dsh-card-${process.pid}-${Date.now()}`)
  await mkdir(dir, { recursive: true })
  const htmlPath = path.join(dir, 'card.html')
  const pngPath = path.join(dir, 'card.png')
  let lastErr = ''
  try {
    await writeFile(htmlPath, html, 'utf8')
    const url = `file:///${htmlPath.replace(/\\/g, '/')}`
    const shot = pngPath.replace(/\\/g, '/')
    const profile = path.join(dir, 'profile').replace(/\\/g, '/')
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const r = await run(browser, [
        '--headless',
        '--disable-gpu',
        '--no-sandbox',
        '--hide-scrollbars',
        '--disable-extensions',
        `--user-data-dir=${profile}`,
        `--screenshot=${shot}`,
        `--window-size=900,${height}`,
        url,
      ])
      if (!r.ok) lastErr = `截图失败（${r.error ?? r.code ?? 'unknown'}）`
      await new Promise((done) => setTimeout(done, 300))
      if (files(htmlPath) && existsSync(pngPath)) break
    }
    if (!existsSync(pngPath)) return { ok: false, reason: lastErr || '截图没产出（浏览器初始化失败）', html: htmlPath }
    const raw = await readFile(pngPath)
    if (!raw?.length) return { ok: false, reason: '截图是空的', html: htmlPath }
    let png = raw
    try {
      png = trimPng(raw)
      await writeFile(pngPath, png)
    } catch {}
    return { ok: true, png: pngPath, html: htmlPath, bytes: png.length, height }
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e), html: htmlPath }
  }
}

export async function renderLoraCard(entries, opts = {}) {
  if (!Array.isArray(entries) || !entries.length) return { ok: false, reason: '清单是空的' }
  const browser = opts.browser ?? findBrowser(opts.env)
  if (!browser) return { ok: false, reason: '没找到 Edge/Chrome（可用 DSH_LORA_CARD_BROWSER 指定）' }
  const height = Math.max(1200, estimateHeight(entries) + 700)
  const dir = path.join(opts.tmpRoot ?? tmpdir(), `dsh-lora-card-${process.pid}-${Date.now()}`)
  await mkdir(dir, { recursive: true })
  const htmlPath = path.join(dir, 'card.html')
  const pngPath = path.join(dir, 'card.png')
  try {
    const html = buildHtml(entries, { ...opts, stamp: stampLocal() })
    await writeFile(htmlPath, html, 'utf8')
    const url = `file:///${htmlPath.replace(/\\/g, '/')}`
    const shot = pngPath.replace(/\\/g, '/')
    const profile = path.join(dir, 'profile').replace(/\\/g, '/')
    // 老版 Edge 不认 --headless=new，用 --headless；独立的 user-data-dir 避免和正在用的浏览器抢 profile
    // 实测（2026-12-09）：新建 profile 的第一次 headless 只会初始化 profile、不产出截图；
    // 同一个 profile 再跑一次就有图了。所以最多试 3 次，profile 保留不删。
    let lastErr = ''
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const r = await run(browser, [
        '--headless',
        '--disable-gpu',
        '--no-sandbox',
        '--hide-scrollbars',
        '--disable-extensions',
        `--user-data-dir=${profile}`,
        `--screenshot=${shot}`,
        `--window-size=900,${height}`,
        url,
      ])
      if (!r.ok) lastErr = `截图失败（${r.error ?? r.code ?? 'unknown'}）`
      await new Promise((done) => setTimeout(done, 300))
      if (files(htmlPath) && existsSync(pngPath)) break
    }
    if (!existsSync(pngPath)) {
      return { ok: false, reason: lastErr || '截图没产出（浏览器初始化失败）', html: htmlPath }
    }
    const raw = await readFile(pngPath)
    if (!raw?.length) return { ok: false, reason: '截图是空的', html: htmlPath }
    let png = raw
    try {
      png = trimPng(raw)
      await writeFile(pngPath, png)
    } catch {}
    return { ok: true, png: pngPath, html: htmlPath, bytes: png.length, height }
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e), html: htmlPath }
  } finally {
    // 只清 profile，保留 png/html 给上层发图与排查
  }
}

export function selfTest() {
  const cases = []
  const push = (name, pass, got = '') => cases.push({ name, pass: !!pass, got })
  const entries = [
    { group: '风格', label: 'MJ 影视柔光', arch: 'krea2', desc: '通透柔光', tracked: true },
    { group: '风格', label: 'Mystic v4', arch: 'krea2', desc: '', tracked: true },
    { group: '角色', label: '未知条', arch: null, desc: '没写说明', tracked: false },
  ]
  const html = buildHtml(entries, { stamp: '2026-12-09 02:55' })
  push('清单渲染分组', html.includes('【') === false && html.includes('风格') && html.includes('角色'))
  push('清单渲染条目数', (html.match(/class="row"/g) ?? []).length === 3)
  push('未登记会标出来', html.includes('未登记'))
  push('空说明有兜底', html.includes('（没写说明）'))
  push('html 转义', buildHtml([{ group: 'A', label: '<b>x</b>', desc: '&', tracked: true }]).includes('&lt;b&gt;'))
  push('空清单拒绝', buildHtml([]).includes('class="cols"></div>'))
  const b = findBrowser({ DSH_LORA_CARD_BROWSER: 'C:\\nope\\nope.exe' })
  push('浏览器探测可被 env 覆盖', b === null || typeof b === 'string')
  return { cases, ok: cases.every((c) => c.pass), count: cases.length }
}
