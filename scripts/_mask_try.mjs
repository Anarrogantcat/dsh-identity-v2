// 本机探针：像素级局部编辑真跑（2026-12-13）。
// 用法：node scripts/_mask_try.mjs <原图> <遮罩> [文本]
// 判据：输出图只有遮罩区变化、其它区域与原图一致（人肉看 + 文件落盘）。
import { loadConfig } from '../core/infra/config.js'
import { draw } from '../capability/draw.js'

const [src, mask, ...rest] = process.argv.slice(2)
if (!src || !mask) {
  console.error('用法：node scripts/_mask_try.mjs <原图> <遮罩> [文本]')
  process.exit(1)
}
const text = rest.join(' ') || '把遮罩里的衣服换成红色丝绸连衣裙，其他区域保持原样'
const cfg = await loadConfig()
const t0 = Date.now()
const r = await draw({
  text,
  scene: 'dm',
  who: 'debug-mask',
  media: [
    { type: 'image', path: src },
    { type: 'image', path: mask },
  ],
  mask: true,
  cfg,
})
const sec = ((Date.now() - t0) / 1000).toFixed(1)
console.log('耗时', sec, 's')
console.log('ok', r.ok, 'code', r.code ?? '', 'branch', r.branch ?? r.data?.branch ?? '')
console.log('files', JSON.stringify(r.files ?? r.data?.files ?? []).slice(0, 400))
if (!r.ok) console.log('err', String(r.error ?? r.data?.say ?? '').slice(0, 800))
