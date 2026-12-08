// Atori Runtime 07: scoped, synchronous validity ports over the host's sources.
// No database, stored message text, network, or QQ event listeners.
import { createHash } from 'node:crypto'
import { types } from 'node:util'

const FOLD_HEAD = 'fold-head'
const QQ_REF = /^(?:qq:)?(-?[1-9][0-9]{0,19})(?::(in|out))?$/
const CONTROL = /[\u0000-\u001f\u007f]/
const TURN_KEYS = ['scopeKey', 'startSeq', 'inputThrough', 'projectionRev', 'authGen', 'epoch', 'revocationRev', 'routeRev']
const bindings = new WeakMap()
const seqOrNull = seq => seq === null || (Number.isSafeInteger(seq) && seq > 0)
const boundedKey = (s, max) => typeof s === 'string' && s.length <= max && s.trim().length > 0
const validFieldKey = s => boundedKey(s, 96) && s === s.trim() && !CONTROL.test(s)

export function parseQqRefId(id) {
  return typeof id === 'string' && id.length <= 28 && id === id.trim() ? QQ_REF.exec(id) : null
}

function readSync(fn, ...args) {
  try {
    const result = fn(...args)
    if (types.isPromise(result)) {
      void result.catch(() => {})
      return null
    }
    return result
  } catch { return null }
}

function headId(topicKey, field) {
  if (!validFieldKey(topicKey) || !validFieldKey(field)) return null
  const id = JSON.stringify([topicKey, field])
  return id.length <= 256 ? id : null
}

export function isTurnValidity(ports, lane, turn) {
  const binding = bindings.get(ports)
  return !!binding && binding.lane === lane && binding.turn === turn
}

/**
 * One instance per admitted lane. Ports must read the host's current bounded
 * projection, not a cached draft's inputs. Missing, unhydrated or invalid
 * source state is not 'current'. This module never changes the source records.
 */
export function createContextValidity({ lane, readLive, readEvent, readSource, readFieldHead, now = Date.now } = {}) {
  const scopeKey = lane?.scopeKey
  if (typeof scopeKey !== 'string' || !scopeKey || typeof lane?.isCurrent !== 'function' ||
      typeof lane.invalidate !== 'function' ||
      [readLive, readEvent, readSource, readFieldHead, now].some(port => typeof port !== 'function')) {
    throw new TypeError('context-validity: a scoped lane and synchronous source ports are required')
  }
  let closed = false

  function currentRow(row) {
    if (closed || row?.scopeKey !== scopeKey || row.state !== 'current') return false
    if (row.expiresAt == null) return true
    const t = readSync(now)
    return Number.isSafeInteger(t) && t >= 0 && Number.isSafeInteger(row.expiresAt) && t < row.expiresAt
  }

  function eventCurrent(eventId) {
    const row = readSync(readEvent, scopeKey, eventId)
    return currentRow(row) && row.eventId === eventId && !closed
  }

  function readHead(topicKey, field) {
    const id = headId(topicKey, field)
    if (closed || id === null) return null
    const row = readSync(readFieldHead, scopeKey, topicKey, field)
    if (!currentRow(row) || row.topicKey !== topicKey || row.field !== field) return null
    const { rev, currentSeq, pendingSeq } = row
    if (!Number.isSafeInteger(rev) || rev < 0 || !seqOrNull(currentSeq) || !seqOrNull(pendingSeq) ||
        (currentSeq === null && pendingSeq === null) ||
        (currentSeq !== null && pendingSeq !== null && pendingSeq <= currentSeq) || closed) return null
    // Bind both pointers: a later unconfirmed note cannot mask a missing
    // correction. The head is a dependency of every rendered field.
    const digest = createHash('sha256').update(JSON.stringify([currentSeq, pendingSeq])).digest('hex')
    return Object.freeze({ currentSeq, pendingSeq, ref: Object.freeze({ scopeKey, source: FOLD_HEAD, id, rev, digest }) })
  }

  function forTurn(turn) {
    if (closed || turn?.scopeKey !== scopeKey || readSync(() => lane.isCurrent(turn)) !== true ||
        !Array.isArray(turn.members) || turn.members.length < 1 || turn.members.length > 8) return null
    const ids = turn.members.map(member => member?.eventId)
    if (ids.some(id => !id || parseQqRefId(id)?.[1] !== id) || new Set(ids).size !== ids.length || closed) return null
    const belongs = frame => !closed && TURN_KEYS.every(k => frame?.[k] === turn[k])

    const ports = Object.freeze({
      readLive(requestScope, inputThrough) {
        if (closed || requestScope !== scopeKey || inputThrough !== turn.inputThrough) return null
        const live = readSync(readLive, scopeKey, inputThrough)
        // Also cover the current batch: its plain text has no historical refs.
        return live?.scopeKey === scopeKey && ids.every(eventCurrent) && !closed ? live : null
      },
      verify(ref, frame) {
        if (!belongs(frame) || ref?.scopeKey !== scopeKey || !boundedKey(ref.id, 256) ||
            !boundedKey(ref.source, 64) || !Number.isSafeInteger(ref.rev) || ref.rev < 0 ||
            !boundedKey(ref.digest, 128)) return false
        if (ref.source === FOLD_HEAD) {
          let keys
          try { keys = JSON.parse(ref.id) } catch { return false }
          if (!Array.isArray(keys) || keys.length !== 2 || headId(...keys) !== ref.id) return false
          const head = readHead(...keys)
          return !!head && head.ref.rev === ref.rev && head.ref.digest === ref.digest && !closed
        }
        const row = readSync(readSource, scopeKey, ref.source, ref.id)
        if (!currentRow(row) || row.source !== ref.source || row.id !== ref.id ||
            row.rev !== ref.rev || row.digest !== ref.digest) return false
        // A bare ID and qq:<id>[:in|:out] share the same event denial check.
        // Non-QQ/derived records must already reflect their source dependencies.
        const eventId = parseQqRefId(ref.id)?.[1]
        return (!eventId || eventCurrent(eventId)) && !closed
      },
      readFieldHead(frame, topicKey, field) {
        return belongs(frame) ? readHead(topicKey, field) : null
      },
    })
    bindings.set(ports, { lane, turn })
    return ports
  }

  function invalidate(affectedScopeKey) {
    if (affectedScopeKey !== scopeKey) return false
    if (!closed) {
      closed = true // Fence every issued port before the lane abort notifies its caller.
      lane.invalidate()
    }
    return true
  }

  return Object.freeze({ forTurn, invalidate })
}
