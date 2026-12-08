// Pure group-thread selector. No model calls, no shared mutable state.
// Selects: current message, its reply-parent chain, and same-target bot/user
// round-trips inside a bounded time window. It never guesses topic changes.
export function buildGroupThread({ items, target, selfId, windowMs = 120000, max = 8, now = Date.now() } = {}) {
  if (!Array.isArray(items) || !target) return []
  const uid = String(target.uid || '')
  const self = String(selfId || '')
  const currentId = target.msgId == null ? '' : String(target.msgId)
  const rows = items.filter(Boolean)
  const byId = new Map(rows.filter(m => m.msgId != null).map(m => [String(m.msgId), m]))
  const picked = new Map()

  const add = (m) => {
    if (!m) return
    const key = m.msgId != null ? 'id:' + String(m.msgId) : 'obj:' + rows.indexOf(m)
    if (!picked.has(key)) picked.set(key, m)
  }

  // Current message first (or the last row if the caller has not appended yet).
  const targetLooksReal = !!(target && (target.uid || target.text || target.msgId))
  const current = (currentId && byId.get(currentId)) || (targetLooksReal ? target : (rows[rows.length - 1] || null))
  if (current) add(current)
  const mustKeep = new Set()
  const keepKey = (m) => m && m.msgId != null ? 'id:' + String(m.msgId) : 'obj:' + rows.indexOf(m)
  if (current) mustKeep.add(keepKey(current))
  const tAt = (current && Number.isFinite(Number(current.at))) ? Number(current.at) : (Number.isFinite(Number(target.at)) ? Number(target.at) : now)

  // Full reply-parent chain. A parent that explicitly points at another person
  // is evidence, not a licence to pull that person's unrelated messages.
  let cursor = current
  const seen = new Set()
  let depth = 0
  while (cursor && depth < 3 && (cursor.replyId != null || cursor.replyTo != null)) {
    depth++
    const parentRef = cursor.replyId != null && String(cursor.replyId) !== '' ? cursor.replyId : cursor.replyTo
    const id = String(parentRef == null ? '' : parentRef)
    if (!id || seen.has(id)) break
    seen.add(id)
    const parent = byId.get(id)
    if (!parent) break
    add(parent)
    mustKeep.add(keepKey(parent))
    cursor = parent
  }

  // Same-target recent round-trips: the target's own recent lines and bot lines
  // explicitly addressed to this target. Other people stay out.
  for (const m of rows) {
    const at = Number(m.at || 0)
    if (at > tAt || tAt - at > windowMs) continue
    const isTarget = !m.self && String(m.uid || '') === uid
    const isToTarget = m.self && String(m.toUid || '') !== '' && String(m.toUid) === uid
    if (isTarget || isToTarget) add(m)
  }

  const list = [...picked.values()].sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0) || String(a.msgId || '').localeCompare(String(b.msgId || '')))
  const cap = Math.max(1, max)
  if (list.length <= cap) return list
  const kept = list.filter(m => mustKeep.has(keepKey(m)))
  const rest = list.filter(m => !mustKeep.has(keepKey(m))).slice(-Math.max(0, cap - kept.length))
  return [...kept, ...rest].sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0) || String(a.msgId || '').localeCompare(String(b.msgId || '')))
}


// Give the already-selected reply a little context around its recent thread.
// These lines are prompt-only context, not thread evidence or reply targets.
export function selectGroupAsides({ items, thread, target, selfId } = {}) {
  const uid = String(target?.uid || '')
  const msgId = String(target?.msgId ?? '')
  if (!uid || !msgId || !Array.isArray(items) || !Array.isArray(thread)) return []
  const currentIndex = items.findLastIndex(m => m && !m.self && String(m.uid) === uid && String(m.msgId ?? '') === msgId)
  if (currentIndex < 1) return []
  const currentAt = Number(items[currentIndex].at)
  if (!Number.isFinite(currentAt) || currentAt <= 0) return []

  const threadIds = new Set(thread.map(m => String(m?.msgId ?? '')).filter(Boolean))
  const recent = items.slice(Math.max(0, currentIndex - 6), currentIndex).filter(m => {
    const at = Number(m?.at)
    return Number.isFinite(at) && at > 0 && at <= currentAt && currentAt - at <= 30_000
  })
  const anchor = recent.findIndex(m => threadIds.has(String(m.msgId ?? '')))
  if (anchor < 0) return []

  const self = String(selfId ?? '')
  return recent.slice(anchor + 1).filter(m => {
    const id = String(m.msgId ?? '')
    const parent = String(m.replyId || m.replyTo || '')
    const from = String(m.uid || '')
    return id && !threadIds.has(id) && from && from !== uid && from !== self && !m.self && !m.noReply
      && (!parent || threadIds.has(parent))
      && !(Array.isArray(m.atIds) && m.atIds.some(to => String(to) !== uid && String(to) !== self))
      && String(m.text || '').trim()
  }).slice(-2)
}

export function formatGroupReplyInput({ items, thread, target, selfId, currentText = '' } = {}) {
  const asides = selectGroupAsides({ items, thread, target, selfId }).map(m => ({
    speaker: String(m.name || '群友').replace(/\s+/g, ' ').trim().slice(0, 24),
    text: String(m.text).replace(/\s+/g, ' ').trim().slice(0, 120),
  }))
  if (!asides.length) return currentText
  return `【同群旁话】${JSON.stringify(asides)}\n【当前发言】${currentText}`
}

export function formatGroupThread(rows) {
  if (!Array.isArray(rows) || !rows.length) return ''
  return rows.map(m => {
    const who = m.self ? '你' : String(m.name || m.uid || '某人')
    const uid = m.uid != null ? `(${String(m.uid)})` : ''
    const parent = (m.replyId != null && String(m.replyId) !== '') ? String(m.replyId) : (m.replyTo != null ? String(m.replyTo) : '')
    const idTag = m.msgId != null ? `[#${String(m.msgId)}]` : ''
    const raw = String(m.text || '').replace(/\s+/g, ' ')
    const text = raw.length > 120 ? raw.slice(0, 120) + '…' : raw
    return `${who}${uid}${idTag}${parent ? `（回复#${parent}）` : ''}：${text}`
  }).join('\n').slice(0, 1800)
}
