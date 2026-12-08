// S7 read model: separate wanted / scheduled / running / unknown across existing modules.
// No scheduler, no auto execution, no prompt injection.
export function buildPlanStatus({ tasks = [], v5 = null, now = Date.now() } = {}) {
  const map = {
    open: 'wanted', pending: 'scheduled', scheduled: 'scheduled', running: 'running',
    unknown: 'unknown', done: 'done', finished: 'done', expired: 'expired', cancelled: 'cancelled', rejected: 'rejected',
  }
  const items = []
  const seen = new Set()
  for (const t of Array.isArray(tasks) ? tasks : []) {
    const id = String(t?.id || t?.key || '')
    if (!id || seen.has(id)) continue
    seen.add(id)
    const state = map[String(t.status || '')] || 'unknown'
    items.push({
      id, source: String(t.source || 'unknown'), state,
      whatRedacted: String(t.whatRedacted || '').slice(0, 120),
      createdAt: Number(t.created) || 0, due: t.dueAtOrDate || null,
      capabilities: { cancel: state === 'scheduled' && t.source === 'space', resume: false, export: true },
    })
  }
  if (v5?.agenda) {
    const a = v5.agenda
    const state = map[String(a.state || '')] || 'unknown'
    const id = String(a.id || 'v5')
    if (!seen.has(`v5:${id}`)) {
      items.push({
        id, source: 'v5', state,
        whatRedacted: String(a.text || '').slice(0, 120),
        createdAt: Number(a.not_before) || 0, due: null,
        capabilities: { cancel: state === 'scheduled', resume: false, export: true },
      })
    }
  }
  const counts = { wanted: 0, scheduled: 0, running: 0, unknown: 0, done: 0, expired: 0, cancelled: 0, rejected: 0 }
  for (const x of items) counts[x.state] = (counts[x.state] || 0) + 1
  return { schema: 'atori-autonomy-plans-v1', ok: true, sampledAt: now, counts, items, caveats: ['read-only', 'no-auto-execution', 'no-prompt-injection'] }
}
