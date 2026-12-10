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
    styleWords: '概念设计原画，结构线清楚，硬表面与软材质对比强，笔刷利落',
    suffix: '',
    size: '',
    count: 0,
    negative: ['糊成一团', '过度细节'],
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
  const hit = packs.filter((p) => p.keywords.some((k) => t.includes(k)))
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
    keywordsText: p.keywords.join('、'),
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

  t('内置包 6 个且默认全开', () => {
    const v = viewPacks([])
    eq(v.length, 6, 'count')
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

  return { ok: cases.every((c) => c.ok), count: cases.length, fail: cases.filter((c) => !c.ok) }
}
