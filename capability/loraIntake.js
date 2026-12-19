/**
 * v2 本地 LoRA Intake（确定性，不调用 LLM、不读 API key）。
 *
 * 文件放进 ComfyUI 的 models/loras 后：
 *   扫描目录 → 读 safetensors 头/哈希 → 按 metadata 识别 engine/subBase/角色/触发词
 *   → 与内置 notes 合并 → 写本地 overlay（data/loras.local.json）→ 待验收
 * 只有 #lora 采用 后 tested:true 才进自动路由；手动 #lora 在架构通过时可直接试用。
 *
 * 网络补全（Civitai by-hash）是可选的，不参与本地登记是否成功。
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readFile, readdir, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dataPath, readJson } from '../core/infra/store.js'
import { updateJson } from '../core/infra/writequeue.js'

export const INTAKE_VERSION = 1
const NOTES_PATH = fileURLToPath(new URL('../assets/comfyui/lora-notes.json', import.meta.url))
const MAX_HEADER = 64 * 1024 * 1024

export function defaultLoraDir() {
  return String(process.env.IDENTITY_V2_LORA_DIR || 'D:/AI/ComfyUI/ComfyUI/ComfyUI/models/loras')
}

export function localLoraPath() {
  return dataPath('loras.local.json')
}

export async function readLocalLoraBook() {
  const file = localLoraPath()
  const r = await readJson(file, null)
  const data = r?.data && typeof r.data === 'object' && !Array.isArray(r.data) ? r.data : null
  return {
    version: Number(data?.version) || INTAKE_VERSION,
    items: data?.items && typeof data.items === 'object' && !Array.isArray(data.items) ? data.items : {},
    corrupt: r?.corrupt === true,
  }
}

export async function updateLocalLoraBook(mutator) {
  const file = localLoraPath()
  await updateJson(file, (raw) => {
    const cur = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw
      : { version: INTAKE_VERSION, items: {} }
    if (!cur.items || typeof cur.items !== 'object' || Array.isArray(cur.items)) cur.items = {}
    const next = typeof mutator === 'function' ? mutator(cur) : cur
    return next === undefined ? cur : { version: INTAKE_VERSION, items: cur.items || {}, ...next }
  }, { version: INTAKE_VERSION, items: {} })
  return readLocalLoraBook()
}

/** 读 safetensors 头（只读首部，不加载权重）。 */
export async function parseSafetensorsHeader(file) {
  let fh
  try {
    fh = await open(file, 'r')
    const lenBuf = Buffer.alloc(8)
    const r0 = await fh.read(lenBuf, 0, 8, 0)
    if (r0.bytesRead < 8) return { ok: false, error: '文件太短，不是 safetensors' }
    let len = 0n
    try { len = lenBuf.readBigUInt64LE(0) } catch { return { ok: false, error: 'header 长度读不到' } }
    if (len <= 0n || len > BigInt(MAX_HEADER)) return { ok: false, error: `header 长度异常：${len}` }
    const n = Number(len)
    const hb = Buffer.alloc(n)
    const r = await fh.read(hb, 0, n, 8)
    if (r.bytesRead < n) return { ok: false, error: 'safetensors header 不完整' }
    let head
    try { head = JSON.parse(hb.toString('utf8')) } catch { return { ok: false, error: 'safetensors header JSON 损坏' } }
    const metadata = head && typeof head.__metadata__ === 'object' && head.__metadata__ ? head.__metadata__ : {}
    const keys = Object.keys(head || {}).filter((k) => k !== '__metadata__')
    return { ok: true, metadata, keys, keyCount: keys.length }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) }
  } finally {
    try { await fh?.close() } catch { /* ignore */ }
  }
}

export async function sha256File(file) {
  return await new Promise((resolve, reject) => {
    const h = createHash('sha256')
    const s = createReadStream(file)
    s.on('data', (d) => h.update(d))
    s.on('error', reject)
    s.on('end', () => resolve(h.digest('hex')))
  })
}

function triggersFromMetadata(md = {}) {
  const out = []
  const seen = new Set()
  const add = (x) => {
    const s = String(x ?? '').trim()
    if (!s || s === '[object Object]') return
    // 训练 tag 常见 "@trigger" 或 "1_@trigger"；只收明显触发词，不把所有 caption 当触发词
    const m = s.match(/@[^\s,，]+/g)
    if (m) for (const t of m) if (!seen.has(t)) { seen.add(t); out.push(t) }
  }
  const addObj = (v) => {
    if (typeof v === 'string') { add(v); return }
    if (v && typeof v === 'object') {
      for (const [k, vv] of Object.entries(v)) { add(k); addObj(vv) }
    }
  }
  try { addObj(JSON.parse(String(md.ss_tag_frequency ?? '{}'))) } catch { /* ignore */ }
  for (const w of [].concat(md.trainedWords || md.trained_words || [])) add(w)
  return out
}

function normalizeTrim(v) { return String(v ?? '').trim() }

/** 按 safetensors 元数据做硬分类（未知就返回 unknown，绝不猜）。 */
export function classifyLoraMetadata(filename = '', metadata = {}, civitai = null) {
  const md = metadata && typeof metadata === 'object' ? metadata : {}
  const name = String(filename || '')
  const archRaw = [md['modelspec.architecture'], md.ss_base_model_version, md.base, md.ss_sd_model_name].filter(Boolean).join(' | ')
  let engine = ''
  if (/moss[\s_/-]*image|moss\/lora|moss_image|moss-image|openmoss|flux2/i.test(archRaw)) engine = 'moss'
  else if (/krea\s*2|krea2/i.test(archRaw)) engine = 'krea2'
  else if (/z[_\s-]?image/i.test(archRaw)) engine = 'zimage'
  const stepsNum = Number(md.steps ?? md.ss_steps ?? 0)
  const isDistill = /edmd|ladd|distill/i.test(`${md.method || ''} ${md.software || ''}`) ||
    /(?:^|[_-])4step|4-step|_4step/i.test(name) || stepsNum === 4
  const role = isDistill ? 'accel' :
    /pussy|nsfw|nude/i.test(name) ? 'nsfw_body' :
    /(?:slider|slider|control|color_depth)/i.test(name) ? 'utility' : 'unknown'
  let subBase = ''
  if (engine === 'moss') {
    if (/moss-image-sft|moss[_-]?sft|sft[_-]?distill/i.test(`${archRaw} ${name}`)) subBase = 'sft'
    else if (/moss-image-base|moss[_-]?base|base[_-]?distill/i.test(`${archRaw} ${name}`)) subBase = 'base'
  }
  const triggers = civitai?.trainedWords?.length ? civitai.trainedWords.map(normalizeTrim).filter(Boolean) : triggersFromMetadata(md)
  const sigmas = normalizeTrim(md.sigmas)
  const scheduler = role === 'accel' ? 'normal' : ''
  return {
    engine,
    subBase,
    role,
    triggers: [...new Set(triggers)],
    helperPrompts: [],
    suggestedStrength: role === 'accel' ? 1.0 : role === 'nsfw_body' ? 0.8 : null,
    steps: stepsNum || (role === 'accel' ? 4 : null),
    sigmas: sigmas || null,
    scheduler,
    noAccel: role === 'accel' ? false : null,
    method: normalizeTrim(md.method),
    baseModel: normalizeTrim(md.base || md.ss_base_model_version || ''),
    source: civitai?.url || null,
    confidence: engine && role !== 'unknown' ? 'metadata' : engine ? 'metadata-engine-only' : 'unknown',
  }
}

async function readBuiltinNotes() {
  try {
    const raw = JSON.parse(await readFile(NOTES_PATH, 'utf8'))
    return Array.isArray(raw) ? raw : []
  } catch { return [] }
}

/** 扫描 LoRA 目录；幂等；只更新 overlay，不加载模型、不写 notes。 */
export async function scanLoras(opts = {}) {
  const dir = String(opts.dir || opts.loraDir || defaultLoraDir())
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  let names = []
  try {
    names = (await readdir(dir)).filter((x) => /\.safetensors$/i.test(x))
    if (Array.isArray(opts.names) && opts.names.length) {
      const only = new Set(opts.names.map(String))
      names = names.filter((x) => only.has(x))
    }
  } catch (err) {
    return { ok: false, error: `读不到 LoRA 目录：${err?.message ?? err}`, dir, total: 0 }
  }
  const notes = await readBuiltinNotes()
  const noteMap = new Map(notes.map((n) => [String(n.name), n]))
  const book = await readLocalLoraBook()
  const nextItems = { ...book.items }
  const stats = { added: 0, changed: 0, removed: 0, unchanged: 0, errors: 0, pending: 0 }

  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    const file = `${dir.replace(/[\\/]+$/, '')}/${name}`
    let st
    try { st = await stat(file) } catch { stats.errors++; continue }
    const old = nextItems[name]
    if (old && old.size === st.size && old.mtimeMs && Math.abs(Number(old.mtimeMs) - st.mtimeMs) < 2 && old.sha256) {
      // 文件没变，不重新哈希；按现有状态统计
      stats.unchanged++
      if (old.status === 'pending') stats.pending++
      continue
    }
    let header, sha
    try {
      header = await parseSafetensorsHeader(file)
      sha = await sha256File(file)
    } catch (err) { log(`[lora] ${name}: ${err?.message ?? err}`); stats.errors++; continue }
    if (!header.ok) { log(`[lora] ${name}: ${header.error}`); stats.errors++; continue }
    const note = noteMap.get(name) || {}
    const hard = classifyLoraMetadata(name, header.metadata)
    // notes 是本地人工/公开来源知识（触发词/角色/noAccel）；metadata 的硬架构优先。
    const engine = hard.engine || String(note.arch || '').toLowerCase()
    const role = hard.role !== 'unknown' ? hard.role : String(note.role || 'unknown')
    const prevSha = old?.sha256
    const same = prevSha && prevSha === sha
    const status = same ? (old?.status || 'pending') : 'pending'
    const item = {
      name,
      file,
      engine,
      subBase: hard.subBase || String(note.subBase || ''),
      role,
      // 笔记里的 triggers 是经过 Civitai/作者说明确认的完整触发词（可含空格，如 @painterly cine）；
      // 有就用它，避免 metadata 的 tag 频率把长触发词切碎。
      triggers: Array.isArray(note.triggers) && note.triggers.length
        ? [...new Set(note.triggers.map(String))]
        : [...new Set(hard.triggers || [])],
      helperPrompts: Array.isArray(note.helperPrompts) ? note.helperPrompts : [],
      suggestedStrength: Number.isFinite(Number(note.suggestedStrength)) && note.suggestedStrength !== null && note.suggestedStrength !== ''
        ? Number(note.suggestedStrength)
        : hard.suggestedStrength,
      steps: hard.steps ?? (Number.isFinite(Number(note.steps)) ? Number(note.steps) : null),
      sigmas: hard.sigmas || null,
      scheduler: hard.scheduler || (note.scheduler || ''),
      noAccel: typeof note.noAccel === 'boolean' ? note.noAccel : hard.noAccel,
      baseModel: hard.baseModel || '',
      fileSize: st.size,
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256: sha,
      status,
      tested: status === 'tested',
      adoptedAt: same ? old?.adoptedAt ?? null : null,
      rejectedAt: same ? old?.rejectedAt ?? null : null,
      ab: same ? old?.ab ?? null : null,
      source: hard.source || old?.source || null,
      scannedAt: new Date().toISOString(),
      confidence: hard.confidence,
      metadata: {
        keys: header.keyCount,
        architecture: header.metadata['modelspec.architecture'] || '',
        ssBase: header.metadata.ss_base_model_version || '',
        base: header.metadata.base || '',
        method: header.metadata.method || '',
      },
    }
    nextItems[name] = item
    if (!old) stats.added++
    else if (!same) stats.changed++
    else stats.unchanged++
    if (status === 'pending') stats.pending++
    log(`[lora] ${name}: ${engine || '?'}/${item.subBase || '-'}/${role} → ${status}`)
  }
  // 整目录扫描时，已从硬盘删掉的 LoRA 也要从本地登记表移除；否则面板/#lora 会永远挂着旧条目。
  // 指定 names 的子集扫描（补测/面板局部刷新）不能顺手删别的未扫文件。
  if (!Array.isArray(opts.names) || opts.names.length === 0) {
    const present = new Set(names)
    for (const stale of Object.keys(nextItems)) {
      if (!present.has(stale)) { delete nextItems[stale]; stats.removed++ }
    }
  }
  try {
    await updateJson(localLoraPath(), (raw) => {
      const cur = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { version: INTAKE_VERSION, items: {} }
      return { version: INTAKE_VERSION, items: nextItems }
    }, { version: INTAKE_VERSION, items: {} })
  } catch (err) {
    return { ok: false, error: `写本地 LoRA 登记失败：${err?.message ?? err}`, dir, total: names.length }
  }
  return { ok: true, dir, total: names.length, ...stats, items: nextItems }
}

/** 修改 overlay 中某条的状态：adopt → tested；reject → rejected；否则恢复 pending。 */
export async function setLoraStatus(name, status) {
  const s = String(status || '').toLowerCase()
  if (!['pending', 'tested', 'rejected'].includes(s)) return { ok: false, error: '未知状态' }
  let changed = null
  try {
    await updateJson(localLoraPath(), (raw) => {
      const cur = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { version: INTAKE_VERSION, items: {} }
      if (!cur.items || typeof cur.items !== 'object') cur.items = {}
      const it = cur.items[name]
      if (!it) return undefined
      it.status = s
      it.tested = s === 'tested'
      if (s === 'tested') { it.adoptedAt = new Date().toISOString(); it.rejectedAt = null }
      else if (s === 'rejected') { it.rejectedAt = new Date().toISOString() }
      changed = { ...it }
      return { version: INTAKE_VERSION, items: cur.items }
    }, { version: INTAKE_VERSION, items: {} })
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) }
  }
  if (!changed) return { ok: false, error: '这条还没扫描登记，先发 #lora 扫描' }
  return { ok: true, item: changed }
}

/** 记录一次本地 A/B 证据（不自动等于 tested；仍需主人 #lora 采用）。 */
export async function setLoraAb(name, evidence) {
  let saved = null
  await updateJson(localLoraPath(), (raw) => {
    const cur = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { version: INTAKE_VERSION, items: {} }
    const it = cur.items?.[name]
    if (!it) return undefined
    it.ab = { ...evidence, at: new Date().toISOString() }
    saved = { ...it }
    return { version: INTAKE_VERSION, items: cur.items }
  }, { version: INTAKE_VERSION, items: {} })
  return saved ? { ok: true, item: saved } : { ok: false, error: '这条还没扫描登记' }
}

/** 可选：按 SHA-256 从 Civitai 公开 API 补全触发词/说明（不需要 key；失败不影响本地登记）。 */
export async function enrichLoraFromCivitai(name, opts = {}) {
  const book = await readLocalLoraBook()
  const it = book.items?.[name]
  if (!it?.sha256) return { ok: false, error: '先扫描/hash 这条 LoRA' }
  const base = String(opts.baseUrl || 'https://civitai.com').replace(/\/+$/, '')
  try {
    const res = await fetch(`${base}/api/v1/model-versions/by-hash/${it.sha256}`, {
      headers: { 'User-Agent': 'dsh-identity-v2-lora-intake/1.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(Number(opts.timeoutMs) || 15000),
    })
    if (!res.ok) return { ok: false, error: `Civitai ${res.status}` }
    const j = await res.json()
    const triggers = Array.isArray(j?.trainedWords) ? j.trainedWords.map(String).filter(Boolean) : []
    await updateJson(localLoraPath(), (raw) => {
      const cur = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { version: INTAKE_VERSION, items: {} }
      const x = cur.items?.[name]
      if (!x) return undefined
      x.triggers = [...new Set([...(x.triggers || []), ...triggers])]
      x.source = j.modelId ? `https://civitai.com/models/${j.modelId}?modelVersionId=${j.id}` : x.source
      x.sourceName = String(j.model?.name || j.name || '')
      x.sourceVersion = String(j.name || '')
      x.sourceDesc = String(j.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600)
      return { version: INTAKE_VERSION, items: cur.items }
    }, { version: INTAKE_VERSION, items: {} })
    return { ok: true, triggers, model: j.model?.name || '', version: j.name || '' }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) }
  }
}

export async function removeLocalLoraRecord(name) {
  await updateJson(localLoraPath(), (raw) => {
    const cur = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { version: INTAKE_VERSION, items: {} }
    if (cur.items && typeof cur.items === 'object') delete cur.items[name]
    return { version: INTAKE_VERSION, items: cur.items || {} }
  }, { version: INTAKE_VERSION, items: {} })
  return { ok: true }
}
