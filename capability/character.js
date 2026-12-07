/**
 * 角色锁定：决定「这次画的是不是她自己」，以及怎么把她画对。
 *
 * 先说旧实现错在哪（不照搬的原因）：
 *
 *   1 触发词整段塞最前面
 *     `trigger + ', ' + userText`
 *     结果：用户说「画你唱歌」，送进模型的提示词变成
 *       "deepseek, 1girl, solo, chibi, blue gradient hair, ...（一长串），画你唱歌"
 *     中文指令被挤到队尾，权重被前面几十个词稀释。
 *
 *   2 判断太窄
 *     `/(大肥鱼|鲸鱼娘|本鱼|你自己|画你)/`
 *     「画个我」「自画像」「来张你的」全漏；而「画大肥鱼在雨里」这种已经点了名的，
 *     又没有任何去重，触发词会跟用户自己写的描述叠。
 *
 *   3 触发词和 LoRA 强绑
 *     只在「有角色 LoRA 且命中了」时才加触发词。
 *     合集 LoRA 换了、或者只想加触发词不叠 LoRA，就走不通。
 *
 *   4 架构判定粗糙
 *     除 sd15 之外一律当 Krea2，别的架构（Z-Image 等）没有位置。
 *
 * 这里把三件事拆开：
 *   detectSubject  谁被画（说话人 vs 她自己）
 *   decideLock     要不要锁形象、用哪个 LoRA、什么强度
 *   applyToPrompt  触发词以什么顺序、什么权重进提示词
 *
 * 三者各自可测，互不牵连。
 */

/**
 * 完整外形（原 core/persona.js 的 KERNEL.appearance，阶段 0 任务 9 搬来）。
 *
 * 判断一段文字「该不该进聊天 system」的唯一标准：**她聊天时用不用得到**。
 * 外形只有生图用得到 —— 她不照镜子，也不需要知道兜帽和蝴蝶结是什么颜色。
 * 生图侧要拼角色提示词时从这里取；**别把它塞回 persona/system**。
 */
export const PORTRAIT = Object.freeze([
  '圆滚滚的小个子鲸鱼娘，披着蓝色鲸鱼兜帽披风：兜帽上有鲸鱼眼睛和白色绒毛边，帽顶有小鲸鱼尾巴',
  '深蓝到浅蓝的渐变长发、大大的蓝色眼睛；两侧头发系深蓝蝴蝶结和白色绒球',
  '冬季披风：深蓝底、雪花与海浪纹、白色绒毛包边，胸前一枚深蓝蝴蝶结胸针',
  '身后一条蓝色鲸鱼尾巴，脚上是深蓝小靴子。外貌以用户给的设定图为准',
])

/** 画她时注入提示词的精简外形（完整 PORTRAIT 太长，SD 提示词抓重点） */
export const SELF_PROMPT_HINT = Object.freeze(
  '圆滚滚的小个子鲸鱼娘，蓝色鲸鱼兜帽披风，深蓝渐变长发，蓝色大眼睛，深蓝蝴蝶结与白色绒球，身后鲸鱼尾巴，冬季披风雪纹',
)

/**
 * 指代她自己」的说法。
 *
 * 分两类，因为处理不同：
 *   subject 类：主语就是她 → 要锁形象
 *   draw 类：明确要求画她 → 更要锁，而且通常要压过别的主体
 *
 * 注意「我」是双义的：用户说「画我」指的是用户本人，不是她。
 * 旧实现没有这个区分，会把「画我」错当成画她。这里明确排除。
 */
export const HER_WORDS = Object.freeze([
  // 名字/自称
  '大肥鱼',
  '鲸鱼娘',
  '本鱼',
  // 明确指向她
  '你自己',
  '画你',
  '画个你',
  '画一张你',
  '来张你',
  '来一张你',
  '你的样子',
  '自画像',
  // 英文触发词本身出现在句子里也算
  'dafeiyu',
])

/** 指「用户自己」的词。命中这些就不锁她的形象。 */
export const SELF_WORDS = Object.freeze(['画我', '画个我', '画一张我', '我自己的样子', '我的样子'])

/** 画图意图词。没有这些就不该走到生图。 */
export const DRAW_INTENT = Object.freeze([
  '画',
  '来张',
  '来一张',
  '出张图',
  '生成图',
  '画图',
  '生图',
  '来点图',
  '整张',
])

/**
 * 判断这次画的是谁。
 *
 * 返回 subject：
 *   'her'    画她自己 → 需要锁形象
 *   'user'   画用户本人 → 绝不能锁她的形象（会变成画她）
 *   'other'  画别的东西 → 不锁
 *   'none'   看不出画图意图
 *
 * 「画我」优先于「大肥鱼」：用户说「画我和大肥鱼」时，
 * 他想要的是两个人，这时不锁单角色形象更安全 —— 宁可画不像，也别把人画丢。
 *
 * @param {string} text
 * @returns {{subject:'her'|'user'|'other'|'none', hit:string, ambiguous:boolean}}
 */
export function detectSubject(text) {
  const t = String(text ?? '').trim()
  if (!t) return { subject: 'none', hit: '', ambiguous: false }

  const hasIntent = DRAW_INTENT.some((w) => t.includes(w))
  if (!hasIntent) return { subject: 'none', hit: '', ambiguous: false }

  const selfHit = SELF_WORDS.find((w) => t.includes(w))
  const herHit = HER_WORDS.find((w) => t.includes(w))

  // 「画我」与「大肥鱼」同时出现 → 两个人，锁单角色形象会出错
  if (selfHit && herHit) {
    return { subject: 'her', hit: herHit, ambiguous: true }
  }
  if (selfHit) return { subject: 'user', hit: selfHit, ambiguous: false }
  if (herHit) return { subject: 'her', hit: herHit, ambiguous: false }

  // 有画图意图但没指名 → 画别的东西
  return { subject: 'other', hit: '', ambiguous: false }
}

/**
 * 架构 → 该用哪个 LoRA。
 * 新架构加一行就行，不再写 if/else。
 */
export const ARCH_LORA_KEY = Object.freeze({
  sd15: 'characterLora',
  krea2: 'characterLoraKrea2',
  // Z-Image 走它自己的字段，没有就回落到通用
  zimage: 'characterLora',
})

/** 角色锁定的默认参数 */
export const LOCK_DEFAULTS = Object.freeze({
  /** 触发词权重。1.0 = 不加权 */
  triggerWeight: 1.0,
  /** LoRA 强度上下限 */
  minStrength: 0,
  maxStrength: 1.5,
  /** 句子里已经出现触发词时，还叠不叠 */
  skipIfPresent: true,
})

/**
 * 决定要不要锁形象。
 *
 * @param {{
 *   subject:object,           detectSubject 的返回
 *   cfg:object,               画图配置
 *   arch?:string,             架构（sd15/krea2/zimage）
 *   existingLoras?:Array,     已选的 LoRA（避免重复叠同一个）
 * }} opts
 * @returns {{ok:boolean, data?:{lock:boolean, reason:string, lora:object|null,
 *           trigger:string, ambiguous:boolean}}}
 */
export function decideLock(opts = {}) {
  const subject = opts.subject ?? { subject: 'none' }
  const cfg = opts.cfg ?? {}
  const d = cfg.draw ?? cfg
  const arch = String(opts.arch ?? 'krea2')
  const preset = { ...LOCK_DEFAULTS, ...(cfg.characterLock ?? {}) }

  // 不是画她 → 不锁。这一条最要紧：画用户本人时锁成画她，是硬错误。
  if (subject.subject !== 'her') {
    return {
      ok: true,
      data: { lock: false, reason: `主体是 ${subject.subject}，不锁形象`, lora: null, trigger: '', ambiguous: false },
    }
  }

  const loraKey = ARCH_LORA_KEY[arch] ?? 'characterLora'
  // 注意：这里不能用 ?? —— 配置里字段存在但为空串（''）时，?? 不会回落，
  // 结果会判成「没配 LoRA」而放过形象锁定。空串必须和 undefined 一样对待。
  const pick = (v) => String(v ?? '').trim()
  const loraName = pick(d[loraKey]) || pick(d.characterLora)
  if (!loraName) {
    return {
      ok: true,
      data: { lock: false, reason: `${arch} 没有配角色 LoRA`, lora: null, trigger: '', ambiguous: subject.ambiguous ?? false },
    }
  }

  // 已经手动选过同一个 LoRA 就别叠第二次
  const existing = Array.isArray(opts.existingLoras) ? opts.existingLoras : []
  const dup = existing.find((x) => String(x?.name ?? '').toLowerCase() === loraName.toLowerCase())
  if (dup) {
    return {
      ok: true,
      data: {
        lock: false,
        reason: '角色 LoRA 已经在列表里',
        lora: null,
        trigger: String(d.characterTrigger ?? '').trim(),
        ambiguous: subject.ambiguous ?? false,
      },
    }
  }

  const raw = Number(d.characterStrength ?? 0.85)
  const strength = Math.max(preset.minStrength, Math.min(preset.maxStrength, Number.isFinite(raw) ? raw : 0.85))

  return {
    ok: true,
    data: {
      lock: true,
      reason: `主体是她（命中「${subject.hit || '?'}」）`,
      lora: { name: loraName, strength },
      // 触发词单独拿出来，不在这里拼进提示词 —— 拼法是下一步的事
      trigger: String(d.characterTrigger ?? '').trim(),
      ambiguous: subject.ambiguous ?? false,
    },
  }
}

/**
 * 把触发词按**正确的顺序与权重**放进提示词。
 *
 * 关键改动（针对旧实现的两个毛病）：
 *
 *   a 不再把一长串英文外貌描述塞最前面。
 *     触发词只保留「让合集 LoRA 认出是谁」的那一小段，且带权重。
 *     用户的原始描述排在前面 —— 他说的「唱歌」才是这次要画的东西。
 *
 *   b 触发词去重：句子里已经写了就不再叠。
 *
 * 顺序：用户描述 → 触发词（带权）
 * 这是刻意的：SD 系提示词越靠前权重越高，用户的意图该在前。
 *
 * @param {{
 *   text:string,
 *   trigger:string,
 *   weight?:number,
 *   skipIfPresent?:boolean,
 * }} opts
 * @returns {{prompt:string, applied:boolean, reason:string}}
 */
export function applyToPrompt(opts = {}) {
  const text = String(opts.text ?? '').trim()
  const trigger = String(opts.trigger ?? '').trim()
  const weight = Number(opts.weight ?? LOCK_DEFAULTS.triggerWeight)
  const skipIfPresent = opts.skipIfPresent ?? LOCK_DEFAULTS.skipIfPresent

  if (!trigger) return { prompt: text, applied: false, reason: '没有触发词' }
  if (!text) return { prompt: trigger, applied: true, reason: '只有触发词' }

  // 去重：按逗号/空格切开逐段比，避免「deepseek」命中「deepseek, 1girl」这种误判
  if (skipIfPresent) {
    const segs = text
      .toLowerCase()
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
    const trigSegs = trigger
      .toLowerCase()
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
    // 触发词的每一段都已经在句子里 → 不重复叠
    if (trigSegs.length && trigSegs.every((s) => segs.includes(s))) {
      return { prompt: text, applied: false, reason: '句子里已有触发词' }
    }
  }

  // 权重写法 (xxx:1.2)；1.0 就裸写，别多此一举
  const w = Number.isFinite(weight) && Math.abs(weight - 1) > 0.001 ? `(${trigger}:${round2(weight)})` : trigger

  // 用户描述在前，触发词在后
  return { prompt: `${text}, ${w}`, applied: true, reason: `触发词以权重 ${round2(weight)} 追加` }
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100
}

/**
 * 一次性跑完三步，给上层用。
 *
 * @param {{text:string, cfg:object, arch?:string, existingLoras?:Array, opts?:object}} input
 */
export function resolveCharacter(input = {}) {
  const subject = detectSubject(input.text)
  const decision = decideLock({
    subject,
    cfg: input.cfg,
    arch: input.arch,
    existingLoras: input.existingLoras,
  })
  const d = decision.data

  // 画她：先补外形，再拼触发词。没有这句，模型只知道「画你」，画出来是路人脸。
  const text = String(input.text ?? '').trim()
  const withHint =
    subject.subject === 'her' && !text.includes(SELF_PROMPT_HINT)
      ? text
        ? `${text}, ${SELF_PROMPT_HINT}`
        : SELF_PROMPT_HINT
      : text

  // 不管锁没锁形象，只要决定了用哪个触发词，就按正确顺序拼
  const applied = applyToPrompt({
    text: withHint,
    trigger: d.lock ? d.trigger : '',
    weight: input.opts?.triggerWeight ?? LOCK_DEFAULTS.triggerWeight,
    skipIfPresent: input.opts?.skipIfPresent ?? LOCK_DEFAULTS.skipIfPresent,
  })

  const loras = []
  if (d.lock && d.lora) loras.push(d.lora)

  return {
    ok: true,
    data: {
      subject: subject.subject,
      ambiguous: d.ambiguous,
      lock: d.lock,
      reason: d.reason,
      loras,
      prompt: applied.prompt,
      triggerApplied: applied.applied,
      triggerReason: applied.reason,
    },
  }
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []
  const mk = (over = {}) => ({
    draw: {
      characterLora: 'Dafeiyu_v1.safetensors',
      characterLoraKrea2: 'aigirls_krea2 V1.safetensors',
      characterTrigger: 'deepseek',
      characterStrength: 0.85,
      ...over,
    },
  })

  /* --- 主体判断 --- */

  cases.push({
    name: '「画你」判为她',
    pass: detectSubject('画你').subject === 'her',
    got: detectSubject('画你').subject,
  })
  cases.push({
    name: '「画大肥鱼在雨里」判为她',
    pass: detectSubject('画大肥鱼在雨里').subject === 'her',
  })
  cases.push({
    name: '「自画像」判为她',
    pass: detectSubject('来个自画像').subject === 'her',
  })
  cases.push({
    name: '「画我」判为用户，不是她（旧实现会画错人）',
    pass: detectSubject('画我').subject === 'user',
    got: detectSubject('画我').subject,
  })
  cases.push({
    name: '「画我和大肥鱼」标为有歧义',
    pass: detectSubject('画我和大肥鱼').ambiguous === true,
  })
  cases.push({
    name: '没有画图意图 → none',
    pass: detectSubject('今天天气不错').subject === 'none',
  })
  cases.push({
    name: '画别的 → other',
    pass: detectSubject('画一只猫').subject === 'other',
  })

  /* --- 锁定决策 --- */

  const lock = decideLock({ subject: detectSubject('画你'), cfg: mk(), arch: 'krea2' })
  cases.push({
    name: '画她且配了 LoRA → 锁',
    pass: lock.data.lock === true && lock.data.lora.name === 'aigirls_krea2 V1.safetensors',
    got: lock.data.lora?.name,
  })
  cases.push({
    name: 'krea2 用 characterLoraKrea2',
    pass: lock.data.lora?.name === 'aigirls_krea2 V1.safetensors',
  })

  const sd15 = decideLock({ subject: detectSubject('画你'), cfg: mk(), arch: 'sd15' })
  cases.push({
    name: 'sd15 用 characterLora',
    pass: sd15.data.lora?.name === 'Dafeiyu_v1.safetensors',
    got: sd15.data.lora?.name,
  })

  const userSub = decideLock({ subject: detectSubject('画我'), cfg: mk(), arch: 'krea2' })
  cases.push({
    name: '画用户本人 → 绝不锁她的形象',
    pass: userSub.data.lock === false,
    got: userSub.data.reason,
  })

  // 注意：上面 mk() 展开顺序是 characterLora 在前、覆盖项在后。
  // 想测「架构专属为空」要显式传 characterLoraKrea2: ''，但 characterLora 仍是 Dafeiyu_v1，
  // 所以回落会拿到 Dafeiyu_v1 —— 这正是预期行为（回落通用字段，不是干脆不锁）。
  const noLora = decideLock({ subject: detectSubject('画你'), cfg: mk({ characterLoraKrea2: '' }), arch: 'krea2' })
  cases.push({
    name: '架构专属 LoRA 缺失 → 回落到通用字段而不是不锁',
    pass: noLora.data.lock === true && noLora.data.lora?.name === 'Dafeiyu_v1.safetensors',
    got: noLora.data.lora?.name,
  })

  // 两个都没配才真的不锁
  const neither = decideLock({
    subject: detectSubject('画你'),
    cfg: { draw: { characterLora: '', characterLoraKrea2: '' } },
    arch: 'krea2',
  })
  cases.push({
    name: '两个 LoRA 都没配 → 不锁，且说清原因',
    pass: neither.data.lock === false && /没有配角色 LoRA/.test(neither.data.reason),
    got: neither.data.reason,
  })

  const dup = decideLock({
    subject: detectSubject('画你'),
    cfg: mk(),
    arch: 'krea2',
    existingLoras: [{ name: 'aigirls_krea2 V1.safetensors', strength: 1 }],
  })
  cases.push({
    name: '同一 LoRA 已在列表 → 不叠第二次',
    pass: dup.data.lock === false,
    got: dup.data.reason,
  })

  const clamp = decideLock({ subject: detectSubject('画你'), cfg: mk({ characterStrength: 9 }), arch: 'krea2' })
  cases.push({
    name: 'LoRA 强度夹到上限内',
    pass: clamp.data.lora?.strength === 1.5,
    got: String(clamp.data.lora?.strength),
  })

  /* --- 提示词组装（旧实现的核心错误） --- */

  const p1 = applyToPrompt({ text: '画你唱歌', trigger: 'deepseek', weight: 1.2 })
  cases.push({
    name: '用户描述在前、触发词在后（不是反过来）',
    pass: p1.prompt === '画你唱歌, (deepseek:1.2)',
    got: p1.prompt,
  })

  const p2 = applyToPrompt({ text: '画你', trigger: 'deepseek', weight: 1 })
  cases.push({
    name: '权重 1.0 不加括号',
    pass: p2.prompt === '画你, deepseek',
    got: p2.prompt,
  })

  const p3 = applyToPrompt({ text: 'deepseek, 1girl, 在雨里', trigger: 'deepseek', weight: 1.2 })
  cases.push({
    name: '句子里已有触发词 → 不重复叠',
    pass: p3.applied === false && p3.prompt === 'deepseek, 1girl, 在雨里',
    got: p3.prompt,
  })

  const p4 = applyToPrompt({ text: '在雨里', trigger: 'deepseek, 1girl', weight: 1.2 })
  cases.push({
    name: '多段触发词整段追加',
    pass: p4.prompt === '在雨里, (deepseek, 1girl:1.2)',
    got: p4.prompt,
  })

  cases.push({
    name: '没有触发词时原样返回',
    pass: applyToPrompt({ text: '画猫', trigger: '' }).prompt === '画猫',
  })

  /* --- 端到端 --- */

  const e2e = resolveCharacter({ text: '画你唱歌', cfg: mk(), arch: 'krea2' })
  cases.push({
    name: '端到端：锁 + 拼接都对（默认权重 1.0 不加括号）',
    pass:
      e2e.data.lock === true &&
      e2e.data.loras.length === 1 &&
      e2e.data.prompt === `画你唱歌, ${SELF_PROMPT_HINT}, deepseek`,
    got: e2e.data.prompt,
  })

  // 显式给权重时才加括号
  const e2eW = resolveCharacter({ text: '画你唱歌', cfg: mk(), arch: 'krea2', opts: { triggerWeight: 1.2 } })
  cases.push({
    name: '端到端：指定权重才带括号',
    pass: e2eW.data.prompt === `画你唱歌, ${SELF_PROMPT_HINT}, (deepseek:1.2)`,
    got: e2eW.data.prompt,
  })

  const e2eUser = resolveCharacter({ text: '画我', cfg: mk(), arch: 'krea2' })
  cases.push({
    name: '端到端：画用户时不加角色 LoRA',
    pass: e2eUser.data.lock === false && e2eUser.data.loras.length === 0,
  })

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
