import fs from 'node:fs'

const p = 'capability/draw.js'
let s = fs.readFileSync(p, 'utf8')
const add = fs.readFileSync('.tmp-selftest-append.js', 'utf8')
const anchor = '    return { ok: cases.every((c) => c.pass), cases, count: cases.length }'
if (!s.includes(anchor)) throw new Error('anchor missing')
if (s.includes('cinematicPlan：普通请求不触发')) {
  console.log('already inserted')
  process.exit(0)
}
s = s.replace(anchor, add + '\n' + anchor)
fs.writeFileSync(p, s)
console.log('inserted')
