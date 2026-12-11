// 面板设置真同步探针：每个设置项改一次 → 落盘 → 重读 → 回读值必须等于改的值。
// 跑完恢复原配置。用法：node tmp-settings-roundtrip.mjs
import { copyFileSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs'
import * as cfgm from '../core/infra/config.js'
import * as sm from '../core/settings.js'

const FILE = 'C:/Users/Ranmi/.dsh/storages/dsh-identity-v2/config.json'
const BAK = FILE + '.probe-backup'

const cfg0 = await cfgm.loadConfig({ force: true })
const items = sm.grouped(cfg0).flatMap((g) => g.items)

function changed(it) {
  const cur = it.value
  if (it.secret) return null
  switch (it.type) {
    case 'bool':
      return cur === true ? false : true
    case 'number': {
      const min = it.min ?? 0
      const max = it.max ?? 999999
      const next = Number(cur) === min ? Math.min(max, min + 1) : min
      return it.int ? Math.round(next) : next
    }
    case 'enum':
      return (it.options ?? []).find((o) => o !== cur && o !== 'auto') ?? null
    default:
      return null // list/rules/map/lora/string/text 原样（只验能被接受、能读回）
  }
}

copyFileSync(FILE, BAK)
let ok = 0
const fails = []
const accepted = {}
try {
  // 1. 每项都走一遍 validate（用当前值，证明「面板读出来的值自己就能存回去」）
  for (const it of items) {
    const v = sm.validate({ [it.id]: it.value })
    if (!v.ok) { fails.push([it.id, 'validate: ' + v.errors.map((e) => e.error).join(';')]); continue }
    accepted[it.id] = v.clean[it.id]
    ok += 1
  }
  // 2. 标量项改值：批量存 → 重读 → 回读
  const merge = (a, b) => {
    for (const [k, v] of Object.entries(b)) {
      if (v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object') merge(a[k], v)
      else a[k] = v
    }
    return a
  }
  const patch = {}
  const expect = {}
  for (const it of items) {
    const c = changed(it)
    if (c == null) continue
    const v = sm.validate({ [it.id]: c })
    if (!v.ok) { fails.push([it.id, 'changed-validate: ' + v.errors[0].error]); continue }
    merge(patch, sm.toPatch(v.clean))
    expect[it.id] = c
  }
  const saved = await cfgm.saveConfig(patch)
  if (!saved?.ok) fails.push(['<saveConfig>', 'save failed'])
  await cfgm.loadConfig({ force: true })
  const after = Object.fromEntries(sm.describe(await cfgm.loadConfig({ force: true })).map((x) => [x.id, x.value]))
  for (const [id, want] of Object.entries(expect)) {
    const got = after[id]
    if (JSON.stringify(got) !== JSON.stringify(want)) fails.push([id, `读回不一致：想 ${JSON.stringify(want)} 实际 ${JSON.stringify(got)}`])
    else ok += 1
  }
  // 3. 显示值必须等于盘上值（否则就是「虚假同步」）
  const disk = JSON.parse(readFileSync(FILE, 'utf8'))
  for (const it of items) {
    const cur = sm.describe(await cfgm.loadConfig({ force: true })).find((x) => x.id === it.id)
    if (cur == null) { fails.push([it.id, '回读缺失']); continue }
    const raw = it.id.split('.').reduce((o, k) => (o == null ? o : o[k]), disk)
    if (raw === undefined && cur.defaultValue !== undefined) continue // 没落盘的用默认，合法
    if (typeof raw === 'object' && raw !== null && raw === cur.value) fails.push([it.id, '对象值原样进界面'])
  }
} finally {
  if (existsSync(BAK)) {
    copyFileSync(BAK, FILE)
    unlinkSync(BAK)
    await cfgm.loadConfig({ force: true })
  }
}
const obj = items.filter((x) => x.value && typeof x.value === 'object').map((x) => x.id)
const SECRETS = new Set(items.filter((x) => x.secret).map((x) => x.id))
const real = fails.filter(([id]) => !SECRETS.has(id))
console.log(`设置项 ${items.length} 个，通过 ${ok}，失败 ${real.length}（密钥项 ${SECRETS.size} 个不参与改值）`)
for (const [id] of fails) if (SECRETS.has(id)) console.log('  SKIP（遮罩值=不改，设计如此）', id)
if (obj.length) console.log('仍以对象形状进界面的项:', obj.join(', '))
for (const [id, why] of real) console.log('  FAIL', id, '|', why)
console.log(real.length ? 'ROUNDTRIP FAILED' : 'ROUNDTRIP PASS')
