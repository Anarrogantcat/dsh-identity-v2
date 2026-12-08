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
      .idn7-root{
        height:100%;min-height:0;box-sizing:border-box;overflow:auto;
        color-scheme:light dark;
        --bg:      var(--dsw-alias-bg-base);
        --surface: var(--dsw-alias-bg-layer-1);
        --surface2:var(--dsw-alias-bg-layer-2);
        --overlay: var(--dsw-alias-bg-overlay);
        --line:    var(--dsw-alias-border-l1);
        --line2:   var(--dsw-alias-border-l2);
        --text:    var(--dsw-alias-label-primary);
        --dim:     var(--dsw-alias-label-secondary);
        --accent:  var(--dsw-alias-brand-primary);
        --ok:      var(--dsw-alias-state-success-primary);
        --warn:    var(--dsw-alias-state-warn-primary);
        --err:     var(--dsw-alias-state-error-primary);
        --idle:    var(--dsw-alias-state-idle-primary);
        --sidebar: var(--dsw-specific-sidebar-fill);
        --radius: 10px;
        --gap: 12px;
        background:var(--bg);color:var(--text);
        font: 13px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;
        padding: 20px clamp(12px,2.4vw,28px) 56px;
      }
      .idn7-root *{box-sizing:border-box}
      .idn7-root code{font-family:"Cascadia Code",Consolas,monospace;font-size:12px;color:var(--dim)}

      /* ---------- 页头 ---------- */
      .idn7-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px 14px;padding-bottom:14px;border-bottom:1px solid var(--line)}
      .idn7-head h1{font-size:20px;margin:0;letter-spacing:.02em}
      .idn7-head .meta{color:var(--dim);font-size:12px}
      .idn7-head .tag{font-size:11px;padding:2px 7px;border:1px solid var(--line2);border-radius:999px;color:var(--dim)}
      .idn7-notice{margin-top:14px;padding:10px 12px;border-radius:var(--radius);
        background:var(--surface2);border:1px solid var(--line);color:var(--dim);font-size:12px}
      .idn7-notice b{color:var(--text)}

      /* ---------- 标签栏 ---------- */
      .idn7-tabs{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:16px 0 2px}
      .idn7-tab{font:inherit;font-size:12.5px;line-height:1;padding:8px 15px;border-radius:999px;cursor:pointer;
        border:1px solid var(--line2);background:var(--surface);color:var(--dim)}
      .idn7-tab:hover{border-color:var(--accent);color:var(--text)}
      .idn7-tab.on{background:var(--accent);border-color:var(--accent);color:var(--bg);font-weight:600}
      .idn7-tab-note{margin-left:auto;color:var(--dim);font-size:11.5px;max-width:46ch}

      /* ---------- 段 ---------- */
      .idn7-section{margin-top:22px}
      .idn7-section>h2{font-size:14px;margin:0 0 10px;padding-bottom:6px;border-bottom:1px solid var(--line);
        display:flex;flex-wrap:wrap;align-items:baseline;gap:8px}
      .idn7-section>h2 .idx{color:var(--dim);font-weight:400;font-size:12px}
      .idn7-section>h2 .cite{color:var(--dim);font-weight:400;font-size:11px;margin-left:auto}

      /* ---------- 卡片 ---------- */
      .idn7-grid{display:grid;gap:var(--gap);grid-template-columns:repeat(auto-fit,minmax(280px,1fr))}
      .idn7-grid+.idn7-grid{margin-top:var(--gap)}
      .idn7-card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:12px 13px;min-width:0}
      .idn7-card>h3{margin:0 0 10px;font-size:12.5px;font-weight:600;display:flex;flex-wrap:wrap;align-items:center;gap:6px}
      .idn7-card>h3 .dot{width:6px;height:6px;border-radius:50%;background:var(--accent);flex:0 0 auto}
      .idn7-card>h3 .field{margin-left:auto;color:var(--idle);font-weight:400;font-size:10.5px;font-family:"Cascadia Code",Consolas,monospace}
      .idn7-sub{color:var(--dim);font-size:11.5px;margin-top:8px}
      .idn7-sub.warn{color:var(--warn)}
      .idn7-empty{color:var(--idle);font-size:12px;font-style:normal}
      .idn7-thoughts{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
      .idn7-thoughts li{display:flex;gap:10px;font-size:12px;line-height:1.6}
      .idn7-when{flex:none;font-family:var(--dsw-alias-font-mono);font-size:11px;color:var(--dim);padding-top:2px}
      .idn7-gist{color:var(--label2,var(--dim))}

      /* 状态徽标 */
      .idn7-badge{font-size:10px;line-height:1.5;padding:1px 6px;border-radius:999px;border:1px solid currentColor;white-space:nowrap}
      .idn7-b-have{color:var(--ok)}
      .idn7-b-ext{color:var(--warn)}
      .idn7-b-new{color:var(--idle)}

      /* ---------- 四档关系 ---------- */
      .idn7-stages{display:flex;flex-wrap:wrap;gap:8px;margin:0;padding:0;list-style:none}
      .idn7-stages li{flex:1 1 120px;padding:8px 10px;border-radius:8px;background:var(--surface2);border:1px solid var(--line)}
      .idn7-stages li.on{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}
      .idn7-stages .nm{font-size:12.5px;font-weight:600;display:block}
      .idn7-stages .cr{color:var(--dim);font-size:11px;display:block;margin-top:2px}
      .idn7-stages .now{color:var(--accent);font-size:10.5px}

      /* ---------- vital ---------- */
      .idn7-vitals{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(120px,1fr))}
      .idn7-vitals div{padding:9px 10px;border-radius:8px;background:var(--surface2);border:1px solid var(--line)}
      .idn7-vitals .k{font-size:11px;color:var(--dim);display:block}
      .idn7-vitals .v{font-size:16px;font-weight:600;display:block;margin-top:1px}
      .idn7-vitals .n{font-size:10.5px;color:var(--idle);display:block;margin-top:2px}
      .idn7-v-ok .v{color:var(--ok)} .idn7-v-idle .v{color:var(--idle)} .idn7-v-bad .v{color:var(--err)} .idn7-v-warn .v{color:var(--warn)}

      /* ---------- 指标小格 ---------- */
      .idn7-kpis{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(112px,1fr))}
      .idn7-kpi{padding:9px 10px;border-radius:8px;background:var(--surface2);border:1px solid var(--line);text-align:center}
      .idn7-kpi .t{font-size:10.5px;color:var(--dim);display:block}
      .idn7-kpi .v{font-size:18px;font-weight:600;display:block;margin:2px 0}
      .idn7-kpi .n{font-size:10.5px;color:var(--idle);display:block}
      .idn7-kpi.off .v{color:var(--idle)}
      .idn7-kpi.ok .v{color:var(--ok)}

      /* ---------- 功能状态灯 ---------- */
      .idn7-lights{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr))}
      .idn7-light{padding:9px 10px;border-radius:8px;background:var(--surface2);border:1px solid var(--line)}
      .idn7-light .h{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600}
      .idn7-light .led{width:8px;height:8px;border-radius:50%;flex:0 0 auto;background:var(--idle)}
      .idn7-light.on .led{background:var(--ok)} .idn7-light.warn .led{background:var(--warn)}
      .idn7-light.off .led{background:var(--err)}
      .idn7-light .why{color:var(--dim);font-size:11px;margin-top:4px;display:block}

      /* ---------- 七情 ---------- */
      .idn7-moods{display:grid;gap:6px;grid-template-columns:repeat(7,1fr);margin-top:2px}
      .idn7-moods .m{display:flex;flex-direction:column;align-items:center;gap:3px}
      .idn7-moods .bar{width:100%;height:56px;border-radius:4px;background:var(--surface2);position:relative;overflow:hidden;border:1px solid var(--line)}
      .idn7-moods .fill{position:absolute;left:0;right:0;bottom:0;background:var(--accent);opacity:.75}
      .idn7-moods .m.neg .fill{background:var(--warn)}
      .idn7-moods .base{position:absolute;left:0;right:0;height:0;border-top:1px dashed var(--line2);bottom:30%}
      .idn7-moods .nm{font-size:11px;color:var(--dim)}
      .idn7-moods .vl{font-size:10.5px;font-variant-numeric:tabular-nums}
      .idn7-kv{display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:10px;font-size:11.5px;color:var(--dim)}
      .idn7-kv b{color:var(--text);font-variant-numeric:tabular-nums}
      .idn7-why-line{margin-top:8px;padding:7px 9px;border-left:2px solid var(--warn);background:var(--surface2);border-radius:0 6px 6px 0;font-size:11.5px;color:var(--dim)}
      .idn7-why-line q{color:var(--text)}

      /* ---------- 进度条 ---------- */
      .idn7-bar-row{display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--dim);margin:6px 0}
      .idn7-bar-row .track{flex:1;height:4px;border-radius:999px;background:var(--surface2);border:1px solid var(--line);overflow:hidden}
      .idn7-bar-row .fill{height:100%;background:var(--accent)}
      .idn7-bar-row .num{font-variant-numeric:tabular-nums;color:var(--text);min-width:64px;text-align:right}

      /* ---------- 表格 ---------- */
      .idn7-table{width:100%;border-collapse:collapse;font-size:12px}
      .idn7-table th,.idn7-table td{padding:6px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
      .idn7-table th{color:var(--dim);font-weight:600;font-size:11px}
      .idn7-table td.num{text-align:right;font-variant-numeric:tabular-nums}

      /* ---------- 她怎么想 ---------- */
      .idn7-thought{display:flex;gap:10px;padding:10px 0;border-bottom:1px solid var(--line)}
      .idn7-thought:last-child{border-bottom:0;padding-bottom:0}
      .idn7-thought .when{flex:0 0 46px;color:var(--dim);font-size:11px;font-variant-numeric:tabular-nums}
      .idn7-thought .body{flex:1;min-width:0}
      .idn7-thought .kind{font-size:10.5px;color:var(--accent);border:1px solid currentColor;border-radius:999px;padding:0 6px;margin-right:6px}
      .idn7-thought .topic{font-size:12.5px;font-weight:600}
      .idn7-thought .chain{margin:6px 0 0;padding:8px 10px;border-radius:8px;background:var(--surface2);border:1px solid var(--line);font-size:12px;color:var(--dim);white-space:pre-wrap;font-family:inherit}
      .idn7-thought .chain .dec{color:var(--text);font-weight:600}
      .idn7-thought .cost{color:var(--idle);font-size:10.5px;margin-top:4px;display:block}

      /* ---------- 设置 ---------- */
      .idn7-settings-grid{display:grid;gap:var(--gap);grid-template-columns:repeat(2,minmax(0,1fr))}
      .idn7-settings-grid .idn7-card{min-width:0}
      .idn7-settings-grid .idn7-table td{padding:8px}
      .idn7-settings-count{font-size:11px;color:var(--idle);margin:-2px 0 8px}
.idn7-settings-id{margin-top:2px}
      .idn7-settings-id code{font-size:10.5px;color:var(--idle);word-break:break-all}
      .idn7-settings-ctl{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
      .idn7-settings-ctl .idn7-input{min-width:0;width:100%}
      .idn7-settings-why{width:43%;color:var(--dim);font-size:11.5px}
      .idn7-settings-default{color:var(--idle);font-size:10.5px;margin-top:2px}
      @media (max-width:960px){.idn7-settings-grid{grid-template-columns:1fr}}
      .idn7-switch{display:flex;align-items:center;gap:8px}
      .idn7-switch-text{font-size:12px;color:var(--dim)}
      .idn7-input{background:var(--bg);color:var(--text);border:1px solid var(--line2);border-radius:6px;
        padding:4px 7px;font:inherit;font-size:12px;min-width:0;max-width:100%}
      .idn7-input:focus{outline:1px solid var(--accent);border-color:var(--accent)}
      .idn7-input[disabled]{opacity:.55}
      .idn7-textarea{min-height:52px;width:100%}
      /* 枚举项用原生下拉：点开就有选项，别让人猜「这里能不能切」 */
      .idn7-select{appearance:auto;-webkit-appearance:auto;cursor:pointer;width:100%}
      .idn7-btn{font:inherit;font-size:12px;padding:4px 12px;border-radius:999px;cursor:pointer;
        border:1px solid var(--line2);background:var(--surface);color:var(--text)}
      .idn7-btn:hover{border-color:var(--accent)}
      .idn7-btn.primary{background:var(--accent);border-color:var(--accent);color:var(--bg);font-weight:600}
      .idn7-btn.danger{color:var(--err);border-color:var(--err)}
      .idn7-btn[disabled]{opacity:.45;cursor:not-allowed}
      .idn7-save-bar{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:14px}
      .idn7-save-bar .ok{color:var(--ok);font-size:12px}
      .idn7-save-bar .bad{color:var(--err);font-size:12px}

      /* ---------- 三态 ---------- */
      .idn7-skel{height:14px;border-radius:6px;background:var(--surface2);animation:idn7pulse 1.2s ease-in-out infinite}
      @keyframes idn7pulse{0%,100%{opacity:.55}50%{opacity:.95}}
      .idn7-error{padding:14px;border:1px solid var(--err);border-radius:var(--radius);color:var(--err);font-size:12.5px}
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
    async function panelPost(action, body = {}) {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null
      const timer = ctrl ? setTimeout(() => ctrl.abort(), TIMEOUT_MS) : null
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
        return { ok: false, error: aborted ? `请求超时（${TIMEOUT_MS / 1000}s）` : String(err && err.message || err) }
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

    function Card({ title, children }) {
      return h('div', { className: 'idn7-card' },
        h('h3', null,
          h('span', { className: 'dot' }),
          title,
        ),
        children,
      )
    }

    function Section({ idx, title, children }) {
      return h('section', { className: 'idn7-section' },
        h('h2', null,
          idx ? h('span', { className: 'idx' }, idx) : null,
          title,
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
      return h(Card, { title: '今天', field: 'today.{draws,replies,silents,openPromises}', badge: '已接', badgeKind: 'have' },
        h('div', { className: 'idn7-kpis' },
          h(Kpi, { t: '今日出图', v: fmtNum(t.draws), n: 'draw.ok' }),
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
      const chState = channel?.state ?? 'unknown'
      const chOn = chState === 'open' || chState === 'online'
      const llmOn = Boolean(llm && llm.effort) && llm.configured !== false
      const voiceOn = Boolean(voice && voice.engine && voice.silk)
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
            state: chOn ? 'on' : (chState === 'unknown' ? 'warn' : 'off'),
            name: '通道 qq',
            why: chOn ? `在线${channel?.selfId ? ` · ${channel.selfId}` : ''}` : `灭 · ${chState === 'offline' ? 'QQ 侧没连上' : chState === 'off' ? '未配置地址' : '连接状态未知'}`,
          }),
          h(Light, {
            state: llmOn ? 'on' : 'off',
            name: '模型',
            why: llmOn ? `${llm?.model ?? ''} · ${llm?.effort}${llm?.effortSource ? `（${llm.effortSource}）` : ''}` : `灭 · ${llm?.configured === false ? '未配置 provider' : (llm?.error ?? '契约不匹配')}`,
          }),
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
      return h(Card, { title: '三观' },
        !v
          ? h('p', { className: 'idn7-empty' }, '还没有形成。要等记得住的人和事够多，才谈得上「她怎么看」。')
          : h('table', { className: 'idn7-table' },
              h('tbody', null,
                h('tr', null, h('td', null, '自己的判断'), h('td', { className: 'num' }, `${fmtNum(v.behaviors)} 条`)),
                h('tr', null, h('td', null, '两难选择'), h('td', { className: 'num' }, `${fmtNum(v.choices)} 次`)),
                h('tr', null, h('td', null, '说实话 / 不伤人'), h('td', null, lean)),
              )),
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
              : null,
          ),
        ),
      )
    }

    /* ===================================================================
       ③ 认识谁
       =================================================================== */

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
      return h(Card, { title: '通道', field: 'registry.channels[]', badge: '已接', badgeKind: 'have' },
        ch
          ? h('table', { className: 'idn7-table' },
              h('tbody', null,
                h('tr', null, h('td', null, '状态'), h('td', null, ch.state ?? '—')),
                h('tr', null, h('td', null, '账号'), h('td', null, ch.selfId ?? '—')),
                h('tr', null, h('td', null, '最近收到'), h('td', null, fmtTime(ch.lastSeenAt))),
                h('tr', null, h('td', null, '能力'), h('td', null, Array.isArray(ch.caps) ? ch.caps.join(' / ') : '—')),
              ),
            )
          : h('p', { className: 'idn7-empty' }, '通道没接上。QQ 适配器在 channels/qq.js，靠 registry.registerChannel 接线。'),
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
    const SETTING_SECTIONS = Object.freeze({
      'draw.moss': 'MOSS 引擎', 'draw.anime': '动漫', 'draw.cinematic': '成片档',
      'draw.loras': 'LoRA', 'draw.lora': 'LoRA', 'draw.queue': '排队',
      'draw.guard': '正向约束词', 'draw.guardWords': '正向约束词',
      'draw.style': '风格路由', 'draw.twoStage': '二采', 'draw.steps': '出图参数',
      'draw.sampler': '出图参数', 'draw.cfg': '出图参数', 'draw.width': '画布', 'draw.height': '画布',
      'draw.vae': 'VAE / 底模', 'draw.model': '底模', 'draw.engine': '引擎', 'draw.maxTokens': '提示词',
      'draw.timeout': '超时', 'draw.single': '单人','draw.custom': '自定义',
      prompt: '提示词', memory: '记忆', voice: '语音', persona: '人设', tool: '工具',
      web: '联网', state: '状态', comfyui: 'ComfyUI', llm: '模型通道', onebot: 'QQ',
      story: '经历', security: '安全', send: '发送', reasoning: '推理', panel: '面板',
    })

    function sectionOf(id) {
      const seg = String(id).split('.')
      const two = seg.slice(0, 2).join('.')
      if (SETTING_SECTIONS[two]) return { key: two, label: SETTING_SECTIONS[two] }
      if (SETTING_SECTIONS[seg[0]]) return { key: seg[0], label: SETTING_SECTIONS[seg[0]] }
      return { key: seg[0], label: seg[0] }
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

    function SettingsBody() {
      const [groups, setGroups] = React.useState(null)
      const [phase, setPhase] = React.useState('loading')
      const [err, setErr] = React.useState('')
      const [patch, setPatch] = React.useState({})
      const [save, setSave] = React.useState({ phase: 'idle', msg: '' })

      const load = React.useCallback(async () => {
        setPhase('loading'); setErr('')
        const r = await panelPost('settings')
        if (r.ok && r.data?.groups) { setGroups(r.data.groups); setPhase('ready') }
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

      return h('div', null,
        h('div', { className: 'idn7-section' },
          h('h2', null, h('span', { className: 'idx' }, '⚙'), '设置'),
        ),
        h('div', { className: 'idn7-settings-grid' },
          (groups ?? []).flatMap((g) => settingsSections(g).map((sec) => h(Card, {
            key: g.id + '/' + sec.key,
            title: sec.key === g.id ? (g.label ?? g.id) : `${sec.label}`,
          },
            h('div', { className: 'idn7-settings-count' }, `${g.label ?? ''} · ${sec.items.length} 项`),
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
          ))),
          h(Card, { key: 'danger', title: '危险' },
            h('table', { className: 'idn7-table' },
              h('thead', null, h('tr', null,
                h('th', null, '动作'), h('th', null, '操作'), h('th', null, '说明'),
              )),
              h('tbody', null, DANGER_ACTIONS.map((d) => h(DangerRow, { key: d.id, item: d }))),
            ),
          ),
        ),
        h('div', { className: 'idn7-save-bar' },
          h('button', { className: 'idn7-btn primary', disabled: save.phase === 'busy' || !Object.keys(patch).length, onClick: saveAll },
            save.phase === 'busy' ? '保存中…' : `保存${Object.keys(patch).length ? `（${Object.keys(patch).length} 项）` : ''}`),
          save.phase === 'done' ? h('span', { className: 'ok' }, save.msg) : null,
          save.phase === 'err' ? h('span', { className: 'bad' }, save.msg) : null,
        ),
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
      )
    }

    function Degraded({ list }) {
      if (!Array.isArray(list) || !list.length) return null
      return h('div', { className: 'idn7-notice', style: { borderColor: 'var(--warn)' } },
        h('b', null, '有些数据取不到：'), ' ', list.join(' · '), ' —— 这些块显示的是「——」，不是 0。',
      )
    }

    function Overview({ sum }) {
      return h(React.Fragment, null,
        h('div', { className: 'idn7-head' },
          h('h1', null, '鲸鱼娘'),
          h('span', { className: 'meta' }, `dsh-identity-v2 · 状态总览 · ${sum?.at ? new Date(sum.at).toLocaleString('zh-CN') : '—'}`),
          h('span', { className: 'tag' }, '运行时'),
        ),
        h(Degraded, { list: sum?.degraded }),
        h(Section, { idx: '①', title: '她怎么样', cite: 'requirements §5.7.5 面板顺序第 1、2 档' },
          h('div', { className: 'idn7-grid' },
            h(RelationCard, { sum }),
            h(VitalCard, { sum }),
          ),
          h('div', { className: 'idn7-grid' },
            h(TodayCard, { sum }),
            h(FeaturesCard, { sum }),
          ),
          h('div', { className: 'idn7-grid' },
            h(MoodCard, { sum }),
            h(NeedsCard, { sum }),
          ),
        ),
        h(Section, { idx: '④', title: '她怎么想', cite: 'N11 思考链 / N12 我知道谁是谁 / N13 / N14' },
          h('div', { className: 'idn7-grid' },
            h(ThoughtsCard, { sum }),
            h(PersonaCard, { sum }),
          ),
          h('div', { className: 'idn7-grid' },
            h(ValuesCard, { sum }),
            h(StanceCard, { sum }),
          ),
        ),
        h(Section, { idx: '③', title: '认识谁', cite: 'requirements §5.7.5 第 3 档「其他人」' },
          h('div', { className: 'idn7-grid' },
            h(PeopleCard, { sum }),
            h(MemoryCard, { sum }),
          ),
        ),
        h(Section, { idx: '系统', title: '正常吗', cite: '给维护者看' },
          h('div', { className: 'idn7-grid' },
            h(ChannelCard, { sum }),
            h(CronCard, { sum }),
          ),
          h('div', { className: 'idn7-grid' },
            h(AuditCard, { sum }),
            h(RisksCard, { sum }),
          ),
        ),
      )
    }

    function IdentityPanel() {
      const [tab, setTab] = React.useState('overview')
      const [phase, setPhase] = React.useState('loading')
      const [sum, setSum] = React.useState(null)
      const [err, setErr] = React.useState('')

      const load = React.useCallback(async () => {
        setPhase('loading'); setErr('')
        const r = await panelPost('data')
        if (r.ok) { setSum(r.data); setPhase('ready') }
        else { setPhase('error'); setErr(r.error ?? '读取失败') }
      }, [])
      React.useEffect(() => { load() }, [load])

      let body
      if (phase === 'loading') {
        body = h(React.Fragment, null,
          h('div', { className: 'idn7-skel', style: { width: '30%' } }),
          h('div', { className: 'idn7-skel', style: { width: '60%', marginTop: 8 } }),
        )
      } else if (phase === 'error') {
        body = h(ErrorBox, { onRetry: load }, `面板数据读不到：${err}`)
      } else if (tab === 'settings') {
        body = h(SettingsBody)
      } else {
        body = h(Overview, { sum })
      }

      return h('div', { className: 'idn7-root' },
        h('style', null, CSS),
        tab === 'overview' ? null : h('div', { className: 'idn7-head' },
          h('h1', null, '鲸鱼娘'),
          h('span', { className: 'meta' }, 'dsh-identity-v2 · 设置'),
        ),
        h(Tabs, { tab, setTab }),
        body,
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
