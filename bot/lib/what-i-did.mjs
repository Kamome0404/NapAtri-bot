import { existsSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

function dayKey(ms) {
  const d = new Date(ms)
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
function hourOf(ms) { return new Date(ms).getHours() }
function hourLabel(h) { return `${String(h).padStart(2, '0')}:00` }

export function buildWhatIDid({ date, proactiveDb, qzoneFile, spaceTasksFile, now = Date.now() } = {}) {
  const day = String(date || dayKey(now))
  const buckets = new Map()
  const bump = (h, kind) => {
    if (!buckets.has(h)) buckets.set(h, { hour: h, proactive: 0, reminder: 0, qzone: 0, space: 0 })
    buckets.get(h)[kind]++
  }
  let proactiveOk = false, qzoneOk = false, spaceOk = false
  // 主动私聊：只认已确认送达的 ledger
  try {
    if (proactiveDb && existsSync(proactiveDb)) {
      const db = new DatabaseSync(proactiveDb, { readOnly: true })
      try {
        const rows = db.prepare("SELECT l.at AS at, a.kind AS kind FROM ledger l LEFT JOIN agenda a ON a.id=l.agenda_id WHERE l.state='confirmed'").all()
        for (const r of rows) {
          const at = Number(r.at)
          if (!Number.isFinite(at) || dayKey(at) !== day) continue
          bump(hourOf(at), 'reminder')
          proactiveOk = true
        }
      } finally { db.close() }
    }
  } catch {}
  // 说说：只认真正落盘的发送记录
  try {
    if (qzoneFile && existsSync(qzoneFile)) {
      for (const line of readFileSync(qzoneFile, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const r = JSON.parse(line)
          if (r.day === day && r.t) {
            const at = Date.parse(r.t)
            if (Number.isFinite(at)) { bump(hourOf(at), 'qzone'); qzoneOk = true }
          }
        } catch {}
      }
    }
  } catch {}
  // 空间：只认带 lastAt 的已结束任务；旧记录没有进度就标 partial
  try {
    if (spaceTasksFile && existsSync(spaceTasksFile)) {
      const j = JSON.parse(readFileSync(spaceTasksFile, 'utf8'))
      for (const t of (Array.isArray(j?.tasks) ? j.tasks : [])) {
        if (t?.status !== 'finished' || t.parentId || !Number.isFinite(Number(t.lastAt))) continue
        if (dayKey(Number(t.lastAt)) === day) { bump(hourOf(Number(t.lastAt)), 'space'); spaceOk = true }
      }
    }
  } catch {}
  const hours = [...buckets.values()].sort((a, b) => a.hour - b.hour)
  const total = { proactive: 0, reminder: 0, qzone: 0, space: 0 }
  for (const h of hours) { total.proactive += h.proactive; total.reminder += h.reminder; total.qzone += h.qzone; total.space += h.space }
  const busiest = hours.slice().sort((a, b) => (b.proactive + b.qzone + b.space) - (a.proactive + a.qzone + a.space))[0] || null
  const parts = []
  if (total.proactive) parts.push(`主动找了你 ${total.proactive} 回`)
  if (total.reminder) parts.push(`按约定提醒了你 ${total.reminder} 回`)
  if (total.space) parts.push(`自己去空间待了 ${total.space} 次`)
  if (total.qzone) parts.push(`发了 ${total.qzone} 条说说`)
  const word = day === dayKey(now) ? '今天' : '那天'
  const summary = parts.length
    ? `${word}${parts.join('，')}。${busiest ? `${hourLabel(busiest.hour)} 那阵最多。` : ''}能对上的花销没记账。`
    : `${word}我没有主动做什么；这块的账也没记全。`
  return {
    ok: true,
    date: day,
    summary,
    hours: hours.map(h => ({ hour: h.hour, label: hourLabel(h.hour), proactive: h.proactive, qzone: h.qzone, space: h.space })),
    totals: total,
    cost: { available: false, note: '能对上的花销没记账' },
    coverage: { proactive: proactiveOk, qzone: qzoneOk, space: spaceOk, cost: false },
  }
}
