/**
 * 文生视频：假 ComfyUI 服务上跑通「提交 → 轮询 → 取文件 → 落盘」。
 * 真机跑一次要几分钟，不适合放进单测；这里只证明链路是通的、错误能翻成人话。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as video from '../capability/video.js'

const PKG_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const TEMPLATE = path.join(PKG_ROOT, 'assets', 'workflows', 'wan22_t2v_a14b.json')

/** 假 ComfyUI：submitMode = 'ok' | 'bad-model' */
function startFakeComfy({ submitMode = 'ok', videoBytes = Buffer.from('FAKE-MP4-BYTES') } = {}) {
  const seen = { submitted: null }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
    if (u.pathname === '/prompt' && req.method === 'POST') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        seen.submitted = JSON.parse(body || '{}')
        if (submitMode === 'bad-model') {
          return send(400, {
            error: { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation' },
            node_errors: { 1: { class_type: 'UNETLoader', errors: [{ message: 'Value not in list', details: 'unet_name' }] } },
          })
        }
        send(200, { prompt_id: 'p1', number: 1, node_errors: {} })
      })
      return
    }
    if (u.pathname === '/upload/image' && req.method === 'POST') {
      // 首帧上传：把 body 吞掉，回一个 ComfyUI 风格的名字
      req.on('data', () => {})
      req.on('end', () => send(200, { name: 'frame_upload.png', subfolder: '', type: 'input' }))
      return
    }
    if (u.pathname === '/history/p1') {
      return send(200, {
        p1: {
          status: { completed: true, status_str: 'success' },
          outputs: { 13: { gifs: [{ filename: 'clip.mp4', subfolder: '', type: 'output' }] } },
        },
      })
    }
    if (u.pathname === '/view') {
      res.writeHead(200, { 'content-type': 'video/mp4' })
      return res.end(videoBytes)
    }
    if (u.pathname === '/interrupt' || u.pathname === '/queue') {
      return send(200, { ok: true })
    }
    send(404, { error: 'nope' })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, baseUrl: `http://127.0.0.1:${server.address().port}` }))
  })
}

test('自带模板能装成可提交的工作流（含引号/换行的提示词不破 JSON）', async () => {
  const template = await readFile(path.join(PKG_ROOT, 'assets', 'workflows', 'wan22_i2v_a14b_gguf.json'), 'utf8')
  const prompt = '一个女孩在海边回头\n"裙摆"扬起，慢镜头 push in'
  const wf = video.buildVideoWorkflow({ template, prompt, negative: 'lowres', image: 'frame.png', seconds: 5, fps: 16, width: 832, height: 480, steps: 20 })
  assert.equal(wf['5'].inputs.text, prompt)
  assert.equal(wf['6'].inputs.text, 'lowres')
  assert.equal(wf['9'].inputs.image, 'frame.png', '首帧文件名进 LoadImage')
  assert.equal(wf['10'].inputs.length, 81, '16fps × 5s 要补成 4n+1 = 81 帧')
  assert.deepEqual(wf['10'].inputs.start_image, ['9', 0], 'WanImageToVideo 接首帧')
  assert.equal(wf['11'].inputs.end_at_step, 10)
  assert.equal(wf['12'].inputs.start_at_step, 10)
  assert.deepEqual(wf['11'].inputs.latent_image, ['10', 2], '首段采样的 latent 从 WanImageToVideo 的 2 号口出（不是 0 号 conditioning）')
  assert.deepEqual(wf['12'].inputs.latent_image, ['11', 0], '第二段接第一段的输出')
  assert.equal(wf['14'].inputs.frame_rate, 16)
  assert.equal(wf['14'].inputs.format, 'video/h264-mp4')
  assert.ok(wf['1'].inputs.unet_name.includes('Wan2_2-I2V-A14B-NSFW_fast_move-HIGH'), '默认用主人机器上的 GGUF 高噪分片')
  assert.equal(video.leftoverPlaceholders(JSON.stringify(wf)).length, 0)

  // 不给首帧：LoadImage 节点与 start_image 一起摘掉，剩下 13 个节点
  const t2v = video.buildT2VWorkflow({ template, prompt: '海边日落', negative: '', seconds: 5, fps: 16, width: 832, height: 480 })
  assert.equal(t2v['9'], undefined)
  assert.equal(t2v['10'].inputs.start_image, undefined)
  assert.equal(Object.keys(t2v).length, 13)
})

test('假 ComfyUI 上跑通全链路并落盘', async () => {
  const outDir = await mkdtemp(path.join(tmpdir(), 'dsh-video-'))
  const { server, seen, baseUrl } = await startFakeComfy()
  try {
    const r = await video.makeT2V(
      { prompt: '一只猫跳上桌子', seconds: 2, width: 640, height: 384 },
      { videoCfg: { enabled: true, serviceUrl: baseUrl, outDir, fps: 16, steps: 20, cfg: 3.5 } },
    )
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.match(r.data.path, /t2v\.mp4$/)
    const bytes = await readFile(r.data.path)
    assert.equal(bytes.toString(), 'FAKE-MP4-BYTES')
    assert.equal(r.data.bytes, 14)
    assert.equal(seen.submitted.client_id.length > 0, true)
    assert.equal(Object.keys(seen.submitted.prompt).length, 13)
  } finally {
    server.close()
    await rm(outDir, { recursive: true, force: true })
  }
})

test('模型名不对时把 ComfyUI 报错翻成「改 config.video.models」', async () => {
  const outDir = await mkdtemp(path.join(tmpdir(), 'dsh-video-'))
  const { server, baseUrl } = await startFakeComfy({ submitMode: 'bad-model' })
  try {
    const r = await video.makeT2V({ prompt: 'x' }, { videoCfg: { enabled: true, serviceUrl: baseUrl, outDir } })
    assert.equal(r.ok, false)
    assert.match(String(r.error), /config\.video\.models/)
  } finally {
    server.close()
    await rm(outDir, { recursive: true, force: true })
  }
})

test('首帧图存在就上传并以图生视频落盘（i2v）', async () => {
  const outDir = await mkdtemp(path.join(tmpdir(), 'dsh-video-i2v-'))
  const imgDir = await mkdtemp(path.join(tmpdir(), 'dsh-video-img-'))
  const img = path.join(imgDir, 'start.png')
  await writeFile(img, Buffer.from('PNG'))
  const { server, seen, baseUrl } = await startFakeComfy()
  try {
    const r = await video.makeVideo(
      { prompt: '她回头，头发被风扬起', image: img, seconds: 3, width: 480, height: 832 },
      { videoCfg: { enabled: true, serviceUrl: baseUrl, outDir } },
    )
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.data.mode, 'i2v')
    assert.match(r.data.path, /i2v\.mp4$/)
    assert.equal(seen.submitted.prompt['9'].inputs.image, 'frame_upload.png', 'LoadImage 用上传后的名字')
    assert.deepEqual(seen.submitted.prompt['10'].inputs.start_image, ['9', 0])
    assert.equal(seen.submitted.prompt['10'].inputs.width, 480)
    assert.equal(seen.submitted.prompt['10'].inputs.length, 49, '16fps × 3s 补成 4n+1 = 49 帧')
  } finally {
    server.close()
    await rm(outDir, { recursive: true, force: true })
    await rm(imgDir, { recursive: true, force: true })
  }
})

test('首帧图不存在：不动 ComfyUI，直接说清楚', async () => {
  const r = await video.makeVideo(
    { prompt: 'x', image: path.join(tmpdir(), 'no-such-frame-xyz.png') },
    { videoCfg: { enabled: true, serviceUrl: 'http://127.0.0.1:1' } },
  )
  assert.equal(r.ok, false)
  assert.match(String(r.error), /首帧图不存在/)
})

test('没给 prompt / 没配地址都不发请求', async () => {
  const a = await video.makeT2V({ prompt: '  ' }, { videoCfg: { serviceUrl: 'http://127.0.0.1:1' } })
  assert.equal(a.ok, false)
  const b = await video.makeT2V({ prompt: 'x' }, { cfg: { video: { enabled: true, serviceUrl: '' }, draw: { serviceUrl: '' } } })
  assert.equal(b.ok, false)
  assert.match(String(b.error), /没配 ComfyUI 地址/)
})

test('video.selfTest 全绿', () => {
  const r = video.selfTest()
  assert.equal(r.ok, true, JSON.stringify(r.cases.filter((c) => !c.pass)))
  assert.ok(r.count >= 15)
})

test('没配 video.outDir 时跟着 draw.outDir 走，落到 <draw.outDir>/video', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-video-default-'))
  const { server, baseUrl } = await startFakeComfy()
  try {
    const r = await video.makeT2V(
      { prompt: '码头黄昏', seconds: 1, width: 320, height: 192 },
      { videoCfg: { enabled: true, serviceUrl: baseUrl }, cfg: { draw: { outDir: root } } },
    )
    assert.equal(r.ok, true, JSON.stringify(r))
    const expected = path.join(root, 'video')
    assert.equal(path.dirname(r.data.path), expected)
    assert.match(path.basename(r.data.path), /t2v\.mp4$/)
  } finally {
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})