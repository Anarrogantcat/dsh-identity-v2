#!/usr/bin/env node
/**
 * 全量测试入口：一次真跑单测 + smoke + harness 所有真实 stage。
 *
 * 为什么需要它：npm test 只跑 *.test.mjs；node test/harness.js 不带参数
 * 只跑 10 条单元自检，不会跑任何 stage，却会打印「全部通过」。2026-12-15
 * 审查确认 50 个 stage 中有 17 个是红的，所以旧的「全绿」口径不可信。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.name.endsWith('.test.mjs')) out.push(p)
  }
  return out
}

function run(label, args) {
  const t0 = Date.now()
  const r = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' })
  const ms = Date.now() - t0
  const ok = r.status === 0
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  (${(ms / 1000).toFixed(1)}s, exit=${r.status ?? 'signal'})`)
  return ok
}

const results = []
const unitFiles = walk(path.join(ROOT, 'test'))
results.push(['unit', run('unit: node --test test/**/*.test.mjs', ['--test', ...unitFiles])])
results.push(['harness-unit', run('harness: 单元自检', ['test/harness.js'])])
results.push(['smoke', run('harness: --smoke', ['test/harness.js', '--smoke'])])

const stages = []
for (let i = 1; i <= 15; i++) stages.push(String(i))
for (let i = 17; i <= 50; i++) stages.push(String(i))
stages.push('50ext')

for (const s of stages) {
  results.push([`stage${s}`, run(`harness: --stage${s}`, ['test/harness.js', `--stage${s}`])])
}

const failed = results.filter(([, ok]) => !ok).map(([name]) => name)
console.log(`\n===== test:all summary =====`)
console.log(`total=${results.length} passed=${results.length - failed.length} failed=${failed.length}`)
if (failed.length) console.log(`failed: ${failed.join(', ')}`)
process.exit(failed.length ? 1 : 0)
