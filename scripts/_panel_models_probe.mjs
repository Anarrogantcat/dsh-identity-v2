// 只读探针：面板 action:'settings' 必须带回全部底模（主人投诉「引擎数量不对」的判据）
import * as P from '../index.js'
import { MODEL_NOTES } from '../capability/model-table.js'

const routes = new Map()
const ws = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
const mount = await P.mountRoutes(
  { inject: (_s, cb) => cb({ webServer: ws, get: () => ws }), effect() {} },
  {
    getSummary: async () => ({ ok: true, data: {} }),
    getSettings: async () => ({ draw: { engine: 'krea2' } }),
    putSettings: async () => ({ ok: true }),
  },
)
if (!mount.ok) throw new Error('mount failed: ' + mount.problems.join('|'))
const handler = routes.get(P.PANEL_PATH)

function post(body) {
  const req = { method: 'POST', headers: { 'content-length': Buffer.byteLength(body) } }
  const listeners = {}
  req.on = (ev, fn) => { (listeners[ev] ??= []).push(fn); return req }
  const res = { code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } }
  const p = handler(req, res)
  process.nextTick(() => {
    for (const fn of listeners.data ?? []) fn(Buffer.from(body))
    for (const fn of listeners.end ?? []) fn()
  })
  return p.then(() => JSON.parse(res.body))
}

const j = await post(JSON.stringify({ action: 'settings' }))
const models = j?.data?.models ?? []
const groups = j?.data?.groups ?? []
const draw = groups.find((g) => g.id === 'draw')
const rows = models.map((m) => `${m.name} [${m.arch}/${m.tag}]`)

console.log('ok          :', j.ok)
console.log('models      :', models.length)
console.log('draw items  :', draw?.items?.length)
for (const r of rows) console.log('  -', r)
const pass =
  j.ok === true &&
  models.length === MODEL_NOTES.length &&
  models.length >= 14 &&
  models.every((m) => m.name && m.arch && m.verdict) &&
  models.some((m) => m.arch === 'Qwen')
console.log(pass ? `PASS 面板能拿到 ${models.length} 个底模清单（含 Qwen 第三引擎）` : 'FAIL 底模清单不全')
process.exit(pass ? 0 : 1)
