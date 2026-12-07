/**
 * dsh-identity v2 —— 浏览器半边：侧栏入口 + 主面板 + 设置页。
 *
 * 与旧版的根本区别：
 *   旧版 client.js 只做两件事：注册一个侧栏图标，然后 iframe 加载 /qqbot-refine
 *   （那张 247 KB 的 panel.html）。**界面其实是旧 HTML，不是 React。**
 *   v2 直接渲染 React，不嵌 iframe —— 因为 v2 的模块和旧页面已经对不上了。
 *
 * 两个注册点（设置不再是独立槽，而是主面板第二个标签页，2026-12-07 定案）：
 *   ① sidebar.panellist  侧栏图标
 *   ② main               点开后的内容（两个 tab：总览 / 设置）
 *
 * 颜色只用 --dsw-alias-*，宿主切深浅主题时跟着变，不写两套。
 */

window.__ModuleLoader__.load({
  id: 'dsh-identity-v2',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'identity'
    const LABEL = '鲸鱼娘'

    /* ---------------- 样式（只用宿主 token） ---------------- */

    const CSS = `
      .idn2-root{height:100%;min-height:0;box-sizing:border-box;overflow:auto;
        background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);
        font:13px/1.6 "Segoe UI","Microsoft YaHei",system-ui,sans-serif;padding:20px}
      .idn2-h1{font-size:18px;font-weight:600;margin:0 0 4px}
      .idn2-sub{font-size:12px;color:var(--dsw-alias-label-secondary);margin:0 0 16px}

      .idn2-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);
        border-radius:10px;padding:16px;margin-bottom:12px}
      .idn2-card-h{font-size:13px;font-weight:600;margin:0 0 12px;
        display:flex;align-items:center;gap:8px}
      .idn2-dot{width:8px;height:8px;border-radius:999px;flex:none;
        background:var(--dsw-alias-state-idle-primary)}
      .idn2-dot.ok{background:var(--dsw-alias-state-success-primary)}
      .idn2-dot.warn{background:var(--dsw-alias-state-warn-primary)}
      .idn2-dot.bad{background:var(--dsw-alias-state-error-primary)}

      .idn2-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}

      .idn2-kv{display:flex;justify-content:space-between;gap:12px;
        font-size:12.5px;padding:3px 0}
      .idn2-kv span:first-child{color:var(--dsw-alias-label-secondary)}
      .idn2-kv span:last-child{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}

      /* 进度条：三档，唯一实现 */
      .idn2-bar{margin:10px 0}
      .idn2-bar-top{display:flex;justify-content:space-between;font-size:12px;margin-bottom:5px}
      .idn2-bar-top span:first-child{color:var(--dsw-alias-label-secondary)}
      .idn2-bar-top span:last-child{font-variant-numeric:tabular-nums}
      .idn2-bar-track{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);
        border-radius:999px;overflow:hidden}
      .idn2-bar-fill{height:100%;border-radius:999px;transition:width .28s ease-out}
      .idn2-bar-main .idn2-bar-track{height:8px}
      .idn2-bar-thin .idn2-bar-track{height:4px}
      .idn2-bar-seg .idn2-bar-track{height:4px}
      @media (prefers-reduced-motion:reduce){.idn2-bar-fill{transition:none}}

      /* 三态 */
      .idn2-empty,.idn2-error{text-align:center;padding:32px 16px;color:var(--dsw-alias-label-secondary)}
      .idn2-empty-t,.idn2-error-t{font-size:13px;color:var(--dsw-alias-label-primary);margin-bottom:6px}
      .idn2-btn{font:12.5px/1 inherit;padding:6px 12px;border-radius:8px;cursor:pointer;margin-top:10px;
        border:1px solid var(--dsw-alias-border-l1);background:transparent;
        color:var(--dsw-alias-label-secondary)}
      .idn2-btn:hover{color:var(--dsw-alias-label-primary);
        border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}
      .idn2-tabs{display:flex;gap:6px;margin:0 0 14px;border-bottom:1px solid var(--dsw-alias-border-l1)}
      .idn2-tab{font:13px/1 inherit;padding:8px 12px;cursor:pointer;background:transparent;border:0;
        border-bottom:2px solid transparent;color:var(--dsw-alias-label-secondary)}
      .idn2-tab.on{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary)}
      .idn2-skel{background:var(--dsw-alias-bg-layer-2);border-radius:6px;height:14px;margin:8px 0;
        animation:idn2-shim 1.4s ease-in-out infinite}
      @keyframes idn2-shim{0%,100%{opacity:.5}50%{opacity:1}}
      @media (prefers-reduced-motion:reduce){.idn2-skel{animation:none}}
    `

    /* ---------------- 侧栏图标 ---------------- */

    function WhaleIcon(props) {
      const size = Math.max(12, Number(props && props.size) || 18)
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6,
        strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', style: { display: 'block' },
      },
      h('path', {
        d: 'M3.4 13.6c0-4 3.1-6.8 7.4-6.8 2.9 0 5.1 1.5 6.1 3.6l3.1-2.2v4.9c0 4.4-3.7 6.7-8.4 6.7S3.4 17.7 3.4 13.6Z',
      }),
      h('circle', { cx: 9.3, cy: 13.2, r: 0.95, fill: 'currentColor', stroke: 'none' }))
    }

    /* ---------------- 进度条（唯一实现，四边界） ---------------- */

    /**
     * 分母为 0 显示「暂无」；负值钳 0；超上限条钳 100% 但文字给真值。
     * 逻辑与 ui/progress-bar.js 同源，这里内联一份是因为客户端拿不到那个模块。
     */
    function barModel(value, max) {
      const v = Number(value), m = Number(max)
      if (!Number.isFinite(m) || m <= 0) {
        return { percent: 0, label: '暂无', level: 'empty' }
      }
      const val = Number.isFinite(v) ? Math.max(0, v) : 0
      const over = val > m
      const ratio = val / m
      return {
        percent: Math.round(Math.max(0, Math.min(1, ratio)) * 100),
        // 超上限时文字显示真值，画到顶但实际更多这个信息不能丢
        label: over ? `${val} / ${m}` : `${Math.round(ratio * 100)}%`,
        level: ratio >= 0.9 ? 'bad' : ratio >= 0.7 ? 'warn' : 'ok',
      }
    }

    function LevelVar(level) {
      if (level === 'bad') return 'var(--dsw-alias-state-error-primary)'
      if (level === 'warn') return 'var(--dsw-alias-state-warn-primary)'
      if (level === 'empty') return 'var(--dsw-alias-bg-layer-2)'
      return 'var(--dsw-alias-brand-primary)'
    }

    function Bar(props) {
      const m = barModel(props.value, props.max)
      const tone = props.tone || 'main'
      return h('div', { className: 'idn2-bar idn2-bar-' + tone },
        h('div', { className: 'idn2-bar-top' },
          h('span', null, props.label || ''),
          h('span', { style: m.level === 'bad' ? { color: 'var(--dsw-alias-state-error-primary)' } : null }, m.label)),
        h('div', { className: 'idn2-bar-track' },
          h('div', {
            className: 'idn2-bar-fill',
            style: { width: m.percent + '%', background: LevelVar(m.level) },
          })))
    }

    /* ---------------- 三态 ---------------- */

    function Skeleton() {
      return h('div', { className: 'idn2-card' },
        h('div', { className: 'idn2-skel', style: { width: '40%' } }),
        h('div', { className: 'idn2-skel' }),
        h('div', { className: 'idn2-skel', style: { width: '75%' } }))
    }

    function Empty(props) {
      return h('div', { className: 'idn2-card' },
        h('div', { className: 'idn2-empty' },
          h('div', { className: 'idn2-empty-t' }, props.title || '还没有数据'),
          h('div', null, props.hint || ''),
          props.action ? h('button', { type: 'button', className: 'idn2-btn', onClick: props.onAction }, props.action) : null))
    }

    function ErrorBox(props) {
      const [copied, setCopied] = React.useState(false)
      const copy = () => {
        const diag = [
          `位置: ${props.where || '鲸鱼娘面板'}`,
          `时间: ${new Date().toISOString()}`,
          `错误: ${String(props.message || '未知').slice(0, 300)}`,
        ].join('\n')
        try {
          navigator.clipboard.writeText(diag)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch { /* ignore */ }
      }
      return h('div', { className: 'idn2-card' },
        h('div', { className: 'idn2-error' },
          h('div', { className: 'idn2-error-t' }, '出了点问题'),
          h('div', null, String(props.message || '未知错误').slice(0, 200)),
          h('button', { type: 'button', className: 'idn2-btn', onClick: props.onRetry }, '重试'),
          h('button', {
            type: 'button', className: 'idn2-btn', style: { marginLeft: 8 }, onClick: copy,
          }, copied ? '已复制' : '复制诊断信息')))
    }

    /* ---------------- 主面板 ---------------- */

    /** 两个标签页：总览（只读） / 设置（可改）。设置不再是独立槽位。 */
    function TabBar(props) {
      return h('div', { className: 'idn2-tabs' },
        [['overview', '总览'], ['settings', '设置']].map(([id, label]) =>
          h('button', {
            key: id,
            type: 'button',
            className: 'idn2-tab' + (props.tab === id ? ' on' : ''),
            onClick: () => props.onChange(id),
          }, label)))
    }

    /**
     * 数据通道。
     *
     * 早先这里读 window.__DSH_IDENTITY__，设想的是「服务端挂个全局」。
     * 但插件跑在另一个进程里，它够不着浏览器里的 window ——
     * 没有任何机制能跨进程塞一个全局进来。那是凭空发明的接口，
     * 所以面板一直显示「数据通道还没接上」，而且没坏可修。
     *
     * 真通道是宿主给的 webServer 路由（index.js 里挂的两条）。
     * 用相对路径 fetch，同源，不用管端口。
     */
    // 面板唯一入口：所有请求一个 POST，用 action 分流（服务端 index.js 的 PANEL_PATH）。
    const PANEL_PATH = '/identity-action'

    /** 一次面板请求。失败一律返回 {ok:false,error}，不抛 */
    async function panelPost(action, body) {
      try {
        const r = await fetch(PANEL_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, ...(body || {}) }),
        })
        if (!r.ok) {
          const code = r.status === 413 ? 'too_large' : `http_${r.status}`
          return { ok: false, code, error: `面板接口返回 ${r.status}` }
        }
        return await r.json()
      } catch (e) {
        // 路由没挂（插件没起来/宿主没给 webServer）时就是这里
        return { ok: false, code: 'no_link', error: `连不上面板接口：${(e && e.message) || e}` }
      }
    }

    function IdentityPanel() {
      const [tab, setTab] = React.useState('overview')
      const [phase, setPhase] = React.useState('loading')
      const [sum, setSum] = React.useState(null)
      const [err, setErr] = React.useState(null)
      const started = React.useRef(Date.now())

      const load = React.useCallback(() => {
        setPhase('loading')
        setErr(null)
        started.current = Date.now()

        let alive = true
        panelPost('data')
          .then((r) => {
            if (!alive) return
            // 路由没挂 / 插件没起来：这不是「数据为空」，是「没通道」。
            // 两者必须分开显示，否则人会以为她真的什么都没做。
            if (r && r.code === 'not_configured') {
              setSum({ missing: true })
              setPhase('ready')
              return
            }
            if (r && r.ok && r.data) {
              setSum(r.data)
              setPhase('ready')
            } else {
              setErr((r && r.error) || '面板数据取不到')
              setPhase('error')
            }
          })
          .catch((e) => {
            if (!alive) return
            setErr(String((e && e.message) || e))
            setPhase('error')
          })
        return () => { alive = false }
      }, [])

      React.useEffect(() => { void load() }, [load])

      // 超时保护：8 秒还没 ready 就转错误态，不许无限转圈
      React.useEffect(() => {
        if (phase !== 'loading') return
        const t = setTimeout(() => {
          if (Date.now() - started.current >= 8000 && phase === 'loading') {
            setErr('等了超过 8 秒还没回来')
            setPhase('error')
          }
        }, 8000)
        return () => clearTimeout(t)
      }, [phase])

      /* ---- 缺通道：明确说没有，不装成「正常但空」 ---- */
      if (phase === 'ready' && sum && sum.missing) {
        return h('div', { className: 'idn2-root' },
          h('style', null, CSS),
          h('h1', { className: 'idn2-h1' }, LABEL),
          h('p', { className: 'idn2-sub' }, '状态总览 / 设置'),
          h(TabBar, { tab, onChange: setTab }),
          h(Empty, {
            title: '面板接口还没接上',
            hint: '插件里挂面板路由失败了（宿主没给 webServer）。看日志里那行 [identity] 就知道原因',
            action: '重新检查',
            onAction: load,
          }))
      }

      const st = (sum && sum.status) || {}
      const today = (sum && sum.today) || {}
      const risks = (sum && sum.risks) || {}
      const mem = (sum && sum.memory) || null
      const degraded = (sum && sum.degraded) || []

      // 有降级的项：一律显示「取不到」，不显示 0
      const shown = (v, suffix) =>
        v == null ? '取不到' : `${v}${suffix || ''}`

      return h('div', { className: 'idn2-root' },
        h('style', null, CSS),
        h('h1', { className: 'idn2-h1' }, LABEL),
        h('p', { className: 'idn2-sub' }, '状态总览 / 设置 · 数据来自 dashboardSummary，面板不直接读文件'),
        h(TabBar, { tab, onChange: setTab }),

        tab === 'settings' ? h(SettingsBody, {}) : phase === 'loading' ? h(Skeleton) : null,
        tab === 'settings' ? null : phase === 'error' ? h(ErrorBox, { message: err, onRetry: load, where: '主面板' }) : null,

        tab === 'settings' ? null : phase === 'ready'
          ? h(React.Fragment, null,
              h('div', { className: 'idn2-card' },
                h('div', { className: 'idn2-card-h' },
                  h('span', { className: 'idn2-dot ' + (st.level === 'warn' ? 'warn' : st.level === 'bad' ? 'bad' : 'ok') }),
                  h('span', null, '状态')),
                // 精力：0 是合法值（真的没电），null 才是取不到
                h(Bar, { label: '精力', value: st.energy, max: 100, tone: 'main' }),
                h('div', { className: 'idn2-kv' },
                  h('span', null, '当前心情'),
                  h('span', null, st.mood ? `${st.mood.name} ${Math.abs(st.mood.value).toFixed(2)}` : '取不到'))),

              h('div', { className: 'idn2-grid' },
                h('div', { className: 'idn2-card' },
                  h('div', { className: 'idn2-card-h' }, h('span', null, '今日')),
                  h('div', { className: 'idn2-kv' }, h('span', null, '出图'), h('span', null, shown(today.draws))),
                  h('div', { className: 'idn2-kv' }, h('span', null, '待办承诺'), h('span', null, shown(today.openPromises)))),

                h('div', { className: 'idn2-card' },
                  h('div', { className: 'idn2-card-h' }, h('span', null, '记忆')),
                  mem && mem.cap > 0
                    ? h(Bar, { label: '占用', value: mem.count, max: mem.cap, tone: 'thin' })
                    : h('div', { className: 'idn2-kv' },
                        h('span', null, '占用'),
                        h('span', null, mem ? shown(mem.count) : '取不到'))),

                // 成长（v7 ③）：三态计数，数字来自 dashboard.growth，面板不自己算
                h('div', { className: 'idn2-card' },
                  h('div', { className: 'idn2-card-h' }, h('span', null, '成长')),
                  sum.growth
                    ? h(React.Fragment, null,
                        h('div', { className: 'idn2-kv' }, h('span', null, '观察中'), h('span', null, shown(sum.growth.candidate))),
                        h('div', { className: 'idn2-kv' }, h('span', null, '已固化'), h('span', null, shown(sum.growth.primary))),
                        h('div', { className: 'idn2-kv' }, h('span', null, '已淘汰'), h('span', null, shown(sum.growth.dropped))))
                    : h('div', { className: 'idn2-kv' }, h('span', null, '状态'), h('span', null, '取不到'))),

                // 情绪七维（v7 ⑥）：每维一根细条，值域 0..1
                h('div', { className: 'idn2-card' },
                  h('div', { className: 'idn2-card-h' }, h('span', null, '情绪')),
                  sum.moodSeven && sum.moodSeven.seven
                    ? Object.entries(sum.moodSeven.seven).slice(0, 7).map(([k, v], i) =>
                        h(Bar, { key: k + i, label: k, value: v, max: 1, tone: 'seg' }))
                    : h('div', { className: 'idn2-kv' }, h('span', null, '七维'), h('span', null, '取不到')))),

              h('div', { className: 'idn2-card' },
                h('div', { className: 'idn2-card-h' },
                  h('span', { className: 'idn2-dot ' + (risks.level === 'warn' ? 'warn' : 'ok') }),
                  h('span', null, '风险')),
                (risks.items && risks.items.length
                  ? risks.items.map((it, i) => h('div', { key: i, className: 'idn2-kv' },
                      h('span', null, '·'), h('span', null, it)))
                  : h('div', { className: 'idn2-kv' }, h('span', null, '没有发现异常')))),

              degraded.length
                ? h('div', { className: 'idn2-card' },
                    h('div', { className: 'idn2-card-h' }, h('span', null, '取不到的项')),
                    degraded.map((d, i) => h('div', { key: i, className: 'idn2-kv' },
                      h('span', null, d))))
                : null)
          : null)
    }

    /* ---------------- 危险操作（两级确认） ---------------- */

    /**
     * 可逆的单击生效；不可逆的必须打「确认」二字。
     *
     * 关键：**输入框不预填**。预填等于把两步变一步，手滑照样删。
     */
    const DANGER_ACTIONS = [
      { action: 'memory.clear', label: '清空全部记忆', hint: '记忆文件会被清空，无法恢复', undoable: false },
      { action: 'traits.reset', label: '重置性格', hint: '所有 traits 回到观察中，已固化的会丢', undoable: false },
      { action: 'audit.purge', label: '删除审计日志', hint: '历史记录清空，事后无法追溯', undoable: false },
      { action: 'promise.cancelAll', label: '取消全部承诺', hint: '未完成的承诺全部作废', undoable: false },
      { action: 'autonomy.pause', label: '暂停主动开口', hint: '随时可以再打开', undoable: true },
      { action: 'draw.toggle', label: '关掉生图', hint: '随时可以再打开', undoable: true },
    ]
    const CONFIRM_WORD = '确认'

    function DangerRow(props) {
      const it = props.item
      const [armed, setArmed] = React.useState(false)
      const [typed, setTyped] = React.useState('')
      const [done, setDone] = React.useState('')

      const run = () => {
        Promise.resolve(panelPost('danger', { action: it.action, typed }))
          .then((r) => setDone(r && r.ok ? '已执行' : ((r && r.error) || '没执行')))
          .catch((e) => setDone(String((e && e.message) || e)))
      }

      // 可逆：一个按钮点完就完了
      if (it.undoable) {
        return h('div', { className: 'idn2-kv' },
          h('span', null, it.label),
          h('button', { type: 'button', className: 'idn2-btn', style: { marginTop: 0 }, onClick: run },
            done || '执行'))
      }

      // 不可逆：两步
      return h('div', { style: { padding: '8px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
        h('div', { className: 'idn2-kv' },
          h('span', null, it.label),
          h('button', {
            type: 'button', className: 'idn2-btn', style: { marginTop: 0 },
            onClick: () => { setArmed(!armed); setDone(''); setTyped('') },
          }, armed ? '取消' : '执行')),
        h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, it.hint),
        armed
          ? h('div', { style: { marginTop: 8 } },
              h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)', marginBottom: 6 } },
                `要输入「${CONFIRM_WORD}」才能执行`),
              h('input', {
                type: 'text',
                // 故意不预填：预填等于没有第二步
                value: typed,
                placeholder: CONFIRM_WORD,
                onChange: (e) => setTyped(e.target.value),
                style: {
                  font: '12.5px/1 inherit', padding: '5px 8px', borderRadius: 6, width: 120,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  background: 'var(--dsw-alias-bg-layer-2)',
                  color: 'var(--dsw-alias-label-primary)',
                },
              }),
              h('button', {
                type: 'button', className: 'idn2-btn', style: { marginLeft: 8, marginTop: 0 },
                onClick: run,
              }, '确定执行'))
          : null,
        done ? h('div', { style: { fontSize: 12, marginTop: 6 } }, done) : null)
    }

    /* ---------------- 设置（主面板第二个标签页） ---------------- */

    /** 读设置项（含当前值、默认值、说明） */
    async function fetchSettings() {
      return panelPost('settings')
    }

    /** 提交一批改动。服务端会再校验一次 */
    async function putSettings(patch) {
      return panelPost('settings.save', { patch })
    }

    const INPUT_STYLE = {
      font: '12.5px/1 inherit',
      padding: '5px 8px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-layer-2)',
      color: 'var(--dsw-alias-label-primary)',
      width: '100%',
      maxWidth: 360,
      boxSizing: 'border-box',
    }

    /** 一行设置：标签 + 说明 + 控件 + 改没改 */
    function SettingRow(props) {
      const it = props.item
      const [val, setVal] = React.useState(it.value)
      const [note, setNote] = React.useState('')
      const dirty = String(val) !== String(it.value)

      const commit = () => {
        if (!dirty) return
        setNote('保存中…')
        Promise.resolve(props.onSave(it.id, val))
          .then((r) => {
            if (r && r.ok) setNote('已保存')
            else setNote((r && r.error) || '没保存')
          })
          .catch((e) => setNote(String((e && e.message) || e)))
      }

      let control
      if (it.type === 'bool') {
        control = h('input', {
          type: 'checkbox',
          checked: Boolean(val),
          // 开关点一下就存，不必再按保存 —— 一个 checkbox 后面跟个保存按钮很怪
          onChange: (e) => {
            const next = e.target.checked
            setVal(next)
            setNote('保存中…')
            Promise.resolve(props.onSave(it.id, next))
              .then((r) => setNote(r && r.ok ? '已保存' : ((r && r.error) || '没保存')))
              .catch((e2) => setNote(String((e2 && e2.message) || e2)))
          },
        })
      } else if (it.type === 'enum') {
        control = h('select', {
          value: val,
          onChange: (e) => setVal(e.target.value),
          style: INPUT_STYLE,
        }, (it.options || []).map((o) => h('option', { key: o, value: o }, o)))
      } else if (it.type === 'number') {
        control = h('input', {
          type: 'number',
          value: val,
          min: it.min,
          max: it.max,
          step: it.step || 1,
          onChange: (e) => setVal(e.target.value),
          style: INPUT_STYLE,
        })
      } else if (it.type === 'text') {
        control = h('textarea', {
          value: val ?? '',
          rows: 3,
          onChange: (e) => setVal(e.target.value),
          style: { ...INPUT_STYLE, maxWidth: 520, resize: 'vertical' },
        })
      } else {
        control = h('input', {
          type: it.secret ? 'password' : 'text',
          value: val ?? '',
          // 密钥：不预填真值，只描个形状。要改就整个重打
          placeholder: it.secret && it.value ? `${it.value}（要改就重打）` : '',
          onChange: (e) => setVal(e.target.value),
          style: INPUT_STYLE,
        })
      }

      return h('div', { style: { padding: '10px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
        h('div', { className: 'idn2-kv' },
          h('span', null, it.label),
          h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } },
            it.secret ? '已设置（不显示）' : `默认 ${String(it.defaultValue)}`)),
        h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', margin: '4px 0 6px' } }, it.hint),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
          control,
          !dirty && !note
            ? null
            : h('button', {
                type: 'button',
                className: 'idn2-btn',
                style: { marginTop: 0, flex: 'none' },
                onClick: commit,
              }, dirty ? '保存' : '好'),
          note ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, note) : null))
    }

    const SETTINGS_GROUPS = [
      { id: 'draw', label: '生图', hint: 'ComfyUI 地址、工作流、底模、LoRA、额度' },
      { id: 'chat', label: '对话', hint: '接话概率、冷却、沉默阈值' },
      { id: 'memory', label: '记忆', hint: '分域、上限、清扫周期' },
      { id: 'persona', label: '人设', hint: '性格上限、优先级' },
      { id: 'channel', label: '通道', hint: 'QQ 地址、token、重连' },
    ]

    function SettingsBody() {
      const [phase, setPhase] = React.useState('loading')
      const [groups, setGroups] = React.useState([])
      const [err, setErr] = React.useState(null)

      const load = React.useCallback(() => {
        setPhase('loading')
        fetchSettings().then((r) => {
          if (r && r.ok && r.data && Array.isArray(r.data.groups)) {
            setGroups(r.data.groups)
            setPhase('ready')
          } else {
            setErr((r && r.error) || '设置取不到')
            setPhase('error')
          }
        })
      }, [])

      React.useEffect(() => { void load() }, [load])

      /**
       * 保存一个改动。服务端回的是最新全量，直接换掉，
       * 这样「保存成功但值其实被规范化了」也能立刻看见。
       */
      const save = React.useCallback((id, value) => {
        return putSettings({ [id]: value }).then((r) => {
          if (r && r.ok && r.data && Array.isArray(r.data.groups)) setGroups(r.data.groups)
          return r ?? { ok: false, error: '没有返回' }
        })
      }, [])

      const body = []
      body.push(h('div', { key: 's', className: 'idn2-sub' }, '能改的都在这里；总览只看不改'))

      if (phase === 'loading') body.push(h(Skeleton, { key: 'l' }))
      if (phase === 'error') {
        body.push(h(ErrorBox, { key: 'e', message: err, onRetry: load, where: '设置页' }))
      }
      if (phase === 'ready' && !groups.length) {
        body.push(h(Empty, { key: '0', title: '没有可改的设置项', hint: '后端没返回字段清单' }))
      }

      if (phase === 'ready') {
        for (const g of groups) {
          body.push(h('div', { key: 'g-' + g.id, className: 'idn2-card' },
            h('div', { className: 'idn2-card-h' }, h('span', null, g.label)),
            h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginBottom: 6 } }, g.hint),
            (g.items || []).map((it) => h(SettingRow, {
              key: it.id,
              item: it,
              onSave: save,
            }))))
        }
      }

      // 危险操作单独一张卡，风格与上面不同（红点），避免手滑当成普通设置
      body.push(h('div', { key: 'danger', className: 'idn2-card' },
        h('div', { className: 'idn2-card-h' },
          h('span', { className: 'idn2-dot bad' }),
          h('span', null, '危险操作')),
        h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginBottom: 8 } },
          '不可逆的要输入「确认」二字；可逆的单击生效'),
        DANGER_ACTIONS.map((it) => h(DangerRow, { key: it.action, item: it }))))

      return h(React.Fragment, null, ...body)
    }

    /* ---------------- 注册 ---------------- */

    return {
      inject: ['slots'],
      apply(ctx) {
        const fail = (what, err) => {
          console.warn(`[dsh-identity-v2] ${what}注册失败:`, err && err.message)
        }

        // ① 侧栏入口。replaceRisk = none，不会盖掉宿主导航
        try {
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 40,
              label: () => LABEL,
            }, WhaleIcon))
        } catch (err) { fail('侧栏入口', err) }

        // ② 主面板。key 与侧栏 id 一致，点图标才切得过来；
        // 设置是它的第二个标签页，不再单独注册 settings.section（2026-12-07 定案）。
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
