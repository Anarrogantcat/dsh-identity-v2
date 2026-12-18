# P2 编辑与修复验收记录（2026-12-19）

## 结论

**P2 出口通过**：8 个矩阵项全部有专用命令、真实输入、真实输出、历史记录与对比/数值证据；全量 `npm test` 168/168 通过；帮助卡/面板提示已同步。尚未提交、未部署。

## 实现

- 新增 `capability/drawEdit.js`：
  - 指令类：换装、换背景、换天气、消除、修手、修脸、修丝袜、重打光、老图修复，复用 `draw(branch='edit')` 的 Qwen 编辑主链（faceLock 按能力开关，修脸/重打光/老图修复关闭，避免贴回旧脸）。
  - 专用工作流：局部重绘（Qwen GH mask + `ImageCompositeMasked` 回贴原像素）、扩图（`ImagePadForOutpaint` + Qwen GH mask + 回贴）、抠图（`RMBG-2.0` → RGBA）。
  - 所有专用工作流走 `getQueue({cfg}).submit()` 共享队列、`createClient()`、`saveDrawing()` 和 `recordDraw()`，未绕过统一队列/落盘/历史。
  - 输入只用 `type:'image'` 媒体；局部重绘/扩图/抠图缺图、缺 mask、mask 尺寸不符、比例非法都会明确失败。
- `capability/builtin.js` 注册 12 个 P2 命令（单张 15 分钟超时）；`core/commands.js` 增补 COMMANDS / HELP_CARDS 映射，dispatch 只走能力注册表。
- 帮助：`docs/help/draw-help.html` 增补 12 个命令的用法、mask/扩图/抠图约束；`assets/help/draw-help.png` 重新渲染为 900×3100；`client.js` 概览卡增加编辑修复提示。
- 测试：新增 `test/draw-edit.test.mjs` 4 条（扩图规划、inpaint/outpaint/cutout 工作流接线、命令/注册表与缺图报错）。

## 真机输入

- 原图：`.tmp/p2/source.png`（512×768，蓝发女孩窗边看书）。
- 老图：`.tmp/p0/input/aged-photo.png`（由原图人工泛黄/低对比/划痕）。
- 局部重绘 mask：`.tmp/p0/input/inpaint-mask.png`（书区域 512×768）。
- 消除：`.tmp/p2/watermark-source.png`（原图叠加红色 WATERMARK 文字）+ `.tmp/p2/watermark-mask.png`。
- 受损修复样张：`.tmp/p2/defect-hand.png` / `mask-hand.png`；`defect-face.png` / `mask-face.png`；`defect-stockings.png` / `mask-stockings.png`。
- 丝袜源：`.tmp/p2/stockings-source.png`（P0 线稿上色真机输出，穿白色长袜）。

## 逐项真机结果

| 项 | 命令与参数 | 输出/实测 | 证据 |
|---:|---|---|---|
| 7 | `#换装 一件宽松的米白色高领针织衫，纹理细腻` | 7.286s；`D:\AI\大肥鱼\私聊-2\draw-1797627802515-1.png`；蓝冬装→米白针织衫，脸/发型/坐姿保持 | `instruction-results.json`、`contact-edit-1.png` |
| 8 | `#换背景 阳光明媚的海边沙滩…`；`#换天气 窗外大雪纷飞的冬夜…` | 5.505s / 5.575s；`draw-1797627809267-1.png` / `draw-1797627814875-1.png`；海滩/雪夜自然，主体保持 | 同上 |
| 9 | `#局部重绘 把遮罩里打开的书本变成一本合上的金色魔法书…` + 2 图 | 5.037s；`draw-1797627858959-1.png`；512×768；mask 外 1,059,327 像素 max diff **0**，mask 内 MAE 18.69 | `workflow-results.json`、`acceptance-metrics.json`、`contact-workflows.png` |
| 10 | `#消除 左上角窗户上的 WATERMARK 水印文字…` + 2 图 | 5.192s；`draw-1797628016430-1.png`；水印消失、窗景恢复；mask 外 1,140,555 像素 max diff **0**，与干净原图同样 0 diff | `instruction-results.json`、`contact-remove-watermark.png`、`acceptance-metrics.json` |
| 11 | `#修手 去掉手部的糊块和深色划痕…` + 受损图/mask；`#修脸 …`；`#修丝袜 …` | 各 ~5.0s；输出 `draw-1797628048561-1.png` / `draw-1797628053564-1.png` / `draw-1797628058575-1.png`；三例 mask 外 max diff **0**；受损→修复对比肉眼明显 | `repair-results.json`、`contact-repairs.png`、`acceptance-metrics.json` |
| 12 | `#扩图 16:9 延续左侧窗景…`；`#扩图 16:10 延续窗框…` | 15.170s / 11.676s；`draw-1797627948112-1.png`（1376×768）/ `draw-1797627959788-1.png`（1248×768）；原区内部（距边 32px 以上）max diff **0**；接缝 32px 羽化带外自然延伸；白像素占比 0.36%/0.41% | `workflow-results.json`、`contact-outpaint2.png`、`acceptance-metrics.json` |
| 13 | `#抠图` + 原图 | 3.754s；`draw-1797627887236-1.png`；512×768 RGBA，alpha 0–255；透明 37.61%/全不透明 11.94%/半透明边 50.45% | `workflow-results.json`、`contact-workflows.png`、`acceptance-metrics.json` |
| 14 | `#重打光 黄昏金色侧逆光…`；`#老图修复 去除划痕…` | 4.949s / 5.002s；`draw-1797627841241-1.png` / `draw-1797627846247-1.png`；暖金侧逆光/老图恢复明显 | `instruction-results.json`、`contact-edit-2.png` |

## 失败样例与处理（未藏）

记录在 `.tmp/p2/failure-samples.json`：

1. **蝴蝶发饰 mask 消除**：`D:\AI\大肥鱼\私聊-2\draw-1797627820367-1.png` mask 区域被填成黑块，不合格，未作为验收图；不带 mask 的指令消除 `draw-1797627973494-1.png` 也残留小蓝星。最终验收改用清晰独立的水印 + 精确 mask，通过 mask 外 0 改动。结论：复杂饰物消除质量有限，不能承诺任意消除。
2. **扩图白边**：首次提示词写了“白色扩展区域”，Qwen 真把两侧画成白边（`draw-1797627871974-1.png`、`draw-1797627883478-1.png`）。去掉颜色词、改为描述延续景物后重跑通过；代码注释已写明该坑。

## 限制

- 扩图 32px 接缝羽化带会有融合改动；内部保持原像素。接缝带最大差约 100，肉眼看自然。
- 换装/背景/天气/打光/老图修复走 Qwen 指令编辑，是模型级保持，不是逐像素 mask 恒等；需要严格局部保持时用 `#局部重绘`/带 mask 的修复命令。
- 消除/修复选择复杂目标时可能失败；失败会说/会落盘，未达到质量的不冒充通过。
- 所有改动仍未提交、未部署。
