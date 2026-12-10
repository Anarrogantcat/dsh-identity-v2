// 把仓库里 git 跟踪的文件同步到所有运行时副本。
// 教训（2026-12-08 06:10）：之前只同步「这次改的那几个文件」，加了 core/intent.js 的 lockIntent
// 却忘了发 intent.js，结果副本里 mind.js 引用了不存在的导出 → 插件 boot 直接失败（插件不工作）。
// 现在一律按 git 跟踪清单整体覆盖，少一个文件就会在 verify 阶段报出来。
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const repo = path.resolve(import.meta.dirname, '..')
// 默认 DSH 家目录是 ~/.dsh；可用 DSH_HOME 覆盖。
const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
const targets = [
  path.join(dshHome, 'plugins', 'dsh-identity-v2'),
  path.join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-identity-v2'),
  path.join(dshHome, 'storages', 'installed-plugins', 'dsh-identity-v2'),
  // 桌面版 asar 解包目录因安装位置而异，只在本机显式配置时才同步。
  ...(process.env.DSH_ASAR_UNPACKED
    ? [path.join(process.env.DSH_ASAR_UNPACKED, 'node_modules', 'dsh-identity-v2')]
    : []),
]

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'buffer' })
  .toString('utf8')
  .split('\0')
  .filter(Boolean)
  // 运行时快照目录是本仓库里的一份拷贝，不该再往外发
  .filter((f) => !f.startsWith('runtime/'))
  // 运行时缓存（表情包 storages/stickers 等）不进副本：2026-12-10 实测每份副本多背 180MB
  .filter((f) => !f.startsWith('storages/'))

let copied = 0
const missing = []
for (const target of targets) {
  if (!existsSync(target)) {
    missing.push(target)
    continue
  }
  for (const rel of tracked) {
    const src = path.join(repo, rel)
    try {
      if (!statSync(src).isFile()) continue
    } catch {
      continue
    }
    const dst = path.join(target, rel)
    mkdirSync(path.dirname(dst), { recursive: true })
    copyFileSync(src, dst)
    copied++
  }
  // 历史副本里遗留的运行时缓存（storages/）清掉，避免 4 份 ×180MB 的重复占用
  const cache = path.join(target, 'storages')
  if (existsSync(cache)) rmSync(cache, { recursive: true, force: true })
}

// 发完再自检一遍：副本里核心模块必须能解析，且 mind.js 引用的导出都得在
const expectExports = {
  'core/intent.js': ['lockIntent', 'decide', 'isDrawRequest'],
  'core/settings.js': ['describe', 'validate', 'toPatch', 'selfTest'],
  'core/commands.js': ['dispatch', 'parse', 'COMMANDS'],
}
let verifyFail = 0
for (const target of targets) {
  if (!existsSync(target)) continue
  for (const [rel, names] of Object.entries(expectExports)) {
    const p = path.join(target, rel)
    if (!existsSync(p)) {
      missing.push(`${target}\\${rel}`)
      continue
    }
    try {
      const mod = await import(pathToFileURL(p).href)
      const want = names.filter((n) => !(n in mod))
      if (want.length) {
        verifyFail++
        console.error(`MISSING EXPORTS ${rel} @ ${target}: ${want.join(', ')}`)
      }
    } catch (e) {
      verifyFail++
      console.error(`IMPORT FAILED ${rel} @ ${target}: ${e.message}`)
    }
  }
}

console.log(`synced ${copied} files -> ${targets.length} targets`)
if (missing.length) {
  console.error('missing targets:', missing)
  process.exit(1)
}
if (verifyFail) {
  console.error(`verify failed: ${verifyFail}`)
  process.exit(1)
}
console.log('ok')
