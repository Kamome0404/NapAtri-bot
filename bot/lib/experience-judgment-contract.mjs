// Experience-judgment contract: pure schema and state rules. No IO, no model.
// The three axes are intentionally separate: outcome, judgment, choice.
export const SCHEMA_VERSION = 1

export const OUTCOME_STATUSES = Object.freeze(['observed', 'succeeded', 'failed', 'outcome_unknown'])
export const JUDGMENT_STATUSES = Object.freeze(['kept', 'changed'])
export const CHOICE_STATUSES = Object.freeze(['pending', 'verified', 'abandoned'])

// Only fixed scenario labels may be used for exact-match retrieval. Never
// replace these with text similarity.
export const SCENARIO_KEYS = Object.freeze([
  'space.write.creative_text',
  'space.draw.image',
  'space.read.old_work',
  'space.edit.work',
  'space.explore.unknown',
])

export const ACTION_OPS = Object.freeze(['write', 'append', 'code', 'read', 'list', 'tree', 'search', 'rename', 'copy', 'delete', 'mkdir'])

const hasText = v => typeof v === 'string' && v.trim().length > 0
const finite = v => typeof v === 'number' && Number.isFinite(v)

function refErrors(refs, label) {
  if (!Array.isArray(refs) || !refs.length) return [`${label}_required`]
  const errors = []
  for (const r of refs) {
    if (!r || typeof r !== 'object') { errors.push(`${label}_shape`); continue }
    if (!['event', 'session', 'task', 'feedback'].includes(String(r.kind || ''))) errors.push(`${label}_kind`)
    if (!hasText(r.eventId) && !hasText(r.sessionId) && !hasText(r.taskId)) errors.push(`${label}_missing_id`)
  }
  return errors
}

export function isScenarioKey(v) { return SCENARIO_KEYS.includes(String(v || '')) }

export const PLAN_STEP_IDS = Object.freeze(['A', 'B'])

export function validPlan(plan) {
  if (!plan || typeof plan !== 'object' || Number(plan.version) !== 1) return false
  if (!Array.isArray(plan.steps) || plan.steps.length !== 2) return false
  const a = plan.steps[0], b = plan.steps[1]
  if (!a || !b) return false
  if (String(a.id) !== 'A' || String(b.id) !== 'B') return false
  if (String(a.operation) !== 'write' || String(b.operation) !== 'write') return false
  if (String(a.artifactSlot) !== 'intermediate' || String(b.artifactSlot) !== 'final') return false
  if (a.dependsOn != null && String(a.dependsOn) !== '') return false
  if (String(b.dependsOn || '') !== 'A') return false
  if (b.requiresReadA != null && typeof b.requiresReadA !== 'boolean') return false
  for (const x of [a, b]) {
    if (x.targetPath != null && !hasText(x.targetPath)) return false
  }
  if (a.targetPath && b.targetPath && String(a.targetPath) === String(b.targetPath)) return false
  return true
}

export function verifyTwoStagePlan({ plan, stepsEvidence = [] } = {}) {
  if (!validPlan(plan)) return { ok: false, reason: 'invalid_plan', completion: 'none' }
  const all = Array.isArray(stepsEvidence) ? stepsEvidence : []
  const rows = all.filter(x => x && x.receiptStatus === 'ok' && (String(x.digest || '').trim() || String(x.op) === 'read'))
  const writeRows = rows.filter(x => String(x.op) === 'write' && Number.isFinite(Number(x.ordinal)))
  const pickWrite = id => writeRows.filter(x => String(x.stepId) === id).sort((a, b) => Number(a.ordinal) - Number(b.ordinal))[0] || null
  const aRows = writeRows.filter(x => String(x.stepId) === 'A')
  if (aRows.length > 1) return { ok: false, status: 'abandoned', completion: 'none', reason: 'A_rewritten', evidence: aRows }
  const a = pickWrite('A'), b = pickWrite('B')
  const pathOk = (step, row) => !step.targetPath || String(row.resolvedPath || '') === String(step.targetPath)
  if (a && !pathOk(plan.steps[0], a)) return { ok: false, reason: 'A_path_mismatch', completion: 'none' }
  if (b && !pathOk(plan.steps[1], b)) return { ok: false, reason: 'B_path_mismatch', completion: 'none' }
  if (a && b) {
    if (a.resolvedPath === b.resolvedPath) return { ok: false, reason: 'same_artifact', completion: 'none' }
    if (!Number.isFinite(Number(a.ordinal)) || !Number.isFinite(Number(b.ordinal)) || Number(a.ordinal) >= Number(b.ordinal)) {
      return { ok: false, reason: 'order_violation', completion: 'none' }
    }
    if (plan.steps[1].requiresReadA === true) {
      const readA = rows.find(x => String(x.op) === 'read'
        && String(x.resolvedPath || '') === String(plan.steps[0].targetPath || '')
        && Number.isFinite(Number(x.ordinal))
        && Number(a.ordinal) < Number(x.ordinal)
        && Number(x.ordinal) < Number(b.ordinal))
      if (!readA) return { ok: false, status: 'abandoned', completion: 'none', reason: 'B_read_A_missing', evidence: [a, b] }
      return { ok: true, status: 'verified', completion: 'complete', reason: 'two_steps_verified', evidence: [a, readA, b] }
    }
    return { ok: true, status: 'verified', completion: 'complete', reason: 'two_steps_verified', evidence: [a, b] }
  }
  if (a) return { ok: false, status: 'abandoned', completion: 'A_only', reason: 'partial_only', evidence: [a] }
  if (b) return { ok: false, status: 'abandoned', completion: 'none', reason: 'dependency_missing', evidence: [b] }
  return { ok: false, status: 'abandoned', completion: 'none', reason: 'no_artifact', evidence: [] }
}

export function validateRecord(record) {
  const e = []
  if (!record || typeof record !== 'object') return ['record_shape']
  if (Number(record.schema) !== SCHEMA_VERSION) e.push('schema')
  if (!hasText(record.id)) e.push('id')
  if (!hasText(record.scope) || !hasText(record.uid)) e.push('scope')
  if (!hasText(record.taskId) || !hasText(record.sessionId)) e.push('task_session')
  if (!finite(record.observedAt) || record.observedAt <= 0) e.push('observedAt')
  if (!isScenarioKey(record.scenarioKey)) e.push('scenarioKey')
  if (!Number.isInteger(record.revision) || record.revision < 1) e.push('revision')
  e.push(...refErrors(record.sourceRefs, 'sourceRefs'))

  const o = record.outcome
  if (!o || !OUTCOME_STATUSES.includes(String(o.status))) e.push('outcome_status')
  if (o && ['succeeded', 'failed'].includes(String(o.status)) && (!Array.isArray(o.evidenceRefs) || !o.evidenceRefs.length)) e.push('outcome_evidence')
  if (o && String(o.status) === 'succeeded' && o.satisfaction === 'unknown') {
    // A verified tool action is not automatically user satisfaction.
    // This field is optional, but when present it must be explicit.
  }

  const j = record.judgment
  if (!j || typeof j !== 'object') e.push('judgment')
  else {
    if (j.status != null && !JUDGMENT_STATUSES.includes(String(j.status))) e.push('judgment_status')
    if (String(j.status) === 'changed') {
      if (!hasText(j.before)) e.push('judgment_before_required')
      if (!hasText(j.after)) e.push('judgment_after_required')
      if (!hasText(j.reason)) e.push('judgment_reason_required')
      e.push(...refErrors(j.evidenceRefs, 'judgment_evidenceRefs'))
      if (!hasText(j.reviewedBy)) e.push('judgment_reviewedBy_required')
      if (!finite(j.reviewedAt) || j.reviewedAt <= 0) e.push('judgment_reviewedAt_required')
    }
  }

  const c = record.choice
  if (!c || typeof c !== 'object') e.push('choice')
  else {
    if (c.status != null && !CHOICE_STATUSES.includes(String(c.status))) e.push('choice_status')
    if (c.plan != null && !validPlan(c.plan)) e.push('choice_plan_invalid')
    if (String(c.status) === 'pending') {
      if (!hasText(c.targetTaskId)) e.push('choice_targetTaskId_required')
      if (!hasText(c.strategyId)) e.push('choice_strategyId_required')
      if (c.plan == null && !validExpectedAction(c.expectedAction)) e.push('choice_expectedAction_required')
    }
    if (c.completion != null && !['none', 'A_only', 'complete'].includes(String(c.completion))) e.push('choice_completion_invalid')
    if (String(c.status) === 'verified' && (!Array.isArray(c.actualEvidenceRefs) || !c.actualEvidenceRefs.length)) {
      e.push('choice_actual_evidence_required')
    }
  }
  if (record.invalidatedAt != null && (!finite(record.invalidatedAt) || !hasText(record.invalidReason))) e.push('invalidated_shape')
  return e
}

export function validExpectedAction(action) {
  if (!action || typeof action !== 'object') return false
  if (!ACTION_OPS.includes(String(action.operation || ''))) return false
  if (!hasText(action.targetKind)) return false
  return true
}

export function makeRecordId({ scope, taskId, sessionId }) {
  const clean = v => String(v || '').replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 80)
  return `exp:${clean(scope)}:${clean(taskId)}:${clean(sessionId)}`
}

export function createObservedDraft({
  id, scope, uid, taskId, promiseId = null, sessionId, observedAt,
  scenarioKey, sourceRefs = [], outcome = null, judgment = null, choice = null,
} = {}) {
  const record = {
    schema: SCHEMA_VERSION,
    id: id || makeRecordId({ scope, taskId, sessionId }),
    scope: String(scope || ''),
    uid: String(uid || ''),
    taskId: String(taskId || ''),
    promiseId: promiseId || null,
    sessionId: String(sessionId || ''),
    observedAt: Number(observedAt),
    scenarioKey: String(scenarioKey || ''),
    revision: 1,
    sourceRefs,
    outcome: outcome || { status: 'observed', evidenceRefs: [] },
    judgment: judgment || { status: null, before: null, after: null, reason: null, evidenceRefs: [], reviewedBy: null, reviewedAt: null },
    choice: choice || { status: null, targetTaskId: null, strategyId: null, expectedAction: null, actualEvidenceRefs: [], resultRef: null },
    invalidatedAt: null,
    invalidReason: null,
  }
  return { ok: validateRecord(record).length === 0, errors: validateRecord(record), record }
}

// Only a reviewed judgment may change. Before must be a sourced statement; the
// model cannot invent a prior self just to claim growth.
export function canChangeJudgment({ record, before, after, reason, evidenceRefs = [], reviewedBy } = {}) {
  if (!record || String(record.judgment?.status || '') === 'changed') return { ok: false, reason: 'already_changed' }
  if (!hasText(before)) return { ok: false, reason: 'before_required' }
  if (!hasText(after)) return { ok: false, reason: 'after_required' }
  if (!hasText(reason)) return { ok: false, reason: 'reason_required' }
  if (!Array.isArray(evidenceRefs) || !evidenceRefs.length) return { ok: false, reason: 'evidence_required' }
  if (!hasText(reviewedBy)) return { ok: false, reason: 'review_required' }
  return { ok: true, reason: 'ok' }
}

// Exact action matching only. This proves the pre-registered action happened;
// it never proves the outcome was better.
export function choiceMatchesExpected({ expectedAction, actualActions = [] } = {}) {
  if (!validExpectedAction(expectedAction)) return { ok: false, reason: 'invalid_expected' }
  const rows = (Array.isArray(actualActions) ? actualActions : []).filter(a => !a?.failed && ACTION_OPS.includes(String(a?.op || a?.operation || '').trim()))
  const sameOp = rows.filter(a => String(a.op || a.operation) === String(expectedAction.operation))
  const match = sameOp.some(a => !expectedAction.targetKind || String(a.targetKind || '') === String(expectedAction.targetKind))
  return {
    ok: match,
    reason: match ? 'matched_action' : (sameOp.length ? 'target_mismatch' : 'not_observed'),
  }
}
