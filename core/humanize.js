/**
 * 像人一点：去 AI 排版、把一段话拆成几条发、按字数「打字」再发。
 *
 * 从 dsh-qqbot-refine/lib/humanize.js 移植（阶段 0 任务 6）。
 * 纯函数（除 sleep），方便单测；不碰网络、不碰配置写盘。
 *
 * 出口三件事的顺序（见 reply.finish）：
 *   去 markdown → 查重（在干净文本上比，避免「**在的**」和「在的」被当成两句）
 *   → 拆气泡（按句末标点装箱，最多 3 条）
 */

/** 去掉 markdown / 排版味，留下群里能看清的纯文本 */
export function plainChatText(input) {
  let t = String(input ?? '')
  t = t.replace(/[\u200b-\u200d\ufeff]/g, '') // 零宽字符
  t = t.replace(/```[a-zA-Z0-9+#-]*\n?/g, '') // 代码围栏标记（内容留着）
  t = t.replace(/`([^`\n]+)`/g, '$1') // 行内代码
  t = t.replace(/\*\*([^*\n]+)\*\*/g, '$1') // **粗**
  t = t.replace(/__([^_\n]+)__/g, '$1') // __粗__
  t = t.replace(/(^|\s)\*([^*\n]{1,40})\*(?=\s|$)/g, '$1$2') // *斜*
  t = t.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1') // ![alt](url)
  t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1') // [text](url)
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, '') // # 标题
  t = t.replace(/^\s{0,3}>\s?/gm, '') // > 引用
  t = t.replace(/^\s{0,3}[-*+]\s+/gm, '') // - 列表
  t = t.replace(/^\s{0,3}\d+[.)]\s+/gm, '') // 1. 列表
  t = t.replace(/^\s*[-*_]{3,}\s*$/gm, '') // 分隔线
  t = t.replace(/[ \t]+$/gm, '') // 行尾空格
  t = t.replace(/\n{3,}/g, '\n\n') // 多余空行
  return t.trim()
}

const ENDER = /([。！？!?；;…~～\n]+)/

/**
 * 按句子拆成几条，短碎片合并，最多 maxParts 条。
 *
 * 边界（跟旧库一致，别改）：
 *   cap<=1 不拆 / 空行分段优先 / 总字数 < minChars 不拆
 *   / 按 target 装箱 / 尾巴 <4 字并回（避免「嗯。」单独飞出去）
 */
export function splitBubbles(input, maxParts = 3, minChars = 12) {
  const text = String(input ?? '').trim()
  const cap = Math.max(1, Math.min(10, Number(maxParts) || 1))
  if (cap <= 1) return [text]
  // 明显分段（空行）就按段发，不因为总字数没到阈值硬塞成一条
  const paras = text
    .split(/\n\s*\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (paras.length >= 2) return paras.slice(0, cap)
  if (text.length < minChars) return [text]
  const raw = text
    .split(ENDER)
    .reduce((acc, cur, i) => {
      if (i % 2 === 1) acc[acc.length - 1] += cur // 把标点并回前一句
      else acc.push(cur)
      return acc
    }, [])
    .map((s) => s.trim())
    .filter(Boolean)
  const target = Math.ceil(text.length / cap)
  // 按「每条大约这么长」装箱，最后一条装剩下的，避免「嗯。」单独飞出去
  const parts = []
  let cur = ''
  for (const piece of raw) {
    if (parts.length === cap - 1) {
      cur += piece
      continue
    }
    if (cur && (cur + piece).length > target) {
      parts.push(cur)
      cur = piece
    } else cur += piece
  }
  if (cur) parts.push(cur)
  // 尾巴太短就并回前一条
  while (parts.length > 1 && parts[parts.length - 1].length < 4) {
    const tail = parts.pop()
    parts[parts.length - 1] += tail
  }
  return parts
}

/** 按字数算「打字」时长：每分钟约 200 字的感觉，带抖动，封顶 maxMs */
// gate:deferred: 逐段发送还没接：QQ 出口把 parts 合成一条多段消息
export function typingDelayMs(text, { msPerChar = 25, maxMs = 2500, jitter = 0.2 } = {}) {
  const chars = String(text ?? '').length
  const base = Math.min(Number(maxMs) || 0, 250 + chars * (Number(msPerChar) || 0))
  const j = 1 + (Math.random() * 2 - 1) * (Number(jitter) || 0)
  return Math.max(0, Math.round(base * j))
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)))
}

/* ---------------- 自检（旧库 humanize-test.mjs 的 15 条） ---------------- */
export function selfTest() {
  const cases = []
  const eq = (name, got, want) => cases.push({ name, pass: JSON.stringify(got) === JSON.stringify(want), got, want })

  // plainChatText 6 条
  eq('粗体/标题/列表都清掉', plainChatText('## 结论\n- **第一**点\n- 第二点'), '结论\n第一点\n第二点')
  eq('行内代码只留内容', plainChatText('用 `sendText` 就行'), '用 sendText 就行')
  eq('链接只留文字', plainChatText('看 [这个](https://x.test/a) 啊'), '看 这个 啊')
  eq('引用块去掉 >', plainChatText('> 原话\n嗯'), '原话\n嗯')
  eq('多余空行压掉', plainChatText('a\n\n\n\nb'), 'a\n\nb')
  eq('普通中文不动', plainChatText('今天好热，想喝点冰的。'), '今天好热，想喝点冰的。')

  // splitBubbles 6 条
  eq('短句不分段', splitBubbles('好呀', 3, 12), ['好呀'])
  eq('两句拆两条', splitBubbles('今天好热啊。要不要喝冰的？', 2, 12), ['今天好热啊。', '要不要喝冰的？'])
  eq('碎片并到前一句', splitBubbles('真的假的！？好耶', 3, 12).length, 1)
  eq('均衡拆两条', splitBubbles('一。二。三。四。', 2, 0), ['一。二。', '三。四。'])
  eq('超上限时最后一条装剩下的', splitBubbles('一二三。四五六。七八九。十十一十二。', 3, 0).length, 3)
  eq('cap=1 不分', splitBubbles('一。二。三。', 1, 0), ['一。二。三。'])

  // typingDelayMs 3 条
  const d1 = typingDelayMs('嗯', { msPerChar: 25, maxMs: 2500, jitter: 0 })
  cases.push({ name: '短句至少 250ms', pass: d1 >= 250, got: d1 })
  const d2 = typingDelayMs('字'.repeat(200), { msPerChar: 25, maxMs: 2500, jitter: 0 })
  cases.push({ name: '长句封顶 2500ms', pass: d2 === 2500, got: d2 })
  const d3 = typingDelayMs('字'.repeat(40), { msPerChar: 25, maxMs: 2500, jitter: 0.2 })
  cases.push({ name: '带抖动且不越界', pass: d3 >= 1000 && d3 <= 1500, got: d3 })

  return { ok: cases.every((c) => c.pass), cases }
}
