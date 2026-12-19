/**
 * 配置：内置默认 + config.json 覆盖 + mtime 热加载。
 *
 * 规则：
 *   · 从 <data>/config.json 读，不存在则用内置默认
 *   · 每次 loadConfig() 前检查 mtime，变了就重读（不用重启）
 *   · 配置项必须写进文档（本文件 DEFAULTS 就是文档），不许散落代码里
 *   · 不合法取值一律回落到默认，并记 config.invalid
 *
 * 注意：热加载归这里，version 归 store。两件事不要混。
 */
import { dataPath, readJson, mtimeOf } from './store.js'
import { updateJson } from './writequeue.js'

/** 内置默认。改这里等于改文档。 */
export const DEFAULTS = Object.freeze({
  llm: {
    // 给模型的工具白名单（空 = 不给工具）。名字见 capability/abilities.js
    allowedTools: ['draw_image', 'speak', 'draw_status', 'draw_history', 'cancel_draw', 'remember', 'recall', 'web_search', 'read_url', 'make_video'],
    /**
     * 宿主 llm 服务的提供方 id。改过两次名字，这里跟着宿主实际注册的走：
     *   - 旧库/我们早期默认写的是 'workbuddy'（旧插件自己的 provider，宿主没注册过），
     *     宿主会报 NO_ADAPTER：no adapter registered for provider "workbuddy"。
     *   - 宿主 dsh-agent-default-model 用的是 'deepseek-account' + 'deepseek-flash'，
     *     这也是她在 QQ 里能真回话的前提（2026-12-07 实测）。
     * loadConfig() 会把老的 'workbuddy' 自动修成下面这对值（见 repairLegacy）。
     */
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    /**
     * 本机模型（Ollama 的 OpenAI 兼容口）——云端没余额/超时/空回复时的兜底，
     * 也是画图提示词扩写的辅助通道。2026-12-11 主人：「增加本地模型接口，
     * 包括画图那边本地模型辅助」。
     * 默认指向本机 11434；没装 Ollama 的机器上它只会在云端失败后多花一次
     * 连接拒绝的时间（毫秒级），不会拖慢正常回话。
     */
    local: {
      enabled: true,
      // 主人 2026-12-11 要求：聊天兜底一个开关、画图相关（导演/学习/自检）一个开关
      chatEnabled: true,
      drawEnabled: true,
      baseUrl: 'http://127.0.0.1:11434/v1',
      // 本机现有：Gemma-4-E4B-Uncensored（Q6_K，6.25GB）。换模型只改这里。
      model: 'hf.co/HauhauCS/Gemma-4-E4B-Uncensored-HauhauCS-Aggressive:Gemma-4-E4B-Uncensored-HauhauCS-Aggressive-Q6_K_P.gguf',
      apiKey: '',
      timeoutMs: 60_000,
      temperature: 0.8,
      // 本机兜底聊天的人格（女性角色，多种可选）：natural/gentle/lively/tsundere/cool/clingy
      // 画图/学习辅助任务不套这个性格（llm/local.js 的 purpose 分流）。
      personaPreset: 'natural',
    },
    /**
     * 全局思考强度。宿主真实枚举只有四档：off / low / high / max
     * （2026-12-04 从 app.asar 的 REASONING_EFFORTS 查到）。
     * 默认 high（v12 §8.2）：她是一条有灵魂的人，日常回话也要想清楚。
     * 留空 = 按场景走 effort.js 的分档表（默认档也是 high）；
     * 填了就覆盖全部场景。界面上的「按场景自动」写的就是 auto，
     * 存盘前会转成空串。面板显示的是实际生效档位（v12 §8.2.1 M4）。
     */
    reasoningEffort: 'high',
    // 注意：原先散着 chatEffort / taskEffort / visionEffort / moodEffort /
    // translateEffort 五个键，没有任何代码读它们（全库实测）。死配置比没配置
    // 更坏：界面上改了没反应，还以为是自己填错了。现在收成一个 reasoningEffort，
    // 要按场景分档就去 effort.js 的 SCENE_EFFORT。
    maxTokens: 1200,
    timeoutMs: 15000,
    // 自动压缩的上下文预算（token）。旧配置没有这个键时按默认值走：
    // 历史/工具结果超过了就按预算裁旧留新，尽量保住最近对话和人格底线。
    contextWindow: 32000,
  },
  mood: {
    // 七情半衰（小时）：正面留得短，负面留得长
    halfLifeHours: { joy: 12, anger: 24, sorrow: 24, fear: 24, love: 12, disgust: 24, desire: 12 },
    eventCap: 0.15, // 单次事件增量上限
    repeatDecay: 0.7, // 同类连续触发，增量 ×0.7^n
    apologyDiscount: 0.3, // 道歉让 anger/sorrow 降 30%
    baseline: 0.3, // 冷启动基线
  },
  // 三观层（core/values.js）：排序与红线写死在代码里，这里只放「可被主人改的偏好」。
  // 留空 = 用 values.js 的 DEFAULT_PREFER；填了整体替换（最多取前 3 条）。
  values: {
    prefer: [],
  },
  memory: {
    maxItems: 1200,    pruneTo: 1100, // 淘汰时留 100 缓冲
    baseHalfLifeDays: 30,
    emotionHalfLifeDays: 7,
    dormantAfterDays: 90,
    protectImportance: 0.8, // importance 超过它且有 about 的不淘汰
    protectNewDays: 30,
    // C 方案（同一人）第一刀：场景记忆照旧按 scope 隔离，
    // 另存一份 person:<uid> 人物层——同一个人换群/换私聊/进开发会话，她读到的还是同一份「记得这个人」。
    // 想退回纯 scope 记忆：设成 false。
    personLayer: true,
  },
  // N4 / requirements 冲突 11：私聊 / 群里按 scene 判，主人可把某些群按私聊走。
  stance: {
    privateScenes: ['c2c', 'web'],
    privateGroups: [],
  },
  traits: {
    durableCap: 12, // UI 进度条 durable/12 的上限
    minConfidence: 0.6,
    minTraitLen: 6,
    minQuoteLen: 4,
    dropBelowRaw: 0.15,
    durableEvidence: 3,
    durableDistinctDays: 2,
    reviewWindowHours: [24, 72],
    reviewSampleSize: [3, 5],
  },
  promise: {
    overdueDays: 3,
    maxOpen: 50,
  },
  voice: {
    // 总开关。关掉之后一条语音都不发
    enabled: true,
    // 用什么引擎。local = 本机 sherpa-onnx（自带模型，零外部依赖）
    // 旧库那套接 HTTP 服务的方式没搬 —— 那个服务要 WSL2 + GPU，本机根本没装
    engine: 'local',
    // 语速。1.0 是原速；QQ 语音条建议别超 1.2，快了听不清
    speed: 1.0,
    // 单条最多读多少字。太长合成慢、语音条也难听
    maxChars: 120,
    // 什么时候发语音：'never' 只发文字 | 'asked' 被要求时 | 'sometimes' 偶尔
    mode: 'asked',
    // 偶尔发的概率（mode=sometimes 时生效）
    chance: 0.15,
  },
  priv: {
    redactOutbound: true,
    auditDays: 7, // 审计保留天数（旧库是 30，这里按方案 §3.6.4 改 7）
  },
  // C 方案（同一人）：开发会话按这个人的记忆来读
  identity: {
    // 开发会话（web/session 等非群非私聊场景）读哪个人的记忆层。
    // 留空 = 开发会话只读自己的 scope 记忆（不跨场景）；填 QQ 号 = 跟群/私聊里是同一份「记得主人」
    devPerson: '',
    // 同一人（C2）：跟某个人说话时，把人设里「对 TA 的印象」带上（不会说给别人听）；false=关
    aboutLine: true,
  },
  // R1/R2：叫她必须应、不能装死
  vitality: {
    // 被叫之后多久没回就记一条「漏应」（只进审计，不发任何话）
    replyTimeoutMs: 60_000,
    // 2026-12-11 主人禁止机械和模板回复：这里不再有 fallback/fallbacks。
    // 旧配置里的这两个键会在 loadConfig 时被删掉（见 repairLegacy）。
    // R2：样本够多之后，回复率低于 minRate 就报警
    minRate: 0.2,
    minSample: 10,
  },
  // 意图层可调参数（设置→对话→插话冷却）
  intent: {
    // 同一 peer 软插话后的冷却秒数；0 = 关掉这条冷却（主人 2026-12-14 要的旋钮）。
    // 主人，以及「窗口里最后两句里有一句是她说的」的连续对话，都不吃这条冷却（见 core/intent.js）。
    cooldownSec: 120,
  },
  // 像人一样（会下线/走开/睡着）：按钮与状态机在 core/presence.js；这里只给默认值，
  // 否则面板「读取值 → 存回去」的回归（settings-roundtrip）会因为 undefined 挂掉。
  presence: {
    enabled: false,
    napFrom: 4,
    napTo: 8,
    wanderMinMs: 45 * 60_000,
    wanderMaxMs: 90 * 60_000,
    awayMinMs: 5 * 60_000,
    awayMaxMs: 25 * 60_000,
    demoUntil: 0,
    awayUntil: 0,
    nextAt: 0,
  },
  persona: {
    // 基础人设底稿：留空 = 内置「大肥鱼」KERNEL 底座；非空则顶掉内置内核（底线段仍强制）
    base: '',
    maxChars: 1400,
    // 底线段先扣，不参与截断
    floorReserve: 400,
    traitsDurableMax: 12,
    traitsTentativeMin: 3,
    traitsTentativeMax: 5,
    scenes: ['group', 'c2c', 'web'],
    // 人格蒸馏（2026-12-11）：模型只产候选，采纳后写 adopted（≤5 条，可清空）；数据落 D 盘
    adopted: [],
    distill: {
      enabled: true,
      minLines: 12,
      intervalMs: 6 * 3600_000,
      file: 'D:/AI/大肥鱼/状态/persona-learn.json',
    },
  },
  roles: {
    owners: [], // 主人 id 白名单，只能人填，不许模型猜
  },
  // 主动开口 / 无人值守画图（2026-12-10）：默认照旧只在群里冷下来时插话；
  // nightDraw 打开后，夜里会在「今天活跃过的群」里按配额自己挑题画图发群。
  proactive: {
    enabled: true,
    silenceMinutes: 45,
    cooldownMinutes: 120,
    chance: 0.4,
    minTurns: 6,
    drawChance: 0.25,
    drawMaxPerDay: 1,
    nightDraw: {
      enabled: false,
      count: 3,
      startHour: 23,
      endHour: 7,
      gapMinutes: 20,
    },
  },
  // 谁能让她说话。默认**开着**：名单空 = 谁都不理。
  // 关掉（enforce:false）等于回到旧库那种「谁都能触发」的状态，只建议调试时用。
  scope: {
    enforce: true,
    groups: [], // 群白名单（group:<id> 里的那个 id）
    dmUsers: [], // 私聊白名单（dm:<id> 里的那个 id）
    // 默认 false：不在未配置主人时把第一个私聊者自动升为 owner，避免抢认主。
    // 首次部署请先在本机配置 roles.owners（QQ）或 transport.telegram.owners（Telegram）。
    // 只有显式设为 true 才恢复旧的可选「首次私聊认主」行为（仅限可信环境）。
    firstDmClaimsOwnership: false,
    // 群成员私聊也算放行（旧库 settings.scope.dmFromGroupMembers）。
    // 语义：她在哪个群被允许，那个群的人私聊她就允许。
    dmFromGroupMembers: false,
    // 好友私聊放行（连接层查 get_friend_list 标 isFriend）。
    // 默认真：好友本来就是你允许私聊的人；非好友仍然拦。
    dmFromFriends: true,
  },
  scheduler: {
    catchUpEnabled: true,
    maxCatchUpPerTick: 1,
  },
  transport: {
    enabled: ['qq'], // 阶段 6 才真正用
    qq: {
      // OneBot v11 正向/反向 WebSocket。NapCat 默认 3001 反向、3000 HTTP。
      url: '', // 例：ws://127.0.0.1:3001 —— 空表示不连
      accessToken: '', // 空表示不校验（本机部署常见）
      selfId: '', // 她的 QQ 号，用来判断 @ 与自发消息
      reconnectMs: 5000,
      heartbeatMs: 30000,
      // 断线期间最多缓冲多少条，超出丢最旧（防止重启后一次性刷屏）
      maxBacklog: 200,
    },
    // Telegram：长轮询（不需要公网回调）。token 从 @BotFather 拿，填上才连。
    telegram: {
      enabled: true,
      token: '',
      // 主人 / 群里允许用命令的 Telegram user id（数字串）。空 = 谁都只能聊天，不给管理命令
      owners: [],
    },
  },
  // 重任务（生图、批量跑）的运行窗口：这些时段内不做
  work: {
    busyGuard: true, // 开关
    // 判定「在忙」的依据（全部来自 sources，不绑通道）
    pauseWhenFullscreen: true, // 前台是全屏应用
    pauseWhenGameRunning: true, // 前台进程命中游戏名单
    // 自定义游戏进程名（小写，含即可）
    gameProcesses: [],
    // 全屏判定时不误伤这些（视频播放器、浏览器全屏）
    allowFullscreen: ['chrome', 'msedge', 'firefox', 'vlc', 'potplayer', 'mpv'],
    // 检测不过时是「延后」还是「丢弃」
    onBusy: 'defer', // defer | drop
    maxDeferMs: 600000, // 最多延后 10 分钟，超了就放弃并说明
  },
  // 生图
  draw: {
    enabled: true,
    // 出图触发方式：command = 只认显式 #画/#图生图/#参考图/#改图/#姿势/#深度 等指令；
    // auto = 旧行为，自然语言（画/重画/编辑）、模型 draw_image 工具、主动自画全部放行。
    // 默认 command：聊天里的「画/改/重画」不再误触发；需要旧体验的宿主可显式设成 auto。
    mode: 'command',
    // 私聊里画不画。私聊是一对一，刷屏风险低，单独开关
    dmEnabled: true,
    // ComfyUI 地址
    serviceUrl: 'http://127.0.0.1:8188',
    /**
     * 工作流模板（API 格式）。
     * 填相对路径时相对本包根目录解析，所以模板跟着代码走，不依赖旧库在场。
     */
    workflow: null,
    // 显式文件路径（管理面兜底）：给了就用它，测试和临时换图用
    workflowFile: null,
    /**
     * 生图分支：fast | fine | anime | duo | scene，默认 fast（新工作流开箱即用）。
     * 每个分支对应 assets/comfyui/krea2_master_<分支>.json，换分支必须真的换文件。
     * 显式把 branch 设为 null 才退回 workflowFile 兜底。
     */
    branch: 'fast',
    /**
     * 脸锁：Qwen 编辑跑完后，把原图的脸羽化贴回成片（编辑前后脸框位置一致）。
     * 关掉就是模型自己重画的脸（实测会「年轻化」，五官漂移）。
     */
    faceLock: {
      enabled: true,
      // ComfyUI 自带 python（有 cv2 + PIL），换机器改这一行
      pythonPath: 'D:\\AI\\ComfyUI\\ComfyUI\\python\\python.exe',
    },
    // 架构：决定用哪个角色 LoRA 字段
    arch: 'krea2', // sd15 | krea2 | zimage
    // 底模
    baseModel: 'Muse By Stable Yogi Krea2 V4.0 Extended CIV fp8-scaled C86.safetensors', // 2026-12-19 v2 默认：Muse V4 fp8（RedMix 降为速度/兼容备选）
    // 旧动漫底模：只在 animeModel='dedicated'（或自定义 workflowBranches.anime）时用。
    animeBaseModel: 'krea2_turbo_anime_fp8_e4m3.safetensors',
    // 动漫走哪条路：'dedicated'（默认，krea2_turbo_anime 模板 8+8 步 ≈70-100s，纯二次元）；'redmix'（fast 4 步 + animeStyleLora，37-41s，半写实）
    // 或 'dedicated'（旧 krea2_turbo_anime 模板，8+8 步 ≈100s，CG 感更强）。
    // 2026-12-08 主人要「RedMix 效果不好能切回动漫底模」，给这个开关。
    animeModel: 'dedicated',
    // 动漫风格条：12-08 主人指定 krea2-masterpieces-v51（Masterpiece v5.1，作者推荐 1.5）。
    // 画动漫/轻小说时自动追加；想回平涂就改回 Flat_anime_Krea_@ @0.6。
    animeStyleLora: { name: 'krea2-masterpieces-v51.safetensors', strength: 1.5 },
    /**
     * VAE。krea2 系底模是 Qwen-Image 架构，只认 qwen_image_vae（模板里也是它）；
     * sharp_vae_plus_bf16 若实测更锐利会由这个字段切换 —— 见 .tmp/probe-models-vae.mjs 结论。
     * 换错架构的 VAE（ae/flux-ae/wan）不是报错，是颜色与细节全崩，别静默换。
     */
    vaeName: 'qwen_image_vae.safetensors',
    /**
     * 出图导演用的本地「无限制」模型（OpenAI 兼容端点：llama.cpp / Ollama / LM Studio）。
     * 配了就先问本地模型写提示词，连不上/输出不合法再回退宿主模型，出图不会因此卡住。
     * 例：directorLocalUrl='http://127.0.0.1:8080/v1'、directorLocalModel='hermes-4b-abliterated'。
     */
    directorLocalUrl: '',
    directorLocalModel: '',
    directorLocalApiKey: '',
    directorLocalTimeoutMs: 30000,
    // 没写服饰时是否自动补日常装（2026-12-10 23:0x 主人说多余，默认关；需要时设 true）
    clothGuard: false,
    /**
     * 出图自检（第 1 层：画完自己先看一眼）。
     * true（默认）= 每张出图后让视觉模型按用户原话判一次，不合格重画一次；
     * false = 不检查（省一次视觉调用，适合 API 按量计费时关掉）。
     */
    selfCheck: true,
    selfCheckRetry: true,
    selfCheckTimeoutMs: 20000,
    // 出图经验库/规则提炼（2026-12-11）：成功的提示词当少样本，失败的反例当负样本，
    // 每 distillEvery 条经验提炼一次「经验卡片」写进 learnedPacks（命中关键词自动生效）
    experience: [],
    experienceNegatives: [],
    learnEnabled: true,
    distillEvery: 12,
    lastDistillAt: 0,
   // 学习数据（经验/反例/蒸馏卡片）落盘文件；null = 用 core/learnStore.js 的默认（D:/AI/大肥鱼/状态/draw-learn.json）
   // 2026-12-11 主人：不要放 C 盘 —— 这些数据不再写 config，老键只留作一次性迁移
   learnFile: null,
    distillTimeoutMs: 20000,
    learnedPacks: [],
    /**
     * 定妆图（她的脸）：#定妆 会把一张图记到这里，之后「画你 / 画大肥鱼」自动带上它走参考图。
     * 空 = 没定过妆。路径必须是 privacy.fileRoots 允许的根（#定妆 自己会登记）。
     */
    character: '',
    /**
     * 角色脸库：小说/漫画角色锁脸用。[{name, path, prompt?, at}]
     * 之后句子里出现 name（或指代「这个角色 / 她」）就自动带上这张图走参考图。
     * 与 character（她的脸）互不影响。
     */
    characters: [],
    // 角色 LoRA（aigirls 是合集，靠触发词选人，三个变体随机）
    characterLora: '', // sd15 用
    // 六位 AI 娘合一（Krea 2, rank64）：trigger deepseek_whale_girl 才是「她」
    characterLoraKrea2: 'HermitST_AIGirls_SixCast_Krea2_v1.0.safetensors',
    characterLoraZimage: '',
    characterTrigger: 'deepseek_whale_girl',
    characterStrength: 0.9,
    // 「二采」：Steppe latent 2× 上采样 + 2 步 0.15 小重绘。
    // 2026-12-08 18:20 主人转述视频配方：Krea2 的头发必须 latent 上采样 + 二采才不出问题。
    // 实测（同一句提示词，`.tmp/probe-out/double/`）：发丝局部拉普拉斯
    // 单采 35.13 → 二采 62.72（+79%），edge_density 4.46% → 7.35%。
    // 18:35 主人拍板**默认打开**：插件路径先把第一段放在半画布上采（Steppe 2× 正好补回目标尺寸），
    // 真机 1536x2048 目标只要 ~31s，反比单采 43s 还快；手搭 3072x4096 那版才是 130s。
    // 参考图 / 图生图 / 双人不走二采；单次说「不要二采/单采」这一张关掉。
    twoStage: true,
    twoStageDenoise: 0.15,
    twoStageSteps: 2,
    // 「出片 / 电影感 / 海报感 / #出片」= 成片档（2026-12-08）：按八段补全提示词 +
    // MOSS 精档 30 步 cfg3.5 sgm_uniform + 可选 K2 第二段（从第 5 步接着采 8 步）。
    cinematic: {
      enabled: true,
      steps: 30,
      cfg: 3.5,
      scheduler: 'sgm_uniform',
      refineK2: true,
    },
    // K2 第二段（成片档专用）：只修细节不改构图。实测 18s。
    refine: {
      model: 'Krea2RedMix3.0-fp8-scaled-ComfyUI.safetensors',
      clip: 'qwen3vl_4b_fp8_scaled.safetensors',
      vae: 'qwen_image_vae.safetensors',
      lora: 'RealisticSnapshotKrea2V2.safetensors',
      steps: 8,
      cfg: 1,
      sampler: 'er_sde',
      scheduler: 'beta',
      startAtStep: 5,
    },
    /**
     * 出图引擎：'krea2'（默认）| 'moss'。
     * MOSS（Moody / Dirty / SFT）是另一套架构：flux2 VAE + qwen3.5 文本编码器，
     * 走独立模板 assets/comfyui/moss_base.json，不共用 K2 的分支/槽位/二采。
     * 单次说「用 MOSS 画」也能临时切过去（capability/draw.js 的 mossEngine）。
     */
    // 默认引擎：Krea2（2026-12-09 01:32 主人定「不默认使用 moss，改回 K2」）。
    // MOSS 不删——说「用 MOSS 画」或把这里改成 'moss' 就切回去。
    engine: 'krea2',
    // 2026-12-19：v2 管线/配置口径标记（v2 | legacy）；旧配置迁移时由 repairLegacy 对齐。
    workflowVersion: 'v2',
    moss: {
      // 2026-12-08 23:1x 主人定：写实默认 Dirty-MossV2（出人更年轻、中文审美稳）；
      // JibMix-FP8 留作 #底模 jib（写实照更"照片"，但默认 prompt 下人物偏成熟）。
      model: 'dirty',
      // auto=按描述触发词自动；也可强制 moss.official50 / moss.base.4step / moss.sft.4step / 风格 / NSFW profile
      profile: 'auto',
      // 动漫/二次元默认 OneObsession-BASE（纯二次元、无排版字；MiaoMiao 会自带日式标题文字）。
      animeModel: 'sft',
      // 国风/古风/水墨默认 OneObsession-SFT（实测国风海报感最强）。
      guofengModel: 'sft',
      // 2026-12-19 v2：MOSS 默认走官方 50 步质量档（euler + sgm_uniform, CFG≈3），
      // SpectrumMOSSImageAdaptive 作缓存加速；4 步/8 步只是显式快档。
      fast: false,
      // v2 最终口径：MOSS 常规只分 50（官方）/25（轻量）两档；4/8 步不再作为常规档。
      fastSteps: 25,
      fastCfg: 3.0,
      fineSteps: 50,
      fineCfg: 3.0,
      fastSampler: 'euler',
      fastScheduler: 'sgm_uniform',
      fineSampler: 'euler',
      fineScheduler: 'sgm_uniform',
      // 只对非加速的单采质量档启用；节点缺失/失败时回退无 Spectrum 的 50 步。
      spectrum: true,
      // DMD2 必须用 bypass 加载器合并（普通 LoraLoader 合进 bf16 会被舍入吃掉，8 步就糊）
      dmd2: 'moss_pussy_lora_v3.0_8steps_dmd2_only.safetensors',
      // MOSS 自己的默认 LoRA 组：2026-12-08 23:2x 主人问「默认启用了哪些」后精简。
      // K2 那 7 条里 photoreal/bodyFIT/breast_size 对 MOSS 没什么用、还会加"塑料"，
      // MOSS 只留细节条 + 拒绝词削减条；提示词规则命中的（电影感/柔光/写实…）照常叠加。
      loras: [
        { name: 'MOSSRealisticSnapshotV1.safetensors', strength: 1 },
        { name: 'moss_pussy_lora_v3.0.safetensors', strength: 0.6 },
      ],
      /**
       * 风格 → 底模 自动路由（2026-12-08 23:2x 主人要）。
       * 只在「没说 #底模 / 没传 mossModel」时生效；`#画状态` 会写本次为什么选了它。
       */
      styleRoute: [
        { when: '动漫|二次元|动画|插图|轻小说|漫画', model: 'animeModel' },
        { when: '国风|古风|水墨|汉服|汉服|山水|国潮|宋制|唐制', model: 'guofengModel' },
        { when: '写实|照片|真人|实拍|摄影|cos|COS', model: 'model' },
      ],
      /**
       * DMD2 加速条只对训练过的底模有效：`Dirty-MossV2` 挂它 8 步就是成片，
       * 挂在 OneObsession / JibMix 上会退回写实甚至发糊（2026-12-08 23:2x 实测）。
       * 所以只有在这张名单里的底模才走快档，其余自动用精档 25 步。
       */
      fastModels: ['Dirty-MossV2.safetensors'],
      // 成片档：latent 1.5× 二采（1536×2048 目标 → 一采 1024×1366）。188s 实测。
      // 动漫/NSFW 档的官方推荐参数（2026-12-09 00:4x 主人贴的 Civitai 说明）：
      // 真实细节二次元 LoRA 推荐 er_sde + β、CFG 3、步数 30-50、无触发词、权重 1-1.3。
      animePreset: {
        loras: [{ name: 'rda moss base1.0.safetensors', strength: 1.1 }],
        steps: 50,
        cfg: 3,
        sampler: 'euler',
        scheduler: 'sgm_uniform',
      },
      // 明确要负向（给负向词/说「负向/排除」）又要快时的档：12 步 + cfg 2.5，负向才生效
      negFastSteps: 25,
      negFastCfg: 3,
      negFastSampler: 'euler',
      twoPass: false,
      twoPassScale: 1.5,
      twoPassStart: 8,
      twoPassSteps: 20,
      twoPassCfg: 2.5,
      twoPassSampler: 'euler',
      twoPassScheduler: 'linear_quadratic',
      // 2026-12-19 v2：风格不默认；按长自然语言/提示词语义或显式触发词自动启用/替换。空=不固定旧风格条。
      style: '',
      // MOSS 官方模板就带 SkipLayerGuidanceDiTSimple（单层 22 层、0-50%），K2 那边没有
      slg: true,
      // v2 最终口径：所有引擎默认负向提示词取消（尤其别把 SD 时代的长负向词塞进 MOSS）。
      negative: [],
      workflowFile: 'assets/comfyui/moss_base.json',
    },
    // 提示词。225 token（≈900 字）实测会在 >900 字时裁掉末尾细节；
    // 600 token（≈2400 字）同样 31s 出图、细节全保（2026-12-08 13:05 实测）。
    maxTokens: 600,
    // Krea2 不用 SD 时代的画质词（masterpiece/best quality 会把画面往 3D CG/塑料感推）。
    // 2026-12-08 主人问「为什么会有这种画质词」后默认清空；要加回就在设置里填。
    quality: [],
    // 正向约束词：Krea2 三套模板都是 CFG=1，负向提示词不参与采样，
    // 所以"别画成什么样"只能改写成"要画成什么样"。
    // 2026-12-08 主人拍板设为默认（写实/动漫/轻小说都吃这一套；动漫要平涂再加「赛璐璐上色」）。
    poseRules: true,
    materialRules: true,
    guardWords: [
      '肢体结构正确',
      '双手自然、五指分明',
      '双眼对称、面部比例正常',
      '画面干净锐利',
      // 2026-12-11 01:0x 主人要「去塑料感」：原来「皮肤质感细腻、哑光皮肤」是塑料感主因之一，
      // 改成真实纹理口径（K2 负向无效，只能正向描述）。
      '皮肤纹理自然，毛孔与细纹可见',
    ],
    styleWords: [],
    // v2 最终口径：取消全局默认负向提示词（K2/MOSS/Qwen/旧分支都不再默认塞这段）。
    negative: [],
    filenamePrefix: 'her',
    // 画布长边（像素）。2K=2048，提示词里说 2K/高清/1K/小图 会覆盖它
    canvasLongEdge: 2048,
    // 单张最多等多久（毫秒）。双段精修很慢，默认 8 分钟
    timeoutMs: 480000,
    // LoRA 账本
    loras: {
      // v2：最多 4 条生效的非滑块 LoRA（硬上限）。旧配置里的 8 也会在运行层被钳到 4。
      max: 4,
      // 强度总和上限（不是 GB）。超 7 时 LoRA 互相压制，画面开始糊；
      // 5 是主人 2026-12-07 的拍板值；2026-12-08 06:48 主人问「胸部臀部等身材优化
      // LoRA 都没默认启用？」，把体态 + 胸部尺寸两条加进默认组，上限跟着 5 → 7。
      maxTotal: 7,
      // 滑块类：不占配额。必须显式声明，不靠 |strength| 猜
      sliders: ['zoom_krea2_loraholic.safetensors', 'krea2_detail_slider.safetensors'],
      // 同族只留代表（完整文件名精确匹配，不做前缀）
      families: {
        RealisticSnapshot: ['RealisticSnapshotKrea2V2.safetensors'],
      },
      // 默认挂的写实/通用默认组（合计 6.45，稳在 maxTotal=7 以内）。
      // 2026-12-08 主人定：**细节只用一个写实 LoRA** —— RealisticSnapshotKrea2V2@1.5
      //（Civitai 说明：可承受 2.0，1.5 是最佳平衡点）；Detailer-KREA2@1.75 不再出厂
      //（fast 模板槽位里烘焙过一条，叠起来是 3.5，画面糊）。
      // 2026-12-08 06:48 补两条身材优化（主人问「身材 LoRA 怎么没默认启用」）：
      // bodyFIT 体态 0.6（作者建议 0.6-0.8，太高走形）+ breast_size_v2 胸部尺寸 0.45
      //（作者建议 0.4-0.6）；臀线 ass_v2 只侧背构图有用、roundass 未实测，仍只走关键词规则。
      // 2026-12-08 13:20 主人第三次说「塑料感」：Aha cos 近景同一 prompt 对比
      // 细节条 1.5（高光像素 1.38% / 细节 215）vs 1.0（0.73% / 150）vs 关掉（0.51% / 91）
      // → 细节条是油光主因，1.0 皮肤哑光又不掉细节，改默认 1.0。
      // 2026-12-11 01:1x 主人贴 B 站/抖音「塑料感」对比后按 A/B 实测改默认组：
      // A=旧默认（含天魔身材/风情万种/breast_size/MysticXXX/默认 7 条）→ 脸和腿油光；
      // B=下列精简组（RealisticSnapshot@1 + TextFusion@1 + photoreal@0.4 + bodyFIT@0.5 +
      //   Detailer@0.45 + realism_engine@0.35）→ 大腿可见毛孔、皮肤更哑光，脸仍柔但明显没那么塑料。
      // 被移出的风格/身材条进 banned，防止旧配置/模板回流；要恢复随时从 banned 删掉。
      // v2 最终口径：Krea2 的写实风格条（RealisticSnapshot / photoreal / realism_engine）
      // 不再默认启用；由 loraRules/resolveIntents 按提示词自动选。默认组只留文本融合、体态、细节。
      defaults: [
        { name: 'Krea2_TextFusion_Refusal_Reduction.safetensors', strength: 1.0 },
        { name: 'bodyFIT_Krea2_FINAL_LoRA.safetensors', strength: 0.5 },
        { name: 'Detailer-KREA2.safetensors', strength: 0.45 },
      ],
      // 画她时角色 LoRA 自带画风，风格底子让位，免得 5 条+1 超上限后被静默砍
      characterReplaces: ['krea2-Cc风情万种-风格.safetensors'],
      // 提示词自动补的 LoRA 抢额度时，让最低价值的默认先走
      autoReplaces: ['photoreal_epoch_10e9.safetensors'],
      // 2026-12-11 01:2x 主人问「天魔/风情万种呢？」：这两条不删、也不默认带，
      // 改走关键词自动挂（见 loraRules 两条新规则），需要时一句话就上。
      banned: [],
      // 只在 NSFW 开关打开时追加
      nsfw: [],
    },
    // 提示词/自然语言自动启用（2026-12-08 主人要求：身材类可共存、按描述自动补）。
    // when 是正则；lora 可写文件名或 catalog 里的 label；arch 不符（非 krea2）自动忽略。
    workflowBranches: {},
    // 一句话自动挑 LoRA（2026-12-10 主人要）：语义意图表 + 压实测有效的条目，上限 2
    autoLoraPick: true,
    // 2026-12-11 主人「调整为最佳上限，允许联网查询」：社区/ComfyUI 文档一致口径是同时 2~3 条最稳，
    // 4 条开始互相抢风格，5 条以上容易出伪影；所以自动挑默认 3、上限 4，整组硬上限 6。
    autoLoraMax: 3,
    // 去塑料感（2026-12-11）：真人/画她时自动补「未修图肤质」正向词；不想要就设 false
    skinRealism: true,
    // Qwen-Image 2.1 的海报/带字分支用的文本编码器（默认 w4a8：5.9GB，和 6.8GB 底模能同卡跑；
    // 显存富裕可换 qwen3vl_8b_int8_convrot.safetensors）
    qwenClip: 'qwen3vl_8b_w4a8.safetensors',
    // 用户写得够细时别再随机补脸（原话优先）；false = 每条都补脸
    respectUserPrompt: true,
    // 自动提示词补充/优化只对简短一句话自然语言生效；详细提示词原样保留。
    promptEnrich: true,
    // ComfyUI 挂了/没起时的自愈命令（如 "python main.py --listen"）；留空=只重试不拉起
    comfyStartCmd: '',
    // 提示词技能包（2026-12-10）：面板「技能」页可开关/改触发词；内置包在 capability/promptPacks.js
    promptPacks: [],
    loraRules: [
    { when: '国风|古风|水墨|汉服|山水|国潮|宋制|唐制|旗袍', lora: 'Krea2_Anything2RealCharacters-V3.safetensors', strength: 0.8 },
      { when: '胸|乳', lora: 'breasts-view-from-behind_Krea2_V1.0.safetensors', strength: 0.4 },
      { when: '体态|身材|身段|曲线', lora: 'bodyFIT_Krea2_FINAL_LoRA.safetensors', strength: 0.3 },
      // 2026-12-11 主人问「天魔/风情万种呢？」：这两条 K2 头部队列条不进默认，改按说法挂
      { when: '天魔|御姐|成熟|大姐姐', lora: 'krea2-Cc-天魔-身材.safetensors', strength: 0.4 },
      { when: '风情万种|魅惑|妖娆|写真|氛围感', lora: 'krea2-Cc风情万种-风格.safetensors', strength: 0.6 },
      { when: '神秘|网纹|暗调|幽暗', lora: 'MysticXXX_KREA2_v4.safetensors', strength: 0.6 },
      { when: '臀|屁股', lora: 'ass_v2_krea2_loraholic.safetensors', strength: 0.4 },
      { when: '胸围|大胸|胸部尺寸', lora: 'breast_size_v2_krea2_loraholic.safetensors', strength: 0.3 },
      // 风格类（2026-12-08 晚补）：说到才挂，不进默认组 —— 默认组只留写实那几条。
      { when: '电影感|胶片|film|柯达|富士', lora: '电影胶片-TJFilmStyleKrea2_V2.safetensors', strength: 0.9 },
      { when: '柔光|通透|海报|广告', lora: 'krea2-Cc-MJ-影视柔光.safetensors', strength: 0.6 },
      { when: '写实|真实|照片|实拍|真人感', lora: 'realism_engine_krea2_v3.1.safetensors', strength: 0.5 },
      { when: '忧郁|冷调|清冷|氛围', lora: 'Krea_2_zidiusArt_Melancholy.safetensors', strength: 0.5 },
      { when: '深色|反差|质感|暗调', lora: 'moss_image_color_depth_control.safetensors', strength: 0.6 },
      // 角色 / COS 类：说到名字才挂（2026-12-08 主人要「cos lora 不止 aha」）。
      // 角色族互斥，已有角色（画你/锁脸）时自动补的那条让位，见 draw.js draw.autoLora/draw.loraDrop。
      { when: '阿哈|\\bAha\\b', lora: '阿哈 COS（崩铁）', strength: 0.9 },
      { when: '蒂法|\\bTifa\\b', lora: '蒂法', strength: 0.8 },
      { when: '小希', lora: '小希', strength: 0.7 },
      { when: 'AI娘|aigirls|本鱼本体', lora: 'AI娘合集（本鱼本体）', strength: 0.8 },
    ],
    // 排队
    queue: {
      concurrency: 1,
      maxPending: 10,
      perUserPerDay: 20,
      perUserPerDayDm: 50,
      perGroupPerHour: 20,
      onBusy: 'defer',
      maxDeferMs: 600000,
      // ComfyUI 里排到几个就算忙。0 = 不查远端队列
      maxRemoteBusy: 1,
      // 远端队列查不到时：fail-open 放行 / fail-closed 拒绝
      remoteFailMode: 'fail-open',
      // ComfyUI 自己在忙时：true=照常排进去（画完自动接着画），false=只提醒要人手动重发
      waitRemote: true,
    },
  },
  /**
   * 视频（Wan 2.2 I2V-A14B GGUF 闪电版，走同一个 ComfyUI）。
   * 默认关：第一次用之前先去面板「设置 → 视频」确认三个底模文件名。
   * 模型文件名必须和 ComfyUI 里实际的一致，对不上会报「模型名不在列表里」。
   * 2026-12-11 主人下好 GGUF 后对齐：高低噪都是 NSFW fast_move Q8 lightning 版，4 步、cfg 1.0。
   */
  video: {
    enabled: false,
    // 不填就用 draw.serviceUrl（同一个 ComfyUI）
    serviceUrl: '',
    // 显式模板（API 格式 JSON，相对包根或绝对路径）；null = 用包里自带的 wan22_i2v_a14b_gguf.json
    workflowPath: null,
    models: {
      unetHigh: 'Wan2_2-I2V-A14B-NSFW_fast_move-HIGH_Q8(lightning_edition)V2.gguf',
      unetLow: 'Wan2_2-I2V-A14B-NSFW_fast_move-LOW_Q8lightning_edition)V2.gguf',
      clip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
      vae: 'wan_2.1_vae.safetensors',
    },
    width: 832,
    height: 480,
    fps: 16,
    seconds: 5,
    // 闪电版 4 步就够；换回普通权重再调到 20
    steps: 4,
    cfg: 1.0,
    // 视频比图慢得多：5 秒 480p 在 5060 Ti 上 2.5-4 分钟，给 15 分钟兜底
    timeoutMs: 900000,
    // 落盘目录（相对包根或绝对）；null = 出图落盘根目录下的 video\
    outDir: null,
    // 画质档：std(832×480/4步) / hd(1024×576/6步) / uhd(1280×720/8步)；描述说「高清/超清」也会覆盖
    quality: 'std',
    // 视频动作 LoRA：描述里说到才挂（登记表 assets/comfyui/video-loras.json）
    loraEnabled: true,
    loraMax: 2,
    loraTrigger: true,
    // 显式钉死（[{file, strength, noise}]）；非空就忽略按词挑
    loras: [],
    // 声音默认开（主人 2026-12-11 定的）：说「不要声音/静音」才关
    audio: {
      enabled: true,
    },
  },
})

/** 把 a 深合并到 base 上（只合并 plain object） */
function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base
  const out = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v)
    } else if (v !== undefined) {
      out[k] = v
    }
  }
  return out
}

/**
 * 修已知会把人坑死的老默认值。
 *
 * 为什么在 load 时修而不是要求用户改：这两个值是**我们自己的旧默认**，
 * 不是用户的选择——用户装回来看到「模型不回话、只会发客服腔模板」，
 * 根本不知道要改哪一行。
 *   1. llm.provider='workbuddy'：宿主没注册这个 provider，每次调用都报
 *      NO_ADAPTER，模型永远调不到（2026-12-07 实测）。修成宿主默认。
 *   2. vitality.fallback / fallbacks：补话模板。2026-12-11 主人明确禁止
 *      机械和模板回复 → 直接**删掉**这两个键，不再替换成新模板。
 * 只改「恰好等于旧默认」的值；用户自己填的别的值不动。
 * 不在这里写盘（写盘归 saveConfig / ensureConfigFile）——下次保存时一起落盘。
 */
function repairLegacy(cfg) {
  let repaired = false
  if (cfg?.llm && cfg.llm.provider === 'workbuddy') {
    cfg.llm.provider = DEFAULTS.llm.provider
    if (cfg.llm.model === 'deepseek-v4.1-flash') cfg.llm.model = DEFAULTS.llm.model
    repaired = true
  }
  if (cfg?.vitality && ('fallback' in cfg.vitality || 'fallbacks' in cfg.vitality)) {
    delete cfg.vitality.fallback
    delete cfg.vitality.fallbacks
    repaired = true
  }
  // 3. draw.loras 旧默认：单条 RealisticSnapshotKrea2V2(0.4) + maxTotal=3
  //    旧实现把主人指定的五条默认组丢了，只剩这一条且预算 3 还会砍条。
  //    只认「恰好等于旧默认」的形态，主人自己改过的 defaults 不动。
  const legacyLoras = cfg?.draw?.loras
  if (legacyLoras && Array.isArray(legacyLoras.defaults) && legacyLoras.defaults.length === 1) {
    const only = legacyLoras.defaults[0] ?? {}
    const isLegacy =
      only.name === 'RealisticSnapshotKrea2V2.safetensors' &&
      Math.abs(Number(only.strength ?? 0.4) - 0.4) < 1e-9
    if (isLegacy) {
      legacyLoras.defaults = structuredClone(DEFAULTS.draw.loras.defaults)
      legacyLoras.maxTotal = DEFAULTS.draw.loras.maxTotal
      legacyLoras.characterReplaces = [...DEFAULTS.draw.loras.characterReplaces]
      repaired = true
    }
  }
  // v2 最终口径：Krea2 写实风格条不默认；从旧默认组清出，之后由 loraRules/intents 按提示词自动挂。
  const k2StyleDefaults = new Set([
    'RealisticSnapshotKrea2V2.safetensors',
    'photoreal_epoch_10e9.safetensors',
    'realism_engine_krea2_v3.1.safetensors',
  ])
  if (Array.isArray(cfg?.draw?.loras?.defaults)) {
    const kept = cfg.draw.loras.defaults.filter((x) => !k2StyleDefaults.has(String(x?.name ?? '')))
    if (kept.length !== cfg.draw.loras.defaults.length) {
      cfg.draw.loras.defaults = kept
      repaired = true
    }
  }
  // 4. v2 最终口径：旧默认负向（9 条旧组 / 22 条 v2 旧默认）迁为空；只认恰好等于旧默认的形态。
  const legacyNeg = ['worst quality', 'low quality', 'bad anatomy', 'extra limbs', 'missing limbs', 'bad hands', 'text', 'watermark', 'signature']
  const v2OldNeg = ['worst quality', 'low quality', 'lowres', 'jpeg artifacts', 'blurry', 'bad anatomy', 'bad proportions', 'deformed', 'mutated', 'disfigured', 'extra limbs', 'missing limbs', 'extra fingers', 'fused fingers', 'poorly drawn face', 'poorly drawn hands', 'bad hands', 'text', 'watermark', 'signature', 'logo', 'username']
  const isOldNeg = (arr) => Array.isArray(arr) && ((arr.length === legacyNeg.length && legacyNeg.every((x, i) => arr[i] === x)) || (arr.length === v2OldNeg.length && v2OldNeg.every((x, i) => arr[i] === x)))
  if (isOldNeg(cfg?.draw?.negative)) {
    cfg.draw.negative = []
    repaired = true
  }
  const v2OldMossNeg = ['bad hands', 'extra fingers', 'fused fingers', 'doll', 'plastic skin', 'extra limbs', 'extra arms', 'extra legs', 'three legs', 'three arms', 'missing limbs', 'deformed limbs', 'fused limbs', 'bad anatomy', 'bad proportions', 'multiple heads', 'extra feet', 'extra hands', 'mutated hands', 'long neck', 'duplicate body parts']
  if (Array.isArray(cfg?.draw?.moss?.negative) && cfg.draw.moss.negative.length === v2OldMossNeg.length && v2OldMossNeg.every((x, i) => cfg.draw.moss.negative[i] === x)) {
    cfg.draw.moss.negative = []
    repaired = true
  }
  // 5. 开了文生视频但白名单里没有 make_video：工具清单是主人手工维护的，
  //    旧清单（2026-12-11 之前）里不可能有它。只在 video.enabled===true 时补，
  //    没开视频的人工具清单一个字都不动。
  if (cfg?.video?.enabled === true && Array.isArray(cfg?.llm?.allowedTools) && !cfg.llm.allowedTools.includes('make_video')) {
    cfg.llm.allowedTools = [...cfg.llm.allowedTools, 'make_video']
    repaired = true
  }
  // 6. 2026-12-19 v2：旧 MOSS 25 步默认（er_sde/simple/cfg2.5）迁到官方 50 步口径。
  //    只认“恰好等于旧默认”的整组，主人自己混搭过的参数不动。
  const m = cfg?.draw?.moss
  if (m && Number(m.fineSteps) === 25 && Math.abs(Number(m.fineCfg) - 2.5) < 1e-9 &&
      m.fineSampler === 'er_sde' && m.fineScheduler === 'simple') {
    m.fineSteps = 50
    m.fineCfg = 3.0
    m.fineSampler = 'euler'
    m.fineScheduler = 'sgm_uniform'
    if (m.spectrum === undefined) m.spectrum = true
    repaired = true
  }
  // 动漫/国风预设的旧 30 步默认也统一到 50 步；混搭过的保留。
  const ap = m?.animePreset
  if (ap && Math.abs(Number(ap.cfg) - 3) < 1e-9 &&
      ap.sampler === 'er_sde' && ap.scheduler === 'beta' &&
      (Number(ap.steps) === 30 || Number(ap.steps) === 50)) {
    ap.steps = 50
    ap.sampler = 'euler'
    ap.scheduler = 'sgm_uniform'
    repaired = true
  }
  // v2 最终口径：旧 Mystic 默认风格条迁为不默认（风格按提示词语义自动启用）；
  // 旧 MOSS 快档 8 步（DMD2）/负向快档 12 步统一并到 25 步轻量档（50/25 两档）。
  if (m && m.style && typeof m.style === 'object' &&
      m.style.name === 'MysticXXX-Moss-V1.safetensors' && Math.abs(Number(m.style.strength) - 0.7) < 1e-9) {
    m.style = ''
    repaired = true
  }
  if (m && Number(m.fastSteps) === 8 && Math.abs(Number(m.fastCfg) - 1) < 1e-9 &&
      m.fastSampler === 'euler' && m.fastScheduler === 'simple') {
    m.fastSteps = 25
    m.fastCfg = 3.0
    m.fastSampler = 'euler'
    m.fastScheduler = 'sgm_uniform'
    repaired = true
  }
  if (m && Number(m.negFastSteps) === 12 && Math.abs(Number(m.negFastCfg) - 2.5) < 1e-9 &&
      m.negFastSampler === 'er_sde') {
    m.negFastSteps = 25
    m.negFastCfg = 3.0
    m.negFastSampler = 'euler'
    repaired = true
  }
  if (Number(cfg?.draw?.loras?.max) > 4) {
    cfg.draw.loras.max = 4
    repaired = true
  }
  return repaired
}

let cached = null
let cachedMtime = -1
let loadErrors = 0

/** 配置文件的绝对路径 */
export function configPath() {
  return dataPath('config.json')
}

/**
 * 读配置（带 mtime 热加载）。
 * @param {{force?:boolean}} opts
 * @returns {Promise<object>} 合并后的配置，永不抛
 */
export async function loadConfig(opts = {}) {
  const file = configPath()
  const mt = await mtimeOf(file)

  if (!opts.force && cached && mt === cachedMtime) return cached

  if (mt === 0) {
    // 文件不存在：用默认，不写盘（首次访问由 selfcheck 决定要不要落盘）
    cached = structuredClone(DEFAULTS)
    cachedMtime = 0
    return cached
  }

  const { data, corrupt } = await readJson(file, null)
  if (corrupt || !data || typeof data !== 'object') {
    loadErrors++
    // 损坏时用默认，不覆盖用户文件（留给人工看）
    cached = structuredClone(DEFAULTS)
    cachedMtime = mt
    return cached
  }

  cached = deepMerge(structuredClone(DEFAULTS), data)
  const repaired = repairLegacy(cached)
  cachedMtime = mt
  // 迁移只改内存、不落盘的话，面板与画图会各读各的（用户实测：设置页像是旧的、
  // 画出来还是单条 photoreal）。修过的形态写回一次，之后读到的就是同一份。
  if (repaired) {
    try {
      // 修复写回必须进同一配置队列，并重新读取当前文件后再修，
      // 不能拿旧快照覆盖并发 saveConfig（审查实测丢配置 / 未处理 rejection）。
      let latest = null
      await updateJson(file, (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
        const fresh = deepMerge(structuredClone(DEFAULTS), raw)
        if (!repairLegacy(fresh)) {
          latest = fresh
          return undefined
        }
        latest = fresh
        return fresh
      }, null)
      if (latest) cached = latest
      cachedMtime = await mtimeOf(file)
    } catch {
      // 写回失败不影响本次使用，下次启动再试
    }
  }
  return cached
}

/** 同步取上次加载的配置（未加载过则返回默认）。给不方便 await 的地方用。 */
// gate:deferred: 同步读配置的场景还没出现（等 sync 调用点再接）
export function peekConfig() {
  return cached ?? structuredClone(DEFAULTS)
}

/** 写配置（局部合并）。走写队列保证原子。 */
export async function saveConfig(patch) {
  const file = configPath()
  let next = null
  // 读旧配置 + 合并 + 写回必须在同一个 per-file 临界区里，否则两个并发
  // saveConfig 都从旧快照出发，后写覆盖前写（审查实测丢 draw.character）。
  const r = await updateJson(file, (raw) => {
    if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) {
      const err = new Error('配置格式损坏，拒绝覆盖原文件')
      err.code = 'config_corrupt'
      throw err
    }
    const cur = raw ? deepMerge(structuredClone(DEFAULTS), raw) : structuredClone(DEFAULTS)
    repairLegacy(cur)
    next = deepMerge(cur, patch ?? {})
    return next
  }, null)
  if (r.ok) {
    cached = next
    cachedMtime = await mtimeOf(file)
  }
  return r
}

/** 配置是否需要落盘（首次冷启动用） */
// gate:test-only
export async function ensureConfigFile() {
  const file = configPath()
  let created = false
  const r = await updateJson(file, (raw) => {
    if (raw != null) return undefined
    created = true
    return structuredClone(DEFAULTS)
  }, null)
  return { ...r, created: r.ok && created }
}

/** 诊断 */
export function configStats() {
  return { cached: Boolean(cached), mtime: cachedMtime, loadErrors }
}

/** 测试隔离 */
// gate:test-only
export function resetConfigCache() {
  cached = null
  cachedMtime = -1
  loadErrors = 0
}
