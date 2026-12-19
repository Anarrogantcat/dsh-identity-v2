/**
 * 生成主题帮助图（和 draw-help.html 同一套视觉语言）。
 *
 * 一份样式 + 每张卡自己的内容 → docs/help/*.html（draw-help 是手写的，不在这里）。
 * 渲成 PNG 交给命令层（帮助 -> media），这一步不在插件运行时里跑。
 *
 * 用法：node docs/help/build-cards.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { viewPacks } from '../../capability/promptPacks.js'

const css = `
  :root{
    --bg:#0b0f17; --card:#121a27; --card2:#0e1520;
    --line:#1e2a3c; --line2:#26344a;
    --ink:#edf4ff; --ink2:#b9c9dd; --ink3:#8799b1;
    --cyan:#5fd3e8; --pink:#f0a0b8; --amber:#f2c078; --violet:#b5a7f7; --green:#8fd694;
    --mono:"Cascadia Mono","JetBrains Mono",Consolas,monospace;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  body{
    width:900px;background:
      radial-gradient(900px 420px at 8% -6%, #16263c 0%, transparent 60%),
      radial-gradient(760px 380px at 96% 0%, #231a2e 0%, transparent 55%),
      radial-gradient(circle at 1px 1px, rgba(151,187,231,.055) 1px, transparent 0) 0 0/22px 22px,
      var(--bg);
    color:var(--ink);font-family:"Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;
    padding:28px 26px 22px;font-size:13.2px;line-height:1.6;
  }
  header{position:relative;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:20px;padding-bottom:14px}
  header::after{content:"";position:absolute;left:0;right:0;bottom:0;height:1px;background:linear-gradient(90deg,rgba(95,211,232,.34),rgba(176,150,255,.17),transparent)}
  .title{font-size:25px;font-weight:800;letter-spacing:.3px;display:flex;align-items:center;gap:9px;color:#f4f9ff;text-shadow:0 2px 24px rgba(95,211,232,.18)}
  .sub{margin-top:6px;color:var(--ink3);font-size:12px}
  .sub b{color:var(--ink2);font-weight:600}
  .chips{display:flex;gap:7px;flex-wrap:wrap;margin-top:10px}
  .chip{font-family:var(--mono);font-size:11px;padding:4px 10px;border-radius:999px;border:1px solid var(--line2);color:var(--ink2);background:rgba(17,26,38,.88);white-space:nowrap}
  .chip.hot{border-color:rgba(95,211,232,.55);color:#c7f2fb;background:rgba(95,211,232,.11);box-shadow:0 0 0 1px rgba(95,211,232,.06) inset}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:13px;align-items:start}
  .full{grid-column:1 / -1}
  .card{position:relative;overflow:hidden;border:1px solid rgba(71,96,130,.72);border-radius:16px;padding:16px 18px 13px;
    background:
      radial-gradient(260px 130px at 102% -16%, color-mix(in srgb, var(--acc,var(--cyan)) 12%, transparent), transparent 65%),
      linear-gradient(180deg,var(--card) 0%, var(--card2) 100%);
    box-shadow:inset 0 1px 0 rgba(255,255,255,.045),0 12px 28px -22px rgba(0,0,0,.95)}
  .card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;border-radius:16px 0 0 16px;background:var(--acc,var(--line2));opacity:.9}
  .h{display:flex;align-items:center;gap:9px;margin-bottom:10px}
  .idx{font-family:var(--mono);font-size:11px;font-weight:800;color:#0b0f17;background:var(--acc,var(--cyan));width:20px;height:20px;border-radius:6px;display:grid;place-items:center;box-shadow:0 3px 10px -6px var(--acc,var(--cyan))}
  .h .t{font-size:14.5px;font-weight:750;color:var(--ink);letter-spacing:.01em}
  .h .tag{margin-left:auto;font-size:10px;color:var(--ink3);border:1px solid var(--line2);border-radius:999px;padding:1px 7px;background:rgba(9,17,28,.35)}
  .row{display:grid;grid-template-columns:118px 1fr;gap:11px;padding:6px 0;border-top:1px dashed rgba(38,52,74,.55)}
  .two{display:grid;grid-template-columns:1fr 1fr;gap:0 24px}
  .two > div{min-width:0}
  .two > div + div{border-left:1px solid #ffffff14;padding-left:22px}
  .two .row{grid-template-columns:100px 1fr}
  .row:first-of-type{border-top:0}
  .k{font-family:var(--mono);font-size:11.8px;color:var(--acc,var(--cyan));font-weight:650;line-height:1.45;word-break:break-word}
  .v{color:var(--ink2);font-size:12.3px;line-height:1.62}
  .v b{color:var(--ink);font-weight:650}
  .v em{color:var(--amber);font-style:normal}
  .v code{font-family:var(--mono);font-size:11px;color:#d6eaff;background:#0b1421;border:1px solid var(--line);border-radius:5px;padding:0 4px}
  footer{margin-top:18px;padding-top:11px;border-top:1px solid var(--line);display:flex;justify-content:space-between;gap:16px;color:var(--ink3);font-size:11px}
  footer b{color:var(--ink2);font-weight:600}
`

// 帮助卡共用样式：video-help.html 用 <link> 引它，保证七张卡同一套视觉
writeFileSync(new URL('./card.css', import.meta.url), css, 'utf8')
// draw-help.html 是手写正文，但样式与其它卡同源；每次生成时同步内联样式，
// 避免改了共用的 css 却漏掉最大的一张帮助卡。
try {
  const drawUrl = new URL('./draw-help.html', import.meta.url)
  const old = readFileSync(drawUrl, 'utf8')
  const next = old.replace(/(<style>)[\s\S]*?(<\/style>)/, (_m, a, b) => `${a}\n${css}${b}`)
  if (next !== old) writeFileSync(drawUrl, next, 'utf8')
} catch {
  /* 手写卡不存在也不挡其它卡生成 */
}

const FISH = '<svg width="26" height="19" viewBox="0 0 30 22" style="flex:0 0 auto"><path d="M2 11c4-6 11-7 16-4 3 2 5 4 7 4 0 0-2 2-7 4-5 3-12 2-16-4z" fill="#5fd3e8"/><circle cx="9" cy="10" r="1.6" fill="#0b0f17"/><path d="M21 8c2-2 5-3 7-2-1 2-2 4-2 5 0 1 1 3 2 5-2 1-5 0-7-2z" fill="#5fd3e8"/></svg>'

const escHtml = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))
const BUILTIN_PACKS = viewPacks([])
const packOf = (id) => BUILTIN_PACKS.find((p) => p.id === id)
const packRow = (id, example) => {
  const p = packOf(id)
  if (!p) return null
  return [
    escHtml(p.name),
    `<b>${escHtml(p.keywords.slice(0, 8).join(' / '))}</b><br>${example ? `示例 <code>${escHtml(example)}</code><br>` : ''}${escHtml(p.desc)}`,
  ]
}
const rowsOf = (ids, examples = {}) => ids.map((id) => packRow(id, examples[id])).filter(Boolean)

const cards = {
  'help-main': {
    emoji: '🐋',
    title: `有哪些指令`,
    sub: `大肥鱼 v2 · 一条住在群里的鲸鱼娘；聊天自然搭话，画图/改图走指令（带图改图口语自动转）`,
    chips: ['@ 鲸鱼', '#帮助', '#画', '#换装', '#场景帮助', '#视频', '#人设 候选', '#诊断'],
    h: 1000,
    blocks: [
      { wide: true, acc: 'cyan', tag: '先看这', head: '怎么叫她', rows: [
        ['@ 她 / 叫「鲸鱼」', '群里只在她被点到时接话，不硬插嘴'],
        ['私聊 / 群聊', '私聊聊什么都行；群里 <b>@ 她</b> 或叫「鲸鱼」。画图/改图默认发 <b># 指令</b>；带图明确改图口语自动转对应指令，普通「画个猫」仍只聊天'],
        ['带图 + 描述', '她会看图里的内容（图直接进模型，不是只看到「图片」两个字）；带图说「编辑换成ol套装 / 把背景换成海边 / 去掉路人」会转到 <code>#换装</code> / <code>#换背景</code> / <code>#消除</code>（群里照旧要 @ 她）'],
      ] },
      { wide: true, two: true, acc: 'pink', tag: '图卡', head: '常见命令', rows: [
        ['#帮助 画', '生图帮助图卡（最全）'],
        ['#帮助 lora', '4 槽上限、按引擎手动叠层、扫描/试跑/采用、未验收不自动'],
        ['#帮助 记忆', '对应主题的帮助卡'],
        ['#lora', '本机清单（编号+引擎/角色+状态）；<code>#lora 扫描</code> 登记新文件，<code>#lora 试/采用/拒绝</code>'],
        ['#画 &lt;描述&gt;', '画图只认指令：默认 Krea2 / Muse V4 fp8；MOSS 默认 Dirty 50 步 + Spectrum；描述里可写风格词，详见 <code>#帮助 画</code>'],
        ['#图生图 / #参考图', '带图重绘 / 带图参考出新图；另有 <code>#改图</code> <code>#姿势</code> <code>#深度</code>'],
        ['#改图 / #重画', '带图改一处走 Qwen 原生编辑；<code>#重画 [修改要求]</code> 带上一张提示词重画，6 小时内有效'],
        ['#换装 / #换背景 / #换天气', '带原图只改指定部分：身份、姿势、构图保持；带图直接说「编辑换成ol套装」会自动转 <code>#换装 ol套装</code>'],
        ['#消除 / #修手 / #修脸 / #修丝袜', '带原图；再带同尺寸 mask（白=改，黑=留）走局部重绘，mask 外回贴原像素（实测手/脸/丝袜修复）'],
        ['#重打光 / #老图修复 / #局部重绘 / #扩图 / #抠图', '重打光只改光线；老图修复去划痕泛黄；扩图支持 16:9…21:9；抠图 RMBG-2.0 输出透明底 RGBA'],
        ['#线稿上色 / #三视图 / #群像 / #街景群像', 'SD15 线稿/边缘/区域/细节（#边缘锁 / #区域 / #细节增强）；角色三视图、2–5 人群像、主次景深；#差分 表情/动作/服装'],
        ['#电脑壁纸 / #手机壁纸 / #轻小说封面 / #卡牌排版', '固定画幅与本地中文版式；另有 #电影宽银幕 / #卡牌立绘 / #九宫格 / #超分 / #无字净图 / #材质'],
        ['#参数矩阵 / #批量任务 / #任务表 / #续跑', '种子×步数 2D 矩阵；批量任务表可查状态；断点续跑、失败重试、自动归档、夜间/显存余量守卫'],
        ['#多图参考 / #风格迁移 / #风格混合', '多图融合（2–4 张）；水彩等风格迁移；双 Krea2 风格 LoRA 同时生效；另有 #白模渲染 / #室内概念 / #产品概念 / #建筑概念'],
        ['#画风', '风格帮助图卡（<code>#画风 文字</code> 看 19 套预设词表）；只有<strong>简短一句话自然语言</strong>里写关键词才自动补进提示词，详细/长提示词原样保留'],
        ['#场景帮助', '场景能力目录帮助卡：已同步编辑/模板/群像/批量/多图/概念图；也可发 <code>#场景 帮助</code> / <code>#帮助 场景</code>'],
        ['#引擎 / #底模', '切 krea2（Muse）/ moss（Dirty 等子底模）/ qwen；设置 → 引擎与底模也能点'],
        ['#视频 / #视频 帮助', '文生视频、图生视频（发张图 = 当首帧），默认 5 秒横屏'],
        ['#定妆 / #角色', '锁脸参考图 / 存人设卡（画「林月」自动拼人设）；角色卡主人建公共、群友建私有'],
        ['#清显存', '卸载模型、释放显存（ComfyUI 卡住或换底模前用）'],
        ['面板 · LoRA 验收', '第三个标签可直接点「扫描新文件 / 试跑 / 采用 / 拒绝 / 恢复待验收」；A/B 真跑同 prompt/seed，证据留本地、不自动采用'],
      ] },
      { wide: true, two: true, acc: 'violet', tag: '关系', head: '记忆与关系', rows: [
        ['#记得 / #忘掉', '主动记一件事 / 按关键词忘'],
        ['#记忆', '看条数与存储；<code>#记忆 清空</code> 清空当前范围'],
        ['#心情 / #承诺', '情绪、答应过的事、划掉承诺'],
        ['#人设', '看当前拼出来的完整人设'],
        ['#人设 候选 / 采纳 N', '人格蒸馏：只出候选，你点头才进人设；指令和面板都能采纳/拒绝'],
        ['面板 · 学习与蒸馏', '看候选与每条原话证据，直接点「蒸一锅候选」「采纳 / 不要」「自动蒸馏开关」——不用回群里发指令'],
        ['面板 · 右上角', '「像人一样」= 30 秒先不接自然搭话（@ 她照回）；「关掉像人」立刻恢复；「刷新」重读数据'],
        ['面板 · 设置', '生图 / 记忆 / 人设 / 模型 / 通道 / 危险操作集中改，改完点底部「保存」'],
        ['本机模型人设', '设置 → 对话 → 本机模型人设（女性角色大肥鱼本人，不是助手）：自然·大肥鱼（默认）/ 温柔体贴 / 元气活泼 / 傲娇嘴硬 / 高冷知性 / 软萌粘人 6 套可选；只在云端没接上、本机模型兜底聊天时用'],
        ['面板 · 危险', '清空记忆 / 重置性格 / 清审计 / 取消承诺：都要输入「确认」才执行'],
        ['更多图卡', '发 <code>#帮助 画 / lora / 画风 / 场景 / 记忆 / 人设 / 视频 / 状态</code> 看对应主题'],
      ] },
      { wide: true, acc: 'amber', tag: '群管理', head: '群管理与排查', rows: [
        ['#状态 / #诊断', '在线状态、插件版本、模型/通道/ComfyUI 三面'],
        ['#白名单 / #绑定', '群白名单、私聊绑定码'],
        ['#撤回 / #禁言', '群管理（要管理员权限）'],
        ['#赞 / #戳', '轻互动与群信息'],
      ] },
    ],
    footLeft: '指令不认识的发 #帮助；看单项发 #帮助 <名字>',
    footRight: '大肥鱼 v2 · 总帮助',
  },

  'video-help': {
    emoji: '🎬',
    title: `让我动起来`,
    sub: `Wan 2.2 I2V-A14B · 本地 ComfyUI · 不花钱 · 文生视频 / 图生视频`,
    chips: ['#视频 海边，她回头笑', '发图 + #视频 让她眨眼', '#视频 帮助', '说「竖屏」= 9:16', '默认 5 秒 · 带配音 · 标清 16fps'],
    h: 1100,
    blocks: [
      { wide: true, two: true, acc: 'violet', tag: '一条指令', head: '两种玩法', rows: [
        ['文生视频', '只给描述：<code>#视频 雨夜霓虹街头，少女撑伞转身看向镜头</code> —— 凭空生成 5 秒片段'],
        ['图生视频', '<b>先发一张图，再发</b> <code>#视频 让她慢慢转头，头发被风吹起</code> —— 拿那张图当首帧（人物一致性最稳）'],
        ['用刚画的图', '出图后直接引用：<code>#视频</code> 会认这条会话最近收到的那张图当首帧'],
        ['要多久', '4 步约 <b>2.5–4 分钟</b>（16GB 显存实测 157s/49 帧）；比出图慢得多，发完先等，别连发'],
        ['发到哪', '原会话直接发视频（mp4）；跑完自动落盘，<b>不在聊天窗口里占着</b>'],
        ['不排队', '视频和出图共用一条 ComfyUI 队列：正在画图时会等它画完再跑'],
      ] },
      { acc: 'cyan', tag: '一句话调', head: '尺寸与时长', rows: [
        ['默认', '<b>832×480 横屏 · 5 秒 · 16fps · 带配音</b>（49 帧；音效由 MMAudio 现生成）'],
        ['竖屏', '说「<em>竖屏 / 竖版 / 手机壁纸 / 9:16</em>」→ 480×832'],
        ['方图', '说「<em>方图 / 1:1</em>」→ 640×640'],
        ['横屏', '说「<em>横屏 / 宽屏 / 16:9 / 电脑壁纸</em>」→ 832×480（默认就是它）'],
        ['时长', '「<em>3秒 / 8秒 / 10秒</em>」照做（1–10 秒）；帧数自动凑 4n+1；10 秒实测约 400 秒'],
    ['画质', '默认标清 832×480；说「<em>高清</em>」→ 1024×576（慢 1.5–2 倍）；说「<em>超清 / 720p</em>」→ 1280×720（16G 会爆显存，要 24G）'],
        ['步数', '「<em>8步</em>」这种会照做（2–20 步）；默认 4 步闪电版，想更细说 8 步（慢一倍）'],
      ] },
      { acc: 'pink', tag: '少写形容词', head: '怎么写得动', rows: [
        ['先写动作', '「<em>回头 / 眨眼 / 抬手撩发 / 裙摆被风吹起 / 缓慢推近</em>」——视频看的是<b>动</b>，不是画质词'],
        ['镜头', '「<em>特写 / 半身 / 全身 / 低角度 / 缓慢推镜</em>」；一张镜头别给两个互相打的方向'],
        ['时长感', '5 秒只够一个完整小动作：走两步、回一次头、一个笑；别在一句里塞三个动作'],
        ['图生视频要点', '描述<b>相对首帧的变化</b>（「让她眨眼」「头发飘起来」），别重写画面里已经有的东西'],
        ['声音', '默认带音效（现生成，不用自己给音频）；说「<em>不要声音 / 静音</em>」就不配音'],
        ['NSFW', '本机底模是 NSFW 版（fast_move），不设限制；只提醒一句：<b>动作越复杂、越容易糊</b>，先用 5 秒小动作试'],
        ['文字/字幕', '视频里别指望写字：要标题先出图做封面，再拿那张图图生视频'],
      ] },
      { wide: true, two: true, acc: 'amber', tag: '常见坑', head: '出问题看这里', rows: [
        ['没出来', '会说清原因：ComfyUI 没连上 / 模型文件名对不上 / 显存不够 / 超时。前两种看 <b>设置→视频→模型</b>'],
        ['很慢', '显存被别的程序占着（游戏、画图任务）会明显变慢；等队列空再发'],
        ['画质糊', '先确认没人在同时画图；4 步闪电版本身是「快」，要细节说「8步」'],
        ['人物不像', '用图生视频：拿定妆后的那张图当首帧，比纯文生稳得多'],
        ['落盘位置', '<code>D:\\AI\\大肥鱼\\视频\\</code>（和出图同根目录，<code>#视频 帮助</code> 随时看）'],
        ['改模型/开关', '设置 → 视频：开不开、模型名、步数/时长、落盘目录；改完不用重启'],
      ] },
    ],
    footLeft: '一条动作 + 一个镜头就够，<b>别在 5 秒里塞一场戏</b>',
    footRight: '大肥鱼 v2 · Wan 2.2 I2V · 发 <b>#视频 帮助</b> 随时看',
  },

  'memory-help': {
    emoji: '🧠',
    title: `我怎么记事`,
    sub: `记「发生过的事」，不记「你是谁」；群与私聊分开，不迁移旧库`,
    chips: ['#记得', '#忘掉', '#记忆', '#心情'],
    h: 860,
    blocks: [
      { acc: 'green', tag: '记什么', head: '记什么', rows: [
        ['发生过的事', '谁说了什么、答应过什么、当时什么情绪'],
        ['不记「资料卡」', '不是档案，是「记得住」；不知道的会问'],
        ['分群隔离', '群记忆按群存，私聊不会串到群里说'],
      ] },
      { acc: 'cyan', tag: '增删', head: '怎么记 / 怎么忘', rows: [
        ['#记得 <事>', '主动记一条（会显示落在哪个域）'],
        ['#忘掉 <关键词>', '按关键词忘；只说这个词'],
        ['#记忆', '看条数、上限、占用'],
        ['#记忆 清空', '清空当前范围的记忆，先问一句再动'],
      ] },
      { wide: true, acc: 'amber', tag: '边界', head: '边界', rows: [
        ['上限与遗忘', '到 maxItems 后按使用频率把最没用的推到 dormant，不是直接删'],
        ['旧数据', '旧插件库不读不迁；新插件用自己的数据目录'],
        ['注入策略', '每轮最多 3 条、按相关度与「多久没被用」挑；不是把整本记忆塞进 prompt'],
        ['面板 · 记忆卡', '面板总览能看到占用 / 上限、分域数、今日注入条数与注入率；要清空或改上限，去设置或危险操作'],
      ] },
    ],
    footLeft: '记忆是「发生过」不是「知道」；想不起来我会说想不起来',
    footRight: '大肥鱼 v2 · 记忆帮助',
  },

  'persona-help': {
    emoji: '🎭',
    title: `我的人设怎么定`,
    sub: `设置 → 人设：基础人设<b>留空=内置</b>，写了=顶掉内核但底线强制保留`,
    chips: ['#人设', '#人设 候选', '面板 · 人格蒸馏', '#心情', '#承诺'],
    h: 1120,
    blocks: [
      { acc: 'violet', tag: '底座', head: '基础人设', rows: [
        ['设置 → 人设 → 基础人设', '多行文本框；留空 = 内置「大肥鱼」底座'],
        ['写了自定义', '顶掉内置内核，但底线段（不骂、不人身攻击、不装人类）强制保留'],
        ['查看当前', '群里发「人设」，回前 800 字'],
      ] },
      { acc: 'cyan', tag: '怎么长', head: '人设怎么长', rows: [
        ['观察 → 变实 → 固化', 'traits 只有反复出现的习惯才会固化，不一次定终身'],
        ['动态段', '情绪 / 好感 / 立场 / 记忆是每轮拼进去的，不写进底座'],
        ['字数上限', '<code>persona.maxChars</code> 默认 1400；超了先砍情绪/生长/举例，底线不砍'],
      ] },
      { wide: true, two: true, acc: 'teal', tag: '学到的', head: '人格蒸馏（候选区）', rows: [
        ['面板 · 学习与蒸馏', '人格蒸馏卡直接列出每条候选的类型、内容与原话证据；点「采纳」或「不要」即可，不必回群里发指令'],
        ['蒸一锅候选', '面板点「蒸一锅候选」或发 <code>#人设 蒸馏</code>：本机模型从最近聊天里提炼 3–5 条留候选，可能要等一会儿'],
        ['#人设 候选 / 采纳 2 / 拒绝 2', '指令也能看和处理候选；只有主人或管理员能收下，采纳最多 5 条，进人设的「学到的」段，可清空'],
        ['自动蒸馏', '面板卡片或 设置→学习与蒸馏 里的开关控制自动档；关掉后仍可手动「蒸一锅候选」'],
        ['本机兜底人设', '设置 → 对话 → 本机模型人设（女性）：自然·大肥鱼（默认）/ 温柔 / 元气 / 傲娇 / 高冷 / 粘人 6 种可选；云端没接上时本机 Ollama 才用，画图/蒸馏辅助任务不套聊天性格'],
        ['数据在哪', '<code>D:\\AI\\大肥鱼\\状态\\persona-learn.json</code>；不自动改人设，不覆盖内核'],
      ] },
      { wide: true, acc: 'pink', tag: '说话方式', head: '她怎么说话', rows: [
        ['短句、接话、有态度', '默认一两句；不写成声明/文档/免责说明'],
        ['认自己是谁', '知道自己是 AI 鲸鱼娘，但不端着、不装人类、不吹权限'],
        ['拒的方式', '不想答会直接说不想，不写长篇免责'],
      ] },
    ],
    footLeft: '底线在你写的人设里没有也会自动补上',
    footRight: '大肥鱼 v2 · 人设帮助',
  },

  'status-help': {
    emoji: '🔎',
    title: `出问题怎么查`,
    sub: `三面：<b>模型通不通 / 通道在不在 / ComfyUI 起没起</b> · 面板日志看最近一次`,
    chips: ['#状态', '#诊断', '#画状态', '#版本'],
    h: 880,
    blocks: [
      { acc: 'amber', tag: '先敲这几个', head: '四个命令', rows: [
        ['#状态', '在线、主人、白名单数量（不查磁盘，秒回）'],
        ['#诊断', '模型 / 通道 / ComfyUI 三面 + 最近错误'],
      ['#画状态', '引擎/底模、MOSS 50 步与 profile、Spectrum 开关/回退、LoRA 保留/丢弃原因、队列'],
        ['#版本', '插件版本与构建时间（报问题带上它）'],
        ['#画历史 [N]', '最近 8 张列表；<code>#画历史 2</code> 看第 2 张的提示词、seed、分支与文件'],
      ] },
      { acc: 'cyan', tag: '三张卡', head: '面板看什么', rows: [
        ['日志', '最近状态变更：<code>llm.call</code> / <code>draw.ok</code> / <code>memory.add</code>…'],
        ['模型卡', '当前 provider / model / effort 与来源'],
        ['通道卡', 'transport 状态、selfId、最近收到时间'],
        ['学习与蒸馏', '出图学习与人格蒸馏的条数/最近一次；人格蒸馏可直接蒸候选、采纳或不要'],
        ['LoRA 验收', '第三个标签：可直接扫描新文件 / 试跑 A-B / 采用 / 拒绝 / 恢复待验收；待验收不会自动挂，面板与 <code>#lora</code> 同源'],
        ['设置页', '生图 / 记忆 / 人设 / 通道 / 危险，改完点右下「保存」'],
      ] },
      { wide: true, acc: 'pink', tag: '对照着看', head: '常见「没反应」怎么分', rows: [
        ['群里没 @', '设计上不插话（<code>reply.silent</code>），不是坏了；@ 她或叫她名字'],
        ['60 秒没出话', '不会发机械补话模板；超时记 <code>vitality.missed</code>，看面板 <code>llm.call</code> 的 code / 日志找原因'],
        ['说「排队」', '那句只在<b>进队那一刻</b>报数字，不滚动；「轮到你了」是前面画完了'],
        ['画不出来', '<code>#画状态</code> 看开关/额度/分支；<code>#诊断</code> 看 ComfyUI 通不通；服务没起会直说'],
        ['图不对', '先发 <code>#重画 [修改要求]</code>（6 小时内有效，带纠正）；风格不对用 <code>#动漫</code> / <code>#精修</code> / <code>#海报</code> 等指令'],
      ] },
    ],
    footLeft: '报错要带 code 或面板日志，别只说「不回」',
    footRight: '大肥鱼 v2 · 排查帮助',
  },

  'lora-help': {
    emoji: '🧩',
    title: `LoRA 怎么用`,
    sub: `4 槽硬上限 · 手动优先 · 按引擎校验 · 未验收不自动 · 无余额也能扫描/试跑 · <b>面板可直接操作</b>`,
    chips: ['#lora', '#lora 扫描', '#lora 试 12', '#lora 采用 12', '#lora 清空', '面板 · LoRA 验收'],
    h: 1100,
    blocks: [
      { wide: true, two: true, acc: 'pink', tag: '不用记文件名', head: '说到就自动挂', rows: [
        ['胸 / 乳', '背后视角·胸部 <em>0.4</em>（和默认组共存）'],
        ['体态 / 身材', '体态 <em>0.3</em>'],
        ['臀 / 屁股', '臀线 <em>0.4</em>'],
        ['胸围 / 大小胸', '胸部尺寸 <em>0.3</em>；说「大胸」再 +4、「小胸」-5（滑块）'],
        ['国风 / 汉服', '国风 LoRA <em>0.8</em>，走写实分支（涂真、不画成二次元）'],
        ['规则在哪', '设置 → 生图 → <code>loraRules</code>：说法 → 文件名 + 强度'],
      ] },
      { wide: true, two: true, acc: 'violet', tag: '最多 4 条非滑块', head: '手动叠层与验收', rows: [
        ['#lora', '本机清单：编号 + 引擎/角色 + 状态（待验收/已采用）'],
        ['面板列表', '主面板第三个标签「LoRA 验收」：全部/待验收/已采用/已拒绝计数 + 每条引擎/底模/角色/触发词/建议强度/A-B 秒数；<b>现在可直接在面板操作</b>：扫描新文件 / 试跑 / 采用 / 拒绝 / 恢复待验收，与 <code>#lora</code> 同一份数据'],
        ['#lora 序 0.7', '按该条所属引擎叠一条：K2 条进 K2；MOSS 条让下一张 #画 走 MOSS（硬改图/海报除外）'],
        ['#lora 扫描', '读 models/loras 新文件的元数据/哈希，登记 pending；并清理硬盘已删除的旧条目；不调用 LLM，不需要余额'],
        ['#lora 试 N', '本地 A/B：固定 prompt/seed，无候选 vs +候选各一张；证据留本地；面板「试跑」同一套，只真跑不自动采用'],
        ['#lora 采用/拒绝 N', '主人确认才 tested；未采用/待验收不进自动匹配；拒绝保留记录；面板点「采用 / 拒绝 / 恢复待验收」等价（指令仍仅主人可用）'],
        ['#lora 清空', '撤回手动层，回到默认组'],
        ['上限与优先级', '最多 4 条非滑块；手动 &gt; 角色 &gt; Recipe/风格 &gt; 自动 &gt; 面板默认；超限按优先级丢弃并报告，不压缩强度'],
      ] },
      { wide: true, acc: 'cyan', tag: '引擎不同、组不同', head: '默认组挂什么', rows: [
        ['Krea2 默认', '默认底模 <b>Muse V4 fp8</b>；只挂 Krea2 条。默认组超过 4 条时只保留优先级最高的 4 条并报告丢弃原因'],
        ['MOSS 默认', '默认底模 <b>Dirty-MossV2</b>；常规 50（官方）/25（轻量）两档；默认写实/NSFW 组保持启用，风格档选中时自动停用写实/NSFW条，避免被拉回写实；K2 条被架构过滤'],
        ['新 MOSS 风格条', 'NSS_MOSS_v2 / Moss-nai5其三 / mossE794…：整段自然语言语义命中（油画厚涂/半写实CG/电影感数字插画…）即自动替换风格槽，也可写触发词或手动 #lora；作者标 noAccel 的不叠 4 步加速'],
        ['加速条', 'moss_base_4step → 仅 MOSS Base；moss_sft_4step → 仅 MOSS SFT；普通 #lora 不能裸挂，必须走 profile 同时改步数/scheduler'],
        ['额度', '<code>maxTotal</code> 超了从低优先级丢；每张审计 <code>draw.loraDrop</code> 指出谁被谁挤掉，不静默改强度'],
        ['在哪改', '设置 → LoRA / MOSS 引擎 / 引擎与底模；新增 LoRA 用 #lora 扫描 → 试 → 采用，不靠余额'],
      ] },
      { acc: 'amber', tag: '只拦真冲突', head: '冲突与禁区', rows: [
        ['旧误标已纠', '<code>NSS_MOSS_v2</code>、<code>moss_pussy_lora_v3.0</code> 的旧 zimage/无效结论作废（实际是 MOSS）；旧 probe 不再覆盖新笔记'],
        ['架构隔离', 'Krea2 条只进 Krea2，MOSS 条只进 MOSS；SD15 等其它架构会被拒；未登记架构可先扫描'],
        ['手动优先', '同名的自动/默认条让位给手动条；两个角色/写实 vs 动漫仍然只提示或丢低优先级，不静默丢手动'],
        ['NSFW', '不做内容过滤/拒答/额外审批；<code>moss_pussy_lora_v3.0</code> 可由 NSFW 描述命中或手动叠；质量档 50 步、CFG≈3'],
        ['MOSS 步数档', '常规只分 50（官方质量，Spectrum 可加速）/25（轻量）；4/8 步蒸馏条只留实验、不默认，不配 Dirty 或风格条'],
      ] },
      { acc: 'green', tag: '锁脸走角色库', head: '画她 · 角色条', rows: [
        ['画大肥鱼', '自动挂鲸鱼娘本人的设定组 + <code>aigirls_krea2</code>，顶掉「风情万种」'],
        ['#定妆 名字', '锁的是<b>脸</b>（走参考图），不是 LoRA；换衣服只改服装段'],
        ['挂不上', '按当前/目标引擎校验：非适用引擎会被拒；未登记的标「未登记」，先 #lora 扫描；加速条不能裸挂'],
      ] },
    ],
    footLeft: '自动只在显式 #画 描述里触发；未 tested 不进自动',
    footRight: '大肥鱼 v2 · LoRA 帮助',
  },

  'draw-help': {
    emoji: '🐋',
    title: `怎么让我画图`,
    sub: `MOSS / Krea2 / Qwen 三引擎 · 本地 ComfyUI · <b>不花钱</b> · 说人话就行`,
    chips: ['私聊直接说', '群里要 @ 或 #指令', '#画 &lt;描述&gt;', '带图 + 描述', '#编辑 改图', '#画风', '#定妆 林月', '#画状态'],
    h: 2000,
    blocks: [
      { acc: 'cyan', tag: '最省事', head: '开口就行', rows: [
        ['群里怎么喊', '<b>私聊</b>想说就说；<b>群聊</b>必须 <b>@鲸鱼娘</b> 或发 <code>#画</code>/<code>#生图</code> 指令，随口一句「画个猫」不会开画'],
        ['画个 XX', '自然语言描述，默认就够好：<em>画个白发少女站在雪里，红披风</em>'],
        ['#画 &lt;描述&gt;', '命令式，等价，参数照旧'],
        ['带图 + 描述', '能看图：默认走参考图保构图；说「图生图 / 改成…」走 img2img；QQ 图片地址自动下载'],
        ['画我 / 画大肥鱼', '「画我」=画说话人自己（要像你得先 <code>#定妆 你的名字</code>）；「画大肥鱼」=画鲸鱼娘本人（套她的设定）'],
        ['#定妆 林月', '把这张脸锁进角色库（<b>每人一个库</b>，群友锁的只有自己看得见）。<b>抽卡出了好几张？</b>带编号挑：<code>#定妆 林月 2</code> = 最近这批第 2 张；不带图默认取最近一张。<b>小说作者也在这套里</b>：说「画我 / 画我的角色 / 画我的女主」= 用你自己锁的角色（锁了多个会先问画哪个；想画自己的脸就把自己锁成「我」）；之后说「林月」自动带上这张脸'],
        ['#定妆 列表', '看锁了谁 / 取消（#定妆 空 = 清掉全部）；列表带编号，说「画 #2」或「画 2」就选第 2 个'],
      ['#角色 林月：黑长直…', '存<b>人设卡</b>（外貌/性格/常穿），之后「画林月」自动拼进去——小说作者不用每次重写；主人建的卡公共，群友建的只有自己看得见'],
      ] },
      { acc: 'pink', tag: '少一轮追问', head: '说清楚就不用等', rows: [
        ['画 / 画一张', '尺寸没说就 <em>2K 竖图</em>，<b>默认 8 步</b>，先出图不反问'],
        ['要快', '4 步草稿 ≈25s；说「精修」8 步 + 放大 + 4 步 ≈60s'],
        ['换画风', '「动漫 / 二次元」→ 纯二次元底模；「国风 / 汉服」→ 写实 + 国风 LoRA；「写实 / 真人」→ 写实组'],
      ['动漫快出', 'Turbo Anime 8 步 + 1.5× 放大 ≈37s（平涂、手细节略糙，出图后检查手）'],
        ['材质 / 反光', '<strong>简短一句话</strong>里出现丝袜/皮革却没写哑光 → 才自动补「哑光尼龙、无塑料反光」；长/详细提示词不自动补'],
        ['姿势 / 动作', '<strong>简短一句话</strong>里方位写「画面左右」、说清单人；只写姿势会自动补「人物完整可见、头顶脚下留白、双腿等长」；长/详细提示词原样保留'],
        ['抽卡多张', '「抽卡」出 2 张；「3 张」出 3 张（一次最多 3）'],
        ['改：水彩', '在原图上一版基础上换风格，不用重开一局'],
        ['图生图强度', '默认 0.45；「图生图 0.3 / 强度 60%」自己定，说「更像原图 / 只换风格 / 别改脸」→0.3，「彻底改」→0.65（数字越小越贴原图）'],
        ['编辑 / 修图', '发图直接说「编辑 / 修图 / 换装 / 把外套换成白色连衣裙 / 去掉背景里的人」→ Qwen 原生编辑，<em>保原图只改那一处</em>（实测 21–28s；不用加 #画，群里照旧要 @ 她）'],
        ['提示词补充', '只有<strong>简短一句话自然语言</strong>（单句 ≤36 字、最多 4 个逗号段）才自动补充/优化；长句、多句、细节充分的提示词、英文 tag/标签流一律原样保留，且<strong>不按 token 预算截断</strong>（完整进模型、完整写画历史）'],
        ['出片 / 电影感', '成片档：一采 20 步 + 1.5× 二采 ≈3 分钟，细节最狠'],
        ['补约束', '仅简短一句话里的「高清 / 细节 / 质感 / 哑光」才自动补正向词；详细/长提示词不追加；说「不要…」K2 无效，改写成「要…」'],
        ['重画 / 再来一张', '不想重打描述：照上一张再画一张（6 小时有效）'],
        ['不回', '追问后 90 秒没说话就作废，不催'],
      ] },
      { wide: true, two: true, acc: 'amber', tag: '全部实测', head: '档位与引擎', rows: [
        ['默认（Krea2）', '<b>8 步 + MysticXXX_v4 0.7</b> ≈35-55s，皮肤/质感最好'],
        ['快', '4 步 ≈25s，草稿；设置→「Krea2 草稿步数」可改'],
        ['精修', '8 步 + 放大 + 4 步 ≈60s，结构最稳'],
        ['出片', '二采成片 ≈190s（1536×2048 起，可 2K）'],
        ['动漫', '纯二次元底模 8+8 步 ≈70-100s；说「动漫快出」= 8 步 + 放大 ≈37s；「用 RedMix 画动漫」= 半写实 4 步'],
        ['用 MOSS 画', 'MOSS 引擎：快 8 步 ≈10-30s / 精 25 步 ≈45-66s；设置里可切默认'],
        ['用 Qwen 画', 'Qwen-Image 2.1 Turbo：9 步 ≈26s，中文标题/招牌能写对（实测「大肥鱼」）；说「海报 / 带字」自动走，<code>#引擎 qwen</code> 或设置→出图引擎可固定'],
        ['分辨率', '「2560x1440 / 16:9 / 电脑壁纸 / 手机壁纸 / 1K / 草稿 / 特写 / 全身」按比例给画布'],
        ['12 步别用', '作者那套 12 步只配他们的 turbo 底模，我们这边会出颗粒'],
        ['二采', '默认开：半分辨率一采 → 2× 上采样 → 0.15/2-3 步补细节；说「不要二采」关'],
        ['切引擎/底模', '<code>#引擎 moss</code> / <code>#底模 dirty</code>，也能在设置→生图里点'],
      ] },
      { acc: 'violet', tag: '本体不要动', head: 'LoRA', rows: [
        ['默认组 8 条', '写实细节 1.0 / 身材 0.7 / 风格 1.0 / 文本融合 1.0 / 写实锁定 0.4 / 体态 0.6 / 胸部 0.45 / Mystic v4 0.7'],
        ['#lora', '列本机清单（编号 + 架构 + 说明），直接报编号挂'],
        ['#lora 序号 0.7', '叠一条；最多 4 条，超了互相压制'],
        ['#lora 清空', '撤掉叠层，回到默认组'],
        ['禁区', '<code>Detailer-KREA2</code> 已禁用（过锐/油光）；另 8 支实测同图/秒回，发 <code>#lora 压测</code> 看名单'],
      ] },
      { acc: 'green', tag: '说到就挂', head: '自动挂 LoRA', rows: [
        ['胸 / 乳', '背后视角·胸部 0.4（和默认组共存）'],
        ['体态 / 身材', '体态 0.3'],
        ['臀 / 屁股', '臀线 0.4'],
        ['胸围 / 大小胸', '胸部尺寸 0.3 / 胸部滑块 +4 / -5'],
        ['国风 / 汉服', '国风 LoRA 0.8，走写实分支'],
        ['规则在哪改', '设置 → 生图 → 自动 LoRA 规则（<code>说法=&gt;文件名@强度</code>）'],
      ] },
      { wide: true, two: true, acc: 'cyan', tag: '照着写', head: '画轻小说 / 插画', rows: [
        ['一句话模板', '画一张轻小说插画：&lt;角色：发色/瞳色/服装&gt;，&lt;动作/表情&gt;，&lt;镜头&gt;，&lt;场景 + 光线&gt;——越具体越稳'],
        ['镜头', '特写 / 半身 / 全身 / 横屏；封面就说「封面构图」'],
        ['画风', '轻小说插画 / 日系 / 赛璐璐 / 厚涂；一两个就够'],
        ['动漫 or 写实', '说「动漫 / 二次元」自动切二次元底模，写实细节条让位'],
        ['自动切二次元', '描述里带「动漫/二次元/动画/卡通/chibi/轻小说/漫画风」→ 自动切纯二次元'],
        ['角色一致', '先画一张满意的定外观（想用自己的脸就随手拍一张 <code>#定妆 你的名字</code>）→ 满意的那张 <code>#定妆 林月</code> 锁进角色库；之后说「林月」自动带脸，换衣服只改服装段'],
        ['封面版式', '「主体在左/右，旁边留白给标题」；乱码字会被负向词压住'],
        ['手部 / 多人', '手部：约束词「双手自然、五根手指分明」；多人：写明「左 A、右 B、C 在身后」，别让两边抢同一主体'],
        ['图存哪', '群聊 → <code>Pictures\\大肥鱼\\群-&lt;群号&gt;</code>；私聊 → <code>私聊-&lt;号&gt;</code>'],
        ['写实细节', '写实默认挂 RealisticSnapshotKrea2V2 1.0（1.5 会磨皮发油光），不用再叠细节 LoRA'],
      ] },
      { wide: true, two: true, acc: 'pink', tag: '先查这条', head: '出问题看这里', rows: [
        ['#画状态', '开关、ComfyUI 在不在、额度、当前分支、这次自动补了哪些 LoRA'],
      ['#清显存', '卸模型、释放显存/内存（连画几十张后电脑卡就发它）'],
  ['#底模 表 / 压测', '实时卡：14 个底模实测（参数+耗时）；87 支 LoRA 逐支实跑（红=同图/秒回=没生效）'],
        ['#画历史', '最近 9 张；「#画历史 2」重发第 2 张'],
        ['服务没起来', '会直说「ComfyUI 没起来」，不假装在画'],
        ['LoRA 挂不上', '非 krea2 架构会被拒；未登记的会标「未登记」'],
        ['默认负向', '<b>已取消</b>（K2 / MOSS / Qwen 及旧模板都不再自动塞 worst quality… 这段）；用户显式要求排除的仍可保留'],
        ['要改设置', '设置 → 生图：引擎（krea2 / moss / qwen）、底模、步数、LoRA 组、约束词、负向、二采；设置页的分组与取值都从后端实时读'],
      ] },
    ],
    footLeft: '画图只认 <b>描述 + 画风 + 细节</b>，越具体越稳',
    footRight: '大肥鱼 v2 · <b>三引擎</b> · 发 <b>#画帮助</b> 随时看',
  },
}

// v2 风格帮助卡：从 promptPacks 的同一份内置目录生成，词表不会和 #画风 漂移。
cards['style-help'] = {
  emoji: '🎨',
  title: '画风 / 风格词帮助',
  sub: '大肥鱼 v2 · 写在 #画 描述里的风格词；<b>短句才自动补</b>，长/详细提示词原样保留',
  chips: ['#画风', '#风格', '#画风 文字', '#帮助 画风'],
  h: 1800,
  blocks: [
    { wide: true, acc: 'cyan', tag: '先看这', head: '怎么查看、怎么使用', rows: [
      ['查看图卡', '<code>#画风</code> / <code>#风格</code> / <code>#帮助 画风</code> → 发这张图卡'],
      ['文字目录', '<code>#画风 文字</code>（或 <code>#画风 列表</code>）→ 列出当前启用的全部词条'],
      ['怎么用', '写在 <code>#画 描述</code> 里，例如 <code>#画 雨夜霓虹，一位撑伞的少女</code>。只发词不会开画'],
      ['短句 / 长句', '<b>简短一句话自然语言</b>（单句 ≤36 字、最多 4 个逗号段）才自动补风格词；长句、多句、详细提示词、英文 tag 一律原样保留（也不按 token 截断）'],
      ['两个出口', '<code>#画 ...</code> 通用出图；<code>#场景 ...</code> 走分镜/场景专用模板；<code>#出片 / #电影感 ...</code> 走成片档'],
      ['风格迁移 / 混合', '<code>#风格迁移 &lt;目标风格&gt;</code> 带原图，保留人物/构图只换画风（水彩实测）；<code>#风格混合 &lt;描述&gt;</code> 同时挂 Flat_anime_Krea + 电影胶片 TJFilm 双 Krea2 风格 LoRA；<code>#多图参考</code> 可同时看多张参考'],
      ['相关帮助', '<code>#画帮助</code> 生图全卡；<code>#场景帮助</code> 场景能力目录；<code>#帮助 lora</code> LoRA 管理与验收'],
    ] },
    { wide: true, acc: 'violet', tag: '整套画风', head: '整套画风（鱼酥口径）', rows: rowsOf([
      'yusu-tri-view', 'yusu-photo', 'yusu-25d', 'yusu-cinematic', 'yusu-film', 'yusu-concept',
    ]) },
    { wide: true, acc: 'pink', tag: '画风', head: '画风词', rows: rowsOf(['style-anime2d', 'style-ink']) },
    { wide: true, acc: 'amber', tag: '构图/镜头/光', head: '构图 / 镜头 / 光线', rows: rowsOf([
      'comp-closeup', 'comp-wide', 'lens-tele', 'lens-wide', 'light-golden', 'light-neon', 'light-window',
    ]) },
    { wide: true, acc: 'green', tag: '材质/题材', head: '材质 / 题材', rows: rowsOf(['mat-metal', 'mat-fabric', 'theme-daily', 'theme-snow']) },
  ],
  footLeft: '风格词只加「你想要什么」；<b>长/详细提示词不会自动追加任何词</b>',
  footRight: '大肥鱼 v2 · <b>#画风</b> 图卡 · <b>#画风 文字</b> 清单',
}

// 场景能力目录：每个场景都带使用说明 + 可直接复制的使用指令。
const SCENE_EXAMPLES = {
  'comp-wide': '#画 雨夜港口，大远景，一位撑伞的少女，环境人像',
  'light-golden': '#画 黄昏海边，一位少女回头，黄金时刻',
  'light-neon': '#画 雨夜街头，霓虹夜市，一位撑伞的少女',
  'light-window': '#画 窗边看书，窗光柔光，一位银发少女',
  'theme-daily': '#画 街边咖啡店，日常街拍，一位少女',
  'theme-snow': '#画 雪山脚下，雪景冷调，一位少女',
  'yusu-photo': '#画 窗边写真，自然光，真实皮肤，写实摄影',
  'yusu-cinematic': '#出片 雨夜街角，撑伞的少女，电影感，蓝橙对比',
  'yusu-concept': '#画 机甲工业场景，概念设定，锈迹金属，原画',
  'style-ink': '#画 江南水乡，国风水墨，细雨',
  'style-anime2d': '#画 放学后的教室，二次元平涂，夕阳',
}
cards['scene-help'] = {
  emoji: '🏞️',
  title: '场景能力目录帮助',
  sub: '大肥鱼 v2 · 每个场景都带使用说明和使用指令；<b>新增编辑 / 模板 / 群像 / 批量 / 多图 / 概念图已同步</b>',
  chips: ['#场景', '#场景帮助', '#场景 帮助', '#帮助 场景', '#出片', '#换装', '#电脑壁纸', '#多图参考'],
  h: 1900,
  blocks: [
    { wide: true, acc: 'cyan', tag: '指令', head: '场景相关指令与用法', rows: [
      ['#场景 &lt;描述&gt;', '分镜 / 场景专用模板。例：<code>#场景 雨夜街角，霓虹灯下撑伞的少女，远景环境叙事</code>；<code>#场景 帮助</code> 看本卡'],
      ['#画 &lt;描述&gt;', '通用出图，描述里带场景关键词即可。短句会自动补对应的构图/光线/景深；长句原样保留'],
      ['#出片 / #电影感', '成片档：补构图、光位、镜头、调色；短句才补八段，长句原样；K2 默认二采（twoStage=true）'],
      ['#海报 &lt;标题/描述&gt;', '带中文标题的海报/封面，走 Qwen 文字引擎（不是 Krea2/MOSS）'],
      ['#画风 / #画风 文字', '看风格词帮助图卡 / 看完整文字词表'],
      ['#场景帮助 / #场景目录', '发本卡（别名 <code>#场景能力</code>、<code>#scenehelp</code>、<code>#帮助 场景</code>）'],
      ['#场景 帮助', '<code>#场景 帮助</code> 或 <code>#场景 目录</code> 只出帮助卡，不会误出图'],
      ['短句 / 长句', '只有<b>简短一句话自然语言</b>（单句 ≤36 字、最多 4 个逗号段）才自动补场景词；长/详细提示词原样交给模型，且不按 token 截断'],
    ] },
    { wide: true, acc: 'amber', tag: '场景预设', head: '场景 / 环境 / 光线 / 题材（写到 #画 或 #场景 的描述里）', rows: rowsOf(Object.keys(SCENE_EXAMPLES), SCENE_EXAMPLES) },
    { wide: true, two: true, acc: 'green', tag: '新增已真机', head: '改图 / 控制 / 模板 / 批量 / 概念图（直接发指令）', rows: [
      ['带图改图', '<code>#换装 &lt;服装&gt;</code> · <code>#换背景 &lt;背景&gt;</code> · <code>#换天气 &lt;天气&gt;</code>；带图直接说「编辑换成ol套装」会自动转 <code>#换装 ol套装</code>（普通聊天仍只认带图明确改图）'],
      ['修复与消除', '<code>#消除 &lt;对象&gt;</code> · <code>#修手</code> · <code>#修脸</code> · <code>#修丝袜</code> · <code>#重打光 &lt;光影&gt;</code> · <code>#老图修复</code>；再带同尺寸 mask（白=改黑=留）就只改白区、mask 外回贴原像素'],
      ['局部与画幅', '<code>#局部重绘</code> 原图+mask · <code>#扩图 16:9|21:9 …</code> 向两侧补全不裁原图 · <code>#抠图</code> RMBG-2.0 透明底 RGBA'],
      ['控制类', '<code>#线稿上色</code> · <code>#边缘锁</code> · <code>#区域 左 | 右</code> · <code>#细节增强</code>；仅 SD15 专用，不冒充 Krea2/MOSS'],
      ['角色与群像', '<code>#三视图 &lt;角色&gt;</code> · <code>#群像 2–5 …</code> · <code>#街景群像 N …</code> · <code>#主次景深 场景 | 前景 | 后景</code> · <code>#差分 表情|动作|服装</code>'],
      ['模板 / 画幅', '<code>#电脑壁纸</code> 2560×1440 · <code>#手机壁纸</code> 1536×2048 · <code>#电影宽银幕</code> 2520×1080 · <code>#卡牌立绘</code> 1024×1536'],
      ['封面 / 高清', '<code>#轻小说封面 书名 | 作者 | 画面</code> · <code>#卡牌排版</code> 本地中文固定版式 · <code>#九宫格</code> 1536×1536 · <code>#超分</code> 4x · <code>#无字净图</code> · <code>#材质</code>'],
      ['多图参考', '<code>#多图参考 &lt;融合要求&gt;</code> 带 2–4 张图：图1蓝发女孩 + 图2红礼服已真机融合，身份与服装要素分别来自两张图'],
      ['风格', '<code>#风格迁移 &lt;目标风格&gt;</code> 带原图（水彩已验，人物/姿势/构图保持）· <code>#风格混合 &lt;描述&gt;</code> 同时挂 Flat_anime_Krea + 电影胶片 TJFilm 双 Krea2 风格 LoRA'],
      ['白模 / 概念', '<code>#白模渲染 &lt;描述&gt;</code> 带白模图（仅 SD15 Canny）· <code>#室内概念</code> / <code>#产品概念</code> / <code>#建筑概念</code>：仅概念设计，不是精确 3D / 工程 / 施工图'],
      ['批量 / 自动化', '<code>#参数矩阵 101,202 | 4,6 &lt;描述&gt;</code> 种子×步数 2D · <code>#批量任务 描述1；描述2</code> · <code>#任务表 [id]</code> 查状态/路径 · <code>#续跑 [id]</code> 跳过已完成只续 pending/failed'],
      ['归档 / 暂停守卫', '成功任务自动归档到 <code>outDir/archive/&lt;任务id&gt;/</code>；<code>draw.taskQueue.nightPause {from,to}</code> 夜间静默 · <code>minFreeVramMb</code> 显存余量阈值命中暂停（不是 GPU 温度）；解除后 <code>#续跑</code>'],
      ['面板 LoRA 验收', '主面板第三个标签：可直接扫描新文件 / 试跑 A/B / 采用 / 拒绝 / 恢复待验收，待验收不会自动挂；与 <code>#lora</code> 同一份数据'],
    ] },
    { wide: true, acc: 'violet', tag: '怎么选', head: '选择建议与边界', rows: [
      ['大远景 / 壁纸', '用 <code>#画 雨夜港口，大远景，一位撑伞的少女，环境人像</code>；说了大远景/远景/壁纸等会自动补极远景构图，未指定比例时大场景自动横图'],
      ['环境人像', '用 <code>#画 ...，环境人像</code>；人物只占画面很小、大面积留白，别用「近景/半身」等相反词'],
      ['雨夜 / 霓虹', '用 <code>#画 雨夜街头，霓虹夜市，一位撑伞的少女</code>；自动补霓虹夜景、湿地反光、冷青与品红对比'],
      ['写实 / 写真', '用 <code>#画 ...，写实摄影，自然光</code>；短句会补真实皮肤、布料纹理、浅景深；长句不追加'],
      ['国风 / 水墨', '用 <code>#画 江南水乡，国风水墨，细雨</code>；注意反触发词（如水彩/粉彩会避开平涂包）'],
      ['二次元平涂', '用 <code>#画 放学后的教室，二次元平涂，夕阳</code>；写实/厚涂词会让该包避开；与 K2 动漫分支配合'],
      ['默认负向', '所有引擎默认/自动负向都已取消；只有你显式填写的 negative 才会进图'],
      ['K2 动漫底模', 'Krea2 会自动识别动漫意图并切换动漫底模（当前配置 animeModel=dedicated）；说「用 RedMix 画」或显式指定时按你的说法'],
    ] },
  ],
  footLeft: '场景示例直接复制发；画/改图默认带 <b># 指令</b>，带图说「编辑换成ol套装」等明确改图会自动转；群里照旧要 @ 她',
  footRight: '大肥鱼 v2 · <b>#场景帮助</b> · <b>#画风</b> 风格卡',
}

for (const [name, c] of Object.entries(cards)) {
  // draw-help 是手写正文，上面这段旧对象只为兼容历史编辑保留；样式会同步进 draw-help.html，
  // 但不再用旧模板覆盖它。真源是 docs/help/draw-help.html 本身。
  if (name === 'draw-help') continue
  const chips = (c.chips ?? []).map((t, i) => `<span class="chip${i === 0 ? ' hot' : ''}">${t}</span>`).join('\n      ')
  const htmlBlocks = c.blocks.map((b, i) => {
    const cls = b.wide ? 'card full' : 'card'
    const rowHtml = (rows) => rows.map(([k, v]) => `<div class="row"><span class="k">${k}</span><span class="v">${v}</span></div>`).join('\n      ')
    const mid = Math.ceil(b.rows.length / 2)
    const rows = b.two
      ? `<div class="two"><div>${rowHtml(b.rows.slice(0, mid))}</div><div>${rowHtml(b.rows.slice(mid))}</div></div>`
      : rowHtml(b.rows)
    return `  <div class="${cls}" style="--acc:var(--${b.acc ?? 'cyan'})">
    <div class="h"><span class="idx">${i + 1}</span><span class="t">${b.head}</span>${b.tag ? `<span class="tag">${b.tag}</span>` : ''}</div>
      ${rows}
  </div>`
  }).join('\n\n')

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>${css}</style>
</head>
<body>

<header>
  <div>
    <div class="title">${FISH}${c.title}</div>
    <div class="sub">${c.sub}</div>
    <div class="chips">
      ${chips}
    </div>
  </div>
</header>

<div class="grid">

${htmlBlocks}

</div>

<footer><span>${c.footLeft}</span><span><b>${c.footRight}</b></span></footer>
</body></html>`
  const out = fileURLToPath(new URL(`./${name}.html`, import.meta.url))
  writeFileSync(out, html, 'utf8')
  console.log('wrote', out)
}
