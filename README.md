# dsh-identity v2

大肥鱼的重构版本。**core/ 不认识任何通道，channels/ 只做翻译。**

方案：[`docs/refactor-plan-v9.md`](docs/refactor-plan-v9.md)
自检：`node docs/check-plan.cjs`

---

## 现在是什么状态

**阶段 0 已完成**（骨架 + 七个基础设施 + 事件链路）。
阶段 1~7 未开始；四个业务模块（情绪 / 记忆 / 人格 / 承诺）目前是 **stub**，这是设计允许的。

```
node test/harness.js          单元自检（4 项）
node test/harness.js --smoke  阶段 0 验收（22 项）
node docs/check-plan.cjs      方案自检（16 项）
```

---

## 分层

```
channels/  +  sources/     薄：外部 ⇄ 统一事件
        ↕  Event / Reply
core/                      厚：事件·意图·情绪·记忆·人格·承诺·回复
        ↕
capability/                她自己有的：画图·看图·语音·媒体（断网也能跑）
        ↕
llm/                       统一调用·思考分档·重试·流式
```

**铁律**：`core/` 绝不 import `channels/` 或 `sources/`。测试守着这一条。

---

## 目录

```
core/
  mind.js        入口：handle(event) → Reply | null
  event.js       Event / Reply 模型 + 校验
  registry.js    三个注册表（通道 / 数据源 / 能力）
  persona.js     人设底座（KERNEL + 场景 + 硬底线）+ 组装注入
  infra/
    store.js       读写 + version + 损坏兜底
    config.js      配置 + mtime 热加载
    writequeue.js  按路径串行 + 原子写
    audit.js       审计落盘 + 保留 + eventClass
    redact.js      三类脱敏（凭据 / 路径 / 私聊）
    scheduler.js   定时任务集中表 + catchUp + 可拨表     ← 新写
    taskguard.js   幂等 + 租约 + 退避熔断 + 预算闸       ← 旧 scheduler.js 改名搬来
channels/
  base.js        通道接口约定（无实现）
  fake.js        测试用假通道
test/
  harness.js     假通道 + mock 模型 + 临时数据目录 + 可拨时钟
```

**七个基础设施**，不是六个：`scheduler` 和 `taskguard` 是两件事，不能合并。

- `scheduler` 决定 **什么时候跑**
- `taskguard` 决定 **这次能不能跑**

---

## 三个必须知道的口径

### scope 分域键

```
group:<群号>   群聊
dm:<用户号>    私聊
web:<会话id>   web
```

由**通道适配器算好再交上来**，核心不自己拼。缺失直接报错，不许进核心——
宁可丢这条，也不要它污染别的域。

### 三个名字别混

| 概念 | 取值 | 用途 |
|---|---|---|
| `channel` | `qq-group` `qq-dm` `web` | 通道标识 |
| `scope` | `group:X` `dm:X` `web:X` | **分域键**，记忆隔离用 |
| `scene` | `group` `c2c` `web` | **人设语气**，由 scope 前缀推出 |

### 审计必须带 eventClass

```
state-change  状态真变了（trait 升降、承诺兑现、记忆推翻）→ 控制台时间轴显示
decision      判断过程（接不接、为什么）                  → 折叠
noise         心跳、tick 成功、缓存命中                     → 只进日志
```

**缺了拒写。** 审计是 append-only，事后补字段等于历史日志全无分类。

---

## 人设底线永不截断

旧库的 `composeIdentity` 有三处硬伤，这里都改掉了：

| 旧库 | 现在 |
|---|---|
| `traitsMax` 参数传了但不读，人格从没进过身份段 | `traits.durable` 常驻、`tentative` 挑几条注入 |
| 预算 900 字就丢底线 | 底线段先扣，不参与截断；实测 200 字仍完整 |
| 按顺序从头填，填不下就断 | 砍的顺序固定：情绪 → 生长 → 内核举例，底线永不砍 |

---

## 配置

数据目录：`~/.dsh/storages/dsh-identity-v2`
可用 `IDENTITY_V2_DATA` 覆盖（测试用）。

`<data>/config.json` 带 mtime 热加载，改完不用重启。
所有默认值都在 [`core/infra/config.js`](core/infra/config.js) 的 `DEFAULTS` 里 —— 那就是文档，不许散落代码里。

思考强度只有四档：**off / low / high / max**（宿主真实枚举，没有 medium、没有 minimal）。

---

## 加东西的步骤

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
```

---

## 交接

当前状态、下一步、硬约束见 [`docs/handoff.md`](docs/handoff.md)。
