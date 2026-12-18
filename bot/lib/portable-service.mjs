// portable 事件记忆生命周期：懒启动、冲突检查、boot gap、关闭/中断。
// 群入口复用存量载体，但不启用、读写或继承原私聊 service。
import { bindGroupMemoryStore, groupMemoryBinding, groupRecallKnown, groupSourcesCurrent, mutateGroupMemory } from '../atri-pilot/portable-memory-core/core.mjs'
export function createPortableService({
  enabled = false, ownerShadow = false, ownerFormal = false, autoEnroll = true,
  cfg = {}, getSelfId = () => '', isPilotEnabled = () => false,
  log = () => {}, createOneBotMemory, normalizePortableUsers, onRevoked = null,
} = {}) {
  const state = { memory: null, failed: false, bootGap: false }
  let account = ''
  const bootRecalls = new Set()

  function applyBootGap(memory) {
    if (!state.bootGap) return
    if (bootRecalls.has('*')) memory.interrupt()
    else for (const uid of bootRecalls) memory.interrupt({ onlyUid: uid })
    bootRecalls.clear()
    state.bootGap = false
  }

  function service() {
    const liveAccount = String(getSelfId() || '')
    if (!enabled || state.failed || !liveAccount || (account && account !== liveAccount)) return null
    try {
      if (!state.memory) {
        if (isPilotEnabled()) throw Error('memory modes conflict')
        const users = normalizePortableUsers(process.env.ATRI_PORTABLE_USERS, {
          owners: cfg.owners || [], ownerShadow: ownerShadow || ownerFormal,
        })
        state.memory = createOneBotMemory({ dbPath: process.env.ATRI_PORTABLE_DB, selfId: liveAccount, users, enabled: true, onRevoked, ...(autoEnroll === false ? { autoEnroll:false } : {}) })
        account = liveAccount
      }
      applyBootGap(state.memory)
      return state.memory
    } catch {
      state.failed = true
      try { log('[事件记忆] 未能启动，普通聊天继续') } catch {}
      return null
    }
  }

  function recoverTransport(verifiedAccount) {
    if (!enabled || !verifiedAccount || verifiedAccount !== String(getSelfId() || '') ||
        (account && account !== verifiedAccount)) return null
    state.failed = false
    return service()?.recoverTransport?.(verifiedAccount) ?? null
  }
  function resumeAfterGap(args = {}) { return state.memory && service() ? state.memory.resumeAfterGap?.(args) ?? null : null }
  function grant(uid) { try { return state.memory && service() ? state.memory.operatorGrant?.(uid) === true : false } catch { return false } }
  function markBootGap(uid = '*') { bootRecalls.add(uid); state.bootGap = true }
  function interrupt(options) { try { state.memory?.interrupt(options) } catch {} }
  function close() { try { state.memory?.close() } catch {} ; state.memory = null }

  const groupAccountCurrent = self => !!self && String(getSelfId() || '') === self && (!account || account === self)
  const groupOnline = self => enabled && !isPilotEnabled() && groupAccountCurrent(self)
  function groupMemory(binding) {
    const s = groupMemoryBinding(binding)
    return s && groupOnline(s.account) ? bindGroupMemoryStore(process.env.ATRI_PORTABLE_DB, 'portable', s,
      { live: () => groupOnline(s.account) }) : null
  }
  function retractGroupMemory({ account: self, groupId, author, messageId } = {}) {
    if (!groupAccountCurrent(self)) return false
    const filePath = process.env.ATRI_PORTABLE_DB
    if (!filePath && !enabled) return true // no configured Portable carrier
    const known = groupRecallKnown(filePath, 'portable', { account: self, groupId, author, messageId })
    if (known !== true) return known === false
    if (isPilotEnabled()) return false
    return mutateGroupMemory(filePath, 'portable', 'retract', { binding: { account: self, groupId }, value: { author, messageId } })
  }
  function groupSourceCurrent(binding, sources) {
    const s = groupMemoryBinding(binding)
    if (!s || !groupAccountCurrent(s.account)) return null
    const filePath = process.env.ATRI_PORTABLE_DB
    return !filePath && !enabled ? true : groupSourcesCurrent(filePath, 'portable', s, sources)
  }
  return { state, service, recoverTransport, resumeAfterGap, grant, markBootGap, interrupt, close, groupMemory, retractGroupMemory, groupSourceCurrent }
}

// This host-only facade reads only an independently granted group tuple. No
// reply opt-in, social relationship, sender @ or private consent is a grant.
export function createGroupMemory({ portable, hippocampus = () => null, hippocampusPath,
  hippocampusRecallEnabled = () => true, sourceCurrent } = {}) {
  const portableConfigured = typeof portable === 'function'
  const getPortable = portableConfigured ? portable : () => null
  const recalls = new Map(), protectedAreas = new Set()
  let recallOverflow = false
  const areaOf = (bot, group) => `${bot}.${group}`
  const noticeKey = (bot, group, author, id) => `${areaOf(bot, group)}:${author}:${id}`
  const recalled = (s, author, id) => recalls.has(noticeKey(s.account, s.groupId, author, String(id)))
  const checked = value => { try { return value() === true } catch { return false } }
  const hasPathPort = typeof hippocampusPath === 'function'
  async function provider(get) { try { return await get() } catch { return null } }
  const rowSources = (s, row) => row.sourceEventIds.map(id => ({ id, author: row.replyIds.includes(id) ? s.account : s.uid }))
  function sourcesCurrent(s, sources, portablePort) {
    if (sources.some(({ author, id }) => recalled(s, author, id))) return false
    if (sourceCurrent !== undefined && !checked(() => sourceCurrent(s, sources))) return false
    if (portableConfigured && (!portablePort || !checked(() => portablePort.groupSourceCurrent(s, sources)))) return false
    if (hasPathPort && !checked(() => {
      const filePath = hippocampusPath()
      return filePath === '' || groupSourcesCurrent(filePath, 'hippocampus', s, sources)
    })) return false
    return true
  }
  async function hippoForTurn(s, live) {
    if (!live()) return null
    if (hasPathPort) {
      // Metadata lookup without requesting a cold facade or worker.
      const status = bindGroupMemoryStore(hippocampusPath(), 'hippocampus', s)?.status()
      if (status?.allowed !== true || status.gap !== false) return null
    }
    return live() ? provider(hippocampus) : null
  }
  const freshGrant = ({ store, generation }) => checked(() => {
    const state = store.status()
    return state?.allowed === true && state.gap === false && state.generation === generation
  })
  async function open(identity, { before, exclude = [], query = '', readHistory = true, isCurrent, isExchangeCurrent = isCurrent } = {}) {
    const s = identity?.account === 'onebot' ? groupMemoryBinding({ account: identity.bot, groupId: identity.groupId, uid: identity.peer, scope: identity.scope }) : null
    const scopeLive = () => !!s && !recallOverflow && !protectedAreas.has(areaOf(s.account, s.groupId)) &&
      (isExchangeCurrent === undefined || checked(isExchangeCurrent))
    const live = () => scopeLive() && (isCurrent === undefined || checked(isCurrent))
    if (!live() || identity.scope !== s.scope || !Number.isSafeInteger(before) || before < 1 || !Array.isArray(exclude) || exclude.length > 128 || typeof query !== 'string') return null
    // Retry only this tuple's pending recall (or a precise bot receipt in its
    // room) as the real connection becomes usable again; no poller or replay.
    let retries = 0
    for (const item of recalls.values()) if (item.args.account === s.account && item.args.groupId === s.groupId &&
        (item.args.author === s.account || item.args.author === s.uid) && retries++ < 4) void settle(item)
    const [portablePort, hippoPort] = await Promise.all([provider(getPortable), provider(() => hippoForTurn(s, live))])
    if (!live()) return null
    const leases = [], byId = new Map(), conflicting = new Set()
    const mayRead = carrier => carrier !== 'hippocampus' || checked(hippocampusRecallEnabled)
    for (const [carrier, port] of [['portable', portablePort], ['hippocampus', hippoPort]]) try {
      if (!port || !live()) continue
      const store = port.groupMemory?.(s), status = store?.status?.()
      if (status?.allowed !== true || status.gap !== false || !Number.isSafeInteger(status.generation) || status.generation < 1) continue
      const generation = status.generation, lease = { store, generation, carrier }
      leases.push(lease)
      // A quiet turn still needs its normal, independently authorized receipt lease.
      if (!readHistory || !mayRead(carrier) || !live()) continue
      for (const row of store.read({ generation, before, query: query.trim().slice(0, 120), excludeEventIds: exclude, limit: 2 })) {
        if (row.scope !== s.scope || row.bot !== s.account || row.groupId !== s.groupId || row.author !== s.uid || row.generation !== generation ||
            !Array.isArray(row.sourceEventIds) || !Array.isArray(row.replyIds) || !sourcesCurrent(s, rowSources(s, row), portablePort)) continue
        const prev = byId.get(row.id)?.row
        if (!prev) byId.set(row.id, { row, lease })
        else if (row.at !== prev.at || row.text !== prev.text || row.replyText !== prev.replyText || JSON.stringify(row.sourceEventIds) !== JSON.stringify(prev.sourceEventIds)) conflicting.add(row.id)
      }
    } catch {} // Failure in one carrier is not permission to borrow another scope.
    if (!leases.length) return null
    const selected = [...byId.values()].filter(({ row }) => !conflicting.has(row.id)).sort((a, b) => b.row.at - a.row.at).slice(0, 2)
    const validRows = () => selected.every(({ row, lease }) => mayRead(lease.carrier) && freshGrant(lease) &&
      sourcesCurrent(s, rowSources(s, row), portablePort) && checked(() => lease.store.verifyRead(row)))
    const current = () => live() && validRows()
    const receiptCurrent = () => scopeLive() && validRows()
    if (!current()) return null
    let submitted = false
    const result = (p = false, h = false) => Object.freeze({ portable: p, hippocampus: h, complete: p && h })
    return Object.freeze({ rows: Object.freeze(selected.map(({ row }) => row)), current, receiptCurrent,
      async commit({ inputs, reply, keepReplyText = true } = {}) {
        if (submitted || typeof keepReplyText !== 'boolean' || !receiptCurrent() || !Array.isArray(inputs) || !inputs.length || inputs.length > 8 || !reply ||
            inputs.some(row => !row || row.bot !== s.account || row.groupId !== s.groupId || row.author !== s.uid) ||
            reply.bot !== s.account || reply.groupId !== s.groupId || reply.peer !== s.uid) return result()
        const sources = [...inputs.map(({ id }) => ({ id, author: s.uid })), { id: reply.id, author: s.account }]
        if (!sourcesCurrent(s, sources, portablePort)) return result()
        const ready = new Map(leases.filter(freshGrant).map(lease => [lease.carrier, lease]))
        if (!ready.size) return result()
        submitted = true
        const saved = await Promise.allSettled(['portable', 'hippocampus'].map(async carrier => {
          const lease = ready.get(carrier)
          const mayCommit = () => !!lease && scopeLive() && freshGrant(lease) && sourcesCurrent(s, sources, portablePort)
          if (!mayCommit()) return false
          return lease.store.capture({ generation: lease.generation, inputs, receipts: [reply], keepReplyText }, mayCommit)
        }))
        return result(...saved.map(slot => slot.status === 'fulfilled' && slot.value === true))
      },
    })
  }
  async function settleOne(get, args) {
    const port = await provider(get)
    if (!port) return false
    if (args.author !== args.account) {
      const status = port.groupMemory?.({ account: args.account, groupId: args.groupId, uid: args.author })?.status?.()
      if (status?.generation === 0) return true
    }
    return (await port.retractGroupMemory?.(args)) === true
  }
  async function settleHippo(args) {
    if (hasPathPort) {
      const filePath = hippocampusPath()
      if (filePath === '') return true // no configured Hippocampus carrier
      const known = groupRecallKnown(filePath, 'hippocampus', args)
      if (known !== true) return known === false
    }
    return settleOne(hippocampus, args)
  }
  function settle(item, force = false) {
    if (item.inFlight) return item.inFlight
    if (!force && item.tryAfter > Date.now()) return Promise.resolve(false)
    item.tryAfter = Date.now() + 2_000
    // Two stable slots. An unavailable provider is never compacted out of the
    // acknowledgement, including across reconnect or worker replacement.
    item.inFlight = Promise.allSettled([
      item.done[0] || !portableConfigured ? true : settleOne(getPortable, item.args),
      item.done[1] ? true : settleHippo(item.args),
    ]).then(results => {
      results.forEach((result, i) => { if (result.status === 'fulfilled' && result.value === true) item.done[i] = true })
      const both = item.done.every(Boolean)
      if (both && recalls.get(item.key) === item) recalls.delete(item.key)
      return both
    }).finally(() => { item.inFlight = null })
    return item.inFlight
  }
  function notice({ bot, groupId, author, id } = {}) {
    if (![bot, groupId, author].every(value => typeof value === 'string' && /^[1-9][0-9]{4,19}$/u.test(value)) ||
        !(typeof id === 'string' || Number.isSafeInteger(id)) || !/^-?[1-9][0-9]{0,19}$/u.test(String(id))) return Promise.resolve(false)
    const key = noticeKey(bot, groupId, author, String(id)), prior = recalls.get(key)
    if (prior) return settle(prior, true)
    if (recalls.size >= 2048) {
      if (protectedAreas.size < 128) protectedAreas.add(areaOf(bot, groupId))
      else if (!protectedAreas.has(areaOf(bot, groupId))) recallOverflow = true
      return Promise.resolve(false)
    }
    // Fence before any await; the original dispatch callback can check it.
    const item = { key, args: { account: bot, groupId, author, messageId: String(id) }, done: [false, false], inFlight: null, tryAfter: 0 }
    recalls.set(key, item)
    return settle(item, true)
  }
  return Object.freeze({ open, notice })
}
