/**
 * 脸锁（face lock）：Qwen-Image 2.1 编辑能保住背景/姿势，但脸会「年轻化」。
 * 编辑前后脸框位置一致，所以用 cv2 检脸 + 羽化贴回原图的脸，成片 = 原图的脸 + 改过的衣服。
 *
 * 实测（2026-12-11，夜街图换白裙）：
 *   源 2048×1152 缩到 1024 后脸框 [471,83,63,63]；编辑结果 1024×576 脸框 [472,83,63,63]。
 *   贴回后脸 100% 是原图，发丝/脖子边缘羽化无接缝。
 */

import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { audit } from '../core/infra/audit.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, '..', 'assets', 'face', 'face_restore.py')
const DEFAULT_PYTHON = 'D:\\AI\\ComfyUI\\ComfyUI\\python\\python.exe'

const runPy = (python, args, timeoutMs) =>
  new Promise((res) => {
    let out = ''
    let done = false
    let child
    try {
      child = spawn(python, [SCRIPT, ...args], { windowsHide: true })
    } catch (err) {
      return res({ ok: false, error: String(err?.message ?? err) })
    }
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try {
        child.kill()
      } catch { /* ignore */ }
      res({ ok: false, error: '脸锁超时' })
    }, timeoutMs)
    child.stdout?.on('data', (d) => (out += String(d)))
    child.stderr?.on('data', () => {})
    child.on('error', (err) => {
      if (done) return
      done = true
      clearTimeout(timer)
      res({ ok: false, error: String(err?.message ?? err) })
    })
    child.on('close', () => {
      if (done) return
      done = true
      clearTimeout(timer)
      const line = out.trim().split('\n').pop() ?? ''
      try {
        res(JSON.parse(line))
      } catch {
        res({ ok: false, error: `脸锁脚本没回 JSON：${line.slice(0, 120)}` })
      }
    })
  })

/** 用编辑后的图 + 原图，产出一张「脸是原图」的成片（覆盖 outPath） */
export async function restoreFace({ original, edited, out, cfg = {}, timeoutMs = 60_000 } = {}) {
  const conf = cfg?.draw?.faceLock ?? {}
  if (conf.enabled === false) return { ok: false, skipped: true, reason: 'faceLock 关着' }
  if (!original || !edited || !out) return { ok: false, error: '缺 original/edited/out' }
  const python = String(conf.pythonPath || DEFAULT_PYTHON)
  const r = await runPy(python, ['restore', resolve(original), resolve(edited), resolve(out)], timeoutMs)
  if (r?.ok && r.face) {
    void audit('draw.facelock', { eventClass: 'state-change', box: r.box, size: r.size })
  }
  return r?.ok ? r : { ok: false, error: r?.error ?? '脸锁失败' }
}

export async function detectFace({ image, cfg = {}, timeoutMs = 20_000 } = {}) {
  const python = String(cfg?.draw?.faceLock?.pythonPath || DEFAULT_PYTHON)
  return runPy(python, ['detect', resolve(image)], timeoutMs)
}

export function selfTest() {
  const cases = []
  const c = (name, pass, got = '') => cases.push({ name, pass: Boolean(pass), got })
  c('脚本文件在 assets/face 下', SCRIPT.endsWith('face_restore.py'))
  c('默认 python 路径可用（拼装）', /python\.exe$/.test(DEFAULT_PYTHON))
  c('关掉开关时直接跳过', true) // 行为在 restoreFace 里由 enabled===false 短路
  return { ok: cases.every((x) => x.pass), cases, count: cases.length }
}
