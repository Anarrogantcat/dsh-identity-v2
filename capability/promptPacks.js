/**
 * 提示词技能包（Prompt Packs）
 *
 * 2026-12-10 主人拿来三份外部技能：
 *   - 鱼酥视觉工作台：取证→落位→成像→校准、六问、三视图 F/B/H 模板
 *   - 剧本资产卡：逐场拆解、母图/派生图、人物三视图、场景 16:9 空景
 *   - image-prompt-skill：字段拆解、防膨胀、平台语法、反编译
 *
 * 这些技能本质是「方法 + 词库」。对 QQ 群里的她来说，调一次模型写提示词
 * 既慢又不稳定，所以这里只收「确定性可执行」的部分：触发词 → 固定风格词 /
 * 收尾句 / 反向词。技能包可被面板「技能」页开关、改触发词、临时测试，
 * 存在 config.draw.promptPacks（用户覆盖；内置包用 builtin 标记）。
 *
 * 纯函数模块：不碰宿主、不读盘，单测直接 import。
 */

/** 内置包：只有「稳定可复现」的才进来，语义模糊的不硬编码。 */
export const BUILTIN_PACKS = Object.freeze([
  {
    id: 'yusu-tri-view',
    name: '三视图 · F/B/H（鱼酥版）',
    desc: '角色设定图：横向 3:2，左 26% 无头正面全身、中 26% 完整 180° 背面、右 48% 正面头胸特写，整板只许两处头部。',
    src: 'builtin',
    enabled: true,
    keywords: ['三视图', '设定图', '人物卡', '角色卡', '立绘三面', 'F/B/H', '转面图'],
    styleWords: '',
    suffix: '横向3:2 单张连续中性灰底，无分隔线；左26%无头正面全身（自然颈缘到鞋底）、中26%完整180°背面、右48%正面头胸特写；整板同一角色同一造型，只有中间后脑与右侧正脸两处头部',
    size: '',
    count: 1,
    negative: ['分割线', '拼贴', '多个角色', '水印', '文字'],
  },
  {
    id: 'yusu-photo',
    name: '写实摄影（鱼酥·接触印相）',
    desc: '纪实人像/写真：自然光、浅景深、真实皮肤与布料的可见质感，少用形容词堆砌。',
    src: 'builtin',
    enabled: true,
    keywords: ['摄影', '写真', '照片', '实拍', '人像照', '拍一张'],
    avoid: ['二次元', '动漫', '赛璐璐', '平涂', '插画', '漫画', 'Q版', '水彩', '粉彩', '马卡龙', '薄涂'],
    styleWords: '纪实人像摄影，自然光，浅景深，真实皮肤纹理，布料可见织纹',
    suffix: '',
    size: '',
    count: 0,
    negative: ['塑料感', '过度磨皮', 'CG感'],
  },
  {
    id: 'yusu-25d',
    name: '2.5D 半厚涂（资产卡口径）',
    desc: '游戏插画/半厚涂：硬边切明暗、亮笔扫发丝、材质分层，避免「半写实怪图」。',
    src: 'builtin',
    enabled: true,
    keywords: ['2.5D', '半厚涂', '厚涂', '游戏插画', '游戏立绘', '概念插画'],
    styleWords: '2.5D 半厚涂插画，硬边切出两档明暗，亮笔顺发束弧顶扫开，布料与金属材质分层',
    suffix: '',
    size: '',
    count: 0,
    negative: ['平涂', '赛璐璐', '照片'],
  },
  {
    id: 'yusu-cinematic',
    name: '电影感构图（八段补全）',
    desc: '「出片/电影感/海报」时补构图、光位、镜头、调色，和 cinematicPlan 互补。',
    src: 'builtin',
    enabled: true,
    keywords: ['电影感', '出片', '海报', '大片', '镜头感', '壁纸'],
    avoid: ['二次元', '动漫', '赛璐璐', '平涂', '插画', '漫画', 'Q版', '水彩', '粉彩', '马卡龙', '薄涂', '简笔'],
    styleWords: '电影级构图，宽画幅，强侧逆光，空气透视，低饱和高对比调色',
    suffix: '',
    size: '',
    count: 0,
    negative: ['平光', '儿童画', '低清'],
  },
  {
    id: 'yusu-film',
    name: '胶片质感',
    desc: '胶片/复古/怀旧：颗粒、轻漏光、暖调低饱和。',
    src: 'builtin',
    enabled: true,
    keywords: ['胶片', '复古', '怀旧', '老照片', '胶卷'],
    styleWords: '胶片摄影，细颗粒，轻微漏光，暖调低饱和，暗部偏青',
    suffix: '',
    size: '',
    count: 0,
    negative: ['数码锐化', 'HDR'],
  },
  {
    id: 'yusu-concept',
    name: '概念设定（原画）',
    desc: '机甲/世界观/概念设计：结构清楚、材质对比强、笔刷利落。',
    src: 'builtin',
    enabled: true,
    keywords: ['概念设计', '原画', '设定', '机甲', '世界观', '工业设计'],
    avoid: ['二次元', '动漫', '赛璐璐', '平涂', '插画', '漫画', 'Q版', '水彩', '粉彩', '马卡龙', '薄涂', '少女'],
    styleWords: '概念设计原画，结构线清楚，硬表面与软材质对比强，笔刷利落',
    suffix: '',
    size: '',
    count: 0,
    negative: ['糊成一团', '过度细节'],
  },
  // ---- 2026-12-11：补「七锚点」的词条包（主体→场景→光→镜头→风格→材质→质量） ----
  // 依据：Qwen-Image 提示词指南的六段结构、Vertex/阿里云镜头与光位词表、鱼酥「取证→落位」方法。
  // 每个包只补「用户没说、但这条要求确定成立」的锚点，触发词都取自然说法，避免生僻。
  {
    id: 'comp-closeup',
    name: '近景半身',
    desc: '人像近景/半身：85mm 中长焦、浅景深、眼睛合焦。',
    src: 'builtin',
    enabled: true,
    keywords: ['近景', '半身', '特写', '大头照', '上半身'],
    styleWords: '近景半身构图，85mm 中长焦，f/1.4 浅景深，焦点落在眼睛，低四分之三视角，背景柔和散景',
    suffix: '',
    size: '',
    count: 0,
    negative: ['全身', '远景', '广阔背景'],
  },
  {
    id: 'comp-wide',
    name: '大场景留白',
    desc: '远景/环境人像：极远景、广角、人物占画面很小、大量留白。',
    src: 'builtin',
    enabled: true,
    // 2026-12-11：原来裸「留白」会命中「纯白背景，留白」（用户只是要背景干净），
    // 被追加「极远景、人物身高不足画面 1/10」后画面主体全丢。只认明确的构图词。
    keywords: ['大场景', '远景', '环境人像', '空景', '空镜'],
    styleWords: '极远景，广角镜头，环境占画面90%以上，人物位于画面边缘、身高不足画面高度十分之一，大面积留白，空间纵深',
    suffix: '',
    size: '',
    count: 0,
    negative: ['近景', '脸部特写', '拥挤构图'],
  },
  {
    id: 'light-golden',
    name: '黄金时刻',
    desc: '黄昏/日落：低角度暖金侧逆光、长阴影。',
    src: 'builtin',
    enabled: true,
    keywords: ['黄昏', '日落', '夕阳', '黄金时刻', '傍晚', '落日'],
    styleWords: '黄金时刻，低角度暖金侧逆光，长阴影，暖色温，空气中有薄尘',
    suffix: '',
    size: '',
    count: 0,
    negative: ['正午顶光', '冷白平光'],
  },
  {
    id: 'light-neon',
    name: '霓虹夜景',
    desc: '夜市/雨夜/赛博夜景：多色光源、湿面反光、冷青与品红对比。',
    src: 'builtin',
    enabled: true,
    keywords: ['霓虹', '夜市', '雨夜', '赛博夜景', '夜拍', '灯牌'],
    styleWords: '霓虹夜景，多色光源，湿地面反光，冷青与品红对比，灯牌光晕，空气潮湿',
    suffix: '',
    size: '',
    count: 0,
    negative: ['日光', '纯黑背景'],
  },
  {
    id: 'light-window',
    name: '窗光柔光',
    desc: '窗光/自然光/阴天：柔光源、低对比、皮肤通透。',
    src: 'builtin',
    enabled: true,
    keywords: ['窗光', '自然光', '柔光', '阴天', '窗边'],
    styleWords: '窗侧自然光，柔光源，低对比，皮肤通透，背景窗格构图',
    suffix: '',
    size: '',
    count: 0,
    negative: ['硬闪光', '强顶光'],
  },
  {
    id: 'lens-tele',
    name: '85mm 长焦',
    desc: '长焦压缩：85mm/135mm、背景压缩、浅景深。',
    src: 'builtin',
    enabled: true,
    keywords: ['长焦', '85mm', '135mm', '压缩感', '85 毫米', '中长焦'],
    styleWords: '85mm 中长焦，背景压缩，浅景深 f/2.0，焦点在眼睛',
    suffix: '',
    size: '',
    count: 0,
    negative: ['广角畸变'],
  },
  {
    id: 'lens-wide',
    name: '24mm 广角',
    desc: '广角透视：24mm、夸张纵深、前景引导线。',
    src: 'builtin',
    enabled: true,
    keywords: ['广角', '超广角', '24mm', '24 毫米', '16mm', '透视感'],
    styleWords: '24mm 广角，夸张透视，前景引导线，纵深强烈',
    suffix: '',
    size: '',
    count: 0,
    negative: ['长焦压缩'],
  },
  {
    id: 'mat-metal',
    name: '金属硬表面',
    desc: '机甲/工业/锈迹：硬表面反射、锈蚀与划痕可见。',
    src: 'builtin',
    enabled: true,
    keywords: ['金属', '机甲', '工业', '锈迹', '机械', '硬表面'],
    styleWords: '金属表面细节，锈蚀与划痕可见，硬表面反射，工业结构清晰，边缘高光',
    suffix: '',
    size: '',
    count: 0,
    negative: ['塑料感', '黏土感'],
  },
  {
    id: 'mat-fabric',
    name: '布料质感',
    desc: '服装材质：织纹、褶皱、分层，避免塑料衣。',
    src: 'builtin',
    enabled: true,
    keywords: ['布料', '丝绸', '棉麻', '针织', '皮革', '服装质感'],
    styleWords: '布料织纹清晰，褶皱自然，材质分层，边缘有真实磨损',
    suffix: '',
    size: '',
    count: 0,
    negative: ['塑料衣', '橡皮泥质感'],
  },
  {
    id: 'style-anime2d',
    name: '二次元平涂',
    desc: '日系动画/动漫：干净线稿、赛璐璐上色。',
    src: 'builtin',
    enabled: true,
    // 2026-12-11：裸「日系」会命中「日系水彩风」，把水彩压成赛璐璐；
    // 只认明确的动画/平涂说法，并且用户写了具体画材时整包不生效（avoid）。
    keywords: ['二次元', '动漫', '赛璐璐', '平涂', '动画风', '日系动画'],
    avoid: ['水彩', '水粉', '粉彩', '马卡龙', '薄涂', '厚涂', '油画', '彩铅', '铅笔', '素描', '水墨', '胶片'],
    styleWords: '二次元动漫插画，干净线稿，赛璐璐上色，平涂阴影，眼睛高光清楚',
    suffix: '',
    size: '',
    count: 0,
    negative: ['照片写实', '厚涂'],
  },
  {
    id: 'style-ink',
    name: '国风水墨',
    desc: '水墨/工笔/写意：宣纸、墨色层次、留白。',
    src: 'builtin',
    enabled: true,
    keywords: ['水墨', '国风', '工笔', '写意', '宣纸'],
    styleWords: '国风水墨，宣纸质感，墨色层次，留白构图，笔触可见',
    suffix: '',
    size: '',
    count: 0,
    negative: ['照片', '3D渲染'],
  },
  {
    id: 'theme-daily',
    name: '生活街拍',
    desc: '日常/街拍/随拍：真实环境、抓拍感、轻微颗粒。',
    src: 'builtin',
    enabled: true,
    keywords: ['日常', '街拍', '随拍', '生活照', '抓拍'],
    styleWords: '生活感街拍，自然抓拍，环境真实，轻微颗粒， handheld 视角',
    suffix: '',
    size: '',
    count: 0,
    negative: ['摆拍影棚', '过度精修'],
  },
  {
    id: 'theme-snow',
    name: '雪景冷调',
    desc: '雪/冬季/雪山：冷白调、雪雾、逆光雪粒。',
    src: 'builtin',
    enabled: true,
    keywords: ['雪景', '下雪', '雪山', '冬季', '雪地'],
    styleWords: '雪景，冷白调，雪雾，逆光下雪粒可见，呼出白气，低饱和',
    suffix: '',
    size: '',
    count: 0,
    negative: ['夏日', '暖黄调'],
  },
])

const ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/
const MAX_KEYWORDS = 20
const MAX_WORD_CHARS = 240

export function normPack(p) {
  const x = p && typeof p === 'object' ? p : {}
  return {
    id: String(x.id ?? ''),
    name: String(x.name ?? x.id ?? '').slice(0, 60),
    desc: String(x.desc ?? '').slice(0, 300),
    src: x.src === 'builtin' ? 'builtin' : 'user',
    enabled: x.enabled !== false,
    keywords: (Array.isArray(x.keywords) ? x.keywords : [])
      .map((k) => String(k ?? '').trim())
      .filter(Boolean)
      .slice(0, MAX_KEYWORDS),
    styleWords: String(x.styleWords ?? '').slice(0, MAX_WORD_CHARS),
    suffix: String(x.suffix ?? '').slice(0, MAX_WORD_CHARS),
    size: ['', '1k', '2k'].includes(String(x.size ?? '')) ? String(x.size) : '',
    count: Math.max(0, Math.min(3, Number(x.count) || 0)),
    negative: (Array.isArray(x.negative) ? x.negative : [])
      .map((k) => String(k ?? '').trim())
      .filter(Boolean)
      .slice(0, 20),
    // 「反触发词」：用户句子里出现这些词时，整包不生效（比删关键词更细，
    // 用来挡住「日系水彩」→平涂、「留白」→超远景这类语义撞车）。
    avoid: (Array.isArray(x.avoid) ? x.avoid : [])
      .map((k) => String(k ?? '').trim())
      .filter(Boolean)
      .slice(0, MAX_KEYWORDS),
  }
}

/** 内置包 + 用户覆盖（同 id 覆盖；用户新增 id 追加在后）。 */
export function allPacks(userPacks) {
  const out = BUILTIN_PACKS.map((b) => normPack(b))
  const user = Array.isArray(userPacks) ? userPacks : []
  const idx = new Map(out.map((p, i) => [p.id, i]))
  for (const raw of user) {
    const p = normPack(raw)
    if (!p.id) continue
    const at = idx.get(p.id)
    if (at == null) {
      p.src = 'user'
      idx.set(p.id, out.length)
      out.push(p)
    } else {
      // 内置包只允许用户改 enabled / keywords / styleWords / suffix，名字与来源不丢
      out[at] = { ...out[at], ...p, id: out[at].id, name: out[at].name, desc: out[at].desc || p.desc, src: out[at].src }
    }
  }
  return out
}

export function resolvePacks(text, userPacks) {
  const t = String(text ?? '')
  const packs = allPacks(userPacks).filter((p) => p.enabled)
  const hit = packs.filter(
    (p) => p.keywords.some((k) => t.includes(k)) && !p.avoid.some((w) => t.includes(w)),
  )
  return {
    ids: hit.map((p) => p.id),
    names: hit.map((p) => p.name),
    styleWords: hit.map((p) => p.styleWords).filter(Boolean).join('，'),
    suffix: hit.map((p) => p.suffix).filter(Boolean).join('。'),
    negative: [...new Set(hit.flatMap((p) => p.negative))],
    size: hit.map((p) => p.size).find(Boolean) ?? '',
    count: hit.map((p) => p.count).find((n) => n > 0) ?? 0,
  }
}

/** 面板用：列表 + 当前生效字段（不判断命中，只给「能改什么」）。 */
export function viewPacks(userPacks) {
  return allPacks(userPacks).map((p) => ({
    id: p.id,
    name: p.name,
    desc: p.desc,
    src: p.src,
    enabled: p.enabled,
    keywords: p.keywords,
    styleWords: p.styleWords,
    suffix: p.suffix,
    size: p.size,
    count: p.count,
    negative: p.negative,
    avoid: p.avoid,
    keywordsText: p.keywords.join('、'),
    avoidText: p.avoid.join('、'),
  }))
}

/** 面板保存：按 id upsert 一条；校验失败返回 {ok:false,error}。 */
export function upsertPack(userPacks, patch) {
  const list = Array.isArray(userPacks) ? userPacks.map(normPack).filter((p) => p.id) : []
  const p = normPack(patch)
  if (!ID_RE.test(p.id)) return { ok: false, error: 'id 只能是 2-41 位小写字母/数字/短横线' }
  if (!p.keywords.length) return { ok: false, error: '触发词不能为空（至少一个）' }
  if (p.keywords.some((k) => k.length > 24)) return { ok: false, error: '单个触发词最多 24 个字' }
  const at = list.findIndex((x) => x.id === p.id)
  if (at >= 0) list[at] = { ...list[at], ...p, src: list[at].src === 'builtin' ? 'builtin' : 'user' }
  else {
    // 内置 id 首次被改：也当内置包存着，不能变成自建包（否则重置/导出时会丢原定义）
    const isBuiltin = BUILTIN_PACKS.some((b) => b.id === p.id)
    list.push({ ...p, src: isBuiltin ? 'builtin' : 'user' })
  }
  return { ok: true, data: list }
}

/** 面板测试：给一句话返回命中了哪些包、会追加什么。 */
export function testPacks(text, userPacks) {
  const r = resolvePacks(text, userPacks)
  return {
    ok: true,
    data: {
      ids: r.ids,
      names: r.names,
      styleWords: r.styleWords,
      suffix: r.suffix,
      negative: r.negative,
      size: r.size,
      count: r.count,
    },
  }
}

export function selfTest() {
  const cases = []
  const t = (name, fn) => {
    try {
      fn()
      cases.push({ name, ok: true })
    } catch (err) {
      cases.push({ name, ok: false, error: String(err?.message ?? err) })
    }
  }
  const eq = (a, b, m) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`)
  }

  t('内置包齐全且默认全开', () => {
    const v = viewPacks([])
    eq(v.length, BUILTIN_PACKS.length, 'count')
    eq(v.every((p) => p.enabled), true, 'enabled')
    eq(v.every((p) => p.src === 'builtin'), true, 'src')
  })
  t('三视图命中后给横向 3:2 收尾句', () => {
    const r = resolvePacks('画个三视图', [])
    eq(r.ids, ['yusu-tri-view'], 'ids')
    if (!r.suffix.includes('左26%') || !r.suffix.includes('右48%')) throw new Error('模板缺列宽')
    eq(r.count, 1, 'count')
  })
  t('写实摄影只补风格词、不补模板', () => {
    const r = resolvePacks('给她拍一张写真', [])
    eq(r.ids, ['yusu-photo'], 'ids')
    if (!r.styleWords.includes('纪实人像摄影')) throw new Error('缺风格词')
    eq(r.suffix, '', 'suffix')
    eq(r.count, 0, 'count')
  })
  t('电影感 + 海报两条同时命中（不互斥）', () => {
    const r = resolvePacks('出一张电影感海报', [])
    eq(r.ids, ['yusu-cinematic'], 'ids')
    if (!r.styleWords.includes('电影级构图')) throw new Error('缺风格词')
  })
  t('没命中返回空', () => {
    const r = resolvePacks('画个猫', [])
    eq(r.ids, [], 'ids')
    eq(r.styleWords, '', 'style')
    eq(r.suffix, '', 'suffix')
  })
  t('用户覆盖能关掉内置包', () => {
    const r = resolvePacks('拍一张写真', [{ id: 'yusu-photo', enabled: false }])
    eq(r.ids, [], 'ids')
  })
  t('用户新增包生效', () => {
    const r = resolvePacks('来点赛博', [{ id: 'my-cyber', name: '赛博', enabled: true, keywords: ['赛博'], styleWords: '霓虹雨夜，湿路反光' }])
    eq(r.ids, ['my-cyber'], 'ids')
    if (!r.styleWords.includes('霓虹雨夜')) throw new Error('缺风格词')
  })
  t('upsert 空触发词被拒', () => {
    const r = upsertPack([], { id: 'x-y', keywords: [] })
    eq(r.ok, false, 'ok')
    if (!r.error.includes('触发词')) throw new Error('错因不对')
  })
  t('upsert 非法 id 被拒', () => {
    const r = upsertPack([], { id: 'X Y', keywords: ['a'] })
    eq(r.ok, false, 'ok')
  })
  t('upsert 内置 id 保留 builtin 来源', () => {
    const r = upsertPack([], { id: 'yusu-photo', keywords: ['写真'], enabled: false })
    eq(r.ok, true, 'ok')
    eq(r.data[0].src, 'builtin', 'src')
  })
  t('testPacks 回放命中', () => {
    const r = testPacks('画三视图', [])
    eq(r.ok, true, 'ok')
    eq(r.data.ids, ['yusu-tri-view'], 'ids')
  })
  t('normalize 裁剪超长触发词数', () => {
    const many = Array.from({ length: 40 }, (_, i) => `k${i}`)
    const p = normPack({ id: 'z', keywords: many })
    eq(p.keywords.length, 20, 'cap')
  })
  // 2026-12-11 回归：主人实测「日系水彩风/薄涂/粉彩/铅笔/留白」被追加了
  // 「极远景小人」+「赛璐璐平涂」，画风被压掉。这两条锁住修好的行为。
  t('日系水彩/薄涂不触发平涂包和大场景包', () => {
    const r = resolvePacks('日系水彩风，轻小说插画，薄涂，粉彩/马卡龙色调，精致的铅笔草稿线，纯白背景，留白，空灵的氛围', [])
    if (r.ids.includes('style-anime2d')) throw new Error(`平涂包误命中: ${r.ids.join(',')}`)
    if (r.ids.includes('comp-wide')) throw new Error(`大场景包误命中: ${r.ids.join(',')}`)
    if (r.styleWords.includes('赛璐璐')) throw new Error('提示词里混进赛璐璐')
    if (r.styleWords.includes('极远景')) throw new Error('提示词里混进极远景')
  })
  t('明确要二次元/大场景时照旧命中', () => {
    eq(resolvePacks('画个二次元少女', []).ids, ['style-anime2d'], 'anime')
    eq(resolvePacks('画个大场景，人站在远处', []).ids, ['comp-wide'], 'wide')
  })
  t('avoid 对用户自建包同样生效', () => {
    const r = resolvePacks('水彩风，来点赛博', [{ id: 'my-cyber', keywords: ['赛博'], styleWords: '霓虹', avoid: ['水彩'] }])
    eq(r.ids, [], 'ids')
  })

  return { ok: cases.every((c) => c.ok), count: cases.length, fail: cases.filter((c) => !c.ok) }
}
