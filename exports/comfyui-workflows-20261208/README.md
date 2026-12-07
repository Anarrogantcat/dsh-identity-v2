# 生图工作流导出（2026-12-08）

这些是插件**实际发给 ComfyUI 的 API 格式工作流**（不是 ComfyUI 画布保存的 UI 工作流），
源文件在 `assets/comfyui/`。插件运行时按 `draw.branch` 选其中一份。

## 分支对照
| draw.branch | 文件 | 实测耗时 |
|---|---|---|
| fast（当前配置） | krea2_master_fast.json | ~18–23s |
| fine | krea2_master_fine.json | ~57s |
| anime | krea2_master_anime.json | ~60s |
| duo | krea2_master_duo.json | ~49s |
| scene | krea2_master_scene.json | ~34s |

其它：krea2_hires / krea2_img2img / sd15_* / zimage_* 为精修、图生图、其它底模版本。

## 在 ComfyUI 里打开
1. 打开 ComfyUI 网页（http://127.0.0.1:8188）。
2. 菜单「工作流 / Workflow」→「打开 / Open」，选本目录里的 json；或直接把 json 拖进画布。
3. 新版前端会把 API 格式自动转成节点图（若弹「这是 API 格式」提示，点转换/确认即可）。
4. 想改画布保存后再让插件用：把改完的「导出（API）/Save (API Format)」覆盖回 `assets/comfyui/` 同名文件，或改 `draw.branch`。

## LoRA 在哪
- 默认组（Detailer 1.75 / 天魔身材 0.7 / 风情万种 1.0 / TextFusion 1.0 / photoreal 0.4）在 rgthree 的
  **Power Lora Loader** 节点里，画布上可直接开关或调强度。
- 画她时插件会把角色 LoRA（aigirls_krea2 V1，合集，触发词 deepseek）写进同一节点的某个槽，
  并把「风情万种」让位（角色自带画风），保证总强度 4.85 不超上限。
- 节点白名单：插件只认这 34 类节点，画布里新增未知节点会被拒绝（见 capability/draw.js）。

## 注意
- 这里导出的是静态模板，运行时插件会替换提示词、latent 尺寸、LoRA 槽等字段。
- ComfyUI 必须在 127.0.0.1:8188 开着；工作流依赖 Krea2 底模与上面列出的 LoRA 文件。
