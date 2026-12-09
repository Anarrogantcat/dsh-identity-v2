/**
 * `#底模 压测` / `#lora 压测`：把「本机 LoRA 逐支实跑」的结论渲染成一张实时卡。
 *
 * 数据来源：assets/comfyui/lora-probe.json（2026-12-09 87 支 × 同提示词同种子 4 步实跑）。
 * 判定口径（写死，避免误读）：
 *   - 有效  秒数 > 5 且 出图与其它条不同 → 这支 lora 真的在起作用
 *   - 同图  与另一支 lora 的出图完全相同 → 底座不认（架构不符）等于没装
 *   - 秒回  ≤ 5s 命中缓存 → 同图的一种极端情况（也标红）
 * 卡是渲染图（和 `#lora 图` 同一个通用渲染器），不是文本列表。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { renderHtmlToPng } from './lora-card.js'

const DATA = fileURLToPath(new URL('../assets/comfyui/lora-probe.json', import.meta.url))

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/** 读压测数据；文件丢了就返回空（命令层会回一句人话，不抛错）。 */
export function loadProbe() {
  try {
    const raw = JSON.parse(readFileSync(DATA, 'utf8'))
    const items = Array.isArray(raw.items) ? raw.items : []
    return {
      ranAt: String(raw.ranAt ?? ''),
      prompt: String(raw.prompt ?? ''),
      params: String(raw.params ?? ''),
      items: items
        .filter((x) => x && typeof x.name === 'string')
        .map((x) => ({
          name: x.name,
          arch: String(x.arch ?? '未标注'),
          verdict: String(x.verdict ?? '有效'),
          sec: Number(x.sec) || 0,
        })),
    }
  } catch {
    return { ranAt: '', prompt: '', params: '', items: [] }
  }
}

const ARCH_ORDER = ['K2', 'MOSS', 'SD1.5', 'Z-Image', '未标注']
const ARCH_LABEL = {
  K2: 'K2 能挂',
  MOSS: 'MOSS 架构 · K2 不认',
  'SD1.5': 'SD1.5 / SDXL · K2 不认',
  'Z-Image': 'Z-Image · K2 不认',
  未标注: '未标注架构 · 按 krea2 试',
}
const BAD = new Set(['同图', '秒回', '失败'])
const shortName = (n) => n.replace(/\.safetensors$/i, '')

export function probeGroups(opts = {}) {
  const groups = new Map()
  for (const it of loadProbe().items) {
    const bad = BAD.has(it.verdict)
    if (opts.deadOnly && !bad) continue
    const key = ARCH_LABEL[it.arch] ?? ARCH_LABEL['未标注']
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(it)
  }
  return [...ARCH_ORDER.map((a) => ARCH_LABEL[a]).filter((g) => groups.has(g))].map((g) => {
    const items = groups.get(g)
    return {
      group: g,
      items: items.slice(0, 40),
      total: items.length,
      dead: items.filter((x) => BAD.has(x.verdict)).length,
    }
  })
}

/** 兼容旧的 entries 结构（自检/命令层用） */
export function probeEntries(opts = {}) {
  return probeGroups(opts).map((g) => ({
    group: g.group,
    label: `${g.total} 支${g.dead ? ` · ${g.dead} 支无效` : ' · 全部能挂'}`,
    desc: g.items.slice(0, 5).map((x) => (BAD.has(x.verdict) ? `✗ ${shortName(x.name)}` : shortName(x.name))).join('、') + (g.total > 5 ? ` 等 ${g.total} 支` : ''),
    tracked: g.dead === 0,
  }))
}

function buildHtml(groups, opts = {}) {
  const stamp = opts.stamp ?? new Date().toISOString().slice(0, 16).replace('T', ' ')
  const dead = loadProbe().items.filter((x) => BAD.has(x.verdict)).length
  const total = loadProbe().items.length
  const cards = groups
    .map((g) => {
      const rows = g.items
        .map((x) => {
          const bad = BAD.has(x.verdict)
          const tag = bad ? `<b class="bad">${esc(x.verdict)}</b>` : `<span class="ok">有效 ${x.sec ? `${x.sec}s` : ''}</span>`
          return `<li><span class="nm">${esc(shortName(x.name))}</span>${tag}</li>`
        })
        .join('\n')
      const more = g.total > g.items.length ? `<li class="more">…还有 ${g.total - g.items.length} 支</li>` : ''
      return `<section class="g${g.dead ? ' hasdead' : ''}">
  <div class="gh"><span class="gt">${esc(g.group)}</span><span class="gc">${g.total} 支${g.dead ? ` · ${g.dead} 无效` : ''}</span></div>
  <ul>${rows}${more}</ul>
</section>`
    })
    .join('\n')
  // CSS grid 是行优先两列：第 0/2/4 个落左列，第 1/3/5 个落右列（跟 CSS 完全一致地算高度）
  const colH = [0, 0]
  groups.forEach((g, i) => {
    const h = 58 + g.items.length * 19 + (g.total > g.items.length ? 18 : 0)
    colH[i % 2] += h + 10
  })
  const height = Math.round(Math.max(420, Math.min(6000, Math.max(...colH) + 200)))
  return { height, html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
:root{--bg:#0b0f17;--card:#121a27;--line:#1e2a3c;--ink:#eaf1fb;--ink2:#b7c5d8;--ink3:#8496ad;--cyan:#5fd3e8;--red:#f08a8a;--green:#8fd694;--mono:"Cascadia Mono",Consolas,monospace}
*{box-sizing:border-box;margin:0;padding:0}
body{width:900px;background:radial-gradient(900px 420px at 8% -6%,#16263c 0,transparent 60%),var(--bg);color:var(--ink);font-family:"Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;padding:20px 18px;font-size:13px}
h1{font-size:21px;font-weight:800;margin-bottom:4px}
h1 i{font-style:normal;color:var(--cyan)}
.sub{color:var(--ink3);font-size:11.5px;margin-bottom:12px}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:10px;align-items:start}
.g{background:linear-gradient(180deg,var(--card),#0e1520);border:1px solid var(--line);border-radius:11px;padding:9px 11px 7px;break-inside:avoid}
.g.hasdead{border-color:rgba(240,138,138,.45)}
.gh{display:flex;align-items:baseline;gap:8px;margin-bottom:5px}
.gt{font-size:12.5px;font-weight:700;color:var(--cyan)}
.hasdead .gt{color:var(--red)}
.gc{margin-left:auto;color:var(--ink3);font-size:10.5px;font-family:var(--mono)}
ul{list-style:none}
li{display:flex;gap:8px;font-size:11px;padding:2px 0;border-top:1px dashed rgba(38,52,74,.5)}
li:first-child{border-top:0}
.nm{color:var(--ink2);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--mono)}
.ok{color:var(--green);font-size:10.5px;white-space:nowrap}
.bad{color:var(--red);font-size:10.5px;white-space:nowrap}
.more{color:var(--ink3);font-size:10.5px}
footer{margin-top:10px;color:var(--ink3);font-size:11px}
</style></head><body>
<h1><i>#lora</i> 压测 · 逐支实跑</h1>
<div class="sub">共 ${total} 支 · 有效 ${total - dead} · 无效 ${dead}（同图/秒回）· 口径：${esc(loadProbe().prompt || '同提示词')} / ${esc(loadProbe().params || '4 步')}</div>
<div class="cols">
${cards}
</div>
<footer>有效 = 出图与其它条不同；同图/秒回 = 底座不认，等于没装 · 生成时间 ${esc(stamp)}</footer>
</body></html>` }
}

/** 渲染卡；返回 { ok, png, reason } */
export async function renderProbeCard(opts = {}) {
  const data = loadProbe()
  if (!data.items.length) return { ok: false, reason: '没有压测数据（assets/data/lora-probe.json 丢了）' }
  const groups = probeGroups(opts)
  if (!groups.length) return { ok: false, reason: '没有匹配的条目' }
  const { html, height } = buildHtml(groups, opts)
  const r = await renderHtmlToPng(html, { ...opts, height })
  return r.ok ? { ok: true, png: r.png, groups, bytes: r.bytes } : { ok: false, reason: r.reason }
}

export function selfTest() {
  const cases = []
  const data = loadProbe()
  cases.push({ name: '压测数据 87 支', pass: data.items.length === 87 })
  cases.push({ name: '分组只出 5 类架构', pass: probeGroups().every((g) => /K2 能挂|MOSS 架构|SD1\.5|Z-Image|未标注/.test(g.group)) })
  const dead = probeGroups({ deadOnly: true })
  cases.push({ name: '无效清单非空', pass: dead.length > 0 })
  cases.push({ name: '无效条数 ≥ 5', pass: data.items.filter((x) => BAD.has(x.verdict)).length >= 5 })
  return { count: cases.length, ok: cases.every((c) => c.pass), cases }
}
