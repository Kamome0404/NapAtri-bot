// Owner-only emotion shadow adapter. It records; it never injects prompt text,
// never changes the reply, and never writes event memory.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, dirname, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_PLUGIN = fileURLToPath(new URL('../../tools/atri-emotion/src/router.mjs', import.meta.url))
export const DEFAULT_DATA_DIR = join(HERE, '..', 'data', 'emotion-shadow')
const MAP_NAME = 'shadow-map.json'
const TOMB_NAME = 'shadow-tombstones.json'
const MAP_MAX = 1000

const isId = v => typeof v === 'string' && /^[1-9][0-9]{4,19}$/.test(v)
const isEventKey = v => typeof v === 'string' && v.length > 0 && v.length <= 200 && /^[A-Za-z0-9:_-]+$/.test(v)

export function createEmotionShadow({
  enabled = false,
  ownerUid = '',
  dataDir = DEFAULT_DATA_DIR,
  ask = null,
  log = () => {},
  maxPerHour = 30,
  pluginPath = DEFAULT_PLUGIN,
} = {}) {
  const ready = enabled === true && isId(String(ownerUid)) && typeof ask === 'function'
    && typeof dataDir === 'string' && isAbsolute(dataDir)
  let router = null
  let initPromise = null
  let closed = false
  let active = 0
  let map = null
  const stamps = []
  let tombstones = new Set()
  let tombstonesLoaded = false
  let mapState = 'unloaded'
  let tombState = 'unloaded'

  function mapPath() { return join(dataDir, MAP_NAME) }
  function tombstonePath() { return join(dataDir, TOMB_NAME) }

  function loadTombstones() {
    if (tombstonesLoaded) return tombstones
    tombstonesLoaded = true
    tombState = 'ok'
    try {
      if (existsSync(tombstonePath())) {
        const arr = JSON.parse(readFileSync(tombstonePath(), 'utf8'))
        if (!Array.isArray(arr)) throw new Error('tombstone file is not an array')
        for (const id of arr) if (isEventKey(id)) tombstones.add(id)
      }
    } catch (e) {
      tombState = 'unreadable'
      log(`[情绪影子] tombstone 读取失败，暂停：${String(e?.message || e).slice(0, 80)}`)
      tombstones = new Set()
    }
    return tombstones
  }

  function saveTombstones() {
    try {
      mkdirSync(dataDir, { recursive: true })
      const arr = [...tombstones].slice(-2000)
      const tmp = tombstonePath() + '.tmp'
      writeFileSync(tmp, JSON.stringify(arr), 'utf8')
      renameSync(tmp, tombstonePath())
      return true
    } catch (e) {
      log(`[情绪影子] tombstone 写入失败：${String(e?.message || e).slice(0, 80)}`)
      return false
    }
  }

  function loadMap() {
    if (map) return map
    map = { events: {}, replies: {} }
    mapState = 'ok'
    try {
      if (!existsSync(mapPath())) return map
      const parsed = JSON.parse(readFileSync(mapPath(), 'utf8'))
      if (!parsed || typeof parsed !== 'object' || !parsed.events || typeof parsed.events !== 'object') {
        throw new Error('map file has invalid shape')
      }
      map.events = parsed.events
      if (parsed.replies && typeof parsed.replies === 'object') map.replies = parsed.replies
    } catch (e) {
      mapState = 'unreadable'
      log(`[情绪影子] 映射读取失败，暂停：${String(e?.message || e).slice(0, 80)}`)
      map = { events: {}, replies: {} }
    }
    return map
  }

  function saveMap() {
    if (!map) return true
    try {
      mkdirSync(dataDir, { recursive: true })
      const entries = Object.entries(map.events).sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0)).slice(0, MAP_MAX)
      const next = { events: Object.fromEntries(entries), replies: {} }
      for (const [eventId, item] of entries) {
        for (const replyId of Array.isArray(item?.replyIds) ? item.replyIds : []) {
          if (isEventKey(replyId)) next.replies[replyId] = eventId
        }
      }
      map = next
      const tmp = mapPath() + '.tmp'
      writeFileSync(tmp, JSON.stringify(map), 'utf8')
      renameSync(tmp, mapPath())
      return true
    } catch (e) {
      log(`[情绪影子] 映射写入失败：${String(e?.message || e).slice(0, 80)}`)
      return false
    }
  }

  function rememberMapping(eventId, replyEventIds, at, status = 'pending') {
    if (!isEventKey(eventId)) return false
    if (!Array.isArray(replyEventIds) || !replyEventIds.length || replyEventIds.length > 20) return false
    if (replyEventIds.some(id => !isEventKey(id))) return false
    const m = loadMap()
    if (!m.events[eventId] && Object.keys(m.events).length >= MAP_MAX) {
      log('[情绪影子] 映射容量已满，拒绝新观察')
      return false
    }
    const replies = [...new Set(replyEventIds)]
    m.events[eventId] = { at, replyIds: replies, status }
    for (const id of replies) m.replies[id] = eventId
    return saveMap()
  }

  function forgetMapping(eventIds) {
    const m = loadMap()
    for (const eventId of eventIds) {
      const item = m.events[eventId]
      if (item && Array.isArray(item.replyIds)) for (const id of item.replyIds) delete m.replies[id]
      delete m.events[eventId]
    }
    return saveMap()
  }

  function setMappingStatus(eventIds, status) {
    const m = loadMap()
    let changed = false
    for (const eventId of eventIds) {
      if (m.events[eventId]) { m.events[eventId].status = status; changed = true }
    }
    return changed ? saveMap() : true
  }

  function mappingStatus(eventId) {
    return loadMap().events[eventId]?.status || ''
  }

  function markTombstone(eventId) {
    if (!isEventKey(eventId)) return false
    loadTombstones()
    if (!tombstones.has(eventId) && tombstones.size >= 2000) {
      log('[情绪影子] tombstone 容量已满，拒绝新撤回')
      return false
    }
    tombstones.add(eventId)
    return saveTombstones()
  }

  function resolveEventIds(eventId, replyEventIds) {
    const ids = new Set()
    if (isEventKey(eventId)) ids.add(eventId)
    const m = loadMap()
    for (const id of Array.isArray(replyEventIds) ? replyEventIds : []) {
      if (m.replies[id]) ids.add(m.replies[id])
    }
    return [...ids]
  }

  function isTombstoned(eventId, replyEventIds) {
    loadTombstones()
    if (tombState === 'unreadable') return true
    if (tombstones.has(eventId)) return true
    for (const id of Array.isArray(replyEventIds) ? replyEventIds : []) {
      if (tombstones.has(id)) return true
      if (loadMap().replies[id] && tombstones.has(loadMap().replies[id])) return true
    }
    return false
  }

  async function init() {
    if (!ready || closed) return null
    if (router) return router
    if (initPromise) return initPromise
    initPromise = (async () => {
      try {
        mkdirSync(dataDir, { recursive: true })
        const mod = await import(pathToFileURL(pluginPath).href)
        if (typeof mod.createEmotionRouter !== 'function') throw new Error('createEmotionRouter missing')
        router = mod.createEmotionRouter({
          dataDir,
          ask: prompt => ask(prompt),
          log,
          timeoutMs: 20000,
          appraiseGate: true,
          maxScopes: 20,
        })
        if (closed) return null
        return router
      } catch (e) {
        initPromise = null
        log(`[情绪影子] 插件加载失败：${String(e?.message || e).slice(0, 100)}`)
        return null
      }
    })()
    return initPromise
  }

  async function observe({ scope, eventId, at = Date.now(), userText = '', replyText = '', confirmed = false, replyEventIds = [] } = {}) {
    if (!ready || closed) return Object.freeze({ applied: false, reason: 'disabled' })
    if (confirmed !== true) return Object.freeze({ applied: false, reason: 'not_confirmed' })
    if (String(scope) !== `private:${String(ownerUid)}`) return Object.freeze({ applied: false, reason: 'scope_not_allowed' })
    if (!isEventKey(eventId)) return Object.freeze({ applied: false, reason: 'invalid_event_id' })
    if (typeof userText !== 'string' || !userText.trim() || typeof replyText !== 'string' || !replyText.trim()) {
      return Object.freeze({ applied: false, reason: 'empty_text' })
    }
    if (Array.isArray(replyEventIds) && replyEventIds.some(id => !isEventKey(id))) {
      return Object.freeze({ applied: false, reason: 'invalid_reply_event_id' })
    }
    const now = Number.isSafeInteger(at) && at > 0 ? at : Date.now()
    const recent = stamps.filter(t => now - t < 3600000)
    stamps.length = 0
    stamps.push(...recent)
    const limit = Math.max(1, Number.isFinite(maxPerHour) ? Math.floor(maxPerHour) : 30)
    if (stamps.length >= limit) return Object.freeze({ applied: false, reason: 'rate_limited' })
    // Reserve before async init so concurrent cold starts cannot all pass.
    stamps.push(now)
    const r = await init()
    if (!r) { stamps.pop(); return Object.freeze({ applied: false, reason: 'plugin_unavailable' }) }
    if (closed) { stamps.pop(); return Object.freeze({ applied: false, reason: 'closed' }) }
    loadMap()
    loadTombstones()
    if (mapState === 'unreadable' || tombState === 'unreadable') {
      stamps.pop()
      return Object.freeze({ applied: false, reason: 'state_unreadable' })
    }
    if (isTombstoned(eventId, replyEventIds)) return Object.freeze({ applied: false, reason: 'retracted_before_observe' })
    // Persist the association before any model call, so a retract that arrives
    // during appraisal can always be retried by reply ID even if compensation fails.
    if (!rememberMapping(eventId, replyEventIds, now, 'pending')) {
      return Object.freeze({ applied: false, reason: 'map_persist_failed' })
    }
    active++
    try {
      const result = await r.onConfirmedExchange({
        scope: `private:${String(ownerUid)}`,
        eventId,
        at: now,
        userText: userText.slice(0, 4000),
        replyText: replyText.slice(0, 4000),
        correction: false,
      })
      if (closed) {
        try { await r.retract(`private:${String(ownerUid)}`, eventId) } catch {}
        return Object.freeze({ applied: false, reason: 'closed' })
      }
      if (isTombstoned(eventId, replyEventIds)) {
        let cleaned = false
        try {
          const rr = await r.retract(`private:${String(ownerUid)}`, eventId)
          cleaned = rr?.applied === true || rr?.reason === 'not_found'
        } catch {}
        if (cleaned) {
          if (!forgetMapping([eventId])) return Object.freeze({ applied: false, reason: 'map_persist_failed' })
        } else {
          if (!setMappingStatus([eventId], 'cleanup_pending')) {
            return Object.freeze({ applied: false, reason: 'status_persist_failed' })
          }
        }
        return Object.freeze({ applied: false, reason: cleaned ? 'retracted_during_observe' : 'retract_pending' })
      }
      if (result?.applied === true && !rememberMapping(eventId, replyEventIds, now, 'committed')) {
        try { await r.retract(`private:${String(ownerUid)}`, eventId) } catch {}
        return Object.freeze({ applied: false, reason: 'map_persist_failed' })
      }
      return result
    } catch (e) {
      log(`[情绪影子] 评价失败：${String(e?.message || e).slice(0, 100)}`)
      return Object.freeze({ applied: false, reason: 'shadow_failed' })
    } finally {
      active--
    }
  }

  async function retract({ scope, eventId = '', replyEventIds = [] } = {}) {
    if (!ready || closed) return Object.freeze({ applied: false, reason: 'disabled' })
    if (String(scope) !== `private:${String(ownerUid)}`) return Object.freeze({ applied: false, reason: 'scope_not_allowed' })
    if (eventId && !isEventKey(eventId)) return Object.freeze({ applied: false, reason: 'invalid_event_id' })
    if (Array.isArray(replyEventIds) && replyEventIds.some(id => !isEventKey(id))) {
      return Object.freeze({ applied: false, reason: 'invalid_reply_event_id' })
    }
    loadMap()
    loadTombstones()
    if (mapState === 'unreadable' || tombState === 'unreadable') {
      return Object.freeze({ applied: false, reason: 'state_unreadable' })
    }
    // Tombstone the reply IDs before resolving the map: retraction may arrive
    // while the appraisal is still running and before the map exists.
    let persisted = true
    for (const id of Array.isArray(replyEventIds) ? replyEventIds : []) persisted = markTombstone(id) && persisted
    const eventIds = resolveEventIds(eventId, replyEventIds)
    if (!eventIds.length) {
      return Object.freeze({
        applied: false,
        reason: persisted ? 'not_found' : 'tombstone_persist_failed',
        tombstoned: persisted,
      })
    }
    for (const id of eventIds) persisted = markTombstone(id) && persisted
    if (!persisted) return Object.freeze({ applied: false, reason: 'tombstone_persist_failed', eventIds })
    const r = await init()
    if (!r) return Object.freeze({ applied: false, reason: 'plugin_unavailable' })
    let removed = 0
    let failed = 0
    try {
      for (const id of eventIds) {
        const result = await r.retract(`private:${String(ownerUid)}`, id)
        if (result?.applied) { removed++; continue }
        if (result?.reason === 'not_found' && mappingStatus(id) === 'committed') continue
        failed++
      }
      if (!failed) {
        if (!forgetMapping(eventIds)) return Object.freeze({ applied: false, reason: 'map_persist_failed', eventIds })
        return Object.freeze({ applied: true, removed, failed: 0, eventIds })
      }
      setMappingStatus(eventIds, 'cleanup_pending')
      return Object.freeze({ applied: false, reason: 'retract_pending', removed, failed, eventIds })
    } catch (e) {
      const marked = setMappingStatus(eventIds, 'cleanup_pending')
      log(`[情绪影子] 撤回失败：${String(e?.message || e).slice(0, 100)}`)
      return Object.freeze({
        applied: false,
        reason: marked ? 'retract_failed' : 'status_persist_failed',
        eventIds,
      })
    }
  }

  let recoveryPromise = null
  async function recover() {
    if (!ready || closed) return Object.freeze({ applied: false, reason: 'disabled' })
    if (recoveryPromise) return recoveryPromise
    recoveryPromise = (async () => {
      loadMap()
      loadTombstones()
      if (mapState === 'unreadable' || tombState === 'unreadable') {
        return Object.freeze({ applied: false, reason: 'state_unreadable' })
      }
      const ids = Object.entries(loadMap().events)
        .filter(([, item]) => item && (item.status === 'pending' || item.status === 'cleanup_pending'))
        .map(([id]) => id)
      if (!ids.length) return Object.freeze({ applied: true, scanned: 0, cleaned: 0, failed: 0 })
      const r = await init()
      if (!r) return Object.freeze({ applied: false, reason: 'plugin_unavailable', scanned: ids.length })
      let cleaned = 0
      let failed = 0
      for (const id of ids) {
        try {
          const result = await r.retract(`private:${String(ownerUid)}`, id)
          if (result?.applied === true || result?.reason === 'not_found') {
            if (forgetMapping([id])) cleaned++
            else failed++
          } else {
            setMappingStatus([id], 'cleanup_pending')
            failed++
          }
        } catch {
          setMappingStatus([id], 'cleanup_pending')
          failed++
        }
      }
      return Object.freeze({ applied: failed === 0, scanned: ids.length, cleaned, failed })
    })().finally(() => { recoveryPromise = null })
    return recoveryPromise
  }

  async function purge({ timeoutMs = 25000 } = {}) {
    closed = true
    const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 25000)
    while (active > 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
    if (active > 0) {
      return Object.freeze({ applied: false, reason: 'in_flight', pending: active, removed: [], failed: [] })
    }
    try { router?.close?.() } catch {}
    map = null
    const removed = []
    const failed = []
    for (const f of [
      join(dataDir, `private-${String(ownerUid)}.json`),
      join(dataDir, `private-${String(ownerUid)}.json.lock`),
      mapPath(),
      mapPath() + '.tmp',
      tombstonePath(),
      tombstonePath() + '.tmp',
    ]) {
      try {
        if (existsSync(f)) { unlinkSync(f); removed.push(f) }
      } catch { failed.push(f) }
    }
    return Object.freeze({ applied: failed.length === 0, removed, failed })
  }

  return Object.freeze({
    enabled: ready,
    ownerUid: String(ownerUid),
    dataDir,
    observe,
    retract,
    recover,
    purge,
    close: () => { closed = true; try { router?.close?.() } catch {} },
  })
}
