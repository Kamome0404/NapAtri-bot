// 偏好候选（2026-11-02 鲸鲸三号 · 第 6 步）
//
// 目的：把她**反复做过的事**记成"候选偏好"，交给主人决定要不要升级成"内核"。
//
// 三条铁律：
//   1) **只记录，不注入**：候选永远不进提示词、不改任何行为。
//      升级成"内核"必须主人点头（09-没做完的事.md 里写着：不能由接手的人替她定）。
//   2) **要有证据**：每条候选都带日期 + 具体记录（来自 data/diary 的 log 记录，不是想象）。
//   3) **跨日期、跨场景**：同一天重复不算，至少 3 个不同日子才算"习惯"。
//
// 这一版只做三个能被日记证实的探测器（宁可少，不要编）：
//   A. 动作偏好：她进空间时最常先做什么（读旧稿 / 搜旧词 / 直接写 / 画图）
//   B. 产出偏好：她更常写字还是更常画图
//   C. 反复修同一件：同一个作品她改了很多次（说明在意）

import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs'
import { isFactual } from './diarysource.mjs'   // 2026-11-02 第 5 步补：历史数据也按 kind 回退
import { join } from 'node:path'

const DAY = 86400000
const dayKey = (ms) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 读最近 days 天的日记，只保留 factual（log / user_said） */
export function readFactualDiary(diaryDir, days = 14, now = Date.now()) {
  const out = []
  for (let i = days - 1; i >= 0; i--) {
    const key = dayKey(now - i * DAY)
    const f = join(diaryDir, key + '.jsonl')
    if (!existsSync(f)) continue
    try {
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const o = JSON.parse(line)
          if (!o || !o.text) continue
          if (!isFactual(o)) continue   // 2026-11-02 21:50：老数据按 kind 回退，不再一律当 log
          out.push({ date: key, kind: String(o.kind || ''), text: String(o.text), t: o.t || 0 })
        } catch {}
      }
    } catch {}
  }
  return out
}

const ACTIONS = ['read', 'search', 'write', 'append', 'code', 'list', 'tree', 'delete', 'rename', 'mkdir']
const ACTION_LABEL = {
  read: '先翻旧稿', search: '先搜自己写过的', write: '直接写新的',
  append: '往旧文件上续', code: '用代码做东西', list: '先看目录', tree: '先看整棵树',
  delete: '删东西', rename: '整理改名', mkdir: '建新目录',
}

/** A. 动作偏好：跨 >=3 天、占比 >=35%、总次数 >=12 */
export function detectActionPref(rows) {
  const byDay = new Map()      // date -> {action -> count}
  for (const r of rows) {
    if (r.kind !== 'space') continue
    // 日记里的写法是「我在自己文件夹里：search 灯」——冒号后面直接跟动作，所以前置分隔符要含：/:
    const acts = ACTIONS.filter(a => new RegExp(`(^|[\\s｜|：:])${a}\\s`).test(r.text))
    if (!acts.length) continue
    const d = byDay.get(r.date) || {}
    for (const a of acts) d[a] = (d[a] || 0) + 1
    byDay.set(r.date, d)
  }
  const total = {}
  let all = 0
  for (const d of byDay.values()) {
    for (const [a, n] of Object.entries(d)) { total[a] = (total[a] || 0) + n; all += n }
  }
  if (all < 8) return []      // 2026-11-02：门槛从 12 降到 8（她的动作记录本来不算多）
  const out = []
  for (const [a, n] of Object.entries(total)) {
    const share = n / all
    const days = [...byDay.entries()].filter(([, d]) => d[a]).map(([date]) => date)
    if (share >= 0.35 && days.length >= 3) {
      out.push({
        kind: 'action_pref',
        label: ACTION_LABEL[a] || a,
        detail: `${days.length} 天里出现了 ${n} 次（占进空间动作的 ${Math.round(share * 100)}%）`,
        evidence: days.slice(-5).map(d => ({ date: d, detail: `${d} 做过 ${a}` })),
        scenes: days,
        count: n,
        share: Math.round(share * 100),
      })
    }
  }
  return out
}

/** B. 产出偏好：跨 >=3 天，某类产出占 >=70%，总产出 >=6 */
export function detectWorkPref(rows) {
  const byDay = new Map()
  for (const r of rows) {
    if (r.kind !== 'space') continue
    // 从 "write 创作/xx.png → 已写 N 字节" 这类记录里取文件
    const m = r.text.match(/创作[\/\\]([^\s→]+\.(txt|md|png|jpg|jpeg|webp))/i)
    if (!m) continue
    const img = /\.(png|jpg|jpeg|webp)$/i.test(m[1])
    const d = byDay.get(r.date) || { img: 0, txt: 0 }
    if (img) d.img++; else d.txt++
    byDay.set(r.date, d)
  }
  let img = 0, txt = 0
  for (const d of byDay.values()) { img += d.img; txt += d.txt }
  const all = img + txt
  const days = [...byDay.keys()]
  if (all < 4 || days.length < 3) return []   // 2026-11-02：门槛从 6 降到 4
  const out = []
  const mk = (which, n, other, otherName) => ({
    kind: 'work_pref',
    label: which === 'img' ? '更喜欢画图' : '更喜欢写字',
    detail: `${days.length} 天里 ${all} 件产出中${which === 'img' ? '图' : '文字'}占 ${n} 件（${Math.round(n / all * 100)}%）`,
    evidence: days.slice(-5).map(d => ({ date: d, detail: `${d} 出了 ${(byDay.get(d) || {})[which] || 0} 件` })),
    scenes: days,
    count: n,
    share: Math.round(n / all * 100),
  })
  if (img / all >= 0.7) out.push(mk('img', img))
  if (txt / all >= 0.7) out.push(mk('txt', txt))
  return out
}

/** C. 反复修同一件：同一个文件被写过 >=3 次，且跨 >=2 天 */
export function detectRework(rows) {
  const byFile = new Map()   // name -> {count, days:Set, quotes:[]}
  for (const r of rows) {
    if (r.kind !== 'space') continue
    if (!/(write|append)\s/.test(r.text)) continue
    const m = r.text.match(/创作[\/\\]([^\s→]+?\.(txt|md|png|jpg|jpeg|webp))/i)
    if (!m) continue
    const name = m[1]
    const rec = byFile.get(name) || { count: 0, days: new Set(), quotes: [] }
    rec.count++
    rec.days.add(r.date)
    if (rec.quotes.length < 3) rec.quotes.push({ date: r.date, detail: r.text.replace(/^我在自己文件夹里：/, '').slice(0, 60) })
    byFile.set(name, rec)
  }
  const out = []
  for (const [name, rec] of byFile) {
    if (rec.count < 3 || rec.days.size < 2) continue
    out.push({
      kind: 'rework',
      label: `反复修《${name}》`,
      detail: `${rec.days.size} 天里改了 ${rec.count} 次`,
      evidence: rec.quotes,
      scenes: [...rec.days],
      count: rec.count,
      share: 0,
    })
  }
  return out.sort((a, b) => b.count - a.count).slice(0, 3)
}

/** 全部候选（去重合并交给 PreferenceLog） */
export function mineCandidates({ diaryDir, days = 14, now = Date.now() }) {
  const rows = readFactualDiary(diaryDir, days, now)
  return [
    ...detectActionPref(rows),
    ...detectWorkPref(rows),
    ...detectRework(rows),
  ]
}

/** 存候选（一行一条 JSON）。只负责记录，不参与任何提示词。 */
export class PreferenceLog {
  constructor({ file, log = () => {}, mergeDays = 7 } = {}) {
    this.file = file
    this.log = log
    this.mergeDays = mergeDays
    this.rows = []
    this.load()
  }

  load() {
    try {
      if (!this.file || !existsSync(this.file)) return
      const out = []
      for (const line of readFileSync(this.file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try { const o = JSON.parse(line); if (o && o.label) out.push(o) } catch {}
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
    } catch (e) { try { this.log('[偏好] 存不下：' + String(e.message).slice(0, 40)) } catch {} }
  }

  /** 已经提过的、且 7 天内没变化 → 不重复写；有新证据就合并 */
  upsert(cands = [], now = Date.now()) {
    if (!Array.isArray(cands) || !cands.length) return 0
    let changed = 0
    for (const c of cands) {
      const old = this.rows.find(r => r.kind === c.kind && r.label === c.label)
      if (!old) {
        this.rows.push({ ...c, status: '候选', createdAt: now, updatedAt: now })
        changed++
        try { this.log(`[偏好] 新候选：${c.label}（${c.detail}）`) } catch {}
      } else {
        const newDays = (c.scenes || []).length
        const oldDays = (old.scenes || []).length
        if (newDays > oldDays) {
          old.scenes = c.scenes
          old.evidence = c.evidence
          old.detail = c.detail
          old.count = c.count
          old.share = c.share
          old.updatedAt = now
          changed++
          try { this.log(`[偏好] 证据变多：${c.label}（${oldDays} → ${newDays} 天）`) } catch {}
        }
      }
    }
    if (changed) this.save()
    return changed
  }

  /** 给人看的摘要（**不进提示词**） */
  list() { return this.rows.slice() }
  count() { return this.rows.length }
}
