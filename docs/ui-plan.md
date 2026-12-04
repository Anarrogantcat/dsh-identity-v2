# UI 重构方案（阶段 17~24）

> 配套检查脚本 `docs/check-ui-plan.cjs`。跑不过不许开工。
> **禁止使用旧版 UI** —— 旧 `panel.html` 是 247.3 KB 单体、254 处硬编码色值（142 个唯一值）、18 个旧模块页签。一个字节都不搬。

---

## 零、硬约束

| # | 约束 | 为什么是硬的 |
|---|---|---|
| U1 | **不复制旧 panel.html 的任何一行** | 旧版是旧架构的产物，页签对应已废弃模块 |
| U2 | **颜色只许用 token，页面里不许写 hex** | 旧版 142 个唯一色值就是这么来的 |
| U3 | **进度条只有一个实现** | 旧版各页各写一套 |
| U4 | **每页必须有三态（加载/空/错误）** | 旧版白屏与无限 loading |
| U5 | **术语来自单一字典** | 旧版裸 `tentative` 直接给用户看 |
| U6 | **不 import channels/** | 面板是数据消费方，不绑通道 |

---

## 一、旧版为什么不能用（实测）

```
panel.html              247.3 KB 单体文件
硬编码 hex 色值          254 处（唯一 142 个）
旧页签                   18 个，对应已废弃模块
三态                    无
术语                    裸英文直接展示
```

**不是「改改就能用」** —— 页签结构对应的是 `traits.js` `moodlocal.js` `promises.js` 这些**已经不存在的模块**。

---

## 二、信息架构（按 v2 真实模块重写，不照抄 ui-spec）

### 2.1 为什么不能照抄 ui-spec 的七组导航

ui-spec 是 2026-11-04 对着旧库写的。它的页签对应旧库模块，而 v2 模块换了。逐条核对：

| ui-spec 的页 | 数据源 | v2 是否存在 |
|---|---|---|
| 认知 · 画像 | 旧 `profile.js` | **不存在** |
| 认知 · 知识 | 旧 `knowledge.js` | **不存在** |
| 认知 · 关系 | 旧 `relation.js` | **不存在** |

**照抄就是建三个空页。** 这三个页签必须删。

反过来，v2 有几个**有实现但没有入口**的模块：

| v2 模块 | 干什么 | ui-spec 有页面吗 |
|---|---|---|
| `experience` | 最近对话窗口 | 没有 |
| `intent` | 要不要开口（太吵/太死的根因） | 没有 |
| `reply` | 出口三维（去重/tidy/拆分） | 没有 |
| `persona` | 人设拼装 | 没有 |
| `registry` | 通道/数据源/能力注册表 | 没有 |
| `loras` | LoRA 合并账本 | 没有 |

**`intent` 最要紧**：它决定她什么时候插话。调不准就是「太吵」或「太死」，
而旧方案里没有任何界面能看和调它。

### 2.2 重写后的导航（七组，但内容不同）

```
🤖 控制台                    总览 + 时间轴

🧠 心智                      她怎么想
   ├ 心情       mood 七维 + needs          ← 真数据
   ├ 性格       traits（candidate/primary/dropped）
   ├ 人设       persona.kernelText 预览      ← 新增
   └ 经验窗口   experience.window            ← 新增

💬 对话                      她怎么回
   ├ 意图判定   intent.decide 实时试算        ← 新增，最重要
   ├ 出口处理   reply 去重/tidy/拆分          ← 新增
   └ 记忆       memory query/pin/forget/stats

🎯 自主                      她自己做什么
   ├ 承诺       promise all/open/dueLine
   └ 定时任务   scheduler 各 tick

🛠️ 能力
   ├ 生图       draw 配置 + loras 账本        ← 新增
   ├ 表情包     待建
   ├ 语音       待建
   └ B站        待建

📡 连接                      通道与数据源
   ├ 通道       registry.listChannels
   ├ 数据源     registry.listSources          ← 新增
   └ 健康       mind.health + 各模块 stub 状态 ← 新增

🔒 安全
   ├ 隐私       脱敏规则
   ├ 权限       owner 白名单
   └ 审计       audit 日志 + eventClass 筛选
```

**七组不变，但页签内容全部对齐真实模块。**

### 2.3 每个页签的数据来源（必须有真实导出）

| 页签 | 唯一数据来源 | 已验证存在 |
|---|---|---|
| 心情 | `mood.snapshot()` / `mood.load()` | ✅ |
| 性格 | `traits.all()` / `traits.primary()` | ✅ |
| 人设 | `persona.kernelText()` / `buildPersona()` | ✅ |
| 经验窗口 | `experience.window()` / `stats()` | ✅ |
| 意图判定 | `intent.decide()` / `decideWithScope()` | ✅ |
| 出口处理 | `reply.*`（纯函数，可试算） | ✅ |
| 记忆 | `memory.query()` / `stats()` | ✅ |
| 承诺 | `promise.all()` / `open()` | ✅ |
| 生图 | `draw.draw()` + `loras.merge()` | ✅ |
| 通道 | `registry.listChannels()` | ✅ |
| 健康 | `mind.health()` | ✅ |

**规则：上表没有的页签不许建。** 建了就是空页，比没有更糟 —— 用户点了以为坏了。

### 2.4 明确不建的页

```
✗ 画像    —— v2 无 profile 模块
✗ 知识    —— v2 无 knowledge 模块
✗ 关系    —— v2 无 relation 模块
✗ 预算    —— v2 无 cost 计量
✗ 频率    —— v2 的频率逻辑在 queue，归到能力·生图
✗ 范围    —— 并入连接·通道
```

**这些在 ui-spec 里有，在 v2 里没有数据源。** 要么先实现模块，要么不建页 ——
不允许建一个「敬请期待」的空壳。

### 2.5 路由

`#/mind/mood`、`#/chat/intent`、`#/cap/draw` 形式，刷新可还原。

### 2.6 断点

| 宽度 | 行为 |
|---|---|
| ≥1100px | 完整侧栏 + 文字 |
| 900–1100px | 图标窄栏，hover 出气泡 |
| <900px | 顶部抽屉按钮，侧栏滑出 |

折叠状态存 `localStorage`。

---

## 三、Token 体系

```css
:root {
  --bg-0:        #070A12;
  --bg-1:        #0B1020;
  --surface:     rgba(255,255,255,.04);
  --surface-2:   rgba(255,255,255,.07);
  --line:        rgba(255,255,255,.10);
  --line-glow:   rgba(120,200,255,.35);
  --fg:          #E6EEF8;
  --fg-dim:      #93A3B8;
  --accent:      #4CD6FF;
  --accent-2:    #7C8CFF;
  --ok:          #35E0A1;
  --warn:        #FFC46B;
  --bad:         #FF6B7A;
  --grad-main:   linear-gradient(90deg,#4CD6FF,#7C8CFF,#B27CFF);
  --grad-warn:   linear-gradient(90deg,#FFC46B,#FF6B7A);
}
html[data-theme=light] { /* 同族浅色值，对比度必须达标 */ }
```

**约束**：页面 CSS 里不许出现 `#` 开头的颜色字面量，只许 `var(--*)`。阶段 17 自检用正则扫。

---

## 四、ProgressBar（唯一实现）

### 4.1 三档

| 档 | 高度 | 用在哪 |
|---|---|---|
| 主条 | 8px | 精力、预算、记忆占用（一屏最多 1 条） |
| 细条 | 4px | 列表行内：trait 证据、七情各维、关系 |
| 分段条 | 4px 分段 | 离散计数：2/3、3 段 |

### 4.2 语义配色

| 场景 | 渐变 |
|---|---|
| < 70% | 主渐变 |
| 70–90% | 琥珀 |
| > 90% | 危险渐变 |

### 4.3 必须处理的边界（旧版和 ui-spec 都漏了）

| 边界 | 处理 |
|---|---|
| **分母为 0** | 显示「暂无」，不显示 0%，不出 NaN |
| 负值 | 钳到 0 |
| 超过上限 | 钳到 100%，但数值文字显示真实值并标红 |
| 刷新 | 禁止从 0 重播动画 |

### 4.4 不该用进度条的地方

- 布尔开关 → 用开关
- 无上限纯计数 → 数字即可
- 已用颜色表达的状态 → 不重复
- 小于 5% 的变化 → 数值即可

---

## 五、三态与骨架屏

每页必须实现：

```
loading  骨架屏（灰块 + shimmer），不用「加载中…」文字
empty    一句话 + 一个动作按钮
error    错误码 + 重试 + 复制诊断信息
```

**超时 8 秒** 转错误态。

**约束**：三态是每个页面组件必须有的 prop/分支，不许某页漏掉。阶段 18 自检扫每个页面文件是否都实现了 `loading/empty/error`。

---

## 六、TERMS 字典（单一来源）

**必须先对齐真实实现，不能照抄旧文档。**

`core/traits.js` 的实际状态机（实测 L80 / L224）：

```js
status: 'candidate' | 'primary' | 'dropped'
```

**三个值，不是 ui-spec 写的四个。** `tentative/durable/retired/superseded` 在本项目里**一个都不存在**。

所以 TERMS：

```js
export const TERMS = {
  // 人格状态 —— 对齐 core/traits.js 的真实状态机
  candidate: '观察中',
  primary:   '已固化',
  dropped:   '已淘汰',
  // 通道
  onebot:    'QQ 通道',
}
```

### 6.1 为什么不能照抄 ui-spec 的四个词

| ui-spec 写的 | 本项目实际 | 结论 |
|---|---|---|
| `tentative` 试探中 | `candidate` | 名字不同，含义相近 |
| `durable` 已固化 | `primary` | 名字不同，含义相近 |
| `retired` 已退休 | `dropped` | 名字不同，语义不同（dropped 是「衰减淘汰」不是「退休」） |
| `superseded` 已推翻 | **不存在** | 不写进 TERMS |
| `unsettled` 回看未定论 | **不存在** | 不写进 TERMS |
| `stale` 待复核 | 旧库是「人物活跃度」，非人格状态 | 不写进人格 TERMS |

**关键教训**：ui-spec 是 2026-11-04 基于旧库写的，名字是从旧 `traits.js` 抄的。重构后 `core/traits.js` 换了状态名。**不核对就照抄，面板第一天就会显示不存在的状态。**

### 6.2 约束

- 页面不许出现裸 `candidate` / `primary` / `dropped`
- TERMS 的键必须与 `core/traits.js` 的 `status` 取值**完全一致**
- 阶段 17 自检会用 `traits.js` 的真实值反向校验 TERMS

---

## 七、数据来源（必须先补的 action）

| action | 谁要 | 内容 |
|---|---|---|
| `dashboardSummary` | 控制台 4 卡 | 一次性聚合：状态/今日/风险/快捷 |
| `timeline` | 控制台时间轴 | 最近 5 条 `eventClass=state-change` |

`eventClass` **已在阶段 0 实现**（19 条审计记录都带）。`dashboardSummary` 待补。

**面板数据来源**：`core/` 各模块导出的只读查询函数 + 一个统一 action 层。面板**不直接读文件**。

---

## 八、断点

| 宽度 | 行为 |
|---|---|
| ≥1100px | 完整侧栏 + 文字 |
| 900–1100px | 图标窄栏，hover 出气泡 |
| <900px | 顶部抽屉按钮，侧栏滑出 |

折叠状态存 `localStorage`。

---

## 九、阶段拆分

| 阶段 | 内容 | 验收 |
|---|---|---|
| 17 | 骨架 + token + ProgressBar + TERMS | 无硬编码色；进度条四边界；TERMS 单一来源 |
| 18 | 三态 + 骨架屏 + 错误重试 | 每页三态齐全 |
| 19 | 导航 + hash 路由 + 断点 | 刷新还原；三断点可用；键盘可达 |
| 20 | 控制台 4 卡 + 时间轴 | 需 `dashboardSummary` |
| 21 | 身份 / 认知 页 | traits/心情/关系/记忆接真数据 |
| 22 | 行为与自主 / 安全治理 页 | 表单分离 + owner-only 置灰 |
| 23 | 能力 / 通道 页 | 生图配置页接 draw 的 cfg |
| 24 | 危险操作分级 + 视觉细节走查 | 不可逆两步确认 |

### 阶段 17 自检项

```
1  token 表里 13 个颜色全部定义
2  页面 CSS 无 hex 字面量（只许 var）
3  ProgressBar 分母为 0 显示「暂无」不是 0%/NaN
4  ProgressBar 超上限钳到 100% 但文字显示真值
5  ProgressBar 负值钳到 0
6  ProgressBar 三档高度正确
7  TERMS 是唯一来源，页面不写死术语
8  不 import channels/
9  不复制旧 panel.html（无旧类名、无旧页签 id）
```

---

## 十、明确排除

| 项 | 理由 |
|---|---|
| 复用旧 panel.html 任何代码 | U1 |
| React 化 | ui-spec 说是加分项，不是目标；iframe + 模块化是可接受终点 |
| 搜索记忆正文 | 只搜设置项 + 页签 + 术语 |
| 一次改全部页面 | 一次只动一个导航分组 |

---

## 十一、执行顺序

```
阶段 13-16  生图（先做完）
     ↓
阶段 17     UI 骨架（本次开工）
     ↓
阶段 18-24  UI 各页
```
