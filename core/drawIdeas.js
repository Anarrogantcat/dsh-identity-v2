/**
 * 画图「自己想法」（2026-12-10）
 *
 * 主人说的场景：他只说「画一张」「画两张」，或者只说个风格，剩下的不交代。
 * 以前这会触发「1K 还是 2K？快档还是精档？」的反问（ASK_LINE），
 * 再不然提示词就是空的。现在改成：她自己在题材库里挑一个画面，数量/风格没说就自己定。
 *
 * 同时给「主动开口时自己画一张」（proactive.selfDraw）复用同一套挑法。
 *
 * 注意：
 *   · 这里只产出「提示词 + 张数」，不碰 ComfyUI/队列；画不画得成由 draw 链路决定
 *     （打游戏时 busyguard 会拦，那是排队层的事，不在这里绕）。
 *   · 风格词要能同时被 branchFromText（动漫）和 pickCanvas（1K/2K）认出来，
 *     所以生成文本里显式带「1K/2K」和动漫/写实词。
 *   · rng 可注入：自检里用固定序列，真机用 Math.random。
 */

/** 风格表：id → 出现在提示词里的叫法 + CLIP 友好的补充词 */
export const STYLES = Object.freeze([
  { id: 'anime', label: '二次元动漫插画', words: '日系赛璐璐上色，干净线条，精致五官', re: /动漫|二次元|日系|anime|漫画风|插画风|动画片/ },
  { id: 'photoreal', label: '写实摄影', words: '真实质感，皮肤细节，自然光', re: /写实|真实|照片|摄影|实拍/ },
  { id: 'cinematic', label: '电影感大片', words: '电影级构图，丰富层次，戏剧光影', re: /电影|大片|电影感|cinematic/ },
  { id: 'watercolor', label: '水彩插画', words: '水彩晕染，留白，纸张质感', re: /水彩|水粉/ },
  { id: 'ink', label: '国风水墨', words: '水墨笔触，工笔细节，宣纸质感', re: /国风|水墨|工笔|古风/ },
  { id: 'cyber', label: '赛博朋克', words: '赛博朋克，霓虹光，机能风细节', re: /赛博|科幻|机能|cyberpunk/ },
  { id: 'gothic', label: '暗黑哥特', words: '暗黑哥特，冷色月光，华丽蕾丝', re: /哥特|暗黑|gothic/ },
  { id: 'vintage', label: '胶片复古', words: '胶片颗粒，柔焦，暖色怀旧', re: /胶片|复古|老照片/ },
])

/** 题材库：她自己挑画面时用。self:true 的条目画的是她本人（会命中角色锁脸）。 */
export const VIGNETTES = Object.freeze([
  { subject: '一位银发少女', scene: '站在雨夜的霓虹街头，湿漉漉的地面倒映着招牌', light: '冷蓝与洋红交错的霓虹光' },
  { subject: '一位白裙少女', scene: '坐在海边礁石上，海风吹起长裙', light: '黄昏的橘色逆光' },
  { subject: '一位黑发少女', scene: '低头在旧书店翻一本厚书，书架间有阳光斜照', light: '午后暖光与浮尘' },
  { subject: '一位穿风衣的少女', scene: '走过清晨空无一人的电车月台', light: '清冷的晨光，薄雾' },
  { subject: '一位短发少女', scene: '在天台边缘放风筝，城市天际线在远处', light: '傍晚的金色逆光' },
  { subject: '一位红裙少女', scene: '站在盛开的花园里，花瓣随风飘落', light: '柔和的散射光' },
  { subject: '鲸鱼娘', scene: '坐在窗边低头玩手机，窗外是雨夜', light: '室内暖灯与窗外霓虹', self: true },
  { subject: '鲸鱼娘', scene: '蜷在沙发里抱着一杯热可可，毛毯盖到膝盖', light: '暖黄色台灯', self: true },
  { subject: '一位穿水手服的少女', scene: '在夏日祭的摊位前回头看', light: '灯笼暖光与夜色' },
  { subject: '一位少女', scene: '站在积雪的树林里，雪花落在睫毛上', light: '冷白的晨光' },
  { subject: '一位少女', scene: '在咖啡馆靠窗的位置画速写', light: '午后阳光透过格子窗' },
  { subject: '一位少女', scene: '站在微雨的天桥上看车流', light: '湿润的反光与冷调暮色' },
  { subject: '一位少女', scene: '趴在书桌上打盹，台灯还亮着', light: '深夜台灯的暖光' },
])

/** 风格词（用来在「只说风格没说主体」时认出来，认完从主体里剔掉） */
const STYLE_SPLIT = /动漫|二次元|日系|anime|漫画风|插画风|动画片|写实|真实|照片|摄影|实拍|电影级|电影感|电影|大片|cinematic|水彩|水粉|国风|水墨|工笔|古风|赛博朋克|赛博|科幻|机能|cyberpunk|哥特|暗黑|gothic|胶片|复古|老照片/gi

const STYLE_WEIGHT = [['photoreal', 0.34], ['cinematic', 0.2], ['anime', 0.18], ['cyber', 0.1], ['watercolor', 0.07], ['ink', 0.05], ['gothic', 0.04], ['vintage', 0.02]]

/** 认风格；认不出返回 null */
export function detectStyle(text = '') {
  const s = String(text ?? '')
  for (const st of STYLES) if (st.re.test(s)) return st.id
  return null
}

/** 没指定风格时自己挑一个（按权重） */
export function pickStyle(rng = Math.random) {
  let x = rng()
  for (const [id, w] of STYLE_WEIGHT) {
    x -= w
    if (x < 0) return id
  }
  return 'photoreal'
}

/** 从一句话里读张数；没有就 null */
export function countFromText(text = '') {
  const s = String(text ?? '')
  const m = s.match(/(?:抽卡\s*|画\s*)?([1-4一二三四五])\s*张/)
  if (m) {
    const ch = m[1]
    const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5 }
    const n = Number(ch) || map[ch]
    if (n) return Math.max(1, Math.min(4, n))
  }
  if (/多张|几张/.test(s)) return 2
  return null
}

/** 从一句话里读尺寸 token（1K/2K/4K/2560x1440）；没有就 null */
export function sizeFromText(text = '') {
  const s = String(text ?? '')
  const px = s.match(/\d{3,5}\s*[x×]\s*\d{3,5}/)
  if (px) return px[0]
  const k = s.match(/\b(1|2|4|8)\s*[Kk]\b/) ?? s.match(/([1248])\s*[Kk]/)
  if (k) return `${k[1]}K`
  return null
}

/**
 * 把一句话剥成「主体」：去掉指令词、张数、尺寸、风格词和虚词。
 * 例：「画一张赛博朋克少女」→「少女」；「画一张2K」→「」。
 */
export function leftoverSubject(text = '') {
  const s = String(text ?? '').trim()
  if (!s) return ''
  let t = s
    .replace(/^[\s，,。.!！?？]*(?:帮我|给我|麻烦|请|再|想|要)?\s*(?:抽卡|画图|画|生成|出图|出|来|整)\s*(?:一张|两张|三张|四张|五张|\d+张|几张|一版|个|下)?\s*/, '')
    .replace(/^[，,\s。.!！?？]+/, '')
  t = t.replace(STYLE_SPLIT, '')
  t = t
    .replace(/\d{3,5}\s*[x×]\s*\d{3,5}/g, '')
    .replace(/\b\d{1,2}\s*:\s*\d{1,2}\b/g, '')
    .replace(/[1-8]\s*[Kk]/g, '')
    .replace(/[一二三四五1-5]\s*张/g, '')
    .replace(/多张|几张|张图|张/g, '')
    .replace(/风格|画风|构图|比例|竖图|横图|宽屏|壁纸/g, '')
    .replace(/[的了吗呢吧啊呀哈，,。.、；;！!？?\s]/g, '')
  return /[\u4e00-\u9fa5a-zA-Z0-9]/.test(t) ? t : ''
}

/**
 * 这句话里有没有「主体」。
 *
 * 只说了张数/尺寸/风格（「画两张」「画一张赛博朋克」「画一张2K」）都算没有主体：
 * 这种就交给她自己想。宁可多想一个画面，也别再反问尺寸让主人烦。
 */
export function hasSubject(text = '') {
  return leftoverSubject(text).length >= 1
}

/**
 * 自己挑一个画面。
 *
 * 主人只说了张数/风格/尺寸时，主体、场景、光线都由这里补；
 * 说了主体（「画一张赛博朋克少女」）就沿用他给的主体，只补风格/场景。
 *
 * @param {string} text 主人原话（可能只有张数/风格，也可能有主体）
 * @param {{rng?:()=>number}} [opts]
 * @returns {{text:string, count:number, style:string, subject:string, self:boolean, target:'her'|'none', why:string}}
 */
export function pickIdea(text = '', { rng = Math.random } = {}) {
  const s = String(text ?? '')
  const styleId = detectStyle(s) ?? pickStyle(rng)
  const style = STYLES.find((x) => x.id === styleId) ?? STYLES[0]
  const v = VIGNETTES[Math.floor(rng() * VIGNETTES.length) % VIGNETTES.length]
  const count = countFromText(s) ?? (rng() < 0.75 ? 1 : 2)
  const size = sizeFromText(s) ?? (rng() < 0.5 ? '1K' : '2K')
  const self = v.self === true
  const subject = leftoverSubject(s) || v.subject
  const body = `${subject}，${v.scene}，${v.light}`
  const prompt = `${size} ${style.label}，${body}，${style.words}`
  return {
    text: prompt,
    count,
    style: style.id,
    subject,
    self,
    target: self ? 'her' : 'none',
    why: `${self ? '她自己的' : ''}题材库自选：${style.label}`,
  }
}

/** 自检 */
export function selfTest() {
  const cases = []
  const fixed = (seq) => {
    let i = 0
    return () => seq[Math.min(i++, seq.length - 1)]
  }

  cases.push({ name: '「画两张」没有主体', pass: hasSubject('画两张') === false })
  cases.push({ name: '「画一张2K」没有主体', pass: hasSubject('画一张2K') === false })
  cases.push({ name: '「画一张赛博朋克」只有风格', pass: hasSubject('画一张赛博朋克') === false })
  cases.push({ name: '「画个猫」有主体', pass: hasSubject('画个猫') === true })
  cases.push({ name: '「画一张赛博朋克少女」有主体', pass: hasSubject('画一张赛博朋克少女') === true })
  cases.push({ name: '认风格：动漫', pass: detectStyle('画一张日系动漫风') === 'anime' })
  cases.push({ name: '认不出风格回 null', pass: detectStyle('画个猫') === null })

  const a = pickIdea('画一张', { rng: fixed([0.1, 0.2, 0.3, 0.4]) })
  cases.push({ name: '空要求也会给出完整提示词', pass: /少女|鲸鱼娘/.test(a.text) && a.count >= 1 && a.count <= 2 })
  cases.push({ name: '空要求带尺寸 token（pickCanvas 能吃）', pass: /(^|[^0-9])[12]K/.test(a.text) })
  cases.push({ name: '指定张数就按指定', pass: pickIdea('画三张', { rng: fixed([0.1, 0.2, 0.3]) }).count === 3 })
  cases.push({ name: '指定风格就按指定', pass: pickIdea('画一张动漫', { rng: fixed([0.5, 0.2, 0.3]) }).style === 'anime' })
  cases.push({ name: '指定尺寸就按指定', pass: pickIdea('画一张2K', { rng: fixed([0.1, 0.2, 0.3]) }).text.startsWith('2K ') })
  cases.push({ name: '画她自己的条目带 target=her', pass: pickIdea('画一张', { rng: fixed([0.1, 0.55, 0.3]) }).target === 'her' })
  cases.push({
    name: '说了主体就沿用主体',
    pass: pickIdea('画一张赛博朋克少女', { rng: fixed([0.1, 0.2, 0.3]) }).subject === '少女',
  })

  return { count: cases.length, ok: cases.every((c) => c.pass), cases }
}
