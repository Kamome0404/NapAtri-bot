// owner 自主性总开关：暂停/恢复对外主动行为。原子写本地 JSON，不新建调度器。
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

export function createAutonomyControl({ file, log = () => {}, now = Date.now } = {}) {
  let state = { paused: false, reason: '', updatedAt: 0 }
  try {
    if (file && existsSync(file)) {
      const j = JSON.parse(readFileSync(file, 'utf8'))
      if (j && typeof j.paused === 'boolean') state = { paused: j.paused, reason: String(j.reason || '').slice(0, 120), updatedAt: Number(j.updatedAt) || 0 }
      else throw new Error('invalid control state')
    }
  } catch { state = { paused: true, reason: 'control state invalid; fail-closed', updatedAt: now() }; try { log('[自主] 控制状态损坏，按已暂停处理') } catch {} }

  function save(next) {
    if (!file) return false
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    let created = false
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
      created = true
      renameSync(tmp, file)
      state = next
      return true
    } catch (e) {
      if (created) { try { unlinkSync(tmp) } catch {} }
      try { log('[自主] 控制状态写入失败：' + String(e.message).slice(0, 60)) } catch {}
      return false
    }
  }

  function snapshot() { return { ...state } }
  function paused() { return state.paused === true }
  function setPaused(value, reason = '') {
    if (typeof value !== 'boolean') return { ok: false, error: 'paused must be boolean' }
    const next = { paused: value, reason: String(reason || '').slice(0, 120), updatedAt: now() }
    if (!save(next)) return { ok: false, error: 'write_failed', state: snapshot() }
    try { log(`[自主] ${value ? '暂停' : '恢复'}对外主动行为${next.reason ? '：' + next.reason : ''}`) } catch {}
    return { ok: true, state: snapshot() }
  }
  return { paused, snapshot, setPaused }
}
