// Atori Runtime: arrival order, batch selection and dispatch guards for one private scope.
// No message text, timers, model requests or QQ sends live here. The host owns authority and receipts.

const ACCOUNT_ID = /^[A-Za-z0-9_.-]{1,48}$/
const QQ_ID = /^[1-9][0-9]{4,19}$/
const PRIVATE_SCOPE = /^private:[1-9][0-9]{4,19}$/
const GROUP_SCOPE = /^group:[1-9][0-9]{4,19}$/
const MESSAGE_ID = /^-?[1-9][0-9]{0,19}$/
const DISPOSITIONS = new Set(['chat', 'barrier', 'ignore'])
const QUIET_MS = 8_000
const MAX_WAIT_MS = 24_000
const MAX_BATCH_MESSAGES = 8
const MAX_BATCH_BYTES = 12_000
const MAX_DRAFT_REFS = 256
const SNAPSHOT_REVS = ['projectionRev', 'authGen', 'epoch', 'revocationRev', 'routeRev']
const PART_OUTCOMES = new Set(['confirmed', 'rejected', 'unknown'])

const exactMatch = (value, pattern) => typeof value === 'string' && value === value.trim() && pattern.test(value)
const validClock = ms => Number.isFinite(ms) && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER - MAX_WAIT_MS
const validRev = rev => Number.isSafeInteger(rev) && rev >= 0
const boundedKey = (value, max) => typeof value === 'string' && value.length <= max && value.trim().length > 0

function syncValue(check, ...args) {
  const value = check(...args)
  // Async checks are not a permission. Do not let an accidental rejected
  // promise from a miswired host turn a blocked send into a process error.
  if (value instanceof Promise) {
    void value.catch(() => {})
    return undefined
  }
  return value
}

function checkScopeKey(scopeKey, groupPreview) {
  let parts
  if (typeof scopeKey === 'string' && scopeKey.length <= 128) {
    try { parts = JSON.parse(scopeKey) } catch {}
  }
  const scopeMatches = Array.isArray(parts) && (groupPreview
    ? parts.length === 4 && exactMatch(parts[2], GROUP_SCOPE) && exactMatch(parts[3], QQ_ID) && parts[3] !== parts[1]
    : parts.length === 3 && exactMatch(parts[2], PRIVATE_SCOPE))
  if (!scopeMatches || !exactMatch(parts[0], ACCOUNT_ID) || !exactMatch(parts[1], QQ_ID) || JSON.stringify(parts) !== scopeKey) {
    throw new TypeError('turn-lane: expected a canonical account/bot/scope key')
  }
}

function checkLimit(value, max, option) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(`turn-lane: ${option} must be an integer in 1..${max}`)
  }
}

function normalizeEventId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value !== 0 ? String(value) : null
  if (typeof value !== 'string' || value.length > 21 || !exactMatch(value, MESSAGE_ID)) return null
  return value
}

/**
 * The host supplies JSON.stringify([account, botUid, `private:${peerUid}`])
 * and calls observe(message_id, arrivedMs) synchronously, before async preparation.
 * arrivedMs (when supplied) and pickBatch(nowMs) use the same monotonic clock.
 * Keep one instance per admitted scope. Creating a lane does not grant access.
 * Deduplication covers pending IDs and a bounded release window in this instance,
 * not durable replay protection or an acknowledgement of delivery.
 */
export function createTurnLane(scopeKey, { maxPending = 32, maxRecent = 512, groupPreview = false } = {}) {
  checkScopeKey(scopeKey, groupPreview === true)
  checkLimit(maxPending, 32, 'maxPending')
  checkLimit(maxRecent, 4096, 'maxRecent')

  let arrivalSeq = 0
  let lastArrivalMs = null
  let latestContextSeq = 0
  let startSeq = 0
  let commitSeq = 0
  let active = null
  let blocked = null
  let unclassified = 0
  let selections = new WeakSet()
  const pending = new Map()
  const recent = new Set()

  function stopActive(reason) {
    if (!active) return
    // A barrier/revocation wins over 'new_input', even if the abort signal
    // already carries the first reason and cannot be changed.
    if (active.stopReason === null || active.stopReason === 'new_input') active.stopReason = reason
    active.abort.abort(reason)
  }

  function closeLane(reason) {
    blocked ??= reason
    selections = new WeakSet()
    stopActive(reason)
  }

  function rejectInput(status) {
    closeLane('input_gap')
    return { status }
  }

  function observe(rawEventId, arrivedMs = performance.now()) {
    if (blocked) return { status: blocked }
    const eventId = normalizeEventId(rawEventId)
    if (eventId === null) return rejectInput('invalid_id')
    if (pending.has(eventId) || recent.has(eventId)) return { status: 'duplicate' }
    if (pending.size >= maxPending) return rejectInput('full') // Never evict waiting input to make room.
    if (arrivalSeq === Number.MAX_SAFE_INTEGER) return rejectInput('sequence_exhausted')
    if (!validClock(arrivedMs) || (lastArrivalMs !== null && arrivedMs < lastArrivalMs)) {
      return rejectInput('invalid_clock')
    }

    const ticket = Object.freeze({ scopeKey, seq: ++arrivalSeq, eventId, arrivedMs })
    pending.set(eventId, { ticket, ready: null })
    unclassified++
    lastArrivalMs = arrivedMs
    return { status: 'accepted', ticket }
  }

  function entryFor(ticket) {
    const entry = pending.get(ticket?.eventId)
    return entry && entry.ticket === ticket ? entry : null
  }

  function classify(ticket, disposition, textBytes = null) {
    // Disposition and UTF-8 length come from the host; no text is ever stored here.
    const entry = entryFor(ticket)
    if (!entry || (!DISPOSITIONS.has(disposition) && !(groupPreview && disposition === 'cut'))) return false
    if (textBytes !== null && (disposition !== 'chat' || !Number.isSafeInteger(textBytes) || textBytes < 1)) return false
    if (entry.ready) {
      if (entry.ready.disposition !== disposition) return false
      if (textBytes === null) return true
      if (entry.ready.textBytes !== null) return entry.ready.textBytes === textBytes
    }
    const firstClassification = entry.ready === null
    entry.ready = Object.freeze({ ...ticket, ticket, disposition, textBytes })
    if (firstClassification) {
      unclassified--
      if (disposition !== 'ignore') {
        latestContextSeq = Math.max(latestContextSeq, ticket.seq)
        if (active && !active.turn.cutThrough && ticket.seq > active.turn.inputThrough) {
          stopActive(disposition === 'barrier' ? 'barrier' : 'new_input')
        }
      }
    }
    return true
  }

  function readPrefix() {
    // Iteration is by observe() insertion order, not classify() completion order.
    const entries = []
    for (const entry of pending.values()) {
      if (!entry.ready) break
      entries.push(entry.ready)
    }
    return Object.freeze({ scopeKey, observedThrough: arrivalSeq, pendingCount: pending.size,
      entries: Object.freeze(entries) })
  }

  function pickBatch(nowMs = performance.now()) {
    // The host may schedule a wake-up at dueMs. Picking never starts a timer,
    // consumes a ticket, claims a model turn, or grants send permission.
    if (blocked) return { kind: blocked }
    if (active) return { kind: 'turn_active' }
    if (!validClock(nowMs) || (lastArrivalMs !== null && nowMs < lastArrivalMs)) {
      return { kind: 'invalid_clock' }
    }
    const { entries: prefix, pendingCount, observedThrough } = readPrefix()
    if (!pendingCount) return { kind: 'idle' }

    // A safety barrier still discards its prefix. A proven recipient change
    // instead closes the earlier, independently authorized group batch.
    const boundaryIndex = prefix.findIndex(entry => entry.disposition === 'barrier' || entry.disposition === 'cut')
    const boundary = prefix[boundaryIndex]
    if (boundary?.disposition === 'barrier') {
      return Object.freeze({ kind: 'barrier', scopeKey, boundary, before: Object.freeze(prefix.slice(0, boundaryIndex)) })
    }
    if (!boundary && prefix.length < pendingCount) return { kind: 'wait_classification' }
    const entries = boundary ? prefix.slice(0, boundaryIndex) : prefix
    const members = []
    const throughTicket = boundary?.ticket ?? entries.at(-1).ticket
    let dueMs = null
    let windowStartMs = null
    for (const entry of entries) {
      if (entry.disposition !== 'chat') continue
      // Crossing a closed window changes when to generate, not which pending
      // inputs belong to the next turn. Compute the normal deadline of the
      // newest window, while keeping earlier eligible speech in arrival order.
      if (dueMs === null || entry.arrivedMs >= dueMs) windowStartMs = entry.arrivedMs
      members.push(entry)
      dueMs = Math.min(windowStartMs + MAX_WAIT_MS, entry.arrivedMs + QUIET_MS)
    }
    if (!members.length) return Object.freeze({ kind: 'ignored_prefix', scopeKey, throughTicket })
    if (members.length > MAX_BATCH_MESSAGES) return { kind: 'overflow', limit: 'messages' }

    let textBytes = 0
    for (const member of members) {
      if (member.textBytes === null) return { kind: 'wait_text_size' }
      if (member.textBytes > MAX_BATCH_BYTES - textBytes) return { kind: 'overflow', limit: 'bytes' }
      textBytes += member.textBytes
    }

    // Ignore rows do not prolong the quiet window, and the deadline does not
    // force unresolved or oversize input through. observedThrough is the lane
    // watermark; throughTicket is the end of the prefix selected by this batch.
    if (!boundary && nowMs < dueMs) return { kind: 'wait_quiet', dueMs }
    const batch = Object.freeze({ kind: 'batch', scopeKey, observedThrough, throughTicket,
      ...(boundary ? { cutThrough: throughTicket } : {}),
      inputThrough: members.at(-1).seq, latestContextSeq, dueMs, textBytes, members: Object.freeze(members) })
    selections.add(batch)
    return batch
  }

  const knownCut = ticket => groupPreview && entryFor(ticket)?.ready?.disposition === 'cut'
  function canBegin(batch) {
    return !blocked && !active && selections.has(batch) && batch.observedThrough === arrivalSeq &&
      (knownCut(batch.cutThrough) || (unclassified === 0 && batch.inputThrough === latestContextSeq)) &&
      entryFor(batch.throughTicket) !== null && startSeq < Number.MAX_SAFE_INTEGER
  }

  // The snapshot comes from the host's current view, never from model output.
  function begin(batch, snapshot) {
    if (!canBegin(batch) || snapshot?.scopeKey !== scopeKey || snapshot.inputThrough !== batch.inputThrough) return null
    const revisions = {}
    for (const key of SNAPSHOT_REVS) {
      const value = snapshot[key]
      if (!validRev(value)) return null
      revisions[key] = value
    }
    if (!canBegin(batch)) return null
    const abort = new AbortController()
    const turn = Object.freeze({ scopeKey, startSeq: ++startSeq, inputThrough: batch.inputThrough,
      observedThrough: batch.observedThrough, throughTicket: batch.throughTicket, members: batch.members,
      ...(batch.cutThrough ? { cutThrough: batch.cutThrough } : {}), signal: abort.signal, ...revisions })
    selections.delete(batch)
    active = { turn, abort, stopReason: null, draft: null, inFlight: null, attemptedParts: 0, confirmedParts: 0 }
    return turn
  }

  function isCurrent(turn) {
    return !!turn && active?.turn === turn && !blocked && !turn.signal.aborted &&
      (knownCut(turn.cutThrough) || (unclassified === 0 && turn.inputThrough === latestContextSeq))
  }

  // Bind all evidence exposed to the model, not only references it says it used.
  function bindDraft(turn, refs) {
    if (groupPreview === true || !isCurrent(turn) || active.draft !== null || !Array.isArray(refs) || refs.length > MAX_DRAFT_REFS) return null
    const bound = []
    for (const ref of refs) {
      if (ref?.scopeKey !== scopeKey) return null
      const { source, id, rev, digest } = ref
      if (!boundedKey(source, 64) || !boundedKey(id, 256) || !validRev(rev) || !boundedKey(digest, 128)) return null
      bound.push(Object.freeze({ scopeKey, source, id, rev, digest }))
    }
    if (!isCurrent(turn) || active.draft !== null) return null
    const draft = Object.freeze({ turn, refs: Object.freeze(bound) })
    active.draft = draft
    return draft
  }

  function canClaim(draft, part) {
    return !!draft && active?.draft === draft && isCurrent(active.turn) && active.inFlight === null &&
      part === active.attemptedParts && commitSeq < Number.MAX_SAFE_INTEGER
  }

  // Call at the final synchronous dispatch seam. No await between a successful
  // claim and handing that part to the original sender. A claim is an attempt,
  // never proof the transport delivered anything.
  function claimPart(draft, part, checks) {
    if (!canClaim(draft, part)) return null
    const state = active
    const turn = state.turn
    const refuse = () => {
      if (active === state) stopActive('snapshot_invalid')
      return null
    }
    try {
      const { readLive, verify, authorize } = checks ?? {}
      if (typeof readLive !== 'function' || typeof verify !== 'function' || typeof authorize !== 'function') return refuse()
      const live = syncValue(readLive, scopeKey, turn.inputThrough)
      if (live?.scopeKey !== scopeKey || live.inputThrough !== turn.inputThrough || live.consent !== true || live.maySend !== true ||
          !SNAPSHOT_REVS.every(key => live[key] === turn[key]) ||
          !draft.refs.every(ref => syncValue(verify, ref, turn) === true) ||
          syncValue(authorize, turn, part) !== true) return refuse()
    } catch { return refuse() }
    if (active !== state || !canClaim(draft, part)) return null
    const claim = Object.freeze({ scopeKey, startSeq: turn.startSeq, part, commitSeq: ++commitSeq })
    state.attemptedParts++
    state.inFlight = claim
    return claim
  }

  function settlePart(claim, outcome) {
    if (!claim || active?.inFlight !== claim || !PART_OUTCOMES.has(outcome)) return false
    // A stale draft may still have a real in-flight result. Settle transport
    // state independently; the host alone validates and publishes receipts.
    active.inFlight = null
    if (outcome === 'confirmed') active.confirmedParts++
    else stopActive(outcome === 'unknown' ? 'send_unknown' : 'send_rejected')
    return true
  }

  function invalidate() {
    // Revocation or a lost stream boundary closes the lane; never restore its
    // queued context under a later grant. The host manages lane replacement.
    closeLane('invalidated')
  }

  function finish(turn) {
    if (!turn || active?.turn !== turn || active.inFlight !== null) return null
    const { stopReason, attemptedParts, confirmedParts } = active
    const retryPrefix = !blocked && attemptedParts === 0 &&
      (stopReason === 'new_input' || (!turn.cutThrough && stopReason === null && arrivalSeq > turn.observedThrough))
    if (retryPrefix) selections = new WeakSet()
    else if (!releaseReadyPrefix(turn.throughTicket)) return null
    active = null
    return Object.freeze({ retryPrefix, attemptedParts, confirmedParts, reason: stopReason })
  }

  function releaseThrough(ticket) {
    // A live turn owns its prefix until finish; a caller cannot drop it first.
    return !active && releaseReadyPrefix(ticket)
  }

  function releaseReadyPrefix(ticket) {
    // A bounded-queue operation, not a reply claim, an ACK, or a history write.
    const end = entryFor(ticket)
    if (!end?.ready) return false
    const ids = []
    for (const [id, entry] of pending) {
      if (!entry.ready) return false // Validate the entire prefix before mutating it.
      ids.push(id)
      if (entry === end) break
    }
    for (const id of ids) {
      pending.delete(id)
      recent.add(id)
    }
    while (recent.size > maxRecent) recent.delete(recent.values().next().value)
    selections = new WeakSet()
    return true
  }

  return Object.freeze({ scopeKey, observe, classify, readPrefix, pickBatch, releaseThrough,
    begin, isCurrent, bindDraft, claimPart, settlePart, invalidate, finish })
}
