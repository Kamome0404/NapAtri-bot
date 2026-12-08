import { isArchived, stateWeight } from './memory-state-contract.mjs'

// Pure injection policy. It only decides what to use from already-read candidates;
// it never writes, deletes, archives or calls a model. Existing score already
// contains retention/forgetting, so this module does not apply age decay again.
export function selectMemoryInjection({ candidates = [], queryKind = 'ordinary', now = Date.now(), policy = {} } = {}) {
  const t = Number(now)
  const maxItems = 1
  const decisions = []
  const valid = []
  if (!Number.isFinite(t)) {
    return {
      selected: null, maxItems,
      decisions: (Array.isArray(candidates) ? candidates : []).map(c => ({
        eventKey: String(c?.eventId || '') || null, inject: false, baseScore: null, adjustedScore: null,
        reasons: ['invalid_now'], archiveSuggested: false, summarySuggested: false,
      })),
    }
  }
  const minScore = Number(policy?.minScore)
  const hasMin = Number.isFinite(minScore)

  for (const raw of Array.isArray(candidates) ? candidates : []) {
    const c = raw && typeof raw === 'object' ? raw : {}
    const eventId = String(c.eventId || '').trim()
    const at = Number(c.at)
    const score = Number(c.score)
    const weight = stateWeight(c.memoryState)
    const adjusted = Number.isFinite(score) ? score * weight : NaN
    const reasons = []
    let inject = true
    if (!eventId) { inject = false; reasons.push('invalid_event_id') }
    if (c.at == null || c.at === '' || !Number.isFinite(at) || at > t) { inject = false; reasons.push('invalid_or_future_at') }
    if (c.sourceCurrent === false) { inject = false; reasons.push('source_not_current') }
    if (!c.time || c.time.available !== true) { inject = false; reasons.push('time_unavailable') }
    if (!String(c.text || '').trim()) { inject = false; reasons.push('empty_text') }
    if (!Number.isFinite(score)) { inject = false; reasons.push('invalid_score') }
    if (isArchived(c.memoryState) && queryKind !== 'explicit_history') { inject = false; reasons.push('archived') }
    if (c.memoryState?.sourceValidity && c.memoryState.sourceValidity !== 'current') { inject = false; reasons.push(c.memoryState.sourceValidity === 'invalidated' ? 'source_invalidated' : 'source_unknown') }
    if (inject && queryKind !== 'explicit_history' && hasMin && score < minScore) {
      inject = false
      reasons.push('below_min_score')
    }
    const decision = {
      eventKey: eventId || null,
      inject: false,
      baseScore: Number.isFinite(score) ? score : null,
      adjustedScore: Number.isFinite(adjusted) ? adjusted : null,
      reasons,
      archiveSuggested: false,
      summarySuggested: false,
    }
    decisions.push(decision)
    if (inject) valid.push({ candidate: c, decision })
  }

  valid.sort((a, b) => Number(b.decision.adjustedScore) - Number(a.decision.adjustedScore)
    || Number(b.candidate.at) - Number(a.candidate.at)
    || String(a.candidate.eventId).localeCompare(String(b.candidate.eventId)))

  const chosen = valid[0] || null
  for (const { decision } of valid) {
    if (chosen && decision === chosen.decision) {
      decision.inject = true
      decision.reasons = ['selected_top_score']
    } else {
      decision.inject = false
      decision.reasons = ['not_selected']
    }
  }

  return {
    selected: chosen ? chosen.candidate : null,
    maxItems,
    decisions,
  }
}
