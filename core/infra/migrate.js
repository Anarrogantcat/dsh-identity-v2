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
    // 旧字段叫 integration.llmModel，不是 integration.model。
    // 早先按 model 写，实测永远搬不到，而且报的是「旧配置里没有」——
    // 看着像旧配置真没填，其实是名字对不上，属于最贵的那种静默失配。
    id: 'llm.model',
    from: (old) => old?.integration?.llmModel ?? old?.integration?.model,
    to: (c, v) => {
      c.llm.model = String(v)
    },
  },
  {
    id: 'llm.provider',
    from: (old) => old?.integration?.llmProvider,
    to: (c, v) => {
      c.llm.provider = String(v)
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
    // 旧库的真字段是 characterLoraKrea2（Krea2 那条主干），另有 characterLora
    // 给 SD1.5 时代用。**绝对不许回落到 baseModel** ——
    // baseModel 是底模（Krea2RedMix3.0-...），把它当 LoRA 写进去，ComfyUI 会报
    // 「这个名字不在 lora 列表里」，而报错点离迁移这一步已经很远了。
    id: 'draw.characterLoraKrea2',
    from: (old) => old?.draw?.characterLoraKrea2 ?? old?.draw?.characterLora,
    to: (c, v) => {
      c.draw.characterLoraKrea2 = String(v)
    },
  },
  {
    // 底模单独搬，别跟 LoRA 混
    id: 'draw.baseModel',
    from: (old) => old?.draw?.baseModel,
    to: (c, v) => {
      c.draw.baseModel = String(v)
    },
  },
  {
    id: 'draw.characterStrength',
    from: (old) => old?.draw?.characterStrength,
    to: (c, v) => {
      const n = Number(v)
      // 0 是合法的（等于不挂），所以判的是 isFinite 而不是 > 0
      if (Number.isFinite(n) && n >= 0) c.draw.characterStrength = n
    },
  },
  {
    id: 'draw.characterTrigger',
    from: (old) => old?.draw?.characterTrigger ?? old?.draw?.trigger,
    to: (c, v) => {
      c.draw.characterTrigger = String(v)
    },
    // 旧库这个字段里塞的不只是 LoRA 触发词，还有一整串外貌标签
    //（实测 190 字：deepseek, 1girl, solo, chibi, blue gradient hair...）。
    // 照搬是**对的** —— 复现旧库行为，而且 aigirls 合集本来就是靠这些标签选变体。
    // 但必须告诉人一声：它比默认值长得多，换 LoRA 之后这些标签要自己清。
    warn: (v) => {
      const s = String(v ?? '')
      if (s.length > 80) {
        return `draw.characterTrigger 有 ${s.length} 字，里面包含外貌标签（不只是触发词）。照搬了，但换 LoRA 后要自己清一遍`
      }
      return null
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
  {
    id: 'draw.loras.defaults',
    from: (old) => {
      const list = old?.draw?.defaultLoras
      return Array.isArray(list) && list.length ? list : null
    },
    to: (c, v) => {
      // 旧库这里是 6 条、合计强度 6.15；v2 上限 3（超了会互相压制、画面糊）。
      // 全搬进去也只会被合并器丢掉大半，而丢哪几条由排序决定 ——
      // 用户看到的是「图跟以前不一样」，却不知道是这里换了。
      // 所以**不自动搬**，只在报告里把数字摊开让人自己决定。
      void c
      void v
      // 返回 false = 这条没真的写进去。
      // 不这么做的话它会出现在「已搬运」里，而配置文件其实一个字没变 ——
      // 报告撒谎比不报更坏。
      return false
    },
    warn: (v) => {
      const list = (Array.isArray(v) ? v : []).filter((x) => x?.name)
      const total = list.reduce((n, x) => n + Math.abs(Number(x.strength) || 0), 0)
      return `旧配置有 ${list.length} 条默认 LoRA、合计强度 ${total.toFixed(2)}，v2 上限是 3。没自动搬，要留哪几条得自己挑（draw.loras.defaults）`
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
  const warnings = []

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
      // to() 返回 false = 这条没真写进去（比如「只报告不搬运」的项）。
      // 不能因为没抛错就当成已搬 —— 报告里写「已搬运」而配置一个字没变，
      // 比漏报更难查，因为人会以为已经生效了。
      const wrote = m.to(patch, raw) !== false
      if (wrote) applied.push(m.id)
      // 「搬了但有问题」跟「没搬」是两件事：
      // 前者需要人看一眼，后者只是旧配置没填。混在一起报会淹掉真正该看的那条。
      if (typeof m.warn === 'function') {
        const w = m.warn(raw)
        if (w) warnings.push({ id: m.id, note: String(w) })
      }
    } catch (err) {
      skipped.push({ id: m.id, reason: String(err?.message ?? err) })
    }
  }

  return { ok: true, data: { patch, applied, skipped, warnings } }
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
 *   target?:string,      写去哪；默认 configPath()。测试必须传这个，
 *                        否则会写进真实的运行数据目录 —— 踩过一次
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

  const target = opts.target ? String(opts.target) : configPath()

  if (opts.dryRun) {
    return {
      ok: true,
      data: {
        dryRun: true,
        target,
        applied: built.data.applied,
        skipped: built.data.skipped,
        warnings: built.data.warnings,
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
      warnings: built.data.warnings,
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

/* ---------------- CLI ----------------
 * 为什么要有入口：
 *   迁移逻辑早就写好了，但没有任何地方能把它调起来 ——
 *   这种「函数写了没接调用点」在旧库里出现过好几次（composeIdentity 的
 *   traitsMax 就是个典型），所以入口必须有，且要能 dry-run。
 *
 * 用法：
 *   node core/infra/migrate.js --from "<旧 settings.json>" [--dry-run] [--yes]
 *
 * 三条安全规则：
 *   1 默认只 dry-run，真要写必须 --yes
 *   2 旧文件只读，绝不改写
 *   3 报告里任何密钥只显示遮过的形状
 */
const MIGRATE_USAGE = `用法：
  node core/infra/migrate.js --from "<旧 settings.json>" [--dry-run] [--yes]

  --from    旧的 settings.json 路径（必填）
  --dry-run 只算补丁不落盘（默认就是这个）
  --yes     真的写 config.json（会先备份已有的）`

/**
 * 从 argv 里读参数。单独抽出来是为了能测。
 * @param {string[]} argv
 */
export function parseArgs(argv = []) {
  const out = { from: '', dryRun: true, yes: false, help: false, error: '' }
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i])
    if (a === '--help' || a === '-h') out.help = true
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--yes') {
      out.yes = true
      // --yes 明确要写；不显式给 --dry-run 时就当真的要写
      out.dryRun = false
    } else if (a === '--from') {
      const v = String(argv[i + 1] ?? '')
      if (!v || v.startsWith('--')) out.error = '--from 后面要跟路径'
      else {
        out.from = v
        i += 1
      }
    } else if (a.startsWith('--from=')) {
      out.from = a.slice('--from='.length)
    } else if (!a.startsWith('-') && !out.from) {
      // 允许直接把路径当第一个位置参数
      out.from = a
    }
  }
  // --dry-run 在 --yes 之后出现时仍然算字面意思：只算不写
  if (argv.includes('--dry-run')) out.dryRun = true
  return out
}

/** 把迁移结果打成能看的一段文本 */
export function formatReport(r) {
  if (!r?.ok) return `迁移失败：${r?.error ?? '未知原因'}`
  const d = r.data ?? {}
  const lines = []
  lines.push(d.dryRun ? '（演练，未写盘）' : '已写入')
  lines.push(`目标：${d.target}`)
  if (d.backup) lines.push(`备份：${d.backup}`)
  lines.push(`搬运 ${d.applied?.length ?? 0} 项：${(d.applied ?? []).join(', ') || '(无)'}`)
  const sk = d.skipped ?? []
  lines.push(`跳过 ${sk.length} 项`)
  for (const s of sk.slice(0, 20)) lines.push(`  - ${s.id}：${s.reason}`)
  if (sk.length > 20) lines.push(`  …还有 ${sk.length - 20} 项`)
  // 警告单独一段，放在跳过后面：它比「没搬」重要得多，但又不该盖住搬运结果
  const wn = d.warnings ?? []
  if (wn.length) {
    lines.push('')
    lines.push(`要看一眼的 ${wn.length} 项：`)
    for (const w of wn) lines.push(`  ! ${w.id}：${w.note}`)
  }
  if (d.secretKeys?.length) lines.push(`密钥类（值不显示）：${d.secretKeys.join(', ')}`)
  return lines.join('\n')
}
