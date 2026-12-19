# 后续修复：能力认知 / 带图自然改图 / 全帮助卡 / 面板 LoRA 验收（2026-12-19 晚）

## 现象与根因

- 用户 DM 截图：带图发「编辑换成ol套装」，她回复「我这边当前只有查状态的功能，没有能出图或改图的功能」。
- 审计 `audit.jsonl` 记录：09:28:48 这条消息进了普通聊天，没有进入任何画图能力；当时配置 `draw.mode = "command"`。`core/drawMode.js` 在 command 模式把 `draw_image` 从模型工具白名单移除，只保留查状态/历史等；`core/naturalEdit.js` 当时不存在，命令层只认 `#` 前缀。
- 另一个根因：`capability/abilities.js` 的旧文案仍说「我会画图：说『画个…』就行…抽卡」，与 command 模式冲突；且没列新增换装/修复/模板/批量/多图/概念图能力。她只知道自己“会画”，却不知道为什么现在调不动、能画什么。
- 对照证据：10:53:06 `#换装` 实际成功（`source=edit-换装`, `branch=edit`，输出 `draw-1797648785207-1.png`），说明编辑链路本身是好的，缺的是自然语言入口与自我认知。
- 上一轮只更新了 draw-help/client 面板提示，**没有同步** `scene-help`、`help-main`、`lora-help`、`status-help`、`style-help`；`LoRA Intake` 面板也还是只读列表。

## 修复

1. **带图自然改图窄转接** `core/naturalEdit.js` + `core/mind.js`（1.47 步，命令层之后、普通聊天之前）：
   - 只在 `command` 模式、带图、私聊（或群里 @ 她/回复她）时识别**明确改图口语**，自动转已有编辑指令，仍走原队列/历史/落盘/像素保护。
   - 截图同款：`编辑换成ol套装` → `#换装 ol套装`；还覆盖 `把背景换成海边` → `#换背景 海边`、`去掉背景里的路人` → `#消除 背景里的路人`、`把外套换成白色连衣裙` → `#换装 白色连衣裙`、`帮我修一下手` → `#修手`、`换成下雪的冬夜` → `#换天气 下雪的冬夜`、扩图/老图修复/重打光/细节增强/修脸/修丝袜/抠图/通用改图等。
   - 负控：无图、闲聊（「今天天气不错」带图也不接）、群里没 @、auto 模式都不抢；普通「画个猫」仍只聊天。audit 记 `edit.natural` + `reply.out`。
2. **能力认知与 command 模式一致** `capability/abilities.js`、`core/persona.js`、`core/mind.js`：
   - `abilitiesText(cfg)` 按模式：command 明确“画图/改图要发 # 指令”，列出基础画/改图、带图编辑、线稿、群像、壁纸、超分、材质、批量等（完整表留在帮助卡，不把几十条指令全塞进人设预算）；带图改图口语示例；auto 保持旧自然语言说明。
   - `abilitiesDetail(cfg)` 作为**可选补充段**，只在不动任何既有段的剩余预算里整段加入（预算紧整段丢，不截断）；三观/上次选择优先于能力清单，既有情绪/立场/主人/成长段不被新文案挤出。
   - 修复初版长文案挤掉 `我选了「不伤人」`、立场/owner 等 prompt 段的回归；`npm test`/test:all 全绿。
3. **全帮助卡同步 + 重渲** `docs/help/build-cards.mjs`、`docs/help/draw-help.html`、`assets/help/*.png`：
   - `scene-help`：新增「改图 / 控制 / 模板 / 批量 / 概念图」双栏整块 + LoRA 面板操作说明，900×2446。
   - `help-main`：新增换装/消除/修复/模板/批量/多图等行 + 面板 LoRA 验收操作；改为双栏宽卡平衡排版，900×1750。
   - `lora-help`：面板列表从“只读”改为可直接扫描/试跑/采用/拒绝/恢复待验收；双栏平衡，900×1579。
   - `status-help`：新增 LoRA 验收面板可操作行；`style-help`：新增风格迁移/混合与多图参考行。
   - `draw-help`：command 例外说明、截图同款示例、全表同步；按用户反馈重新排版：第 3 节与第 4/5 节全部 `.two` 栏按内容高度重分配，左栏不再出现大片空缺；第 4/5 改宽幅双栏，900×3832（旧 4605，更紧凑均衡）。
   - 其余 memory/persona/video 卡照常重渲（尺寸基本不变）。
4. **面板 LoRA Intake 可操作化** `index.js`、`client.js`、`core/dashboard.js`、`capability/loraAb.js`：
   - 单入口新增 action：`lora.scan` / `lora.adopt` / `lora.reject` / `lora.reset` / `lora.ab`；后端真实调用 `scanLoras` / `setLoraStatus` / `runLoraAb`，缺名/未登记/加速条裸试/并发忙都明确拒绝，审计 `lora.scan` / `lora.status` / `lora.ab`。
   - 面板「LoRA 验收」：扫描新文件按钮；每行「试跑 / 采用 / 拒绝 / 恢复待验收」按钮；操作中禁用显示扫描中/试跑中/处理中；成功/错误提示；完成后刷新数据；A-B 记录路径/耗时/同图提示。
   - `dashboard.loraIntake` 的 `ab` 增加 basePath/plusPath；`commands` 文案更新。`capability/loraAb.js` 的 A/B prompt 改为 1024×1024 方形（原 2K 竖图在 16G MOSS 上 >10 分钟不可用）；两臂仍同 prompt/seed，不自动采用。

## 真机/测试证据（`.tmp/fix/`）

- `natural-edit-real-result.json`：真实 `loadConfig` + builtin 注册，`naturalEditRoute({text:'编辑换成ol套装',media:[.tmp/p2/source.png]},cfg)` → `#换装 ol套装`；`dispatch` 真跑 **12.96s**，输出 `D:\AI\大肥鱼\私聊-0\draw-1797690071967-1.png`（689,495B，512×768）；历史 `branch=edit`, `source=edit-换装`, engine=qwen，prompt 为“把图1中人物的服装换成：ol套装…”。视觉：原蓝发女孩变成黑色西装+白衬衫+蓝色领带+西装裙，帽子/姿势/窗景保留。
- `panel-ab-result.json` + `panel-ab-base.png` / `panel-ab-plus.png`：临时 data 隔离，真实 ComfyUI 跑面板 action `lora.ab` for `NSS_MOSS_v2.safetensors`（MOSS 风格条）：`ok:true, same:false`；无候选 141,986ms / +候选 127,145ms（合计约 269 秒）；`storedAb:true, storedAbSame:false`（A/B 证据写本地但不等于采用）；两张图副本 1,326,515B / 1,351,173B，`panel-ab-contact.png` 可见 +候选皮肤/质感明显变化。
- 单测：`test/awareness-natural-edit.test.mjs`（4）、`test/lora-panel-actions.test.mjs`（2，真实 mountRoutes 路由 + temp overlay）、`test/help-sync.test.mjs`（3，全卡文案/面板 action/PNG 尺寸），`test/remediation.test.mjs` 全 21 通过（人设预算无回归）。
- 全量：`npm test` **192/192**；`npm run test:all` **53/53**（`npm-test.log`、`test-all.log`）。

## 提交 / 部署 / 部署副本复验

- 实现提交：`0610cf2a551aea47953e554b471ebcc459c829f6` — `fix(draw): route image edits, sync self-awareness/help cards, make LoRA panel actionable`（28 files changed, 805 insertions, 90 deletions）。
- `npm run deploy`：`synced 795 files -> 3 targets` / `ok`；三个部署副本逐字节核对各 **265/265** tracked 文件，missing=0 / mismatch=0；`draw-help.png` SHA-256 `082096a9...d8562` 三份一致。
- 从部署目录独立 import `core/naturalEdit.js` / `capability/abilities.js` 验证：`selfTest()=true`；`{text:'编辑换成ol套装',scope:'dm:1',media:[...]}` → `{command:'换装',args:'ol套装',text:'#换装 ol套装'}`；能力话术含该示例。
- 部署副本 `#抠图` 真机：`draw-1797690396572-1.png`（489,279B RGBA）。
- 线上进程：2026-12-19 09:04 启动的 DSH 宿主在部署前已加载旧代码；**需重启/新会话后**加载本次修复（含面板 LoRA 操作按钮与帮助卡）。本轮未强制重启（会中断当前会话），用户重启后按原流程复验。
