// 一次性探针：量「用户原话」到最终正向提示词的保真度（不连 ComfyUI）。
// 背景：交接说 respectUserPrompt 只取首段（只回第一句），本探针用假 client 抓 workflow 实际收到的 prompt。
// 用法：node scripts/prompt-fidelity-probe.mjs
import { draw } from '../capability/draw.js'

const fakeClient = {
  baseUrl: 'http://fake',
  run: async () => ({
    ok: true,
    data: { promptId: 'p1', files: [{ filename: 'x.png' }], primary: { filename: 'x.png' }, ms: 100 },
  }),
  fetchFile: async () => ({ ok: true, data: { filename: 'x.png', bytes: Buffer.from('png') } }),
}

const cfg = { draw: { arch: 'krea2' } }

const CASES = [
  {
    name: '长原话（9 句，带外貌/穿搭/构图）',
    text: '画一张写实人像：银发女性，冷感脸型，穿黑色机能夹克站在雨夜街头，侧逆光，浅景深，胶片颗粒，情绪克制，手里拿着一杯热咖啡，背景是霓虹招牌',
  },
  {
    name: '长原话（不带指令词）',
    text: '一位女性坐在窗边的木桌前翻书，午后斜射的阳光，桌上有一杯冒热气的茶，窗外是梧桐树，胶片质感，暖色调',
  },
  {
    name: '画你 + 长场景',
    text: '画你：穿着白色连衣裙站在海边礁石上，海风吹起裙摆，黄昏逆光，远处有灯塔，富士胶片质感',
  },
  {
    name: '短原话',
    text: '画个少女',
  },
  {
    name: '关掉原话优先（respectUserPrompt=false）',
    text: '银发女性，冷感脸型，穿黑色机能夹克站在雨夜街头，侧逆光，浅景深，胶片颗粒，情绪克制',
    cfg: { draw: { arch: 'krea2', respectUserPrompt: false } },
  },
]

for (const c of CASES) {
  let captured = null
  const out = await draw({
    text: c.text,
    cfg: c.cfg ?? cfg,
    workflow: ({ prompt, loras, canvas }) => {
      captured = { prompt, loras, canvas }
      return { prompt, loras, canvas }
    },
    client: fakeClient,
    queue: { submit: async (j) => j.run() },
    busyProbe: { appName: 'code.exe', fullscreen: false },
  })
  console.log('\n=== ' + c.name + ' ===')
  console.log('ok=' + out.ok + (out.ok ? '' : ' err=' + out.error))
  const prompt = String(captured?.prompt ?? '')
  console.log('canvas: ' + JSON.stringify(captured?.canvas))
  console.log('prompt: ' + prompt)
  // 逐句对账：原话的每一段（逗号切）是否还在最终 prompt 里
  const segs = c.text
    .split(/[，,。；;、]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
  const missing = segs.filter((s) => !prompt.includes(s))
  console.log(`segments ${segs.length}, missing ${missing.length}` + (missing.length ? ': ' + missing.join(' / ') : ''))
  console.log('loras: ' + (captured?.loras ?? []).map((l) => `${l.name}@${l.strength}`).join(', '))
}
