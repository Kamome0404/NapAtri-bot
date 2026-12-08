import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, lstatSync } from 'node:fs'
import { dirname, resolve, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ordinarySpaceRoot } from './space.mjs'

function withinQueueRoot(file, root) {
  if (!isAbsolute(file) || !isAbsolute(root) || dirname(resolve(file)) !== resolve(root) || !ordinarySpaceRoot(root)) return false
  try { const st = lstatSync(file,{throwIfNoEntry:false}); return !st || st.isFile() && !st.isSymbolicLink() && st.nlink <= 1 }
  catch { return false }
}

// This is a crash-recovery journal, not an exactly-once execution guarantee.
export class SpaceTaskStore {
  constructor(file, log = () => {}, { guardRoot } = {}) {
    this.file = file
    this.log = log
    this.guardRoot = guardRoot
    this.failed = false
    this.state = { version: 1, tasks: [] }
    if (file === null) return
    try {
      if (this.guardRoot !== undefined && !withinQueueRoot(this.file,this.guardRoot)) throw Error('unsafe_space_queue_path')
      let text
      try { text = readFileSync(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return; throw e }
      const data = JSON.parse(text)
      if (!data || data.version !== 1 || !Array.isArray(data.tasks) || data.tasks.length > 100000 || data.tasks.some(t => !t || typeof t.id !== 'string' || !t.id || typeof t.text !== 'string' || !t.text || t.text.length > 300 || !Number.isFinite(t.at) || !Number.isFinite(t.retryAt) || typeof t.eventKey !== 'string' || typeof t.promiseId !== 'string' || !['pending','running','unknown','parked','resumed','finished','expired','cancelled'].includes(t.status)) || new Set(data.tasks.map(t => t.id)).size !== data.tasks.length) throw Error('invalid queue format')
      this.state = data
      if (data.tasks.some(t => t.status === 'running')) {
        const recovered = data.tasks.map(t => t.status === 'running' ? { ...t, status: 'unknown' } : t)
        if (!this.save(recovered)) throw Error('cannot record recovery')
      }
    } catch (e) {
      this.failed = true
      try { this.log('[空间队列] 加载失败，暂停写入：' + String(e.message).slice(0,80)) } catch {}
    }
  }
  save(tasks) {
    if (this.failed) return false
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    let created = false
    try {
      if (this.guardRoot !== undefined && !withinQueueRoot(this.file,this.guardRoot)) throw Error('unsafe_space_queue_path')
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(tmp, JSON.stringify({ version: 1, tasks }, null, 2), { encoding: 'utf8', flag: 'wx', flush: true })
      created = true
      renameSync(tmp, this.file)
      this.state = { version: 1, tasks }
      return true
    } catch (e) {
      if (created) { try { unlinkSync(tmp) } catch {} }
      this.failed = true
      try { this.log('[空间队列] 保存失败，暂停调度：' + String(e.message).slice(0,80)) } catch {}
      return false
    }
  }
  summary() {
    const counts = { pending: 0, running: 0, unknown: 0, parked: 0, resumed: 0, finished: 0, expired: 0, cancelled: 0 }
    for (const task of this.state.tasks) counts[task.status]++
    return { failed: this.failed, storage: this.file === null ? 'volatile' : 'persistent', counts,
      tasks: this.state.tasks.map(({ id, status, text, at, promiseId, origin, lastOutcome, lastNote, localWrites }) =>
        ({ id, status, text, at, promiseId, ...(origin === 'local' ? { origin } : {}),
          ...(lastOutcome ? { lastOutcome } : {}), ...(lastNote ? { lastNote } : {}), ...(Array.isArray(localWrites) ? { localWrites } : {}) })),
      unknown: this.state.tasks.filter(t => t.status === 'unknown').slice(-100).map(({ id, at, promiseId }) => ({ id, at, promiseId })) }
  }
  pending() { return this.state.tasks.filter(t => t.status === 'pending').map(t => ({ ...t })) }
  findEvent(key, now = Date.now()) { return key ? this.state.tasks.find(t => t.eventKey === key && now - t.at <= 30 * 60000) || null : null }
  add({ text, at, eventKey = '', origin }) {
    if (this.state.tasks.length >= 100000) { try { this.log('[空间队列] 容量已满，拒绝新任务') } catch {}; return null }
    const row = { id: randomUUID(), text, at, eventKey, promiseId: '', status: 'pending', retryAt: 0, ...(origin === 'local' ? { origin } : {}) }
    return this.save([...this.state.tasks, row]) ? { ...row } : null
  }
  update(id, patch) {
    if (!this.state.tasks.some(t => t.id === id)) return false
    return this.save(this.state.tasks.map(t => t.id === id ? { ...t, ...patch } : t))
  }
  recoverUnknownOnce(now = Date.now()) {
    const ids = new Set()
    const recovered = []
    const tasks = this.state.tasks.map(t => {
      if (t.status !== 'unknown' || t.recoveredAt || t.origin === 'local' || t.localRun === true) return t
      ids.add(t.id)
      const next = { ...t, status: 'pending', retryAt: now + 60000, recoveredAt: now }
      recovered.push({ ...next })
      return next
    })
    if (!ids.size) return []
    return this.save(tasks) ? recovered : []
  }
  interrupted(limit = 20) {
    const rows = this.state.tasks
      .filter(t => t.status === 'unknown' || t.status === 'parked')
      .sort((a,b) => Number(b.at) - Number(a.at))
      .slice(0, Math.max(1, Math.min(50, Number(limit) || 20)))
    return rows.map(t => ({ id: t.id, text: t.text, at: t.at, status: t.status, lastNote: t.lastNote || '', lastOutcome: t.lastOutcome || '', lastAt: t.lastAt || 0 }))
  }
  resolve(id, action, { local = false } = {}) {
    const t = this.state.tasks.find(x => x.id === String(id || ''))
    if (!t) return { ok: false, error: 'not_found' }
    if (!['unknown', 'parked'].includes(t.status)) return { ok: false, error: 'unsupported_state', status: t.status }
    const act = String(action || '')
    if (!['resume', 'park', 'drop'].includes(act)) return { ok: false, error: 'unsupported_action' }
    const now = Date.now()
    if (act === 'park') {
      if (!this.save(this.state.tasks.map(x => x.id === t.id ? { ...x, status: 'parked', resolvedAt: now } : x))) return { ok: false, error: 'write_failed' }
      return { ok: true, action: 'park', id: t.id }
    }
    if (act === 'drop') {
      if (!this.save(this.state.tasks.map(x => x.id === t.id ? { ...x, status: 'cancelled', resolvedAt: now } : x))) return { ok: false, error: 'write_failed' }
      return { ok: true, action: 'drop', id: t.id }
    }
    const child = { id: randomUUID(), text: t.text, at: now, eventKey: '', promiseId: '', status: 'pending', retryAt: 0, parentId: t.id,
      attempt: (Number(t.attempt) || 0) + 1, ...(local || t.origin === 'local' || t.localRun === true ? { origin: 'local' } : {}) }
    const tasks = this.state.tasks.map(x => x.id === t.id ? { ...x, status: 'resumed', resolvedAt: now } : x)
    tasks.push(child)
    if (!this.save(tasks)) return { ok: false, error: 'write_failed' }
    return { ok: true, action: 'resume', id: child.id, parentId: t.id, task: { ...child } }
  }
  cancel(id) {
    const t = this.state.tasks.find(x => x.id === String(id || ''))
    if (!t) return { ok: false, error: 'not_found' }
    if (t.status === 'cancelled') return { ok: true, duplicate: true, id: t.id }
    if (t.status !== 'pending') return { ok: false, error: 'unsupported_state', status: t.status }
    if (!this.save(this.state.tasks.map(x => x.id === t.id ? { ...x, status: 'cancelled' } : x))) return { ok: false, error: 'write_failed' }
    return { ok: true, duplicate: false, id: t.id }
  }
}

export class VolatileSpaceTaskStore extends SpaceTaskStore {
  constructor(_file, log = () => {}) {
    super(null, log)
    this.failed = false
    this.state = { version: 1, tasks: [] }
  }
  save(tasks) {
    if (this.failed) return false
    this.state = { version: 1, tasks }
    return true
  }
}
