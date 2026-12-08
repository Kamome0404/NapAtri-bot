// 主动行为门禁（2026-11-02 鲸鲸三号 · 第 1 步）
//
// 设计原则（照着 21 篇《选择与后果》第二节做的）：
//   状态低 → **减少可选行动**，而不是把句子剪短。
//   所以这里只回答一个问题：「现在要不要主动去做点什么？」
//   它永远不参与"被问到时的回复"——那条路径根本不经过这里。
//
// 明确不做的事：
//   · 不读、不改提示词
//   · 不碰 replyFlow
//   · 不因为"累"允许她少回答问题（该答的必须答）

/** 允许的种类（写死表，防止调用处打错字悄悄失效） */
export const PROACTIVE_KINDS = ['image', 'qzone', 'private', 'bili', 'warmth', 'interject', 'agency']

/**
 * 纯判定，不产生副作用，方便单元测试。
 * @param {{enabled?:boolean, caps?:object, kind?:string, force?:boolean}} o
 * @returns {{allow:boolean, reason:string}}
 */
export function decideProactive(o = {}) {
  const enabled = o.enabled !== false
  const kind = String(o.kind || '')
  const caps = o.caps || {}
  if (!enabled) return { allow: true, reason: 'gate-off' }
  if (!kind) return { allow: true, reason: 'no-kind' }
  if (o.force) return { allow: true, reason: 'force' }
  if (!caps || typeof caps !== 'object') return { allow: true, reason: 'no-caps' }
  if (caps.noProactive) return { allow: false, reason: 'state-low' }
  return { allow: true, reason: 'ok' }
}

/**
 * 带日志节流的门禁工厂。
 * @param {{isEnabled?:()=>boolean, capsFor?:(ctx:object)=>object, log?:(s:string)=>void, now?:()=>number}} o
 * @returns {(kind:string, ctx?:object)=>boolean}
 */
export function makeGate(o = {}) {
  const isEnabled = typeof o.isEnabled === 'function' ? o.isEnabled : () => true
  const capsFor = typeof o.capsFor === 'function' ? o.capsFor : () => ({})
  const log = typeof o.log === 'function' ? o.log : () => {}
  const now = typeof o.now === 'function' ? o.now : () => Date.now()
  const lastLog = new Map()

  return function allowProactive(kind, ctx = {}) {
    let d
    try {
      d = decideProactive({
        enabled: !!isEnabled(),
        caps: capsFor(ctx) || {},
        kind: String(kind || ''),
        force: !!ctx.force,
      })
    } catch (e) {
      // 门禁自己坏了 → 放行。宁可多主动一次，也不能因为门禁把她憋死。
      try { log('[门禁] 判断出错，按放行处理：' + String(e && e.message || e).slice(0, 40)) } catch {}
      return true
    }
    if (!d.allow) {
      const k = String(kind || '')
      const t = now()
      if (!lastLog.get(k) || t - lastLog.get(k) > 60000) {
        lastLog.set(k, t)
        try { log(`[门禁] 这次不主动（${k}）：状态偏低，先不投入` + (ctx.extra ? `（${ctx.extra}）` : '')) } catch {}
      }
    }
    return d.allow
  }
}
