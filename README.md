# dsh-identity-v2 · 大肥鱼

一个 **DSH 人格插件**：给 AI 一个持久的自我、人格与记忆，让它像人一样在聊天里活着。

- **人格与自我**：独立的 persona、三观、边界，按自己的立场回话。
- **记忆与关系**：记住谁是谁、谁对她好与坏、和每个人的关系进度。
- **情绪**：七情六欲，会起来也会回落；心情会影响语气和话的长短。
- **能力工具**：记/忆、联网搜索与读链接、看图、生图、语音合成。
- **生图**：经本地 ComfyUI 出图；**不依赖模型余额**，所以断网/欠费时也能出图。
- **面板**：DSH Web 侧栏有控制台、设置页与状态卡。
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
- `draw`：ComfyUI 地址、工作流、LoRA 规则；`autoLoraPick` 打开后，聊天里提到画风/质感/题材会自动挑 LoRA。
- `voice`：本地语音合成（sherpa-onnx，女声模型可换）。
- `channels.qq`：QQ 适配器的连接与账号配置。

## 指令

在聊天里发 `#帮助` 看指令总表；`#帮助 <指令>` 看单条说明。常用：

```
#帮助 / #版本 / #状态 / #记忆
#记得 <内容>
#lora / #画 <描述> / #画状态
```

其它指令以 `#帮助` 实际输出为准。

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
