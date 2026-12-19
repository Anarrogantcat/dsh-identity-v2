/**
 * dsh-identity v2 —— 浏览器半边：侧栏入口 + 主面板。
 *
 * 这一版**照着 docs/ui-demo-v7.html 长**（用户明确要求：面板要和 demo 一样）。
 * demo 不是「另一个页面」：它是同一张面板的目标态画稿；这里把它的结构与样式
 * 原样搬进 React，再把 data-field 接上 dashboardSummary / settings 注册表。
 *
 * 与旧版（idn2）的区别：旧版是一堆竖排小卡片，和 demo 的「分区 + 双列网格 +
 * 关系四档 + 七维柱 + 状态灯 + 设置六组」完全不同 —— 这就是用户说
 * 「ui 为什么和 demo 完全不一样」的原因，本文件重写为 demo 结构。
 *
 * 两个注册点（2026-12-07 定案，设置是主面板第二个 tab，不注册 settings.section）：
 *   ① sidebar.panellist  id=identity  label「鲸鱼娘」
 *   ② main               key=identity
 *
 * 颜色只用宿主 14 个 --dsw-alias-* token，token 全挂在 .idn7-root 下（不污染 :root），
 * 每个都带 light-dark() 兜底 —— 与 demo 完全一致，0 个 @media。
 * 单入口接口：POST /identity-action {action}（G55），不再走多条 GET/PUT 路由。
 */

window.__ModuleLoader__.load({
  id: 'dsh-identity-v2',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'identity'
    const LABEL = '鲸鱼娘'
    const PANEL_PATH = '/identity-action'
    const TIMEOUT_MS = 8000 // 8 秒：超时转错误态，不无限转圈

    /* ===================================================================
       颜色与版式：从 demo v7 的 :root 原样搬来，挂到 .idn7-root 上。
       =================================================================== */

    const CSS = `
      /* ================= 基础 ================= */
      .idn7-root{
        height:100%;min-height:0;box-sizing:border-box;overflow:auto;
        color-scheme:dark;
        /* 面板采用与帮助卡一致的深海夜色：先把宿主 token 混入不透明底色，
           宿主若用透明主题/自定义背景图，文字也不会被插画吃掉对比度。 */
        --bg:      color-mix(in srgb, rgb(10 15 23) 92%, var(--dsw-alias-bg-base) 8%);
        --surface: color-mix(in srgb, rgb(18 27 42) 94%, var(--dsw-alias-bg-layer-1) 6%);
        --surface2:color-mix(in srgb, rgb(14 23 36) 94%, var(--dsw-alias-bg-layer-2) 6%);
        --overlay: color-mix(in srgb, rgb(23 37 56) 94%, var(--dsw-alias-bg-overlay) 6%);
        --line:    rgb(119 163 207 / .20);
        --line2:   rgb(139 185 230 / .32);
        --text:    color-mix(in srgb, rgb(238 245 255) 94%, var(--dsw-alias-label-primary) 6%);
        --dim:     color-mix(in srgb, rgb(168 188 213) 92%, var(--dsw-alias-label-secondary) 8%);
        --accent:  color-mix(in srgb, rgb(99 216 237) 88%, var(--dsw-alias-brand-primary) 12%);
        --ok:      rgb(143 214 148);
        --warn:    rgb(242 192 120);
        --err:     rgb(255 142 158);
        --idle:    rgb(132 150 173);
        --sidebar: var(--dsw-specific-sidebar-fill);
        --mono:    "Cascadia Mono","JetBrains Mono",Consolas,var(--dsw-alias-font-mono);
        --radius: 17px;
        --radius-sm: 11px;
        --gap: 15px;
        --hair: rgb(170 197 230 / .10);
        background:
          radial-gradient(1200px 480px at 6% -10%, rgb(24 60 86 / .38), transparent 62%),
          radial-gradient(900px 420px at 98% -6%, rgb(62 39 83 / .34), transparent 60%),
          linear-gradient(180deg, rgb(11 18 30) 0%, rgb(8 13 22) 100%);
        color:var(--text);
        font: 13px/1.68 "Microsoft YaHei UI","PingFang SC",-apple-system,"Segoe UI",system-ui,sans-serif;
        padding: 22px clamp(14px,2.4vw,36px) 84px;
        -webkit-font-smoothing:antialiased;
        scrollbar-width:thin;
        scrollbar-color: color-mix(in srgb, var(--text) 18%, transparent) transparent;
      }
      .idn7-root *{box-sizing:border-box}
      .idn7-root::-webkit-scrollbar{width:10px;height:10px}
      .idn7-root::-webkit-scrollbar-thumb{background:color-mix(in srgb, var(--text) 16%, transparent);border-radius:999px;border:2px solid transparent;background-clip:padding-box}
      .idn7-root::-webkit-scrollbar-thumb:hover{background:color-mix(in srgb, var(--text) 28%, transparent);background-clip:padding-box}
      .idn7-root code{font-family:"Cascadia Code",Consolas,monospace;font-size:12px;color:var(--dim)}
      .idn7-root :focus-visible{outline:2px solid var(--accent);outline-offset:2px}
      .idn7-root ::selection{background:rgb(95 211 232 / .25)}

      /* ================= 页头 ================= */
      .idn7-hero{position:relative;display:flex;flex-wrap:wrap;align-items:center;gap:12px 16px;
        padding:20px 22px;border:1px solid rgb(124 189 220 / .28);border-radius:calc(var(--radius) + 5px);
        background:linear-gradient(135deg, rgb(28 63 88 / .86) 0%, rgb(16 29 46 / .97) 42%, rgb(22 25 45 / .97) 100%);
        box-shadow:inset 0 1px 0 rgb(255 255 255 / .08), 0 22px 55px -34px rgb(0 0 0 / .9);
        overflow:hidden}
      .idn7-hero::after{content:"";position:absolute;inset:0;pointer-events:none;
        background:
          radial-gradient(460px 180px at 88% -50%, rgb(95 211 232 / .26), transparent 70%),
          radial-gradient(360px 160px at 62% 130%, rgb(164 126 255 / .18), transparent 72%)}
      .idn7-avatar{position:relative;z-index:1;flex:none;width:52px;height:52px;border-radius:18px;display:grid;place-items:center;font-size:27px;
        background:linear-gradient(145deg, rgb(66 140 168 / .72), rgb(29 53 83 / .9));
        border:1px solid rgb(144 224 242 / .42);
        box-shadow:inset 0 1px 0 rgb(255 255 255 / .22), 0 10px 24px -16px rgb(0 0 0 / .8)}
      .idn7-title{position:relative;z-index:1;min-width:0}
      .idn7-title h1{font-size:23px;line-height:1.18;margin:0;letter-spacing:.02em;font-weight:800;color:rgb(240 248 255)}
      .idn7-title .meta{display:block;color:var(--dim);font-size:12px;margin-top:5px;letter-spacing:.01em}
      .idn7-pills{position:relative;z-index:1;display:flex;flex-wrap:wrap;gap:7px;margin-left:auto;align-items:center}
      .idn7-pill{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;line-height:1;
        padding:7px 11px;border-radius:999px;border:1px solid rgb(121 167 207 / .24);
        background:rgb(13 24 39 / .78);color:var(--dim);white-space:nowrap}
      .idn7-pill .dot{width:6px;height:6px;border-radius:50%;background:var(--idle);flex:0 0 auto}
      .idn7-pill.ok{color:color-mix(in srgb, var(--ok) 82%, var(--text));border-color:color-mix(in srgb, var(--ok) 40%, var(--line))}
      .idn7-pill.ok .dot{background:var(--ok);box-shadow:0 0 0 3px color-mix(in srgb, var(--ok) 18%, transparent)}
      .idn7-pill.warn{color:color-mix(in srgb, var(--warn) 82%, var(--text));border-color:color-mix(in srgb, var(--warn) 40%, var(--line))}
      .idn7-pill.warn .dot{background:var(--warn)}
      .idn7-pill.err{color:color-mix(in srgb, var(--err) 82%, var(--text));border-color:color-mix(in srgb, var(--err) 40%, var(--line))}
      .idn7-pill.err .dot{background:var(--err)}
      .idn7-pill b{color:inherit;font-weight:600}
      .idn7-refresh{flex:none;margin-left:4px}
      .idn7-refresh .spin{display:inline-flex;animation:idn7spin .9s linear infinite}
      @keyframes idn7spin{to{transform:rotate(360deg)}}

      .idn7-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px 14px;padding-bottom:14px;border-bottom:1px solid var(--line)}
      .idn7-head h1{font-size:20px;margin:0;letter-spacing:.02em}
      .idn7-head .meta{color:var(--dim);font-size:12px}
      .idn7-head .tag{font-size:11px;padding:2px 7px;border:1px solid var(--line2);border-radius:999px;color:var(--dim)}

      .idn7-notice{margin-top:12px;padding:10px 12px;border-radius:var(--radius-sm);
        background:color-mix(in srgb, var(--warn) 8%, var(--surface2));
        border:1px solid color-mix(in srgb, var(--warn) 30%, var(--line));color:var(--dim);font-size:12px}
      .idn7-notice b{color:var(--text)}

      /* ================= 标签栏 ================= */
      .idn7-tabs{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px;margin:18px 0 6px;
        padding:5px;border-radius:999px;border:1px solid var(--line);
        background:rgb(10 18 30 / .72);box-shadow:inset 0 1px 4px rgb(0 0 0 / .25)}
      .idn7-tab{font:inherit;font-size:12.5px;line-height:1;padding:9px 20px;border-radius:999px;cursor:pointer;
        border:1px solid transparent;background:transparent;color:var(--dim);transition:color .15s, background .15s, box-shadow .15s}
      .idn7-tab:hover{color:var(--text);background:rgb(49 75 101 / .45)}
      .idn7-tab.on{color:rgb(234 249 255);font-weight:650;background:linear-gradient(180deg, rgb(45 99 124 / .92), rgb(28 66 89 / .92));
        border-color:rgb(118 212 235 / .35);box-shadow:0 6px 18px -10px rgb(73 191 220 / .7), inset 0 1px 0 rgb(255 255 255 / .12)}
      .idn7-tab-note{margin-left:auto;color:var(--dim);font-size:11.5px;max-width:46ch}

      /* ================= 段 ================= */
      .idn7-section{margin-top:30px}
      .idn7-section>h2{font:inherit;font-size:15px;font-weight:750;letter-spacing:.02em;margin:0 0 13px;padding:0 0 9px;
        display:flex;flex-wrap:wrap;align-items:center;gap:9px;border-bottom:1px solid rgb(120 161 201 / .18);
        color:rgb(236 247 255)}
      .idn7-section>h2 .idx{display:inline-grid;place-items:center;min-width:24px;height:24px;padding:0 8px;border-radius:8px;
        font-size:11.5px;font-weight:700;color:rgb(7 17 27);
        background:linear-gradient(135deg, rgb(116 226 246), rgb(73 178 206));
        border:1px solid rgb(157 240 255 / .4);box-shadow:0 4px 12px -8px rgb(95 211 232 / .9)}
      .idn7-section>h2 .cite{color:var(--idle);font-weight:400;font-size:11px;margin-left:auto;opacity:.85}

      /* ================= 卡片 ================= */
      .idn7-grid{display:grid;gap:var(--gap);grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}
      .idn7-grid+.idn7-grid{margin-top:var(--gap)}
      .idn7-card{position:relative;border-radius:var(--radius);padding:16px 17px 17px;min-width:0;overflow:hidden;
        border:1px solid rgb(112 153 197 / .22);
        background:
          radial-gradient(360px 150px at 102% -18%, rgb(84 167 194 / .10), transparent 65%),
          linear-gradient(180deg, rgb(21 34 53 / .98) 0%, rgb(13 23 38 / .98) 100%);
        box-shadow:inset 0 1px 0 rgb(255 255 255 / .055), 0 16px 42px -30px rgb(0 0 0 / .9);
        transition:border-color .16s, box-shadow .16s, transform .16s}
      .idn7-card::before{content:"";position:absolute;inset:0 0 auto 0;height:1px;pointer-events:none;
        background:linear-gradient(90deg, transparent 4%, rgb(148 225 246 / .30) 48%, transparent 96%)}
      .idn7-card:hover{border-color:rgb(111 206 231 / .38);
        box-shadow:inset 0 1px 0 rgb(255 255 255 / .06), 0 20px 46px -30px rgb(0 0 0 / .92);transform:translateY(-1px)}
      .idn7-card>h3{margin:0 0 12px;font-size:13px;font-weight:700;letter-spacing:.015em;display:flex;flex-wrap:wrap;align-items:center;gap:7px;min-height:20px;color:rgb(235 246 255)}
      .idn7-card>h3 .dot{width:7px;height:7px;border-radius:2px;background:var(--accent);flex:0 0 auto;
        box-shadow:0 0 0 4px rgb(95 211 232 / .12), 0 0 12px rgb(95 211 232 / .5)}
      .idn7-card>h3 .field{margin-left:auto;color:var(--idle);font-weight:400;font-size:10.5px;font-family:var(--mono);
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:46%}
      .idn7-badge{font-size:10px;line-height:1.7;padding:1px 8px;border-radius:999px;border:1px solid currentColor;white-space:nowrap;opacity:.95;font-weight:600}
      .idn7-badge.have{color:rgb(143 214 148);background:rgb(143 214 148 / .10)}
      .idn7-badge.ext{color:rgb(242 192 120);background:rgb(242 192 120 / .10)}
      .idn7-badge.new{color:rgb(167 184 211);background:rgb(132 150 173 / .12)}
      .idn7-sub{color:var(--dim);font-size:11.5px;margin-top:11px;padding-top:9px;border-top:1px dashed var(--hair);line-height:1.6}
      .idn7-sub.warn{color:var(--warn)}
      .idn7-note{color:var(--dim);font-size:11.5px;margin:8px 0 0;line-height:1.55}
      .idn7-empty{margin:2px 0;padding:18px 15px;border-radius:var(--radius-sm);border:1px dashed rgb(122 163 204 / .28);
        background:rgb(8 16 28 / .5);color:var(--idle);font-size:12px;text-align:center;font-style:normal;line-height:1.65}
      .idn7-thoughts{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
      .idn7-thoughts li{display:flex;gap:10px;font-size:12px;line-height:1.6;padding:6px 8px;border-radius:8px;background:color-mix(in srgb, var(--surface2) 55%, transparent)}
      .idn7-when{flex:none;font-family:var(--mono);font-size:11px;color:var(--idle);padding-top:2px}
      .idn7-gist{color:color-mix(in srgb, var(--text) 82%, var(--dim))}

      /* 旧徽标（保留兼容） */
      .idn7-b-have{color:var(--ok)} .idn7-b-ext{color:var(--warn)} .idn7-b-new{color:var(--idle)}

      /* ================= 四档关系 ================= */
      .idn7-stages{display:flex;flex-wrap:wrap;gap:8px;margin:0;padding:0;list-style:none}
      .idn7-stages li{flex:1 1 130px;padding:10px 11px;border-radius:var(--radius-sm);background:var(--surface2);border:1px solid var(--line)}
      .idn7-stages li.on{border-color:var(--accent);background:color-mix(in srgb, var(--accent) 9%, var(--surface2));
        box-shadow:inset 0 0 0 1px var(--accent)}
      .idn7-stages .nm{font-size:13px;font-weight:650;display:block;letter-spacing:.02em}
      .idn7-stages .cr{color:var(--dim);font-size:11px;display:block;margin-top:3px}
      .idn7-stages .now{color:var(--accent);font-size:10.5px;margin-left:4px}

      /* ================= 体征 ================= */
      .idn7-vitals{display:grid;gap:9px;grid-template-columns:repeat(auto-fit,minmax(128px,1fr))}
      .idn7-vitals div{padding:10px 11px;border-radius:var(--radius-sm);background:var(--surface2);border:1px solid var(--line)}
      .idn7-vitals .k{font-size:11px;color:var(--dim);display:block;letter-spacing:.02em}
      .idn7-vitals .v{font-size:17px;font-weight:650;display:block;margin-top:2px;letter-spacing:.01em}
      .idn7-vitals .n{font-size:10.5px;color:var(--idle);display:block;margin-top:2px}
      .idn7-v-ok .v{color:var(--ok)} .idn7-v-idle .v{color:var(--idle)} .idn7-v-bad .v{color:var(--err)} .idn7-v-warn .v{color:var(--warn)}

      /* ================= 指标格 ================= */
      .idn7-kpis{display:grid;gap:9px;grid-template-columns:repeat(auto-fit,minmax(118px,1fr))}
      .idn7-kpi{padding:11px 10px;border-radius:var(--radius-sm);text-align:center;
        background:radial-gradient(120% 90% at 50% 0%, color-mix(in srgb, var(--accent) 8%, transparent), transparent 70%), var(--surface2);
        border:1px solid var(--line)}
      .idn7-kpi .t{font-size:10.5px;color:var(--dim);display:block}
      .idn7-kpi .v{font-size:20px;font-weight:700;display:block;margin:3px 0;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
      .idn7-kpi .n{font-size:10.5px;color:var(--idle);display:block}
      .idn7-kpi.off .v{color:var(--idle)} .idn7-kpi.ok .v{color:var(--ok)}

      /* ================= 状态灯 ================= */
      .idn7-lights{display:grid;gap:9px;grid-template-columns:repeat(auto-fit,minmax(160px,1fr))}
      .idn7-light{padding:10px 11px;border-radius:var(--radius-sm);background:var(--surface2);border:1px solid var(--line)}
      .idn7-light .h{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:650}
      .idn7-light .led{width:8px;height:8px;border-radius:50%;flex:0 0 auto;background:var(--idle)}
      .idn7-light.on .led{background:var(--ok);box-shadow:0 0 0 3px color-mix(in srgb, var(--ok) 20%, transparent)}
      .idn7-light.warn .led{background:var(--warn);box-shadow:0 0 0 3px color-mix(in srgb, var(--warn) 20%, transparent);animation:idn7breath 1.8s ease-in-out infinite}
      .idn7-light.off .led{background:var(--err)}
      @keyframes idn7breath{0%,100%{opacity:1}50%{opacity:.35}}
      .idn7-light .why{color:var(--dim);font-size:11px;margin-top:5px;display:block;line-height:1.55}

      /* ================= 七情 ================= */
      .idn7-moods{display:grid;gap:7px;grid-template-columns:repeat(7,1fr);margin-top:2px}
      .idn7-moods .m{display:flex;flex-direction:column;align-items:center;gap:4px}
      .idn7-moods .bar{width:100%;height:58px;border-radius:8px;background:linear-gradient(180deg, var(--surface2), color-mix(in srgb, var(--surface2) 70%, var(--bg)));position:relative;overflow:hidden;border:1px solid var(--line)}
      .idn7-moods .fill{position:absolute;left:0;right:0;bottom:0;border-radius:6px 6px 0 0;
        background:linear-gradient(180deg, color-mix(in srgb, var(--accent) 85%, white 6%), color-mix(in srgb, var(--accent) 55%, transparent));transition:height .3s}
      .idn7-moods .m.neg .fill{background:linear-gradient(180deg, color-mix(in srgb, var(--warn) 80%, white 4%), color-mix(in srgb, var(--warn) 50%, transparent))}
      .idn7-moods .base{position:absolute;left:0;right:0;height:0;border-top:1px dashed var(--line2);bottom:30%}
      .idn7-moods .nm{font-size:11px;color:var(--dim)}
      .idn7-moods .vl{font-size:10.5px;font-variant-numeric:tabular-nums;color:var(--dim)}
      .idn7-kv{display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:10px;font-size:11.5px;color:var(--dim)}
      .idn7-kv b{color:var(--text);font-variant-numeric:tabular-nums}
      .idn7-why-line{margin-top:10px;padding:8px 10px;border-left:2px solid var(--warn);
        background:color-mix(in srgb, var(--warn) 7%, var(--surface2));border-radius:0 8px 8px 0;font-size:11.5px;color:var(--dim)}
      .idn7-why-line q{color:var(--text)}

      /* ================= 进度条 ================= */
      .idn7-bar-row{display:flex;align-items:center;gap:9px;font-size:11.5px;color:var(--dim);margin:7px 0}
      .idn7-bar-row .track{flex:1;height:6px;border-radius:999px;background:var(--surface2);border:1px solid var(--line);overflow:hidden}
      .idn7-bar-row .fill{height:100%;border-radius:999px;
        background:linear-gradient(90deg, color-mix(in srgb, var(--accent) 55%, transparent), var(--accent))}
      .idn7-bar-row .num{font-variant-numeric:tabular-nums;color:var(--text);min-width:64px;text-align:right}

      /* ================= 表格 ================= */
      .idn7-table{width:100%;border-collapse:separate;border-spacing:0;font-size:12px}
      .idn7-table th,.idn7-table td{padding:8px 9px;text-align:left;vertical-align:top;border-bottom:1px solid var(--hair);line-height:1.55}
      .idn7-table th{color:var(--dim);font-weight:650;font-size:10.5px;letter-spacing:.04em}
      .idn7-table td:first-child{color:var(--dim)}
      .idn7-table td.num{color:var(--text)}
      .idn7-table tbody tr:last-child td{border-bottom:0}
.idn7-table tbody tr:hover td{background:rgb(96 183 210 / .055)}
.idn7-table td.num{text-align:right;font-variant-numeric:tabular-nums}
.idn7-btn.sm{padding:4px 10px;font-size:11px}
.idn7-btn:disabled{opacity:.55;cursor:wait}
.idn7-lora-toolbar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin-bottom:12px}
.idn7-lora-toolbar .idn7-pills{margin-left:0}
.idn7-lora-actions{display:flex;flex-wrap:wrap;gap:6px;min-width:142px}
.idn7-lora-table td:nth-child(2){min-width:230px}

      /* ================= 通道能力 ================= */
      .idn7-state{display:inline-flex;align-items:center;gap:6px}
      .idn7-state::before{content:'';width:7px;height:7px;border-radius:50%;background:var(--idle)}
      .idn7-state.ok::before{background:var(--ok);box-shadow:0 0 0 3px color-mix(in srgb,var(--ok) 18%,transparent)}
      .idn7-state.bad::before{background:var(--warn)}
      .idn7-caps-title{font-size:11px;color:var(--dim);margin:12px 0 8px;letter-spacing:.02em}
      .idn7-caps{display:flex;flex-wrap:wrap;gap:6px}
      .idn7-cap{font-size:11.5px;line-height:1;padding:5px 9px;border-radius:999px;white-space:nowrap;
        border:1px solid color-mix(in srgb,var(--accent) 26%,var(--line));
        color:var(--text);background:color-mix(in srgb,var(--accent) 7%,transparent)}
      .idn7-caps-note{font-size:11px;color:var(--idle);margin-top:8px}

      /* ================= 她的思考 ================= */
      .idn7-thought{display:flex;gap:10px;padding:10px 0;border-bottom:1px solid var(--hair)}
      .idn7-thought:last-child{border-bottom:0;padding-bottom:0}
      .idn7-thought .when{flex:0 0 46px;color:var(--dim);font-size:11px;font-variant-numeric:tabular-nums;font-family:var(--mono)}
      .idn7-thought .body{flex:1;min-width:0}
      .idn7-thought .kind{font-size:10.5px;color:var(--accent);border:1px solid currentColor;border-radius:999px;padding:0 6px;margin-right:6px}
      .idn7-thought .topic{font-size:12.5px;font-weight:650}
      .idn7-thought .chain{margin:6px 0 0;padding:9px 11px;border-radius:var(--radius-sm);
        background:var(--surface2);border:1px solid var(--line);font-size:12px;color:var(--dim);white-space:pre-wrap;font-family:inherit}
      .idn7-thought .chain .dec{color:var(--text);font-weight:650}
      .idn7-thought .cost{color:var(--idle);font-size:10.5px;margin-top:4px;display:block}

      /* ================= 设置 ================= */
      .idn7-settings-grid{columns:2;column-gap:var(--gap)}
      .idn7-settings-grid .idn7-card{break-inside:avoid;display:inline-block;width:100%;margin:0 0 var(--gap);vertical-align:top;min-width:0}
      .idn7-settings-grid .idn7-table td{padding:8px 7px}
      .idn7-settings-grid .idn7-table th:nth-child(1),.idn7-settings-grid .idn7-table td:nth-child(1){width:24%}
      .idn7-settings-grid .idn7-table th:nth-child(3),.idn7-settings-grid .idn7-table td:nth-child(3){width:40%}
      .idn7-subtabs{display:flex;flex-wrap:wrap;gap:6px;margin:14px 0 12px}
      .idn7-subtab{font:inherit;font-size:12px;line-height:1;padding:7px 12px;border-radius:999px;cursor:pointer;
        border:1px solid var(--line);background:color-mix(in srgb,var(--surface2) 60%,transparent);color:var(--dim);
        display:inline-flex;align-items:center;gap:6px;transition:border-color .15s,color .15s,background .15s}
      .idn7-subtab:hover{color:var(--text);border-color:color-mix(in srgb,var(--accent) 35%,var(--line))}
      .idn7-subtab.on{color:var(--text);border-color:color-mix(in srgb,var(--accent) 55%,var(--line));
        background:color-mix(in srgb,var(--accent) 10%,var(--surface));font-weight:600}
      .idn7-subtab .n{font-size:10.5px;color:var(--idle);font-variant-numeric:tabular-nums}
      .idn7-subtab.on .n{color:var(--accent)}
      .idn7-settings-count{font-size:11px;color:var(--idle);margin:-2px 0 8px}
      .idn7-settings-id{margin-top:2px}
      .idn7-settings-id code{font-size:10.5px;color:var(--idle);word-break:break-all}
      .idn7-settings-ctl{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
      .idn7-settings-ctl .idn7-input{min-width:0;width:100%}
      .idn7-settings-why{width:43%;color:var(--dim);font-size:11.5px;line-height:1.55}
      .idn7-settings-default{color:var(--idle);font-size:10.5px;margin-top:3px}
      @media (max-width:980px){.idn7-settings-grid{columns:1}}
      .idn7-switch{display:inline-flex;align-items:center;gap:9px;cursor:pointer;user-select:none}
      .idn7-switch input{appearance:none;-webkit-appearance:none;margin:0;width:36px;height:20px;border-radius:999px;position:relative;cursor:pointer;
        background:var(--surface2);border:1px solid var(--line2);transition:background .15s,border-color .15s;flex:0 0 auto}
      .idn7-switch input::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;
        background:var(--dim);transition:transform .15s, background .15s}
      .idn7-switch input:checked{background:var(--accent);border-color:var(--accent)}
      .idn7-switch input:checked::after{transform:translateX(16px);background:var(--bg)}
      .idn7-switch-text{font-size:12px;color:var(--dim);min-width:16px}
      .idn7-input{background:var(--bg);color:var(--text);border:1px solid var(--line2);border-radius:8px;
        padding:6px 9px;font:inherit;font-size:12px;min-width:0;max-width:100%;transition:border-color .15s, box-shadow .15s}
      .idn7-input:hover{border-color:color-mix(in srgb, var(--accent) 35%, var(--line2))}
      .idn7-input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent)}
      .idn7-input[disabled]{opacity:.55}
      .idn7-textarea{min-height:58px;width:100%;resize:vertical;line-height:1.55}
      .idn7-select{appearance:auto;-webkit-appearance:auto;cursor:pointer;width:100%;padding-right:28px}
      .idn7-btn{display:inline-flex;align-items:center;gap:6px;font:inherit;font-size:12px;padding:7px 14px;border-radius:999px;cursor:pointer;
        border:1px solid rgb(131 177 220 / .32);background:rgb(20 34 53 / .85);color:var(--text);transition:border-color .15s, background .15s, transform .06s}
      .idn7-btn:hover{border-color:rgb(104 210 234 / .62);background:rgb(36 69 91 / .76)}
      .idn7-btn:active{transform:translateY(1px)}
      .idn7-btn.primary{color:rgb(6 17 27);font-weight:700;border-color:transparent;
        background:linear-gradient(180deg, rgb(123 230 247), rgb(69 185 215));
        box-shadow:0 8px 20px -11px rgb(95 211 232 / .85)}
      .idn7-btn.primary:hover{filter:brightness(1.05)}
      .idn7-btn.danger{color:var(--err);border-color:color-mix(in srgb, var(--err) 45%, var(--line2));background:transparent}
      .idn7-btn.danger:hover{background:color-mix(in srgb, var(--err) 8%, transparent)}
      .idn7-btn[disabled]{opacity:.45;cursor:not-allowed;transform:none}
      .idn7-save-bar{position:sticky;bottom:14px;z-index:5;display:flex;flex-wrap:wrap;align-items:center;gap:12px;
        margin-top:18px;padding:11px 14px;border:1px solid var(--line);border-radius:var(--radius);
        background:rgb(12 23 38 / .94);
        backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);
        box-shadow:0 16px 40px -26px rgb(0 0 0 / .9), inset 0 1px 0 rgb(255 255 255 / .05)}
      .idn7-save-bar .dirty{font-size:11.5px;color:var(--dim)}
      .idn7-save-bar .ok{color:var(--ok);font-size:12px}
      .idn7-save-bar .bad{color:var(--err);font-size:12px;max-width:60ch}

      /* ================= 三态 ================= */
      .idn7-skel{height:14px;border-radius:8px;background:linear-gradient(90deg, var(--surface2) 0%, color-mix(in srgb, var(--surface2) 55%, var(--surface)) 40%, var(--surface2) 80%);background-size:220% 100%;animation:idn7shimmer 1.3s ease-in-out infinite}
      @keyframes idn7shimmer{0%{background-position:120% 0}100%{background-position:-80% 0}}
      .idn7-error{padding:14px;border:1px solid color-mix(in srgb, var(--err) 55%, var(--line));border-radius:var(--radius);
        color:var(--err);font-size:12.5px;background:color-mix(in srgb, var(--err) 7%, var(--surface))}
      .idn7-refresh-err{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-top:14px;padding:9px 12px;border-radius:var(--radius-sm);
        border:1px solid color-mix(in srgb, var(--err) 42%, var(--line));background:color-mix(in srgb, var(--err) 8%, var(--surface));
        color:var(--err);font-size:12px}
      .idn7-refresh-err .idn7-btn{margin-left:auto;padding:4px 11px;font-size:11px}
      @media (max-width:720px){
        .idn7-hero{padding:14px}
        .idn7-pills{margin-left:0;width:100%}
        .idn7-refresh{margin-left:auto}
      }
      /* 2026-12-14 面板整改：可点卡片外壳只负责点击，撑满格子让卡片等高对齐 */
      .idn7-clickwrap{display:flex;flex-direction:column;min-width:0}
      .idn7-clickwrap>.idn7-card{flex:1}
  .idn7-clickwrap:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:var(--radius)}
  .idn7-clickwrap:hover>.idn7-card{box-shadow:0 0 0 1px var(--accent)}
  .idn7-learnrow{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:6px 0;border-top:1px solid var(--line);font-size:12px}
      .idn7-learnrow:first-of-type{border-top:none;padding-top:2px}
      .idn7-learnrow>span{opacity:.8;flex:0 0 auto}
      .idn7-learnrow>b{font-weight:600;font-variant-numeric:tabular-nums;text-align:right;word-break:break-word}
      .idn7-persona-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:11px 0 8px}
      .idn7-persona-actions .idn7-btn{padding:6px 12px;font-size:11.5px}
      .idn7-persona-msg{font-size:11.5px;line-height:1.5;margin:0 0 6px;padding:6px 9px;border-radius:8px;background:rgb(9 19 32 / .6)}
      .idn7-persona-msg.ok{color:var(--ok);border:1px solid rgb(143 214 148 / .24)}
      .idn7-persona-msg.bad{color:var(--err);border:1px solid rgb(255 142 158 / .28)}
      .idn7-persona-list{margin:6px 0 0}
      .idn7-persona-item{border-top:1px solid var(--hair);padding:9px 0}
      .idn7-persona-item:first-child{border-top:0;padding-top:3px}
      .idn7-persona-main{display:flex;gap:10px;align-items:flex-start}
      .idn7-persona-copy{flex:1;min-width:0}
      .idn7-persona-text{font-size:12.5px;font-weight:650;line-height:1.55;word-break:break-word;color:var(--text)}
      .idn7-persona-kind{display:inline-block;font-size:10px;line-height:1.5;padding:1px 6px;margin-right:5px;border-radius:6px;
        color:rgb(164 224 240);background:rgb(95 211 232 / .10);border:1px solid rgb(95 211 232 / .22);vertical-align:1px}
      .idn7-persona-evidence{color:var(--dim);font-size:11.5px;margin-top:4px;line-height:1.6;word-break:break-word;
        padding-left:8px;border-left:2px solid rgb(142 186 224 / .18)}
      .idn7-persona-actions-cell{display:flex;gap:6px;flex-shrink:0}
      .idn7-persona-actions-cell .idn7-btn{padding:5px 10px;font-size:11px}
      .idn7-persona-adopted{margin-top:11px;padding:9px 11px;border-radius:var(--radius-sm);background:rgb(10 20 33 / .5);border:1px solid var(--hair)}
      .idn7-persona-adopted .t{font-size:11px;color:var(--idle);margin-bottom:4px}
      .idn7-persona-adopted .line{font-size:11.5px;color:var(--dim);line-height:1.65}
      .idn7-persona-more{display:block;margin:10px 0 2px;font:inherit;font-size:11.5px;font-weight:600;line-height:1.5;
        padding:6px 11px;border-radius:999px;cursor:pointer;color:var(--accent);
        border:1px solid rgb(95 211 232 / .24);background:rgb(17 43 59 / .45);transition:border-color .15s, background .15s}
      .idn7-persona-more:hover{border-color:rgb(95 211 232 / .5);background:rgb(22 57 76 / .62)}
      .idn7-drawer-mask{animation:idn7-fade-in .12s ease-out}
      @keyframes idn7-fade-in{from{opacity:0}to{opacity:1}}
      @media (prefers-reduced-motion: reduce){
        .idn7-card,.idn7-btn,.idn7-input,.idn7-switch input{transition:none}
        .idn7-light.warn .led{animation:none}
        .idn7-skel{animation:none}
      }
    `

    /* ===================================================================
       数据层：单入口 POST /identity-action（G55）
       =================================================================== */

    /**
     * 调面板接口。只接受一条路由和一个 POST —— 这是规格（G55），不是便车：
     * 多个 GET/PUT 路由 = 每条都要鉴权/限流/防缓存，迟早漏一条。
     *
     * @param {'data'|'danger'|'settings'|'settings.save'} action
     * @param {object} [body]
     */
    async function panelPost(action, body = {}, timeoutMs = TIMEOUT_MS) {
      const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : TIMEOUT_MS
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null
      const timer = ctrl ? setTimeout(() => ctrl.abort(), limit) : null
      try {
        // 相对路径 fetch：同源、不用管端口（旧版 client 也是这么写的，宿主里可用）。
        const res = await fetch(PANEL_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, ...body }),
          signal: ctrl ? ctrl.signal : undefined,
        })
        const json = await res.json().catch(() => null)
        if (!json) return { ok: false, error: `接口返回的不是 JSON（HTTP ${res.status}）` }
        return json
      } catch (err) {
        const aborted = err && (err.name === 'AbortError' || /abort/i.test(String(err.message)))
        return { ok: false, error: aborted ? `请求超时（${limit / 1000}s）` : String(err && err.message || err) }
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    /* ---------------- 小工具 ---------------- */

    const sevenDefs = [
      { key: 'joy', name: '喜', neg: false },
      { key: 'anger', name: '怒', neg: true },
      { key: 'sadness', name: '哀', neg: true },
      { key: 'fear', name: '惧', neg: true },
      { key: 'love', name: '爱', neg: false },
      { key: 'hate', name: '恶', neg: true },
      { key: 'desire', name: '欲', neg: false },
    ]
    const needDefs = [
      { key: 'social', name: '社交' },
      { key: 'rest', name: '休息' },
      { key: 'curiosity', name: '好奇' },
    ]
    const STAGE_DEFS = [
      { id: 'know', nm: '认得', cr: '说过话就算：事件 ≥ 1' },
      { id: 'remember', nm: '记得', cr: '往事被召回 ≥ 1 次' },
      { id: 'care', nm: '在意', cr: '好感 ≥ 0 且 事件 ≥ 3' },
      { id: 'close', nm: '亲近', cr: '好感 ≥ +5 且 事件 ≥ 3' },
    ]

    function fmtNum(v) {
      if (v == null || Number.isNaN(Number(v))) return '—'
      return Number(v).toLocaleString('zh-CN')
    }
    function fmtBytes(n) {
      const v = Number(n) || 0
      if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`
      if (v >= 1024) return `${Math.round(v / 1024)} KB`
      return `${v} B`
    }
    function fmtTime(at) {
      if (!at) return '—'
      const d = new Date(Number(at))
      if (Number.isNaN(d.getTime())) return '—'
      const p = (x) => String(x).padStart(2, '0')
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }
    function clamp01(v) {
      const n = Number(v)
      if (!Number.isFinite(n)) return 0
      return Math.max(0, Math.min(1, n))
    }
    function pct(v) {
      return `${Math.round(clamp01(v) * 100)}%`
    }

    /**
     * 进度条四边界（规格 v3 / demo 底部 F 表，客户端这份是复刻）：
     *   分母 0 或负 → 显示「暂无」，不画 0% 的假装（0% 和 0 不是一回事）
     *   负值 → 钳 0
     *   超上限 → 钳 100%，但**文字仍显示真值**
     *   不许从 0 重播动画
     */
    function barModel(value, max) {
      const v = Number(value)
      const m = Number(max)
      if (v == null || Number.isNaN(v)) return { shown: 0, ratio: 0, text: '暂无', over: false }
      if (!(m > 0)) return { shown: 0, ratio: 0, text: '暂无', over: false }
      const over = v > m
      const ratio = Math.max(0, v) / m
      const shown = Math.min(1, ratio)
      const text = over ? `${v} / ${m}` : pct(ratio)
      return { shown, ratio, text, over }
    }

    /* ---------------- 通用小部件（与 demo 一一对应） ---------------- */

    function Card({ title, children, field, badge, badgeKind }) {
      return h('div', { className: 'idn7-card' },
        h('h3', null,
          h('span', { className: 'dot' }),
          title,
          badge ? h('span', { className: `idn7-badge ${badgeKind ?? 'new'}` }, badge) : null,
          field ? h('span', { className: 'field', title: field }, field) : null,
        ),
        children,
      )
    }

    function Section({ idx, title, cite, children }) {
      return h('section', { className: 'idn7-section' },
        h('h2', null,
          idx ? h('span', { className: 'idx' }, idx) : null,
          title,
          cite ? h('span', { className: 'cite' }, cite) : null,
        ),
        children,
      )
    }

    function Kpi({ t, v, n, cls }) {
      return h('div', { className: `idn7-kpi${cls ? ` ${cls}` : ''}` },
        h('span', { className: 't' }, t),
        h('span', { className: 'v' }, v),
        h('span', { className: 'n' }, n),
      )
    }

    function Light({ state, name, why }) {
      const cls = state === 'on' ? 'on' : state === 'warn' ? 'warn' : 'off'
      return h('div', { className: `idn7-light ${cls}` },
        h('div', { className: 'h' }, h('span', { className: 'led' }), name),
        h('span', { className: 'why' }, why),
      )
    }

    function BarRow({ name, value, max, text }) {
      const m = barModel(value, max)
      return h('div', { className: 'idn7-bar-row' },
        h('span', null, name),
        h('div', { className: 'track' }, h('div', { className: 'fill', style: { width: `${Math.round(m.shown * 100)}%` } })),
        h('span', { className: 'num' }, text ?? m.text),
      )
    }

    function Kv({ items }) {
      return h('div', { className: 'idn7-kv' },
        items.map((it, i) => h('span', { key: i }, it),
      ))
    }

    /* ---------------- 三态（脚手架放这里，各卡片复用） ---------------- */

    function Skeleton({ width = '60%' }) {
      return h('div', { className: 'idn7-skel', style: { width } })
    }

    function Empty({ children }) {
      return h('p', { className: 'idn7-empty' }, children)
    }

    function ErrorBox({ children, onRetry }) {
      return h('div', null,
        h('div', { className: 'idn7-error' }, children),
        onRetry ? h('button', { className: 'idn7-btn', style: { marginTop: '10px' }, onClick: onRetry }, '重试') : null,
      )
    }

    /* ===================================================================
       ① 她怎么样
       =================================================================== */

    function RelationCard({ sum }) {
      const rel = sum?.relation
      const stage = rel?.stage ?? null
      return h(Card, { title: '你和她', field: 'relation.stage', badge: '已接', badgeKind: 'have' },
        h('ul', { className: 'idn7-stages' },
          STAGE_DEFS.map((s) => {
            const on = stage === s.id
            return h('li', { key: s.id, className: on ? 'on' : undefined },
              h('span', { className: 'nm' }, s.nm, on ? h('span', { className: 'now' }, '← 现在') : null),
              h('span', { className: 'cr' }, s.cr),
            )
          }),
        ),
        h('div', { className: 'idn7-sub' },
          rel
            ? `现在：${rel.word ?? '—'} · 好感事件 ${fmtNum(rel.events)} 次${rel.score != null ? ` · 刻度 ${rel.score}` : ''}`
            : '还没和她说过话 —— 说过一句就会出现在「认得」。',
        ),
      )
    }

    function VitalCard({ sum }) {
      const v = sum?.vital
      const okClass = (ok) => (ok ? 'idn7-v-ok' : 'idn7-v-idle')
      return h(Card, { title: '她活着吗', field: 'vital.*', badge: '已接', badgeKind: 'have' },
        h('div', { className: 'idn7-vitals' },
          v ? [
            ['情绪', v.mood, '在变'],
            ['记忆', v.memory, '停着'],
            ['好感', v.bond, '没有'],
            ['立场', v.stance, '没有'],
          ].map(([name, cell, idleWord]) => h('div', { key: name, className: okClass(cell?.ok) },
            h('span', { className: 'k' }, name),
            h('span', { className: 'v' }, cell?.ok ? '在变' : idleWord),
            h('span', { className: 'n' }, cell?.note ?? '取不到'),
          )) : h('p', { className: 'idn7-empty' }, '拿不到健康数据'),
        ),
      )
    }

    function TodayCard({ sum }) {
      const t = sum?.today ?? {}
      const vs = Number(t.videoSeconds) || 0
      return h(Card, { title: '今天', field: 'today.{draws,videos,videoSeconds,replies,silents,openPromises}', badge: '已接', badgeKind: 'have' },
        h('div', { className: 'idn7-kpis' },
          h(Kpi, { t: '今日出图', v: fmtNum(t.draws), n: 'draw.ok' }),
          h(Kpi, { t: '今日出视频', v: fmtNum(t.videos), n: vs > 0 ? `共 ${vs.toFixed(1)} 秒` : 'video.ok' }),
          h(Kpi, { t: '今日改图', v: fmtNum(t.edits), n: 'draw.edit' }),
          h(Kpi, { t: '今日开口', v: fmtNum(t.replies), n: 'reply.out' }),
          h(Kpi, { t: '选择不说', v: fmtNum(t.silents), n: 'reply.silent' }),
          h(Kpi, { t: '待办承诺', v: fmtNum(t.openPromises), n: 'open' }),
        ),
      )
    }

    function FeaturesCard({ sum }) {
      const draw = sum?.draw
      const voice = sum?.voice
      const channel = sum?.channel
      const llm = sum?.llm
      const video = sum?.video
      const chState = channel?.state ?? 'unknown'
      const chOn = chState === 'open' || chState === 'online'
      const llmOn = Boolean(llm && llm.effort) && llm.configured !== false
      const voiceOn = Boolean(voice && voice.engine && voice.silk)
      const videoOn = Boolean(video && video.enabled && video.unetHigh && video.unetLow)
      const drawOn = Boolean(draw && draw.ok !== false && !draw.__error)
      return h(Card, { title: '功能状态', field: 'features.*', badge: '已接', badgeKind: 'have' },
        h('div', { className: 'idn7-lights' },
          h(Light, {
            state: drawOn ? 'on' : 'off',
            name: '生图',
            why: drawOn ? `可用 · 不依赖模型余额${draw?.quota?.perUserPerDay != null ? ` · 今日 ${fmtNum(draw.used)}/${fmtNum(draw.quota.perUserPerDay)}` : ''}` : `灭 · ${draw?.__error ?? '额度取不到'}`,
          }),
          h(Light, {
            state: voiceOn ? 'on' : (voice ? 'warn' : 'off'),
            name: '语音',
            why: voiceOn ? `可用 · ${voice?.engine ?? 'engine'}` : voice ? `检查中 · 引擎 ${voice?.engine ? '✓' : '✗'} / silk ${voice?.silk ? '✓' : '✗'}` : '检查中 · 诊断没过',
          }),
          h(Light, {
            state: videoOn ? 'on' : 'off',
            name: '视频',
            why: videoOn
              ? `可用 · ${video?.seconds ?? 5} 秒 ${video?.width ?? 832}×${video?.height ?? 480} · ${video?.steps ?? 4} 步 · 档 ${video?.quality || '标准'}${video?.template ? ` · 模板 ${video.template}` : ''}`
              : (video ? `关 · 设置→视频 里打开` : '检查中 · 取不到视频配置'),
          }),
          h(Light, {
            state: chOn ? 'on' : (chState === 'unknown' ? 'warn' : 'off'),
            name: '通道 qq',
            why: chOn ? `在线${channel?.selfId ? ` · ${channel.selfId}` : ''}` : `灭 · ${chState === 'offline' ? 'QQ 侧没连上' : chState === 'off' ? '未配置地址' : '连接状态未知'}`,
          }),
          h(Light, {
            state: drawOn && draw?.edit?.faceLock !== undefined ? 'on' : 'off',
            name: '改图',
            why: drawOn
              ? `可用 · 发图 +「编辑：…」· 脸锁 ${draw?.edit?.faceLock === false ? '关' : '开'}${draw?.edit?.python ? '' : '（python 没填）'}`
              : '灭 · 出图都不通，编辑也走不了',
          }),
          h(Light, {
            state: llm?.local?.enabled ? 'on' : 'warn',
            name: '本机模型',
            why: llm?.local?.enabled
              ? `兜底开 · ${String(llm.local.model ?? '').split(':').pop() || '未选模型'} · 用途：聊天/蒸馏/提示词`
              : '备着 · 云端没余额/超时才接（设置→对话→本机模型）',
          }),
          h(Light, {
            state: llmOn ? 'on' : 'off',
            name: '模型',
            why: llmOn ? `${llm?.model ?? ''} · ${llm?.effort}${llm?.effortSource ? `（${llm.effortSource}）` : ''}` : `灭 · ${llm?.configured === false ? '未配置 provider' : (llm?.error ?? '契约不匹配')}`,
          }),
        ),
        h('div', { className: 'idn7-notice', style: { marginTop: 10 } },
          '新画图能力（已真机验证）：',
          h('code', null, '#矩阵 101,202,303,404 <描述>'), ' 按种子批量出 2–6 张；',
          h('code', null, '#差分 表情|动作|服装 <带角色锁定的描述>'), ' 固定角色出 4 张差分。',
          ' 用法与示例见 ', h('code', null, '#画帮助'), '。',
        ),
        h('div', { className: 'idn7-notice', style: { marginTop: 6 } },
          '编辑与修复（已真机验证）：',
          h('code', null, '#换装 / #换背景 / #换天气'), ' 带原图改指定部分；',
          h('code', null, '#局部重绘 <改动>'), ' 带原图 + 白改黑留 mask；',
          h('code', null, '#消除 / #修手 / #修脸 / #修丝袜'), ' 可带 mask 局部修复；',
          h('code', null, '#重打光 / #老图修复 / #抠图'), '；',
          h('code', null, '#扩图 16:9|16:10 ...'), ' 向外扩画幅。',
        ),
        h('div', { className: 'idn7-notice', style: { marginTop: 6 } },
          '控制与群像（已真机验证）：',
          h('code', null, '#线稿上色 / #边缘锁 / #区域'), '（仅 SD15）；',
          h('code', null, '#细节增强 <要求>'), ' 原图+mask；',
          h('code', null, '#三视图 <角色描述>'), ' ',
          h('code', null, '#群像 2|3|4|5 <场景> | <角色...>'), '；',
          h('code', null, '#街景群像 5 ... / #主次景深 ...'), '；',
          h('code', null, '#差分 动作|服装 ...'), ' 也已真机 4/4。',
        ),
        h('div', { className: 'idn7-notice', style: { marginTop: 6 } },
          '模板与材质（已真机验证）：',
          h('code', null, '#电脑壁纸 2560x1440 / #手机壁纸 1536x2048 / #电影宽银幕 2520x1080'), '；',
          h('code', null, '#轻小说封面 <书名> | <作者> | <描述> / #卡牌排版 <名字> | <描述>'), ' 本地中文版式；',
          h('code', null, '#九宫格 <描述> / #超分 / #无字净图'), '；',
          h('code', null, '#材质 黑丝|金属|皮革|丝绸|战损|真实皮肤 <描述>'), '。',
        ),
        h('div', { className: 'idn7-notice', style: { marginTop: 6 } },
          '批量与自动化（已真机验证）：',
          h('code', null, '#参数矩阵 101,202 | 4,6 <描述>'), ' 种子×步数矩阵；',
          h('code', null, '#批量任务 <描述1> ; <描述2>'), ' 任务表/自动归档；',
          h('code', null, '#任务表 [id]'), ' 查状态；',
          h('code', null, '#续跑 [id]'), ' 断点续跑（夜间/显存余量阈值守卫会暂停）。',
        ),
        h('div', { className: 'idn7-notice', style: { marginTop: 6 } },
          '多图/风格/概念（已真机验证）：',
          h('code', null, '#多图参考 <融合要求>'), ' 带 2 张参考图；',
          h('code', null, '#风格迁移 <目标风格>'), ' 带原图；',
          h('code', null, '#风格混合 <描述>'), ' 双风格 LoRA；',
          h('code', null, '#白模渲染 <描述>'), '（仅 SD15）；',
          h('code', null, '#室内概念 / #产品概念 / #建筑概念'), ' 仅概念设计。',
        ),
      )
    }

    function MoodCard({ sum }) {
      const m = sum && sum.moodSeven
      const seven = m?.seven ?? null
      const vals = sevenDefs.map((d) => ({ ...d, v: seven && typeof seven === 'object' ? clamp01(seven[d.key]) : null }))
      const baseline = 0.3
      return h(Card, { title: '七情', field: 'mood.seven', badge: '已接', badgeKind: 'have' },
        h('div', { className: 'idn7-moods' },
          vals.map((d) => h('div', { key: d.key, className: `m${d.neg ? ' neg' : ''}` },
            h('div', { className: 'bar' },
              h('div', { className: 'base' }),
              h('div', { className: 'fill', style: { height: `${Math.round(Math.max(0.02, d.v ?? 0) * 100)}%` } }),
            ),
            h('span', { className: 'nm' }, d.name),
            h('span', { className: 'vl' }, d.v == null ? '—' : d.v.toFixed(2)),
          )),
        ),
        h(Kv, {
          items: [
            h('span', { key: 0 }, '基线 ', h('b', null, baseline.toFixed(2)), '（虚线）'),
            h('span', { key: 1 }, '正负倾向 ', h('b', null, m?.valence == null ? '—' : m.valence.toFixed(3))),
            h('span', { key: 2 }, '强度 ', h('b', null, m?.intensity == null ? '—' : m.intensity.toFixed(2))),
          ],
        }),
      )
    }

    function NeedsCard({ sum }) {
      const needs = sum?.moodSeven?.needs ?? null
      return h(Card, { title: '需求', field: 'weights.NEEDS', badge: '已接', badgeKind: 'have' },
        needDefs.map((d) => h(BarRow, {
          key: d.key,
          name: d.name,
          value: needs && typeof needs === 'object' ? clamp01(needs[d.key]) : 0,
          max: 1,
          text: needs && typeof needs === 'object' ? clamp01(needs[d.key]).toFixed(2) : '—',
        })),
      )
    }

    /* ===================================================================
       ④ 她怎么想
       =================================================================== */

    function ThoughtsCard({ sum }) {
      const items = Array.isArray(sum?.thoughts) ? sum.thoughts : null
      return h(Card, { title: '最近三次' },
        !items || items.length === 0
          ? h('p', { className: 'idn7-empty' }, '还没有思考链落盘。思考「数字对不上」→ 决定「群里不说」→ 私聊再说，三段都看得见，才叫「她是怎么想的」。')
          : h('ul', { className: 'idn7-thoughts' }, items.map((t, i) => h('li', { key: i },
              h('span', { className: 'idn7-when' }, fmtTime(t.at)),
              h('span', { className: 'idn7-gist' }, t.gist || t.topic || '（这次想得短，没留摘要）'),
            ))),
      )
    }

    function PersonaCard({ sum }) {
      const items = sum?.persona?.items ?? null
      return h(Card, { title: '人格', field: 'traits.list[]', badge: '已接', badgeKind: 'have' },
        items && items.length
          ? h('table', { className: 'idn7-table' },
              h('thead', null, h('tr', null, h('th', null, '特征'), h('th', null, '状态'), h('th', null, '证据'))),
              h('tbody', null, items.map((t, i) => h('tr', { key: i },
                h('td', null, t.topic || '—'),
                h('td', null, t.statusZh || '—'),
                h('td', { className: 'num' }, `${fmtNum(t.count)} 次`),
              ))),
            )
          : h('p', { className: 'idn7-empty' }, '还没有观察到稳定特征。要等她真的表现出习惯，才谈得上「她是什么样的」。'),
      )
    }

    function ValuesCard({ sum }) {
      const v = sum?.layers?.herMind?.values ?? null
      const t = v?.tendency ?? null
      const lean = !t ? '—' : t.leans === 'a' ? `偏说实话（${t.a} : ${t.b}）` : t.leans === 'b' ? `偏不伤人（${t.a} : ${t.b}）` : `各半（${t.a} : ${t.b}）`
      const judgments = Array.isArray(v?.judgmentItems) ? v.judgmentItems : []
      return h(Card, { title: '三观', field: 'values', badge: '阶段 4.5', badgeKind: 'new' },
        !v
          ? h('p', { className: 'idn7-empty' }, '还没有形成。要等记得住的人和事够多，才谈得上「她怎么看」。')
          : h('div', null,
              h('table', { className: 'idn7-table' },
                h('tbody', null,
                  h('tr', null, h('td', null, '自己的判断'), h('td', { className: 'num' }, `${fmtNum(v.judgments ?? 0)} 条`)),
                  h('tr', null, h('td', null, '回话记录'), h('td', { className: 'num' }, `${fmtNum(v.behaviors)} 条`)),
                  h('tr', null, h('td', null, '两难选择'), h('td', { className: 'num' }, `${fmtNum(v.choices)} 次`)),
                  h('tr', null, h('td', null, '说实话 / 不伤人'), h('td', null, lean)),
                )),
              judgments.length
                ? h('div', { style: { marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' } },
                    judgments.map((x, i) => h('div', { key: i, className: 'idn7-sub', style: { marginTop: 0, paddingTop: '6px' } },
                      h('b', null, x.topic || '她自己的判断'), '：', x.text)))
                : h('div', { className: 'idn7-sub' }, '还没有第一人称判断。她回复里出现「我觉得 / 我认为…」时会记在这里；「回话记录」只是行为流水，不是判断。'),
            ),
      )
    }

    function StanceCard({ sum }) {
      const stances = sum?.layers?.herMind?.stances ?? null
      return h(Card, { title: '立场', field: 'stance', badge: '已接', badgeKind: 'have' },
        h('table', { className: 'idn7-table' },
          h('tbody', null,
            h('tr', null, h('td', null, '默认站谁'), h('td', null, '你这边')),
            h('tr', null, h('td', null, '你错了怎么办'), h('td', null, '私下说，群里不纠正')),
            h('tr', null, h('td', null, '能不能不回'), h('td', null, '能')),
            stances && stances.length
              ? h('tr', null, h('td', null, '自己形成的'), h('td', null, stances.map((x) => x.topic).join('、')))
              : h('tr', null, h('td', null, '自己形成的'), h('td', null, '还没有具体立场；多聊几次，她会自己形成')),
          ),
        ),
      )
    }

    /* ===================================================================
       ③ 认识谁
       =================================================================== */

    function GrowthCard({ sum }) {
      const g = sum?.layers?.herMind?.growth ?? null
      if (!g || !g.stage) return h(Card, { title: '成长', field: 'growth' }, h('p', { className: 'idn7-empty' }, '还没有成长数据：等她记得住你，这里才谈得上「到哪一档」。'))
      const score = Number(g.bond?.score ?? 0)
      const events = Number(g.bond?.events ?? 0)
      const views = Number(g.judgments?.count ?? 0)
      let hint = '先让她记住 5 件关于你的事（具体的人、事、时间，别只说「今天好累」）。'
      if (g.stage === 'remembering') {
        const needScore = Math.max(0, 5 - score)
        const needEvents = Math.max(0, 3 - events)
        hint = needScore > 0 || needEvents > 0
          ? `还差 ${needScore} 分好感、${needEvents} 次变动：夸她一次 +2 · 被她惹到道一次歉 +1 · 隔 6 小时再来找她 +1（同一类事限一次，刷屏不涨）`
          : '好感够了：再让她立住一条关于你的「看法」就进下一档。'
      } else if (g.stage === 'caring') {
        hint = views > 0
          ? '看法有了：保持真实，她会自己判断什么时候该站你这边。'
          : '还差 1 条「看法」：同一类事再发生一次——再被夸一次→立「爱夸人」，被凶两次→立「爱凶人」。'
      } else if (g.stage === 'close') {
        hint = '已经到「亲近」：她会用自己的判断说话；被凶、被敷衍照样会退。'
      }
      return h(Card, { title: '成长', field: 'growth', badge: '阶段 4', badgeKind: 'new' },
        h('table', { className: 'idn7-table' },
          h('tbody', null,
            h('tr', null, h('td', null, '现在'), h('td', null, `${g.name || g.stage} · ${g.look || ''}`)),
            h('tr', null, h('td', null, '好感'), h('td', { className: 'num' }, `${fmtNum(score)} 分 · ${fmtNum(events)} 次变动`)),
            h('tr', null, h('td', null, '看法'), h('td', { className: 'num' }, `${fmtNum(views)} 条`)),
            h('tr', null, h('td', null, '还差什么'), h('td', null, hint)),
          ),
        ),
        h('p', { className: 'idn7-note' }, '看能力不看时间；亲密度会退、事实不会退。'),
      )
    }

    function PeopleCard({ sum }) {
      const others = sum?.layers?.others
      const items = others?.items ?? null
      return h(Card, { title: '人卡', field: 'people[]', badge: '阶段 3', badgeKind: 'new' },
        items && items.length
          ? h('table', { className: 'idn7-table' },
              h('thead', null, h('tr', null, h('th', null, '谁'), h('th', null, '关系'), h('th', null, '印象'))),
              h('tbody', null, items.map((x, i) => h('tr', { key: i },
                h('td', null, x.who ?? x.name ?? '—'),
                h('td', null, x.relation ?? x.word ?? '—'),
                h('td', null, x.impression ?? x.note ?? '—'),
              ))),
            )
          : h('p', { className: 'idn7-empty' }, '还没有人物卡。记忆现在存的是「发生过事」，不是「这个人」。'),
        h('div', { className: 'idn7-sub' }, '这一档不是「她能做什么」，是「她记得住谁」。'),
      )
    }

    /** 学习行：左名右值（2026-12-14 主人在面板找不到蒸馏） */
    function LearnRow({ k, v }) {
      return h('div', { className: 'idn7-learnrow' }, h('span', null, k), h('b', null, v))
    }

    /** 出图学习卡：经验/反例/蒸馏卡片/最近一次蒸馏 */
    function LearnDrawCard({ sum }) {
      const d = sum?.learning?.draw
      if (!d) return h(Empty, null, '取不到学习库（文件坏了或在别的盘）')
      const file = String(d.file ?? '')
      const short = file.split(/[\\/]/).slice(-1)[0] || file
      return h('div', null,
        h(LearnRow, { k: '学习库', v: file ? h('span', { title: file }, short) : '—' }),
        h(LearnRow, { k: '出图经验', v: (d.experience ?? 0) + ' 条' }),
        h(LearnRow, { k: '反例', v: (d.negatives ?? 0) + ' 条' }),
        h(LearnRow, { k: '蒸馏卡片', v: (d.learned ?? 0) + ' 条' }),
        h(LearnRow, { k: '每多少条一蒸', v: (d.every ?? 12) + ' 条' }),
        h(LearnRow, { k: '最近蒸馏', v: fmtClock(d.lastDistillAt) }),
        h(LearnRow, { k: '开关', v: d.enabled ? '开' : '关（设置→学习与蒸馏）' }),
        h('div', { className: 'idn7-sub' }, d.exists ? '经验与卡片都存在上面那个文件里；设置页「学习与蒸馏」能改开关与路径。' : '学习库文件还没建：画几张图后会自动攒经验。'),
      )
    }

    /** 人格蒸馏卡：看候选 + 直接蒸/采纳/拒绝（不必再回到群里发指令） */
    function LearnPersonaCard({ sum, onRefresh }) {
      const p = sum?.learning?.persona
      const [busy, setBusy] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const [err, setErr] = React.useState('')
      const [showAll, setShowAll] = React.useState(false)
      if (!p) return h(Empty, null, '取不到人格蒸馏库')
      const items = Array.isArray(p.items) ? p.items : []
      const adoptedItems = Array.isArray(p.adoptedItems) ? p.adoptedItems : []
      const KIND_LABELS = { principle: '待人原则', catchphrase: '口头禅', taboo: '雷区', preference: '偏好' }
      const COLLAPSED = 6
      // 新蒸出来的先看；编号仍是存储顺序（#人设 采纳 N 不因面板排序而错位）。
      const ordered = items
        .map((c, i) => ({ ...c, no: Number.isInteger(c.index) ? c.index + 1 : i + 1 }))
        .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0) || a.no - b.no)
      const shown = showAll ? ordered : ordered.slice(0, COLLAPSED)
      const run = async (tag, fn) => {
        if (busy) return
        setBusy(tag)
        setMsg('')
        setErr('')
        try {
          await fn()
        } catch (e) {
          setErr(String(e?.message ?? e))
        } finally {
          setBusy('')
        }
      }
      const distill = () => run('distill', async () => {
        const r = await panelPost('persona.distill', {}, 200000)
        if (!r.ok) { setErr(r.error ?? r.code ?? '蒸馏没成'); return }
        setMsg(`蒸好了：新提 ${r.data?.added ?? 0} 条，候选共 ${r.data?.total ?? 0} 条。`)
        await onRefresh?.()
      })
      const decide = (kind, item) => run(`${kind}:${item.id}`, async () => {
        const r = await panelPost(kind === 'adopt' ? 'persona.adopt' : 'persona.reject', { id: item.id })
        if (!r.ok) { setErr(r.error ?? r.code ?? '没办成'); return }
        setMsg(kind === 'adopt' ? `已采纳「${item.text}」，会带进人设。` : `已删掉候选「${item.text}」。`)
        await onRefresh?.()
      })
      const toggle = () => run('toggle', async () => {
        const r = await panelPost('settings.save', { patch: { 'persona.distill.enabled': !p.enabled } })
        if (!r.ok) { setErr(r.error ?? r.code ?? '没改成'); return }
        setMsg(p.enabled ? '已关掉自动蒸馏。' : '已打开自动蒸馏。')
        await onRefresh?.()
      })
      const stop = (e) => e.stopPropagation()
      const busyBtn = (tag, label, onClick, cls = '') => h('button', {
        className: `idn7-btn${cls}`,
        disabled: Boolean(busy),
        onClick,
        onKeyDown: stop,
      }, busy === tag ? '…' : label)
      return h('div', null,
        h(LearnRow, { k: '候选', v: (p.candidates ?? 0) + ' 条' }),
        h(LearnRow, { k: '已采纳', v: (p.adopted ?? 0) + ' 条' }),
        h(LearnRow, { k: '最近蒸馏', v: fmtClock(p.lastDistillAt) }),
        h(LearnRow, { k: '自动蒸馏', v: p.enabled ? '开' : '关' }),
        h(LearnRow, { k: '数据文件', v: p.file ? h('span', { title: p.file }, String(p.file).split(/[\\/]/).slice(-1)[0]) : '—' }),
        h('div', { className: 'idn7-persona-actions' },
          busyBtn('distill', '蒸一锅候选', distill, ' primary'),
          busyBtn('toggle', p.enabled ? '关掉自动蒸馏' : '打开自动蒸馏', toggle),
        ),
        msg ? h('div', { className: 'idn7-persona-msg ok' }, msg) : null,
        err ? h('div', { className: 'idn7-persona-msg bad' }, err) : null,
        ordered.length
          ? h('div', { className: 'idn7-persona-list' }, shown.map((c, i) => h('div', {
              key: c.id || i,
              className: 'idn7-persona-item',
            },
              h('div', { className: 'idn7-persona-main' },
                h('div', { className: 'idn7-persona-copy' },
                  h('div', { className: 'idn7-persona-text' },
                    h('span', { className: 'idn7-persona-kind' }, KIND_LABELS[c.kind] ?? '习惯'),
                    `${c.no}. ${c.text}`),
                  c.evidence ? h('div', { className: 'idn7-persona-evidence' }, `原话：${c.evidence}`) : null,
                ),
                h('div', { className: 'idn7-persona-actions-cell' },
                  busyBtn(`adopt:${c.id}`, '采纳', () => decide('adopt', c)),
                  busyBtn(`reject:${c.id}`, '不要', () => decide('reject', c)),
                ),
              ),
            )))
          : h('p', { className: 'idn7-empty', style: { margin: '8px 0' } }, '候选区现在是空的。可以点「蒸一锅候选」，或等自动蒸馏。'),
        ordered.length > COLLAPSED
          ? h('button', {
              type: 'button',
              className: 'idn7-persona-more',
              onClick: () => setShowAll((v) => !v),
              onKeyDown: stop,
            }, showAll ? `收起，只看最新 ${COLLAPSED} 条` : `展开全部 ${ordered.length} 条（按最新在前）`)
          : null,
        adoptedItems.length
          ? h('div', { className: 'idn7-persona-adopted' },
              h('div', { className: 't' }, '已采纳（会带进人设）：'),
              adoptedItems.map((c, i) => h('div', { key: c.id || i, className: 'line' }, `· ${c.text}`)))
          : null,
        h('div', { className: 'idn7-sub' }, '候选只是候选；点「采纳」才会写进人设。面板按最新在前展示，编号仍对应指令「#人设 采纳 N / 拒绝 N」。'),
      )
    }

    function MemoryCard({ sum }) {
      const mem = sum?.memory ?? {}
      const used = Number(mem.count) || 0
      const cap = Number(mem.cap) || 1200
      const injected = Number(mem.injectedToday ?? 0) || 0
      const replies = Number(sum?.today?.replies ?? 0) || 0
      const rate = replies > 0 ? Math.round((injected / replies) * 100) : 0
      return h(Card, { title: '记忆', field: 'memory.{used,cap,domains}', badge: '已接', badgeKind: 'have' },
        h(BarRow, { name: '占用', value: used, max: cap, text: `${fmtNum(used)} / ${fmtNum(cap)}` }),
        h('table', { className: 'idn7-table', style: { marginTop: '8px' } },
          h('tbody', null,
            h('tr', null, h('td', null, '分域数'), h('td', { className: 'num' }, mem.scopes != null ? fmtNum(mem.scopes) : '—')),
            h('tr', null, h('td', null, '注入条数'), h('td', { className: 'num' }, `${injected} / 3`)),
            h('tr', null, h('td', null, '注入率'), h('td', { className: 'num' }, `${rate}%（目标 10~20%）`)),
          ),
        ),
        h('div', { className: 'idn7-sub' }, '注入率是健康指标：太低说明「记了不用」，太高说明塞太多会降智。'),
      )
    }

    /* ===================================================================
       系统
       =================================================================== */

    function ChannelCard({ sum }) {
      const ch = sum?.channel
      const CAP_LABELS = {
        images: '收图片', voice: '收语音', recall: '撤回', react: '表情回应',
        groupAllMessages: '群全体消息', groupCard: '群名片', memberList: '成员列表',
        recallEvent: '撤回事件', pokeEvent: '戳一戳', mergedForwardIn: '收合并转发',
        reactionEvent: '回应事件', quoteOut: '引用发送', voiceOut: '发语音',
        fileOut: '发文件', videoOut: '发视频', groupAdmin: '群管理',
        realUsage: '真实用量', sst: '语音转文字', roster: '群名单', mergedForwardOut: '发合并转发',
      }
      const caps = Array.isArray(ch?.caps) ? ch.caps : []
      const stateText = ch?.state === 'open' ? '在线' : (ch?.state ?? '—')
      const tg = ch?.telegram ?? null
      const tgState = tg?.state === 'open' ? '在线' : (tg?.state ?? '—')
      const tgCaps = Array.isArray(tg?.caps) ? tg.caps : []
      return h(Card, { title: '通道', field: 'registry.channels[]', badge: '已接', badgeKind: 'have' },
        ch
          ? h('div', null,
              h('table', { className: 'idn7-table' },
                h('tbody', null,
                  h('tr', null, h('td', null, 'QQ 状态'),
                    h('td', null, h('span', { className: `idn7-state ${ch.state === 'open' ? 'ok' : 'bad'}` }, stateText))),
                  h('tr', null, h('td', null, 'QQ 账号'), h('td', null, ch.selfId ?? '—')),
                  h('tr', null, h('td', null, 'Telegram 状态'),
                    h('td', null, tg
                      ? h('span', { className: `idn7-state ${tg.state === 'open' ? 'ok' : 'bad'}` },
                          tg.configured ? tgState : '未配置（设置→通道 填 token）')
                      : '—')),
                  h('tr', null, h('td', null, 'Telegram bot'),
                    h('td', null, tg?.bot ? `@${tg.bot}` : (tg?.configured ? '连接中' : '—'))),
                  h('tr', null, h('td', null, '最近收到'), h('td', null, fmtTime(ch.lastSeenAt))),
                ),
              ),
              h('div', { className: 'idn7-caps-title' }, `QQ 能力（${caps.length} 项）`),
              caps.length
                ? h('div', { className: 'idn7-caps' }, caps.map((c) => h('span', { key: c, className: 'idn7-cap', title: c }, CAP_LABELS[c] ?? c)))
                : h('p', { className: 'idn7-empty' }, '适配器还没报能力，QQ 可能没连上。'),
              tg?.configured
                ? h('div', null,
                    h('div', { className: 'idn7-caps-title' }, `Telegram 能力（${tgCaps.length} 项）`),
                    tgCaps.length
                      ? h('div', { className: 'idn7-caps' }, tgCaps.map((c) => h('span', { key: c, className: 'idn7-cap', title: c }, CAP_LABELS[c] ?? c)))
                      : h('p', { className: 'idn7-empty' }, 'Telegram 适配器还没报能力（可能没连上）。'))
                : null,
              h('div', { className: 'idn7-caps-note' }, 'QQ 来自 can_* 探测；Telegram 为 Bot API 长轮询（文字/图片/视频）。'),
            )
          : h('p', { className: 'idn7-empty' }, '通道没接上。QQ 适配器在 channels/qq.js，Telegram 在 channels/telegram.js，靠 registry.registerChannel 接线。'),
      )
    }

    function TelegramCard({ sum }) {
      const tg = sum?.channel?.telegram ?? null
      const configured = Boolean(tg?.configured)
      const state = tg?.state === 'open' ? '在线（已开始长轮询）' : (tg?.state ?? '—')
      return h(Card, { title: 'Telegram', field: 'channel.telegram', badge: configured ? (tg?.state === 'open' ? '在线' : '已配置') : '未配置', badgeKind: configured ? 'have' : 'todo' },
        h('div', null,
          h('table', { className: 'idn7-table' },
            h('tbody', null,
              h('tr', null, h('td', null, '状态'), h('td', null, state)),
              h('tr', null, h('td', null, 'bot'), h('td', null, tg?.bot ? `@${tg.bot}` : '—')),
              h('tr', null, h('td', null, '最近收到'), h('td', null, fmtTime(tg?.lastSeenAt))),
              tg?.lastError ? h('tr', null, h('td', null, '最近错误'), h('td', null, String(tg.lastError).slice(0, 120))) : null,
            ),
          ),
          h('div', { className: 'idn7-caps-note' },
            configured
              ? '私聊直接聊；群里 @ 她 或回她一句才接话；命令同 QQ（#画 / #视频 / #画风 / #状态 / #帮助）。'
              : '还没填 token。到 设置 → 通道：填「Telegram bot token」（来路 BotFather），再开「Telegram 通道」。',
          ),
        ),
      )
    }

    const TICK_NAMES = {
      'tick:audit': '审计清理',
      'tick:mood': '情绪衰减',
      'tick:memory': '记忆蒸馏',
      'tick:traits': '人格复盘',
      'tick:promise': '承诺催办',
    }

    function everyText(ms) {
      const n = Number(ms) || 0
      if (n <= 0) return '—'
      if (n % 3600000 === 0) return `每 ${n / 3600000} 小时`
      if (n % 60000 === 0) return `每 ${n / 60000} 分钟`
      return `每 ${Math.round(n / 1000)} 秒`
    }

    function CronCard({ sum }) {
      const ticks = Array.isArray(sum?.ticks) ? sum.ticks : null
      return h(Card, { title: '定时任务', field: 'scheduler.tasks[]', badge: '已接', badgeKind: 'have' },
        ticks && ticks.length
          ? h('table', { className: 'idn7-table' },
              h('thead', null, h('tr', null, h('th', null, '任务'), h('th', null, '间隔'), h('th', null, '上次跑'))),
              h('tbody', null, ticks.map((t, i) => h('tr', { key: i },
                h('td', null, TICK_NAMES[t.id] ?? t.name ?? t.id ?? `#${i}`),
                h('td', null, everyText(t.everyMs)),
                h('td', null, fmtTime(t.lastRunAt)),
              ))),
            )
          : h('p', { className: 'idn7-empty' }, '定时任务还没武装 —— 插件启动时才注册 tick；预览/脚本里没启动就不显示，真机重启后这里会有行。'),
      )
    }

    function AuditCard({ sum }) {
      const a = sum?.audit
      const logs = sum?.logs
      const recent = Array.isArray(sum?.recent) ? sum.recent : null
      return h(Card, { title: '日志', field: 'logs.{lines,bytes,limits,recent}', badge: '已接', badgeKind: 'have' },
        h('div', { className: 'idn7-kpis' },
          h(Kpi, { t: '登记事件', v: fmtNum(a?.registered), n: a?.classes ? Object.keys(a.classes).length + ' 类' : '分类取不到' }),
          h(Kpi, { t: '当前占用', v: logs ? `${fmtNum(logs.lines)} 行` : '—', n: logs ? fmtBytes(logs.bytes) : '—' }),
          h(Kpi, { t: '上限', v: logs?.limits ? fmtNum(logs.limits.lines) : '—', n: logs?.limits ? `行 / ${fmtBytes(logs.limits.bytes)} / 留 ${logs.limits.days ?? 7} 天` : '—' }),
          h(Kpi, { t: '读取接口', v: a?.readable ? '2' : '0', n: 'auditStats + readAudit', cls: a?.readable ? 'ok' : 'off' }),
        ),
        recent && recent.length
          ? h('table', { className: 'idn7-table', style: { marginTop: '8px' } },
              h('thead', null, h('tr', null, h('th', null, '最近状态变更'), h('th', null, '时间'))),
              h('tbody', null, recent.map((r, i) => h('tr', { key: i },
                h('td', null, h('code', null, r.event ?? '—')),
                h('td', null, fmtTime(r.at)),
              ))),
            )
          : h('p', { className: 'idn7-empty', style: { marginTop: '8px' } }, '还没有状态变更记录。'),
        h('div', { className: 'idn7-sub' }, '三道闸：先按天（7 天）→ 再按行（2 万）→ 最后按字节（2 MB），从最旧的丢。'),
      )
    }

    function RisksCard({ sum }) {
      const risks = sum?.risks?.items ?? null
      return h(Card, { title: '风险', field: 'risks.items[]', badge: '已接', badgeKind: 'have' },
        risks && risks.length
          ? h('table', { className: 'idn7-table' },
              h('tbody', null, risks.map((r, i) => h('tr', { key: i },
                h('td', null, r.label ?? r.name ?? r.event ?? '—'),
                h('td', null, r.hint ?? r.detail ?? r.note ?? '—'),
              ))),
            )
          : h('p', { className: 'idn7-empty' }, '没有已知风险。'),
      )
    }

    /* ===================================================================
       设置（第二 tab）
       =================================================================== */

    const DANGER_ACTIONS = [
      { id: 'memory.clear', label: '清空全部记忆', hint: '记忆文件会被清空，无法恢复' },
      { id: 'traits.reset', label: '重置性格', hint: '所有 traits 回到观察中，已固化的会丢' },
      { id: 'audit.purge', label: '删除审计日志', hint: '历史记录清空，事后无法追溯' },
      { id: 'promise.cancelAll', label: '取消全部承诺', hint: '未完成的承诺全部作废' },
      { id: 'autonomy.pause', label: '暂停主动开口', hint: '随时可以再打开' },
      { id: 'draw.toggle', label: '关掉生图', hint: '随时可以再打开' },
    ]

    function DangerRow({ item }) {
      const CONFIRM_WORD = '确认'
      const [stage, setStage] = React.useState('idle') // idle | typing | busy | done | err
      const [typed, setTyped] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const run = async () => {
        setStage('busy')
        setMsg('')
        const r = await panelPost('danger', { op: item.id, typed })
        if (r.ok) { setStage('done'); setMsg(r.data?.message ?? '已执行'); setTyped('') }
        else { setStage('err'); setMsg(r.error ?? r.code ?? '执行失败') }
      }
      return h('tr', null,
        h('td', null, h('b', null, item.label)),
        h('td', null,
          h('div', { className: 'idn7-settings-ctl' },
            stage === 'typing' || stage === 'busy' || stage === 'err'
              ? h(React.Fragment, null,
                  h('input', {
                    className: 'idn7-input',
                    value: typed,
                    placeholder: '输入「确认」',
                    onChange: (e) => setTyped(e.target.value),
                    disabled: stage === 'busy',
                  }),
                  h('button', {
                    className: 'idn7-btn danger',
                    disabled: stage === 'busy' || typed.trim() !== CONFIRM_WORD,
                    onClick: run,
                  }, stage === 'busy' ? '执行中…' : '确认执行'),
                  h('button', { className: 'idn7-btn', onClick: () => { setStage('idle'); setTyped('') } }, '取消'),
                  stage === 'err' ? h('span', { className: 'bad' }, msg) : null,
                )
              : h(React.Fragment, null,
                  h('button', { className: 'idn7-btn danger', onClick: () => { setStage('typing'); setMsg('') } }, '执行'),
                  stage === 'done' ? h('span', { className: 'ok' }, msg) : null,
                ),
          ),
        ),
        h('td', { className: 'idn7-settings-why' }, item.hint),
      )
    }

    // 设置页分区：52 项画图配置挤成一张表根本找不到。
    // 按 id 前缀切成「MOSS / 动漫 / 成片 / LoRA / 排队 / 约束词…」小卡，每卡带条数。
    // 两张表：
    //   SETTING_SECTIONS —— 前缀级（draw.moss.* 全进「MOSS 引擎」）
    //   SETTING_EXACT    —— 单条级（draw.baseModel 这种不带节前缀的，必须单点名，否则会掉进
    //                       一个叫「draw」的无名桶里，主人看到的就是「引擎 1 项」+ 27 项的黑洞）
    // 分区 key 用 label 本身：video.width / video.height 都叫「画布」，要并成一张卡，别再出两张。
    const SETTING_SECTIONS = Object.freeze({
      'draw.moss': 'MOSS 引擎', 'draw.anime': '动漫', 'draw.cinematic': '成片档',
      'draw.loras': 'LoRA', 'draw.lora': 'LoRA', 'draw.queue': '排队',
      'draw.guard': '正向约束词', 'draw.guardWords': '正向约束词',
      'draw.style': '风格路由', 'draw.twoStage': '二采', 'draw.steps': '出图参数',
      'draw.sampler': '出图参数', 'draw.cfg': '出图参数', 'draw.width': '画布', 'draw.height': '画布',
      'draw.vae': 'VAE / 底模', 'draw.model': '底模', 'draw.engine': '引擎', 'draw.maxTokens': '提示词',
      'draw.timeout': '超时', 'draw.single': '单人', 'draw.custom': '自定义',
      'video.models': '底模 / 编码器', 'video.width': '画布', 'video.height': '画布',
      'video.seconds': '时长与帧率', 'video.fps': '时长与帧率', 'video.steps': '采样',
      'video.cfg': '采样', 'video.timeoutMs': '超时', 'video.outDir': '落盘', 'video': '视频开关',
      prompt: '提示词', memory: '记忆', mood: '情绪', promise: '承诺', voice: '语音',
      persona: '人设', traits: '性格', tool: '工具', web: '联网', state: '状态',
      comfyui: 'ComfyUI', llm: '模型通道', onebot: 'QQ', story: '经历', security: '安全',
      send: '发送', reasoning: '推理', panel: '面板',
      scope: '可见范围', transport: '传输', roles: '角色位', priv: '隐私',
    })

    // 单条级：draw 组里不带节前缀的散项，按功能归类（顺序即面板卡顺序）
    const SETTING_EXACT = Object.freeze({
      'draw.enabled': '开关与连接', 'draw.dmEnabled': '开关与连接', 'draw.serviceUrl': '开关与连接',
      'draw.workflowFile': '开关与连接', 'draw.workflowBranches': '开关与连接', 'draw.timeoutMs': '开关与连接',
      'draw.engine': '引擎与底模', 'draw.baseModel': '引擎与底模', 'draw.branch': '引擎与底模',
      'draw.characterLoraKrea2': '引擎与底模', 'draw.characterTrigger': '引擎与底模', 'draw.characterStrength': '引擎与底模',
      'draw.animeBaseModel': '引擎与底模', 'draw.animeModel': '引擎与底模', 'draw.animeStyleLora': '引擎与底模',
      'draw.canvasLongEdge': '画布',
      'draw.styleWords': '提示词与约束', 'draw.negative': '提示词与约束', 'draw.maxTokens': '提示词与约束',
      'draw.guardWords': '提示词与约束', 'draw.loraRules': '提示词与约束',
      'draw.autoLoraPick': '提示词与约束', 'draw.autoLoraMax': '提示词与约束',
      'draw.twoStage': '二采', 'draw.twoStageDenoise': '二采', 'draw.twoStageSteps': '二采',
      'draw.selfCheck': '自检与学习', 'draw.selfCheckRetry': '自检与学习', 'draw.selfCheckTimeoutMs': '自检与学习',
      'draw.learnEnabled': '自检与学习', 'draw.distillEvery': '自检与学习',
      'video.width': '画布', 'video.height': '画布', 'video.seconds': '时长与帧率', 'video.fps': '时长与帧率',
      'video.steps': '采样', 'video.cfg': '采样', 'video.timeoutMs': '超时', 'video.outDir': '落盘',
    })

    function sectionOf(id) {
      const exact = SETTING_EXACT[id]
      if (exact) return { key: 'sec/' + exact, label: exact }
      const seg = String(id).split('.')
      const two = seg.slice(0, 2).join('.')
      const label = SETTING_SECTIONS[two] ?? SETTING_SECTIONS[seg[0]]
      if (label) return { key: 'sec/' + label, label }
      return { key: 'raw/' + seg[0], label: seg[0] }
    }

    function settingsSections(group) {
      const out = []
      const idx = new Map()
      for (const it of group.items ?? []) {
        const s = sectionOf(it.id)
        if (!idx.has(s.key)) { idx.set(s.key, out.length); out.push({ key: s.key, label: s.label, items: [] }) }
        out[idx.get(s.key)].items.push(it)
      }
      return out
    }

    const SETTINGS_CATS = Object.freeze([
      { key: 'chat', label: '对话' },
      { key: 'memory', label: '记忆' },
      { key: 'persona', label: '人设' },
      { key: 'draw', label: '画图' },
      { key: 'video', label: '视频' },
      { key: 'skills', label: '技能' },
      { key: 'voice', label: '语音' },
      { key: 'channel', label: '通道' },
      { key: 'danger', label: '权限与审计' },
    ])
    const CAT_OF = new Map(SETTINGS_CATS.map((c) => [c.key, c.key]))
    function catOf(groupId) {
      return CAT_OF.get(String(groupId ?? '')) ?? 'chat'
    }

    function SettingsBody() {
      const [groups, setGroups] = React.useState(null)
      const [models, setModels] = React.useState([])
      const [phase, setPhase] = React.useState('loading')
      const [err, setErr] = React.useState('')
      const [patch, setPatch] = React.useState({})
      const [save, setSave] = React.useState({ phase: 'idle', msg: '' })
      const [cat, setCat] = React.useState(null)

      const load = React.useCallback(async () => {
        setPhase('loading'); setErr('')
        const r = await panelPost('settings')
        if (r.ok && r.data?.groups) {
          setGroups(r.data.groups); setModels(Array.isArray(r.data.models) ? r.data.models : []); setPhase('ready')
        }
        else { setPhase('error'); setErr(r.error ?? '读取设置失败') }
      }, [])
      React.useEffect(() => { load() }, [load])

      const setVal = (id, v) => setPatch((p) => ({ ...p, [id]: v }))
      const saveAll = async () => {
        if (!Object.keys(patch).length) return
        setSave({ phase: 'busy', msg: '' })
        const r = await panelPost('settings.save', { patch })
        if (r.ok && r.data?.groups) {
          setGroups(r.data.groups); setPatch({}); setSave({ phase: 'done', msg: '已保存' })
          if (Array.isArray(r.data.models)) setModels(r.data.models)
        } else {
          const detail = Array.isArray(r.errors) ? r.errors.map((x) => x.error ?? x).join('；') : (r.error ?? '保存失败')
          setSave({ phase: 'err', msg: detail })
        }
      }

      if (phase === 'loading') return h('div', null,
        h(Skeleton, { width: '40%' }),
        h('div', { style: { marginTop: '8px' } }, h(Skeleton, { width: '70%' })),
      )
      if (phase === 'error') return h(ErrorBox, { onRetry: load }, `设置读不到：${err}`)

      const dirty = Object.keys(patch).length
      const secs = (groups ?? []).flatMap((g) => settingsSections(g).map((sec) => ({
        key: g.id + '/' + sec.key,
        g,
        sec,
        cat: catOf(g.id),
      })))
      const cats = SETTINGS_CATS
        .map((c) => ({ ...c, n: secs.filter((s) => s.cat === c.key).length }))
        .filter((c) => c.n > 0 || c.key === 'skills')
      const active = cat && cats.some((c) => c.key === cat) ? cat : (cats[0]?.key ?? 'chat')
      const shown = active === 'skills' ? [] : secs.filter((s) => s.cat === active)
      return h('div', null,
        h('div', { className: 'idn7-subtabs' }, cats.map((c) => h('button', {
          key: c.key,
          className: `idn7-subtab${active === c.key ? ' on' : ''}`,
          onClick: () => setCat(c.key),
        }, c.label, h('span', { className: 'n' }, String(c.n))))),
        h('div', { className: 'idn7-settings-grid' },
          active === 'skills' ? h(SkillsCard) : null,
          active === 'draw' && models.length ? h(Card, {
            key: 'draw.models',
            title: '引擎 / 底模清单',
            badge: `${models.length} 个 · ${new Set(models.map((m) => m.arch)).size} 个引擎`,
            badgeKind: 'ext',
            field: '只读 · #底模 表',
          },
            h('table', { className: 'idn7-table' },
              h('thead', null, h('tr', null,
                h('th', null, '底模'), h('th', null, '定位'), h('th', null, '耗时'), h('th', null, '结论'),
              )),
              h('tbody', null, models.map((m) => h('tr', { key: m.key ?? m.name },
                h('td', null, String(m.name ?? '')),
                h('td', null, `${m.arch ?? ''} · ${m.role ?? ''}${m.tag ? `（${m.tag}）` : ''}`),
                h('td', null, String(m.speed ?? '')),
                h('td', { className: 'idn7-settings-why' }, String(m.verdict ?? '')),
              ))),
            ),
          ) : null,
          shown.map(({ key, g, sec }) => h(Card, {
            key,
            title: sec.key === g.id ? (g.label ?? g.id) : sec.label,
            badge: `${sec.items.length} 项`,
            badgeKind: 'new',
            // 单条卡仍显示配置 id（一眼能对上 #help）；多条卡不显示，免得出现 sec/xxx 这种内部 key
            field: sec.items.length === 1 ? sec.items[0].id : (sec.key.startsWith('raw/') ? sec.key.slice(4) : undefined),
          },
            h('table', { className: 'idn7-table' },
              h('thead', null, h('tr', null,
                h('th', null, '项'), h('th', null, '值'), h('th', null, '说明'),
              )),
              h('tbody', null, sec.items.map((it) => h(FieldRow, {
                key: it.id,
                item: it,
                value: Object.prototype.hasOwnProperty.call(patch, it.id) ? patch[it.id] : it.value,
                onChange: (v) => setVal(it.id, v),
              }))),
            ),
          )),
          active === 'danger' ? h(Card, { key: 'danger-actions', title: '危险操作', badge: `${DANGER_ACTIONS.length} 项`, badgeKind: 'ext' },
            h('table', { className: 'idn7-table' },
              h('thead', null, h('tr', null,
                h('th', null, '动作'), h('th', null, '操作'), h('th', null, '说明'),
              )),
              h('tbody', null, DANGER_ACTIONS.map((d) => h(DangerRow, { key: d.id, item: d }))),
            ),
          ) : null,
        ),
        h('div', { className: 'idn7-save-bar' },
          h('button', { className: 'idn7-btn primary', disabled: save.phase === 'busy' || !dirty, onClick: saveAll },
            save.phase === 'busy' ? '保存中…' : dirty ? `保存改动（${dirty} 项）` : '保存改动'),
          h('span', { className: 'dirty' }, dirty ? `有 ${dirty} 项未保存` : '没有改动'),
          save.phase === 'done' ? h('span', { className: 'ok' }, save.msg) : null,
          save.phase === 'err' ? h('span', { className: 'bad' }, save.msg) : null,
        ),
      )
    }

    /* 技能控制台（2026-12-10）：控制词库类技能包的开关与触发词，并能就地测一句话命中仰么。 */
    function SkillsCard() {
      const [packs, setPacks] = React.useState(null)
      const [err, setErr] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [text, setText] = React.useState('')
      const [probe, setProbe] = React.useState(null)
      const load = React.useCallback(async () => {
        const r = await panelPost('skills')
        if (r.ok && r.data?.packs) { setPacks(r.data.packs); setErr('') }
        else setErr(r.error ?? '读技能包失败')
      }, [])
      React.useEffect(() => { load() }, [load])
      const save = async (pack) => {
        setBusy(pack.id)
        const r = await panelPost('skills.save', { pack })
        setBusy('')
        if (r.ok && r.data?.packs) setPacks(r.data.packs)
        else setErr(r.error ?? '保存失败')
      }
      const toggle = (p) => save({ ...p, enabled: !p.enabled })
      const editKw = (p, v) => { setPacks((list) => list.map((x) => x.id === p.id ? { ...x, keywordsText: v } : x)) }
      const commitKw = (p) => {
        const keywords = String(p.keywordsText ?? '').split(/[、,，\s]+/).map((x) => x.trim()).filter(Boolean)
        if (!keywords.length) { setErr('触发词不能为空'); return }
        save({ ...p, keywords })
      }
      const test = async () => {
        const r = await panelPost('skills.test', { text })
        setProbe(r.ok ? r.data : { error: r.error ?? '测试失败' })
      }
      if (!packs) return h(Card, { title: '技能包', badge: '读取中', badgeKind: 'new' }, err ? h('div', { className: 'bad' }, err) : h(Skeleton, { width: '60%' }))
      return h(Card, { title: '技能包', badge: `${packs.length} 个`, badgeKind: 'ext' },
        h('div', { style: { marginBottom: '10px', color: 'var(--muted, #889)', fontSize: '12px' } },
          '命中触发词就自动补风格词/收尾句；三视图这类模板还会改张数。改完即生效。'),
        h('table', { className: 'idn7-table' },
          h('thead', null, h('tr', null, h('th', null, '技能'), h('th', null, '触发词'), h('th', null, '说明'))),
          h('tbody', null, packs.map((p) => h('tr', { key: p.id },
            h('td', null,
              h('label', { className: 'idn7-switch' },
                h('input', { type: 'checkbox', checked: !!p.enabled, disabled: busy === p.id, onChange: () => toggle(p) }),
                h('span', { className: 'idn7-switch-text' }, p.enabled ? '开' : '关')),
              h('b', { style: { marginLeft: '6px' } }, p.name),
              h('div', { className: 'idn7-settings-id' }, h('code', null, p.id + (p.src === 'builtin' ? ' · 内置' : ' · 自建')))),
            h('td', null, h('input', {
              className: 'idn7-input', value: p.keywordsText ?? '', disabled: busy === p.id,
              onChange: (e) => editKw(p, e.target.value),
              onBlur: () => commitKw(p),
            })),
            h('td', { className: 'idn7-settings-why' },
              h('div', null, p.desc || '—'),
              p.avoidText
                ? h('div', { className: 'idn7-settings-id', style: { marginTop: '3px' } }, '反触发词：' + p.avoidText)
                : null),
          ))),
        ),
        h('div', { style: { marginTop: '12px' } },
          h('div', { style: { fontWeight: 600, marginBottom: '6px' } }, '试一句'),
          h('div', { style: { display: 'flex', gap: '6px' } },
            h('input', { className: 'idn7-input', style: { flex: 1 }, value: text, placeholder: '', onChange: (e) => setText(e.target.value) }),
            h('button', { className: 'idn7-btn', onClick: test }, '测试')),
          probe ? h('div', { style: { marginTop: '8px', fontSize: '12px', whiteSpace: 'pre-wrap' } },
            probe.error ? probe.error
              : `命中：${(probe.names || []).join('、') || '无'}
风格词：${probe.styleWords || '—'}
收尾句：${probe.suffix || '—'}`) : null),
        err ? h('div', { className: 'bad', style: { marginTop: '8px' } }, err) : null,
      )
    }

    function FieldRow({ item, value, onChange }) {
      const it = item
      const type = it.type ?? 'string'
      let ctl
      if (type === 'bool') {
        ctl = h('label', { className: 'idn7-switch' },
          h('input', {
            type: 'checkbox',
            checked: !!value,
            onChange: (e) => onChange(e.target.checked),
          }),
          h('span', { className: 'idn7-switch-text' }, value ? '开' : '关'),
        )
      } else if (type === 'enum') {
        const opts = it.options ?? []
        const labels = it.optionLabels ?? {}
        // 2026-12-08 主人报「设置项不支持下拉切换」：确保当前值即使不在选项里也能显示，
        // 选项文字用中文标签（optionLabels），仍是原生 select，点开就能换。
        const values = opts.includes(String(value ?? '')) || value == null || value === ''
          ? opts
          : [String(value), ...opts]
        ctl = h('select', {
          className: 'idn7-input idn7-select',
          value: String(value ?? ''),
          onChange: (e) => onChange(e.target.value),
        }, values.map((o) => h('option', { key: String(o), value: String(o) }, labels[o] ?? String(o))))
      } else if (type === 'number') {
        ctl = h('input', {
          className: 'idn7-input', type: 'number', value: value ?? '',
          min: it.min, max: it.max, step: it.step,
          onChange: (e) => onChange(e.target.value === '' ? '' : Number(e.target.value)),
        })
      } else if (type === 'text' || type === 'list' || type === 'rules' || type === 'map' || type === 'lora') {
        ctl = h('textarea', {
          className: 'idn7-input idn7-textarea', value: value ?? '',
          rows: type === 'list' || type === 'rules' || type === 'map' ? 4 : 3,
          onChange: (e) => onChange(e.target.value),
        })
      } else {
        ctl = h('input', {
          className: 'idn7-input',
          type: it.secret ? 'password' : 'text',
          value: it.secret ? (value === '' ? '' : '••••••') : (value ?? ''),
          placeholder: it.secret ? '已设置（不回显，留空=不改）' : '',
          onFocus: (e) => { if (it.secret) e.target.value = '' },
          onChange: (e) => onChange(e.target.value),
        })
      }
      return h('tr', null,
        h('td', null,
          h('b', null, it.label ?? ''),
          h('div', { className: 'idn7-settings-id' }, h('code', null, it.id)),
        ),
        h('td', null, h('div', { className: 'idn7-settings-ctl' }, ctl)),
        h('td', { className: 'idn7-settings-why' },
          it.hint ? h('div', null, it.hint) : null,
          h('div', { className: 'idn7-settings-default' }, `默认 ${formatDefault(it)}`),
        ),
      )
    }

    function formatDefault(item) {
      const d = item.defaultValue
      if (d === '' || d == null) return '空'
      if (typeof d === 'boolean') return d ? 'true' : 'false'
      if (Array.isArray(d)) return d.length ? `[${d.join(',')}]` : '[]'
      return String(d)
    }

    /* ===================================================================
       主面板
       =================================================================== */

    function Hero({ sum, phase, onRefresh, refreshing = false }) {
      const llm = sum?.llm
      const ch = sum?.channel
      const llmCls = llm ? (llm.configured === false ? 'err' : 'ok') : 'warn'
      const chCls = ch?.state === 'open' || ch?.state === 'online' ? 'ok' : (ch ? 'warn' : '')
      const at = sum?.at ? new Date(sum.at).toLocaleString('zh-CN') : '—'
      return h('div', { className: 'idn7-hero' },
        h('div', { className: 'idn7-avatar', 'aria-hidden': 'true' }, '🐋'),
        h('div', { className: 'idn7-title' },
          h('h1', null, '鲸鱼娘'),
          h('span', { className: 'meta' }, `dsh-identity-v2 · 运行时 · ${at}`),
        ),
        h('div', { className: 'idn7-pills' },
          h('span', { className: `idn7-pill ${llmCls}` },
            h('span', { className: 'dot' }),
            h('span', null, h('b', null, '模型'), ' ', llm ? `${llm.model ?? '?'} · ${llm.effort ?? '默认'}` : '读取中'),
          ),
          h('span', { className: `idn7-pill ${chCls}` },
            h('span', { className: 'dot' }),
            h('span', null, h('b', null, '通道'), ' ', ch?.state ?? '未知'),
          ),
          h('button', {
          className: 'idn7-btn idn7-refresh',
          disabled: phase === 'loading' || refreshing,
          title: '重新读取面板数据',
          onClick: () => onRefresh(),
        },
        h('span', { className: phase === 'loading' || refreshing ? 'spin' : undefined }, '⟳'),
        refreshing ? '刷新中…' : '刷新'),
          h(PresenceButtons, { onRefresh }),
        ),
      )
    }

      /**
   * 像人一样：面板上的按钮（主人 2026-12-14 03:0x 要的「按钮/标」）。
   * 点「像人一样」→ 接下来 30 秒她不接自然搭话（@ 她照回），之后自动回来。
   */
  function PresenceButtons({ onRefresh }) {
    const [busy, setBusy] = React.useState(false)
    const [line, setLine] = React.useState('')
    const act = async (kind) => {
      setBusy(true)
      try {
        const r = await panelPost(kind, kind === 'presence.demo' ? { sec: 30 } : {})
        setLine(r.ok ? (r.data?.line ?? '') : (r.error ?? '没办成'))
        if (r.ok) onRefresh()
      } catch (e) {
        setLine(String(e?.message ?? e))
      } finally {
        setBusy(false)
      }
    }
    return h('span', { className: 'idn7-pills', style: { gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
      h('button', {
        className: 'idn7-btn',
        disabled: busy,
        title: '像人一样：接下来 30 秒先不接自然搭话（@ 她照回），之后自动回来',
        onClick: () => act('presence.demo'),
      }, busy ? '…' : '像人一样'),
      h('button', {
        className: 'idn7-btn',
        disabled: busy,
        title: '立刻恢复回话',
        onClick: () => act('presence.clear'),
      }, '关掉像人'),
      line ? h('span', { style: { fontSize: 12, opacity: 0.75 } }, line) : null,
    )
  }

  function Tabs({ tab, setTab }) {
      return h('nav', { className: 'idn7-tabs', role: 'tablist' },
        h('button', {
          className: `idn7-tab${tab === 'overview' ? ' on' : ''}`,
          role: 'tab', 'aria-selected': tab === 'overview', onClick: () => setTab('overview'),
        }, '总览'),
        h('button', {
          className: `idn7-tab${tab === 'settings' ? ' on' : ''}`,
          role: 'tab', 'aria-selected': tab === 'settings', onClick: () => setTab('settings'),
        }, '设置'),
        h('button', {
          className: `idn7-tab${tab === 'lora' ? ' on' : ''}`,
          role: 'tab', 'aria-selected': tab === 'lora', onClick: () => setTab('lora'),
        }, 'LoRA 验收'),
      )
    }

    function LoraIntakePanel({ data, onRefresh }) {
      const [busy, setBusy] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const [err, setErr] = React.useState('')
      const d = data && !data.__error ? data : null
      if (!d) return h('div', { className: 'idn7-section', style: { marginTop: 16 } },
        h('h2', null, 'LoRA Intake 独立列表', h('span', { className: 'cite' }, '面板可操作')),
        h('div', { className: 'idn7-notice' }, 'LoRA Intake 暂时读不到；发 #lora 可查看指令清单。'),
      )
      const items = Array.isArray(d.items) ? d.items : []
      const c = d.count ?? {}
      const statusLabel = { pending: '待验收', tested: '已采用', rejected: '已拒绝' }
      const roleLabel = { style: '风格', accel: '加速条', nsfw_body: 'NSFW 身体', helper: '辅助', character: '角色', body: '身材' }
      const fmtMs = (n) => (Number.isFinite(Number(n)) && Number(n) > 0 ? `${(Number(n) / 1000).toFixed(1)}s` : '—')
      const pill = (text) => h('span', { className: 'idn7-pill' }, text)
      const labelOf = (it) => it.label || it.name
      const run = async (tag, fn) => {
        if (busy) return
        setBusy(tag)
        setMsg('')
        setErr('')
        try {
          await fn()
        } catch (e) {
          setErr(String(e?.message ?? e))
        } finally {
          setBusy('')
        }
      }
      const scan = () => run('scan', async () => {
        setMsg('正在扫描 LoRA 文件…')
        const r = await panelPost('lora.scan', {}, 300000)
        if (!r.ok) { setErr(r.error ?? r.code ?? '扫描失败'); return }
        const x = r.data ?? {}
        setMsg(`扫描完：目录 ${x.dir ?? '—'}，共 ${x.total ?? 0} 条；新登记 ${x.added ?? 0}、变化 ${x.changed ?? 0}、清理已删除 ${x.removed ?? 0}、未变 ${x.unchanged ?? 0}、读失败 ${x.errors ?? 0}、待验收 ${x.pending ?? 0}。`)
        await onRefresh?.()
      })
      const change = (it, kind) => run(`${kind}:${it.name}`, async () => {
        const action = kind === 'adopt' ? 'lora.adopt' : kind === 'reject' ? 'lora.reject' : 'lora.reset'
        const r = await panelPost(action, { name: it.name })
        if (!r.ok) { setErr(r.error ?? r.code ?? '没保存'); return }
        const word = kind === 'adopt' ? '已采用' : kind === 'reject' ? '已拒绝' : '已恢复待验收'
        setMsg(`「${labelOf(it)}」${word}。`)
        await onRefresh?.()
      })
      const trial = (it) => run(`ab:${it.name}`, async () => {
        setMsg(`正在试跑「${labelOf(it)}」：固定 prompt/seed 各跑一张（MOSS 50 步可能要几分钟），请稍候…`)
        const r = await panelPost('lora.ab', { name: it.name }, 900000)
        if (!r.ok) { setErr(r.error ?? r.code ?? 'A/B 没跑成'); return }
        const b = r.data?.base ?? {}
        const p = r.data?.plus ?? {}
        setMsg(`「${labelOf(it)}」A/B 完成：无候选 ${fmtMs(b.ms)} / +候选 ${fmtMs(p.ms)}${r.data?.same ? '（两张相同，可能未生效）' : ''}；证据已记，尚未采用。输出：${b.path ?? '—'} / ${p.path ?? '—'}`)
        await onRefresh?.()
      })
      const click = (e) => { e?.stopPropagation?.() }
      const btn = (tag, label, onClick, cls = '', title = '') => h('button', {
        type: 'button',
        className: `idn7-btn sm${cls}`,
        disabled: Boolean(busy),
        title: title || undefined,
        onClick: (e) => { click(e); onClick() },
      }, busy === tag ? (tag === 'scan' ? '扫描中…' : tag.startsWith('ab:') ? '试跑中…' : '处理中…') : label)
      const actions = (it) => h('div', { className: 'idn7-lora-actions' },
        it.role !== 'accel' && it.status !== 'tested'
          ? btn(`ab:${it.name}`, '试跑', () => trial(it), '', '本机 A/B：固定 prompt/seed 各一张，不自动采用')
          : null,
        it.status !== 'tested' ? btn(`adopt:${it.name}`, '采用', () => change(it, 'adopt'), ' primary', '采用后 tested，可进自动匹配候选') : null,
        it.status !== 'rejected' ? btn(`reject:${it.name}`, '拒绝', () => change(it, 'reject'), '', '拒绝后不进自动；文件记录保留') : null,
        it.status !== 'pending' ? btn(`reset:${it.name}`, '恢复待验收', () => change(it, 'reset'), '', '撤回采用/拒绝，回到待验收') : null,
      )
      return h('div', { className: 'idn7-section', style: { marginTop: 16 } },
        h('h2', null, 'LoRA Intake 独立列表', h('span', { className: 'cite' }, '可在此扫描 / 试跑 / 采用 / 拒绝 · 与 #lora 同源')),
        h('div', { className: 'idn7-lora-toolbar' },
          h('div', { className: 'idn7-pills' },
            pill(`全部 ${c.total ?? items.length}`),
            pill(`待验收 ${c.pending ?? 0}`),
            pill(`已采用 ${c.tested ?? 0}`),
            pill(`已拒绝 ${c.rejected ?? 0}`),
          ),
          btn('scan', '扫描新文件', scan, '', '读取 models/loras 新文件的元数据/哈希并登记 pending；不需要余额'),
        ),
        msg ? h('div', { className: 'idn7-notice', role: 'status', style: { borderColor: 'var(--ok)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, msg) : null,
        err ? h('div', { className: 'idn7-notice', role: 'alert', style: { borderColor: 'var(--err)' } }, err) : null,
        !items.length
          ? h('div', { className: 'idn7-notice', style: { marginTop: 12 } }, '本地还没有 LoRA Intake 记录；点上方「扫描新文件」或发 #lora 扫描 登记。')
          : h('div', { className: 'idn7-card', style: { marginTop: 12 } },
              h('table', { className: 'idn7-table idn7-lora-table' },
                h('thead', null, h('tr', null,
                  h('th', null, '状态'), h('th', null, 'LoRA'), h('th', null, '引擎/底模'),
                  h('th', null, '角色'), h('th', null, '触发词/强度'), h('th', null, 'A/B'), h('th', null, '操作'),
                )),
                h('tbody', null, items.map((it) => h('tr', { key: it.name },
                  h('td', null, statusLabel[it.status] ?? it.status),
                  h('td', null,
                    h('div', null, labelOf(it)),
                    it.label && it.label !== it.name ? h('div', { className: 'idn7-settings-id' }, h('code', null, it.name)) : null,
                    it.desc ? h('div', { className: 'idn7-settings-why', style: { width: 'auto', marginTop: 4 } }, it.desc) : null,
                  ),
                  h('td', null, [it.engine || '—', it.subBase || ''].filter(Boolean).join(' / ')),
                  h('td', null, roleLabel[it.role] ?? it.role ?? '—'),
                  h('td', null, [
                    it.triggers?.length ? it.triggers.join(' ') : '无触发词',
                    it.suggestedStrength != null ? `强度 ${it.suggestedStrength}` : '',
                    it.noAccel ? 'noAccel' : '',
                  ].filter(Boolean).join(' · ')),
                  h('td', { title: it.ab ? `${it.ab.basePath ?? ''}\n${it.ab.plusPath ?? ''}`.trim() : '' }, it.ab
                    ? `base ${fmtMs(it.ab.baseMs)} / +LoRA ${fmtMs(it.ab.plusMs)}`
                    : '未试'),
                  h('td', null, actions(it)),
                ))),
              ),
            ),
        h('div', { className: 'idn7-notice', style: { marginTop: 12 } },
          h('b', null, '面板直接办：'), ' ',
          '「扫描新文件」登记新 LoRA；「试跑」本机 A/B 两张（同一 prompt/seed，证据留本地，不自动采用）；「采用」会进自动匹配候选；「拒绝」保留记录不进自动；已处理的可以「恢复待验收」。',
          h('br'),
          '也可以在聊天发 ', h('code', null, '#lora'), ' 看完整编号；', h('code', null, '#lora 扫描'), ' · ', h('code', null, '#lora 试 N'), ' · ', h('code', null, '#lora 采用 N'), ' / ', h('code', null, '#lora 拒绝 N'), '（指令仅主人可用，面板与指令同一份 loraIntake 数据）。',
        ),
      )
    }

    function Degraded({ list }) {
      if (!Array.isArray(list) || !list.length) return null
      return h('div', { className: 'idn7-notice', style: { borderColor: 'var(--warn)' } },
        h('b', null, '有些数据取不到：'), ' ', list.join(' · '), ' —— 这些块显示的是「——」，不是 0。',
      )
    }

    function Overview({ sum, onDetail, onRefresh }) {
      // 2026-12-14 主人：「总览要么看不出变动要么不详细，无法点击获取详细信息」。
      // 每张卡都能点开看人话详情（只加壳，不改卡片本身）；今日变动条放在最上面。
      const t = sum?.today ?? {}
      const wrap = (title, data, node, interactive = false) => {
        // 可操作卡片不包“点开看详情”的点击壳，否则按钮点击会被详情抽屉抢走。
        if (interactive) return h('div', { className: 'idn7-clickwrap' }, node)
        return h('div', {
          className: 'idn7-clickwrap',
          role: 'button',
          tabIndex: 0,
          title: '点开看详情',
          style: { cursor: 'pointer' },
          onClick: () => onDetail?.({ title, data }),
          onKeyDown: (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onDetail?.({ title, data }) }
          },
        }, node)
      }
      const delta = (label, v, hint) => h('span', { className: 'idn7-pill', style: { marginRight: 6, marginBottom: 6 } },
        h('span', null, h('b', null, label), ' ', fmtNum(v)),
        hint ? h('span', { style: { opacity: 0.6, marginLeft: 4, fontSize: 11 } }, hint) : null,
      )
      return h(React.Fragment, null,
        h(Degraded, { list: sum?.degraded }),
        h('div', { className: 'idn7-deltas', style: { display: 'flex', flexWrap: 'wrap', marginTop: 10 } },
          delta('今日出图', t.draws, 'draw.ok'),
          delta('视频', t.videos, t.videoSeconds ? `共 ${Number(t.videoSeconds).toFixed(1)} 秒` : 'video.ok'),
          delta('改图', t.edits, 'draw.edit'),
          delta('开口', t.replies, 'reply.out'),
          delta('不说', t.silents, 'reply.silent'),
          delta('待办', t.openPromises, 'promise'),
        ),
        h(Section, { idx: '①', title: '她怎么样', cite: 'requirements §5.7.5 面板顺序第 1、2 档' },
          h('div', { className: 'idn7-grid' },
            wrap('你和她', sum?.relation, h(RelationCard, { sum })),
            wrap('她活着吗', sum?.vital, h(VitalCard, { sum })),
          ),
          h('div', { className: 'idn7-grid' },
            wrap('今天', sum?.today, h(TodayCard, { sum })),
            wrap('功能状态', sum?.features, h(FeaturesCard, { sum })),
          ),
          h('div', { className: 'idn7-grid' },
            wrap('七情', sum?.mood, h(MoodCard, { sum })),
            wrap('需求', sum?.needs ?? sum?.weights, h(NeedsCard, { sum })),
          ),
        ),
        h(Section, { idx: '④', title: '她怎么想', cite: 'N11 思考链 / N12 我知道谁是谁 / N13 / N14' },
          h('div', { className: 'idn7-grid' },
            wrap('最近三次', sum?.thoughts, h(ThoughtsCard, { sum })),
            wrap('人格', sum?.persona, h(PersonaCard, { sum })),
          ),
          h('div', { className: 'idn7-grid' },
            wrap('成长', sum?.growth, h(GrowthCard, { sum })),
            wrap('三观', sum?.values, h(ValuesCard, { sum })),
          ),
          h('div', { className: 'idn7-grid' },
            wrap('立场', sum?.stance, h(StanceCard, { sum })),
          ),
        ),
        h(Section, { idx: '③', title: '认识谁', cite: 'requirements §5.7.5 第 3 档「其他人」' },
          h('div', { className: 'idn7-grid' },
            wrap('人卡', sum?.people, h(PeopleCard, { sum })),
            wrap('记忆', sum?.memory, h(MemoryCard, { sum })),
          ),
        ),
        h(Section, { idx: '⑤', title: '学习与蒸馏', cite: '面板以前看不到她在学什么（主人 2026-12-14）' },
          h('div', { className: 'idn7-grid' },
            wrap('出图学习', sum?.learning?.draw, h(LearnDrawCard, { sum })),
            wrap('人格蒸馏', sum?.learning?.persona, h(LearnPersonaCard, { sum, onRefresh }), true),
          ),
        ),
        h(Section, { idx: '系统', title: '正常吗', cite: '给维护者看' },
          h('div', { className: 'idn7-grid' },
            wrap('通道', sum?.registry, h(ChannelCard, { sum })),
            wrap('Telegram', sum?.channel?.telegram ?? sum?.channel, h(TelegramCard, { sum })),
          ),
          h('div', { className: 'idn7-grid' },
            wrap('定时任务', sum?.scheduler, h(CronCard, { sum })),
            wrap('日志', sum?.logs, h(AuditCard, { sum })),
            wrap('风险', sum?.risks, h(RisksCard, { sum })),
          ),
        ),
      )
    }

    // 2026-12-14 主人：「我要的不是看原始数据」——抽屉先给人话（中文字段名），再看细节。
    const DETAIL_LABELS = {
      at: '快照时间', scope: '作用域', status: '运行状态', today: '今日', risks: '风险',
      memory: '记忆', relation: '关系', vital: '在不在', persona: '人格', growth: '成长',
      moodSeven: '情绪七维', mood: '情绪', layers: '层', lights: '四灯', logs: '日志',
      registry: '通道注册表', scheduler: '定时任务', draw: '画图', video: '视频', voice: '语音',
      channel: '通道', people: '人卡', learning: '学习与蒸馏', stance: '立场', values: '三观',
      needs: '需求', thoughts: '思考', traits: '性格', bond: '好感',
      draws: '出图', videos: '视频', edits: '改图', replies: '开口', silents: '沉默', openPromises: '待办',
      count: '条数', events: '事件', event: '事件', eventClass: '类别', stage: '阶段', primary: '主档',
      candidate: '候选', dropped: '已淘汰', items: '条目', topic: '话题', weight: '权重', seven: '七维',
      valence: '效价', intensity: '强度', need: '需求', level: '程度', enabled: '开关',
      file: '文件', exists: '文件在', experience: '经验', negatives: '反例', learned: '蒸馏卡片',
      lastDistillAt: '最近蒸馏', every: '每多少条一蒸', candidates: '候选', adopted: '已采纳',
      ok: '正常', error: '错误', errors: '错误', reason: '原因', title: '标题', text: '内容',
      name: '名字', who: '谁', role: '角色', time: '时间', ts: '时间', why: '为什么',
      quota: '额度', used: '已用', concurrency: '并发', maxPending: '排队上限', loras: 'LoRA 上限',
      line: '话', lastLine: '上一句', raw: '原始', degraded: '降级', reply: '回复', sent: '已发',
      bytes: '字节', lines: '行数', oldestAt: '最早', newestAt: '最新', byClass: '按类别', byEvent: '按事件',
      limits: '上限', over: '超限', recent: '最近', owner: '主人', other: '其他人', strangers: '陌生人',
      self: '她自己', trust: '信任', days: '天数', ms: '毫秒', latency: '耗时',
    }
    const labelOf = (k) => DETAIL_LABELS[k] ?? k
    const fmtCell = (v) => {
      if (v === null || v === undefined) return '—'
      if (typeof v === 'boolean') return v ? '开' : '关'
      if (typeof v === 'number') return Number.isFinite(v) ? (Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100)) : '—'
      if (typeof v === 'string') return v.length > 160 ? v.slice(0, 160) + '…' : v
      if (Array.isArray(v)) return '共 ' + v.length + ' 条'
      return '（展开）'
    }
    const fmtClock = (ms) => {
      const n = Number(ms)
      if (!Number.isFinite(n) || n <= 0) return '还没有'
      try { return new Date(n).toLocaleString('zh-CN', { hour12: false }) } catch { return String(ms) }
    }
    function DetailRows({ data, depth = 0 }) {
      if (data === null || data === undefined) return h('div', { style: { opacity: 0.55, fontSize: 12 } }, '没有数据')
      const rows = Array.isArray(data)
        ? data.slice(0, 30).map((v, i) => [String(i + 1), v])
        : Object.entries(data)
      if (!rows.length) return h('div', { style: { opacity: 0.55, fontSize: 12 } }, '（空）')
      return h('div', null, rows.map(([k, v]) => {
        const isObj = v !== null && typeof v === 'object'
  return h('div', { key: k, style: { borderTop: depth === 0 ? '1px solid var(--line)' : '1px dashed var(--line)', padding: '6px 0' } },
          h('div', { style: { display: 'flex', gap: 10, fontSize: 12, alignItems: 'baseline' } },
            h('span', { style: { flex: '0 0 118px', opacity: 0.7 } }, labelOf(k)),
            h('span', { style: { minWidth: 0, wordBreak: 'break-word' } }, fmtCell(v)),
          ),
          isObj ? h('div', { style: { marginTop: 5, marginLeft: 10, borderLeft: '2px solid var(--line,#33343a)', paddingLeft: 10 } },
            h(DetailRows, { data: Array.isArray(v) ? v.slice(0, 8) : v, depth: depth + 1 })) : null,
        )
      }))
    }

    /** 总览卡片点开的人话详情（2026-12-14 主人：「我要的不是看原始数据」）。点空白/按 Esc 关闭。 */
    function DetailDrawer({ detail, onClose }) {
      React.useEffect(() => {
        if (!detail) return undefined
        const onKey = (e) => { if (e.key === 'Escape') onClose() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [detail, onClose])
      if (!detail) return null
      return h('div', {
        className: 'idn7-drawer-mask',
        style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', zIndex: 9999, display: 'flex', justifyContent: 'flex-end' },
        onClick: onClose,
      },
      h('div', {
        role: 'dialog',
        'aria-label': `${detail.title} 原始数据`,
        style: { width: 'min(560px, 92vw)', height: '100%', overflow: 'auto', background: 'var(--surface, #17181c)', borderLeft: '1px solid var(--line, #33343a)', padding: '16px 18px', boxSizing: 'border-box' },
        onClick: (e) => e.stopPropagation(),
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } },
        h('b', null, detail.title),
        h('span', { style: { opacity: 0.6, fontSize: 12 } }, '点空白或 Esc 关闭'),
        h('button', { className: 'idn7-btn', style: { marginLeft: 'auto' }, onClick: onClose }, '关闭'),
      ),
      h('div', { style: { marginTop: 4 } }, h(DetailRows, { data: detail.data })),
      ))
    }

    function IdentityPanel() {
      const [tab, setTab] = React.useState('overview')
      const [phase, setPhase] = React.useState('loading')
      const [sum, setSum] = React.useState(null)
      const [err, setErr] = React.useState('')
      const [nonce, setNonce] = React.useState(0)
      const [detail, setDetail] = React.useState(null)
      const [refreshing, setRefreshing] = React.useState(false)
      const reqSeq = React.useRef(0)

      const load = React.useCallback(async (opts = {}) => {
        // 静默刷新：保留正在显示的总览与卡片本地状态（采纳提示、展开状态），
        // 不把整页换回骨架屏。只有首屏/错误重试才进入 loading。
        const silent = Boolean(opts && opts.silent === true)
        const seq = ++reqSeq.current
        if (silent) setRefreshing(true)
        else setPhase('loading')
        setErr('')
        try {
          const r = await panelPost('data')
          if (seq !== reqSeq.current) return
          if (r.ok) { setSum(r.data); setPhase('ready') }
          else if (silent) { setErr(r.error ?? '读取失败') }
          else { setPhase('error'); setErr(r.error ?? '读取失败') }
        } catch (e) {
          if (seq !== reqSeq.current) return
          if (silent) setErr(String(e?.message ?? e))
          else { setPhase('error'); setErr(String(e?.message ?? e)) }
        } finally {
          if (seq === reqSeq.current && silent) setRefreshing(false)
        }
      }, [])
      React.useEffect(() => {
        load()
        return () => { reqSeq.current += 1 }
      }, [load])

      const refresh = React.useCallback(() => {
        setNonce((n) => n + 1)
        return load({ silent: true })
      }, [load])

      let body
      if (phase === 'loading') {
        body = h('div', { className: 'idn7-grid', style: { marginTop: 14 } },
          [0, 1, 2].map((i) => h('div', { key: i, className: 'idn7-card' },
            h('div', { className: 'idn7-skel', style: { width: '46%' } }),
            h('div', { className: 'idn7-skel', style: { width: '92%', marginTop: 12 } }),
            h('div', { className: 'idn7-skel', style: { width: '70%', marginTop: 8 } }),
          )),
        )
      } else if (phase === 'error') {
        body = h(ErrorBox, { onRetry: load }, `面板数据读不到：${err}`)
      } else if (tab === 'settings') {
        body = h(SettingsBody, { key: `s${nonce}` })
      } else if (tab === 'lora') {
        body = h(LoraIntakePanel, { data: sum?.loraIntake, onRefresh: refresh })
      } else {
        body = h(Overview, { sum, onDetail: setDetail, onRefresh: refresh })
      }

      return h('div', { className: 'idn7-root' },
        h('style', null, CSS),
        h(Hero, { sum, phase, onRefresh: refresh, refreshing }),
        h(Tabs, { tab, setTab }),
        phase === 'ready' && err
          ? h('div', { className: 'idn7-refresh-err', role: 'alert' },
              `刷新失败：${err}（还显示着上一次的数据）`,
              h('button', { className: 'idn7-btn', onClick: () => refresh() }, '重试'))
          : null,
        body,
        h(DetailDrawer, { detail, onClose: () => setDetail(null) }),
      )
    }

    /* ---------------- 侧栏图标 ---------------- */

    function WhaleIcon() {
      return h('svg', {
        width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': 'true',
      },
      h('path', { d: 'M3 12c3-4 7-6 9-6s4 2 6 4c1.6 1.6 3 3 3 5 0 2.5-2 4-4 4-1.8 0-2.6-1-5-1-2 0-3 1-5 1-2.5 0-4-1.5-4-4 0-1.2.4-2 1.4-3' }),
      h('circle', { cx: 9, cy: 11, r: 0.9, fill: 'currentColor', stroke: 'none' }),
      h('path', { d: 'M15 9c.8-2 2-3 3.4-3' }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const fail = (what, err) => {
          console.warn(`[dsh-identity-v2] ${what}注册失败:`, err && err.message)
        }

        // ① 侧栏入口
        try {
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 40,
              label: () => LABEL,
            }, WhaleIcon))
        } catch (err) { fail('侧栏入口', err) }

        // ② 主面板（两个 tab：总览 / 设置）
        try {
          ctx.slots.inject('main', () =>
            ctx.slots.register({
              name: 'main',
              key: PANEL_ID,
            }, IdentityPanel))
        } catch (err) { fail('主面板', err) }
      },
    }
  },
})
