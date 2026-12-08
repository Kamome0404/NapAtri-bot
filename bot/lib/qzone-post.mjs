// Qzone 发布与本地留档。只负责“发一条 + 记下来”，不调度、不选题。
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function localDayKey(value = Date.now()) {
  const d = new Date(value)
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function createQzonePoster({ call, permRemember = () => {}, kbForGroup, log = () => {}, recordFile, now = Date.now } = {}) {
  if (typeof call !== 'function') throw new Error('qzone-post: call required')
  if (!recordFile) throw new Error('qzone-post: recordFile required')

  const attemptFile = recordFile + '.last-attempt.json'
  let lastAttempt = null
  try {
    const j = JSON.parse(readFileSync(attemptFile, 'utf8'))
    if (j && typeof j.status === 'string') lastAttempt = j
  } catch {}
  function setAttempt(a) {
    lastAttempt = a
    try {
      mkdirSync(dirname(attemptFile), { recursive: true })
      writeFileSync(attemptFile, JSON.stringify(a) + '\n', 'utf8')
    } catch {}
  }

  async function post(content) {
    const startedAt = now()
    const txt = String(content || '').trim().slice(0, 300)
    if (!txt) {
      setAttempt({ status: 'pre_send_rejected', at: now(), startedAt, error: 'empty content', tid: '', recordPersisted: null })
      return null
    }
    try {
      setAttempt({ status: 'sending', at: startedAt, startedAt, tid: '', recordPersisted: null, error: '' })
      const r = await call('send_qzone_msg', { content: txt }, 30000)
      const tid = (r && r.data && r.data.tid) || ''
      log(`[说说] 已发布：${txt.slice(0, 30)}${tid ? '（tid ' + tid + '）' : ''}`)
      try { permRemember({ type: 'qzone', text: txt, tid }) } catch {}
      let recordPersisted = false
      try {
        mkdirSync(dirname(recordFile), { recursive: true })
        const at = now()
        appendFileSync(recordFile, JSON.stringify({ t: new Date(at).toISOString(), day: localDayKey(at), text: txt, tid }) + '\n', 'utf8')
        recordPersisted = true
      } catch (e) { log('[说说] 已发布但留档失败：', String(e.message).slice(0, 50)) }
      try { kbForGroup?.('global')?.add?.({ text: `我说说里发过：${txt}`, kind: '说说', tags: ['说说', '她自己'] }) } catch {}
      setAttempt({ status: 'confirmed', at: now(), startedAt, tid: String(tid || ''), recordPersisted, error: '' })
      return { tid, text: txt, recordPersisted }
    } catch (e) {
      const explicit = e?._pilotExplicitReject === true || (Number.isInteger(e?.retcode) && e.retcode !== 0) || e?.status === 'failed'
      setAttempt({ status: explicit ? 'explicit_rejected' : 'unknown', at: now(), startedAt, tid: '', recordPersisted: null, error: String(e.message || e).slice(0, 80) })
      log('[说说] 发布失败：', String(e.message).slice(0, 60))
      return null
    }
  }

  function read(limit = 20) {
    try {
      const all = readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean)
      return all.slice(-limit).map(x => { try { return JSON.parse(x) } catch { return null } }).filter(Boolean)
    } catch { return [] }
  }

  function readState(limit = 20) {
    try {
      const all = readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean)
      let invalid = 0
      const rows = all.slice(-limit).map(x => { try { return JSON.parse(x) } catch { invalid++; return null } }).filter(Boolean)
      return invalid ? { ok: false, rows, invalid, error: 'invalid record line' } : { ok: true, rows }
    } catch (e) {
      if (e && e.code === 'ENOENT') return { ok: true, rows: [] }
      return { ok: false, rows: [], error: String(e.message || e).slice(0, 80) }
    }
  }

  function repairRecord({ tid, text } = {}) {
    const id = String(tid || '').trim()
    const tx = String(text || '').trim().slice(0, 300)
    if (!id || !tx) return { ok: false, error: 'tid/text required' }
    const st = readState(100000)
    if (!st.ok) return { ok: false, error: 'record read failed' }
    if (st.rows.some(r => String(r.tid || '') === id)) return { ok: true, duplicate: true, tid: id }
    try {
      mkdirSync(dirname(recordFile), { recursive: true })
      const at = now()
      appendFileSync(recordFile, JSON.stringify({ t: new Date(at).toISOString(), day: localDayKey(at), text: tx, tid: id, repaired: true }) + '\n', 'utf8')
      log('[说说] 已补本地留档：' + id)
      return { ok: true, duplicate: false, tid: id }
    } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 80) } }
  }

  return { post, read, readState, repairRecord, lastAttempt: () => lastAttempt ? { ...lastAttempt } : null }
}
