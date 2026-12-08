// Pure address and source checks. No network, state or text logging.
import { isStatusQuestion } from './closure.mjs'
import { roleNamePattern } from './persona-card.mjs'

export function mentionsSelf(raw, selfId) {
  const me = String(selfId || '')
  if (!/^\d+$/.test(me)) return false
  return [...String(raw || '').matchAll(/\[CQ:at,qq=(\d+)(?:,[^\]]*)?\]/g)].some(m => m[1] === me)
}
export function hasExplicitOther({raw, selfId, replyToOther = false, atSelf = false}) {
  if (atSelf || mentionsSelf(raw, selfId)) return false
  const mentioned = /\[CQ:at,qq=\d+(?:,[^\]]*)?\]/.test(String(raw || ''))
  return mentioned || !!replyToOther
}
export function groupMessageAllowed({decision, onlyAt, raw, selfId, named, replyToOther, repliesToSelf, sameTurn, atSelf = false}) {
  if (decision) return decision.recipient === 'bot' || decision.action === 'clarify'
  if (!named && hasExplicitOther({raw, selfId, replyToOther, atSelf})) return false
  if (!onlyAt) return true
  return !!(atSelf || mentionsSelf(raw, selfId) || named || repliesToSelf || sameTurn)
}
// Addressing evidence is transient, never a fact or an execution permission.
export function groupAtIds(message, raw = '') {
  const ids = Array.isArray(message) ? message.filter(s => s?.type === 'at').map(s => String(s.data?.qq || '')) : []
  for (const m of String(raw || '').matchAll(/\[CQ:at,qq=(\d+)(?:,[^\]]*)?\]/g)) ids.push(m[1])
  return [...new Set(ids.filter(Boolean))]
}
// R7 selection only. This is not a send grant; callers still check the original
// private authorization or the exact group reply claim, before read and send.
export function runtimeTextCandidate({ settings, packet, target, selfId } = {}) {
  const id = value => typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : ''
  const qq = value => /^[1-9][0-9]{4,19}$/.test(value)
  const peer = id(packet?.user_id), bot = id(selfId), eventId = id(packet?.message_id)
  if (!settings || !qq(peer) || !qq(bot) || !qq(eventId) || peer === bot || id(packet.self_id) !== bot ||
      (packet.sender?.user_id != null && id(packet.sender.user_id) !== peer) || packet.post_type !== 'message' ||
      id(target?.uid) !== peer || id(target?.msgId) !== eventId || !Array.isArray(packet.message) ||
      !packet.message.length || packet.message.length > 8 || target.calledOnly || target.linkText || target.fileInfo ||
      target.forwardText || target.images?.length || target.opponent) return null
  const groupId = id(packet.group_id), isPrivate = packet.message_type === 'private' && packet.group_id == null
  if (isPrivate) {
    if (target.gid !== 'private' || !Array.isArray(settings.private) || !settings.private.includes(peer)) return null
  } else {
    const decision = packet._groupReaderDecision
    if (settings.groupStage !== true || packet.message_type !== 'group' || !qq(groupId) || id(target.gid) !== groupId || packet._p3Claimed !== true ||
        decision?.recipient !== 'bot' || (decision.reasonCode ?? decision.reason) !== 'at_self' ||
        !Array.isArray(settings.groups) || !settings.groups.some(row => row?.groupId === groupId && row.peer === peer)) return null
  }
  let text = '', mentions = 0
  for (const segment of packet.message) {
    if (!isPrivate && segment?.type === 'at' && id(segment.data?.qq) === bot) { mentions++; continue }
    if (segment?.type !== 'text' || typeof segment.data?.text !== 'string') return null
    text += segment.data.text
  }
  text = text.trim()
  if ((!isPrivate && mentions !== 1) || !text || text.length > 600 || text !== String(target.text ?? '').trim() || /\[CQ:|\u0000/u.test(text)) return null
  return Object.freeze({ peer, eventId, text, ...(isPrivate ? {} : { groupId }) })
}

export function groupNamedAddressCandidate(text, names) {
  const t = String(text || '').trim()
  const name = roleNamePattern(names)
  const greeting = '(?:[早午晚]安|(?:早上|上午|中午|下午|晚上)好|你好|在吗|在不在)'
  const end = '[。！？!?～~]*'
  if (new RegExp(`^(?:${name}|${greeting}[，,\\s]*${name})${end}$`).test(t)) return true
  // End-of-sentence vocative: “现在修好了，亚托莉” / “你说呢亚托莉”
  if (new RegExp(`[，,：:！!？?\\s]${name}${end}$`).test(t)) return true
  if (new RegExp(`[呢啊吧嘛呀哈喂诶]${name}${end}$`).test(t)) return true
  const tail = t.match(new RegExp(`^([\\s\\S]+?)${name}${end}$`))
  if (tail && !/[「」『』“”"'`]|(?:有人|[他她它])(?:说|问|喊)|听说|原话/u.test(tail[1]) && isStatusQuestion(tail[1])) return true
  const m = t.match(new RegExp(`^${name}([\\s\\S]*)$`))
  if (!m) return false
  const suffix = m[1]
  const rest = suffix.replace(/^[，,：:！!？?\s]+/, '').trim()
  if (!rest) return true
  if (/^(的|说得|说的|[A-Za-z])/.test(rest)) return false
  if (/听说|她说|他说|她会|他会|他们|她们|[她他它]/.test(rest)) return false
  if (new RegExp(`^${greeting}${end}$`).test(rest) || (/^[，,：:\s]/u.test(suffix) && isStatusQuestion(rest))) return true
  if (/^(刚才|也|还|就|这|那|是|对)/.test(rest)) {
    // “亚托莉，这个怎么看” has a vocative pause and a direct question.
    // “亚托莉这个名字好听吗” has no such pause; it is about her.
    return /^\s*[，,：:]/.test(suffix) && /[你您]|在不在|怎么(?:看|想|办)|[吗？?][。！？!?～~]*$/.test(rest)
  }
  if (/^[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u.test(rest)) return true
  return /^[你您]|吗|呢|？|\?|在吗|帮|能|要不要|是不是|为什么|咋|啥|抱|亲|来|去|陪|等|给我|看|听|说|画|唱/.test(rest)
}
export function decideGroupRecipient({event, items = [], selfId, anchor, names, now = Date.now(), windowMs = 120000} = {}) {
  const me = String(selfId || ''), uid = String(event?.uid || ''), id = String(event?.msgId || '')
  const index = items.findIndex(m => String(m?.msgId || '') === id)
  const prior = (index >= 0 ? items.slice(0, index) : items.filter(m => Number(m?.at) <= Number(event?.at || 0))).filter(Boolean)
  const rows = prior.slice(-32), atIds = event?.atIds || [], parentId = String(event?.replyId || '')
  const parent = prior.find(m => String(m.msgId) === parentId)
  const result = (recipient, reasonCode, evidenceIds = [], extra = {}) => ({recipient, action: recipient === 'bot' ? 'reply' : 'skip', reasonCode, evidenceIds: evidenceIds.filter(Boolean).map(String), ...extra})
  const atSelf = atIds.includes(me)
  const atOther = atIds.some(x => String(x) !== me)
  const named = event?.named && groupNamedAddressCandidate(event.text, names)
  // Mixed explicit recipients are unknown, never "bot wins".
  if (atSelf && atOther) return result('unknown', 'mixed_at', [id])
  if (parentId) {
    if (!parent) {
      // A lost quote supplies no evidence either way. Use only an explicit call
      // in the current message, not an assumed recipient of the quote.
      if (atSelf) return result('bot', 'at_self', [id])
      if (named && !atOther) return result('bot', 'direct_vocative', [id])
      return result('unknown', 'missing_parent', [id], {parentStatus: 'missing'})
    }
    const parentIsBot = String(parent.uid) === me
    if (atSelf && !parentIsBot) return result('unknown', 'mixed_quote_other_at_self', [id, parentId])
    if (atOther && parentIsBot) return result('unknown', 'mixed_quote_self_at_other', [id, parentId])
    if (atSelf) return result('bot', 'at_self', [id])
    if (atOther) return result('other', 'at_other', [id], {suspended: true})
    return result(parentIsBot ? 'bot' : 'other', parentIsBot ? 'quote_self' : 'quote_other', [id, parentId], {suspended: !parentIsBot})
  }
  if (atSelf) return result('bot', 'at_self', [id])
  if (atOther) return result('other', 'at_other', [id], {suspended: true})
  // Current direct vocative outranks an old suspended switch.
  if (named) return result('bot', 'direct_vocative', [id])
  // Named text and a recent peer are candidates, never proof of recipient.
  if (anchor?.suspended && String(anchor.uid) === uid) return result('other', 'suspended_peer', [id, anchor.switchMsgId])
  const usableId = x => !!String(x || '') && !String(x).startsWith('self:')
  const ownBot = [...prior].reverse().find(m => !m.addressClarify && !m.recipientClosed && String(m.uid) === me && String(m.toUid || '') === uid && usableId(m.msgId))
  const a = anchor?.confirmed && usableId(anchor.botReplyId) && usableId(anchor.sourceMsgId) && String(anchor.uid) === uid ? anchor : ownBot ? {uid, ts: ownBot.at, botReplyId: ownBot.msgId, sourceMsgId: ownBot.replyTo || ownBot.replyId} : null
  const recent = t => Number.isFinite(Number(t)) && Number(t) > 0 && now - Number(t) >= 0 && now - Number(t) <= windowMs
  const recentRows = rows.filter(m => recent(m.at))
  const liveAnchor = a && usableId(a.sourceMsgId) && recent(a.ts)
  const shortAck = /^(好的|好|嗯+|对+|是|行|可以|收到|没问题|ok|OK)[。！!～~，,]*$/.test(String(event?.text || '').trim())
  const fromOther = row => String(row.uid) !== me && String(row.uid) !== uid
  const directedToPeer = row => (row.atIds || []).includes(uid) || String(row.toUid || '') === uid
  const directedQuestion = recentRows.findLast(m => (!liveAnchor || Number(m.at) > Number(a.ts)) &&
    fromOther(m) && directedToPeer(m) && /[?？]|吗|呢/.test(String(m.text || '')))
  if (!liveAnchor) {
    if (directedQuestion) return result('other', shortAck ? 'short_ack_to_other' : 'answer_to_other', [id, directedQuestion.msgId], {suspended:true})
    if (event?.named && groupNamedAddressCandidate(event.text, names)) return result('unknown', 'named_address_candidate', [id], {eligible:true, namedCandidate:true, candidates:rows})
    return result('unknown', 'no_anchor', [id])
  }
  const since = recentRows.filter(m => Number(m.at) >= Number(a.ts))
  const byId = new Map(prior.map(m => [String(m.msgId), m]))
  const switched = since.find(m => String(m.uid) === uid && ((m.atIds || []).some(x => String(x) !== me) || (m.replyId && byId.has(String(m.replyId)) && String(byId.get(String(m.replyId)).uid) !== me)))
  if (switched) return result('other', 'recipient_switch', [id, switched.msgId], {suspended: true})
  const lastOther = since.findLast(fromOther)
  const peerName = String(event?.name || '').trim()
  const peerAddr = !!(peerName && new RegExp(`(^|[，,：:\\s])${peerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([，,：:！!？?\\s]|$)`).test(String(lastOther?.text || '')))
  const competingDirect = lastOther && (peerAddr || directedToPeer(lastOther)) ? lastOther : directedQuestion
  if (shortAck && competingDirect) return result('other', 'short_ack_to_other', [id, competingDirect.msgId], {suspended: true})
  const competing = competingDirect || since.findLast(m => fromOther(m) && (directedToPeer(m) || /[?？]|吗|呢/.test(String(m.text || ''))))
  const anchorRow = prior.find(m => String(m.msgId) === String(a.botReplyId)) || {msgId:String(a.botReplyId), uid:me, toUid:uid, replyTo:String(a.sourceMsgId), at:Number(a.ts), self:true, text:'[已确认给此用户的文字回复；正文当前不可用]', receiptMetadata:true}
  const candidates = [...new Map([...rows, ...prior.filter(m => String(m.msgId) === String(a.sourceMsgId)), anchorRow].map(m => [String(m.msgId), m])).values()]
  return result('unknown', competing ? 'competing_question' : 'peer_candidate', [id, a.botReplyId, competing?.msgId], {eligible:true, anchorBotId:String(a.botReplyId), sourceMsgId:String(a.sourceMsgId), candidates})
}
// The host supplies a live proof from the pending same-room, same-author
// queue. A free-standing unknown line does not gain an addressee.
export function decideContiguousGroupFollowup({ event, items = [], selfId, decision, pending } = {}) {
  if (pending?.kind !== 'pending_followup' || pending.uninterruptedCall !== true || pending.current() !== true ||
      decision?.recipient !== 'unknown' || !['no_anchor', 'peer_candidate'].includes(decision.reasonCode) ||
      event?.replyId || event?.atIds?.length) return null
  const uid = String(event?.uid || ''), mid = String(event?.msgId || '')
  const opening = items.find(row => !row?.self && String(row?.msgId || '') === pending.sourceMsgId && String(row?.uid || '') === uid)
  if (!uid || !mid || !opening || mid === pending.sourceMsgId) return null
  const otherNames = new Set(items.slice(-32).filter(row => row && !row.self && ![uid, String(selfId)].includes(String(row.uid)))
    .map(row => String(row.name || '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim()).filter(name => name && name.length <= 32))
  for (const part of String(event.text || '').split(/[。！？!?；;\n]/u)) {
    const phrase = part.trim()
    if (/^(?:大家|你们|各位|诸位)(?:[，,：:\s]|[都也快听看能])/u.test(phrase) ||
        [...otherNames].some(name => phrase === name || (phrase.startsWith(name) && /^(?:[，,：:\s]|你|您)/u.test(phrase.slice(name.length))) ||
          (phrase.endsWith(name) && /[，,：:\s]$/u.test(phrase.slice(0, -name.length))))) return null
  }
  return { recipient: 'bot', action: 'reply', reasonCode: 'pending_followup', evidenceIds: [mid, pending.sourceMsgId], eligible: false }
}

// A third person may be picking up our last turn. This only supplies evidence
// for a decision, never treats that person as the previous addressee.
export function findGroupTopicJoin({ event, items, selfId, receivedAt } = {}) {
  const me = String(selfId || ''), uid = String(event?.uid || ''), id = String(event?.msgId || '')
  const qqId = value => /^-?[1-9]\d{0,19}$/.test(String(value || ''))
  if (!me || !uid || uid === me || !qqId(id) || !Array.isArray(items)) return null
  if (event.named || event.replyId || event.atIds?.length) return null
  const text = String(event.text || '').replace(/[^\p{L}\p{N}]/gu, '')
  if (text.length < 4 || !/\p{L}/u.test(text) || /^(?:好|的|行|嗯|哦|对|是|哈|嘿|啊|吧|呀|呢|收到|可以|ok)+$/iu.test(text)) return null

  const index = items.findLastIndex(m => !m?.self && String(m?.uid || '') === uid && String(m?.msgId || '') === id)
  if (index < 1) return null
  const last = items[index - 1]
  if (!last?.self || last.noReply || last.recipientClosed || String(last.uid) !== me || !qqId(last.msgId) || !String(last.text || '').trim()) return null
  const peer = String(last.toUid || ''), sourceMsgId = String(last.replyTo || '')
  if (!peer || peer === uid || peer === me || !qqId(sourceMsgId)) return null
  const gap = Number(receivedAt) - Number(last.at)
  if (!(Number(last.at) > 0) || !Number.isFinite(gap) || gap < 0 || gap > 120_000) return null
  // One turn can be sent as several bubbles. Keep only adjacent, confirmed
  // parts from the same reply, up to the existing six-part send limit.
  const botReplyIds = [String(last.msgId)]
  for (let i = index - 2; i >= Math.max(0, index - 6); i--) {
    const part = items[i], at = Number(part?.at)
    if (!part?.self || part.noReply || String(part.uid) !== me || !qqId(part.msgId)
      || String(part.toUid || '') !== peer || String(part.replyTo || '') !== sourceMsgId
      || !(at > 0 && at <= last.at && receivedAt - at <= 120_000) || !String(part.text || '').trim()) break
    botReplyIds.unshift(String(part.msgId))
  }
  const source = items.slice(Math.max(0, index - 8), index - botReplyIds.length).find(m => !m?.self && String(m?.uid) === peer && String(m?.msgId) === sourceMsgId)
  if (!source || !String(source.text || '').trim()) return null
  return { kind: 'topic_join', botReplyId: String(last.msgId), botReplyIds, sourceMsgId }
}

export function validateRecipientEvidence(value, rows, selfId, linkage = {}) {
  if (!value || !['bot','other','unknown'].includes(value.recipient) || !Array.isArray(value.evidenceIds) || !value.evidenceIds.length || value.evidenceIds.length > 6 || Object.keys(value).some(k => !['recipient','evidenceIds','recipientUids'].includes(k))) return null
  const ids = new Set(rows.map(m => String(m.msgId))), uids = new Set(rows.map(m => String(m.uid)).concat(String(selfId)))
  if (value.evidenceIds.some(x => typeof x !== 'string' || !ids.has(x)) || !Array.isArray(value.recipientUids) || value.recipientUids.some(x => typeof x !== 'string' || !uids.has(x))) return null
  const currentId = String(linkage.currentId || '')
  const current = rows.find(m => String(m.msgId) === currentId)
  if (!current || !value.evidenceIds.includes(currentId)) return null
  const cited = rows.filter(m => value.evidenceIds.includes(String(m.msgId)))
  const me = String(selfId), parentId = String(current.replyId || current.replyTo || '')
  const parent = cited.find(m => parentId && String(m.msgId) === parentId)
  const anchor = cited.find(m => linkage.anchorBotId && String(m.msgId) === String(linkage.anchorBotId) && String(m.uid) === me && String(m.toUid || '') === String(current.uid))
  const recipientEdge = cited.find(m => String(m.msgId) !== currentId && String(m.uid) !== me && ((m.atIds || []).includes(String(current.uid)) || String(m.toUid || '') === String(current.uid)))
  const topic = linkage.topicJoin
  const topicReply = topic && cited.find(m => m.self === true && String(m.uid) === me && topic.botReplyIds.includes(String(m.msgId))
    && String(m.toUid || '') && String(m.toUid) !== String(current.uid) && String(m.replyTo || m.replyId || '') === topic.sourceMsgId)
  const topicEdge = !!(topicReply && !parentId && !(current.atIds || []).length
    && rows.some(m => !m.self && String(m.uid) === String(topicReply.toUid) && String(m.msgId) === topic.sourceMsgId))
  const pendingEdge = linkage.pendingFollowup && !parentId && !(current.atIds || []).length && cited.some(m =>
    String(m.msgId) === linkage.pendingFollowup.sourceMsgId && String(m.uid) === String(current.uid) &&
    !m.self && String(m.msgId) !== currentId && rows.indexOf(m) < rows.indexOf(current))
  if (value.recipient === 'bot') {
    if (topic || linkage.pendingFollowup) {
      if (!(topic ? topicEdge : pendingEdge) || value.recipientUids.length !== 1 || value.recipientUids[0] !== me) return null
    } else {
      const namedEdge = linkage.namedCandidate === true && groupNamedAddressCandidate(current.text, linkage.names) && value.evidenceIds.length === 1 && value.evidenceIds[0] === currentId
      if (!value.recipientUids.includes(me) || (!anchor && !(parent && String(parent.uid) === me) && !(current.atIds || []).includes(me) && !namedEdge)) return null
    }
  }
  if (value.recipient === 'other') {
    if (!value.recipientUids.length || value.recipientUids.includes(me)) return null
    const otherCited = cited.some(m => String(m.msgId) !== currentId && value.recipientUids.includes(String(m.uid)))
    if (!otherCited || (!anchor && !parent && !recipientEdge && !topicEdge && !pendingEdge)) return null
  }
  return {recipient:value.recipient, evidenceIds:value.evidenceIds, action:value.recipient === 'bot' ? 'reply' : 'skip', reasonCode:'context_evidence'}
}

export { oneBotSucceeded, oneBotMessageId } from '../atri-pilot/portable-memory-core/onebot-receipt.mjs'
export function replyMessageId(message, raw = '') {
  const part = Array.isArray(message) ? message.find(x => x && x.type === 'reply') : null
  if (part && part.data && part.data.id != null) return String(part.data.id)
  const source = typeof message === 'string' ? message : String(raw || '')
  return (source.match(/\[CQ:reply,id=(-?\d+)(?:,[^\]]*)?\]/) || [])[1] || ''
}
export function sameConversation(row, {gid, uid} = {}) {
  const group = String(gid || ''), person = String(uid || '')
  if (!group || !person || !row || String(row.uid || '') !== person) return false
  return String(row.gid || '') === group
}
