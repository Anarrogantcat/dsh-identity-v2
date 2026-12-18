# P1 最小底座与全局规则验收记录（2026-12-19）

## 结论

**P1 出口通过**：新增能力统一走「命令 → 能力注册表 → draw 主链（工作流构造 → ComfyUI → 落盘/历史）」；Krea2、MOSS、Qwen 三引擎基础全链路均真机出图并落历史；全量 `npm test` 164/164 通过。尚未提交、未 deploy。

## 本轮改动

1. 新增 `capability/drawSeries.js`：顺序批量出图底座。每个任务都调用现有 `draw` 主链，统一汇总真实落盘路径、耗时、planId、成功/失败和媒体文件名；不直连 ComfyUI、不绕过队列/历史/显存保护。
2. `capability/drawMatrix.js`、`capability/drawVariants.js` 改用 `runDrawSeries`，保留原参数解析和逐张结果。
3. `capability/builtin.js` 注册 `矩阵`、`差分` 能力并统一单张/批量注册表超时（单张 15 分钟、批量 60 分钟）；`core/commands.js` 不再直接 import 这两个能力的实现，只调用能力注册表。
4. 新增 `test/draw-series.test.mjs`：覆盖批量底座顺序/失败不吞/参数传递、种子映射、命令经注册表分发（用测试替身证明不再绕过注册表）、内置能力参数错误 code。
5. `test/presence.test.mjs`：测试夹具显式关闭 nap 窗口（napFrom/napTo=24），避免凌晨真实时间让 demo/away 用例抖动；不改生产行为。

## 全量回归

命令：`npm test`

结果：**164 tests / 164 pass / 0 fail**（2026-12-19 约 05:00，D 盘工作区）。相关文件：

- `test/draw-series.test.mjs` 4/4
- `test/v2-workflow.test.mjs` 15/15（MOSS 50 步/Spectrum、无默认负向、长提示词不截断、Krea2 默认无写实条、种子矩阵解析、差分解析/执行）
- 其余既有画图、历史、设置、通道测试全部通过。

## 三引擎真机全链路（经 dispatch → 能力注册表 → builtin → draw → ComfyUI）

探针：`.tmp/p1/probe-engines.mjs`；结果：`.tmp/p1/engine-smoke.json`；对照图：`.tmp/p1/contact-engines.png`。同一安全提示词：`512x768，一位穿着蓝色高领毛衣的银发少女在窗边看书，柔和自然光，细腻质感`，会话 `dm:p1-engines`。

| 引擎 | 结果 | 耗时 | 落盘 | 历史/计划实测 |
|---|---|---:|---|---|
| Krea2 | 成功 | 11.3s | `D:\AI\大肥鱼\私聊-1\draw-1797627575013-1.png`（641,817B） | plan engine=krea2/branch=fast，512×768 direct；历史原话/最终提示词/seed 均在，negative 为空 |
| MOSS | 成功 | 32.3s | `D:\AI\大肥鱼\私聊-1\draw-1797627607303-1.png`（550,975B） | plan engine=moss，Dirty-MossV2 50 步 cfg3 euler/sgm_uniform，Spectrum enabled=true，moss-direct；历史 negative 为空 |
| Qwen | 成功 | 8.6s | `D:\AI\大肥鱼\私聊-1\draw-1797627615943-1.png`（708,946B） | plan engine=qwen/branch=qwen，512×768 direct；历史原话/最终提示词/seed 均在，negative 为空 |

三张图肉眼均为完整有效画面（非黑/白/空图），无文字水印。落盘路径、文件大小与历史记录逐项核对一致。

## 已保留的全局口径（代码与真机）

- Krea2 默认不默认挂写实风格条，按描述语义自动选 LoRA；本次真实 Krea2 计划 LoRA 3 条，不含写实风格。
- MOSS 默认 50 步 euler/sgm_uniform + Spectrum；实际执行计划显示 steps=50、spectrum.enabled=true、fast=false。
- 默认负向为空：三引擎真实历史 negative 均为空。
- 长/详细提示词不截断：`preserveAll` 单测通过；短句才优化单测通过。
- 新批量能力不绕过 `draw`：MOSS/Krea2/Qwen 的落盘/历史均由现有主链完成。

## 遗留边界（不冒充完成）

- 本阶段只做底座/全局规则/基础三引擎回归，不代表 P2–P6 功能已实现；逐项状态仍以 `docs/redraw-52-matrix.md` 为准。
- `#矩阵` 当前仍只有种子维；参数矩阵只是 P0 验证路线，P5 才实现。
- 当前工作树改动尚未提交/部署；等全部能力补完并真机验收后再执行。
