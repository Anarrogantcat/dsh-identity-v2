// 临时探针：给一段已有无声 mp4 配音并合并（真跑 ComfyUI）。
// 用法：node scripts/_audio_try.mjs <视频绝对路径> [秒数] [fps]
import { createClient } from '../capability/comfy.js'
import { muxAudio } from '../capability/video.js'

const [src, secs = '3.0625', fps = '16'] = process.argv.slice(2)
if (!src) {
  console.error('用法：node scripts/_audio_try.mjs <mp4 绝对路径> [秒数] [fps]')
  process.exit(2)
}
const base = process.env.COMFY_URL ?? 'http://127.0.0.1:8188'
const client = createClient({ baseUrl: base })

console.log('配音', src, '秒数', secs, 'fps', fps)
const t = Date.now()
const r = await muxAudio({
  client,
  videoPath: src,
  seconds: Number(secs),
  fps: Number(fps),
  audio: {
    prompt: 'natural ambient sound, soft breathing, cloth rustle, quiet room tone, no music',
    negative: 'music, speech, singing',
  },
  onProgress: (q) => {
    const n = q?.n_queue_remaining ?? q?.nodes?.length
    if (n !== undefined) process.stdout.write(`\r进度 ${JSON.stringify(q).slice(0, 90)}   `)
  },
})
console.log('\n耗时', ((Date.now() - t) / 1000).toFixed(1), 's')
console.log(JSON.stringify(r).slice(0, 600))
process.exit(r.ok ? 0 : 1)
