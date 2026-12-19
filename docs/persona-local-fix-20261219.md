# 本机模型女性人设 + 删除 LoRA 残留 + 关于「她能不能形成自己的性格」（2026-12-19 深夜）

## 1. 本地模型人设（不是核心女孩的人格档案）

### 之前是什么

`llm/local.js` 的 `LOCAL_PERSONA` 是「你是『鲸鱼娘』的助手，替她接话……」，是短回复护栏，不是女性角色；所有经过本机 Ollama 的请求（聊天兜底、画图导演/学习/自检）都套同一段助手前缀。

### 现在改成什么

- 新增女性角色「大肥鱼 / 鲸鱼娘」本人的 6 套性格，写在 `llm/local.js` 的 `LOCAL_PERSONAS`：
  - `natural` 自然·大肥鱼（默认）
  - `gentle` 温柔体贴
  - `lively` 元气活泼
  - `tsundere` 傲娇嘴硬
  - `cool` 高冷知性
  - `clingy` 软萌粘人
- 公共前缀明确：**女性 AI 角色、以本人身份接话，不是助手/客服**；短句群友口吻；看不到图、画图改图让本体处理；不假装。
- 新增配置 `llm.local.personaPreset`（默认 `natural`），设置面板 **设置 → 对话 → 本机模型人设（女性，可选性格）** 可选六套，中文标签齐全。
- 用途分流：`purpose=draw/learn` 的画图导演/蒸馏/自检使用新的 `LOCAL_TASK_PERSONA`（只服从任务指令、不套聊天性格）；聊天兜底（默认/chat）才用所选女性性格。这样不会为了“女性人设”把 JSON 任务带偏。
- 帮助卡同步：`persona-help` 与 `help-main` 已补设置路径和 6 套性格说明。
- 真机 Ollama（Gemma-4-E4B-Uncensored）同一句「今天加班好累，跟我说句话」六套结果均成功且语感不同（`.tmp/local-persona/preset-real-results.json`）：
  - natural：「哎呀，辛苦啦。快去泡个热水澡吧~」
  - gentle：「呜呜，好累呀。😔 辛苦啦，抱抱你～ 要不要听点好听的？」
  - lively：「哎呀，辛苦啦！😫 加班是真磨人哈~ 要不听我跟你唠唠嗑嘛？嘻嘻！」
  - tsundere：「累什么呀，这点小事。来，听我唠两句。」
  - cool：「累了就歇着呗。别硬撑。」
  - clingy：「呜呜呜，累坏了嘛～😭 你辛苦啦！要不要听听大肥鱼给你讲点甜的？💖」

注意：这是**本机模型兜底聊天用来模仿她**的风格模板；不是她的核心人格本体。

## 2. 她（核心，不是本地模型）能形成自己的性格吗？

现状：**能形成一部分“从经历里长出来的稳定习惯/判断”，但还不能完全自己写自己的人设。**

已有机制（真实代码）：
- `core/traits.js`：从行为观测里长特征。规则是 `raw = base × 情绪 × 关系 × 重复 × 时间`；一次两次不算，`MIN_COUNT=3`、跨天证据、置信门槛（默认 0.75 升 primary，低于 0.4 降回 candidate），还要过「只认她自己的第一人称判断」「不许写做不到」等硬校验。固化后由 `persona.buildGrowth` 进入每轮人设（「我是这样的人…」）。
- `core/mind.js` 的 `traits.observe` 生产写入：只对非陌生人、封闭话题词表命中（游戏/代码/学习/工作/吃饭/睡觉/情绪/宠物/音乐/天气）；同时记 mood、bond、people、stance（对某话题的态度，可被后来正面经历推翻）、promise、values 的两难取舍与理由；这些都会回灌人设/下一次判断。
- `core/personaLearn.js`：人格蒸馏只产候选（口头禅/雷区/待人原则/偏好），**不会自己改人设**；主人/管理员在面板「学习与蒸馏」或 `#人设 采纳` 才写进 `persona.adopted`（≤5 条）。
- 真实状态（读取 `D:\AI\大肥鱼\状态\dsh-identity-v2\traits.json`）：目前 8 条特征，3 条已固化 primary（两条游戏、一条宠物），其余是候选（吃饭/天气/代码/工作/情绪）；但全部 type=fact（话题习惯/事实），还没有稳定形成「自己的判断/价值观式性格」。`persona-learn.json` 当前没有候选。所以她现在有“会偏好什么话题、会跟谁亲近”的雏形，还谈不上完全自我形成的性格。

要变成真正「她自己的性格」，还缺的三层（建议，不是本轮已实现）：
1. **自我叙事（identity narrative）**：定期让她回看自己的行为证据，用第一人称写“我发现我好像更……/我其实不喜欢……”，不是外部形容词贴标签；每条必须带来源事件，可查看可撤回。
2. **慢变量（temperament）**：如好奇/谨慎、外向/安静、利他/自利等少量连续维度，随长期经历缓慢变化（有上限/衰减，不因一次对话翻转），并自动影响措辞、选择和行动，而不仅是 prompt 里一句话。
3. **可审查的自我修改**：允许她提交“性格更新提案”（候选），默认由主人确认（或给自动采纳设很小边界如只在无害偏好内、可回滚），底线/价值观不被自动改写。这样她不是“选了温柔/傲娇的本地模型”，而是真的从经历里长成某个样子。
- 当前选择「温柔/元气/傲娇…」是**本地兜底模型的表达滤镜**，与核心 traits/成长是两套；不要把两者当成同一人格模型。

## 3. 删了 LoRA 文件还显示：排查与修复

用户截图：`Detailer-KREA2.safetensors` 开关仍在。实测：
- 硬盘 `D:/AI/ComfyUI/ComfyUI/ComfyUI/models/loras/Detailer-KREA2.safetensors` 已不存在（只剩 `.rgthree-info.json` 侧车）；本地 overlay `loras.local.json` 里没有它。
- 根因 A：`capability/lora-catalog.js` 在 ComfyUI **在线**时仍把 `assets/comfyui/lora-notes.json` 的所有条目并入 entries，从未用 `LoraLoader.input.required.lora_name` 的真实文件清单过滤 → 已删的 notes 条目像幽灵一样存在。
- 根因 B：`capability/loraIntake.js` 的 `scanLoras` 只增改、从不删除已消失文件在 overlay 里的记录。

修复：
- `catalog(baseUrl)`：本地列表成功时建立 `localSet`，notes 与本地新登记的循环都跳过不在本机实际清单里的名字；离线仍保留 notes 兜底（但 `localOk=false,total=null` 明确说明非实装）。
- `scanLoras`：整目录扫描剔除已不存在的 overlay 条目并统计 `removed`；指定 `names` 的子集扫描不误删其他文件。`#lora 扫描` 面板/指令提示与 `lora-help` 同步显示「清理已删除」。
- 真实核对：`catalog` 用当前 ComfyUI 返回 `localOk=true,total=116,entries=116,hasDeleted=false`（Detailer 已不再列出）。
- 新增 `test/lora-delete-sync.test.mjs` 2 条：删除文件后整目录重扫 removed=1、子集扫描不误删；在线 catalog 不含已删除 notes 条目、离线兜底仍保留说明（total=null）。

## 4. 回归

- `npm test`：**200/200**（新增 `test/local-persona.test.mjs` 6 条、`test/lora-delete-sync.test.mjs` 2 条）；`npm run test:all`：**53/53**；日志 `.tmp/local-persona/npm-test.log`、`.tmp/local-persona/test-all.log`。
- 证据：`.tmp/local-persona/preset-real-results.json`（六套真机 Ollama 回复），`.tmp/fix/`（上一轮修复证据）。
- 实现提交：`a8e3500e59351048210419919501778010438e81` — `feat(local): female persona presets; fix deleted LoRA remnants`（18 files changed, 403 insertions, 18 deletions）。
- `npm run deploy`：`synced 804 files -> 3 targets` / `ok`；三个部署副本各 **268/268** tracked 文件逐字节一致（missing=0 / mismatch=0）；`draw-help.png` 仍为上一轮 SHA `082096a9...d8562`。
- 需重启/新会话后宿主才加载本次与上一轮修复；部署副本已更新（本机真人设 + 已删除 LoRA 不再出现在 catalog 的修复已随副本同步）。
