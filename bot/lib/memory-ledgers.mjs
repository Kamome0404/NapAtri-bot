// 记忆外围账本：承诺、在做的事、分叉、意图、偏好候选。只构造实例，不改规则。
import { join } from 'node:path'
import { PromiseLog } from './promise.mjs'
import { ProjectLog } from './projects.mjs'
import { ForkLog } from './fork.mjs'
import { IntentLog } from './intent.mjs'
import { PreferenceLog } from './preferences.mjs'

export function createMemoryLedgers({ dataDir, cfg = {}, log = () => {}, intentSourceCurrent } = {}) {
  const L = m => { try { log(m) } catch {} }
  return {
    PROMISES: new PromiseLog({ file: join(dataDir, '承诺.jsonl'), log: L, ttlMs: 30 * 60 * 1000 }),
    PROJECTS: new ProjectLog({ file: join(dataDir, '在做.jsonl'), log: L, staleDays: Number((cfg.projects || {}).staleDays) || 7 }),
    FORKS: new ForkLog({ file: join(dataDir, '分叉.jsonl'), log: L }),
    INTENTS: new IntentLog({ file: join(dataDir, '意图.jsonl'), log: L, sourceCurrent: intentSourceCurrent }),
    PREFERENCES: new PreferenceLog({ file: join(dataDir, '偏好候选.jsonl'), log: L }),
  }
}
