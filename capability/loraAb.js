/**
 * 本地 LoRA A/B：固定 prompt/seed/画质参数，跑「无候选」和「+候选」各一张。
 * 只走本地 ComfyUI/draw；不调用 LLM；证据只写本地 overlay，不自动采用。
 */
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { draw } from './draw.js'
import { setLoraAb } from './loraIntake.js'

// 1024×1024：A/B 是看候选有没有生效，不是出终稿。2K+50 步在 16G MOSS 上会拖到不可用；
// 同 prompt/seed 的方图既够看风格/细节变化，也让面板「试跑」能在可接受时间回话。
export const AB_PROMPT = '1024x1024，一位成年东方女性的半身肖像，窗边柔和自然光，写实摄影，材质清晰，皮肤纹理细腻'
export const AB_SEED = 424242

function sha(buf) {
  try { return createHash('sha256').update(buf).digest('hex') } catch { return null }
}

function stripName(list, name) {
  return Array.isArray(list) ? list.filter((x) => x && x.name !== name) : list
}

/** 构造 A/B 两份配置（纯函数，便于单测）。 */
export function buildLoraAbConfigs(cfg, entry, prompt = AB_PROMPT) {
  const base = structuredClone(cfg ?? {})
  base.draw = base.draw && typeof base.draw === 'object' ? base.draw : {}
  const d = base.draw
  const engine = entry.engine === 'moss' ? 'moss' : 'krea2'
  d.engine = engine
  d.loras = d.loras && typeof d.loras === 'object' ? d.loras : {}
  d.loras.overlay = []
  if (d.moss && typeof d.moss === 'object') {
    d.moss.loras = stripName(d.moss.loras, entry.name)
    if (d.moss.style && d.moss.style.name === entry.name) d.moss.style = false
    if (d.moss.animePreset) d.moss.animePreset.loras = stripName(d.moss.animePreset.loras, entry.name)
    if (d.moss.dmd2 === entry.name) d.moss.dmd2 = false
    // 不让其它档位的默认条干扰 A/B（只测候选；仍保留 base 的普通默认条）
    d.moss.fast = false
    d.moss.twoPass = false
    d.moss.spectrum = false
  }
  if (Array.isArray(d.loras.defaults)) {
    // 候选是 Krea2 默认条时，base 也要拿掉它，才是“无候选”基线
    d.loras.defaults = stripName(d.loras.defaults, entry.name)
  }
  const plus = structuredClone(base)
  plus.draw.loras.overlay = [{
    name: entry.name,
    strength: Number(entry.suggestedStrength ?? 0.7) || 0.7,
    engine,
    subBase: entry.subBase || '',
    role: entry.role || '',
  }]
  return { base, plus, engine, prompt, seed: AB_SEED }
}

/**
 * 跑本地 A/B。依赖注入的 drawFn 便于测试；线上默认调 capability/draw.js 的 draw。
 */
export async function runLoraAb({ cfg, entry, prompt = AB_PROMPT, drawFn = draw, seed = AB_SEED } = {}) {
  if (!entry?.name) return { ok: false, error: '缺少 LoRA 名称' }
  const built = buildLoraAbConfigs(cfg, entry, prompt)
  const outRoot = built.base.draw?.outDir ? path.join(String(built.base.draw.outDir), 'lora-ab') : path.join(os.tmpdir(), 'dsh-lora-ab')
  const runOne = async (armCfg) => {
    armCfg.draw.outDir = outRoot
    const t0 = Date.now()
    try {
      const r = await drawFn({
        text: `#画 ${prompt}`,
        cfg: armCfg,
        scene: 'web',
        source: 'lora-ab',
        userKey: 'lora-ab',
        seed: built.seed,
      })
      return {
        ok: r?.ok === true,
        error: r?.ok ? null : String(r?.error ?? r?.code ?? '失败'),
        ms: Date.now() - t0,
        path: r?.data?.saved?.path ?? null,
        sha256: r?.data?.bytes ? sha(r.data.bytes) : null,
        plan: r?.data?.plan ?? null,
      }
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err), ms: Date.now() - t0 }
    }
  }
  const base = await runOne(built.base)
  const plus = await runOne(built.plus)
  const evidence = {
    engine: built.engine,
    prompt,
    seed: built.seed,
    base,
    plus,
    same: Boolean(base.sha256 && plus.sha256 && base.sha256 === plus.sha256),
    ok: base.ok && plus.ok,
    note: '同一 prompt/seed/画质参数；未自动采用，等主人 #lora 采用',
  }
  try { await setLoraAb(entry.name, evidence) } catch { /* evidence failure must not hide images */ }
  return { ok: evidence.ok, evidence, base, plus, same: evidence.same, error: !base.ok ? base.error : (!plus.ok ? plus.error : null) }
}
