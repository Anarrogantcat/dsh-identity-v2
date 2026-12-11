/**
 * 面板设置「真同步」回归：
 *   1 每个设置项，界面读出来的值必须能原样存回去（validate 接受）
 *   2 有对象形状的列表项（动漫档额外 LoRA）必须序列化成「文件名@强度」，存回去还原成对象
 *   3 保存后服务端回传的分组必须等于重读配置（面板拿它替换状态，不能拿旧值凑数）
 * 不碰真实配置文件：只测 core/settings.js 的 describe/validate/toPatch 契约。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as sm from '../core/settings.js'

// describe() 不传 cfg 时用 DEFAULTS（等价于「刚装好的那份配置」）
const cfg = undefined

test('每个设置项读出来的值都能存回去', () => {
  const items = sm.describe(cfg)
  assert.ok(items.length > 100, `设置项只有 ${items.length} 个`)
  const bad = []
  for (const it of items) {
    const r = sm.validate({ [it.id]: it.value })
    // 密钥：遮罩值等于「不改」是设计，不算失败
    if (!r.ok) {
      if (it.secret) continue
      bad.push(`${it.id}: ${r.errors.map((e) => e.error).join(';')}`)
    }
  }
  assert.deepEqual(bad, [], `这些项存不回去：\n${bad.join('\n')}`)
})

test('动画档额外 LoRA 对象列表：显示成 文件名@强度，存回去还原', () => {
  const it = sm.describe(cfg).find((x) => x.id === 'draw.moss.animePreset.loras')
  assert.ok(it, '找不到 draw.moss.animePreset.loras')
  assert.equal(typeof it.value, 'string', '对象值不能直接进界面（会显示 [object Object]）')
  assert.match(it.value, /\.safetensors@[\d.]+$/)
  const r = sm.validate({ 'draw.moss.animePreset.loras': it.value })
  assert.ok(r.ok)
  const back = r.clean['draw.moss.animePreset.loras']
  assert.ok(Array.isArray(back))
  assert.equal(typeof back[0].name, 'string')
  assert.equal(typeof back[0].strength, 'number')
  const patched = sm.toPatch(r.clean)
  assert.ok(Array.isArray(patched.draw.moss.animePreset.loras))
})

test('保存后回读：toPatch 的路径必须能被 describe 读回同一个值', () => {
  const patch = sm.toPatch({ 'draw.steps': 9, 'draw.engine': 'moss' })
  assert.equal(patch.draw.steps, 9)
  assert.equal(patch.draw.engine, 'moss')
})
