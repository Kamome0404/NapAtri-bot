// P3 模型返回后的尾段：贪婪取 JSON → 强证据 validate → 结果包装。
// 不缓存、不 claim、不发送；异常抛给调用方原有的 try/catch。
import { validateRecipientEvidence } from './conversation-scope.mjs'

export function parseP3EvidenceResult(out, rows, selfId, event, anchor, { validate = validateRecipientEvidence, names } = {}) {
  const m = String(out || '').match(/\{[\s\S]*\}/)
  const parsed = m ? JSON.parse(m[0]) : null
  const topicJoin = anchor?.kind === 'topic_join' ? anchor : null
  const pendingFollowup = anchor?.kind === 'pending_followup' ? anchor : null
  const valid = validate(parsed, rows, selfId, { currentId: event.msgId, anchorBotId: anchor?.botReplyId, namedCandidate: event.named, topicJoin, pendingFollowup, names })
  if (!valid) return null
  const reasonCode = valid.recipient === 'bot' ? (topicJoin?.kind || pendingFollowup?.kind || 'evidence') : 'evidence'
  return { ...valid, reasonCode, eligible: false }
}
