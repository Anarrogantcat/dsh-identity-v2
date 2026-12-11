// 十秒视频真跑测试（文生视频，Wan 2.2 GGUF + 闪电 4 步 + MMAudio 配音）
// 用法：node scripts/_video10_try.mjs [秒] [宽] [高]
import { makeVideo } from '../capability/video.js'
import { loadConfig } from '../core/infra/config.js'

const sec = Number(process.argv[2] ?? 10)
const width = Number(process.argv[3] ?? 832)
const height = Number(process.argv[4] ?? 480)
const cfg = await loadConfig()
if (!cfg.video) cfg.video = {}
const v = cfg.video
v.enabled = true
v.serviceUrl = v.serviceUrl || cfg.draw?.serviceUrl || 'http://127.0.0.1:8188'
v.width = width
v.height = height
v.seconds = sec
v.timeoutMs = 3600000
v.outDir = 'D:/AI/大肥鱼/video'
if (v.audio) v.audio.enabled = true

const t0 = Date.now()
const prompt = '夜景霓虹街道，湿地面反光，一位白发少女缓步走来，红色围巾被风吹起，镜头缓慢推近，街边行人走过'
const r = await makeVideo({ prompt }, { cfg: { video: v, draw: cfg.draw } })
const secs = ((Date.now() - t0) / 1000).toFixed(1)
console.log('秒数', sec, '尺寸', width, 'x', height, '耗时', secs, 's')
console.log('ok', r.ok, 'code', r.code, 'err', r.error)
console.log('files', JSON.stringify(r.files ?? r.data?.files ?? null))
console.log('audio', JSON.stringify(r.data?.audio ?? null))
if (r.ok && r.data?.path) console.log('落盘', r.data.path)
