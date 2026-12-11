// 一次性探针：导演层「非 JSON → 回退题材库」是否已修（不调真模型）。
// 复现交接里那条审计：draw.author { by:"bank", error:"不是 JSON" }。
// 用法：node scripts/director-probe.mjs
import { parseDirector, authorPrompts } from '../core/drawDirector.js'

const NON_JSON = `Cinematic: 极远景+低机位，一位穿深蓝制服的女性站在巨大的紫色星云前，人物占比不足画面高度十分之一，冷调逆光，星空尘埃在画面中漂浮`

const res = []

// 1) 宽松解析本身
{
  const r = parseDirector(NON_JSON)
  res.push(['parseDirector 收下非 JSON', r.ok === true && r.how === 'loose'])
  res.push(['英文标签被剥掉（不会变成画面词）', r.ok && !/cinematic/i.test(r.data.prompts[0] ?? '')])
  res.push(['内容没丢', r.ok && /星云/.test(r.data.prompts[0] ?? '')])
}

// 2) authorPrompts 端到端：宿主模型一次性回非 JSON（不触发重试也能用）
{
  let calls = 0
  const generate = async () => {
    calls += 1
    return { ok: true, text: NON_JSON }
  }
  const out = await authorPrompts({ text: '画一张科幻壁纸', count: 1, generate, cfg: { draw: {} } })
  res.push(['authorPrompts 非 JSON 也返回 ok', out.ok === true])
  res.push(['by 记为 host（不是 bank）', out.ok && out.data.by === 'host'])
  res.push(['只调了模型一次（没多花钱）', calls === 1])
  res.push(['拿到的 prompt 干净可用', out.ok && /星云/.test(out.data.prompts[0] ?? '') && !/cinematic/i.test(out.data.prompts[0])])
}

// 3) 模型干脆写不出 JSON，但重试后能改写成 JSON
{
  let calls = 0
  const generate = async () => {
    calls += 1
    if (calls === 1) return { ok: true, text: '好的，我来想几个画面。' } // 烂到宽松也救不回
    return { ok: true, text: '{"style":"电影感","prompts":["雨夜街头，一位撑黑伞的女性回头，霓虹在湿地面拉出长影，低机位仰拍"]}' }
  }
  const out = await authorPrompts({ text: '画个雨夜', count: 1, generate, cfg: { draw: {} } })
  res.push(['烂输出会重试一次并成功', out.ok === true && calls === 2])
  res.push(['重试后风格解析正确', out.ok && out.data.style === '电影感'])
}

// 4) 负控：两次都不行就老实失败（不编造）
{
  const generate = async () => ({ ok: true, text: '我不知道' })
  const out = await authorPrompts({ text: '画个什么', count: 1, generate, cfg: { draw: {} } })
  res.push(['两次都烂就返回失败（负控）', out.ok === false])
}

let bad = 0
for (const [name, pass] of res) {
  if (!pass) bad += 1
  console.log((pass ? 'PASS ' : 'FAIL ') + name)
}
console.log(`\n${res.length - bad}/${res.length} pass`)
process.exit(bad ? 1 : 0)
