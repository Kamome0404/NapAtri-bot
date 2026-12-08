// pilot 事件记忆接线：启动、撤回同意、friend_recall gap、分段、关闭状态。
// portable/autobio/群聊不动。
export function createPilotRuntime({
  enabled = false, pilotUid, scope, log = () => {}, getSelfId = () => '',
  dynamicImport = spec => import(spec), now = Date.now,
} = {}) {
  const state = {
    service: null, turnFactory: null, bootGap: false, segment: 0, lastAt: 0,
    shuttingDown: false, bootPromise: null, withdrawAt: 0,
  }

  function service() { return state.service }
  function turnFactory() { return state.turnFactory }
  function markGap() { try { state.service?.markGap() } catch {} }
  function markBootGap() { state.bootGap = true }
  function markShuttingDown() { state.shuttingDown = true }

  function boot() {
    if (!enabled) return
    state.bootPromise = (async () => {
      let service
      try {
        const [{ startGuardedPilotFixture }, { createPilotTurnObserver }] = await Promise.all([
          dynamicImport('../atri-pilot/atri-pilot-guarded-runtime.mjs'),
          dynamicImport('../atri-pilot/atri-pilot-controller.mjs'),
        ])
        service = await startGuardedPilotFixture({ onGap: () => log('[事件记忆] delivery_gap') })
        if (state.bootGap) service.markGap()
        if (state.withdrawAt) {
          service.withdrawConsent(state.withdrawAt)
          if (state.shuttingDown) await service.close()
          else state.service = service
          return
        }
        await service.startMemory()
        if (state.withdrawAt) service.withdrawConsent(state.withdrawAt)
        if (state.bootGap) service.markGap()
        if (state.shuttingDown) { await service.close(); return }
        state.turnFactory = createPilotTurnObserver
        state.service = service
      } catch (error) {
        try { await service?.close() } catch {}
        try { log(`[事件记忆] 初始化未完成，普通聊天继续：${String(error?.stack || error?.message || error).slice(0, 1200)}`) } catch {}
      }
    })()
    return state.bootPromise
  }

  function consentCommand(d) {
    if (!enabled || d?.post_type !== 'message' || d?.message_type !== 'private' || d.group_id != null
      || String(d.user_id) !== String(pilotUid) || String(d.sender?.user_id) !== String(pilotUid)
      || !Array.isArray(d.message) || !d.message.length
      || !d.message.every(x => x?.type === 'text' && typeof x?.data?.text === 'string')
      || d.message.map(x => x.data.text).join('').trim() !== '撤回事件记忆同意') return false
    state.withdrawAt = now()
    if (state.service) state.service.withdrawConsent(state.withdrawAt)
    return true
  }

  function notice(d) {
    if (!enabled || d?.post_type !== 'notice' || d?.notice_type !== 'friend_recall') return
    if (!state.service) { state.bootGap = true; return }
    try {
      const selfId = String(getSelfId() || '')
      if (!selfId || String(d.self_id) !== selfId || d.group_id != null) { state.service.markGap(); return }
      let kind = null
      if (String(d.user_id) === String(pilotUid)) kind = 'user'
      else if (String(d.user_id) === selfId) {
        if (String(d.target_id || '') !== String(pilotUid)) { state.service.markGap(); return }
        kind = 'reply'
      } else return
      const raw = d.message_id
      if ((typeof raw === 'number' && !Number.isSafeInteger(raw)) || !Number.isSafeInteger(d.time)) { state.service.markGap(); return }
      if (!state.service.notice({ targetScope: scope, kind, msgId: String(raw), at: d.time * 1000 })) state.service.markGap()
    } catch { try { state.service.markGap() } catch {} }
  }

  function segmentFor(d) {
    if (!enabled || String(d?.user_id) !== String(pilotUid)) return
    consentCommand(d)
    if (!state.service) state.bootGap = true
    const at = now()
    if (!state.lastAt || at - state.lastAt > 600000) state.segment++
    state.lastAt = at
    d._pilotSegment = 'segment:' + state.segment
  }

  return { state, service, turnFactory, boot, consentCommand, notice, segmentFor, markGap, markBootGap, markShuttingDown }
}
