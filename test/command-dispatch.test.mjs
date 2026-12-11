/**
 * 指令路由（dispatch）回归：2026-12-11 主人报「#画 编辑/修图…」只回「显存清完了」——
 * 根因是 `case '画': case '画状态': case '清显存':` 三个 case 共用同一个
 * `runCapability('清显存')` 分支（ff3ac16 加 #清显存 时写出来的 fall-through），
 * 于是任何 #画 都被当成 #清显存 执行、不画图。
 *
 * 这里直接调 commands.dispatch：能力没注册时 runCapability 会回
 * `能力「<id>」还没接上。`，借此断言「路由到了哪个能力」，不需要宿主。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { dispatch } = await import('../core/commands.js')

/** dispatch 返回的 say 里解析出被路由的能力 id */
function routed(say) {
  const m = String(say ?? '').match(/能力「([^」]+)」/)
  return m ? m[1] : ''
}

test('#画 路由到「画」，不能落到「清显存」', async () => {
  const r = await dispatch({ ev: { text: '#画 一个少女站在雪里', scope: 'group:1' }, cfg: {} })
  assert.equal(routed(r?.say), '画')
})

test('#画 编辑/修图 也路由到「画」（主人踩过的那句）', async () => {
  const r = await dispatch({
    ev: { text: '#画 编辑/修图，把衣服换成黑色OL西装外套、白色真丝衬衫、黑色紧身包臀裙', scope: 'group:1' },
    cfg: {},
  })
  assert.equal(routed(r?.say), '画')
  assert.doesNotMatch(String(r?.say ?? ''), /清显存/)
})

test('#画状态 路由到「画状态」', async () => {
  const r = await dispatch({ ev: { text: '#画状态', scope: 'group:1' }, cfg: {} })
  assert.equal(routed(r?.say), '画状态')
})

test('#清显存 仍然路由到「清显存」', async () => {
  const r = await dispatch({ ev: { text: '#清显存', scope: 'group:1' }, cfg: {} })
  assert.equal(routed(r?.say), '清显存')
})

test('#画 带种子参数仍在「画」上（参数不能被吞）', async () => {
  const r = await dispatch({ ev: { text: '#画 种子 1234 一个少女', scope: 'group:1' }, cfg: {} })
  assert.equal(routed(r?.say), '画')
})
