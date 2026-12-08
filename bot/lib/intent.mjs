// 有期限的意图（2026-11-02 鲸鲸三号 · 第 4 步）
//
// 为什么只做「继续当前作品」这一种（照着 22 篇的实施顺序）：
//   它是唯一一个"她自己说过、又有明确对象、又能验证"的意图类型。
//   别的一上来就做（比如"我想学点什么"）没法验证，只会变成新的台词。
//
// 三条设计原则：
//   1) **有对象**：必须指向 她的空间\创作\ 里真实存在的文件
//   2) **有期限**：默认到当天 23:59 失效；过期不扣分、不记账、不提醒
//   3) **可撤回**：她说"算了/不弄了"就撤回；撤回本身也留一条事实（不算罪）
//
// 另外：判定只看她**自己说的话**，不看主人说的（主人让她做会用现成的 pendingTask）。

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { runtimeReceiptIds } from './conv-tail.mjs'

export const INTENT_KINDS = ['continue_work']

const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim()

/** 当天 23:59:59 的时间戳 */
export function endOfDay(now = Date.now()) {
  const d = new Date(now)
  d.setHours(23, 59, 59, 999)
  return d.getTime()
}

/**
 * 从她自己的回复里判断"她是不是说要接着做某个作品"。
 * @param {string} text 她这一轮说的话
 * @param {string[]} works 近期作品文件名（如 ['11-02-三行心情.txt', ...]），按新→旧
 * @returns {{hit:boolean, target?:string, reason?:string}}
 */
export function detectContinueIntent(text, works = []) {
  const t = clean(text)
  if (!t) return { hit: false, reason: 'empty' }
  // 2026-11-03 00:20 修（外部审阅 #4：判定顺序导致日志误报）：
  //   原来先判「否定」再判「有没有继续」——她随便一句「我又不咬人」「名字不是白起的」
  //   都会被打成 [意图] 没记（negated），日志里全是假警报。
  //   现在：先要有「继续/接着 + 动作」这个**候选**，再在**候选所在的那一段**里判疑问/否定。
  // 2026-11-03 00:30 再收紧：单独的「再」不算继续（「我再画一张」是新作品，不是接着做）
  const cont = /(继续|接着)(把|去)?(那|这)?(张|篇|幅|个)?/
  const ACTION = /(画|写|弄|做|补|改)/
  if (!cont.test(t)) return { hit: false, reason: 'no-continue' }
  if (!ACTION.test(t)) return { hit: false, reason: 'no-action' }

  // 只在「带候选词的那一段」里看语气：别的段里的「不」不算数
  const segs = t.split(/\|\||\n|。|！|!|；|;/).map(x => x.trim()).filter(Boolean)
  const seg = segs.find(x => cont.test(x) && ACTION.test(x)) || t
  if (/[？?]\s*$/.test(seg) || /(吗|呢)\s*$/.test(seg)) return { hit: false, reason: 'question' }
  if (/(不|别|算了|取消|下次|以后|要是|如果|等会儿再说)/.test(seg)) return { hit: false, reason: 'negated' }

  // ① 正文里点名了文件
  const m = t.match(/创作[\/\\]([^\s，。！？、：:；;"'）)]+)/)
  if (m) {
    const name = m[1]
    const found = works.find(w => w === name || w.includes(name) || name.includes(w))
    if (found) return { hit: true, target: found, reason: 'named' }
    return { hit: false, reason: 'named-but-missing' }
  }
  // ② 没点名 → 用最近一件作品（必须存在）
  if (!works.length) return { hit: false, reason: 'no-work' }
  return { hit: true, target: works[0], reason: 'latest' }
}

// 2026-11-02 22:20 修（外部审阅指出）：
// 原来 main.mjs 直接拿 SPACE.list('创作') 的**第一个**当「最近作品」，
// 但 SPACE.list 底层是 readdirSync —— 顺序是文件名序，不是时间序。
// 实测：readdir 第一个是 10-30 的旧文件，真正最新的是 11-02 的。
// 于是她说「我接着画那张」而没点名文件时，可能接着做一件四天前的旧作品。
/**
 * 从目录列表里取「最近改过的作品」，按 mtime 倒序。
 * @param {Array<{name?:string, isDir?:boolean, mtime?:number}>} rows
 * @param {number} k
 * @returns {string[]} 文件名数组（新 → 旧）
 */
export function recentWorkNames(rows = [], k = 12) {
  const WORK = /\.(txt|md|png|jpg|jpeg|webp)$/i
  return (Array.isArray(rows) ? rows : [])
    .filter(r => r && !r.isDir && WORK.test(String(r.name || '')))
    .slice()
    .sort((a, b) => (Number(b.mtime) || 0) - (Number(a.mtime) || 0))
    .slice(0, Math.max(1, Number(k) || 12))
    .map(r => String(r.name))
}

/** 她说"算了 / 不弄了" → 撤回（只看她自己说的话） */
export function detectCancelIntent(text) {
  const t = clean(text)
  if (!t) return false
  const cancel = /(算了|不画了|不写了|不弄了|不继续了|取消|先不弄|别弄了|换一个)/
  const pointsBack = /(那张|那篇|那个|刚才|继续|不弄了|不画了|不写了)/
  return cancel.test(t) && pointsBack.test(t)
}

export class IntentLog {
  constructor({ file, log = () => {}, maxActive = 3, dedupeMs = 6 * 3600 * 1000, sourceCurrent } = {}) {
    this.file = file
    this.log = log
    this.maxActive = maxActive
    this.dedupeMs = dedupeMs
    this.sourceCurrent = sourceCurrent
    this.rows = []
    this.load()
  }

  isActive(row) {
    if (row.status === 'active' && !row.runtimeSource) return true
    // Older programs don't treat runtime_active as an unqualified legacy intent.
    try { return row.status === 'runtime_active' && !!runtimeReceiptIds(row.runtimeSource) && this.sourceCurrent?.(row.runtimeSource) === true }
    catch { return false }
  }

  load() {
    try {
      if (!this.file || !existsSync(this.file)) return
      const out = []
      for (const line of readFileSync(this.file, 'utf8').split('\n')) {
        const s = line.trim()
        if (!s) continue
        try {
          const o = JSON.parse(s)
          if (o && o.kind) out.push(o)
        } catch {}
      }
      this.rows = out
    } catch { this.rows = [] }
  }

  save() {
    try {
      if (!this.file) return false
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(this.file, this.rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      return true
    } catch (e) { try { this.log('[意图] 存不下：' + String(e.message).slice(0, 40)) } catch {}; return false }
  }

  /** 过期处理：到点变 expired（不提醒、不扣分） */
  sweep(now = Date.now()) {
    let n = 0
    for (const r of this.rows) {
      if ((r.status === 'active' || r.status === 'runtime_active') && r.until && now > r.until) {
        r.status = 'expired'
        r.endedAt = now
        n++
      }
    }
    if (n) { this.save(); try { this.log(`[意图] ${n} 条到期，自动失效`) } catch {} }
    return n
  }

  add({ kind = 'continue_work', target, said = '', until, runtimeSource } = {}) {
    const tgt = clean(target)
    if (!INTENT_KINDS.includes(kind) || !tgt || (runtimeSource !== undefined && !this.isActive({ status: 'runtime_active', runtimeSource }))) return null
    const now = Date.now()
    this.sweep(now)
    if (runtimeSource) {
      const same = this.rows.find(r => Array.isArray(r.runtimeSource?.replyIds) && r.runtimeSource.replyIds.some(id => runtimeSource.replyIds.includes(id)))
      if (same) return same.target === tgt && this.isActive(same) ? same : null
    }
    // 同一个目标 6 小时内只记一条
    const dup = this.rows.find(r => this.isActive(r) && r.target === tgt && now - (r.created || 0) < this.dedupeMs)
    if (dup) return dup
    const rec = {
      id: 'i' + now.toString(36) + (runtimeSource ? '-' + runtimeSource.replyIds[0] : ''),
      kind,
      target: tgt,
      said: clean(said).slice(0, 60),
      created: now,
      until: Number(until) || endOfDay(now),
      status: runtimeSource ? 'runtime_active' : 'active',
      ...(runtimeSource ? { runtimeSource } : {}),
    }
    this.rows.push(rec)
    // 只保留最多 maxActive 条 active；来源已失效的 Runtime 意图不占位。
    const act = this.rows.filter(r => this.isActive(r))
    const overflow = act.length > this.maxActive ? act.slice(0, act.length - this.maxActive) : []
    const prior = runtimeSource ? overflow.map(row => ({ row, status: row.status, endedAt: row.endedAt })) : []
    overflow.forEach(r => { r.status = 'expired'; r.endedAt = now })
    const saved = this.save()
    if (runtimeSource && !saved) {
      this.rows.pop()
      for (const old of prior) { old.row.status = old.status; if (old.endedAt === undefined) delete old.row.endedAt; else old.row.endedAt = old.endedAt }
      return null
    }
    try { this.log(`[意图] 记下：接着做 ${tgt}（到 ${new Date(rec.until).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}）`) } catch {}
    return rec
  }

  active(now = Date.now(), { sweep = true } = {}) {
    if (sweep) this.sweep(now)
    return this.rows.filter(r => this.isActive(r) && (sweep || !r.until || now <= r.until))
  }

  /** 完成 / 撤回（都不是罪） */
  finish({ id = '', status = '完成' } = {}) {
    const now = Date.now()
    this.sweep(now)
    let rec = id ? this.rows.find(r => r.id === id) : null
    if (!rec) {
      // Preserve the legacy implicit cancellation scope. Runtime-bound
      // intentions can only be finished by their explicitly identified entry.
      const act = this.rows.filter(r => r.status === 'active' && !r.runtimeSource)
      rec = act[act.length - 1]
    }
    if (!rec || !this.isActive(rec)) return null
    const oldStatus = rec.status, oldEndedAt = rec.endedAt
    rec.status = status === '撤回' ? 'revoked' : 'done'
    rec.endedAt = now
    const saved = this.save()
    if (rec.runtimeSource && !saved) {
      rec.status = oldStatus
      if (oldEndedAt === undefined) delete rec.endedAt; else rec.endedAt = oldEndedAt
      return null
    }
    try { this.log(`[意图] ${rec.status === 'revoked' ? '撤回' : '完成'}：${rec.target}`) } catch {}
    return rec
  }

  /** 给空间提示词的那一小块（只给一条，不解释机制） */
  block(now = Date.now()) {
    const act = this.active(now)
    if (!act.length) return ''
    const r = act[act.length - 1]
    const hh = new Date(r.until).getHours()
    return '## 我之前说想接着做的\n'
      + `${r.target}（今天 ${String(hh).padStart(2, '0')} 点前想弄就弄）\n`
      + '· 我想接着弄就接着弄；不想弄就不用，没人给我记账。\n'
  }
}
