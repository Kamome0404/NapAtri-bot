// 海马体影子后端：关闭时不启动 worker、不打开库。
// 原 owner 私聊还是影子写入；独立群端口另验存量授权与 QQ 来源。
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { bindGroupMemoryStore, groupRecallKnown } from '../atri-pilot/portable-memory-core/core.mjs'

export function createHippocampusShadow({ enabled = false, filePath, ownerUid, onEvent = () => {}, log = () => {}, queueFactory = null } = {}) {
  const owner = String(ownerUid || '')
  let queue = null
  let starting = null
  let closed = false
  let blocked = false
  // Durable process-nonce: restart keeps the same consent binding. Explicit revoke
  // still invalidates; config/owner changes produce a different consent scope.
  const nonceFile = filePath ? `${filePath}.run-nonce` : ''
  function loadRunNonce() {
    try {
      if (nonceFile && existsSync(nonceFile)) {
        const v = readFileSync(nonceFile, 'utf8').trim()
        if (/^[0-9a-f]{32}$/.test(v)) return v
      }
    } catch {}
    const n = randomBytes(16).toString('hex')
    try {
      if (nonceFile) {
        mkdirSync(dirname(nonceFile), { recursive: true })
        try { writeFileSync(nonceFile, n + '\n', { encoding: 'utf8', flag: 'wx' }) }
        catch {
          const v = readFileSync(nonceFile, 'utf8').trim()
          if (/^[0-9a-f]{32}$/.test(v)) return v
        }
      }
    } catch {}
    return n
  }
  let runNonce = enabled ? loadRunNonce() : randomBytes(16).toString('hex')

  function state() {
    return { enabled: !!enabled, owner, ready: !!queue, runNonce, closed, blocked }
  }

  async function ensure(allowBlocked = false, existingOnly = false) {
    if (!enabled || closed || (blocked && !allowBlocked)) return null
    if (queue) return queue
    if (starting) return starting
    starting = (async () => {
      try {
        let q
        const open = { filePath, onEvent, ...(existingOnly ? { existingOnly: true } : {}) }
        if (typeof queueFactory === 'function') q = await queueFactory(open)
        else {
          const { HippocampusWorkerQueue } = await import('./hippocampus-worker-queue.mjs')
          q = new HippocampusWorkerQueue(open)
        }
        const ready = await q.waitReady()
        if (!ready || closed) { try { await q.close() } catch {} ; return null }
        queue = q
        log('[海马体] 影子后端已启动（不召回）')
        return q
      } catch (e) {
        log(`[海马体] 影子后端不可用：${String(e?.message || e).slice(0, 120)}`)
        return null
      } finally { starting = null }
    })()
    return starting
  }

  async function call(method, payload, successStatuses = new Set(['committed']), stillCurrent) {
    if (!enabled) return { accepted: false, reason: 'disabled' }
    if (!owner) return { accepted: false, reason: 'owner_missing' }
    const current = () => { try { return stillCurrent === undefined || stillCurrent() === true } catch { return false } }
    if (!current()) return { accepted: false, reason: 'source_changed' }
    if (blocked && method !== 'consentShadow') return { accepted: false, reason: 'reconsent_required' }
    const q = await ensure(method === 'consentShadow')
    if (!q) return { accepted: false, reason: 'unavailable' }
    if (!current()) return { accepted: false, reason: 'source_changed' }
    const sent = q[method]({ ...payload, scope: `private:${owner}`, uid: owner, runNonce })
    if (!sent?.accepted) return { accepted: false, reason: sent?.reason || 'rejected' }
    const result = await sent.result
    if (!result || !successStatuses.has(result.status)) {
      if (result?.status === 'unknown') { try { await q.close() } catch {} ; queue = null; blocked = true }
      return { accepted: false, status: result?.status || 'unknown', not_found: result?.status === 'not_found' }
    }
    if (method === 'consentShadow' && result.status === 'committed') blocked = false
    return { accepted: true, status: result.status }
  }

  async function consent({ granted, revision, commandId, expectedRevision } = {}) {
    return call('consentShadow', { granted: !!granted, revision, commandId, expectedRevision }, new Set(['committed', 'duplicate']))
  }

  async function capture({ messageId, eventAt, incoming, deliveredParts, replyIds, runtimeGrant, stillCurrent } = {}) {
    if (!Array.isArray(deliveredParts) || !Array.isArray(replyIds) || deliveredParts.length !== replyIds.length ||
        (runtimeGrant !== undefined && (!runtimeGrant || typeof stillCurrent !== 'function'))) {
      return { accepted: false, reason: 'invalid_parts' }
    }
    return call('captureShadow', {
      eventId: `qq:${String(messageId)}:in`, text: String(incoming || ''), at: eventAt,
      confirmedReplies: deliveredParts, replyIds, ...(runtimeGrant === undefined ? {} : { runtimeGrant }),
    }, new Set(['committed', 'duplicate']), stillCurrent)
  }

  async function retract({ eventId, replyId = '' } = {}) {
    return call('retractShadow', { eventId, replyId }, new Set(['committed', 'deleted', 'duplicate']))
  }
  async function memoryEvent({ key, operationId, type, at, sourceRefs = [], expectedRevision = null } = {}) {
    return call('memoryStateEvent', { key, operationId, type, at, sourceRefs, expectedRevision }, new Set(['committed', 'duplicate']))
  }
  async function setDecayCursor({ at, eventId } = {}) {
    return call('decayCursorSet', { at, eventId }, new Set(['committed']))
  }


  async function close() {
    closed = true
    if (queue) { const q = queue; queue = null; try { await q.close() } catch {} }
  }

  const groupLive = () => enabled && !closed
  async function writeGroup(op, args, stillLive = groupLive) {
    try {
      if (!groupLive() || !stillLive() || !lstatSync(filePath).isFile()) return false
      const q = await ensure(true, true)
      if (!q || !groupLive() || !stillLive()) return false
      const submitted = q.groupMemoryWrite?.(op, args)
      const resetGroupQueue = async () => { if (queue === q) { queue = null; try { await q.close() } catch {} } }
      if (!submitted?.accepted) {
        if (['closed', 'worker_unavailable'].includes(submitted?.reason)) await resetGroupQueue()
        return false
      }
      const result = await submitted.result
      if (result?.status === 'unknown') await resetGroupQueue()
      return result?.status === 'committed' || result?.status === 'duplicate'
    } catch { return false }
  }
  function groupMemory(binding) {
    return groupLive() ? bindGroupMemoryStore(filePath, 'hippocampus', binding, { live: groupLive, write: writeGroup }) : null
  }
  function retractGroupMemory({ account, groupId, author, messageId } = {}) {
    if (!groupLive()) return false
    const args = { account, groupId, author, messageId }
    const known = groupRecallKnown(filePath, 'hippocampus', args)
    return known === true ? writeGroup('retract', { binding: { account, groupId }, value: { author, messageId } }) : known === false
  }
  return { consent, capture, retract, memoryEvent, setDecayCursor, close, state, groupMemory, retractGroupMemory }
}
