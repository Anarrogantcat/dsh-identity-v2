/**
 * command 模式下的窄范围自然语言带图改图转接。
 *
 * 为什么要有：默认 command 模式把 draw_image 工具摘掉，普通聊天模型只有查状态等工具。
 * 用户带图说「编辑换成ol套装」时，旧逻辑会掉进聊天，她只能如实说“没有出图/改图功能”。
 * 这里只接**带图 + 明确改图意图**的口语，把它变成已有的 # 编辑指令，继续走统一队列/历史/落盘；
 * 普通聊天、无图请求、群里没点名的消息一律不碰，auto 模式仍走原有自然语言链路。
 */
import { isCommandOnlyDraw } from './drawMode.js'

const IMG_TAG = /\[(?:图片|图|image|照片)\]/gi

function cleanText(text) {
  return String(text ?? '')
    .replace(IMG_TAG, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s，,。.!！?？：:、]+/, '')
    .replace(/[\s，,。.!！?？]+$/, '')
    .trim()
}

function cleanArg(text) {
  return String(text ?? '')
    .replace(IMG_TAG, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[，,。.!！?？：:、\s“”"'「」『』]+/, '')
    .replace(/[，,。.!！?？\s“”"'「」『』]+$/, '')
    .replace(/^(?:一套|一身|一件|一个|一下)\s*/, '')
    .trim()
}

function afterChange(text) {
  const m = /(?:换成了|换成|换装成|换装为|改成|改为|变成|变为|换为|换上|穿成)\s*[：:，,]?\s*(.+)$/.exec(text)
  return m ? cleanArg(m[1]) : ''
}

function afterRemove(text) {
  const m = /(?:去掉|去除|删掉|删除|移除|消除|擦掉|抹掉|拿掉|[pP]掉)\s*[：:，,]?\s*(.+)$/.exec(text)
  if (m) return cleanArg(m[1])
  const tail = text.replace(/[，,。]?\s*(?:去掉|去除|删掉|删除|移除|消除|擦掉|抹掉|拿掉|[pP]掉)$/, '')
  return cleanArg(tail.replace(/^把\s*/, '').replace(/^(?:图[一二三123]?|图片|图里|图中)的?\s*/, ''))
}

function stripCommandLead(text) {
  return cleanArg(text
    .replace(/^(?:帮我|请|麻烦|给我|帮忙)\s*/, '')
    .replace(/^把\s*/, '')
    .replace(/^(?:编辑|修图|改图|修改|处理|换个|换一下|换|重新)\s*/, '')
    .replace(/^(?:图片|照片|原图|这张图|这张照片)\s*(?:里|中|上面的|里的)?\s*(?:的)?\s*/, ''))
}

function route(command, args, reason) {
  const a = cleanArg(args)
  return {
    command,
    args: a,
    text: a ? `#${command} ${a}` : `#${command}`,
    reason: reason || '带图明确改图口语',
  }
}

/**
 * @param {{text?:string, scope?:string, media?:any[], mentionsMe?:boolean, toMe?:boolean}} ev
 * @param {object} cfg
 * @returns {{command:string,args:string,text:string,reason:string}|null}
 */
export function naturalEditRoute(ev = {}, cfg = {}) {
  if (!isCommandOnlyDraw(cfg)) return null
  const raw = String(ev?.text ?? '')
  if (!raw.trim() || /^\s*#/.test(raw)) return null
  if (!Array.isArray(ev?.media) || ev.media.length === 0) return null
  // 与自然语言画图同一把锁：群里必须 @ 她或回复她；私聊可直接说。
  if (/^group:/.test(String(ev?.scope ?? '')) && ev?.mentionsMe !== true && ev?.toMe !== true) return null
  const text = cleanText(raw)
  if (!text || /^\s*#/.test(text)) return null

  // 1) 抠图/透明底：放在“去掉背景”之前判断，避免被误当成换背景。
  if (/抠图|透明底|透明背景|(?:去背景|去掉背景|移除背景|删除背景)(?:$|[\s，。！？,!?])|把背景(?:去掉|去除|删掉|删除|抠掉)/i.test(text)) {
    return route('抠图', '', '透明底/抠图')
  }
  // 2) 换背景：必须有背景 + 换/改/变/调。
  if (/背景/.test(text) && /(换|改|变|调|替换|调整)/.test(text)) {
    const a = afterChange(text)
    return route('换背景', a || stripCommandLead(text.replace(/背景/g, '').replace(/换背景|换|改|变|调|替换/g, '')) || text, '换背景')
  }
  // 3) 换天气/季节。
  if (/((?:换|改|变|调)(?:一下|个)?\s*(?:天气|季节|天)|(?:天气|季节).{0,3}(?:换|改|变|调)|(?:换成|改成|变成|改为|变为|换为).{0,12}(?:雪|雨|晴|冬|夏|春|秋|黄昏|夕阳|夜))/.test(text)) {
    return route('换天气', afterChange(text) || stripCommandLead(text), '换天气/季节')
  }
  // 4) 局部修复类。
  if (/(?:修(?:一下|下|好)?手|手部|手指|手画坏)/.test(text) && /(修|坏|畸形|修复|改|重画|画坏)/.test(text)) return route('修手', stripCommandLead(text), '修手')
  if (/(?:修(?:一下|下|好)?脸|脸部|五官|脸型)/.test(text) && /(修|修复|改|坏|重画)/.test(text)) return route('修脸', stripCommandLead(text), '修脸')
  if (/丝袜/.test(text) && /(修|破|勾丝|坏|补|重画)/.test(text)) return route('修丝袜', stripCommandLead(text), '修丝袜')
  if (/(重打光|打光|换光|改光|光线|光影)/.test(text) && /(换|改|打光|调|变成|重|调整)/.test(text)) return route('重打光', afterChange(text) || stripCommandLead(text), '重打光')
  if (/(老照片|老图|旧照片|划痕|泛黄|褪色)/.test(text) && /(修|修复|恢复|处理|去|翻新)/.test(text)) return route('老图修复', stripCommandLead(text) === text ? '' : stripCommandLead(text), '老图修复')
  // 5) 扩图。
  if (/扩图|扩展画面|扩展画幅|扩充画面|延展画面|扩大画幅|向外扩/.test(text)) {
    const ratio = /(\d{1,2})\s*[:：]\s*(\d{1,2})/.exec(text)
    const r = ratio ? `${ratio[1]}:${ratio[2]}` : '16:9'
    const rest = cleanArg(text.replace(ratio?.[0] ?? /$^/, '').replace(/扩图|扩展画面|扩展画幅|扩充画面|延展画面|扩大画幅|向外扩/g, ''))
    return route('扩图', `${r} ${rest}`.trim(), '扩图')
  }
  if (/细节增强|增强细节|细节修复/.test(text)) return route('细节增强', stripCommandLead(text), '细节增强')

  // 6) 掉/消除：先判断再换装（避免“去掉…”被当换装）。
  if (/去掉|去除|删掉|删除|移除|消除|擦掉|抹掉|拿掉|[pP]掉/.test(text)) return route('消除', afterRemove(text), '消除物件')

  // 7) 换装：明确换装或换成某套服装；泛泛“改成红色”留给通用改图。
  const arg = afterChange(text)
  const explicitOutfit = /(换装|换套|换身|换衣|换衣服|换服装|换一套|换一身|穿搭|穿成|穿上|换上)/.test(text)
  const garmentChange = arg && /(套装|西装|衬衫|裙|裤|衣|服|OL|制服|礼服|高跟鞋|鞋|帽)/i.test(arg) && /(换成|改成|改为|变成|变为|换为|换上)/.test(text)
  if (explicitOutfit || garmentChange) return route('换装', arg || stripCommandLead(text), '换装')

  // 8) 通用改图口语：交给现有 #改图（Qwen 原生编辑）。
  if (/编辑|修图|改图|[pP]\s*图|[pP]一下|修改图片|帮我改|把.{0,30}(?:换|改|修|变|去掉|加|删)/.test(text)) {
    return route('改图', text, '通用改图')
  }
  return null
}

export function selfTest() {
  const cfg = { draw: { mode: 'command' } }
  const media = [{ type: 'image', path: 'D:/tmp/a.png' }]
  const c = (name, pass) => ({ name, pass: Boolean(pass) })
  const cases = [
    c('ol 套装转换装', naturalEditRoute({ text: '编辑换成ol套装', scope: 'dm:1', media }, cfg)?.text === '#换装 ol套装'),
    c('换背景', naturalEditRoute({ text: '把背景换成海边', scope: 'dm:1', media }, cfg)?.text === '#换背景 海边'),
    c('消除', naturalEditRoute({ text: '去掉背景里的路人', scope: 'dm:1', media }, cfg)?.text === '#消除 背景里的路人'),
    c('无图不接', naturalEditRoute({ text: '编辑换成ol套装', scope: 'dm:1', media: [] }, cfg) === null),
    c('群无@不接', naturalEditRoute({ text: '编辑换成ol套装', scope: 'group:1', media, mentionsMe: false }, cfg) === null),
    c('auto 不抢', naturalEditRoute({ text: '编辑换成ol套装', scope: 'dm:1', media }, { draw: { mode: 'auto' } }) === null),
    c('纯闲聊不接', naturalEditRoute({ text: '今天天气不错', scope: 'dm:1', media }, cfg) === null),
  ]
  return { ok: cases.every((x) => x.pass), count: cases.length, cases }
}
