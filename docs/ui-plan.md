# UI 方案（按 DSH 插件真实形态重写）

> 配套检查 `docs/check-ui-plan.cjs`，跑不过不许开工。
> **上一版方向错了**：把 v2 当独立 Web 应用设计（七组导航 + hash 路由 + 自定义 token）。
> v2 是 DSH 插件，界面由 Slot 组合而成。这一版按真实挂点重写。

---

## 零、为什么必须推倒重来

### 0.1 探针实测的宿主结构

```
root
├ main (keyed)          ← 中央面板，按 sidebar entry id 选
├ sidebar (single)        ← 左侧整列
│  └ sidebar.settings
│     └ settings.section (list)   ← 每个插件注册一页设置
│        └ settings.general.item (list)  ← 单个偏好项，不需要独立页
├ shell.overlay (list)    ← 浮层
└ conversation.*          ← 对话区一堆挂点
```

**没有「独立面板」这回事。** 插件只能往现成的槽里注册内容。

### 0.2 三个硬事实

| 事实 | 后果 |
|---|---|
| `main` 是 keyed 槽，已经被 `conversation` 占用 | 我们若也注册一个 key，是**并列面板**，不是覆盖 |
| `sidebar` / `sidebar.brand.mark` 标 `replaceRisk: shadows-shipped-ui` | 自己画侧栏会**盖掉宿主导航** |
| 宿主有 14 个 `--dsw-alias-*` token，且**要求深浅两套** | 自定义配色在切主题时会脱节 |

### 0.3 被删掉的旧方案内容

| 删 | 为什么 |
|---|---|
| 七组导航侧栏 | 插件画侧栏会盖掉宿主 |
| hash 路由 | 宿主用 `layout.selectPanel()` 管面板切换 |
| 三断点折叠 | 宿主自己处理响应式 |
| 13 个自定义颜色 token | 必须用 `--dsw-alias-*` |
| 「22 页」清单 | 页 = 注册了哪些槽，不是文件数 |

### 0.4 保留的旧理念

只有这四条是真经得起时间的：

| 保留 | 理由 |
|---|---|
| 克制不花哨 | 跟用哪种技术无关 |
| 进度条三档 + 不该用的场景 | 落地细则，直接可执行 |
| 三态是每个页面的义务 | 旧代码缺的就是这个 |
| 危险操作分两级 | 安全，与审美无关 |

---

## 一、UI 挂在哪（定稿）

### 1.1 三个注册点

```
① settings.section        id: 'identity'
                           → 一页设置，放所有可调项
② main                    key: 'identity'
                           → 一个只读面板，放状态总览
③ main                                  （可选，后续）
   对话区挂载点            conversation.input.left
                           → 放一个「画图」快捷按钮
```

### 1.2 为什么主面板用 `sidebar.panellist`

**这条是实测更正。** 我上一轮说「注册 `main` 的一个 key」，但查到的真正挂点是 `sidebar.panellist`：

```json
"name": "sidebar.panellist",
"kind": "list",
"purpose": "Global panel icons.",
"replaceRisk": "none",          ← 安全，不会盖掉宿主导航
"registration": [{ id, order?, label? }]
```

界面上现在的「插件 / 插件市场 / 自动化任务 / 大肥鱼 / IG5」那一排，就是这个槽的成员。

**注意：其中「大肥鱼」那一项是旧版插件注册的，不是 v2 的。** v2 要自己注册一个 `identity`，不复用那一项 —— 两者是不同的插件、不同的包名，注册 key 不能共用。

上线方式：**v2 做完后本地直接把旧版替换掉**（卸载旧包、装 v2），届时旧版那一项消失，换成 v2 的。

`main` 是**内容区**（keyed，已被 `conversation` 占用）；`sidebar.panellist` 是**侧栏入口**。两者配对使用：

```
sidebar.panellist 注册图标项（侧栏可见）
  ↓ 点击
layout.selectPanel(id) 切到该面板
  ↓ 内容渲染在
main（按同一个 id 取）
```

**结论：注册点从 1 个变成 2 个。**

```
① sidebar.panellist   id:'identity'  label:'鲸鱼娘'   ← 侧栏入口（截图那个位置）
② main                key:'identity'                   ← 点开后的内容
③ settings.section    id:'identity'  label:'鲸鱼娘'   ← 设置页
```

三个用的是同一个 id，这样点击侧栏图标能正确切到对应内容。

### 1.3 设置页 vs 主面板的分工

**这条必须分清，否则会做重。**

| | 设置页（`settings.section`） | 主面板（`main`） |
|---|---|---|
| 内容 | **可改的**：开关、阈值、路径 | **只读的**：当前值、统计、状态 |
| 形态 | 表单 | 卡片 + 进度条 |
| 危险操作 | 在这里（清空记忆等） | 不做 |

**规则：能改的都去设置页，主面板只看不改。**

理由：主面板是随时瞄一眼的地方，放可改控件容易误触；设置页是专门来改的地方。

---

## 二、设置页（`settings.section`）

### 2.1 注册形状

```js
ctx.slots.register(
  { id: 'identity', order: 50, label: '鲸鱼娘' },
  () => IdentitySettings,
)
```

`order: 50` 排在语言/外观那些之后，不抢位。

### 2.2 分组

```
鲸鱼娘
├ 生图          ComfyUI 地址、工作流、底模、LoRA 清单、单日额度
├ 对话          接话概率、冷却、silence 阈值
├ 记忆          scope 分域说明、上限、清扫周期
├ 人设          性格上限、可调优先级
├ 通道          QQ 地址、token、重连
└ 危险          清空记忆 / 重置性格 / 删审计（两级确认）
```

### 2.3 每个设置项必须有

```
默认值 + 一句话说明 + 当前值
```

**缺一不给上线。** 旧方案写了这条，代码没做，结果满屏裸英文。

### 2.4 owner-only 项

钱、账号、权限、隐私闸门：**置灰 + 锁标 + 「仅主人可改」**，不是隐藏。

隐藏会让人以为没有这个功能；置灰才说得清。

---

## 三、主面板（`main`）

### 3.1 只放 4 张卡

```
状态     🟢/🟡/🔴 + 当前心情 + 精力渐变条
今日     出图数、接话数、待办承诺
风险     空跑目标、待复核 traits、通道断连、ComfyUI 离线
最近     最近 5 条 eventClass=state-change
```

### 3.2 时间轴只显示 state-change

`eventClass` 三值已经在阶段 0 实现了：

```
state-change  → 进时间轴（traits 晋升、承诺兑现、记忆推翻）
decision      → 折叠，不显示（每次接话判断）
noise         → 不显示（心跳、健康检查）
```

**这条已经能用了**，不用等后端补字段。

### 3.3 风险优先于美观

任一红色状态出现时，状态卡整体用危险色描边，盖过其他卡。

「3 秒内知道有没有出事」是这张面板唯一的目标。

---

## 四、进度条（唯一实现）

### 4.1 三档

| 档 | 高度 | 用在哪 |
|---|---|---|
| 主条 | 8px | 精力、今日出图额度（一屏最多 1 条） |
| 细条 | 4px | 记忆占用、每条 trait 权重 |
| 分段条 | 4px 格 | 离散计数：证据 2/3 |

### 4.2 用宿主的语义色

```
正常   --dsw-alias-brand-primary
警告   --dsw-alias-state-warn-primary
危险   --dsw-alias-state-error-primary
轨道   --dsw-alias-bg-layer-2
文字   --dsw-alias-label-primary / label-secondary
```

**不自定义颜色。** 宿主切深浅色时我们跟着变，不需要写两套。

### 4.3 必须处理的四个边界

| 边界 | 处理 |
|---|---|
| **分母为 0** | 显示「暂无」，不显示 0%，不出 NaN |
| 负值 | 钳到 0 |
| 超上限 | 条钳到 100%，数值文字显示真值并标红 |
| 刷新 | 禁止从 0 重播动画 |

**分母 0 这条是实际会遇到的**：承诺表刚清空时就是 0/0。

### 4.4 不该用进度条的地方

- 布尔开关 → 用开关
- 无上限纯计数（消息总数）→ 数字即可，「接近上限」是假暗示
- 已用颜色表达的状态 → 重复信息
- 小于 5% 的变化 → 数值即可

---

## 五、三态

每个页面必须实现三种状态：

```
loading  骨架屏（灰块 + shimmer），不用「加载中…」文字
empty    一句话 + 一个动作按钮（例：还没画过图，去群里说「画你」）
error    错误码 + 重试 + 复制诊断信息
```

**超时 8 秒转错误态。**

**约束**：三态是每个页面组件的必须分支，阶段 18 自检扫每个页面文件。

---

## 六、TERMS 字典（对齐真实状态机）

`core/traits.js` 的实际取值（实测 L224 白名单）：

```js
status: 'candidate' | 'primary' | 'dropped'
```

**三个值。** 旧文档写的 `tentative/durable/retired/superseded/unsettled` 在本项目里**一个都不存在**。

```js
export const TERMS = {
  candidate: '观察中',
  primary:   '已固化',
  dropped:   '已淘汰',
  onebot:    'QQ 通道',
}
```

### 6.1 为什么不能照抄旧文档

| 旧文档 | 实际 | 结论 |
|---|---|---|
| tentative 试探中 | candidate | 名字不同 |
| durable 已固化 | primary | 名字不同 |
| retired 已退休 | dropped | **语义也不同**：dropped 是衰减淘汰，不是退休 |
| superseded / unsettled | 不存在 | 不写 |
| stale 待复核 | 旧库是人物活跃度，非人格状态 | 不写 |

**教训**：旧文档基于旧库写的，重构后换了名字。不核对就照抄，面板第一天就显示不存在的状态。

### 6.2 约束

- 页面不许出现裸 `candidate` / `primary` / `dropped`
- TERMS 的键必须与 `traits.js` 的实际取值完全一致
- 阶段 17 自检用 `traits.js` 的真实值反向校验 TERMS

---

## 七、数据从哪来

### 7.1 只读查询（已存在）

| 页 | 来源 |
|---|---|
| 心情 | `mood.snapshot()` |
| 性格 | `traits.all()` / `traits.primary()` |
| 人设 | `persona.kernelText()` |
| 经验 | `experience.stats()` |
| 记忆 | `memory.stats()` |
| 承诺 | `promise.all()` |
| 健康 | `mind.health()` |
| 通道 | `registry.listChannels()` |
| 生图 | `loras.merge()` 的报告（draw 内部产出，面板只读结果） |

### 7.2 待补的

| 需要 | 用途 | 难度 |
|---|---|---|
| `dashboardSummary` | 主面板 4 卡一次取齐 | 组合已有查询，不难 |

**不必等后端**：`dashboardSummary` 就是把上面几个查询合成一个 action，现在就能写。

### 7.3 面板不直接读文件

面板只调 `core/` 导出的查询函数。**不许自己 `readFile`**——那会绕过所有约束（scope 隔离、脱敏、衰减）。

---

## 八、阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| 17 | 骨架 + ProgressBar + TERMS + 三态 | 无自定义色；进度条四边界；TERMS 对齐 |
| 18 | 设置页（`settings.section`） | 每个设置项有默认值+说明 |
| 19 | 主面板（`main`）4 卡 | 需 `dashboardSummary` |
| 20 | 危险操作两级确认 | 不可逆要输入「确认」 |
| 21 | 对话区快捷入口（可选） | 「画图」按钮挂 `conversation.input.left` |

### 阶段 17 自检项

```
1  ProgressBar 分母为 0 显示「暂无」，不出 0%/NaN
2  ProgressBar 超上限钳 100% 但文字显示真值
3  ProgressBar 负值钳到 0
4  ProgressBar 三档高度正确（8/4/分段）
5  颜色只用 --dsw-* 变量，源码里无 hex 字面量
6  TERMS 覆盖 candidate/primary/dropped 三个真实状态
7  TERMS 里不出现 traits.js 没有的状态名
8  三态组件齐全（loading/empty/error）
9  不 import channels/
10 不复制旧 panel.html（无旧类名、无旧页签 id）
11 文档提到的每个槽名，在探针里真实存在
```

---

## 九、明确排除

| 项 | 理由 |
|---|---|
| 自己画侧栏 | 会盖掉宿主导航 |
| hash 路由 | 宿主管面板切换 |
| 自定义颜色 token | 切主题会脱节 |
| 复用旧 panel.html 任何代码 | 结构对应已废弃模块 |
| 建没有数据源的页 | 空页比没有更糟 |
| React 化 | 不是目标；Slot + 模块化是终点 |

---

## 十、待确认

| # | 事项 | 我的建议 |
|---|---|---|
| U1 | 主面板要不要单独的侧栏入口 | 要（`main` 注册 key `identity`） |
| U2 | 设置页分组顺序 | 生图 / 对话 / 记忆 / 人设 / 通道 / 危险 |
| U3 | 对话区要不要「画图」快捷按钮 | 可选，第一版先不做 |
