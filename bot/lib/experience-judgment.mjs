// Pure extraction/selection for the first experience slice. No IO, no model.
import {
  SCENARIO_KEYS, ACTION_OPS, createObservedDraft, canChangeJudgment, choiceMatchesExpected, verifyTwoStagePlan, validPlan,
} from './experience-judgment-contract.mjs'

export { verifyTwoStagePlan }

const FAIL_LINE = /^(?:失败|跑失败|没写|现在不能跑|不认识|只读模式)/

export function inferSpaceScenario({ taskText = '', transcript = [] } = {}) {
  const t = String(taskText || '')
  if (/(画|图|png|image|插图)/i.test(t)) return 'space.draw.image'
  if (/(读|翻|旧稿|旧作|重读)/.test(t)) return 'space.read.old_work'
  if (/(改|修|重写|调整|edit)/i.test(t)) return 'space.edit.work'
  if (/(写|创作|故事|诗|文|一段|短篇)/.test(t)) return 'space.write.creative_text'
  return 'space.explore.unknown'
}

export function parseTranscriptActions(transcript = []) {
  const out = []
  for (const raw of Array.isArray(transcript) ? transcript : []) {
    const s = String(raw || '').trim()
    const m = /^([a-z]+)\s/.exec(s)
    if (!m || !ACTION_OPS.includes(m[1])) continue
    const failed = FAIL_LINE.test(s.slice(s.indexOf('→') + 1).trim())
    const op = m[1]
    const t = s.toLowerCase()
    const targetKind = op === 'code'
      ? (/(\.png|\.jpg|\.jpeg|\.webp|savefig|图存在)/i.test(t) ? 'image' : 'unknown')
      : (['write', 'append'].includes(op)
        ? (/(创作|故事|诗|短篇|\.txt|\.md|一段|短文)/i.test(t) ? 'creative_text' : 'work')
        : (/旧稿|旧作|重读|创作/.test(t) ? 'old_work' : 'unknown'))
    out.push({ op, targetKind, raw: s.slice(0, 180), failed })
  }
  return out
}

export function outcomeFromSpace({ outcome, transcript = [] } = {}) {
  const actions = parseTranscriptActions(transcript)
  if (actions.some(a => a.failed)) return 'failed'
  if (String(outcome) === 'no-action-failure') return 'failed'
  if (String(outcome) === 'indeterminate') return 'outcome_unknown'
  return 'observed'
}

export function extractSpaceObserved({
  scope, uid, taskId, sessionId, taskText = '', transcript = [], outcome,
  observedAt = Date.now(), promiseId = null, sourceEventId = '', sourceScope = '',
} = {}) {
  if (!scope || !uid || !taskId || !sessionId) return { ok: false, error: 'identity_required' }
  const actions = parseTranscriptActions(transcript)
  const scenarioKey = inferSpaceScenario({ taskText, transcript })
  if (!SCENARIO_KEYS.includes(scenarioKey)) return { ok: false, error: 'scenario_invalid' }
  const status = outcomeFromSpace({ outcome, transcript })
  const evidenceRefs = actions.length
    ? [{ kind: 'session', sessionId: String(sessionId), digest: String(actions.map(a => a.op).join(',')) }]
    : [{ kind: 'session', sessionId: String(sessionId), digest: String(outcome || 'none') }]
  const sourceRefs = [{ kind: 'session', sessionId: String(sessionId), digest: evidenceRefs[0].digest }]
  if (String(sourceEventId || '').trim()) sourceRefs.push({ kind: 'event', eventId: String(sourceEventId).trim(), scope: String(sourceScope || '') })
  const draft = createObservedDraft({
    scope, uid, taskId, promiseId, sessionId, observedAt, scenarioKey,
    sourceRefs,
    outcome: { status, evidenceRefs },
  })
  return draft.ok ? { ok: true, record: draft.record, scenarioKey, actions, outcome: status } : { ok: false, error: 'invalid_draft', errors: draft.errors }
}

// Selection is exact-match and human-reviewed only. Source validity is checked
// again by the caller (main) right before prompt injection.
export function selectExperienceChoice({ records = [], scope, scenarioKey, now = Date.now(), maxItems = 1 } = {}) {
  if (!scope || !SCENARIO_KEYS.includes(String(scenarioKey || ''))) return { ok: true, selected: null, reason: 'invalid_scope_or_scenario' }
  const rows = (Array.isArray(records) ? records : [])
    .filter(r => r && r.scope === String(scope))
    .filter(r => r.scenarioKey === String(scenarioKey))
    .filter(r => r.invalidatedAt == null)
    .filter(r => r.judgment?.status === 'changed')
    .filter(r => r.choice?.status == null)
    .filter(r => r.choice?.strategyId && (r.choice?.expectedAction || validPlan(r.choice?.plan)))
    .filter(r => Number(r.observedAt) <= now)
    .sort((a, b) => Number(b.observedAt) - Number(a.observedAt) || String(b.id).localeCompare(String(a.id)))
  const selected = rows.slice(0, Math.max(1, Math.min(3, Number(maxItems) || 1)))
  return { ok: true, selected: selected[0] || null, candidates: selected, reason: selected.length ? 'matched' : 'none' }
}

export function formatChoiceContext(record, maxChars = 180) {
  if (!record?.choice?.strategyId || !record?.choice?.expectedAction) return ''
  const expected = record.choice.expectedAction
  const action = `${expected.operation}${expected.targetKind ? ' / ' + expected.targetKind : ''}`
  const text = `上次同类任务：${String(record.judgment?.after || record.judgment?.before || '').slice(0, 60)}
可以试试：${String(record.choice.strategyId).slice(0, 50)}（预期动作：${action}）
这只是上次的建议，可以不采纳；当前主人的要求优先。`
  const a = Array.from(text)
  return a.length > maxChars ? a.slice(0, maxChars - 1).join('') + '…' : text
}

export function formatTwoStageContext(record, plan, maxChars = 220) {
  if (!plan || !Array.isArray(plan.steps) || plan.steps.length !== 2) return ''
  const a = plan.steps.find(x => x.id === 'A'), b = plan.steps.find(x => x.id === 'B')
  if (!a || !b) return ''
  const text = `上次认为可以试试：${String(record?.judgment?.after || '').slice(0, 60)}
A 先写中间产物：${a.targetPath || '（未定）'}（stepId=A）
B 再写最终产物：${b.targetPath || '（未定）'}（stepId=B）
先 A 后 B。可以不采用；当前主人的要求优先。`
  const arr = Array.from(text)
  return arr.length > maxChars ? arr.slice(0, maxChars - 1).join('') + '…' : text
}

export function verifyChoiceFromTranscript({ record, transcript = [] } = {}) {
  if (!record?.choice?.expectedAction) return { status: 'abandoned', reason: 'no_expected_action' }
  const actions = parseTranscriptActions(transcript)
  const m = choiceMatchesExpected({ expectedAction: record.choice.expectedAction, actualActions: actions })
  if (m.ok) return { status: 'verified', reason: 'matched_action', actions }
  if (actions.length) return { status: 'abandoned', reason: 'different_action', actions }
  return { status: 'pending', reason: 'no_action', actions }
}

export function canPromoteJudgment(args) { return canChangeJudgment(args) }
