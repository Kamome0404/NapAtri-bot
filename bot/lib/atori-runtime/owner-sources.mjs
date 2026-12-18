// Turn-local proof registry and bounded prior-login recovery for the owner lane.
// A fresh read or a reconnect revalidates against the host, never against a
// captured login, a raw message ID or an earlier model's description.
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { runtimeReceiptTail, selectRecentReceiptGroups, verifyRecentReceiptGroups } from '../conv-tail.mjs'
import { readRuntimeSceneClaim, verifyRuntimeSceneInbound } from '../hippocampus-scene-index.mjs'
import { RUNTIME_RECOVERED_SOURCE } from './context-view.mjs'

export function createOwnerSources({ owner, account, cfg, db, forgotten, recalledConvEvents,
  ownerPolicy, loginNow, live, mutedTarget, convPath, call }) {
  const oldReferences = new Map()
  // P3 only revalidates proof-bearing recent exchanges from an earlier login.
  // The durable fence and consent generation must be exactly the same; a
  // local reconnect/reset of process counters cannot substitute for them.
  let recentRecovery = null
  const recoveredEvents = new Map()
  const convVersion = file => {
    const st = statSync(file)
    if (!st.isFile() || st.size > 4 * 1024 * 1024) throw Error('recent_file_unavailable')
    return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':')
  }
  const inboundStillProven = (input, text) => readRuntimeSceneClaim({ db: db(), owner, account, messageId: input.eventId }).claimed === true &&
    verifyRuntimeSceneInbound({ db: db(), owner, account, eventId: input.eventId, at: input.at,
      textDigest: createHash('sha256').update(text.trim()).digest('hex') })
  function recoveryPolicyKey() {
    if (cfg.memory?.enabled === false || !live() || mutedTarget({ message_type: 'private', user_id: owner })) return null
    const current = ownerPolicy()
    return current ? JSON.stringify(current) : null
  }
  async function recoverRecent({ permit, receiptHistory }) {
    try {
      const frame = permit.frame, login = loginNow(), p = ownerPolicy(), key = recoveryPolicyKey()
      if (!key || !p || !permit.current() || frame.mode !== 'owner-private' || frame.peer !== owner || frame.bot !== account ||
          frame.authGen !== p.authGen || frame.revocationRev !== p.revocationRev) return []
      const before = frame.eventAt, recentMs = 60 * 60_000
      const liveIds = new Set([...frame.eventIds, ...receiptHistory.flatMap(row => [...row.inputIds, ...row.replyIds])])
      const oldFloor = p.recallCutoff === undefined ? 0 : (Math.floor(p.revocationRev / 1000) + 1) * 1000
      const allowed = ({ proof, inputs, eventAt }) => proof.owner === owner && proof.account === account && proof.loginSince < login.since &&
        proof.authGen === p.authGen && proof.gateAt === p.revocationRev && proof.portableGeneration === (p.portableGeneration ?? null) &&
        proof.portableGap === (p.portableGap ?? null) && proof.recallCutoff === (oldFloor ? Math.max(oldFloor, proof.loginSince) : null) &&
        eventAt >= before - recentMs && eventAt < before && inputs.every(input => input.at >= Math.max(oldFloor, before - recentMs)) &&
        !proof.sourceEventIds.some(id => liveIds.has(id) || recalledConvEvents.has(id)) && !forgotten(...proof.sourceEventIds)
      if (!recentRecovery || recentRecovery.login !== login || recentRecovery.key !== key) {
        const file = convPath(owner, 'private'), fingerprint = convVersion(file)
        const rows = runtimeReceiptTail(file)
        const selected = rows.ok ? selectRecentReceiptGroups(rows.groups, { allowed, before }) : []
        const querying = () => loginNow() === login && permit.current() && recoveryPolicyKey() === key
        const groups = selected.length ? await verifyRecentReceiptGroups(selected, { owner, account, call,
          current: querying, inboundCurrent: inboundStillProven }) : []
        if (!querying()) return []
        const ids = [...new Set(groups.flatMap(group => group.proof.sourceEventIds))]
        let fileState = fingerprint, dataState, valid = true
        const cache = { login, key, groups, current() {
          if (!valid || recentRecovery !== cache || loginNow() !== login || recoveryPolicyKey() !== key ||
              ids.some(id => recalledConvEvents.has(id)) || forgotten(...ids)) return false
          try {
            const nextFileState = convVersion(file)
            if (nextFileState !== fileState) {
              const next = runtimeReceiptTail(file)
              const versions = new Map(next.groups.map(group => [group.anchor, group.version]))
              if (!next.ok || !groups.every(group => versions.get(group.anchor) === group.version)) return (valid = false)
              fileState = nextFileState
            }
            // Recheck exact inbound claims when the original observation store
            // changes, not by searching the old memory archive.
            const nextDataState = db().prepare('PRAGMA data_version').get()?.data_version
            if (!Number.isInteger(nextDataState)) return false
            if (nextDataState !== dataState) {
              if (!groups.every(group => group.inputs.every(input => inboundStillProven(input, input.text)))) return (valid = false)
              dataState = nextDataState
            }
            return true
          } catch { return false }
        } }
        recentRecovery = cache
      }
      const cache = recentRecovery
      if (!cache.groups.length || !cache.current()) return []
      const candidates = selectRecentReceiptGroups(cache.groups, { allowed, before })
      const times = new Map(cache.groups.flatMap(group => [
        ...group.inputs.map(input => [input.eventId, input.at]), ...group.parts.map(part => [part.receiptId, part.at]),
      ]))
      return candidates.map(group => {
        const oldest = Math.min(...group.proof.sourceEventIds.map(id => times.get(id)))
        const check = () => Date.now() - oldest <= recentMs && cache.current()
        const digest = text => createHash('sha256').update(text).digest('hex')
        const refs = [...group.inputs.map(input => ({ id: `qq:${input.eventId}:in`, digest: digest(input.text) })),
          ...group.parts.map(part => ({ id: `qq:${part.receiptId}:out`, digest: digest(part.text) }))].map(ref =>
          Object.freeze({ ...ref, source: RUNTIME_RECOVERED_SOURCE, scopeKey: frame.scopeKey, rev: frame.startSeq }))
        return { check, row: Object.freeze({ scopeKey: frame.scopeKey, confirmed: true, eventAt: group.eventAt,
          inputIds: group.proof.inputIds, inputTimes: Object.freeze(group.inputs.map(input => input.at)),
          replyIds: group.proof.replyIds, plainSources: group.proof.sourceEventIds, refs,
          userText: JSON.stringify({ 当轮发言按到达顺序: group.inputs.map(input => input.text) }),
          deliveredText: group.parts.map(part => part.text).join('\n'), replyTexts: Object.freeze(group.parts.map(part => part.text)) }) }
      })
    } catch { return [] }
  }

  function begin(permit, recoveredGroups) {
    const { frame } = permit
    oldReferences.clear()
    recoveredEvents.clear()
    const recent = []
    for (const candidate of recoveredGroups) {
      const { row, check } = candidate
      if (row.scopeKey !== permit.frame.scopeKey || !check()) continue
      for (const ref of row.refs) {
        const entry = { ref, check }
        oldReferences.set(ref.id, entry)
        recoveredEvents.set(ref.id.split(':')[1], entry)
      }
      recent.push(row)
    }
    const pin = (source, text, check, key = 'batch', sourceEventIds) => {
      const ref = Object.freeze({ scopeKey: frame.scopeKey, source, id: `${source}:${frame.startSeq}:${key}`,
        rev: frame.startSeq, digest: createHash('sha256').update(text).digest('hex') })
      oldReferences.set(ref.id, { ref, check, sourceEventIds })
      return ref
    }
    return { recent, pin }
  }

  function recoveredCurrent(id) {
    const entry = recoveredEvents.get(id)
    return !!entry && entry.check() === true
  }

  const ports = Object.freeze({
    recoverRecent,
    archiveDependencies: ref => oldReferences.get(ref.id)?.sourceEventIds,
    retainCrossConversation: ref => oldReferences.get(ref.id)?.check,
    readRecentEvent(scopeKey, eventId) {
      const entry = recoveredEvents.get(eventId)
      return entry?.ref.scopeKey === scopeKey && entry.check() === true
    },
    readSource(scopeKey, source, id) {
      const entry = oldReferences.get(id)
      if (entry?.ref.scopeKey !== scopeKey || entry.ref.source !== source || !entry.check()) return null
      return { ...entry.ref, state: 'current' }
    },
  })

  function clear() {
    recentRecovery = null
    recoveredEvents.clear()
    oldReferences.clear()
  }
  return Object.freeze({ begin, ports, recoveredCurrent, clear })
}
