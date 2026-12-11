// 本机探针：用 Qwen-Image 2.1 Turbo 分支真出一张图，量耗时/落盘/参数（不进 git）。
// 用法：
//   node scripts/_qwen_try.mjs [文本]            — 显式 branch:'qwen'
//   node scripts/_qwen_try.mjs engine [文本]     — 只把 draw.engine 钉成 qwen，让路由自己切（2026-12-11 19:0x）
import { loadConfig } from '../core/infra/config.js'
import { draw } from '../capability/draw.js'

const argv = process.argv.slice(2)
const byEngine = argv[0] === 'engine'
const text =
  (byEngine ? argv.slice(1) : argv).join(' ') ||
  (byEngine
    ? '雨夜霓虹街头的少女（不带海报/带字词，验证引擎偏好本身能把路由切到 Qwen）'
    : '一张雨夜霓虹街头海报，银发少女站在雨里，海报上方写着「大肥鱼」四个字，电影感')
const cfg = await loadConfig()
if (byEngine) cfg.draw.engine = 'qwen'
const t0 = Date.now()
const r = await draw({ text, scene: 'dm', who: 'debug-qwen', ...(byEngine ? {} : { branch: 'qwen' }), cfg })
const sec = ((Date.now() - t0) / 1000).toFixed(1)
console.log('mode', byEngine ? 'engine-pin' : 'explicit-branch', '耗时', sec, 's')
console.log('ok', r.ok, 'code', r.code ?? '', 'branch', r.branch ?? r.data?.branch ?? '')
const files = r.files ?? r.data?.files ?? r.images ?? []
console.log('files', JSON.stringify(files).slice(0, 500))
if (!r.ok) console.log('err', String(r.error ?? r.data?.say ?? '').slice(0, 800))
