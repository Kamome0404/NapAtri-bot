// Narrow Space <-> experience bridge. It only observes owner-bound tasks and
// injects at most one reviewed suggestion; it never gates free Space sessions.
import {
  inferSpaceScenario, extractSpaceObserved, selectExperienceChoice,
  formatChoiceContext, formatTwoStageContext, verifyChoiceFromTranscript, verifyTwoStagePlan,
} from './experience-judgment.mjs'

export function createExperienceSpaceLink({ store, ownerUid, now = Date.now, log = () => {}, twoStageEnabled = false } = {}) {
  const owner = String(ownerUid || '')
  const scope = `private:${owner}`
  let current = null
  let block = ''

  function makePlanInstance(plan, taskId, recordId) {
    const safe = v => String(v || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)
    const suffix = `${safe(taskId)}`.slice(-20)
    const steps = plan.steps.map(step => ({
      ...step,
      targetPath: `创作/经历-${safe(recordId)}-${suffix}-${step.id}.txt`,
    }))
    return { version: 1, steps }
  }

  function start({ taskText = '', taskId = '' } = {}) {
    current = null
    block = ''
    if (!store || !owner || !taskId || !String(taskText || '').trim()) return ''
    const scenarioKey = inferSpaceScenario({ taskText })
    current = { recordId: null, targetTaskId: String(taskId), taskText: String(taskText), scenarioKey }
    const listed = store.list(scope, 100)
    if (!listed.ok) { try { log(`[经历] 读取跳过：${listed.error}`) } catch {}; return '' }
    const picked = selectExperienceChoice({ records: listed.items, scope, scenarioKey, now: now() })
    if (!picked.selected) return ''
    const rec = picked.selected
    if (rec.choice?.plan && !twoStageEnabled) return ''
    const plan = rec.choice?.plan ? makePlanInstance(rec.choice.plan, taskId, rec.id) : null
    const started = store.startChoice({
      recordId: rec.id, scope, expectedRevision: rec.revision,
      targetTaskId: String(taskId), strategyId: rec.choice.strategyId,
      expectedAction: plan ? null : rec.choice.expectedAction, plan,
    })
    if (!started.ok) { try { log(`[经历] 选择登记失败：${started.error}`) } catch {}; return '' }
    current = { recordId: rec.id, targetTaskId: String(taskId), taskText: String(taskText), scenarioKey, plan: plan || null }
    block = plan ? formatTwoStageContext(rec, plan) : formatChoiceContext(rec)
    try { log(`[经历] 本次选择=${rec.id} strategy=${rec.choice.strategyId}`) } catch {}
    return block
  }

  function experiencePlan() { return current?.plan || null }

  function experienceBlock() {
    if (!current?.recordId) return ''
    try {
      const got = store.get(current.recordId, scope)
      if (!got.ok || !got.record || got.record.invalidatedAt != null) {
        block = ''
        current = null
        return ''
      }
    } catch { block = ''; current = null; return '' }
    return block
  }

  function abort(reason = 'space_aborted') {
    const active = current
    current = null
    block = ''
    if (!store || !active) return { ok: true, skipped: 'no_active_choice' }
    try {
      const got = store.get(active.recordId, scope)
      if (!got.ok || !got.record || got.record.invalidatedAt != null) return { ok: true, skipped: 'record_unavailable' }
      const r = store.observeChoice({
        recordId: got.record.id, scope, expectedRevision: got.record.revision,
        status: 'abandoned', actualEvidenceRefs: [], resultRef: `aborted:${String(reason).slice(0, 80)}`,
      })
      try { log(`[经历] 选择中止 ${r.ok ? 'abandoned' : r.error}`) } catch {}
      return { ok: r.ok, status: 'abandoned', error: r.error || null }
    } catch (e) { return { ok: false, error: String(e?.message || e) } }
  }

  function end({ taskBound = false, boundTaskId = '', taskEventKey = '', transcript = [], outcome, sessionId = '', selfGoal = '', stepsEvidence = [] } = {}) {
    const taskId = String(boundTaskId || '')
    const bound = taskBound === true && !!taskId
    const active = current
    if (active && active.recordId && active.targetTaskId !== taskId) {
      // The pending choice belongs to another task; settle it instead of
      // silently leaving it pending forever.
      try { abort('task_id_mismatch') } catch {}
    }
    current = null
    block = ''
    if (!store || !owner) return { ok: true, skipped: 'no_store' }

    // Self-directed free session: her own goal is the pre-registered task.
    if (!bound) {
      const goal = String(selfGoal || '').trim()
      if (!goal) return { ok: true, skipped: 'no_goal' }
      try {
        const e = extractSpaceObserved({
          scope, uid: owner, taskId: `self:${String(sessionId || '')}`, sessionId: String(sessionId || ''),
          taskText: goal, transcript, outcome, observedAt: now(),
        })
        if (!e.ok) return { ok: false, error: e.error }
        e.record.goalText = goal.slice(0, 120)
        const a = store.appendObserved(e.record)
        try { log(`[经历] 自定目标 ${a.ok ? e.record.id : a.error} outcome=${e.record.outcome.status}`) } catch {}
        return { ok: a.ok, selfObserved: a.ok ? { id: e.record.id, idempotent: a.idempotent === true, outcome: e.record.outcome.status } : { error: a.error } }
      } catch (e) { return { ok: false, error: String(e?.message || e) } }
    }

    let observed = null
    try {
      const keyParts = String(taskEventKey || '').split(':')
      const sourceEventId = keyParts.pop()
      const sourceScope = keyParts.join(':')
      const e = extractSpaceObserved({
        scope, uid: owner, taskId, sessionId: String(sessionId || ''),
        taskText: active?.taskText || '', transcript, outcome, observedAt: now(), sourceEventId, sourceScope,
      })
      if (e.ok) {
        if (active?.taskText) e.record.goalText = String(active.taskText).slice(0, 120)
        const a = store.appendObserved(e.record)
        observed = a.ok ? { id: e.record.id, idempotent: a.idempotent === true, outcome: e.record.outcome.status } : { error: a.error }
      } else observed = { error: e.error }
      try { log(`[经历] 观察 ${observed?.id || observed?.error || 'none'} outcome=${observed?.outcome || '-'}`) } catch {}
    } catch (e) { observed = { error: String(e?.message || e) } }

    let choice = null
    if (active && active.targetTaskId === taskId) {
      try {
        const got = store.get(active.recordId, scope)
        if (got.ok && got.record && got.record.invalidatedAt == null) {
          if (active.plan) {
            const v = verifyTwoStagePlan({ plan: active.plan, stepsEvidence })
            const status = v.ok ? 'verified' : 'abandoned'
            const r = store.observeChoice({
              recordId: got.record.id, scope, expectedRevision: got.record.revision,
              status, completion: v.completion, actualEvidenceRefs: v.evidence || [],
              resultRef: `task:${taskId}`,
            })
            choice = { status, completion: v.completion, reason: v.reason, ok: r.ok, error: r.error || null }
          } else {
            const v = verifyChoiceFromTranscript({ record: got.record, transcript })
            if (v.status === 'verified' || v.status === 'abandoned') {
              const r = store.observeChoice({
                recordId: got.record.id, scope, expectedRevision: got.record.revision,
                status: v.status, actualEvidenceRefs: v.actions, resultRef: `task:${taskId}`,
              })
              choice = { status: v.status, ok: r.ok, error: r.error || null }
            } else {
              const r = store.observeChoice({
                recordId: got.record.id, scope, expectedRevision: got.record.revision,
                status: 'abandoned', actualEvidenceRefs: [], resultRef: `task:${taskId}:no_action`,
              })
              choice = { status: 'abandoned', ok: r.ok, error: r.error || null }
            }
          }
          try { log(`[经历] 选择验证 ${choice.status}${choice.error ? ' ' + choice.error : ''}`) } catch {}
        }
      } catch (e) { choice = { status: 'error', error: String(e?.message || e) } }
    }
    return { ok: true, observed, choice }
  }

  return { start, experienceBlock, experiencePlan, end, abort, current: () => current }
}
