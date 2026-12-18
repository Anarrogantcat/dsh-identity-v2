# P5 批量与自动化验收记录（2026-12-19）

## 结论

**P5 出口通过**：参数矩阵、批量任务表、任务状态查询、断点续跑、失败重试、自动归档、夜间静默与显存余量守卫全部实现并有真机/故障注入证据；全量 `npm test` 181/181 通过。尚未提交、未部署。

## 实现：`capability/taskQueue.js`

- 解析：`parseMatrixArgs`（`#参数矩阵 101,202 | 4,6 描述`，1–3 步数、总任务≤12）；`parseBatchArgs`（`;`/`；`/换行分条、≤10 条）。
- 任务表：`newTable` 生成 `bt-…` id；`runTable` 状态原子写 `draw-tasks.json`（`taskStateFile` 可覆盖隔离），每个任务状态 pending/running/done/failed、attempts、path、archivePath、error、ms；每步前后落盘。
- 执行：`defaultRunTask` 调用现有 `draw` 主链；矩阵任务固定 Krea2 fast/twoStage=false 并把每个步骤值传进 cfg.draw.steps；批量任务沿用当前 cfg。
- 失败重试：每任务默认重试 1 次（OOM `/free`+Tiled 等内层恢复仍在 draw）。
- 续跑：跳过 done、重置中断 running 为 pending、只跑 pending/failed；`#续跑 [id]`。
- 自动归档：每个成功任务原图复制到 `<draw.outDir>/archive/<tableId>/<序号>-<label>.png`，状态表记录 archivePath。
- 暂停守卫 `pauseReason(cfg)`：
  - `draw.taskQueue.nightPause {enabled,from,to}` 本地小时命中 → paused；
  - `draw.taskQueue.minFreeVramMb`：读 Comfy `/system_stats` 的 `devices[0].vram_free`，余量低于阈值 → paused（注：是**显存余量阈值**，不是 GPU 温度传感器）。
  - 命中时不发任务，任务表 paused；解除后 `#续跑`。
- 命令：`#参数矩阵`、`#批量任务`、`#任务表 [id]`、`#续跑 [id]` 注册 builtin；超时批量/续跑 60 分钟。

## 真机验收（`.tmp/p5/`）

命令记录脚本：`probe-tasks.mjs`；结果 `task-results.json`；状态文件 `tasks-real.json`；显存守卫 `probe-vram.mjs`/`vram-guard-result.json`。探针 cfg 覆盖 `taskStateFile`，产出仍落真实用户 outDir 并真实归档。

| 项 | 场景 | 输出与数据 |
|---:|---|---|
| 45 | `#参数矩阵 101,202 | 4,6 512x768 蓝色高领毛衣银发少女窗边看书` | 4/4 成功；`D:\AI\大肥鱼\私聊-5\draw-1797629729683-1.png`(655,164B)、`…734671-1.png`(714,395B)、`…738396-1.png`(622,955B)、`…743360-1.png`(621,335B)；四张 SHA-256 各不相同；任务表 `bt-mxtibjtw-00d443` done，labels `seed101-step4`, `seed101-step6`, `seed202-step4`, `seed202-step6`；`#任务表` 显示 steps/paths/归档路径；archive `D:\AI\大肥鱼\archive\bt-mxtibjtw-00d443\01..04-*.png` |
| 46 | `#批量任务 <窗边少女> ; <雨夜街道>` | 2/2；`draw-1797629747085-1.png`(595,991B)、`draw-1797629753346-1.png`(621,259B)；表 `bt-mxtic363-92ddc2` done；`#任务表` 返回 2 行状态+原始路径+归档路径，media 2 张 |
| 47 | 夜间窗口 `{enabled:true,from:0,to:24}` 下 `#批量任务 <樱花少女>` | 返回 `ok:false, code:paused`，`say` 明确“夜间静默时段 0:00–24:00…（任务表 bt-mxticavh-72622f）”；表 `paused`，任务 `pending`、0 张产出；切换守卫关闭后 `#续跑 bt-mxticavh-72622f` → 1/1 done，`draw-1797629759556-1.png`(737,535B)，`#任务表` 显示 done+归档；复用同一任务表无重复成功项 |
| 47 | `minFreeVramMb=999999` 下 `#批量任务` | 真实 `/system_stats` 读得 vram_free 1110MB < 阈值 → `ok:false, code:paused`，明确提示显存余量不足和任务表 id，未发任何图；`vram-guard-result.json` |
| 48 | 失败重试 | 单测 `runTable` 注入：任务 b 第 1 次失败、第 2 次成功，总调用 3 次，attempts=2，任务表 done；自动归档文件内容校验通过 |
| 48 | 断点续跑 | 单测：第一轮 a 成功、b/mid 失败，表 partial；第二轮只调用 b/mid（a 不再调用，attempts 仍 1），全 done；启动时把上次 `running` 视为 `pending` |
| 48 | 自动归档 | 真机 3 张任务表（4+2+1）每张 done 任务的 archivePath 文件均存在；`#任务表` 返回归档路径 |

## 测试

- 新增 `test/task-queue.test.mjs` 4/4：解析边界（步数 0/超范围拒绝、矩阵总上限 12、批量上限 10）、批量表持久/重试/归档/查询、续跑跳过 done、0–24 夜间守卫暂停后恢复完成。
- 全量 `npm test`：181/181 pass（`npm-test.log`）。

## 说明/边界

- `#参数矩阵` 固定走 Krea2 fast 分支并变化 steps；`cfg` 同变实验未做，不把 cfg 称作已支持维度。
- 显存守卫是“空闲显存余量阈值”，不读取 GPU 温度；不能声称温度传感器控温。
- 任务表持久化最多保留最近 40 张表（状态文件内清理旧表），归档目录不自动删除。
- 真实显存余量随机器负载变动；探针用阈值 999999MB 稳定触发 paused，阈值 0/不设置时运行。
