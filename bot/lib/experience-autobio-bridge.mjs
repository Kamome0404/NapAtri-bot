// Pure source validation for the B bridge. No model, no writes.
export function canonicalHippocampusEventId(raw) {
  const id = String(raw || '').trim()
  if (!id) return ''
  if (id.startsWith('qq:') && id.endsWith(':in')) return id
  return `qq:${id}:in`
}

export function selectAutobioEventRefs({ record, owner, eventExists } = {}) {
  const scope = `private:${String(owner || '')}`
  const out = []
  for (const ref of Array.isArray(record?.sourceRefs) ? record.sourceRefs : []) {
    if (!ref || ref.kind !== 'event' || !ref.eventId) continue
    if (String(ref.scope || '') !== scope) continue
    const raw = String(ref.eventId)
    const canonical = canonicalHippocampusEventId(raw)
    if (typeof eventExists !== 'function' || !eventExists(canonical)) continue
    if (!out.some(x => x.eventId === raw)) out.push({ kind: 'event', eventId: raw })
  }
  return out
}
