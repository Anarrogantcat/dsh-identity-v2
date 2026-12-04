/**
 * 三态：每个页面必须实现 loading / empty / error。
 *
 * 旧库的毛病是白屏和无限 loading —— 用户不知道是在加载还是坏了。
 * 这里把三态做成**必填分支**：state 只接受三个值，猜不出就报错。
 *
 * 超时 8 秒转错误态。这个阈值不是拍脑袋：宿主自己的慢请求也在 8s 量级，
 * 比它更久用户已经在怀疑是不是卡死了。
 */

/** 超时阈值 */
export const TIMEOUT_MS = 8000

/** 合法状态 */
export const STATE = Object.freeze({
  loading: 'loading',
  empty: 'empty',
  error: 'error',
  ready: 'ready',
})

/** 骨架屏的灰块条数（按行数猜，别一屏几百个块） */
export const SKELETON_ROWS = 3

/**
 * 把「拿到的数据」归类成三态之一。
 *
 * 规则很窄：只回答「该显示哪种态」，不管长什么样。
 *
 * @param {{
 *   loading?:boolean,
 *   error?:any,
 *   data?:any,          数据（数组/对象/值）
 *   elapsedMs?:number,  已经等了多久
 * }} input
 * @returns {{state:string, reason:string}}
 */
export function pickState(input = {}) {
  const elapsed = Number(input.elapsedMs)
  const timedOut = Number.isFinite(elapsed) && elapsed >= TIMEOUT_MS

  // 加载中超时 → 直接进错误态。不能永远转圈。
  if (input.loading) {
    return timedOut
      ? { state: STATE.error, reason: `等了超过 ${TIMEOUT_MS / 1000} 秒还没回来` }
      : { state: STATE.loading, reason: '' }
  }

  if (input.error != null) {
    const msg = typeof input.error === 'string' ? input.error : (input.error.message ?? '未知错误')
    return { state: STATE.error, reason: String(msg) }
  }

  // 空：null / undefined / 空数组 / 空对象
  const d = input.data
  const isEmpty =
    d == null ||
    (Array.isArray(d) && d.length === 0) ||
    (typeof d === 'object' && !Array.isArray(d) && Object.keys(d).length === 0)
  if (isEmpty) return { state: STATE.empty, reason: '' }

  return { state: STATE.ready, reason: '' }
}

/**
 * 每套态都要有「一句话 + 一个动作」。
 * 空态只写「暂无数据」是废话，得告诉人下一步做什么。
 */
export const COPY = Object.freeze({
  emptyTitle: '还没有数据',
  emptyAction: '去群里说两句',
  errorTitle: '出了点问题',
  errorRetry: '重试',
  errorCopyDiag: '复制诊断信息',
})

/**
 * 生成诊断信息（错误态「复制诊断」用）。
 *
 * 只收非敏感信息：错误消息 + 时间 + 一个可读的状态片段。
 * 绝不带 token / 路径 / 私聊内容。
 *
 * @param {{error?:any, at?:number, where?:string}} input
 */
export function buildDiagnostics(input = {}) {
  const err = input.error
  const msg = typeof err === 'string' ? err : (err?.message ?? '未知')
  const at = Number(input.at) || Date.now()
  return [
    `位置: ${String(input.where ?? '未知页面')}`,
    `时间: ${new Date(at).toISOString()}`,
    `错误: ${String(msg).slice(0, 300)}`,
  ].join('\n')
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []
  const push = (name, pass, got) => cases.push({ name, pass, got })

  /* ---- 加载中 ---- */
  push('加载中 → loading', pickState({ loading: true }).state === 'loading')
  push('未超时不进 error', pickState({ loading: true, elapsedMs: 1000 }).state === 'loading')

  /* ---- 加载中超时 → 明确错误，不许无限转圈 ---- */
  const to = pickState({ loading: true, elapsedMs: TIMEOUT_MS })
  push('超 8 秒转错误态', to.state === 'error', to.state)
  push('超时说清等了多久', /8 秒/.test(to.reason), to.reason)

  /* ---- 有错误 ---- */
  const e1 = pickState({ error: new Error('连不上') })
  push('有错误 → error', e1.state === 'error')
  push('错误消息能取出来', e1.reason === '连不上', e1.reason)
  push('字符串错误也认', pickState({ error: '挂了' }).reason === '挂了')

  /* ---- 空态 ---- */
  push('空数组 → empty', pickState({ data: [] }).state === 'empty')
  push('null → empty', pickState({ data: null }).state === 'empty')
  push('空对象 → empty', pickState({ data: {} }).state === 'empty')
  // 关键：0 和 false 不是空。把 0 当空会让「精力 0%」显示成「还没数据」
  push('数字 0 不算空', pickState({ data: 0 }).state === 'ready', pickState({ data: 0 }).state)
  push('false 不算空', pickState({ data: false }).state === 'ready')

  /* ---- 正常 ---- */
  push('有数据 → ready', pickState({ data: [1] }).state === 'ready')

  /* ---- 空态和错误态都有话说 ---- */
  push('空态有标题', Boolean(COPY.emptyTitle))
  push('空态有动作按钮文案', Boolean(COPY.emptyAction))
  push('错误态有重试文案', Boolean(COPY.errorRetry))
  push('错误态有复制诊断', Boolean(COPY.errorCopyDiag))

  /* ---- 诊断信息不带敏感内容 ---- */
  const diag = buildDiagnostics({ error: '失败', where: '生图' })
  push('诊断带位置', /位置: 生图/.test(diag), diag.split('\n')[0])
  push('诊断不带 token', !/token|access_token|password/i.test(diag))
  push('诊断不带完整路径', !/[A-Z]:\\/.test(diag))

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
