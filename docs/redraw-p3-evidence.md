# P3 控制、角色一致性与群像验收记录（2026-12-19）

## 结论

**P3 出口通过**：控制/区域/分块细节、三视图、表情/动作/服装差分、跨场景锁脸、2–5 人群像、主次景深、街景路人群像均有专用命令与真机证据；跨场景锁脸真机揪出并修复一个 `characterPerScope` owner 键缺陷。尚未提交、未部署。

## 实现

- `capability/drawControl.js`
  - `#线稿上色 <描述>`：原图直接作为 SD15 lineart ControlNet 条件（anything-v5 + `control_v11p_sd15_lineart_fp16`，24 步）。
  - `#边缘锁 <描述>`：原图 → `CannyEdgePreprocessor` → `control_v11p_sd15_canny_fp16`。
  - `#区域 <左描述> | <右描述> [| 公共场景]`：Impact `RegionalSampler` + `RegionalPrompt` + `CombineRegionalPrompts`，SD15 512×512。
- `capability/drawCrowd.js`
  - `#群像 2|3|4|5 <场景> | <角色1> | ...`：2/3 人走 `Krea2Two/ThreeCharacterComposer`，4/5 人走 `Krea2ElementFramingV1` Canvas/Prompt/JSONExport + Krea2 BBOX。
  - `#主次景深 <场景> | <前景主角> | <后景配角>`：双人 Composer `Free boxes`（前景大左框、后景小右框）+ 浅景深提示。
  - `#街景群像 ...`：群像入口的街景变体，公共场景加真实街道/路人背景描述；3 人 Composer / 5 人 BBOX 均可。
- `capability/drawP3.js`
  - `#三视图 <描述>`：显式拼 `yusu-tri-view` 的 F/B/H suffix（修复长描述被 draw 的短句增强跳过的问题），关闭自动增强避免重复，走 `draw` 主链并落历史。
  - `#细节增强 <要求>`：原图+同尺寸 mask（白改黑留）走 Qwen GH mask + `ImageCompositeMasked` 回贴，只改白区细节。
- `capability/builtin.js`/`core/commands.js`：新增 8 个命令注册与映射。
- **真机缺陷修复**：实际配置 `draw.characterPerScope=true` 时，`#定妆` 存的是裸 `ev.who`，而 `draw()` 查的是 `characterKeyOf()` 带 scope 的 key，导致 `#画 画角色名` 没走 reference 分支。已把 `#定妆` 的存储/可见/可编辑/清理统一到同一 key（兼容历史裸 owner），`draw()` 加历史裸 owner 回退；临时验收角色已清理配置与图片文件。
- 测试：新增 `test/draw-p3.test.mjs` 5 条（群像/主次景深解析、Composer/BBOX 接线、区域/SD15 ControlNet 接线、8 命令注册/缺参报错、characterPerScope key 选择）。

## 真机证据（`.tmp/p3/`）

| 项 | 命令/输入 | 输出与实测 |
|---:|---|---|
| 17 | `#线稿上色 …` + `.tmp/p0/out/control-lineart-1.png` | 7.48s；`D:\AI\大肥鱼\私聊-3\draw-1797628231658-1.png`；512×768，橙色上衣/蓝发/窗景，保持坐姿/书/窗构图；planEngine=sd15/branch=lineart |
| 17 | `#边缘锁 …` + `.tmp/p2/source.png` | 5.01s；`draw-1797628236672-1.png`；保持原图坐姿/服饰结构；planEngine=sd15/branch=canny |
| 18 | `#区域 左红方块 | 右蓝球 | 摄影棚桌面` | 12.34s；`draw-1797628249015-1.png`；512×512，左侧红色元素、右侧蓝色球，历史记录左右提示；planEngine=sd15/branch=regional |
| 19 | `#细节增强 让书本封面烫金/书页纹理/金色光点更清晰` + 原图+书 mask | 8.68s；`draw-1797628257700-1.png`；mask 外 353,109 像素 max diff **0**；mask 内 40,025 像素变化（MAE 5.15） |
| 21 | `#三视图 1536x1024 蓝色长发/蓝冬装/白毛绒帽/蓝蝴蝶发饰` | 17.70s；`draw-1797628417825-1.png`；1536×1024 单张：左正面全身、中完整背面、右正面胸像；同一角色造型，历史 prompt 含 F/B/H 布局 suffix。偏差：左侧也画了头（提示包原意左无头），不冒充完全照包 |
| 22 | `#差分 表情` | P0 真机 4/4：`draw-1797626384671-1.png` 等，同 seed 424242，四表情可辨 |
| 23 | `#差分 动作 画你：512x768，蓝色长发、蓝色冬装…` | 31.0s 4/4；`draw-1797628437995-1.png`、`draw-1797628444159-1.png`、`draw-1797628450342-1.png`、`draw-1797628457738-1.png`；站/坐读/侧身/捧杯，角色一致；见 `contact-variants-action.png` |
| 24 | `#差分 服装 画你：512x768，蓝色长发，站在窗边…` | 24.7s 4/4；`draw-1797628463881-1.png`、`draw-1797628470076-1.png`、`draw-1797628476245-1.png`、`draw-1797628482422-1.png`；白裙/黑皮夹克/米色针织/深蓝制服；见 `contact-variants-clothing.png` |
| 25 | 临时角色：`#定妆 P3临时验收角色` + 原图 → `#画 画 P3临时验收角色，户外樱花公园，白裙` → 清理 | 修复前 branch=fine（未选参考）；修复后 branch=reference，39.58s；`D:\AI\大肥鱼\私聊-3\draw-1797628669055-1.png`；蓝发/蝴蝶帽/角色身份保持，场景换为樱花公园户外；`leftAfterClear=0` 且临时文件已删除；证据 `lock-result.json` |
| 27 | `#群像 2/3/5 …` | 2 人 19.7s `draw-1797628289667-1.png`；3 人 15.0s `draw-1797628304658-1.png`；5 人 23.5s `draw-1797628328144-1.png`；人数正确、发色/服装/站位逐人对应；见 `contact-crowd.png` |
| 28 | `#主次景深 樱花小径 | 近景蓝发少女 | 远处撑伞行人` | 14.8s `draw-1797628357748-1.png`；前景占画面左侧大部分、清晰；后景行人在小径远处，明显更小且糊化，层次分明 |
| 29 | `#街景群像 5 …` | 27.1s `D:\AI\大肥鱼\私聊-35\draw-1797628702201-1.png`；1536×1024，前景 5 位主要人物（黄帽衫/牛仔/米风衣/绿夹克/紫开衫）站位与描述对应，街道背景有数名行走路人/游客与店招霓虹；另 `#街景群像 3` `draw-1797628342936-1.png` 14.8s |

## 限制

- 17/18 明确仅 SD15；Krea2/MOSS 无兼容 ControlNet，不声称。
- 18 的区域提示是注意力级引导，不保证物体严格落在 mask 内；需要严格局部请用 #局部重绘/#细节增强。
- 21 模型未按提示包把左侧头去掉，三视图整板仍有可对照价值；如要严格排版需后续继续调参。
- 25 仅完成跨场景锁脸；FaceID 换脸不补（`models/ipadapter` 缺失）。临时角色已清理，未污染真实角色库。
- 所有改动仍未提交、未部署。
