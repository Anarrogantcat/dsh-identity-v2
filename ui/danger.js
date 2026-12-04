/**
 * 危险操作：分级 + 二次确认。
 *
 * 分级的理由不是「小心一点」，而是**可逆性不同**：
 *   可逆的（关开关、暂停主动）单击就该生效，多一步确认纯属添堵
 *   不可逆的（清空记忆、重置性格、删审计）必须两步，且第二步要打「确认」二字
 *
 * 一个关键点：**确认文本不许可预填**。
 * 如果按钮直接帮你填好「确认」，那两步就等于一步 —— 手滑照样删。
 */

/** 可逆 / 不可逆 */
export const LEVEL = Object.freeze({
  reversible: 'reversible',
  irreversible: 'irreversible',
})

/** 需要打字的确认词（不可预填） */
export const CONFIRM_WORD = '确认'

/**
 * 危险操作清单。每一项都是真实的破坏性动作，不是示例。
 *
 * 加新操作必须在这里登记，否则 confirm() 会拒 —— 这是故意的：
 * 不允许临时拼一个没登记的危险动作出来。
 */
export const ACTIONS = Object.freeze({
  'memory.clear': {
    level: LEVEL.irreversible,
    label: '清空全部记忆',
    hint: '记忆文件会被清空，无法恢复',
  },
  'traits.reset': {
    level: LEVEL.irreversible,
    label: '重置性格',
    hint: '所有 traits 回到观察中，已固化的会丢',
  },
  'audit.purge': {
    level: LEVEL.irreversible,
    label: '删除审计日志',
    hint: '历史记录清空，事后无法追溯',
  },
  'promise.cancelAll': {
    level: LEVEL.irreversible,
    label: '取消全部承诺',
    hint: '未完成的承诺全部作废',
  },
  'autonomy.pause': {
    level: LEVEL.reversible,
    label: '暂停主动开口',
    hint: '随时可以再打开',
  },
  'draw.toggle': {
    level: LEVEL.reversible,
    label: '关掉生图',
    hint: '随时可以再打开',
  },
})

/** 动作是否已登记 */
export function known(action) {
  return Object.prototype.hasOwnProperty.call(ACTIONS, String(action ?? ''))
}

/**
 * 判断这一步能不能放行。
 *
 * @param {{
 *   action:string,
 *   typed?:string,      用户输入的确认词
 *   clicked?:boolean,   可逆操作只需点击
 * }} input
 * @returns {{ok:boolean, level?:string, code?:string, error?:string}}
 */
export function confirm(input = {}) {
  const action = String(input.action ?? '')
  if (!known(action)) {
    // 没登记的动作一律拒。宁可多一道登记，也不许凭空造危险操作。
    return { ok: false, code: 'not_registered', error: `没登记的危险操作：${action || '(空)'}` }
  }
  const def = ACTIONS[action]

  if (def.level === LEVEL.reversible) {
    // 可逆：点击即生效
    if (input.clicked === false) {
      return { ok: false, level: def.level, code: 'need_click', error: '还没点确认' }
    }
    return { ok: true, level: def.level }
  }

  // 不可逆：必须打字，且打对
  const typed = String(input.typed ?? '').trim()
  if (!typed) {
    return { ok: false, level: def.level, code: 'need_typed', error: `要输入「${CONFIRM_WORD}」才能执行` }
  }
  if (typed !== CONFIRM_WORD) {
    return { ok: false, level: def.level, code: 'wrong_word', error: `输入的不是「${CONFIRM_WORD}」` }
  }
  return { ok: true, level: def.level }
}

/**
 * 给界面用的描述：要不要两步、要不要打字。
 * @param {string} action
 */
export function describe(action) {
  if (!known(action)) return null
  const d = ACTIONS[action]
  return {
    action,
    level: d.level,
    label: d.label,
    hint: d.hint,
    // 不可逆还必须打字；界面据此决定显示不显示输入框
    needTyped: d.level === LEVEL.irreversible,
    confirmWord: d.level === LEVEL.irreversible ? CONFIRM_WORD : '',
    // 给可逆操作用的撤销提示
    undoable: d.level === LEVEL.reversible,
  }
}

/** 列全部动作（界面渲染用） */
export function listActions() {
  return Object.keys(ACTIONS).map((a) => describe(a))
}

/* ---------------- 自检 ---------------- */

export function selfTest() {
  const cases = []
  const push = (name, pass, got) => cases.push({ name, pass, got })

  /* ---- 登记制 ---- */
  push('未登记的动作被拒', confirm({ action: 'not.exist', typed: '确认' }).code === 'not_registered')
  push('空动作被拒', confirm({ action: '' }).ok === false)
  push('已登记动作能识别', known('memory.clear') === true)
  push('普通字符串不算登记', known('whatever') === false)

  /* ---- 不可逆：必须打对字 ---- */
  const noType = confirm({ action: 'memory.clear' })
  push('不可逆不打字不放行', noType.ok === false && noType.code === 'need_typed', noType.code)
  push('拒绝时说清要输入什么', /确认/.test(noType.error), noType.error)

  const wrong = confirm({ action: 'memory.clear', typed: '确定' })
  push('打错字不放行', wrong.ok === false && wrong.code === 'wrong_word', wrong.code)

  // 关键：空格不算
  const blank = confirm({ action: 'memory.clear', typed: '   ' })
  push('只打空格不算确认', blank.ok === false, blank.code)

  const good = confirm({ action: 'memory.clear', typed: '确认' })
  push('打对了才放行', good.ok === true, good.code)

  /* ---- 可逆：点击即生效 ---- */
  const rev = confirm({ action: 'autonomy.pause' })
  push('可逆操作不用打字', rev.ok === true && rev.level === 'reversible')
  const noClick = confirm({ action: 'autonomy.pause', clicked: false })
  push('可逆操作也要点一下', noClick.ok === false && noClick.code === 'need_click')

  /* ---- describe 给界面的信息 ---- */
  const d1 = describe('traits.reset')
  push('不可逆描述带 needTyped', d1.needTyped === true)
  push('不可逆描述带确认词', d1.confirmWord === '确认')
  push('不可逆不是 undoable', d1.undoable === false)

  const d2 = describe('draw.toggle')
  push('可逆描述不带 needTyped', d2.needTyped === false)
  push('可逆描述是 undoable', d2.undoable === true)

  push('未登记 describe 返回 null', describe('nope') === null)
  push('listActions 列出全部', listActions().length === Object.keys(ACTIONS).length)

  /* ---- 确认词不许可预填 ---- */
  // 这条靠结构保证：describe 给出 confirmWord 只用于「告诉用户打什么」，
  // 界面不该把它塞进输入框。这里断言它存在但不是默认值来源。
  push('确认词是常量不随动作变', CONFIRM_WORD === '确认')

  return { ok: cases.every((c) => c.pass), cases, count: cases.length }
}
