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

lines.push(
  '',
  '## 画图怎么用（自然语言）',
  '',
  '- **给描述就按描述画**：`画一张白发少女站在雪里，红披风`；带图 = 参考图保构图，说「图生图 / 改成…」走 img2img。',
  '- **不给描述也行**：只发「画」→ 她自己从 13 条题材 × 8 种风格里挑一个出题；不再反问「画什么」。',
  '- **只给风格**：`画两张二次元` / `画一张赛博朋克` / `画两张古风` → 她按风格出题并切对应底模。',
  '- **只给数量**：`画三张` → 题材/风格/尺寸自己定（一次最多 3 张）；什么都不给默认 1~2 张、1K。',
  '- **打游戏不画**：前台有高占用游戏时先不画（回「等会儿」），群友喊画也一样拦；游戏退出后再画。',
  '- **排队**：所有画图请求走同一条队列，一次只画一张，不会几张同时抢显存；`#取消` 撤掉还排着的。',
  '- **画好发原会话**：群聊发群、私聊发私聊；群友触发的图发在群里。她自己也会在主动开口时偶尔自画一张（每天最多 1 张）。',
  '- **改/重画/查**：`#重画 [2张]` 照上一张再来；`#画状态` 看队列与额度；`#画历史` 看最近 9 张。',
  '',
)

lines.push('')
writeFileSync('docs/help.md', lines.join('\n'), 'utf8')
console.log(`docs/help.md written: ${COMMANDS.length} commands`)
