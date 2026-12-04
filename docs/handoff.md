# 交接文档（2026-12-04 23:35）

会话太长开始卡，交接给下一段会话。看完这份就能接着干，不用翻旧记录。

---

## 一、现在在哪

**当前阶段：方案 v9 已完成，代码一行没写。**

```
D:\AI\DeepSeek Harness Workspace\dsh-qqbot-refine\    ← 生产，跑着的，不许动
D:\AI\DeepSeek Harness Workspace\dsh-identity-v2\     ← 重构工作区，在这写
C:\Users\Ranmi\.dsh\storages\dsh-identity\            ← 运行数据
```

### 工作区实际状态

```
core/desktop-audit.js         2.9KB  唯一一个已迁移的文件
docs/refactor-plan-v9.md      78KB   1982 行，方案本体
docs/check-plan.cjs           8.2KB  自检脚本，11 项全绿
.gitignore                           已配好
capability/ channels/ llm/ sources/ test/   全是空目录
```

git：`master`，12 个提交，最新 `648b348`，工作区干净。

**下一步就是阶段 0：建 15 个文件。** 清单在方案 §3.8.1。

---

## 二、方案在哪、怎么验

```bash
cd "D:\AI\DeepSeek Harness Workspace\dsh-identity-v2"
node docs/check-plan.cjs      # 11 项，必须全绿才算方案没坏
```

**改方案之后必须跑这个。** 它抓过三次真问题，不是摆设。

### 方案骨架（1982 行，11 章）

| 章 | 内容 | 关键点 |
|---|---|---|
| 零 | 需求基线 S1-S4 / P1-P3 / M1-M5 / T1-T4 / R1-R4 / PR1-PR2 / A1-A3 / D1-D6，共 31 条 | 每阶段完成必须回填 0.9 那张表 |
| 二 | 现状体检 + **§2.5 120 模块功能盘点** | 每个模块标了 留/改/并/弃，只有 2 个弃 |
| 三 | 架构分层 + 六个基础设施 + 十处关键概念定义 | 铁律：core/ 不许 import channels/ |
| 四 | 八个核心模块规格（persona/mood/memory/traits/promise/experience/intent/reply） | 全带可算的公式 |
| 五 | 生图 P0~P3 | 独立支线，随时可插 |
| 六 | 迁移 + **§6.4 冷启动** | 冷启动不用迁移，空目录就行 |
| 七 | 九阶段划分 + harness + 阶段 6 衔接 + 风险 + 工期 13.5 天 | tick 归属表在 §7.1.1 |
| 八 | 验收（每阶段可测） | |
| 九 | 仓库 / gitignore | |
| 十 | 明令禁止三层 + 自检纪律 | |

---

## 三、这一轮（23:00 之后）改了什么

如果下一段会话想知道方案为什么长这样，看这 8 个提交：

```
648b348  §10 明令禁止拆三层 + 自检纪律
f039a28  §9 三个位置对照表，修正「分支一阶段一合」冲突
9bc872d  工期 13.5 天（原写 12，加总对不上）
73c161f  §4.8.9 模型层失败路径 + §4.0.3 channel/scope/scene 对齐
a56710f  §2.5 120 模块盘点（原只覆盖 44 个）+ 修 precheck 误判
08c25dd  第六个基础设施 scheduler + scope 分域键 + 五处未定义 + 自检脚本
1c7e116  §6.4 冷启动 + 修权重例子算错（0.41→0.25）+ 关系档位规则
4d5052c  §4.0 人设章节（traitsMax 没实现 / 底线被截断）
```

### 五个已确认的旧库硬伤（别重复踩）

1. **`composeIdentity` 的 `traitsMax` 参数根本没读** —— `index.js:265/346` 传了，函数体只用 4 个参数，`lib/identity.js` import 行数 0。人格从来没进过身份段。
2. **底线是第一个被预算砍掉的** —— 实测 900 字预算时「底线」「你信这些」全丢。
3. **`scope` 分域键不存在** —— 记忆只有 `channel`，值恒为 `'qq-group'`，所有群混在一起。这是「分不清谁说的」的根因。
4. **18 个 `setInterval` 没人管** —— index.js 10 + gate.js 8，没有一个 stop/clear。方案里的「每天跑一次」原先是空话。
5. **加权公式例子算错** —— `1+log2(5)=3.32` 会被 `min(2.0,...)` 夹住，乘出 0.25 不是 0.41。

---

## 四、运行时现状（别乱动）

```
provider     = workbuddy
model        = deepseek-v4.1-flash
computerUse  = full          ← 已经是 full 了
identity.maxChars = 1400
draw.baseModel = Krea2RedMix3.0-ComfyUI-nvfp4.safetensors
```

改配置前先备份，`settings.json.bak-*` 已经有一堆，照那个命名加一个。

### 记忆爆量已临时处理

主群记忆 1400 → 12 候选（`.bak-full` 还在）。这是临时精简，正式方案在 §6 迁移章节。

---

## 五、下一段会话从哪开始

**做阶段 0，15 个文件，按这个顺序：**

```
1  package.json
2  core/infra/store.js        读写 + version + 损坏兜底
3  core/infra/writequeue.js   串行 + 原子写
4  core/infra/config.js       配置 + 热加载
5  core/infra/redact.js       三类脱敏
6  core/infra/audit.js        落盘（依赖 redact）
7  core/infra/scheduler.js    集中表 + catchUp + 可拨表
8  core/event.js              Event/Reply 模型 + 校验
9  core/registry.js           三个注册表
10 core/persona.js            人设底座（搬旧 identity.js 的 KERNEL）
11 core/mind.js               handle(event) 骨架
12 channels/base.js           接口约定
13 channels/fake.js           假通道
14 test/harness.js            feed/feedMany/tick/advance
15 README.md
```

**阶段 0 达标标准（§7.2）：**

```
六个基础设施全在
mind.handle(event) 能返回 reply
事件从 inbound 到 reply 走完全程
业务模块都是 stub（允许）
core/ 里零 channels import
写一个文件能读回来
审计能落盘且脱敏生效
persona 能拼出底座，且预算 400 时底线仍完整
scheduler 能拨表触发一个 tick
```

---

## 六、给下一段的硬约束

- **不要问要不要继续，直接干。** 主人已经说了很多遍。
- **不要给选项。** 能自己判断就判断完直接说结论。
- **不要把「方案写了」当「代码跑过」。** 这是第 5 条明令禁止。
- **不要在 core/ 里 import channels/ 或 sources/。** 测试守着。
- **不要动生产仓库。** 它是退路。
- **每人每句都有说话人**，别把不同人话合并。
- 主人烦反复确认、烦复读、烦助理腔。

---

## 七、还挂着的旧事（跟重构无关，别混进来）

| 事 | 状态 |
|---|---|
| 旧仓库未推送提交 | GitHub 连不上（schannel handshake 失败），等网络 |
| `_demo/` 30MB 音频在远端历史 | 要 force-push 才能清，主人说一起做，没排期 |
| 腱鞘炎 | 主人手疼，别催他熬夜 |

---

## 八、工期

阶段 0~7 = **13.5 天**，生图 1 天，UI 约 13 天另算。

估时是实数，不是虚的。别为了显得快而压验证时间——那就是 D6（报喜不报忧）的老路。
