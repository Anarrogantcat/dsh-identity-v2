# dsh-identity-v2

大肥鱼的重构版：一条住在群里的 AI 鲸鱼娘。会聊天、会记事、会生图、会说话。

**这是新插件，不是旧版的升级包。** 插件 id 是 `dsh-identity-v2`，和旧版 `dsh-identity` 不冲突，两个可以同时装着。数据也各存各的（`~/.dsh/storages/dsh-identity-v2`），旧版的记忆不会自动搬过来。

---

## 现在能做什么

| | 状态 | 说明 |
|---|---|---|
| 聊天 | ✅ | **B1 契约不匹配已修（2026-12-07 18:05）**：`createLlm` 把 `{ok,data:{text}}` 换算成 `{text}`，`reply.compose` 两种形状都认；实测 `compose 输出 {"text":"（假模型）收到：在吗"}`。真模型仍要过余额（O-2） |
| 情绪 | ✅ | 七情，会起来也会回落，`decay()` 真在跑（面板可见六维在变）；`ev.emotion` 标签 18:26 起有人写 |
| 记忆 | ⚠️ | 按 `group:/dm:/web:` 分域隔离、写得进；`knows()` 已接进关系判定（18:14）、记忆条目也带 `emotion` 标签（18:26）；但 `query()` **仍是零调用** —— 她还不会「想起」旧事，只是分得清谁是谁、带没带情绪 |
| 人格 | ⚠️ | 三级状态机 `candidate → primary → dropped` 在；但 `observe()` **零调用** —— 人格长不出来 |
| 承诺 | ❌ | `promise.make()` / `fail()` **零调用** —— 一条承诺都产生不了 |
| 生图 | ⚠️ | 代码侧有客户端 / LoRA / 队列 / 诊断（`capability/` 8 个文件、4,117 行，实测）；**工作流本身今天才有设计**（[`docs/comfyui-workflow.md`](docs/comfyui-workflow.md)），未实机验证。不依赖模型余额这条是真的 |
| 看图的诊断 | ✅ | 出图失败会说清是哪一环 |
| 语音合成 | ✅ | 本地 sherpa-onnx，不再依赖外部服务 |
| 左侧面板 | ⚠️ | 侧栏图标 + 控制台 + 设置页都在；但有 5 块空间没有数据源（见 `docs/ui-demo-v7.html`） |
| 通道注册表 | ❌ | **三张表全是空的。** `channels/qq.js` 导出了 adapter，但从没调 `registerChannel()` |
| 白名单 | ❌ | **还没做。任何群任何人都能触发她** |
| QQ 指令层 | ❌ | 旧版那套 `#绑定` 等命令没搬 |

上面每一条 ❌/⚠️ 的判据、根因、预计工期和日期，逐条列在 [`docs/open-items.md`](docs/open-items.md)。
**这个仓库的诚实口径：能跑通的才标 ✅。** 旧版就是栽在「测试绿 = 需求满足」上。

---

## 装

```bash
# 从本仓库装
dsh plugin install dsh-identity-v2@github:Anarrogantcat/dsh-identity-v2

# 或者本地链接
dsh plugin install dsh-identity-v2@file:/path/to/dsh-identity-v2
```

装完要重启一次 dsh web。

### 依赖

语音合成用了两个原生依赖，`npm install` 会自动装：

- `sherpa-onnx-node` —— 推理引擎（带 Windows x64 的 dll）
- `silk-wasm` —— 把 WAV 转成 QQ 认的 silk

模型 13 MB 跟着仓库走，不用另外下。

---

## 分层

```
channels/ + sources/     薄：外部 ⇄ 统一事件
        ↕  Event / Reply
core/                    厚：事件·意图·情绪·记忆·人格·承诺·回复
        ↕
capability/              她自己有的：画图·看图·语音·媒体（断网也能跑）
        ↕
llm/                     统一调用·思考分档·重试·流式
```

**铁律：`core/` 绝不 import `channels/` 或 `sources/`。** 测试守着这一条。

想让核心绑死某个通道，测试会先红。

---

## 目录

```
index.js          插件宿主半边入口：export name/inject/apply，挂 HTTP 路由
client.js         浏览器半边：注册侧栏图标 + 面板 + 设置页
cordis.patch.yml  宿主加载声明（缺这个 apply() 不会跑，面板就是空的）

core/
  mind.js        入口：handle(event) → Reply | null
  event.js       Event / Reply 模型 + 校验
  registry.js    三个注册表（通道 / 数据源 / 能力）
  persona.js     人设底座 + 组装注入
  mood.js        情绪
  memory.js      记忆（分域、淡忘）
  traits.js      人格（三级状态机）
  promise.js     承诺
  voice.js       语音合成
  experience.js  经历归一
  settings.js    设置项 schema
  diagnose.js    出图诊断
  danger-run.js  危险操作执行器
  infra/
    store.js       读写 + version + 损坏兜底
    config.js      配置 + mtime 热加载
    writequeue.js  按路径串行 + 原子写
    audit.js       审计落盘 + 保留 + eventClass
    redact.js      三类脱敏（凭据 / 路径 / 私聊）
    scheduler.js   定时任务集中表 + catchUp
    taskguard.js   幂等 + 租约 + 退避熔断 + 预算闸
capability/        生图·看图·ComfyUI·LoRA·提示词·队列·诊断
channels/          通道适配器
llm/               模型调用·思考分档·传输层
```

`core/` 里有 15 个模块，每个都带 `selfTest()`，一共 300 多条断言。

---

## 三个必须知道的口径

### scope 分域键

```
group:<群号>   群聊
dm:<用户号>    私聊
web:<会话id>   web
```

由**通道适配器算好再交上来**，核心不自己拼。缺失直接报错，不许进核心 —— 宁可丢这条，也不要它污染别的域。

### 三个名字别混

| 概念 | 取值 | 用途 |
|---|---|---|
| `channel` | `qq-group` `qq-dm` `web` | 通道标识 |
| `scope` | `group:X` `dm:X` `web:X` | **分域键**，记忆隔离用 |
| `scene` | `group` `c2c` `web` | **人设语气**，由 scope 前缀推出 |

### 审计必须带 eventClass

```
state-change  状态真变了（人格升降、承诺兑现、记忆推翻）→ 时间轴显示
decision      判断过程（接不接、为什么）                → 折叠
noise         心跳、tick 成功、缓存命中                   → 只进日志
```

**缺了拒写。** 审计是 append-only，事后补字段等于历史日志全无分类。

审计的**事件名是白名单**：没登记的事件调用 `audit()` 返回 `not_allowed`，一个字节都不写。宁可静默失败也不写脏记录 —— 但这也意味着加新事件必须同时登记，否则你会以为记了其实没有。

---

## 配置

数据目录 `~/.dsh/storages/dsh-identity-v2`，可用 `IDENTITY_V2_DATA` 覆盖。

`<data>/config.json` 带 mtime 热加载，改完不用重启。

所有默认值都在 [`core/infra/config.js`](core/infra/config.js) 的 `DEFAULTS` 里 —— 那就是文档，不许散落代码里。

思考强度只有四档：**off / low / high / max**（宿主真实枚举，没有 medium、没有 minimal）。

---

## 语音

本机合成，零外部服务：

```
文本 → sherpa-onnx（VITS）→ WAV → silk-wasm → QQ 语音
```

实测 **723 ms 出 3.53 秒音频**，silk 编码 66 KB。

音色是 piper 的 `zh_CN-xiao_ya`（通用中文女声，22050 Hz）。**这不是角色专属音色**，要换得另训模型，但换模型不用改代码。

三个实测出来的坑，代码里都有注释：

1. sherpa-onnx ≥ 2.0 废了 piper 的 `dataDir`，必须显式传 `lexicon`。只给 `model` + `tokens` 会报「Please provide lexicon.txt」，而那个文件明明就在旁边。
2. 清理文本时**先删代码块再剥符号**。顺序反了反引号先没了，代码块正则再也匹配不上，结果把代码念出来。
3. 合成是同步 CPU 计算，必须 `setImmediate` 让出事件循环，否则会卡住整个进程，群里别人说话跟着顿。

---

## 测

```bash
node test/harness.js --smoke      快速冒烟（只跑单元自检 4 条）
node test/harness.js --stage1     单个阶段。编号 1~15、17~31 共 30 个（没有 --stage16）
node docs/check-draw-plan.cjs     生图方案自检
node docs/check-ui-plan.cjs      UI 方案自检（含 [J] 规格稿脱离宿主可读）
node docs/check-plan.cjs         已弃用：它查的 refactor-plan-v9.md 已删，只打印提示、退出码 2
```

**`test/harness.js` 不带参数只跑单元自检，不会跑任何阶段，也没有 `--all`。** 真要把 30 个阶段全跑一遍（PowerShell）：

```powershell
1..31 | Where-Object { $_ -ne 16 } | ForEach-Object { node test/harness.js "--stage$_" }
```

2026-12-07 实测：30 个阶段、**763 条断言全绿**（`--stage9` 曾因硬编码 tick 数一直红，已改按 `TICK_MODULES.length - 1` 推导）。

但**测试绿 ≠ 需求满足** —— 旧版就是栽在「测试全绿就当完工」这条上，需求达成度见 [`docs/open-items.md`](docs/open-items.md)。

---

## 加东西

**加通道**：新建 `channels/xxx.js` → 实现 `{id, inbound, outbound, capabilities}` → 调 `registerChannel()`。核心一行不改。

**加数据源**：新建 `sources/xxx.js` → 实现 `{id, fetch(query)}` → 调 `registerSource()`。

**加能力**：新建 `capability/xxx.js` → 实现 `{id, provider, policyKey, cost, timeoutMs, run}` → 调 `registerCapability()`。

**加经历来源**（读书、看视频、社交平台）：source 产出原始数据 → `core/experience.js` 归一成 Event（`source` 字段标明来源）→ 走同一条管道。

---

## 不许做的事

```
✗ 在 core/ 里写 if (channel === 'qq')
✗ 在 core/ 里 import 任何 channels/ 或 sources/
✗ 把渠道特有概念（群号、@、引用）带进 Event 必有字段
✓ 渠道特有信息放 Event.raw，核心不读
```

```
✗ 写了函数不接调用点        ← decay() 零调用、traitsMax 没人读，都是这个病
✗ 只看测试绿就说完成        ← 测试 ≠ 需求
✗ 拿"方案已经写了"替代"代码已经跑过"
✗ 报喜不报忧
✗ 静默丢字段                ← 界面渲染成 0 和真的 0 分不清，最难查
```

---

## 交接

**三份主文档，其余都不许当依据：**

| 文件 | 管什么 |
|---|---|
| [`docs/requirements.md`](docs/requirements.md) | 要什么（目标 / 要求 / 裁决 / 判据）。锁定期外只能读，改要先问 |
| [`docs/refactor-plan-v12.md`](docs/refactor-plan-v12.md) | 怎么做（唯一现行方案，13 个阶段含阶段 7.5 / 261h / G1~G54） |
| [`docs/kickoff-stage0.md`](docs/kickoff-stage0.md) | 阶段 0 具体怎么做（9 件事 / 15h） |

**界面规格**看 [`docs/ui-demo-v7.html`](docs/ui-demo-v7.html)（v6 已弃用，不要照它做）。
**生图工作流**看 [`docs/comfyui-workflow.md`](docs/comfyui-workflow.md) + 五份可导入工作流 [`assets/comfyui/`](assets/comfyui/)（fast / fine / anime / duo / scene，2026-12-07 全部真跑过：18.5s / 56.7s / 60.6s / 49.1s / 34.4s；生成器 `build-master.mjs`，跑图 `run.mjs`）。`docs/comfyui/krea2-master-api.json` 是早期骨架，**已被这五份取代**。
**正式开工前先读** [`docs/handoff-20261207-kickoff.md`](docs/handoff-20261207-kickoff.md)（一次性入口：现状 / 第一件事 / 铁律 / 环境事实 / 还剩什么）。`docs/handoff-20261207-*.md` 其余几份是当天不同时段的快照，越晚越准。
**还欠什么、什么时候还**看 [`docs/open-items.md`](docs/open-items.md)。
**历史材料**（审计报告、旧方案、对话碎片）都在 [`docs/archive/`](docs/archive/)，只作考古，不作依据。
