// Clean group ingress/egress adapter.
// main should only: begin(event) -> resolve() -> authorize/receipt.
import { createAddressing } from './addressing/index.mjs'

export function createGroupAdapter({ ledgerFile = '', log = () => {}, classify = null, names } = {}) {
  const addressing = createAddressing({ ledgerFile, log, names })

  function begin(data) {
    const event = {
      account: String(data?.selfId || ''),
      gid: String(data?.group_id || ''),
      msgId: String(data?.message_id || ''),
      uid: String(data?.user_id || ''),
      selfId: String(data?.selfId || ''),
      text: String(data?.text || ''),
      atIds: Array.isArray(data?.atIds) ? data.atIds.map(String) : [],
      replyId: String(data?.replyId || ''),
      parent: data?.parent || null,
      at: Number(data?.at || Date.now()),
    }
    return { event, key: addressing.ingest(event) }
  }

  async function resolve(event, { items = [], anchor = null } = {}) {
    let d = addressing.resolve(event)
    if (d.status === 'final' && d.recipient === 'bot') {
      return { decision: d, scope: addressing.claim(event) ? addressing.scope(event) : null }
    }
    const candidate = d.candidate === true || (d.reason === 'no_address' && anchor?.confirmed)
    if (!candidate) return { decision: d, scope: null }
    if (addressing.hasClaim(event)) return { decision: { ...d, reason: 'already_claimed' }, scope: null }
    let gate = null
    try { gate = classify ? await classify({ event, items, anchor }) : null } catch { gate = null }
    if (gate?.recipient === 'bot') {
      const final = addressing.setDecision(event, { recipient: 'bot', action: 'reply', reason: gate.reasonCode || 'semantic', evidenceIds: gate.evidenceIds || [event.msgId] })
      if (final && addressing.claim(event)) return { decision: final, scope: addressing.scope(event) }
      return { decision: final || d, scope: null }
    }
    addressing.setDecision(event, { recipient: 'unknown', action: 'skip', reason: 'semantic_unknown', evidenceIds: [event.msgId] })
    return { decision: addressing.resolve(event), scope: null }
  }

  function authorize(scope, { gid = '', msgId = '', uid = '', kind = 'text' } = {}) {
    return addressing.validate(scope, { gid, msgId, uid, kind })
  }

  function receipt(scope, receipt = {}) { return addressing.receipt(scope, receipt) }
  function notice({ account = '', gid = '', msgId = '' } = {}) { addressing.notice({ account, gid, msgId }) }

  return { begin, resolve, authorize, receipt, notice, _addressing: addressing }
}
