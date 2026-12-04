# 大肥鱼插件完整重构方案 v9

> 本方案取代之前所有版本。所有结论基于实测数据，无推测。
> 生成时间：2026-12-04

---

# 零、需求基线（不可丢）

这一节是主人的原话整理，**不是技术方案**。
每次交付前逐条对照，任何一条被漏掉就是方案本身的缺陷。

## 0.1 灵魂（最重要的四条）

| # | 原话 | 状态 |
|---|---|---|
| S1 | 会学习、会成长 | 待实现：思考留痕 + 隔天回看 |
| S2 | 记得事情，记得别人对她好与坏 | 部分：记忆有，但分不清人、好恶未分 |
| S3 | 形成自己的人格（灵魂） | 未实现：162 条里 durable 仅 4 条且是方法论 |
| S4 | 有七情六欲，喜怒哀乐 | 未实现：衰减函数零调用，负面恒 0 |

## 0.2 人（不限于群）

| # | 原话 | 状态 |
|---|---|---|
| P1 | 往像人那里发展，不仅限于在群里 | 未实现：核心绑死在 QQ 通道 |
| P2 | 群聊、私聊、web 都是她 | 部分：人格全局，但写入只来自 QQ |
| P3 | 以后接社交平台、视频平台、看书 | 未规划：需统一经历模型 |

## 0.3 模型能力

| # | 原话 | 状态 |
|---|---|---|
| M1 | 模型全部能力和功能要完整启用，没有阉割 | **未做到**：见 4.8，四项错、四项缺 |
| M2 | 聊天要使用思考能力，不要降智 | 未做到：effort 传 `none`（宿主只认 `off`） |
| M3 | 默认 high | 未做到：配置现为 low |
| M4 | 设置里可调 | 部分：有配置项但取值错 |
| M5 | 搜索/读链接走模型内建 | 已验：抽象层保留 `type`，但序列化源码只输出 name/description/input_schema，`type` 会丢。置信度 80% 不通。现用 link.search 兜底，不算功能缺失 |

## 0.4 说话

| # | 原话 | 状态 |
|---|---|---|
| T1 | 禁止机械和模板化发言 | 未做到：199 处硬编码话术 |
| T2 | 禁止八股文 | 未做到：看图曾输出「具体描述如下」 |
| T3 | 不念稿、不复读 | 未实现：无防复读机制 |
| T4 | 能搭半句、能沉默 | 未实现：只有整句或不说 |

## 0.5 可靠性

| # | 原话 | 状态 |
|---|---|---|
| R1 | 叫她必须应，应不了要说一声 | 未实现：投递后无存活监控 |
| R2 | 不能装死 | 未实现：2.6% 回复率无告警 |
| R3 | 精力不能影响工作 | 未实现：energy 0 仍被当借口 |
| R4 | 答应的事要办，办不成老实说 | 未实现：85 条承诺 done 只有 4 条，且无一条来自真实请求 |

## 0.5.1 承诺（单独立一类，原方案漏了基线）

| # | 原话 | 状态 |
|---|---|---|
| PR1 | 答应了就办 | 未实现：承诺从她自己话里抓，不是从别人请求 |
| PR2 | 办不成老实说 | 未实现：没有失败反馈链路 |

## 0.6 架构

| # | 原话 | 状态 |
|---|---|---|
| A1 | 不能绑死通道 | **未做到**：核心与 QQ 深度耦合 |
| A2 | 加渠道不改核心 | 未实现 |
| A3 | 留接口 | 部分：能力注册表有；渠道/数据源/来源扩展规格已补（3.7），代码未写 |

## 0.7 过程要求（对我）

| # | 原话 | 我违反了 |
|---|---|---|
| D1 | 禁止偷懒和敷衍 | 多次只查已知项、不查未验项 |
| D2 | 禁止虚假检查 | 曾拿旧数据当新结果 |
| D3 | 查清楚再动手 | 多次猜原因（high 慢、队列堵、描述重） |
| D4 | 修正直接并入方案，不用每次问 | 补模型章节前还问了一句 |
| D5 | 不要推卸责任 | 曾把问题往通道上带 |
| D6 | 报喜不报忧 | 曾说「修好了」但没部署 |

**D 类六条是过程纪律。违反其中一条，S/P/M/T/R/A 全部作废，因为交付不可信。**

## 0.8 逐条对照机制

```
每完成一个阶段
  ↓
打开本节，逐条标状态
  ↓
有「未做到」→ 该阶段不算完成
  ↓
对外报告必须列出：本轮解决了哪几条、还剩哪几条
```

**不允许只看「测试通过」就说完成。测试通过 ≠ 需求满足。**

### 0.9 每阶段回填表

完成一个阶段，必须在下面这张表里标一次，不许跳过。

| 阶段 | 解决了哪几条 | 还剩哪几条 |
|---|---|---|
| 0 骨架 | | |
| 1 情绪 | | |
| 2 记忆 | | |
| 3 人格 | | |
| 4 承诺 | | |
| 5 说话 | | |
| 6 通道 | | |
| 7 模型 | | |
| 8 UI | | |
| 生图 | | |

---

# 一、目标

她是一个**有灵魂的 AI 鲸鱼娘**，不以「群聊机器人」为限。

| 维度 | 要求 |
|---|---|
| 人格 | 从经历里长出来，能被推翻，会变 |
| 记忆 | 记得人，分得清谁说的，会忘该忘的 |
| 情绪 | 七情六欲，会起来也会回落 |
| 成长 | 会回头看，会改主意 |
| 承诺 | 答应了就办，办不成老实说 |
| 说话 | 不念稿、不复读、能半句、能沉默 |
| 能力 | 画图、看图、语音可用；生图说啥画啥 |
| 模型 | 思考不降，high 保持 |
| 否认 | 不绑定任何单一通道；加渠道不改核心 |
| 底线 | 叫她必须应，应不了要说一声 |

---

# 二、现状体检（实测）

## 2.1 数据规模

> **口径更正（2026-12-04 实测重算）**：上一版写「22,464 行 / 118 个 js 文件」，这两个数**对不上任何一种统计口径**，是错的。重算如下。

```
lib/ 非递归                118 个 js   20,833 行   ← 含 lib/gate.js（2 行转发壳）
  + index.js                           1,287 行
  + client.js                            113 行
  ─────────────────────────────────────────────
  = 核心 120 个文件                   22,186 行   ← §2.5 盘点用的就是这 120 个

另有不在 120 口径内、但必须算进来的：
  lib/channel-qq/gate.js              1,704 行   ← 最大的单文件，挂在 lib 子目录
  _diag/panel-0.js                    2,117 行
  _diag/panel-check.js                2,801 行
  _tmp_singpack/.../singing/index.js    311 行
  ─────────────────────────────────────────────
递归全量                    124 个 js   29,119 行

index.js                              1,287 行   挂 10 个 setInterval
lib/channel-qq/gate.js                1,704 行   挂  8 个 setInterval
测试                                  221 项
定时器合计 18 个，全部 setInterval，没有一处 stop / clear
```

**两个必须记住的口径陷阱：**

1. **§2.5 的「120 个模块」不含 `lib/channel-qq/gate.js`。** 它是 lib 的**子目录**文件，非递归统计抓不到它，而它恰好是 1,704 行、要拆掉的那个。盘点表在 §2.5.7 单独点了它，但「120 个全部点名」这个结论的口径本身是漏的——**动阶段 6 时必须把它单独当一等对象处理，不能以为它在 120 里**。
2. **`lib/gate.js`（2 行）和 `lib/channel-qq/gate.js`（1,704 行）是两个文件。** 前者只是 `export * from` 转发壳，弃掉它不影响后者；上一版 §2.5.7 把后者写成「1810 行」也是错的，实测 1,704 行。

## 2.2 运行状态

| 项 | 实测 | 判定 |
|---|---|---|
| 模型调用 | workbuddy 4/4 成功（843/353/249/835 tok） | 通 |
| 回复率 | 542 入站 / 14 回复 = 2.6% | **严重异常** |
| @ 消息 | dispatch 后无 reply.out，多轮复现 | **断链** |
| 生图 | 近三天 200 成功 / 2 失败（98%） | 通 |
| 生图耗时 | 中位 48.8s，最慢 267.9s | 波动大 |
| 记忆 | 主群 1400 条，注入候选 1200 撞上限 | 爆量 |
| 情绪 | 七维全高（joy 0.97/desire 1.0），负面恒 0 | **衰减未调用** |
| 精力 | energy 0.0002，streak 51 | 归零仍回话 |
| 人格 | 162 条：durable 4 / tentative 149 / retired 9 | **长不起来** |
| 承诺 | 85 条：dropped 75 / done 4 / open 6 | **基本失效** |

> **2026-12-04 复核**：承诺 85 条的分布（4 done / 75 dropped / 6 open）已对着 `promises.json` 重数一遍，**对得上**。记忆文件数复核：`memory/` 下 60 个文件 = 3 个真实库（`g_*.json` 2 个 + `u_*.json` 1 个）+ 24 个 `web_*.json` + 27 个 `*.full.jsonl` + 6 个 `.bak-*`，与 §6.2 的迁移规则一致。主群记忆实测 118 条、次群 13 条——**§2.2 表里的「1400 条」是精简前的历史值，不是现在**，分析现状时不要拿它当基准。

## 2.3 结构性缺陷

| # | 缺陷 | 证据 |
|---|---|---|
| 1 | 情绪 `decay()` 零调用 | `moodv2.js` 有函数，调用次数 0 |
| 2 | 两套情绪并存 | mood-v2 七维 + moodlocal 九维，同秒更新，量纲不同 |
| 3 | 记忆缺归属字段 | 字段列表无 `about`/`who` |
| 4 | 承诺缺请求字段 | 字段只有 id/peerKey/text/at/ref/status/closedAt |
| 5 | 人格入口太松 | 149 条多为「我做不到 X」能力抱怨 |
| 6 | 人格晋升死锁 | 要求跨群一致，实际仅 1 群在用 |
| 7 | 看图同步阻塞 | `gate.js:575` 直接 await，挡主对话 |
| 8 | 模型层四缺 | `reasoningEffort` 传 none（宿主只认 off）；`reasoning_content` 无回传；`sessionId`/`purpose` 未用 |
| 9 | 固定话术 199 处 | qq-commands 170 + gate 29 |
| 10 | 生图 LoRA 抢位 | 空壳 krea2filterbypass3 占位；6 条上限挤掉用户指定 |
| 11 | 架构静默跳过 | sd15 LoRA 挂 krea2 时不报，用户不知道 |
| 12 | 通道耦合 | 核心逻辑全在 `gate.js`，离开 QQ 无法运行 |
| 13 | 定时器全靠 `setInterval` 散挂 | 18 个，散在 index.js 和 gate.js，没有一个能停 |

## 2.4 已修（本轮）

| 项 | 状态 |
|---|---|
| 模型余额 | 切 workbuddy，4 次验证通过 |
| 记忆爆量 | 1400 → 12 候选（临时精简，正式方案见迁移章节） |
| 看图意图污染 | 描述不再参与画图判断 |
| 看图提示词 | 改口语，不再报告腔 |

## 2.5 功能盘点：120 个模块，方案只提到 44 个

**这是上一轮最大的漏洞。** 拿旧库全部 120 个 js 文件（lib/ 118 个 + index.js + client.js）逐个比对方案正文，只有 44 个被提到过（36%）。**剩下 76 个没人说要怎么办**——重构做到一半才发现「这个功能没了」，是最常见的事故。

下面把每一类都点名，处置只有四种：

```
留    原样搬（逻辑不动，位置可能挪）
改    逻辑重写，功能保留
并    跟别的模块合并
弃    明确不要，写清为什么
```

### 2.5.1 人格与说话（核心，全留全改）

| 模块 | 做什么 | 处置 | 去哪 |
|---|---|---|---|
| `identity.js` | 人设底座 + 场景 | 改 | `core/persona.js` |
| `persona.js` | 人格注入（只对 QQ 生效） | 并 | 并入 `core/persona.js`，去掉「只对 QQ」 |
| `selfmodel.js` | 把身份/习惯/情绪/承诺压成「我是谁」 | 改 | 进 `core/persona.js` 的 L2 段 |
| `speech.js` | 说话唯一入口：拼提示词 | 改 | `core/reply.js` |
| `speak.js` | 调模型唯一出口（健康/熔断） | 留 | `llm/index.js` |
| `anti8gu.js` | 反八股：契约 + 检测 + 重写 | 留 | `core/reply.js` 内 |
| `humanize.js` | 去 AI 排版、拆条发、模拟打字 | 留 | `core/reply.js` 内 |
| `bodywords.js` | 画图用的身体部位正反词 | 留 | `capability/image/` |
| `framing.js` | 按提示词选画布 | 留 | `capability/image/` |
| `inner.js` | 内心活动（不说话时想什么） | 留 | `core/experience.js`（source=think） |
| `judge.js` | 判断蒸馏（压成能改变做法的判断） | 改 | `core/traits.js` 提取入口 |
| `feedback.js` | 从群友的话里学「该怎么说话」 | 改 | `core/traits.js`（kind=feedback） |
| `learn.js` | 本群规矩（「以后叫我…」「不要…」）+ 回应率倍率 | 留 | 规矩进 `core/persona.js` 的 parts，倍率进 `core/weights.js` |
| `empathy.js` | 共情事件：记录、给温度、不套话 | 留 | `core/mood.js` |
| `resume.js` | 接续包（防压缩失忆） | 留 | `core/reply.js` 上下文段 |
| `translate.js` | 中文提示词翻英文 | 留 | `capability/image/` |

### 2.5.2 情绪与精力（全改）

| 模块 | 处置 | 说明 |
|---|---|---|
| `moodv2.js` | 改 | 七情主体，接进 `core/mood.js` |
| `moodlocal.js` | **改（不是弃）** | 见下方更正 |
| `moodllm.js` | 留 | 模型评估心情，但要挂预算闸 |
| `pace.js` | 改 | 精力是状态不是上限 → 进 `core/mood.js` 的 needs |
| `lifeparams.js` | 改 | 30 个旋钮 → 进 `core/weights.js`，可热调 |
| `growth.js` | 留 | 成长只看不写，进面板 |

> **重大更正：`moodlocal.js` 不能弃。上一版把它列进「弃掉的这两个」，是错的。**
>
> 实测它的引用方**有 6 个文件**，而且都不是边角：
>
> | 引用方 | 用了什么 | 弃掉的后果 |
> |---|---|---|
> | `mood.js:12` | `readLocalMood` | **`readMood()` 直接断**，表情包情绪词、接话倍率、语音风格、语气建议全没了 |
> | `moodllm.js:13` | `applyDimDelta` / `readLocalMood` | 模型评估心情的结果无处落 |
> | `qq-commands.js:35` | `noteLocalMood` / `appraise` | **群聊信号驱动的关键词打分全断** |
> | `index.js:36` | `readLocalMood` | 面板与提示词取不到情绪 |
> | `mgmt.js:17` | `resetLocalMood` | 重置情绪失效 |
>
> 它导出 7 个函数：`scoreOf / appraise / noteLocalMood / applyDimDelta / localScore / readLocalMood / resetLocalMood`。其中 **`appraise(text)` 是唯一的「从群聊文本里抽情绪信号」实现**——正则匹配「谢谢/可爱/笨蛋/烦死」这类词加扣分（`moodlocal.js:62-64` 那一整段规则）。`moodv2` 的 `note()` 是**另一条路**，它不吃原始文本打分。
>
> **所以「两套并存要合并」这个判断本身没错，错在处置方式。** 正确的合并方式是：
>
> ```
> moodv2 的七维 + 衰减     ← 保留为主状态机
> moodlocal 的 appraise()  ← 保留为「文本 → 原始刺激」的抽取器
>                            （它的 9 维只是中间量，不必保留 9 维，
>                             但关键词规则必须搬过来，那是数据和经验，不是架构噪音）
> moodlocal 的 localScore() ← 保留：0~100 的综合分，接话倍率在用
> ```
>
> **换句话说：弃的是「9 维各存一份状态文件」，不是「关键词打分逻辑」。** 把逻辑搬进 `core/mood.js` 作为 `appraise(text) → { dim, delta }`，喂给七维即可。这样 `mood.js` / `moodllm.js` / `qq-commands.js` 三个引用方都有替代实现，不会断。
>
> **这一条是本轮最危险的一处**：按原方案照做，阶段 1 一动手，`readMood()` 立刻失效，表情包、接话概率、语音风格四样一起哑掉，而测试未必覆盖到——因为测试也走 harness，根本没接真实通道。

### 2.5.3 记忆与关系（全改）

| 模块 | 处置 | 说明 |
|---|---|---|
| `memory.js` | 改 | 补 scope/about/who，接 `core/memory.js` |
| `automem.js` | 改 | 自动捡「关于某人的陈述」，接 `core/memory.js` 写入 |
| `digest.js` | 留 | 离线巩固 + 情景记忆 |
| `timeline.js` | 留 | 从事实流取某人原话，补摘要缺的细节 |
| `events.js` | 留 | 事实流 append-only，`data/logs/events.jsonl` |
| `profile.js` | 留 | 群成员画像，0 token |
| `relations.js` | 留 | 人物卡 + 关系图，0 token |
| `bond.js` | 留 | 她对每个人的亲近度 → 进 `core/weights.js` 关系系数 |
| `roster.js` | 留 | 名册（群/好友/成员） |
| `roles.js` | 留 | owner/admin/member/guest |
| `traits.js` | 改 | 硬校验 + 权重 + 回看，接 `core/traits.js` |
| `promises.js` | 改 | 三要素 + requester，接 `core/promise.js` |
| `lifecycle.js` | 留 | 状态分层纯函数（ephemeral→tentative→durable） |

### 2.5.4 接不接 / 怎么说（易漏，全留）

| 模块 | 做什么 | 处置 |
|---|---|---|
| `decide.js` | 统一软判断入口：这条要不要接 | 留 → `core/intent.js` |
| `decision.js` | 身份决策账本：为什么接/不接，后续记结果 | 留 → `core/intent.js` |
| `directed.js` | directedness：是不是在跟她说 | 留 → `core/intent.js` |
| `fit.js` | 话题适配度 | 留 → `core/intent.js` |
| `gear.js` | 接话挡位 1~5 | 留 → `core/weights.js` |
| `permgear.js` | 权限档位一键切换 | 留 → `core/infra/config.js` |
| `ctxwindow.js` | 上下文窗口（默认少给，省钱） | 留 → `core/reply.js` |
| `promptbudget.js` | 提示词预算：估 token、裁、**说清丢什么** | 留 → `core/persona.js` |
| `budget.js` | 自适应预算（当天花费 × 比例） | 留 → `llm/index.js` |
| `cost.js` | 花费闸 | 留 → `llm/index.js` |
| `usage.js` | 真实 token 用量 + 折算金额 | 留 → `llm/index.js` |
| `proactive.js` | 主动搭话：说不出具体的事就不说 | 留 → `core/intent.js` |
| `open-topics.js` | 没聊完的话题，隔一阵自己追问 | 留 → `core/intent.js` |
| `topical.js` | 按 peer 分桶的合并窗口 | 留 → `core/experience.js` |
| `topic.js` | 话题/赛程指向 | 留 → `sources/esports` |
| `presence.js` | 在场感：群里现在什么气氛 | 留 → `core/experience.js` |
| `autonomy.js` | 自主循环（好奇→目标→计划→执行→反思） | 留 → 阶段 5 后接 |
| `webgrowth.js` | web 会话的成长入口 | 留 → `channels/web.js` |

### 2.5.5 安全与闸门（一条都不能丢）

| 模块 | 做什么 | 处置 |
|---|---|---|
| `safety.js` | 安全档位 + 熔断 + 被踢名单 | 留 |
| `policy.js` | 策略存储（限额/白名单/动作模式） | 留 |
| `guard.js` | 收集真实凭据用于回显兜底 | 留 |
| `toolgate.js` | 工具调用级闸门 | 留 |
| `privacy.js` | 隐私规则：脱敏 + 拦截 | 并 → `core/infra/redact.js` |
| `untrusted.js` | 不可信内容包装（防注入） | 留 |
| `precheck.js` | 安全前置不可谈判拦截 | 留 |
| `permgear.js` | 权限档位 | 留 |
| `admin.js` | 群管/互动动作 | 留 → `channels/qq.js` |

### 2.5.6 能力与数据源

| 模块 | 处置 | 说明 |
|---|---|---|
| `draw.js` | 改 | ComfyUI 生图 → `capability/image/` |
| `basemodels.js` | 留 | 底模册（架构/工作流/参数） |
| `upscale.js` | 留 | 本地 4x 放大 |
| `vision.js` | 改 | 看图 → `capability/vision/` |
| `voice.js` | 留 | 本地 TTS |
| `stt.js` | 留 | 语音转写（默认关） |
| `sticker.js` | 留 | 表情包（远程库 + 收集 + 自生成） |
| `downloads.js` | 留 | 语音资源下载 |
| `bili.js` / `bili-browser.js` | 留 | B站 |
| `xiaoheihe.js` | 留 | 小黑盒 |
| `esports.js` | 留 | 赛事速查（本地库，断网能答） |
| `wiki.js` / `wikihook.js` | 留 | BWIKI 检索 |
| `linkhook.js` | 留 | 读链接 |
| `memes.js` | 留 | 热梗抓取 |
| `knowledge.js` | 留 | 群知识库 markdown |
| `meal.js` | 留 | 「今天还能吃多少」= 余额拟人 |
| `sponsors.js` | 留 | 赞助账本，进 `pinned` |
| `payqr.js` / `payflow.js` / `gateway.js` | 留 | 支付码/支付流/网关（人确认才执行） |
| `mcp.js` | 留 | MCP 可选层 |
| `bridge.js` / `cleanup.js` | 留 | 登录桥 + 孤儿浏览器清理 |
| `capabilities.js` / `caps-default.js` / `caprun.js` | 改 | 三个混在一起 → 拆成 `registry.js` + `capability/` |
| `hooks.js` | 留 | 挂钩装配 |

### 2.5.7 通道层（阶段 6 才动）

| 模块 | 处置 |
|---|---|
| `onebot-client.js` / `onebot-inbound.js` / `onebot-channel.js` | 留 → `channels/qq.js` + `sources/onebot/` |
| `channel.js` / `channel-qq.js` | 改 → `channels/base.js` |
| `channel-qq/gate.js`（1810 行） | **拆**，见阶段 6 |
| `qq-behavior.js` / `qq-commands.js` | 拆，命令表进 `channels/qq.js` |
| `transport.js` | 改 → `registry.js` |
| `api.js` | 留（官方平台 REST） |

### 2.5.8 运维与诊断

| 模块 | 处置 |
|---|---|
| `scheduler.js`（178 行，已有） | **留**，直接搬进 `core/infra/scheduler.js` |
| `store.js` / `config.js` | 改，加 version + 热加载 |
| `state.js` | 留（冷却/计数/闭麦/去重） |
| `compat.js` | 留（宿主版本自检） |
| `diag.js` / `diaglog.js` | 留 |
| `fix.js` | 留（诊断→补丁→确认→合并） |
| `mgmt.js` / `card.js` / `cards.js` | 留（面板与管理表） |
| `update.js` | 留（自更新） |
| `llmtext.js` | 改 → `llm/index.js`（补 reasoning_content） |
| `llmroute.js` | 留（选模型） |
| `client.js` | 留（浏览器半边） |

> **§2.5.8 三处必须纠正的误读（2026-12-04 实读源码后）**
>
> **1. 旧 `scheduler.js` 不是调度器，是任务闸门。** 上一版写「留，直接搬进 `core/infra/scheduler.js`」——**这是错的方向**。实读它导出的只有：
>
> ```
> SCHED_DEFAULTS / taskState / resetTask / runTask
> ```
>
> 它没有任何 timer，没有 tick 表，没有 catchUp，也没有 `start/stop`。它干的是**幂等 + 租约 + 退避熔断 + 预算闸 + 单并发**这一套「跑任务之前先过闸」的事，而且要求调用方自己传 `key/runKey`，全库只有 `qq-commands.js` 一个调用方。
>
> **结论**：`core/infra/scheduler.js`（§3.6.8 那个带 tick 表 + 拨表 + catchUp 的）是**新写的**，不是搬它。旧 `scheduler.js` 那套闸门逻辑应该改名为 **`core/infra/taskguard.js`** 单独保留——它的价值（幂等、租约回收、连续失败当天禁用）是新 scheduler 没有的，丢了就是功能回退。**两个文件，两件事，不能合并，也不能谁替代谁。**
>
> **2. `store.js` 不是「加 version + 热加载」那么轻。** 旧 `store.js` 是 `dirs / readJson / writeJson / audit` 的底座，被 scheduler 直接 import。搬的时候要先锁它的导出面，否则 `taskguard` 搬过去会断链。
>
> **3. 热加载不属于 store，属于 config。** 上一版把两者写在一行（「`store.js` / `config.js` 改，加 version + 热加载」），动手时会搞混职责。**version 归 store，mtime 热加载归 config。**

### 2.5.9 明确弃掉的（一个都没有）

| 模块 | 结论 |
|---|---|
| `lib/gate.js`（2 行） | **不是「弃」，是「改 import 路径」**——见下方更正 |

> **更正一：`lib/gate.js` 不能直接删。** 它虽然只有两行（`export * from './channel-qq/gate.js'`），但 **`index.js:20` 真在用**：
>
> ```js
> import { createGate, startJobs } from './lib/gate.js'
> ```
>
> 而且用的不是冷门接口：`index.js:712` 的 `createGate({...})` 是**整个 QQ 通道的构造入口**，`index.js:1142` 的 `startJobs(...)` 是**启动全部定时任务的地方**（还返回 `stopJobs` 用于卸载）。
>
> **所以正确的处置是**：把 `index.js` 那行 import 改成 `'./channel-qq/gate.js'`，**然后**才能删 `lib/gate.js`。少了「改 import」这一步直接删，`index.js` 立刻加载失败——整个插件起不来。
>
> **更正二：原方案说「弃掉的两个都要在删除前确认没有别的模块依赖（grep 一遍 import）」，但当时没真做。** 现在做了，结果是：
>
> ```
> lib/gate.js       被 index.js:20 引用（createGate / startJobs）—— 必须先改 import 再删
> moodlocal.js      被 6 个文件引用 —— 根本不是弃，已改回「改」（见 2.5.2）
> ```
>
> **也就是说：旧库 120 个模块里，真正「原样不要」的一个都没有。** 「弃」这个类别实际是空的，只有一处「改 import 后清理转发壳」。**这不是坏事，是说明这个库没有明显死代码**——方案里原本写「只有 2 个弃」反而显得是为了显得克制。现在照实写 0。

**弃掉的两个都要在删除前确认没有别的模块依赖**（`grep` 一遍 import）。

### 2.5.10 验收：盘点表必须能对上代码

```
旧库 120 个 js 文件 → 表里逐个点名，一个不少
每个都标了 留/改/并/弃
标「弃」的：实测为 0 个（见 2.5.9 更正）
标「并」的都写明了并到哪
新项目建完后反过来查：表里标「留/改/并」的功能，新库里都有对应实现
```

> **注意口径**：这 120 个是「lib 非递归 118 + index.js + client.js」，**不含 `lib/channel-qq/gate.js`**（见 §2.1 的口径说明）。所以实际要搬的模块数是 **121 个**：120 + 那个 1,704 行的 gate。盘点表在 §2.5.7 单独处理它。

**这张表就是阶段 6 的核对清单。** 没有它，拆 `gate.js` 时必然会漏功能，而且漏了没人知道。

---

# 三、架构

## 3.1 分层

```
┌─────────────────────────────────────┐
│  通道层 channels/ + sources/（薄）   │
│  消息通道：qq-group qq-dm web       │
│  数据源：  bili  xiaoheihe  link    │
│            mcp  desktop             │
│  只做：外部 ⇄ 统一事件               │
└──────────────┬──────────────────────┘
               │ Event / Reply
┌──────────────▼──────────────────────┐
│  核心层 core/（厚）                  │
│  事件 · 意图 · 情绪 · 记忆 · 人格    │
│  承诺 · 经历 · 回复 · 权重           │
│  ★ 不认识任何通道，也不认识任何数据源│
└──────────────┬──────────────────────┘
               │
┌──────────────▼──────────────────────┐
│  能力层 capability/（她自己有的）     │
│  画图 · 看图 · 语音 · 发媒体          │
│  ★ 断网也能跑                        │
└──────────────┬──────────────────────┘
               │
┌──────────────▼──────────────────────┐
│  模型层 llm/                         │
│  统一调用 · 思考分档 · 重试 · 流式   │
└─────────────────────────────────────┘
```

### 3.1.1 能力 vs 通道（重要区分）

| 类型 | 判定标准 | 清单 |
|---|---|---|
| **能力** | 她自己做出来的 | `image.generate`（本地 ComfyUI）、`image.understand`（模型看）、`voice.speak`（本地 TTS）、`media.send` |
| **模型内建** | 模型服务端直接做，插件不用实现 | `deepseek_web_search`、`deepseek_read_url`（见 4.9） |
| **通道/数据源** | 她的管道，断了就没有 | 消息通道：`qq-group` `qq-dm` `web`；数据源：`link.search` `xiaoheihe` `bili` `mcp` `desktop` |

**现在代码的错**：`caps-default.js` 把三类混在同一个注册表里，所以 `desktop.act`（要宿主传执行器）才会跟 `image.generate`（本地跑）并列。

**重构要求**：
- 能力用 `registerCapability()`，必须稳定，坏了是事故
- 模型内建走 `llm/`，声明工具即可，插件不实现
- 通道用 `registerSource()` / `registerChannel()`，可加可换可断，坏了只影响那一路
- 核心调能力用「我要画图」，调数据源用「我想知道 X」，调模型内建用「你去搜」，三者接口不同

## 3.2 铁律

```js
// 依赖方向单向
channels/    可以 import core/
sources/     可以 import core/
core/        绝不能 import channels/ 或 sources/   ← 测试守着
capability/  可以 import core/、llm/
llm/         不 import 任何上层
```

**另两条**：

- 能力（capability）不允许依赖通道。画图不许 import qq。
- 数据源（source）不许直接调能力。要画图得走核心。

## 3.3 接口

**核心**
```js
mind.handle(event) → Reply | null
```

**通道适配器**
```js
{
  id: 'qq-group',
  inbound(raw)        → Event | null,
  outbound(reply)     → Promise<void>,
  capabilities: { images, voice, recall, react }
}
```

**能力**
```js
registerCapability({
  id, provider, policyKey, cost, timeoutMs,
  run: async ({ cfg, params, logger, llm }) => Result
})
```

## 3.4 统一事件

```js
Event = {
  id, at,
  source:   'chat' | 'read' | 'watch' | 'think' | 'act',
  channel:  'qq-group' | 'qq-dm' | 'web' | 'bili' | ...,
  scope,                        // 分域键，必有（group:123 / dm:456 / web:abc）
  who,                          // 谁说的；读书时为 null
  relation: 'owner' | 'familiar' | 'stranger',
  text,                         // 原话
  media:    [{ type, ref }],
  quote,                        // 引用
  raw                           // 原始数据，核心不读
}
```

`channel` 只是字符串。加通道 = 加新字符串，核心零改动。

**`scope` 由通道适配器算好再交上来，核心不自己拼。** 这是「核心不认识通道」的一部分：核心只知道「这是哪个域」，不知道「域」背后是群号还是频道 id。

```
qq-group  →  scope = 'group:' + 群号
qq-dm     →  scope = 'dm:' + 用户号
web       →  scope = 'web:' + 会话id
bili      →  scope = 'bili:' + 内容id（以后接视频时）
```

**`scope` 缺失 → 适配器直接报错，不许进核心。** 宁可这条消息丢了，也不要它污染到别的域。

## 3.5 统一回复

```js
Reply = {
  text,
  voice?,      // 是否用语音
  sticker?,    // 表情
  media?,      // 图/视频
  replyTo?,
  splitHint?   // 建议怎么拆
}
```

怎么发由适配器决定。QQ 拆多条，web 直接渲染。

## 3.6 基础设施层 `core/infra/`

**这一节之前漏了。没有它，阶段 0 的骨架搭不起来。**

### 3.6.1 数据目录与存储 `core/infra/store.js`

```js
// 目录结构（新项目 data/，与旧项目完全隔离）
data/
├── mood.json          情绪状态
├── traits/            人格（按 peer 分文件）
├── memory/            记忆（按 peer 分文件）
├── promises.json      承诺
├── actors.json        熟识关系
└── logs/
    ├── audit.jsonl    审计
    └── app-YYYYMMDD.jsonl
```

**规则**

- 全部写入走 `writeQueue`（见 3.6.3），不许直接 `fs.writeFile`
- JSON 读取失败 → 返回默认值 + 记一条 `store.corrupt` 审计，不许抛
- 所有文件带 `version` 字段，便于以后迁移
- 数据目录可用环境变量 `IDENTITY_V2_DATA` 覆盖（测试用）

### 3.6.2 配置 `core/infra/config.js`

```js
loadConfig() → {
  llm:     { provider, model, chatEffort, taskEffort },
  mood:    { decay..., },
  memory:  { maxItems, halfLifeDays },
  traits:  { durableCap },
  promise: { overdueDays },
  priv:    { redactOutbound, auditDays },
  ...
}
```

- 从 `<data>/config.json` 读，不存在则用内置默认
- **热加载**：每次 `handle()` 前检查 mtime，变了就重读（不用重启）
- 配置项必须写进文档，不许散落代码里

### 3.6.3 写入队列 `core/infra/writequeue.js`

```js
enqueue(path, () => newContent)   // 按 path 串行
```

**为什么必须有**：多个来源同时写同一个 peer 的记忆会互相覆盖。旧项目踩过这个坑。

```
同一路径        → 串行，后一个等前一个
不同路径        → 并行
写入方式        → 先写 .tmp 再 rename（原子）
失败            → 重试一次，还失败记审计，不阻塞别的写
```

### 3.6.4 审计 `core/infra/audit.js`

```js
audit('mood.change', { peer, from, to })
```

| 规则 | 说明 |
|---|---|
| 落盘 | `data/logs/audit.jsonl`，一行一条 |
| 隐私 | **先过 `redact()` 再落盘**（见 3.6.5） |
| 保留 | 默认 7 天，由 `audit.purge` tick 每天 04:30 清理（可配） |
| 失败 | 记不上不影响主流程，吞掉 |
| 断电 | 不 fsync，可能丢最后几条，可接受 |

**必须记的事件**（每条都要有）：

```
mood.change      情绪变化（含触发原因）
mood.decay       衰减执行
memory.add       记忆写入（who/about/category）
memory.drop      记忆淘汰（id/原因）
trait.observe    人格提取（quote/trait/confidence）
trait.promote    晋升（证据数）
trait.demote     降级
trait.review     回看结论（agree/disagree/unsure）
promise.add      承诺记下
promise.done     兑现
promise.failed   没办成
reply.out        回复发出（len/拆几条）
reply.blocked    没回（原因）
persona.build    人设拼装（字数/砍了哪些段）
tick.fail        定时任务失败
tick.catchup     补跑
health.alert     存活告警（R1/R2 的出口）
desktop.act      桌面动作（已有 desktop-audit.js）
store.corrupt    文件损坏
```

**这份清单是「必须有一条」的下限，不是上限。** 新增事件类型必须登记进这张表，否则 `audit()` 拒绝写入（防止随手记垃圾）。

### 3.6.4.1 每条审计必须带 `eventClass`（阶段 0 就要加）

**这一条是从 UI 方案倒推回来的，必须在阶段 0 就落地，不能等阶段 8。**

```
audit('trait.promote', { ..., eventClass: 'state-change' })
```

| `eventClass` | 含义 | 谁用它 |
|---|---|---|
| `state-change` | 状态真的变了：trait 晋升/降级、承诺兑现/失败、记忆推翻、关系换档 | **控制台时间轴只显示这一类** |
| `decision` | 判断过程：接不接、为什么、概率算出来多少 | 折叠，点「展开」才看 |
| `noise` | 心跳、健康检查、tick 成功、缓存命中 | 不进面板，只进日志 |

**为什么必须在阶段 0 加：**

审计是 `append-only` 的 jsonl。**事后补字段 = 历史日志全都没分类**，时间轴上线第一天只能是空的，或者靠猜。

阶段 0 正在写 `audit.js`，加一个必填字段几乎零成本；等阶段 8 再回头改，要么重扫全部历史日志，要么接受「上线即空白」。

**强制规则（写进 `audit()` 实现）：**

```
缺 eventClass     → 拒绝写入，抛 not_allowed（返回结构化结果，不抛裸异常）
eventClass 非法值 → 同上
旧日志没有该字段  → 读取时按 'unknown' 处理，UI 显示「未分类」，不报错
```

**默认映射**（没显式给时的兜底，避免逼每个调用点都写）：

```
mood.decay / memory.sweep / audit.purge / store.corrupt / tick.*  → noise
reply.out / reply.blocked / persona.build                          → decision
mood.change / memory.add / memory.drop / trait.* / promise.*
  / health.alert                                                   → state-change
desktop.act                                                        → state-change（安全相关，必须可见）
```

### 3.6.5 隐私脱敏 `core/infra/redact.js`

**三类必须处理：**

| 类别 | 处理 |
|---|---|
| 凭据 | `apiKey/token/appSecret/cookie/SESSDATA` 等，替换成 `[凭据已隐藏]` |
| 路径 | 含用户名/绝对路径的，脱成 `[路径]` |
| 私聊内容 | 日志里**不记原话**，只记长度和哈希前缀 |

**出口也过一遍**：她要发出去的话，如果含凭据/密钥，替换掉再发（防止她把配置念出来）。

### 3.6.6 错误码规范

所有模块返回结构化结果，不许抛裸异常：

```js
{ ok: true, data }
{ ok: false, code: 'xxx', error: '人话' }
```

**统一错误码表**（新增码必须登记）：

```
no_llm          没有可用模型
timeout         超时
corrupt         数据损坏
quota           配额/余额不足
not_allowed     策略拒绝
not_found       找不到
empty           结果为空
busy            上一条还没处理完
```

### 3.6.6.1 超时预算（验收里出现「25 秒」，但原方案没定义预算）

**一个事件从进来到发出，总预算 25 秒。** 不是每个环节都给 25 秒，是加总。

| 环节 | 预算 | 超了怎么办 |
|---|---|---|
| 意图判定 | 3s | 超了按「半信号」处理（倾向回），不许卡住 |
| 组装上下文（情绪/记忆/人格/人设） | 1s | 全是本地读，超了就是 bug，记审计 |
| 模型调用（聊天，effort=high） | 15s | 超时重试一次（换 low 不换目标），仍超 → `reply.blocked` 带 `timeout` |
| 能力调用（画图等） | 独立预算，见下 | 不走这 25 秒 |
| 发送 | 2s | 失败记 `reply.blocked` |
| 余量 | 4s | 留给写队列落盘 |

**画图这类长任务不许占这 25 秒**：先回一句「我去画」，任务转后台，画完再补发。这是「25 秒内有可见结果」的真正含义——**先有回应，不是先有结果**。

**验收**：把模型 mock 成永远不返回 → 15 秒后必须有一条 `reply.blocked`，且群里收到「这句我没接住」这类回应，不是静默。

### 3.6.7 阶段 0 需要先写的基础设施

**六个业务存储类设施：**

```
store.js       读写 + version + 损坏兜底
config.js      配置 + mtime 热加载
writequeue.js  串行 + 原子写
audit.js       落盘 + 保留
redact.js      三类脱敏
scheduler.js   定时任务集中表 + catchUp + 可拨表   ← 见 3.6.8
```

**外加一个调度伴随件：**

```
taskguard.js   幂等 + 租约 + 退避熔断 + 预算闸     ← 见 3.6.9
```

**这七个不写完，上面的模块写了也是悬空的。**

> **为什么是七个不是六个**：前六个管「数据怎么存」，`taskguard` 管「任务能不能跑」。`audit.purge` 这个 tick 阶段 0 就要注册，而所有 tick 的执行都必须先过 taskguard 的幂等闸——不然进程重启一次，补跑逻辑会把「今天已经清理过」的审计清理再跑一遍。**少了它，scheduler 就是没有刹车的车。**

### 3.6.9 任务闸门 `core/infra/taskguard.js`

**这一节是新增的。上一版把旧 `lib/scheduler.js` 误判成「调度器，直接搬」，读源码后纠正。**

旧 `lib/scheduler.js`（178 行）导出的只有 `SCHED_DEFAULTS / taskState / resetTask / runTask`，**没有任何 timer**。它实际做的事是「在跑一个任务之前先过八道闸」：

| 闸 | 做什么 | 为什么不能丢 |
|---|---|---|
| 来源闸 | `origin=bot` 默认禁止跑模型任务 | 防自己触发自己 |
| 幂等闸 | 同 key + runKey 同一天只成功一次 | 防重启后重复跑 |
| 租约 | `running` 超 `leaseMs` 自动回收 | 防卡死 |
| 退避熔断 | 失败重试有上限，连续失败当天禁用 | 防死循环 |
| 预算闸 | 调用方注入 `budgetCheck` | 防超支 |
| 并发闸 | 全局单并发，排队 | 防打爆 |
| 时间闸 | 单次执行 `Promise.race` 超时强杀 | 防挂住 |
| 结构返回 | 任何一步不过都返回结构化 `skipped` + 原因 | 可诊断 |

**新 `scheduler.js` 和它的关系：**

```
scheduler 到点了 → 调 taskguard.runTask({key, runKey, ...}) → 过闸 → 真执行
```

**两者职责不重叠**：scheduler 决定「什么时候跑」，taskguard 决定「这次能不能跑」。合在一起会把「时间」和「策略」耦死，测试也没法单独拨表。

**验收**

```
同一 tick 连着触发两次 → 第二次返回 skipped（幂等生效）
伪造一个 3 秒才返回的任务，leaseMs 设 100ms → 第二次进来拿到「租约未过期」而不是并发跑
连续失败 3 次 → 当天第 4 次直接 skipped（熔断）
```

### 3.6.8 调度与时间 `core/infra/scheduler.js`

**这是原方案完全漏掉的调度设施。** 没有它，下面这些全是空话：（调度伴随的任务闸门 taskguard 见 3.6.9）

| 方案里的原话 | 谁去触发 | 原方案 |
|---|---|---|
| 「每天跑一次」隔天回看 | 没人 | 空 |
| 「到点 → 调能力层真做」（承诺） | 没人 | 空 |
| 「半衰 12h / 24h」情绪衰减 | 每次 handle 前顺手调 | 只能在有人说话时衰减 |
| 「7 天清理审计」 | 启动时 | 半空 |
| 心情随时间变（凌晨该困） | 没人 | 空 |

**旧项目其实有 18 个定时器，但没有一个是「调度器」**

`index.js` 10 个 + `gate.js` 8 个，共 **18 个裸 `setInterval`**，全部散在各处，没有一个能停。重构把它们全砍了，却没在建的地方补上。这是实打实的功能回退。

> **旧库的 `lib/scheduler.js` 不是这个 scheduler。** 容易混，先在这一点上分开：
>
> | | 旧 `lib/scheduler.js`（178 行） | 新 `core/infra/scheduler.js` |
> |---|---|---|
> | 是什么 | 任务**闸门**（幂等/租约/退避熔断/预算闸/单并发） | 任务**调度器**（tick 表/catchUp/拨表/start-stop） |
> | 有 timer 吗 | **没有**，一个都没有 | 有，且集中管理 |
> | 谁触发它 | 调用方自己调 `runTask()` | 自己按 `everyMs` 到点跑 |
> | 导出 | `SCHED_DEFAULTS` `taskState` `resetTask` `runTask` | `registerTick` `startScheduler` `stopScheduler` |
> | 处置 | 改名为 `core/infra/taskguard.js` 保留 | **全部新写** |
>
> **所以「旧项目其实是有的」这句话只对了一半**：18 个 timer 是真的有，但「调度器」这个设施从来没有过——旧代码是 18 个各自为政的 `setInterval` 直接调 `runTask`，闸门有、调度没有。补 scheduler 不是「搬回来」，是**从零建**，工期要按新写算（见 §7.6）。

```js
// core/infra/scheduler.js
registerTick({ id, everyMs, run, catchUp })
startScheduler()   // 插件启动时调一次
stopScheduler()    // 卸载时全部清掉
```

| 规则 | 说明 |
|---|---|
| 集中注册 | 所有定时任务在**一张表**里，看得见全貌；不许谁想挂就挂 |
| 单例 | `startScheduler` 幂等，重复调不重复起 |
| 补跑 | 进程停了 3 天再起来，`catchUp: true` 的任务补跑一次（不是补跑 N 次） |
| 单个失败不影响别的 | 每个 tick 包 try/catch，记审计 `tick.fail` |
| 卸载干净 | `stopScheduler` 清掉全部 timer，不许泄漏（旧项目 18 个 timer 从来没清过） |
| 时间可注入 | `now()` 从 infra 拿，测试能拨表，不用真等 12 小时 |

**必须注册的 tick（阶段表里写死）**

```
mood.decay       每 30 分钟   情绪回落（不再依赖「有人说话」）
traits.review    每天 03:00   隔天回看
promise.due      每 5 分钟    到点的承诺去执行
memory.sweep     每天 04:00   衰减 + 淘汰 + dormant 标记
audit.purge      每天 04:30   清 7 天前审计
```

**验收**

```
把 now 拨快 13 小时 → 跑一次 tick → 情绪确实回落（不用等真人说话）
停 3 天再启动 → catchUp 的任务各跑一次，不重复跑
stopScheduler 后 process._getActiveHandles() 里没有残留 timer
```

## 3.7 扩展接口（预留，不许做成死的）

**基线 A3「留接口」的具体规格。** 之前只有一句话，现在写死。

### 3.7.1 三个注册表

```js
// core/registry.js
registerChannel(adapter)     // 消息通道
registerSource(source)       // 数据源
registerCapability(entry)    // 能力
```

**注册即生效，不用改任何已有文件。** 加东西 = 新建一个文件 + 调一次注册。

| 注册什么 | 需要实现 | 例子 |
|---|---|---|
| 通道 | `inbound(raw) → Event` + `outbound(reply)` | 微信、Discord、邮件 |
| 数据源 | `fetch(query) → Result` | 知乎、微博、RSS、本地文档 |
| 能力 | `run({cfg, params, logger, llm}) → Result` | 画图、语音、OCR |

### 3.7.2 加一个新渠道的完整步骤

以加「Telegram」为例：

```
1  新建 channels/telegram.js
2  实现 { id, inbound, outbound, capabilities }
3  core/registry.js 里 registerChannel(...)
4  配置里加 transport.enabled = ['qq', 'telegram']
```

**核心层一行不改。** 事件模型、情绪、记忆、人格全部自动适配。

### 3.7.3 加一个新数据源的步骤

以加「知乎」为例：

```
1  新建 sources/zhihu.js
2  实现 { id, fetch(query) → [{title, url, snippet, at}] }
3  注册
```

**数据源不碰核心状态**。它只回答「我查到了什么」，要不要记、记成什么，由核心决定。

### 3.7.4 加新能力的步骤

```
1  新建 capability/ocr.js
2  实现 { id, provider, policyKey, cost, timeoutMs, run }
3  注册
```

策略、审计、超时、失败码自动生效。

### 3.7.5 加新「经历来源」的步骤

以后接了看书、看视频、社交平台，都走这条路：

```
1  source 产出原始数据
2  core/experience.js 归一成 Event（source 字段标明来源）
3  走同一条管道：权重 → 提取 → 记忆/人格
```

**核心不需要知道数据从哪来，只需要知道 Event 长什么样。**

### 3.7.6 预留但暂不实现的（写在方案里防止以后返工）

| 位置 | 预留什么 | 为什么 |
|---|---|---|
| `core/experience.js` | `source` 枚举留扩展位（read/watch/social） | 以后接读书看视频 |
| `core/memory.js` | `channel` 和 `scope` 都是字符串不是枚举 | 新渠道不用改类型 |
| `core/traits.js` | 权重公式的 `base` 表可加项 | 新来源给新权重 |
| `core/reply.js` | `Reply` 里 `voice/sticker/media` 全可选 | 新通道缺能力时不报错 |
| `core/infra/store.js` | 每个文件带 `version` | 以后能迁移 |
| `channels/*` | `capabilities` 声明支持什么 | 通道弱能力时优雅降级 |

### 3.7.7 不许做的事

```
✗ 在 core/ 里写 if (channel === 'qq')
✗ 在 core/ 里 import 任何 channels/ 或 sources/
✗ 把某个渠道特有的概念（群号、@、引用）带进 Event 的必有字段
✓ 渠道特有信息放 Event.raw，核心不读
```

**最后一条最关键。** `raw` 是逃生口：通道放什么都行，核心永远不看。这样加渠道时不用改 Event 结构。

### 3.7.8 验收

```
写一个假通道（test 用），注册进去，不发一行代码改核心就能收事件、发回复
新增一个 capability 文件，不改 core/ 就能被调到
grep 'core/' 里出现 channels 或 sources 的 import → 零条
```

## 3.8 完整文件清单（动手前必须对着这张表）

**之前只零散提了 18 个文件名，没有完整清单。** 补上，第 0 阶段就按这张表建。

```
项目根/
├─ package.json
├─ README.md
│
├─ core/
│  ├─ mind.js            入口：handle(event) → Reply
│  ├─ event.js           Event / Reply 模型 + 构造与校验
│  ├─ registry.js        registerChannel / registerSource / registerCapability
│  ├─ persona.js         人设底座（KERNEL + 场景 + 硬底线）+ 组装注入
│  ├─ weights.js         权重公式 + base 表（参数集中在这）
│  │
│  ├─ mood.js            情绪（七维 + 衰减）
│  ├─ memory.js          记忆（归属 + 衰减 + 分域）
│  ├─ traits.js          人格（提取校验 + 晋升降级 + 回看）
│  ├─ promise.js         承诺（三要素 + 执行链）
│  ├─ experience.js      经历归一（各源 → Event）
│  ├─ intent.js          要不要回、什么意图
│  ├─ reply.js           组装回复（防复读、半句）
│  │
│  └─ infra/
│     ├─ store.js        读写 + version + 损坏兜底
│     ├─ config.js       配置 + mtime 热加载
│     ├─ writequeue.js   按路径串行 + 原子写
│     ├─ audit.js        审计落盘 + 保留
│     ├─ redact.js       三类脱敏
│     ├─ scheduler.js    定时任务集中表 + catchUp + 可拨表   ← 新写
│     └─ taskguard.js    幂等 + 租约 + 退避熔断 + 预算闸     ← 从旧 scheduler.js 搬改名
│
├─ channels/
│  ├─ base.js            通道接口约定（无实现，仅文档 + 校验）
│  ├─ fake.js            测试用假通道
│  └─ qq.js              第 6 阶段才写
│
├─ sources/
│  └─ README.md          数据源接口约定（第 6 阶段后再加具体源）
│
├─ capability/
│  ├─ base.js            能力接口约定
│  └─ README.md
│
├─ llm/
│  ├─ index.js           callModel / chatWithTools / chatJson
│  └─ effort.js          思考强度分档表
│
└─ test/
   ├─ harness.js         假通道 + mock 模型，脱离真实通道跑
   └─ *.test.mjs
```

### 3.8.1 各阶段要建哪些文件

| 阶段 | 新建 | 数量 |
|---|---|---|
| 0 | `package.json` + `README.md` + `core/mind.js` `event.js` `registry.js` `persona.js` + `core/infra/` 七个 + `channels/base.js` `fake.js` + `test/harness.js` | 16 |
| 1 | `core/mood.js` `weights.js` | 2 |
| 2 | `core/memory.js` | 1 |
| 3 | `core/traits.js` | 1 |
| 4 | `core/promise.js` | 1 |
| 5 | `core/experience.js` `intent.js` `reply.js` | 3 |
| 6 | `channels/qq.js` + `sources/` 具体源 + `capability/` 具体能力 | 按需 |
| 7 | `llm/index.js` `llm/effort.js` | 2 |

**阶段 0 是 16 个文件，不是"骨架随便搭"。** 这个数量写死了，避免动手时漏。

**逐项拆开算一遍，别只信那个 16：**

```
package.json                1
README.md                   1
core/mind.js event.js
     registry.js persona.js 4
core/infra/ 七个             7
     (store config writequeue audit redact scheduler taskguard)
channels/base.js fake.js    2
test/harness.js             1
───────────────────────────────
                           16 ✓
```

> **两次更正，记在这里防止再犯：**
>
> **第一次（数量）**：上一版这行表格里**漏了 `README.md`**，把 `package.json` + 4 个 core + 6 个 infra + 2 个 channels + harness 加起来只有 **14**，却写着 15。数字当时是拍上去的，没真数。
>
> **第二次（第 16 个）**：读源码后发现旧 `scheduler.js` 其实是任务闸门不是调度器（见 §2.5.8 的三处纠正），它那套幂等/租约/退避熔断必须保留，改名 `taskguard.js` 后仍要落在阶段 0 —— 因为 `audit.purge` 这个 tick 阶段 0 就要跑，而**所有 tick 的执行都得过 taskguard 的幂等闸**，否则进程重启会补跑一堆重复任务。所以基础设施从「六项」变「七项」，阶段 0 从 15 变 **16**。
>
> **「六个基础设施」的说法在 §3.6.7、§3.8、§7.1、§7.2、§八 都已同步改成七个。** 但 §3.6 那一节标题语境里，六个仍然指「store/config/writequeue/audit/redact/scheduler」这六个**业务存储类**设施，taskguard 属于调度伴随件，单独在 3.6.9 说明——两处口径都写清，不留混用。

> **自检脚本 A 项为什么没抓到**：它只比对「表格里的数字」和「正文里的数字」是否相等，**从不数表格里到底列了几个文件**。这次已经给它补上逐项计数（见 §10.3 的 A 项说明）。

---

# 四、核心模块规格

## 4.0 人设 `core/persona.js`

**先回答一个必须回答的问题：重构后要不要重新给一份人设？**

不要。人设不是重写的东西，是搬过来的底座 + 长出来的部分。分成两层，只有第二层会变。

```
L1 底座（人给的，她改不了）
    name / species / role / appearance / habits / speech / values / boundaries
L2 生长（经历给的，会变）
    从 traits 里取 durable → 常驻；tentative → 挑相关的几条，犹豫语气
```

**搬过来的 L1 原样保留**，内容就是旧 `lib/identity.js` 里那套 KERNEL：鲸鱼娘外形、白饭、嘴硬心软、说话方式、你信这些、底线。**一个字都不用重写**，这部分本来就是你定的，不是代码定的。

### 4.0.1 现在这套的两处硬伤（实测）

**硬伤一：`composeIdentity` 声明的 `traitsMax` 参数根本没实现**

`index.js:265` 传了 `traitsMax`：

```js
return composeIdentity({ scope, peer, baseText, parts, maxChars: budget,
                         traitsMax: Number(cfg.identity?.traitsMax ?? 5) }).text
```

而 `index.js:346` **没传**——那一处只有 `scope / peer / parts / maxChars` 四个参数。

> **更正**：上一版写「`index.js:265` 和 `index.js:346` 都传了 `traitsMax`」，**这是错的**，实测只有 265 行这一处传。但结论不变，而且更糟：真正的调用点（346）连参数都没给。

`composeIdentity` 的函数体只读 `scope / maxChars / baseText / parts` 四个，`traitsMax` **一次都没读**；`lib/identity.js` 整个文件 **import 行数为 0**，它根本没有能力去取 traits。

注释还写着「traits 由 composeIdentity 内部注入（只取 durable）」——**这句是假的**。

实测：`composeIdentity({scope:'group'})` 输出里没有任何一条 durable trait。人格实际上**没进过身份段**。

**硬伤二：硬底线会被预算截断**

核心段配额是 `maxChars - 260`，从前往后切，**底线在最后**。实测（2026-12-04 真跑 `composeIdentity`）：

```
maxChars 1400   → used 1270  底线在 ✓   你信这些在 ✓
maxChars  900   → used  819  底线丢 ✗   你信这些丢 ✗（切在「群里每…」）
maxChars  640   → used  559  底线丢 ✗   （只剩外形和习惯）
maxChars  400   → used  400  连 scene 段都被截断
```

> **实测方法**：在旧仓库跑 `composeIdentity({scope:'group', maxChars:n})`，对输出串做 `includes('不装人')` 与 `includes('你信这些')`。上面是真实返回值，不是推测。
>
> **注意 1400 的真实语义**：底线没丢，但**是因为 `used` 只有 1270 —— 内核全量塞进还没到预算**，不是因为优先级正确。现在的代码没有任何「底线优先」逻辑，它就是「按顺序从头填，填不下就断」。所以 1400 达标是运气，不是设计。

**预算一紧，最先掉的正好是最不该掉的东西。**（实测坐实：900 就掉，不是理论风险）

### 4.0.2 新做法

```js
// core/persona.js
buildPersona({ scope, traits, ownerLine, moodLine, budget }) → string
```

| 规则 | 说明 |
|---|---|
| 分段配额 | 底线段**先扣**，不参与截断；剩下的按「内核 → 场景 → 生长 → 情绪」分配 |
| 截断顺序 | 要砍先砍情绪段，再砍生长段，再砍内核的举例，**底线永不砍** |
| traits 真注入 | durable 全给（上限可配），tentative 挑 3~5 条相关的，带犹豫语气 |
| 底座可覆盖 | `<data>/config.json` 里 `persona.base` 非空则顶掉内置 KERNEL，跟现在 `identity.baseText` 一样 |
| 场景 | `web / group / c2c` 三套，跟现在一致，搬过来即可 |
| 越界即报 | 拼完打一条 `persona.build` 审计：总字数、被砍了哪些段 |

**验收**

```
maxChars 拉到 400，底线段仍然完整
durable trait 出现在身份段里（现在一次都没有）
换掉 config.persona.base，注入文本整体换掉，代码不动
```

### 4.0.3 三套名字必须对齐（原方案混着用，写着写着就会错）

旧库和新方案里有三套相关但不同的名字，之前混用，动手时必错。定死：

| 概念 | 取值 | 谁用 | 例子 |
|---|---|---|---|
| `channel` | `qq-group` `qq-dm` `web` `bili`… | 通道标识，Event 上带着 | `qq-dm` |
| `scope` | `group:<id>` `dm:<id>` `web:<id>` | **分域键**，记忆/隔离用 | `dm:456` |
| `scene` | `group` `c2c` `web` | **人设场景**，只决定语气 | `c2c` |

**三者关系**：`channel` 由适配器给 → 适配器同时算出 `scope` → 核心从 `scope` 前缀推出 `scene`。

```
qq-group → scope=group:X → scene=group
qq-dm    → scope=dm:X    → scene=c2c
web      → scope=web:X   → scene=web
```

**`scene` 取 `c2c` 不改，保持旧库叫法**，因为 `SCENE_RULES` 的键就是 `c2c`，改了要连带改所有引用，没必要。

**不许把这三个混用。** 尤其不许拿 `channel` 当分域键——那是 §4.2 已经踩过的坑。

## 4.1 情绪 `core/mood.js`

**问题**：两套并存 + 衰减零调用。

**新模型**：统一用七情

```js
seven: { joy, anger, sorrow, fear, love, disgust, desire }  // 0~1
needs: { social, rest, curiosity }                          // 需求驱动
```

**规则**

| 项 | 参数 |
|---|---|
| 单次事件增量 | 上限 ±0.15，防一次炸 |
| 自然回落 | 正面半衰 12h，负面 24h（负面留得久） |
| 道歉效果 | anger/sorrow 降 30% |
| 触发递减 | 同类事件连续触发，增量 ×0.7^n |
| 回落调用 | **每次 handle 前必调 `decay()`**（现在缺的就是这个） |

**验收**：制造负面事件 → anger 上升 → 几小时后回落至基线。

## 4.2 记忆 `core/memory.js`

**问题**：无归属、无淘汰、1400 条撞上限。

**新结构**

```js
{
  id, text,
  about,                     // 关于谁（必有）
  who,                       // 谁说的
  channel,                   // 来源通道（qq-group / qq-dm / web）
  scope,                     // 分域键（必有，见下）
  emotion,                   // 情绪标记
  importance,                // 0~1
  confidence,                // 0~1
  at,                        // 发生时间
  hits,                      // 被取用次数
  pinned,                    // 钉子（赞助、重要承诺）
  status: 'active' | 'dormant' | 'dead'
}
```

**分域键 `scope` 是原方案漏掉的必填字段。**

原方案只写了「群聊 A 只在群 A」，但字段里只有 `channel`。`channel` 是 `'qq-group'`，**所有群都是同一个值**——拿它做分域，等于所有群的记忆混在一起。这正是旧库里「分不清谁说的」的根因之一。

```
scope 取值：
  group:<群号>      群聊
  dm:<用户号>       私聊
  web:<会话id>      web

取用规则：query.scope 与 memory.scope 必须完全相等，不许前缀匹配、不许模糊
```

| 来源 | scope | 可被谁取到 |
|---|---|---|
| 群聊 A | `group:A` | 只在群 A |
| 私聊 X | `dm:X` | 只在该私聊 |
| web 会话 W | `web:W` | 只在 web |

**人格不分域**（traits 没有 scope），**记忆分域**。

**跨域例外（写死，不许运行时放宽）**：`pinned` 且 `relation='owner'` 的记忆可以跨域——主人自己说过的话，在任何地方都算数。除此之外没有例外。

**衰减与淘汰**

```
普通记忆   半衰期 30 天
情绪记忆   半衰期 7 天
被取用一次 hits+1，半衰期重置
90 天未取用 → dormant
上限 1200 条 → 按加权分淘汰低分的
不淘汰：pinned / 有 about 且 importance>0.8 / 30 天内新增
```

**「加权分」原方案没定义，等于淘汰时不认识谁该走。补上：**

```
score = importance × 0.5
      + recency  × 0.3      recency = 0.5^(days / halfLife)
      + hitsBoost × 0.2     hitsBoost = min(1, log2(1+hits)/3)

importance 怎么来（0~1，不许模型随口给）：
  基准 0.4
  +0.2  带情绪（emotion 非空）
  +0.2  关于主人（relation=owner）
  +0.1  含明确事实（时间/数字/专名）
  +0.1  被别人回应过（后续有人接着这条说）
  夹到 0~1
```

**决策顺序（写死，避免运行时拍脑袋）**

```
1  先标 dormant：90 天未取用
2  还超 1200 → 算 score，从低到高删到 1100（留 100 缓冲，别每次都贴着上限抖）
3  删的时候跳过 pinned / importance>0.8 且有 about / 30 天内新增
4  全被跳过还超 → 只记 audit，不硬删（宁可超，不可错杀）
```

**谁跑这套**：`memory.sweep` tick，每天 04:00 一次。不是每次写记忆时顺手扫——扫描是 O(n)，写在热路径上会拖慢回复。

**验收**：A 说的事，问 B 时取不出来；跑一周不超 1200。

## 4.3 人格 `core/traits.js`

**问题**：149 条脏数据 + 晋升死锁。

**提取规则（硬校验）**

```js
// 模型输出
{ trait: '我好像挺烦一件事被问三遍', quote: '我问第三遍了', confidence: 0.7 }

// 校验（任一不过 → 丢弃）
quote 必须是原文字串
quote 长度 ≥ 4
confidence ≥ 0.6
trait 必须含「我」
trait 不能含「做不到/不会/上不了/生成不了」
trait 长度 ≥ 6
```

**权重**

```
先算 raw，raw < 0.15 → 丢弃（不记）
否则 w = clamp(0.15, 1.0, raw)

raw = base × 情绪 × 关系 × 重复 × 时间

base:   think 0.7 | act 0.8 | chat 0.5 | read 0.4 | watch 0.3
情绪:   1 + |valence|            (0~2)
关系:   owner 1.0 | familiar 0.8 | stranger 0.25
重复:   min(2.0, 1 + log2(n))
时间:   回看时 0.9^天数，下限 0.3
```

**`valence` 原方案没定义，等于权重公式缺一个因子。补上：**

```
valence = (正向四维之和 − 负向三维之和) / 4
正向：joy love desire（+）curiosity 归 desire
负向：anger sorrow fear disgust
夹到 -1 ~ +1

例：joy 0.9 / anger 0.1 → valence ≈ +0.2 → 情绪系数 1.2
    joy 0.2 / anger 0.9 → valence ≈ -0.175 → 情绪系数 1.175
```

注意 `|valence|` 取绝对值：**大悲和大喜一样重**，只是方向不同。这符合「记住别人对她好与坏」——坏的要记，好的也要记。

陌生人单次 `0.5×1×0.25×1×1 = 0.125` → 低于 0.15 → 丢弃。
同一人五次 `0.5×1×0.25×2.0×1 = 0.25` → 过关，可积累。

> **修正说明**：旧写法这里举的例子是 `×3.3`，但 `重复` 上限 `min(2.0, ...)`，`1+log2(5)=3.32` 会被夹到 2.0，乘出来是 **0.25 不是 0.41**。结论（能积累）不变，数字是错的，已改。
>
> 另外「先算 raw 再判丢弃」必须写在 clamp 前面——先 clamp 到 0.15 的话谁都过不了线，丢弃条件形同虚设。

**关系怎么定（原方案只声明了字段，没写规则）**

| 档位 | 判定 | 能不能靠模型猜 |
|---|---|---|
| `owner` | 配置 `roles.owners` 里写死的 id | **只能人定** |
| `familiar` | 与同一 `who` 累计过 ≥8 次有效交互，且跨 ≥2 天 | 不用猜，数出来 |
| `stranger` | 其余 | 默认值 |

**不许让模型判断谁是主人。** 这是权限问题，不是语气问题。

**晋升（去掉跨群死锁）**

```
durable 条件：
  证据 ≥3 次
  跨 ≥2 个不同天
  有认可（他人认可 / 自己跨场景一致 / 被事实印证，三者之一）

跨群一致 → 加分项，不是门槛
```

**隔天回看（关键，现在完全没有）**

```
scheduler tick traits.review（每天 03:00）
  ↓
挑 24~72h 前的 3~5 条（tentative 优先，按权重从高到低）
  ↓
问模型：当时你觉得 X，现在还这么想吗？（只回 agree / disagree / unsure）
  ↓
写回该条 review 记录：{ at, verdict }
  ↓
判定（需要连续两次，不许单次定生死）：
  连续 2 次 agree     → 计入证据（hits+1，可推动晋升）
  连续 2 次 disagree  → superseded，降级
  一次 agree 一次 disagree（或含 unsure） → unsettled，7 天后重看
  只回过一次          → 继续等下一次，不下结论
```

**每次只回一个词，不许它长篇解释。** 回看的目的是校准，不是让她把旧事重说一遍。

**回看也必须走 scheduler**——没有 tick，这段逻辑和现在的 `decay()` 一样，写了等于没写。

**降级**

```
被推翻 ≥2 次（即 verdict=disagree 累计 2 次，且这 2 次是连续的）→ 退回 tentative
退回 tentative 后再被连续推翻 2 次 → retired
```

**注入**

```
durable    → 常驻，肯定语气
tentative  → 挑 3~5 条跟话题相关的，犹豫语气「我好像……还没太想明白」
```

**验收**：一周后 durable 8~15 条，内容是人话，至少 1 条降级。

## 4.4 承诺 `core/promise.js`

**问题**：从她自己话里抓，结构无 requester。

**入口三要素（缺一不记）**

1. 上一条是**别人在请求**
2. 她**明确答应**（"我去查""等下给你"；"嗯""行" 不算）
3. 承诺的是**可执行动作 + 可验证结果**

**能不能答应**

```
有对应能力  → 答应，记下
没能力      → 当场说办不了，不记
不确定      → 答应但带条件（"我试试，查不到就跟你说"）
```

**结构**

```js
{
  id,
  requester,        // 谁要的（必有）
  asked,            // 原请求
  promised,         // 她答应干什么
  action,           // 可执行动作标识
  due,              // 期限
  status: 'open' | 'doing' | 'done' | 'failed',
  result            // 结果
}
```

**执行链**

```
到点（scheduler tick promise.due）→ 调能力层真做
成功 → 主动说结果 → done
失败 → 老实说没弄成 → failed
超时没结果 → 也走 failed，附原因（不许一直挂着 open）
```

**原方案这里只写了「到点」，没写谁看着表。** 补上：`promise.due` 每 5 分钟跑一次（见 3.6.8），扫 `status='open' && due <= now` 的，转 `doing` 执行。**没人 tick，承诺就是死数据**——这正是旧库 85 条里 75 条 dropped 的真实原因。

**幂等**：同一条承诺同时只允许一个执行实例，用 `doing` 状态占位；进程重启后 `doing` 超过 2× 超时的，退回 `open` 重试一次，再失败转 `failed`。

**验收**：说"帮我查 X"，她答应 → 真查 → 回来说结果。

## 4.5 经历 `core/experience.js`

所有渠道的输入归一成 Event，带权重。

**读书/看视频特殊处理**

```
知识 → knowledge（能复述）
人格 → traits（我因此怎么想）

两条线分开，她不会变成复读机。
```

## 4.6 意图 `core/intent.js`

```
硬信号（@、叫名字、引用）+ 必回 → 快车道
半信号（接她上句、问她刚说的事）→ 倾向回
软信号（群热聊，她能插）→ 概率插（心情×亲密度）
无信号（明显在跟别人说）→ 不回
```

**「概率插（心情×亲密度）」原方案没给数，等于运行时现拍。补上：**

```
P(插话) = clamp(0, 0.5, moodBoost × bondBoost)

moodBoost = 0.5 + 0.5 × (desire + joy)/2      // 心情好才爱插，0.5~1.0
bondBoost = relation 档位系数                // owner 1.0 / familiar 0.8 / stranger 0.4

封顶 0.5：软信号最多一半机会插话，不许变成刷屏机
冷却：同一 peer 插话后 120 秒内不再软信号插
```

**R1「叫她必须应」的落实点在这里**：硬信号是**必回**，不是概率。硬信号判定失败的审计记 `reply.blocked`，带原因。这条链路没通，R1 就是口号。

**R2「不能装死」的落实点**：`reply.blocked` 超过阈值（1 小时内硬信号全没回）→ 记 `health.alert`，面板红点。**告警本身要能被看见，不然还是装死。**

## 4.7 回复 `core/reply.js`

**禁止模板**。指令反馈（绑定码、白名单）保留；聊天场景全部模型生成。

**防复读**：跟最近 20 条自说比较，太像重生成一次，还像就换角度或不说。

**「太像」得有算法，不能凭感觉。** 原方案只写了「太像」，等于没写。

```
相似度 = 字符二元组 Jaccard 系数
太像 = 相似度 ≥ 0.75，或者 开头 8 个字完全相同
比较对象 = 本 peer 最近 20 条自己说的话（不只是上一条）
重生成 = 带上前 3 条她刚说过的话，明确说「换个说法，别跟这些重复」
还像 = 换角度（换个切入点）再试一次；第三次仍像 → 这次不说
```

**验收**：连问 10 次「在吗」→ 10 条回复里没有两条相似度 ≥0.75。

**允许半句**：内容短只搭半句。

**思考强度**：保持 high，不降。

## 4.8 模型层 `llm/`

这是之前方案漏掉的一章。模型能力不是「补三个参数」就完了，要按项列清。

### 4.8.1 宿主已开放、插件已用

| 参数 | 用法 |
|---|---|
| `provider` / `model` | 路由，可切（现 workbuddy） |
| `messages` | 多轮，原样透传 |
| `system` | 人设 |
| `tools` | 工具定义 |
| `toolHistory` | 已用但少传 |
| `temperature` | **思考模式下无效**，见 4.8.4 |
| `maxTokens` | 在用 |
| `stop` | 在用 |
| `signal` | 超时中断 |
| `reasoningEffort` | 在用，但取值错，见 4.8.2 |
| 图片输入 | 走附件服务 → `{type:'image', attachment}` |

### 4.8.2 现在错的

**`reasoningEffort` 取值写错**

```
插件传的是   'none'
宿主认的是   'off' / 'low' / 'high' / 'max'
```

`none` 不在允许列表，会导致 `UNSUPPORTED_REASONING_EFFORT`。必须改。

> **2026-12-04 从宿主包里查到真枚举**（`app.asar` 里的 `REASONING_EFFORTS`）：
>
> ```js
> REASONING_EFFORTS = [
>   { id: OFF_REASONING_EFFORT,  name: "Off",  description: "Use for simple tasks that do not need reasoning." },
>   { id: LOW_REASONING_EFFORT,  name: "Low",  description: "Prefer for routine or latency-sensitive tasks." },
>   { id: HIGH_REASONING_EFFORT, name: "High", description: "The default balance for most tasks." },
>   { id: MAX_REASONING_EFFORT,  name: "Max",  description: "Reserve for the hardest quality-first tasks." }
> ];
> ```
>
> **只有四档：off / low / high / max。没有 medium，没有 minimal。**
>
> 这直接推翻方案里两处：
> 1. **旧插件自己的校验列表是错的**。`lib/llmtext.js:15` 写的是 `['none','low','medium','high','minimal']`——四个错两个：`none` 和 `medium`、`minimal` 宿主都不认，反倒把合法的 `max` 漏了。`setDefaultReasoningEffort()` 会把宿主不认的值放行下去，然后才在 `UNSUPPORTED_REASONING_EFFORT` 分支里删字段兜底。**这不是「传错了改一下」，是校验表本身错**。
> 2. **§4.8.5 的分档表用了 `medium`**（见下方更正）。
>
> **另外注意**：`settings.json` 里**根本没有 `integration.reasoningEffort` 这个键**（实测全文搜索 `reasoningEffort` / `effort` 零命中）。也就是说现在跑的是 `llmtext.js:16` 的代码默认值 `'low'`，不是配置里的值。**§四的「M3 默认 high」现状是「连配置项都没写，吃的是代码里写死的 low」**，改的时候要连配置一起落盘，不能只改代码默认值。

**`reasoning_content` 没回传**

带 `tools` 的请求，官方文档要求后续每轮回传上一轮的思考内容，否则 400。

现在的 `chatWithTools` 没做，工具循环第二轮就可能挂。

### 4.8.3 该用没用的

| 参数 | 作用 | 现状 |
|---|---|---|
| `sessionId` | 提高 KV 缓存命中，直接省钱 | 没用 |
| `purpose` | 区分 chat/task/vision，日志和计费分开 | 没用 |
| `file` 内容块 | 发文档给她读 | 没用 |
| `title` | 会话标题 | 宿主未开放 |
| 扩展注册表 | 加自定义请求字段 | 没用 |

### 4.8.4 用不了 / 有限制的

| 项 | 情况 |
|---|---|
| `response_format` | **Messages API 协议里没有此字段**，属于 Chat Completions。不是宿主阉割，是协议不支持。要用只能绕开宿主直连 |
| 思考模式下的 `temperature` | 官方文档明确：设置不报错，但不生效。现在代码还在传 0，等于空转，应删掉 |
| `top_p` | flash 思考模式被钉在 0.95~1.0，非思考模式恒 1.0。不值得传 |
| `presence_penalty` / `frequency_penalty` | 已废弃 |

### 4.8.5 思考强度分档

「保持 high」不等于所有任务都 high。

> **取值更正**：上一版这张表用了 `medium`，**宿主没有 medium 这一档**（实测枚举只有 off/low/high/max，见 4.8.2）。下表已改：原本想「折中」的地方一律落到 `low` 或 `high`，不允许写不存在的值。

| 用途 | 强度 | 理由 |
|---|---|---|
| 聊天回复 | **high** | 不降智，这是明确要求 |
| 人格提取 | high | 要判断得准 |
| 情绪评估 | low | 只是打个分，不要长篇推理 |
| 日记 / 反思 | high | 需要想透 |
| 翻译 | low | 纯转换 |
| 看图 | high | 要看细，**已实测 2170 tok 成功** |
| 打招呼类短对话 | low | 省时间（**不是 medium**，没这档） |
| 极端难题（可选） | max | 非必要不用，慢且贵 |

**配置位置**：`integration.reasoningEffort`（全局默认 high，可调）；分档表在 `core/weights.js`。

**落盘要求**：改的时候必须**同时**写进 `settings.json` 的 `integration.reasoningEffort` 和代码默认值。实测现在 `settings.json` 里没这个键，跑的是 `llmtext.js` 里写死的 `'low'`——只改一处等于没改（这正是「写了函数不接调用点」那个病的变种）。

### 4.8.6 工具循环的正确姿势

```
第 1 轮：messages + tools + effort=high
  ↓ 模型返回 tool-call
执行工具 → 结果
  ↓
第 2 轮：messages 里必须包含
         - 上一轮 assistant 的 text
         - 上一轮 assistant 的 reasoning_content   ← 现在缺的就是这个
         - tool 结果
  ↓
最多 4 轮，仍然没有答案就停，别无限转
```

**不修这条，工具调用等于没做。**

### 4.8.7 结构化输出的正确做法

宿主不支持 `response_format`，现有做法是「定义一个只发结果的结果工具，从 tool-call 参数里取 JSON」。

这个绕法**保持**，但要补：

- schema 校验（拿到 JSON 后按 schema 验证，不合格重试一次）
- 失败兜底（从正文里捞 JSON，带围栏、夹废话都能捞）

### 4.8.8 流式

宿主支持 `text-delta` 流。现在全部等生成完再一次性用。

**改法**：第一个 delta 到了就通知上层（可先发信号或先发第一段），不改变「想完再发」的总体策略，但减少等待感。

### 4.8.9 失败路径（原方案只写了「重试」，没写重试完还不行怎么办）

模型层不是只有成功路径。旧库踩过的坑要写进来：

| 情况 | 表现 | 处理 |
|---|---|---|
| **余额不足** | `ACCOUNT_QUOTA Insufficient Balance` | **不重试**（重试也是白花），直接 `code: 'quota'`，切换备用 provider；这次回复降级成一句「我这会儿接不上，等下再说」 |
| **空输出** | `finish.reason=max-tokens` 但正文空 | 思考吃光预算 → 自动把 `maxTokens` 翻倍再试一次（已在旧 vision 验证有效） |
| **拒答** | 模型回「我不能…」 | 不重写、不换提示词硬推，原样转达，记 `reply.blocked` |
| **连续失败** | 5 次内失败 ≥3 | 熔断 10 分钟，期间不调模型，直接给降级回复（`speak.js` 已有这套，搬过来） |
| **超时** | 见 3.6.6.1 的 15s 预算 | 重试一次仍超 → `code: 'timeout'` |
| **400 参数错** | 工具循环缺 `reasoning_content` | 这条是 bug 不是失败，修 4.8.6，不许当运行时异常吞掉 |

**`finish.reason` 是对象不是字符串**（旧库踩过：直接 `String()` 得到 `[object Object]`，导致 busy 重试和 effort 校验全失效）。取值必须写成：

```
reason.kind        正常结束 / max-tokens / tool-call / stop
reason.failure.code / reason.failure.message
```

### 4.8.10 验收

```
工具循环连跑 3 轮不 400
日志里 effort 值正确（off/low/high/max）
日志里有 purpose 区分
sessionId 命中缓存（看 usage 里 cache hit）
模拟余额不足 → 不重试、切备用、给一句人话
模拟空输出 → maxTokens 翻倍后成功
模拟连续 3 次失败 → 熔断生效，10 分钟内不再调模型
finish.reason 日志里是 kind 字符串，不是 [object Object]
```

## 4.9 模型内建工具（页内搜索/读链接）

这是之前方案完全漏掉的一块——**搜索不该由插件实现，模型服务端自带。**

### 4.9.1 官方文档说的事实

```
deepseek_web_search    声明即用，服务端搜
deepseek_read_url      自动读消息里的链接
```

| 项 | 说明 |
|---|---|
| 执行位置 | 服务端，客户端什么都不用做 |
| 计费 | 搜索/抓取**不收费**，只算 token |
| 深度思考搜索 | 开思考时模型自己搜、开页、页内查找，最多约 20 次 |
| 图片搜索 | 附在 web_search 里，可按图搜 |
| 引用 | 回答带 citations，指到来源 |
| 限制 | `tool_choice` 不能强指它；`none` 会关掉全部工具 |

### 4.9.2 声明格式

```json
"tools": [
  {"type": "deepseek_web_search", "name": "deepseek_web_search"},
  {"type": "deepseek_read_url", "name": "deepseek_read_url"}
]
```

**注意有 `type` 字段**，跟普通 function 工具不同。

### 4.9.3 卡点（未验证）

宿主的 `ToolSchema` 只有 `name/description/parameters/deferLoading`，没有 `type`。

宿主的序列化代码：

```js
tools: options.tools.map(tool => ({
  name: tool.name, description: tool.description, input_schema: tool.parameters,
}))
```

**已验（2026-12-04）：**

```
抽象层 GenerateOptions   type 保留     ✓ 实测
序列化 serialize.ts      只输出三字段   ✗ 源码
运行时版本                未找到 dist    无法确认
```

**置信度 80% 不通。** 不是猜，是源码 + 实测两层证据；剩 20% 是运行时版本可能与 master 不一致。

### 4.9.4 三条走法

| 走法 | 前提 | 优先 |
|---|---|---|
| A. 宿主能透传 | 实测能带 `type` 就算通 | 最优 |
| B. 扩展注册表加字段 | `deepseekLlmApiExtensions.register('tools', ...)`，但会跟基础请求的 `tools` 冲突，要看宿主是否允许 | 次选 |
| C. 保持 `link.search` | 自己抓摘要，能用但弱 | 兜底 |

**验证方法**：发一个声明了 `deepseek_web_search` 的请求，看返回里有没有 `server_tool_use` 块。有就是通，没有就是没通。

### 4.9.5 通了之后的好处

```
不用自己维护搜索实现
不用付搜索费
模型自己判断要不要搜
能边想边搜（深度思考搜索）
回答带引用
还能按图搜
```

**现在的 `link.search` 可以降级为兜底**，主路径走模型内建。

### 4.9.6 注意

- 声明了内建工具后，**不能再声明其他 function 工具**（文档明确：`other tools cannot be used together with deepseek_web_search`）
- 所以「搜索 + 工具调用」不能同时开，得按场景选

### 4.9.7 验收

```
发一条需要联网的问题，返回里有 server_tool_use 块
模型回答带 citations
日志能看到 web_search_requests 计数
```

---

# 五、生图优化（独立支线）

生图不依赖核心重构，可并行做。

> **2026-12-05 更新：链路已通，本节七条还没做。**
> 已完成的是**链路**（阶段 11 + 12）：角色锁定 → 提示词 → 工作流注入 → 排队 → ComfyUI → 取文件。
> 下面这七条属于**出图质量**，跟链路是两件事，别把它们当成已完成。
> 链路的关键实现决定见 `docs/handoff.md`「生图这一段的关键决定」一节。

## 5.1 现状

```
成功率 200/202 = 98%（能跑）
耗时中位 48.8s，最慢 267.9s
常驻 LoRA 6 条，上限 6 条
```

## 5.2 问题与改法

| # | 问题 | 改法 |
|---|---|---|
| 1 | `krea2filterbypass3` 160 字节空壳占位 | 从 defaultLoras 移除，腾一个位置 |
| 2 | 6 条上限挤掉用户指定 | 上限提到 8；用户显式要求优先于常驻 |
| 3 | 架构不匹配静默跳过 | 明确告知「XX 是 sd15 的，挂不上 krea2」 |
| 4 | 耗时波动无预告 | 出图前按历史中位数报预计时间 |
| 5 | `#景别` 没接进画布 | 景别联动画布尺寸 + 构图 |
| 6 | 中文理解弱 | 走模型翻译（provider 已可用） |
| 7 | 无构图控制 | 加 `fitCanvas`：横/竖/方自动适配 |

> 第 2 条的「用户显式要求优先于常驻」在链路层已经成立了：
> `capability/character.js` 里用户描述排在前、触发词按权重排在后面，
> 不再像旧库那样把触发词塞到最前面把用户的话挤掉。
> 但「6 条上限提到 8」还没做 —— 现在多 LoRA 是串行插节点，没有条数上限也没有提示。

## 5.3 优先级

```
P0  空壳 LoRA 移除 + 上限提 8 + 架构不匹配报错   ← 立刻能做
P1  预计时间提示 + 景别联动画布
P2  中文模型翻译
P3  构图控制
```

**验收**：说「头发长一点」，头发真的变长；说「穿这个」，穿不上时能收到明确说明。

---

# 五·五、UI 重构（阶段 8，与 ui-spec-v2 衔接）

> **本节是新增的。** 上一版只在阶段表里写了「按 roadmap v2（约 13 天）」一句话，**正文里根本没有 UI 章节**——等于把 13 天的工作外包给一个没写进方案的文档。这轮把外部文档和本方案的冲突一次性对齐。

## 5.5.1 外部文档在哪、实测规模

```
D:\AI\DeepSeek Harness Workspace\dsh-qqbot-refine\docs\ui-spec-2026-11-04-v2.md    261 行 / 12.1 KB   ← 本体，要用这份
D:\AI\DeepSeek Harness Workspace\dsh-qqbot-refine\docs\plan-2026-11-04-ui-and-secondary.md  186 行  ← 早期预测，A 节已被 v2 取代
D:\AI\DeepSeek Harness Workspace\dsh-qqbot-refine\docs\roadmap-2026-11-03.md         308 行 / 36.5 KB  ← 原始路线图
```

**方案里写的「roadmap v2」= `ui-spec-2026-11-04-v2.md`，不是 `roadmap-2026-11-03.md`。** 名字容易混，定死到文件。

**当前面板实测：**

```
panel.html              247.3 KB
硬编码 hex 色值          254 处（唯一值 142 个）
```

> **更正**：早期计划里写「**260 处**硬编码颜色」。实测是 **254 处**（唯一 142 个）。差 6 处不重要，但「唯一色 142 个」这个数更重要——**这说明颜色不是复制粘贴几处，是真的散成了 142 种**，逐处替换不可行，必须先立 token 再换。

## 5.5.2 ui-spec-v2 的好东西（照用，不要重写）

| 章节 | 内容 | 评价 |
|---|---|---|
| §一 | 未来感视觉语言 + 完整 token 表 | 可直接落地 |
| §二 | `ProgressBar` 统一组件 + 三档粗细 + 逐页使用点 | **这份方案最扎实的一节**，含「什么时候不该用进度条」 |
| §三 | 信息架构（7 组导航 / 认知是聚合页 / hash 路由 / 三断点） | 定稿，照做 |
| §四 | 控制台 4 卡 + 1 时间轴 | 结构对，但依赖两个不存在的后端字段（见 5.5.3） |
| §五 | 三态 + 骨架屏 | 必做，且规定了 8s 超时 |
| §六 | `TERMS` 术语字典单一来源 | 必做 |
| §七 | 状态/表单分离 + owner-only 置灰 + 危险操作两级 | 必做 |
| §八 | 视觉细节清单 | 照做 |
| §九 | M1~M7 里程碑 | 照做，但要按 5.5.4 调整 |

## 5.5.3 三个必须先解决的后端依赖（实测全是缺的）

ui-spec-v2 的控制台和时间轴依赖两个字段，**代码里一个都没有**：

```
grep eventClass         → 0 命中（全库）
grep dashboardSummary   → 0 命中（全库）
```

| 缺什么 | ui-spec 怎么用的 | 谁要补 | 什么时候 |
|---|---|---|---|
| `eventClass` | 时间轴只显示 `state-change`，`decision` 折叠 | 审计层：`audit()` 增加分类字段 | **阶段 0**（基础设施，改一次到位） |
| `dashboardSummary` | 控制台 4 卡的一次性聚合 | 新 action，**只加不改** | 阶段 8 前 |

**关键决策：`eventClass` 必须在阶段 0 就加进审计事件表，不能等阶段 8。**

理由：审计是 append-only 的 jsonl，**事后补字段等于历史数据全没有分类**，时间轴第一天就只能是空的。而阶段 0 正在写 `audit.js`，加一个字段几乎零成本；到阶段 8 再回头改，就要重扫历史日志。

```
eventClass 三值：
  state-change   traits 晋升/降级、承诺兑现、记忆推翻、关系换档   → 进时间轴
  decision       每次接话判断、不接的原因                        → 折叠，不进时间轴
  noise          心跳、健康检查、定时任务成功                      → 不进面板
```

**这一条已经写进 §3.6.4 的审计事件表要求里**（每个事件必须带 `eventClass`）。

## 5.5.4 与本方案的四处冲突（必须先对齐，否则阶段 8 会返工）

**冲突一：ui-spec 假设的「22 页 / 18 功能」是旧架构的页签**

`panel.html` 现在的页签对应的是旧模块（traits/moodlocal/promises 各一页）。重构后模块换了（`core/traits.js` `core/mood.js` `core/promise.js`…），**页签不能照搬，要按新模块重排**。

```
旧 18 页签       →  新 7 组导航（按 ui-spec §三）
  traits 页       →  身份 · traits（数据来自核心 traits，去掉了死的 tentative 堆）
  心情两页        →  认知 · 心情（两套合并成七维，正好对上 §二.2.4 的「七情六维各一条」）
  承诺页          →  自主 · 承诺
  ...
```

**页面数不是 22 的常数，是「七组导航下实际存在的页」。** 阶段 8 开始前必须先按新架构列一遍真实页清单，不能拿旧的 22 当验收数。

**冲突二：进度条的数据源在重构后会变**

ui-spec §二.2.4 列了 13 个进度条使用点，每个都要有「当前/上限」。重构后：

| 进度条 | 数据从哪来 | 重构后状态 |
|---|---|---|
| 精力 | `pace.js` → `core/mood.js` 的 needs | 字段名会变 |
| 七情各维 | `moodv2` + `moodlocal` 合并 | **量纲会变**（两套变一套） |
| durable/12 | `traits.js` → `core/traits.js` | 上限值 `durableCap` 要定 |
| 记忆占用 | `memory.js` 条数/上限 | 上限 1200 已在方案里定 |
| 承诺 已兑现/总数 | `promises` | **旧 85 条全废弃从 0 开始**，进度条第一天是 0/0 |

**「0/0」这个边界 ui-spec 没写**——进度条组件必须处理分母为 0 的情况（显示「暂无」而不是 0% 或者 NaN）。这要补进 `ProgressBar` 规范。

**冲突三：ui-spec §二.2.4 用 `tentative/durable` 做术语，重构后还有这两种状态，但语义变了**

ui-spec §六 的 `TERMS` 字典：
```
tentative → 试探中
durable   → 已固化
stale     → 待复核
retired   → 已退休
```

重构后 `core/traits.js` 的状态机是 `tentative → durable → retired`，还多了 `superseded`（被推翻）和 `unsettled`（回看未定论）。**字典要跟着补齐，不能沿用旧的五条。**

`stale` 在旧库里其实是 `profile.js` 的活跃度分档（active/fading/stale），**不是人格状态**——ui-spec 把这个当人格术语了，是错的，要拆开：人格用 `unsettled`，人物活跃度才用 `stale`。

**冲突四：阶段 8 在阶段 6 之后，但 ui-spec 的 iframe 依赖 `client.js`**

`client.js`（113 行）已经在用 `--dsw-alias-*` token，但只做了 CSS 变量兜底。ui-spec §A1 要求 postMessage 同步主题。

**这条不冲突，但要写清顺序**：`client.js` 属于「保留」，阶段 6 拆通道时不动它；阶段 8 的 M1 才改它。

## 5.5.5 里程碑（对齐 ui-spec §九，但调整依赖顺序）

| 里程碑 | 内容 | 原估 | 调整后 | 为什么改 |
|---|---|---|---|---|
| M0 | **先列新架构的真实页清单** | 无 | 0.5 天 | 冲突一，必须先定位 |
| M1 | token 体系 + 主题桥 + `ProgressBar` + 三态骨架 | 2 天 | 2.5 天 | 补「分母为 0」边界 + 142 唯一色替换 |
| M2 | 左侧导航 + hash 路由 + 断点 | 2 天 | 2 天 | 不变 |
| M3 | 控制台 4 卡 + 时间轴 | 2 天 | 2.5 天 | 依赖 `eventClass`（阶段 0 已加）+ `dashboardSummary` 新写 |
| M4 | 术语字典 + 状态/表单分离 + 权限标示 | 2 天 | 2.5 天 | 冲突三，字典要按新状态机重写 |
| M5 | 危险操作分级 + 视觉细节 | 1 天 | 1 天 | 不变 |
| M6 | 按分组拆 `panel/<group>.js` | 4~6 天 | 4~6 天 | 不变 |
| M7 | React 化（可选） | 3~5 天 | 3~5 天 | 不变 |
| | **合计** | 约 16~20 天 | **约 18~22 天** | |

> **工期更正**：方案 §7.6 写「UI 约 13 天」，**和 ui-spec v2 自己的 M1~M7 加起来（16~20 天）都对不上**。13 天是早期 plan-2026-11-04 的 A1~A7 估算，v2 加了 token 体系、三态骨架、进度条组件之后变贵了。这里按 v2 重算成 **18~22 天**。

## 5.5.6 阶段 8 的验收（可测）

```
M0: 列出新架构下的真实页清单，每一页能指到 core/ 里的具体数据源        ← 不许有「旧页签照搬」
M1: 宿主切深/浅色，面板全部跟随；grep panel.html 硬编码 hex = 0 处（token 除外）
    进度条：分母为 0 显示「暂无」；100% 不闪；reduced-motion 下无动画
M2: 七组导航全可达；<900px 抽屉可用；纯键盘 Tab 能走完全部可点元素
M3: 控制台 3 秒能回答「她怎么样、有没有异常」；时间轴只出 state-change
    eventClass 缺失的旧审计记录显示「未分类」，不报错
M4: 面板里搜不到裸 tentative/durable/unsettled；每个开关有一句话说明
M5: 不可逆操作要两步；焦点环与 Tab 顺序走查通过
M6: 每拆一组跑一次冒烟；冒烟脚本随组增量重写
M7: 可选；不达标就维持 iframe + 模块化，不许为了「用了 React」而 React
```

**总纪律（继承 ui-spec §九）**：一次只动一个导航分组；每步部署截图对照；**后端只加字段不改契约**。

## 6.1 分类

**A 类 · 原样保留**

`settings.json`、`stickers/`(94MB)、`songs/`、`diary/`、`reflections/`、`roster.json`、`usage*.json`

**B 类 · 补字段**

`memory/`(58 文件)、`empathy.jsonl`(45条)、`bond.json`、`relations/`

**C 类 · 迁移或废弃**

| 数据 | 处理 |
|---|---|
| `traits.json` 162 条 | 迁移 + 清洗 |
| `promises.json` 85 条 | 全部废弃 |
| `mood-v2` + `moodlocal` | 合并 |
| `events/` 5.3MB | 保留只读 |

## 6.2 处理细则

**记忆**
```
补 about/who/scope/channel/weight
  scope 从旧文件名推（实测 58 个文件，命名是固定的三种）：
    g_<hash>.json            → group:<hash>
    u_<hash>.json            → dm:<hash>
    web_<sessionid>.json     → web:<sessionid>
    *.full.jsonl / *.bak-*   → 辅助文件，不迁移
  推不出来的 → 标 scope='unknown'，dormant，不参与取用
  hash 是旧库的 peerKey，不是真实群号 → 迁移时写成 group:legacy:<hash>，
  跑一周确认能对上之后再改名（对不上就永远留着 legacy 前缀，不影响隔离）
低分标 dormant，不删
旧文件改名 .legacy
```

**`scope` 推不出来的记忆一律置 dormant 保留，不许猜。** 猜错比丢掉更糟——猜错会让群 B 看见群 A 的事。

**`legacy:` 前缀是刻意留的保险。** 旧库存的是 peerKey 哈希，不是原始群号，硬把它当真实群号用，等哪天哈希算法变了就全乱套。带 `legacy:` 的记录只能跟同样带 `legacy:` 的取用，天然隔离，安全。

**人格**
```
含「做不到/不会/上不了」→ retired
<6 字 → retired
描述脾气倾向 → 保留，标 needs_review
4 条 durable → 保留，也标 needs_review
不直接删，第一轮回看自然淘汰
```

**承诺**
```
promises.json → .legacy.json
新文件从空开始
4 条 done 内容抄进日记留个念想
```

**情绪**
```
统一七情（喜/怒/哀/惧/爱/恶/欲）
mood-v2.seven 直接搬
moodlocal 废弃，hits/events 留作统计
```

**赞助记录**
保留并 `pinned`，这是人情不该自动淘汰。

## 6.3 执行七步

```
1 备份全部（zip）
2 写迁移脚本，只读不写
3 空跑出报告
4 看报告确认
5 真写入（旧文件 .legacy）
6 新旧并存跑一周
7 删 .legacy
```

任一步出错，`.legacy` 改回原名回滚。

## 6.4 冷启动：从头养一个（不迁移）

**同一套代码 + 不同数据目录 = 不同的人。** 这是架构分层带来的好处，不是额外功能。

```
data/            ← 大肥鱼（迁移来的，带着 1400 条记忆和 162 条人格）
data-new/        ← 新养的一只，空的
```

代码一份，两个人。`IDENTITY_V2_DATA` 指到哪，养的就是哪个。

### 6.4.1 冷启动要做什么

```
1  建空数据目录（store.js 首次访问自动建）
2  写 config.json：persona.base 填新的人设 / roles.owners 填一个新的主人 id
3  情绪初始化到基线（不是 0，也不是现在这种七维全高）
4  其余全部为空：记忆 0 条、人格 0 条、承诺 0 条、关系 0 条
5  跑一次 selfcheck：目录结构齐、owner 认得、handle 能返回
```

**不需要跑迁移脚本。** 这是冷启动和迁移的根本区别——迁移是「把旧的搬过来」，冷启动是「什么都不搬」。

### 6.4.2 冷启动会暴露两个设计问题

**问题一：新人长不出人格**

按 §4.3 的权重，群友第一次说话：

```
raw = chat 0.5 × 情绪 1.0 × stranger 0.25 × 重复 1.0 × 时间 1.0 = 0.125
0.125 < 0.15 → 丢弃
```

**同一个群友说五次** `0.5×1×0.25×2.0 = 0.25` → 才过关。

主人是 `owner 1.0`，第一次就 `0.5` → 能积累。

**结论**：新养的那只，**只跟主人能长人格，跟群友长不出来**。要么熬过前五次，要么永远学不会。

**改法：加雏鸟期（imprint window）**

```
新建库的前 30 天 或 前 200 次交互（先到者为准）：
  关系系数统一按 familiar 0.8 算   （不从 0.25 起）
  雏鸟期结束后按真实档位算

理由：新生的东西本来就更容易被塑造，这不是放水，是符合事实。
```

**问题二：情绪基线没定义**

旧库现在是「七维全高」（joy 0.97 / desire 1.0），因为 `decay()` 从来没被调用过——那不是基线，是**涨上去没落下来**。

冷启动必须写死基线，否则新库第一天就是「极度开心 + 极度渴望」，等于开局失真。

```
基线：七维各 0.3（平静偏正面）
需要：social 0.5 / rest 0.5 / curiosity 0.5
首日写入，之后只由事件和衰减改，不许再次初始化
```

### 6.4.3 冷启动的验收

```
handle 一条测试事件 → 有回复，且回复里不出现旧大肥鱼的记忆
自检：data-new 里 memory 0 条、traits 0 条、promises 0 条
跑 7 天：durable 至少 1 条来自主人的（证明雏鸟期生效）
旧库和新库同时开：互相看不到对方的记忆（证明目录隔离）
```

**这一节也是「换一个人养」的说明书**——以后想再养一只，照着做就行，代码一行不改。

---

# 七、阶段划分

## 7.1 阶段表

| 阶段 | 内容 | 对应基线 |
|---|---|---|
| 0 | 基础设施七项 + 骨架 + harness + 事件模型 + 人设底座 | 打地基，无直接对应 |
| 1 | 情绪重写 + 精力约束（合并、接通 decay、精力低不装死） | S4 R3 |
| 2 | 记忆重写（归属、衰减、分域）+ 迁移 | S2 |
| 3 | 人格重写（校验、权重、回看、升降级）+ 清洗 | S1 S3 |
| 4 | 承诺重写（三要素、执行链）+ 废弃 | R4 PR1 PR2 |
| 5 | 意图 + 经历 + 回复（去模板、半句、防复读） | T1 T2 T3 T4 |
| 6 | gate.js 拆成 channels/qq.js + 注册表落地 | P1 P2 A1 A2 A3 |
| 7 | 模型层（effort、reasoning_content、sessionId、purpose、内建搜索 4.9） | M1 M2 M3 M4 M5 |
| 8 | UI（roadmap v2 + 回复健康卡） | 承载 R1 R2 的可观测性 |
| 生图 | P0~P3 优化 | 能力可用性 |

**每个阶段必须能指回基线，指不回去说明这阶段没必要做。**

D1~D6（过程纪律）不归属任何阶段——**它们约束每一个阶段的做法**，不是功能项。违反 D 类，该阶段做的内容一律不算数。

**并行支线**：生图优化 P0~P3，随时可插。

**0~5 全不碰真实通道。**

### 7.1.1 每个 tick 归哪个阶段注册（原方案没写，等于没人认领）

| tick | 谁写它 | 哪阶段注册 |
|---|---|---|
| `mood.decay` | `core/mood.js` | 阶段 1 |
| `memory.sweep` | `core/memory.js` | 阶段 2 |
| `traits.review` | `core/traits.js` | 阶段 3 |
| `promise.due` | `core/promise.js` | 阶段 4 |
| `audit.purge` | `core/infra/audit.js` | 阶段 0（基础设施自带） |

**规矩：tick 的实现跟它的业务模块同一个阶段落地，不许提前注册空 tick，也不许延后补。** 提前注册会让调度表里躺着一堆空转任务，日志里全是假数据；延后补就会重演「decay 写了没人调」。

## 7.2 阶段 0 的最小可运行标准（已修正）

原方案这里有个自相矛盾：阶段 0 只做骨架，却要求「情绪/记忆/人格/承诺全部跑通」——那几块到阶段 1~4 才实现，阶段 0 不可能验。

**改成：**

```
基础设施七项全在（store/config/writequeue/audit/redact/scheduler/taskguard）
mind.handle(event) 能返回 reply        ← 骨架通
事件从 inbound 到 reply 走完全程       ← 链路通
四个业务模块都还是 stub（情绪/记忆/人格/承诺）  ← 允许
core/ 里零 channels import             ← 硬约束
写一个文件能读回来（store + queue 通）
审计能落盘且脱敏生效（redact 通）
persona 能拼出底座，且底线永不被截断    ← 人设通
scheduler 能拨表触发一个 tick           ← 时间通
taskguard 幂等能拦重复执行              ← 闸门通
```

**stub 的合法形态：**

```js
// 阶段 0 允许这样
export function decay() { return {} }        // 空实现
export function addMemory() { return null }  // 空实现
```

只要**接口在、链路通、依赖方向对**，就算阶段 0 达标。真实现放后面各阶段。

**这样阶段 0 一天能完，不用等情绪记忆全做完。**

## 7.3 harness 怎么跑（不碰真通道）

```
test/harness.js
  ├ 内置一个假通道 fakeChannel
  │   ├ inbound: 直接返回预设 Event（自带 scope）
  │   └ outbound: 把 Reply 存进数组，不真发
  ├ mock 的 llm（返回预设文本，不花 token）
  ├ mock 的时钟（scheduler 可拨表，不用真等 12 小时）
  ├ 临时数据目录（IDENTITY_V2_DATA 指到 tmp/，不碰真数据）
  └ 断言：Reply 内容、情绪变化、记忆写入、分域隔离、依赖方向
```

**假通道本身就是 `channels/` 的实现之一**，不算违反「0~5 不碰通道」——不碰的是真实 QQ/OneBot。

**harness 必须能做的四个动作**（缺一个就不算能跑）：

| 动作 | 用来验什么 |
|---|---|
| `feed(event)` | 灌一条事件，拿回 Reply |
| `feedMany([...])` | 灌一串，验上下文和防复读 |
| `tick(id)` | 手动触发某个定时任务，不靠 wait |
| `advance(ms)` | 拨快时钟，验衰减和到期 |

**最后一条最关键**：没有 `advance`，情绪衰减和承诺到期就只能靠「等 12 小时」，测试等于没法写——这也是旧库 `decay()` 敢一直没人调的原因之一，谁都没法验。

## 7.4 阶段 6 的衔接问题（原方案漏了）

阶段 6 要拆 `gate.js`，但前面 0~5 已经把情绪/记忆/人格/承诺换成新实现了。**旧 `gate.js` 里还调着旧接口**，直接拆会崩。

**改法：阶段 5 结束时加一层适配**

```
旧 gate.js → adapter.js → 新核心
```

`adapter.js` 做两件事：
- 旧调用 `addMemory(x)` → 转成新核心的 `memory.add(event)`
- 新核心的 Reply → 转回旧 gate 能发的格式

**适配层是临时的**，阶段 6 拆完就删。这样阶段 5 结束时旧代码还能跑，不会「改一半挂掉」。

## 7.5 风险与回退

| 风险 | 概率 | 处理 |
|---|---|---|
| 拆核心时改坏聊天 | 高 | 每阶段单独分支，master 不动；出问题直接切回 |
| 情绪/人格参数拍错 | 高 | 参数集中在 `core/weights.js`，可热调，不用改代码 |
| 迁移丢数据 | 中 | 旧文件改名 `.legacy` 不删，一条命令回滚 |
| harness 与真实通道行为不一致 | 中 | 阶段 6 接回后必须跑一轮真实对话验证，harness 绿了不算完 |
| 2.0.0 上线后旧数据读不出 | 中 | 保留读旧格式的兼容层，至少两个版本 |
| QQ 侧 agent 本来就有的问题 | 未知 | 阶段 6 单独验，与核心重构分开判断 |

**回退粒度**：每阶段一个 commit，`git revert` 单条即可。

## 7.6 工期（粗估，不含调试返工）

| 阶段 | 内容 | 估时 |
|---|---|---|
| 0 | 骨架 + harness + 人设 + scheduler + taskguard | 2 天 |
| 1 | 情绪 | 1 天 |
| 2 | 记忆 + 迁移 | 2 天 |
| 3 | 人格 | 2 天 |
| 4 | 承诺 | 1 天 |
| 5 | 意图/经历/回复 | 2 天 |
| 6 | 拆 gate（对着 2.5 盘点表逐个核） | 3 天 |
| 7 | 模型层 | 1 天 |
| 8 | UI | 见 §5.5.5，约 18~22 天（原写 13 天，已按 ui-spec v2 重算） |
| 生图 | P0~P3 | 1 天 |

**核心重构（阶段 0~7）＝ 14 天，加生图 1 天＝ 15 天。UI 另算 18~22 天（见 §5.5.5）。**

> **UI 工期更正**：上一版写「UI 约 13 天」。那是早期 `plan-2026-11-04` 的 A1~A7 估算；`ui-spec v2` 加了 token 体系、三态骨架、进度条组件、术语字典之后，它自己的 M1~M7 加起来是 **16~20 天**，13 天对不上。再叠加 §5.5.4 的四处架构对齐（新页清单、新状态机、进度条数据源、eventClass），重算成 **18~22 天**。
>
> **这个数字不是拍的**：M0 0.5 + M1 2.5 + M2 2 + M3 2.5 + M4 2.5 + M5 1 + M6 4~6 + M7 3~5 = 18~22。

> **累计调整轨迹**（留痕，防止下次又拍脑袋）：
> ```
> 核心重构：
>   最初 12 天    ← 加总本来就对不上
>   13.5 天       ← 补 scheduler + 120 模块盘点
>   14 天         ← scheduler 确认要新写 + taskguard 单列
> UI：
>   13 天         ← 早期 A1~A7
>   18~22 天      ← 按 ui-spec v2 的 M0~M7 + 四处架构对齐
> ```
>
> **宁可估多不估少。** 估少了就会压缩验证时间，然后就是 D6（报喜不报忧）那条的老路。

---

# 八、验收

| 阶段 | 标准 |
|---|---|
| 0 | 基础设施七项齐；harness 通；零 channels import；写入读回一致；审计脱敏生效；persona 底线预算 400 仍完整；scheduler 拨表能触发一次 tick（响应体）；taskguard 幂等能拦重复 |
| 1 | 负面事件 → anger 升 → 拨表 13 小时 → 回落；精力 0 也不装死（仍回话，只是变短） |
| 2 | `group:A` 记的事，在 `group:B` 取不出（scope 不等即不取）；一周不超 1200；`scope` 缺失的事件进不了核心 |
| 3 | durable 8~15 条，内容是人话，≥1 条降级；连续两次 disagree 才降，单次不算 |
| 4 | 答应 → scheduler 到点 → 真查 → 回来说结果；超时也转 failed 并说明 |
| 5 | 连问 10 次同类，任意两条相似度 <0.75；软信号插话概率 ≤0.5 |
| 6 | 群里能回，25 秒内有可见结果（画图类先回「我去画」）；假通道不改核心就能注册；18 个旧 timer 全部由 scheduler 接管 |
| 7 | 工具循环 3 轮不 400；日志 effort/purpose/cache 正确；内建搜索有 server_tool_use 块 |
| 生图 | 说啥画啥，跳过有说明 |

> **阶段 0 这行的「情绪回落」已删掉，理由是一处内部矛盾**：§7.2 明写阶段 0「四个业务模块都还是 stub（情绪/记忆/人格/承诺）」，`decay()` 是空实现。空实现不可能让情绪回落——**上一版这行是不可验的假验收**，写上去只会在做的时候被迫造假或者干脆跳过。改成验「scheduler 拨表能触发 tick」：这才是阶段 0 真正交付的东西（时间这一层通了），情绪回落归阶段 1。
>
> **这也是「验收要从交付物反推，不要从愿望反推」的例子。** 同理，原来的「scheduler 拨表能让情绪回落」和「taskguard 幂等」两条混在一起分不清在验谁，现在拆开写。想验「情绪回落」还得等阶段 1 的 `mood.decay` 落地。

**每个阶段验收后必须做一次基线回填（0.9 表）。不回填视为未完成。**

---

# 九、仓库

## 9.1 三个位置，别搞混

| 位置 | 是什么 | 能不能动 |
|---|---|---|
| `dsh-qqbot-refine\` | **生产仓库**，现在跑着的，22,464 行 | **不许动**，它是退路 |
| `dsh-identity-v2\` | **重构工作区**，独立 git，跟生产仓库没有 git 关联 | 在这个里写 |
| `~/.dsh/storages/dsh-identity\` | **运行数据**（settings/记忆/人格/表情） | 迁移时才动，改名前先备份 |

**新项目不读旧代码、不读旧数据**，除了迁移脚本（§6）。这是隔离，不是洁癖——两边同时改一套代码，出问题分不清是谁的。

## 9.2 分支与版本

```
生产仓库 master 保持现状，随时可退
重构在 dsh-identity-v2 里做，不建分支——它本身就是分支
做完把 dsh-identity-v2 的内容整体合并回生产仓库，一次合，不阶段合
完成打 2.0.0（行为变了，minor 不够诚实）
```

> **改一处**：上一版写「refactor 分支做重构，一阶段一合」。但既然已经有独立的 `dsh-identity-v2` 工作区，再开分支就是**两套并行版本**，合并时必然冲突。**改成一个工作区、最后一次合**。要回退就回退到生产仓库当前状态，本来就是干净的。

## 9.3 不变的两条

不换包名——`dsh-identity` 就是她的身份，换了等于换人。

`_demo/` 那 30MB 历史单独处理，不混在重构里。

## 9.4 `.gitignore` 必须有的

实测当前工作区已经是：

```
node_modules/   *.log   *.bak   *.bak-*   tmp/   _demo/
data/            ← 运行时数据绝不进 git（含密钥、记忆、私聊）
*.png *.jpg *.jpeg *.webp *.mp3 *.wav *.mp4
```

**`data/` 那条最关键。** 里面有权重、记忆、私聊内容、可能的密钥，进了 git 就等于泄露。

**方案文档要不要进 git**：
- 本地私有仓库：进（要能回看每版改了什么）
- 以后公开：`docs/` 出 `.gitignore` 或单独剥离，方案里写了不少内部实测数据，不适合公开

**这条现在按「本地私有仓库、docs 进 git」执行**，公开前再处理。

---

# 十、明令禁止

## 10.1 功能层面

- 降思考强度
- 写死任何对话话术
- 模板兜底
- 功能默认关掉然后说「以后能开」
- 拿通道当借口中止验证
- 说「只要填配置」这类空话
- 阶段 0 就用真通道验证（必须走假通道）
- **把 2.5 盘点表里标「留」的功能悄悄变成「以后再说」**

## 10.2 做事层面（D 类，违反即交付作废）

- 没查清就动手
- 报喜不报忧
- 只看测试绿就说完成（测试 ≠ 需求）
- **写了函数不接调用点**（`decay()` 零调用、`traitsMax` 没人读、`scheduler` 没建——三次都是这个病）
- **先给选项再等指令**，明明能自己判断
- **同一个问题问第二次**
- **拿「方案已经写了」替代「代码已经跑过」**

## 10.3 自检纪律

改这个方案后必须跑：

```
node docs/check-plan.cjs
```

**11 项全绿才算改完。** 这个脚本不检查文字漂亮不漂亮，只查这些会真出事的地方：

```
A  阶段 0 文件数表格与正文一致，且表格逐项数出来也一致
A2 基础设施六/七项口径是否统一
B  七个基础设施都在，没有残留「五项」「六项」
C  八处关键概念有定义（scope/valence/加权分/太像/关系/概率插/超时/scheduler）
D  五个 tick 都有人触发
E  审计事件表与正文对得上
F  验收里的数字正文有出处
G  已知算错的地方标了更正
H  依赖方向可执行检查
I  冷启动章节完整
J  旧库 120 个模块全部点名
K  工期表加总与正文一致
L  effort 取值与宿主真实枚举一致（off/low/high/max）
M  阶段 0 验收没越界验 stub 阶段做不到的事
N  旧库口径数字（118/120/1704）写清来源
```

> **A 和 A2 是本轮补的，因为原来的 A 项是个假检查。** 它只比对「正文说 15」和「表格说 15」两个数字，**从不看表格里到底列了几个文件**——所以「表格写 15、实际只列了 14 项」这个真实存在的漏洞，它绿灯放行了。补上逐项计数后，它第一次跑就把自己抓出来了。
>
> **L / M / N 也是本轮补的三类，各对应一个已犯过的错：**
>
> | 新项 | 抓哪类错 | 什么时候真犯过 |
> |---|---|---|
> | L | effort 用了宿主不存在的值 | 分档表写过 `medium`，宿主只有四档 |
> | M | 验收要求 stub 做不到的事 | 阶段 0 验「情绪回落」，但情绪是 stub |
> | N | 旧库数字拍了没量 | 22,464 行 / 118 个文件，对不上任何口径 |
>
> **这三类共同点：都是「看起来在检查，其实查的不是真东西」。** 加检查项不是为了好看，是为了让下一次同类错误过不了关。

**这个脚本本身也要能失败。** 它抓到过六次真问题（tick 没人接、`precheck` 被误判成弃、工期加总对不上、阶段 0 漏数、effort 用了不存在的档、阶段 0 验收越界），不是摆设。

