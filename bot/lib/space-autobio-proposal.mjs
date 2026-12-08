// Deterministic B-stage proposal text. No model call: it only turns a real
// Space observation into a cautious role_idea candidate that still needs the
// owner's approve/reject.
export function buildSpaceObservedProposal(record) {
  const goal = String(record?.goalText || '').trim()
  if (!goal) return ''
  const digest = String(record?.outcome?.evidenceRefs?.[0]?.digest || '')
  const ops = new Set(digest.split(',').map(x => x.trim()).filter(Boolean))
  const did = []
  if (ops.has('write')) did.push('写')
  if (ops.has('read')) did.push('读回')
  if (ops.has('code')) did.push('用代码做')
  if (!did.length) return ''
  const text = `这次「${goal.slice(0, 70)}」我做了：${did.join('、')}。下次遇到同类任务，先确认目标、字数和保存位置，再动手，做完读回检查。`
  return text.slice(0, 200)
}
