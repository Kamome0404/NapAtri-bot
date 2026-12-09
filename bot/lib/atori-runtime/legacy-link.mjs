// Stage 10 bridge. The host retains owner admission, proof, original sendTo and receipts.
import { createHash } from 'node:crypto'
import { createTurnLane } from './turn-lane.mjs'
import { createContextValidity, parseQqRefId } from './context-validity.mjs'
import { issuePermit } from './permit.mjs'
import { appendCurrentWritingFact, appendRecentVisual, buildContext, presentPrivateDialogue, MAX_RECENT_TURNS, RUNTIME_RECEIPT_SOURCE, RUNTIME_RECOVERED_SOURCE, RUNTIME_VISUAL_SOURCE, GROUP_DIRECT_MENTION } from './context-view.mjs'
import { BOOKMARK_SOURCE, createBookmarkShelf, splitBookmarkReply } from './continuity.mjs'
import { runTurn, pluginDraftCurrent, notifyPluginDelivered, structuredPluginDraft, notifyStructuredPluginDelivered } from './turn.mjs'
import { createPluginWaitCohort, matchingPluginWait } from './native-wait-cohort.mjs'

const USER = /^[1-9][0-9]{4,19}$/
const EVENT = /^[1-9][0-9]{4,19}$/
const ACCOUNT = /^[A-Za-z0-9_.-]{1,48}$/
const REVS = ['projectionRev', 'authGen', 'epoch', 'revocationRev', 'routeRev']
const MAX_INGRESS_MS = 24_000
const MAX_AGE_MS = 120_000
const MAX_PARTS = 6
const MAX_PART_CHARS = 1_000
const UNSAFE_PART = /\[CQ:|<\/?[a-z]|https?:\/\/|(?:^|\n)```|\|\||｜｜|‖/iu

// This is transport packing, not a limit on sentences. Keep deliberate
// bubbles when they fit; never silently drop their tail to meet the cap.
// Both original reply lanes use the same admitted wait handoff. No callback
// can replace the lane's source, model auth, policy or confirmed-send claim.
export function prepareAfterPluginWait(nativeWait, prepareRequest) {
  if (!nativeWait && typeof prepareRequest !== 'function') return undefined
  return async options => {
    const waiting = sync(nativeWait?.current) === true ? nativeWait : null
    if (waiting?.stopped) return waiting
    const base = typeof prepareRequest === 'function' ? await prepareRequest({...options,waitTicket:waiting?.ticket}) : null
    if (!waiting || sync(waiting.current)!==true || base?.stopped) return base
    const prior = base?.patch || {system:'',before:[],after:[]}
    const extra = waiting.patch || (waiting.tail ? {system:'',before:[],after:[waiting.tail]} : null)
    if (!extra) return base
    const patch = {system:[prior.system,extra.system].filter(Boolean).join('\n\n'),
      before:[...prior.before,...extra.before],after:[...prior.after,...extra.after]}
    const withPatch = !!(patch.system || patch.before.length || patch.after.length)
    return {...base, patch:withPatch?patch:null,
      current:()=>sync(waiting.current)===true && (!base || sync(base.current)===true),
      useNativeWait:true,observeResponse:base?.observeResponse??waiting.afterModel}
  }
}

export function packRuntimeParts(parts) {
  if (!Array.isArray(parts) || parts.some(p => typeof p !== 'string' || !p.trim() || UNSAFE_PART.test(p))) return []
  if (parts.length <= MAX_PARTS && parts.every(p => p.length <= MAX_PART_CHARS)) return parts
  const folded = [...parts.slice(0, MAX_PARTS - 1), parts.slice(MAX_PARTS - 1).join(' ')].filter(Boolean)
  if (folded.every(p => p.length <= MAX_PART_CHARS)) return folded
  // Use a space: the receipt view uses newlines between actual messages.
  const text = parts.join(' ')
  if (text.length > MAX_PARTS * MAX_PART_CHARS) return []
  const packed = []
  for (let start = 0; start < text.length;) {
    if (packed.length >= MAX_PARTS) return []
    let end = Math.min(start + MAX_PART_CHARS, text.length)
    if (end < text.length) {
      const min = Math.max(end - 150, text.length - (MAX_PARTS - 1 - packed.length) * MAX_PART_CHARS)
      for (let at = end; at >= min; at--) {
        if (/[。！？!?；;，, ]/u.test(text[at - 1]) && !/[。！？!?；;，,]/u.test(text[at])) { end = at; break }
      }
      if (/[\uD800-\uDBFF]/u.test(text[end - 1]) && /[\uDC00-\uDFFF]/u.test(text[end])) end--
    }
    const part = text.slice(start, end).trim()
    if (part) packed.push(part)
    start = end
  }
  return packed
}

const idOf = value => typeof value === 'string' ? value
  : Number.isSafeInteger(value) && value > 0 ? String(value) : ''
const idValid = (value, grammar) => typeof value === 'string' && value === value.trim() && grammar.test(value)
const sync = (fn, ...args) => {
  try {
    const result = fn?.(...args)
    if (result instanceof Promise) { void result.catch(() => {}); return null }
    return result
  } catch { return null }
}

function readTextTurn(packet, policy) {
  const segments = packet?.message
  if (!Array.isArray(segments) || !segments.length || segments.length > 8) return null
  if (policy.contact === true && segments.filter(segment => segment?.type === 'at').length === 1 && segments.every(segment =>
    segment?.type === 'at' ? idOf(segment.data?.qq) === policy.bot :
      segment?.type === 'text' && typeof segment.data?.text === 'string' && segment.data.text.length <= 64 && !segment.data.text.trim())) {
    return { text: GROUP_DIRECT_MENTION, replyIds: Object.freeze([]), callOnly: true }
  }
  let text = '', mentioned = false
  const replyIds = new Set()
  for (const segment of segments) {
    if (segment?.type === 'reply') {
      const value = segment.data?.id
      const id = typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : ''
      replyIds.add(/^-?[1-9][0-9]{0,19}$/u.test(id) ? id : '')
      continue
    }
    if (segment?.type === 'at' && [policy.bot, policy.peer].includes(idOf(segment.data?.qq))) {
      mentioned = true
      continue
    }
    const part = segment?.data?.text
    if (segment?.type !== 'text' || typeof part !== 'string' || part.length > 12_000 - text.length) return null
    text += part
  }
  if ((mentioned && !replyIds.size) || !text.trim() || Buffer.byteLength(text) > 12_000 || /\[CQ:|\u0000/u.test(text)) return null
  return { text, replyIds: Object.freeze([...replyIds]) }
}

function sessionKey(state) {
  if (!state || !['preview', 'owner-private'].includes(state.mode) || state.consent !== true ||
      (state.mode === 'owner-private' && (state.maySend !== true || state.replayProtected !== true)) ||
      !idValid(state.account, ACCOUNT) || !idValid(state.bot, USER) || !idValid(state.peer, USER) || state.bot === state.peer ||
      REVS.some(k => !Number.isSafeInteger(state[k]) || state[k] < 0)) return null
  const scopeKey = JSON.stringify([state.account, state.bot, `private:${state.peer}`])
  return { scopeKey, key: JSON.stringify([scopeKey, state.mode, state.portableGeneration ?? null, state.portableGap ?? null,
    state.recallCutoff ?? null, ...REVS.map(k => state[k])]) }
}

/** Claims only at the old sender's last synchronous gate, never on seeing a draft. */
export async function sendRuntimeDraft({ lane, turn, permit, draft, parts, authorize, claimInputs, sendPart, confirmed, onConfirmed, time = Date.now } = {}) {
  const native=structuredPluginDraft(draft), typed=!!native&&parts===native.parts
  if (permit?.frame?.maySend !== true || draft?.kind !== 'draft' || typeof authorize !== 'function' ||
      typeof claimInputs !== 'function' || typeof sendPart !== 'function' || typeof confirmed !== 'function' ||
      !Array.isArray(parts) || !parts.length || parts.length > MAX_PARTS || (native && !typed) ||
      (!typed && parts.some(p => typeof p !== 'string' || p.length > MAX_PART_CHARS || !p.trim() || UNSAFE_PART.test(p)))) return 0
  const keys = ['scopeKey', 'startSeq', 'inputThrough', ...REVS]
  if (!keys.every(k => draft.snapshot?.[k] === permit.frame[k] && turn?.[k] === permit.frame[k])) return 0
  const guarded = lane.bindDraft(turn, draft.refs)
  if (!guarded) return 0
  let reserved = false
  let count = 0
  const receipts = new Set()
  for (const [part, text] of parts.entries()) {
    if (!permit.current()) break
    let claim = null
    let result = null
    let settled = false, published = null
    const checks = permit.dispatchChecks(() => {
      if (sync(authorize) !== true || !pluginDraftCurrent(draft)) return false
      if (!reserved) reserved = sync(claimInputs, permit.frame) === true
      return reserved
    })
    const onSent = (actual, receipt) => {
      if (!claim || result !== null) return
      const id = sync(confirmed, receipt)
      if (!idValid(id, EVENT) || receipts.has(id) || typed && (actual!==text||id===native.anchor)) { result = 'unknown'; return }
      receipts.add(id)
      result = 'confirmed'
      if (typed) published = Object.freeze({receiptId:id,text:text.text,kinds:text.kinds,at:sync(time)})
      else if (typeof actual === 'string' && actual.length <= MAX_PART_CHARS && actual.trim() && !UNSAFE_PART.test(actual)) {
        published = Object.freeze({ receiptId: id, text: actual, at: sync(time) })
      }
    }
    onSent._convEpoch = permit.frame.epoch
    onSent._runtimePlain = true
    onSent._visualTransient = draft.refs.some(ref => ref.source === RUNTIME_VISUAL_SOURCE)
    onSent._pilotValidate = () => {
      if (claim || !checks) return false
      claim = lane.claimPart(guarded, part, checks)
      return !!claim
    }
    onSent._pilotFailure = explicit => { if (claim && result === null) result = explicit === true ? 'rejected' : 'unknown' }
    try { await sendPart(text, onSent, part) }
    catch (err) { if (claim && result === null) onSent._pilotFailure(err?._pilotExplicitReject === true) }
    finally { if (claim) settled = lane.settlePart(claim, result ?? 'unknown') }
    if (result !== 'confirmed') break
    count++
    if (settled && published) sync(onConfirmed, published)
  }
  return count
}

/** One existing owner/account only. No new store, worker, or delivery transport. */
export function createLegacyLink({ policy, stillInbound, stillDelivered, readSource, readFieldHead, recoverRecent, readRecentEvent, prepare, formatParts,
  authorize, claimInputs, dispatch, dispatchContact, dispatchStructured, scopeSourcesCurrent, confirmed, onDelivery, notify, archiveDependencies, retainCrossConversation, chooseAngle, readVisual, preparePluginWait, preparePluginRequest, onAdmittedText,
  clock = () => performance.now(), time = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const frames = new WeakMap()
  let state = null
  let retiring = null
  const report = (kind, info = {}) => { sync(notify, kind, Object.freeze(info)) }
  function close(reason, peer) {
    const old = state
    if (!old || (peer != null && old.policy.peer !== String(peer))) return false
    state = null
    if (old.working) retiring = old
    clearTimer(old.timer)
    old.waitWindow?.controller.abort(reason)
    old.waitReady = null
    old.validity.invalidate(old.scopeKey)
    old.pending.clear()
    old.receiptHistory.length = 0
    old.feedbackIds.clear()
    old.bookmarks.clear()
    old.activeBookmark = null
    report('closed', { reason })
    return true
  }
  function settings() {
    const current = sync(policy)
    const key = sessionKey(current)
    if (state && (!key || state.key !== key.key)) close('policy_changed')
    return key ? { ...key, policy: current } : null
  }
  const historyGroup = (s, id) => s.receiptHistory.find(group => group.events.has(id))
  const historyEvent = (s, id) => historyGroup(s, id)?.events.get(id)
  function makeState(next) {
    const lane = createTurnLane(next.scopeKey)
    const pending = new Map()
    const s = { ...next, lane, pending, receiptHistory: [], feedbackIds: new Set(), bookmarks: createBookmarkShelf(time), activeBookmark: null,
      timer: null, working: false, waitedThrough: 0, waitWindow: null, waitReady: null }
    s.validity = createContextValidity({ lane,
      readLive: (scopeKey, inputThrough) => {
        const cur = settings()
        return state === s && cur?.key === s.key && scopeKey === s.scopeKey
          ? { ...cur.policy, scopeKey, inputThrough } : null
      },
      readEvent: (scopeKey, eventId) => {
        if (state !== s || scopeKey !== s.scopeKey) return null
        const row = pending.get(eventId)
        const earlier = row ? null : historyEvent(s, eventId)
        const valid = row ? row.admitted && sync(stillInbound, row.packet, s.policy, row.proof) === true
          : earlier?.packet ? sync(stillInbound, earlier.packet, s.policy, earlier.proof) === true
            : earlier ? sync(stillDelivered, eventId) === true : sync(readRecentEvent, scopeKey, eventId) === true
        return valid ? { scopeKey, eventId, state: 'current' } : null
      },
      readSource: (scopeKey, source, id) => {
        if (source === BOOKMARK_SOURCE) return state === s && scopeKey === s.scopeKey
          ? sync(s.bookmarks.readSource, s.activeBookmark, id) : null
        if (source === RUNTIME_VISUAL_SOURCE) {
          const pinned = state === s && s.visual
          return pinned?.ref.scopeKey === scopeKey && pinned.ref.id === id && sync(pinned.current) === true
            ? { ...pinned.ref, state: 'current' } : null
        }
        if (source !== RUNTIME_RECEIPT_SOURCE) return sync(readSource, scopeKey, source, id)
        if (state !== s || scopeKey !== s.scopeKey) return null
        const eventId = parseQqRefId(id)?.[1], group = historyGroup(s, eventId)
        const ref = group?.events.get(eventId)?.ref
        // A same-lane reply derived from recovered plain pairs must not lose
        // their validity just because the next view omits the older raw pair.
        if (contactMode(s) && (!group?.plainSources || sync(scopeSourcesCurrent, group.plainSources) !== true)) return null
        return ref?.id === id && (!group.recoveredIds?.length || group.recoveredIds.every(sourceId => sync(readRecentEvent, scopeKey, sourceId) === true)) &&
          (!group.crossChecks?.length || group.crossChecks.every(check => sync(check) === true))
          ? { ...ref, state: 'current' } : null
      },
      readFieldHead: (...args) => sync(readFieldHead, ...args),
      now: time,
    })
    return s
  }

  function wake(s, dueMs = clock()) {
    if (state !== s || s.working) return
    clearTimer(s.timer)
    s.timer = setTimer(() => { s.timer = null; void drain(s) }, Math.max(0, Math.ceil(dueMs - clock())))
    s.timer.unref?.()
  }
  function dropThrough(s, ticket, alreadyReleased = false) {
    if (!alreadyReleased && !s.lane.releaseThrough(ticket)) return false
    for (const [id, row] of s.pending) { if (row.ticket.seq <= ticket.seq) s.pending.delete(id) }
    return true
  }

  const contactMode = s => s.policy.mode === 'preview' && s.policy.contact === true && typeof dispatchContact === 'function'
  const waitEligible = row => !!row?.admitted && !row.callOnly && !row.replyIds.length && !/^[\/#]/u.test(row.text.trim())
  function refreshWait(s, packet) {
    if (!s.waitWindow) return
    const prefix = s.lane.readPrefix().entries, boundary = prefix.find(row=>row.disposition==='barrier'||row.disposition==='cut')
    s.waitWindow.refresh(prefix.filter(row=>row.disposition==='chat').map(row=>s.pending.get(row.eventId)),!!boundary,
      boundary?.disposition==='barrier'&&boundary.eventId===String(packet?.message_id)?packet:undefined)
  }
  function observe(packet) {
    const next = settings()
    if (!next || retiring || packet?.post_type !== 'message' || packet.message_type !== 'private' || packet.group_id != null ||
        idOf(packet.user_id) !== next.policy.peer || idOf(packet.self_id) !== next.policy.bot ||
        (packet.sender?.user_id != null && idOf(packet.sender.user_id) !== next.policy.peer)) return
    const id = next.policy.contact === true ? String(packet.message_id ?? '') : idOf(packet.message_id)
    const at = Number(packet.time) * 1_000
    const observedAt = time()
    // QQ's clock may lead the receiver by a few seconds. Keep `at` unchanged for provenance.
    const validId = contactMode({ policy: next.policy })
      ? (typeof packet.message_id === 'string' || Number.isSafeInteger(packet.message_id)) && /^-?[1-9][0-9]{0,19}$/u.test(id)
      : idValid(id, EVENT)
    if (!validId || !Number.isSafeInteger(at) || at <= 0 || at > observedAt + 4_000 || observedAt - at > MAX_AGE_MS) {
      close('unverified_input', next.policy.peer)
      return
    }
    if (at < (next.policy.recallCutoff ?? 0)) return
    state ??= makeState(next)
    const s = state
    const result = s.lane.observe(id, clock())
    if (result.status === 'duplicate') { frames.set(packet, { state: s, duplicate: true }); return }
    if (result.status !== 'accepted') { close('input_gap'); return }
    const { text = null, replyIds = [], callOnly = false } = readTextTurn(packet, s.policy) ?? {}
    const proof = text === null ? null : Object.freeze({ eventId: id, at, ...(callOnly ? { callOnly } : {}),
      textDigest: createHash('sha256').update(callOnly ? '' : text.trim()).digest('hex') })
    const row = { packet, ticket: result.ticket, at, text, replyIds, callOnly, proof, admitted: false, classified: false }
    frames.set(packet, { state: s, row })
    s.pending.set(id, row)
    if (row.text === null) finishIngress(packet)
    else wake(s, result.ticket.arrivedMs + MAX_INGRESS_MS)
  }
  function admit(packet, target) {
    const binding = frames.get(packet)
    if (!binding) return false
    const next = settings()
    const s = binding.state
    if (binding.row?.admitted) return s.policy.mode === 'owner-private' || contactMode(s)
    if (state !== s || next?.key !== s.key) return false
    if (binding.duplicate) return s.policy.mode === 'owner-private' || contactMode(s)
    const row = binding.row
    const inputMatches = row.callOnly ? !String(target?.text || '').trim() || target?.calledOnly === true && target.text === '[只@了我，什么都没说]'
      : typeof target?.text === 'string' && row.text !== null && row.text.trim() === target.text.trim()
    if (row.classified || !inputMatches ||
        String(target.uid) !== s.policy.peer || String(target.msgId) !== row.ticket.eventId || target.gid !== 'private' ||
        sync(stillInbound, packet, s.policy, row.proof) !== true) return false
    row.target = target
    row.admitted = row.classified = s.lane.classify(row.ticket, 'chat', Buffer.byteLength(row.text))
    const accepted = row.admitted && (s.policy.mode === 'owner-private' || contactMode(s))
    if(accepted&&!row.callOnly)sync(onAdmittedText,packet,target,()=>state===s&&settings()?.key===s.key&&
      s.pending.get(row.ticket.eventId)===row&&row.admitted&&sync(stillInbound,packet,s.policy,row.proof)===true)
    if (row.admitted) refreshWait(s)
    wake(s)
    return accepted
  }
  function finishIngress(packet) {
    const binding = frames.get(packet)
    const row = binding?.row
    if (!row || row.classified || binding.state !== state) return
    row.classified = state.lane.classify(row.ticket, 'barrier')
    refreshWait(binding.state,packet)
    wake(binding.state)
  }

  function rememberReceipts(s, permit, turn, inputs, draft, parts, receipts, recentRows = []) {
    // New input may stale a draft, not the fact of a real earlier delivery.
    if (!receipts.length || state !== s || !permit.scopeCurrent() ||
        !draft.refs.every(ref => permit.verify(ref, permit.frame)) ||
        !receipts.every(part => sync(stillDelivered, part.receiptId) === true)) return
    const eventAt = time()
    if (!Number.isSafeInteger(eventAt) || eventAt <= 0) return
    const inputIds = inputs.map(row => row.ticket.eventId)
    const replyIds = receipts.map(part => part.receiptId)
    const ids = [...inputIds, ...replyIds]
    if (new Set(ids).size !== ids.length || ids.some(id => historyEvent(s, id) || recentRows.some(row =>
      row.inputIds.includes(id) || row.replyIds.includes(id)))) return
    if (draft.refs.some(ref => ref.source === RUNTIME_VISUAL_SOURCE)) {
      // Keep real delivery/accounting, never offer the answer as a new near
      // pair, archive capture, bookmark, own-expression or emotion signal.
      const current = () => state === s && permit.scopeCurrent() &&
        draft.refs.every(ref => permit.verify(ref, permit.frame)) && replyIds.every(id => sync(stillDelivered, id) === true)
      if (typeof onDelivery === 'function' && current() && replyIds.every(id => !s.feedbackIds.has(id)) && s.feedbackIds.size + replyIds.length <= 256) {
        for (const id of replyIds) s.feedbackIds.add(id)
        sync(onDelivery, Object.freeze({ frame: permit.frame, target: inputs.at(-1).target, packet: inputs.at(-1).packet,
          inputs: Object.freeze(inputIds.map(eventId => Object.freeze({ eventId }))),
          receipts: Object.freeze(receipts.map(({ receiptId, at }) => Object.freeze({ receiptId, at }))), visualOnly: true, current }))
      }
      return
    }
    const events = new Map()
    const refFor = (id, direction, text) => Object.freeze({ scopeKey: s.scopeKey, source: RUNTIME_RECEIPT_SOURCE,
      id: `qq:${id}:${direction}`, rev: turn.startSeq, digest: createHash('sha256').update(text).digest('hex') })
    for (const row of inputs) {
      const { post_type, message_type, user_id, self_id, message_id, time } = row.packet
      // Only the original identity envelope and proof are retained for rechecking.
      const packet = Object.freeze({ post_type, message_type, user_id, self_id, message_id, time })
      const id = row.ticket.eventId
      events.set(id, { packet, proof: row.proof, ref: refFor(id, 'in', row.text) })
    }
    for (const part of receipts) events.set(part.receiptId, { ref: refFor(part.receiptId, 'out', part.text) })
    const delivery = receipts.length === parts.length ? 'complete' : 'partial'
    // A local legacy projection may not turn an archive/tool-derived reply into
    // plain history. Carry the provenance of every prior admitted plain pair,
    // including its dependencies, separately from the unchanged Runtime view.
    const recovered = new Set(), inherited = new Set()
    let plain = delivery === 'complete' && draft.calls === 1 && draft.reads === 0 && !draft.closing && !draft.fallback
    let archive = plain
    const archiveIds = new Set(ids), crossChecks = new Set()
    for (const ref of draft.refs) {
      if (ref.source === 'cross-conversation') {
        const check = sync(retainCrossConversation, ref)
        if (typeof check !== 'function' || sync(check) !== true) return
        crossChecks.add(check)
        archive = false // Never promote cross-scope material to a private archive.
      }
      const id = parseQqRefId(ref.id)?.[1]
      const origin = ref.source === RUNTIME_RECEIPT_SOURCE ? s.receiptHistory.find(group =>
        group.row.startSeq === ref.rev && group.events.get(id)?.ref?.digest === ref.digest && group.events.get(id)?.ref?.id === ref.id)
        : ref.source === RUNTIME_RECOVERED_SOURCE ? recentRows.find(row => row.confirmed === true && row.refs?.some(r =>
          r.source === ref.source && r.id === ref.id && r.rev === ref.rev && r.digest === ref.digest)) : null
      for (const source of (ref.source === RUNTIME_RECOVERED_SOURCE ? origin?.plainSources : origin?.recoveredIds) ?? []) recovered.add(source)
      for (const check of origin?.crossChecks ?? []) crossChecks.add(check)
      if (!origin?.plainSources) plain = false
      for (const source of origin?.plainSources ?? []) inherited.add(source)
      if (archive) {
        const dependencies = origin?.archiveSources ?? origin?.plainSources ?? sync(archiveDependencies, ref)
        if (!Array.isArray(dependencies) || dependencies.some(id => typeof id !== 'string' || !/^[1-9][0-9]{4,19}$/u.test(id))) archive = false
        else for (const id of dependencies) archiveIds.add(id)
      }
    }
    const sources = [...new Set([...inherited, ...ids])]
    const plainSources = plain && sources.length <= 256 ? Object.freeze(sources) : null
    const recoveredIds = Object.freeze([...recovered])
    const archiveSources = archive && archiveIds.size <= 256 ? Object.freeze([...archiveIds]) : null
    const group = { events, plainSources, archiveSources, recoveredIds, crossChecks: [...crossChecks], row: Object.freeze({ scopeKey: s.scopeKey, startSeq: turn.startSeq, eventAt,
      delivery,
      userText: JSON.stringify({ 当轮发言按到达顺序: inputs.map(row => row.text) }),
      deliveredText: receipts.map(part => part.text).join('\n'), replyTexts: Object.freeze(receipts.map(part => part.text)),
      inputIds: Object.freeze(inputIds),
      inputTimes: Object.freeze(inputs.map(row => row.at)),
      // Host-only transitive proof for fresh, independently verifiable state.
      // buildContext still projects just the original receipt messages.
      replyIds: Object.freeze(replyIds), refs: Object.freeze([...events.values()].map(item => item.ref)), plainSources }) }
    s.receiptHistory.push(group)
    // This is a one-shot feedback port, not a new dispatcher. The same durable
    // input claim and confirmed receipt identity drive all downstream feedback.
    if (typeof onDelivery === 'function') {
      const current = () => state === s && permit.scopeCurrent() &&
        draft.refs.every(ref => permit.verify(ref, permit.frame)) && receipts.every(part => sync(stillDelivered, part.receiptId) === true)
      if (current() && replyIds.every(id => !s.feedbackIds.has(id)) && s.feedbackIds.size + replyIds.length <= 256) {
        for (const id of replyIds) s.feedbackIds.add(id)
        sync(onDelivery, Object.freeze({ frame: permit.frame, policy: s.policy,
          target: inputs.at(-1).target, packet: inputs.at(-1).packet, delivery,
          inputs: Object.freeze(inputs.map(row => Object.freeze({ ...row.proof, text: row.text }))),
          receipts: Object.freeze([...receipts]), plainSources, archiveSources, recoveredIds, direct: draft.refs.length === 0, current }))
      }
    }
    if (s.receiptHistory.length > MAX_RECENT_TURNS) s.receiptHistory.shift()
    return delivery
  }

  function withVisual(s, permit, view, input, texts, material) {
    if (typeof readVisual !== 'function' || material.source || material.laterUnavailable ||
        material.limits?.maxCalls !== 1 || material.limits?.maxReads !== 0 || !permit.current()) return null
    const evidence = sync(readVisual, { permit, texts, quoteIds: input.flatMap(row => row.replyIds) })
    if (!evidence?.ids?.length || evidence.ids.some(id => !parseQqRefId(id) || permit.frame.eventIds.includes(id))) return null
    return sync(appendRecentVisual, { view, permit, evidence,
      bind(ref, current) { s.visual = { ref, current }; return true },
      fitsRequest: ({ messages }) => sync(material.fitsRequest, { messages, maxTokens: material.limits.outputTokens,
        routeRev: permit.frame.routeRev, signal: permit.signal }) === true })
  }

  async function drain(s) {
    if (state !== s || s.working || settings()?.key !== s.key) return
    s.working = true
    let nextWake = null
    try {
      while (state === s) {
        let batch = s.lane.pickBatch(clock())
        if (batch.kind === 'idle') break
        if (batch.kind === 'wait_quiet') { nextWake = batch.dueMs; break }
        if (batch.kind === 'wait_classification') {
          const waiting = [...s.pending.values()].find(row => !row.classified)
          const due = waiting?.ticket.arrivedMs + MAX_INGRESS_MS
          if (due > clock()) nextWake = due
          else close('classification_gap')
          break
        }
        if (batch.kind === 'barrier' || batch.kind === 'ignored_prefix') {
          if (!dropThrough(s, batch.boundary?.ticket ?? batch.throughTicket)) { close('prefix_gap'); break }
          continue
        }
        if (batch.kind === 'overflow') report('overflow', { limit: batch.limit })
        if (batch.kind !== 'batch') { close(batch.kind); break }
        let nativeWait = matchingPluginWait(s.waitReady,batch)
        s.waitReady = null
        if (!nativeWait && typeof preparePluginWait === 'function' && batch.inputThrough > s.waitedThrough) {
          const cohort = batch.members.map(member => s.pending.get(member.eventId))
          if (cohort.every(waitEligible)) {
            const window = createPluginWaitCohort(cohort,{eligible:waitEligible,text:row=>row.text,
              live:rows=>state===s&&settings()?.key===s.key&&rows.every(row=>s.pending.get(row.ticket.eventId)===row&&
                sync(stillInbound,row.packet,s.policy,row.proof)===true)})
            s.waitWindow = window
            const result = await window.prepare(preparePluginWait)
            if (s.waitWindow===window) s.waitWindow = null
            if (state !== s || settings()?.key !== s.key) break
            s.waitedThrough = s.lane.readPrefix().observedThrough
            const freshest = s.lane.pickBatch(clock())
            if (freshest.kind !== 'batch') {
              if (freshest.kind==='wait_quiet'||freshest.kind==='wait_classification') s.waitReady=result
              continue
            }
            nativeWait = matchingPluginWait(result,freshest)
            batch = freshest
          }
        }
        const turn = s.lane.begin(batch, { ...s.policy, scopeKey: s.scopeKey, inputThrough: batch.inputThrough })
        if (!turn) { close('snapshot_gap'); break }
        let contactAttempted = false
        try {
          const rows = turn.members.map(member => s.pending.get(member.eventId))
          if (rows.some(row => !row?.admitted)) { close('prefix_gap'); break }
          const anchor = rows.at(-1)
          const validity = s.validity.forTurn(turn)
          const permit = validity && issuePermit({ wired: true, plainOwner: true, ...s.policy,
            eventAt: Math.min(...rows.map(row => row.at)), eventId: anchor.ticket.eventId, lane: s.lane, turn }, validity, time)
          if (!permit) { report('cancelled', { reason: 'permit' }); continue }
          const texts = Object.freeze(rows.map(row => row.text))
          const pluginRequest = rows.some(row => row.callOnly) ? undefined : prepareAfterPluginWait(nativeWait,
            typeof preparePluginRequest === 'function' ? options => preparePluginRequest(anchor.packet, texts, options) : undefined)
          const receiptHistory = s.receiptHistory.map(group => group.row)
          let recoveredGroups = []
          if (s.policy.mode === 'owner-private' && typeof recoverRecent === 'function') {
            try { recoveredGroups = await recoverRecent({ permit, receiptHistory }) ?? [] } catch {}
            if (!permit.current() || state !== s) continue
          }
          const material = await prepare({ permit, anchor: anchor.target, texts, receiptHistory, recoveredGroups,
            hasReply: rows.some(row => row.replyIds.length > 0),
            recentInputIds: receiptHistory.flatMap(row => row.inputIds), portableGap: s.policy.portableGap,
            recallOnly: s.policy.recallCutoff !== undefined })
          if (!material || state !== s || !permit.current()) continue
          const input = rows.map(({ ticket, text, replyIds, callOnly }) => ({ eventId: ticket.eventId, seq: ticket.seq, text, replyIds,
            ...(callOnly ? { kind: 'direct_mention' } : {}) }))
          const historyAvailable = s.receiptHistory.length
          const context = { ...material, permit, batch: { ...turn, input }, receiptHistory }
          let view = buildContext(context)
          if (!view) { report('cancelled', { reason: 'view' }); continue }
          if (s.policy.mode === 'preview') {
            if (!contactMode(s)) { report('preview', { inputs: rows.length }); continue }
            const visual = withVisual(s, permit, view, input, texts, material)
            if (visual) view = visual
            if (!visual && material.replyAngle && typeof chooseAngle === 'function') try {
              const idea = await chooseAngle({ ...material.replyAngle, view, permit, complete: material.complete,
                fitsRequest: material.fitsRequest, replyTokens: material.limits.outputTokens, now: time })
              if (idea?.view) view = idea.view
            } catch {} // The same-peer answer still works if an optional angle is unavailable.
            const draft = await runTurn({ ...material, permit, view, preparePluginRequest:visual ? undefined : pluginRequest,
              allowStructuredResult:typeof dispatchStructured==='function' })
            const current = () => state === s && permit.current() && draft.kind === 'draft' && pluginDraftCurrent(draft) && draft.refs.every(ref => permit.verify(ref, permit.frame))
            if (!current()) { report('contact', { reason: draft.reason || 'context_changed', calls: draft.calls }); continue }
            const outcome = await dispatchContact({ packet: anchor.packet, target: anchor.target, permit, peers: rows.map(row => row.packet),
              draft, texts: texts.filter(text => text !== GROUP_DIRECT_MENTION), current, visualOnly: !!visual,
              onAttempt: () => { contactAttempted = true }, time })
            const receipts = outcome?.receipts || [], parts = outcome?.parts || []
            if(outcome?.kind==='structured'){
              notifyStructuredPluginDelivered(draft,receipts,()=>current()&&receipts.every(part=>sync(stillDelivered,part.receiptId)===true))
              report('contact',{inputs:rows.length,calls:draft.calls,confirmed:receipts.length,parts:parts.length,media:'structured'})
              continue
            }
            if (contactAttempted && receipts.length && parts.length === receipts.length && pluginDraftCurrent(draft) && !rows.some(row => row.callOnly)) {
              const retained = rememberReceipts(s, permit, turn, rows, draft, parts, receipts)
              if (retained === 'complete' && outcome.kind === 'text') notifyPluginDelivered(draft, receipts, parts.length,
                () => current() && receipts.every(part => sync(stillDelivered, part.receiptId) === true))
            }
            report('contact', { inputs: rows.length, calls: draft.calls, confirmed: receipts.length })
            continue
          }
          let selectedSystem = context.baseSystem, selectedRefs = context.baseRefs ?? []
          const refKey = ref => JSON.stringify([ref.source, ref.id, ref.rev, ref.digest])
          const fitsWire = candidate => sync(material.fitsRequest, { messages: candidate.messages, maxTokens: material.limits.outputTokens,
            routeRev: permit.frame.routeRev, signal: permit.signal }) === true
          // Optional context must retain every previously admitted message and
          // source. Core-persona fallback is still only the original bookmark path.
          const admitSystem = (baseSystem, refs, checkWire = false) => {
            if (typeof baseSystem !== 'string' || !baseSystem || !Array.isArray(refs)) return null
            const priorTail = view.messages.slice(1)
            const candidate = sync(buildContext, { ...context, baseSystem, baseRefs: refs })
            if (!candidate || candidate.messages.length < view.messages.length) return null
            const tail = candidate.messages.slice(-priorTail.length), actualRefs = new Set(candidate.refs.map(refKey))
            if (!priorTail.every((msg, i) => msg.role === tail[i]?.role && msg.content === tail[i]?.content) ||
                ![...view.refs, ...refs].every(ref => actualRefs.has(refKey(ref)))) return null
            if (checkWire && !fitsWire(candidate)) return null
            selectedSystem = baseSystem; selectedRefs = refs
            return candidate
          }
          const bookmark = material.laterUnavailable !== true && sync(s.bookmarks.plan, permit, input)
          if (bookmark) {
            s.activeBookmark = bookmark
            const extraRefs = bookmark.ref ? [bookmark.ref] : []
            const admit = baseSystem => typeof baseSystem === 'string' && baseSystem
              ? admitSystem(`${baseSystem}\n\n${bookmark.prompt}`, [...(context.baseRefs ?? []), ...extraRefs]) : null
            let optionalView = admit(context.baseSystem)
            if (!optionalView) {
              optionalView = admit(sync(material.bookmarkCoreSystem))
              if (optionalView && material.moduleTrace) material.moduleTrace.personaVariant = 'core_bookmark_budget'
            }
            if (optionalView) view = optionalView
            else {
              s.activeBookmark = null
              report('bookmark', { turn: turn.startSeq, state: 'not_offered', reason: 'view_not_admitted' })
            }
          }
          // P1 proposals are host-only, one-call ordinary context. Never trade
          // required history, a tool continuation or the existing bookmark for them.
          const p1Trace = material.moduleTrace?.p1
          let currentWritingFact
          if (p1Trace && Array.isArray(material.contextExtras) && !material.source && material.limits?.maxCalls === 1) {
            for (const extra of material.contextExtras.slice(0, 6)) {
              if (!permit.current() || p1Trace[extra?.key] !== 'candidate') continue
              // Some proposals only make sense if their cited near speech is already admitted.
              const value = sync(extra.read, view)
              if (!value || typeof value.text !== 'string' || !Array.isArray(value.refs)) {
                p1Trace[extra.key] = value?.reason === 'not_admitted' ? 'not_admitted' : 'unavailable'; continue
              }
              if (!value.refs.every(ref => permit.verify(ref, permit.frame))) { p1Trace[extra.key] = 'source_changed'; continue }
              if (extra.key === 'share' && value.currentWritingFact === true) {
                if (value.refs.length === 1) currentWritingFact = { text: value.text, ref: value.refs[0] }
                else p1Trace.share = 'not_admitted'
                continue
              }
              const candidate = admitSystem(`${selectedSystem}\n\n${value.text}`, [...selectedRefs, ...value.refs], true)
              if (candidate) { view = candidate; p1Trace[extra.key] = 'admitted' }
              else p1Trace[extra.key] = 'budget_or_view'
            }
          }
          // AB2 gets only the space left after the existing view and optional blocks.
          if (currentWritingFact) {
            const candidate = appendCurrentWritingFact({ view, permit, ...currentWritingFact, inputBytes: material.limits.inputBytes })
            if (!permit.current() || !permit.verify(currentWritingFact.ref, permit.frame)) p1Trace.share = 'source_changed'
            else if (candidate && fitsWire(candidate)) { view = candidate; p1Trace.share = 'admitted' }
            else p1Trace.share = 'budget_or_view'
          }
          let dialogueView
          if (s.policy.mode === 'owner-private' && !material.source && !material.laterUnavailable &&
              material.limits?.maxCalls === 1 && material.limits?.maxReads === 0) {
            const presented = presentPrivateDialogue({ view, permit, fitsRequest: fitsWire })
            if (presented) view = presented.view
            dialogueView = presented?.layout ?? 'original'
          }
          const visual = !s.activeBookmark?.invited && withVisual(s, permit, view, input, texts, material)
          if (visual) view = visual
          if (!visual && material.replyAngle && typeof chooseAngle === 'function' && s.policy.mode === 'owner-private' &&
              !s.activeBookmark?.invited && !material.source && !material.laterUnavailable &&
              material.limits?.maxCalls === 1 && material.limits?.maxReads === 0) {
            try {
              const idea = await chooseAngle({ ...material.replyAngle, view, permit, complete: material.complete,
                fitsRequest: material.fitsRequest, replyTokens: material.limits.outputTokens, now: time })
              if (idea?.view) view = idea.view
              if (idea?.calls) report('angle', { turn: turn.startSeq, status: idea.status, calls: idea.calls,
                recent: idea.recent, eventCandidate: idea.eventCandidate, eventCited: idea.eventCited, ms: idea.ms })
            } catch {} // An optional thought never replaces the original reply.
          }
          const draft = await runTurn({ ...material, permit, view, preparePluginRequest:visual ? undefined : pluginRequest,
              allowStructuredResult:typeof dispatchStructured==='function' })
          if (s.activeBookmark && draft.calls > 0) {
            sync(s.bookmarks.markAsked, s.activeBookmark)
            report('bookmark', { turn: turn.startSeq, state: s.activeBookmark.ref ? 'offered' : 'eligible' })
          }
          if (material.moduleTrace) {
            const { persona, personaVariant, styleBlocks, lifeContext, familiarity, ownVoice, reader, emotion, freshEmotion, freshWork, timeline, eventMemory, hippocampus, p1 } = material.moduleTrace
            const sources = new Set(view.refs.map(ref => ref.source))
            const opened = new Set(draft.openedSources)
            const seen = new Set((draft.refs ?? []).map(ref => ref.source))
            const used = (name, fallback) => sources.has(name) || opened.has(name) ? 'used'
              : seen.has(name) ? 'candidate_only' : fallback
            const historyRounds = new Set(view.refs.filter(ref => ref.source === RUNTIME_RECEIPT_SOURCE).map(ref => ref.rev))
            const historyUsed = historyRounds.size
            const recoveredRows = Array.isArray(material.recent) ? material.recent : []
            const recoveredUsed = recoveredRows.filter(row => row.refs?.length && row.refs.every(ref =>
              view.refs.some(current => refKey(current) === refKey(ref)))).length
            const voiceSource = ownVoice && sources.has('own-expression') ? 'work'
              : ownVoice && (recoveredUsed > 0 || s.receiptHistory.some(({ row }) => row.delivery === 'complete' && historyRounds.has(row.startSeq))) ? 'chat' : 'none'
            const p1Status = p1 && Object.fromEntries(Object.entries(p1).map(([key, value]) => [key,
              value === 'admitted' ? (draft.calls > 0 ? 'used' : 'not_sent') : value === 'candidate' ? 'not_admitted' : value]))
            report('模块', { turn: turn.startSeq, calls: draft.calls, persona, personaVariant, styleBlocks, lifeContext, familiarity, ownVoice: voiceSource, reader,
              emotion: used('emotion-snapshot', used('emotion-attention', emotion)),
              ...(freshEmotion ? { freshEmotion: opened.has('emotion-snapshot') ? 'used' : freshEmotion } : {}),
              ...(freshWork ? { freshWork: sources.has('p1-fresh-work') && draft.calls > 0 ? 'used' : (p1Status?.work || 'unavailable') } : {}), timeline: used('timeline-later', timeline),
              ...(dialogueView ? { dialogueView } : {}),
              eventMemory: used('portable-owner', eventMemory),
              hippocampus: used('hippocampus-owner', hippocampus), historyAvailable, historyUsed,
              ...(typeof recoverRecent === 'function' ? { recoveredAvailable: recoveredRows.length, recoveredUsed } : {}), ...(p1Status ? { p1: p1Status } : {}) })
          }
          report('turn', { kind: draft.kind, reason: draft.reason, inputs: rows.length, calls: draft.calls, reads: draft.reads,
            ...(s.policy.recallCutoff !== undefined ? { admission: 'post_recall_only' } : {}),
            toolName: draft.toolName, toolStatus: draft.toolStatus, protocolDetail: draft.protocolDetail, closing: draft.closing, fallback: draft.fallback })
          if (draft.kind !== 'draft' || state !== s || !permit.current()) {
            if (s.activeBookmark && draft.calls > 0) report('bookmark', { turn: turn.startSeq, state: 'not_committed', reason: 'no_valid_draft' })
            continue
          }
          const nativeResult=structuredPluginDraft(draft)
          if(nativeResult){
            if(nativeResult.source!==anchor.packet||typeof dispatchStructured!=='function')continue
            const receipts=[]
            const delivered=await sendRuntimeDraft({lane:s.lane,turn,permit,draft,parts:nativeResult.parts,confirmed,time,
              onConfirmed:part=>receipts.push(part),
              claimInputs:frame=>sync(claimInputs,frame,rows.map(row=>row.proof))===true,
              authorize:()=>sync(authorize,anchor.packet,anchor.target,s.policy),
              sendPart:async(part,onSent,index)=>{
                const receipt=await dispatchStructured(anchor.packet,nativeResult,index,{validate:onSent._pilotValidate})
                if(receipt)onSent(part,receipt)
              }})
            notifyStructuredPluginDelivered(draft,receipts,()=>state===s&&permit.scopeCurrent()&&
              receipts.every(part=>sync(stillDelivered,part.receiptId)===true))
            report('receipt',{turn:turn.startSeq,inputs:rows.length,confirmed:delivered,parts:nativeResult.parts.length,media:'structured',historyStored:'not_stored'})
            continue
          }
          const { text, choice, reason: choiceReason } = splitBookmarkReply(draft.text, s.activeBookmark)
          const parts = sync(formatParts, text, anchor.target, turn.startSeq, texts)
          const receipts = []
          const delivered = await sendRuntimeDraft({ lane: s.lane, turn, permit, draft, parts, confirmed, time,
            onConfirmed: part => receipts.push(part),
            claimInputs: frame => sync(claimInputs, frame, rows.map(row => row.proof)) === true,
            authorize: () => sync(authorize, anchor.packet, anchor.target, s.policy),
            sendPart: (text, onSent, part) => dispatch(anchor.packet, text, onSent, part) })
          const historyStored = pluginDraftCurrent(draft) ? rememberReceipts(s, permit, turn, rows, draft, parts, receipts, material.recent ?? []) : null
          if (s.activeBookmark) {
            const reason = draft.closing || draft.fallback ? 'answer_recovery'
              : historyStored !== 'complete' ? 'delivery_unconfirmed' : null
            if (reason) report('bookmark', { turn: turn.startSeq, state: 'not_committed', reason })
            else if (choiceReason) report('bookmark', { turn: turn.startSeq, state: 'choice_rejected', reason: choiceReason })
            else if (!choice) report('bookmark', { turn: turn.startSeq, state: s.activeBookmark.invited ? 'choice_missing' : 'no_choice' })
            else if (choice.action === 'none') report('bookmark', { turn: turn.startSeq, state: 'declined' })
            else {
              const decision = sync(s.bookmarks.commit, s.activeBookmark, choice, s.receiptHistory.at(-1)?.row)
              if (decision) report('bookmark', { turn: turn.startSeq, state: decision })
              else report('bookmark', { turn: turn.startSeq, state: 'choice_rejected', reason: 'commit_guard' })
            }
          }
          if (historyStored === 'complete') {
            notifyPluginDelivered(draft, receipts, parts.length,
              () => state === s && permit.scopeCurrent() && receipts.every(part => sync(stillDelivered, part.receiptId) === true))
            sync(material.onConfirmedDelivery)
          }
          report('receipt', { turn: turn.startSeq, inputs: rows.length, confirmed: delivered, parts: parts?.length ?? 0,
            historyStored: historyStored ?? (delivered > 0 ? 'not_stored' : 'none'), historyAvailable: s.receiptHistory.length })
        } finally {
          s.visual = null
          s.activeBookmark = null
          const finish = s.lane.finish(turn)
          if (state === s) {
            if (!finish) close('settlement_gap')
            // Match the lane's release decision. An unattempted superseded
            // draft leaves the independent ingress queue intact on every retry.
            else if (contactAttempted && finish.retryPrefix) dropThrough(s, turn.throughTicket)
            else if (!finish.retryPrefix) dropThrough(s, turn.throughTicket, true)
          }
        }
      }
    } catch { if (state === s) close('port_error') }
    finally {
      s.working = false
      if (retiring === s) retiring = null
      if (state === s && nextWake !== null) wake(s, nextWake)
    }
  }

  function sourceKind(packet) {
    const binding = frames.get(packet), row = binding?.row
    return binding?.state === state && row?.text != null ? (row.callOnly ? 'mention' : 'text') : null
  }

  return Object.freeze({ observe, admit, finishIngress, sourceKind, invalidate: (peer, reason = 'revoked') => close(reason, peer) })
}
