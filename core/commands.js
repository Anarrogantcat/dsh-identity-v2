/**
 * 指令层：以 # 开头的短命令。#绑定 / #状态 / #帮助 / #白名单。
 *
 * 为什么单独一层而不是塞进 mind：
 *   指令是**确定的**（输入决定输出），不该走模型，也不该被情绪、记忆、
 *   白名单（除绑定本身）影响。放在这里，测试能一条条断言，
 *   而且模型挂了指令照样能用 —— 这是「她坏了我还能救」的最后一根绳。
 *
 * 这一层不认识 QQ：只吃 Event，吐一句回复文本。通道层负责发出去。
 */
import { redeemCode, issueCode, codeStats, PURPOSE, PURPOSE_TEXT, isOwnerEvent } from './gate.js'
import { getCapability, runCapability as runRegisteredCapability, registerCapability, unregisterCapability } from './registry.js'
import { sceneOf } from './event.js'
import { recallDraw } from './drawRecent.js'
import { markLastRating } from './drawExperience.js'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** 命令前缀。只认这两种，别的当普通聊天 */
export const PREFIXES = Object.freeze(['#', '＃'])

/** 命令表。name 之外还接受别名 */
export const COMMANDS = Object.freeze([
  { name: '绑定', alias: ['bind'], usage: '#绑定 <8位绑定码>', desc: '用面板生成的码把自己/本群加进白名单' },
  { name: '状态', alias: ['status'], usage: '#状态', desc: '看她现在的状态' },
  { name: '帮助', alias: ['help', '?'], usage: '#帮助 [画|记忆|人设|状态]', desc: '总帮助图/主题帮助图（图卡）' },
  { name: '白名单', alias: ['whitelist'], usage: '#白名单', desc: '看当前白名单（只给主人）' },

  // ---- 记忆 ----
  { name: '记得', alias: ['remember'], usage: '#记得 <内容>', desc: '让她记一件事' },
  { name: '忘掉', alias: ['forget'], usage: '#忘掉 <关键词|序号>', desc: '让她忘掉一件事' },
  { name: '记忆', alias: ['memories'], usage: '#记忆', desc: '看她记得什么' },

  // ---- 人格 / 状态 ----
  { name: '人设', alias: ['persona'], usage: '#人设', desc: '看她现在的人设段' },
  { name: '心情', alias: ['mood'], usage: '#心情', desc: '看她的情绪数值' },
  { name: '承诺', alias: ['promises'], usage: '#承诺', desc: '看她答应过的事' },
  { name: '兑现', alias: ['done'], usage: '#兑现 <序号>', desc: '把一条承诺标成已办' },

  // ---- 画图 ----
  { name: '画', alias: ['draw', '出片', '电影感'], usage: '#画 <描述>｜#出片 <描述>（成片档）', desc: '让她画一张（Krea2 默认 Muse V4 fp8；MOSS 默认 Dirty 50 步）' },
  // 2026-12-15：主人拍板「画图不要自然语言触发，全部收进指令」。
  // 以前只能靠关键词切的分支/带图模式，每条都给它一个显式入口；#画 的描述里仍然可写风格词。
  { name: '图生图', alias: ['img2img'], usage: '#图生图 <要求>（带一张参考图）', desc: '带图重绘：保留大致构图，按新要求重新画' },
  { name: '参考图', alias: ['reference', '垫图'], usage: '#参考图 <描述>（带一张参考图）', desc: '带一张图作参考，画出新图' },
  { name: '改图', alias: ['编辑', '修图', 'p图'], usage: '#改图 <要改什么>（带原图）', desc: '按说明编辑原图（只改指定的地方，脸和构图尽量保持）' },
  { name: '换装', alias: ['换衣服', '换衣'], usage: '#换装 <服装要求>（带原图）', desc: '只换衣服：人脸、发型、姿势和构图保持' },
  { name: '换背景', alias: ['换场景'], usage: '#换背景 <背景描述>（带原图）', desc: '只换背景：前景人物保持，边缘光影自然融合' },
  { name: '换天气', alias: ['换季节'], usage: '#换天气 <天气/季节>（带原图）', desc: '换天气/季节氛围：保持主体人物与构图' },
  { name: '消除', alias: ['去杂物', '去除'], usage: '#消除 <要去掉的东西>（带原图；可再带 mask）', desc: '去掉杂物/路人/文字等并按 mask 自然补全' },
  { name: '修手', alias: ['修手部'], usage: '#修手 [要求]（带原图；可再带 mask）', desc: '局部修复手部；不重画整个人' },
  { name: '修脸', alias: ['修面部'], usage: '#修脸 [要求]（带原图；可再带 mask）', desc: '修复脸部细节，保持人物身份' },
  { name: '修丝袜', alias: ['修袜'], usage: '#修丝袜 [要求]（带原图；可再带 mask）', desc: '修复丝袜纹理/边缘/破损，局部修改' },
  { name: '重打光', alias: ['打光', '改光'], usage: '#重打光 <光影要求>（带原图）', desc: '重新打光/改色温：只改光线，保持人物与构图' },
  { name: '老图修复', alias: ['老照片修复', '修复老图'], usage: '#老图修复 [补充要求]（带原图）', desc: '去划痕/噪点/泛黄，恢复色彩与细节' },
  { name: '局部重绘', alias: ['局部修改', '重绘局部'], usage: '#局部重绘 <改动描述>（带两张图：原图 + 白改黑留的 mask）', desc: '只改白色 mask 区域，mask 外回贴原像素' },
  { name: '扩图', alias: ['扩画幅'], usage: '#扩图 16:9|16:10|4:3|3:2|1:1|3:4|2:3|9:16|21:9 [延伸描述]（带原图）', desc: '把原图向外扩到指定画幅，保持原区像素并自然延伸' },
  { name: '抠图', alias: ['透明底'], usage: '#抠图（带原图）', desc: 'RMBG 抠图，输出带 alpha 的透明底 PNG' },
  { name: '线稿上色', alias: ['草图上色', '线稿'], usage: '#线稿上色 <描述>（带线稿/草图；仅 SD15）', desc: 'SD15 线稿 ControlNet 上色（仅 SD15 专用，不冒充 Krea2/MOSS）' },
  { name: '边缘锁', alias: ['边缘控制', 'canny'], usage: '#边缘锁 <描述>（带参考原图；仅 SD15）', desc: 'SD15 Canny ControlNet 锁边缘/构图（仅 SD15 专用）' },
  { name: '区域', alias: ['区域提示', '分区提示', '分色框'], usage: '#区域 <左区描述> | <右区描述> [| 公共场景]（SD15 专用）', desc: '左右两区独立提示的 RegionalSampler（已验证，非像素级约束）' },
  { name: '细节增强', alias: ['分块细节'], usage: '#细节增强 <细节要求>（原图 + 白改黑留 mask）', desc: '只增强白色 mask 区域细节，mask 外回贴原像素' },
  { name: '三视图', alias: ['角色三视图'], usage: '#三视图 <角色描述>', desc: '固定角色 F/B/H 三视图整板（应用 yusu-tri-view 提示包，单张输出）' },
  { name: '群像', alias: ['多人合影', '多人群像'], usage: '#群像 2|3|4|5 <公共场景> | <角色1> | <角色2> ...', desc: '2–3 人 Krea2 Composer / 4–5 人 BBOX Element Framing；人数与站位可控' },
  { name: '街景群像', alias: ['街景路人', '路人群像'], usage: '#街景群像 2|3|4|5 <街景> | <角色1> | ...', desc: '街景/路人背景的群像专用入口（Composer/BBOX）' },
  { name: '主次景深', alias: ['景深分离'], usage: '#主次景深 <场景> | <前景主角> | <后景配角>', desc: '双人 Composer Free boxes + 浅景深：前景清晰主角、后景小配角' },
  { name: '电脑壁纸', alias: ['桌面壁纸', 'pc壁纸'], usage: '#电脑壁纸 <描述>', desc: '固定 2560×1440 2K 电脑壁纸模板（落盘/历史）' },
  { name: '手机壁纸', alias: ['竖屏壁纸', 'phone壁纸'], usage: '#手机壁纸 <描述>', desc: '固定 1536×2048 2K 手机壁纸模板（落盘/历史）' },
  { name: '电影宽银幕', alias: ['宽银幕', '电影画幅'], usage: '#电影宽银幕 <描述>', desc: '2520×1080 21:9 电影宽银幕模板' },
  { name: '卡牌立绘', alias: ['角色卡牌'], usage: '#卡牌立绘 <角色描述>', desc: '1024×1536 卡牌比例立绘，提示留标题/属性区' },
  { name: '轻小说封面', alias: ['小说封面', '封面排版'], usage: '#轻小说封面 <书名> | <作者> | <画面描述>', desc: '插画 + 本地固定版式中文书名/作者排版（1024×1536）' },
  { name: '卡牌排版', alias: ['卡牌标题'], usage: '#卡牌排版 <角色名> | <描述>', desc: '卡牌立绘 + 本地边框/SSR/名字牌固定版式（1024×1536）' },
  { name: '九宫格', alias: ['九宫格分镜', '分镜九宫格'], usage: '#九宫格 <画面描述>', desc: 'SD15 一次 9 格不同图 + ImageGridComposite3x3 合成 1536×1536 单张' },
  { name: '超分', alias: ['放大', '4x超分'], usage: '#超分（带原图）', desc: '4x-UltraSharp 超分放大 4 倍，落盘/历史' },
  { name: '无字净图', alias: ['去字', '无字'], usage: '#无字净图 [补充要求]（带带字原图）', desc: '去除图中文字/水印并自然补全，保留主体与构图' },
  { name: '材质', alias: ['材质专项'], usage: '#材质 黑丝|金属|皮革|丝绸|战损|真实皮肤 <描述>', desc: '材质专项模板（含黑丝尼龙/真实皮肤/金属/皮革/丝绸/战损）' },
  { name: '参数矩阵', alias: ['扫参数', '步骤矩阵'], usage: '#参数矩阵 <种子列表> | <步数列表> <描述>', desc: '种子×步数二维参数矩阵，逐张真跑、命名任务、自动归档，可续跑' },
  { name: '批量任务', alias: ['批处理', '任务批量'], usage: '#批量任务 <描述1> ; <描述2> [; ...]', desc: '提交 1–10 条任务表，逐条落盘/可查状态；失败重试/断点续跑/自动归档' },
  { name: '任务表', alias: ['任务状态', 'tasks'], usage: '#任务表 [id]', desc: '查看最近或指定批量任务表的状态、结果路径、归档路径与错误' },
  { name: '续跑', alias: ['继续任务', 'resume'], usage: '#续跑 [id]', desc: '跳过已完成，只续跑 pending/failed 任务；遇夜间/显存阈值守卫会保持暂停' },
  { name: '多图参考', alias: ['多参考', '参考融合'], usage: '#多图参考 <融合要求>（带 2–4 张参考图）', desc: 'Qwen 2.1 GH 同时接多张图（image_01..），真机融合人物/服装' },
  { name: '风格迁移', alias: ['转画风', '画风迁移'], usage: '#风格迁移 <目标风格>（带原图）', desc: '保留人物/构图，只改画风笔触色彩（Qwen 编辑）' },
  { name: '风格混合', alias: ['混合风格', '风格双拼'], usage: '#风格混合 <描述>', desc: 'Krea2 同时挂两条风格 LoRA（Flat_anime_Krea + 电影胶片 TJFilm）真机混合' },
  { name: '白模渲染', alias: ['白模转渲染'], usage: '#白模渲染 <描述>（带白模/灰模图；SD15 Canny 概念）', desc: 'SD15 Canny ControlNet 结构渲染；仅概念，非精确3D' },
  { name: '室内概念', alias: ['室内设计概念'], usage: '#室内概念 <描述>', desc: '室内设计概念效果图（仅概念，不保证精确3D/施工结构）' },
  { name: '产品概念', alias: ['产品设计概念'], usage: '#产品概念 <描述>', desc: '产品设计概念渲染图（仅概念，不是工程图）' },
  { name: '建筑概念', alias: ['建筑效果概念'], usage: '#建筑概念 <描述>', desc: '建筑外观概念效果图（仅概念，不是施工图/精确3D）' },
  { name: '姿势', alias: ['pose', '动作'], usage: '#姿势 <描述>（带姿势参考图）', desc: '照参考图的姿势/动作画一张' },
  { name: '深度', alias: ['depth', '景深'], usage: '#深度 <描述>（带参考图）', desc: '用参考图的深度/构图控制画一张' },
  { name: '动漫', alias: ['二次元', 'anime'], usage: '#动漫 <描述>', desc: '动漫/二次元画风' },
  { name: '快动漫', alias: ['秒出动漫', 'animefast'], usage: '#快动漫 <描述>', desc: '动漫快档（更快出图）' },
  { name: '精修', alias: ['高清', '细修', 'fine'], usage: '#精修 <描述>', desc: '精修高清档，细节更足、更慢' },
  { name: '双人', alias: ['duo'], usage: '#双人 <描述>', desc: '双人构图' },
  { name: '双人精修', alias: ['duofine', '双人高清'], usage: '#双人精修 <描述>', desc: '双人精修档' },
  { name: '场景', alias: ['分镜', 'scene'], usage: '#场景 <描述>', desc: '分镜/场景图' },
  { name: '场景帮助', alias: ['场景目录', '场景能力', 'scenehelp'], usage: '#场景帮助', desc: '场景能力目录帮助卡（带使用说明和指令）' },
  { name: '海报', alias: ['qwen', '文字海报'], usage: '#海报 <标题/描述>', desc: '带中文标题的海报/封面（Qwen-Image 文字引擎）' },
  { name: '快画', alias: ['快速', '快出', '草稿', 'fast'], usage: '#快画 <描述>', desc: '快速档，先出张草稿看感觉' },
  { name: '省显存', alias: ['nvfp4', '低显存'], usage: '#省显存 <描述>', desc: '省显存档（NVFP4 底模）' },
  // 2026-12-09：抽卡不归我（那张角色池卡面是另一个 bot 发的），别再抢成「画 2 张」
  { name: '抽卡', alias: ['gacha'], usage: '#抽卡', desc: '说明：抽卡不是这个 bot 的功能' },
  { name: '重画', alias: ['redraw'], usage: '#重画 [修改要求]', desc: '照上一张接着画；后面可写「这张人体不行，改自然点」' },
  { name: '矩阵', alias: ['种子矩阵', 'seedmatrix'], usage: '#矩阵 101,202,303,404 <描述>', desc: '固定提示词/参数，按多个种子真实出图（2–6 张，逐张落盘，不绕过队列/历史）' },
  { name: '差分', alias: ['角色差分', 'variants'], usage: '#差分 表情|动作|服装 <带角色锁定的描述>', desc: '固定角色生成 4 张表情/动作/服装差分（同 seed、逐张落盘）' },
  { name: '画状态', alias: ['drawstatus'], usage: '#画状态', desc: '看队列、引擎、MOSS 50 步/Spectrum、LoRA 与降档' },
  { name: '画历史', alias: ['drawhistory'], usage: '#画历史 [N]', desc: '最近画过的图/提示词；#画历史 N 看第 N 张' },
  { name: '好图', alias: ['像了', '好评'], usage: '#好图', desc: '上一张「像」：进经验库，导演下次当少样本' },
  { name: '不像', alias: ['差图'], usage: '#不像 [原因]', desc: '上一张「不像」：当反例，下次避开' },
  { name: '清显存', alias: ['freecomfy', '清缓存'], usage: '#清显存', desc: '让 ComfyUI 卸模型、释放显存和内存' },
  { name: '画帮助', alias: ['drawhelp'], usage: '#画帮助', desc: '生图帮助（出一张图卡，照着点）' },
  { name: '角色', alias: ['人设', '角色卡'], usage: '#角色 林月：黑长直、冷感｜#角色 列表｜#角色 林月 删', desc: '角色卡：存人设描写，画这个角色时自动拼进提示词' },
  { name: '定妆', alias: ['定妆图', '记住脸', '锁脸'], usage: '#定妆 林月｜#定妆 列表｜#定妆 林月 清空｜#定妆 清空（她的脸）', desc: '锁角色脸：之后画这个名字（或「这个角色」）都自动带参考图' },
  { name: '取消', alias: ['cancel'], usage: '#取消｜#取消 全部', desc: '撤掉还排着的出图（全部只给主人）' },
  { name: 'lora', alias: ['lora', 'LoRA'], usage: '#lora [序号] [强度]｜#lora 扫描｜#lora 试/采用/拒绝 <序号>｜#lora 清空', desc: '看/叠/扫描/验收本机 LoRA（按引擎）' },
  { name: '底模', alias: ['model'], usage: '#底模｜#底模 jib ｜#底模 redmix', desc: '看/切底模（MOSS: dirty/sft/base/miao/jib/yogi；K2: redmix）' },
  { name: '引擎', alias: ['engine'], usage: '#引擎 moss｜#引擎 k2', desc: '切换生图引擎（也可以一次请求里说「用 MOSS 画」）' },
  { name: '画风', alias: ['风格', 'style', 'styles'], usage: '#画风 [文字]', desc: '画风/风格帮助图卡；#画风 文字 看完整词表' },

  // ---- 视频（2026-12-11：文生视频 / 图生视频，Wan 2.2 I2V GGUF 引擎）----
  { name: '视频', alias: ['video', '出视频', '生成视频'], usage: '#视频 <描述>｜带图发「#视频 让她眨眼」= 图生视频', desc: '文生视频/图生视频：默认 5 秒横屏，约 3 分钟' },

  // ---- 语音 ----
  { name: '语音', alias: ['voice'], usage: '#语音 <内容>', desc: '把一句话用语音发出来' },
  { name: '说话', alias: ['say'], usage: '#说话 <内容>', desc: '同上，别名' },

  // ---- 群管理（仅主人/管理员）----
  { name: '撤回', alias: ['recall'], usage: '#撤回 <消息号>', desc: '撤回一条消息（需要权限）' },
  { name: '禁言', alias: ['ban'], usage: '#禁言 <QQ号> [秒]', desc: '禁言某人（需要管理员）' },
  { name: '解禁', alias: ['unban'], usage: '#解禁 <QQ号>', desc: '解除禁言（需要管理员）' },
  { name: '踢', alias: ['kick'], usage: '#踢 <QQ号>', desc: '把人移出群（需要管理员）' },
  { name: '赞', alias: ['like'], usage: '#赞 [QQ号]', desc: '给名片点赞' },
  { name: '戳', alias: ['poke'], usage: '#戳 [QQ号]', desc: '戳一戳' },
  { name: '群成员', alias: ['members'], usage: '#群成员', desc: '列出本群成员' },
  { name: '群列表', alias: ['groups'], usage: '#群列表', desc: '她所在的群' },

  // ---- 诊断 ----
  { name: '诊断', alias: ['diag'], usage: '#诊断', desc: '通道路由与能力自检（只给主人）' },
  { name: '版本', alias: ['version'], usage: '#版本', desc: '插件版本' },
])

/** 画图指令 → draw 分支。分支名只在能力层生效，命令层不碰 ComfyUI 工作流。 */
export const DRAW_BRANCH_COMMANDS = Object.freeze({
  图生图: 'img2img',
  参考图: 'reference',
  改图: 'edit',
  姿势: 'pose',
  深度: 'depth',
  动漫: 'anime',
  快动漫: 'animeFast',
  精修: 'fine',
  双人: 'duo',
  双人精修: 'duoFine',
  场景: 'scene',
  海报: 'qwen',
  快画: 'fast',
  省显存: 'fastNvfp4',
})

/**
 * 把一条文本拆成 {name, args}。
 * 不是指令返回 {ok:false, code:'not-command'}，调用方据此放行给聊天。
 */
export function parse(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return { ok: false, code: 'empty' }
  const first = raw[0]
  if (!PREFIXES.includes(first)) return { ok: false, code: 'not-command' }

  // 去掉前缀后按空白切；中文习惯不打空格，所以「#绑定ABCD1234」也要能拆
  const body = raw.slice(1).trim()
  if (!body) return { ok: false, code: 'no-name' }

  const m = body.match(/^(\S+?)(?:\s+([\s\S]*))?$/)
  const head = (m?.[1] ?? '').trim()
  const rest = (m?.[2] ?? '').trim()

  // 形如「#绑定ABCD1234」：把已知命令名从头部摘出来，剩下的当参数。
  //
  // 顺序要紧：**长命令名优先**。
  // 「#画状态」如果先匹到「画」，会被当成「#画 状态」去画一张叫"状态"的图。
  // 所以按名字长度从长到短试，长的先命中。
  const sorted = [...COMMANDS].sort((a, b) => b.name.length - a.name.length)
  for (const c of sorted) {
    const names = [c.name, ...(c.alias ?? [])].sort((a, b) => b.length - a.length)
    for (const n of names) {
      if (head === n) return { ok: true, name: c.name, args: rest, raw }
      // 中文命令后直接跟参数（没有空格）
      if (head.startsWith(n) && head.length > n.length && /[^\x00-\x7F]/.test(n)) {
        return { ok: true, name: c.name, args: head.slice(n.length).trim() || rest, raw }
      }
    }
  }
  return { ok: false, code: 'unknown-command', name: head, raw }
}

/** 帮助只出图卡，不再有文字版（主人 2026-12-10：不要文字版帮助） */
const HELP_HINT = '发 #帮助 看图。'

/** 主题 → 帮助图卡（assets/help/*.png，由 docs/help/build-cards.mjs 生成） */
const HELP_CARDS = Object.freeze({
  '': 'help-main.png',
  '画': 'draw-help.png',
  '图生图': 'draw-help.png',
  '参考图': 'draw-help.png',
  '改图': 'draw-help.png',
  '换装': 'draw-help.png',
  '换背景': 'draw-help.png',
  '换天气': 'draw-help.png',
  '消除': 'draw-help.png',
  '修手': 'draw-help.png',
  '修脸': 'draw-help.png',
  '修丝袜': 'draw-help.png',
  '重打光': 'draw-help.png',
  '老图修复': 'draw-help.png',
  '局部重绘': 'draw-help.png',
  '扩图': 'draw-help.png',
  '抠图': 'draw-help.png',
  '线稿上色': 'draw-help.png',
  '边缘锁': 'draw-help.png',
  '区域': 'draw-help.png',
  '细节增强': 'draw-help.png',
  '三视图': 'draw-help.png',
  '群像': 'draw-help.png',
  '街景群像': 'draw-help.png',
  '主次景深': 'draw-help.png',
  '电脑壁纸': 'draw-help.png',
  '手机壁纸': 'draw-help.png',
  '电影宽银幕': 'draw-help.png',
  '卡牌立绘': 'draw-help.png',
  '轻小说封面': 'draw-help.png',
  '卡牌排版': 'draw-help.png',
  '九宫格': 'draw-help.png',
  '超分': 'draw-help.png',
  '无字净图': 'draw-help.png',
  '材质': 'draw-help.png',
  '参数矩阵': 'draw-help.png',
  '批量任务': 'draw-help.png',
  '任务表': 'draw-help.png',
  '续跑': 'draw-help.png',
  '多图参考': 'draw-help.png',
  '风格迁移': 'draw-help.png',
  '风格混合': 'draw-help.png',
  '白模渲染': 'draw-help.png',
  '室内概念': 'draw-help.png',
  '产品概念': 'draw-help.png',
  '建筑概念': 'draw-help.png',
  '姿势': 'draw-help.png',
  '深度': 'draw-help.png',
  '动漫': 'draw-help.png',
  '快动漫': 'draw-help.png',
  '精修': 'draw-help.png',
  '双人': 'draw-help.png',
  '双人精修': 'draw-help.png',
  '场景': 'scene-help.png',
  '场景帮助': 'scene-help.png',
  '场景目录': 'scene-help.png',
  '场景能力': 'scene-help.png',
  'scenehelp': 'scene-help.png',
  '快画': 'draw-help.png',
  '省显存': 'draw-help.png',
  '海报': 'draw-help.png',
  '画帮助': 'draw-help.png',
  '画风': 'style-help.png',
  '画风帮助': 'style-help.png',
  '重画': 'draw-help.png',
  '画图': 'draw-help.png',
  '生图': 'draw-help.png',
  '记忆': 'memory-help.png',
  '人设': 'persona-help.png',
  '状态': 'status-help.png',
  '诊断': 'status-help.png',
  '排查': 'status-help.png',
  'lora': 'lora-help.png',
  'LoRA': 'lora-help.png',
  '叠层': 'lora-help.png',
  '画状态': 'draw-help.png',
  '画历史': 'draw-help.png',
  '种子': 'draw-help.png',
  '风格': 'style-help.png',
  '风格帮助': 'style-help.png',
  '张数': 'draw-help.png',
  '去噪': 'draw-help.png',
  '负面': 'draw-help.png',
  '视频': 'video-help.png',
  'video': 'video-help.png',
  '出视频': 'video-help.png',
})

function helpCard(topic = '') {
  const file = HELP_CARDS[String(topic ?? '').trim()]
  if (!file) return null
  const p = fileURLToPath(new URL(`../assets/help/${file}`, import.meta.url))
  return existsSync(p) ? { type: 'image', path: p, name: '帮助.png' } : null
}

/** 简洁状态文本（不查磁盘，只回答「在不在」这类基本问题） */
export function statusText(ctx = {}) {
  const g = codeStats()
  const parts = [
    `主人：${ctx.owners?.length ? ctx.owners.length + ' 位' : '还没认主'}`,
    `群白名单：${ctx.groups?.length ?? 0}`,
    `私聊白名单：${ctx.dmUsers?.length ?? 0}`,
    `待用绑定码：${g.live}`,
  ]
  return `状态：${parts.join('，')}`
}

/**
 * 执行一条指令。
 *
 * @param {{ev:object, cfg:object, save?:Function, now?:number}} req
 * @returns {Promise<{handled:boolean, ok:boolean, code?:string, say?:string}>}
 */
export async function dispatch(req = {}) {
  const ev = req.ev ?? {}
  const cfg = req.cfg ?? {}
  const p = parse(ev.text)
  if (!p.ok) {
    // 「带了 # 但名字不认识」仍然是指令 —— 要回帮助，不能当聊天放过去，
    // 否则用户打错命令会得到一段莫名其妙的闲聊回复。
    if (p.code === 'unknown-command') {
      return { handled: true, ok: false, code: 'unknown-command', say: `不认识的命令。${HELP_HINT}` }
    }
    return { handled: false, ok: false, code: p.code }
  }

  switch (p.name) {
    case '帮助': {
      // 「#帮助 底模」= 底模表（动态渲染，不是静态 png）
      if (/^(底模|模型|model)$/.test(String(p.args ?? '').trim())) {
        return runCapability('底模', '表', req)
      }
      // 有图卡就回图卡（主人 2026-12-08：对应指令也要有帮助图）。
      const card = helpCard(p.args)
      if (card) return { handled: true, ok: true, say: '', media: [card] }
      if (p.args === '') return { handled: true, ok: true, say: HELP_HINT }
      // 「#帮助 种子」这类没预置主题图的指令：按 COMMANDS 动态渲一张单条指令小卡；
      // 渲染失败（没浏览器/截图超时）再退回一行文本，保证帮助始终可用。
      {
        const one = COMMANDS.find((c) => c.name === p.args || (c.alias ?? []).includes(p.args))
        if (one) {
          try {
            const { renderCommandCard } = await import('../capability/help-card.js')
            const card = await renderCommandCard(one)
            if (card.ok) return { handled: true, ok: true, say: '', media: [{ type: 'image', path: card.png, name: `${one.name}帮助.png` }] }
          } catch {}
        }
        return { handled: true, ok: true, say: one ? `${one.usage}\n  ${one.desc}` : `没有这个命令：${p.args}。发 #帮助 看全部。` }
      }
    }

    case '状态':
      return {
        handled: true,
        ok: true,
        say: statusText({
          owners: cfg?.roles?.owners,
          groups: cfg?.scope?.groups,
          dmUsers: cfg?.scope?.dmUsers,
        }),
      }

    case '白名单': {
      const owners = cfg?.roles?.owners ?? []
      const isOwner = requireOwner(ev, cfg)
      if (!isOwner) {
        // 不给名单本身：告诉了陌生人就有社工价值
        return { handled: true, ok: false, code: 'not-allowed', say: '这个只有主人能看。' }
      }
      const fmt = (arr) => (Array.isArray(arr) && arr.length ? arr.join('、') : '（空）')
      return {
        handled: true,
        ok: true,
        say: [
          `主人：${fmt(owners)}`,
          `群白名单：${fmt(cfg?.scope?.groups)}`,
          `私聊白名单：${fmt(cfg?.scope?.dmUsers)}`,
        ].join('\n'),
      }
    }

    case '绑定': {
      const code = String(p.args ?? '').trim()
      if (!code) {
        return {
          handled: true,
          ok: false,
          code: 'bad_request',
          say: '用法：#绑定 <8 位绑定码>（在面板里生成）',
        }
      }
      const r = await redeemCode({ code, ev, cfg, save: req.save, now: req.now })
      if (!r.ok) {
        const map = {
          not_found: '绑定码不对。',
          expired: '绑定码过期了，去面板重新生成一个。',
          bad_scope: '这个码不能在这里用。',
          write_failed: '码是对的，但保存失败，稍后再试。',
        }
        return { handled: true, ok: false, code: r.code, say: map[r.code] ?? `绑定失败：${r.error ?? r.code}` }
      }
      const what = PURPOSE_TEXT[r.data.purpose] ?? r.data.purpose
      return {
        handled: true,
        ok: true,
        say: r.data.already ? `已经绑过了（${what}）。` : `绑定成功：${what}。现在可以发 #帮助 看命令。`,
      }
    }

    // ---- 记忆 ----
    case '记得':
    case '忘掉':
    case '记忆':
      return runMemory(p.name, p.args, req)

    // ---- 人格 / 情绪 / 承诺 ----
    case '人设': {
      // 人格蒸馏的候选区（2026-12-11 主人要求「按你的建议」做）：
      //   #人设 候选 / #人设 采纳 2 / #人设 拒绝 2
      // 采纳/拒绝会真的写配置，所以只认主人。
      const sub = String(p.args ?? '').trim()
      if (/^(候选|待采纳|candidates?|pending)$/i.test(sub)) return runPersonaLearn('候选', '', req)
      const adoptM = sub.match(/^(?:采纳|通过|adopt)\s*#?(\S+)$/i)
      if (adoptM?.[1]) return runPersonaLearn('采纳', adoptM[1], req)
      const rejectM = sub.match(/^(?:拒绝|不要|reject)\s*#?(\S+)$/i)
      if (rejectM?.[1]) return runPersonaLearn('拒绝', rejectM[1], req)
      // 「#人设 列表 / #人设 list」历史上有群友当 #角色 列表 用（2026-12-11 主人实测：
      // 带参数时 persona 把「列表」吞了，什么也没回）。这类写法转去角色卡列表。
      if (/^(列表|清单|list|全部|所有)$/i.test(sub)) {
        return runCapability('角色', '列表', req)
      }
      return runPersona(p.name, p.args, req)
    }
    case '心情':
    case '承诺':
    case '兑现':
      return runPersona(p.name, p.args, req)

    // ---- 画图 / 语音 ----
    case '抽卡':
      return {
        handled: true,
        ok: true,
        say: '抽卡不归我管呀——那张卡面是另一个 bot 发的。要图直接发「#画 …」，我给你写真图。',
      }
    case '画': {
      // #出片 / #电影感 是 #画 的别名，parse 后只剩 name='画'，成片档的关键词不能在动词层丢掉。
      // 不指定 branch，让 draw 先走正常的角色锁脸/画风识别；正文补回「出片」即可命中成片计划。
      if (/^[#＃]\s*(?:出片|电影感)(?=$|\s|[^\x00-\x7F])/.test(String(p.raw ?? ''))) {
        return runCapability('画', `出片${p.args ? ` ${p.args}` : ''}`, req)
      }
      return runCapability('画', p.args, req)
    }
    case '画状态':
      return runCapability('画状态', p.args, req)
    case '清显存':
      return runCapability('清显存', {}, req)
    case '画历史':
    case '取消':
    case '语音':
    case '说话':
      return runCapability(p.name, p.args, req)

    // ---- 重画：复用这个会话最近一次画图请求的原话 ----
    case '重画': {
      const last = recallDraw(ev.scope)
      if (!last) {
        return { handled: true, ok: false, code: 'no_recent_draw', say: '还没画过什么呢。先用 #画 说一句想画什么。' }
      }
      const extra = String(p.args ?? '').trim()
      return runCapability('画', `${last.text}${extra ? `，${extra}` : ''}`, req, { branch: last.branch || null, plan: last.plan || null })
    }
    case '矩阵':
    case '差分':
      // 与 #画 一样只问能力注册表；具体解析/批量执行/落盘留档都在 capability 层。
      return runCapability(p.name, p.args, req)
    case '换装':
    case '换背景':
    case '换天气':
    case '消除':
    case '修手':
    case '修脸':
    case '修丝袜':
    case '重打光':
    case '老图修复':
    case '局部重绘':
    case '扩图':
    case '抠图':
    case '线稿上色':
    case '边缘锁':
    case '区域':
    case '细节增强':
    case '三视图':
    case '群像':
    case '街景群像':
    case '主次景深':
    case '电脑壁纸':
    case '手机壁纸':
    case '电影宽银幕':
    case '卡牌立绘':
    case '轻小说封面':
    case '卡牌排版':
    case '九宫格':
    case '超分':
    case '无字净图':
    case '材质':
    case '参数矩阵':
    case '批量任务':
    case '任务表':
    case '续跑':
    case '多图参考':
    case '风格迁移':
    case '风格混合':
    case '白模渲染':
    case '室内概念':
    case '产品概念':
    case '建筑概念':
      return runCapability(p.name, p.args, req)
    case '图生图':
    case '参考图':
    case '改图':
    case '姿势':
    case '深度':
    case '动漫':
    case '快动漫':
    case '精修':
    case '双人':
    case '双人精修':
    case '海报':
    case '快画':
    case '省显存':
      return runCapability('画', p.args, req, { branch: DRAW_BRANCH_COMMANDS[p.name] })

    // ---- 场景：允许 #场景 帮助 / #场景 目录 看场景能力卡；其余才走场景图分支 ----
    case '场景': {
      if (/^(帮助|help|目录|能力|教程|用法|怎么用)$/i.test(String(p.args ?? '').trim())) {
        const card = helpCard('场景帮助')
        if (card) return { handled: true, ok: true, say: '', media: [card] }
      }
      return runCapability('画', p.args, req, { branch: 'scene' })
    }
    case '场景帮助': {
      const card = helpCard('场景帮助')
      if (card) return { handled: true, ok: true, say: '', media: [card] }
      return { handled: true, ok: true, say: '场景帮助图卡还没生成，先发 #画帮助 或 #帮助 看总图。' }
    }

    // ---- 定妆（她的脸）：全局资产，只给主人改 ----
    case '定妆':
      // 她的脸只有主人能改；群友锁自己的角色由能力层按 owner 判定（2026-12-09 修：原先这里一刀切拦死群友）
      return runCapability(p.name, p.args, req)

    // ---- 角色卡：给作者存人设，画角色时自动拼人设段 ----
    case '角色':
      return runCapability(p.name, p.args, req)

    // ---- 生图帮助：出一张图卡（旧插件行为；token 0，不走模型）----
    case '好图':
    case '不像': {
      const note = String(p.args ?? '').trim()
      const r = await markLastRating(p.name === '好图' ? 'up' : 'down', note)
      if (!r.ok) {
        return { handled: true, ok: false, code: r.code ?? 'not_saved', say: r.error ?? '没记上。' }
      }
      return {
        handled: true,
        ok: true,
        say:
          p.name === '好图'
            ? '记住了，这句算好图：「' + r.text + '」'
            : '记下了，这句算不像：「' + r.text + '」' + (note ? '（' + note + '）' : ''),
      }
    }
    case '画帮助': {
      const png = fileURLToPath(new URL('../assets/help/draw-help.png', import.meta.url))
      if (!existsSync(png)) {
        return { handled: true, ok: true, say: '画帮助图没生成，发 #帮助 看总图。' }
      }
      return {
        handled: true,
        ok: true,
        say: '',
        media: [{ type: 'image', path: png, name: '生图帮助.png' }],
      }
    }

    // ---- 视频：文生视频 / 图生视频（带图 = 首帧）----
    case '视频': {
      const arg = String(p.args ?? '').trim()
      if (/^(帮助|help|教程|用法|怎么用)$/i.test(arg)) {
        const card = helpCard('视频')
        if (card) return { handled: true, ok: true, say: '', media: [card] }
      }
      return runCapability(p.name, p.args, req)
    }

    // ---- LoRA 清单 / 叠加 ----
    case 'lora':
      return runLora(p.args, req)

    // ---- 画风/风格清单（#画风）：不判断命中，只列「能说什么」 ----
    case '画风': {
      const arg = String(p.args ?? '').trim()
      if (!/^(文字|列表|list|text|词表)$/i.test(arg)) {
        const card = helpCard('画风')
        if (card) return { handled: true, ok: true, say: '', media: [card] }
      }
      const { viewPacks } = await import('../capability/promptPacks.js')
      const packs = viewPacks(cfg?.draw?.promptPacks ?? []).filter((x) => x.enabled !== false)
      const GROUP = { comp: '构图', light: '光线', lens: '镜头', mat: '材质', style: '画风', theme: '题材', yusu: '整套画风' }
      const by = new Map()
      for (const x of packs) {
        const g = GROUP[String(x.id).split('-')[0]] ?? '其他'
        if (!by.has(g)) by.set(g, [])
        by.get(g).push(x)
      }
      const lines = ['能说的画风/风格词（写在 #画 的描述里会自动补进提示词；不会单独触发出图）：']
      for (const [g, list] of by) {
        lines.push(`\n【${g}】`)
        for (const x of list) {
          lines.push(`${x.name}：${x.keywords.slice(0, 4).join('/')}${x.src === 'user' ? '（自定义）' : ''}`)
        }
      }
      lines.push('\n用法示例：#画 日系水彩，雨夜街角的少女。只发「日系水彩」不会开画。')
      lines.push('提示：短句才自动补风格词；长/详细提示词原样保留。看图形版发 #画风（不带文字）。')
      return { handled: true, ok: true, say: lines.join('\n') }
    }

    // ---- 引擎 / 底模（只给主人改，问了才给看）----
    case '底模':
    case '引擎':
      return runCapability(p.name, p.args, req)

    // ---- 群管理 / 互动 / 名册 ----
    case '撤回':
    case '禁言':
    case '解禁':
    case '踢':
    case '赞':
    case '戳':
    case '群成员':
    case '群列表':
      return runAdmin(p.name, p.args, req)

    // ---- 诊断 ----
    case '诊断': {
      if (!requireOwner(ev, cfg)) {
        return { handled: true, ok: false, code: 'not-allowed', say: '只有主人能看诊断。' }
      }
      const actor = req.actor ?? null
      const lines = ['诊断：']
      lines.push(`  通道：${actor ? '已接上' : '未接上'}`)
      if (actor?.status) {
        const st = actor.status()
        lines.push(`  状态：${st.state ?? '?'}｜重连 ${st.attempts ?? 0}｜积压 ${st.backlog ?? 0}`)
        if (st.selfId) lines.push(`  自己的号：${st.selfId}`)
      }
      if (actor?.probeCapabilities) {
        const caps = await actor.probeCapabilities()
        const on = Object.entries(caps).filter(([, v]) => v).map(([k]) => k)
        const off = Object.entries(caps).filter(([, v]) => !v).map(([k]) => k)
        lines.push(`  可用：${on.length ? on.join('、') : '（无）'}`)
        if (off.length) lines.push(`  不可用：${off.join('、')}`)
      } else {
        lines.push('  能力探测：未接上')
      }
      return { handled: true, ok: true, say: lines.join('\n') }
    }

    case '版本': {
      try {
        const pkg = await import('../package.json', { with: { type: 'json' } })
        return { handled: true, ok: true, say: `dsh-identity-v2 ${pkg.default?.version ?? '(未知)'}` }
      } catch {
        return { handled: true, ok: true, say: 'dsh-identity-v2（版本读不到）' }
      }
    }

    default:
      // 命令在表里但没实现：如实说，不假装做成了
      return {
        handled: true,
        ok: false,
        code: 'not_implemented',
        say: `#${p.name} 还没实现。`,
      }
  }
}

/* ---------------- 各命令的实现 ---------------- */

/** 只有主人能做的事，统一在这里判 */
function requireOwner(ev, cfg) {
  return isOwnerEvent(ev, cfg)
}

/** 记忆类命令。真正写盘交给 core/memory.js */
async function runMemory(name, args, req) {
  const memory = await import('./memory.js')
  const ev = req.ev ?? {}
  const cfg = req.cfg ?? {}

  if (name === '记得') {
    const text = String(args ?? '').trim()
    if (!text) return { handled: true, ok: false, code: 'bad_request', say: '用法：#记得 <要记的事>' }
    // 复用 memory.add：传一条合成出来的事件，跟真实聊天走同一条写入路径
    const r = await memory.add({ ...ev, text }, { cfg, now: req.now })
    if (!r?.ok) return { handled: true, ok: false, code: r?.code, say: `没记住：${r?.error ?? '未知原因'}` }
    return { handled: true, ok: true, say: `记住了：${text.slice(0, 40)}` }
  }

  if (name === '忘掉') {
    const key = String(args ?? '').trim()
    if (!key) return { handled: true, ok: false, code: 'bad_request', say: '用法：#忘掉 <关键词 或 序号>' }
    const list = await memory.query({ scope: ev.scope, cfg, bump: false, limit: 200 })
    const items = Array.isArray(list?.data) ? list.data : []
    if (!items.length) return { handled: true, ok: true, say: '这个域里我还没记过什么。' }
    // 序号（从 1 开始）或关键词
    const idx = Number(key)
    let target = null
    if (Number.isInteger(idx) && idx >= 1 && idx <= items.length) target = items[idx - 1]
    else target = items.find((m) => String(m.text ?? '').includes(key)) ?? null
    if (!target) return { handled: true, ok: false, code: 'not_found', say: `没找到和「${key}」有关的记忆。` }
    const r = await memory.forget(ev.scope, target.id)
    if (!r?.ok) return { handled: true, ok: false, code: r?.code, say: `没忘掉：${r?.error ?? '未知原因'}` }
    return { handled: true, ok: true, say: `忘了：${String(target.text ?? '').slice(0, 40)}` }
  }

  // #记忆
  const list = await memory.query({ scope: ev.scope, cfg, bump: false, limit: 50 })
  const items = Array.isArray(list?.data) ? list.data : []
  if (!items.length) return { handled: true, ok: true, say: '这个域里我还没记过什么。' }
  const lines = [`我记得 ${items.length} 件事：`]
  for (const [i, m] of items.slice(0, 10).entries()) {
    lines.push(`  ${i + 1}. ${String(m.text ?? '').slice(0, 50)}`)
  }
  if (items.length > 10) lines.push(`  …还有 ${items.length - 10} 件`)
  return { handled: true, ok: true, say: lines.join('\n') }
}

/** 人格 / 情绪 / 承诺 */
async function runPersona(name, args, req) {
  const ev = req.ev ?? {}
  const cfg = req.cfg ?? {}

  if (name === '人设') {
    const persona = await import('./persona.js')
    const built = persona.buildPersona?.({
      scope: ev.scope,
      scene: sceneOf(ev.scope),
      budget: cfg?.persona?.maxChars ?? 1400,
      baseText: cfg?.persona?.base ?? '',
    }) ?? null
    const text = typeof built === 'string' ? built : String(built?.text ?? built?.data?.text ?? '')
    if (!text) return { handled: true, ok: false, code: 'not_configured', say: '人设段没生成出来。' }
    return { handled: true, ok: true, say: text.slice(0, 800) }
  }

  if (name === '心情') {
    const mood = await import('./mood.js')
    const cur = await mood.snapshot?.({}) ?? null
    const v = cur?.data?.seven ?? cur?.seven ?? {}
    const parts = Object.entries(v)
      .filter(([, val]) => typeof val === 'number')
      .map(([k, val]) => `${k} ${Number(val).toFixed(2)}`)
    return { handled: true, ok: true, say: parts.length ? `心情：${parts.join('，')}` : '情绪读不出来。' }
  }

  if (name === '承诺') {
    const promise = await import('./promise.js')
    const list = await promise.all()
    const items = (Array.isArray(list?.data?.items) ? list.data.items : [])
      .filter((x) => x?.status === 'open' || x?.status === 'overdue')
      .sort((a, b) => Number(a.when ?? 0) - Number(b.when ?? 0))
    if (!items.length) return { handled: true, ok: true, say: '我这边没有还挂着的承诺。' }
    const lines = [`还答应着 ${items.length} 件事：`]
    for (const [i, p] of items.slice(0, 10).entries()) {
      lines.push(`  ${i + 1}. ${String(p.what ?? '').slice(0, 50)}${p.when ? `（${new Date(p.when).toLocaleDateString()} 前）` : ''}`)
    }
    return { handled: true, ok: true, say: lines.join('\n') }
  }

  // #兑现 <序号>
  const idx = Number(String(args ?? '').trim())
  if (!Number.isInteger(idx) || idx < 1) {
    return { handled: true, ok: false, code: 'bad_request', say: '用法：#兑现 <序号>（先用 #承诺 看序号）' }
  }
  const promise = await import('./promise.js')
  const list = await promise.all()
  const items = (Array.isArray(list?.data?.items) ? list.data.items : [])
    .filter((x) => x?.status === 'open' || x?.status === 'overdue')
    .sort((a, b) => Number(a.when ?? 0) - Number(b.when ?? 0))
  const target = items[idx - 1]
  if (!target) return { handled: true, ok: false, code: 'not_found', say: `没有第 ${idx} 条承诺。` }
  if (!requireOwner(ev, cfg) && String(target.who ?? '') !== String(ev.who ?? '')) {
    return { handled: true, ok: false, code: 'not-allowed', say: '这条承诺不是你交代的，不能替她标成已办。' }
  }
  const r = await promise.done(target.scope, target.id, { at: req.now, result: '由用户确认已办' })
  if (!r?.ok) return { handled: true, ok: false, code: r?.code, say: `没标成：${r?.error ?? '未知原因'}` }
  return { handled: true, ok: true, say: `办完了：${String(target.what ?? '').slice(0, 40)}` }
}

/**
 * 画图 / 语音：交给能力注册表，命令层不认具体实现。
 *
 * 阶段 7 之前这里是 switch + 动态 import draw/queue：
 * 「谁负责画」被写死在命令层，加一个能力就要改命令层。
 * 现在命令层只做三件事：拼参数、问注册表、把结果翻译成回复。
 * 没注册的能力要说「没接上」，而不是假装跑了一遍。
 */
async function runCapability(name, args, req, opts = {}) {
  const ev = req.ev ?? {}
  const cfg = req.cfg ?? {}
  // #说话 是 #语音 的别名：别名在命令层归一，能力只认一个 id
  const id = name === '说话' ? '语音' : String(name)
  const text = String(args ?? '').trim()

  const cap = getCapability(id)
  if (!cap) {
    return { handled: true, ok: false, code: 'not_configured', say: `能力「${id}」还没接上。` }
  }

  // 生图分支：首词是分支名才当分支，否则整句是描述（「#画 场景 猫」vs「#画 猫」）
  const BRANCH_WORDS = Object.freeze({
    快速: 'fast', fast: 'fast',
    精细: 'fine', fine: 'fine',
    动漫: 'anime', anime: 'anime',
    双人: 'duo', duo: 'duo',
    场景: 'scene', scene: 'scene',
  })
  let branch = opts.branch ?? null
  // #重画 复用的上一张 plan：只带回可跨配置保持的引擎/profile/底模/画布，
  // 不把旧 LoRA 账本硬塞回来（否则会绕过当前手动/自动预算）。
  const reuse = opts.plan && typeof opts.plan === 'object' ? opts.plan : null
  const planArgs = reuse
    ? {
        ...(['krea2', 'moss', 'qwen'].includes(String(reuse.engine || '')) ? { engine: String(reuse.engine) } : {}),
        ...(reuse.moss?.model ? { mossModel: String(reuse.moss.model) } : {}),
        ...(reuse.moss?.profile && reuse.moss.profile !== 'auto' ? { mossProfile: String(reuse.moss.profile) } : {}),
        ...(Number(reuse.canvas?.width) && Number(reuse.canvas?.height)
          ? { canvas: { width: Number(reuse.canvas.width), height: Number(reuse.canvas.height), why: '重画复用上一张 plan 画布' } }
          : {}),
      }
    : {}
  let body = text
  if (id === '画' && !branch) {
    const m = /^(\S+)\s+([\s\S]+)$/.exec(text)
    if (m && BRANCH_WORDS[m[1].toLowerCase()]) {
      branch = BRANCH_WORDS[m[1].toLowerCase()]
      body = m[2].trim()
    }
  }
  // 「#图生图 0.3 …」的命令词被剥掉了，但强度解析要靠这个词。给它补回去，既保留 0.3 的写法，
  // 也不让正文里出现「图生图」三个字时影响提示词——原来的自然说法本来就是这样传的。
  if (id === '画' && branch === 'img2img' && !/图生图/i.test(body)) body = `图生图 ${body}`

  // 会话身份也要带给能力：存盘分类（群-<id>/私聊-<id>）靠 message scene/groupKey/userKey。
  // 2026-12-08 的坑：这三个没传，#画 出的图全落进「群-0」——
  // 队列路径（mind.runDraw）传了，命令路径漏了，看起来像「分类功能坏了」。
  const scene = ev.scene ?? sceneOf(ev.scope)
  const userKey = String(ev.who ?? '')
  const groupKey = scene === 'group' ? String(ev.scope ?? '').replace(/^group:/, '') : ''

  const r = await runRegisteredCapability(id, { text: body, ev, scene, userKey, groupKey, branch, ...planArgs }, { cfg })
  if (!r?.ok) {
    return { handled: true, ok: false, code: r?.code ?? 'error', say: r?.error ?? `能力「${id}」没跑成。` }
  }

  const d = r.data ?? {}
  // 语音只回文本，合成在连接层；图交给上层发（能力不足时 outbound 降级）
  if (d.voice) return { handled: true, ok: true, say: '', voice: String(d.voice) }
  // 生图先落盘再发：核心不揣字节，只把路径当媒体引用带上去（通道层决定怎么发）
  const media = []
  if (d.saved?.path) media.push({ type: 'image', ref: String(d.saved.path) })
  else if (Array.isArray(d.media)) media.push(...d.media)
  return { handled: true, ok: true, say: d.say ?? '好了。', media: media.length ? media : null }
}

/**
 * #lora：本机 LoRA 清单 / 叠一条 / 撤掉。
 *
 * 旧插件有 #lora 清单卡（lib/card.js）和「#lora 4 0.6」编号叠加；
 * 新插件先做文本版：清单 = 说明表 + ComfyUI 实装合并，叠的那条写进
 * cfg.draw.loras.overlay，下一张画由 draw 并进 explicit 来源。
 * 不复制旧库的「组合/风格包」，先把「看得见、可指定」补上。
 */
/** 读压测结论（#lora 压测生成）；没跑过就返回空表，清单照常出。 */
function loraVerdicts() {
  try {
    const url = new URL('../assets/comfyui/lora-probe.json', import.meta.url)
    const raw = JSON.parse(fs.readFileSync(url, 'utf8'))
    const items = Array.isArray(raw) ? raw : (raw.items ?? [])
    const map = new Map()
    for (const it of items) {
      if (!it?.name) continue
      map.set(it.name.replace(/\.safetensors$/, ''), it.verdict ?? '有效')
    }
    return map
  } catch { return new Map() }
}

async function loraText(entries, cat) {
  const tracked = entries.filter((e) => e.tracked).length
  const head = cat.localOk
    ? `本机 ${cat.total} 条 LoRA，${tracked} 条有说明。`
    : `只读到说明表 ${entries.length} 条（ComfyUI 没连上：${cat.localError}）。`
  const pending = entries.filter((e) => e.status === 'pending').length
  const lines = [head + (pending ? `其中 ${pending} 条待验收（不会自动挂）。` : '') + '发「#lora 序号 [强度]」按该条引擎叠一条（默认 0.7，0.1-1.5）；「#lora 扫描」登记新文件；「#lora 采用 序号 / 拒绝 序号」；「#lora 清空」撤。']
  let group = ''
  entries.forEach((e, i) => {
    if (e.group !== group) {
      group = e.group
      lines.push(`【${group}】`)
    }
    const tag = !e.tracked ? '·未登记' : e.arch ? `·${e.arch}${e.role ? '/' + e.role : ''}` : ''
    const status = e.status === 'tested' ? ' ·已采用' : e.status === 'pending' ? ' ·待验收' : e.status === 'rejected' ? ' ·已拒绝' : ''
    const warn = status || ''
    lines.push(`${i + 1}. ${e.label}${tag}${warn} — ${e.desc || '（没写说明）'}`)
  })
  return lines.join('\n')
}

async function runLora(args, req) {
  const cfg = req.cfg ?? {}
  const text = String(args ?? '').trim()
  const [{ catalog, pick, normalizeEngine }, cfgMod] = await Promise.all([import('../capability/lora-catalog.js'), import('./infra/config.js')])
  const cat = await catalog(cfg?.draw?.serviceUrl)
  const entries = cat.entries ?? []
  if (!entries.length) {
    return { handled: true, ok: false, code: 'not_configured', say: '读不到 LoRA：' + (cat.localError || '本机没装 LoRA，说明表也空') }
  }

  const drawLoras = cfg.draw && typeof cfg.draw === 'object' ? (cfg.draw.loras ??= {}) : {}

  // v2 本地 LoRA Intake：扫描只读 metadata/哈希并登记 pending；不调用 LLM、不需余额。
  if (/^(扫描|扫描新条|scan)$/i.test(text)) {
    const { scanLoras } = await import('../capability/loraIntake.js')
    const r = await scanLoras({ dir: cfg?.draw?.loraScanDir || cfg?.draw?.loraDir || undefined })
    if (!r.ok) return { handled: true, ok: false, code: 'scan_failed', say: r.error || '扫描失败' }
    return {
      handled: true,
      ok: true,
      say: `LoRA 扫描完：目录 ${r.dir} 共 ${r.total} 条；新登记 ${r.added}、文件变化 ${r.changed}、清理已删除 ${r.removed ?? 0}、未变 ${r.unchanged}、读失败 ${r.errors}、待验收 ${r.pending}。待验收不会自动挂；可发 #lora 文本 查看，认可后发 #lora 采用 <序号>。`,
    }
  }
  const decision = text.match(/^(采用|采纳|adopt|通过|拒绝|reject|不要)\s+(\d+)(?:\s+.*)?$/i)
  if (decision) {
    const adopt = /^(采用|采纳|adopt|通过)$/i.test(decision[1])
    if (!requireOwner(req.ev ?? {}, cfg)) return { handled: true, ok: false, code: 'not-allowed', say: '采用/拒绝 LoRA 只有主人能改。' }
    const target = entries[Number(decision[2]) - 1]
    if (!target) return { handled: true, ok: true, say: `没这个序号：${decision[2]}。发 #lora 文本 看清单。` }
    const { setLoraStatus } = await import('../capability/loraIntake.js')
    const r = await setLoraStatus(target.name, adopt ? 'tested' : 'rejected')
    if (!r.ok) return { handled: true, ok: false, code: 'not_saved', say: r.error || '没保存' }
    return { handled: true, ok: true, say: `「${target.label || target.name}」已${adopt ? '采用（tested，可进自动匹配候选）' : '拒绝（不会自动挂，文件记录保留）'}。` }
  }
  const abCmd = text.match(/^(试|试跑|测试|ab)\s+(\d+)$/i)
  if (abCmd) {
    if (!requireOwner(req.ev ?? {}, cfg)) return { handled: true, ok: false, code: 'not-allowed', say: 'A/B 试跑要占 GPU，只有主人能发。' }
    const target = entries[Number(abCmd[2]) - 1]
    if (!target) return { handled: true, ok: true, say: `没这个序号：${abCmd[2]}。发 #lora 文本 看清单。` }
    if (String(target.role || '') === 'accel') return { handled: true, ok: true, say: '加速条不能这样裸试；它要同时改底模/步数/scheduler，走对应 profile 后再验收。' }
    const { runLoraAb } = await import('../capability/loraAb.js')
    const r = await runLoraAb({ cfg, entry: target })
    if (!r.ok) {
      return { handled: true, ok: false, code: 'ab_failed', say: `A/B 没跑完：${r.error || '未知原因'}。两张都没成功就不算验收。`, media: [] }
    }
    const media = []
    if (r.base?.path) media.push({ type: 'image', path: r.base.path, name: 'lora-ab-base.png' })
    if (r.plus?.path) media.push({ type: 'image', path: r.plus.path, name: 'lora-ab-plus.png' })
    return {
      handled: true,
      ok: true,
      say: `「${target.label || target.name}」A/B 完：第一张无候选、第二张 +候选 ×${target.suggestedStrength ?? 0.7}；${r.same ? '两张字节完全相同（可能同图/未生效）' : '有明显像素变化'}。证据已记本地，尚未采用；看完发 #lora 采用 ${abCmd[2]} 或 #lora 拒绝 ${abCmd[2]}。`,
      media,
    }
  }

  // 「#lora 压测」：本机 87 支逐支实跑的结论卡（2026-12-09 主人要；与「#底模 压测」同一份数据）
  if (/压测|probe/i.test(text)) {
    const { renderProbeCard } = await import('../capability/lora-report.js')
    const card = await renderProbeCard()
    if (card.ok) {
      return {
        handled: true,
        ok: true,
        say: '压测结论在上面：红色是同图/秒回（底座不认，等于没装），绿色是有效。',
        media: [{ type: 'image', path: card.png, name: 'lora-压测.png' }],
      }
    }
    return { handled: true, ok: false, code: 'card_failed', say: '压测卡没渲染出来：' + card.reason }
  }

  // 默认就是图卡（「#lora」不带参数）：实时读本机清单、渲染成图卡；渲染失败退回文本清单。
  // 想看文本（方便复制编号/存到别处）：发「#lora 文本」。
  if (!text || /^(图|图片|卡片|图卡)$/.test(text)) {
    const { renderLoraCard } = await import('../capability/lora-card.js')
    const card = await renderLoraCard(entries, { title: '本机 LoRA 清单' })
    if (card.ok) {
      return {
        handled: true,
        ok: true,
        say: `本机 ${entries.length} 条 LoRA（有说明的 ${entries.filter((e) => e.tracked).length} 条）。`,
        media: [{ type: 'image', path: card.png, name: 'lora-清单.png' }],
      }
    }
    return {
      handled: true,
      ok: true,
      say: `（清单图没渲染出来：${card.reason}，先把文本清单发你）\n` + (await loraText(entries, cat)),
    }
  }

  if (/^(文本|清单|列表|text)$/.test(text)) {
    return { handled: true, ok: true, say: await loraText(entries, cat) }
  }

  if (!text) {
    return { handled: true, ok: true, say: await loraText(entries, cat) }
  }

  if (false) {
    const tracked = entries.filter((e) => e.tracked).length
    const head = cat.localOk
      ? `本机 ${cat.total} 条 LoRA，${tracked} 条有说明。`
      : `只读到说明表 ${entries.length} 条（ComfyUI 没连上：${cat.localError}）。`
    const lines = [head + '发「#lora 序号 [强度]」叠一条（默认 0.7，0.1-1.5）；「#lora 清空」撤。']
    let group = ''
    entries.forEach((e, i) => {
      if (e.group !== group) {
        group = e.group
        lines.push(`【${group}】`)
      }
      const tag = !e.tracked ? '·未登记' : e.arch ? `·${e.arch}` : ''
      lines.push(`${i + 1}. ${e.label}${tag} — ${e.desc || '（没写说明）'}`)
    })
    return { handled: true, ok: true, say: lines.join('\n') }
  }

  const save = async (patch) => {
    if (typeof req.saveConfig === 'function') return req.saveConfig(patch)
    return cfgMod.saveConfig(patch)
  }

  if (['清空', '清除', '无', '默认'].includes(text)) {
    delete drawLoras.overlay
    const r = await save({ draw: { loras: { overlay: [] } } })
    if (r && r.ok === false) return { handled: true, ok: false, code: 'not_saved', say: '撤掉了，但没存进配置：' + (r.error ?? '未知原因') }
    return { handled: true, ok: true, say: 'LoRA 叠层撤了，回到默认组。' }
  }

  const append = /^(加|追加|叠|add|\+)\s*/i.test(text)
  const body = text.replace(/^(加|追加|叠|add|\+)\s*/i, '').trim()
  const m = body.match(/^(\d+)(?:\s+([0-9.]+))?$/)
  const pickItem = m ? entries[Number(m[1]) - 1] : pick(entries, body)
  if (!pickItem || pickItem.group === '__nsfw__') {
    return { handled: true, ok: true, say: `没这条：${text}。发 #lora 看清单。` }
  }
  // v2：手动 #lora 按“该条所属引擎”叠加，不再写死只能 krea2。
  // 加速条（4step/8step）不能裸挂：它必须同时改底模/步数/scheduler/sigmas，走完整 profile。
  const targetEngine = normalizeEngine(pickItem.arch)
  if (targetEngine !== 'krea2' && targetEngine !== 'moss') {
    return { handled: true, ok: true, say: `「${pickItem.label}」${pickItem.arch ? `是 ${pickItem.arch} 架构` : '还没登记架构'}，不能手动挂到 krea2/moss 上。` }
  }
  if (String(pickItem.role || '') === 'accel') {
    return { handled: true, ok: true, say: `「${pickItem.label}」是实验加速条（4/8 步蒸馏），不能当普通 #lora 裸挂；常规 MOSS 只分 50（官方质量）/25（轻量）两档，日常不启用这些实验加速条。` }
  }
  const strength = m?.[2] !== undefined ? Number(m[2]) : 0.7
  if (!Number.isFinite(strength) || strength < 0.1 || strength > 1.5) {
    return { handled: true, ok: true, say: '强度给 0.1 到 1.5 之间，常用 0.5-0.8。' }
  }

  const cur = Array.isArray(drawLoras.overlay) ? drawLoras.overlay.slice() : []
  let next
  if (append && cur.length) {
    next = cur.filter((x) => x?.name !== pickItem.name)
    if (next.length >= 4) return { handled: true, ok: true, say: '最多叠 4 条。先「#lora 清空」再来。' }
    next.push({ name: pickItem.name, strength, engine: targetEngine, subBase: pickItem.subBase || '', role: pickItem.role || '' })
  } else {
    next = [{ name: pickItem.name, strength, engine: targetEngine, subBase: pickItem.subBase || '', role: pickItem.role || '' }]
  }

  // 冲突检测：只拦真冲突（两个角色/写实vs动漫/同一条重复）；身材类可共存（主人 2026-12-08 纠正）。
  // 叠之前就拦，别等出图走形了才说「好像不太对」。
  const { checkConflicts: conflictsOf } = await import('../capability/lora-catalog.js')
  const defaults = Array.isArray(drawLoras.defaults) ? drawLoras.defaults : []
  const clash = conflictsOf([...defaults, ...next], entries)
  const labelOf = (n) => entries.find((e) => e.name === n)?.label ?? String(n).replace(/\.safetensors$/, '')
  // 手动优先：同类/同名的自动/默认条由 LoraPlan 让位，不再在这里直接拒绝手动条。
  const hardNote = clash.hard.length ? `（手动优先：「${labelOf(clash.hard[0].a)}」和「${labelOf(clash.hard[0].b)}」${clash.hard[0].reason}；下张图自动/默认同类条会让位）` : ''
  const softNote = clash.soft.length ? `（提醒：「${labelOf(clash.soft[0].a)}」和「${labelOf(clash.soft[0].b)}」${clash.soft[0].reason}，效果会互相稀释）` : ''

  const r = await save({ draw: { loras: { overlay: next } } })
  if (r && r.ok === false) return { handled: true, ok: false, code: 'not_saved', say: '叠上了，但没存进配置：' + (r.error ?? '未知原因') }
  const engineNote = targetEngine === 'moss'
    ? '；下张 #画 将走 MOSS（若那张不是硬约束的 #改图/#海报）'
    : ''
  const warn = !pickItem.tracked ? '（这条没登记架构，按当前默认引擎试）' : ''
  return {
    handled: true,
    ok: true,
    say: `${append && next.length > 1 ? '再叠上' : '叠上'}「${pickItem.label}」×${strength}${engineNote}${warn}${hardNote}${softNote}，下一张画就带；想撤发「#lora 清空」。`,
  }
}

/**
 * 人格蒸馏候选区：查看 / 采纳 / 拒绝。
 * 采纳会真改配置（persona.adopted），所以只认主人或群管理员。
 */
async function runPersonaLearn(action, arg, req) {
  const ev = req.ev ?? {}
  const cfg = req.cfg ?? {}
  // 候选区会展示原话证据（可能来自私聊）；连「候选」查看也必须先过主人/管理员门，
  // 不能先输出再校验。采纳/拒绝更是写配置。
  const isOwner = requireOwner(ev, cfg)
  const role = String(ev.senderRole ?? '')
  if (!isOwner && role !== 'owner' && role !== 'admin') {
    return { handled: true, ok: false, code: 'not-allowed', say: '这个只有主人能看。' }
  }
  const { loadPersona, adoptAndPersist, rejectAndPersist, KINDS } = await import('./personaLearn.js')
  const { saveConfig } = await import('./infra/config.js')

  const { data } = await loadPersona(cfg)
  const list = Array.isArray(data.candidates) ? data.candidates : []

  if (action === '蒸馏') {
    const { distillPersona } = await import('./personaLearn.js')
    const r = await distillPersona({ cfg })
    if (!r.ok) return { handled: true, ok: false, say: '蒸馏没成：' + (r.reason ?? r.code ?? '未知原因') }
    const added = Number(r.added ?? (Array.isArray(r.candidates) ? r.candidates.length : 0)) || 0
    return {
      handled: true,
      ok: true,
      say: '蒸了一锅：从 ' + Number(r.lines ?? 0) + ' 句真话里提了 ' + added + ' 条候选，已写进候选区。要收哪条：「#人设 采纳 1」，也可以到面板「学习与蒸馏」里点选。',
    }
  }

  if (action === '候选') {
    if (!list.length) {
      return {
        handled: true,
        ok: true,
        say: '人格候选区现在空的。我会从最近的对话里攒经验，攒够了自己蒸一锅——到时候这里会出现 3-5 条带原话证据的候选。',
      }
    }
    const lines = list.slice(0, 8).map((c, i) => (i + 1) + '. [' + (KINDS[c.kind] ?? '习惯') + '] ' + c.text + (c.evidence ? '（原话：' + c.evidence + '）' : ''))
    return {
      handled: true,
      ok: true,
      say: [
        ...lines,
        '',
        '共 ' + list.length + ' 条候选，我只按证据提的，不编。',
        '要收下哪条：「#人设 采纳 2」；不要哪条：「#人设 拒绝 2」。采纳会写进人设，下次说话就带。',
      ].join('\n'),
    }
  }

  const idx = Number(arg)
  const byIndex = Number.isInteger(idx) && idx >= 1 && idx <= list.length
  const target = byIndex ? list[idx - 1] : list.find((c) => c.id === arg)
  if (!target) return { handled: true, ok: false, code: 'not_found', say: '没有这条候选，发「#人设 候选」看看编号。' }

  if (action === '采纳') {
    const r = await adoptAndPersist({ cfg, id: target.id, saveConfig })
    if (!r.ok) return { handled: true, ok: false, code: r.code ?? 'not_saved', say: '没存进去：' + (r.error ?? r.code ?? '未知原因') }
    return {
      handled: true,
      ok: true,
      say: '收下「' + r.adopted.text + '」（' + (KINDS[r.adopted.kind] ?? '习惯') + '）。已写进人设，说话时会带；不想要了发「#人设 列表」看采纳清单。',
    }
  }

  const r = await rejectAndPersist({ cfg, id: target.id })
  if (!r.ok) return { handled: true, ok: false, code: r.code ?? 'not_saved', say: '没删掉：' + (r.code ?? '未知原因') }
  return { handled: true, ok: true, say: '不要「' + r.rejected.text + '」，从候选区删了。' }
}

/** 群管理 / 点赞 / 戳 / 名册：一律要主人或管理员 */
async function runAdmin(name, args, req) {  const ev = req.ev ?? {}
  const cfg = req.cfg ?? {}
  const actor = req.actor ?? null // 连接层对象，由上层注入

  const isOwner = requireOwner(ev, cfg)
  // 群里 sender.role 是 owner/admin 也算有权限
  const role = String(ev.senderRole ?? '')
  const hasGroupPower = role === 'owner' || role === 'admin'
  if (!isOwner && !hasGroupPower) {
    return { handled: true, ok: false, code: 'not-allowed', say: '这个要管理员才能用。' }
  }
  if (!actor) {
    return { handled: true, ok: false, code: 'not_configured', say: '通道能力还没接上。' }
  }

  const argv = String(args ?? '').trim().split(/\s+/).filter(Boolean)
  const groupId = sceneOf(ev.scope) === 'group' ? String(ev.scope).slice(6) : null

  switch (name) {
    case '撤回': {
      const id = argv[0]
      if (!id) return { handled: true, ok: false, code: 'bad_request', say: '用法：#撤回 <消息号>' }
      const r = await actor.recall(id)
      return { handled: true, ok: r.ok, code: r.code, say: r.ok ? '撤了。' : `撤不了：${r.error}` }
    }
    case '禁言': {
      const uid = argv[0]
      if (!uid || !groupId) return { handled: true, ok: false, code: 'bad_request', say: '用法：#禁言 <QQ号> [秒]（只能在群里用）' }
      const sec = Number(argv[1]) || 600
      const r = await actor.admin('ban', { group_id: Number(groupId), user_id: Number(uid), duration: sec })
      return { handled: true, ok: r.ok, code: r.code, say: r.ok ? `禁言 ${sec} 秒。` : `没禁成：${r.error}` }
    }
    case '解禁': {
      const uid = argv[0]
      if (!uid || !groupId) return { handled: true, ok: false, code: 'bad_request', say: '用法：#解禁 <QQ号>' }
      const r = await actor.admin('ban', { group_id: Number(groupId), user_id: Number(uid), duration: 0 })
      return { handled: true, ok: r.ok, code: r.code, say: r.ok ? '解开了。' : `没解开：${r.error}` }
    }
    case '踢': {
      const uid = argv[0]
      if (!uid || !groupId) return { handled: true, ok: false, code: 'bad_request', say: '用法：#踢 <QQ号>（只能在群里用）' }
      const r = await actor.admin('kick', { group_id: Number(groupId), user_id: Number(uid), reject_add_request: false })
      return { handled: true, ok: r.ok, code: r.code, say: r.ok ? '踢了。' : `没踢成：${r.error}` }
    }
    case '赞': {
      const uid = argv[0] || ev.who
      const r = await actor.like(uid, 5)
      return { handled: true, ok: r.ok, code: r.code, say: r.ok ? '赞了。' : `没赞成：${r.error}` }
    }
    case '戳': {
      const uid = argv[0] || ev.who
      const r = await actor.poke(uid, groupId)
      return { handled: true, ok: r.ok, code: r.code, say: r.ok ? '戳了。' : `没戳成：${r.error}` }
    }
    case '群成员': {
      if (!groupId) return { handled: true, ok: false, code: 'bad_request', say: '只能在群里用。' }
      const r = await actor.roster('members', groupId)
      const list = Array.isArray(r.data) ? r.data : []
      if (!r.ok) return { handled: true, ok: false, code: r.code, say: `查不到：${r.error}` }
      const lines = [`本群 ${list.length} 人：`]
      for (const m of list.slice(0, 15)) {
        lines.push(`  ${m.user_id} ${m.card || m.nickname || ''}${m.role && m.role !== 'member' ? `（${m.role}）` : ''}`)
      }
      if (list.length > 15) lines.push(`  …还有 ${list.length - 15} 人`)
      return { handled: true, ok: true, say: lines.join('\n') }
    }
    case '群列表': {
      const r = await actor.roster('groups')
      const list = Array.isArray(r.data) ? r.data : []
      if (!r.ok) return { handled: true, ok: false, code: r.code, say: `查不到：${r.error}` }
      const lines = [`我在 ${list.length} 个群：`]
      for (const g of list.slice(0, 20)) lines.push(`  ${g.group_id} ${g.group_name ?? ''}`)
      return { handled: true, ok: true, say: lines.join('\n') }
    }
    default:
      return { handled: true, ok: false, code: 'not_implemented', say: `#${name} 还没实现。` }
  }
}

/* ---------------- 自检 ---------------- */
export async function selfTest() {
  const cases = []
  const c = (name, pass, got) => cases.push({ name, pass, got })

  // ---- parse ----
  c('普通聊天不算指令', parse('今天天气不错').code === 'not-command')
  c('空文本不算', parse('   ').code === 'empty')
  c('#帮助 能认', parse('#帮助').ok === true && parse('#帮助').name === '帮助')
  c('全角 # 也认', parse('＃状态').ok === true && parse('＃状态').name === '状态')
  c('别名 help 能认', parse('#help').name === '帮助')
  c('带空格参数', parse('#绑定 ABCD2345').name === '绑定' && parse('#绑定 ABCD2345').args === 'ABCD2345')
  c('不带空格的中文参数', parse('#绑定ABCD2345').name === '绑定' && parse('#绑定ABCD2345').args === 'ABCD2345')
  c('未知命令要报出来', parse('#拉黑他').code === 'unknown-command')
  c('只有井号', parse('#').code === 'no-name')

  // ---- 帮助 ----
  c('帮助里有绑定和状态', COMMANDS.some((x) => x.name === '绑定') && COMMANDS.some((x) => x.name === '状态'))

  // ---- dispatch：不需要配置的 ----
  {
    const r = await dispatch({ ev: { text: '#帮助' }, cfg: {} })
    c('帮助能执行', r.handled === true && r.ok === true && ((Array.isArray(r.media) && r.media.length > 0) || /#绑定/.test(r.say ?? '')))
  }
  {
    const r = await dispatch({ ev: { text: '闲聊' }, cfg: {} })
    c('非指令不接管（交回聊天）', r.handled === false)
  }
  {
    const r = await dispatch({ ev: { text: '#状态' }, cfg: { roles: { owners: ['a'] }, scope: { groups: ['1'], dmUsers: [] } } })
    c('状态能报出数量', r.ok === true && /群白名单：1/.test(r.say), r.say)
  }

  // ---- 重画：没画过就给提示（真画的那条不在这里跑，免得测试依赖 ComfyUI）----
  {
    const r = await dispatch({ ev: { text: '#重画', scope: 'g-none' }, cfg: {} })
    c('#重画 没画过时给提示', r.ok === false && /还没画过/.test(r.say ?? ''), r.say)
    c('帮助里有重画', COMMANDS.some((x) => x.name === '重画'))
  }

  // ---- 定妆只给主人 ----
  {
    const cfg = { roles: { owners: ['boss'] } }
    c('#定妆 能认（带参数）', parse('#定妆').ok === true && parse('#定妆 清空').args === '清空')
    c('帮助里有定妆', COMMANDS.some((x) => x.name === '定妆'))
    const other = await dispatch({ ev: { text: '#定妆', who: 'stranger' }, cfg })
    // 主人校验在能力层（capability/builtin.js 的定妆）；命令层只保证路由对
    c('定妆指令路由到定妆能力', /能力「定妆」/.test(other.say ?? ''), other.say)
  }

  // ---- 白名单只有主人能看 ----
  {
    const cfg = { roles: { owners: ['boss'] }, scope: { groups: ['g1'], dmUsers: ['u1'] } }
    const mine = await dispatch({ ev: { text: '#白名单', who: 'boss' }, cfg })
    c('主人能看白名单', mine.ok === true && /g1/.test(mine.say), mine.say)
    const other = await dispatch({ ev: { text: '#白名单', who: 'stranger' }, cfg })
    c('陌生人看不到名单内容', other.ok === false && !/g1/.test(other.say ?? ''), other.say)
  }

  // ---- 绑定不带码 ----
  {
    const r = await dispatch({ ev: { text: '#绑定', who: 'u', scope: 'dm:u' }, cfg: { roles: {}, scope: {} } })
    c('不带码给用法提示', r.ok === false && /用法/.test(r.say), r.say)
  }

  // ---- 绑定：真的写进配置 ----
  {
    const issued = issueCode({ purpose: 'dm' })
    const cfg = { roles: { owners: ['boss'] }, scope: { groups: [], dmUsers: [], enforce: true } }
    const r = await dispatch({
      ev: { text: `#绑定 ${issued.data.code}`, who: 'newbie', scope: 'dm:newbie' },
      cfg,
      save: async () => ({ ok: true }),
    })
    c('绑定成功后进私聊名单', r.ok === true && cfg.scope.dmUsers.includes('newbie'), JSON.stringify(cfg.scope.dmUsers))
    c('回话说绑定成功', /绑定成功/.test(r.say ?? ''), r.say)
  }

  // ---- 绑定：错码 ----
  {
    const r = await dispatch({
      ev: { text: '#绑定 ZZZZZZZZ', who: 'x', scope: 'dm:x' },
      cfg: { roles: {}, scope: {} },
    })
    c('错码要说码不对', r.ok === false && /不对/.test(r.say), r.say)
  }

  // ---- 绑定：群码在私聊里用要拒 ----
  {
    const issued = issueCode({ purpose: 'group' })
    const r = await dispatch({
      ev: { text: `#绑定${issued.data.code}`, who: 'x', scope: 'dm:x' },
      cfg: { roles: { owners: ['b'] }, scope: { groups: [], dmUsers: [] } },
    })
    c('群码不能在私聊用', r.ok === false && /不能在这里用/.test(r.say), r.say)
  }

  // ---- 未知命令给帮助 ----
  {
    const r = await dispatch({ ev: { text: '#拉黑他' }, cfg: {} })
    c('未知命令回帮助', r.handled === true && r.ok === false && /#帮助|命令/.test(r.say), r.say)
  }

  // ---- 命令表完整性 ----
  {
    c('命令表至少 25 条（对齐旧版主要功能）', COMMANDS.length >= 25, String(COMMANDS.length))
    // 每条命令都要有 usage 和 desc，否则帮助里会出现空白行
    const bad = COMMANDS.filter((x) => !x.usage || !x.desc)
    c('每条命令都有用法和说明', bad.length === 0, bad.map((x) => x.name).join(','))
    // 名字不能重复，否则 parse 会永远命中第一条
    const names = COMMANDS.map((x) => x.name)
    c('命令名不重复', new Set(names).size === names.length)
  }

  // ---- 新命令能被 parse 认出 ----
  {
    for (const n of ['记得', '忘掉', '记忆', '人设', '心情', '承诺', '兑现', '画', '画状态', '语音', '说话', '撤回', '禁言', '踢', '赞', '戳', '群成员', '群列表', '诊断', '版本']) {
      c(`#${n} 能被认出`, parse(`#${n}`).ok === true && parse(`#${n}`).name === n, parse(`#${n}`).code)
    }
  }

  // ---- 权限：群管理命令对陌生人必须拒 ----
  {
    const cfg = { roles: { owners: ['boss'] }, scope: { enforce: true } }
    for (const n of ['撤回', '禁言', '踢', '群成员', '群列表']) {
      const r = await dispatch({ ev: { text: `#${n} 123`, who: 'stranger', scope: 'group:1' }, cfg })
      c(`#${n} 陌生人用不了`, r.ok === false && r.code === 'not-allowed', r.code)
    }
    // 主人也要有人接才能用 —— 没接上要明确说，不能假装做了
    const r = await dispatch({ ev: { text: '#撤回 1', who: 'boss', scope: 'group:1' }, cfg, actor: null })
    c('接了但通道没上时明确说', r.ok === false && r.code === 'not_configured', r.code)
  }

  // ---- 诊断只有主人能看 ----
  {
    const cfg = { roles: { owners: ['boss'] } }
    const other = await dispatch({ ev: { text: '#诊断', who: 'x' }, cfg })
    c('#诊断 挡住非主人', other.ok === false && other.code === 'not-allowed', other.code)
    const mine = await dispatch({ ev: { text: '#诊断', who: 'boss' }, cfg, actor: null })
    c('#诊断 主人能看（即使通道没接）', mine.handled === true, mine.say)
  }

  // ---- 语音命令把要说的话带回上层 ----
  {
    // 命令层只问注册表，所以自检得先把内置能力装进去（生产里由 bootstrap 装）。
    // 放在自检里动态 import：core 不许静态依赖 capability/（G7）。
    const { capabilityEntries } = await import('../capability/builtin.js')
    for (const entry of capabilityEntries()) registerCapability(entry)

    const r = await dispatch({ ev: { text: '#语音 在的呀', who: 'u' }, cfg: { scope: { enforce: false } } })
    c('语音命令带回要念的文本', r.ok === true && r.voice === '在的呀', JSON.stringify(r).slice(0, 80))
    const empty = await dispatch({ ev: { text: '#语音', who: 'u' }, cfg: { scope: { enforce: false } } })
    c('语音没给内容时提示用法', empty.ok === false && /用法/.test(empty.say ?? ''), empty.say)

    // 没注册的能力要说没接上，不能假装跑过
    unregisterCapability('语音')
    const gone = await dispatch({ ev: { text: '#语音 在吗', who: 'u' }, cfg: { scope: { enforce: false } } })
    c('能力没注册时明确说没接上', gone.ok === false && gone.code === 'not_configured', gone.code)
  }

  // ---- 能力参数：会话身份必须传给能力（2026-12-08：不传 → 图全落群-0） ----
  {
    let got = null
    registerCapability({
      id: '画',
      provider: 'test',
      timeoutMs: 1000,
      run: async ({ params }) => {
        got = params ?? null
        return { ok: true, data: { say: '好了' } }
      },
    })
    try {
      const g = await dispatch({ ev: { text: '#画 猫', who: 'u1', scope: 'group:123456789' }, cfg: {} })
      c('能力收到 scene/groupKey/userKey', g.ok === true && got?.scene === 'group' && got?.groupKey === '123456789' && got?.userKey === 'u1', JSON.stringify(got))
      const dm = await dispatch({ ev: { text: '#画 猫', who: 'u2', scope: 'dm:u2' }, cfg: {} })
      c('私聊 groupKey 为空、userKey 带上', dm.ok === true && got?.groupKey === '' && got?.userKey === 'u2', JSON.stringify(got))
    } finally {
      unregisterCapability('画')
    }
  }

  return { ok: cases.every((x) => x.pass), cases }
}
