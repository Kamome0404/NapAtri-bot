// consolidation 接线：初始化、读取、提示词块、调度。内部规则仍在 consolidation-runtime.mjs。
import { createConsolidationRuntime } from './consolidation-runtime.mjs'

export function createConsolidationLink({
  getService, memoryScope, log = () => {}, runtimeFactory = createConsolidationRuntime,
} = {}) {
  const runtime = runtimeFactory({
    getService,
    memoryScope,
    log: (...a) => { try { log(...a) } catch {} },
  })

  function load(target) {
    try { return runtime.load(target) || [] } catch { return [] }
  }

  function promptBlock(rows, target, preferenceTurn) {
    try { return runtime.promptBlock(rows, target, preferenceTurn) || '' } catch { return '' }
  }

  function schedule(uid) {
    try { return runtime.schedule(uid) } catch { return false }
  }

  return { runtime, load, promptBlock, schedule }
}
