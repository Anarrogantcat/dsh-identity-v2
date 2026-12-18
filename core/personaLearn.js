/**
 * 人格蒸馏（候选区）：把「聊出来的经验」蒸馏成**待采纳**的人格候选。
 *
 * 为什么要候选区而不是直接改人设：
 *   - 人设是被主人在明面上编的（persona.base / values.prefer / 角色卡），
 *     模型自己从聊天里学到的「口头禅 / 雷区 / 待人原则」如果直接生效，
 *     等于模型偷偷改掉她的性格，且不可回滚、没人看得见来源。
 *   - 所以这里只产出候选（带证据原话），采纳/拒绝由人说了算；
 *     采纳后写进 config.persona.adopted（有上限、可清空），并留 history。
 *
 * 数据落在 D:\AI 下（和画图蒸馏同一个根）：D:/AI/大肥鱼/状态/persona-learn.json
 * 来源是最近的「体验」窗口（core/experience.js 的 dataPath('experience')），
 * 只取有字的话，[图片]/[视频]/[语音] 一概不要。
 */
import { dataPath, listDir, readJson, writeJsonNow } from './infra/store.js'
import { createLocalTransport } from '../llm/index.js'
import { audit } from './infra/audit.js'
import { withFileLock } from './infra/writequeue.js'
import { similarity } from './weights.js'

/** 蒸馏数据文件（与画图蒸馏同根，D 盘） */
export const DEFAULT_PERSONA_FILE = 'D:/AI/大肥鱼/状态/persona-learn.json'
/** 候选上限：多了没人看，也容易互相矛盾 */
export const MAX_CANDIDATES = 24
/** 采纳上限：常驻段不能膨胀（persona 预算里只给这几条位置） */
export const MAX_ADOPTED = 5
/** 证据给模型看的字符预算 */
export const EVIDENCE_BUDGET = 3200

export const KINDS = Object.freeze({
  principle: '待人原则',
  catchphrase: '口头禅',
  taboo: '雷区',
  preference: '偏好',
})

export const DISTILL_SYSTEM = `你在帮一个群聊里的 AI 鲸鱼娘整理「她自己该记住的说话习惯」。
只从对话证据里提炼【反复出现的】习惯/原则/雷区/偏好；不要记录一次性的剧情、临时反应、对某个人的一次性评价。
每条都要能指回原话，不许编；evidence 必须是下方对话里逐字出现过的半句话（不要用括号概括，不要改写）。
输出 JSON：{"candidates":[{"kind":"principle|catchphrase|taboo|preference","text":"……","evidence":"原话摘录"}]}
要求：3-5 条；text 6-40 字，是完整、可复用的规则或口癖，不是剧情总结，也不要留半句/冒号结尾。
不要重复已有候选，也不要换个说法重复；没有足够证据就返回 {"candidates":[]}。`

/** 文件路径：cfg 可覆盖，默认 D 盘 */
export function personaFilePath(cfg) {
  const p = cfg?.persona?.distill?.file
  return typeof p === 'string' && p.trim() ? p.trim() : DEFAULT_PERSONA_FILE
}

export function emptyPersona() {
  return { version: 1, candidates: [], adopted: [], history: [], lastDistillAt: 0 }
}

const normKey = (s) => String(s ?? '').replace(/[\s，。！？、,.!?~～“”"':：;；()（）]/g, '').toLowerCase()
const normEvidence = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase()

/** 模型有时会交回空壳/半句话/自己概括的「原话」；候选宁缺毋滥。 */
function badCandidate(c) {
  const text = String(c?.text ?? '').trim()
  const evidence = String(c?.evidence ?? '').trim()
  if (/[:：]$/.test(text)) return true
  // 「（好友私聊会说话）」这类整段括号摘要不是原话；真正的半句括号像（歪头）通常夹在原话里。
  if (/^[（(][^（）()]{1,40}[）)]$/.test(evidence)) return true
  return false
}

/** 清理候选区：坏候选/同证据的回声/近义重复只留最新一条，上限照旧。 */
function dedupeCandidates(list, adopted = []) {
  const textSeen = new Set(adopted.map((c) => normKey(c?.text)).filter(Boolean))
  const evidenceSeen = new Set(adopted.map((c) => normEvidence(c?.evidence)).filter((k) => k.length >= 8))
  const kept = []
  for (let i = list.length - 1; i >= 0; i--) {
    const c = list[i]
    if (badCandidate(c)) continue
    const key = normKey(c.text)
    if (!key || textSeen.has(key)) continue
    const ev = normEvidence(c.evidence)
    if (ev.length >= 8 && evidenceSeen.has(ev)) continue
    if (kept.some((x) => similarity(x.text, c.text) >= 0.62)) continue
    textSeen.add(key)
    if (ev.length >= 8) evidenceSeen.add(ev)
    kept.push(c)
  }
  return kept.reverse().slice(-MAX_CANDIDATES)
}

export function normalizePersona(raw) {
  const base = emptyPersona()
  if (!raw || typeof raw !== 'object') return base
  const arr = (v) => (Array.isArray(v) ? v : [])
  const clean = (c) => {
    if (!c || typeof c !== 'object') return null
    const kind = KINDS[c.kind] ? c.kind : null
    const text = String(c.text ?? '').trim().slice(0, 60)
    if (!kind || text.length < 3) return null
    return {
      id: String(c.id ?? '').slice(0, 40) || `c_${Math.random().toString(36).slice(2, 8)}`,
      kind,
      text,
      evidence: String(c.evidence ?? '').slice(0, 80),
      createdAt: Number(c.createdAt) || Date.now(),
    }
  }
  const adopted = arr(raw.adopted)
    .map(clean)
    .filter(Boolean)
    .slice(-MAX_ADOPTED)
    .map((c) => ({ ...c, adoptedAt: Number(c.adoptedAt) || 0 }))
  return {
    version: 1,
    candidates: dedupeCandidates(arr(raw.candidates).map(clean).filter(Boolean), adopted),
    adopted,
    history: arr(raw.history).slice(-40),
    lastDistillAt: Number(raw.lastDistillAt) || 0,
  }
}

/** 读文件（不存在 = 空） */
export async function loadPersona(cfg) {
  const file = personaFilePath(cfg)
  const { data: raw } = await readJson(file, null)
  return { file, data: normalizePersona(raw) }
}

/** 写文件（原子写 + 留 updatedAt） */
export async function savePersona(cfg, data) {
  const file = personaFilePath(cfg)
  const next = normalizePersona({ ...data, updatedAt: Date.now() })
  const saved = await writeJsonNow(file, next)
  return { file, ok: saved?.ok !== false, data: next }
}

/** 从最近的体验窗口里摘对话证据（只取有字的话） */
export async function collectEvidence({ cfg, perFile = 12, maxFiles = 10 } = {}) {
  let files = []
  try {
    files = (await listDir(dataPath('experience'))) ?? []
  } catch {
    files = []
  }
  files = files.filter((f) => /\.json$/.test(String(f)))
  if (!files.length) return { lines: [], chars: 0, files: 0 }
  const picked = []
  for (const f of files.slice(-maxFiles)) {
    const { data } = await readJson(dataPath('experience', f), null)
    for (const seg of Array.isArray(data?.segments) ? data.segments : []) {
      for (const t of Array.isArray(seg.turns) ? seg.turns : []) {
        const text = String(t?.text ?? '').trim()
        if (!text) continue
        if (/^\[(图片|视频|语音)\]$/.test(text)) continue
        const who = t.mine ? '鲸鱼娘' : String(t?.name ?? t?.who ?? '群友').slice(0, 12)
        picked.push(`${who}：${text.slice(0, 80)}`)
      }
    }
  }
  // 从尾部往前取到预算
  const out = []
  let chars = 0
  for (let i = picked.length - 1; i >= 0 && out.length < perFile * maxFiles; i--) {
    const line = picked[i]
    if (chars + line.length > EVIDENCE_BUDGET) break
    out.unshift(line)
    chars += line.length + 1
  }
  return { lines: out, chars, files: files.length }
}

/** 把模型输出解析成候选（容忍包在 markdown 里） */
export function parseCandidates(text) {
  const s = String(text ?? '').trim()
  let body = s
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) body = fenced[1]
  let obj = null
  try {
    obj = JSON.parse(body)
  } catch {
    const a = body.indexOf('{')
    const b = body.lastIndexOf('}')
    if (a >= 0 && b > a) {
      try {
        obj = JSON.parse(body.slice(a, b + 1))
      } catch {
        obj = null
      }
    }
  }
  if (!obj) return { ok: false, reason: '不是 JSON', candidates: [] }
  const arr = Array.isArray(obj.candidates) ? obj.candidates : Array.isArray(obj) ? obj : []
  const candidates = arr
    .map((c) => {
      const kind = KINDS[String(c?.kind ?? '').trim()] ? String(c.kind).trim() : null
      const text = String(c?.text ?? '').trim().slice(0, 60)
      const evidence = String(c?.evidence ?? '').trim().slice(0, 80)
      if (!kind || text.length < 3) return null
      return { kind, text, evidence }
    })
    .filter(Boolean)
  return { ok: true, candidates }
}

/** 去重 + 过滤掉已经采纳/已在候选里的 → 新候选（带 id/createdAt） */
export function mergeCandidates(state, incoming, at = Date.now()) {
  const old = [...(state.candidates ?? []), ...(state.adopted ?? [])]
  const seen = new Set(old.map((c) => normKey(c.text)).filter(Boolean))
  const evidenceSeen = new Set(old.map((c) => normEvidence(c.evidence)).filter((k) => k.length >= 8))
  const fresh = []
  for (const c of incoming) {
    if (badCandidate(c)) continue
    const key = normKey(c.text)
    if (!key || seen.has(key)) continue
    const ev = normEvidence(c.evidence)
    if (ev.length >= 8 && evidenceSeen.has(ev)) continue
    if (old.some((x) => similarity(x.text, c.text) >= 0.62)) continue
    if (fresh.some((f) => normKey(f.text) === key || similarity(f.text, c.text) >= 0.62)) continue
    seen.add(key)
    if (ev.length >= 8) evidenceSeen.add(ev)
    fresh.push({
      id: `c_${at.toString(36)}_${fresh.length}`,
      kind: c.kind,
      text: c.text,
      evidence: c.evidence ?? '',
      createdAt: at,
    })
  }
  const candidates = dedupeCandidates([...(state.candidates ?? []), ...fresh], state.adopted ?? [])
  const freshIds = new Set(fresh.map((c) => c.id))
  return { fresh: fresh.filter((c) => candidates.some((x) => freshIds.has(x.id) && x.id === c.id)), candidates }
}

/** 采纳一条候选（返回要写进 config.persona.adopted 的文本；不改配置文件本身） */
export function adoptCandidate(state, id, at = Date.now()) {
  const c = (state.candidates ?? []).find((x) => x.id === id)
  if (!c) return { ok: false, code: 'not_found', state }
  const adopted = [...(state.adopted ?? []), { ...c, adoptedAt: at }].slice(-MAX_ADOPTED)
  const next = {
    ...state,
    candidates: (state.candidates ?? []).filter((x) => x.id !== id),
    adopted,
    history: [...(state.history ?? []), { at, action: 'adopt', id, text: c.text, kind: c.kind }].slice(-40),
  }
  return { ok: true, adopted: c, state: next, text: c.text }
}

/** 拒绝一条候选 */
export function rejectCandidate(state, id, at = Date.now()) {
  const c = (state.candidates ?? []).find((x) => x.id === id)
  if (!c) return { ok: false, code: 'not_found', state }
  const next = {
    ...state,
    candidates: (state.candidates ?? []).filter((x) => x.id !== id),
    history: [...(state.history ?? []), { at, action: 'reject', id, text: c.text, kind: c.kind }].slice(-40),
  }
  return { ok: true, rejected: c, state: next }
}

/**
 * 跑一次人格蒸馏：摘证据 → 本机模型出候选 → 去重 → 写回文件。
 * 只写「候选区」，不碰 persona.base / adopted。
 */
export async function distillPersona({ cfg, now = Date.now() } = {}) {
  return withFileLock(personaFilePath(cfg), async () => {
  const t0 = Date.now()
  const { file, data } = await loadPersona(cfg)
  const ev = await collectEvidence({ cfg })
  if (ev.lines.length < 12) {
    return { ok: false, code: 'not_enough', reason: '证据不够（至少 12 句真话）', lines: ev.lines.length, file }
  }
  const transport = createLocalTransport({ cfg })
  const model = cfg?.llm?.local?.model ?? ''
  const existing = [...(data.adopted ?? []), ...(data.candidates ?? [])]
    .map((c) => `${KINDS[c.kind] ?? c.kind}：${c.text}`)
    .slice(-30)
  const res = await transport.chat({
    model,
    messages: [
      { role: 'system', content: DISTILL_SYSTEM },
      {
        role: 'user',
        content: `下面是最近的群聊/私聊记录（冒号前是说话人）：\n${ev.lines.join('\n')}\n\n`
          + `已有候选/已采纳（不要重复或换句话重复）：\n${existing.length ? existing.join('\n') : '（无）'}\n\n只输出 JSON。`,
      },
    ],
    temperature: 0.5,
    maxTokens: 900,
    jsonMode: true,
    timeoutMs: 180000,
    purpose: 'learn',
  })
  if (!res?.ok) {
    await audit('persona.distill', { ok: false, code: res?.code, ms: Date.now() - t0 })
    return { ok: false, code: res?.code ?? 'local_failed', reason: res?.error ?? '', ms: Date.now() - t0, file }
  }
  const parsed = parseCandidates(res.text)
  if (!parsed.ok) {
    await audit('persona.distill', { ok: false, code: 'not_json', ms: Date.now() - t0 })
    return { ok: false, code: 'not_json', reason: '模型没吐 JSON', raw: String(res.text ?? '').slice(0, 200), ms: Date.now() - t0, file }
  }
  const merged = mergeCandidates({ ...data, lastDistillAt: now }, parsed.candidates, now)
  const saved = await savePersona(cfg, { ...data, candidates: merged.candidates, lastDistillAt: now })
  await audit('persona.distill', {
    ok: true,
    added: merged.fresh.length,
    total: merged.candidates.length,
    ms: Date.now() - t0,
  })
  return {
    ok: true,
    file,
    added: merged.fresh.length,
    candidates: merged.fresh,
    total: merged.candidates.length,
    lines: ev.lines.length,
    ms: Date.now() - t0,
    saved: saved.ok,
  }
  })
}

/** 采纳候选并把文字写进 config.persona.adopted（需要传 saveConfig） */
export async function adoptAndPersist({ cfg, id, id2, saveConfig }) {
  return withFileLock(personaFilePath(cfg), async () => {
  const { file, data } = await loadPersona(cfg)
  const r = adoptCandidate(data, id)
  if (!r.ok) return r
  const saved = await savePersona(cfg, r.state)
  const curAdopted = Array.isArray(cfg?.persona?.adopted) ? cfg.persona.adopted : []
  const nextAdopted = [...curAdopted, r.text].slice(-MAX_ADOPTED)
  const wrote = await saveConfig({ persona: { adopted: nextAdopted } })
  await audit('persona.adopt', { ok: Boolean(wrote?.ok), id, kind: r.adopted.kind, file })
  return { ok: Boolean(wrote?.ok), adopted: r.adopted, file, saved: saved.ok, wrote }
  })
}

/** 拒绝候选（只改候选区） */
export async function rejectAndPersist({ cfg, id }) {
  return withFileLock(personaFilePath(cfg), async () => {
  const { file, data } = await loadPersona(cfg)
  const r = rejectCandidate(data, id)
  if (!r.ok) return r
  const saved = await savePersona(cfg, r.state)
  await audit('persona.reject', { ok: true, id, file })
  return { ok: true, rejected: r.rejected, file, saved: saved.ok }
  })
}

/** 采纳清单文案（给人看/给 system 拼） */
export function adoptedLines(cfg) {
  const arr = Array.isArray(cfg?.persona?.adopted) ? cfg.persona.adopted : []
  return arr
    .map((x) => String(x ?? '').trim())
    .filter(Boolean)
    .slice(-MAX_ADOPTED)
    .map((t) => t.slice(0, 40))
}

export function selfTest() {
  const cases = []
  const c = (name, pass, got) => cases.push({ name, pass: Boolean(pass), got })

  // 1) 空/坏数据 → 空样例
  {
    const a = normalizePersona(null)
    c('空数据归一为空样例', a.candidates.length === 0 && a.adopted.length === 0, JSON.stringify(a))
    const b = normalizePersona({ candidates: [{ kind: 'bogus', text: 'xx' }, { kind: 'taboo', text: '别在群里提钱' }] })
    c('非法 kind 被丢、合法的留下', b.candidates.length === 1 && b.candidates[0].kind === 'taboo', JSON.stringify(b.candidates))
  }

  // 2) 解析：干净 JSON
  {
    const p = parseCandidates('{"candidates":[{"kind":"catchphrase","text":"行，就这样","evidence":"行，就这样吧"}]}')
    c('解析正常 JSON', p.ok && p.candidates.length === 1 && p.candidates[0].kind === 'catchphrase', JSON.stringify(p))
  }
  // 3) 解析：围栏 + 前后废话
  {
    const p = parseCandidates('好的：\n```json\n{"candidates":[{"kind":"taboo","text":"不许问他工资","evidence":"别问他工资啊"}]}\n```\n以上。')
    c('围栏 JSON 也能解析', p.ok && p.candidates.length === 1, JSON.stringify(p))
  }
  // 4) 解析：不是 JSON
  {
    const p = parseCandidates('我觉得她应该更温柔一点。')
    c('非 JSON 明确不 ok', p.ok === false && p.candidates.length === 0, JSON.stringify(p))
  }
  // 5) 去重：和已采纳/已有候选重复的丢弃
  {
    const st = {
      candidates: [{ id: 'a', kind: 'principle', text: '不泄露别人的私聊' }],
      adopted: [{ kind: 'taboo', text: '不提钱' }],
    }
    const m = mergeCandidates(st, [
      { kind: 'principle', text: '不 泄露别人的私聊。' },
      { kind: 'taboo', text: '不提钱' },
      { kind: 'preference', text: '喜欢短句' },
    ], 1000)
    c('重复候选/已采纳被去重', m.fresh.length === 1 && m.fresh[0].text === '喜欢短句', JSON.stringify(m.fresh))
    c('新候选带 id 与时间', m.fresh[0].id.startsWith('c_') && m.fresh[0].createdAt === 1000, m.fresh[0].id)
  }
  // 6) 采纳：移出候选、进采纳区、留历史
  {
    const st = normalizePersona({ candidates: [{ id: 'x1', kind: 'catchphrase', text: '哎哟喂呀' }] })
    const r = adoptCandidate(st, 'x1', 2000)
    c('采纳成功', r.ok && r.adopted.text === '哎哟喂呀', JSON.stringify(r.adopted))
    c('采纳后离开候选', r.state.candidates.length === 0, String(r.state.candidates.length))
    c('采纳进 adopted 且带时间', r.state.adopted.length === 1 && r.state.adopted[0].adoptedAt === 2000, JSON.stringify(r.state.adopted))
    c('历史留痕 adopt', r.state.history.at(-1)?.action === 'adopt', JSON.stringify(r.state.history))
    const miss = adoptCandidate(st, 'nope')
    c('采纳不存在 id → not_found', miss.ok === false && miss.code === 'not_found', miss.code)
  }
  // 7) 拒绝：移出候选、留历史、不进 adopted
  {
    const st = normalizePersona({ candidates: [{ id: 'x2', kind: 'taboo', text: '不许提工资' }] })
    const r = rejectCandidate(st, 'x2', 3000)
    c('拒绝离开候选', r.ok && r.state.candidates.length === 0 && r.state.adopted.length === 0, JSON.stringify(r.state))
    c('历史留痕 reject', r.state.history.at(-1)?.action === 'reject', JSON.stringify(r.state.history))
  }
  // 8) 上限：候选超过 MAX 只留最新
  {
    // 每条主题字不同，避免被「近义去重」折叠，专门验证上限本身。
    const many = Array.from({ length: 40 }, (_, i) => ({ kind: 'preference', text: `喜欢星${String.fromCharCode(0x4e00 + i)}` }))
    const st = normalizePersona({ candidates: many.map((m, i) => ({ ...m, id: `k${i}` })) })
    c('候选上限 24', st.candidates.length === MAX_CANDIDATES, String(st.candidates.length))
  }
  // 9) 采纳清单只取最后 5 条、忽略空串
  {
    const cfg = { persona: { adopted: ['', '一', '二', '三', '四', '五', '六'] } }
    const l = adoptedLines(cfg)
    c('采纳清单 ≤5 且去空', l.length === 5 && l[0] === '二' && l[4] === '六', JSON.stringify(l))
  }
  // 10) 文件路径默认在 D 盘
  {
    const p = personaFilePath()
    c('默认蒸馏文件在 D:\\AI', p.startsWith('D:/AI/大肥鱼/'), p)
    const p2 = personaFilePath({ persona: { distill: { file: 'E:/x/y.json' } } })
    c('cfg 可覆盖路径', p2 === 'E:/x/y.json', p2)
  }
  // 11) 证据过滤：[图片] 这类占位不要、超预算截断
  {
    const ev = { lines: ['A：[图片]', 'B：你好'], chars: 0 }
    void ev
    c('占位符判断不误伤正常句', /^\[(图片|视频|语音)\]$/.test('[图片]') && !/^\[(图片|视频|语音)\]$/.test('B：你好'), 'ok')
  }

  return { ok: cases.every((x) => x.pass), cases, count: cases.length }
}
let _running = false

/**
 * 后台蒸馏（挂机学习）：主人问「人格蒸馏怎么用」后按建议接的自动档。
 * 触发时机：每次回话写入体验之后（mind.js），条件不满足就立刻返回，不挡回话。
 * 门槛：distill.enabled、冷却 intervalMs（默认 6 小时）、体验 ≥ minLines（默认 12）、本机模型 ready。
 */
export async function maybeDistillBackground(cfg = {}) {
  if (_running) return { ok: true, skipped: 'running' }
  const d = cfg?.persona?.distill ?? {}
  if (d.enabled === false) return { ok: true, skipped: 'disabled' }
  const intervalMs = Number(d.intervalMs) || 6 * 3600_000
  const minLines = Math.max(4, Number(d.minLines) || 12)
  _running = true
  try {
    const { data } = await loadPersona(cfg)
    const now = Date.now()
    if (now - (Number(data.lastDistillAt) || 0) < intervalMs) return { ok: true, skipped: 'cooldown' }
    const evidence = await collectEvidence({ cfg })
    const lines = evidence.lines.length
    if (lines < minLines) return { ok: true, skipped: 'evidence', lines }
    if (!String(cfg?.llm?.local?.model ?? '').trim()) return { ok: true, skipped: 'no-local' }
    const r = await distillPersona({ cfg })
    if (!r.ok) {
      audit('persona.distill', { ok: false, code: r.code ?? 'fail', phase: 'background' })
      return r
    }
    const fresh = Array.isArray(r.candidates) ? r.candidates : []
    // distillPersona 已经写回候选区；这里绝不能再拿调用前的 data 覆盖，
    // 否则刚蒸出的候选和 lastDistillAt 会被旧快照冲掉（2026-12-15 发现）。
    const total = Number.isFinite(Number(r.total)) ? Number(r.total) : fresh.length
    audit('persona.distill', { ok: true, added: r.added ?? fresh.length, total, phase: 'background' })
    return { ok: true, data: { added: r.added ?? fresh.length, candidates: total } }
  } catch (err) {
    audit('persona.distill', { ok: false, code: 'error', message: String(err?.message ?? err).slice(0, 160) })
    return { ok: false, code: 'error' }
  } finally {
    _running = false
  }
}
