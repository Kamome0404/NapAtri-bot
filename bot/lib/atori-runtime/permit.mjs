// Atori Runtime 05: read-side capability for an existing, host-admitted turn.
// Does not grant consent, read storage, issue a model request or reserve a send.
import { types } from 'node:util'
import { isTurnValidity } from './context-validity.mjs'

const ACCOUNT = /^[A-Za-z0-9_.-]{1,48}$/
const QQ_USER = /^[1-9][0-9]{4,19}$/
const QQ_EVENT = /^-?[1-9][0-9]{0,19}$/
const MODES = new Set(['preview', 'owner-private'])
const AUTH_REVS = ['authGen', 'epoch', 'revocationRev', 'routeRev']
const TTL_MS = 30_000
const issued = new WeakMap()
const generationStarted = new WeakSet()

const exact = (s, grammar) => typeof s === 'string' && s === s.trim() && grammar.test(s)
const revision = n => Number.isSafeInteger(n) && n >= 0
const key = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && s.trim().length > 0

function onlySync(value) {
  if (!types.isPromise(value)) return value
  // A miswired async port cannot approve any reads; handle a rejected promise.
  void value.catch(() => {})
  return undefined
}

function pinnedMembers(turn, anchorId) {
  if (!Array.isArray(turn.members) || turn.members.length < 1 || turn.members.length > 8) return null
  const ids = new Set()
  const members = []
  let previous = 0
  let bytes = 0
  for (const member of turn.members) {
    if (member?.scopeKey !== turn.scopeKey || member.disposition !== 'chat') return null
    const { eventId, seq, textBytes } = member
    if (!exact(eventId, QQ_EVENT) || ids.has(eventId) || !Number.isSafeInteger(seq) || seq <= previous ||
        !Number.isSafeInteger(textBytes) || textBytes < 1 || textBytes > 12_000 - bytes) return null
    members.push(Object.freeze({ eventId, seq, textBytes }))
    ids.add(eventId)
    previous = seq
    bytes += textBytes
  }
  if (previous !== turn.inputThrough || members.at(-1).eventId !== anchorId) return null
  return Object.freeze(members)
}

/**
 * wired/plainOwner are trusted ingress decisions, not fields supplied by chat.
 * eventAt is the earliest source timestamp of this batch, in epoch milliseconds;
 * eventId is the last input's original ID. Both are supplied by the host.
 */
export function issuePermit(input, validity, now = Date.now) {
  if (input?.wired !== true || typeof now !== 'function') return null
  const { account, bot, peer, eventId, eventAt, mode, lane, turn, groupId } = input
  // A scoped generation can borrow the previews' read-only capability. Only
  // an original owner-private permit can be used by sendRuntimeDraft.
  if (input.plainOwner !== true && (mode !== 'preview' || input.plainScoped !== true)) return null
  if (groupId != null && (mode !== 'preview' || !exact(groupId, QQ_USER))) return null
  if (!isTurnValidity(validity, lane, turn) || !MODES.has(mode) || !exact(account, ACCOUNT) || !exact(bot, QQ_USER) ||
      !exact(peer, QQ_USER) || !exact(eventId, QQ_EVENT) || typeof lane?.isCurrent !== 'function') return null
  const scope = groupId == null ? `private:${peer}` : `group:${groupId}`
  const scopeKey = JSON.stringify(groupId == null ? [account, bot, scope] : [account, bot, scope, peer])
  if (turn?.scopeKey !== scopeKey || !(turn.signal instanceof AbortSignal) ||
      !revision(turn.startSeq) || turn.startSeq === 0 || !revision(turn.projectionRev) ||
      AUTH_REVS.some(k => !revision(turn[k]))) return null
  const members = pinnedMembers(turn, eventId)
  if (!members) return null

  try {
    const createdAt = now()
    if (!Number.isSafeInteger(createdAt) || createdAt > Number.MAX_SAFE_INTEGER - TTL_MS ||
        !Number.isSafeInteger(eventAt) || eventAt <= 0 || eventAt > createdAt) return null
    const signal = input.signal == null ? turn.signal : AbortSignal.any([turn.signal, input.signal])
    const maySend = mode === 'owner-private'
    const frame = Object.freeze({ account, bot, peer, scope, scopeKey, eventId, eventAt, mode,
      eventIds: Object.freeze(members.map(member => member.eventId)), members, maySend,
      startSeq: turn.startSeq, inputThrough: turn.inputThrough, projectionRev: turn.projectionRev,
      expiresAt: createdAt + TTL_MS, ...Object.fromEntries(AUTH_REVS.map(k => [k, turn[k]])) })

    const sameGrant = live => live?.scopeKey === scopeKey && live.mode === mode && live.consent === true &&
      (!maySend || live.maySend === true) && AUTH_REVS.every(k => live[k] === frame[k])
    const localCurrent = () => {
      const time = now()
      return Number.isSafeInteger(time) && time >= createdAt && time < frame.expiresAt && !signal.aborted &&
        onlySync(lane.isCurrent(turn)) === true
    }
    const liveView = () => validity.readLive(scopeKey, frame.inputThrough)
    const currentView = () => {
      try {
        if (!localCurrent()) return null
        const live = liveView()
        return sameGrant(live) && live.inputThrough === frame.inputThrough &&
          live.projectionRev === frame.projectionRev && localCurrent() ? live : null
      } catch { return null }
    }
    const current = () => currentView() !== null
    // For a late real receipt, check authorization separately from draft age
    // and new arrivals. This never revalidates a draft for sending.
    const scopeCurrent = () => {
      try { return sameGrant(liveView()) } catch { return false }
    }
    const dispatchChecks = authorize => {
      if (!maySend || typeof authorize !== 'function') return null
      return Object.freeze({
        readLive(requestScope, inputThrough) {
          return requestScope === scopeKey && inputThrough === frame.inputThrough ? currentView() : null
        },
        verify: validity.verify,
        authorize(requestTurn, part) {
          return requestTurn === turn && onlySync(authorize(requestTurn, part)) === true && current()
        },
      })
    }
    if (!current()) return null
    const permit = Object.freeze({ frame, signal, current, scopeCurrent, dispatchChecks,
      verify: validity.verify, readFieldHead: validity.readFieldHead })
    issued.set(permit, turn)
    return permit
  } catch { return null }
}

export const permitCurrent = permit => issued.has(permit) && permit.current()

export function claimGeneration(permit) {
  const turn = issued.get(permit)
  if (!turn || generationStarted.has(turn) || !permitCurrent(permit) || generationStarted.has(turn)) return false
  generationStarted.add(turn)
  return true
}

/** Copy only versioned provenance, then ask the trusted, synchronous host port. */
export function verifiedContextRef(frame, ref, verify) {
  if (typeof frame?.scopeKey !== 'string' || ref?.scopeKey !== frame.scopeKey || typeof verify !== 'function') return null
  const { source, id, rev, digest } = ref
  if (!key(source, 64) || !key(id, 256) || !revision(rev) || !key(digest, 128)) return null
  const pinned = Object.freeze({ scopeKey: frame.scopeKey, source, id, rev, digest })
  try { return onlySync(verify(pinned, frame)) === true ? pinned : null } catch { return null }
}

export const refCurrent = (frame, ref, verify) => verifiedContextRef(frame, ref, verify) !== null
