/**
 * 底模表：本机 7 个底模的「定位 / 参数 / 耗时 / 最搭 LoRA / 一句话结论」。
 *
 * 为什么要单列一张表：
 *   MOSS_MODELS 只管「别名 → 文件名」，`#底模` 文本也只列名字。
 *   主人要的是「什么时候用哪个、参数怎么给、跑多久」，这属于经验，不是代码常量。
 *   数据放这里，渲染复用 `capability/lora-card.js` 的 HTML/截图/裁剪管线。
 *
 * 口径：参数是**实测能出好图**的那组；耗时是实测区间（本机 5060 Ti 16G + 1536x2048 档）。
 * 新增底模：在 MOSS_MODELS 加别名，再在这里补一行；`#底模 表` 自动带上。
 */
import { MOSS_MODELS } from './moss.js'

/** 每个底模的经验条目。key 与 MOSS_MODELS 的别名一致，另有 sdxl 独立项。 */
export const MODEL_NOTES = Object.freeze([

  // ---- Krea2（插件默认引擎；2026-12-09 全压测实测，832x1216/8 步）----
  {
    key: 'krea2redmixfp8',
    name: 'Krea2 · RedMix 3.0 (fp8)',
    arch: 'K2',
    role: '写实默认（当前引擎）',
    tag: '默认',
    params: '8 步 euler / beta / cfg 1 + MysticXXX_KREA2_v4@0.7 + 默认 LoRA 组',
    speed: '48s（832x1216）· 2K ≈55-70s',
    loras: 'MysticXXX_KREA2_v4 0.7 + 写实细节条 1.0（模板锁）',
    verdict: '细节最"实"、肤色偏暖；日常出图默认用它',
  },
  {
    key: 'krea2redmixnvfp4',
    name: 'Krea2 · RedMix 3.0 (nvfp4)',
    arch: 'K2',
    role: '显存友好 / 快速档',
    tag: '备选',
    params: '同上（4 步更省时间）',
    speed: '29s（832x1216）',
    loras: '同 fp8（少量 lora 在 nvfp4 上拉不动）',
    verdict: '比 fp8 略软、略平，显存省一半；批量/赶时间用',
  },
  {
    key: 'krea2musev4fp8',
    name: 'Krea2 · Muse V4 (fp8)',
    arch: 'K2',
    role: '观感/皮肤更好',
    tag: '备选',
    params: '8 步 euler / beta / cfg 1 + MysticXXX_KREA2_v4@0.7',
    speed: '32s（832x1216）',
    loras: '同默认组',
    verdict: '同一提示词下皮肤更干净、塑料感更少、脸更"贵"；质感优先选它',
  },
  {
    key: 'krea2musev4nvfp4',
    name: 'Krea2 · Muse V4 (nvfp4)',
    arch: 'K2',
    role: '观感 + 省显存',
    tag: '备选',
    params: '同上',
    speed: '27s（832x1216）',
    loras: '同默认组',
    verdict: 'Muse 观感的省显存版，性价比最高的一档',
  },
  {
    key: 'krea2turboanime',
    name: 'Krea2 · Turbo Anime',
    arch: 'K2',
    role: '动漫专用（dedicated 分支）',
    tag: '动漫备选',
    params: '默认：8 + 8 步 cfg 1；快出：8 步 + 1.5× 放大（animeFast 模板）',
    speed: '≈60s；快出「动漫快出」≈37s（1536x2048 实测 2026-12-09）',
    loras: 'krea2-masterpieces-v51 1.0（走模板槽位）',
    verdict: '动漫默认就走这条（60s）；要快就说「动漫快出」→ 37s 平涂版（手掌细节略糙，出图后检查手）',
  },
  {
    key: 'krea2anime',
    name: 'Krea2 · 动漫（半写实）',
    arch: 'K2',
    role: '动漫 / 国风（默认路线）',
    tag: '备选',
    params: '4 步 euler / simple / cfg 1（说「动漫/国风」自动切）',
    speed: '37-41s',
    loras: 'krea2-masterpieces-v51 1.0（动漫默认）+ 国风 LoRA 0.8',
    verdict: '37-41s 快、半写实；说「用 RedMix 画动漫」才走这条，要纯二次元用 MOSS SFT',
  },
  {
    key: 'dirty',
    name: 'Dirty-MossV2',
    arch: 'MOSS',
    role: '写实默认',
    tag: '默认',
    params: '细档 25 步 heunpp2 / linear_quadratic / cfg 2.5（快档 8 步 DMD2）',
    speed: '细档 ≈60-66s · 快档 ≈10-15s',
    loras: 'MOSSRealisticSnapshotV1 1.0 + moss_pussy 0.6',
    verdict: '皮肤毛孔、发丝最细；写实第一选择',
  },
  {
    key: 'sft',
    name: 'OneObsession-MOSS-SFT',
    arch: 'MOSS',
    role: '动漫 / 二次元',
    tag: 'MOSS 动漫默认',
    params: '30 步 er_sde / beta / cfg 3（官方推荐，12 步会出颗粒）',
    speed: '≈100-150s',
    loras: 'RDA base 1.0 + krea2-masterpieces 1.0 + moss_pussy 0.6',
    verdict: '纯二次元最稳；比 MiaoMiao 干净，不加标题字',
  },
  {
    key: 'base',
    name: 'OneObsession-MOSS-BASE',
    arch: 'MOSS',
    role: '自由 / 风格底',
    tag: '备选',
    params: '25 步 euler / simple / cfg 2.5',
    speed: '≈100-160s',
    loras: 'RDA 系 + 动漫风 lora 0.8',
    verdict: '偏写实；要二次元得靠 LoRA 拉，适合做风格试验',
  },
  {
    key: 'miao',
    name: 'MiaoMiao Harem 1.1',
    arch: 'MOSS',
    role: '动漫（备选）',
    tag: '备选',
    params: '细档 25 步 er_sde / simple / cfg 2.5',
    speed: '≈120-190s',
    loras: '同 MOSS 动漫组',
    verdict: '脸更甜但会自作主张加日式标题字，出图后要检查',
  },
  {
    key: 'jib',
    name: 'JibMix-MossV2 (fp8)',
    arch: 'MOSS',
    role: '熟龄 / 御姐',
    tag: '熟龄',
    params: '25 步 er_sde / beta / cfg 3.5',
    speed: '≈65-130s',
    loras: 'MOSSRealisticSnapshotV1 1.0',
    verdict: '实测出 28-30 岁感；要少女别用（选 dirty）',
  },
  {
    key: 'jibbf',
    name: 'JibMix-MossV2 (bf16)',
    arch: 'MOSS',
    role: '熟龄（画质更好）',
    tag: '熟龄',
    params: '同 fp8（25 步 er_sde / beta / cfg 3.5）',
    speed: '≈85-135s',
    loras: '同 fp8',
    verdict: '和 fp8 同一张脸，细节略好、慢一点；显存紧用 fp8',
  },
  {
    key: 'yogi',
    file: 'Realism By Stable Yogi Moss V2.0 INT8-ConvRot C92.safetensors（SDXL 模板）',
    name: 'Realism-By-Stable-Yogi V2.0',
    arch: 'SDXL',
    role: '熟龄 / 写实（另一支线）',
    tag: '熟龄',
    params: '30 步 dpmpp_2m / karras / cfg 7 + dmd2 LoRA',
    speed: '≈30-50s',
    loras: 'moss_pussy_lora_v3.0_8steps_dmd2_only 1.0',
    verdict: '30 岁左右；SDXL 支线，参数和 MOSS 完全不同，必须带 dmd2',
  },
  // ---- Qwen-Image 2.1 Turbo（第三引擎；2026-12-11 19:0x 真跑 26.1s / 2048x1152 实测）----
  {
    key: 'qwen21turbo',
    file: 'qwen_image_2.1_turbo_int8_convrot.safetensors（Qwen 模板）',
    name: 'Qwen-Image 2.1 Turbo (int8)',
    arch: 'Qwen',
    role: '海报 / 带字 / 中文标题（第三引擎）',
    tag: '带字',
    params: '9 步 euler / cfg 1 / ManualSigmas 9 档 / 底图 768x1152 填充',
    speed: '26.1s（2048x1152，2026-12-11 真跑）',
    loras: '模板锁（K2/MOSS 的 LoRA 条都不挂）',
    verdict: '中文标题能写对（实测「大肥鱼」四个字清晰）；写实细节不如 RedMix，只在要文字/海报时用',
  },
])

/** 卡片行：别名 → 本机文件名（MODEL_NOTES 里没有的别名不显示） */
export function modelRows() {
  return MODEL_NOTES.map((m) => ({
    ...m,
    file: m.arch === 'MOSS' ? (MOSS_MODELS[m.key] ?? '（未登记）') : m.file ?? '（引擎内置模板）',
  }))
}

/**
 * 按当前配置给每行打「当前默认」标记。
 * 为什么不能写死 tag：主人会在 K2/MOSS 之间切，表里两行都写「默认」会自相矛盾。
 */
export function decorateRows(cfg = {}) {
  const d = cfg.draw ?? {}
  const engine = String(d.engine ?? 'krea2')
  const mossModel = String(d.moss?.model ?? 'dirty')
  return modelRows().map((r) => {
    let tag = r.tag
    if (r.key === 'krea2redmixfp8') tag = engine === 'krea2' ? '当前默认' : '备选'
    else if (r.key === 'qwen21turbo') tag = engine === 'qwen' ? '当前默认' : '第三引擎'
    else if (r.key === 'dirty') tag = engine === 'moss' && mossModel === 'dirty' ? '当前默认' : 'MOSS 默认'
    else if (r.key === 'sft') tag = engine === 'moss' && mossModel === 'sft' ? '当前默认' : 'MOSS 动漫默认'
    else if (r.key === 'krea2turboanime') tag = String(d.animeModel ?? 'redmix') === 'dedicated' ? '当前动漫默认' : '动漫备选'
    else if (r.key === 'krea2anime') tag = String(d.animeModel ?? 'redmix') === 'dedicated' ? '备选' : '当前动漫默认'
    else if (typeof r.tag === 'string' && r.tag.startsWith('熟龄') && engine === 'moss' && mossModel === r.key) tag = '当前默认'
    else if (r.tag === '默认') tag = '备选'
    return { ...r, tag, active: tag === '当前默认', defaultAnime: tag === '当前动漫默认' }
  })
}

export function selfTest() {
  const cases = []
  const rows = modelRows()
  cases.push({ name: '底模表全覆盖（K2 6 个 + MOSS 6 个 + SDXL 1 个 + Qwen 1 个）', pass: rows.length === MODEL_NOTES.length && rows.length >= 10 })
  cases.push({ name: 'Qwen 行不误挂 MOSS 文件名', pass: rows.filter((r) => r.arch === 'Qwen').every((r) => /qwen_image_2\.1_turbo/.test(r.file)) })
  cases.push({ name: '每个都有参数/耗时/结论', pass: rows.every((r) => r.params && r.speed && r.verdict && r.role) })
  cases.push({ name: 'MOSS 别名都能解析到文件名', pass: rows.filter((r) => r.arch === 'MOSS').every((r) => /\.safetensors$/.test(r.file)) })
  cases.push({ name: 'K2 行不误挂 MOSS 文件名', pass: rows.filter((r) => r.arch === 'K2').every((r) => !/\.safetensors$/.test(r.file)) })
  cases.push({ name: '当前默认只有一行', pass: decorateRows({ draw: { engine: 'krea2' } }).filter((r) => r.active).length === 1 && decorateRows({ draw: { engine: 'moss', moss: { model: 'sft' } } }).filter((r) => r.active).length === 1 })
  cases.push({ name: '动漫默认跟 animeModel 走', pass: decorateRows({ draw: { animeModel: 'dedicated' } }).filter((r) => r.defaultAnime).map((r) => r.key).join() === 'krea2turboanime' && decorateRows({ draw: { animeModel: 'redmix' } }).filter((r) => r.defaultAnime).map((r) => r.key).join() === 'krea2anime' })
  return { count: cases.length, ok: cases.every((c) => c.pass), cases }
}
