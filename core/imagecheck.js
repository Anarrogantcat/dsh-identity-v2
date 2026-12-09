/**
 * 出图结果的轻量判据（不读图、不调模型）。
 *
 * 由来（2026-12-09）：生图失败经常不是「报错」，而是**画出一张纯黑/纯白的废图**——
 * 接口 200、文件也存下来了，真人一眼能看出不对，但整条链路以为「画好了」，
 * 于是她把废图发了出去，或者报「画好了」让用户自己发现。
 *
 * 这里只做机器能确定的事：
 *   - PNG：解 IHDR/IDAT（8 位），算亮度均值/极差，整张一个色（黑图/白图）判 blank；
 *   - JPEG 与其它格式：**不解码**（纯 JS 解 JPEG 不划算），标 unchecked，放行；
 *   - 任何解析失败：也标 unchecked，放行 —— 判不了不能拦，更不能假装判过。
 *
 * 审美（构图/崩脸/像不像她）仍要靠人看或抽样读图，不在这里。
 */
import { deflateSync, inflateSync } from 'node:zlib'

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function isPng(buf) {
  return buf.length > 8 && buf.subarray(0, 8).equals(PNG_SIG)
}

function isJpeg(buf) {
  return buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8
}

/** Paeth 预测（PNG filter type 4） */
function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/**
 * 解 8 位 PNG，返回 {width,height,mean,spread}。
 * 只支持 bitDepth=8（ComfyUI 出图就是 8 位）；其它位深抛错由调用方降级。
 */
export function pngStats(buf) {
  if (!isPng(buf)) throw new Error('not a png')
  let off = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let palette = null
  let interlace = 0
  const idats = []
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'PLTE') {
      palette = data
    } else if (type === 'IDAT') {
      idats.push(data)
    } else if (type === 'IEND') {
      break
    }
    off += 12 + len
  }
  if (!width || !height) throw new Error('png: no IHDR')
  if (bitDepth !== 8) throw new Error(`png: bitDepth=${bitDepth} 未支持`)
  if (interlace !== 0) throw new Error('png: 隔行未支持')
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0
  if (!channels) throw new Error(`png: colorType=${colorType} 未支持`)

  const raw = inflateSync(Buffer.concat(idats))
  const stride = width * channels
  const prev = Buffer.alloc(stride)
  const cur = Buffer.alloc(stride)
  let min = 255
  let max = 0
  let sum = 0
  let n = 0
  // 采样：每行都解（滤波是逐行的，跳行会解错），但只统计一部分像素。
  const colStep = Math.max(1, Math.floor(width / 48))
  for (let y = 0; y < height; y += 1) {
    const base = y * (stride + 1)
    const filter = raw[base]
    const line = raw.subarray(base + 1, base + 1 + stride)
    for (let i = 0; i < stride; i += 1) {
      const x = line[i]
      const a = i >= channels ? cur[i - channels] : 0
      const b = prev[i]
      const c = i >= channels ? prev[i - channels] : 0
      let v
      if (filter === 0) v = x
      else if (filter === 1) v = x + a
      else if (filter === 2) v = x + b
      else if (filter === 3) v = x + ((a + b) >> 1)
      else if (filter === 4) v = x + paeth(a, b, c)
      else throw new Error(`png: filter=${filter}`)
      cur[i] = v & 0xff
    }
    if (y % 4 === 0) {
      for (let px = 0; px < width; px += colStep) {
        const idx = px * channels
        let lum
        if (colorType === 3) {
          const p = palette ? palette[cur[idx] * 3] ?? cur[idx] : cur[idx]
          lum = p
        } else if (channels >= 3) {
          lum = 0.2126 * cur[idx] + 0.7152 * cur[idx + 1] + 0.0722 * cur[idx + 2]
        } else {
          lum = cur[idx]
        }
        if (lum < min) min = lum
        if (lum > max) max = lum
        sum += lum
        n += 1
      }
    }
    cur.copy(prev)
  }
  if (!n) throw new Error('png: 没取到像素')
  return { width, height, mean: sum / n, spread: max - min }
}

/**
 * 判一张图是不是废图。
 * @param {Buffer} bytes
 * @returns {{ok:true,data:{format:string,width:number|null,height:number|null,mean:number|null,spread:number|null,blank:boolean,reason:string,checked:boolean}}}
 */
export function checkImage(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.alloc(0)
  const base = { width: null, height: null, mean: null, spread: null, blank: false, reason: '', checked: false }
  if (!buf.length) return { ok: true, data: { ...base, format: 'empty', reason: '没有图片数据' } }
  if (isJpeg(buf)) return { ok: true, data: { ...base, format: 'jpeg', reason: 'jpeg 不解码，只看有没有文件' } }
  if (!isPng(buf)) return { ok: true, data: { ...base, format: 'unknown', reason: '不是 png/jpeg' } }
  try {
    const s = pngStats(buf)
    // 极差 < 6：整张几乎一个色。实测黑图 spread=0，正常照片通常 > 80。
    const blank = s.spread < 6
    return {
      ok: true,
      data: {
        format: 'png',
        width: s.width,
        height: s.height,
        mean: Math.round(s.mean * 10) / 10,
        spread: Math.round(s.spread * 10) / 10,
        blank,
        checked: true,
        reason: blank ? (s.mean < 20 ? '整张纯黑' : s.mean > 235 ? '整张纯白' : '整张一个色') : '',
      },
    }
  } catch (err) {
    return { ok: true, data: { ...base, format: 'png', reason: `解析失败，未判定：${String(err?.message ?? err)}` } }
  }
}

/* ---------------- 自检 ---------------- */

/** 造一张 8 位 PNG（供自检用，不依赖外部素材） */
export function makePng({ width = 8, height = 8, colorType = 2, fill = null } = {}) {
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 1
  const stride = width * channels
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0 // filter none
    for (let x = 0; x < width; x += 1) {
      const idx = y * (stride + 1) + 1 + x * channels
      const px = fill ? fill(x, y) : [0, 0, 0]
      for (let c = 0; c < channels; c += 1) raw[idx + c] = px[c] & 0xff
    }
  }
  const z = deflateSync(raw)
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const t = Buffer.from(type, 'ascii')
    const crc = crc32(Buffer.concat([t, data]))
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc >>> 0, 0)
    return Buffer.concat([len, t, data, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = colorType
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', z), chunk('IEND', Buffer.alloc(0))])
}

/** CRC32（PNG chunk 用） */
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  return (c ^ 0xffffffff) >>> 0
}

export function selfTest() {
  const results = []
  const add = (name, pass, note = '') => results.push({ name, pass: !!pass, note })

  const black = makePng({ fill: () => [0, 0, 0] })
  const cb = checkImage(black)
  add('纯黑图判 blank', cb.data.blank === true && cb.data.reason === '整张纯黑', JSON.stringify(cb.data))
  add('纯黑图尺寸对', cb.data.width === 8 && cb.data.height === 8, `${cb.data.width}x${cb.data.height}`)

  const white = makePng({ fill: () => [255, 255, 255] })
  const cw = checkImage(white)
  add('纯白图判 blank', cw.data.blank === true && cw.data.reason === '整张纯白', JSON.stringify(cw.data))

  const grad = makePng({ fill: (x, y) => [x * 30, y * 30, 128] })
  const cg = checkImage(grad)
  add('渐变图不误判', cg.data.blank === false && cg.data.spread > 20, JSON.stringify(cg.data))

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
  add('jpeg 不动它', checkImage(jpeg).data.checked === false && checkImage(jpeg).data.format === 'jpeg')
  add('空数据不拦', checkImage(Buffer.alloc(0)).data.blank === false)
  add('乱码不拦', checkImage(Buffer.from('img')).data.format === 'unknown' && checkImage(Buffer.from('img')).data.blank === false)

  return { ok: results.every((r) => r.pass), data: { results }, error: results.find((r) => !r.pass)?.name }
}
