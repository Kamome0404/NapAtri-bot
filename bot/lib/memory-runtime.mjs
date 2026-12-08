// 记忆有效性门面：只放“这条记忆现在还算不算数”的校验。
// portable / consolidation / history revision 由 main 注入；不启动海马体。
import { referenceStillCurrent } from './memory-reference.mjs'

export function createMemoryRuntime({
  getService,
  memoryScope,
  getHistoryRevision,
  getConsolidation,
  log = () => {},
} = {}) {
  if (typeof getService !== 'function') throw new Error('memory-runtime: getService required')
  if (typeof getConsolidation !== 'function') throw new Error('memory-runtime: getConsolidation required')

  function currentDerivedHistory(target) {
    const snaps = target?._derivedSnapshots
    if (!Array.isArray(snaps) || !snaps.length) return true
    const generation = target?._pilotTurn?.generation
    if (!Number.isSafeInteger(generation)) return false
    try {
      const rows = getService()?.loadDerived?.({ uid: target.uid, generation, limit: 32 }) || []
      return snaps.every(s => rows.some(r => r.id === s.id && r.ownEventId === s.ownEventId && r.sources.map(x => x.id).join('|') === s.sourceIds.join('|')))
    } catch { return false }
  }

  function currentEpisodeProvenance(target) {
    const p = target?._pilotEpisodeProvenance
    if (!p) return undefined
    try { return getService()?.revalidateEpisode?.({ uid: target.uid, provenance: p }) || null } catch { return null }
  }

  function currentSoftHistory(target) {
    const p = target?._pilotSoftHistory
    if (!p) return true
    try {
      const cur = getService()?.readPreferenceHistory?.({ uid: target.uid, activity: p.activity, object: p.object })
      return !!cur && cur.eventId === p.eventId && cur.version === p.version && cur.created === p.created && cur.polarity === p.polarity
    } catch { return false }
  }

  function currentPreferenceProvenance(target) {
    const provenance = target?._pilotMemoryProvenance
    if (!provenance || provenance.kind !== 'preference') return undefined
    try { return getService()?.revalidatePreference?.({ uid: target.uid, provenance }) || null } catch { return null }
  }

  function pilotMemoryCurrent(target) {
    if (!getConsolidation().stillCurrent(target) || !currentDerivedHistory(target) || !currentSoftHistory(target)) return false
    return referenceStillCurrent({
      used: target?._pilotMemoryUsed, answer: false, turn: target?._pilotTurn,
      reference: target?._pilotMemoryReference, provenance: target?._pilotMemoryProvenance,
      currentProvenance: currentPreferenceProvenance(target),
      episodeProvenance: target?._pilotEpisodeProvenance, currentEpisodeProvenance: currentEpisodeProvenance(target),
      historyRev: null, currentRev: 0,
    })
  }

  function ownerMemoryCurrent(target) {
    if (!getConsolidation().stillCurrent(target) || !currentDerivedHistory(target) || !currentSoftHistory(target)) return false
    return referenceStillCurrent({
      used: target?._pilotMemoryUsed, answer: target?._ownerMemoryAnswer, turn: target?._pilotTurn,
      reference: target?._pilotMemoryReference, provenance: target?._pilotMemoryProvenance,
      currentProvenance: currentPreferenceProvenance(target),
      episodeProvenance: target?._pilotEpisodeProvenance, currentEpisodeProvenance: currentEpisodeProvenance(target),
      historyRev: target?._ownerMemoryHistoryRev,
      currentRev: getHistoryRevision?.(String(target?.uid || '')) || 0,
    })
  }

  // 海马体接入点：本阶段只保留名字，零加载/零调用；未来必须由完整回执/撤回闭环触发。
  const optionalConfirmedCapture = null

  return {
    currentDerivedHistory, currentEpisodeProvenance, currentSoftHistory, currentPreferenceProvenance,
    pilotMemoryCurrent, ownerMemoryCurrent, optionalConfirmedCapture,
  }
}
