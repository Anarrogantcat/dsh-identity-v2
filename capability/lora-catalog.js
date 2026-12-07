/**
 * LoRA 目录：把「本机 ComfyUI 真装了的」和「插件自带说明」合成一份清单。
 *
 * 为什么要它：旧插件有一套 #lora 清单卡（lib/card.js + lora-notes.json），
 * 新插件只做了文本命令。用户问「本地装了哪些 LoRA、能不能自动启用」——
 * 本地列表只有 ComfyUI 知道（/object_info 的 LoraLoader.lora_name），
 * 说明只有 assets/comfyui/lora-notes.json 有；两边对不上时不能说「没有」。
 *
 * 约定：
 *   - 有说明的按 lora-notes.json 顺序排（编号与说明稳定）；
 *   - 本机有、说明里没有的排在后面，标「未登记」，不丢；
 *   - ComfyUI 连不上时只用说明表，并如实带 localError。
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const NOTES_URL = new URL('../assets/comfyui/lora-notes.json', import.meta.url)

/** 读说明表；读不到返回空数组（不抛） */
export async function readNotes() {
  try {
    const raw = await readFile(fileURLToPath(NOTES_URL), 'utf8')
    const list = JSON.parse(raw)
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/** 问 ComfyUI 要本机 LoRA 名列表 */
export async function localLoraNames(baseUrl, timeoutMs = 5000) {
  const url = String(baseUrl || '').replace(/\/+$/, '')
  if (!url) return { ok: false, names: [], error: '没配 ComfyUI 地址' }
  try {
    const res = await fetch(url + '/object_info', { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return { ok: false, names: [], error: 'ComfyUI 回 ' + res.status }
    const info = await res.json()
    const names = info?.LoraLoader?.input?.required?.lora_name?.[0]
    if (!Array.isArray(names)) return { ok: false, names: [], error: 'LoraLoader 没有 lora_name 列表' }
    return { ok: true, names, error: null }
  } catch (err) {
    return { ok: false, names: [], error: err?.message || String(err) }
  }
}

/**
 * 合并清单。
 * @returns {Promise<{ok:boolean, entries:Array<{name,label,group,desc,arch,tracked}>, total:number|null, localOk:boolean, localError:string|null}>}
 */
export async function catalog(baseUrl) {
  const notes = await readNotes()
  const local = await localLoraNames(baseUrl)

  const entries = []
  const seen = new Set()
  for (const n of notes) {
    const name = String(n?.name ?? '').trim()
    if (!name || name === '__nsfw__') continue
    seen.add(name)
    entries.push({
      name,
      label: String(n?.label || name.replace(/\.safetensors$/, '')),
      group: String(n?.group || '其它'),
      desc: String(n?.desc || ''),
      arch: String(n?.arch || ''),
      tracked: true,
    })
  }

  if (local.ok) {
    const untracked = local.names
      .filter((name) => !seen.has(name))
      .map((name) => ({
        name,
        label: name.replace(/\.safetensors$/, ''),
        group: '未登记',
        desc: '本机有，说明还没写',
        arch: '',
        tracked: false,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
    entries.push(...untracked)
  }

  return {
    ok: entries.length > 0,
    entries,
    total: local.ok ? local.names.length : null,
    localOk: local.ok,
    localError: local.error || null,
  }
}

/** 找一条：先按序号（1 起），再按名字/label 包含 */
export function pick(entries, arg) {
  const list = Array.isArray(entries) ? entries : []
  const m = String(arg ?? '').trim().match(/^(\d+)$/)
  if (m) return list[Number(m[1]) - 1] || null
  const key = String(arg ?? '').trim().toLowerCase()
  if (!key) return null
  return list.find((e) => e.name.toLowerCase().includes(key) || String(e.label).toLowerCase().includes(key)) || null
}
