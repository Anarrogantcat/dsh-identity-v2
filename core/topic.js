/**
 * 话题提取（阶段 1 / S1-a）。
 *
 * 为什么需要它：
 *   traits.observe 是人格学习唯一的写入入口，它要一个 `topic`；
 *   但生产代码里没有任何地方产出 topic —— 所以 traits.json 永远是空的。
 *   这个模块就是那个「产出 topic」的最小生产者。
 *
 * 为什么是封闭词表，而不是让模型判断：
 *   阶段 1 只回答「有没有在学」，不回答「学得准不准」。
 *   词表外的内容一律返回 null（不观测）—— 宁可不学，也不硬编一个话题。
 *   模型侧的话题/立场提取归阶段 4/6，到那时换掉本模块的实现即可。
 */

/** 封闭话题表。顺序即优先级：越具体的越靠前（写代码既像「工作」也像「代码」，取后者）。 */
export const TOPICS = Object.freeze([
  '游戏',
  '代码',
  '学习',
  '工作',
  '吃饭',
  '睡觉',
  '情绪',
  '宠物',
  '音乐',
  '天气',
])

const RULES = Object.freeze([
  { topic: '游戏', re: /游戏|开黑|打本|副本|排位|steam|联机|电竞|手游|主机/i },
  { topic: '代码', re: /代码|写程序|编译|报错|bug|部署|重构|调试|单元测试/i },
  { topic: '学习', re: /学习|复习|考试|背书|上课|作业|论文|刷题/i },
  { topic: '工作', re: /工作|上班|加班|开会|需求|汇报|老板|同事|项目|周报/i },
  { topic: '吃饭', re: /吃饭|饿了|外卖|火锅|奶茶|做饭|好吃|零食|宵夜|早饭|午饭|晚饭/i },
  { topic: '睡觉', re: /睡觉|睡了|失眠|熬夜|困了|起床|午睡|睡不着|做梦/i },
  { topic: '情绪', re: /难过|开心|生气|好烦|焦虑|委屈|害怕|想哭|崩溃|压力|emo/i },
  { topic: '宠物', re: /猫|狗|宠物|铲屎|毛孩子/i },
  { topic: '音乐', re: /音乐|唱歌|听歌|耳机|歌单|吉他|钢琴/i },
  { topic: '天气', re: /天气|下雨|下雪|好冷|好热|台风|降温/i },
])

/** quote 上限：一条观测留证据用，不需要整段对话 */
const MAX_QUOTE = 200

/** 断句：只用来挑「命中的那一句」当证据 */
const SENTENCE_SPLIT = /[。！？!?；;\n]+/

/**
 * 从一段话里抽出（封闭词表内的）话题。
 *
 * @param {string} text
 * @returns {{topic:string, quote:string}|null} 命中不了返回 null —— 调用方据此跳过观测
 */
export function topicOf(text) {
  const s = String(text ?? '').trim()
  if (!s) return null
  for (const rule of RULES) {
    if (!rule.re.test(s)) continue
    return { topic: rule.topic, quote: pickQuote(s, rule.re) }
  }
  return null
}

/** 取命中的那句话当证据（都不是就退回整段，再截断） */
function pickQuote(text, re) {
  const sentences = text
    .split(SENTENCE_SPLIT)
    .map((p) => p.trim())
    .filter(Boolean)
  const hit = sentences.find((p) => re.test(p)) ?? text
  return hit.length > MAX_QUOTE ? hit.slice(0, MAX_QUOTE) : hit
}

/** 自检：命中 / 不硬编 / 证据截断 / 空输入 */
export function selfTest() {
  const cases = []

  const g = topicOf('今晚一起打本吗，我排位掉了两星')
  cases.push({ name: '游戏话题命中', pass: g?.topic === '游戏' && g.quote.includes('打本'), got: g })

  cases.push({ name: '词表外不硬编（返回 null）', pass: topicOf('嗯嗯好的') === null, got: topicOf('嗯嗯好的') })
  cases.push({ name: '空输入返回 null', pass: topicOf('   ') === null && topicOf(null) === null })

  const long = '代码'.repeat(200)
  const l = topicOf(long)
  cases.push({ name: '证据截断到 200 字', pass: l?.quote.length === MAX_QUOTE, got: l?.quote.length })

  const code = topicOf('部署又报错了，bug 在编译那步')
  cases.push({ name: '更具体的优先（代码 压过 工作）', pass: code?.topic === '代码', got: code?.topic })

  // 证据取的是「命中的那句」，不是整段
  const two = topicOf('今天天气不错。打本吗')
  cases.push({ name: '证据取命中句', pass: two?.quote === '打本吗', got: two?.quote })

  return { ok: cases.every((c) => c.pass), cases }
}
