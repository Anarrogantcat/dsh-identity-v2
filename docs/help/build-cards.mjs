/**
 * 生成主题帮助图（和 draw-help.html 同一套视觉语言）。
 *
 * 一份样式 + 每张卡自己的内容 → docs/help/*.html（draw-help 是手写的，不在这里）。
 * 渲成 PNG 交给命令层（帮助 -> media），这一步不在插件运行时里跑。
 *
 * 用法：node docs/help/build-cards.mjs
 */
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const css = `
  :root{
    --bg:#0b0f17; --card:#121a27; --card2:#0e1520;
    --line:#1e2a3c; --line2:#26344a;
    --ink:#eaf1fb; --ink2:#b7c5d8; --ink3:#8496ad;
    --cyan:#5fd3e8; --pink:#f0a0b8; --amber:#f2c078; --violet:#b5a7f7; --green:#8fd694;
    --mono:"Cascadia Mono","JetBrains Mono",Consolas,monospace;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  body{
    width:900px;background:
      radial-gradient(900px 420px at 8% -6%, #16263c 0%, transparent 60%),
      radial-gradient(760px 380px at 96% 0%, #231a2e 0%, transparent 55%),
      var(--bg);
    color:var(--ink);font-family:"Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;
    padding:22px 20px 16px;font-size:13px;line-height:1.55;
  }
  header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:16px}
  .title{font-size:23px;font-weight:800;letter-spacing:.4px;display:flex;align-items:center;gap:9px}
  .sub{margin-top:5px;color:var(--ink3);font-size:12px}
  .sub b{color:var(--ink2);font-weight:600}
  .chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:9px}
  .chip{font-family:var(--mono);font-size:11px;padding:3px 9px;border-radius:999px;border:1px solid var(--line2);color:var(--ink2);background:#111a26;white-space:nowrap}
  .chip.hot{border-color:rgba(95,211,232,.5);color:#bfeffa;background:rgba(95,211,232,.10)}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:11px;align-items:start}
  .full{grid-column:1 / -1}
  .card{background:linear-gradient(180deg,var(--card) 0%, var(--card2) 100%);border:1px solid var(--line);border-radius:13px;padding:12px 13px 9px;position:relative;overflow:hidden}
  .card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--acc,var(--line2));opacity:.85}
  .h{display:flex;align-items:center;gap:8px;margin-bottom:8px}
  .idx{font-family:var(--mono);font-size:11px;font-weight:700;color:#0b0f17;background:var(--acc,var(--cyan));width:18px;height:18px;border-radius:6px;display:grid;place-items:center}
  .h .t{font-size:14px;font-weight:700;color:var(--ink)}
  .h .tag{margin-left:auto;font-size:10px;color:var(--ink3);border:1px solid var(--line2);border-radius:999px;padding:1px 7px}
  .row{display:grid;grid-template-columns:112px 1fr;gap:9px;padding:4px 0;border-top:1px dashed rgba(38,52,74,.55)}
  .two{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}
  .two .row{grid-template-columns:104px 1fr}
  .row:first-of-type{border-top:0}
  .k{font-family:var(--mono);font-size:11.5px;color:var(--acc,var(--cyan));font-weight:600;line-height:1.45;word-break:break-word}
  .v{color:var(--ink2);font-size:12px}
  .v b{color:var(--ink);font-weight:600}
  .v em{color:var(--amber);font-style:normal}
  .v code{font-family:var(--mono);font-size:11px;color:#cfe6ff;background:#0c1420;border:1px solid var(--line);border-radius:5px;padding:0 4px}
  footer{margin-top:14px;padding-top:9px;border-top:1px solid var(--line);display:flex;justify-content:space-between;color:var(--ink3);font-size:11px}
  footer b{color:var(--ink2);font-weight:600}
`

const FISH = '<svg width="26" height="19" viewBox="0 0 30 22" style="flex:0 0 auto"><path d="M2 11c4-6 11-7 16-4 3 2 5 4 7 4 0 0-2 2-7 4-5 3-12 2-16-4z" fill="#5fd3e8"/><circle cx="9" cy="10" r="1.6" fill="#0b0f17"/><path d="M21 8c2-2 5-3 7-2-1 2-2 4-2 5 0 1 1 3 2 5-2 1-5 0-7-2z" fill="#5fd3e8"/></svg>'

const cards = {
  'help-main': {
    emoji: '🐋',
    title: `有哪些指令`,
    sub: `大肥鱼 v2 · 一条住在群里的鲸鱼娘；私聊直接说，群里 <b>@ 她</b> 或叫「鲸鱼」`,
    chips: ['@ 鲸鱼', '#帮助', '#画', '#视频', '#记得', '#诊断'],
    h: 1000,
    blocks: [
      { wide: true, acc: 'cyan', tag: '先看这', head: '怎么叫她', rows: [
        ['@ 她 / 叫「鲸鱼」', '群里只在她被点到时接话，不硬插嘴'],
        ['私聊直接说', '不用命令，自然语言就行；她会给态度，不写文档'],
        ['带图 + 描述', '她会看图里的内容（图直接进模型，不是只看到「图片」两个字）'],
      ] },
      { acc: 'pink', tag: '图卡', head: '常见命令', rows: [
        ['#帮助 画', '生图帮助图卡（最全）'],
        ['#帮助 lora', 'LoRA 自动启用、手动叠层、冲突规则'],
        ['#帮助 记忆', '对应主题的帮助卡'],
        ['#lora', '本机 LoRA 清单（编号 + 架构 + 说明）'],
        ['#画 / #画状态', '画画 / 看开关额度分支 / 最近 9 张（群里自然语言要 @ 她，或直接用 #画）'],
        ['#视频 / #视频 帮助', '文生视频、图生视频（发张图 = 当首帧），默认 5 秒横屏'],
      ['#定妆 / #角色', '锁脸参考图 / 存人设卡（画「林月」自动拼人设）；角色卡主人建公共、群友建私有'],
      ] },
      { acc: 'violet', tag: '关系', head: '记忆与关系', rows: [
        ['#记得 / #忘掉', '主动记一件事 / 按关键词忘'],
        ['#记忆', '看条数与存储；<code>#记忆 清空</code> 清空当前范围'],
        ['#心情 / #承诺', '情绪、答应过的事、划掉承诺'],
        ['#人设', '看当前拼出来的完整人设'],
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
      ] },
    ],
    footLeft: '记忆是「发生过」不是「知道」；想不起来我会说想不起来',
    footRight: '大肥鱼 v2 · 记忆帮助',
  },

  'persona-help': {
    emoji: '🎭',
    title: `我的人设怎么定`,
    sub: `设置 → 人设：基础人设<b>留空=内置</b>，写了=顶掉内核但底线强制保留`,
    chips: ['#人设', '#心情', '#承诺'],
    h: 880,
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
      ['#画状态', '开关、ComfyUI 在不在、额度、当前分支、这次自动补了哪些 LoRA'],
        ['#版本', '插件版本与构建时间（报问题带上它）'],
        ['#画历史', '最近 9 张，<code>#画历史 2</code> 重发第 2 张'],
      ] },
      { acc: 'cyan', tag: '三张卡', head: '面板看什么', rows: [
        ['日志', '最近状态变更：<code>llm.call</code> / <code>draw.ok</code> / <code>memory.add</code>…'],
        ['模型卡', '当前 provider / model / effort 与来源'],
        ['通道卡', 'transport 状态、selfId、最近收到时间'],
        ['设置页', '生图 / 记忆 / 人设 / 通道 / 危险，改完点右下「保存」'],
      ] },
      { wide: true, acc: 'pink', tag: '对照着看', head: '常见「没反应」怎么分', rows: [
        ['群里没 @', '设计上不插话（<code>reply.silent</code>），不是坏了；@ 她或叫她名字'],
        ['60 秒没出话', '模型调用失败/超时，会发补话模板；看面板 <code>llm.call</code> 的 code'],
        ['说「排队」', '那句只在<b>进队那一刻</b>报数字，不滚动；「轮到你了」是前面画完了'],
        ['画不出来', '<code>#画状态</code> 看开关/额度/分支；<code>#诊断</code> 看 ComfyUI 通不通；服务没起会直说'],
        ['图不对', '先说「重画 / 再来一张」（6 小时内有效）；风格不对说「换画风 / 用 RedMix 画」'],
      ] },
    ],
    footLeft: '报错要带 code 或面板日志，别只说「不回」',
    footRight: '大肥鱼 v2 · 排查帮助',
  },

  'lora-help': {
    emoji: '🧩',
    title: `LoRA 怎么用`,
    sub: `默认组常开 · 说到身材/风格词<b>自动补</b> · <code>#lora</code> 手动叠 · 只拦真冲突`,
    chips: ['#lora', '#lora 12 0.7', '#lora 叠 12', '#lora 清空'],
    h: 960,
    blocks: [
      { acc: 'pink', tag: '不用记文件名', head: '说到就自动挂', rows: [
        ['胸 / 乳', '背后视角·胸部 <em>0.4</em>（和默认组共存）'],
        ['体态 / 身材', '体态 <em>0.3</em>'],
        ['臀 / 屁股', '臀线 <em>0.4</em>'],
        ['胸围 / 大小胸', '胸部尺寸 <em>0.3</em>；说「大胸」再 +4、「小胸」-5（滑块）'],
        ['国风 / 汉服', '国风 LoRA <em>0.8</em>，走写实分支（涂真、不画成二次元）'],
        ['规则在哪', '设置 → 生图 → <code>loraRules</code>：说法 → 文件名 + 强度'],
      ] },
      { acc: 'violet', tag: '最多 4 条', head: '手动叠层', rows: [
        ['#lora', '本机清单：编号 + 架构 + 说明（找编号用）'],
        ['#lora 序 0.7', '叠一条，强度 0.7'],
        ['#lora 叠 序号', '在默认组上追加（默认强度 0.7）'],
        ['#lora 清空', '撤掉叠层，回到默认组'],
        ['叠加顺序', '叠层在前、默认组在后；超 <code>maxTotal</code> 会按优先级让位并写审计'],
      ] },
      { wide: true, acc: 'cyan', tag: '引擎不同、组不同', head: '默认组挂什么', rows: [
        ['K2 · 8 条', '写实细节 <em>1.0</em> · 身材 <em>0.7</em> · 风情万种 <em>1.0</em> · 文本融合 <em>1.0</em> · 写实锁定 <em>0.4</em> · 体态 <em>0.6</em> · 胸部 <em>0.45</em> · <b>MysticXXX_v4 0.7</b>'],
        ['MOSS · 4 条', 'MOSSRealisticSnapshotV1 <em>1.0</em> · moss_pussy <em>0.6</em> · MysticXXX-Moss <em>0.7</em> · <b>K2 专用条自动过滤</b>（架构不对一律不挂）'],
        ['额度', '<code>maxTotal 7</code>：默认组本身已占满，叠层会先让位再挂，每次都写 <code>draw.loraDrop</code> 审计'],
        ['在哪改', '设置 → 生图 → <b>LoRA 默认组</b>（每行「文件名@强度」）'],
      ] },
      { acc: 'amber', tag: '只拦真冲突', head: '冲突与禁区', rows: [
        ['禁区', '<b>Detailer-KREA2 已禁用</b>：模板槽位里开着也不生效（会磨皮+加重油光）'],
          ['实测无效', '<b>8 支同图/秒回</b>（底座不认，等于没装）：大肥鱼本体、暗黑线稿、国风、HMNSFW AIO V2.5、mons pubis krea2 loraholic、NSFW 22 H e8、NSS MOSS v2、PSCowgirl'],
          ['查最新', '加新 LoRA 后发 <code>#lora 压测</code> → 出实时卡（红=无效、绿=有效）'],
        ['硬拦', '两个角色抢主体 · 写实 vs 动漫 · 同一条重复 · 架构不符（K2 条挂 MOSS 底模）'],
        ['可共存', '胸部/臀线/体态/尺寸这类身材条不互斥；但自动补身材时「天魔身材」让位，避免两条叠着放大'],
      ] },
      { acc: 'green', tag: '锁脸走角色库', head: '画她 · 角色条', rows: [
        ['画大肥鱼', '自动挂鲸鱼娘本人的设定组 + <code>aigirls_krea2</code>，顶掉「风情万种」'],
        ['#定妆 名字', '锁的是<b>脸</b>（走参考图），不是 LoRA；换衣服只改服装段'],
        ['挂不上', '非 krea2 架构的会被拒；没登记的会标 <code>[未登记]</code>，按 krea2 试'],
      ] },
    ],
    footLeft: '自动只补「这次描述里说到」的；没触发就手动叠',
    footRight: '大肥鱼 v2 · LoRA 帮助',
  },

  'draw-help': {
    emoji: '🐋',
    title: `怎么让我画图`,
    sub: `MOSS / Krea2 / Qwen 三引擎 · 本地 ComfyUI · <b>不花钱</b> · 说人话就行`,
    chips: ['私聊直接说', '群里要 @ 或 #指令', '#画 &lt;描述&gt;', '带图 + 描述', '#定妆 林月', '#画状态'],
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
        ['材质 / 反光', '出现丝袜/皮革却没写哑光 → 自动补「哑光尼龙、无塑料反光」；漆皮只提醒哑光'],
        ['姿势 / 动作', '方位写「画面左右」、说清单人；只写姿势会自动补「人物完整可见、头顶脚下留白、双腿等长」（K2 负面词无效，只能正向堵）'],
        ['抽卡多张', '「抽卡」出 2 张；「3 张」出 3 张（一次最多 3）'],
        ['改：水彩', '在原图上一版基础上换风格，不用重开一局'],
        ['图生图强度', '默认 0.45；「图生图 0.3 / 强度 60%」自己定，说「更像原图 / 只换风格 / 别改脸」→0.3，「彻底改」→0.65（数字越小越贴原图）'],
        ['编辑 / 修图', '发图直接说「编辑 / 修图 / 换装 / 把外套换成白色连衣裙 / 去掉背景里的人」→ Qwen 原生编辑，<em>保原图只改那一处</em>（实测 21–28s；不用加 #画，群里照旧要 @ 她）'],
        ['提示词字数', '你写的自然语言不缩（几十字到上千字都照传，细节就是画质）；生成提示词两条 60-300 字'],
        ['出片 / 电影感', '成片档：一采 20 步 + 1.5× 二采 ≈3 分钟，细节最狠'],
        ['补约束', '「高清 / 细节 / 质感 / 哑光」自动补正向词；说「不要…」K2 无效，改写成「要…」'],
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
        ['默认负向', '22 条（worst / lowres / blurry / bad anatomy / text / watermark…）；<b>K2 快档 CFG=1 时负向不起作用</b>'],
        ['要改设置', '设置 → 生图：引擎（krea2 / moss / qwen）、底模、步数、LoRA 组、约束词、负向、二采；设置页的分组与取值都从后端实时读'],
      ] },
    ],
    footLeft: '画图只认 <b>描述 + 画风 + 细节</b>，越具体越稳',
    footRight: '大肥鱼 v2 · <b>三引擎</b> · 发 <b>#画帮助</b> 随时看',
  },
}

for (const [name, c] of Object.entries(cards)) {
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
