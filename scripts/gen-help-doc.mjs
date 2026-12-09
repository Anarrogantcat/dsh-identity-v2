/**
 * 从 core/commands.js 的 COMMANDS 生成 docs/help.md（指令帮助的文字版）。
 *
 * 为什么要生成：`#帮助` 是图卡，复制不了、搜不了；文档版要能 grep。
 * 唯一的真相仍是代码里的 COMMANDS —— 这里只做投影，不手写第二份。
 *
 * 用法：node scripts/gen-help-doc.mjs
 */
import { writeFileSync } from 'node:fs'
import { COMMANDS } from '../core/commands.js'

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')

const lines = [
  '# 指令帮助（文字版）',
  '',
  '> 由 `scripts/gen-help-doc.mjs` 从 `core/commands.js` 的 `COMMANDS` 生成，**不要手改**；',
  '> 改指令请改代码后重新生成。图卡版：群里发 `#帮助`（或 `#帮助 画|记忆|人设|状态`）。',
  '',
  '| 指令 | 用法 | 说明 |',
  '|---|---|---|',
]

for (const c of COMMANDS) {
  const alias = (c.alias ?? []).map((a) => `#${a}`).join(' / ')
  const names = alias ? `#${c.name} / ${alias}` : `#${c.name}`
  lines.push(`| ${esc(names)} | ${esc(c.usage)} | ${esc(c.desc)} |`)
}

lines.push('')
writeFileSync('docs/help.md', lines.join('\n'), 'utf8')
console.log(`docs/help.md written: ${COMMANDS.length} commands`)
