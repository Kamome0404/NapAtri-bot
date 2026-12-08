// Origin is captured from QQ, never inferred from what a message says. No new store.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'

const QQ = /^[1-9][0-9]{4,19}$/u
const MESSAGE = /^-?[1-9][0-9]{0,19}$/u
const id = (value, pattern = QQ) => (typeof value === 'string' || Number.isSafeInteger(value)) && pattern.test(String(value)) ? String(value) : ''
const stamp = n => Number.isSafeInteger(n) && n > 0 && n <= 8_640_000_000_000_000 ? n : null
const display = value => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 48) : ''
const digest = value => createHash('sha256').update(value).digest('hex')
const scopeFor = (gid, uid) => gid === 'private' ? (uid ? `private:${uid}` : '') : id(gid) ? `group:${gid}` : ''

export function qqConversationOrigin(packet, selfId, now = Date.now()) {
  const uid = id(packet?.user_id), account = id(packet?.self_id), eventId = id(packet?.message_id, MESSAGE)
  if (packet?.post_type !== 'message' || !uid || !eventId || !account || account !== id(selfId) || uid === account ||
      (packet.sender?.user_id != null && id(packet.sender.user_id) !== uid)) return null
  const scope = packet.message_type === 'group' && id(packet.group_id) ? `group:${packet.group_id}`
    : packet.message_type === 'private' && packet.group_id == null ? `private:${uid}` : ''
  if (!scope) return null
  const seconds = Number(packet.time), at = stamp(seconds * 1_000)
  return { version: 1, scope, uid, account, eventId,
    speaker: display(packet.sender?.card) || display(packet.sender?.nickname),
    spokenAt: Number.isSafeInteger(seconds) && at && at <= now + 4_000 ? at : null }
}

export function conversationOrigin(value, { scope, uid, eventId } = {}) {
  if (value?.version !== 1 || typeof scope !== 'string' || !id(uid) || !id(eventId, MESSAGE) ||
      value.scope !== scope || value.uid !== uid || value.eventId !== eventId || !id(value.account) || value.account === uid ||
      (scope !== `private:${uid}` && !(scope.startsWith('group:') && id(scope.slice(6))))) return null
  return { version: 1, scope, uid, account: value.account, eventId, speaker: display(value.speaker), spokenAt: stamp(value.spokenAt) }
}

function labels(scope, speaker, spokenAt, recordedAt) {
  const group = typeof scope === 'string' && scope.startsWith('group:') ? id(scope.slice(6)) : ''
  const at = stamp(spokenAt)
  const recorded = stamp(recordedAt)
  return {
    场合: group ? `群聊 ${group}` : scope?.startsWith('private:') ? '私聊' : '旧档，场合未核实',
    说话人: display(speaker) || '未核实',
    发言时间: at ? new Date(at).toISOString() : '未核实',
    ...(!at && recorded ? { 归档时间: new Date(recorded).toISOString() } : {}),
  }
}

// Same-scope legacy lookup still accepts every old row the original reader found.
// The old archive's t is a save time, and a talk excerpt can contain both sides.
export function formatPermanentMemory(row) {
  const uid = id(row?.uid), scope = scopeFor(row?.gid, uid)
  const origin = conversationOrigin(row?.origin, { scope, uid, eventId: id(row?.eventId, MESSAGE) })
  const what = labels(scope, origin?.speaker || row?.name, origin?.spokenAt, typeof row?.t === 'string' ? Date.parse(row.t) : row?.t)
  if (row?.type === 'talk') return JSON.stringify({ ...what, 说话人: { 对方: what.说话人, 回话: '亚托莉' }, 内容类型: '对话摘录，日期仅对应开头发言', 摘录: row.text })
  if (row?.type !== 'msg') return JSON.stringify({ 场合: what.场合, 关联人: what.说话人, 归档时间: what.归档时间, 摘录: row?.text })
  return JSON.stringify({ ...what, 摘录: row.text })
}

// The original scoped file establishes who/where for legacy rows. A conflicting
// new label is not downgraded to old data to sneak into a different conversation.
export function readConversationStatements(file, { scope, uid, account } = {}) {
  if (!id(uid) || !id(account) || (scope !== `private:${uid}` && !/^group:[1-9][0-9]{4,19}$/u.test(scope))) return []
  try {
    const st = lstatSync(file)
    if (!st.isFile() || st.isSymbolicLink() || st.size > 4 * 1024 * 1024) return []
    const statements = new Map()
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      let row
      try { row = JSON.parse(line) } catch { continue }
      const eventId = id(row?.eventId, MESSAGE)
      if (!eventId || typeof row.them !== 'string' || !row.them.trim() || row.them.length > 100) continue
      const origin = conversationOrigin(row.origin, { scope, uid, eventId })
      if (Object.hasOwn(row, 'origin') && (!origin || origin.account !== account)) continue
      const text = row.them.replace(/[\uD800-\uDBFF]$/u, '')
      const evidence = { scope, uid, eventId, text, speaker: origin?.speaker || display(row.name), spokenAt: origin?.spokenAt ?? null, recordedAt: stamp(row.t) }
      statements.set(eventId, statements.has(eventId) ? null : evidence)
    }
    return [...statements.values()].filter(Boolean)
  } catch { return [] }
}

// The operator grants an exact inbound excerpt, not a whole private conversation.
export function privateShareApproved(grants, statement, groupId) {
  return Array.isArray(grants) && grants.some(g => g?.groupId === groupId && g?.uid === statement.uid &&
    g.eventId === statement.eventId && g.quoteSha256 === digest(statement.text))
}

export function selectCrossConversationStatement(rows, { uid, destination, before, excluded = [], score, allowed } = {}) {
  const omit = new Set(excluded)
  return rows.filter(r => r.uid === uid && r.scope !== destination && !omit.has(r.eventId) &&
      (r.spokenAt ?? r.recordedAt ?? Infinity) < before)
    .map(row => ({ row, score: score(row.text) })).filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || (b.row.spokenAt ?? b.row.recordedAt) - (a.row.spokenAt ?? a.row.recordedAt))
    .find(item => allowed(item.row) === true)?.row ?? null
}

export function formatCrossConversationStatement(row) {
  return { ...labels(row.scope, row.speaker, row.spokenAt, row.recordedAt), 原话摘录: row.text }
}
