/**
 * 出图经验 / 蒸馏数据的落盘位置（2026-12-11 主人：「学习蒸馏数据你在那里放着？不要放到 C 盘」）。
 *
 * 以前这些跟着 config.json 走（在 ~/.dsh/storages/... 里，C 盘）。现在单独落一个 JSON 文件，
 * 默认 D:/AI/大肥鱼/状态/draw-learn.json，可在 设置→画图→自检与学习→学习数据文件 里改路径。
 *
 * 读取顺序：文件在 → 用文件（唯一事实源）；文件不在但有老 config 数据 → 迁过来并写文件；
 * 都没有 → 空库。迁移只读 config，不在这里删；config 里的老键由一次性迁移脚本清掉。
 */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { loadConfig } from './infra/config.js'

export const DEFAULT_LEARN_FILE = 'D:/AI/大肥鱼/状态/draw-learn.json'
export const MAX_LEARNED = 24

/** 学习数据文件路径：配置优先，空则默认 D 盘 */
export function learnFilePath(cfg) {
  const p = String(cfg?.draw?.learnFile ?? '').trim()
  return p || DEFAULT_LEARN_FILE
}

export function emptyLearn() {
  return { experience: [], negatives: [], learned: [], lastDistillAt: 0 }
}

const arrOf = (x, max) => (Array.isArray(x) ? x.filter((i) => i && typeof i === 'object').slice(0, max) : [])

/** 纯函数：把磁盘/老配置里的东西收成统一形状（坏字段不抛） */
export function normalizeLearn(raw, maxExperiences = 40) {
  const r = raw && typeof raw === 'object' ? raw : {}
  return {
    experience: arrOf(r.experience, maxExperiences),
    negatives: arrOf(r.negatives, 12),
    learned: arrOf(r.learned, MAX_LEARNED),
    lastDistillAt: Number.isFinite(Number(r.lastDistillAt)) ? Number(r.lastDistillAt) : 0,
  }
}

/** 老 config 里的数据（迁移用） */
export function legacyLearn(cfg, maxExperiences = 40) {
  const d = cfg?.draw ?? {}
  return normalizeLearn(
    {
      experience: d.experience,
      negatives: d.experienceNegatives,
      learned: d.learnedPacks,
      lastDistillAt: d.lastDistillAt,
    },
    maxExperiences,
  )
}

export async function readLearnFile(path) {
  try {
    const txt = await readFile(path, 'utf8')
    return { ok: true, data: normalizeLearn(JSON.parse(txt)) }
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: false, missing: true, error: '文件还不存在' }
    // 文件坏了：不当空库（否则一写就把旧数据覆盖掉），让上层自己决定
    return { ok: false, corrupt: true, error: String(err?.message ?? err).slice(0, 160) }
  }
}

export async function writeLearnFile(path, data) {
  const next = normalizeLearn(data)
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  await rename(tmp, path)
  return {
    ok: true,
    path,
    count: next.experience.length + next.negatives.length + next.learned.length,
  }
}

/** 读学习库（带一次性迁移） */
export async function loadLearn(cfgOrNull, opts = {}) {
  const cfg = cfgOrNull ?? (await loadConfig({ fresh: true }))
  const path = learnFilePath(cfg)
  const r = await readLearnFile(path)
  if (r.ok) return { ...r.data, path, migrated: false, fromConfig: false }
  const seed = legacyLearn(cfg)
  const size = seed.experience.length + seed.negatives.length + seed.learned.length
  if (size > 0 && !opts.noMigrate) {
    const w = await writeLearnFile(path, seed).catch(() => null)
    if (w?.ok) return { ...seed, path, migrated: true, fromConfig: true }
  }
  return { ...emptyLearn(), path, migrated: false, fromConfig: false }
}

/** 存学习库（只覆盖传进来的字段，其余保持原样；失败不抛） */
export async function saveLearn(cfgOrNull, patch = {}) {
  try {
    const cfg = cfgOrNull ?? (await loadConfig({ fresh: true }))
    const cur = await loadLearn(cfg)
    const next = {
      experience: Array.isArray(patch.experience) ? patch.experience : cur.experience,
      negatives: Array.isArray(patch.negatives) ? patch.negatives : cur.negatives,
      learned: Array.isArray(patch.learned) ? patch.learned : cur.learned,
      lastDistillAt: patch.lastDistillAt != null ? Number(patch.lastDistillAt) || 0 : cur.lastDistillAt,
    }
    const w = await writeLearnFile(learnFilePath(cfg), next)
    return { ok: true, path: w.path, experience: next.experience.length, negatives: next.negatives.length, learned: next.learned.length }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err).slice(0, 160) }
  }
}

/** 自检：纯函数 + 文件读写（用临时目录，不碰真库） */
export async function selfTest() {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const cases = []
  const t = async (name, fn) => {
    try {
      const r = await fn()
      cases.push({ name, pass: Boolean(r) })
    } catch (err) {
      cases.push({ name, pass: false, error: String(err?.message ?? err).slice(0, 120) })
    }
  }
  const dir = await mkdtemp(join(tmpdir(), 'learn-'))
  const cfg = { draw: { learnFile: join(dir, 'sub', 'draw-learn.json') } }
  try {
    await t('默认路径在 D 盘', () => learnFilePath({}).startsWith('D:/'))
    await t('配置路径优先', () => learnFilePath(cfg).endsWith('sub\\draw-learn.json') || learnFilePath(cfg).endsWith('sub/draw-learn.json'))
    await t('空库读出来是四个空字段', async () => {
      const l = await loadLearn({ draw: { learnFile: join(dir, 'none.json') } })
      return l.experience.length === 0 && l.negatives.length === 0 && l.learned.length === 0 && l.lastDistillAt === 0
    })
    await t('写→读 往返不丢', async () => {
      const p = join(dir, 'rt.json')
      await writeLearnFile(p, { experience: [{ text: '雨夜霓虹' }], negatives: [{ text: '糊' }], learned: [{ name: '夜景' }], lastDistillAt: 123 })
      const l = await loadLearn({ draw: { learnFile: p } })
      return l.experience.length === 1 && l.negatives.length === 1 && l.learned.length === 1 && l.lastDistillAt === 123
    })
    await t('文件不存在时从老 config 迁过来', async () => {
      const p = join(dir, 'mig.json')
      const lc = { draw: { learnFile: p, experience: [{ text: '老经验' }], learnedPacks: [{ name: '老卡' }], lastDistillAt: 7 } }
      const l = await loadLearn(lc)
      const again = await loadLearn(lc)
      return l.migrated === true && l.experience.length === 1 && again.migrated === false && again.experience.length === 1
    })
    await t('坏文件不当空库（不覆盖）', async () => {
      const p = join(dir, 'bad.json')
      await writeFile(p, '{not json', 'utf8')
      const r = await readLearnFile(p)
      return r.ok === false && r.corrupt === true
    })
    await t('saveLearn 只改传进来的字段', async () => {
      const p = join(dir, 'partial.json')
      await writeLearnFile(p, { experience: [{ text: 'A' }], negatives: [{ text: 'B' }], learned: [{ name: 'C' }], lastDistillAt: 1 })
      const r = await saveLearn({ draw: { learnFile: p } }, { learned: [{ name: 'D' }], lastDistillAt: 2 })
      const l = (await readLearnFile(p)).data
      return r.ok && l.experience[0].text === 'A' && l.negatives[0].text === 'B' && l.learned[0].name === 'D' && l.lastDistillAt === 2
    })
    await t('经验上限裁到 40', () => normalizeLearn({ experience: Array.from({ length: 50 }, (_, i) => ({ text: `${i}` })) }).experience.length === 40)
    await t('learned 上限裁到 24', () => normalizeLearn({ learned: Array.from({ length: 30 }, (_, i) => ({ name: `${i}` })) }).learned.length === MAX_LEARNED)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
  return { ok: cases.every((c) => c.pass), count: cases.length, cases }
}
