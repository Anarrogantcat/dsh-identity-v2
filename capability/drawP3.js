/** P3 命令汇合层：三视图/分块细节走已有 draw/inpaint；其余转控制或群像模块。 */
import { draw } from './draw.js'
import { resolveImages, runInpaint } from './drawEdit.js'
import { runControlCommand } from './drawControl.js'
import { runCrowdCommand } from './drawCrowd.js'
import { resolvePacks } from './promptPacks.js'

export async function runP3Command(command, cfg = {}, params = {}) {
  const args = String(params?.text ?? '').trim()
  if (command === '三视图') {
    if (!args) return { ok: false, code: 'bad_request', error: '用法：#三视图 <角色描述>（带角色参考可用「画你」/角色名；会应用 F/B/H 三视图提示包）' }
    const ev = params?.ev ?? {}
    const scene = params?.scene ?? ev.scene ?? 'web'
    const userKey = String(params?.userKey ?? ev.who ?? 'tri-view')
    const groupKey = String(params?.groupKey ?? (scene === 'group' ? String(ev.scope ?? '').replace(/^group:/, '') : ''))
    // 提示包在 draw 里只在“短句自动增强”时加 suffix；长描述会被 preserveAll 跳过，
    // 所以这里把 F/B/H 布局 suffix 显式拼进正文，关掉自动增强避免重复。
    const pack = resolvePacks(`三视图 ${args}`, cfg?.draw?.promptPacks ?? [])
    const suffix = String(pack?.suffix ?? '').trim()
    const triCfg = { ...cfg, draw: { ...(cfg?.draw ?? {}), promptEnrich: false } }
    const r = await draw({
      text: `画三视图，${args}${suffix ? `，${suffix}` : ''}`, cfg: triCfg, scene, userKey, groupKey,
      scope: params?.scope ?? ev.scope, source: 'tri-view', target: 'none', who: userKey,
    })
    if (!r?.ok) return { ok: false, code: r?.code ?? 'tri_view_failed', error: `三视图失败：${r?.error ?? r?.data?.say ?? '未知原因'}` }
    return { ok: true, data: { say: '三视图整板已完成（F/B/H 提示包生效，单张输出）。', saved: r.data?.saved ?? null } }
  }
  if (command === '细节增强') {
    if (!args) return { ok: false, code: 'bad_request', error: '用法：#细节增强 <要增强的细节>（带两张图：原图 + 白改黑留 mask；仅增强白区细节，区外回贴原像素）' }
    const images = await resolveImages(params)
    if (images.length < 2) return { ok: false, code: 'need_mask', error: '细节增强要带两张图：第一张原图，第二张遮罩图（白色=增强区域，黑色=保留原样，同尺寸）' }
    const prompt = `只增强图1白色遮罩区域内的细节与质感：${args}。保持人物身份、内容、构图和光线不变，白色区域更清晰自然，黑色遮罩区域保持原样，不要添加或删除物体，不要添加文字。`
    return runInpaint({ cfg, params, command, prompt, images, request: `#细节增强 ${args}` })
  }
  if (['线稿上色', '边缘锁', '区域'].includes(command)) return runControlCommand(command, cfg, params)
  if (['群像', '街景群像', '主次景深'].includes(command)) return runCrowdCommand(command, cfg, params)
  return { ok: false, code: 'unknown_command', error: `未知 P3 命令：${command}` }
}
