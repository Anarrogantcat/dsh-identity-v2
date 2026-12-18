/**
 * P4 模板/排版/高清/材质专用入口：
 * 壁纸/宽银幕/卡牌立绘/轻小说封面（本地 HTML 排版）/卡牌排版/九宫格/无字净图/4x超分/材质。
 * 所有出图走现有 draw 或共享队列 runComfyJob；最终 PNG 走 saveDrawing + recordDraw。
 */
import path from 'node:path'
import crypto from 'node:crypto'
import { draw, saveDrawing, resolveMediaImage, readImageDims } from './draw.js'
import { runComfyJob, uploadComfy, resolveImages } from './drawEdit.js'
import { renderCoverPng, renderCardPng } from './layoutRender.js'
import { recordDraw } from '../core/drawHistory.js'
import { rememberDraw } from '../core/drawRecent.js'

const DEFAULT_COMFY = 'http://127.0.0.1:8188'

function identity(params = {}) {
  const ev = params?.ev ?? {}
  const scene = params?.scene ?? ev.scene ?? 'web'
  const userKey = String(params?.userKey ?? ev.who ?? 'templates')
  const groupKey = String(params?.groupKey ?? (scene === 'group' ? String(ev.scope ?? '').replace(/^group:/, '') : ''))
  const scope = String(params?.scope ?? ev.scope ?? '').trim() || (groupKey ? `group:${groupKey}` : userKey ? `dm:${userKey}` : 'web')
  return { scene, userKey, groupKey, scope }
}

async function runDrawTemplate({ command, prompt, cfg, params, width, height, source, seed }) {
  const { scene, userKey, groupKey, scope } = identity(params)
  const r = await draw({
    text: `#画 ${prompt}`, cfg, branch: 'fast', twoStage: false, seed,
    canvas: { width, height, why: `模板：#${command}` }, scene, userKey, groupKey, scope,
    source: `template-${command}`, target: 'none', who: userKey,
  })
  if (!r?.ok) return { ok: false, code: r?.code ?? 'template_failed', error: `模板 #${command} 出图失败：${r?.error ?? '未知原因'}` }
  return { ok: true, data: r.data, prompt, identity: { scene, userKey, groupKey, scope } }
}

function splitArgs(args) { return String(args ?? '').split(/[|｜]/).map((x) => x.trim()) }

export function parseCoverArgs(args = '') {
  const p = splitArgs(args)
  if (p.length === 2 && p[0] && p[1]) return { ok: true, title: p[0], author: '', desc: p[1] }
  if (p.length === 3 && p[0] && p[2]) return { ok: true, title: p[0], author: p[1], desc: p[2] }
  return { ok: false, error: '用法：#轻小说封面 <书名> | <作者> | <画面描述>（或省略作者：#轻小说封面 <书名> | <描述>）' }
}

export function parseCardLayoutArgs(args = '') {
  const p = splitArgs(args)
  if (p.length === 2 && p[0] && p[1]) return { ok: true, name: p[0], subtitle: '', desc: p[1] }
  if (p.length === 3 && p[0] && p[2]) return { ok: true, name: p[0], subtitle: p[1], desc: p[2] }
  return { ok: false, error: '用法：#卡牌排版 <角色名> | <描述>（或 #卡牌排版 <角色名> | <副标题> | <描述>）' }
}

const MATERIAL_TYPES = ['黑丝', '金属', '皮革', '丝绸', '战损', '真实皮肤']
export function parseMaterialArgs(args = '') {
  const m = /^(黑丝|金属|皮革|丝绸|战损|真实皮肤)(?:\s+([\s\S]+))?$/.exec(String(args ?? '').trim())
  if (!m) return { ok: false, error: `用法：#材质 <${MATERIAL_TYPES.join('|')}> <描述>` }
  return { ok: true, type: m[1], desc: String(m[2] ?? '').trim() }
}

export function materialPrompt(type, desc = '') {
  const extra = String(desc ?? '').trim()
  const base = {
    黑丝: '写实摄影，一位成年女性穿着黑色丝袜的腿部特写，细腻尼龙织纹与哑光半透明质感，黑色丝袜自然贴合腿部，无塑料反光，柔和窗边自然光，高细节',
    金属: '金属硬表面特写，拉丝不锈钢与做旧黄铜，氧化锈蚀、划痕和硬表面反射清晰，工业结构，边缘高光，高细节',
    皮革: '黑色皮革材质特写，天然皮革纹理、细密毛孔、折痕与柔和光泽，精细缝线，暗调摄影棚光，高细节',
    丝绸: '丝绸材质特写，流动的缎面褶皱、柔和顺滑高光与厚重垂坠感，细腻织纹，柔和侧光，高细节',
    战损: '战损材质特写，盔甲与金属表面布满划痕、弹痕、缺口、锈蚀和烟熏污渍，硬表面反射，工业废土风，高细节',
    真实皮肤: '写实人像摄影，一位成年女性面部特写，真实皮肤纹理，可见毛孔与细纹，自然皮肤光泽，哑光不过度磨皮，无塑料油光，柔和窗边自然光，85mm，高细节',
  }[type]
  if (!base) return ''
  return extra ? `${base}，${extra}` : base
}

export async function runMaterialCommand(cfg, params = {}) {
  const p = parseMaterialArgs(params?.text ?? '')
  if (!p.ok) return { ok: false, code: 'bad_request', error: p.error }
  const prompt = materialPrompt(p.type, p.desc)
  const { scene, userKey, groupKey, scope } = identity(params)
  const seed = Number.isFinite(Number(params?.seed)) ? Number(params.seed) : undefined
  const r = await draw({
    text: `#画 ${prompt}`, cfg, branch: 'fast', twoStage: false, seed,
    canvas: { width: 768, height: 1024, why: `材质：#${p.type}` }, scene, userKey, groupKey, scope,
    source: `material-${p.type}`, target: 'none', who: userKey,
  })
  if (!r?.ok) return { ok: false, code: r?.code ?? 'material_failed', error: `材质「${p.type}」生成失败：${r?.error ?? '未知原因'}` }
  return { ok: true, data: { say: `材质「${p.type}」已生成。`, saved: r.data?.saved ?? null } }
}

export function buildGridWorkflow({ prompt, width = 512, height = 512, seed = 1, prefix = 'dsw/grid-nine' }) {
  const wf = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'anything-v5-PrtRE.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: `anime manga storyboard panel illustration, ${prompt}, cinematic lighting, clear main subject, rich background details, no text, no speech bubbles, masterpiece, best quality`, clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'text, letters, watermark, speech bubble, lowres, bad anatomy, worst quality, blurry', clip: ['1', 1] } },
    4: { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 9 } },
    5: { class_type: 'KSampler', inputs: { seed: Math.floor(Number(seed) || 1), steps: 12, cfg: 7, sampler_name: 'dpmpp_2m', scheduler: 'karras', denoise: 1, model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0] } },
    6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    30: { class_type: 'SaveImage', inputs: { images: ['29', 0], filename_prefix: prefix } },
  }
  for (let i = 0; i < 9; i++) wf[20 + i] = { class_type: 'ImageFromBatch', inputs: { image: ['6', 0], batch_index: i, length: 1 } }
  wf[29] = { class_type: 'ImageGridComposite3x3', inputs: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`image${i + 1}`, [String(20 + i), 0]])) }
  return wf
}

export function buildUpscaleWorkflow({ sourceName, model = '4x-UltraSharp.pt', prefix = 'dsw/upscale-4x' }) {
  return {
    1: { class_type: 'LoadImage', inputs: { image: sourceName } },
    2: { class_type: 'UpscaleModelLoader', inputs: { model_name: model } },
    3: { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['2', 0], image: ['1', 0] } },
    4: { class_type: 'SaveImage', inputs: { images: ['3', 0], filename_prefix: prefix } },
  }
}

async function layoutSave({ bytes, art, cfg, params, command, request, prompt, branch, planExtra }) {
  const { scene, userKey, groupKey, scope } = identity(params)
  const saved = await saveDrawing({ bytes, scene, sender: userKey, groupId: groupKey, cfg })
  if (!saved?.ok) return { ok: false, code: 'save', error: `排版结果存不下来：${saved?.error ?? '未知原因'}` }
  const plan = {
    ...(art?.plan ?? {}), branch, engine: 'layout', canvas: { width: 1024, height: 1536, why: `模板：#${command}` },
    ...planExtra, artPath: art?.saved?.path ?? art?.data?.saved?.path ?? null, reasons: [`command:#${command}`, 'layout:html-headless'],
  }
  try {
    await recordDraw({ at: Date.now(), scope, scene, request, prompt, negative: '', seed: art?.seed ?? null, path: saved.path, branch, source: `template-${command}`, target: 'none', plan, loras: [] })
    rememberDraw(scope, { text: request, target: 'none', branch, plan, at: Date.now() })
  } catch { /* 历史失败不丢最终图 */ }
  return { ok: true, data: { say: `${command}已生成（固定版式 + 本地渲染）。`, saved: { path: saved.path, dir: saved.dir, root: saved.root, registered: saved.registered } } }
}

async function runCover(cfg, params) {
  const p = parseCoverArgs(params?.text)
  if (!p.ok) return { ok: false, code: 'bad_request', error: p.error }
  // 不在生图提示里说「封面/书名/文字/留白排版」：Krea2 容易自己把字画进插画，和本地排版叠在一起。
  const artPrompt = `日系精致插画，主体位于画面中下方，上方背景简洁干净，纯画面，高细节，场景：${p.desc}`
  const art = await runDrawTemplate({ command: '轻小说封面', prompt: artPrompt, cfg, params, width: 1024, height: 1536 })
  if (!art.ok) return art
  const artPath = art.data.saved?.path
  const rendered = await renderCoverPng({ artPath, title: p.title, author: p.author, width: 1024, height: 1536 })
  if (!rendered.ok) return { ok: false, code: 'layout_failed', error: `封面排版失败：${rendered.reason}` }
  return layoutSave({ bytes: rendered.bytes, art: { ...art.data, plan: art.data.plan ?? { engine: 'krea2', branch: 'fast' }, seed: art.data.seed }, cfg, params, command: '轻小说封面', request: `#轻小说封面 ${params?.text ?? ''}`, prompt: artPrompt, branch: 'cover-layout', planExtra: { layout: { title: p.title, author: p.author } } })
}

async function runCardLayout(cfg, params) {
  const p = parseCardLayoutArgs(params?.text)
  if (!p.ok) return { ok: false, code: 'bad_request', error: p.error }
  // 卡牌边框与名字牌由本地 HTML 固定版式绘制，生图只画干净的角色立绘，避免模型自带乱码边框字。
  const artPrompt = `角色立绘插画，角色居中，纯净深色背景，画面上下简洁，高细节，${p.desc}`
  const art = await runDrawTemplate({ command: '卡牌排版', prompt: artPrompt, cfg, params, width: 1024, height: 1536 })
  if (!art.ok) return art
  const artPath = art.data.saved?.path
  const rendered = await renderCardPng({ artPath, name: p.name, subtitle: p.subtitle, width: 1024, height: 1536 })
  if (!rendered.ok) return { ok: false, code: 'layout_failed', error: `卡牌排版失败：${rendered.reason}` }
  return layoutSave({ bytes: rendered.bytes, art: { ...art.data, plan: art.data.plan ?? { engine: 'krea2', branch: 'fast' }, seed: art.data.seed }, cfg, params, command: '卡牌排版', request: `#卡牌排版 ${params?.text ?? ''}`, prompt: artPrompt, branch: 'card-layout', planExtra: { layout: { name: p.name, subtitle: p.subtitle, rarity: 'SSR' } } })
}

async function runGrid(cfg, params) {
  const args = String(params?.text ?? '').trim()
  if (!args) return { ok: false, code: 'bad_request', error: '用法：#九宫格 <英文画面描述更稳>（SD15 一次 9 格 + ImageGridComposite3x3 合成 1536×1536）' }
  const seed = Math.floor(Math.random() * 1e12) + 1
  const workflow = buildGridWorkflow({ prompt: args, seed })
  return runComfyJob({ workflow, cfg, params, command: '九宫格', engine: 'sd15', branch: 'grid-nine', prompt: args, request: `#九宫格 ${args}`, seed, width: 1536, height: 1536, planExtra: { grid: 3, panels: 9, panelSize: [512, 512] } })
}

async function runUpscale(cfg, params) {
  const images = await resolveImages(params)
  if (!images[0]) return { ok: false, code: 'need_image', error: '超分要带一张原图，例如发送图片后发 #超分' }
  const dims = readImageDims(images[0])
  if (!dims) return { ok: false, code: 'need_images', error: '读不到原图尺寸（只支持 PNG/JPEG）' }
  const base = String(cfg?.draw?.serviceUrl ?? DEFAULT_COMFY).replace(/\/+$/, '')
  let srcName
  try { srcName = await uploadComfy(base, images[0], 'upscale') } catch (err) { return { ok: false, code: 'upload', error: String(err?.message ?? err) } }
  const model = '4x-UltraSharp.pt'
  const workflow = buildUpscaleWorkflow({ sourceName: srcName, model })
  return runComfyJob({ workflow, cfg, params, command: '超分', engine: 'upscale', branch: 'upscale-4x', prompt: `4x 超分：${model}`, request: '#超分', seed: null, width: dims.width * 4, height: dims.height * 4, planExtra: { model, scale: 4, sourceDims: dims }, checkBlank: false })
}

async function runNoText(cfg, params) {
  const args = String(params?.text ?? '').trim()
  const images = await resolveImages(params)
  if (!images[0]) return { ok: false, code: 'need_image', error: '无字净图要带一张带文字/水印的原图，例如发图后发 #无字净图 [补充]' }
  const { scene, userKey, groupKey } = identity(params)
  const prompt = `去掉图1中所有文字、数字、字母、水印、标牌文字、标题和标志，清理后自然补全周围背景，保持人物、构图、光影不变，画面中不要出现任何新文字或水印。${args ? `补充要求：${args}` : ''}`
  const r = await draw({ text: prompt, cfg, branch: 'edit', mediaFile: images[0], scene, userKey, groupKey, scope: params?.scope ?? params?.ev?.scope, source: 'no-text-clean', target: 'none', who: userKey })
  if (!r?.ok) return { ok: false, code: r?.code ?? 'clean_failed', error: `无字净图失败：${r?.error ?? '未知原因'}` }
  return { ok: true, data: { say: '无字净图已完成（去文字/水印，保留主体）。', saved: r.data?.saved ?? null } }
}

export async function runTemplateCommand(command, cfg = {}, params = {}) {
  const args = String(params?.text ?? '').trim()
  if (command === '材质') return runMaterialCommand(cfg, params)
  if (command === '电脑壁纸') {
    if (!args) return { ok: false, code: 'bad_request', error: '用法：#电脑壁纸 <描述>' }
    const r = await runDrawTemplate({ command, prompt: `电脑壁纸，宽屏构图，画面干净有层次，主体明确，高细节，${args}`, cfg, params, width: 2560, height: 1440 })
    return r.ok ? { ok: true, data: { say: '2K 电脑壁纸已生成（2560×1440）。', saved: r.data.saved ?? null } } : r
  }
  if (command === '手机壁纸') {
    if (!args) return { ok: false, code: 'bad_request', error: '用法：#手机壁纸 <描述>' }
    // 不在提示词里提「手机/壁纸/时钟/图标/界面」：实测 Krea2 会把这些词画成锁屏数字和 Dock 图标。
    const r = await runDrawTemplate({ command, prompt: `竖屏纯插画，竖构图，上方大面积干净留白，主体居中，画面唯美清新，高细节，只画插画场景，${args}`, cfg, params, width: 1536, height: 2048 })
    return r.ok ? { ok: true, data: { say: '2K 手机壁纸已生成（1536×2048）。', saved: r.data.saved ?? null } } : r
  }
  if (command === '电影宽银幕') {
    if (!args) return { ok: false, code: 'bad_request', error: '用法：#电影宽银幕 <描述>' }
    const r = await runDrawTemplate({ command, prompt: `电影宽银幕剧照，2.39:1 宽画幅电影构图，强烈电影光影，空气透视，低饱和高对比调色，${args}`, cfg, params, width: 2520, height: 1080 })
    return r.ok ? { ok: true, data: { say: '电影宽银幕已生成（2520×1080，21:9）。', saved: r.data.saved ?? null } } : r
  }
  if (command === '卡牌立绘') {
    if (!args) return { ok: false, code: 'bad_request', error: '用法：#卡牌立绘 <角色描述>' }
    const r = await runDrawTemplate({ command, prompt: `集换式卡牌角色立绘，角色居中，精致华丽边框，顶部和底部留出空白标题与属性区，不要任何文字、字母、数字、水印，干净背景，高细节，${args}`, cfg, params, width: 1024, height: 1536 })
    return r.ok ? { ok: true, data: { say: '卡牌立绘已生成（1024×1536，留标题区）。', saved: r.data.saved ?? null } } : r
  }
  if (command === '轻小说封面') return runCover(cfg, params)
  if (command === '卡牌排版') return runCardLayout(cfg, params)
  if (command === '九宫格') return runGrid(cfg, params)
  if (command === '超分') return runUpscale(cfg, params)
  if (command === '无字净图') return runNoText(cfg, params)
  return { ok: false, code: 'unknown_command', error: `未知模板命令：${command}` }
}
