import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { draw } from '../capability/draw.js'

const S = 'http://127.0.0.1:8188'
const info = await (await fetch(`${S}/object_info`)).json()
const all = info?.LoraLoaderModelOnly?.input?.required?.lora_name?.[0] ?? []
const outDir = '.tmp/probe-out/lora-sheet'
fs.mkdirSync(outDir, { recursive: true })

const PROMPT = '一位少女站在窗前，自然光，写实照片，皮肤质感细腻'
const base = JSON.parse(fs.readFileSync(`${os.homedir()}/.dsh/storages/dsh-identity-v2/config.json`, 'utf8'))
const cfg0 = base

const results = []
for (const [i, name] of all.entries()) {
  const cfg = structuredClone(cfg0)
  cfg.draw = {
    ...cfg.draw,
    steps: 4,
    quality: [],
    disableLoras: ['RealisticSnapshotKrea2V2.safetensors'],
    banned: [],
    loras: { defaults: [{ name, strength: 0.8 }], maxTotal: 7 },
    engine: 'krea2',
    animeModel: 'redmix',
  }
  const t0 = Date.now()
  const r = await draw({ text: PROMPT, scene: 'web', userKey: 'owner', cfg, width: 832, height: 1216, seed: 20261214 })
  const sec = Math.round((Date.now() - t0) / 1000)
  const file = `${outDir}/${String(i).padStart(2, '0')}.png`
  if (r.ok) fs.writeFileSync(file, r.data.bytes)
  else fs.writeFileSync(file, '')
  results.push({ name, ok: r.ok, sec, code: r.code ?? '', file })
  console.log(`${String(i).padStart(2, '0')} ${r.ok ? 'ok ' : 'ERR'} ${sec}s ${name}`)
}
fs.writeFileSync(`${outDir}/results.json`, JSON.stringify(results, null, 2))
console.log('DONE', results.filter((r) => r.ok).length, '/', results.length)
