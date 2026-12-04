# 生图重构方案（阶段 13~16）

> 这份文档是**可执行方案**，配套检查脚本 `docs/check-draw-plan.cjs`。
> 检查脚本会抓出方案里的自相矛盾、悬空引用、缺失定义。跑不过就不许开工。

---

## 零、硬约束（不许违反，违反即失败）

这五条是需求的底线。任何设计如果违反其中一条，必须改设计，不许改约束。

| # | 约束 | 来源 | 为什么是硬的 |
|---|---|---|---|
| H1 | **生图全链不依赖 LLM** | 用户明确要求「没余额也能画」 | 有余额和没余额必须走同一条路，否则同一条命令出两种结果 |
| H2 | **不把中文翻译成英文** | Qwen3-VL 原生中文 | 多一道翻译多一次失真；旧库翻译 prompt 自相矛盾（「保留全部细节」+「写成逗号短语」） |
| H3 | **超限时丢弃，不压缩** | 旧库静默等比压缩的教训 | 压缩后「每个都不对劲」且无法归因；丢弃能说清丢了什么 |
| H4 | **每处失败必须能说清 stage + cause** | 旧库 7 处静默失败 | 「画得不对」查不到原因是最贵的成本 |
| H5 | **core/ 与 capability/ 不许 import channels/ 或 sources/ 之外的通道** | 阶段 6 起的架构约束 | 绑死通道会让换通道等于重写 |

---

## 一、旧库问题清单（本方案要解决的）

### 1.1 致命（出废图或假成功）

| # | 问题 | 位置 | 后果 | 本方案对策 |
|---|---|---|---|---|
| D1 | 双段种子设两遍，KSamplerAdvanced 与 KSampler 各拿不同值 | `draw.js:1050-1062` | 日志 seed 与首段不一致，**复现不了图** | 全链单 seed（§3.2） |
| D2 | `anyKeys[anyKeys.length-1]` 兜底把 PreviewImage 当成品 | `draw.js:1200` | 提前退出轮询，**拿到半成品草图** | 只认 SaveImage（§3.3） |
| D3 | 超时只返回错误，不调 `/interrupt` | `draw.js:1204` | ComfyUI 任务残留，**越堆越多** | 超时必 interrupt + deleteQueued（已实现） |
| D4 | `findNode(wf,'KSampler')` 找不到 KSamplerAdvanced | `draw.js:407` | 双段模板下**画风采样参数全失效** | 按 class_type 集合找（§3.4） |
| D5 | `mergeLoras` 超总强度时等比压缩且不记录 | `draw.js:765-768` | 面板 0.8 被压成 0.4，**查不到原因** | 丢低优先级，全程记录（H3） |

### 1.2 严重（画错但不报）

| # | 问题 | 位置 | 后果 | 本方案对策 |
|---|---|---|---|---|
| S1 | 三层 LoRA 注入机制各自分流 | `draw.js:1078/1101/1114` | 换模板就换一套 LoRA | 单一合并入口（§4） |
| S2 | `isSlider = |strength|>1.5` 靠猜 | `draw.js:762` | Detailer 1.75 逃过配额，**总账失真** | 显式声明滑块（§4.3） |
| S3 | `dropRealisticLoras` 只在画风含 anime 时生效 | `draw.js:740` | V1/V2 可能同时挂 | 同名族去重（§4.4） |
| S4 | `REALISTIC_ONLY_LORA` 未转义点，Krea2 是 Krea2V2 前缀 | `draw.js:735` | 一处认 V2 一处不认，**三种口径** | 用完整文件名精确匹配（§4.4） |
| S5 | lora-notes 有 5 条架构缺失 | `lora-notes.json` | 跳过校验直接放行，挂错架构静默不生效 | arch 缺失即标记并报出（§4.2） |
| S6 | 全身像负面词用 `/(worst|lowres)/` 找节点 | `draw.js:1147` | krea2 负面是空字符串，**全线失效** | 顺着采样器连线找（已实现） |
| S7 | 所有 CLIPTextEncode 无条件接同一 clip | `draw.js:471-473` | 多编码器模板会接错 | 按 id:slot 精确匹配（已实现） |

### 1.3 设计问题（方向错）

| # | 问题 | 为什么错 | 本方案对策 |
|---|---|---|---|
| X1 | `styleGate` 没风格就不画 | 用户说「画只猫」该直接画 | 不拦，先画一张（§2.1） |
| X2 | `#去噪 0.5` 这类命令 | 把内部参数推给用户记 | 不暴露内部命令（§2.2） |
| X3 | `pending` 草稿 + 等「画吧」 | 多一轮交互，群里很拖 | 不设确认环节（§2.3） |
| X4 | `translate.js` 中文翻译 | 三道兜底都退回中文，白白多一步 | 完全不翻（H2） |

---

## 二、被明确丢弃的旧设计

### 2.1 `styleGate`（没风格不画）

旧库 `draw.js:832`：
```js
if (gate.block) return { code: 'need_style', error: '没说用哪种风格，先问一句再画' }
```

**丢弃理由**：用户说「画只猫」，应当直接画。反问「你要什么风格」把选择的负担推给了用户。
**替代**：直接画默认风格，出图后再说「要不要换成水彩？」

### 2.2 内部参数命令（旧库形如 井号+参数名）

旧库让用户记「井号 去噪 0.55」「井号 张数 1」这类命令。

**丢弃理由**：要求用户知道 denoise 是什么。用户说「这张有点糊」，应该是她自己判断该调什么。
**替代**：用户说人话，内部映射到参数。

**约束**：配置与命令解析层都不许出现这类命令语法。阶段 14 自检里扫源码验证。

### 2.3 草稿确认（`pending` / `parseConfirm`）

**丢弃理由**：`putPending` → 等用户说「画吧」→ 才出图。群里闲聊时这个延迟很难受。
**替代**：直接出图，不满意再改。

---

## 三、保留并重做的旧设计

### 3.1 `diagnose`（报错转人话）

旧库 `draw.js:241` 最有价值的设计，返回 `{cause, fix, auto}`。

**本方案的增强**：不只给原因和修法，还要带上**当次实际生效的参数快照**（seed / loras / 尺寸 / 采样器），这样出问题时那一张图的全部输入都在手上。

### 3.2 全链单 seed

一条命令只产生一个 seed，贯穿首段、精修段、放大段。

**与旧库的区别**：旧库 `draw.js:1054` 和 `1061` 各算一次，后者覆盖前者的 `seedUsed`。
**返回里必须带 seed**，用户能复现同一张图。

### 3.3 只认 SaveImage

`capability/comfy.js` 的 `collectOutputFiles` 只从 `class_type` 含 `Save` 的节点取输出。

**PreviewImage 一律不算结果**，因为它写盘早于 SaveImage，会提前结束轮询。

### 3.4 按 class_type 集合找节点

`findNode(wf, 'KSampler')` 找不到 `KSamplerAdvanced`。
改成 `SAMPLER_TYPES = ['KSampler', 'KSamplerAdvanced', 'SamplerCustom']` 取全部。

---

## 四、LoRA 统一合并器（`capability/loras.js`）

### 4.1 五个来源与优先级

| 优先级 | 来源 | 说明 |
|---|---|---|
| 1 | `character` | 角色 LoRA，最高，不许被覆盖 |
| 2 | `explicit` | 用户显式点名 |
| 3 | `style` | 画风自带 |
| 4 | `panel` | 面板默认 |
| 5 | `body` | 身体词自动补 |

### 4.2 处理链（顺序固定）

```
① 架构过滤     arch 不符 → drop（记原因）
                arch 缺失 → keep 但标 arch-unknown，必须报出来（不许静默）
② 同名去重     同名多来源 → 保留高优先级，其余 drop 并记录被谁覆盖
③ 同族去重     同族（如 RealisticSnapshotKrea2 与 V2）→ 只留配置指定的那个
④ 滑块豁免     由 cfg.draw.loras.sliders 显式声明，不靠 |strength| 猜
⑤ 配额         超条数或超总强度 → 按优先级从低到高**丢弃**（不压缩）
⑥ 输出         { keep, drop:[{name,why}], compressed:false }
```

### 4.3 滑块必须显式声明

旧库靠 `Math.abs(strength) > 1.5` 猜，导致 `Detailer-KREA2`(1.75) 被当成滑块逃过配额。

**本方案**：`cfg.draw.loras.sliders` 是显式文件名数组，没在里面的就是普通 LoRA，一律计入配额。

### 4.4 同族去重不能靠前缀正则

旧库两处正则口径不一致（一处转义点、一处没转义），导致 V1 和 V2 判断结果相反。

**本方案**：`cfg.draw.loras.families` 声明族与代表：

```js
families: {
  RealisticSnapshot: ['RealisticSnapshotKrea2V2.safetensors'],  // 只留 V2
}
```

匹配用**完整文件名精确相等**，不做前缀匹配。

---

## 五、中文直通（`capability/prompt.js`）

### 5.1 提示词形状

```
[景别词(英文，可选)] + 中文原句 + [(触发词:权重)] + [质量词(英文，可选)]
```

举例：
```
输入：画鲸鱼娘在雪地里回头笑，半身
输出：half body shot, 鲸鱼娘在雪地里回头笑, (deepseek:1.0)
```

### 5.2 三条规则

| 规则 | 说明 |
|---|---|
| 中文原句不改 | 一个字都不许动，除非剥指令词 |
| 景别英文只在识别出时补 | 认不出就不补，不许乱加 |
| 触发词跟在中文后面 | 旧库放在最前面会挤掉用户描述 |

### 5.3 景别词表（唯一的规则表）

| 中文 | 英文 |
|---|---|
| 全身 / 立绘 | full body shot |
| 半身 / 上半身 | half body shot |
| 特写 / 大头 | close-up |
| 头像 | portrait |

**就这四类。** 不做动作词表、不做场景词表 —— Qwen 懂中文，手写词表会漏会误伤。

### 5.4 指令词剥离

```
「画一张鲸鱼娘在雪地里」 → 「鲸鱼娘在雪地里」
「帮我画个」             → 「」
```

只剥开头的祈使句，不动句子中间的内容。

---

## 六、意图判定（`core/intent.js`）

### 6.1 规则优先

```
^(画|绘制|来张|来一张|生成|出图)         → 是
画(你|我|她|个|一只|一张)                → 是
(来|整)一?[张个幅]                       → 是
^画吧$|^开画$                             → 是
其余                                      → 否
```

### 6.2 必须排除的两类

| 类型 | 例子 | 处理 |
|---|---|---|
| 疑问 | 「你能不能画啊」「画得出来吗」 | 不算请求 |
| 评价 | 「画得真好」「这画不错」 | 不算请求 |

**这两类占误判的绝大多数**，必须在自检里覆盖。

### 6.3 模型是可选增强，不是必需

没有 LLM 时规则能覆盖常见说法。
有 LLM 时只用来判断「这句话是不是在指代上文」（如「就那个再来一张」）。

**不是替换规则，是在规则判不出时兜底。**

---

## 七、接线（`core/mind.js`）

### 7.1 流程

```
handle(event):
  ① intent.isDrawRequest(ev.text)
  ② 否 → 走原聊天路径
  ③ 是 → draw({ text, cfg, scene, userKey, groupKey })
  ④ 成功 → 回复带图
  ⑤ 失败 → 按 stage 给出具体原因
```

### 7.2 失败回复对照表

| stage | code | 回复 |
|---|---|---|
| input | - | 「想画什么？」 |
| gate | - | 「生图关着」 |
| workflow | not_configured | 「没配工作流」（配置问题，需报给主人） |
| client | not_configured | 「ComfyUI 没连上」 |
| queue | busy / busy-deferred | 「现在在忙（原因），等会画」 |
| queue | per-user / per-group | 「额度用完了」 |
| queue | queue-full | 「排队的人太多」 |
| comfy | 各种 | 「出图失败：<diagnose 结果>」 |
| run | error | 「出图时出错了：<原始信息>」（排队层抛异常，非 ComfyUI 返回） |

**`run` 与 `comfy` 的区别**：`comfy` 是 ComfyUI 明确返回失败；`run` 是排队层自己抛了异常（比如 `client.run` 实现有 bug）。两者排查方向不同，不能混。

### 7.3 不绑通道的验收

`capability/` 下所有模块都不许 import `channels/`。
验收方式：阶段 15 自检里扫源码，`capability/draw.js`、`capability/loras.js`、`capability/prompt.js` 三者静态 import 列表里不许出现 `../channels/`。

---

## 八、配置（`core/infra/config.js`）

```js
draw: {
  enabled: true,
  dmEnabled: true,
  serviceUrl: 'http://127.0.0.1:8188',
  workflowFile: 'krea2_hires.json',
  arch: 'krea2',
  baseModel: 'Krea2RedMix3.0-ComfyUI-nvfp4.safetensors',
  animeBaseModel: 'krea2_turbo_anime_fp8_e4m3.safetensors',

  character: {
    lora: 'aigirls_krea2 V1.safetensors',
    trigger: 'deepseek',
    strength: 1.0,
    variants: 3,
  },

  loras: {
    max: 4,
    maxTotal: 3,
    sliders: [],
    families: { RealisticSnapshot: ['RealisticSnapshotKrea2V2.safetensors'] },
    defaults: [{ name: 'RealisticSnapshotKrea2V2.safetensors', strength: 0.4 }],
    nsfw: [],
  },

  quality: ['masterpiece', 'best quality'],
  negative: ['worst quality', 'low quality', 'bad anatomy', 'extra limbs', 'text', 'watermark'],
  timeoutMs: 480000,

  queue: {
    concurrency: 1,
    maxPending: 10,
    perUserPerDay: 20,
    perUserPerDayDm: 50,
    perGroupPerHour: 20,
    onBusy: 'defer',
    maxRemoteBusy: 1,
    remoteFailMode: 'fail-open',
  },
}
```

**说明**：`maxTotal: 3` 是按显存算的 —— 16 GB 减去 nvfp4 底模 7.15 GB、CLIP 约 4 GB、VAE 约 0.3 GB，剩约 4.5 GB 给 LoRA；V2 一个 1.49 GB、角色 LoRA 671 MB，加起来约 2.2 GB，`maxTotal: 3` 留了余量又不浪费。

> `maxTotal` 的单位是「强度之和」，不是 GB。这里用 3 是因为：总强度超过 3 时 LoRA 之间会互相压制，画面开始糊。旧库默认 12 是纯按条数凑的，没有实测依据。

**不绑通道（H5）**：`capability/` 下所有模块的静态 import 里都不许出现 `../channels/`；阶段 15 自检第 6 条会扫源码验证，不用人肉检查。

---

## 九、阶段与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| 13 | `prompt.js` 中文直通 | 「画一张xxx」剥成「xxx」；中文原句一字不少；不调 LLM |
| 14 | `loras.js` 合并器 | 超限丢低优先级；滑块显式声明；同族去重 |
| 15 | `intent.js` + `mind.js` 接线 | 「画你」→ 出图；「你能画吗」→ 不画 |
| 16 | 配置填充 + 真机验证 | 真出一张图 |

### 阶段 13 自检项

```
1  中文原句完整，一个字不少
2  「画一张xxx」剥成「xxx」
3  「半身」补出 half body shot
4  认不出景别时不加任何英文
5  触发词在中文后面，不在前面
6  传入假 LLM，验证从未被调用（H1）
7  不 import translate 模块（H2）
```

### 阶段 14 自检项

```
1  同名多来源 → 保留高优先级
2  超总强度 → 丢弃最低优先级，不压缩（H3）
3  compressed 字段恒为 false（H3 的落点）
4  滑块由配置声明，不靠 |strength| 猜
5  同族只留代表（V1 被 V2 覆盖）
6  arch 缺失 → 标记 arch-unknown，必须出现在 drop 或 warn 里
7  每条 drop 都带 why
8  源码里不出现井号命令语法（X2 未被复活）
```

### 阶段 15 自检项

```
1  「画你」判成请求
2  「你能画吗」判成疑问，不画
3  「画得真好」判成评价，不画
4  判不出时的行为明确（不崩、不乱画）
5  draw 失败时回复按 stage 对照表
6  capability/ 下三个模块静态 import 里不出现 ../channels/（H5）
```

---

## 十、本轮不做（明确排除）

| 项 | 为什么推后 |
|---|---|
| 画风关键词 → LoRA 自动挂 | 词表需主人定；做不好会让链路难排查 |
| 图生图 | 要处理上传图片，另一摊 |
| NSFW 开关 | 独立开关，不影响主链 |
| cos LoRA（阿哈） | 触发词未知，需先验 |
| LoRA 强度自动调优 | 需真图对照 |

---

## 十一、待主人确认

| # | 事项 | 我的建议 | 状态 |
|---|---|---|---|
| C1 | `workflowFile` 用哪张 | `krea2_hires.json`（双段，质量比单段好） | 待确认 |
| C2 | V2 强度 | 0.4（大模型压强度；旧模板原版 0.65） | 待确认 |
| C3 | `maxTotal` | 3（按 16 GB 显存推算） | 待确认 |
| C4 | cos LoRA 触发词 | 未知 | 待确认 |
