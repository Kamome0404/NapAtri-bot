import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, statSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { conversationOrigin } from './conversation-origin.mjs'

const QQ_ID = /^[1-9][0-9]{4,19}$/
const qqIds = (ids, max) => Array.isArray(ids) && ids.length > 0 && ids.length <= max &&
  ids.every(id => typeof id === 'string' && QQ_ID.test(id)) && new Set(ids).size === ids.length

// Optional receipt metadata in the original conversation row. Old readers see
// the original incoming row (me remains empty), never unguarded Runtime text.
export function runtimeReceiptIds(proof) {
  if (!proof || typeof proof.owner !== 'string' || typeof proof.account !== 'string' || !QQ_ID.test(proof.owner) || !QQ_ID.test(proof.account) || proof.owner === proof.account ||
      ![proof.loginSince, proof.gateAt].every(n => Number.isSafeInteger(n) && n > 0) ||
      ![proof.authGen, proof.epoch, proof.projectionRev].every(n => Number.isSafeInteger(n) && n >= 0) ||
      (proof.portableGeneration !== null && (!Number.isSafeInteger(proof.portableGeneration) || proof.portableGeneration < 1)) ||
      (proof.portableGap !== null && typeof proof.portableGap !== 'boolean') ||
      (proof.recallCutoff !== null && (!Number.isSafeInteger(proof.recallCutoff) || proof.recallCutoff < proof.loginSince)) ||
      !qqIds(proof.inputIds, 8) || !qqIds(proof.replyIds, 6) || !qqIds(proof.sourceEventIds, 256)) return null
  const own = [...proof.inputIds, ...proof.replyIds]
  if (new Set(own).size !== own.length || own.some(id => !proof.sourceEventIds.includes(id)) ||
      (proof.recoveredIds !== undefined && (!qqIds(proof.recoveredIds, 24) ||
        proof.recoveredIds.some(id => own.includes(id) || !proof.sourceEventIds.includes(id))))) return null
  return proof.sourceEventIds
}

export function runtimeConvTouches(record, eventId) {
  const id = String(eventId || '').replace(/^qq:/, '').replace(/:(?:in|out)$/, '')
  return !!id && Array.isArray(record?.runtimeReceipt?.proof?.sourceEventIds) && record.runtimeReceipt.proof.sourceEventIds.includes(id)
}

export function stripRuntimeReceipt(record) {
  const { runtimeReceipt, ...original } = record
  return original
}

export function projectRuntimeReceipt(record, isCurrent) {
  const receipt = record?.runtimeReceipt
  if (!receipt) return record
  const original = { ...stripRuntimeReceipt(record), me: '', replyId: '' }
  const proof = receipt.proof
  try {
    if (!runtimeReceiptIds(proof) || proof.inputIds.at(-1) !== String(record.eventId || '') || record.me || record.replyId ||
        !Array.isArray(receipt.parts) || receipt.parts.length !== proof.replyIds.length ||
        receipt.parts.some((part, i) => part?.receiptId !== proof.replyIds[i] || typeof part.text !== 'string' || !part.text.trim() ||
          part.text.length > 1000 || !Number.isSafeInteger(part.at) || part.at < proof.loginSince) || isCurrent(proof) !== true) return original
    return { ...original, me: receipt.parts.map(part => part.text).join('||').slice(0, 100), replyId: proof.replyIds[0] }
  } catch { return original }
}

export function saveRuntimeReceipt(file, { proof, inputs, receipts } = {}) {
  if (!runtimeReceiptIds(proof) || !Array.isArray(inputs) || inputs.length !== proof.inputIds.length ||
      !Array.isArray(receipts) || receipts.length !== proof.replyIds.length ||
      inputs.some((row, i) => row?.eventId !== proof.inputIds[i] || typeof row.text !== 'string' || !row.text.trim() ||
        !Number.isSafeInteger(row.at) || row.at < proof.loginSince) ||
      receipts.some((part, i) => part?.receiptId !== proof.replyIds[i] || typeof part.text !== 'string' || !part.text.trim() ||
        part.text.length > 1000 || !Number.isSafeInteger(part.at) || part.at < Math.max(...inputs.map(row => row.at)))) return false
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    const rows = lines.map(line => line.trim() ? JSON.parse(line) : null)
    const members = inputs.map(input => {
      const matches = rows.filter(row => String(row?.eventId || '') === input.eventId)
      return matches.length === 1 && !matches[0].me && !matches[0].replyId && !matches[0].runtimeReceipt &&
        String(matches[0].them || '').trim() === input.text.trim().slice(0, 100).trim() ? matches[0] : null
    })
    if (members.some(row => !row) || rows.some(row => row && (proof.replyIds.includes(String(row.replyId || '')) ||
        proof.replyIds.some(id => row.runtimeReceipt?.proof?.replyIds?.includes(id))))) return false
    // Store the exact confirmed parts once, anchored to the last real input.
    // Do not re-label a batch as a single exchange or expand old me fields.
    const anchor = members.at(-1)
    lines[rows.indexOf(anchor)] = JSON.stringify({ ...anchor, runtimeReceipt: { proof, inputTimes: inputs.map(row => row.at),
      parts: receipts.map(({ receiptId, text, at }) => ({ receiptId, text, at })) } })
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    let created = false
    try { writeFileSync(tmp, lines.join('\n'), { encoding: 'utf8', flag: 'wx' }); created = true; renameSync(tmp, file); return true }
    catch { if (created) try { unlinkSync(tmp) } catch {}; return false }
  } catch { return false }
}

// P3 only enumerates the original proof-bearing P0 rows. A legacy preview
// (me/first replyId) does not certify whole delivery or its dependencies.
export function runtimeReceiptTail(file) {
  try {
    const stat = statSync(file)
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return { ok: false, groups: [] }
    const body = readFileSync(file, 'utf8')
    if (Buffer.byteLength(body, 'utf8') > 4 * 1024 * 1024) return { ok: false, groups: [] }
    const rows = body.split(/\r?\n/).filter(line => line.trim()).slice(-192).map(line => JSON.parse(line))
    const incoming = new Map(), groups = []
    for (const row of rows) {
      const id = row?.eventId
      if (typeof id !== 'string' || !QQ_ID.test(id)) continue
      if (incoming.has(id)) incoming.set(id, null)
      else incoming.set(id, row)
    }
    for (const row of rows) {
      const receipt = row?.runtimeReceipt, proof = receipt?.proof
      if (!runtimeReceiptIds(proof) || proof.inputIds.at(-1) !== row.eventId || row.me || row.replyId ||
          !Array.isArray(receipt.inputTimes) || receipt.inputTimes.length !== proof.inputIds.length ||
          !Array.isArray(receipt.parts) || receipt.parts.length !== proof.replyIds.length) continue
      const earliest = Math.max(proof.loginSince, proof.recallCutoff ?? 0)
      const inputs = proof.inputIds.map((eventId, i) => {
        const member = incoming.get(eventId), at = receipt.inputTimes[i]
        if (!member || member.me || member.replyId || (member.runtimeReceipt && member !== row) || typeof member.them !== 'string' || !member.them.trim() ||
            !Number.isSafeInteger(at) || at < earliest) return null
        return { eventId, at, preview: member.them }
      })
      if (inputs.some(value => !value)) continue
      const latestInput = Math.max(...inputs.map(value => value.at))
      if (receipt.parts.some((part, i) => part?.receiptId !== proof.replyIds[i] || typeof part.text !== 'string' || !part.text.trim() ||
          part.text.length > 1000 || !Number.isSafeInteger(part.at) || part.at < latestInput)) continue
      const eventAt = Math.max(...receipt.parts.map(part => part.at))
      const version = createHash('sha256').update(JSON.stringify({ receipt, inputs })).digest('hex')
      groups.push({ anchor: row.eventId, proof, inputs, parts: receipt.parts, eventAt, version, receipt })
    }
    return { ok: true, groups: groups.sort((a, b) => a.eventAt - b.eventAt) }
  } catch { return { ok: false, groups: [] } }
}

export function selectRecentReceiptGroups(groups, { allowed, before, maxIds = 24, maxGroups = 20 } = {}) {
  if (!Array.isArray(groups) || typeof allowed !== 'function' || !Number.isSafeInteger(before) || !Number.isSafeInteger(maxIds) || maxIds < 1 ||
      maxIds > 256 || !Number.isSafeInteger(maxGroups) || maxGroups < 1 || maxGroups > 20) return []
  const candidates = groups.filter(group => group.eventAt < before && allowed(group) === true)
  const byId = new Map()
  for (const group of candidates) for (const id of [...group.proof.inputIds, ...group.proof.replyIds]) {
    if (byId.has(id)) return [] // Conflicting ownership is not resolved by file order.
    byId.set(id, group)
  }
  const chosen = new Set(), ids = new Set()
  for (const group of candidates.slice().reverse()) {
    const sourceIds = group.proof.sourceEventIds, dependencySet = new Set(sourceIds)
    if (sourceIds.length > maxIds || sourceIds.some(id => !byId.has(id))) {
      if (!chosen.size) return []
      continue
    }
    const closure = new Set(sourceIds.map(id => byId.get(id)))
    if ([...closure].some(dep => (dep !== group && dep.eventAt >= group.eventAt) ||
        dep.proof.sourceEventIds.some(id => !dependencySet.has(id)))) {
      if (!chosen.size) return []
      continue
    }
    const union = new Set([...ids, ...sourceIds]), next = new Set([...chosen, ...closure])
    if (union.size > maxIds || next.size > maxGroups) {
      if (!chosen.size) return []
      continue
    }
    for (const id of sourceIds) ids.add(id)
    for (const dep of closure) chosen.add(dep)
  }
  return [...chosen].sort((a, b) => a.eventAt - b.eventAt)
}

// Use the existing get_msg on known IDs and the owner-bound history page
// for outgoing messages. get_msg alone omits the outgoing recipient on NapCat.
export async function verifyRecentReceiptGroups(groups, { owner, account, call, current, inboundCurrent } = {}) {
  if (!Array.isArray(groups) || groups.length > 20 || !QQ_ID.test(String(owner)) || !QQ_ID.test(String(account)) || owner === account ||
      typeof call !== 'function' || typeof current !== 'function' || typeof inboundCurrent !== 'function') return []
  const exact = value => typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : ''
  const ok = r => r?.retcode === 0 && (r.status == null || r.status === 'ok')
  const textOf = row => Array.isArray(row?.message) && row.message.length > 0 && row.message.length <= 8 &&
    row.message.every(part => part?.type === 'text' && typeof part.data?.text === 'string')
    ? row.message.map(part => part.data.text).join('') : null
  const valid = (row, id, actor, recipient) => row?.message_type === 'private' && row.group_id == null &&
    exact(row.message_id) === id && exact(row.self_id) === account && exact(row.user_id) === actor && exact(row.sender?.user_id) === actor &&
    (row.target_id == null || exact(row.target_id) === recipient)
  const stamp = row => Number.isSafeInteger(row?.time) && row.time > 0 ? row.time * 1000 : 0
  const deadline = performance.now() + 2200
  const query = async (action, params) => {
    const remaining = Math.floor(deadline - performance.now())
    if (remaining < 1 || current() !== true) return null
    try { const r = await call(action, params, Math.min(1000, remaining)); return current() === true && performance.now() < deadline && ok(r) ? r.data : null } catch { return null }
  }
  // Maximum 24 exact messages, 2 requests per outgoing; bounded parallelism
  // across groups. No discovery/import of any rows returned around the target.
  if (groups.reduce((n, group) => n + group.inputs.length + group.parts.length, 0) > 24) return []
  const inputCheck = async (input) => {
    const id = Number(input.eventId)
    if (!Number.isSafeInteger(id)) return null
    const row = await query('get_msg', { message_id: id }), text = textOf(row)
    if (!valid(row, input.eventId, owner, account) || stamp(row) !== input.at || typeof text !== 'string' || !text.trim() ||
        Buffer.byteLength(text, 'utf8') > 12_000 || text.trim().slice(0, 100).trim() !== input.preview.trim() ||
        /\u0000|\[CQ:/u.test(text) || inboundCurrent(input, text) !== true) return null
    return { ...input, text }
  }
  const partCheck = async (part, lowerBound) => {
    const id = Number(part.receiptId), peer = Number(owner)
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(peer)) return false
    const row = await query('get_msg', { message_id: id }), at = stamp(row), sequence = row?.message_seq
    if (!valid(row, part.receiptId, account, owner) || textOf(row) !== part.text || !at || at < lowerBound - 4000 || Math.abs(at - part.at) > 5000 ||
        !Number.isSafeInteger(Number(sequence)) || Number(sequence) < 1) return false
    const page = await query('get_friend_msg_history', { user_id: peer, count: 2, message_seq: Number(sequence) })
    if (!Array.isArray(page?.messages) || page.messages.length > 2) return false
    const found = page.messages.filter(item => exact(item?.message_id) === part.receiptId)
    return found.length === 1 && valid(found[0], part.receiptId, account, owner) && stamp(found[0]) === at &&
      exact(found[0].message_seq) === exact(sequence) && textOf(found[0]) === part.text
  }
  const checkGroup = async group => {
    try {
      const inputs = await Promise.all(group.inputs.map(inputCheck))
      if (inputs.some(input => !input) || current() !== true) return null
      const lowerBound = Math.max(...inputs.map(input => input.at))
      const parts = await Promise.all(group.parts.map(part => partCheck(part, lowerBound)))
      return parts.every(Boolean) && current() === true ? { ...group, inputs } : null
    } catch { return null }
  }
  const result = []
  for (let start = 0; start < groups.length && current() === true; start += 2) {
    result.push(...(await Promise.all(groups.slice(start, start + 2).map(checkGroup))).filter(Boolean))
  }
  if (current() !== true) return []
  const validIds = new Set(result.flatMap(group => [...group.proof.inputIds, ...group.proof.replyIds]))
  const verified = result.filter(group => group.proof.sourceEventIds.every(id => validIds.has(id)))
  return verified.some(group => group.anchor === groups.at(-1)?.anchor) ? verified : []
}

function lines(file) {
  try { return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) } catch { return [] }
}

export function appendConv(file, record) {
  const row = {
    t: Number(record?.t) || Date.now(),
    name: String(record?.name || '').slice(0, 20),
    them: String(record?.them || '').slice(0, 100),
    me: String(record?.me || '').slice(0, 100),
    eventId: record?.eventId ? String(record.eventId) : '',
    replyId: record?.replyId ? String(record.replyId) : '',
  }
  const origin = conversationOrigin(record?.origin, { scope: record?.origin?.scope, uid: record?.origin?.uid, eventId: row.eventId })
  if (origin) row.origin = origin
  if (row.eventId) {
    try {
      const rows = lines(file)
      const at = rows.findIndex(line => {
        try { return String(JSON.parse(line).eventId || '') === row.eventId } catch { return false }
      })
      if (at >= 0) {
        const old = JSON.parse(rows[at])
        // A replay or a legacy update must not overwrite a claimed batch's
        // actual receipt projection, nor silently promote it to legacy text.
        if (old.runtimeReceipt) return false
        rows[at] = JSON.stringify({ ...old, ...row, t: old.t || row.t, me: row.me || old.me })
        writeFileSync(file, rows.join('\n') + '\n', 'utf8')
        return true
      }
    } catch {}
  }
  if (row.me) {
    try {
      const rows = lines(file)
      const last = rows.length ? JSON.parse(rows[rows.length - 1]) : null
      if (last && !last.runtimeReceipt && last.me === '' && last.them === row.them
        && (!row.eventId || !last.eventId || String(last.eventId) === row.eventId)) {
        rows[rows.length - 1] = JSON.stringify({ ...last, ...row, t: last.t || row.t })
        writeFileSync(file, rows.join('\n') + '\n', 'utf8')
        return true
      }
    } catch {}
  }
  try {
    const prior = existsSync(file) ? readFileSync(file, 'utf8') : ''
    writeFileSync(file, prior + JSON.stringify(row) + '\n', 'utf8')
    return true
  } catch { return false }
}

export function removeConvEvent(file, eventId) {
  const id = String(eventId || '')
  if (!id || !existsSync(file)) return 0
  try {
    const rows = lines(file)
    let removed = 0
    const kept = rows.flatMap(line => {
      try {
        const row = JSON.parse(line)
        if (String(row.eventId || '') === id || String(row.replyId || '') === id) { removed++; return [] }
        if (runtimeConvTouches(row, id)) { removed++; return [JSON.stringify(stripRuntimeReceipt(row))] }
      } catch {}
      return [line]
    })
    if (!removed) return 0
    writeFileSync(file, kept.length ? kept.join('\n') + '\n' : '', 'utf8')
    return removed
  } catch { return 0 }
}

export function removeBufferEvent(items, eventId) {
  const id = String(eventId || '')
  if (!id || !Array.isArray(items)) return items || []
  return items.filter(m => String(m?.msgId || '') !== id && String(m?.replyTo || '') !== id && !(Array.isArray(m?.sourceEventIds) && m.sourceEventIds.map(String).includes(id)))
}
