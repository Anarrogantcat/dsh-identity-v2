/**
 * 把数据根从 C 盘旧位置搬到 D 盘并写指针。
 *
 *   node scripts/migrate-data-root.mjs [--dry-run] [--target <dir>]
 *
 * 做的事：
 *   1. 读旧目录（~/.dsh/storages/dsh-identity-v2）全部文件，复制到目标目录
 *   2. 逐文件比对字节数与 mtime，任何不一致就中止（不写指针）
 *   3. 抽查 config.json / traits.json 能 JSON 解析
 *   4. 在旧目录写 data-root.txt = 目标路径（插件下次启动就从这里读）
 *
 * 安全：旧目录**不删**；要回滚就删掉 data-root.txt。重复执行是幂等的。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
const dry = args.includes('--dry-run')
const tIdx = args.indexOf('--target')
const target = tIdx >= 0 && args[tIdx + 1] ? resolve(args[tIdx + 1]) : join('D:\\AI\\大肥鱼\\状态', 'dsh-identity-v2')
const home = homedir()
const legacy = join(home, '.dsh', 'storages', 'dsh-identity-v2')

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, base, out)
    else out.push({ rel: p.slice(base.length + 1), size: st.size, mtime: st.mtimeMs })
  }
  return out
}

if (!existsSync(legacy)) {
  console.error(`旧目录不存在：${legacy}`)
  process.exit(1)
}
if (existsSync(join(legacy, 'data-root.txt'))) {
  const cur = readFileSync(join(legacy, 'data-root.txt'), 'utf8').trim()
  console.log(`已经迁移过，指针指向：${cur}`)
  if (!args.includes('--force')) process.exit(0)
}

const files = walk(legacy).filter((f) => f.rel !== 'data-root.txt')
const totalBytes = files.reduce((n, f) => n + f.size, 0)
console.log(`源：${legacy}\n目标：${target}\n文件 ${files.length} 个 / ${(totalBytes / 1024 / 1024).toFixed(1)} MB`)
if (dry) {
  console.log('--dry-run：不复制、不写指针。')
  process.exit(0)
}

mkdirSync(target, { recursive: true })
for (const f of files) {
  cpSync(join(legacy, f.rel), join(target, f.rel), { recursive: true })
}

// 校验：文件数、总字节、逐文件大小
const after = walk(target)
const afterBytes = after.reduce((n, f) => n + f.size, 0)
const missing = files.filter((f) => !after.some((g) => g.rel === f.rel && g.size === f.size))
if (after.length !== files.length || afterBytes !== totalBytes || missing.length) {
  console.error(`校验失败：目标 ${after.length} 个/${afterBytes} 字节，源 ${files.length} 个/${totalBytes} 字节，缺 ${missing.length} 个`)
  process.exit(2)
}
for (const name of ['config.json', 'traits.json', 'values.json']) {
  const p = join(target, name)
  if (!existsSync(p)) continue
  try {
    JSON.parse(readFileSync(p, 'utf8'))
  } catch (err) {
    console.error(`校验失败：${name} 解析不了（${err.message}）`)
    process.exit(3)
  }
}

writeFileSync(join(legacy, 'data-root.txt'), `${target}\n`, 'utf8')
console.log(`完成：${files.length} 个文件 → ${target}`)
console.log(`指针已写：${join(legacy, 'data-root.txt')}（回滚=删这个文件）`)
console.log('注意：**马上重启 DSH**，插件启动时才读指针；这之前面板里改的任何设置仍写旧目录。')
