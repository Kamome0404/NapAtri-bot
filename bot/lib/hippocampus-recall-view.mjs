// Read-only hippocampus recall + event check. No writes, no consent mutation, no network.
import { DatabaseSync } from 'node:sqlite'
import { projectMemoryTime } from './memory-time-label.mjs'
import { deriveMemoryState, memoryKey, validateMemoryState, mergeMemoryState, stateWeight } from './memory-state-contract.mjs'
import { parseExplicitTimeCue } from './memory-time-cue.mjs'
import { shadowRuntimePrefix } from './hippocampus-sqlite.mjs'

const DAY = 86400000
function tokens(value) {
  const s = String(value || '').toLowerCase()
  const out = []
  for (const run of s.match(/\p{Script=Han}+/gu) || []) {
    if (run.length === 1) out.push(run)
    for (let i = 0; i + 2 <= run.length; i++) out.push(run.slice(i, i + 2))
  }
  out.push(...(s.match(/[a-z0-9]+/g) || []))
  return out
}

function openReadOnly(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true })
}

export function recallHippocampus({ dbPath, ownerUid, query, limit = 1, now = Date.now(), excludeEventId = '', explicitHistory = false, runtimeWindow } = {}) {
  const runtime = runtimeWindow !== undefined
  const unavailable = () => runtime ? null : []
  const owner = String(ownerUid || '')
  if (!dbPath || !owner) return unavailable()
  const q = String(query || '').trim()
  const timeCue = runtime ? null : parseExplicitTimeCue(q, now)
  if (runtime) {
    const { start, end, excludeEventIds } = runtimeWindow ?? {}
    if (q.length > 120 || !Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) ||
        start >= end || end > now || (!q && end - start > 31 * DAY) || !Array.isArray(excludeEventIds) ||
        excludeEventIds.length > 170 || excludeEventIds.some(id => typeof id !== 'string' || id.length > 200)) return null
  } else if (q.length < 2) return []
  const n = Math.max(1, Math.min(5, Number(limit) || 1))
  const scope = `private:${owner}`
  const qt = [...new Set(tokens(q))]
  if (q && !qt.length) return []
  let db
  try {
    db = runtime ? new DatabaseSync(dbPath, { readOnly: true, timeout: 75 }) : openReadOnly(dbPath)
    db.exec('BEGIN')
    const ex = String(excludeEventId || '').trim()
    const where = 'scope=? AND uid=? AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.scope=events.scope AND t.uid=events.uid AND t.event_id=events.event_id)'
    let rows
    if (runtime) {
      const { start, end, excludeEventIds } = runtimeWindow
      const skip = excludeEventIds.length ? ` AND event_id NOT IN (${excludeEventIds.map(() => '?').join(',')})` : ''
      rows = db.prepare(`SELECT event_id AS eventId,text,at,importance FROM events WHERE ${where}
        AND at>=? AND at<?${skip} ORDER BY at DESC LIMIT 256`).all(scope, owner, start, end, ...excludeEventIds)
    } else {
      rows = db.prepare(`SELECT event_id AS eventId,text,at,importance FROM events WHERE ${where}
        AND at<=? AND (?='' OR event_id<>?) ORDER BY at DESC LIMIT 500`).all(scope, owner, now, ex, ex)
    }
    const review = db.prepare(`SELECT quality FROM reviews WHERE scope=? AND uid=? AND memory_id=? AND at>=? AND at<=?${runtime ? ' ORDER BY at DESC LIMIT 16' : ''}`)
    const out = []
    for (const row of rows) {
      // A question the user asked is not a fact to recall. Keeping "你还记得…吗"
      // candidates makes active recall inject the question instead of its answer.
      if (/(你?还记得|你?记得.{0,20}吗|吗[？?]?\s*$)/.test(String(row.text || '').trim())) continue
      const counts = new Map()
      for (const t of tokens(runtime ? row.text.trim().slice(0, 360) : row.text)) counts.set(t, (counts.get(t) || 0) + 1)
      const hit = qt.filter(t => counts.has(t))
      if (qt.length && !hit.length) continue
      const reviews = review.all(scope, owner, row.eventId, row.at, now)
      const good = reviews.reduce((a, x) => a + (Number(x.quality) >= 0.7 ? 1 : 0), 0)
      if (timeCue && (Number(row.at) < timeCue.start || Number(row.at) >= timeCue.end)) continue
      const age = Math.max(0, now - row.at)
      const retention = Math.pow(1 + age / DAY, -0.5)
      const lexical = qt.length ? hit.length / qt.length : 1
      const score = lexical * retention * (0.5 + Number(row.importance || 0)) * (1 + good * 0.1) * 0.9
      out.push({ eventId: String(row.eventId), scope, uid: owner, text: String(row.text || ''), at: Number(row.at), score: Number(score.toFixed(6)), matched: hit.slice(0, 6), matchedCues: [...(qt.length ? ['lexical'] : []), ...(timeCue ? ['time:' + timeCue.label] : [])], timeCue: timeCue || null })
    }
    const stateStmt = db.prepare('SELECT value FROM meta WHERE key=?')
    const candidates = out.map(row => {
      let runtimeSources
      try {
        const raw = stateStmt.get(shadowRuntimePrefix(scope) + row.eventId)?.value
        if (raw) {
          runtimeSources = JSON.parse(raw)
          const ids = runtimeSources?.sourceEventIds, members = runtimeSources?.members
          const validId = id => typeof id === 'string' && /^[1-9][0-9]{4,19}$/u.test(id)
          const tomb = db.prepare('SELECT 1 FROM tombstones WHERE scope=? AND uid=? AND event_id=?')
          if (!Array.isArray(ids) || !ids.length || ids.length > 256 || ids.some(id => !validId(id) || tomb.get(scope, owner, 'qq:' + id + ':in')) ||
              !Array.isArray(members) || !members.length || members.length > 8 ||
              members.some(m => !ids.includes(m?.eventId) || !Number.isSafeInteger(m.at) || !/^[a-f0-9]{64}$/u.test(m.textDigest)) ||
              'qq:' + members.at(-1).eventId + ':in' !== row.eventId || members.at(-1).at !== row.at) return null
        }
      } catch { return null }
      const key = memoryKey({ source: 'hippocampus', scope, uid: owner, sourceRecordId: row.eventId })
      let persisted = null
      let corrupt = false
      try {
        const r = stateStmt.get(`memstate:${key}`)
        persisted = r ? JSON.parse(r.value) : null
        if (persisted && validateMemoryState(persisted).length) corrupt = true
      } catch { corrupt = true }
      const derived = deriveMemoryState({ at: row.at, now, sourceValidity: 'current' })
      const memoryState = corrupt
        ? { schema: 1, state: 'archived', sourceValidity: 'invalidated', confidence: { level: 'unassessed', retrievalWeight: 0 }, reasonCodes: ['state_corrupt'] }
        : mergeMemoryState(persisted, derived)
      return { ...row, ...(runtimeSources ? { runtimeSources } : {}), memoryState, effectiveScore: Number(row.score) * stateWeight(memoryState) }
    }).filter(row => row?.memoryState.sourceValidity === 'current')
      .filter(row => explicitHistory || row.memoryState.state !== 'archived')
      .sort((a, b) => Number(b.effectiveScore) - Number(a.effectiveScore) || Number(b.at) - Number(a.at))
      .slice(0, n)
      .map(row => ({ ...row, time: projectMemoryTime({ event: row, now, zone: 'Asia/Shanghai', sourceCurrent: true }) }))
    db.exec('COMMIT')
    return candidates
  } catch { try { db?.exec('ROLLBACK') } catch {}; return unavailable() } finally { try { db?.close() } catch {} }
}

export function hippocampusEventExists({ dbPath, ownerUid, eventId } = {}) {
  const owner = String(ownerUid || ''), e = String(eventId || '')
  if (!dbPath || !owner || !e) return false
  let db
  try {
    db = openReadOnly(dbPath)
    const row = db.prepare('SELECT 1 AS present FROM events WHERE scope=? AND uid=? AND event_id=?').get(`private:${owner}`, owner, e)
    const tomb = db.prepare('SELECT 1 AS present FROM tombstones WHERE scope=? AND uid=? AND event_id=?').get(`private:${owner}`, owner, e)
    return !!row && !tomb
  } catch { return false } finally { try { db?.close() } catch {} }
}
