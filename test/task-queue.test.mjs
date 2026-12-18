import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseMatrixArgs, parseBatchArgs, newTable, runTable, pauseReason, taskTableCommand } from '../capability/taskQueue.js'

async function tmp() { return mkdtemp(path.join(os.tmpdir(), 'dsh-p5-task-')) }

test('P5: 参数矩阵/批量任务参数解析', () => {
  const m = parseMatrixArgs('101,202 | 4,6 768x1024 窗边少女')
  assert.equal(m.ok, true)
  assert.deepEqual(m.seeds, [101, 202])
  assert.deepEqual(m.steps, [4, 6])
  assert.equal(m.prompt, '768x1024 窗边少女')
  assert.equal(parseMatrixArgs('101 | 4,6 描述').ok, false)
  assert.equal(parseMatrixArgs('101,202 | 0,6 描述').ok, false)
  assert.equal(parseMatrixArgs('101,202,303,404 | 4,6,8 描述').ok, true)
  assert.equal(parseMatrixArgs('101,202,303,404,505 | 4,6,8 描述').ok, false)
  const b = parseBatchArgs('窗边少女；海边日落\n雨中街道')
  assert.equal(b.ok, true)
  assert.deepEqual(b.prompts, ['窗边少女', '海边日落', '雨中街道'])
  assert.equal(parseBatchArgs('一条').prompts.length, 1)
  assert.equal(parseBatchArgs(' ; ').ok, false)
  assert.equal(parseBatchArgs(Array.from({ length: 11 }, (_, i) => `x${i}`).join(';')).ok, false)
})

test('P5: 批量任务表落盘、重试与自动归档', async () => {
  const dir = await tmp()
  try {
    const outDir = path.join(dir, 'draws')
    await mkdir(outDir, { recursive: true })
    const stateFile = path.join(dir, 'tasks.json')
    const table = newTable({ kind: 'batch', owner: 'u', tasks: [{ label: 'a', prompt: '甲' }, { label: 'b', prompt: '乙' }] })
    let calls = 0
    const runTask = async (_table, task) => {
      calls++
      if (task.label === 'b' && task.attempts === 1) return { ok: false, error: '模拟首次失败' }
      const file = path.join(outDir, `${task.label}.png`)
      await writeFile(file, Buffer.from('fake-png-' + task.label))
      return { ok: true, saved: { path: file }, ms: 12 }
    }
    const cfg = { draw: { outDir, taskStateFile: stateFile } }
    const r = await runTable(cfg, table, { runTask, retries: 1, stateFile })
    assert.equal(r.ok, true)
    assert.equal(r.doneCount, 2)
    assert.equal(calls, 3)
    assert.equal(table.tasks[1].attempts, 2)
    assert.equal(table.tasks[1].status, 'done')
    assert.ok(table.tasks[0].archivePath && table.tasks[0].archivePath.includes(path.join('archive', table.id)))
    const archived = await readFile(table.tasks[0].archivePath)
    assert.ok(archived.toString().startsWith('fake-png-a'))
    const st = JSON.parse(await readFile(stateFile, 'utf8'))
    assert.equal(st.tables[0].status, 'done')
    assert.equal(st.tables[0].tasks.length, 2)
    const listed = await taskTableCommand(cfg, { text: table.id })
    assert.equal(listed.ok, true)
    assert.match(listed.data.say, /2\/2|done/)
    assert.equal(listed.data.media.length, 2)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('P5: 续跑跳过已完成、只重跑失败项；中断的 running 会恢复 pending', async () => {
  const dir = await tmp()
  try {
    const stateFile = path.join(dir, 'tasks.json')
    const outDir = path.join(dir, 'draws')
    await mkdir(outDir, { recursive: true })
    const cfg = { draw: { outDir, taskStateFile: stateFile, taskQueue: { retries: 0 } } }
    const table = newTable({ owner: 'u', tasks: [{ label: 'ok', prompt: '成功' }, { label: 'bad', prompt: '失败' }, { label: 'mid', prompt: '中断' }] })
    table.tasks[2].status = 'running'
    const seen1 = []
    const r1 = await runTable(cfg, table, { stateFile, retries: 0, runTask: async (_t, task) => {
      seen1.push(task.label)
      if (task.label === 'ok') { const f = path.join(outDir, 'ok.png'); await writeFile(f, 'x'); return { ok: true, saved: { path: f }, ms: 1 } }
      return { ok: false, error: task.label === 'bad' ? '故意失败' : '中断重来失败' }
    } })
    assert.equal(r1.ok, false)
    assert.equal(r1.doneCount, 1)
    assert.equal(table.status, 'partial')
    assert.deepEqual(seen1, ['ok', 'bad', 'mid'])
    assert.equal(table.tasks[0].attempts, 1)
    const seen2 = []
    const r2 = await runTable(cfg, table, { stateFile, retries: 0, runTask: async (_t, task) => {
      seen2.push(task.label)
      const f = path.join(outDir, `${task.label}.png`); await writeFile(f, 'y'); return { ok: true, saved: { path: f }, ms: 1 }
    } })
    assert.equal(r2.ok, true)
    assert.equal(r2.doneCount, 3)
    assert.deepEqual(seen2, ['bad', 'mid'], '已完成 ok 不能再跑')
    assert.equal(table.tasks[0].attempts, 1, '已完成项 attempts 不变')
    assert.equal(table.status, 'done')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('P5: 夜间窗口守卫暂停且可续跑（0–24 恒命中）', async () => {
  const dir = await tmp()
  try {
    const stateFile = path.join(dir, 'tasks.json')
    const cfg = { draw: { outDir: path.join(dir, 'out'), taskStateFile: stateFile, taskQueue: { nightPause: { enabled: true, from: 0, to: 24 } } } }
    assert.match(String(await pauseReason(cfg, { vramProbe: false })), /夜间静默/)
    const table = newTable({ owner: 'u', tasks: [{ label: 'a', prompt: '甲' }] })
    let ran = 0
    const runTask = async () => { ran++; const d = path.join(dir, 'out'); await mkdir(d, { recursive: true }); const f = path.join(d, 'a.png'); await writeFile(f, 'z'); return { ok: true, saved: { path: f }, ms: 1 } }
    const r1 = await runTable(cfg, table, { stateFile, runTask })
    assert.equal(r1.paused, true); assert.equal(ran, 0); assert.equal(table.status, 'paused')
    const cfg2 = { ...cfg, draw: { ...cfg.draw, taskQueue: { ...cfg.draw.taskQueue, nightPause: { enabled: false, from: 0, to: 24 } } } }
    const r2 = await runTable(cfg2, table, { stateFile, runTask })
    assert.equal(r2.paused, undefined); assert.equal(r2.ok, true); assert.equal(ran, 1); assert.equal(table.status, 'done')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
