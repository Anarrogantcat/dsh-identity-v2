// 只读：核对部署副本是否都带三引擎改动（不进 git）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const roots = [
  path.join(os.homedir(), '.dsh', 'plugins', 'dsh-identity-v2'),
  path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-identity-v2'),
  path.join(os.homedir(), '.dsh', 'storages', 'installed-plugins', 'dsh-identity-v2'),
  'D:/AI/DeepSeek Harness Workspace/dsh-identity-v2',
]
let pass = true
for (const r of roots) {
  const f = path.join(r, 'capability', 'model-table.js')
  if (!fs.existsSync(f)) {
    console.log('MISSING', r)
    pass = false
    continue
  }
  const has = (rel, needle) => fs.readFileSync(path.join(r, rel), 'utf8').includes(needle)
  const row = {
    qwenRow: has('capability/model-table.js', 'qwen21turbo'),
    pin: has('capability/draw.js', 'pinnedEngineBranch'),
    opt: has('core/settings.js', "'qwen'"),
    cmd: has('capability/builtin.js', 'qwen')
      ? /\^qwen\|千问/.test(fs.readFileSync(path.join(r, 'capability/builtin.js'), 'utf8'))
      : false,
    badge: has('client.js', '个引擎'),
  }
  const ok = Object.values(row).every(Boolean)
  if (!ok) pass = false
  console.log(ok ? 'ok  ' : 'FAIL', r.replace(os.homedir(), '~'), JSON.stringify(row))
}
process.exit(pass ? 0 : 1)
