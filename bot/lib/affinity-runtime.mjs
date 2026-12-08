// 关系分接线：实例、主人保底、白名单保底、态度调整。底层仍是 lib/affinity.mjs。
import { join } from 'node:path'
import { Affinity } from './affinity.mjs'

export function createAffinityRuntime({ dataDir, cfg = {}, log = () => {}, isOwner = () => false } = {}) {
  const aff = new Affinity(dataDir, log)

  function describe(target) { return aff.describe(target?.uid) }

  function ownerBoost(target) {
    if (!target || !isOwner(target.uid)) return
    aff.boost(target.uid, target.name, cfg.ownerFloor ?? 80)
  }

  function favoriteBoost(target) {
    if (!target) return
    aff.boost(target.uid, target.name, 10)
  }

  function adjustFromVerdict(target, verdict) {
    if (!target || !verdict) return 0
    return aff.adjust(target.uid, target.name, verdict.score, verdict.why)
  }

  return { aff, describe, ownerBoost, favoriteBoost, adjustFromVerdict }
}
