import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveDataRoot, legacyDataRoot } from '../core/infra/store.js'
import { join } from 'node:path'

const home = 'C:/Users/someone'

test('没有环境变量和指针 → 旧位置（兼容）', () => {
  assert.equal(resolveDataRoot({ env: '', pointer: '', home }), legacyDataRoot(home))
  assert.match(legacyDataRoot(home).replace(/\\/g, '/'), /\/\.dsh\/storages\/dsh-identity-v2$/)
})

test('指针优先于旧位置', () => {
  const got = resolveDataRoot({ env: '', pointer: 'D:/AI/大肥鱼/状态/dsh-identity-v2', home })
  assert.equal(got.replace(/\\/g, '/'), 'D:/AI/大肥鱼/状态/dsh-identity-v2')
})

test('环境变量优先于指针', () => {
  const got = resolveDataRoot({ env: 'D:/tmp/identity', pointer: 'D:/AI/大肥鱼/状态/dsh-identity-v2', home })
  assert.equal(got.replace(/\\/g, '/'), 'D:/tmp/identity')
})

test('空白环境变量/空白指针当没有', () => {
  assert.equal(resolveDataRoot({ env: '   ', pointer: '  ', home }), legacyDataRoot(home))
})

test('相对指针会被 resolve 成绝对路径', () => {
  const got = resolveDataRoot({ env: '', pointer: 'x/y', home })
  assert.ok(got.length > 3 && (got.includes(':') || got.startsWith('/')))
})
