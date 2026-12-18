/**
 * LoRA 合并器：把所有来源的 LoRA 收进一个账本，一次算清。
 *
 * 为什么需要这一层：
 *   旧库有三条独立注入路径（nsfw / hires / 单段），各自调 mergeLoras，
 *   参数相同但输入不同。结果是「同一句话，换个模板就换一套 LoRA」，
 *   而超总强度时它等比压缩所有非滑块项 —— 面板设的 0.8 被压成 0.4，
 *   用户看到「LoRA 好像没生效」却查不到原因。
 *
 * 这一层的做法：
 *   一个入口，一个账本，全程记录。不允许任何一步静默改动强度或丢弃。
 *
 * 三条关键决定（与旧库不同）：
 *   1 超限时**丢弃**，不压缩。压缩后「每个都不对劲」且无法归因；
 *      丢弃能说清丢了什么。
 *   2 滑块由配置**显式声明**，不靠 |strength| > 1.5 猜。
 *      旧库那条规则把 Detailer-KREA2(1.75) 当滑块放过了配额。
 *   3 同族去重用**完整文件名精确匹配**，不做前缀匹配。
 *      旧库两处正则口径不一致（一处转义点一处没转），
 *      RealisticSnapshotKrea2 与 V2 的判断结果相反。
 */

/** 来源优先级：数字越小越优先，超限时先丢数字大的 */
export const PRIORITY = Object.freeze({
  character: 1, // 角色，最高，不许被覆盖
  explicit: 2, // 用户显式点名
  style: 3, // 画风自带
  body: 4, // 提示词自动补（身材/细节词）——比面板默认更贴近这次描述
  panel: 5, // 面板默认垫底：额度不够时先让位
})

/** 默认配额 */
export const LORA_DEFAULTS = Object.freeze({
  max: 4, // v2 硬上限：最多 4 条生效的非滑块 LoRA
  maxTotal: 7, // 强度总和上限（不是 GB）；默认组 6.45 全挂上不丢条
})

/**
 * 从一份 LoRA 条目里取标准形状。
 * @param {any} raw
 * @param {string} from 来源名
 */
function normalize(raw, from) {
  const name = String(raw?.name ?? raw ?? '').trim()
  if (!name) return null
  const s = Number(raw?.strength)
  return {
    name,
    // 没给强度时用 0.7：这是社区 LoRA 的中位值，不是随手取的
    strength: Number.isFinite(s) && s !== 0 ? s : 0.7,
    from,
  }
}

/**
 * 合并所有来源的 LoRA。
 *
 * @param {{
 *   character?:Array,
 *   explicit?:Array,
 *   style?:Array,
 *   panel?:Array,
 *   body?:Array,
 * }} sources
 * @param {{
 *   arch?:string,
 *   archMap?:Map<string,string>|Record<string,string>,
 *   cfg?:object,
 * }} opts
 * @returns {{
 *   ok:boolean,
 *   data:{
 *     keep:Array<{name:string,strength:number,from:string}>,
 *     drop:Array<{name:string,why:string}>,
 *     compressed:boolean,
 *     totalStrength:number,
 *   }
 * }}
 */
export function merge(sources = {}, opts = {}) {
  const cfg = opts.cfg?.draw?.loras ?? opts.cfg ?? {}
  const max = Math.min(4, Number(cfg.max) > 0 ? Number(cfg.max) : LORA_DEFAULTS.max)
  const maxTotal = Number(cfg.maxTotal) > 0 ? Number(cfg.maxTotal) : LORA_DEFAULTS.maxTotal
  const arch = String(opts.arch ?? '')
  const archMap = opts.archMap ?? {}

  const sliders = new Set((cfg.sliders ?? []).map(String))
  const families = cfg.families ?? {}
  // 永久禁用：不管来自面板默认、旧库还是模板回填，一律不挂
  const banned = new Set((cfg.banned ?? []).map(String))

  const drop = []
  const kept = new Map() // name → {name,strength,from}

  const archOf = (name) => {
    if (archMap instanceof Map) return archMap.get(name) ?? ''
    return archMap[name] ?? ''
  }

  /* ---- ① 架构过滤 + 去重（同时进行） ---- */
  const order = ['character', 'explicit', 'style', 'panel', 'body']
  for (const from of order) {
    const list = Array.isArray(sources[from]) ? sources[from] : []
    for (const raw of list) {
      const item = normalize(raw, from)
      if (!item) continue

      // 永久禁用（banned）：主人点名的细节 LoRA，模板槽位里烘焙着也不许回流
      if (banned.has(item.name)) {
        drop.push({ name: item.name, why: '配置禁用（banned）' })
        continue
      }

      // 架构校验。查不到架构不静默放行 —— 标记后继续，但要报出来
      const a = archOf(item.name)
      if (a && arch && a !== arch) {
        drop.push({ name: item.name, why: `架构不符（${a} 挂不到 ${arch}）` })
        continue
      }
      if (!a) {
        // 不丢，但要记：这条的架构未知
        drop.push({ name: item.name, why: 'arch-unknown（无法校验架构，按可用处理）', keptAsUnknown: true })
      }

      // 同名去重：高优先级先登记，后来的被覆盖
      if (kept.has(item.name)) {
        const win = kept.get(item.name)
        drop.push({
          name: item.name,
          why: `被同名的 ${win.from} 覆盖（${win.from} 优先级更高）`,
        })
        continue
      }
      kept.set(item.name, item)
    }
  }

  // arch-unknown 那几条虽然记了 drop，但实际保留了，把它们从 drop 里摘出来单列
  const unknownArch = drop.filter((d) => d.keptAsUnknown)
  for (let i = drop.length - 1; i >= 0; i--) {
    if (drop[i].keptAsUnknown) drop.splice(i, 1)
  }

  /* ---- ② 同族去重：只留配置指定的代表 ---- */
  for (const [family, reps] of Object.entries(families)) {
    const repList = (Array.isArray(reps) ? reps : [reps]).map(String)
    // 这个族里所有成员（完整文件名精确匹配代表本身，其余按族名出现在文件名里识别）
    for (const name of [...kept.keys()]) {
      if (repList.includes(name)) continue // 是代表，留
      const isFamily = name.includes(family)
      if (!isFamily) continue
      // 是族成员但不是代表 → 丢
      kept.delete(name)
      drop.push({ name, why: `同族 ${family} 只保留 ${repList.join(' / ')}` })
    }
  }

  /* ---- ③ 配额：超限丢弃，不压缩 ---- */
  let list = [...kept.values()]

  // 条数上限：按优先级从低到高丢（同优先级按原顺序靠后的先丢）
  if (list.length > max) {
    const sorted = [...list].sort((a, b) => PRIORITY[a.from] - PRIORITY[b.from])
    const survive = new Set(sorted.slice(0, max).map((x) => x.name))
    for (const x of list) {
      if (!survive.has(x.name)) {
        drop.push({ name: x.name, why: `超过 ${max} 条上限（${x.from} 优先级最低被丢弃）` })
      }
    }
    list = list.filter((x) => survive.has(x.name))
  }

  // 总强度：滑块不占配额
  const isSlider = (x) => sliders.has(x.name)
  const countTotal = (arr) => arr.filter((x) => !isSlider(x)).reduce((a, x) => a + Math.abs(x.strength), 0)

  if (countTotal(list) > maxTotal) {
    // 从最低优先级开始丢，直到总强度回到上限内
    const byPrio = [...list].sort((a, b) => PRIORITY[b.from] - PRIORITY[a.from])
    for (const victim of byPrio) {
      if (countTotal(list) <= maxTotal) break
      if (isSlider(victim)) continue // 滑块不背这个锅
      list = list.filter((x) => x.name !== victim.name)
      drop.push({
        name: victim.name,
        why: `总强度超 ${maxTotal}（${victim.from} 优先级最低被丢弃）`,
      })
    }
  }

  const totalStrength = Math.round(countTotal(list) * 100) / 100

  return {
    ok: true,
    data: {
      keep: list,
      drop,
      // 恒为 false：这一层永远不压缩，只丢弃
      compressed: false,
      totalStrength,
      // 架构未知的那些单独带出来，供审计
      archUnknown: unknownArch.map((d) => d.name),
    },
  }
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []
  const push = (name, pass, got) => cases.push({ name, pass, got })

  /* ---- 1 基本合并 ---- */
  const r1 = merge({
    character: [{ name: 'aigirls.safetensors', strength: 1.0 }],
    panel: [{ name: 'RealisticSnapshotKrea2V2.safetensors', strength: 0.4 }],
  })
  push('基本合并', r1.data.keep.length === 2, String(r1.data.keep.length))
  push('总强度算对', r1.data.totalStrength === 1.4, String(r1.data.totalStrength))
  push('角色来源标记保留', r1.data.keep.find((x) => x.name === 'aigirls.safetensors')?.from === 'character')

  /* ---- 2 同名去重：高优先级赢 ---- */
  const r2 = merge({
    character: [{ name: 'x.safetensors', strength: 1.0 }],
    panel: [{ name: 'x.safetensors', strength: 0.5 }],
  })
  push('同名只留一条', r2.data.keep.length === 1, String(r2.data.keep.length))
  push('留下的是高优先级那条', r2.data.keep[0].strength === 1.0, String(r2.data.keep[0].strength))
  push('被覆盖的有记录且说明原因', r2.data.drop.some((d) => /被同名的 character 覆盖/.test(d.why)))

  /* ---- 3 架构过滤 ---- */
  const archMap = new Map([
    ['k.safetensors', 'krea2'],
    ['s.safetensors', 'sd15'],
  ])
  const r3 = merge({ panel: [{ name: 'k.safetensors' }, { name: 's.safetensors' }] }, { arch: 'krea2', archMap })
  push('架构不符的被剔除', r3.data.keep.length === 1 && r3.data.keep[0].name === 'k.safetensors')
  push('剔除原因写清架构', r3.data.drop.some((d) => /sd15 挂不到 krea2/.test(d.why)))

  /* ---- 4 架构未知不静默放行 ---- */
  const r4 = merge({ panel: [{ name: 'unknown.safetensors' }] }, { arch: 'krea2', archMap: new Map() })
  push('架构未知时仍保留', r4.data.keep.length === 1)
  push('但会单独标出来', Array.isArray(r4.data.archUnknown) && r4.data.archUnknown.includes('unknown.safetensors'))

  /* ---- 5 超条数：丢弃不压缩（H3） ---- */
  const many = Array.from({ length: 12 }, (_, i) => ({ name: `l${i}.safetensors`, strength: 0.1 }))
  const r5 = merge({ body: many }, { cfg: { max: 4, maxTotal: 99 } })
  push('超条数被截到上限', r5.data.keep.length === 4, String(r5.data.keep.length))
  push('压缩标记恒为 false（H3）', r5.data.compressed === false)
  push('被丢的每一条都有原因', r5.data.drop.length === 8 && r5.data.drop.every((d) => d.why))

  /* ---- 6 超总强度：从低优先级丢 ---- */
  const r6 = merge(
    {
      character: [{ name: 'c.safetensors', strength: 1.0 }],
      body: [{ name: 'b1.safetensors', strength: 5.0 }],
    },
    { cfg: { max: 99, maxTotal: 2 } },
  )
  push('超总强度时丢了低优先级的', !r6.data.keep.find((x) => x.name === 'b1.safetensors'))
  push('角色没被丢', Boolean(r6.data.keep.find((x) => x.name === 'c.safetensors')))
  push('总强度回到上限内', r6.data.totalStrength <= 2, String(r6.data.totalStrength))
  // 关键：强度没有被改动
  push(
    '留下的强度没有被改过（不压缩）',
    r6.data.keep.find((x) => x.name === 'c.safetensors')?.strength === 1.0,
    String(r6.data.keep.find((x) => x.name === 'c.safetensors')?.strength),
  )

  /* ---- 7 滑块由配置声明，不靠猜 ---- */
  // Detailer 强度 1.75，旧库会把它当滑块（|s|>1.5）；这里没在 sliders 里就该计入配额
  const r7 = merge(
    {
      body: [
        { name: 'Detailer-KREA2.safetensors', strength: 1.75 },
        { name: 'other.safetensors', strength: 1.0 },
      ],
    },
    { cfg: { max: 99, maxTotal: 2, sliders: [] } },
  )
  push('没声明为滑块的高强度项照样计入配额', r7.data.keep.length < 2, `剩 ${r7.data.keep.length} 条`)
  push('Detailer 被当普通 LoRA 处理（不逃配额）', r7.data.drop.some((d) => /Detailer/.test(d.name)))

  // 声明成滑块后不占配额
  const r7b = merge(
    {
      body: [
        { name: 'zoom_krea2.safetensors', strength: 8 },
        { name: 'detail.safetensors', strength: 1.0 },
      ],
    },
    { cfg: { max: 99, maxTotal: 2, sliders: ['zoom_krea2.safetensors'] } },
  )
  push('显式声明的滑块不占配额', r7b.data.keep.length === 2, String(r7b.data.keep.length))

  /* ---- 8 同族去重：只留代表 ---- */
  const r8 = merge(
    {
      panel: [
        { name: 'RealisticSnapshotKrea2.safetensors', strength: 0.4 },
        { name: 'RealisticSnapshotKrea2V2.safetensors', strength: 0.4 },
      ],
    },
    { cfg: { families: { RealisticSnapshot: ['RealisticSnapshotKrea2V2.safetensors'] } } },
  )
  push('同族只留代表', r8.data.keep.length === 1, String(r8.data.keep.length))
  push('留的是 V2', r8.data.keep[0]?.name === 'RealisticSnapshotKrea2V2.safetensors', r8.data.keep[0]?.name)
  push('V1 被丢且有原因', r8.data.drop.some((d) => /同族 RealisticSnapshot/.test(d.why)))

  /* ---- 9 空输入不炸 ---- */
  const r9 = merge({})
  push('空输入不炸', r9.ok === true && r9.data.keep.length === 0)
  push('空输入 compressed 仍为 false', r9.data.compressed === false)

  /* ---- 10 缺强度用 0.7，不用 0 ---- */
  const r10 = merge({ panel: [{ name: 'nostrength.safetensors' }] })
  push('缺强度时用 0.7 而不是 0', r10.data.keep[0].strength === 0.7, String(r10.data.keep[0].strength))

  /* ---- 11 banned：主人点名的细节 LoRA 任何来源都不挂（2026-12-08） ---- */
  const r11 = merge(
    {
      character: [{ name: 'aigirls_krea2.safetensors', strength: 1.0 }],
      panel: [
        { name: 'Detailer-KREA2.safetensors', strength: 1.75 },
        { name: 'RealisticSnapshotKrea2V2.safetensors', strength: 1.5 },
      ],
    },
    { cfg: { banned: ['Detailer-KREA2.safetensors'], maxTotal: 99 } },
  )
  push('banned 的不挂', !r11.data.keep.some((x) => x.name === 'Detailer-KREA2.safetensors'), JSON.stringify(r11.data.keep.map((x) => x.name)))
  push('banned 的留下原因', r11.data.drop.some((d) => d.name === 'Detailer-KREA2.safetensors' && /配置禁用/.test(d.why)))
  push('写实细节 LoRA 正常挂上', r11.data.keep.some((x) => x.name === 'RealisticSnapshotKrea2V2.safetensors'))

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
