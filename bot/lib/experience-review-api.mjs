// Narrow review API for experience judgments.
import { digestOf } from './experience-judgment-store.mjs'
// The owner is fixed by the caller;
// this module never approves by itself and never triggers an action.
export function createExperienceReviewApi({ store, ownerUid, twoStageEnabled = false } = {}) {
  const owner = String(ownerUid || '')
  const scope = `private:${owner}`

  function list({ limit = 20 } = {}) {
    if (!store || !owner) return { status: 503, body: { ok: false, error: 'owner_or_store_missing' } }
    const r = store.list(scope, limit)
    if (!r.ok) return { status: 500, body: { ok: false, error: r.error } }
    return { status: 200, body: { ok: true, scope, twoStageEnabled: twoStageEnabled === true, items: r.items.map(x => ({ ...x, digest: digestOf(x) })) } }
  }

  function review(body = {}) {
    if (!store || !owner) return { status: 503, body: { ok: false, error: 'owner_or_store_missing' } }
    if (body.scope != null && String(body.scope) !== scope) return { status: 403, body: { ok: false, error: 'scope_fixed' } }
    if (!body.recordId) return { status: 400, body: { ok: false, error: 'recordId_required' } }
    if (!Number.isInteger(Number(body.expectedRevision))) return { status: 400, body: { ok: false, error: 'expectedRevision_required' } }
    if (!body.expectedDigest) return { status: 400, body: { ok: false, error: 'expectedDigest_required' } }
    if (!['kept', 'changed'].includes(String(body.status))) return { status: 400, body: { ok: false, error: 'invalid_status' } }
    if (body.plan && twoStageEnabled !== true) return { status: 400, body: { ok: false, error: 'two_stage_disabled' } }
    const r = store.review({
      recordId: String(body.recordId), scope,
      expectedRevision: Number(body.expectedRevision), expectedDigest: String(body.expectedDigest),
      status: String(body.status), before: body.before, after: body.after, reason: body.reason,
      evidenceRefs: body.evidenceRefs, strategyId: body.strategyId, expectedAction: body.expectedAction, plan: body.plan,
      reviewedBy: owner,
    })
    if (r.ok) return { status: 200, body: { ok: true, scope, revision: r.revision } }
    const status = ['cas_mismatch', 'digest_mismatch', 'invalidated_record'].includes(r.error) ? 409
      : (r.error === 'unknown_record' ? 404 : 400)
    return { status, body: { ok: false, error: r.error } }
  }

  return { list, review, scope }
}
