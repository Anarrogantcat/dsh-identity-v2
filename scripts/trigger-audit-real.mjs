// 从**活库真实聊天**里取样做触发词体检（2026-12-11 主人质问「之前让你检查指令/关键词/触发词，你没检查出来？」后新增）。
//
// 为什么要有它：scripts/trigger-audit.mjs 用的是我自己写的例句，105/105 全绿，
// 但真实用户说「精画 A cinematic…」「2K 精修抽卡三张…」时根本不算画图请求 —— 绿的是我的题库，不是真实覆盖。
// 这个脚本不预设答案：它把活库里带「画/图/编辑/修/换…」线索的人话捞出来，
// 按当前 isDrawRequest / isEditAsk 分类，把「判成聊天」的原文列出来给人和模型逐条看。
//
// 用法：node scripts/trigger-audit-real.mjs [--store <storage目录>] [--show 40]
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDrawRequest, isEditAsk } from '../core/intent.js'
import { homedir } from 'node:os'

const args = process.argv.slice(2)
const argOf = (k, d) => {
  const i = args.indexOf(k)
  return i >= 0 ? args[i + 1] : d
}
const store = resolve(argOf('--store', join(homedir(), '.dsh', 'storages', 'dsh-identity-v2')))
const show = Number(argOf('--show', 40))
const memDir = join(store, 'memory')

if (!existsSync(memDir)) {
  console.log('没有 memory 目录：', memDir)
  process.exit(0)
}

const BOTISH = new Set(['690618714'])
const CUE = /画|图|编辑|修|换|改成|换成|去掉|加上|再来|重画|壁纸|海报|头像|表情包|上色|调色|涂|描|P成|抠|合成/

const items = []
for (const f of readdirSync(memDir)) {
  if (!f.endsWith('.json')) continue
  let j
  try {
    j = JSON.parse(readFileSync(join(memDir, f), 'utf8'))
  } catch {
    continue
  }
  for (const it of j.items ?? []) {
    if (!it?.text || !it?.who || BOTISH.has(String(it.who))) continue
    items.push(it)
  }
}

const uniq = [...new Map(items.map((t) => [t.scope + '|' + t.text, t])).values()]
const cand = uniq.filter((t) => CUE.test(t.text))

const draw = []
const edit = []
const chat = []
for (const t of cand) {
  const d = isDrawRequest(t.text, { mentionsMe: true, scope: t.scope }).data
  if (d.draw) draw.push({ text: t.text, why: d.reason, at: t.at })
  else if (isEditAsk(t.text)) edit.push({ text: t.text, at: t.at })
  else chat.push({ text: t.text, at: t.at })
}

const pct = (n) => Math.round((n / Math.max(1, cand.length)) * 100)
console.log(`活库 ${items.length} 条（去重 ${uniq.length}），带画/图/编辑线索的人话 ${cand.length} 条`)
console.log(`  判成画图 ${draw.length} (${pct(draw.length)}%)｜判成编辑 ${edit.length} (${pct(edit.length)}%)｜判成聊天 ${chat.length} (${pct(chat.length)}%)`)
console.log('\n[画图] 命中的原话：')
for (const d of draw.slice(0, show)) console.log('  •', d.text.slice(0, 70).replace(/\n/g, ' '), `  〔${d.why}〕`)
console.log('\n[编辑] 命中的原话：')
for (const d of edit.slice(0, show)) console.log('  •', d.text.slice(0, 70).replace(/\n/g, ' '))
console.log(`\n[聊天] 未命中的 ${chat.length} 条（要人眼睛过一遍：真正的漏在这里）：`)
for (const d of chat.slice(0, show)) console.log('  •', d.text.slice(0, 70).replace(/\n/g, ' '))
