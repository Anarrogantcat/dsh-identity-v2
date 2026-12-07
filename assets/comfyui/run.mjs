// 把 assets/comfyui 下的 API 工作流提交给本机 ComfyUI 并等出结果。
// 用法：node run.mjs <工作流文件> [秒数上限]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2];
const budget = Number(process.argv[3] || 600);
if (!file) { console.error('用法: node run.mjs <工作流文件> [秒数上限]'); process.exit(2); }

const graph = JSON.parse(fs.readFileSync(path.isAbsolute(file) ? file : path.join(HERE, file), 'utf8'));
const base = process.env.COMFY || 'http://127.0.0.1:8188';

const q = await (await fetch(`${base}/queue`)).json();
if ((q.queue_running?.length || 0) + (q.queue_pending?.length || 0) > 0) {
  console.error('队列里已有任务，先等它跑完：', JSON.stringify(q.queue_running?.length), JSON.stringify(q.queue_pending?.length));
  process.exit(3);
}

const clientId = crypto.randomUUID();
const t0 = Date.now();
const res = await fetch(`${base}/prompt`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ prompt: graph, client_id: clientId }),
});
const body = await res.json();
if (!res.ok) { console.error('提交被拒:', JSON.stringify(body, null, 2)); process.exit(4); }
const promptId = body.prompt_id;
console.log(`已提交 ${file} → prompt_id=${promptId}`);

const deadline = t0 + budget * 1000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2000));
  const h = await (await fetch(`${base}/history/${promptId}`)).json();
  const entry = h[promptId];
  if (!entry) continue;
  const ms = Date.now() - t0;
  const status = entry.status?.status_str || '(无状态)';
  const completed = entry.status?.completed;
  const imgs = Object.values(entry.outputs || {}).flatMap((o) => o.images || []).map((i) => `${i.subfolder ? i.subfolder + '/' : ''}${i.filename}`);
  console.log(`状态=${status} completed=${completed} 耗时=${(ms / 1000).toFixed(1)}s`);
  if (imgs.length) console.log('产出:\n' + imgs.map((i) => '  ' + i).join('\n'));
  const msgs = entry.status?.messages || [];
  for (const m of msgs) if (/error|exception/i.test(m[0])) console.log('消息:', JSON.stringify(m).slice(0, 600));
  process.exit(completed === false ? 5 : 0);
}
console.error(`等满 ${budget}s 仍未出结果`);
process.exit(6);
