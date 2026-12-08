// 群聊寻址同步缓存：捕获调用方原有 Map，不新建/复制；10 分钟 TTL，FIFO 500。
import { groupAddressKey } from './group-address-key.mjs'

export function createGroupAddressDecision({ groupDecisionCache, decideGroupRecipient, now = Date.now } = {}) {
  if (!(groupDecisionCache instanceof Map)) throw new Error('groupDecisionCache Map required')
  if (typeof decideGroupRecipient !== 'function') throw new Error('decideGroupRecipient required')
  return function groupAddressDecision({ gid, event, items, selfId, anchor, now: at = now() }) {
    const key = groupAddressKey(gid, event?.msgId)
    if (!key) return null
    const hit = groupDecisionCache.get(key)
    if (hit && at - hit.at < 10 * 60 * 1000) return hit.decision
    const decision = decideGroupRecipient({ event, items, selfId, anchor, now: at })
    groupDecisionCache.set(key, { at, decision })
    if (groupDecisionCache.size > 500) {
      const first = groupDecisionCache.keys().next().value
      groupDecisionCache.delete(first)
    }
    return decision
  }
}
