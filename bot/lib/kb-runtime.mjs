// 知识库接线：全局学习.txt、每群独立库、私聊独立库。底层 Knowledge 不改。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Knowledge } from './learn.mjs'

export function createKbRuntime({ globalFile, dataDir, cfg = {}, log = () => {} } = {}) {
  const KB = new Knowledge(globalFile, log)
  const groupKB = new Map()
  const privateKB = new Map()
  const unavailableKB = { add: () => false, search: () => [], count: () => 0 }

  function kbForGroup(gid, { isolated = false } = {}) {
    const g = String(gid || '')
    if (!g) return KB
    if (!isolated && cfg.groups && cfg.groups.separateMemory === false) return KB
    if (groupKB.has(g)) return groupKB.get(g)
    const dir = join(dataDir, 'groups', g)
    try { mkdirSync(dir, { recursive: true }) } catch {}
    const f = join(dir, '学习.txt')
    try { if (!existsSync(f)) writeFileSync(f, '', 'utf8') } catch {}
    const kb = new Knowledge(f, log)
    groupKB.set(g, kb)
    log(`[记忆] 群 ${g} 独立记忆库：${kb.count()} 条`)
    return kb
  }

  function kbForConversation(target = {}) {
    const gid = String(target.gid || target.group_id || '')
    const uid = String(target.uid || target.user_id || '')
    if (gid && gid !== 'private') return /^\d+$/.test(gid) ? kbForGroup(gid, { isolated: true }) : unavailableKB
    if (!/^\d+$/.test(uid)) return unavailableKB
    if (privateKB.has(uid)) return privateKB.get(uid)
    const dir = join(dataDir, 'private', uid)
    try { mkdirSync(dir, { recursive: true }) } catch { return unavailableKB }
    const kb = new Knowledge(join(dir, '学习.txt'), log)
    privateKB.set(uid, kb)
    return kb
  }

  function kbAddForGroup(gid, item) {
    const kb = kbForGroup(gid)
    return kb.add(item)
  }

  return { KB, groupKB, privateKB, unavailableKB, kbForGroup, kbForConversation, kbAddForGroup }
}
