/** 本地固定版式渲染：把插画嵌入 HTML（内嵌 data URI），用已有无头浏览器截图成 PNG。 */
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runHeadless } from './render-runner.js'
import { findBrowser } from './lora-card.js'

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const mimeOf = (file) => /\.jpe?g$/i.test(file) ? 'image/jpeg' : /\.webp$/i.test(file) ? 'image/webp' : 'image/png'

async function dataUri(file) {
  return `data:${mimeOf(file)};base64,${(await readFile(file)).toString('base64')}`
}

export async function buildCoverHtml({ artPath, title, author = '', width = 1024, height = 1536 }) {
  const uri = await dataUri(artPath)
  const cleanTitle = String(title ?? '').trim() || '无题'
  const cleanAuthor = String(author ?? '').trim()
  const fs = cleanTitle.length > 10 ? Math.round(width * 0.058) : cleanTitle.length > 6 ? Math.round(width * 0.069) : Math.round(width * 0.086)
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{width:${width}px;height:${height}px;overflow:hidden;background:#10131a}
  body{position:relative;font-family:"Microsoft YaHei UI","Microsoft YaHei","SimSun",serif}
  .art{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
  .top{position:absolute;left:0;top:0;right:0;height:44%;background:linear-gradient(180deg,rgba(6,10,18,.78) 0%,rgba(6,10,18,.38) 58%,transparent 100%)}
  .bottom{position:absolute;left:0;bottom:0;right:0;height:28%;background:linear-gradient(0deg,rgba(6,10,18,.88) 0%,rgba(6,10,18,.28) 72%,transparent 100%)}
  .frame{position:absolute;inset:24px;border:2px solid rgba(244,218,166,.72);border-radius:8px;box-shadow:0 0 0 6px rgba(10,14,23,.28)}
  .line{position:absolute;left:70px;top:${Math.round(height * 0.245)}px;width:110px;height:5px;background:#f0c778;border-radius:8px;box-shadow:0 0 18px rgba(240,199,120,.45)}
  .title{position:absolute;left:64px;right:64px;top:${Math.round(height * 0.082)}px;color:#fff8e8;font-size:${fs}px;line-height:1.22;font-weight:900;letter-spacing:.06em;text-shadow:0 6px 24px rgba(0,0,0,.8),0 2px 4px rgba(0,0,0,.85);word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  .sub{position:absolute;left:68px;top:${Math.round(height * 0.035)}px;color:#f0c778;font-size:${Math.round(width * 0.024)}px;letter-spacing:.4em;font-weight:700;text-shadow:0 2px 8px #000}
  .author{position:absolute;left:68px;bottom:68px;color:#fff2d8;font-size:${Math.round(width * 0.036)}px;letter-spacing:.12em;font-weight:700;text-shadow:0 3px 14px rgba(0,0,0,.9)}
  .tag{position:absolute;right:64px;bottom:72px;color:#f0c778;font-size:${Math.round(width * 0.023)}px;letter-spacing:.2em}
  </style></head><body><img class="art" src="${uri}"><div class="top"></div><div class="bottom"></div><div class="frame"></div>
  <div class="sub">LIGHT NOVEL · 轻小说</div><div class="title">${esc(cleanTitle)}</div><div class="line"></div>
  <div class="author">${esc(cleanAuthor || '著')}　著</div><div class="tag">FULL COLOR EDITION</div></body></html>`
}

export async function buildCardHtml({ artPath, name, subtitle = '', width = 1024, height = 1536 }) {
  const uri = await dataUri(artPath)
  const title = String(name ?? '').trim() || '无名角色'
  const sub = String(subtitle ?? '').trim() || 'CHARACTER COLLECTION CARD'
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{width:${width}px;height:${height}px;overflow:hidden;background:#0c1018}
  body{position:relative;font-family:"Microsoft YaHei UI","Microsoft YaHei","SimSun",serif}
  .art{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
  .shade{position:absolute;inset:0;background:linear-gradient(180deg,rgba(5,9,16,.15) 0%,transparent 30%,transparent 58%,rgba(5,9,16,.92) 100%)}
  .frame{position:absolute;inset:26px;border:7px solid #e7c779;border-radius:34px;box-shadow:0 0 0 4px #6e5324,inset 0 0 0 3px rgba(255,246,209,.55),inset 0 0 60px rgba(0,0,0,.38)}
  .corner{position:absolute;width:74px;height:74px;border:5px solid #f5df9f;transform:rotate(45deg)}
  .c1{left:-8px;top:-8px}.c2{right:-8px;top:-8px}.c3{left:-8px;bottom:-8px}.c4{right:-8px;bottom:-8px}
  .rar{position:absolute;right:68px;top:67px;color:#fff2bf;font-size:46px;font-weight:900;letter-spacing:.12em;text-shadow:0 3px 12px #000;border:2px solid rgba(255,239,170,.8);padding:2px 18px;border-radius:10px;background:rgba(22,15,5,.45)}
  .plate{position:absolute;left:66px;right:66px;bottom:70px;padding:26px 34px 22px;border-radius:20px;background:linear-gradient(180deg,rgba(18,17,25,.88),rgba(8,11,17,.94));border:2px solid rgba(240,205,122,.9);box-shadow:0 8px 30px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.11)}
  .name{color:#fff7df;font-size:${title.length > 7 ? 54 : 66}px;font-weight:900;letter-spacing:.1em;text-shadow:0 3px 14px rgba(0,0,0,.9);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .sub{margin-top:10px;color:#f0cd80;font-size:25px;letter-spacing:.16em;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  </style></head><body><img class="art" src="${uri}"><div class="shade"></div><div class="frame"></div>
  <div class="corner c1"></div><div class="corner c2"></div><div class="corner c3"></div><div class="corner c4"></div>
  <div class="rar">SSR</div><div class="plate"><div class="name">${esc(title)}</div><div class="sub">${esc(sub)}</div></div></body></html>`
}

export async function renderHtmlPng(html, { width = 1024, height = 1536, timeoutMs = 45000 } = {}) {
  const browser = findBrowser(process.env)
  if (!browser) return { ok: false, reason: '没找到 Edge/Chrome，无法本地排版' }
  const dir = path.join(os.tmpdir(), `dsh-draw-layout-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`)
  try {
    await mkdir(dir, { recursive: true })
    const htmlPath = path.join(dir, 'layout.html')
    const pngPath = path.join(dir, 'layout.png')
    await writeFile(htmlPath, html, 'utf8')
    const uri = 'file:///' + htmlPath.replace(/\\/g, '/')
    let lastErr = ''
    for (let attempt = 0; attempt < 3; attempt++) {
      const profile = path.join(dir, `profile-${attempt}`)
      try { await rm(pngPath, { force: true }) } catch {}
      const r = await runHeadless({
        bin: browser,
        args: ['--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars', '--disable-extensions',
          `--user-data-dir=${profile}`, `--screenshot=${pngPath}`, `--window-size=${width},${height}`, '--virtual-time-budget=1200', uri],
        profile, shot: pngPath, timeoutMs, waitMs: 500,
      })
      if (existsSync(pngPath)) {
        const bytes = await readFile(pngPath)
        if (bytes.length > 1000) return { ok: true, bytes }
      }
      lastErr = r?.error || '无头浏览器截图没有产出'
      await new Promise((done) => setTimeout(done, 400))
    }
    return { ok: false, reason: lastErr }
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) }
  } finally {
    try { await rm(dir, { recursive: true, force: true }) } catch { /* 可留临时目录 */ }
  }
}

export async function renderCoverPng(opts) {
  return renderHtmlPng(await buildCoverHtml(opts), { width: opts.width ?? 1024, height: opts.height ?? 1536 })
}

export async function renderCardPng(opts) {
  return renderHtmlPng(await buildCardHtml(opts), { width: opts.width ?? 1024, height: opts.height ?? 1536 })
}
