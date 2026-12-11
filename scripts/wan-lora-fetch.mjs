/**
 * 下载 Wan 2.2 I2V NSFW LoRA（civitai.red）。
 *
 *   node scripts/wan-lora-fetch.mjs [--dry]
 *
 * 需要 CIVITAI_TOKEN（NSFW 模型下载要登录态；没有就只试匿名，403 会报出来）。
 * 落盘到 D:\AI\ComfyUI\ComfyUI\ComfyUI\models\loras，并写 assets/comfyui/video-loras.json 登记表。
 */
import fs from 'node:fs'
import path from 'node:path'

const HOST = 'https://civitai.red'
const LORA_DIR = 'D:\\AI\\ComfyUI\\ComfyUI\\ComfyUI\\models\\loras'
const REG = 'assets/comfyui/video-loras.json'
const TOKEN = process.env.CIVITAI_TOKEN || ''
const dry = process.argv.includes('--dry')

// 人工挑过的视频动作 NSFW LoRA（全部 Wan Video 2.2 I2V-A14B；293MB 为主）。
// keywords 是我方中文摄入词：说了才挂，不命中就不挂，避免乱套。
const PICKS = [
  { modelId: 2070335, noise: 'high', keywords: ['乳交', '乳摇', '胸交', 'paizuri', 'titfuck'], note: 'POV 乳交' },
  { modelId: 2231076, noise: 'high', keywords: ['口交', '吃鸡巴', '含着', 'blowjob'], note: '挑逗口交' },
  { modelId: 2168276, noise: 'high', keywords: ['深喉', '深喉口交', 'deepthroat'], note: '深喉 DaSiWa' },
  { modelId: 1426284, noise: 'high', keywords: ['肛交', '走后门', 'anal'], note: '肛交' },
  { modelId: 1967237, noise: 'high', keywords: ['摸胸', '揉乳', 'breast play'], note: '胸部玩法' },
  { modelId: 2008103, noise: 'low', keywords: ['灌胀', '肚子鼓起', 'cumflation'], note: '灌胀（low 噪声）' },
  { modelId: 2448294, noise: 'high', keywords: ['炮机', '机器', 'sex machine'], note: '炮机/玩具' },
  { modelId: 2653239, noise: 'high', keywords: ['丝袜', 'stocking'], note: '丝袜性爱' },
  { modelId: 2465475, noise: 'high', keywords: ['颜射', '射脸上', 'facial'], note: '面部射（特写）' },
]

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60)
const human = (n) => { let x = 0; for (const ch of String(n)) x = (x * 31 + ch.codePointAt(0)) % 1e9; return x }

async function getJson (url) {
  const r = await fetch(url, { headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {} })
  if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`)
  return r.json()
}

async function download (url, dest) {
  const r = await fetch(url, { redirect: 'follow', headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {} })
  if (!r.ok) throw new Error(`下载 HTTP ${r.status}（${TOKEN ? 'token 失效/无权限' : '未设 CIVITAI_TOKEN，NSFW 下载需要登录'}）`)
  const buf = Buffer.from(await r.arrayBuffer())
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, buf)
  return buf.length
}

const reg = fs.existsSync(REG) ? JSON.parse(fs.readFileSync(REG, 'utf8')) : { loras: [] }
const have = new Set(reg.loras.map((x) => x.file))

for (const p of PICKS) {
  const info = await getJson(`${HOST}/api/v1/models/${p.modelId}`)
  const ver = (info.modelVersions ?? [])[0]
  const file = (ver.files ?? []).find((f) => /\.safetensors$/i.test(f.name)) ?? ver.files?.[0]
  if (!file) { console.log(`跳过 ${p.modelId}：没有 safetensors`); continue }
  const fname = `wan22_i2v_${p.noise}noise_${slug(info.name)}.safetensors`
  const entry = {
    file: fname,
    modelId: p.modelId,
    versionId: ver.id,
    name: info.name,
    version: ver.name,
    baseModel: ver.baseModel,
    noise: p.noise,
    keywords: p.keywords,
    trigger: ver.trainedWords ?? [],
    note: p.note,
    sizeMB: file.sizeKB ? Math.round(file.sizeKB / 1024) : null,
    downloadedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  }
  if (have.has(fname) || fs.existsSync(path.join(LORA_DIR, fname))) { console.log(`已有 ${fname}，登记表补一行`); if (!have.has(fname)) { reg.loras.push(entry); have.add(fname) } continue }
  if (dry) { console.log(`[dry] ${fname} <- ${file.downloadUrl} (${entry.sizeMB}MB)`); continue }
  process.stdout.write(`下载 ${fname} (${entry.sizeMB}MB) … `)
  const bytes = await download(file.downloadUrl, path.join(LORA_DIR, fname))
  console.log(`ok ${(bytes / 1048576).toFixed(0)}MB`)
  reg.loras.push(entry)
  have.add(fname)
  fs.mkdirSync(path.dirname(REG), { recursive: true })
  fs.writeFileSync(REG, JSON.stringify(reg, null, 2) + '\n')
}

if (!dry) {
  fs.mkdirSync(path.dirname(REG), { recursive: true })
  fs.writeFileSync(REG, JSON.stringify(reg, null, 2) + '\n')
  console.log(`\n登记表 ${REG}：${reg.loras.length} 条`)
}
