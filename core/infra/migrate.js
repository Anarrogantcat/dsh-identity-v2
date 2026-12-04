/**
 * 旧配置迁移：dsh-qqbot-refine 的 settings.json → 新 config.json
 *
 * 原则（按方案 §6）：
 *   1 只搬认识的东西，不认识的一律留在原地并记下来，**不猜**
 *   2 原文件只读，绝不改写；新文件另存
 *   3 迁移前先备份新文件（如果已存在）
 *   4 密钥这类东西只搬不说：日志里一律遮住
 *   5 迁移是幂等的：跑两次结果一样，不会把已有配置搞坏
 */
import { readFile, writeFile, copyFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { loadConfig, configPath, DEFAULTS } from './config.js'

/** 旧 → 新的字段搬法。getter 里取不到的就不搬。 */
export const MAPPINGS = Object.freeze([
  {
    id: 'transport.qq.url',
    from: (old) => old?.transport?.onebot?.url,
    to: (c, v) => {
      c.transport.qq.url = String(v)
    },
  },
  {
    id: 'transport.qq.accessToken',
    from: (old) => old?.transport?.onebot?.token,
    to: (c, v) => {
      c.transport.qq.accessToken = String(v)
    },
    secret: true,
  },
  {
    id: 'roles.owners',
    from: (old) => (Array.isArray(old?.roles?.owners) ? old.roles.owners : null),
    to: (c, v) => {
      c.roles.owners = v.map(String)
    },
  },
  {
    id: 'persona.maxChars',
    from: (old) => old?.identity?.maxChars,
    to: (c, v) => {
      const n = Number(v)
      if (Number.isFinite(n) && n > 0) c.persona.maxChars = n
    },
  },
  {
    id: 'persona.traitsDurableMax',
    from: (old) => old?.identity?.traitsMax,
    to: (c, v) => {
      const n = Number(v)
      if (Number.isFinite(n) && n > 0) c.persona.traitsDurableMax = n
    },
  },
  {
    id: 'llm.model',
    from: (old) => old?.integration?.model,
    to: (c, v) => {
      c.llm.model = String(v)
    },
  },
  /* ---- 生图：旧 draw 段 → 新 draw 段 ---- */
  {
    id: 'draw.enabled',
    from: (old) => old?.draw?.enabled,
    to: (c, v) => {
      if (typeof v === 'boolean') c.draw.enabled = v
    },
  },
  {
    // 旧库叫 server/endpoint/baseUrl 都有，统一收
    id: 'draw.serviceUrl',
    from: (old) => old?.draw?.serviceUrl ?? old?.draw?.comfyUrl ?? old?.draw?.baseUrl ?? old?.comfyui?.url,
    to: (c, v) => {
      c.draw.serviceUrl = String(v)
    },
  },
  {
    id: 'draw.characterLoraKrea2',
    from: (old) => old?.draw?.characterLoraKrea2 ?? old?.draw?.baseModel,
    to: (c, v) => {
      c.draw.characterLoraKrea2 = String(v)
    },
  },
  {
    id: 'draw.characterTrigger',
    from: (old) => old?.draw?.characterTrigger ?? old?.draw?.trigger,
    to: (c, v) => {
      c.draw.characterTrigger = String(v)
    },
  },
  {
    id: 'draw.workflowFile',
    from: (old) => old?.draw?.workflowFile ?? old?.draw?.workflowPath,
    to: (c, v) => {
      c.draw.workflowFile = String(v)
    },
  },
  {
    id: 'draw.timeoutMs',
    from: (old) => old?.draw?.timeoutMs ?? old?.draw?.timeout,
    to: (c, v) => {
      const n = Number(v)
      if (Number.isFinite(n) && n > 0) c.draw.timeoutMs = n
    },
  },
])

/**
 * 从旧配置算出新配置的补丁（不动磁盘）。
 * @param {object} old
 * @param {object} base 现有新配置（作为底）
 * @returns {{ok:boolean, data?:{patch:object, applied:string[], skipped:{id:string,reason:string}[]}, error?:string}}
 */
export function buildPatch(old, base) {
  if (!old || typeof old !== 'object') {
    return { ok: false, error: '旧配置不是对象' }
  }
  const patch = structuredClone(base ?? DEFAULTS)
  const applied = []
  const skipped = []

  for (const m of MAPPINGS) {
    let raw
    try {
      raw = m.from(old)
    } catch {
      skipped.push({ id: m.id, reason: '读取时抛错' })
      continue
    }
    if (raw == null || raw === '') {
      skipped.push({ id: m.id, reason: '旧配置里没有' })
      continue
    }
    try {
      m.to(patch, raw)
      applied.push(m.id)
    } catch (err) {
      skipped.push({ id: m.id, reason: String(err?.message ?? err) })
    }
  }

  return { ok: true, data: { patch, applied, skipped } }
}

/** 日志用：把一个值遮掉，只留形状 */
export function maskValue(v) {
  const s = String(v ?? '')
  if (!s) return '(空)'
  if (s.length <= 4) return '****'
  return `${s.slice(0, 2)}****${s.slice(-2)}`
}

/**
 * 真正执行迁移：读旧 → 算补丁 → 备份 → 写新。
 *
 * @param {{
 *   oldPath:string,
 *   dryRun?:boolean,
 *   logger?:object,
 * }} opts
 */
export async function migrate(opts = {}) {
  const logger = opts.logger ?? console
  const oldPath = opts.oldPath
  if (!oldPath) return { ok: false, code: 'not_allowed', error: '没有给 oldPath' }

  let raw
  try {
    raw = await readFile(oldPath, 'utf8')
  } catch (err) {
    return { ok: false, code: 'not_allowed', error: `读不到旧配置：${err?.code ?? err?.message}` }
  }

  let old
  try {
    old = JSON.parse(raw)
  } catch (err) {
    return { ok: false, code: 'error', error: `旧配置不是合法 JSON：${err?.message}` }
  }

  const current = await loadConfig({ force: true })
  const built = buildPatch(old, current)
  if (!built.ok) return { ok: false, code: 'error', error: built.error }

  const target = configPath()

  if (opts.dryRun) {
    return {
      ok: true,
      data: {
        dryRun: true,
        target,
        applied: built.data.applied,
        skipped: built.data.skipped,
        // 报告里不打印任何密钥原文
        secretKeys: MAPPINGS.filter((m) => m.secret).map((m) => m.id),
      },
    }
  }

  // 备份已有的新配置（如果存在）
  let backup = null
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backup = `${target}.bak-migrate-${stamp}`
    await copyFile(target, backup)
  } catch {
    // 目标不存在，没有可备份的，正常
    backup = null
  }

  try {
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, JSON.stringify(built.data.patch, null, 2), 'utf8')
  } catch (err) {
    return { ok: false, code: 'error', error: `写新配置失败：${err?.message ?? err}` }
  }

  const secrets = MAPPINGS.filter((m) => m.secret && built.data.applied.includes(m.id))
  for (const s of secrets) {
    logger.log?.(`[migrate] ${s.id} 已搬运（值不显示）`)
  }

  return {
    ok: true,
    data: {
      target,
      backup,
      applied: built.data.applied,
      skipped: built.data.skipped,
      secretKeys: secrets.map((s) => s.id),
    },
  }
}

/** 自检 */
export function selfTest() {
  const cases = []

  // 空补丁不许炸
  const bad = buildPatch(null, {})
  cases.push({ name: '旧配置为空时明确报错', pass: bad.ok === false })

  // 正常搬运
  const old = {
    transport: { onebot: { url: 'ws://127.0.0.1:3001', token: 'secret-token-123' } },
    roles: { owners: ['1368695212'] },
    identity: { maxChars: 1400, traitsMax: 5 },
    integration: { model: 'deepseek-v4.1-flash' },
  }
  const b = buildPatch(old, structuredClone(DEFAULTS))
  cases.push({ name: '能算出补丁', pass: b.ok })
  cases.push({
    name: 'url 搬对了',
    pass: b.data.patch.transport.qq.url === 'ws://127.0.0.1:3001',
    got: b.data.patch.transport.qq.url,
  })
  cases.push({
    name: '主人白名单搬对了',
    pass: b.data.patch.roles.owners[0] === '1368695212',
    got: b.data.patch.roles.owners.join(','),
  })
  cases.push({
    name: 'maxChars 搬对了',
    pass: b.data.patch.persona.maxChars === 1400,
    got: String(b.data.patch.persona.maxChars),
  })
  cases.push({
    name: 'token 也搬了（但日志不显示）',
    pass: b.data.patch.transport.qq.accessToken === 'secret-token-123',
  })

  // 缺字段不猜，记进 skipped
  const b2 = buildPatch({ transport: {} }, structuredClone(DEFAULTS))
  cases.push({
    name: '缺的字段记进 skipped',
    pass: b2.ok && b2.data.skipped.some((s) => s.id === 'transport.qq.url'),
    got: b2.data.skipped.map((s) => s.id).join(',').slice(0, 40),
  })

  // 不能把旧配置里的默认值覆盖成坏值
  const b3 = buildPatch({ identity: { maxChars: -5 } }, structuredClone(DEFAULTS))
  cases.push({
    name: '非法 maxChars 不覆盖默认',
    pass: b3.data.patch.persona.maxChars === DEFAULTS.persona.maxChars,
    got: String(b3.data.patch.persona.maxChars),
  })

  // 遮值
  cases.push({
    name: 'maskValue 不露原文',
    pass: maskValue('secret-token-123') === 'se****23',
    got: maskValue('secret-token-123'),
  })
  cases.push({ name: 'maskValue 短值全遮', pass: maskValue('ab') === '****' })

  // 幂等：同样的旧配置跑两次，补丁一样
  const r1 = buildPatch(old, structuredClone(DEFAULTS))
  const r2 = buildPatch(old, structuredClone(DEFAULTS))
  cases.push({
    name: '幂等：两次补丁一致',
    pass: JSON.stringify(r1.data.patch) === JSON.stringify(r2.data.patch),
  })

  return { ok: cases.every((c) => c.pass), cases }
}
