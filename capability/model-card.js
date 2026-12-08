/**
 * 底模表图卡：把 `capability/model-table.js` 的 7 行渲染成一张 PNG。
 * 复用 `capability/lora-card.js` 的浏览器探测 / 截图 / 纯 JS PNG 裁剪管线。
 */
import { spawn } from 'node:child_process'
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findBrowser, trimPng } from './lora-card.js'
import { modelRows } from './model-table.js'

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #0b0f17; }
  body {
    width: 900px; color: #e8eef7;
    font-family: "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Segoe UI", system-ui, sans-serif;
    padding: 26px 30px 22px;
  }
  h1 { font-size: 20px; margin: 0 0 2px; display: flex; align-items: center; gap: 9px; }
  h1 .dot { width: 8px; height: 8px; border-radius: 50%; background: #f2c078; box-shadow: 0 0 0 3px #3a2f1e; }
  h1 .count { font-size: 12.5px; color: #f2c078; font-weight: 600; }
  .sub { font-size: 11.5px; color: #8fa3bf; margin: 0 0 14px; }
  .card.active { border-color: #4a6a8a; box-shadow: inset 3px 0 0 #f2c078; }
  .card { background: #121a27; border: 1px solid #1e2a3c; border-radius: 12px; padding: 12px 15px; margin-bottom: 10px; }
  .head { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; }
  .name { font-size: 13.5px; font-weight: 700; color: #e8eef7; }
  .badge { font-size: 10px; padding: 1px 6px; border-radius: 999px; border: 1px solid #2a3d55; color: #9fb4cc; }
  .badge.moss { color: #5fd3e8; border-color: #24505c; }
  .badge.sdxl { color: #f0a0b8; border-color: #5c3a45; }
  .tag { margin-left: auto; font-size: 10px; color: #f2c078; background: #2a2318; border: 1px solid #4a3a20; padding: 1px 7px; border-radius: 999px; }
  .file { font-size: 10px; color: #6d8bae; margin-top: 3px; word-break: break-all; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 16px; margin-top: 8px; }
  .kv { font-size: 11.5px; line-height: 1.55; }
  .kv .k { display: inline-block; width: 62px; color: #8fa3bf; }
  .kv .v { color: #cddcee; }
  .verdict { margin-top: 7px; font-size: 11.5px; color: #cddcee; border-left: 2px solid #f2c078; padding-left: 8px; }
  .foot { font-size: 10.5px; color: #5e7594; margin-top: 12px; display: flex; justify-content: space-between; }
`

export function buildHtml(rows = modelRows(), opts = {}) {
  const rowsHtml = rows.map((r) => `
    <div class="card${r.active ? ' active' : ''}">
      <div class="head">
        <span class="name">${esc(r.name)}</span>
        <span class="badge ${r.arch === 'SDXL' ? 'sdxl' : 'moss'}">${esc(r.arch)}</span>
        <span class="badge">${esc(r.role)}</span>
        <span class="tag">${esc(r.tag)}</span>
      </div>
      <div class="file">${esc(r.file)}</div>
      <div class="grid">
        <div class="kv"><span class="k">参数</span><span class="v">${esc(r.params)}</span></div>
        <div class="kv"><span class="k">耗时</span><span class="v">${esc(r.speed)}</span></div>
        <div class="kv"><span class="k">最搭</span><span class="v">${esc(r.loras)}</span></div>
      </div>
      <div class="verdict">${esc(r.verdict)}</div>
    </div>`).join('')

  return `<!doctype html><html><head><meta charset="utf-8"><style>${CSS}</style></head><body>
  <h1><span class="dot"></span>底模表 <span class="count">${rows.length} 个 · 本机实测</span></h1>
  <p class="sub">左边亮条 = 引擎/底模的当前默认（以设置里的 engine / moss.model 为准）；「当前动漫默认」跟着 animeModel 走。说「用 <b>Dirty / SFT / BASE / MiaoMiao / JibMix / Yogi</b> 画」切换。</p>
  ${rowsHtml}
  <div class="foot"><span>发「#底模 表」出这张图；「#底模 改成 xxx」切当前底模（存进设置 draw.moss.model）</span><span>生成时间 ${esc(opts.stamp ?? '')}</span></div>
  </body></html>`
}

function run(bin, args, timeoutMs = 25000) {
  return new Promise((done) => {
    let out = ''
    let err = ''
    let settled = false
    const child = spawn(bin, args, { windowsHide: true })
    const timer = setTimeout(() => { if (!settled) { settled = true; try { child.kill() } catch {} ; done({ ok: false, error: 'timeout' }) } }, timeoutMs)
    child.stdout?.on('data', (b) => { out += String(b) })
    child.stderr?.on('data', (b) => { err += String(b) })
    child.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); done({ ok: false, error: e.message }) } })
    child.on('close', (code) => { if (!settled) { settled = true; clearTimeout(timer); done({ ok: code === 0, code, out, err }) } })
  })
}

function stampLocal(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export async function renderModelCard(rows = modelRows(), opts = {}) {
  const browser = findBrowser(opts.env ?? process.env)
  if (!browser) return { ok: false, reason: '没找到 Edge/Chrome' }
  const dir = path.join(opts.tmpRoot ?? os.tmpdir(), `dsh-model-card-${process.pid}-${Date.now()}`)
  try {
    await mkdir(dir, { recursive: true })
    const htmlPath = path.join(dir, 'card.html')
    const html = buildHtml(rows, { stamp: stampLocal() })
    await writeFile(htmlPath, html, 'utf8')
    if (!opts.browserKeep) {
      const url = 'file:///' + htmlPath.replace(/\\/g, '/')
      const shot = path.join(dir, 'card.png').replace(/\\/g, '/')
      const profile = path.join(dir, 'profile').replace(/\\/g, '/')
      const height = 300 + rows.length * 175
      let lastErr = ''
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const r = await run(browser, ['--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars', '--disable-extensions', `--user-data-dir=${profile}`, `--screenshot=${shot}`, `--window-size=900,${height}`, url])
        if (!r.ok) lastErr = `截图失败（${r.error ?? r.code ?? 'unknown'}）`
        await new Promise((done) => setTimeout(done, 300))
        if (existsSync(path.join(dir, 'card.png'))) break
      }
      const pngPath = path.join(dir, 'card.png')
      if (!existsSync(pngPath)) return { ok: false, reason: lastErr || '截图没产出', html: htmlPath }
      const raw = await readFile(pngPath)
      let png = raw
      try {
        png = trimPng(raw)
        await writeFile(pngPath, png)
      } catch {}
      return { ok: true, png: pngPath, bytes: png.length }
    }
    return { ok: true, html: htmlPath }
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) }
  }
}

export function selfTest() {
  const cases = []
  const rows = modelRows()
  const html = buildHtml(rows, { stamp: '2026-12-09 00:00' })
  cases.push({ name: 'html 含 7 个底模名', pass: rows.every((r) => html.includes(r.name)) })
  cases.push({ name: 'html 转义 < >', pass: buildHtml([{ name: '<x>', arch: 'MOSS', role: 'a', tag: 'b', params: 'p', speed: 's', loras: 'l', verdict: 'v', file: 'f' }]).includes('&lt;x&gt;') })
  cases.push({ name: '每行都有验收信息', pass: rows.every((r) => r.params && r.speed && r.verdict) })
  return { count: cases.length, ok: cases.every((c) => c.pass), cases }
}
