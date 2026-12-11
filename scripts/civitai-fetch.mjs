#!/usr/bin/env node
// 从 civitai.red API 拉指定的 LoRA 到 ComfyUI models/loras，落地前校验 safetensors 头。
// 用法: node scripts/civitai-fetch.mjs <ids...>   例: node scripts/civitai-fetch.mjs 2725430 2801881
import { createWriteStream, existsSync, readFileSync, unlinkSync, mkdirSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import path from 'node:path'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0 Safari/537.36'
// civitai 的 NSFW / 需登录模型的下载墙：token 只从环境变量读，不落盘、不写配置。
const TOKEN = process.env.CIVITAI_TOKEN || ''
const authHeaders = TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}
const OUT = 'D:/AI/ComfyUI/ComfyUI/ComfyUI/models/loras'
mkdirSync(OUT, { recursive: true })

function safeName (n) {
  return String(n || 'lora').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120)
}

async function modelInfo (id) {
  const r = await fetch(`https://civitai.red/api/v1/models/${id}`, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) })
  if (!r.ok) throw new Error(`model ${id} HTTP ${r.status}`)
  return r.json()
}

async function verifySafetensors (file) {
  const fh = await open(file, 'r')
  try {
    const b = Buffer.alloc(8)
    await fh.read(b, 0, 8, 0)
    const len = Number(b.readBigUInt64LE(0))
    if (!(len > 0 && len < 100 * 1024 * 1024)) return `header length ${len}`
    const jb = Buffer.alloc(len)
    await fh.read(jb, 0, len, 8)
    const meta = JSON.parse(jb.toString('utf8'))
    return Object.keys(meta).length > 0 ? null : 'empty header'
  } catch (e) { return String(e.message).slice(0, 120) } finally { await fh.close() }
}

const ids = process.argv.slice(2).map(Number).filter(Boolean)
const results = []
for (const id of ids) {
  try {
    const m = await modelInfo(id)
    const v = (m.modelVersions || [])[0]
    if (!v) throw new Error('no version')
    const f = (v.files || []).find(x => /\.safetensors$/i.test(x.name || '')) || v.files?.[0]
    if (!f?.downloadUrl) throw new Error('no downloadable safetensors')
    const base = safeName(path.basename(f.name).replace(/\.safetensors$/i, ''))
    const dest = path.join(OUT, base + '.safetensors')
    if (existsSync(dest) && (await import('node:fs')).statSync(dest).size === f.sizeKB * 1024) {
      results.push({ id, name: base, skipped: 'exists' })
      continue
    }
    const url = f.downloadUrl.replace('https://civitai.com/', 'https://civitai.red/')
    let r = await fetch(url, { headers: { 'User-Agent': UA, ...authHeaders }, redirect: 'follow', signal: AbortSignal.timeout(900000) })
    if (r.status === 403 && TOKEN) {
      r = await fetch(url + (url.includes('?') ? '&' : '?') + 'token=' + TOKEN, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(900000) })
    }
    if (!r.ok || !r.body) throw new Error(`download HTTP ${r.status}`)
    await pipeline(Readable.fromWeb(r.body), createWriteStream(dest))
    const bad = await verifySafetensors(dest)
    if (bad) { unlinkSync(dest); throw new Error('safetensors verify: ' + bad) }
    const { statSync } = await import('node:fs')
    const sz = statSync(dest).size
    results.push({ id, name: base, mb: Math.round(sz / 1048576), trig: v.trainedWords?.slice(0, 4), expectedMB: Math.round((f.sizeKB || 0) / 1024) })
    console.log(`OK ${base}.safetensors ${(sz / 1048576).toFixed(0)}MB`)
  } catch (e) {
    results.push({ id, error: String(e.message).slice(0, 160) })
    console.log(`FAIL ${id} ${e.message}`)
  }
}
console.log('\n' + JSON.stringify(results, null, 1))
