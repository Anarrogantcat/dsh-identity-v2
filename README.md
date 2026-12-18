# dsh-identity-v2 · 大肥鱼

一个 **DSH 人格插件**：给 AI 一个持久的自我、人格与记忆，让它像人一样在聊天里活着。

- **人格与自我**：独立的 persona、三观、边界，按自己的立场回话。
- **记忆与关系**：记住谁是谁、谁对她好与坏、和每个人的关系进度。
- **情绪**：七情六欲，会起来也会回落；心情会影响语气和话的长短。
- **能力工具**：记/忆、联网搜索与读链接、看图、生图、语音合成。
- **生图**：经本地 ComfyUI 出图，三个引擎（Krea2 默认 Muse V4 fp8、MOSS 默认 Dirty-MossV2、Qwen 2.1 Turbo）；MOSS 默认 50 步官方档 + Spectrum 缓存加速；**画图、选引擎/底模、LoRA 扫描与 A/B、历史都不依赖模型余额**，断网/欠费时也能出图和管理 LoRA。
- **面板**：DSH Web 侧栏有控制台、设置页与状态卡；第三个标签 **LoRA 验收** 是本地 LoRA Intake 独立列表（只读：待验收/已采用/已拒绝、引擎/底模、角色、触发词、建议强度、A/B 秒数）；扫描/试跑/采用仍走 `#lora`。
- **通道**：核心只认 `Event`，不碰任何通道协议；仓库自带 QQ 适配器，其它通道可以按 `channels/base.js` 的契约自行接入。

> 设计原则：**核心不绑死通道**。换通道只加适配器，不改 `core/`。

## 安装

```bash
# 从 GitHub 安装
dsh plugin install dsh-identity-v2@github:Anarrogantcat/dsh-identity-v2

# 或本地链接
dsh plugin install dsh-identity-v2@file:/path/to/dsh-identity-v2
```

装完在 DSH 设置里启用插件。插件 id 是 `dsh-identity-v2`，与旧版 `dsh-identity` 互不冲突，数据目录各自独立（`~/.dsh/storages/dsh-identity-v2`）。

## 首次配置主人（重要）

白名单默认开启，但**不会**把第一个来私聊的人自动设成主人（`scope.firstDmClaimsOwnership` 默认 `false`）。启用前请先在本地配置里明确写入主人：

- QQ：在 `roles.owners` 填入主人的 QQ 号；
- Telegram：在 `transport.telegram.owners` 填入主人的 Telegram 用户 id；
- 或使用本机受信任入口生成的 `owner` 用途绑定码，在私聊发送 `#绑定 <8位码>` 认主。

未配置主人、也没有认主绑定码时，陌生人私聊会被拒绝；`dmFromFriends` 放行的好友聊天仍只是普通白名单用户，不会获得主人权限。只有你明确把 `scope.firstDmClaimsOwnership` 设为 `true`，才会恢复「owners 为空时首个私聊者自动成为主人」的旧行为——不建议在公网/陌生环境开启。已有 `roles.owners` / `transport.telegram.owners` 的安装不受影响。

## 配置

配置由 DSH 的设置页/配置文件维护（`~/.dsh/storages/dsh-identity-v2/config.json`）。常调项：

- `llm`：模型与默认思考强度（默认 `high`，系统不会自动降）。
- `draw`：ComfyUI 地址、工作流、LoRA 规则；`autoLoraPick` 只在显式 `#画` 描述内按画风/质感/题材挑 LoRA（command 模式下普通聊天不会触发出图）。
- `voice`：本地语音合成（sherpa-onnx，女声模型可换）。
- `channels.qq`：QQ 适配器的连接与账号配置。

## 指令

在聊天里发 `#帮助` 看指令总表；`#帮助 <指令>` 看单条说明。常用：

```
#帮助 / #版本 / #状态 / #记忆
#记得 <内容>
#lora / #画 <描述> / #画状态
#lora 扫描 / #lora 文本 / #lora 试 <序号> / #lora 采用 <序号> / #lora 拒绝 <序号>
```

其它指令以 `#帮助` 实际输出为准。

## 绘图工作流 v2 摘要

- 一套显式 `#` 指令入口、三个引擎：Krea2（默认 Muse V4 fp8）、MOSS（默认 Dirty-MossV2，默认 50 步 euler/sgm_uniform + Spectrum 缓存，可关）、Qwen（海报/带字/已验收的编辑）。
- 默认 3:4 画布 **1536×2048**。Krea2 用 two-stage；MOSS 默认单采 50 步直出 2K，二采/成片才放大二段。面板可在 **设置 → 引擎与底模 / MOSS 引擎** 切换引擎、底模、MOSS 50 步与 Spectrum。
- LoRA 最多 **4 条非滑块生效**；手动 > 角色 > Recipe/风格 > 自动 > 面板默认；超限丢弃低优先级并说明，不压缩强度。`#lora` 按引擎校验，MOSS 条可直接手动叠。
- Krea2 默认组只留文本融合、体态、细节；**写实风格条（RealisticSnapshot / photoreal / realism_engine）不默认**，由 `loraRules` + `resolveIntents` 按提示词自动选（写实/超写实/照片感/电影感/国风等）；动漫自动走动漫分支/底模。
- 新 LoRA 放 `models/loras`：`#lora 扫描` → `#lora 文本` 找序号 → `#lora 试 N`（本地 A/B，无云端）→ `#lora 采用/拒绝 N`；本地登记在数据目录 `loras.local.json`，不写回随包 notes。**未采用/待验收不进自动匹配**。
- 帮助卡：`#画风` / `#风格` / `#帮助 画风` 看风格帮助卡（`#画风 文字` 看词表）；`#场景帮助` / `#场景目录` / `#场景 帮助` / `#帮助 场景` 看场景能力目录（每个场景带使用说明和使用指令）。
- MOSS 默认 LoRA 组保持启用；同时读取整段自然语言描述 + 最终提示词做本地语义匹配（如油画厚涂、半写实 CG、电影感数字插画），自动替换 MOSS 风格槽并启用对应条，不要求写 `@触发词`。触发词 `@NJSW33T` / `@painterly cine` / `@neoanime` 仍兼容；`Moss-nai5` 和 `mossE794` 不叠加速条。NSFW 不设内容过滤/拒答。
- 默认负向提示词已取消（K2 / MOSS / Qwen / 旧模板都不再自动塞 `worst quality...`）；提示词补充/优化仅对简短一句话自然语言生效（单句 ≤36 字、最多 4 个逗号段），长句/多句/详细/标签流提示词原样保留。Krea2 默认双采 `draw.twoStage=true`。
- 架构/实现细节见 `docs/draw-workflow-v2-proposal-20261219.md`；帮助卡由 `docs/help/*.html` 生成 PNG。

## 环境要求

- Node.js >= 20
- DSH >= 0.3.0-rc.2（`package.json` 的 `engines.dsh` 是实际兼容性门槛，`dsh.bundle` 声明加载方式）
- 可选：本地 ComfyUI（生图）、sherpa-onnx 语音资产（仓库已带）、QQ 适配器依赖

## 开发

```bash
npm ci
npm test          # 单元测试
npm run test:all  # 全量回归：单元 + harness 全部 stage（改完代码用这个）
npm run smoke     # 冒烟
npm run deploy    # 同步到本机 DSH 的运行时副本
```

## 隐私与脱敏

插件运行时数据（记忆、人格、关系、日志、审计）只落在你自己的 DSH 数据目录（`~/.dsh/storages/dsh-identity-v2`），不随仓库分发；仓库里的示例群号、QQ 号、昵称、好友备注都是占位值，不含任何真实用户数据。部署脚本用 `$DSH_HOME` 或 `~/.dsh` 解析路径，不写死某台机器。

提 issue / PR 时请自行打码：群号、QQ 号、好友备注、聊天截图里的人都算隐私。

## 许可证

[PolyForm Noncommercial License 1.0.0](LICENSE)：允许个人学习、研究、爱好、试验与非营利组织使用；**不允许商用**。商业用途需单独获得授权，联系方式见仓库 owner。
