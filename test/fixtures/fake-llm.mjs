/**
 * 假模型：形状必须与 `llm/index.js` 的 `generate()` 返回**完全一致**。
 *
 * 为什么单独抽成文件：
 *   B1 的根因是「假模型和真模型长得不一样」——测试里塞的假模型返回 `{text}`，
 *   真模型返回 `{ok:true, data:{text}}`，于是测试全绿、真机一个字不说。
 *   这个文件把真形状钉死，gate G4 会拿它的字段集和 llm/index.js 对。
 *
 * 改这里之前，先去看 `llm/index.js:generate()` 的 return —— 两边必须同步。
 */

/**
 * 假模型（单次调用）。返回结构与真 generate 逐字段对齐。
 *
 * @param {{system?:string, user?:string, ev?:object}} req
 * @returns {Promise<{ok:true, data:{text:string, reasoning:string, model:string, effort:string, ms:number, toolCalls:any[], finish:string}}>}
 */
export async function fakeGenerate(req = {}) {
  const user = String(req?.user ?? '')
  return {
    ok: true,
    data: {
      text: user ? `（假模型）收到：${user}` : '（假模型）嗯。',
      // 阶段 3.5：真模型现在会带回思考链，假模型必须同形状（G4 会逐字段对）
      reasoning: user ? `假模型想过：${user}` : '',
      model: 'fake',
      effort: 'low',
      ms: 1,
      // 阶段 8：工具调用与结束原因也进了真返回，假模型同步带空数组/空串。
      toolCalls: [],
      finish: '',
      localSkipped: false,
    },
  }
}

/**
 * 假模型的失败形状（ok:false 分支），也要与真 generate 对齐。
 * @param {string} code not_configured | not_allowed | empty | timeout | quota | busy | error
 */
export async function fakeGenerateFail(code = 'timeout') {
  return { ok: false, code, error: `假模型注入的失败：${code}` }
}

/**
 * 包成 mind 能直接 install 的 llm 对象（走 createLlm 同一条换算）。
 * 默认不包 —— 需要「真实形状」时才用这个，需要「reply 认的形状」时用 fakeLlm()。
 */
export function fakeLlm() {
  return { name: 'fake-llm', async generate(req) {
    const r = await fakeGenerate(req)
    // 与 createLlm 同形状：工具字段也带出去（阶段 8）
    return {
      text: r.data.text,
      reasoning: r.data.reasoning,
      effort: r.data.effort,
      ms: r.data.ms,
      toolCalls: r.data.toolCalls ?? [],
      finish: r.data.finish ?? '',
    }
  } }
}

/** 真形状的 llm 对象：故意**不**换算，用来验 reply.compose 自己认不认 data.text */
export function fakeRawLlm() {
  return { name: 'fake-raw-llm', generate: fakeGenerate }
}

/** G4 用的字段清单（两边都从各自实现里读，这里只声明该有的集合） */
export const GENERATE_RESULT_FIELDS = ['ok']
export const GENERATE_DATA_FIELDS = ['localSkipped', 'text', 'reasoning', 'model', 'effort', 'ms', 'toolCalls', 'finish']
