// 自主性只读快照/任务视图：只投影现有对象状态，不读隐私正文、不写任何状态。
import { createHash } from 'node:crypto'
export function buildAutonomyStatus({
  cfg = {}, agency = null, inner = null, space = null, spaceTasks = null,
  qzone = {}, privateAutonomy = {}, proactiveV5 = null, now = Date.now(),
} = {}) {
  const A = cfg.agency || {}
  const I = cfg.innerlife || {}
  const S = cfg.space || {}
  const Q = cfg.qzone || {}
  const P = cfg.privateAutonomy || {}

  const agencyOut = { enabled: A.enabled !== false, pending: 0, done: 0, recent: [] }
  try {
    const tasks = Array.isArray(agency?.tasks) ? agency.tasks : []
    const doneIds = new Set(tasks.filter(t => t.status === 'done' && !t.what).map(t => t.id))
    const pending = tasks.filter(t => t.status === 'pending' && !doneIds.has(t.id))
    agencyOut.pending = pending.length
    agencyOut.done = tasks.filter(t => t.status === 'done').length
    agencyOut.recent = tasks.slice(-5).map(t => ({
      id: String(t.id || ''), status: String(t.status || ''), what: String(t.what || '').slice(0, 80), created: Number(t.created) || 0,
    }))
  } catch {}

  const innerOut = { enabled: I.enabled !== false, openPlans: 0, dueToday: 0, thread: null }
  try {
    const plans = Array.isArray(inner?.plans) ? inner.plans : []
    const open = plans.filter(p => p.status === 'open')
    const d = new Date(now)
    const pad = n => String(n).padStart(2, '0')
    const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    innerOut.openPlans = open.length
    innerOut.dueToday = open.filter(p => String(p.due || '') <= today).length
    const th = inner?.thread
    if (th && !th.closed && th.topic) innerOut.thread = { topic: String(th.topic).slice(0, 80), startedAt: Number(th.startedAt) || 0 }
  } catch {}

  const spaceOut = { enabled: S.enabled !== false, root: '', can: null, queue: null }
  try {
    spaceOut.root = String(space?.root || '')
    if (typeof space?.canAutonomous === 'function') spaceOut.can = space.canAutonomous(now)
    if (spaceTasks && typeof spaceTasks === 'object') {
      const counts = spaceTasks.counts || {}
      spaceOut.queue = {
        storage: spaceTasks.storage || 'persistent', failed: !!spaceTasks.failed,
        counts: { pending: Number(counts.pending) || 0, running: Number(counts.running) || 0, unknown: Number(counts.unknown) || 0, finished: Number(counts.finished) || 0, expired: Number(counts.expired) || 0 },
        unknownIds: (Array.isArray(spaceTasks.unknown) ? spaceTasks.unknown : []).map(x => String(x.id || '')).filter(Boolean).slice(0, 20),
      }
    }
  } catch {}

  const qzoneOut = {
    enabled: Q.enabled !== false,
    runtimeTool: Q.runtimeTool === true,
    todayCount: Number(qzone.todayCount) || 0,
    maxPerDay: Q.maxPerDay ?? 2,
    hourFrom: Q.hourFrom ?? 10,
    hourTo: Q.hourTo ?? 23,
    lastAttempt: qzone.lastAttempt || null,
  }

  const proactiveOut = proactiveV5 && typeof proactiveV5 === 'object' && typeof proactiveV5.started === 'boolean'
    ? { available: true, started: proactiveV5.started === true, enabled: proactiveV5.enabled !== false,
        timer: proactiveV5.timer === true, switchKnown: proactiveV5.switchKnown !== false }
    : { available: false, reason: 'no read model' }

  return {
    ok: true,
    at: now,
    agency: agencyOut,
    inner: innerOut,
    space: spaceOut,
    qzone: qzoneOut,
    privateAutonomy: {
      enabled: P.enabled !== false,
      quietStart: P.quietStart ?? 0,
      quietEnd: P.quietEnd ?? 9,
    },
    proactiveV5: proactiveOut,
  }
}


export function buildAutonomyOverview({ cost = null, control = null, ...args } = {}) {
  const s = buildAutonomyStatus(args)
  const pv = s.proactiveV5 || {}
  const missing = pv.available === true ? [] : [{ section: 'proactiveV5', field: 'started', code: 'missing_read_model' }]
  const sections = {
    agency: { availability: 'available', source: 'runtime', ...s.agency },
    inner: { availability: 'available', source: 'runtime', ...s.inner },
    space: { availability: 'partial', source: 'runtime', ...s.space },
    qzone: { availability: 'partial', source: 'persisted-file', ...s.qzone },
    privateAutonomy: { availability: 'partial', source: 'config', ...s.privateAutonomy },
    proactiveV5: { availability: pv.available ? 'available' : 'missing', source: pv.available ? 'runtime' : 'missing', ...pv },
    control: {
      availability: 'available', source: 'persisted-file', sampledAt: s.at,
      paused: !!control?.paused, reason: String(control?.reason || ''), updatedAt: Number(control?.updatedAt) || 0,
    },
    financialCost: {
      availability: 'partial', source: 'not-instrumented', sampledAt: s.at,
      currency: null, actualToday: null, actualHour: null, tokenToday: null,
      behaviorCost: { debt: Number(cost?.debt) || 0, unpaidCount: Number(cost?.unpaidCount) || 0 },
      note: '行为债不是钱；真实模型账单未接入',
    },
  }
  for (const k of Object.keys(sections)) sections[k].sampledAt = s.at
  return {
    schema: 'atori-autonomy-overview-v1',
    generatedAt: s.at,
    serverTimezone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown' } catch { return 'unknown' } })(),
    consistency: 'best-effort-not-transactional',
    partial: true,
    sections,
    missing,
  }
}


function taskRows({ agency, inner, spaceTasks = {}, spaceQueue = [] } = {}) {
  const rows = []
  const agencyMap = new Map()
  for (const t of Array.isArray(agency?.tasks) ? agency.tasks : []) {
    const id = String(t?.id || '')
    if (!id) continue
    const prev = agencyMap.get(id)
    const what = String(t.what || (prev && prev.whatRedacted) || '').slice(0, 120)
    const createdAt = Number(prev?.created || t.created || 0)
    agencyMap.set(id, {
      key: `agency:${id}`, source: 'agency', id,
      status: String(t.status || prev?.status || 'unknown'),
      whatRedacted: what, created: createdAt,
      dueAtOrDate: null, scope: String(t.gid === 'private' ? (t.fromUid ? `private:${t.fromUid}` : 'private') : t.gid ? `group:${t.gid}` : t.fromUid ? `private:${t.fromUid}` : (prev?.scope || 'unknown')),
      sourceVersion: null,
      capabilities: { cancel: false, resume: false, export: true },
    })
  }
  for (const row of agencyMap.values()) rows.push(row)

  const innerMap = new Map()
  for (const p of Array.isArray(inner?.plans) ? inner.plans : []) {
    const id = String(p?.id || '')
    if (!id) continue
    const prev = innerMap.get(id)
    innerMap.set(id, {
      key: `inner:${id}`, source: 'inner', id,
      status: String(p.status || prev?.status || 'unknown'),
      whatRedacted: String(p.what || prev?.whatRedacted || '').slice(0, 120),
      created: Number(prev?.created || p.created || 0),
      dueAtOrDate: String(p.due || prev?.due || '') || null,
      scope: 'unknown', sourceVersion: null,
      capabilities: { cancel: false, resume: false, export: true },
    })
  }
  for (const row of innerMap.values()) rows.push(row)

  const spaceSeen = new Set()
  const spaceSource = Array.isArray(spaceTasks?.tasks) ? spaceTasks.tasks : (Array.isArray(spaceQueue) ? spaceQueue : [])
  for (const t of spaceSource) {
    const id = String(t?.id || '')
    if (!id || spaceSeen.has(id)) continue
    spaceSeen.add(id)
    rows.push({
      key: `space:${id}`, source: 'space', id,
      status: String(t.status || 'pending'),
      whatRedacted: String(t.text || '').slice(0, 120),
      created: Number(t.at || 0), dueAtOrDate: null,
      scope: 'unknown', sourceVersion: spaceTasks?.storage || 'persistent',
      capabilities: { cancel: String(t.status || 'pending') === 'pending', resume: false, export: true },
    })
  }
  for (const t of Array.isArray(spaceTasks?.unknown) ? spaceTasks.unknown : []) {
    const id = String(t?.id || '')
    if (!id || spaceSeen.has(id)) continue
    spaceSeen.add(id)
    rows.push({
      key: `space:${id}`, source: 'space', id, status: 'unknown',
      whatRedacted: '', created: Number(t.at || 0), dueAtOrDate: null,
      scope: 'unknown', sourceVersion: 'volatile',
      capabilities: { cancel: false, resume: false, export: true },
    })
  }
  rows.sort((a, b) => a.source.localeCompare(b.source) || String(a.id).localeCompare(String(b.id)) || a.created - b.created)
  return rows
}

function encodeCursor(snapshotId, offset) {
  return Buffer.from(JSON.stringify({ snapshotId, offset }), 'utf8').toString('base64url')
}
function decodeCursor(cursor) {
  try {
    const o = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'))
    if (!o || typeof o.snapshotId !== 'string' || !Number.isSafeInteger(o.offset) || o.offset < 0) return null
    return o
  } catch { return null }
}

export function queryAutonomyTasks({ agency, inner, spaceTasks, spaceQueue, source = '', status = '', cursor = '', limit = 50, now = Date.now() } = {}) {
  const rows = taskRows({ agency, inner, spaceTasks, spaceQueue })
  const sourceKey = String(source || '')
  const statusKey = String(status || '')
  const snapshotId = createHash('sha256').update(JSON.stringify({
    rows: rows.map(x => [x.key, x.status, x.created, x.dueAtOrDate, x.whatRedacted]),
    source: sourceKey, status: statusKey,
  })).digest('hex').slice(0, 24)
  const allowedSources = new Set(['agency', 'inner', 'space'])
  const allowedStatus = new Set(['pending', 'done', 'running', 'unknown', 'expired', 'finished', 'open', 'cancelled'])
  if (source && !allowedSources.has(String(source))) return { ok: false, code: 400, error: 'invalid_source' }
  if (status && !allowedStatus.has(String(status))) return { ok: false, code: 400, error: 'invalid_status' }
  let offset = 0
  if (cursor) {
    const c = decodeCursor(cursor)
    if (!c) return { ok: false, code: 400, error: 'invalid_cursor' }
    if (c.snapshotId !== snapshotId) return { ok: false, code: 409, error: 'snapshot_changed' }
    offset = c.offset
  }
  let filtered = rows
  if (source) filtered = filtered.filter(x => x.source === source)
  if (status) filtered = filtered.filter(x => x.status === status)
  const lim = Math.max(1, Math.min(100, Number(limit) || 50))
  const items = filtered.slice(offset, offset + lim)
  const nextOffset = offset + items.length
  const missing = [{ section: 'v5', field: 'tasks', code: 'missing_read_model' }]
  return {
    ok: true,
    schema: 'atori-autonomy-tasks-v1',
    generatedAt: now,
    snapshotId,
    consistency: 'best-effort-not-transactional',
    partial: true,
    items,
    total: filtered.length,
    nextCursor: nextOffset < filtered.length ? encodeCursor(snapshotId, nextOffset) : null,
    truncated: nextOffset < filtered.length,
    missing,
  }
}

export function exportAutonomyTasks({ format = 'json', ...args } = {}) {
  const r = queryAutonomyTasks({ ...args, limit: 100 })
  if (!r.ok) return r
  if (format === 'jsonl') {
    return { ok: true, contentType: 'application/x-ndjson; charset=utf-8', body: r.items.map(x => JSON.stringify(x)).join('\n') + (r.items.length ? '\n' : ''), count: r.items.length, total: r.total, truncated: r.truncated }
  }
  return { ok: true, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ ...r, nextCursor: null, truncated: r.total > r.items.length }, null, 2), count: r.items.length, total: r.total, truncated: r.truncated }
}
