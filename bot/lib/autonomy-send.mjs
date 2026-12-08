// D limited autonomous send: explicit owner grant, one owner-private message/day,
// quiet-hours and global pause gates. No new scheduler engine; caller owns timer.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

export function createAutonomySend({ file, now = Date.now, log = () => {} } = {}) {
  let state = { enabled: false, grant: null, day: '', sent: 0 }
  try {
    if (file && existsSync(file)) {
      const j = JSON.parse(readFileSync(file, 'utf8'))
      const g = j?.grant
      const okGrant = g == null || (typeof g === 'object' && g.granted === true && /^[1-9][0-9]{4,19}$/.test(String(g.owner || '')) && Number.isSafeInteger(Number(g.version)) && Number(g.version) > 0 && Number.isSafeInteger(Number(g.at)) && Number(g.at) >= 0)
      const ok = j && typeof j === 'object' && typeof j.enabled === 'boolean' && okGrant && Number.isSafeInteger(Number(j.sent)) && Number(j.sent) >= 0 && typeof j.day === 'string'
      if (!ok) throw Error('invalid state')
      state = { enabled: j.enabled === true, grant: g || null, day: String(j.day || ''), sent: Number(j.sent) || 0 }
    }
  } catch { state = { enabled: false, grant: null, day: '', sent: 0 }; try { log('[自主发送] 状态损坏，按关闭处理（不覆盖原文件）') } catch {} }
  const tmp = () => `${file}.${process.pid}.${randomUUID()}.tmp`
  function save(next) {
    if (!file) return false
    const t = tmp()
    try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(t, JSON.stringify(next, null, 2) + '\n', 'utf8'); renameSync(t, file); state = next; return true } catch { return false }
  }
  function dayKey(t) { const d = new Date(t); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` }
  function status(t = now()) { const day = dayKey(t); return { enabled: state.enabled, granted: !!state.grant?.granted, owner: String(state.grant?.owner || ''), day, sent: state.day === day ? state.sent : 0, grant: state.grant || null } }
  function grant({ owner = '', version = 1 } = {}) {
    const o = String(owner || '').trim(); if (!o) return null
    const same = String(state.grant?.owner || '') === o
    const next = { enabled: true, grant: { granted: true, owner: o, version: Number(version) || 1, at: now() }, day: same ? state.day : '', sent: same ? state.sent : 0 }
    return save(next) ? status() : null
  }
  function revoke({ owner = '' } = {}) {
    const o = String(owner || '').trim()
    if (o && String(state.grant?.owner || '') !== o) return null
    return save({ enabled: false, grant: state.grant ? { ...state.grant, granted: false, at: now() } : null, day: state.day, sent: state.sent }) ? status() : null
  }
  function canSend({ owner = '', hourFrom = 10, hourTo = 21, dailyCap = 1, paused = false, t = now() } = {}) {
    const s = status(t); const hour = new Date(t).getHours()
    return !!(s.enabled && s.granted && (!owner || s.owner === String(owner)) && !paused && hour >= hourFrom && hour <= hourTo && s.sent < dailyCap)
  }
  function recordSent(owner = '', t = now()) {
    if (owner && String(state.grant?.owner || '') !== String(owner)) return null
    const day = dayKey(t); const next = { ...state, day, sent: state.day === day ? state.sent + 1 : 1 }
    return save(next) ? status(t) : null
  }
  return { status, grant, revoke, canSend, recordSent }
}
