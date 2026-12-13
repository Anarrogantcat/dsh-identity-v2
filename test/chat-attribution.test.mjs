/**
 * 聊天回复链路的两处缺陷回归（2026-12-14）：
 *
 * 1) 群里她不知道「这条消息是谁发的」：历史消息有「名字：」前缀，
 *    但当前这条只喂 ev.text；experience.record 还有两处漏了 name。
 * 2) 鱼八股：回复里的 AI 论文腔引导语（总的来说/值得一提的是/说白了…）
 *    以前 anti8gu 拦不到，现在 check 记 yubagu、rewrite 剔掉引导语。
 *
 * 这里只测纯函数与源码形态，不拉起模型、不碰真配置。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import * as anti8gu from '../core/anti8gu.js'
import { asUserLine } from '../core/reply.js'

const mindPath = fileURLToPath(new URL('../core/mind.js', import.meta.url))

// 鱼八股引导语全集：用例 1 命中的和 rewrite 后都不许再出现
const FISH_PHRASES = [
  '总的来说',
  '总而言之',
  '综上所述',
  '值得一提的是',
  '某种程度上',
  '说白了',
  '换句话说',
  '归根结底',
  '不难看出',
  '由此可见',
  '一言以蔽之',
  '从某种意义上',
  '换个角度看',
  '本质上来说',
]

test('用例1：鱼八股会被 check 记成 yubagu，rewrite 后引导语消失', () => {
  const bad = '总的来说，这个方案三方面都不错。值得一提的是成本更低。'

  const c = anti8gu.check(bad)
  assert.equal(c.clean, false, 'check 必须判脏')
  assert.ok(c.hits.includes('yubagu'), `hits 里应该有 yubagu，实际：${c.hits.join(',')}`)

  const r = anti8gu.rewrite(bad)
  const left = FISH_PHRASES.filter((p) => r.includes(p))
  assert.deepEqual(left, [], `rewrite 后还有引导语：${left.join('、')}；原文 → ${r}`)
  // 保留后面的话，不是整句删掉
  assert.match(r, /不错/, `rewrite 不该把内容删光：${r}`)
  assert.match(r, /成本更低/, `rewrite 不该把内容删光：${r}`)
  // rewrite 之后不该再被同一条判脏
  assert.ok(!anti8gu.check(r).hits.includes('yubagu'), `rewrite 后仍判 yubagu：${r}`)

  // guard 也要能兜住（出口用的是它）
  const g = anti8gu.guard(bad)
  assert.notEqual(g.mode, 'clean', 'guard 不该原样放行鱼八股')
  assert.ok(!FISH_PHRASES.some((p) => g.text.includes(p)), `guard 后还有引导语：${g.text}`)
})

test('用例2：正常口语不误伤', () => {
  const ok = anti8gu.check('行，那就这么定。')
  assert.equal(ok.clean, true, `不该判脏：${ok.hits.join(',')}`)
  assert.ok(!ok.hits.includes('yubagu'))

  // 「不是……而是」可能是真口语，rewrite 不许拆
  const colloquial = '不是他不想去，而是没空。'
  assert.equal(anti8gu.rewrite(colloquial), colloquial, 'rewrite 把正常的「不是…而是」拆了')

  // 单字不误伤：不能因为出现「总」「说」「本质」就判鱼八股
  assert.equal(anti8gu.check('她总说随便，本质是个好人。').hits.includes('yubagu'), false)
})

test('用例3：群聊当前消息带名字前缀，私聊/无名字原样', () => {
  assert.equal(
    asUserLine({ scope: 'group__123', senderName: '梅塔特隆', text: '你好' }),
    '梅塔特隆：你好',
  )
  assert.equal(asUserLine({ scope: 'private__1', senderName: 'A', text: 'x' }), 'x')
  assert.equal(asUserLine({ scope: 'group__1', text: 'x' }), 'x')
  // 名字为空串/空白等同于没有名字（不许拼出「：x」）
  assert.equal(asUserLine({ scope: 'group__1', senderName: '  ', text: 'x' }), 'x')
  assert.equal(asUserLine({ scope: 'group__1', senderName: null, name: null, text: 'x' }), 'x')
  // 兼容 ev.name
  assert.equal(asUserLine({ scope: 'group__9', name: '阿杰', text: '在吗' }), '阿杰：在吗')
})

test('用例4：mind.js 的体验记录都带发送人名字（源码形态）', () => {
  const src = readFileSync(mindPath, 'utf8')
  const nameField = 'name: ev.senderName ?? ev.name ?? null'
  const occurrences = src.split(nameField).length - 1
  assert.ok(
    occurrences >= 3,
    `name 字段只出现 ${occurrences} 次，预期至少 3 次（L1051 那处 + 本次补的两处）`,
  )

  // 每一处「用户说的这句话」的 record（text: ev.text）都必须在调用内带上 name。
  const calls = [...src.matchAll(/experience\.record\(\{[^}]*text:\s*ev\.text[^}]*\}\)/g)]
  assert.ok(calls.length >= 3, `只找到 ${calls.length} 处带 text: ev.text 的 experience.record`)
  for (const m of calls) {
    assert.ok(
      m[0].includes(nameField),
      `这处体验记录漏了 name（120 字符内）：${m[0].replace(/\s+/g, ' ').slice(0, 160)}`,
    )
  }
})

test('用例5：人设补丁把鱼八股写进句子，不靠出口再删', async () => {
  const { NO_ASSISTANT, rulesAudit } = await import('../core/persona.js')
  assert.ok(NO_ASSISTANT.includes('总的来说'), 'NO_ASSISTANT 应点名鱼八股引导语')
  assert.ok(NO_ASSISTANT.includes('别拆成论点'), '应要求别写成分点作文')
  assert.ok(rulesAudit().ok, '常驻规则仍应 ≤5 条')
})

test('用例6：群/私聊/开发会话都带接话语气示范（2026-12-14 主人：处处像人）', async () => {
  const { buildPersona } = await import('../core/persona.js')
  const group = buildPersona({ scope: 'group:1', budget: 1400 })
  assert.ok(group.data.text.includes('语气示范'), '群聊人设应含语气示范段')
  assert.ok(group.data.text.includes('这多少钱'), '示范应覆盖「被问价」这类接话')
  const dm = buildPersona({ scope: 'dm:1', budget: 1400 })
  assert.ok(dm.data.text.includes('语气示范'), '私聊也要示范')
  const web = buildPersona({ scope: 'web:1', budget: 1400 })
  assert.ok(web.data.text.includes('语气示范'), '开发会话也带示范（不再关掉人设）')
})

test('用例7：底线不再写「不装人」，三观带偏好与情绪（主人裁决 2026-12-14）', async () => {
  const { KERNEL } = await import('../core/persona.js')
  assert.ok(!KERNEL.boundaries.some((b) => b.includes('不装人')), '底线里不该再有「不装人」免责条款')
  assert.ok(KERNEL.values.some((v) => v.includes('偏好')), '三观要写进她自己的偏好')
  assert.ok(KERNEL.values.some((v) => v.includes('情绪')), '三观要写情绪会影响说话')
})

test('用例8：关系层句子只在有证据时进人设（G-5）', async () => {
  const { buildPersona } = await import('../core/persona.js')
  const withRel = buildPersona({
    scope: 'group:1',
    budget: 1400,
    relationsText: '你记得这些关系：「阿杰」和「小鱼」最近总一块儿出现。',
  })
  assert.ok(withRel.data.text.includes('阿杰') && withRel.data.text.includes('小鱼'), '有证据时应进人设')
  assert.ok(withRel.data.kept.includes('relations'), 'kept 应记 relations')
  const noRel = buildPersona({ scope: 'group:1', budget: 1400 })
  assert.ok(!noRel.data.text.includes('阿杰'), '没证据时不该出现关系句')
})