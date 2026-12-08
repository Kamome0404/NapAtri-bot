// Minimal single-process group addressing module.
// Pure protocol/grammar + per-event decision/claim. No model call here.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { roleNamePattern } from '../persona-card.mjs'

const NAMES = '(?:亚托莉|阿托莉|托莉|小托)'

export function parseAddress({ text = '', selfId = '', atIds = [], replyId = '', parent = null, names } = {}) {
  const NAME = roleNamePattern(names, NAMES)
  const t = String(text || '').trim().replace(/^\[语音\]\s*/, '')
  const ids = Array.isArray(atIds) ? atIds.map(String) : []
  const me = String(selfId || '')
  const atSelf = ids.includes(me)
  const atOther = ids.some(x => x !== me)
  if (atSelf && atOther) return { recipient: 'unknown', reason: 'mixed_at', evidence: [replyId || t] }
  if (replyId) {
    if (!parent) return { recipient: 'unknown', reason: 'missing_parent' }
    if (atSelf && !parent.self) return { recipient: 'unknown', reason: 'mixed_quote_other_at_self' }
    if (atOther && parent.self) return { recipient: 'unknown', reason: 'mixed_quote_self_at_other' }
    if (atSelf) return { recipient: 'bot', reason: 'at_self', evidence: [replyId] }
    if (atOther) return { recipient: 'other', reason: 'at_other', evidence: [replyId] }
    return parent.self
      ? { recipient: 'bot', reason: 'quote_self', evidence: [replyId] }
      : { recipient: 'other', reason: 'quote_other', evidence: [replyId] }
  }
  if (atSelf) return { recipient: 'bot', reason: 'at_self', evidence: [t] }
  if (atOther) return { recipient: 'other', reason: 'at_other', evidence: [t] }
  const re = new RegExp(`^${NAME}([\\s\\S]*)$`)
  const m = t.match(re)
  if (m) {
    const rest = String(m[1] || '').replace(/^[，,：:！!？?\s]+/, '').trim()
    if (!rest) return { recipient: 'unknown', reason: 'vocative_candidate', candidate: true, evidence: [t] }
    if (/^(的|说得|说的|刚才|也|还|就|这|那|是|对|[A-Za-z])/.test(rest)) return { recipient: 'unknown', reason: 'third_person_or_comment' }
    if (/听说|她说|他说|她会|他会|他们|她们|[她他它]/.test(rest)) return { recipient: 'unknown', reason: 'third_person' }
    if (/^[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u.test(rest) || /^[你您]/.test(rest)
      || /^(吗|呢|在吗|帮|能|要不要|是不是|为什么|咋|啥|抱|亲|来|去|陪|等|给我|看|听|说|画|唱)/.test(rest)) {
      return { recipient: 'unknown', reason: 'vocative_candidate', candidate: true, evidence: [t] }
    }
  }
  if (new RegExp(`(?:[，,：:！!？?\\s]|[呢啊吧嘛呀哈喂诶])${NAME}[。！!～~]*$`).test(t)) {
    return { recipient: 'unknown', reason: 'vocative_candidate', candidate: true, evidence: [t] }
  }
  return { recipient: 'unknown', reason: 'no_address' }
}

export function createAddressing({ ledgerFile = '', log = () => {}, names } = {}) {
  const events = new Map()
  const decisions = new Map()
  const claims = new Set()
  const tombstones = new Set()
  const scopes = new Map()
  const secret = randomUUID()
  let ledgerHealthy = true

  const keyOf = e => `${String(e.account || '')}:${String(e.gid || '')}:${String(e.msgId || '')}`
  const record = (kind, key, extra = {}) => {
    if (!ledgerFile) return true
    try { appendFileSync(ledgerFile, JSON.stringify({ kind, key, at: Date.now(), ...extra }) + '\n', 'utf8'); return true } catch { return false }
  }
  try {
    if (ledgerFile && existsSync(ledgerFile)) {
      for (const line of readFileSync(ledgerFile, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const r = JSON.parse(line)
          if (r.kind === 'claim' && r.key) claims.add(String(r.key))
          if (r.kind === 'final' && r.key && r.recipient) decisions.set(String(r.key), Object.freeze({ key: String(r.key), recipient: String(r.recipient), reason: String(r.reason || ''), action: r.recipient === 'bot' ? 'reply' : 'skip', status: 'final' }))
          if (r.kind === 'tombstone' && r.key) tombstones.add(String(r.key))
        } catch { ledgerHealthy = false }
      }
    }
  } catch {}

  function ingest(e) {
    const key = keyOf(e)
    if (!key || events.has(key)) return key
    if (events.size >= 2000) { const oldest = events.keys().next().value; if (oldest) events.delete(oldest) }
    events.set(key, Object.freeze({ ...e, key }))
    return key
  }

  function preingest(e) {
    const key = keyOf(e)
    if (!key) return ''
    if (!events.has(key)) events.set(key, Object.freeze({ ...e, key, preingested: true }))
    return key
  }

  function getEvent(e) { return events.get(keyOf(e)) || null }

  function resolve(e) {
    const key = keyOf(e)
    if (decisions.has(key)) return decisions.get(key)
    const parentKey = e.parent?.msgId ? `${String(e.account || '')}:${String(e.gid || '')}:${String(e.parent.msgId)}` : ''
    if (parentKey && tombstones.has(parentKey)) return Object.freeze({ recipient: 'unknown', reason: 'parent_recalled', key, status: 'candidate', action: 'skip' })
    const d = parseAddress({ text: e.text, selfId: e.selfId, atIds: e.atIds, replyId: e.replyId, parent: e.parent, names })
    if (d.recipient === 'unknown') return Object.freeze({ ...d, key, status: 'candidate', action: 'skip' })
    const final = Object.freeze({ ...d, action: d.recipient === 'bot' ? 'reply' : 'skip', key, status: 'final' })
    decisions.set(key, final)
    if (!record('final', key, { recipient: final.recipient, reason: final.reason })) {
      decisions.delete(key)
      ledgerHealthy = false
      return Object.freeze({ ...d, key, status: 'candidate', action: 'skip', reason: 'ledger_failed' })
    }
    return final
  }

  function setDecision(e, d) {
    const key = keyOf(e)
    if (!key || tombstones.has(key) || decisions.has(key)) return null
    const final = Object.freeze({ ...d, key, status: 'final' })
    decisions.set(key, final)
    record('final', key, { recipient: final.recipient, reason: final.reason })
    return final
  }

  function claim(e) {
    const key = keyOf(e)
    if (!String(e.msgId || '') || !ledgerHealthy) return false
    if (!key || tombstones.has(key) || claims.has(key)) return false
    claims.add(key)
    if (!record('claim', key)) { claims.delete(key); return false }
    return true
  }

  function scope(e) {
    const key = keyOf(e)
    const d = decisions.get(key)
    if (!d || d.recipient !== 'bot') return null
    if (!scopes.has(key)) scopes.set(key, Object.freeze({ key, account: String(e.account || ''), gid: String(e.gid || ''), msgId: String(e.msgId || ''), actorUid: String(e.uid || ''), recipient: 'bot', action: 'reply', secret }))
    return scopes.get(key)
  }

  function validate(scope, { gid = '', msgId = '', uid = '', kind = 'text' } = {}) {
    if (!scope || scope.secret !== secret || !scope.key) return false
    const key = String(scope.key)
    if (!key.startsWith(`${String(scope.account || '')}:${String(gid)}:`)) return false
    if (!msgId || String(scope.msgId || '') !== String(msgId)) return false
    if (uid && String(scope.actorUid || '') !== String(uid)) return false
    const stored = scopes.get(key)
    return stored === scope && !tombstones.has(key)
  }

  function hasClaim(e) { return claims.has(keyOf(e)) }

  function receipt(scope, receipt = {}) {
    if (!scope?.key) return false
    return record('receipt', scope.key, { ok: receipt.ok === true, messageId: String(receipt.messageId || '') })
  }

  function notice({ account = '', gid = '', msgId = '' } = {}) {
    const prefix = `${String(account)}:${String(gid)}:`
    const exact = `${prefix}${String(msgId)}`
    if (msgId) { tombstones.add(exact); decisions.delete(exact); claims.delete(exact); scopes.delete(exact); record('tombstone', exact) }
    const targets = new Set()
    let changed = true
    while (changed) {
      changed = false
      for (const [key, e] of events) {
      if (!targets.has(key) && key.startsWith(prefix) && (key.endsWith(`:${String(msgId)}`) || String(e.parent?.msgId || '') === String(msgId) || [...targets].some(t => String(e.parent?.msgId || '') === t.split(':').pop()))) { targets.add(key); changed = true }
      }
    }
    for (const key of targets) {
      tombstones.add(key)
      decisions.delete(key)
      claims.delete(key)
      scopes.delete(key)
      record('tombstone', key)
      log(`[寻址] 撤回 ${key}`)
    }
  }

  return { ingest, preingest, getEvent, resolve, setDecision, claim, hasClaim, scope, validate, receipt, notice, _events: events, _decisions: decisions }
}
