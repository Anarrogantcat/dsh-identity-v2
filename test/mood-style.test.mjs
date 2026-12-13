import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.IDENTITY_V2_DATA = mkdtempSync(join(tmpdir(), 'mood-'))
const { speechStyle, moodText } = await import('../core/mood.js')

const quiet = { joy: 0.3, love: 0.3, desire: 0.3, anger: 0.3, sorrow: 0.3, fear: 0.3, disgust: 0.3 }

test('§7.6 情绪真的改说话方式', () => {
  assert.match(speechStyle({ ...quiet, anger: 0.55 }), /短/)
  assert.match(speechStyle({ ...quiet, anger: 0.55 }), /别道歉|别哄/)
  assert.match(speechStyle({ ...quiet, disgust: 0.55 }), /短/)
  assert.match(speechStyle({ ...quiet, sorrow: 0.55 }), /感叹/)
  assert.match(speechStyle({ ...quiet, joy: 0.55 }), /念稿/)
  assert.equal(speechStyle(quiet), '语气正常，别用力')
})

test('心情行带上说话方式，基线不硬加', () => {
  const hot = moodText({ ...quiet, anger: 0.55 })
  assert.ok(hot.includes('有点气') && hot.includes('别道歉'), hot)
  assert.equal(moodText(quiet), '现在心情：平静。')
})
