/**
 * 把 docs/help/*.html 渲成 assets/help/*.png（宽 900，高度按内容自动裁）。
 *
 * 为什么不直接用 `chrome --screenshot`：那个只截**视口**。每张卡的正文长短不同，
 * 视口设短了切内容、设长了底部一片空——帮助图卡是要发到群里的，两种都难看。
 * 这里用 DevTools 协议量出 scrollHeight，再按真实高度截一张完整的。
 *
 * 用法：
 *   node docs/help/render-cards.mjs                 # 全部
 *   node docs/help/render-cards.mjs draw-help       # 只渲一张（改完卡就只需这一张）
 *
 * 需要本机 Chrome/Edge；可用环境变量 CHROME_PATH 指定。
 */
import { spawn } from 'node:child_process'
import { killTree, reapStale } from '../../capability/render-runner.js'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const OUT = join(HERE, '..', '..', 'assets', 'help')
const WIDTH = 900

const CHROME = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean).find((p) => existsSync(p))
if (!CHROME) {
  console.error('没找到 Chrome/Edge；用 CHROME_PATH 指定一个再跑。')
  process.exit(1)
}

const wanted = process.argv.slice(2)
const names = wanted.length
  ? wanted
  : readdirSync(HERE).filter((f) => f.endsWith('.html')).map((f) => basename(f, '.html'))

/* ---------------- DevTools 协议（只用 WebSocket，不引依赖） ---------------- */
function cdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let seq = 0
    const pending = new Map()
    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const id = ++seq
            pending.set(id, { res, rej })
            ws.send(JSON.stringify({ id, method, params }))
          })
        },
        close() {
          try { ws.close() } catch { /* 已经断了 */ }
        },
      })
    })
    ws.addEventListener('error', () => reject(new Error(`连不上 DevTools：${wsUrl}`)))
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(ev.data) } catch { return }
      if (!msg.id || !pending.has(msg.id)) return
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(`${msg.error.message ?? 'CDP error'}`))
      else res(msg.result)
    })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFile(p, timeoutMs = 20_000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (existsSync(p)) return
    await sleep(60)
  }
  throw new Error(`等不到 ${p}（Chrome 没起来？）`)
}

async function waitReady(client) {
  const t0 = Date.now()
  for (;;) {
    const r = await client.send('Runtime.evaluate', {
      expression: 'document.readyState',
      returnByValue: true,
    })
    if (r?.result?.value === 'complete') return
    if (Date.now() - t0 > 15_000) throw new Error('页面 15s 内没加载完')
    await sleep(50)
  }
}

/* ---------------- 主流程 ---------------- */
const profile = mkdtempSync(join(tmpdir(), 'dsh-help-cards-'))
const chrome = spawn(CHROME, [
  '--headless=new',
  '--remote-debugging-port=0',
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--hide-scrollbars',
  '--force-device-scale-factor=1',
  'about:blank',
], { stdio: 'ignore', windowsHide: true })

let client = null
let failed = false
try {
  const portFile = join(profile, 'DevToolsActivePort')
  await waitFile(portFile)
  const port = (await readFile(portFile, 'utf8')).split('\n')[0].trim()

  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!page) throw new Error('Chrome 里没有可用的 page target')

  client = await cdp(page.webSocketDebuggerUrl)
  await client.send('Page.enable')
  await client.send('Runtime.enable')

  for (const name of names) {
    const html = join(HERE, `${name}.html`)
    if (!existsSync(html)) throw new Error(`没有 ${html}`)

    await client.send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH,
      // 视口故意开小：`documentElement.scrollHeight` 会把「视口高度」也算进去，
      // 视口一高就截出一大片空白。正文高度看 body 自己的盒。
      height: 400,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await client.send('Page.navigate', { url: pathToFileURL(html).href })
    await waitReady(client)
    // 等字体/渐变安定一下，不然第一帧的字形宽度会差一点
    await sleep(250)

    const m = await client.send('Runtime.evaluate', {
      expression: 'Math.max(document.body.getBoundingClientRect().height, document.body.scrollHeight)',
      returnByValue: true,
    })
    const height = Math.max(400, Math.ceil(Number(m?.result?.value) || 0))
    const shot = await client.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: WIDTH, height, scale: 1 },
    })
    const png = join(OUT, `${name}.png`)
    writeFileSync(png, Buffer.from(shot.data, 'base64'))
    console.log(`wrote ${png} (${WIDTH}x${height})`)
  }
} catch (err) {
  failed = true
  console.error(`[render-cards] ${err?.message ?? err}`)
} finally {
  try { client?.close() } catch { /* 无所谓 */ }
  // 只 kill 父进程会留下 renderer/GPU 子进程（2026-12-09 事故就是它们堆到 421 个），
  // 必须杀整棵树，再扫一遍同 profile 残留。
  killTree(chrome.pid)
  reapStale(profile)
  await sleep(300)
  try { rmSync(profile, { recursive: true, force: true }) } catch { /* 被占用就算了 */ }
}
process.exit(failed ? 1 : 0)
