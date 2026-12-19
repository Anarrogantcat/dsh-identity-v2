/**
 * 设置项清单：字段、类型、范围、说明，一处定义，三处使用。
 *
 * 为什么集中定义：
 *   旧库把设置项散在 63 KB 的 config.js 里，改一个字段要翻三四个地方，
 *   漏掉一处就变成「界面能改但不生效」—— 这种病最贵，因为看起来是好的。
 *   这里一份 SCHEMA 同时喂给：服务端校验、服务端读取、客户端渲染。
 *
 * 四条规矩：
 *   1 每个字段必须有 hint。界面上没说明的输入框等于让人瞎猜。
 *   2 每个字段必须声明 type 和默认值。类型不明 → 校验写不出来 → 会静默放宽。
 *   3 secret 字段读出去要遮住。密钥不该为了「显示当前值」而进浏览器。
 *   4 校验在服务端做**第二次**。客户端校验是为了体验，
 *     真正的门在这里 —— 谁都能直接 PUT 一个越界的 JSON。
 */
import { DEFAULTS } from './infra/config.js'
// 档位白名单只认 llm/effort.js 那一份：设置页另抄一份，迟早一边改一边漏（G44）。
import { EFFORTS } from '../llm/effort.js'

/**
 * 字段类型
 *   number  数字，可带 min/max/int
 *   bool    开关
 *   enum    枚举，必须给 options
 *   string  单行文本，可带 maxLen
 *   text    多行文本，可带 maxLen
 */
export const TYPES = Object.freeze(['number', 'bool', 'enum', 'string', 'text', 'list', 'rules', 'map', 'lora'])

/** 分组顺序即界面顺序 */
export const GROUPS = Object.freeze([
  { id: 'draw', label: '生图', hint: 'ComfyUI 地址、工作流、底模、LoRA、额度' },
  { id: 'video', label: '视频', hint: 'Wan 2.2 I2V：高低噪底模、时长/步数、落盘' },
  { id: 'chat', label: '对话', hint: '接话概率、冷却、沉默阈值' },
  { id: 'memory', label: '记忆', hint: '分域、上限、清扫周期' },
  { id: 'persona', label: '人设', hint: '基础人设、性格上限、优先级' },
  { id: 'learn', label: '学习与蒸馏', hint: '出图经验、蒸馏节奏、学习库位置、人格蒸馏' },
  { id: 'voice', label: '语音', hint: '总开关、音色引擎、语速、什么时候开口' },
  { id: 'channel', label: '通道', hint: 'QQ 地址、token、重连、群/私聊/主人白名单' },
  { id: 'danger', label: '权限与审计', hint: '谁能用、要不要打码、审计留几天' },
])

/**
 * 清单。path 是配置里的点路径。
 *
 * 范围不是拍脑袋：min/max 都对着一处真约束（显存、预算、协议上限）。
 */
export const SCHEMA = Object.freeze([
  /* ---------------- 生图 ---------------- */
  {
    id: 'draw.enabled',
    group: 'draw',
    type: 'bool',
    label: '开启生图',
    hint: '关掉之后群里说「画你」不会画',
  },
  {
    id: 'draw.mode',
    group: 'draw',
    type: 'enum',
    label: '画图模式',
    options: ['command', 'auto'],
    optionLabels: {
      command: '只用指令（#画 / #图生图 / #改图…）',
      auto: '自然语言 + 工具 + 主动画图（旧行为）',
    },
    hint: 'command：只有 #画/#图生图/#参考图/#改图/#姿势/#深度/#重画 等指令才出图，聊天里的「画/改」不再误触；auto：兼容旧的自然语言、draw_image 工具和主动自画',
  },
  {
    id: 'draw.dmEnabled',
    group: 'draw',
    type: 'bool',
    label: '私聊里也能画',
    hint: '私聊刷屏风险低，可以单独放开',
  },
  {
    id: 'draw.serviceUrl',
    group: 'draw',
    type: 'string',
    label: 'ComfyUI 地址',
    hint: '本机一般是 http://127.0.0.1:8188',
    maxLen: 200,
  },
  {
    id: 'draw.canvasLongEdge',
    group: 'draw',
    type: 'number',
    label: '画布长边',
    hint: '2K=2048（默认）；说「小图/草稿」会临时降到 1024，这里只管默认',
    min: 512,
    max: 2560,
    step: 32,
  },
  {
    id: 'draw.workflowFile',
    group: 'draw',
    type: 'string',
    label: '工作流文件',
    hint: 'API 格式的 JSON；相对路径从插件根目录算',
    maxLen: 260,
  },
  {
    id: 'draw.baseModel',
    group: 'draw',
    type: 'string',
    label: '底模',
    hint: '名字必须和 ComfyUI 里的文件名一字不差',
    maxLen: 200,
  },
  {
    id: 'draw.characterLoraKrea2',
    group: 'draw',
    type: 'string',
    label: '角色 LoRA（Krea2）',
    hint: '画她时挂的那条；底模不是 LoRA，别填这里',
    maxLen: 200,
  },
  {
    id: 'draw.characterTrigger',
    group: 'draw',
    type: 'text',
    label: '触发词',
    hint: '跟在用户描述后面。旧库这串里塞了外貌标签，换 LoRA 时要自己清',
    maxLen: 600,
  },
  {
    id: 'draw.characterStrength',
    group: 'draw',
    type: 'number',
    label: '角色 LoRA 强度',
    hint: '1.0 是原味；超过 1.5 容易把画面拽坏',
    min: 0,
    max: 2,
    step: 0.05,
  },
  {
    id: 'draw.timeoutMs',
    group: 'draw',
    type: 'number',
    label: '单张超时（毫秒）',
    hint: '双段精修很慢，默认 8 分钟。改小会频繁中断',
    min: 10_000,
    max: 1_800_000,
    int: true,
  },
  {
    id: 'draw.loras.max',
    group: 'draw',
    type: 'number',
    label: 'LoRA 条数上限',
    hint: 'v2 硬上限最多 4 条生效的非滑块 LoRA；超过按优先级丢弃并报告，不压缩强度',
    min: 1,
    max: 4,
    int: true,
  },
  {
    id: 'draw.loras.maxTotal',
    group: 'draw',
    type: 'number',
    label: 'LoRA 强度总和上限',
    hint: '超了会互相压制、画面糊。默认 5（默认组 4.85 全挂上）',
    min: 0.5,
    max: 8,
    step: 0.1,
  },
  {
    id: 'draw.branch',
    group: 'draw',
    type: 'enum',
    label: '默认分支',
    hint: '聊天里说「细画 / 动漫 / 双人 / 场景」会自动切；这里只管默认',
    options: ['fast', 'fine', 'anime', 'duo', 'scene'],
    optionLabels: {
      fast: 'fast · 4 步快跑',
      fine: 'fine · 8 步精修',
      anime: 'anime · 动漫',
      duo: 'duo · 双人',
      scene: 'scene · 文字场景',
    },
  },
  {
    id: 'draw.animeBaseModel',
    group: 'draw',
    type: 'string',
    label: '动漫分支底模',
    hint: 'anime 出口用的底模，名字要和 ComfyUI 里一致',
    maxLen: 200,
  },
  {
    id: 'draw.animeModel',
    group: 'draw',
    type: 'enum',
    label: '动漫底模',
    hint: 'redmix = RedMix + 动漫风格条（37-43s，默认）；dedicated = 旧 krea2_turbo_anime 模板（≈100s，纯平涂 2D）',
    options: ['redmix', 'dedicated'],
    optionLabels: {
      redmix: 'redmix · RedMix + 风格条（默认）',
      dedicated: 'dedicated · 旧动漫底模（纯平涂）',
    },
  },
  {
    id: 'draw.animeStyleLora',
    group: 'draw',
    type: 'lora',
    label: '动漫风格条',
    hint: '写 文件名@强度，画动漫/轻小说时自动追加；默认 krea2-masterpieces-v51.safetensors@1.5，想平涂改成 Flat_anime_Krea_@.safetensors@0.6',
    maxLen: 200,
  },
  {
    id: 'draw.engine',
    group: 'draw',
    type: 'enum',
    label: '出图引擎',
    hint: '三个引擎：krea2 = 默认 Muse V4 fp8（写实/日常；RedMix 可选）；moss = 默认 Dirty-MossV2，官方 50 步 + Spectrum 质量档（可切 Base/SFT 等）；qwen = Qwen-Image 2.1 Turbo（9 步，海报/带字/中文标题）。单次说「用 MOSS 画 / 用 Qwen 画」也能临时切',
    options: ['krea2', 'moss', 'qwen'],
    optionLabels: {
      krea2: 'krea2 · 默认 Muse V4 fp8',
      moss: 'moss · MOSS 全家（Moody/Dirty/SFT）',
      qwen: 'qwen · Qwen-Image 2.1 Turbo（海报/带字）',
    },
  },
  {
    id: 'draw.moss.model',
    group: 'draw',
    type: 'enum',
    label: 'MOSS 底模（写实默认）',
    hint: '写实默认 dirty；sft/base = OneObsession，动漫与国风默认走 sft；miao/jib/jibbf/yogi 为备选。说「动漫/国风」会自动切，想固定就在这改',
    options: ['dirty', 'sft', 'base', 'miao', 'jib', 'jibbf', 'yogi', 'yogi25', 'snofs', 'snofssft'],
    optionLabels: {
      dirty: 'dirty · Dirty-MossV2',
      sft: 'sft · OneObsession-SFT（动漫/国风）',
      base: 'base · OneObsession-BASE',
      miao: 'miao · MiaoMiao Harem 1.1',
      jib: 'jib · JibMix-V3-B fp8',
      jibbf: 'jibbf · JibMix-V3-B bf16',
      yogi: 'yogi · Stable Yogi Moss V2.0 INT8',
      yogi25: 'yogi25 · Stable Yogi Moss V2.5 INT8',
      snofs: 'snofs · SnofsMoss 1.1a BASE',
      snofssft: 'snofssft · SnofsMoss 1.1a SFT',
    },
  },
  {
    id: 'draw.moss.profile',
    group: 'draw',
    type: 'enum',
    label: 'MOSS Profile',
    hint: 'auto=按描述触发词自动；official50=默认 50 步官方档；base.4step/sft.4step=只配对应子底模的 4 步加速（不叠 noAccel 风格）；niji/painterly/neoanime=风格；nsfw.quality=NSFW 身体条（不设过滤）',
    options: ['auto', 'moss.official50', 'moss.nsfw.quality', 'moss.style.niji', 'moss.style.painterly', 'moss.style.neoanime'],
    optionLabels: {
      auto: 'auto · 按描述自动',
      'moss.official50': 'official50 · Dirty 50步 + Spectrum',
      'moss.nsfw.quality': 'moss.nsfw.quality · NSFW 50步',
      'moss.style.niji': 'moss.style.niji · Niji Sweet Spot',
      'moss.style.painterly': 'moss.style.painterly · 油画湿润厚涂',
      'moss.style.neoanime': 'moss.style.neoanime · 半写实CG',
    },
  },
  {
    id: 'draw.cinematic.enabled',
    group: 'draw',
    type: 'bool',
    label: '成片档（#出片 / 电影感）',
    hint: '打开后说「出片 / 电影感 / 海报感」或 #出片 就走成片档：按八段补全提示词 + 精档 30 步 cfg3.5 + K2 第二段',
    default: true,
  },
  {
    id: 'draw.cinematic.steps',
    group: 'draw',
    type: 'number',
    label: '成片档步数',
    hint: '成片档的 MOSS 精档步数，默认 30（Civitai 官方 30-50，越高越慢）',
    min: 10,
    max: 60,
    default: 30,
  },
  {
    id: 'draw.cinematic.cfg',
    group: 'draw',
    type: 'number',
    label: '成片档 CFG',
    hint: '默认 3.5（Civitai 官方 3-5）；只有 >1 时负向才真的生效',
    min: 1,
    max: 8,
    default: 3.5,
  },
  {
    id: 'draw.faceLock.enabled',
    group: 'draw',
    type: 'bool',
    label: '编辑时锁脸（推荐开）',
    hint: '开：Qwen 编辑跑完后把原图的脸羽化贴回去——衣服/背景照改，脸 100% 是原图；关掉就是模型自己重画的脸',
    default: true,
  },
  {
    id: 'draw.faceLock.pythonPath',
    group: 'draw',
    type: 'text',
    label: '锁脸脚本的 python 路径',
    hint: '默认用 ComfyUI 自带的 python（有 cv2）；换机器就改这里。脚本 assets/face/face_restore.py 跟着插件走',
  },
  {
    id: 'draw.cinematic.refineK2',
    group: 'draw',
    type: 'bool',
    label: '成片档接 K2 二段',
    hint: '关掉后成片档只跑 MOSS 一采；开着会多花 ~18s 把发丝/织物/镜框修清楚（不改构图）',
    default: true,
  },
  {
    id: 'draw.moss.fast',
    group: 'draw',
    type: 'bool',
    label: 'MOSS 轻量档（25 步）',
    hint: '默认关：走 50 步官方档（euler/sgm_uniform + 可关的 Spectrum 缓存）。开：25 步轻量档（euler/sgm_uniform CFG3，不挂 DMD2）；MOSS 常规只分 50/25 两档',
  },
  {
    id: 'draw.moss.fastSteps',
    group: 'draw',
    type: 'number',
    label: 'MOSS 快档步数',
    hint: '默认 25（轻量档）；8 步 DMD2/4step 蒸馏条不再作为常规档',
    min: 4,
    max: 60,
    int: true,
  },
  {
    id: 'draw.moss.fineSteps',
    group: 'draw',
    type: 'number',
    label: 'MOSS 精档步数',
    hint: '默认 50（官方推荐 euler + sgm_uniform，最接近官方）；25 步只作旧档 A/B 对照',
    min: 8,
    max: 60,
    int: true,
  },
  {
    id: 'draw.moss.dmd2',
    group: 'draw',
    type: 'string',
    label: 'MOSS DMD2 加速条',
    hint: '默认 moss_pussy_lora_v3.0_8steps_dmd2_only.safetensors（快档必须）；走 bypass 加载器合并，别用普通 LoraLoader',
    maxLen: 200,
  },
  {
    id: 'draw.moss.slg',
    group: 'draw',
    type: 'bool',
    label: 'MOSS 跳过引导层（SLG）',
    hint: '官方模板就带：跳过 22 层。开 Spectrum 时自动改 0–100%（扩展要求）；否则保持旧 0–50%；关掉画面更"密"但更容易糊',
  },
  {
    id: 'draw.moss.spectrum',
    group: 'draw',
    type: 'bool',
    label: 'MOSS Spectrum 50 步加速',
    hint: '开：默认 official50 质量档在 KSampler 前插入 SpectrumMOSSImageAdaptive（节点作者称约 2×–2.5×，KSampler 仍 50 步）。关：同为 50 步但无缓存；快档/二采/动漫/风格档不注。',
  },
  {
    id: 'draw.moss.negative',
    group: 'draw',
    type: 'list',
    label: 'MOSS 额外负向词',
    hint: '默认空（v2 已取消自动负向）。只给 MOSS 用；要加必须自己明确填，MOSS 50/25 两档 CFG3 时负向会生效',
    maxItems: 30,
  },
  {
    id: 'draw.moss.fastCfg',
    group: 'draw',
    type: 'number',
    label: 'MOSS 快档 CFG',
    hint: '默认 3.0（25 步轻量档与 50 步官方档共用 CFG3）；旧 8 步 DMD2 仅实验用',
    min: 0.5,
    max: 5,
  },
  {
    id: 'draw.moss.fineCfg',
    group: 'draw',
    type: 'number',
    label: 'MOSS 精档 CFG',
    hint: '默认 3（官方 50 步参考档 CFG≈3）。负向从这里开始真正起作用；3.5 以上更"听提示词"但发灰',
    min: 1,
    max: 6,
  },
  {
    id: 'draw.moss.animeModel',
    group: 'draw',
    type: 'enum',
    label: '动漫档底模',
    hint: '说到「动漫/二次元/动画/插图/轻小说/漫画」时自动切到这个底模',
    options: ['sft', 'base', 'miao', 'jib', 'jibbf', 'yogi'],
    optionLabels: {
      sft: 'sft · OneObsession-SFT（实测最二次元）',
      base: 'base · OneObsession-BASE',
      miao: 'miao · MiaoMiao Harem 1.1',
      jib: 'jib · JibMix-V3-B fp8',
      jibbf: 'jibbf · JibMix-V3-B bf16',
      yogi: 'yogi · Stable Yogi Moss V2.0 INT8',
    },
  },
  {
    id: 'draw.moss.guofengModel',
    group: 'draw',
    type: 'enum',
    label: '国风档底模',
    hint: '说到「国风/古风/水墨/汉服/山水/国潮」时自动切到这个底模',
    options: ['sft', 'base', 'dirty', 'miao', 'jib', 'jibbf', 'yogi'],
    optionLabels: {
      sft: 'sft · OneObsession-SFT（默认）',
      base: 'base · OneObsession-BASE',
      dirty: 'dirty · Dirty-MossV2',
      miao: 'miao · MiaoMiao Harem 1.1',
      jib: 'jib · JibMix-V3-B fp8',
      jibbf: 'jibbf · JibMix-V3-B bf16',
      yogi: 'yogi · Stable Yogi Moss V2.0 INT8',
    },
  },
  {
    id: 'draw.moss.animePreset.steps',
    group: 'draw',
    type: 'number',
    label: '动漫档步数',
    hint: '官方推荐 30-50；默认 30（比精档 25 更稳，慢约 20%）',
    min: 10,
    max: 60,
    int: true,
  },
  {
    id: 'draw.moss.animePreset.cfg',
    group: 'draw',
    type: 'number',
    label: '动漫档 CFG',
    hint: '官方推荐 3；负向从这里开始生效',
    min: 1,
    max: 6,
  },
  {
    id: 'draw.moss.animePreset.sampler',
    group: 'draw',
    type: 'enum',
    label: '动漫档采样器',
    hint: 'v2 默认 euler（与 MOSS 官方 50 步参考一致）；er_sde 仅旧动漫风格可选',
    options: ['er_sde', 'euler', 'heunpp2', 'dpmpp_2m'],
    optionLabels: {
      er_sde: 'er_sde（官方推荐）',
      euler: 'euler',
      heunpp2: 'heunpp2',
      dpmpp_2m: 'dpmpp_2m',
    },
  },
  {
    id: 'draw.moss.animePreset.scheduler',
    group: 'draw',
    type: 'enum',
    label: '动漫档调度器',
    hint: 'v2 默认 sgm_uniform（官方 50 步参考）；beta 仅旧动漫画风可选',
    options: ['beta', 'normal', 'simple', 'sgm_uniform', 'linear_quadratic'],
    optionLabels: {
      beta: 'beta（官方推荐）',
      normal: 'normal',
      simple: 'simple',
      sgm_uniform: 'sgm_uniform',
      linear_quadratic: 'linear_quadratic',
    },
  },
  {
    id: 'draw.moss.animePreset.loras',
    group: 'draw',
    type: 'list',
    itemsAreLoras: true,
    label: '动漫档额外 LoRA',
    hint: '每行「文件名@强度」，默认挂 rda moss base1.0@1.1（真实细节二次元）；清空=不挂',
    maxItems: 4,
  },
  {
    id: 'draw.moss.negFastSteps',
    group: 'draw',
    type: 'number',
    label: '负向快档步数',
    hint: '明确要负向（给负向词或说「负向/排除」）又要快时用；默认 12 步（cfg 见下）',
    min: 6,
    max: 30,
    int: true,
  },
  {
    id: 'draw.moss.negFastCfg',
    group: 'draw',
    type: 'number',
    label: '负向快档 CFG',
    hint: '默认 2.5；负向要生效必须 >1',
    min: 1,
    max: 6,
  },
  {
    id: 'draw.queue.perUserPerDay',
    group: 'draw',
    type: 'number',
    label: '每人每日额度（群）',
    hint: '同一个群友一天最多画几张',
    min: 1,
    max: 300,
    int: true,
  },
  {
    id: 'draw.queue.perUserPerDayDm',
    group: 'draw',
    type: 'number',
    label: '每人每日额度（私聊）',
    hint: '私聊单独一份额度',
    min: 1,
    max: 500,
    int: true,
  },
  {
    id: 'draw.styleWords',
    group: 'draw',
    type: 'list',
    label: '默认风格词',
    hint: '每次画都带上的风格词；逗号或换行分隔，空=不带',
    maxItems: 20,
  },
  {
    id: 'draw.guardWords',
    group: 'draw',
    type: 'list',
    label: '正向约束词（替负向）',
    hint: 'Krea2 CFG=1 时负向不起作用；把「要什么」写在这里，每张拼在提示词末尾。例：结构正确、双手自然、画面干净锐利',
    maxItems: 20,
  },
  {
    id: 'draw.twoStage',
    group: 'draw',
    type: 'bool',
    label: '二采补细节（Steppe）',
    hint: '开：先在一半画布上采，再 Steppe latent 2× + 2 步 0.15 小重绘。头发/织物纹理明显好（发丝细节 +79%），代价是 43s→约130s；单次说「二采」也能这一张打开',
  },
  {
    id: 'draw.twoStageDenoise',
    group: 'draw',
    type: 'number',
    label: '二采降噪强度',
    hint: '默认 0.15（视频配方）。调高更"重画"、调低更贴原图；0.3 以上容易改脸',
    min: 0.05,
    max: 0.6,
  },
  {
    id: 'draw.twoStageSteps',
    group: 'draw',
    type: 'number',
    label: '二采步数',
    hint: '默认 2 步；3-4 步更细但更慢，一般 2 步就够',
    min: 1,
    max: 4,
    int: true,
  },
  {
    id: 'draw.maxTokens',
    group: 'draw',
    type: 'number',
    label: '提示词预算（token）',
    hint: '预算 = 该值 × 4 字符，默认 600 ≈ 2400 字；超了先裁末尾并回一句说明',
    min: 80,
    max: 4000,
    int: true,
  },
  {
    id: 'draw.negative',
    group: 'draw',
    type: 'list',
    label: '默认负向提示词',
    hint: '默认空（v2 已取消所有引擎的默认最差画质/解剖负向词）；逗号或换行分隔；只有你在这里明确填写才会进图',
    maxItems: 60,
  },
  {
    id: 'draw.loraRules',
    group: 'draw',
    type: 'rules',
    label: '自动 LoRA 规则',
    hint: '一行一条：说法=>loRA文件名@强度。例：胸部=>ass_v2_krea2_loraholic.safetensors@0.4',
  },
  {
    id: 'draw.autoLoraPick',
    group: 'draw',
    type: 'bool',
    label: '一句话自动挑 LoRA',
    hint: '开（默认）：群友说「要超写实/电影感/机能风」这类俗话时，按说明表自动挂压实测有效的条目；关掉就只认上面的规则表和 #lora 点名',
  },
  {
    id: 'draw.autoLoraMax',
    group: 'draw',
    type: 'number',
    label: '自动挑几条上限',
    hint: '一句话自动挑的 LoRA 条数上限（0-4，默认 3）；手写规则命中的不占这个名额，整组硬上限 6（社区建议同时 2~3 条最稳）',
    min: 0,
    max: 4,
    int: true,
  },
  {
    id: 'draw.selfCheck',
    group: 'draw',
    type: 'bool',
    label: '画完自己先看一眼',
    hint: '开（默认）：每张出图后让视觉模型按你的原话判一次（主体/构图/手脸/文字），不合格自动重画一次；关掉就画完直接发（省一次视觉调用）',
  },
  {
    id: 'draw.selfCheckRetry',
    group: 'draw',
    type: 'bool',
    label: '自检不合格自动重画',
    hint: '开（默认）：自检判不合格时带「改法」重画一次；关掉就只提示、不重画',
  },
  {
    id: 'draw.selfCheckTimeoutMs',
    group: 'draw',
    type: 'number',
    label: '自检超时（毫秒）',
    hint: '视觉自检最多等多久，默认 20000；超时就当没检查，不影响发图',
    min: 5000,
    max: 120000,
    int: true,
  },
  {
    id: 'draw.learnEnabled',
    group: 'learn',
    type: 'bool',
    label: '从出图里学经验',
    hint: '开（默认）：成功的提示词当少样本、失败的当反例；攒够经验后让模型提炼「经验卡片」，命中关键词自动套用。只存文字，不存图',
  },
  {
    id: 'draw.distillEvery',
    group: 'learn',
    type: 'number',
    label: '每多少条经验提炼一次',
    hint: '默认 12；经验库攒到这么多条后（且距上次超过 6 小时）才提炼一次，避免频繁调用模型',
    min: 4,
    max: 60,
    int: true,
  },
  {
    id: 'draw.learnFile',
    group: 'learn',
    type: 'text',
    label: '学习数据文件',
    hint: '出图经验/反例/蒸馏卡片的落盘位置，默认 D:/AI/大肥鱼/状态/draw-learn.json（不写 C 盘）。改完下一张图就生效，老数据在首次读取时自动迁过来',
    placeholder: 'D:/AI/大肥鱼/状态/draw-learn.json',
  },
  {
    id: 'draw.workflowBranches',
    group: 'draw',
    type: 'map',
    label: '额外工作流分支',
    hint: '一行一条：分支名=>相对路径。例：reference=>assets/comfyui/krea2_master_reference.json',
  },
  {
    id: 'draw.queue.waitRemote',
    group: 'draw',
    type: 'bool',
    label: '出图那边忙时自动排队',
    hint: '开（默认）：ComfyUI 自己在忙也先把你这张排进去，前面几张贴完自动接着画；关：只回一句「等一下再画」，要你手动重发',
  },

  /* ---------------- 视频 ---------------- */
  {
    id: 'video.enabled',
    group: 'video',
    type: 'bool',
    label: '开启视频',
    hint: '关掉之后「#视频」只回一句没开；开了会和出图共用一条 ComfyUI 队列',
  },
  {
    id: 'video.serviceUrl',
    group: 'video',
    type: 'string',
    label: 'ComfyUI 地址（视频）',
    hint: '留空 = 和生图用同一个（draw.serviceUrl）；一般不用填',
    maxLen: 200,
  },
  {
    id: 'video.workflowPath',
    group: 'video',
    type: 'string',
    label: '视频工作流文件',
    hint: '留空 = 用包里自带的 assets/workflows/wan22_i2v_a14b_gguf.json；自己导了 API 版工作流也可以指过来',
    maxLen: 260,
  },
  {
    id: 'video.models.unetHigh',
    group: 'video',
    type: 'string',
    label: '高噪底模（HIGH）',
    hint: '必须是 ComfyUI models\\diffusion_models 里的文件名（GGUF 走 UnetLoaderGGUF）',
    maxLen: 200,
  },
  {
    id: 'video.models.unetLow',
    group: 'video',
    type: 'string',
    label: '低噪底模（LOW）',
    hint: 'Wan 2.2 是高低噪两段；名字对不上会报「模型不在列表里」',
    maxLen: 200,
  },
  {
    id: 'video.models.clip',
    group: 'video',
    type: 'string',
    label: '文本编码器',
    hint: 'umt5_xxl；和出图那套共用 ComfyUI 的 text_encoders',
    maxLen: 200,
  },
  {
    id: 'video.models.vae',
    group: 'video',
    type: 'string',
    label: 'VAE',
    hint: 'Wan 2.1/2.2 用 wan_2.1_vae；视频专用 VAE（minimax_h3_audio_vae 等）不要混用',
    maxLen: 200,
  },
  {
    id: 'video.width',
    group: 'video',
    type: 'number',
    label: '宽',
    hint: '默认 832×480 横屏；「竖屏」指令会临时改成 480×832',
    min: 256,
    max: 1920,
    step: 16,
  },
  {
    id: 'video.height',
    group: 'video',
    type: 'number',
    label: '高',
    hint: '同上；宽高都必须能被 16 整除',
    min: 256,
    max: 1920,
    step: 16,
  },
  {
    id: 'video.seconds',
    group: 'video',
    type: 'number',
    label: '默认时长（秒）',
    hint: '5 秒 = 81 帧；说「3秒/8秒」会临时改（1–10 秒）',
    min: 1,
    max: 10,
    int: true,
  },
  {
    id: 'video.fps',
    group: 'video',
    type: 'number',
    label: '帧率',
    hint: 'Wan 2.2 原生 16fps；改动只影响封装，不增加动作',
    min: 8,
    max: 24,
    int: true,
  },
  {
    id: 'video.quality',
    group: 'video',
    type: 'enum',
    label: '画质档',
    hint: '标清 832×480（16G 最稳）/ 高清 1024×576（慢 1.5–2 倍）/ 超清 1280×720（16G 大概率爆显存）；描述里说「高清/超清」优先于这里',
    options: ['std', 'hd', 'uhd'],
    optionLabels: {
      std: 'std · 标清 832×480（默认，16G 最稳）',
      hd: 'hd · 高清 1024×576（慢 1.5–2 倍）',
      uhd: 'uhd · 超清 1280×720（要 24G+ 显存）',
    },
  },
  {
    id: 'video.steps',
    group: 'video',
    type: 'number',
    label: '采样步数',
    hint: '闪电版（lightning）4 步就够；换普通权重再调回 20',
    min: 2,
    max: 60,
    int: true,
  },
  {
    id: 'video.cfg',
    group: 'video',
    type: 'number',
    label: 'CFG',
    hint: '闪电版用 1.0；普通权重 3.5 左右',
    min: 1,
    max: 10,
    step: 0.1,
  },
  {
    id: 'video.timeoutMs',
    group: 'video',
    type: 'number',
    label: '超时（毫秒）',
    hint: '默认 900000（15 分钟）；16GB 显存 5 秒 480p 约 3 分钟',
    min: 60000,
    max: 3600000,
    step: 1000,
  },
  {
    id: 'video.outDir',
    group: 'video',
    type: 'string',
    label: '落盘目录',
    hint: '留空 = 跟出图同一个落盘根目录下的 video\\；填了就用这个目录',
    maxLen: 260,
  },
  {
    id: 'video.loraEnabled',
    group: 'video',
    type: 'bool',
    label: '动作 LoRA',
    hint: '描述里说到动作才挂（乳交/口交/深喉/肛交/炮机/丝袜/颜射…）；登记表 assets/comfyui/video-loras.json',
  },
  {
    id: 'video.loraMax',
    group: 'video',
    type: 'number',
    label: '最多挂几个',
    hint: '一条视频最多同时挂几个动作 LoRA（多了互相压制，默认 2）',
    min: 0,
    max: 4,
    step: 1,
  },
  {
    id: 'video.loraTrigger',
    group: 'video',
    type: 'bool',
    label: '自动补触发词',
    hint: '把 LoRA 的训练词（civitai 的 trainedWords）自动追加到提示词末尾',
  },

  /* ---------------- 对话 ---------------- */
  {
    id: 'llm.model',
    group: 'chat',
    type: 'string',
    label: '模型',
    hint: '留空就用宿主的默认模型',
    maxLen: 120,
  },
  {
    id: 'llm.reasoningEffort',
    group: 'chat',
    type: 'enum',
    label: '思考强度',
    hint: '宿主只认这四档，默认 high。选「按场景自动」就交给分档表：群聊/私聊/web 走 high，纯转发 off',
    // auto = 不覆盖，按 effort.js 的 SCENE_EFFORT 走。
    // 空串不能直接当选项：界面上没法选「空」，也看不出那是什么意思。
    options: ['auto', ...EFFORTS],
    optionLabels: {
      auto: 'auto · 按场景自动（群聊/私聊/web high，纯转发 off）',
      off: 'off · 不思考',
      low: 'low · 低',
      high: 'high · 高（默认）',
      max: 'max · 最高',
    },
    // 存盘时空串是合法值（= 按场景走），校验时要认，不能判非法
    emptyMeans: 'auto',
  },
  {
    id: 'llm.maxTokens',
    group: 'chat',
    type: 'number',
    label: '单次输出上限（token）',
    hint: '太小会被思考吃光，正文就空了',
    min: 64,
    max: 8000,
    int: true,
  },
  {
    id: 'llm.contextWindow',
    group: 'chat',
    type: 'number',
    label: '模型上下文窗口（token）',
    hint: '自动压缩旧历史/工具结果的预算；超过就裁旧留新，保住最近对话和人格底线。不是目标输出长度，默认 32000 是保守值，可按实际模型调大',
    min: 1024,
    max: 2_000_000,
    int: true,
  },
  {
    id: 'llm.timeoutMs',
    group: 'chat',
    type: 'number',
    label: '模型超时（毫秒）',
    hint: '超时会重试一次；还是超时就走下面「本机模型」兜底（不会用模板句糊弄）',
    min: 2000,
    max: 120_000,
    int: true,
  },
  {
    id: 'presence.enabled',
    group: 'chat',
    type: 'bool',
    label: '像人一样（会下线/走开/睡着）',
    hint: '开：夜里 4–8 点睡着，白天每隔 45–90 分钟随机走开 5–25 分钟；只压自然搭话，@ 她/点名照样回。想立刻看一眼效果，去面板点「像人一样」按钮（演示 30 秒）',
  },
  {
    id: 'intent.cooldownSec',
    group: 'chat',
    type: 'number',
    label: '插话冷却（秒）',
    hint: '同一个人说完话后，多久内不再主动插话；0=关掉这条冷却。主人和正在跟她连续对话的人已豁免，它只压「别人在聊、她还没参与」时的硬搭话',
    min: 0,
    max: 600,
    int: true,
  },
  {
    id: 'llm.local.chatEnabled',
    group: 'chat',
    type: 'bool',
    label: '聊天兜底（本机）',
    hint: '云端没余额 / 超时 / 空回复时，换本机 Ollama 接一句；关掉就只沉默或如实报错。打游戏/全屏/手动暂停时自动跳过，不抢显卡',
  },
  {
    id: 'llm.local.drawEnabled',
    group: 'chat',
    type: 'bool',
    label: '画图辅助（本机）',
    hint: '画图提示词导演、学习蒸馏、画完自检走本机模型；关掉这些就只走云端',
  },
  {
    id: 'llm.local.baseUrl',
    group: 'chat',
    type: 'string',
    label: '本机模型地址',
    hint: '只填 http://127.0.0.1:11434 就行（自动走 Ollama 原生口 /api/chat，thinking 模型也能出正文）；写 /v1 会退回 OpenAI 兼容口',
    maxLen: 200,
  },
  {
    id: 'llm.local.model',
    group: 'chat',
    type: 'string',
    dynamicOptions: 'ollama',
    label: '本机模型名',
    hint: '面板下拉会列出本机已装模型（自动识别）；留空则本机兜底不可用',
    maxLen: 200,
  },
  {
    id: 'llm.local.timeoutMs',
    group: 'chat',
    type: 'number',
    label: '本机模型超时（毫秒）',
    hint: '本机模型比云端慢，默认 60 秒',
    min: 3000,
    max: 300_000,
    int: true,
  },
  {
    id: 'llm.local.personaPreset',
    group: 'chat',
    type: 'enum',
    label: '本机模型人设（女性，可选性格）',
    options: ['natural', 'gentle', 'lively', 'tsundere', 'cool', 'clingy'],
    optionLabels: {
      natural: '自然·大肥鱼（默认）',
      gentle: '温柔体贴',
      lively: '元气活泼',
      tsundere: '傲娇嘴硬',
      cool: '高冷知性',
      clingy: '软萌粘人',
    },
    hint: '只在云端没接上、本机 Ollama 兜底聊天时用：她以女性角色大肥鱼本人接话（不是助手），选一种性格；画图导演/人格蒸馏/自检等本地辅助任务不套聊天性格。',
  },
  {
    id: 'voice.enabled',
    group: 'voice',
    type: 'bool',
    label: '语音条总开关',
    hint: '关掉之后只发文字，不再合成语音',
  },
  {
    id: 'voice.mode',
    group: 'voice',
    type: 'enum',
    label: '什么时候出声',
    hint: 'never = 不发；asked = 被要求才发；sometimes = 按概率自己愿意发',
    options: ['never', 'asked', 'sometimes'],
    optionLabels: {
      never: 'never · 从不主动出声',
      asked: 'asked · 被要求才出声',
      sometimes: 'sometimes · 偶尔主动',
    },
  },
  {
    id: 'voice.chance',
    group: 'voice',
    type: 'number',
    label: '愿意出声的概率',
    hint: 'sometimes 模式下，她愿意发的比例（0~1）',
    min: 0,
    max: 1,
  },
  {
    id: 'scope.enforce',
    group: 'channel',
    type: 'bool',
    label: '只理名单里的人',
    hint: '关掉等于回到谁都能触发，只建议调试时开',
  },
  {
    id: 'promise.maxOpen',
    group: 'chat',
    type: 'number',
    label: '最多同时挂几件承诺',
    hint: '再多就不许她答应新的事',
    min: 0,
    max: 1000,
    int: true,
  },
  {
    id: 'promise.overdueDays',
    group: 'chat',
    type: 'number',
    label: '承诺逾期几天算跳票',
    hint: '过了这么多天没兑现，会在日志里记一笔',
    min: 1,
    max: 30,
    int: true,
  },

  /* ---------------- 记忆 ---------------- */
  {
    id: 'memory.maxItems',
    group: 'memory',
    type: 'number',
    label: '记忆条数上限',
    hint: '到上限后按加权分淘汰到 1100（留 100 缓冲）',
    min: 100,
    max: 20_000,
    int: true,
  },
  {
    id: 'memory.baseHalfLifeDays',
    group: 'memory',
    type: 'number',
    label: '普通记忆半衰（天）',
    hint: '被用到的会重置半衰；不动它会慢慢变淡',
    min: 1,
    max: 365,
    int: true,
  },
  {
    id: 'memory.dormantAfterDays',
    group: 'memory',
    type: 'number',
    label: '多少天不用算休眠',
    hint: '休眠不等于删除，还能被关键词捞回来',
    min: 7,
    max: 3650,
    int: true,
  },
  {
    id: 'memory.pruneTo',
    group: 'memory',
    type: 'number',
    label: '清扫后降到多少条',
    hint: '超上限时按加权分淘汰到这个数（默认比上限少 100）',
    min: 50,
    max: 20_000,
    int: true,
  },
  {
    id: 'memory.emotionHalfLifeDays',
    group: 'memory',
    type: 'number',
    label: '情绪记忆半衰（天）',
    hint: '带情绪的记忆比普通记忆衰得快',
    min: 1,
    max: 365,
    int: true,
  },
  {
    id: 'mood.baseline',
    group: 'memory',
    type: 'number',
    label: '情绪基线',
    hint: '七维都会慢慢回到这条线；太高她会一直亢奋',
    min: 0,
    max: 1,
  },
  {
    id: 'mood.eventCap',
    group: 'memory',
    type: 'number',
    label: '单次事件最大变化',
    hint: '一句话最多把情绪推这么多，防止一句话把人推满',
    min: 0.01,
    max: 1,
  },

  /* ---------------- 人设 ---------------- */
  {
    id: 'persona.base',
    group: 'persona',
    type: 'text',
    label: '基础人设',
    hint: '留空 = 内置「大肥鱼」底座；写了就顶掉内置内核，底线段仍强制生效',
    maxLen: 4000,
  },
  {
    id: 'persona.maxChars',
    group: 'persona',
    type: 'number',
    label: '人设字数上限',
    hint: '超出会按优先级裁；硬底线不参与裁剪',
    min: 400,
    max: 20_000,
    int: true,
  },
  {
    id: 'persona.traitsDurableMax',
    group: 'persona',
    type: 'number',
    label: '已固化性格上限',
    hint: '面板进度条的分母就是这个',
    min: 1,
    max: 60,
    int: true,
  },
  {
    id: 'persona.floorReserve',
    group: 'persona',
    type: 'number',
    label: '底线段预留字数',
    hint: '这段先扣出来，预算再紧也不砍',
    min: 100,
    max: 2000,
    int: true,
  },
  {
    id: 'persona.distill.enabled',
    group: 'learn',
    type: 'bool',
    label: '人格蒸馏（只出候选）',
    hint: '从最近对话蒸出「口头禅/雷区/待人原则」候选；可在面板「学习与蒸馏」点蒸一锅、采纳或不要（也支持 #人设 采纳 N 指令），模型不会自己改人设。数据在 D:/AI/大肥鱼/状态/persona-learn.json',
  },
  {
    id: 'persona.adopted',
    group: 'persona',
    type: 'list',
    label: '已采纳的说话习惯',
    hint: '最多 5 条，由面板「学习与蒸馏」点采纳或 #人设 采纳 写入；清空就回到纯内置人设',
  },
  {
    id: 'traits.minConfidence',
    group: 'persona',
    type: 'number',
    label: '性格固化最低置信',
    hint: '低于这个置信度的特征只观察，不进人设',
    min: 0,
    max: 1,
  },
  {
    id: 'traits.durableEvidence',
    group: 'persona',
    type: 'number',
    label: '固化需要几次证据',
    hint: '同一个特征被看到这么多次才转成「已固化」',
    min: 1,
    max: 20,
    int: true,
  },
  {
    id: 'traits.durableDistinctDays',
    group: 'persona',
    type: 'number',
    label: '证据至少要跨几天',
    hint: '防止一天里刷十次就固化',
    min: 1,
    max: 30,
    int: true,
  },

  /* ---------------- 语音 ---------------- */
  {
    id: 'voice.engine',
    group: 'voice',
    type: 'enum',
    label: '语音引擎',
    hint: 'local = 本机 sherpa-onnx，零外部依赖、女声 zh_CN-xiao_ya；专属音色要另训模型（后续）',
    options: ['local'],
    optionLabels: { local: '本机 sherpa-onnx（女声 xiao_ya）' },
  },
  {
    id: 'voice.speed',
    group: 'voice',
    type: 'number',
    label: '语速',
    hint: '1.0 原速；QQ 语音条别超过 1.2，快了听不清',
    min: 0.5,
    max: 2,
    step: 0.05,
  },
  {
    id: 'voice.maxChars',
    group: 'voice',
    type: 'number',
    label: '单条最多几个字',
    hint: '太长合成慢、语音条也难听；默认 120',
    min: 20,
    max: 500,
    int: true,
  },

  /* ---------------- 通道 ---------------- */
  {
    id: 'transport.qq.url',
    group: 'channel',
    type: 'string',
    label: 'QQ 连接地址',
    hint: 'NapCat 的 WebSocket 地址，例如 ws://127.0.0.1:3001',
    maxLen: 200,
  },
  {
    id: 'transport.qq.accessToken',
    group: 'channel',
    type: 'string',
    label: 'QQ access token',
    hint: '读取时一律遮住；留空表示不改动',
    maxLen: 200,
    secret: true,
  },
  {
    id: 'transport.qq.selfId',
    group: 'channel',
    type: 'string',
    label: '自己的 QQ 号',
    hint: '用来判断哪条消息是自己发的，避免自问自答',
    maxLen: 20,
  },
  {
    id: 'transport.qq.reconnectMs',
    group: 'channel',
    type: 'number',
    label: '重连间隔（毫秒）',
    hint: '断线后等这么久再试；太短会把 NapCat 打满',
    min: 1000,
    max: 600_000,
    int: true,
  },
  {
    id: 'transport.qq.heartbeatMs',
    group: 'channel',
    type: 'number',
    label: '心跳间隔（毫秒）',
    hint: '多久探一次活；太长断线发现得慢，太短费流量',
    min: 1000,
    max: 600_000,
    int: true,
  },
  {
    id: 'transport.telegram.token',
    group: 'channel',
    type: 'string',
    label: 'Telegram bot token',
    hint: 'BotFather 给的 token；读取时一律遮住，留空表示不改动。填了就会自动开始长轮询',
    maxLen: 200,
    secret: true,
  },
  {
    id: 'transport.telegram.enabled',
    group: 'channel',
    type: 'bool',
    label: 'Telegram 通道',
    hint: '关掉就不连 Telegram；token 留着不会自动连',
  },
  {
    id: 'transport.telegram.owners',
    group: 'channel',
    type: 'list',
    label: 'Telegram 主人 id',
    hint: '一行一个 Telegram 用户 id（不是 QQ 号）；这些人在 Telegram 里的私聊/群聊算主人对待',
    maxItems: 20,
  },
  {
    id: 'scope.groups',
    group: 'channel',
    type: 'list',
    label: '群白名单',
    hint: '一行一个群号；只有这些群里的消息会触发她',
    maxItems: 60,
    itemMaxLen: 20,
  },
  {
    id: 'scope.dmUsers',
    group: 'channel',
    type: 'list',
    label: '私聊白名单',
    hint: '一行一个 QQ 号；允许私聊她的用户',
    maxItems: 60,
    itemMaxLen: 20,
  },
  {
    id: 'roles.owners',
    group: 'channel',
    type: 'list',
    label: '主人名单',
    hint: '一行一个 QQ 号；主人的话优先级最高，也只能人填',
    maxItems: 20,
    itemMaxLen: 20,
  },
  {
    id: 'scope.dmFromFriends',
    group: 'channel',
    type: 'bool',
    label: '好友私聊放行',
    hint: '开 = QQ 好友私聊她会被允许；关 = 非好友仍然拦',
  },
  {
    id: 'stance.privateScenes',
    group: 'chat',
    type: 'list',
    label: '按私聊对待的场景',
    hint: '这些 scene 允许她私下纠正主人（默认 c2c、web）；group 默认不算私聊',
    maxItems: 5,
    itemMaxLen: 20,
  },
  {
    id: 'stance.privateGroups',
    group: 'chat',
    type: 'list',
    label: '按私聊对待的群',
    hint: '一行一个群号；填进这里的群允许纠正主人，不填的群一律按群里走',
    maxItems: 50,
    itemMaxLen: 20,
  },

  /* ---------------- 权限与审计 ---------------- */
  {
    id: 'priv.redactOutbound',
    group: 'danger',
    type: 'bool',
    label: '出站内容打码',
    hint: '日志里不落原话（密钥、手机号先遮住）',
  },
  {
    id: 'priv.auditDays',
    group: 'danger',
    type: 'number',
    label: '审计留几天',
    hint: '超过就滚动删除；改小会提前丢历史',
    min: 1,
    max: 365,
    int: true,
  },
])

/** id → 定义 */
export const BY_ID = Object.freeze(
  Object.fromEntries(SCHEMA.map((f) => [f.id, f])),
)

/** 读点路径 */
export function getPath(obj, path) {
  let cur = obj
  for (const k of String(path).split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = cur[k]
  }
  return cur
}

/** 写点路径（就地改） */
export function setPath(obj, path, value) {
  const keys = String(path).split('.')
  let cur = obj
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i]
    if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = {}
    cur = cur[k]
  }
  cur[keys[keys.length - 1]] = value
  return obj
}

/** 遮一个值：只留形状，不留内容 */
export function maskSecret(v) {
  const s = String(v ?? '')
  if (!s) return ''
  if (s.length <= 4) return '****'
  return `${s.slice(0, 2)}****${s.slice(-2)}`
}

/**
 * 校验一个值。
 *
 * @returns {{ok:boolean, value?:any, error?:string}}
 */
export function coerce(field, raw) {
  if (!field) return { ok: false, error: '没有这个设置项' }
  const type = field.type

  if (type === 'bool') {
    // 只认真正的布尔和 'true'/'false' 字符串。
    // 把 '0'、'' 当 false 会让人以为「填了没生效」。
    if (typeof raw === 'boolean') return { ok: true, value: raw }
    if (raw === 'true') return { ok: true, value: true }
    if (raw === 'false') return { ok: true, value: false }
    return { ok: false, error: `${field.label} 只能是 true / false` }
  }

  if (type === 'number') {
    const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim())
    if (!Number.isFinite(n)) return { ok: false, error: `${field.label} 不是数字` }
    if (field.int && !Number.isInteger(n)) return { ok: false, error: `${field.label} 必须是整数` }
    if (field.min != null && n < field.min) return { ok: false, error: `${field.label} 不能小于 ${field.min}` }
    if (field.max != null && n > field.max) return { ok: false, error: `${field.label} 不能大于 ${field.max}` }
    return { ok: true, value: n }
  }

  if (type === 'enum') {
    const s = String(raw ?? '').trim()
    // 空串在有的字段上是合法值（例如 effort 留空 = 按场景走），
    // 归一到它对应的界面选项再比，不然默认值自己就不合法。
    const norm = s === '' && field.emptyMeans ? field.emptyMeans : s
    if (!field.options?.includes(norm)) {
      return { ok: false, error: `${field.label} 只能是 ${(field.options ?? []).join(' / ')}` }
    }
    return { ok: true, value: norm }
  }

  // 列表：字符串按逗号/换行/顿号拆，也接受真数组。
  if (type === 'list') {
    // 有些列表存的是对象（动漫档 {name,strength}），先摊成「文件名@强度」再统一拆。
    const asText = (x) => (x && typeof x === 'object'
      ? `${x.name ?? ''}@${x.strength ?? 1}`
      : String(x ?? '').trim())
    const arr = Array.isArray(raw)
      ? raw.map(asText)
      : String(raw ?? '').split(/[,\n，、]/).map((x) => x.trim())
    const list = arr.filter(Boolean)
    const maxItems = field.maxItems ?? 60
    if (list.length > maxItems) return { ok: false, error: `${field.label} 最多 ${maxItems} 条` }
    // 有些列表项的每条是 {name, strength}（动漫档额外 LoRA）：界面上一行一条
    // 「文件名@强度」，这里再拆回对象 —— 以前直接 join 成 "[object Object]"，
    // 存回去就把配置写坏了。
    if (field.itemsAreLoras) {
      const out = []
      for (const line of list) {
        const at = line.lastIndexOf('@')
        const tail = at > 0 ? line.slice(at + 1) : ''
        const hasStrength = at > 0 && /^\d+(?:\.\d+)?$/.test(tail)
        const name = (hasStrength ? line.slice(0, at) : line).trim()
        if (!name) return { ok: false, error: `${field.label} 缺文件名：${line}` }
        if (!/\.(safetensors|pt|ckpt|bin)$/i.test(name)) {
          return { ok: false, error: `${field.label} 要带扩展名（.safetensors）：${line}` }
        }
        const strength = hasStrength ? Number(tail) : 1
        if (!Number.isFinite(strength) || strength < 0 || strength > 2) {
          return { ok: false, error: `${field.label} 强度要 0~2：${line}` }
        }
        out.push({ name, strength })
      }
      return { ok: true, value: out }
    }
    const itemMax = field.itemMaxLen ?? 200
    if (list.some((x) => x.length > itemMax)) return { ok: false, error: `${field.label} 单条最多 ${itemMax} 字` }
    return { ok: true, value: list }
  }

  // 自动 LoRA 规则：一行一条 `说法=>文件名@强度`（也接受已解析的数组）。
  if (type === 'rules') {
    if (Array.isArray(raw)) {
      const out = []
      for (const r of raw) {
        const lora = r?.lora ?? r?.name
        if (!r || typeof r.when !== 'string' || typeof lora !== 'string') {
          return { ok: false, error: `${field.label} 规则项缺 when/lora` }
        }
        const s = Number(r.strength ?? 0.5)
        if (!Number.isFinite(s) || s < 0 || s > 2) return { ok: false, error: `${field.label} 强度要 0~2` }
        out.push({ when: r.when, lora, strength: s })
      }
      return { ok: true, value: out }
    }
    const lines = String(raw ?? '').split('\n').map((x) => x.trim()).filter(Boolean)
    if (lines.length > 30) return { ok: false, error: `${field.label} 最多 30 条` }
    const rules = []
    for (const line of lines) {
      const m = /^(.+?)=>(.+?)(?:@([\d.]+))?$/.exec(line)
      if (!m) return { ok: false, error: `${field.label} 这行格式不对（要 说法=>文件名@强度）：${line}` }
      const strength = m[3] == null ? 0.5 : Number(m[3])
      if (!Number.isFinite(strength) || strength < 0 || strength > 2) {
        return { ok: false, error: `${field.label} 强度要 0~2：${line}` }
      }
      rules.push({ when: m[1].trim(), lora: m[2].trim(), strength })
    }
    return { ok: true, value: rules }
  }

  // 单条 LoRA：`文件名@强度`，也接受已解析的 {name, strength}（动漫风格条用）。
  if (type === 'lora') {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const name = String(raw.name ?? '').trim()
      const strength = Number(raw.strength ?? 1)
      if (!name) return { ok: false, error: `${field.label} 缺文件名` }
      if (!/\.(safetensors|pt|ckpt|bin)$/i.test(name)) {
        return { ok: false, error: `${field.label} 要带扩展名（.safetensors）` }
      }
      if (name.length > (field.maxLen ?? 200)) return { ok: false, error: `${field.label} 文件名太长` }
      if (!Number.isFinite(strength) || strength < 0 || strength > 2) {
        return { ok: false, error: `${field.label} 强度要 0~2` }
      }
      return { ok: true, value: { name, strength } }
    }
    const s = String(raw ?? '').trim()
    if (!s) return { ok: false, error: `${field.label} 不能为空（要 文件名@强度）` }
    // 从右往左找「@数字」段：文件名里可能带 @（例如 Flat_anime_Krea_@.safetensors），
    // 所以不能简单 split('@')。
    const at = s.lastIndexOf('@')
    const tail = at > 0 ? s.slice(at + 1) : ''
    const hasStrength = at > 0 && /^\d+(?:\.\d+)?$/.test(tail)
    const name = (hasStrength ? s.slice(0, at) : s).trim()
    if (!name || name === '@') return { ok: false, error: `${field.label} 缺文件名` }
    if (!/\.(safetensors|pt|ckpt|bin)$/i.test(name)) {
      return { ok: false, error: `${field.label} 要带扩展名（.safetensors）` }
    }
    if (name.length > (field.maxLen ?? 200)) return { ok: false, error: `${field.label} 文件名太长` }
    const strength = hasStrength ? Number(tail) : 1
    if (!Number.isFinite(strength) || strength < 0 || strength > 2) {
      return { ok: false, error: `${field.label} 强度要 0~2` }
    }
    return { ok: true, value: { name, strength } }
  }

  // 分支→工作流映射：一行一条 `分支=>相对路径`（也接受已解析的对象）。
  if (type === 'map') {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { ok: true, value: raw }
    const lines = String(raw ?? '').split('\n').map((x) => x.trim()).filter(Boolean)
    if (lines.length > 20) return { ok: false, error: `${field.label} 最多 20 条` }
    const map = {}
    for (const line of lines) {
      const i = line.indexOf('=>')
      if (i < 1) return { ok: false, error: `${field.label} 这行格式不对（要 分支=>路径）：${line}` }
      map[line.slice(0, i).trim()] = line.slice(i + 2).trim()
    }
    return { ok: true, value: map }
  }

  // string / text
  const s = String(raw ?? '')
  if (field.maxLen != null && s.length > field.maxLen) {
    return { ok: false, error: `${field.label} 最多 ${field.maxLen} 字` }
  }
  return { ok: true, value: s }
}

/**
 * 校验一整批改动。
 *
 * 三条：
 *   1 不认识的 id 一律拒，不许「反正先存着」
 *   2 secret 字段收到遮过的值（含 ****）就当没改 —— 否则会把遮罩串存进去
 *   3 任何一项不合法整批拒，不做部分保存
 *      部分保存的结果是「一半改了另一半没改」，比全拒难查得多
 *
 * @param {object} patch  {id: value}
 * @returns {{ok:boolean, patch?:object, clean?:object, errors?:{id:string,error:string}[]}}
 */
export function validate(patch = {}) {
  const errors = []
  const clean = {}
  const ids = Object.keys(patch ?? {})

  if (!ids.length) return { ok: false, errors: [{ id: '', error: '没有要改的东西' }] }

  for (const id of ids) {
    const field = BY_ID[id]
    if (!field) {
      errors.push({ id, error: `不认识的设置项：${id}` })
      continue
    }
    const raw = patch[id]
    // 密钥：收到遮罩或空串，视为「不改」
    if (field.secret && (raw === '' || String(raw ?? '').includes('****'))) continue

    const c = coerce(field, raw)
    if (!c.ok) {
      errors.push({ id, error: c.error })
      continue
    }
    clean[id] = c.value
  }

  if (errors.length) return { ok: false, errors }
  if (!Object.keys(clean).length) {
    return { ok: false, errors: [{ id: '', error: '这一批全是「不修改」，没有真正要存的' }] }
  }
  return { ok: true, clean }
}

/**
 * 从当前配置生成「界面要显示的形状」。
 *
 * 每项：{id, group, type, label, hint, value, defaultValue, secret?, options?, min, max}
 * secret 的 value 是遮过的 —— 密钥不为了显示而进浏览器。
 *
 * @param {object} cfg
 */
export function describe(cfg = {}) {
  return SCHEMA.map((f) => {
    const raw = getPath(cfg, f.id)
    const def = getPath(DEFAULTS, f.id)
    let value = f.secret ? maskSecret(raw) : raw === undefined ? def : raw
    let defaultValue = f.secret ? '' : def
    // 复合值（列表/规则/映射）在界面上是文本，统一序列化成可编辑的行。
    const show = (x) => {
      if (f.type === 'list' && Array.isArray(x)) {
        if (f.itemsAreLoras) {
          return x
            .map((v) =>
              v && typeof v === 'object'
                ? `${v.name ?? ''}${v.strength != null ? `@${v.strength}` : ''}`
                : String(v ?? ''),
            )
            .join('\n')
        }
        return x.join('\n')
      }
      if (f.type === 'rules' && Array.isArray(x)) {
        return x.map((r) => `${r.when}=>${r.lora ?? r.name}@${r.strength}`).join('\n')
      }
      if (f.type === 'map' && x && typeof x === 'object') {
        return Object.entries(x).map(([k, v]) => `${k}=>${v}`).join('\n')
      }
      if (f.type === 'lora' && x && typeof x === 'object') {
        return x.name ? `${x.name}@${x.strength ?? 1}` : ''
      }
      return x
    }
    value = show(value)
    defaultValue = show(defaultValue)
    // 空串在界面上没法选，显示成 auto；存盘时再转回去（见 toPatch）
    if (f.id === 'llm.reasoningEffort') {
      if (value === '' || value == null) value = 'auto'
      if (defaultValue === '' || defaultValue == null) defaultValue = 'auto'
    }
    return {
      id: f.id,
      group: f.group,
      type: f.type,
      label: f.label,
      hint: f.hint,
      value,
      defaultValue,
      ...(f.secret ? { secret: true } : {}),
      ...(f.options ? { options: f.options } : {}),
      ...(f.optionLabels ? { optionLabels: f.optionLabels } : {}),
      ...(f.min != null ? { min: f.min } : {}),
      ...(f.max != null ? { max: f.max } : {}),
      ...(f.step != null ? { step: f.step } : {}),
    }
  })
}

/** 按分组整理（界面直接用） */
export function grouped(cfg = {}) {
  const items = describe(cfg)
  return GROUPS.map((g) => ({
    ...g,
    items: items.filter((x) => x.group === g.id),
  }))
}

/** 把校验过的 clean 摊成可写配置的补丁对象 */
export function toPatch(clean = {}) {
  const out = {}
  for (const [id, v] of Object.entries(clean)) {
    // auto 是界面的说法，存盘要变成空串（effort.js 认空串 = 按场景走）。
    // 直接把 'auto' 存进去会让 resolveEffort 报「不认识的 effort」——
    // 界面上却能选，等于埋了个点了就炸的按钮。
    if (id === 'llm.reasoningEffort' && v === 'auto') {
      setPath(out, id, '')
      continue
    }
    setPath(out, id, v)
  }
  return out
}

/** 自检 */
export function selfTest() {
  const cases = []

  // 清单自洽
  {
    const noHint = SCHEMA.filter((f) => !f.hint || f.hint.length < 4).map((f) => f.id)
    cases.push({ name: '每个字段都有说明（不能只给个输入框）', pass: noHint.length === 0, got: noHint.join(',') })

    const badType = SCHEMA.filter((f) => !TYPES.includes(f.type)).map((f) => f.id)
    cases.push({ name: '每个字段类型合法', pass: badType.length === 0, got: badType.join(',') })

    const enumNoOpts = SCHEMA.filter((f) => f.type === 'enum' && (!f.options || !f.options.length)).map((f) => f.id)
    cases.push({ name: '枚举字段都给了候选', pass: enumNoOpts.length === 0, got: enumNoOpts.join(',') })

    const dup = SCHEMA.map((f) => f.id).filter((x, i, a) => a.indexOf(x) !== i)
    cases.push({ name: 'id 没有重复', pass: dup.length === 0, got: dup.join(',') })

    const noGroup = SCHEMA.filter((f) => !GROUPS.some((g) => g.id === f.group)).map((f) => f.id)
    cases.push({ name: '每个字段都归了组', pass: noGroup.length === 0, got: noGroup.join(',') })

    // 默认值必须自身合法，否则一打开界面就有红字
    const badDef = []
    for (const f of SCHEMA) {
      const d = getPath(DEFAULTS, f.id)
      if (d === undefined) {
        badDef.push(`${f.id}(无默认)`)
        continue
      }
      const c = coerce(f, d)
      if (!c.ok) badDef.push(`${f.id}(${c.error})`)
    }
    cases.push({ name: '每个字段的默认值本身合法', pass: badDef.length === 0, got: badDef.join('|') })

    // 每个分组至少一项，否则界面上是空卡片
    const emptyGroup = GROUPS.filter((g) => !SCHEMA.some((f) => f.group === g.id)).map((g) => g.id)
    cases.push({ name: '没有空分组', pass: emptyGroup.length === 0, got: emptyGroup.join(',') })
  }

  // 校验：数字边界
  {
    const f = BY_ID['draw.loras.maxTotal']
    cases.push({ name: '数字超上限被拒', pass: coerce(f, 99).ok === false })
    cases.push({ name: '数字低于下限被拒', pass: coerce(f, 0.01).ok === false })
    cases.push({ name: '小数可用', pass: coerce(f, 2.5).ok === true })
    cases.push({ name: '不是数字被拒', pass: coerce(f, '很多').ok === false })

    const i = BY_ID['persona.maxChars']
    cases.push({ name: '整数字段拒小数', pass: coerce(i, 1.5).ok === false })
    cases.push({ name: '整数能被字符串形式接受', pass: coerce(i, '2000').ok === true })
  }

  // 校验：单条 LoRA（动漫风格条）
  {
    const f = BY_ID['draw.animeStyleLora']
    const a = coerce(f, 'krea2-masterpieces-v51.safetensors@1.5')
    cases.push({
      name: 'LoRA 设置项认 文件名@强度',
      pass: a.ok && a.value.name === 'krea2-masterpieces-v51.safetensors' && a.value.strength === 1.5,
      got: JSON.stringify(a.value ?? a.error),
    })
    const b = coerce(f, 'Flat_anime_Krea_@.safetensors@0.6')
    cases.push({
      name: '文件名里带 @ 也能解析（从右往左取强度）',
      pass: b.ok && b.value.name === 'Flat_anime_Krea_@.safetensors' && b.value.strength === 0.6,
      got: JSON.stringify(b.value ?? b.error),
    })
    cases.push({ name: 'LoRA 不带扩展名被拒', pass: coerce(f, 'abc@1').ok === false })
    cases.push({ name: 'LoRA 强度越界被拒', pass: coerce(f, 'abc.safetensors@3').ok === false })
  }

  // 校验：布尔
  {
    const f = BY_ID['draw.enabled']
    cases.push({ name: '布尔认 true/false 字符串', pass: coerce(f, 'true').value === true && coerce(f, 'false').value === false })
    // '0' / '' 不许当 false —— 那会让「填了没生效」无从分辨
    cases.push({ name: "布尔不把 '0' 当假", pass: coerce(f, '0').ok === false })
    cases.push({ name: "布尔不把空串当假", pass: coerce(f, '').ok === false })
  }

  // 校验：枚举
  {
    const f = BY_ID['llm.reasoningEffort']
    cases.push({ name: '枚举认合法值', pass: coerce(f, 'high').ok === true })
    cases.push({ name: '枚举拒 medium（宿主没这档）', pass: coerce(f, 'medium').ok === false })
  }

  // 校验：批量
  {
    const bad = validate({ 'no.such': 1 })
    cases.push({ name: '不认识的设置项被拒', pass: bad.ok === false && /不认识/.test(bad.errors[0].error) })

    const ok = validate({ 'draw.loras.max': 4 })
    cases.push({ name: '合法项能过', pass: ok.ok === true && ok.clean['draw.loras.max'] === 4 })

    // 一项不合法整批拒
    const mixed = validate({ 'draw.loras.max': 4, 'draw.loras.maxTotal': 999 })
    cases.push({ name: '一项不合法整批拒（不做部分保存）', pass: mixed.ok === false })

    // 密钥遮罩当没改
    const masked = validate({ 'transport.qq.accessToken': 'ab****yz' })
    cases.push({ name: '密钥收到遮罩视为不改', pass: masked.ok === false && /不修改/.test(masked.errors[0].error) })
    const emptySecret = validate({ 'transport.qq.accessToken': '' })
    cases.push({ name: '密钥收到空串视为不改', pass: emptySecret.ok === false })

    const realSecret = validate({ 'transport.qq.accessToken': 'new-token-123' })
    cases.push({ name: '密钥收到真值才会改', pass: realSecret.ok === true && realSecret.clean['transport.qq.accessToken'] === 'new-token-123' })

    const none = validate({})
    cases.push({ name: '空补丁被拒', pass: none.ok === false })
  }

  // describe：密钥必须遮
  {
    const cfg = { transport: { qq: { accessToken: 'super-secret-token' } }, draw: { loras: { max: 5 } } }
    const list = describe(cfg)
    const tok = list.find((x) => x.id === 'transport.qq.accessToken')
    cases.push({ name: '密钥在 describe 里是遮的', pass: !String(tok.value).includes('super-secret'), got: tok.value })
    const max = list.find((x) => x.id === 'draw.loras.max')
    cases.push({ name: '普通字段给的是当前值', pass: max.value === 5, got: String(max.value) })
    const missing = list.find((x) => x.id === 'memory.maxItems')
    cases.push({ name: '配置里没写的字段回落到默认值', pass: missing.value === DEFAULTS.memory.maxItems, got: String(missing.value) })
    // 2026-12-08 主人要「下拉能切」：枚举字段把中文标签一起下发，客户端照着渲染 select
    const anime = list.find((x) => x.id === 'draw.animeModel')
    const branch = list.find((x) => x.id === 'draw.branch')
    cases.push({
      name: '枚举字段带 optionLabels（下拉显示中文）',
      pass:
        anime?.type === 'enum' &&
        anime?.optionLabels?.redmix === 'redmix · RedMix + 风格条（默认）' &&
        branch?.optionLabels?.fast === 'fast · 4 步快跑',
      got: JSON.stringify(anime?.optionLabels ?? null),
    })
    // 每个枚举字段的候选都要有对应标签，否则界面会出现英文裸值
    const noLabel = SCHEMA.filter((f) => f.type === 'enum' && f.options?.some((o) => !f.optionLabels?.[o])).map((f) => f.id)
    cases.push({ name: '每个枚举候选都有中文标签', pass: noLabel.length === 0, got: noLabel.join(',') })
  }

  // 点路径
  {
    const o = {}
    setPath(o, 'a.b.c', 1)
    cases.push({ name: 'setPath 能建深层路径', pass: getPath(o, 'a.b.c') === 1 })
    cases.push({ name: 'getPath 找不到回 undefined', pass: getPath({}, 'x.y') === undefined })
  }

  // grouped
  {
    const g = grouped({})
    cases.push({ name: 'grouped 给出所有分组', pass: g.length === GROUPS.length })
    const total = g.reduce((n, x) => n + x.items.length, 0)
    cases.push({ name: 'grouped 不漏字段', pass: total === SCHEMA.length, got: `${total}/${SCHEMA.length}` })
  }

  // toPatch
  {
    const p = toPatch({ 'draw.loras.max': 4 })
    cases.push({ name: 'toPatch 摊成嵌套对象', pass: p.draw?.loras?.max === 4, got: JSON.stringify(p) })
  }

  return { ok: cases.every((c) => c.pass), cases, count: SCHEMA.length }
}
