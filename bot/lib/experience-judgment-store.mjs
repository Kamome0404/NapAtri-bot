// Append-only experience ledger. JSONL, no DB, no service. Reads are
// fail-closed: a corrupt/truncated line never becomes a usable strategy.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import {
  SCHEMA_VERSION, validateRecord, canChangeJudgment, choiceMatchesExpected, validExpectedAction, validPlan, verifyTwoStagePlan,
} from './experience-judgment-contract.mjs'

export const MAX_LINES = 10000
const EVENT_TYPES = new Set(['observed', 'reviewed', 'choice_started', 'choice_observed', 'invalidated'])

function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
  return JSON.stringify(v)
}

export function digestOf(value) {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

function eventShape(e) {
  if (!e || typeof e !== 'object') return 'shape'
  if (Number(e.schema) !== SCHEMA_VERSION) return 'schema'
  if (!e.eventId || !e.recordId || !e.type) return 'ids'
  if (!EVENT_TYPES.has(String(e.type))) return 'type'
  if (!Number.isInteger(e.expectedRevision) || e.expectedRevision < 0) return 'expectedRevision'
  if (!Number.isInteger(e.revision) || e.revision !== e.expectedRevision + 1) return 'revision'
  if (!Number.isFinite(e.at) || e.at <= 0) return 'at'
  return null
}

export function createExperienceStore({
  filePath, maxLines = MAX_LINES, now = Date.now, actor = 'system',
} = {}) {
  if (!filePath) throw new Error('filePath required')
  const cap = Math.max(1, Math.min(100000, Number(maxLines) || MAX_LINES))

  function readEvents() {
    if (!existsSync(filePath)) return { ok: true, events: [] }
    let text
    try { text = readFileSync(filePath, 'utf8') } catch { return { ok: false, error: 'read_failed' } }
    const events = []
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (!line.trim()) continue
      let e
      try { e = JSON.parse(line) } catch { return { ok: false, error: 'corrupt_jsonl', line: i + 1 } }
      const bad = eventShape(e)
      if (bad) return { ok: false, error: 'corrupt_event', reason: bad, line: i + 1 }
      events.push(e)
    }
    return { ok: true, events }
  }

  function project(events) {
    const records = new Map()
    for (const e of events) {
      const cur = records.get(e.recordId) || null
      const actualPrev = cur ? cur.revision : 0
      if (e.expectedRevision !== actualPrev) return { ok: false, error: 'cas_mismatch', recordId: e.recordId }
      let next
      if (e.type === 'observed') {
        if (cur) return { ok: false, error: 'duplicate_observed', recordId: e.recordId }
        const record = e.payload?.record
        if (!record || validateRecord(record).length) return { ok: false, error: 'invalid_record', recordId: e.recordId }
        next = { ...record, revision: e.revision }
      } else {
        if (!cur) return { ok: false, error: 'unknown_record', recordId: e.recordId }
        if (cur.invalidatedAt != null && e.type !== 'invalidated') return { ok: false, error: 'invalidated_record', recordId: e.recordId }
        next = { ...cur }
        if (e.type === 'reviewed') {
          const p = e.payload || {}
          next.judgment = {
            ...cur.judgment,
            status: p.status,
            before: p.before ?? null,
            after: p.after ?? null,
            reason: p.reason ?? null,
            evidenceRefs: p.evidenceRefs || [],
            reviewedBy: p.reviewedBy || e.actor || 'owner',
            reviewedAt: e.at,
          }
          if (p.strategyId || p.expectedAction || p.plan) {
            next.choice = { ...(cur.choice || {}), strategyId: p.strategyId || null, expectedAction: p.expectedAction || null }
            if (p.plan) next.choice.plan = p.plan
          }
        } else if (e.type === 'choice_started') {
          next.choice = {
            status: 'pending',
            targetTaskId: String(e.payload?.targetTaskId || ''),
            strategyId: String(e.payload?.strategyId || ''),
            expectedAction: e.payload?.expectedAction || null,
            plan: e.payload?.plan || null,
            completion: null,
            actualEvidenceRefs: [],
            resultRef: null,
          }
        } else if (e.type === 'choice_observed') {
          next.choice = {
            ...cur.choice,
            status: e.payload?.status,
            completion: e.payload?.completion || null,
            actualEvidenceRefs: e.payload?.actualEvidenceRefs || [],
            resultRef: e.payload?.resultRef || null,
          }
        } else if (e.type === 'invalidated') {
          next.invalidatedAt = e.at
          next.invalidReason = String(e.payload?.reason || '')
        }
        next.revision = e.revision
        if (validateRecord(next).length) return { ok: false, error: 'invalid_projection', recordId: e.recordId }
      }
      records.set(e.recordId, next)
    }
    return { ok: true, records }
  }

  function replay() {
    const r = readEvents()
    if (!r.ok) return r
    return project(r.events)
  }

  function append(type, recordId, expectedRevision, payload) {
    const r = readEvents()
    if (!r.ok) return r
    if (r.events.length >= cap) return { ok: false, error: 'line_cap_reached' }
    const projected = project(r.events)
    if (!projected.ok) return projected
    const cur = projected.records.get(recordId)
    const actualPrev = cur ? cur.revision : 0
    if (actualPrev !== expectedRevision) return { ok: false, error: 'cas_mismatch', expected: expectedRevision, actual: actualPrev }
    const at = Number(now())
    const event = {
      schema: SCHEMA_VERSION,
      eventId: `evt:${recordId}:${actualPrev + 1}:${at}:${Math.random().toString(36).slice(2, 8)}`,
      recordId, expectedRevision: actualPrev, revision: actualPrev + 1, at,
      actor: String(actor), type, payload,
    }
    const bad = eventShape(event)
    if (bad) return { ok: false, error: 'invalid_event', reason: bad }
    const trial = project([...r.events, event])
    if (!trial.ok) return { ok: false, error: 'invalid_projection', reason: trial.error }
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      appendFileSync(filePath, JSON.stringify(event) + '\n', 'utf8')
    } catch { return { ok: false, error: 'write_failed' } }
    return { ok: true, event, revision: event.revision }
  }

  function appendObserved(record) {
    const errs = validateRecord(record)
    if (errs.length) return { ok: false, error: 'invalid_record', errors: errs }
    const r = replay()
    if (!r.ok) return r
    for (const cur of r.records.values()) {
      if (cur.scope === record.scope && cur.taskId === record.taskId && cur.sessionId === record.sessionId) {
        const same = digestOf(cur) === digestOf(record)
        return same ? { ok: true, idempotent: true, record: cur } : { ok: false, error: 'observed_conflict' }
      }
    }
    return append('observed', record.id, 0, { record: { ...record, revision: 1 } })
  }

  function get(recordId, scope) {
    const r = replay()
    if (!r.ok) return r
    const rec = r.records.get(String(recordId)) || null
    if (rec && scope != null && rec.scope !== String(scope)) return { ok: false, error: 'scope_mismatch' }
    return { ok: true, record: rec }
  }

  function list(scope, limit = 50) {
    const r = replay()
    if (!r.ok) return r
    const rows = [...r.records.values()]
      .filter(x => scope == null || x.scope === String(scope))
      .sort((a, b) => b.observedAt - a.observedAt)
      .slice(0, Math.max(1, Math.min(500, Number(limit) || 50)))
    return { ok: true, items: rows }
  }

  function review({ recordId, scope, expectedRevision, expectedDigest, status, before, after, reason, evidenceRefs, strategyId, expectedAction, plan = null, reviewedBy = 'owner' } = {}) {
    const r = get(recordId, scope)
    if (!r.ok) return r
    const cur = r.record
    if (!cur) return { ok: false, error: 'unknown_record' }
    if (cur.invalidatedAt != null) return { ok: false, error: 'invalidated_record' }
    if (cur.revision !== Number(expectedRevision)) return { ok: false, error: 'cas_mismatch' }
    if (expectedDigest && digestOf(cur) !== String(expectedDigest)) return { ok: false, error: 'digest_mismatch' }
    if (!['kept', 'changed'].includes(String(status))) return { ok: false, error: 'invalid_judgment_status' }
    if (status === 'changed') {
      const c = canChangeJudgment({ record: cur, before, after, reason, evidenceRefs, reviewedBy })
      if (!c.ok) return { ok: false, error: c.reason }
      if (!strategyId) return { ok: false, error: 'strategyId_required' }
      if (plan != null && !validPlan(plan)) return { ok: false, error: 'plan_invalid' }
      if (plan == null && !validExpectedAction(expectedAction)) return { ok: false, error: 'expectedAction_required' }
    }
    if (status === 'kept' && (!before || !after)) {
      // kept still needs a source for what was considered; use current judgment if present.
      if (!cur.judgment?.before && !before) return { ok: false, error: 'before_required' }
    }
    const payload = {
      status,
      before: before ?? cur.judgment?.before ?? null,
      after: after ?? cur.judgment?.after ?? null,
      reason: reason ?? null,
      evidenceRefs: evidenceRefs || cur.judgment?.evidenceRefs || [],
      strategyId: strategyId || null,
      expectedAction: expectedAction || null,
      plan: plan || null,
      reviewedBy,
    }
    return append('reviewed', recordId, cur.revision, payload)
  }

  function startChoice({ recordId, scope, expectedRevision, targetTaskId, strategyId, expectedAction, plan = null } = {}) {
    const r = get(recordId, scope)
    if (!r.ok) return r
    const cur = r.record
    if (!cur) return { ok: false, error: 'unknown_record' }
    if (cur.invalidatedAt != null) return { ok: false, error: 'invalidated_record' }
    if (cur.revision !== Number(expectedRevision)) return { ok: false, error: 'cas_mismatch' }
    if (cur.judgment?.status !== 'changed') return { ok: false, error: 'judgment_not_changed' }
    if (!targetTaskId || !strategyId) return { ok: false, error: 'choice_fields_required' }
    if (plan != null && !validPlan(plan)) return { ok: false, error: 'plan_invalid' }
    if (plan == null && !expectedAction) return { ok: false, error: 'expectedAction_required' }
    return append('choice_started', recordId, cur.revision, { targetTaskId: String(targetTaskId), strategyId: String(strategyId), expectedAction: expectedAction || null, plan: plan || null })
  }

  function observeChoice({ recordId, scope, expectedRevision, status, actualEvidenceRefs = [], resultRef = null, completion = null } = {}) {
    const r = get(recordId, scope)
    if (!r.ok) return r
    const cur = r.record
    if (!cur) return { ok: false, error: 'unknown_record' }
    if (cur.invalidatedAt != null) return { ok: false, error: 'invalidated_record' }
    if (cur.revision !== Number(expectedRevision)) return { ok: false, error: 'cas_mismatch' }
    if (!['pending', 'verified', 'abandoned'].includes(String(status))) return { ok: false, error: 'invalid_choice_status' }
    let finalCompletion = completion
    if (cur.choice?.plan) {
      const v = verifyTwoStagePlan({ plan: cur.choice.plan, stepsEvidence: actualEvidenceRefs })
      if (status === 'verified' && !v.ok) return { ok: false, error: 'plan_evidence_not_verified', reason: v.reason }
      finalCompletion = v.completion || completion || null
    } else if (status === 'verified') {
      if (!actualEvidenceRefs.length) return { ok: false, error: 'actual_evidence_required' }
      const m = choiceMatchesExpected({ expectedAction: cur.choice?.expectedAction, actualActions: actualEvidenceRefs })
      if (!m.ok) return { ok: false, error: 'expected_action_not_observed' }
    }
    return append('choice_observed', recordId, cur.revision, { status, actualEvidenceRefs, resultRef, completion: finalCompletion })
  }

  function invalidateScope(scope, reason = 'source_revoked') {
    const r = replay()
    if (!r.ok) return r
    let n = 0
    for (const rec of r.records.values()) {
      if (rec.scope !== String(scope) || rec.invalidatedAt != null) continue
      const got = invalidate({ recordId: rec.id, scope, reason })
      if (got.ok) n++
      else return { ok: false, error: got.error, recordId: rec.id }
    }
    return { ok: true, count: n }
  }

  function invalidate({ recordId, scope, reason, expectedRevision } = {}) {
    const r = get(recordId, scope)
    if (!r.ok) return r
    const cur = r.record
    if (!cur) return { ok: false, error: 'unknown_record' }
    if (cur.invalidatedAt != null) return { ok: true, idempotent: true }
    if (expectedRevision != null && cur.revision !== Number(expectedRevision)) return { ok: false, error: 'cas_mismatch' }
    if (!String(reason || '').trim()) return { ok: false, error: 'reason_required' }
    return append('invalidated', recordId, cur.revision, { reason: String(reason) })
  }

  return { filePath, cap, readEvents, replay, appendObserved, get, list, review, startChoice, observeChoice, invalidate, invalidateScope }
}
