// 一次性探针：从 civitai.red API 盘点「类目缺口」的候选 LoRA（只列清单，不下载）。
// 用法：node scripts/civitai-probe.mjs            # 打全部类目
//       node scripts/civitai-probe.mjs pose       # 只打某个类目
// 依赖：Node 内置 https
//
// 踩过的坑（2026-12-11 实测）：
// 1) baseModel 枚举必须是 API 认的名字：'Krea 2' / 'Qwen' / 'Qwen 2.1'；'Qwen Image'→0 条。
// 2) civitai 的 query 是名字+描述+标签的模糊匹配，按 Most Downloaded 排会把泛化画质 LoRA 顶上来，
//    所以每条检索都带 must 正则做二次过滤（命中 name 或 trainedWords 才算）。
// 3) 匿名访问默认不出 NSFW；要 NSFW 必须显式 nsfw=true。model.nsfw 字段不可靠，
//    用 model.nsfwLevel 位标志判级：1=PG 2=PG13 4=R 8=X 16=XXX 32=Blocked。
import https from 'node:https'
import fs from 'node:fs'

const BASE = 'https://civitai.red'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) deepseek-harness-probe'

const PLAN = {
  pose: [
    { query: 'dynamic pose', baseModel: 'Krea 2', must: /pose/i },
    { query: 'pose slider', baseModel: 'Krea 2', must: /pose/i },
    { query: 'hand gesture', baseModel: 'Krea 2', must: /hand|gesture/i },
    { query: 'sitting pose', baseModel: 'Krea 2', must: /pose|sitting/i },
  ],
  clothing: [
    { query: 'hanfu', baseModel: 'Krea 2', must: /hanfu|漢服|汉服/i },
    { query: 'qipao cheongsam', baseModel: 'Krea 2', must: /qipao|cheongsam|旗袍/i },
    { query: 'school uniform', baseModel: 'Krea 2', must: /uniform|seifuku|serafuku/i },
    { query: 'wedding dress', baseModel: 'Krea 2', must: /wedding/i },
    { query: 'swimsuit bikini', baseModel: 'Krea 2', must: /swimsuit|bikini/i },
    { query: 'suit office lady', baseModel: 'Krea 2', must: /suit|office/i },
  ],
  material: [
    { query: 'texture', baseModel: 'Krea 2', must: /texture/i },
    { query: 'metal', baseModel: 'Krea 2', must: /metal/i },
    { query: 'glass', baseModel: 'Krea 2', must: /glass/i },
    { query: 'leather', baseModel: 'Krea 2', must: /leather/i },
    { query: 'silk fabric', baseModel: 'Krea 2', must: /silk|fabric/i },
  ],
  lighting: [
    { query: 'lighting', baseModel: 'Krea 2', must: /light/i },
    { query: 'backlight rim light', baseModel: 'Krea 2', must: /light/i },
    { query: 'neon', baseModel: 'Krea 2', must: /neon/i },
    { query: 'studio light', baseModel: 'Krea 2', must: /light|studio/i },
  ],
  style: [
    { query: 'oil painting', baseModel: 'Krea 2', must: /oil|painting/i },
    { query: 'watercolor', baseModel: 'Krea 2', must: /watercolou?r/i },
    { query: 'ink wash sumi-e', baseModel: 'Krea 2', must: /ink|sumi/i },
    { query: 'cyberpunk', baseModel: 'Krea 2', must: /cyberpunk/i },
    { query: 'vintage film photo', baseModel: 'Krea 2', must: /vintage|film/i },
  ],
  text: [
    { query: 'text', baseModel: 'Qwen 2.1', must: /text|font|typo|字/i },
    { query: 'poster', baseModel: 'Qwen 2.1', must: /poster|排版/i },
    { query: 'typography', baseModel: 'Krea 2', must: /typo|font|text/i },
  ],
  nsfw: [
    { query: 'sex positions', baseModel: 'Krea 2', must: /sex|position/i, nsfw: true },
    { query: 'nude', baseModel: 'Krea 2', must: /nude|naked/i, nsfw: true },
    { query: 'pussy', baseModel: 'Krea 2', must: /pussy|porn/i, nsfw: true },
  ],
}

function get(path) {
  return new Promise((resolve, reject) => {
    const req = https.get(BASE + path, { headers: { 'User-Agent': UA, Accept: 'application/json' } }, (r) => {
      let d = ''
      r.on('data', (c) => (d += c))
      r.on('end', () => resolve({ status: r.statusCode, body: d }))
    })
    req.on('error', reject)
    req.setTimeout(30000, () => req.destroy(new Error('timeout ' + path)))
  })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fmtGB(kb) {
  const n = Number(kb) || 0
  return n > 1024 * 1024 ? (n / 1024 / 1024).toFixed(2) + 'G' : n > 1024 ? (n / 1024).toFixed(0) + 'M' : n + 'K'
}
function levelOf(n) {
  const v = Number(n) || 0
  if (v >= 16) return 'XXX'
  if (v >= 8) return 'X'
  if (v >= 4) return 'R'
  if (v >= 2) return 'PG13'
  return 'PG'
}

async function search({ query, baseModel, must, nsfw }, perQuery = 12) {
  const qs = new URLSearchParams({
    query,
    types: 'LORA',
    limit: String(perQuery),
    sort: 'Most Downloaded',
    period: 'AllTime',
  })
  if (baseModel) qs.set('baseModels', baseModel)
  if (nsfw) qs.set('nsfw', 'true')
  const { status, body } = await get('/api/v1/models?' + qs.toString())
  if (status !== 200) return []
  let j
  try {
    j = JSON.parse(body)
  } catch {
    return []
  }
  return (j.items ?? [])
    .filter((m) => {
      if (!must) return true
      const v = m.modelVersions?.[0] ?? {}
      const hay = `${m.name} ${(v.trainedWords ?? []).join(' ')}`
      return must.test(hay)
    })
    .map((m) => {
      const v = m.modelVersions?.[0] ?? {}
      const f = v.files?.find((x) => /\.safetensors$/i.test(x.name ?? '')) ?? v.files?.[0] ?? {}
      const url = String(f.downloadUrl ?? '')
      return {
        id: m.id,
        name: m.name,
        base: v.baseModel ?? '',
        ver: v.name ?? '',
        words: (v.trainedWords ?? []).slice(0, 6).join(' | '),
        size: fmtGB(f.sizeKB),
        token: /[?&]token=/.test(url) || f.requiresAuth === true ? '需token' : '公开',
        level: levelOf(m.nsfwLevel),
        downloads: m.stats?.downloadCount ?? 0,
        link: `${BASE}/models/${m.id}`,
      }
    })
}

const only = process.argv[2]
const cats = only ? [only] : Object.keys(PLAN)
if (only && !PLAN[only]) {
  console.log('未知类目', only, '可选:', Object.keys(PLAN).join(', '))
  process.exit(1)
}
let out = {}
const OUT = '.dsh-scratch/civitai-gap-candidates.json'
if (only && fs.existsSync(OUT)) {
  try {
    out = JSON.parse(fs.readFileSync(OUT, 'utf8'))
  } catch {
    out = {}
  }
}
for (const cat of cats) {
  const seen = new Set()
  const rows = []
  for (const spec of PLAN[cat]) {
    for (const r of await search(spec)) {
      if (seen.has(r.id)) continue
      seen.add(r.id)
      r.matched = spec.query
      rows.push(r)
    }
    await sleep(350)
  }
  rows.sort((a, b) => b.downloads - a.downloads)
  out[cat] = rows.slice(0, 10)
  console.log(`\n=== ${cat} (${out[cat].length}) ===`)
  for (const r of out[cat]) {
    console.log(
      `[${r.level}] ${r.name} (${r.base} / ${r.ver}) ${r.size} ${r.token} dl=${r.downloads}\n    words: ${r.words || '—'}\n    ${r.link}`,
    )
  }
}

fs.mkdirSync('.dsh-scratch', { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(out, null, 2))
console.log('\n写入 ' + OUT)
