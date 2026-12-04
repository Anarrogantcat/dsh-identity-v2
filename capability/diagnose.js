/**
 * 出图失败诊断：把「出图失败」翻译成「哪一环坏了、该改什么」。
 *
 * 为什么单独一块：
 *   draw.js 报的 stage 只说明**哪一段**失败（workflow / client / comfy / run），
 *   但不说明**为什么**。用户看到「出图那边报错了」没有任何可操作性。
 *   ComfyUI 的错误文本其实信息很足，只是散在 node_errors / status.messages /
 *   traceback 里，需要按特征认一遍。
 *
 * 三条原则（旧库做对了一半，这版补齐）：
 *   1  只认能确认的。认不出来就说认不出来，别硬猜一个原因 ——
 *      猜错比不猜更坏，用户会照着错的提示去改配置。
 *   2  每条结论都要有「怎么改」，且**优先给不需要重启的改法**。
 *   3  auto 只标「不改配置、重发一次就可能好」的情况。
 *      旧库把它当「已自动处理」在用，实际上什么都没做，属于撒谎。
 *
 * 旧库有 6 类（依赖环 / 名字不在列表 / 架构不符 / 显存 / 超时 / 连不上），
 * 这版保留并补 3 类（取文件失败 / 工作流结构坏 / 提交被拒）。
 */

/**
 * 诊断表。顺序即匹配优先级。
 *
 * pattern 一律对着小写化后的文本匹配，避免大小写来回漏。
 * kind 是给上层做分类统计用的（不改配置重试 / 改配置 / 需要人去修）。
 */
export const RULES = Object.freeze([
  {
    kind: 'workflow',
    auto: false,
    pattern: /dependency_cycle/i,
    cause: '工作流里的节点连成环了，最常见是插 LoRA 时把输出接回了输入',
    fix: '把画风组合清掉再试一次；还不行就是模板本身坏了，得换工作流文件',
  },
  {
    kind: 'workflow',
    auto: false,
    pattern: /value_not_in_list|not in list|invalid .*name/i,
    cause: '工作流里点名的模型或 LoRA 不在本机列表里',
    fix: '换成本机真有的文件名；名字必须一字不差（含大小写和扩展名）',
  },
  {
    kind: 'arch',
    auto: false,
    pattern: /size mismatch|mat1 and mat2|cannot be multiplied|cap_embedder|shapes? .*not aligned/i,
    cause: '架构装错了：底模和 LoRA 不是同一代（SD1.5 与 Krea2 不能混用）',
    fix: '把不对应的那条 LoRA 去掉，或者换成同架构的',
  },
  {
    kind: 'oom',
    auto: false,
    pattern: /out of memory|OutOfMemoryError|CUDA out of memory|allocation.*failed|insufficient (video )?memory/i,
    cause: '显存不够',
    fix: '关掉占显存的程序，或把画布调小一档再试',
  },
  {
    kind: 'timeout',
    auto: true,
    pattern: /超时|timeout|timed out/i,
    cause: '等太久没出图，多半是 ComfyUI 刚启动、正在加载模型',
    fix: '第一张最慢，再发一次通常就好；连着超时就是卡死了，得重启 ComfyUI',
  },
  {
    kind: 'client',
    auto: false,
    pattern: /ECONNREFUSED|fetch failed|connect ECONN|连不上/i,
    cause: '连不上 ComfyUI 服务',
    fix: '它得先开着；确认地址和端口对（默认 127.0.0.1:8188）',
  },
  {
    kind: 'client',
    auto: false,
    pattern: /ENOTFOUND|EAI_AGAIN|getaddrinfo/i,
    cause: 'ComfyUI 的地址解析不到',
    fix: '地址里写 IP 比写主机名稳；本机就用 127.0.0.1',
  },
  {
    kind: 'fetch',
    auto: true,
    pattern: /取文件失败|下载图片失败|prompt_id|no such file/i,
    cause: '图画出来了但没取回来',
    fix: '再发一次；或者去 ComfyUI 的 output 目录直接拿',
  },
  {
    kind: 'submit',
    auto: false,
    pattern: /提交被拒|node_errors|invalid prompt/i,
    cause: '工作流提交就被拒了，通常是某个节点的参数不合法',
    fix: '看报错里点名的那个节点；多数字段类型对不上（数字写成了字符串）',
  },
  {
    kind: 'structure',
    auto: false,
    pattern: /不是对象|结构不对|no data|missing workflow/i,
    cause: '工作流或返回值的结构不对',
    fix: '工作流文件要是 ComfyUI 导出的 API 格式（prompt 那种），不是界面保存的',
  },
  {
    kind: 'abort',
    auto: true,
    pattern: /被取消|aborted|interrupted/i,
    cause: '任务被中断了（多半是超时保护触发，或 ComfyUI 那头被手动停了）',
    fix: '再发一次即可；如果每次都中断，说明这张图跑不完，把画布或步数调小',
  },
])

/** 认不出来时的统一回答。不编原因。 */
export const UNKNOWN = Object.freeze({
  kind: 'unknown',
  auto: false,
  cause: '我没认出是哪一环',
  fix: '把报错原文发我；或者把问题缩到最小再试（去掉画风组合、只画 simplest 的一句）',
})

/**
 * 诊断一次失败。
 *
 * @param {string|object} err 报错文本，或 {code, error, stage}
 * @param {{stage?:string}} [ctx] 已知的失败阶段，只有认不出文本时才用来兜底
 * @returns {{kind:string, auto:boolean, cause:string, fix:string, stage:string|null}}
 */
export function diagnose(err, ctx = {}) {
  const raw =
    typeof err === 'string'
      ? err
      : String(err?.error ?? err?.message ?? err?.code ?? '')
  const text = raw || ''
  const stage = String(ctx.stage ?? (typeof err === 'object' ? err?.stage : '') ?? '') || null

  if (!text) {
    // 没有文本就只剩 stage 可用，能给出的信息非常有限
    return {
      ...UNKNOWN,
      stage,
      cause: stage ? `${stageOf(stage)} 这一段失败了，但没带出原因` : UNKNOWN.cause,
    }
  }

  const lower = text.toLowerCase()
  for (const r of RULES) {
    // 正则里可能有大小写混写（如 OutOfMemoryError），
    // 所以原文本和 lower 各试一次，别因为统一小写反而漏掉
    if (r.pattern.test(text) || r.pattern.test(lower)) {
      return { kind: r.kind, auto: r.auto, cause: r.cause, fix: r.fix, stage }
    }
  }
  return { ...UNKNOWN, stage }
}

/** 阶段的中文名。诊断里说「workflow 失败」没人看得懂。 */
export function stageOf(stage) {
  const m = {
    input: '「要画什么」这一步',
    gate: '开关/额度检查',
    prompt: '提示词组装',
    workflow: '工作流注入',
    client: '连接 ComfyUI',
    queue: '排队',
    comfy: '出图',
    run: '出图执行',
  }
  return m[String(stage)] ?? String(stage || '未知环节')
}

/**
 * 出图后的质量提示：只提示，不拦截。
 *
 * 判据是「每百万像素多少字节」。旧库的阈值 55000 是拿真图试出来的：
 * 低于它就说明细节被压平了（典型表现是脸糊、头发成块）。
 *
 * 注意 width/height 为 0 时**不能**当成「很糊」——没有尺寸信息就是不知道，
 * 不知道就别说话（旧库这里直接 return '' 是对的，保留）。
 *
 * @param {number} bytes 文件字节数
 * @param {number} width
 * @param {number} height
 * @returns {string} 空串 = 没问题或算不出来
 */
export function qualityHint(bytes, width, height) {
  const n = Number(bytes || 0)
  const px = Number(width || 0) * Number(height || 0)
  if (!n || !px) return ''
  const perMpx = n / (px / 1e6)
  if (perMpx < 55000) {
    return '这张看着有点糊（细节少），可以调低去噪强度或者换个细节重的画风。'
  }
  return ''
}

/**
 * 把诊断结果压成一句能直接发给用户的话。
 * 不堆术语：cause + fix，两段就够。
 */
export function toLine(d) {
  const x = d ?? UNKNOWN
  return `${x.cause}。${x.fix}`
}

/** 这批失败里最常见的原因（面板用，问「最近老出什么问题」时用得上） */
export function summarize(list = []) {
  const count = new Map()
  for (const x of list) {
    const k = x?.kind ?? 'unknown'
    count.set(k, (count.get(k) ?? 0) + 1)
  }
  return [...count.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([kind, n]) => ({ kind, count: n }))
}

/** 自检 */
export function selfTest() {
  const cases = []

  // ---- 九类都要认得出，且不能互相抢 ----
  const samples = [
    ['dependency_cycle detected', 'workflow'],
    ['value_not_in_list: lora_name', 'workflow'],
    ['RuntimeError: mat1 and mat2 shapes cannot be multiplied', 'arch'],
    ['torch.cuda.OutOfMemoryError: CUDA out of memory', 'oom'],
    ['出图超时（480s），已请求中断', 'timeout'],
    ['fetch failed: ECONNREFUSED 127.0.0.1:8188', 'client'],
    ['getaddrinfo ENOTFOUND comfy', 'client'],
    ['取文件失败 404', 'fetch'],
    ['提交被拒：node_errors', 'submit'],
    ['出图返回的结构不对：成功但没有 data', 'structure'],
  ]
  for (const [text, kind] of samples) {
    const d = diagnose(text)
    cases.push({ name: `认得「${text.slice(0, 24)}」`, pass: d.kind === kind, got: d.kind })
  }

  // ---- 认不出来要承认 ----
  {
    const d = diagnose('some brand new error nobody has seen')
    cases.push({ name: '认不出来时明说不知道（不硬猜）', pass: d.kind === 'unknown' })
    cases.push({ name: '不知道也给一条可执行的下一步', pass: d.fix.length > 10 })
  }

  // ---- 空文本 + stage 兜底 ----
  {
    const d = diagnose('', { stage: 'comfy' })
    cases.push({ name: '没文本时用 stage 说清哪段坏了', pass: /出图/.test(d.cause), got: d.cause })
    cases.push({ name: '兜底结论不算「已自动处理」', pass: d.auto === false })
  }

  // ---- stage 中文名 ----
  {
    cases.push({ name: 'stage 有中文名', pass: stageOf('workflow').includes('工作流'), got: stageOf('workflow') })
    cases.push({ name: '未知 stage 原样回', pass: stageOf('weird') === 'weird' })
  }

  // ---- auto 的语义：只有「重发一次就可能好」 ----
  {
    const needsFix = ['dependency_cycle', 'value_not_in_list', 'out of memory'].map(
      (t) => diagnose(t).auto,
    )
    cases.push({ name: '要改配置的都不标 auto', pass: needsFix.every((x) => x === false) })
    cases.push({ name: '超时标 auto（重发一次可能好）', pass: diagnose('出图超时').auto === true })
  }

  // ---- 每条都要有可执行改法 ----
  {
    const bad = RULES.filter((r) => !r.fix || r.fix.length < 8).map((r) => r.kind)
    cases.push({ name: '每条规则都带具体改法', pass: bad.length === 0, got: bad.join(',') })
    const noCause = RULES.filter((r) => !r.cause).length
    cases.push({ name: '每条规则都说明原因', pass: noCause === 0 })
  }

  // ---- 规则不能重复（重复说明顺序没想清楚） ----
  {
    const kinds = RULES.map((r) => r.pattern.source)
    cases.push({ name: '规则没有完全重复的', pass: new Set(kinds).size === kinds.length })
  }

  // ---- 质量提示 ----
  {
    // 1024x1024 = 1.05 Mpx；40000 字节 → 38k/Mpx，糊
    cases.push({ name: '每百万像素太低就说糊', pass: qualityHint(40000, 1024, 1024) !== '' })
    // 4 MB / 1.05 Mpx ≈ 3.8M/Mpx，清楚
    cases.push({ name: '字节够多就不唠叨', pass: qualityHint(4_000_000, 1024, 1024) === '' })
    cases.push({ name: '没尺寸就不下结论（不是「糊」）', pass: qualityHint(1000, 0, 0) === '' })
    cases.push({ name: '没字节也不下结论', pass: qualityHint(0, 1024, 1024) === '' })
    // 刚好等于阈值不该报（< 才报）
    const exact = 55000 * (1024 * 1024) / 1e6
    cases.push({ name: '刚好等于阈值不报', pass: qualityHint(exact, 1024, 1024) === '', got: String(exact) })
  }

  // ---- 一句话输出 ----
  {
    const line = toLine(diagnose('CUDA out of memory'))
    cases.push({ name: '压成一句话时不漏改法', pass: line.includes('显存') && line.includes('关掉') })
  }

  // ---- 汇总 ----
  {
    const s = summarize([
      { kind: 'oom' },
      { kind: 'oom' },
      { kind: 'timeout' },
    ])
    cases.push({ name: '汇总按次数排序', pass: s[0].kind === 'oom' && s[0].count === 2, got: JSON.stringify(s) })
    cases.push({ name: '空列表汇总为空', pass: summarize().length === 0 })
  }

  return { ok: cases.every((c) => c.pass), cases }
}
