import { existsSync, readFileSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { digestOf } from './experience-judgment-store.mjs'
import { MAX_RECENT_TURNS, RUNTIME_RECEIPT_SOURCE } from './atori-runtime/context-view.mjs'

function iso(ms) { try { return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) } catch { return '' } }

const bareEvent = id => /^(?:qq:)?(-?[1-9][0-9]{0,19})(?::in)?$/.exec(String(id || ''))?.[1]
const outcomeText = Object.freeze({ observed: '有执行观察，未确认完成', succeeded: '原结果记录为已确认成功',
  failed: '原结果记录为失败', outcome_unknown: '结果未确认' })
const shortLine = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 64)

// Model-facing view: the current projection, not a loose scan of raw actions
// or autobiography. The host must verify the original event before this read.
function scopedLater({ eventId, afterAt, beforeAt, ownerUid, store } = {}) {
  const id = bareEvent(eventId), scope = `private:${ownerUid}`
  if (!id || !/^[1-9][0-9]{4,19}$/.test(ownerUid) || !Number.isSafeInteger(afterAt) || afterAt < 1 ||
      !Number.isSafeInteger(beforeAt) || beforeAt <= afterAt || !store?.filePath) return { ok: false }
  const items = []
  try {
    const file = statSync(store.filePath)
    if (!file.isFile() || file.size > 1024 * 1024) return { ok: false }
    const listed = store.list(scope, 100)
    if (!listed?.ok) return { ok: false }
    for (const record of listed.items) {
      if (record.scope !== scope || record.uid !== ownerUid || record.invalidatedAt != null) continue
      const eventLinked = ref => ['event', 'feedback'].includes(ref?.kind) && bareEvent(ref.eventId) === id
      const ownRef = ref => ref && (!ref.scope || ref.scope === scope) && (eventLinked(ref) ||
        (ref.kind === 'session' && ref.sessionId === record.sessionId) || (ref.kind === 'task' && ref.taskId === record.taskId))
      const supported = refs => Array.isArray(refs) && refs.length > 0 && refs.every(ownRef)
      if (!record.sourceRefs?.some(ref => ref.kind === 'event' && ref.scope === scope && eventLinked(ref)) || !supported(record.sourceRefs)) continue
      const add = (at, kind, text) => {
        if (typeof text !== 'string' || !text || !Number.isSafeInteger(at) || at <= afterAt || at >= beforeAt) return
        items.push({ at, when: iso(at), kind, text, recordId: record.id, revision: record.revision, digest: digestOf(record) })
      }
      if (supported(record.outcome?.evidenceRefs)) add(record.observedAt, '后续结果记录', outcomeText[record.outcome.status])
      const review = record.judgment
      if (['changed', 'kept'].includes(review?.status) && review.reviewedBy === ownerUid && supported(review.evidenceRefs)) {
        const before = shortLine(review.before), after = shortLine(review.after)
        if (before && after) add(review.reviewedAt, '主人复盘（看法，不是执行结果）', `原看法：${before}；后来：${after}`)
      }
    }
    return { ok: true, items: items.sort((a, b) => a.at - b.at).slice(-2) }
  } catch (e) { return e?.code === 'ENOENT' ? { ok: true, items: [] } : { ok: false } }
}

// A scoped recent view over existing in-memory QQ receipts, not an archive read.
// An exact, user-supplied topic label links reports; they are not independent proof of outcomes.
export function recentTimelineReports({ receiptHistory = [], permit, topic } = {}) {
  const frame = permit?.frame
  if (!frame || typeof topic !== 'string' || !Array.isArray(receiptHistory)) return []
  const prefix = `${topic}」`
  const reports = []
  for (const row of receiptHistory.slice(-MAX_RECENT_TURNS)) {
    if (row.scopeKey !== frame.scopeKey || row.delivery !== 'complete' || row.startSeq >= frame.startSeq ||
        row.eventAt >= frame.eventAt || !row.replyIds?.length || !row.refs?.length) continue
    let texts
    try { texts = JSON.parse(row.userText).当轮发言按到达顺序 } catch { continue }
    if (!Array.isArray(texts) || texts.length !== row.inputIds?.length || texts.length !== row.inputTimes?.length) continue
    const current = () => row.refs.every(ref => ref.source === RUNTIME_RECEIPT_SOURCE && permit.verify(ref, frame) === true)
    for (const [index, value] of texts.entries()) {
      const eventId = row.inputIds[index], at = row.inputTimes[index]
      // QQ text may lose the leading quote. The exact title and the closing
      // quote + colon must still match; a similar title never qualifies.
      const labelled = typeof value === 'string' ? value.trimStart().replace(/^「/u, '') : ''
      if (!labelled.startsWith(prefix) || frame.eventIds.includes(eventId) ||
          !Number.isSafeInteger(at) || at <= 0 || at >= frame.eventAt) continue
      const body = /^[：:]\s*(.+)$/su.exec(labelled.slice(prefix.length).trimStart())?.[1]?.trim()
      if (!body || /[？?]/u.test(body) || !current()) continue
      reports.push({ at, eventId, text: shortLine(body), current })
    }
  }
  return reports.sort((a, b) => a.at - b.at)
}

export function laterForEvent({ eventId, experienceFile, autobioDb, afterAt = 0, runtime } = {}) {
  if (runtime) return scopedLater({ eventId, afterAt, ...runtime })
  const id = String(eventId || '')
  const bare = id.replace(/^qq:/, '').replace(/:in$/, '')
  const out = []
  const rows = []
  try {
    if (experienceFile && existsSync(experienceFile)) {
      for (const line of readFileSync(experienceFile, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try { rows.push(JSON.parse(line)) } catch {}
      }
    }
  } catch {}
  const recordIds = new Set()
  for (const row of rows) {
    const rec = row?.payload?.record
    if (!rec || Number(rec.observedAt || row.at || 0) < Number(afterAt || 0)) continue
    const refs = Array.isArray(rec.sourceRefs) ? rec.sourceRefs : []
    if (refs.some(r => {
      const e = String(r.eventId || '').replace(/^qq:/, '').replace(/:in$/, '')
      return e === bare || String(r.eventId || '') === id
    })) recordIds.add(String(rec.id || row.recordId || ''))
  }
  for (const row of rows) {
    if (!recordIds.has(String(row.recordId || ''))) continue
    if (Number(row.at || 0) <= Number(afterAt || 0)) continue
    const p = row.payload || {}
    if (p.record?.invalidatedAt || p.invalidatedAt || row.type === 'invalidated') continue
    let text = ''
    if (row.type === 'reviewed') text = String(p.after || p.before || p.reason || '')
    else if (row.type === 'choice_observed') {
      const refs = Array.isArray(p.actualEvidenceRefs) ? p.actualEvidenceRefs : []
      const raw = refs.map(r => String(r.raw || '')).filter(Boolean).join('；')
      text = raw ? `${p.status || '后来'}：${raw}` : String(p.status || '')
    } else if (row.type === 'choice_started') text = String(p.strategyId || '后来她换了做法')
    if (!text.trim()) continue
    out.push({ at: Number(row.at), text: text.slice(0, 240), source: '经历修订' })
  }
  try {
    if (autobioDb && existsSync(autobioDb)) {
      const db = new DatabaseSync(autobioDb, { readOnly: true })
      try {
        const list = db.prepare("SELECT c.id,c.text,c.created_at FROM candidates c JOIN sources s ON s.candidate_id=c.id WHERE c.status='approved' AND (s.event_id=? OR s.event_id=?) GROUP BY c.id ORDER BY c.created_at ASC").all(id, bare)
        for (const r of list) if (Number(r.created_at) > Number(afterAt || 0)) out.push({ at: Number(r.created_at), text: String(r.text || '').slice(0,240), source: '自传' })
      } finally { db.close() }
    }
  } catch {}
  const seen = new Set()
  const items = out.filter(x => { const k = x.at + '|' + x.text; if (seen.has(k)) return false; seen.add(k); return true })
    .sort((a,b) => a.at - b.at).slice(0,5).map(x => ({ ...x, when: iso(x.at) }))
  return { ok: true, items }
}
