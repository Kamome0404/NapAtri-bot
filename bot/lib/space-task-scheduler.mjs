// Space queue: one durable store and one scheduler for original tasks, local
// operator runs and the optional background tick. No new scheduler or sender.
const ownReceipt = r => r && typeof r.path === 'string' && r.path.length <= 240 &&
  /^(?:创作|日记)\//u.test(r.path) && /^[a-f0-9]{64}$/u.test(r.digest) && Number.isSafeInteger(r.bytes) && r.bytes > 0
const receiptsOf = r => (Array.isArray(r?.localWrites) ? r.localWrites : []).filter(ownReceipt).slice(0,16)
const outcomeOf = r => typeof r?.outcome === 'string' ? r.outcome.slice(0,48) : 'unconfirmed'
export function createSpaceTaskScheduler({
  store,
  addPromise,
  session,
  scopeOf,
  globals = globalThis,
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  autoRecoverUnknown = false,
  canRun = () => true,
  log = () => {},
} = {}) {
  if (!store || typeof store.pending !== 'function') throw new Error('space-scheduler: store required')
  if (typeof session !== 'function') throw new Error('space-scheduler: session required')
  if (typeof addPromise !== 'function') throw new Error('space-scheduler: addPromise required')
  if (typeof scopeOf !== 'function' || typeof canRun !== 'function') throw new Error('space-scheduler: scopeOf/canRun required')

  const queue = store.pending()
  let running = null, timer = null, paused = false, epoch = 0
  const say = (...args) => { try { log(...args) } catch {} }
  function syncHead() {
    const head = queue[0]
    globals.__spaceTask = head?.text || ''
    globals.__spaceTaskAt = head?.at || 0
    globals.__spaceTaskPid = head?.promiseId || ''
  }
  function allowed(task, check) {
    try { return !paused && canRun(task) === true && (!check || check() === true) } catch { return false }
  }
  function clearTimer() {
    if (!timer) return
    const handle = timer.handle
    timer = null
    globals.__spaceRunTimer = null
    if (handle != null) { try { clearTimeoutFn(handle) } catch {} }
  }
  function state() { return { running: !!running, runningId: running?.id || '', runningKind: running?.kind || '', paused, pending: queue.length } }
  function setPaused(value) {
    if (typeof value !== 'boolean') return state()
    if (paused !== value) {
      paused = value; epoch++
      if (paused) clearTimer()
    }
    if (!paused) schedule()
    return state()
  }
  function schedule() {
    if (store.failed || running || timer || !allowed(queue[0] || null)) return
    if (autoRecoverUnknown && typeof store.recoverUnknownOnce === 'function') {
      try {
        const recovered = store.recoverUnknownOnce(now())
        if (recovered.length) {
          queue.push(...recovered)
          syncHead()
          say(`[空间] 自动重排 unknown ${recovered.length} 项（每项一次）`)
        }
      } catch {}
    }
    const head = queue[0]
    if (!head || !allowed(head)) return
    const delay = Math.max(0, (head.retryAt || head.at + 60000) - now())
    const marker = { handle: null }; timer = marker
    marker.handle = setTimeoutFn(() => {
      if (marker !== timer) return Promise.resolve({ ok: false, error: 'stale_timer' })
      timer = null; globals.__spaceRunTimer = null
      return runNext()
    }, delay)
    if (timer === marker) globals.__spaceRunTimer = marker.handle
    try { marker.handle?.unref?.() } catch {}
  }

  async function runNext({ local = false, stillAllowed } = {}) {
    if (store.failed) return { ok: false, error: 'store_failed' }
    if (running) return { ok: false, error: 'busy' }
    if (!queue.length) return { ok: false, error: 'queue_empty' }
    const task = queue[0], localOnly = local === true || task.origin === 'local' || task.localRun === true
    if (!allowed(task, stillAllowed)) return { ok: false, error: 'paused_or_disabled' }
    clearTimer()
    const removeHead = () => { if (queue[0] === task) queue.shift(); syncHead() }
    if (now() - task.at > 30 * 60000) {
      if (!store.update(task.id, { status: 'expired' })) return { ok: false, error: 'store_failed' }
      removeHead(); say('[空间] 排队任务已过期，记录保留在队列日志'); schedule()
      return { ok: false, error: 'expired', status: 'expired', id: task.id }
    }
    if (!task.promiseId && task.origin !== 'local') {
      let rec
      try { rec = addPromise({ what: task.text, source: 'noteSpaceTask', distinct: true, taskKey: task.id }) } catch {}
      if (!rec?.id) {
        task.retryAt = now() + 60000
        if (store.update(task.id, { retryAt: task.retryAt })) schedule()
        return { ok: false, error: 'promise_unavailable' }
      }
      if (!store.update(task.id, { promiseId: String(rec.id) })) return { ok: false, error: 'store_failed' }
      task.promiseId = String(rec.id)
    }
    if (!store.update(task.id, { status: 'running', ...(localOnly ? { localRun: true } : {}) })) return { ok: false, error: 'store_failed' }
    running = { id: task.id, kind: localOnly ? 'local_task' : 'task' }
    const startEpoch = epoch, current = () => startEpoch === epoch && allowed(task,stillAllowed)
    try {
      say('[空间] 排队任务开始')
      const r = await session(localOnly ? '操作者在本机交给我的创作任务' : '他刚让她写/画点东西',
        localOnly ? { task, localOnly: true, stillAllowed: current } : { task })
      if (localOnly) {
        const writes = receiptsOf(r), outcome = current() ? outcomeOf(r) : 'interrupted'
        // A finished writing task requires a real result *and* an orderly end;
        // neither a model's note nor a file existing before the run proves either.
        const status = outcome === 'finished' && r?.localOnly === true && r.completed === true && writes.length ? 'finished' : 'unknown'
        const details = { lastOutcome: outcome, lastNote: status === 'finished' ? '本机写入已回读，内容是否符合要求可查看作品。' : '结果未确认，已保留记录，不自动重跑。', lastAt: now(), localWrites: writes }
        const persisted = store.update(task.id, { status, ...details })
        if (persisted) removeHead()
        return { ok: persisted && status === 'finished', ran: true, persisted, id: task.id,
          status: persisted ? status : 'unknown', outcome, wrote: writes.length > 0, writes, ...(!persisted ? { error: 'store_failed' } : {}) }
      }
      if (!r || r.outcome === 'no-action-failure') {
        if (task.parentId) {
          if (!store.update(task.id, { status: 'unknown', lastOutcome: 'no_action', lastNote: String(r?.note || '这次没做成，等主人再选一次').slice(0,200), lastAt: now() })) return { ok: false, error: 'store_failed' }
          removeHead(); say('[空间] 手工续作没做成，留在手记等选择，不自动再跑')
          return { ok: false, ran: true, status: 'unknown', id: task.id }
        }
        task.retryAt = now() + 60000
        if (!store.update(task.id, { status: 'pending', retryAt: task.retryAt, lastOutcome: 'no_action', lastNote: String(r?.note || '').slice(0,200), lastAt: now() })) return { ok: false, error: 'store_failed' }
        say('[空间] 会话未执行动作，任务保留等待重试')
        return { ok: false, ran: true, status: 'pending', id: task.id }
      }
      const acts = Array.isArray(r.transcript) ? r.transcript.map(x => String(x)).join(' ') : ''
      const hasRealAction = /(write|append|draw|code|read|mkdir|rename|delete|copy|list)\b/i.test(acts) || /写好了|已写|已保存|画好/i.test(String(r.note || ''))
      const status = task.parentId && !hasRealAction ? 'unknown' : ['ok','done','finished'].includes(r.outcome) ? 'finished' : 'unknown'
      if (!store.update(task.id, { status, lastOutcome: String(r.outcome || status), lastNote: String(r.note || '').slice(0,200), lastAt: now() })) return { ok: false, error: 'store_failed' }
      removeHead()
      say(status === 'finished' ? '[空间] 会话已完成，任务标记 finished' : '[空间] 会话已结束，任务结果待核对，不自动重复')
      return { ok: status === 'finished', ran: true, status, id: task.id }
    } catch (e) {
      const saved = store.update(task.id, { status: 'unknown', lastOutcome: 'unknown_error',
        lastNote: localOnly ? '本机任务中断，是否写入待核对。' : String(e?.message || '').slice(0,120), lastAt: now() })
      if (saved) removeHead()
      say('[空间] 任务异常、执行状态不确定，不自动重复')
      return { ok: false, ran: true, status: 'unknown', id: task.id, error: saved ? 'session_unconfirmed' : 'store_failed' }
    } finally {
      running = null
      if (queue[0] === task) task.retryAt = now() + 60000
      syncHead(); schedule()
    }
  }

  async function runFree({ background = false, stillAllowed } = {}) {
    if (store.failed) return { ok: false, error: 'store_failed' }
    if (running || queue.length) return { ok: false, error: 'queue_busy' }
    const task = { origin: 'local', background: background === true }
    if (!allowed(task,stillAllowed)) return { ok: false, error: 'paused_or_disabled' }
    running = { kind: background ? 'background' : 'local_free' }
    const startEpoch = epoch, current = () => startEpoch === epoch && allowed(task,stillAllowed)
    try {
      const r = await session(background ? '随便在自己的空间待一会儿' : '在本机空间自由创作', { localOnly: true, stillAllowed: current })
      const writes = receiptsOf(r), outcome = current() ? outcomeOf(r) : 'interrupted'
      const ok = outcome === 'finished' && r?.localOnly === true && r.completed === true
      return { ok, ran: true, status: ok ? 'finished' : 'unknown', outcome, wrote: writes.length > 0, writes,
        newImages: 0, ...(!ok ? { error: 'session_unconfirmed' } : {}) }
    } catch { return { ok: false, ran: true, status: 'unknown', error: 'session_unconfirmed' } }
    finally { running = null; schedule() }
  }

  function note(text, eventKey = '', { origin } = {}) {
    const t = String(text || '').trim().slice(0, 300)
    if (!t) return
    const key = String(eventKey || '')
    const at = now()
    if (store.failed) throw Error('空间队列不可写，任务未接收')
    const existing = store.findEvent(key, at)
    if (existing) return existing
    const task = store.add({ text:t, at, eventKey:key, ...(origin === 'local' ? { origin } : {}) })
    if (!task) throw Error('空间队列保存失败，任务未接收')
    queue.push(task); syncHead(); say(`[空间] 记下任务（${t.length} 字），排队 ${queue.length} 项`); schedule()
    return task
  }
  function eventKey(target = {}) {
    const id = String(target.msgId ?? target.message_id ?? ''), scope = scopeOf(target)
    return id && id !== 'undefined' && id !== 'null' && scope ? `${scope}:${id}` : ''
  }
  function handbook(limit = 20) { return typeof store.interrupted === 'function' ? store.interrupted(limit) : [] }
  function resolve(id, action, options) {
    if (typeof store.resolve !== 'function') return { ok: false, error: 'unsupported' }
    const r = store.resolve(id, action, options)
    if (r.ok && r.action === 'resume' && r.task) { queue.push(r.task); syncHead(); schedule() }
    if (r.ok && (r.action === 'park' || r.action === 'drop')) syncHead()
    return r
  }
  function cancel(id) {
    if (store.failed) return { ok: false, error: 'store_failed' }
    const wasHead = queue[0]?.id === String(id || '')
    const r = store.cancel(id)
    if (r.ok) {
      const at = queue.findIndex(t => t.id === r.id)
      if (at >= 0) queue.splice(at, 1)
      if (wasHead) clearTimer()
      syncHead(); if (wasHead) schedule()
    }
    return r
  }
  return { syncHead, schedule, note, eventKey, queue, cancel, handbook, resolve, runNext, runFree, setPaused, state }
}
