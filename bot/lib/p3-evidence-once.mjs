// P3 单次证据判定：缓存 guard → inflight 复用 → 直接任务 → 写缓存 → finally 清理。
// 捕获调用方原有 Map，不新建；不加 timeout/CAS/重试。
import { groupAddressKey } from './group-address-key.mjs'

export function createP3EvidenceOnce({ groupDecisionCache, groupEvidenceInflight, p3EvidenceDecision } = {}) {
  if (!(groupDecisionCache instanceof Map)) throw new Error('groupDecisionCache Map required')
  if (!(groupEvidenceInflight instanceof Map)) throw new Error('groupEvidenceInflight Map required')
  if (typeof p3EvidenceDecision !== 'function') throw new Error('p3EvidenceDecision required')
  return async function p3EvidenceDecisionOnce({ gid, event, items, selfId, anchor }) {
    const key = groupAddressKey(gid, event?.msgId)
    if (!key) return null
    const hit = groupDecisionCache.get(key)
    if (hit?.decision?.reasonCode === 'evidence_failed') return null
    const running = groupEvidenceInflight.get(key)
    if (running) return running
    const p = p3EvidenceDecision({ event, items, selfId, anchor })
      .then(ev => {
        if (ev) groupDecisionCache.set(key, { at: Date.now(), decision: ev })
        return ev
      })
      .finally(() => groupEvidenceInflight.delete(key))
    groupEvidenceInflight.set(key, p)
    return p
  }
}
