// Bounded C-stage maintenance. It only appends state events; source rows are
// untouched and no event is deleted.
import { DatabaseSync } from 'node:sqlite'
import { deriveMemoryState, memoryKey, mergeMemoryState, validateMemoryState } from './memory-state-contract.mjs'

export function selectDecayActions({ rows = [], states = new Map(), invalidKeys = new Set(), now = Date.now(), limit = 50 } = {}) {
  const actions = []
  const cap = Math.max(1, Math.min(50, Number(limit) || 50))
  const list = Array.isArray(rows) ? rows : []
  for (let rowIndex = 0; rowIndex < list.length; rowIndex++) {
    if (actions.length >= cap) break
    const row = list[rowIndex]
    const at = Number(row.at)
    const key = memoryKey({ source: 'hippocampus', scope: row.scope, uid: row.uid, sourceRecordId: row.eventId })
    if (invalidKeys.has(key)) continue
    const persisted = states.get(key) || null
    const derived = deriveMemoryState({ at, now, sourceValidity: 'current' })
    const merged = mergeMemoryState(persisted, derived)
    if (merged.pinned || merged.confidence?.level === 'owner_confirmed') continue
    if (merged.state !== 'weakened' && merged.state !== 'archived') continue
    if (persisted && persisted.state === merged.state) continue
    actions.push({
      key, eventId: String(row.eventId), scope: row.scope, uid: row.uid,
      type: merged.state === 'archived' ? 'state_archived' : 'state_weakened',
      expectedRevision: Number(persisted?.revision || 0), sourceAt: at,
      sourceRefs: [{ kind: 'event', eventId: String(row.eventId) }], rowIndex,
    })
  }
  return actions
}

export function readDecayInputs({ dbPath, ownerUid, now = Date.now(), limit = 500 } = {}) {
  const owner = String(ownerUid || '')
  if (!dbPath || !owner) return { ok: false, error: 'dbPath/owner required' }
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('BEGIN')
    let cursor = null
    try { const c = db.prepare('SELECT value FROM meta WHERE key=?').get('memdecay:cursor'); cursor = c ? JSON.parse(c.value) : null } catch { cursor = null }
    const n = Math.max(1, Math.min(500, Number(limit) || 500))
    const rows = cursor
      ? db.prepare(`SELECT event_id AS eventId, scope, uid, at FROM events WHERE scope=? AND uid=? AND at<=?
          AND (at > ? OR (at = ? AND event_id > ?))
          AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.scope=events.scope AND t.uid=events.uid AND t.event_id=events.event_id)
          ORDER BY at ASC, event_id ASC LIMIT ?`).all(`private:${owner}`, owner, Number(now), Number(cursor.at), Number(cursor.at), String(cursor.eventId || ''), n)
      : db.prepare(`SELECT event_id AS eventId, scope, uid, at FROM events WHERE scope=? AND uid=? AND at<=?
          AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.scope=events.scope AND t.uid=events.uid AND t.event_id=events.event_id)
          ORDER BY at ASC, event_id ASC LIMIT ?`).all(`private:${owner}`, owner, Number(now), n)
    const stmt = db.prepare('SELECT value FROM meta WHERE key=?')
    const states = new Map()
    const invalidKeys = new Set()
    for (const row of rows) {
      const key = memoryKey({ source: 'hippocampus', scope: row.scope, uid: row.uid, sourceRecordId: row.eventId })
      try {
        const got = stmt.get(`memstate:${key}`)
        if (!got) continue
        const state = JSON.parse(got.value)
        if (validateMemoryState(state).length) { invalidKeys.add(key); continue }
        states.set(key, state)
      } catch { invalidKeys.add(key) }
    }
    db.exec('COMMIT')
    return { ok: true, rows, states, invalidKeys, cursor }
  } catch (e) {
    try { db?.exec('ROLLBACK') } catch {}
    return { ok: false, error: String(e?.message || e).slice(0, 120) }
  } finally { try { db?.close() } catch {} }
}

export async function runMemoryMaintenance({ shadow, dbPath, ownerUid, now = Date.now(), limit = 50, log = () => {} } = {}) {
  let input = readDecayInputs({ dbPath, ownerUid, now, limit: Math.max(limit * 10, 500) })
  if (!input.ok) return { ok: false, error: input.error, actions: 0, written: 0 }
  // Reached the keyset tail: wrap once so records that were too young on the
  // previous scan can be reconsidered after they cross 30/180 days.
  if (!input.rows.length && input.cursor) {
    try { await shadow?.setDecayCursor?.({ at: 0, eventId: '0' }) } catch (e) { return { ok: false, error: String(e?.message || e), actions: 0, written: 0 } }
    input = readDecayInputs({ dbPath, ownerUid, now, limit: Math.max(limit * 10, 500) })
    if (!input.ok) return { ok: false, error: input.error, actions: 0, written: 0 }
  }
  const actions = selectDecayActions({ rows: input.rows, states: input.states, invalidKeys: input.invalidKeys, now, limit })
  let written = 0
  for (const action of actions) {
    const r = await shadow?.memoryEvent?.({
      key: action.key, operationId: `decay:${action.scope}:${action.eventId}:${action.type}:${action.expectedRevision}`,
      type: action.type, at: now, sourceAt: action.sourceAt, expectedRevision: action.expectedRevision,
      sourceRefs: action.sourceRefs,
    })
    if (!r?.accepted) {
      if (r?.duplicate) continue
      return { ok: false, error: r?.reason || r?.status || 'write_failed', actions: actions.length, written }
    }
    written++
    try { log(`[记忆维护] ${action.type} ${action.eventId}`) } catch {}
  }
  const last = actions.length ? input.rows[actions[actions.length - 1].rowIndex] : input.rows[input.rows.length - 1]
  if (last) {
    try {
      const c = await shadow?.setDecayCursor?.({ at: Number(last.at), eventId: String(last.eventId) })
      if (c && c.accepted === false) return { ok: false, error: c.reason || 'cursor_failed', actions: actions.length, written }
    } catch (e) { return { ok: false, error: String(e?.message || e), actions: actions.length, written } }
  }
  return { ok: true, actions: actions.length, written }
}
