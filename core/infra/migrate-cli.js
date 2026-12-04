/**
 * 迁移的命令行入口。
 *
 * 单独一个文件而不是塞进 migrate.js：
 *   migrate.js 是纯逻辑，被 core 其他地方 import；一旦它顶层跑 CLI，
 *   任何 import 都会顺便执行一遍迁移 —— 旧库就踩过这个（
 *   test/harness.js 早先用 argv.length 判断，结果 import 也触发 CLI，
 *   把别的测试输出盖掉了）。
 *
 * 所以这里用单独入口，且只在直接运行时才动 argv。
 */
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { migrate, parseArgs, formatReport } from './migrate.js'

const isMain = (() => {
  try {
    // 必须用 fileURLToPath：import.meta.url 里的空格是 %20，
    // 直接 pathname 比会永远不相等（第一次跑就是全静默，什么都没打印）。
    return process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (isMain) {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('用法：node core/infra/migrate-cli.js --from "<旧 settings.json>" [--dry-run] [--yes]')
    process.exit(0)
  }
  if (args.error) {
    console.error(args.error)
    process.exit(2)
  }
  if (!args.from) {
    console.error('缺少 --from（旧 settings.json 的路径）')
    console.error('不确定的话先跑 --help 看一眼')
    process.exit(2)
  }

  const r = await migrate({ oldPath: args.from, dryRun: args.dryRun })
  console.log(formatReport(r))
  // 演练成功不算真成功，退出码也要能区分，否则脚本会以为已经写了
  if (!r.ok) process.exit(1)
  if (r.data?.dryRun && !args.yes) console.log('\n只是演练。确认无误后加 --yes 真写。')
}
