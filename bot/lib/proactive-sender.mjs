// Active private messages use one reservation and one transport attempt.
export function createProactiveSender({ gate, getEpoch, prepare, isAllowed, sendOnce, log = () => {} }) {
  return async (uid, text, expectedEpoch) => {
    let k, t
    try {
      k = String(uid || '')
      t = prepare(String(text || ''))
      if (!k || !t || !isAllowed(k, t) || getEpoch(k) !== expectedEpoch) return false
    } catch { return false }
    const token = gate.acquire(k)
    if (!token) {
      if (typeof gate.healthy === 'function' && !gate.healthy()) { try { log('[私聊主动] 共享额度状态不可用，主动私聊已暂停') } catch {} }
      return false
    }
    try {
      if (getEpoch(k) !== expectedEpoch || !isAllowed(k, t)) {
        gate.finish(k, token, 'blocked')
        return false
      }
      await sendOnce(k, t)
    } catch (e) {
      gate.finish(k, token, 'unknown')
      try { log('[私聊主动] 发送结果未知，停止自动重发') } catch {}
      return false
    }
    return gate.finish(k, token, 'sent')
  }
}
