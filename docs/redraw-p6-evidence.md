# P6 收口、全量回归与发布记录（2026-12-19）

## 结论

52 项矩阵收口：**已实现且真机验收 48 项；部分 1 项（25 仅换脸专用不做，跨场景锁脸已通过）；范围外 3 项（39 精确 UI/矢量、49 视频、51 户型）**；无待实现/待验证项。`npm test` 183/183、`npm run test:all` 53/53 通过。**完成提交、deploy 后在部署副本复验**。

## 本轮新增：`capability/drawExtras.js`

- `#多图参考 <融合要求>`（2–4 张图）：Qwen 2.1 GH `image_01..04`；LoadImage 节点使用 20..29，避开 TextEncode 节点 5（修复首次 400 return_type_mismatch 的接线覆盖 bug）。走共享队列/落盘/历史。
- `#风格迁移 <目标风格>`（带原图）：Qwen 编辑，关闭 faceLock 让画风也可变；保持身份/姿势/构图。
- `#风格混合 <描述>`：Krea2 fast + `opts.styleLoras` 固定混 `Flat_anime_Krea_@.safetensors`(0.6) + `电影胶片-TJFilmStyleKrea2_V2.safetensors`(0.55)；真机计划确认两条均 keep。
- `#白模渲染 <描述>`（带白模/灰模图）：SD15 Canny ControlNet；由于白模低对比，`buildSd15ControlWorkflow` 新增可调 `lowThreshold/highThreshold/strength`，白模专用 40/100 + strength 1.15；仅 SD15，明确概念结构渲染非精确 3D。
- `#室内概念`(1024×768)、`#产品概念`(1024×768)、`#建筑概念`(1280×768)：Krea2 fast 概念图，输出明确“不是工程/施工/精确3D图”。
- 测试：新增 `test/draw-extras.test.mjs` 2 条（多图参考节点接线/至少2张、7 命令注册与缺图/缺参）。

## 真机结果（`.tmp/p6/`）

| 项 | 命令 | 输出/实测 |
|---:|---|---|
| 4 | `#白模渲染 一位白色长发少女坐在地面抱膝捧书阅读，穿着浅色长裙，柔和自然光，精致动漫插画` + 白模图 `D:\AI\大肥鱼\私聊-6\draw-1797630078118-1.png` | 7.5s；`draw-1797630163999-1.png`；SD15 Canny 40/100 strength1.15；彩色动漫少女，坐姿/抱膝/捧物/腿脚位置与输入白模一致；`contact-clay2.png` |
| 5 | `#多图参考 图1的蓝发女孩换上图2的红色礼服长裙，保留蓝色长发和蓝色蝴蝶发饰，坐在窗边看书，柔和自然光` | `draw-1797630009164-1.png`，1,377,460B；蓝发/蝴蝶发饰/坐姿来自图1，红裙颜色/纹理来自图2；第一次接线 bug 400（节点5被 LoadImage 覆盖）已修复并锁定节点20..22单测 |
| 6 | `#风格迁移 水彩插画风格，柔和纸张纹理，淡彩晕染，细腻笔触` + 原图 | `draw-1797630014171-1.png`，893,039B；水彩纸纹/淡彩，人物/姿势/构图保持 |
| 6 | `#风格混合 一位蓝发少女穿着蓝色高领毛衣在窗边看书，柔和自然光，细腻质感` | `draw-1797630068270-1.png`，4,993,578B；历史 plan.loras.keep 含两条风格 LoRA `Flat_anime_Krea_@.safetensors` + `电影胶片-TJFilmStyleKrea2_V2.safetensors` |
| 50 | `#室内概念 温馨现代客厅，落地窗自然光，原木地板，米色沙发，绿植，暖色灯光，简洁高级` | `draw-1797630105306-1.png`，1,152,249B，1024×768；现代客厅概念图 |
| 52 | `#产品概念 一款极简无线降噪耳机，哑光黑色与金属细节，充电盒，工作室灯光，干净背景` | `draw-1797630122514-1.png`，577,736B，1024×768；耳机+充电盒概念渲染 |
| 52 | `#建筑概念 山间现代美术馆，清水混凝土与玻璃幕墙，周围树林和薄雾，清晨光线，开阔环境` | `draw-1797630138551-1.png`，1,582,132B，1280×768；山间美术馆概念图 |

证据文件：`extras-results.json`、`clay-result.json`、`contact-extras-1.png`、`contact-extras-2.png`、`contact-clay2.png`。

## 回归与帮助

- `npm test`：183 tests / 183 pass / 0 fail（`.tmp/p6/npm-test-final.log`）。
- `npm run test:all`：total=53 passed=53 failed=0（unit + harness unit + smoke + 50 个真实 stage + 50ext，`.tmp/p6/test-all-final.log`）。
- `draw-help.html` 增补 P6 命令与限制；`assets/help/draw-help.png` 重渲 900×4413；`client.js` 概览同步。
- 最终矩阵计数：已实现 48、部分 1（25 仅换脸专用范围外）、范围外 3；`docs/redraw-52-matrix.md` 已更新。

## 仍不冒充 / 范围外

- 25 跨场景锁脸已通过，但 FaceID 换脸无本地 IPAdapter 权重，不在本轮范围；不把它写成已实现换脸。
- 39 精确 UI 框/矢量 Logo 不做，Qwen 概念图不计数。
- 49 视频、51 户型俯视剖面不做。
- 4/50 白模/室内、52 产品/建筑均为概念图，不是精确 3D/工程/施工图。
- 超分是 4x 模型放大，不造“超纯”营销词；#海报 小装饰字仍可能乱码，大标题可读。
- 45 参数矩阵固定 Krea2 fast 种子×steps；未声称 cfg 维度。
- 47 显存守卫是空闲显存余量阈值，不是 GPU 温度传感器。

## 提交/部署/部署副本复验

- 提交：`7999b89e3d05b9b0c93c6d879000aec8b9cc959d` — `feat(draw): complete v2 drawing capabilities with verified workflows`（33 files changed, 3033 insertions, 52 deletions）。
- `npm run deploy` 输出：`synced 777 files -> 3 targets` / `ok`，同步到：
  1. `C:\Users\Ranmi\.dsh\plugins\dsh-identity-v2`
  2. `C:\Users\Ranmi\.dsh\profiles\desktop\node_modules\dsh-identity-v2`
  3. `C:\Users\Ranmi\.dsh\storages\installed-plugins\dsh-identity-v2`
- 部署副本逐字节校验（`.tmp/p6/verify-deploy.mjs` → `.tmp/p6/deployed-verify.json`）：3 个目标各检查 259 个 tracked 文件（排除 runtime/storages）：**missing=0, mismatch=0**；三份 `assets/help/draw-help.png` SHA-256 均 `4ea10bcf...c99`（与仓库一致）。
- 部署副本独立运行（从未被仓库路径 import，直接 `file:///C:/Users/Ranmi/.dsh/plugins/dsh-identity-v2/` 载入 `capability/builtin.js` / `core/commands.js`）：`COMMANDS` 98 条、builtin 能力全部注册；真实调用 `#抠图` + `.tmp/p2/source.png` → 4.1s 落盘 `D:\AI\大肥鱼\私聊-6\draw-1797630346663-1.png`（489,279B，PNG 魔数正确、colorType=6 RGBA）。证明部署副本包含完整新代码且能真实出图，不是仅文件拷贝。
- 宿主进程（DSH Desktop 4392）在部署前启动；已启用的 `dsh-hmr` 可能已热重载，但本轮未侵入式重启宿主（会中断当前会话），线上已打开的旧页面如需最新 client 面板/帮助提示请刷新页面；部署副本的 host 代码已由独立真机调用证明。后续新会话/重启会直接加载部署副本。UI 页面截图/线上 QQ 消息未在本轮实测，明确留作说明。
