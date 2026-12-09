/**
 * 单条指令帮助卡：`#帮助 <任意指令>` 的通用渲染器。
 *
 * 为什么要有它：`assets/help/*.png` 只覆盖 6 个主题；其余 30 条指令以前只能回一行文本。
 * 这里按 COMMANDS 里的一条动态渲一张小卡（零新增静态图），任何指令名/别名都能出卡，
 * 失败时命令层自动退回文本，不影响可用性。
 */
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runHeadless } from './render-runner.js'
import { findBrowser, trimPng } from './lora-card.js'

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #0b0f17; }
  body {
    width: 720px; color: #e8eef7;
    font-family: "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Segoe UI", system-ui, sans-serif;
    padding: 26px 30px 22px;
  }
  h1 { font-size: 19px; margin: 0 0 3px; display: flex; align-items: center; gap: 9px; }
  h1 .dot { width: 8px; height: 8px; border-radius: 50%; background: #f2c078; box-shadow: 0 0 0 3px #3a2f1e; }
  h1 .cmd { color: #f2c078; }
  .sub { font-size: 11.5px; color: #8fa3bf; margin: 0 0 16px; line-height: 1.5; }
  .card { background: #121a27; border: 1px solid #1e2a3c; border-radius: 12px; padding: 16px 18px 15px; }
  .head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .name { font-size: 22px; font-weight: 700; letter-spacing: .5px; }
  .alias { font-size: 11px; color: #9fb4cc; }
  .badge { font-size: 10.5px; padding: 1px 7px; border-radius: 999px; border: 1px solid #2a3d55; color: #9fb4cc; }
  .usage {
    margin: 14px 0 10px; padding: 11px 13px; border-radius: 9px;
    background: #0c131d; border: 1px solid #1c2a3d;
    font-family: "Cascadia Code", "Consolas", monospace; font-size: 15px; color: #9fe0b0;
    word-break: break-all;
  }
  .desc { font-size: 14px; line-height: 1.75; color: #cddcee; }
  .foot { font-size: 10.5px; color: #5e7594; margin-top: 14px; display: flex; justify-content: space-between; gap: 12px; }
`

export function buildHtml(cmd = {}, opts = {}) {
  const alias = (cmd.alias ?? []).filter(Boolean)
  const aliasHtml = alias.length ? `<span class="alias">别名：</span>${alias.map((a) => `<span class="badge">${esc(a)}</span>`).join('')}` : ''
  return `<!doctype html><html><head><meta charset="utf-8"><style>${CSS}</style></head><body>
  <h1><span class="dot"></span>指令帮助 · <span class="cmd">${esc(cmd.name)}</span></h1>
  <p class="sub">发「#帮助」看全部指令；发「#帮助 画 / 记忆 / 人设 / 状态 / lora」看主题图卡；发「#帮助 底模」看底模表。</p>
  <div class="card">
    <div class="head"><span class="name">${esc(cmd.name)}</span>${aliasHtml}</div>
    <div class="usage">${esc(cmd.usage ?? `#${cmd.name}`)}</div>
    <div class="desc">${esc(cmd.desc ?? '')}</div>
  </div>
  <div class="foot"><span>这是自动生成的指令卡，指令说明改了它跟着变</span><span>生成时间 ${esc(opts.stamp ?? '')}</span></div>
  </body></html>`
}

function run(bin, args, timeoutMs = 25000) {
  const profile = (args.find((a) => a.startsWith('--user-data-dir=')) ?? '').replace('--user-data-dir=', '')
  const shot = (args.find((a) => a.startsWith('--screenshot=')) ?? '').replace('--screenshot=', '')
  return runHeadless({ bin, args, profile, shot: shot || undefined, timeoutMs })
}

function stampLocal(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export async function renderCommandCard(cmd = {}, opts = {}) {
  if (!cmd?.name) return { ok: false, reason: '没有指令名' }
  const browser = findBrowser(opts.env ?? process.env)
  if (!browser) return { ok: false, reason: '没找到 Edge/Chrome' }
  const dir = path.join(opts.tmpRoot ?? os.tmpdir(), `dsh-help-card-${process.pid}-${Date.now()}`)
  try {
    await mkdir(dir, { recursive: true })
    const htmlPath = path.join(dir, 'card.html')
    const html = buildHtml(cmd, { stamp: stampLocal() })
    await writeFile(htmlPath, html, 'utf8')
    if (!opts.browserKeep) {
      const url = 'file:///' + htmlPath.replace(/\\/g, '/')
      const shot = path.join(dir, 'card.png').replace(/\\/g, '/')
      const profile = path.join(dir, 'profile').replace(/\\/g, '/')
      let lastErr = ''
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const r = await run(browser, ['--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars', '--disable-extensions', `--user-data-dir=${profile}`, `--screenshot=${shot}`, '--window-size=720,420', url])
        if (!r.ok) lastErr = `截图失败（${r.error ?? r.code ?? 'unknown'}）`
        await new Promise((done) => setTimeout(done, 300))
        if (existsSync(path.join(dir, 'card.png'))) break
      }
      const pngPath = path.join(dir, 'card.png')
      if (!existsSync(pngPath)) return { ok: false, reason: lastErr || '截图没产出' }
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
  const cmd = { name: '记得', alias: ['remember'], usage: '#记得 <内容>', desc: '让她记一件事' }
  const html = buildHtml(cmd, { stamp: '2026-12-10 00:00' })
  cases.push({ name: 'html 含指令名/用法/说明', pass: html.includes('记得') && html.includes('#记得 &lt;内容&gt;') && html.includes('让她记一件事') })
  cases.push({ name: '别名单列 badge', pass: html.includes('remember') && html.includes('别名') })
  cases.push({ name: 'html 转义 < >', pass: buildHtml({ name: '<x>', usage: '#<x>', desc: '<y>' }).includes('&lt;x&gt;') })
  cases.push({ name: '没别名时不渲染别名行', pass: buildHtml({ name: '状态', usage: '#状态', desc: '看状态' }).includes('别名') === false })
  return { count: cases.length, ok: cases.every((c) => c.pass), cases }
}
