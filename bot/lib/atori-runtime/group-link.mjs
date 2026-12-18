// In-process adapter over the existing OneBot ingress/claim/send path. The
// group lane/permit only choose and read a batch; they can never dispatch QQ.
import { createHash } from 'node:crypto'
import { planAttention, rankDesk, estimatedTokens } from './adaptive-attention.mjs'
import { buildGroupThread, selectGroupAsides } from '../group-thread.mjs'
import { buildReaderPrompt, readRequest } from '../reader.mjs'
import { detectEmotion } from '../emotion-tone.mjs'
import { createTurnLane } from './turn-lane.mjs'
import { createContextValidity } from './context-validity.mjs'
import { issuePermit } from './permit.mjs'
import { appendRecentVisual, buildGroupContext, MAX_RECENT_TURNS, GROUP_DIRECT_MENTION, VISUAL_REPLY_PLACEHOLDER } from './context-view.mjs'
import { runTurn, pluginDraftCurrent, notifyPluginDelivered, structuredPluginDraft, notifyStructuredPluginDelivered } from './turn.mjs'
import { executeDecoratedReply } from '../portable-astrbot-send.mjs'
import { packRuntimeParts } from './reply-parts.mjs'
import { createPluginWaitCohort, matchingPluginWait, prepareAfterPluginWait } from './native-wait-cohort.mjs'
import { hasToolProtocolText } from './chat-completion.mjs'
import { filterPrivacyEvent } from '../../atri-pilot/portable-memory-core/privacy.mjs'

// Same checks as the group text formatter; stable labels are diagnostic only.
export function groupDraftTextCheck(text) {
  if (hasToolProtocolText(text)) return 'tool_protocol'
  if (/\[CQ:/iu.test(text)) return 'qq_control_code'
  if (/@@ATORI_/iu.test(text)) return 'internal_marker'
  if (/https?:/iu.test(text)) return 'url'
  if (/```/u.test(text)) return 'code_fence'
  return /[<>]/u.test(text) ? 'angle_bracket' : null
}

const LOG_DRAFT_CHARS = 1_200
const LOG_PUBLIC_REF = new Set(['group-public', 'group-recent'])
const LOG_DRAFT_PRIVATE = [
  /\d(?:[\s().-]*\d){4}|[\w.+-]+@[\w.-]+\.[a-z]{2,}/iu,
  /\b(?:www\.|ftp:|file:)|[a-z]:[\\/]|\\\\|(?:^|[\s"'：:])\/(?:[^/\s<>"']+\/)+[^/\s<>"']+/iu,
  /密码|口令|令牌|密钥|验证码|住址|手机号|身份证|私聊(?:的|里|原文|记录)|提示词|system[ _-]+prompt/iu,
  /<\/?(?:script|iframe|think|analysis|reasoning|function(?:_call)?|tool(?:_call)?)[\s>:]/iu,
  /\b(?:reasoning_content|chain_of_thought|authorization|bearer|password|passwd|secret|api[_ -]?key|access[_ -]?token|refresh[_ -]?token)\b|[a-z0-9_~+/-]{24,}/iu,
]
function rejectedDraftSnapshot(text, references) {
  const metadata = { draftBytes: Buffer.byteLength(text, 'utf8') }
  const withheld = reason => ({ ...metadata, draftWithheld: reason })
  if (references.some(ref => !LOG_PUBLIC_REF.has(ref.source))) return withheld('protected_context')
  // Classify sensitivity before taking an excerpt. Do not persist tool payloads
  // or copy the body of a draft with recognized secrets, addresses or paths.
  const probe = text.normalize('NFKC').replace(/\p{Cf}/gu, '')
  const check = groupDraftTextCheck(probe)
  if (check && check !== 'angle_bracket') return withheld('payload')
  try {
    if (!filterPrivacyEvent({ text: probe }) || LOG_DRAFT_PRIVATE.some(pattern => pattern.test(probe))) return withheld('sensitive_text')
  } catch { return withheld('sensitive_text') }
  const draftText = clip(text, LOG_DRAFT_CHARS)
  return { ...metadata, draftText, draftTruncated: draftText.length < text.length }
}

const WINDOW = 120_000
const CORE_GROUP_NEAR = 8
const PENDING_WINDOW = 24_000
const CALL_GAP = 8_000
const MAX_DEPS = 256
const LEGACY_DEP = 'legacy-room-projection'
const QQ = /^[1-9][0-9]{4,19}$/u
const MESSAGE = /^-?[1-9][0-9]{0,19}$/u
const id = (v, grammar = QQ) => (typeof v === 'string' || Number.isSafeInteger(v)) && grammar.test(String(v)) ? String(v) : ''
const digest = value => createHash('sha256').update(value).digest('hex')
const finiteAt = n => Number.isSafeInteger(n) && n > 0 && n <= 8_640_000_000_000_000
const clip = (s, length) => s.slice(0, length).replace(/[\uD800-\uDBFF]$/u, '')
const display = v => clip(String(v || '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim(), 32)
const PLAIN_BAD = /\[CQ:|\u0000/u

function packetSource(packet, bot, groupId, author, eventId, now, publicOnly = false) {
  const seconds = Number(packet.time), at = seconds * 1_000
  if (!Number.isSafeInteger(seconds) || !finiteAt(at) || at > now + 4_000 || now - at > WINDOW || !Array.isArray(packet.message) ||
      !packet.message.length || packet.message.length > 8) return null
  let text = '', replyId = '', publicMedia = false
  const atIds = []
  for (const [i, part] of packet.message.entries()) {
    if (part?.type === 'text' && typeof part.data?.text === 'string') text += part.data.text
    else if (part?.type === 'reply' && i === 0 && id(part.data?.id, MESSAGE)) replyId = id(part.data.id, MESSAGE)
    else if (part?.type === 'at' && (id(part.data?.qq) || part.data?.qq === 'all')) atIds.push(String(part.data.qq))
    else if (publicOnly && ['image', 'mface', 'face', 'record'].includes(part?.type)) {
      publicMedia = true
      const sticker = part.type !== 'image' || part.data?.sub_type === 1 || /^\[.{1,6}\]$/u.test(String(part.data?.summary || ''))
      text += part.type === 'record' ? '[发了一条语音，内容未读取]' : sticker ? '[发了表情，内容未读取]' : '[发了一张图，内容未读取]'
    } else return null
  }
  const callOnly = !text.trim() && !replyId && !publicMedia && atIds.length === 1 && atIds[0] === bot
  if ((!text.trim() && !callOnly) || text.length > 600 || PLAIN_BAD.test(text)) return null
  text = callOnly ? '' : text
  return Object.freeze({ bot, groupId, author, uid: author, id: eventId, msgId: eventId, at, text, digest: digest(text),
    replyId, atIds: Object.freeze(atIds), name: display(packet.sender?.card || packet.sender?.nickname),
    ...(publicMedia ? { publicMedia: true } : {}), ...(callOnly ? { callOnly: true } : {}) })
}

const asSpeech = (row, owner) => ({ 说话人: row.self ? '亚托莉' : row.name || '群成员', 说话人QQ: row.author,
  ...(owner && !row.self && row.author === owner ? { 已核验身份: '主人' } : {}),
  消息ID: row.id, 发言时间: new Date(row.at).toISOString(),
  ...(row.callOnly ? { 对话动作: '直接 @ 了亚托莉', 有正文: false } : row.publicMedia ? { 公开内容: clip(row.text, 320) } : { 原话: clip(row.text, 320) }),
  ...(row.text.length > 320 ? { 摘录: true } : {}), ...(row.replyId ? { 引用消息ID: row.replyId } : {}),
  ...(row.toUid ? { 回给QQ: row.toUid } : {}) })

// A light cue from this member's admitted speech only. These directions are
// not claims about anyone's feelings and are never added to global mood state.
export function groupReadingBlocks(texts) {
  const latest = [...texts].reverse().map(readRequest).find(row => row.mode !== 'none')
  if (latest) return [buildReaderPrompt(latest), '这是群聊，只调整这轮的回法，不多发、追问、@ 或说亲密称呼。']
  const mood = [...texts].reverse().map(text => detectEmotion('', text)).find(kind => kind !== 'neutral')
  if (mood === 'sad') return ['本轮对方原话里可能有沉重线索。先看人、语境和所说的那件事，不把词当确诊，不抢着开导，也不把旁话算到他头上。']
  if (mood === 'happy') return ['本轮对方原话里可能有轻松或高兴的线索。语境支持时再顺着接，不把段子或别人的感受当他的真实心情。']
  return []
}

export function createGroupLink({ adaptiveMode = 'off', bot, owner, groupEnabled, peerEnabled, live, prepare, canSend, format, dispatch, dispatchStructured, confirmed, reserveBatch,
  onConfirmed, memory, emotion, readVisual, recordRejectedDraft, chooseAngle, preparePluginWait, isBareSummons = text => /^(?:亚托[莉利]|阿托莉|托莉|小托)[。！!～~]*$/u.test(text), report = () => {}, now = Date.now, clock = () => performance.now(),
  setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const packets = new WeakMap(), rooms = new Map(), lanes = new Map()
  const speech = row => asSpeech(row, owner)

  function roomFor(groupId, session) {
    const old = rooms.get(groupId)
    if (old) return old.session === session ? old : null
    if (rooms.size >= 32) {
      pruneIdle()
      const idle = [...rooms.values()].find(room => !room.waiting.size && !room.missing && ![...lanes.values()].some(state => state.room === room))
      if (!idle) return null
      rooms.delete(idle.groupId)
    }
    const room = { groupId, session, waiting: new Set(), missing: 0, inboundOrder: 0, posts: new Map(), actors: new Map(), admitted: new Set(), revoked: new Map(), overflowUntil: 0 }
    rooms.set(groupId, room)
    return room
  }
  const laneKey = (room, peer) => JSON.stringify(['onebot', bot, `group:${room.groupId}`, peer])
  function idle(state) {
    return !state.active && !state.waiting && state.timer === null && state.lane.readPrefix().pendingCount === 0
  }
  function pruneIdle() {
    for (const state of lanes.values()) if (idle(state)) {
      state.near = state.near.filter(row => row.expiresAt > now())
      if (!state.near.length) retire(state)
    }
  }
  function newLane(room, peer) {
    const scopeKey = laneKey(room, peer)
    const old = lanes.get(scopeKey)
    if (old) return old
    pruneIdle()
    if (lanes.size >= 64) return null
    const identity = Object.freeze({ account: 'onebot', bot, groupId: room.groupId, peer, scope: `group:qq.v1.${bot}.${room.groupId}.${peer}` })
    const state = { scopeKey, room, identity, lane: createTurnLane(scopeKey, { groupPreview: true }), entries: new Map(), near: [], timer: null,
      active: null, budget: null, waiting: null, waitedThrough: 0, waitReady: null }
    lanes.set(scopeKey, state)
    return state
  }
  const roomLive = room => rooms.get(room.groupId) === room && live(room.session) && groupEnabled(room.groupId)
  const scopeLive = state => lanes.get(state.scopeKey) === state && roomLive(state.room) && peerEnabled(state.room.groupId, state.identity.peer)
  const recalled = (room, eventId, author) => {
    const tomb = room.revoked.get(eventId)
    return !!tomb && tomb.until > now() && (!tomb.author || !author || tomb.author === author)
  }
  const safeIds = (room, ids) => room.overflowUntil <= now() && [...ids].every(eventId => !recalled(room, eventId, room.actors.get(eventId)))

  function arm(state, delay = 0) {
    if (lanes.get(state.scopeKey) !== state || state.active || state.waiting) return
    if (state.timer !== null) clearTimer(state.timer)
    state.timer = setTimer(() => { state.timer = null; void drain(state) }, delay)
    state.timer?.unref?.()
  }
  function retire(state) {
    state.lane.invalidate()
    state.active?.controller.abort('scope_invalidated')
    state.waiting?.controller.abort('scope_invalidated')
    state.waitReady = null
    if (state.timer !== null) clearTimer(state.timer)
    state.budget?.release()
    state.budget = null
    state.entries.clear()
    state.near.length = 0
    if (lanes.get(state.scopeKey) === state) lanes.delete(state.scopeKey)
  }
  function reset() {
    for (const state of lanes.values()) retire(state)
    rooms.clear()
  }

  // Called synchronously on the verified socket, before old group queuing.
  // This observes arrivals, not replies, and performs no I/O or lookup.
  function observe(packet, session) {
    const groupId = id(packet.group_id), author = id(packet.user_id), eventId = id(packet.message_id, MESSAGE)
    if (packet.post_type !== 'message' || packet.message_type !== 'group' || id(packet.self_id) !== bot || !live(session) ||
        !groupId || !author || author === bot || !eventId || !groupEnabled(groupId) ||
        (packet.sender?.user_id != null && id(packet.sender.user_id) !== author)) return
    const room = roomFor(groupId, session)
    if (!room) return
    const source = packetSource(packet, bot, groupId, author, eventId, now())
    const info = { room, source, eventId, author, arrived: clock(), order: ++room.inboundOrder,
      state: null, ticket: null, epochBefore: null, legacy: false, admitted: false }
    packets.set(packet, info)
    if (!room.actors.has(eventId)) {
      room.actors.set(eventId, author)
      if (room.actors.size > 128) room.actors.delete(room.actors.keys().next().value)
    } else if (room.actors.get(eventId) !== author) room.actors.set(eventId, null) // ambiguous IDs cannot supply author evidence
    if (room.waiting.size >= 256) {
      info.missing = true
      room.missing++
      for (const state of lanes.values()) if (state.room === room) retire(state)
      return
    }
    room.waiting.add(info)
    const activeLane = lanes.get(laneKey(room, author))
    if (activeLane && peerEnabled(groupId, author)) track(info, activeLane)
  }
  function track(info, state) {
    if ((info.state === state && info.ticket) || info.room.missing || !safeIds(info.room, [info.eventId])) return
    info.state = null; info.ticket = null
    const arrival = state.lane.observe(info.eventId, info.arrived)
    if (arrival.status === 'accepted') { info.state = state; info.ticket = arrival.ticket }
    else if (arrival.status !== 'duplicate') retire(state)
  }

  function publish(room, source) {
    if (!safeIds(room, [source.id])) return
    const prior = room.posts.get(source.id)
    if (prior) {
      // An ambiguous same-room ID cannot stand for either speaker's evidence.
      if (prior.author !== source.author || prior.digest !== source.digest || prior.at !== source.at || prior.replyId !== source.replyId) revoke(room, source.id)
      return
    }
    room.posts.set(source.id, source)
    if (room.posts.size > 64) room.posts.delete(room.posts.keys().next().value)
  }
  function notePublic(packet, epochBefore) {
    const info = packets.get(packet)
    if (!info || !roomLive(info.room)) return
    info.epochBefore = epochBefore
    const publicSource = info.source ?? packetSource(packet, bot, info.room.groupId, info.author, info.eventId, now(), true)
    if (publicSource && publicSource.at >= info.room.session.since) {
      publish(info.room, publicSource)
      info.publicSource = publicSource
    }
  }
  function noteLegacy(packet) {
    const info = packets.get(packet)
    if (info) info.legacy = true
  }
  function packetRecalled(packet) {
    const info = packets.get(packet)
    return !!info && id(packet.self_id) === bot && id(packet.group_id) === info.room.groupId &&
      id(packet.user_id) === info.author && id(packet.message_id, MESSAGE) === info.eventId && recalled(info.room, info.eventId, info.author)
  }
  const waitEligible = row => !!row?.source && !row.source.callOnly && !row.source.replyId && !/^[\/#]/u.test(row.source.text.trim())
  function refreshWaiting(state,packet){
    if(!state.waiting)return
    const prefix=state.lane.readPrefix().entries, boundary=prefix.find(row=>row.disposition==='barrier'||row.disposition==='cut')
    state.waiting.refresh(prefix.filter(row=>row.disposition==='chat').map(row=>state.entries.get(row.eventId)),!!boundary,
      boundary?.disposition==='barrier'&&boundary.eventId===String(packet?.message_id)?packet:undefined)
  }
  function finishIngress(packet) {
    const info = packets.get(packet)
    if (!info) return
    info.room.waiting.delete(info)
    if (info.missing) { info.missing = false; info.room.missing-- }
    const decision = packet._groupReaderDecision
    const away = !info.admitted && decision?.recipient === 'other'
    if (away && info.publicSource && info.room.posts.get(info.eventId) === info.publicSource) {
      info.room.posts.set(info.eventId, Object.freeze({ ...info.publicSource, recipientOther: true }))
    }
    if (!info.ticket || !scopeLive(info.state)) return
    if (!info.admitted && packetRecalled(packet)) info.state.lane.classify(info.ticket, 'ignore')
    else if (!info.admitted) {
      const barrier = info.legacy || !info.source || info.source.atIds.some(uid => uid !== bot) ||
        (info.source.replyId && decision?.recipient !== 'bot')
      info.state.lane.classify(info.ticket, away && !!info.source && !info.legacy ? 'cut' : barrier ? 'barrier' : 'ignore')
    }
    refreshWaiting(info.state,packet)
    arm(info.state)
  }

  // `route` is created only in the original replyFlow after the original
  // trigger, claim, person-limit and mute decisions. Observation isn't a claim.
  function admit(packet, target, authorize) {
    const info = packets.get(packet)
    const source = info?.source, targetText = String(target?.text || '').trim()
    if (!source || info.epochBefore == null || !roomLive(info.room) || info.room.missing || !peerEnabled(source.groupId, source.author) ||
        source.at < info.room.session.since || !safeIds(info.room, [source.id, source.replyId]) ||
        source.atIds.length > 1 || source.atIds.some(uid => uid !== bot) ||
        id(target?.uid) !== source.author || id(target?.gid) !== source.groupId || id(target?.msgId, MESSAGE) !== source.id ||
        (source.callOnly ? !!targetText && !(target?.calledOnly && targetText === '[只@了我，什么都没说]') : source.text.trim() !== targetText)) return false
    if (info.admitted) return true
    const seenKey = `${source.author}:${source.id}`
    if (info.room.admitted.has(seenKey)) return false
    const route = authorize(source, info.room.session)
    if (!route || route.current() !== true) return false
    let state = lanes.get(laneKey(info.room, info.author)), created = false
    if (!state) {
      state = newLane(info.room, info.author)
      if (!state) return false
      created = true
      for (const pending of info.room.waiting) if (pending.author === info.author && pending.arrived >= info.arrived) track(pending, state)
    }
    if (!info.ticket || info.state !== state || !scopeLive(state)) return false
    const budget = state.budget ?? reserveBatch?.()
    if (reserveBatch && !budget) { if (created) retire(state); return false }
    if (!state.lane.classify(info.ticket, 'chat', Buffer.byteLength(source.callOnly ? GROUP_DIRECT_MENTION : source.text))) {
      if (budget !== state.budget) budget?.release()
      return false
    }
    state.budget = budget
    state.entries.set(source.id, { packet, target, source, route, order: info.order, epochBefore: info.epochBefore })
    info.room.admitted.add(seenKey)
    if (info.room.admitted.size > 512) info.room.admitted.delete(info.room.admitted.values().next().value)
    info.admitted = true
    refreshWaiting(state)
    arm(state)
    return true
  }
  const proven = (room, entry) => entry.route.current() === true && safeIds(room, [entry.source.id, entry.source.replyId, ...entry.route.evidenceIds])
  function pendingAddress(packet) {
    const info = packets.get(packet), state = info?.state
    if (!info?.ticket || !info.source || !state || !scopeLive(state) || info.source.replyId || info.source.atIds.length) return null
    const prefix = state.lane.readPrefix().entries.filter(row => row.seq < info.ticket.seq)
    let contiguous = !state.active?.attempted, nextOrder = info.order, nextAt = info.arrived
    for (const row of [...prefix].reverse()) {
      if (row.disposition === 'barrier' || row.disposition === 'cut') return null
      if (row.disposition !== 'chat') { contiguous = false; continue }
      const prior = state.entries.get(row.eventId)
      contiguous &&= !!prior && prior.order === nextOrder - 1 && nextAt - row.arrivedMs >= 0 && nextAt - row.arrivedMs <= CALL_GAP
      nextOrder = prior?.order; nextAt = row.arrivedMs
      if (prior?.route.reason === '补话') continue
      const current = () => scopeLive(state) && !!prior && proven(info.room, prior) && safeIds(info.room, [info.eventId]) &&
        info.arrived >= row.arrivedMs && info.arrived - row.arrivedMs <= PENDING_WINDOW
      return current() ? Object.freeze({ kind: 'pending_followup', sourceMsgId: row.eventId,
        uninterruptedCall: contiguous && prior.route.directAddress === true, current }) : null
    }
    return null
  }
  // A bare, already admitted summons can hand its still-unsent place to the
  // very next media packet. It never consumes another text request, a draft in
  // progress, or a receipt. The host separately verifies the media packet.
  function pendingImageCall(packet) {
    const info = packets.get(packet), state = info?.state
    if (!info?.ticket || info.source || !state || state.active || !scopeLive(state) || !Array.isArray(packet.message) ||
        !packet.message.some(part => part?.type === 'image' || part?.type === 'mface') ||
        !packet.message.every(part => part?.type === 'image' || part?.type === 'mface' ||
          (part?.type === 'text' && typeof part.data?.text === 'string' && !part.data.text.trim()))) return null
    const prefix = state.lane.readPrefix().entries.filter(row => row.seq < info.ticket.seq)
    const chats = prefix.filter(row => row.disposition === 'chat')
    if (chats.length !== 1 || prefix.some(row => row.disposition === 'barrier' || row.disposition === 'cut')) return null
    const ticket = chats[0].ticket, opening = state.entries.get(chats[0].eventId), room = info.room
    if (!opening?.route.directAddress || opening.source.replyId || opening.order + 1 !== info.order ||
        !(opening.source.callOnly || isBareSummons(opening.source.text.trim())) ||
        info.arrived < chats[0].arrivedMs || info.arrived - chats[0].arrivedMs > CALL_GAP) return null
    let taken = false
    const current = () => roomLive(room) && peerEnabled(room.groupId, info.author) && room.actors.get(info.eventId) === info.author &&
      safeIds(room, [info.eventId]) && proven(room, opening) && (taken ||
        (scopeLive(state) && !state.active && state.entries.get(opening.source.id) === opening))
    const take = () => {
      if (!current()) return false
      if (!taken) {
        if (!dispose(state, ticket)) return false
        taken = true
      }
      return current()
    }
    return current() ? Object.freeze({ sourceId: opening.source.id, kind: opening.source.callOnly ? 'mention' : 'name', current, take }) : null
  }
  const dispose = (state, ticket) => {
    if (!state.lane.releaseThrough(ticket)) return false
    sweepEntries(state)
    return true
  }
  function sweepEntries(state) {
    const pending = new Set(state.lane.readPrefix().entries.filter(e => e.disposition === 'chat').map(e => e.eventId))
    // Admitted entries always belong to the originally serialized classified
    // prefix. Never populate from a packet that missed admission.
    for (const key of state.entries.keys()) if (!pending.has(key)) state.entries.delete(key)
    if (!state.entries.size && state.budget) { state.budget.release(); state.budget = null }
  }

  function revoke(room, eventId, author = '') {
    const until = now() + WINDOW + 4_000
    for (const [key, tomb] of room.revoked) if (tomb.until <= now()) room.revoked.delete(key)
    const prior = room.revoked.get(eventId)
    if (room.revoked.size >= 512 && !prior) room.overflowUntil = until
    else room.revoked.set(eventId, { until, author: !prior || prior.author === author ? author : '' })
    for (const [key, row] of room.posts) if (key === eventId || row.deps?.includes(eventId) || row.deps?.includes(LEGACY_DEP)) room.posts.delete(key)
    for (const state of lanes.values()) if (state.room === room) {
      state.near = state.near.filter(row => !row.deps.includes(eventId) && !row.deps.includes(LEGACY_DEP))
      if (state.active?.deps.has(eventId) || state.active?.deps.has(LEGACY_DEP) || room.overflowUntil > now()) state.active?.controller.abort('source_recalled')
      if (state.waiting?.deps.has(eventId) || room.overflowUntil > now()) state.waiting?.controller.abort('source_recalled')
      arm(state)
    }
  }
  function sourceAuthor({ groupId, id: eventId }, session) {
    const room = rooms.get(groupId)
    if (!room || room.session !== session) return null
    return room.posts.get(eventId)?.author || room.actors.get(eventId) || null
  }
  function notice({ groupId, author, id: eventId }, session, trackGroup = false) {
    if (!live(session) || !id(groupId) || !id(author) || !id(eventId, MESSAGE)) return false
    const room = trackGroup ? roomFor(groupId, session) : rooms.get(groupId)
    if (room?.session !== session) return false
    const known = room.posts.get(eventId)?.author || room.actors.get(eventId)
    if (known && known !== author) return false
    revoke(room, eventId, author)
    return true
  }

  function replyProof(room, peer, eventId, replyTo, text, receipt) {
    const at = now()
    if (!id(eventId) || !peer || !finiteAt(at) || typeof text !== 'string' || !text.trim() || text.length > 600 || PLAIN_BAD.test(text)) return null
    return Object.freeze({ bot, groupId: room.groupId, author: bot, uid: bot, peer, toUid: peer, id: eventId, msgId: eventId,
      at, text, digest: digest(text), receipt, self: true, replyId: replyTo })
  }
  // Other original text sends can be quoted with their original speaker. They
  // are public prompt material, never this participant's independent memory.
  function noteLegacyDelivery(packet, text, receipt, transientVisual = false) {
    const info = packets.get(packet)
    if (!info || !roomLive(info.room) || !safeIds(info.room, [info.eventId])) return
    const proof = replyProof(info.room, info.author, confirmed(receipt), info.eventId, transientVisual ? VISUAL_REPLY_PLACEHOLDER : text, receipt)
    if (proof) publish(info.room, Object.freeze({ ...proof, deps: [info.eventId, LEGACY_DEP], ...(transientVisual ? { publicMedia: true } : {}) }))
  }

  async function drain(state) {
    if (state.active || state.waiting) return
    try {
      if (!scopeLive(state)) { retire(state); return }
      let picked = state.lane.pickBatch(clock())
      if (picked.kind === 'wait_quiet') { arm(state, Math.max(1, picked.dueMs - clock())); return }
      if (picked.kind === 'wait_classification') return
      if (picked.kind === 'idle') { pruneIdle(); return }
      if (picked.kind === 'barrier' || picked.kind === 'ignored_prefix') {
        dispose(state, picked.boundary?.ticket ?? picked.throughTicket)
        arm(state)
        return
      }
      if (picked.kind !== 'batch') { retire(state); return }
      const room = state.room
      let entries = picked.members.map(item => state.entries.get(item.eventId)), anchor = entries.at(-1)
      const originals = (rows=entries) => scopeLive(state) && rows.every((entry, i) => entry && state.entries.get(entry.source.id)===entry && proven(room, entry) &&
        (i === 0 || entry.epochBefore === rows[i - 1].route.epoch))
      // A proven address cut seals the earlier prefix instead of letting a
      // newer speaker-switch epoch reinterpret it. All original per-message
      // authority, source and send checks still run for that prefix.
      const epochCurrent = () => !!picked.cutThrough || anchor.route.epochCurrent()
      const chain = () => originals() && epochCurrent()
      if (!chain() || !canSend(anchor, entries)) { dispose(state, picked.throughTicket); arm(state); return }
      let nativeWait = matchingPluginWait(state.waitReady,picked)
      state.waitReady = null
      if (!nativeWait && typeof preparePluginWait === 'function' && !picked.cutThrough && picked.inputThrough > state.waitedThrough && entries.every(waitEligible)) {
        const window = createPluginWaitCohort(entries,{eligible:waitEligible,text:entry=>entry.source.text,
          dependencies:({source,route})=>[source.id,...route.evidenceIds],
          live:rows=>originals(rows)&&rows.at(-1).route.epochCurrent()&&canSend(rows.at(-1),rows)})
        state.waiting = window
        const result = await window.prepare(preparePluginWait)
        if (state.waiting === window) state.waiting = null
        if (!scopeLive(state)) return
        state.waitedThrough = state.lane.readPrefix().observedThrough
        const fresh=state.lane.pickBatch(clock())
        if (fresh.kind!=='batch') {
          if(fresh.kind==='wait_quiet'||fresh.kind==='wait_classification')state.waitReady=result
          arm(state)
          return
        }
        picked=fresh;entries=picked.members.map(row=>state.entries.get(row.eventId));anchor=entries.at(-1)
        if (!chain() || !canSend(anchor,entries)) { dispose(state,picked.throughTicket);arm(state);return }
        nativeWait=matchingPluginWait(result,picked)
      }
      if (nativeWait?.stopped) {
        report({ reason: 'plugin_stopped', phase: 'waiting', calls: 0 }); dispose(state,picked.throughTicket);arm(state);return
      }
      if (reserveBatch && !state.budget) {
        // The lane may be retrying only its still-unsent prefix after a
        // cancellation. A second request still needs its own unused slot.
        state.budget = reserveBatch()
        if (!state.budget) { report({ reason: 'budget_exhausted', calls: 0 }); dispose(state, picked.throughTicket); arm(state); return }
      }
      const turn = state.lane.begin(picked, { scopeKey: state.scopeKey, inputThrough: picked.inputThrough, routeRev: 1,
        epoch: anchor.route.epoch, authGen: 0, revocationRev: 0, projectionRev: 0 })
      if (!turn) { retire(state); return }
      const controller = new AbortController(), direct = entries.map(entry => entry.source)
      const directIds = new Set(direct.map(row => row.id))
      const deps = new Set(entries.flatMap(({ source, route }) => [source.id, source.replyId, ...route.evidenceIds].filter(Boolean)))
      const sourceRows = new Map()
      state.active = { controller, deps, attempted: false }
      let sealed = false
      try {
        const valid = () => originals() && !controller.signal.aborted && safeIds(room, deps)
        const validity = createContextValidity({ lane: state.lane, now,
          readLive: (scopeKey, inputThrough) => valid() && epochCurrent() ? { ...turn, scopeKey, inputThrough, consent: true, mode: 'preview' } : null,
          readEvent: (scopeKey, eventId) => directIds.has(eventId) && safeIds(room, [eventId]) ? { scopeKey, eventId, state: 'current' } : null,
          readSource: (_scope, type, key) => {
            const row = sourceRows.get(key)
            return row?.source === type && row.current() === true ? row : null
          }, readFieldHead: () => null })
        const permit = issuePermit({ ...state.identity, ...turn, lane: state.lane, turn, mode: 'preview', plainScoped: true, wired: true,
          eventId: anchor.source.id, eventAt: Math.min(...direct.map(row => row.at)), signal: controller.signal }, validity.forTurn(turn), now)
        if (!permit) return
        const texts = direct.map(row => row.text), hasMention = direct.some(row => row.callOnly)
        const spoken = texts.some(text => text.trim())
        const opts = prepare(anchor, texts, entries)
        if (!opts) return
        const canChooseAngle = spoken && opts.replyAngle && typeof chooseAngle === 'function' && texts.every(text => readRequest(text).mode === 'none')
        const attention = adaptiveMode === 'off' ? null : planAttention({ texts, replyIds: direct.map(r => r.replyId) })
        let retained
        try {
          if (!hasMention) retained = await memory?.open(state.identity, { before: permit.frame.eventAt, exclude: [...directIds], query: attention?.query || texts.join('\n'),
            readHistory: attention?.lookup ?? true,
            isCurrent: permit.current, isExchangeCurrent: valid })
        } catch {}
        if (!permit.current()) return
        const materials = []
        const add = (source, value, ids, current, receiptCurrent = current, extraNear = false, sdkTextPair = false) => {
          if (materials.length >= 24 || !safeIds(room, ids)) return false
          const key = `group-ref:${materials.length}`
          const ref = Object.freeze({ scopeKey: state.scopeKey, source, id: key, rev: turn.startSeq, digest: digest(JSON.stringify(value)) })
          sourceRows.set(key, { ...ref, state: 'current', current: () => valid() && safeIds(room, ids) && current() })
          materials.push({ value, refs: [ref], ids, receiptCurrent, extraNear, sdkTextPair })
          return true
        }
        const quotes = new Set(direct.map(r => r.replyId).filter(Boolean))
        const posts = [...room.posts.values()]
        const anchorIndex = posts.findIndex(row => row.id === anchor.source.id)
        // Snapshot the room up to the last admitted input, not up to model completion.
        const snapshotAt = now()
        const items = posts.slice(0, anchorIndex + 1).filter(row =>
          row.at <= snapshotAt && snapshotAt - row.at <= WINDOW && safeIds(room, row.deps || []))
        const byId = new Map(items.map(row => [row.id, row]))
        for (const original of [...quotes]) {
          let row = byId.get(original)
          for (let depth = 0; row && depth < 3 && row.replyId; depth++) {
            quotes.add(row.replyId)
            row = byId.get(row.replyId)
          }
        }
        const selected = new Map()
        const thread = buildGroupThread({ items: items.filter(row => !row.recipientOther), target: anchor.source, selfId: bot, max: 8 })
        for (const row of thread) if (!directIds.has(row.id)) selected.set(row.id, '同群原串')
        for (const row of selectGroupAsides({ items, thread, target: anchor.source, selfId: bot })) selected.set(row.id, '同群旁话')
        for (const entry of entries) for (const key of entry.route.topicIds || []) {
          if (byId.has(key) && !directIds.has(key)) selected.set(key, '同话题已确认原串')
        }
        for (const key of quotes) if (byId.has(key) && !directIds.has(key)) selected.set(key, '同群引用原文')
        const shown = new Set(directIds)
        const near = state.near = state.near.filter(row => row.expiresAt > snapshotAt && safeIds(room, row.deps))
        // Snapshot age once. A selected near row may age out during this turn,
        // but only its active permit can still use it. The live row and its
        // source IDs must stay valid; later turns still use the original expiry.
        const nearBound = row => {
          const at = now()
          return state.near.includes(row) && (at < row.expiresAt ||
            (state.active?.controller === controller && at < permit.frame.expiresAt))
        }
        // Exact quotes and shared room chronology are independent of the
        // target's own lane and longer-term, per-person references.
        const addPost = (key, kind) => {
          const row = byId.get(key)
          if (!row || shown.has(key)) return
          add('group-public', { 类别: kind, ...speech(row) }, [row.id, ...row.deps || [], ...(row.replyId ? [row.replyId] : [])],
            () => room.posts.get(key) === row)
          shown.add(key)
        }
        for (const [key, kind] of selected) if (kind === '同群引用原文' || kind === '同话题已确认原串') addPost(key, kind)
        const publicWindow = items.filter(row => !row.recipientOther && !directIds.has(row.id)).slice(-10)
        for (const row of publicWindow) {
          // Preserve existing same-person near pairs as pairs; last confirmed
          // exchanges with other people must still be visible on a handoff.
          if (near.some(pair => pair.replies.some(reply => reply.id === row.id) || pair.inputs.some(input => input.id === row.id))) continue
          addPost(row.id, selected.get(row.id) || '同群公开上文')
        }
        if (emotion?.inject() === true && texts.every(text => readRequest(text).mode === 'none')) {
          const previous = near.at(-1)
          // No later source and no fallback to a stale or different member's cue.
          if (previous?.attention && previous.replies.at(-1).at < permit.frame.eventAt) {
            add('group-emotion', { 类别: '同群情绪影子', 参考: previous.attention }, previous.deps,
              () => emotion.inject() === true && nearBound(previous))
          }
        }
        const addNear = (row, extraNear = false) => {
          const speechRows = [...row.inputs, ...row.replies]
          if (speechRows.some(r => shown.has(r.id))) return false
          const replies = row.replies.map(speech)
          const ok = add('group-recent', { 类别: extraNear ? '同对象较早已确认近话' : '同对象已确认近话',
            对方原话: row.inputs.map(speech), 亚托莉已实发: replies.length === 1 ? replies[0] : replies,
            ...(row.partial ? { 完整回复未确认: true } : {}) }, row.deps,
            () => nearBound(row), undefined, extraNear, row.sdkTextPair === true)
          if (ok) for (const r of speechRows) shown.add(r.id)
          return ok
        }
        // Reserve space for named public speech and quotes before ranking this
        // participant's own pairs. Never draw from another member's lane.
        let desk
        if (attention) {
          desk = new Set()
          let count = shown.size - directIds.size, cost = 0
          const candidates = near.slice(canChooseAngle ? -MAX_RECENT_TURNS : -CORE_GROUP_NEAR)
          for (const item of rankDesk(attention, candidates.map(row => ({
            row, inputs: row.inputs.map(r => r.text), answers: row.replies.map(r => r.text),
            ids: [...row.inputs, ...row.replies].map(r => r.id),
          })))) {
            if (item.ids.some(id => shown.has(id))) continue
            const size = estimatedTokens([...item.inputs, ...item.answers].join('\n')) + 40 * item.count
            if (cost + size > 3200 || desk.size && count + item.count > attention.messageTarget) continue
            desk.add(item.row)
            count += item.count
            cost += size
          }
        }
        for (const row of near.slice(-CORE_GROUP_NEAR)) if (!desk || desk.has(row)) addNear(row)
        for (const [key, kind] of selected) addPost(key, kind)
        const visible = attention ? near.flatMap(row => row.inputs.map(r => r.text)) : []
        if ((!attention || attention.lookup) && retained?.current() === true) for (const row of retained.rows.slice(0, 4)) {
          if (attention && !attention.accepts(row.text, visible)) continue
          if (!['group-portable', 'group-hippocampus'].includes(row.source) || row.bot !== bot || row.groupId !== room.groupId ||
              row.author !== state.identity.peer || !id(row.eventId, MESSAGE) || !finiteAt(row.at) || row.at >= permit.frame.eventAt ||
              typeof row.text !== 'string' || !row.text.trim() || shown.has(row.eventId) || directIds.has(row.eventId)) continue
          add(row.source, { 类别: row.source === 'group-portable' ? '经授权的同群事件记忆' : '经授权的同群海马体回忆',
            ...speech({ ...row, id: row.eventId }) }, [row.eventId, ...row.sourceEventIds || [], ...row.replyIds || []],
            retained.current, retained.receiptCurrent ?? retained.current)
          shown.add(row.eventId)
          if (attention) break
        }
        if (canChooseAngle && near.length > CORE_GROUP_NEAR) {
          // Do not squeeze an existing quote, archive, cue or send dependency
          // for the wider view. If it will not fit, keep the original view.
          const reservedIds = new Set([...deps, ...materials.flatMap(row => row.ids)])
          for (const row of near.slice(-MAX_RECENT_TURNS, -CORE_GROUP_NEAR).reverse()) {
            if (desk && !desk.has(row)) continue
            const additionalIds = row.deps.filter(id => !reservedIds.has(id))
            if (reservedIds.size + additionalIds.length >= MAX_DEPS) continue
            if (addNear(row, true)) for (const id of additionalIds) reservedIds.add(id)
          }
        }
        const context = buildGroupContext({ permit, baseSystem: opts.baseSystem,
          batch: { ...permit.frame, input: direct.map((row, i) => ({ eventId: row.id, seq: picked.members[i].seq,
            text: row.callOnly ? GROUP_DIRECT_MENTION : row.text, ...(row.callOnly ? { kind: 'direct_mention' } : {}), replyId: row.replyId })) },
          inputBytes: opts.inputBytes, materials })
        if (!context) return
        for (const item of context.used) for (const key of item.ids) deps.add(key)
        if (deps.size > MAX_DEPS) return
        const reserveCall = reserveBatch ? () => {
          if (state.budget?.consume() !== true) return false
          state.budget = null
          return true
        } : opts.reserveCall
        let view = context.view, visual = null
        if (spoken && typeof readVisual === 'function') try {
          const candidate = readVisual({ identity: state.identity, session: room.session, before: permit.frame.eventAt,
            texts, quoteIds: direct.map(row => row.replyId).filter(Boolean) })
          const ids = candidate?.ids
          if (ids?.length && ids.every(key => id(key, MESSAGE) && !directIds.has(key)) && safeIds(room, ids) &&
              new Set([...deps, ...ids]).size <= MAX_DEPS) {
            const bound = appendRecentVisual({ view, permit, evidence: candidate,
              bind: (ref, current) => { sourceRows.set(ref.id, { ...ref, state: 'current', current: () => valid() && safeIds(room, ids) && current() }); return true },
              fitsRequest: ({ messages }) => opts.fitsRequest({ messages, maxTokens: opts.outputTokens, routeRev: permit.frame.routeRev, signal: permit.signal }) })
            if (bound) { view = bound; visual = candidate; for (const key of ids) deps.add(key) }
          }
        } catch {} // Optional evidence cannot displace a valid ordinary context.
        if (canChooseAngle && !visual) {
          try {
            const idea = await chooseAngle({ relationship: opts.replyAngle.relationship, view, permit, complete: opts.complete,
              fitsRequest: opts.fitsRequest, replyTokens: opts.outputTokens, now })
            if (idea?.view) view = idea.view
            if (idea?.calls) report({ outcome: 'reply_angle', status: idea.status, calls: idea.calls, recent: idea.recent,
              recentTurns: idea.recentTurns, eventCandidate: idea.eventCandidate, eventCited: idea.eventCited, ms: idea.ms })
          } catch {} // The optional angle has no send or memory authority.
        }
        const effectTools = Array.isArray(opts.effectTools) && opts.effectTools.length ? opts.effectTools : []
        const effectInvoke = typeof opts.effectInvoke === 'function' ? opts.effectInvoke : null
        const draft = await runTurn({ permit, view, complete: opts.complete, fitsRequest: opts.fitsRequest,
          // An advisory wait stop may already have invoked request callbacks.
          // Continue the one original draft, not a second SDK request.
          preparePluginRequest:visual || nativeWait?.advisoryStop || direct.some(row => row.callOnly) ? undefined : prepareAfterPluginWait(nativeWait, opts.preparePluginRequest),
           allowStructuredResult:typeof dispatchStructured==='function',
          ...(effectTools.length && effectInvoke ? { effectTools, effectInvoke } : {}),
          reserveCall, reserveReplyToolCall:reserveBatch ? () => reserveBatch()?.consume() === true : reserveCall,
           limits: { outputTokens: opts.outputTokens, maxCalls: effectTools.length && effectInvoke ? 2 : 1, maxReads: 0 } })
        if (draft.kind !== 'draft') { report({ reason: draft.reason, calls: draft.calls }); return }
        const current = () => permit.current() && pluginDraftCurrent(draft) && draft.refs.every(ref => permit.verify(ref, permit.frame))
        const typed=structuredPluginDraft(draft)
        if(typed){
          if(typed.source!==anchor.packet||typeof dispatchStructured!=='function')return
          const mayStart=index=>current()&&canSend(anchor,entries,index>0)
          const receipts=await executeDecoratedReply(typed,{current:mayStart,
            transmit:(_part,index)=>dispatchStructured(anchor.packet,typed,index,{groupRuntime:true,
              countIt:entries.some(entry=>entry.route.countIt),validate:()=>mayStart(index),onAttempt:()=>{sealed=true;state.active.attempted=true}}),now})
          const retained=()=>current()&&receipts.every(row=>safeIds(room,[row.receiptId]))&&context.used.every(row=>row.receiptCurrent()===true)
          if(receipts.length&&retained())onConfirmed(anchor,entries,{id:receipts[0].receiptId,at:receipts[0].at},
            true,!!turn.cutThrough,'structured',[...deps,...receipts.map(row=>row.receiptId)])
          notifyStructuredPluginDelivered(draft,receipts,retained)
          report({calls:draft.calls,confirmed:receipts.length?1:0,members:entries.length,parts:typed.parts.length,
            confirmedParts:receipts.length,delivery:receipts.length===typed.parts.length?'complete':receipts.length?'partial':'unconfirmed',media:'structured'})
          return
        }
        const rendered = format(draft.text, texts)
        const rawParts = Array.isArray(rendered?.parts) ? [...rendered.parts] : rendered?.text ? [rendered.text] : []
        // Use the owner's transport packing, not a separate conversational limit.
        const parts = packRuntimeParts(rawParts)
        const partError = !parts.length ? (rawParts.length ? 'transport_format' : 'empty') : null
        if (!rendered?.text || partError) {
          const rejection = { reason: 'output_rejected', detail: rendered?.detail ?? partError ?? 'empty', check: rendered?.check, calls: draft.calls }
          report(rejection)
          if (typeof recordRejectedDraft === 'function') try {
            if (current()) recordRejectedDraft({ scope: 'group-text', stage: 'pre_send', ...rejection, sendAttempted: false,
              group: room.groupId, event: anchor.source.id, members: entries.length,
              ...rejectedDraftSnapshot(draft.text, draft.refs) })
          } catch {} // A diagnostic write must never affect other turns or delivery.
          return
        }
        const directOnly = !context.used.length && [...deps].every(key => directIds.has(key))
        const received = []
        let open = true, textStarted = false
        const contextRetained = () => valid() && pluginDraftCurrent(draft) && (!visual || visual.current()) && context.used.every(item => item.receiptCurrent() === true)
        const textComplete = () => received.length === parts.length && received.every(row => row.kind === 'text')

        // Each bubble borrows a fresh, single-use capability. Only this
        // already admitted turn may request the next one after a real echo.
        const forPart = index => {
          let claimed = false, attemptedBody
          const callback = (body, receipt, kind = 'text') => {
            if (!open || !claimed || attemptedBody === undefined || body !== attemptedBody || received.length !== index ||
                !roomLive(room) || (kind !== 'text' && (index !== 0 || kind !== 'voice'))) return
            const proof = replyProof(room, state.identity.peer, confirmed(receipt), anchor.source.id,
              kind === 'voice' && typeof body === 'string' && body.trim() ? `[语音] ${body}` : body, receipt)
            if (!proof || deps.has(proof.id) || room.posts.has(proof.id) || received.some(row => row.proof.id === proof.id)) return
            const retain = contextRetained() && safeIds(room, [proof.id])
            received.push({ proof, kind, retain })
            let closure
            const projected = visual ? Object.freeze({ ...proof, text: VISUAL_REPLY_PLACEHOLDER,
              digest: digest(VISUAL_REPLY_PLACEHOLDER), publicMedia: true }) : proof
            if (retain) {
              deps.add(proof.id) // withdrawing a sent prefix also stops any in-flight suffix
              closure = [...deps]
              callback._atoriGroupSourceIds = closure
              callback._atoriGroupReceiptId = proof.id
              publish(room, Object.freeze({ ...projected, deps: closure, recipientClosed: !!turn.cutThrough }))
            }
            onConfirmed(anchor, entries, projected, retain, !!turn.cutThrough, kind, closure)
          }
          callback._atoriGroupRuntime = true
          callback._visualTransient = !!visual
          callback._atoriGroupClosedPrefix = !!turn.cutThrough
          callback._toUid = state.identity.peer
          callback._pilotMayStart = () => open && !claimed && received.length === index &&
            (index === 0 ? !sealed : received[index - 1]?.kind === 'text' && received[index - 1].retain) &&
            current() && canSend(anchor, entries, index > 0)
          callback._pilotValidate = () => {
            if (!callback._pilotMayStart()) return false
            claimed = sealed = true // never replay this prefix after an attempt or ambiguous dispatch
            return true
          }
          callback._pilotAttempt = body => {
            if (open && claimed && attemptedBody === undefined && typeof body === 'string') {
              attemptedBody = body
              state.active.attempted = true
            }
          }
          return callback
        }
        const sent = forPart(0)
        sent._pilotMediaBudgetMs = () => Math.max(0, Math.min(10_000, permit.frame.expiresAt - now() - 7_000))
        sent._pilotSendTextParts = async sendPart => {
          if (textStarted || typeof sendPart !== 'function') return
          textStarted = true
          for (const [index, part] of parts.entries()) {
            const callback = index === 0 ? sent : forPart(index)
            if (!callback._pilotMayStart()) break
            await sendPart(part, callback, index)
            if (received.length !== index + 1 || received[index].kind !== 'text' || !received[index].retain) break
          }
        }
        sent._pilotCanSupplement = () => open && textComplete() && received.every(row => row.retain) && current()
        try {
          await dispatch(anchor.packet, rendered.text, { msgId: anchor.source.id, uid: state.identity.peer }, sent, entries, rendered)
        } finally {
          open = false
          const last = received.at(-1), voice = last?.kind === 'voice', complete = voice || textComplete()
          if (!visual && last && received.every(row => row.retain) && contextRetained()) {
            const closure = [...deps], replies = received.map(row => row.proof)
            if (textComplete()) notifyPluginDelivered(draft, replies.map(row => ({ receiptId:row.id, text:row.text, at:row.at })),
              parts.length, () => contextRetained() && safeIds(room, closure))
            const exchange = { inputs: direct, replies, deps: closure, expiresAt: now() + WINDOW, partial: !complete,
              sdkTextPair: textComplete() && !hasMention && draft.calls === 1 && draft.reads === 0 && !draft.closing && !draft.fallback }
            state.near.push(exchange)
            if (state.near.length > MAX_RECENT_TURNS) state.near.shift()
            const exchangeCurrent = () => contextRetained() && state.near.includes(exchange) && exchange.expiresAt > now() && safeIds(room, closure)
            if (complete && spoken && emotion?.enabled() === true) try {
              void Promise.resolve(emotion.observe({ userText: texts.filter(text => text.trim()).join('\n'), replyText: replies.map(row => row.text).join('\n'), stillCurrent: exchangeCurrent })).then(attention => {
                if (typeof attention === 'string' && attention && exchangeCurrent()) {
                  exchange.attention = attention
                  report({ outcome: 'group_emotion_observed' })
                }
              }).catch(() => {})
            } catch {}
            // The existing archive proves one real delivery, not a joined
            // transcript. A complete multipart turn can retain the speaker's
            // original input, but never stores other material or bot prose.
            if (textComplete() && retained) try {
              if ((retained.receiptCurrent ?? retained.current)?.() === true) {
                const keepReplyText = directOnly && parts.length === 1
                const { text: _text, digest: _digest, ...receiptOnly } = last.proof
                void Promise.resolve(retained.commit({ inputs: direct, reply: keepReplyText ? last.proof : receiptOnly, keepReplyText })).then(result => {
                  if (result && typeof result === 'object') report({ outcome: 'group_memory_record', group: room.groupId,
                    portable: result.portable === true, hippocampus: result.hippocampus === true, replyText: keepReplyText })
                }).catch(() => {})
              }
            } catch {}
          }
          report({ calls: draft.calls, confirmed: last ? 1 : 0, members: entries.length,
            parts: voice ? 1 : parts.length, confirmedParts: received.length,
            delivery: complete ? 'complete' : last ? 'partial' : 'unconfirmed', ...(voice ? { media: 'voice' } : {}) })
        }
      } finally {
        const result = state.lane.finish(turn)
        if (result?.retryPrefix && sealed) state.lane.releaseThrough(turn.throughTicket)
        state.active = null
        sweepEntries(state)
        arm(state)
      }
    } catch { report({ reason: 'port_error' }) }
  }

  // A read-only position for the original media reply lane. It does not
  // acquire a turn, classify an attachment or authorize any media read.
  function imagePosition(packet) {
    const info = packets.get(packet)
    const current = () => !!info && roomLive(info.room) && !info.room.missing && !info.missing &&
      clock() - info.arrived <= WINDOW && info.room.actors.get(info.eventId) === info.author &&
      id(packet.self_id) === bot && id(packet.group_id) === info.room.groupId && id(packet.user_id) === info.author &&
      id(packet.message_id, MESSAGE) === info.eventId && safeIds(info.room, [info.eventId])
    return current() ? Object.freeze({ gid: info.room.groupId, uid: info.author, id: info.eventId, session: info.room.session,
      order: info.order, arrived: info.arrived, current }) : null
  }

  function sourceKind(packet) {
    const source = packets.get(packet)?.source
    return source ? (source.callOnly ? 'mention' : 'text') : null
  }

  return Object.freeze({ observe, notePublic, noteLegacy, finishIngress, admit, pendingAddress, pendingImageCall, notice, sourceAuthor, packetRecalled, noteLegacyDelivery, imagePosition, sourceKind, reset })
}
