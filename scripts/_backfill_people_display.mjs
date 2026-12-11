/**
 * 本地回填探针（不入库）：把 people/*.json 里的 QQ 号换成群名片/昵称。
 * OneBot 是 WebSocket（ws://127.0.0.1:3001），走全局 WebSocket，不依赖 ws 包。
 * 用法：node scripts/_backfill_people_display.mjs [--dry]
 */
import { loadConfig } from '../core/infra/config.js'
import { dataPath, listDir, readJson, writeJsonNow } from '../core/infra/store.js'

const dry = process.argv.includes('--dry')
const cfg = await loadConfig()
const t = cfg?.transport?.qq ?? {}
const url = String(t.url || 'ws://127.0.0.1:3001')
const groups = (cfg?.scope?.groups ?? []).map(String)
const files = await listDir(dataPath('people'))

const ws = new WebSocket(url, { headers: t.accessToken ? { authorization: `Bearer ${t.accessToken}` } : {} })
const pending = new Map()
let seq = 0
ws.addEventListener('message', (ev) => {
  let j
  try { j = JSON.parse(String(ev.data)) } catch { return }
  if (j?.echo == null) return
  const k = String(j.echo)
  const p = pending.get(k)
  if (!p) return
  pending.delete(k)
  if (j.status === 'failed' || (j.retcode != null && j.retcode !== 0)) p.reject(new Error(`${p.action}: ${j.message || j.wording || `retcode ${j.retcode}`}`))
  else p.resolve(j.data)
})
await new Promise((res, rej) => {
  const timer = setTimeout(() => rej(new Error(`连 ${url} 超时`)), 4000)
  ws.addEventListener('open', () => { clearTimeout(timer); res() }, { once: true })
  ws.addEventListener('error', (e) => { clearTimeout(timer); rej(new Error(`WebSocket 出错：${e?.message || 'error'}`)) }, { once: true })
})

function call(action, params) {
  seq += 1
  const echo = `bf-${seq}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(echo); reject(new Error(`${action}: 8s 无响应`)) }, 8000)
    pending.set(echo, {
      action,
      resolve: (v) => { clearTimeout(timer); resolve(v) },
      reject: (e) => { clearTimeout(timer); reject(e) },
    })
    ws.send(JSON.stringify({ action, params, echo }))
  })
}

const lookup = new Map()
let fetched = 0
for (const gid of groups) {
  try {
    const list = await call('get_group_member_list', { group_id: Number(gid) })
    for (const m of Array.isArray(list) ? list : []) {
      const uid = String(m.user_id ?? '')
      const name = String(m.card || m.nickname || '').trim()
      if (uid && name) lookup.set(uid, name)
    }
    fetched += 1
  } catch (e) {
    console.log(`group ${gid}: ${e.message}`)
  }
}
console.log(`群 ${fetched}/${groups.length}，拿到名字 ${lookup.size} 个`)

let changed = 0
for (const f of files) {
  if (!f.endsWith('.json')) continue
  const { data } = await readJson(dataPath('people', f), null)
  if (!data?.who) continue
  const who = String(data.who)
  const cur = data.display == null ? '' : String(data.display).trim()
  if (cur && !/^\d{5,}$/.test(cur)) continue // 已经有人名，不覆盖
  let name = lookup.get(who) || ''
  if (!name) {
    try {
      const info = await call('get_stranger_info', { user_id: Number(who), no_cache: true })
      name = String(info?.nickname || '').trim()
    } catch { /* 拿不到就留原样 */ }
  }
  if (!name) continue
  if (!dry) {
    data.display = name
    writeJsonNow(dataPath('people', f), data)
  }
  changed += 1
  console.log(`${dry ? '[dry] ' : ''}${who} -> ${name}`)
}
console.log(`回填 ${changed} 张卡${dry ? '（dry-run，未写盘）' : ''}`)
try { ws.close() } catch {}
process.exit(0)
