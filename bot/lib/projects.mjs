// 「她在做的事」账本（2026-11-03 鲸鲸三号 · L1 最小版）
//
// 目的（来自 32 篇 Claude 的 L1，主人同意先做最小版）：
//   她现在的作品只是"文件"——没有进度、没有投入、没有"放下它"这个动作可选。
//   这一版只做**记录**：哪件作品被她碰过几次、什么时候最后一次碰。
//
// 三条铁律（这一版）：
//   1) **不进提示词**、不改任何决策 —— 只写 data\在做.jsonl
//   2) **只记她自己动过的**（write / append / code 产出的文件），不记我们派的任务以外的东西
//   3) 不判"完成"、不判"放弃"——那些要她自己的话或主人点头，留给下一阶段
//
// 数据一行一条：
//   {"name":"创作/11-03-风从哪里来.txt","firstAt":…,"lastAt":…,"touches":3,"sessions":2,"ops":{"write":2,"code":1}}

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export const WORK_STATES = ['进行中', '搁置', '完成']

/** 从空间会话的 transcript 里抠出「她碰过的作品」→ Map<name, 次数> */
export function extractWorkPathsFromTranscript(transcript) {
  const out = new Map()
  const rows = Array.isArray(transcript) ? transcript : [transcript]
  for (const r of rows) {
    const line = String(r == null ? '' : r)
    if (!/(write|append|code)\s/.test(line)) continue
    const re = /创作[\/\\]([^\s→|，。；）)\]]+?\.(txt|md|png|jpg|jpeg|webp))/gi
    let m
    while ((m = re.exec(line)) !== null) {
      const name = '创作/' + m[1]
      out.set(name, (out.get(name) || 0) + 1)
    }
  }
  return out
}

export class ProjectLog {
  constructor({ file, log = () => {}, staleDays = 7 } = {}) {
    this.file = file
    this.log = log
    this.staleDays = Number(staleDays) || 7
    this.rows = []
    this.load()
  }

  load() {
    try {
      if (!this.file || !existsSync(this.file)) return
      const out = []
      for (const line of readFileSync(this.file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const o = JSON.parse(line)
          if (o && o.name) out.push(o)
        } catch {}
      }
      this.rows = out
    } catch { this.rows = [] }
  }

  save() {
    try {
      if (!this.file) return
      const dir = this.file.replace(/[\/\\][^\/\\]+$/, '')
      try { mkdirSync(dir, { recursive: true }) } catch {}
      writeFileSync(this.file, this.rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    } catch (e) { try { this.log('[在做] 存不下：' + String(e.message).slice(0, 40)) } catch {} }
  }

  /**
   * 记一次「她碰了这些作品」
   * @param {Map<string, number>|Array<string>} touched 文件名 → 这一轮碰了几次
   * @param {{at?:number, sessionId?:string}} opts
   */
  record(touched, { at = Date.now(), sessionId = '' } = {}) {
    const entries = touched instanceof Map ? [...touched.entries()] : (touched || []).map(n => [n, 1])
    if (!entries.length) return 0
    let changed = 0
    for (const [rawName, count] of entries) {
      const name = String(rawName || '').trim()
      if (!name) continue
      const n = Math.max(1, Number(count) || 1)
      let row = this.rows.find(r => r.name === name)
      if (!row) {
        row = {
          name, firstAt: at, lastAt: at, touches: 0, sessions: 0,
          ops: {}, status: '进行中',
        }
        this.rows.push(row)
      }
      row.lastAt = at
      row.touches = (Number(row.touches) || 0) + n
      if (sessionId && row.lastSession !== sessionId) {
        row.lastSession = sessionId
        row.sessions = (Number(row.sessions) || 0) + 1
      }
      changed++
    }
    if (changed) this.save()
    return changed
  }

  /** 进行中的（按最后触碰倒序） */
  active(now = Date.now()) {
    const staleMs = this.staleDays * 86400000
    return this.rows
      .filter(r => r.status !== '完成')
      .map(r => ({
        ...r,
        idleDays: Math.floor((now - (r.lastAt || now)) / 86400000),
        stale: now - (r.lastAt || now) > staleMs,
      }))
      .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))
  }

  /** 给人看的一句话摘要（只打日志，不进提示词） */
  summary(now = Date.now()) {
    const act = this.active(now)
    if (!act.length) return '账上还没有「在做的事」'
    const top = act.slice(0, 3).map(r => `${r.name.replace(/^创作\//, '')}（${r.touches} 次，${r.idleDays} 天未动）`)
    return `进行中 ${act.length} 件：` + top.join('；')
  }

  count() { return this.rows.length }
}
