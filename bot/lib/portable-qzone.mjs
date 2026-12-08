// Installed OneBot Qzone only. The host owns the verified socket and the grant;
// this module does not find credentials, connect to QQ or issue a capability probe.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { localDayKey } from './qzone-post.mjs'

export const PORTABLE_QZONE_ACTION = 'send_qzone_msg'
export const PORTABLE_QZONE_CAPABILITY = 'napcat-onebot-4.18.41-qzone-v1'
export const QZONE_VISIBILITY = Object.freeze({ public: 1, friends: 4, self: 64 })
const rights = new Set(Object.values(QZONE_VISIBILITY))
const MAX_ATTEMPTS = 4000, MAX_FILE_BYTES = 8 * 1024 * 1024, TICKET_MS = 120_000
const scopeKeys = ['installation', 'role', 'account', 'owner']
const handle = /^[a-z0-9_.-]{1,128}$/iu
const qq = /^[1-9][0-9]{4,19}$/u
const validTid = /^(?=.{1,128}$)[a-z0-9][a-z0-9_-]*$/iu
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const storedStatuses = new Set(['sending', 'pre_send_rejected', 'explicit_rejected', 'unknown', 'confirmed'])
const validTime = n => Number.isSafeInteger(n) && n > 0 && n < 8.64e15
const safeEpoch = value => Number.isSafeInteger(value) && value >= 0 || typeof value === 'string' && value.length > 0 && value.length <= 256
const matches = (current, bound) => scopeKeys.every(key => current?.[key] === bound[key])
const textOf = v => typeof v === 'string' && v.length <= 340 ? v.replace(/\r\n?/gu, '\n').trim() : ''
const validText = v => typeof v === 'string' && v.length >= 1 && v.length <= 300 && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(v)
const digestOf = (text, visibility) => createHash('sha256').update(JSON.stringify([visibility, text])).digest('hex')
const getRight = value => typeof value === 'number' ? rights.has(value) ? value : 0
  : typeof value === 'string' && Object.hasOwn(QZONE_VISIBILITY, value) ? QZONE_VISIBILITY[value]
  : typeof value === 'string' && /^(?:1|4|64)$/u.test(value) ? Number(value) : 0
const reject = error => ({ ok: false, status: 'pre_send_rejected', error, attempted: false, recordPersisted: null })
const unavailable = error => ({ ok: false, error })

// Pass only the matched get_version_info reply from the *current* verified
// transport. This is a known implementation ID, not an attestation of a remote binary.
export function knownNapCatQzoneCapability(raw) {
  return raw?.status === 'ok' && raw.retcode === 0 && raw.data?.app_name === 'NapCat.Onebot' &&
    raw.data.protocol_version === 'v11' && raw.data.app_version === '4.18.41' ? PORTABLE_QZONE_CAPABILITY : ''
}

// The host must already have matched the OneBot echo to the exact socket/action.
// NapCat 1200 wraps arbitrary handler failures, including an absent remote tid.
export function classifyPortableQzoneReceipt(raw) {
  if (raw?.status === 'ok' && raw.retcode === 0 && typeof raw.data?.tid === 'string' && validTid.test(raw.data.tid)) {
    return { status: 'confirmed', tid: raw.data.tid, error: '' }
  }
  if (raw?.status === 'failed' && raw.retcode === 1400 && raw.data === null) {
    return { status: 'explicit_rejected', tid: '', error: 'gateway_validation_rejected' }
  }
  return { status: 'unknown', tid: '', error: 'receipt_unconfirmed' }
}

function checkedFile(file) {
  // Do not follow a relocated archive directory or a link to another role's ledger.
  for (let dir = dirname(file);; dir = dirname(dir)) {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw Error('unsafe_qzone_parent')
    if (dirname(dir) === dir) break
  }
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > MAX_FILE_BYTES)) throw Error('unsafe_qzone_file')
  return stat
}

function atomicText(file, text) {
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw Error('qzone_store_full')
  checkedFile(file)
  mkdirSync(dirname(file), { recursive: true })
  checkedFile(file)
  const tmp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`)
  let fd, created = false
  try {
    fd = openSync(tmp, 'wx', 0o600)
    created = true
    writeFileSync(fd, text, { encoding: 'utf8', flush: true })
    closeSync(fd); fd = undefined
    renameSync(tmp, file)
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
    if (created) try { unlinkSync(tmp) } catch {}
  }
}

// binding: { installation, role, account, owner }, all obtained by the host.
// getContext extends it with { connection, lease, live, capability, revision,
// paused, manual, auto, visibility:[1|4|64] }. revision changes on grant, policy,
// visibility and pause transitions; invalidate() is also safe to call on them.
// transmit(params, proof) calls proof.claim() synchronously before sending the
// single fixed action, and returns only that socket's *matched* raw reply.
export function createPortableQzone({ recordFile, binding, getContext, transmit, maxPerDay = 1, now = Date.now } = {}) {
  if (typeof recordFile !== 'string' || !isAbsolute(recordFile) || typeof getContext !== 'function' || typeof transmit !== 'function' || typeof now !== 'function' ||
      !binding || ![binding.installation, binding.role].every(v => typeof v === 'string' && handle.test(v)) ||
      ![binding.account, binding.owner].every(v => typeof v === 'string' && qq.test(v)) || binding.owner === binding.account) throw TypeError('invalid_qzone_binding')
  const scope = Object.freeze(Object.fromEntries(scopeKeys.map(k => [k, binding[k]])))
  const file = resolve(recordFile), journal = file + '.attempts.json'
  const limit = Number.isInteger(maxPerDay) ? Math.max(0, Math.min(20, maxPerDay)) : 1
  const tickets = new Map()
  let scheduled = new WeakMap(), generation = 0, busy = false, rows = [], journalError = ''

  function view(r) {
    if (!r) return null
    const { id, status, at, startedAt, day, mode, visibility, tid, recordPersisted, error } = r
    return { id, status, at, startedAt, day, mode, visibility, tid, recordPersisted, error }
  }
  function readArchive() {
    const found = checkedFile(file)
    if (!found) return []
    const seen = new Set()
    return readFileSync(file, 'utf8').split('\n').filter(line => line.trim()).map(line => {
      const r = JSON.parse(line)
      if (!matches(r?.scope, scope) || typeof r.attemptId !== 'string' || !uuid.test(r.attemptId) ||
          typeof r.tid !== 'string' || !validTid.test(r.tid) || seen.has(r.tid) || !validText(r.text) ||
          !rights.has(r.visibility) || !validTime(Date.parse(r.t)) || typeof r.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(r.day)) {
        throw Error('invalid_qzone_archive')
      }
      seen.add(r.tid)
      return r
    })
  }
  function save(next) {
    atomicText(journal, JSON.stringify({ version: 1, scope, attempts: next }) + '\n')
    rows = next
    journalError = ''
  }
  function settle(row) {
    const next = rows.map(old => old.id === row.id ? row : old)
    try { save(next); return true }
    catch { rows = next; journalError = 'attempt_journal_unwritable'; return false }
  }

  try {
    if (checkedFile(journal)) {
      const disk = JSON.parse(readFileSync(journal, 'utf8')), used = new Set()
      if (disk?.version !== 1 || !matches(disk.scope, scope) || !Array.isArray(disk.attempts) || disk.attempts.length > MAX_ATTEMPTS) throw Error('invalid_qzone_journal')
      const loaded = disk.attempts.map(r => {
        if (!r || typeof r.id !== 'string' || !uuid.test(r.id) || used.has(r.id) || !storedStatuses.has(r.status) ||
            !rights.has(r.visibility) || !['manual','auto'].includes(r.mode) || !validText(r.text) || r.digest !== digestOf(r.text,r.visibility) ||
            !validTime(r.startedAt) || !validTime(r.at) || r.at < r.startedAt || typeof r.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(r.day) ||
            typeof r.error !== 'string' || (r.status === 'confirmed' ? typeof r.tid !== 'string' || !validTid.test(r.tid) || typeof r.recordPersisted !== 'boolean'
              : r.tid !== '' || r.recordPersisted !== null)) throw Error('invalid_qzone_attempt')
        used.add(r.id)
        return r.status === 'sending' ? { ...r, status: 'unknown', error: 'interrupted_while_sending' } : r
      })
      rows = loaded
    } else if (checkedFile(file)) {
      // No trustworthy link between old-format/shared lines and this installation.
      // Fail closed rather than replacing an archive or silently resetting its limit.
      if (readArchive().length) throw Error('missing_qzone_attempt_journal')
    }
  } catch { journalError = 'attempt_journal_invalid' }

  const context = () => { try { return getContext() || null } catch { return null } }
  function frame(mode, visibility) {
    const c = context()
    if (!matches(c,scope)) return unavailable('binding_changed')
    if (c.live !== true || !c.lease || typeof c.connection !== 'string' || !handle.test(c.connection)) return unavailable('connection_unverified')
    if (c.capability !== PORTABLE_QZONE_CAPABILITY) return unavailable('capability_unverified')
    if (c.paused !== false) return unavailable('paused')
    if (c[mode] !== true || !safeEpoch(c.revision)) return unavailable('grant_required')
    if (!Array.isArray(c.visibility) || !c.visibility.includes(visibility)) return unavailable('visibility_not_granted')
    if (journalError) return unavailable(journalError)
    return { ok: true, mode, visibility, lease: c.lease, connection: c.connection, revision: c.revision, generation }
  }
  function current(saved) {
    const f = frame(saved.mode, saved.visibility)
    return f.ok && f.generation === saved.generation && f.lease === saved.lease && f.connection === saved.connection && f.revision === saved.revision
  }
  function clearOld(at) { for (const [k,t] of tickets) if (at > t.expiresAt) tickets.delete(k) }
  function invalidate() { generation++; tickets.clear(); scheduled = new WeakMap() }
  function preview({ content, visibility } = {}) {
    const text = textOf(content), right = getRight(visibility)
    if (!validText(text)) return reject('invalid_content')
    if (!right) return reject('explicit_visibility_required')
    const f = frame('manual', right)
    if (!f.ok) return reject(f.error)
    const stamp = now()
    if (!validTime(stamp)) return reject('clock_unavailable')
    clearOld(stamp)
    if (tickets.size >= 64) return reject('too_many_previews')
    const token = randomUUID(), expiresAt = stamp + TICKET_MS
    tickets.set(token, { ...f, text, expiresAt })
    return { ok: true, status: 'preview', token, expiresAt, content: text, visibility: right }
  }
  function beginScheduled({ visibility } = {}) {
    const right = getRight(visibility), at = now()
    if (!right || !validTime(at)) return null
    const f = frame('auto', right)
    if (!f.ok || busy || rows.some(r => r.day === localDayKey(at) && ['sending','unknown'].includes(r.status))) return null
    const token = Object.freeze({})
    scheduled.set(token, { ...f, expiresAt: at + TICKET_MS })
    return token
  }
  function archive(row) {
    const found = readArchive()
    const prior = found.find(r => r.tid === row.tid || r.attemptId === row.id)
    if (prior) {
      if (prior.attemptId !== row.id || prior.tid !== row.tid || prior.visibility !== row.visibility || prior.text !== row.text) throw Error('archive_conflict')
      return true
    }
    const entry = { t: new Date(row.at).toISOString(), day: row.day, text: row.text, tid: row.tid, visibility: row.visibility, attemptId: row.id, scope }
    atomicText(file, [...found, entry].map(r => JSON.stringify(r) + '\n').join(''))
    return false
  }
  async function publish(ticket, text) {
    if (!validText(text)) return reject('invalid_content')
    const startedAt = now()
    if (!validTime(startedAt) || startedAt > ticket.expiresAt || !current(ticket)) return reject('authorization_changed')
    if (busy) return reject('in_flight')
    if (rows.length >= MAX_ATTEMPTS) return reject('attempt_journal_full')
    const day = localDayKey(startedAt), digest = digestOf(text,ticket.visibility)
    if (rows.some(r => (r.digest === digest || r.text === text) && ['sending','unknown','confirmed'].includes(r.status))) return reject('already_attempted')
    if (ticket.mode === 'auto' && rows.some(r => r.day === day && ['sending','unknown'].includes(r.status))) return reject('unconfirmed_today')
    let prior
    try { prior = readArchive() } catch { return reject('archive_unavailable') }
    if (ticket.mode === 'auto') {
      const confirmed = new Set([...prior.filter(r => r.day === day).map(r => r.tid), ...rows.filter(r => r.day === day && r.status === 'confirmed').map(r => r.tid)])
      if (confirmed.size >= limit) return reject('daily_limit')
    }
    let row = { id: randomUUID(), status: 'sending', startedAt, at: startedAt, day, mode: ticket.mode, visibility: ticket.visibility,
      text, digest, tid: '', recordPersisted: null, error: '' }
    busy = true
    try {
      try { save([...rows, row]) } catch { journalError = 'attempt_journal_unwritable'; return reject(journalError) }
      if (!current(ticket)) {
        row = { ...row, status: 'pre_send_rejected', error: 'authorization_changed' }
        return { ...view(row), ok: false, attempted: false, attemptPersisted: settle(row) }
      }
      let claimed = false, open = true
      const proof = Object.freeze({ scope, mode: ticket.mode, visibility: ticket.visibility, connection: ticket.connection, lease: ticket.lease,
        current: () => open && current(ticket),
        claim() { if (claimed || !open || now() > ticket.expiresAt || !current(ticket)) return false; claimed = true; return true },
      })
      let raw
      try { raw = await transmit(Object.freeze({ content: text, ugc_right: ticket.visibility }), proof) }
      catch { /* The bounded host call may have sent; absence of a matched reply is not refusal. */ }
      finally { open = false }
      let result = claimed ? classifyPortableQzoneReceipt(raw) : { status: 'pre_send_rejected', tid: '', error: 'dispatch_not_authorized' }
      if (result.tid && (rows.some(r => r.tid === result.tid) || prior.some(r => r.tid === result.tid))) result = { status: 'unknown', tid: '', error: 'duplicate_tid' }
      const end = now()
      row = { ...row, ...result, at: validTime(end) ? Math.max(startedAt,end) : startedAt, recordPersisted: result.status === 'confirmed' ? false : null }
      let attemptPersisted = settle(row)
      if (row.status === 'confirmed') {
        try { archive(row); row = { ...row, recordPersisted: true }; attemptPersisted = settle(row) }
        catch { /* Already sent. Only local repair can add the known receipt later. */ }
      }
      return { ...view(row), ok: row.status === 'confirmed', attempted: claimed, attemptPersisted }
    } finally { busy = false }
  }
  function confirm({ token } = {}) {
    const t = typeof token === 'string' ? tickets.get(token) : null
    if (!t) return Promise.resolve(reject('invalid_or_consumed_preview'))
    tickets.delete(token)
    return publish(t,t.text)
  }
  function publishScheduled({ content } = {}, permit) {
    const t = scheduled.get(permit)
    if (!t) return Promise.resolve(reject('invalid_or_consumed_schedule'))
    scheduled.delete(permit)
    return publish(t,textOf(content))
  }
  function repair({ tid } = {}) {
    if (!matches(context(),scope)) return unavailable('binding_changed')
    if (busy) return unavailable('in_flight')
    const row = typeof tid === 'string' && validTid.test(tid) ? rows.find(r => r.status === 'confirmed' && r.tid === tid) : null
    if (!row) return unavailable('verified_receipt_required')
    try {
      const duplicate = archive(row)
      const attemptPersisted = settle({ ...row, recordPersisted: true })
      return { ok: true, tid: row.tid, duplicate, recordPersisted: true, attemptPersisted }
    } catch { return unavailable('archive_unavailable') }
  }
  const lastAttempt = () => matches(context(),scope) ? view(rows.at(-1)) : null
  function list({ limit: max = 20 } = {}) {
    if (!matches(context(),scope)) return { ...unavailable('binding_changed'), rows: [] }
    try {
      const n = Number.isInteger(max) ? Math.max(1,Math.min(100,max)) : 20
      return { ok: true, rows: readArchive().slice(-n).map(({ scope: _, ...row }) => row) }
    } catch { return { ...unavailable('archive_unavailable'), rows: [] } }
  }
  function status() {
    const c = context(), scoped = matches(c,scope)
    if (!scoped) return { ...unavailable('binding_changed'), support: 'unverified' }
    const online = c.live === true && !!c.lease
    const supported = online && c.capability === PORTABLE_QZONE_CAPABILITY
    const visibility = Array.isArray(c.visibility) ? [...new Set(c.visibility.filter(v => rights.has(v)))] : []
    const archive = list({ limit: 1 }), day = validTime(now()) ? localDayKey(now()) : ''
    return { ok: true, online, support: supported ? 'verified_napcat' : 'unverified', manual: c.manual === true, auto: c.auto === true, visibility,
      paused: c.paused !== false, busy, journalError, archiveAvailable: archive.ok, lastAttempt: lastAttempt(),
      automaticOnHold: rows.some(r => r.day === day && ['unknown','sending'].includes(r.status)) }
  }
  return Object.freeze({ status, lastAttempt, list, readState: n => list({ limit: n }), read: n => list({ limit: n }).rows,
    preview, confirm, beginScheduled, publishScheduled, repair, invalidate })
}
