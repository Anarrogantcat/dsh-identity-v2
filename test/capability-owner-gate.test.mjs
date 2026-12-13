/**
 * 能力层主人校验回归（2026-12-11 修 #画 fall-through 时顺带发现命令层自检断言错层）：
 * `#定妆 清空`（清她自己的脸）只有主人能做，拒的话要说清「只有主人」。
 * 这条校验在 capability/builtin.js 的定妆能力里，不在命令层——所以断言必须打在这里。
 * 陌生人分支在读盘/写配置之前就返回，测试不碰真实配置。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { capabilityEntries } = await import('../capability/builtin.js')

const entry = (id) => capabilityEntries().find((e) => e.id === id)

test('定妆 清空：陌生人被拒，且说明只有主人能改', async () => {
  const cap = entry('定妆')
  assert.ok(cap, '定妆能力应存在')
  const r = await cap.run({
    cfg: { roles: { owners: ['boss'] } },
    params: { text: '清空', ev: { who: 'stranger' } },
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'not-allowed')
  assert.match(String(r.error ?? ''), /主人/)
})

test('定妆 列表：陌生人可看（不能改也算能看到自己/公共）', async () => {
  const cap = entry('定妆')
  const r = await cap.run({
    cfg: { roles: { owners: ['boss'] }, draw: { characters: [] } },
    params: { text: '列表', ev: { who: 'stranger' } },
  })
  assert.equal(r.ok, true)
  assert.match(String(r.data?.say ?? ''), /还没锁过|角色/)
})
