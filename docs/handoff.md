# 交接文档（2026-12-05 00:50 更新）

会话太长开始卡，交接给下一段会话。看完这份就能接着干，不用翻旧记录。

---

## 一、现在在哪

**当前阶段：阶段 0~7 全部完成，八套测试 + 方案自检全绿，连跑两轮不串状态。**

```
D:\AI\DeepSeek Harness Workspace\dsh-qqbot-refine\    ← 生产，跑着的，不许动
D:\AI\DeepSeek Harness Workspace\dsh-identity-v2\     ← 重构工作区，代码在这
C:\Users\Ranmi\.dsh\storages\dsh-identity\            ← 运行数据
```

### 工作区实际状态

```
core/          13 个模块，2941 行（含 weights/persona/mind 等）
core/infra/     6 个基础设施，1073 行
channels/       3 个，410 行（base / fake / qq）
llm/            2 个，348 行（effort / index）
test/harness.js           1141 行，八套验收
docs/refactor-plan-v9.md  2407 行，方案本体
docs/check-plan.cjs       16 项自检
```

git：`master`，最新 `73ede42`，工作区干净。

**下一件事不是继续写阶段，是接真实部署**（见第五节）。

---

## 二、方案在哪、怎么验

```bash
cd "D:\AI\DeepSeek Harness Workspace\dsh-identity-v2"
node docs/check-plan.cjs          # 16 项，必须全绿才算方案没坏
node test/harness.js --smoke      # 基础设施
node test/harness.js --stage1     # 情绪
node test/harness.js --stage2     # 记忆
node test/harness.js --stage3     # 性格
node test/harness.js --stage4     # 承诺
node test/harness.js --stage5     # 体验/意图/回复
node test/harness.js --stage6     # QQ 通道
node test/harness.js --stage7     # 模型层
```

**改任何东西之后跑这套。** 它们抓过十几次真问题，不是摆设。
八套必须能**连跑**——taskguard 与写队列是进程级单例，早年出现过「单独跑通、连跑挂」。

### 方案骨架（2407 行，11 章）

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

**阶段 0~26 全部做完。管道通了，水也通了，界面能看也能改。**

### 已经能跑通的

```
mind.handle(event) → reply 全程通了
情绪七维 + 衰减 + 关键词打分
记忆 scope 分域（group:/dm:/web:）+ 衰减淘汰
性格三级状态机（先判后夹）
承诺三要素硬约束（谁/什么/什么时候都必填）
体验窗口 / 意图判定 / 出口三维处理
QQ 通道协议层（parseRaw / inbound / outbound）
QQ 连接层（真 WebSocket 连 NapCat，断线重连、backlog、echo 确认）
模型层（effort 四档 + 超时不冒充沉默）
模型真实通道（宿主 llm.stream → 分片拼装 → 失败分类 → quota 不重试）
bootstrap（四个 tick 全接上 + 连接 + 数据源 + scheduler 启停）
忙闲守卫（打游戏/全屏时不做重任务，PowerShell 探测，真机验过）
配置迁移（旧 settings.json → 新 config.json，备份 + 密钥不打印 + CLI 入口）
生图整条链（角色锁定 → 提示词 → 工作流注入 → 排队 → ComfyUI → 取文件）
生图真机出图（27s / 3.8MB，两条 LoRA 都进工作流）
生图失败诊断（11 类原因 + 怎么改，认不出就说不知道）
图片发送（OneBot 消息段数组，不是把 base64 塞进文本）
UI 骨架（TERMS / ProgressBar 三档四边界 / 三态 + 8 秒超时）
UI 挂载（sidebar.panellist + main + settings.section，同一个 id）
面板聚合（dashboardSummary，五项一次取齐，单点挂不影响别的）
危险操作两级确认（不可逆要打「确认」，且不预填）
危险操作执行器（六个动作都真做，返回做了几件，进审计）
设置页表单（24 个字段，schema 一处定义，服务端二次校验）
插件入口（name / inject / apply）+ 三条 HTTP 路由
```

### 插件入口与 UI 这一段的关键决定（别改回去）

```
1  v2 之前根本没有 index.js：main 指向 core/mind.js，而它只导出
   handle/health，没有 name/inject/apply —— 插件压根不会被加载。
   「面板读不到数据」的根因在这儿，不是少挂一个字段。
2  数据走 HTTP 路由，不走 window 全局。
   插件在另一个进程里，够不着浏览器 window —— 那个接口是凭空发明的。
   /identity-data（GET 面板）、/identity-danger（POST 危险操作）、
   /identity-settings（GET/PUT 设置）。
3  dashboardSummary 自己炸了回 200 + ok:false + 原因，不打 500。
4  危险操作没有执行器时必须 ok:false。假装成功比拒绝更坏。
5  apply 里任何异常都不往外抛 —— 抛了主人连侧栏图标都看不到。
6  路径必须客户端服务端一致，且要有断言守着。
7  设置项 schema 一处定义：同时喂服务端校验、服务端读取、客户端渲染。
   每个字段必须有说明；密钥读出去一律遮住；服务端再校验一次。
8  危险操作「做了几件」必须返回，不许只说「已执行」。
```

### 审计事件表是白名单，漏登记就静默丢

```
这轮踩了两次：danger.* 和 settings.* 没登记进 REGISTERED_EVENTS，
audit() 直接返回 not_allowed，什么都不写 —— 表现是「操作做了但查不到」。
新增任何 audit() 调用点，必须同时往 core/infra/audit.js 加一行。
已有断言守着（stage25 / stage26 都有「已登记」检查）。
```

### 装成一个有左侧入口的插件需要三段，缺一段就少一块（2026-12-05 补的漏）

```
① cordis.patch.yml（包根）+ package.json 的 dsh.bundle.patch
   → 宿主把 main (index.js) 插进 loader，apply() 才会被调用
   没有它：apply 不跑 → 三条路由不挂 → 面板空；client 也不加载 → 左侧没入口
   不是「少个图标」，是整条链断在第一步，而且不报错。
② package.json 的 dsh.client { platform:'web', immediately:true, inject:[runtime, ui-slots] }
   → web 端加载 ./client.js 作为浏览器半边
③ client.js 里注册 sidebar.panellist + main + settings.section（共用 PANEL_ID）

package.json 的 files 必须同时包含 index.js 和 cordis.patch.yml，
否则 npm 装出来还是缺。stage24 有 13 条断言守着这三点。

安装注意：v2 的 dsh.id 也是 dsh-identity，与已装的 v1.10.6 撞 id。
要先卸旧的（或改 id），不能并存。
```

### 模型通道这一段的关键决定（别改回去）

```
1  messages[].content 必须是 ContentBlock[]，传字符串模型回空、不报错
2  finish.reason 是对象，只认 reason.kind + reason.failure.code
   直接 String() 得到 [object Object]，busy 重试与 effort 校验全静默失效
3  空正文 + finish=max-tokens = 思考吃光预算，翻倍重来，不占重试名额
4  余额不足（ACCOUNT_QUOTA）不重试 —— 重试也是白花
5  UNSUPPORTED_REASONING_EFFORT 时删字段再来，也不占名额
6  effort 枚举只认 effort.js 的 EFFORTS，不许在本层另立白名单
   旧库那张表四个里错两个（none/medium/minimal 宿主都不认，还漏了 max）
7  不发 temperature：思考模式下宿主明确「设了不生效」，传了是空转
8  通道的失败码必须原样带回 generate —— 压成 empty 等于把
   「余额不足」说成「她不想说话」
```

### 生图这一段的关键决定（别改回去）

```
1  工作流按 class_type 认节点，不按节点 ID
   旧库 JSON 是界面导出的，ID 一变替换就静默失配 → 画错人。
2  正负提示词顺着采样器的 positive/negative 连线找，不猜
3  模板里没有 LoRA 节点时自己插标准 LoraLoader
   rgthree 的 Power Lora Loader 是动态节点，凭空写 lora_1 是猜内部结构，
   猜错不报错只是不生效 —— 比报错难受得多。
4  插 LoRA 时必须连槽位一起比（id:slot），只比 id 会把 checkpoint 的
   vae:["1",2] 也接到 LoRA 上，ComfyUI 报类型不匹配还指不回这里。
5  排队前问一次 ComfyUI 的 /queue
   本地计数看不见别人在界面里出的图，也看不见上次超时中断的残留。
   /queue 挂了默认放行（fail-open），不能让端点故障把生图整个停摆。
6  私聊额度独立（perUserPerDayDm，默认 50 比群的 20 宽）
   群额度用光不该连带私聊；私聊也不吃「每群每小时」那条。
7  中文直通，不翻译（H1/H2）
   Krea2 的文本端是 Qwen3-VL，原生中文。旧库 translate.js 三道兜底
   最后都退回中文，那道工序白做。英文只补三处：触发词 / 景别 / 负面。
```

### UI 这一段的关键决定（别改回去）

```
1  不嵌 iframe。旧版 client.js 只做两件事：注册侧栏图标 +
   iframe 加载 /qqbot-refine（247 KB panel.html）。界面其实是旧 HTML。
   v2 直接渲染 React —— 旧页面字段跟 v2 模块已经对不上。
2  sidebar.panellist 是入口，main 是内容，两者 key/id 必须一致。
   只注册一个 = 空壳或无入口。
3  颜色只用 --dsw-alias-*。宿主切深浅主题时跟着变，不写两套。
4  主面板只读，能改的都在设置页。主面板是随手瞄一眼的地方。
5  取不到显示「取不到」，不显示 0。把 null 当 0 会让人以为「真的没有」。
   精力尤其：0 是合法值（真的没电），null 才是取不到。
6  确认输入框不预填。预填等于把两步变一步，手滑照样删。
```

### 还没做的（按优先级）

```
1  从 dsh-qqbot-refine 迁真业务    绑定白名单/语音/画图队列仍在旧库
2  QQ 指令层                       qq-commands.js 77KB 一行没动
3  QQ 真机发图验证                 只验了帧形状，没连 NapCat 实测
```

（阶段 21 llm 真实通道、22 生图诊断、23 迁移 CLI、24 插件入口 + 面板通道、
25 危险操作执行器、26 设置页表单，都做完了，见下。）


### 接手前必须先确认的

```bash
cd "D:\AI\DeepSeek Harness Workspace\dsh-identity-v2"
for s in --smoke --stage1 --stage2 --stage3 --stage4 --stage5 --stage6 \
         --stage7 --stage8 --stage9 --stage10 --stage11 --stage12 \
         --stage13 --stage14 --stage15 --stage17 --stage18 --stage19 --stage20 \
         --stage21 --stage22 --stage23 --stage24 --stage25 --stage26; do
  node test/harness.js $s
done
node docs/check-plan.cjs
node docs/check-draw-plan.cjs
node docs/check-ui-plan.cjs
```

**二十六套必须连跑三轮都全绿**再动手（2026-12-05 实测已连跑全绿）。
注意 stage16 不存在：16 的内容并进了 15（LoRA 合并 + 发图），编号跳了。

taskguard 与写队列是进程级单例，早年反复出现「单独跑通、连跑挂」，
根因是 fire-and-forget 的写盘晚于 reset 落盘，把已清的状态又写回来。
现在 `resetGuard` 先 `await chain` 再写空状态，这个顺序不能改。

---

## 六、给下一段的硬约束

- **不要问要不要继续，直接干。** 主人已经说了很多遍。
- **不要给选项。** 能自己判断就判断完直接说结论。
- **不要把「方案写了」当「代码跑过」。** 这是第 5 条明令禁止。
- **不要在 core/ 里 import channels/ 或 sources/。** 测试守着。
- **不要动生产仓库。** 它是退路。
- **每人每句都有说话人**，别把不同人话合并。
- 主人烦反复确认、烦复读、烦助理腔。

### 这八阶段攒下的五条实战教训（都是真踩的）

1. **静默丢字段比报错难查十倍。** `mentionsMe` 在 feed → toEvent → makeEvent 三层里
   各丢一次，表现是「明明 @ 了却不回」；`path` 被当成内容写过一次，记忆一次没存进去。
   宁可显式拒绝未知字段，也别默默吞掉。

2. **写队列的约定必须写死。** producer 返回值到底是「内容」还是「已写完」——
   猜了两次都猜错，同一个 bug 换了两副面孔。

3. **超时和空回复是两回事。** 混成一种，上层就会把故障当成她冷淡。

4. **枚举以宿主为准，不以方案为准。** 方案写的 `medium` 宿主根本不认，
   传进去被静默忽略，表现成「设了没用」。

5. **测试会随着阶段推进变得错误。** 「任何消息都该有回复」在意图层上线后就错了。
   加硬信号辅助（mustReply），并把进度常量（IMPLEMENTED）跟实现同步——
   否则红的是断言，不是代码。

### 一组必须一起跑的命令

```bash
for s in --smoke --stage1 --stage2 --stage3 --stage4 --stage5 --stage6 --stage7; do
  node test/harness.js $s
done
node docs/check-plan.cjs
```

taskguard 与写队列是**进程级单例**，早出现过「单独跑通、连跑挂」。
每套测试开头必须 resetGuard + resetQueue。连跑两轮都绿才算真绿。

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
