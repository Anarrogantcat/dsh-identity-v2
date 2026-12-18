/**
 * 内置能力清单：注册表落地（阶段 7）。
 *
 * 为什么单独一个文件：
 *   registry 是「谁在跑」的表，命令层是「用户说了什么」的解析，
 *   这里负责把两者之间的**具体实现**装进去。
 *   以前 commands.js 里直接 `await import('../capability/draw.js')`：
 *   命令层认识 draw、认识 queue，等于把能力实现钉死在命令层 ——
 *   换模型、换 TTS、加一个「帮我找图」的能力都要改命令层。
 *
 * 一条底线：**core 不认识具体能力**。
 *   · 命令层只拿 id（`画`/`语音`/…）去注册表问「谁负责」；
 *   · 能力自己知道要用哪个模块、超时多久、失败怎么说。
 *   · 所以 `capabilityEntries()` 只能被 bootstrap 动态 import，
 *     core 里出现 `../capability/` 的静态 import 会被 G7 判红。
 *
 * id 用用户的命令名而不是实现名：
 *   `画` 背后今天是 ComfyUI，明天换成别家，命令层一个字都不用动。
 */

/**
 * 内置能力条目。每个条目直接喂给 registry.registerCapability。
 *
 * run 收到的参数是 `{ cfg, params, logger, llm }`（registry 的契约）：
 *   · params 里塞的是命令层给的 `{ text, ev, scene }`；
 *   · registry **不会**替我们传 ev —— 这点踩过，能力里拿不到事件就画不出角色。
 *
 * 成功统一返回 `{ ok: true, data }`：
 *   · `data.say`   —— 直接给人看的一句话；
 *   · `data.media` —— 图，交给上层发（通道能力不足时由 outbound 降级）；
 *   · `data.voice` —— 语音文本，合成交给连接层。
 * 失败返回 `{ ok: false, code, error }`，error 是能直接给人看的原因。
 *
 * @returns {Array<object>} registry 能直接注册的条目
 */
import { isOwnerEvent } from '../core/gate.js'
import { history as drawHistory, formatHistory } from '../core/drawHistory.js'

// 单张/批量出图都可能遇到大画布、MOSS 50 步或排队；注册表超时不能比实际主链更早误杀。
const DRAW_SINGLE_TIMEOUT_MS = 15 * 60_000
const DRAW_SERIES_TIMEOUT_MS = 60 * 60_000

export function capabilityEntries() {
  return [
    {
      id: '清显存',
      provider: 'comfyui',
      timeoutMs: 30_000,
      async run({ cfg, params }) {
        const { freeComfyMemory } = await import('./draw.js')
        const r = await freeComfyMemory(cfg)
        if (!r.ok) return { ok: false, code: 'error', error: r.reason }
        return { ok: true, data: { say: r.say } }
      },
    },
    {
      id: '画',
      provider: 'comfyui',
      // 生图比普通能力慢得多（排队 + ComfyUI 出图），默认 30s 会误杀
      timeoutMs: DRAW_SINGLE_TIMEOUT_MS,
      async run({ cfg, params }) {
        const text = String(params?.text ?? '').trim()
        if (!text) return { ok: false, code: 'bad_request', error: '用法：#画 <想画什么>' }

        // 「#画 清空」：把这号人的重画记录清掉（core/drawRecent 的 clearDraws 唯一真实入口，
        // 不然那个导出只被自检用过，gate 会算「零调用导出」）。
        if (/^(清空|重置|forget)$/i.test(text)) {
          const { clearDraws } = await import('../core/drawRecent.js')
          // 记忆是按会话（scope）存的：mind 写的是 ev.scope，这里必须同一个 key
          const key = String(params?.ev?.scope ?? params?.userKey ?? params?.ev?.who ?? '')
          const n = clearDraws(key)
          return { ok: true, data: { say: n > 0 ? `重画记录清掉啦（${n} 条）。` : '本来就没记着要重画的。', saved: null } }
        }

        // draw 是重模块（ComfyUI 客户端、工作流、LoRA），用到再加载：
        // 进程起来时不该为「可能一辈子不画图」付这份启动成本。
        const { draw } = await import('./draw.js')
        const ev = params?.ev
        const scene = params?.scene ?? ev?.scene
        const r = await draw({
          text,
          cfg,
          ev,
          scene,
          scope: params?.scope ?? ev?.scope,
          source: params?.source ?? 'command',
          target: params?.target,
          // 聊天里带的图 → 参考图/图生图（draw 内部转参考图目录并内置映射出口）。
          // 2026-12-08 主人问「小说角色一致」时发现：#画 命令路没转发媒体，
          // 只有自然语言那条路转发，带图说「#画 …」会被当纯文字画。
          media: Array.isArray(ev?.media) ? ev.media : undefined,
          // 存盘分类靠这三样：群聊图进「群-<id>」、私聊进「私聊-<id>」。
          // 不传 → saveDrawing 按 web 处理 → 全落「群-0」（2026-12-08 的坑）。
          userKey: params?.userKey ?? ev?.who,
          // 谁在画：角色库按 owner 分库（群友各有各的脸库）
          who: params?.userKey ?? ev?.who,
          groupKey: params?.groupKey ?? (scene === 'group' ? String(ev?.scope ?? '').replace(/^group:/, '') : ''),
          // 分支由命令层选（#画 快速 … / #生图场景 …），能力层不猜
          branch: params?.branch,
        })
        if (!r?.ok) {
          return {
            ok: false,
            code: r?.code ?? 'error',
            error: `画不出来：${r?.error ?? r?.data?.say ?? r?.diag?.say ?? '未知原因'}`,
          }
        }
        // 图的字节不跨能力边界（data 会被注册表原样回传，太大）：
        // 落盘路径已经写进 data.saved.path，媒体段由命令层按那组字段拼。
        return { ok: true, data: { say: r.data?.say ?? '画好了，瞧瞧。', saved: r.data?.saved ?? null } }
      },
    },
    {
      id: '矩阵',
      provider: 'comfyui',
      timeoutMs: DRAW_SERIES_TIMEOUT_MS,
      async run({ cfg, params }) {
        const { parseSeedMatrixArgs, runSeedMatrix } = await import('./drawMatrix.js')
        const parsed = parseSeedMatrixArgs(params?.text ?? '')
        if (!parsed.ok) return { ok: false, code: 'matrix_args', error: parsed.error }
        const r = await runSeedMatrix({
          seeds: parsed.seeds, prompt: parsed.prompt, cfg,
          scene: params?.scene ?? 'web',
          userKey: params?.userKey ?? 'matrix',
          groupKey: params?.groupKey ?? '',
        })
        if (!r.ok) return { ok: false, code: 'matrix_failed', error: `种子矩阵失败：${r.error || '未知原因'}` }
        return {
          ok: true,
          data: {
            say: `种子矩阵完成：${r.okCount}/${r.results.length} 张成功（种子 ${r.results.map((x) => x.seed).join(', ')}）${r.failCount ? `，${r.failCount} 张失败` : ''}。`,
            media: r.media,
          },
        }
      },
    },
    {
      id: '差分',
      provider: 'comfyui',
      timeoutMs: DRAW_SERIES_TIMEOUT_MS,
      async run({ cfg, params }) {
        const { parseVariantArgs, runVariantSheet } = await import('./drawVariants.js')
        const parsed = parseVariantArgs(params?.text ?? '')
        if (!parsed.ok) return { ok: false, code: 'variant_args', error: parsed.error }
        const r = await runVariantSheet({
          type: parsed.type, prompt: parsed.prompt, cfg,
          scene: params?.scene ?? 'web',
          userKey: params?.userKey ?? 'variants',
          groupKey: params?.groupKey ?? '',
        })
        if (!r.ok) return { ok: false, code: 'variants_failed', error: `角色差分失败：${r.error || '未知原因'}` }
        return {
          ok: true,
          data: {
            say: `角色${parsed.type}差分：${r.okCount}/${r.results.length} 张成功${r.failCount ? `，${r.failCount} 张失败` : ''}。`,
            media: r.media,
          },
        }
      },
    },
    // P2 编辑与修复：指令类复用 draw edit；mask/扩图/抠图走同一队列+落盘+历史出口。
    ...['换装', '换背景', '换天气', '消除', '修手', '修脸', '修丝袜', '重打光', '老图修复', '局部重绘', '扩图', '抠图'].map((id) => ({
      id,
      provider: 'comfyui',
      timeoutMs: DRAW_SINGLE_TIMEOUT_MS,
      async run({ cfg, params }) {
        const { runEditCommand } = await import('./drawEdit.js')
        return runEditCommand(id, cfg, params)
      },
    })),
    // P3 控制/三视图/分块细节/群像/主次景深。
    ...['线稿上色', '边缘锁', '区域', '细节增强', '三视图', '群像', '街景群像', '主次景深'].map((id) => ({
      id,
      provider: 'comfyui',
      timeoutMs: DRAW_SINGLE_TIMEOUT_MS,
      async run({ cfg, params }) {
        const { runP3Command } = await import('./drawP3.js')
        return runP3Command(id, cfg, params)
      },
    })),
    // P4 模板/排版/高清/材质。
    ...['电脑壁纸', '手机壁纸', '电影宽银幕', '卡牌立绘', '轻小说封面', '卡牌排版', '九宫格', '超分', '无字净图', '材质'].map((id) => ({
      id,
      provider: 'comfyui',
      timeoutMs: DRAW_SINGLE_TIMEOUT_MS,
      async run({ cfg, params }) {
        const { runTemplateCommand } = await import('./drawTemplates.js')
        return runTemplateCommand(id, cfg, params)
      },
    })),
    // P5 批量与自动化：参数矩阵/批量任务/任务表/续跑。
    ...['参数矩阵', '批量任务', '续跑'].map((id) => ({
      id,
      provider: 'comfyui',
      timeoutMs: DRAW_SERIES_TIMEOUT_MS,
      async run({ cfg, params }) {
        const q = await import('./taskQueue.js')
        const fn = id === '参数矩阵' ? q.runMatrixCommand : id === '批量任务' ? q.runBatchCommand : q.resumeCommand
        return fn(cfg, params)
      },
    })),
    {
      id: '任务表',
      provider: 'comfyui',
      timeoutMs: DRAW_SINGLE_TIMEOUT_MS,
      async run({ cfg, params }) {
        const q = await import('./taskQueue.js')
        return q.taskTableCommand(cfg, params)
      },
    },
    // P6 收口：多图参考/风格迁移/风格混合/白模渲染/概念图。
    ...['多图参考', '风格迁移', '风格混合', '白模渲染', '室内概念', '产品概念', '建筑概念'].map((id) => ({
      id,
      provider: 'comfyui',
      timeoutMs: DRAW_SINGLE_TIMEOUT_MS,
      async run({ cfg, params }) {
        const { runExtraCommand } = await import('./drawExtras.js')
        return runExtraCommand(id, cfg, params)
      },
    })),
    {
      id: '画状态',
      provider: 'comfyui',
      async run({ cfg }) {
        // queue.js 以前根本不导出 status，这里恒走兜底那句「队列还没起来」——
        // 一句永远为真的兜底，比不写还误导：人问「怎么这么慢」查到这里会以为没接上。
        const q = await import('./queue.js')
        const status = typeof q.status === 'function' ? q.status() : null
        const waiting = typeof q.list === 'function' ? q.list() : []
        const st = status ?? {}
        // 引擎一行：换架构之后「现在到底用哪套」必须自报，否则排查全靠猜（2026-12-08 19:40）
        const dd = cfg?.draw ?? {}
        const moss = dd.moss ?? {}
        const engineLine =
          String(dd.engine ?? 'krea2') === 'moss'
            ? `引擎：MOSS（${moss.model ?? 'dirty'} · ${moss.fast === true ? `轻量档 ${moss.fastSteps ?? 25} 步 cfg${moss.fastCfg ?? 3}` : `质量档 ${moss.fineSteps ?? 50} 步 cfg${moss.fineCfg ?? 3} ${moss.fineSampler ?? 'euler'}/${moss.fineScheduler ?? 'sgm_uniform'} · Spectrum ${moss.spectrum !== false ? '开' : '关'}`}）`
            : String(dd.engine ?? 'krea2') === 'qwen'
              ? '引擎：Qwen-Image 2.1 Turbo（9 步 · 海报/带字；具体做法分支仍走原路）'
              : `引擎：Krea2（${dd.baseModel ?? 'Muse V4 fp8'} · 二采${dd.twoStage === false ? '关' : '开'}）`
        const ov = Array.isArray(dd.loras?.overlay) ? dd.loras.overlay.filter(Boolean) : []
        const overlayLine = ov.length
          ? `手动 LoRA：${ov.map((x) => `${x.name}×${x.strength ?? 0.7}（${x.engine || 'krea2'}）`).join('、')}`
          : '手动 LoRA：无（用 #lora 叠；MOSS 风格/NSFW 条可手动点）'
        let lastPlan = null
        try {
          const scope = String(params?.scope ?? params?.ev?.scope ?? '').trim()
          const hh = await drawHistory({ scope, limit: 1 })
          lastPlan = hh?.items?.[0]?.plan ?? null
        } catch { /* status must not fail just because history isn't available */ }
        const planLine = lastPlan
          ? `上一张 plan：${lastPlan.engine || '?'} / ${lastPlan.branch || '-'} · ${lastPlan.canvas?.width || '?'}×${lastPlan.canvas?.height || '?'} · ${lastPlan.resolution?.mode || '?'}${lastPlan.moss?.profile ? ` · ${lastPlan.moss.profile}` : ''}${lastPlan.moss?.spectrum ? ` · Spectrum ${lastPlan.moss.spectrum.enabled ? '实际启用' : lastPlan.moss.spectrum.fallback ? '已回退' : '停'}${lastPlan.moss.spectrum.fallback ? `（${lastPlan.moss.spectrum.fallback.reason}）` : ''}` : ''}${lastPlan.loras?.drop?.length ? ` · LoRA 丢弃 ${lastPlan.loras.drop.length} 条` : ''}`
          : '上一张 plan：还没有记录'
        if (!st.started) {
          return { ok: true, data: { say: `${engineLine}\n${overlayLine}\n${planLine}\n画图队列还没支起来（还没人让本鱼画过）。` } }
        }
        const lines = [
          engineLine,
          overlayLine,
          planLine,
          `队列：跑 ${st.running ?? 0}，等 ${st.pending ?? 0}，并发 ${st.concurrency ?? '-'}，队满上限 ${st.maxPending ?? '-'}`,
        ]
        if (waiting.length) {
          lines.push('排着的：')
          for (const [i, w] of waiting.entries()) {
            const who = w.scene === 'dm' ? '私聊' : w.groupKey ? `群 ${w.groupKey}` : '未知'
            lines.push(`  ${i + 1}. ${who} 等了 ${Math.round((w.waitedMs ?? 0) / 1000)} 秒`)
          }
          lines.push('要撤自己那张：#取消')
        }
        return { ok: true, data: { say: lines.join('\n') } }
      },
    },
    {
      id: '画历史',
      provider: 'comfyui',
      async run({ params }) {
        const scope = String(params?.scope ?? params?.ev?.scope ?? '').trim()
        const index = Math.max(0, Number(params?.index ?? String(params?.text ?? '').trim()) || 0)
        const h = await drawHistory({ scope, limit: 8, index })
        if (index > 0) {
          if (!h.ok || !h.item) return { ok: true, data: { say: `没找到第 ${index} 张（最近这个会话共 ${h.count ?? 0} 张）。` } }
          return { ok: true, data: { say: formatHistory({ item: h.item }) } }
        }
        if (!h.items?.length) return { ok: true, data: { say: '还没画过呢，呜。' } }
        return { ok: true, data: { say: formatHistory({ items: h.items }) } }
      },
    },
    {
      // 2026-12-11：主人要「文生视频流程」。不给图 = 文生；消息里带图 = 图生（首帧）。
      // 视频比出图还慢（16GB 卡约 2.5–3 分钟），超时给到 15 分钟。
      id: '视频',
      provider: 'comfyui',
      timeoutMs: 900_000,
      desc: '文生视频/图生视频：#视频 <描述>（带一张图就是图生视频）；#视频 帮助 看用法',
      async run({ cfg, params }) {
        const text = String(params?.text ?? '').trim()
        const ev = params?.ev ?? {}
        if (!text) {
          return { ok: false, code: 'bad_request', error: '用法：#视频 <描述>｜带图发「#视频 让她眨眼」= 图生视频（3–5 秒，约 3 分钟）' }
        }
        if (/^(帮助|help|教程|用法|怎么用)$/i.test(text)) {
          return {
            ok: true,
            data: {
              say: [
                '视频：#视频 <描述>',
                '  · 不给图 = 文生视频（Wan 2.2 14B GGUF，4 步，默认横屏 832×480、5 秒）',
                '  · 带一张图 = 图生视频（拿它当首帧动起来）：发图 + 「#视频 让她慢慢转头」',
                '  · 说「竖屏 / 9:16 / 手机壁纸」= 480×832 竖版',
                '  · 说「3秒 / 5秒」「8步」这类会照做；不写就是 5 秒 4 步',
                '  · 跑一次 2–4 分钟，出完直接发视频；落盘在出图目录的 video/ 里',
              ].join('\n'),
            },
          }
        }
        const { makeVideo, pickSizeFromText } = await import('./video.js')
        // 入站图：type 以 image 开头即可（image/png、image/jpeg 都算）
        const img = Array.isArray(ev.media)
          ? ev.media.find((m) => m && String(m.type ?? '').startsWith('image') && (m.path || m.file))
          : null
        const size = pickSizeFromText(text, null)
        const secM = text.match(/(\d+(?:\.\d+)?)\s*秒/)
        const stepM = text.match(/(\d{1,2})\s*步/)
        const r = await makeVideo(
          {
            prompt: text,
            image: img ? String(img.path ?? img.file) : '',
            width: size.width,
            height: size.height,
            seconds: secM ? Math.max(1, Math.min(10, Number(secM[1]))) : undefined,
            steps: stepM ? Math.max(2, Math.min(20, Number(stepM[1]))) : undefined,
          },
          { cfg },
        )
        if (!r?.ok) return { ok: false, code: r?.code ?? 'error', error: `视频没出来：${r?.error ?? '未知原因'}` }
        const d = r.data ?? {}
        const secs = d.seconds ?? (d.frameCount ? (d.frameCount / (d.fps || 16)).toFixed(1) : '?')
        return {
          ok: true,
          data: {
            say: `${d.mode === 'i2v' ? '图生视频' : '文生视频'}好了：${secs} 秒、${d.width}×${d.height}、${((d.bytes ?? 0) / 1024 / 1024).toFixed(1)} MB，用了 ${Math.round((d.ms ?? 0) / 1000)} 秒。`,
            media: [{ type: 'video', path: d.path, name: String(d.path ?? 'video.mp4').split(/[\\/]/).pop() }],
          },
        }
      },
    },
    {
      id: '底模',
      provider: 'comfyui',
      desc: '看/切底模：#底模 列出引擎与底模；#底模 jib|sft|base|miao|dirty|yogi 切 MOSS 底模；#底模 qwen 切 Qwen；#引擎 moss|k2|qwen 切引擎',
      async run({ cfg, params }) {
        if (!isOwnerEvent(params?.ev ?? {}, cfg)) {
          return { ok: false, code: 'not-allowed', error: '底模和引擎是全局配置，只有主人能看/改。' }
        }
        const { MOSS_MODELS } = await import('./moss.js')
        const { saveConfig } = await import('../core/infra/config.js')
        const d = cfg.draw ?? {}
        const cur = String(d.engine ?? 'krea2')
        const mossKey = String(d.moss?.model ?? 'dirty')
        const arg = String(params?.text ?? '')
          .trim()
          .toLowerCase()
          .split(/\s+/)[0]
        const k2Only = ['redmix', 'muse', 'krea2', 'k2']
        const animeAlias = ['anime', 'turbo', 'turboanime', '动漫底模']
        // Qwen 是第三个引擎而不是 MOSS 底模：单独认（2026-12-11 19:0x 主人问「不是三引擎？」）
        if (['qwen', 'qwen21', 'qwen21turbo', '千问'].includes(arg)) {
          const saved = await saveConfig({ draw: { engine: 'qwen' } })
          return {
            ok: saved?.ok !== false,
            data: { say: '好，默认引擎切到 Qwen-Image 2.1 Turbo 啦：9 步 ≈26s，海报/带字/中文标题最稳；要回写实默认就说 #引擎 k2。' },
          }
        }
        // 「#底模 表」：把 7 个底模的定位/参数/耗时/结论渲染成图卡（2026-12-09 主人要）
        if (['表', '图', '清单', '列表', 'card'].includes(arg)) {
          const { renderModelCard } = await import('./model-card.js')
          const { decorateRows } = await import('./model-table.js')
          const card = await renderModelCard(decorateRows(cfg))
          if (card.ok) {
            return {
              ok: true,
              data: {
                say: '底模表（14 个 · 3 引擎）：参数是实测能出好图的那组，换底模要连参数一起换。',
                media: [{ type: 'image', path: card.png, name: '底模表.png' }],
              },
            }
          }
          return { ok: false, code: 'card_failed', data: { say: `底模表没渲染出来：${card.reason}` } }
        }
        // 「#底模 压测」：本机 87 支 LoRA 逐支实跑的结论（实时卡，2026-12-09 主人要）
        if (arg === '压测' || arg === 'probe' || /压测|probe/i.test(String(params?.text ?? ''))) {
          const { renderProbeCard } = await import('./lora-report.js')
          const probe = await renderProbeCard()
          if (!probe.ok) {
            return { ok: false, code: 'probe_failed', data: { say: `压测卡没渲染出来：${probe.reason}` } }
          }
          return {
            ok: true,
            data: {
              say: '压测结论在上面：红色是同图/秒回（底座不认，等于没装），绿色是有效。',
              media: [{ type: 'image', path: probe.png, name: 'LoRA压测.png' }],
            },
          }
        }
        if (animeAlias.includes(arg)) {
          await saveConfig({ draw: { engine: 'krea2', animeModel: 'dedicated' } })
          return { ok: true, data: { say: '好，动漫改走专用底模啦（8+8 步，约 100 秒，纯二次元）。想回半写实就说「用 RedMix 画」。' } }
        }
        if (arg && (MOSS_MODELS[arg] || k2Only.includes(arg))) {
          if (k2Only.includes(arg)) {
            const r = await saveConfig({ draw: { engine: 'krea2' } })
            return {
              ok: r?.ok !== false,
              data: {
                say: '好，引擎切到 Krea2 啦（模板固定 RedMix fp8；想换 K2 底模要改模板，跟我说具体哪条）。',
              },
            }
          }
          await saveConfig({ draw: { engine: 'moss', moss: { model: arg } } })
          return { ok: true, data: { say: `好，MOSS 底模换成「${arg}」啦：${MOSS_MODELS[arg]}` } }
        }
        const mark = (k) => (k === mossKey ? ' ✔' : '')
        const lines = [
          `引擎：${cur === 'moss' ? 'MOSS（默认）' : cur === 'qwen' ? 'Qwen-Image 2.1 Turbo' : 'Krea2'}　切引擎：#引擎 moss / #引擎 k2 / #引擎 qwen`,
          'MOSS 底模（#底模 <名字> 切换；发「#底模 表」看参数/耗时/结论图卡）：',
          `  dirty${mark('dirty')} 写实默认：皮肤/发丝最细`,
          `  sft${mark('sft')} 动漫默认：纯二次元最稳`,
          `  base${mark('base')} 自由/风格底：偏写实，动漫要靠 LoRA 拉`,
          `  miao${mark('miao')} 动漫备选：脸更甜但可能加日式标题字`,
          `  jib${mark('jib')} 熟龄/御姐（JibMix fp8）：实测 28-30 岁感`,
          `  jibbf${mark('jibbf')} 同 jib，bf16 画质略好、慢一点`,
          `  yogi${mark('yogi')} 熟龄写实（SDXL 支线，必须带 dmd2）：30 岁左右`,
          'Krea2（#底模 redmix 切回去）：',
          `  redmix${cur === 'krea2' ? ' ✔' : ''} 写实（模板固定）`,
          '  anime / turbo  动漫专用底模 krea2_turbo_anime（说「用动漫底模画」也行；≈100s）',
          `Qwen（#底模 qwen 或 #引擎 qwen 切换）：qwen21turbo 海报/带字/中文标题 9 步 ≈26s${cur === 'qwen' ? ' ✔' : ''}`,
          'LoRA 不用手挂：说到「柔光/电影感/写实/忧郁/胸/臀」等词会自动挂对应条（#lora 看本机清单）。',
        ]
        return { ok: true, data: { say: lines.join('\n') } }
      },
    },
    {
      id: '引擎',
      provider: 'comfyui',
      desc: '切换生图引擎：#引擎 moss / #引擎 k2 / #引擎 qwen（也可以在一次请求里说「用 MOSS 画 / 用 Qwen 画」）',
      async run({ cfg, params }) {
        if (!isOwnerEvent(params?.ev ?? {}, cfg)) {
          return { ok: false, code: 'not-allowed', error: '生图引擎是全局配置，只有主人能改。' }
        }
        const { saveConfig } = await import('../core/infra/config.js')
        const a = String(params?.text ?? '')
          .trim()
          .toLowerCase()
        if (!a) return { ok: true, data: { say: '用法：#引擎 moss / #引擎 k2 / #引擎 qwen' } }
        const moss = /^moss|蘑菇|^m$/.test(a)
        const k2 = /^k2|krea|^k$/.test(a)
        const qwen = /^qwen|千问|^q$/.test(a)
        if (!moss && !k2 && !qwen) return { ok: false, error: '只认 moss / k2 / qwen（#引擎 moss / #引擎 k2 / #引擎 qwen）' }
        await saveConfig({ draw: { engine: qwen ? 'qwen' : moss ? 'moss' : 'krea2' } })
        return {
          ok: true,
          data: {
            say: qwen
              ? '好，默认引擎切到 Qwen-Image 2.1 Turbo 啦（9 步、海报/带字最稳；动漫/图生图这类具体做法还是会走原分支）。'
              : moss
                ? '好，默认引擎切到 MOSS 啦。'
                : '好，默认引擎切回 Krea2 啦。',
          },
        }
      },
    },

    {
      id: '定妆',
      provider: 'comfyui',
      desc: '锁角色脸（每人一个脸库）：#定妆 林月（带图或取最近一张）→ 之后画林月/画这个角色都带上它；#定妆 列表；#定妆 林月 清空',
      async run({ cfg, params }) {
        let text = String(params?.text ?? '').trim()
        const ev = params?.ev ?? {}
        const me = String(ev.who ?? '')
        const isOwner = isOwnerEvent(ev, cfg)
        const { readdir, stat, copyFile, mkdir } = await import('node:fs/promises')
        const path = await import('node:path')
        const { dataPath } = await import('../core/infra/store.js')
        const { saveConfig } = await import('../core/infra/config.js')
        const { registerRoot } = await import('../core/privacy.js')
        const { characterKeyOf } = await import('./draw.js')

        const all = Array.isArray(cfg?.draw?.characters) ? cfg.draw.characters : []
        const roots = () => (Array.isArray(cfg?.privacy?.fileRoots) ? cfg.privacy.fileRoots : [])
        const slug = (n) => String(n).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 32)
        const meKey = characterKeyOf(cfg, me, ev.scope)
        const isMine = (c) => String(c?.owner ?? '') === meKey || String(c?.owner ?? '') === me
        // 自己看得见的：自己的 + 主人锁的公共角色
        const visible = all.filter((c) => !c.owner || isMine(c))
        const canEdit = (c) => (c.owner ? isMine(c) : isOwner)

        // 列表：她 + 自己可见的角色
        if (/^(列表|名单|ls)$/i.test(text)) {
          const lines = []
          if (cfg?.draw?.character) lines.push('她的脸：已定妆')
          if (visible.length) {
            // 编号和「画 #N / 画 N」对齐：最近锁的在前（pickCharacter 的编号也是这个顺序）
            const ordered = [...visible].sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0))
            lines.push(`角色（${ordered.length}；说「画 #2」或「画 2」就选第 2 个）：`)
            for (const [i, c] of ordered.entries()) lines.push(`  ${i + 1}. ${c.name}${c.owner ? '' : '（公共）'}`)
          }
          return { ok: true, data: { say: lines.length ? lines.join('\n') : '还没锁过任何脸。' } }
        }

        // 全部清空：主人清全部（含她自己的脸）；别人只清自己的角色
        if (/^(全部清空|清空全部|都清掉|全都忘了)$/.test(text)) {
          if (!isOwner) {
            const left = all.filter((c) => !c.owner || !isMine(c))
            const r = await saveConfig({ draw: { characters: left } })
            return r?.ok
              ? { ok: true, data: { say: '好，你自己的角色脸都清掉了（公共角色还在）。' } }
              : { ok: false, code: 'save_failed', error: '角色配置没写进去' }
          }
          const r = await saveConfig({ draw: { character: '', characters: [] } })
          return r?.ok
            ? { ok: true, data: { say: '好，她的脸和所有角色都忘掉了。呜。' } }
            : { ok: false, code: 'save_failed', error: '没能清掉定妆图（配置没写进去）' }
        }

        // 「林月 清空」/「清空 林月」→ 只删这个角色（只能删自己的；公共的只有主人能删）
        const namedClear =
          text.match(/^(.{1,12}?)\s*(?:清空|取消|删掉|忘了|忘掉)$/) ||
          text.match(/^(?:清空|取消|删掉|忘了|忘掉)\s*(.{1,12})$/)
        if (namedClear) {
          const name = namedClear[1].trim()
          const hit = all.filter((c) => c.name === name && canEdit(c))
          if (!hit.length) {
            return { ok: false, code: 'not_found', error: `没锁过「${name}」（#定妆 列表 看有哪些）` }
          }
          const left = all.filter((c) => !(c.name === name && canEdit(c)))
          const r = await saveConfig({ draw: { characters: left } })
          return r?.ok
            ? { ok: true, data: { say: `好，忘了「${name}」。` } }
            : { ok: false, code: 'save_failed', error: '角色配置没写进去' }
        }

        // 光说清空 → 清掉她的脸（只给主人：那是她自己的脸）
        if (/^(清空|取消|忘了|忘掉)$/.test(text)) {
          if (!isOwner) return { ok: false, code: 'not-allowed', error: '她的脸只有主人能改；要清自己的角色写「#定妆 名字 清空」。' }
          const r = await saveConfig({ draw: { character: '' } })
          return r?.ok
            ? { ok: true, data: { say: '好，忘了那张脸：以后按描述画。' } }
            : { ok: false, code: 'save_failed', error: '没能清掉定妆图（配置没写进去）' }
        }

        // 「#定妆 林月 2」/「#定妆 林月 第2张」= 最近这批里第 2 张（抽卡一次出几张时挑一张）
        let pickIndex = 0
        const pickM = text.match(/^(.*?)\s*(?:第\s*)?(\d{1,2})\s*张?$/)
        if (pickM && /[\u4e00-\u9fa5A-Za-z]/.test(pickM[1])) {
          pickIndex = Number(pickM[2])
          text = pickM[1].trim()
        }

        // 名字：去掉「锁住 / 记住 / 叫」这类口头词
        let name = text
          .replace(/^(?:锁住|锁定|记住|记下|保存|存下|把|将)\s*/, '')
          .replace(/^(?:这个|那个)?(?:角色|人物|脸|图)\s*/, '')
          .replace(/^(?:叫做|叫|名字是|名为|名)\s*/, '')
          .replace(/[「」『』"']/g, '')
          .trim()
        if (name.length > 12) name = name.slice(0, 12)
        // 她说的是她自己 → 走 character（她的脸）
        const isHer = !name || /^(我|我自己|大肥鱼|她的脸|她的样子)$/.test(name)
        if (isHer && !isOwner) {
          return { ok: false, code: 'not-allowed', error: '她的脸只有主人能改：换一张图 + 名字（#定妆 林月）锁角色吧。' }
        }
        if (!isHer && !/^[\u4e00-\u9fa5A-Za-z0-9_·]+$/.test(name)) {
          return { ok: false, code: 'bad_name', error: '角色名只支持中英文数字（1-12 字）' }
        }

        // 来源：这次带的图优先；没带就取最近画的一张（「锁定生成的第一张图」）
        let src = ''
        if (Array.isArray(ev.media)) {
          const img = ev.media.find((m) => m && m.type === 'image' && (m.path || m.file))
          if (img) src = String(img.path ?? img.file)
        }
        if (!src) {
          const { resolveOutDir } = await import('./draw.js')
          const root = resolveOutDir(cfg?.draw ?? {})
          const found = []
          const walk = async (d, depth) => {
            let items = []
            try { items = await readdir(d, { withFileTypes: true }) } catch { return }
            for (const it of items) {
              const p = path.join(d, it.name ?? String(it))
              if (it.isDirectory?.()) { if (depth > 0) await walk(p, depth - 1) } else if (/\.(png|jpe?g|webp)$/i.test(p)) {
                const st = await stat(p).catch(() => null)
                if (st) found.push({ p, t: st.mtimeMs })
              }
            }
          }
          await walk(root, 1)
          found.sort((a, b) => b.t - a.t)
          // 同一批（30 分钟内）按时间正序：1 = 最早那张，默认 = 最新那张
          if (found.length) {
            if (pickIndex >= 1) {
              const batch = found.filter((f) => Math.abs(found[0].t - f.t) <= 30 * 60 * 1000)
              const ordered = [...batch].sort((a, b) => a.t - b.t)
              const hit = ordered[pickIndex - 1]
              if (!hit) {
                return {
                  ok: false,
                  code: 'no_image',
                  error: `这批图只有 ${ordered.length} 张，没有第 ${pickIndex} 张`,
                }
              }
              src = hit.p
            } else {
              src = found[0].p
            }
          }
        }
        if (!src) {
          return { ok: false, code: 'no_image', error: '没找到图：先画一张，或者带上图再 #定妆。' }
        }

        const dir = isHer ? dataPath('character') : dataPath('characters')
        await mkdir(dir, { recursive: true })
        const ext = path.extname(src) || '.png'
        // 非主人的私有角色文件名带上人物 key，避免同名角色互相覆盖图片文件。
        const file = isHer ? 'face' : (isOwner ? slug(name) : `${slug(name)}__${slug(me)}`)
        const dst = path.join(dir, `${file}${ext}`)
        await copyFile(src, dst)
        registerRoot(cfg, dir)

        if (isHer) {
          const r = await saveConfig({ draw: { character: dst }, privacy: { fileRoots: roots() } })
          if (!r?.ok) return { ok: false, code: 'save_failed', error: '记住了图，但配置没写进去（下次还得再定一次）' }
          return { ok: true, data: { say: '记住啦，以后「画你 / 画大肥鱼」都带上这张脸（#定妆 清空能取消）。' } }
        }

        // 角色分库：主人锁的是公共角色（owner 空，谁都能画），群友锁的是自己的（只有自己看得见）
        // 与 draw.characterKeyOf 同口径：characterPerScope=true 时必须存带 scope 的 owner，否则之后选不中。
        const owner = isOwner ? '' : meKey
        const left = all.filter((c) => !(c.name === name && (owner ? isMine(c) : !c.owner)))
        left.push({ name, path: dst, at: Date.now(), owner })
        const r = await saveConfig({ draw: { characters: left }, privacy: { fileRoots: roots() } })
        if (!r?.ok) return { ok: false, code: 'save_failed', error: '记住了图，但配置没写进去（下次还得再定一次）' }
        return {
          ok: true,
          data: { say: `记住啦，「${name}」这张脸：以后说「画${name}」或「画这个角色」都带上它（#定妆 ${name} 清空能取消）。` },
        }
      },
    },
    {
      id: '角色',
      provider: 'comfyui',
      desc: '角色卡：存一段人设描写（外貌/性格/常穿），画这个角色时自动拼进提示词；#角色 林月：黑长直、冷感｜#角色 列表｜#角色 林月 删',
      async run({ cfg, params }) {
        const text = String(params?.text ?? '').trim()
        const ev = params?.ev ?? {}
        const me = String(ev.who ?? '')
        const { saveConfig } = await import('../core/infra/config.js')
        const isOwner = isOwnerEvent(ev, cfg)
        const d = cfg?.draw ?? {}
        const all = Array.isArray(d.characterCards) ? d.characterCards : []
        const visible = all.filter((c) => !c.owner || String(c.owner) === me)
        const mine = (c) => String(c.owner ?? '') === me || (!c.owner && isOwner)

        if (!text || /^(列表|名单|ls)$/i.test(text)) {
          if (!visible.length) return { ok: true, data: { say: '还没有角色卡。写「#角色 林月：黑长直、冷感」就存一张。' } }
          const lines = ['角色卡（' + visible.length + '）：']
          for (const [i, c] of visible.entries()) lines.push('  ' + (i + 1) + '. ' + c.name + '：' + String(c.desc ?? '').slice(0, 60))
          return { ok: true, data: { say: lines.join('\n') } }
        }

        const del = text.match(/^(?:删|删除|忘了)\s*(.+)$/) ?? text.match(/^(.+?)\s*(?:删|删除|忘掉)$/)
        if (del) {
          const name = del[1].trim()
          const hit = all.find((c) => c.name === name && mine(c))
          if (!hit) return { ok: false, code: 'not_found', error: '没这张卡（你自己的卡才删得掉）：' + name }
          const next = all.filter((c) => c !== hit)
          const r = await saveConfig({ draw: { characterCards: next } })
          return r?.ok ? { ok: true, data: { say: '删掉了「' + name + '」的角色卡。' } } : { ok: false, code: 'save_failed', error: '没写进配置' }
        }

        const m = text.match(/^([^:：]{1,24})\s*[:：]\s*([\s\S]{1,400})$/)
        if (!m) return { ok: false, code: 'bad_args', error: '写法：「#角色 林月：黑长直、冷感、常穿白衬衫黑裙」；看全部用「#角色 列表」。' }
        const name = m[1].trim()
        const desc = m[2].trim().replace(/\s+/g, ' ')
        const rest = all.filter((c) => !(c.name === name && mine(c)))
        // 主人建的卡是公共的（所有群友/小说作者都能用）；群友建的只有自己看得见
        const next = [...rest, { name, desc, owner: isOwner ? '' : me, at: Date.now() }]
        const r = await saveConfig({ draw: { characterCards: next } })
        if (!r?.ok) return { ok: false, code: 'save_failed', error: '没写进配置' }
        return { ok: true, data: { say: '存好了：「' + name + '」——' + desc.slice(0, 40) + '。以后画 ' + name + ' 会自动带上这段人设。' } }
      },
    },

    {
      id: '语音',
      provider: 'tts',
      async run({ params }) {
        const text = String(params?.text ?? '').trim()
        if (!text) return { ok: false, code: 'bad_request', error: '用法：#语音 <要念的话>' }
        // 只回文本：真正的语音合成在连接层（qq-link），核心不碰协议细节。
        return { ok: true, data: { voice: text } }
      },
    },
    {
      id: '取消',
      provider: 'comfyui',
      async run({ cfg, params }) {
        const q = await import('./queue.js')
        const ev = params?.ev ?? {}
        const args = String(params?.text ?? '').trim()
        const who = String(ev.who ?? '')
        const isOwner = isOwnerEvent(ev, cfg)
        // 「全部」只给主人：排队是公共资源，谁都能一键清空等于没有队列
        if (/^(全部|all)$/i.test(args)) {
          if (!isOwner) return { ok: false, code: 'not_allowed', error: '只有主人能全部取消。' }
          const r = q.cancel({ all: true })
          const n = r?.data?.cancelled ?? 0
          return { ok: true, data: { say: n ? `撤掉啦，${n} 张不画了。` : '没有排着的哦。' } }
        }
        // 默认只撤自己的：只认 userKey，群聊里不误伤别人
        const r = q.cancel({ userKey: who || null })
        const n = r?.data?.cancelled ?? 0
        if (!n) {
          // 说清「为什么撤不掉」：画到一半的停不下来，这是常问的一句
          const st = typeof q.status === 'function' ? q.status() : null
          if (st?.running > 0) {
            return { ok: true, data: { say: '没你的排队啦。正在画的那张停不下来，画完就给你。' } }
          }
          return { ok: true, data: { say: '没有排着的哦。' } }
        }
        return { ok: true, data: { say: `撤了 ${n} 张排着的。` } }
      },
    },
  ]
}
