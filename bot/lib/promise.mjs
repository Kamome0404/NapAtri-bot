// 承诺与结果（2026-11-02 鲸鲸三号 · 第 2 步）
//
// 为什么只做这一小块（照着 22 篇的实施顺序）：
//   Kimi 建议「事件卡片」，但那是一整套记忆改造。这里先只做**承诺**这一类：
//   她答应了什么 → 到底做了没有 → 结果是什么。这是最容易闭环的一类，
//   也正好补上"空口答应"那条规矩只有嘴、没有手的问题。
//
// 三条硬约束：
//   1) 一行一条 JSON，追加写；文件坏了不能影响主流程（全部 try/catch，出错当空）
//   2) 同一句话 10 分钟内重复派任务不重复记（去重）
//   3) 「进行中」超过 ttl（默认 30 分钟）自动变「过期」——这是事实，不是惩罚

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { bucketOf } from './elapsed.mjs'   // 2026-11-02 23:40：和第 3 步一样，只说粗粒度
import { dirname } from 'node:path'

export const PROMISE_RESULTS = ['完成', '失败', '放弃', '过期']

const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').slice(0, 120)

/**
 * 这一轮到底做没做成「承诺的那件事」（2026-11-02 23:55 加，外部审阅 #5）
 *
 * 旧逻辑：只要 transcript 里出现 write/append/code 就判完成 →
 *   她答应了 A、顺手做了 B，也会把 A 记成完成，账就不可信了。
 *
 * 新逻辑：拿「承诺文本」和「这一轮的动作」比对，三类证据：
 *   ① 类型不能冲突：说要画应有图，说要写应有文字；同类型本身不证明完成；
 *   ② 名字对得上：她写的文件名和承诺里的关键词重合（2 字以上片段重合 ≥2，或点名了同一件）；
 *   ③ 什么都不对 → **不结清**（保持进行中，让它自然过期），也不判"放弃"。
 *
 * 宁可"没结清"也不要"假完成"——这是账本可信度的底线。
 */
const TYPE_IMAGE = /(画|图|绘|插画|p图|出图|png)/
const TYPE_TEXT = /(写|文章|信|日记|诗|篇|故事|心得|文案|记录|句子|话)/

/** 去掉没信息量的词，留下能被比对的中文片段（2 字以上） */
function keywords(text) {
  const t = String(text || '')
    .replace(/[，。！？、；：""''（）()\[\]【】…—\-\|/\\\n\r\t]/g, ' ')
    .replace(/(一张|一个|一件|一条|一下|一点|一些|然后|顺便|随便|简单|帮我|给我|让我|请你|麻烦)/g, ' ')
  const out = new Set()
  for (const seg of t.split(/\s+/)) {
    const zh = seg.match(/[\u4e00-\u9fa5A-Za-z0-9]+/g) || []
    for (const w of zh) {
      if (w.length >= 2) for (let i = 0; i + 2 <= w.length; i++) out.add(w.slice(i, i + 2))
    }
  }
  return out
}

/**
 * @param {{what?:string}} rec 承诺记录
 * @param {string[]|string} transcript 这一轮的动作记录（SPACE 的 transcript 数组）
 * @returns {{status:'完成'|'未完成', why:string}}
 */
export function judgeCompletion(rec, transcript) {
  const what = String((rec && rec.what) || '')
  const acts = (Array.isArray(transcript) ? transcript : [transcript]).map(x => String(x == null ? '' : x))
    .filter(x => /^(write|append|code|rename|move|copy|delete|mkdir)\s/.test(x.trim()))
    .filter(x => !/→\s*(?:失败|跑失败|没写|现在不能跑|不认识|只读模式)/.test(x))
  const joined = acts.join('｜')
  const didAnything = acts.length > 0
  if (!didAnything) return { status: '未完成', why: '这一轮没动手' }

  // 只有"产出动作"能证明她真写了/真画了：
  //   write / append / code —— 这三种才可能产生内容
  //   delete / rename / move / copy / mkdir 里也会出现 .txt，但它们不产出文字
  //   （GPT 复核提到的相邻风险；2026-11-05 按项目原有设计：类型只是必要条件，
  //     真完成还要求"主题对得上"，所以这里不恢复"类型对就算完成"）
  const prod = acts.filter(x => /^(write|append|code)\s/.test(x.trim()))
  const prodJoined = prod.join('｜')
  const madeImage = /图存在|\.(png|jpg|jpeg|webp)\b/i.test(prodJoined)
  const madeText = /\.(txt|md)\b/i.test(prodJoined)
  const wantsImage = TYPE_IMAGE.test(what)
  const wantsText = TYPE_TEXT.test(what)

  // 类型对不上 → 直接判未完成（说明原因）
  if (wantsImage && !wantsText && !madeImage) {
    return { status: '未完成', why: madeText ? '她说要画，这一轮写的是文字' : '没看到产出的图' }
  }
  if (wantsText && !wantsImage && !madeText) {
    return { status: '未完成', why: madeImage ? '她说要写，这一轮画的是图' : '没看到产出的文字' }
  }

  // ② 名字/关键词对得上（承诺里带图也带字，或者完全没说类型）
  const kw = keywords(what)
  const target = keywords(joined.replace(/[\/\\]/g, ' '))
  let overlap = 0
  for (const k of kw) if (target.has(k)) overlap++
  if (overlap >= 2) return { status: '完成', why: `和承诺对得上（重合 ${overlap} 处）` }

  return { status: '未完成', why: `这一轮做的是别的（重合 ${overlap} 处）` }
}

/** 答应的时间只说粗粒度（和第 3 步一致：不给分钟、不给数字） */
export function agreedText(at, now = Date.now()) {
  const b = bucketOf(Math.max(0, now - (Number(at) || now)), now)
  if (b === '刚刚') return '刚才答应的'
  if (b === '今天早些时候') return '今天早些时候答应的'
  if (b === '昨天') return '昨天答应的'
  return '之前答应的'
}

export class PromiseLog {
  constructor({ file, log = () => {}, ttlMs = 30 * 60 * 1000, maxKeep = 200, dedupeMs = 10 * 60 * 1000 } = {}) {
    this.file = file
    this.log = log
    this.ttlMs = ttlMs
    this.maxKeep = maxKeep
    this.dedupeMs = dedupeMs
    this.rows = []
    this.loadFailed = false
    this._seq = 0
    this.load()
  }

  load() {
    try {
      if (!this.file || !existsSync(this.file)) return
      const txt = readFileSync(this.file, 'utf8')
      const out = []
      for (const line of txt.split('\n')) {
        const t = line.trim()
        if (!t) continue
        try {
          const o = JSON.parse(t)
          if (!o || typeof o !== 'object' || !o.what) throw new Error('invalid row')
          out.push(o)
        } catch { this.loadFailed = true }
      }
      this.rows = out
    } catch {
      this.loadFailed = true
    }
    if (this.loadFailed) { try { this.log('[承诺] 读取不完整，暂停写入以保护原文件') } catch {} }
  }

  save() {
    if (this.loadFailed) return false
    if (!this.file) return true
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    let created = false
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(tmp, this.rows.map(r => JSON.stringify(r)).join('\n') + '\n', { encoding: 'utf8', flag: 'wx' })
      created = true
      renameSync(tmp, this.file)
      return true
    } catch (e) {
      if (created) { try { unlinkSync(tmp) } catch {} }
      try { this.log('[承诺] 存不下，原文件保留：' + String(e.message).slice(0, 40)) } catch {}
      return false
    }
  }

  _id() {
    this._seq = (this._seq + 1) % 1000
    return `p${Date.now().toString(36)}${this._seq}`
  }

  /**
   * 记一条承诺（派任务时调用）。
   * 同一句话 10 分钟内还在"进行中" → 不重复记，直接返回原来那条。
   */
  add({ what, source = '', ttlMs, distinct = false, taskKey = '' } = {}) {
    if (this.loadFailed) return null
    const text = String(what || '').trim()
    if (!text) return null
    const now = Date.now()
    try {
      const stableKey = String(taskKey || '')
      if (stableKey) {
        const existing = this.rows.find(r => r.taskKey === stableKey)
        if (existing) return existing
      }
      const key = norm(text)
      const dup = !distinct && this.rows.find(r => r.status === '进行中' && norm(r.what) === key
        && now - (r.at || 0) < this.dedupeMs)
      if (dup) {
        const previous = dup.lastAt
        dup.lastAt = now
        if (!this.save()) {
          if (previous === undefined) delete dup.lastAt
          else dup.lastAt = previous
          return null
        }
        try { this.log('[承诺] 同一件事又派了一次，不重复记：' + text.slice(0, 20)) } catch {}
        return dup
      }
      const rec = {
        id: this._id(),
        t: new Date(now).toISOString(),
        at: now,
        what: text.slice(0, 120),
        ...(stableKey ? { taskKey: stableKey } : {}),
        source: String(source || '').slice(0, 30),
        status: '进行中',
        until: now + (Number(ttlMs) || this.ttlMs),
        result: '',
        note: '',
      }
      this.rows.push(rec)
      if (!this.save()) { this.rows.pop(); return null }
      try { this.log('[承诺] 记下：' + rec.what.slice(0, 24)) } catch {}
      return rec
    } catch (e) {
      try { this.log('[承诺] 记不下：' + String(e.message).slice(0, 40)) } catch {}
      return null
    }
  }

  /** 结束一条（默认结束最近那条"进行中"） */
  finish({ id = '', result = '完成', note = '' } = {}) {
    if (this.loadFailed) return null
    const now = Date.now()
    try {
      let rec = null
      if (id) {
        rec = this.rows.find(r => r.id === id && r.status === '进行中')
        if (!rec) return null
      } else {
        for (let i = this.rows.length - 1; i >= 0; i--) {
          if (this.rows[i].status === '进行中') { rec = this.rows[i]; break }
        }
      }
      if (!rec) return null
      const previous = { ...rec }
      rec.status = PROMISE_RESULTS.includes(result) ? result : '完成'
      rec.finishedAt = now
      rec.note = String(note || '').slice(0, 80)
      if (!this.save()) {
        for (const k of Object.keys(rec)) delete rec[k]
        Object.assign(rec, previous)
        return null
      }
      try { this.log(`[承诺] ${rec.status}：${rec.what.slice(0, 20)}` + (rec.note ? '（' + rec.note.slice(0, 20) + '）' : '')) } catch {}
      return rec
    } catch { return null }
  }

  /** 超时未结束的 → 过期（返回改了几条） */
  sweep(now = Date.now()) {
    if (this.loadFailed) return 0
    const previous = this.rows.map(r => ({ ...r }))
    let n = 0
    try {
      for (const r of this.rows) {
        if (r.status === '进行中' && (r.until ? now > r.until : now - (r.at || 0) > this.ttlMs)) {
          r.status = '过期'
          r.finishedAt = now
          if (!r.note) r.note = '到时间没做完'
          n++
        }
      }
      if (n) {
        if (!this.save()) { this.rows = previous; return 0 }
        try { this.log(`[承诺] ${n} 条超时 → 过期`) } catch {}
      }
    } catch {}
    return n
  }

  /** 还没结束的（按时间倒序，最多 limit 条） */
  pending({ limit = 1, maxLen = 60 } = {}) {
    this.sweep()
    const open = this.rows.filter(r => r.status === '进行中').sort((a, b) => (b.at || 0) - (a.at || 0))
    return open.slice(0, Math.max(0, limit)).map(r => ({
      id: r.id,
      what: String(r.what || '').slice(0, maxLen),
      at: r.at,
      source: r.source,
      miss: Number(r.miss) || 0,      // 连续判「未完成」的次数（2026-11-03 修理3）
    }))
  }

  /** 注入提示词的那一小块（没有未完成 → 返回空串，一个字都不加） */
  // 2026-11-02 23:40 修（外部审阅指出两点）：
  //   ① 原来的相对时间精确到分钟（会写出「87 分钟」这种数字）—— 和第 3 步「时间只给粗粒度」直接冲突；
  //      改成 刚才 / 今天早些时候 / 昨天 / 之前 四档（复用 elapsed.bucketOf）。
  //   ② 原来的开头是债务语气（「你手上还…」那种）——
  //      和 21 篇「不做扣分 / 不做欠账」的原则冲突；现在是「你之前答应过一件事」。
  block() {
    let list = []
    try { list = this.pending({ limit: 1, maxLen: 60 }) } catch { return '' }
    if (!list.length) return ''
    const p = list[0]
    // 连续 2 轮被判「没做成」→ 这一轮不再往她眼前塞同一句（2026-11-03 修理3）
    if (Number(p.miss) >= 2) {
      try { this.log('[承诺] 连续 2 轮没做成，这轮不注入：' + String(p.what).slice(0, 20)) } catch {}
      return ''
    }
    const when = agreedText(p.at)
    try { this.log('[承诺] 注入 1 条未完成（' + when + '）：' + p.what.slice(0, 20)) } catch {}
    return '## 你之前答应过一件事\n'
      + `「${p.what}」（${when}）\n`
      + '· 还没做完就去做；真做不了就直说做不了，别装成做了。\n'
      + '· 不用报账，也不用提「我答应过」，做完随口带一句就行。\n'
  }

  /** 逐条核对所有未完成，只结清"这一轮真做了"的那些（2026-11-03 修多承诺守卫）
   *  旧实现：open.length === 1 才结 → 同时两条时一条都不结，30 分钟后一起过期
   *  返回 { done: [rec...], left: [{rec, why}...] } */
  settleMatched(transcript, judgeFn, opt = {}) {
    const done = []
    const left = []
    if (this.loadFailed) return { done, left, skipped: true, reason: 'load-failed' }
    // 2026-11-03（41 §4.3）：这一轮是"派给她的某个任务" → 只有绑定的那条参与判定。
    // 否则一个 append 会把无关的承诺也结清（重复记账，Claude 复现过）。
    const boundId = String((opt && opt.boundId) || '')
    // 2026-11-03 鲸三（GPT 48 P1）：同一次空间会话可能被 onSessionEnd 与定时器各结一次。
    // 第二次时绑定那条已经不在账上 → 退回逐条 → 会误结别的承诺。用 sessionId 做幂等。
    const sid = String((opt && opt.sessionId) || '')
    if (!this._settledSessions) this._settledSessions = new Set()
    if (sid && this._settledSessions.has(sid)) return { done, left, skipped: true }
    let opens = []
    try { opens = this.pending({ limit: 99 }) } catch { return { done, left } }
    const boundOpen = !!boundId && opens.some(r => r.id === boundId)
    if (sid) {
      this._settledSessions.add(sid)
      if (this._settledSessions.size > 4096) this._settledSessions.delete(this._settledSessions.values().next().value)
    }
    if (opt.strictBound && !boundOpen) return { done, left, skipped: true, reason: 'bound-not-open' }
    let persistFailed = false
    const misses = []
    for (const rec of opens) {
      if (boundOpen && rec.id !== boundId) {
        left.push({ rec, why: '这一轮做的是别的任务' })
        continue
      }
      try {
        const v = judgeFn(rec, transcript) || {}
        if (v.status === '完成') {
          const finished = this.finish({ id: rec.id, result: '完成', note: String(v.why || '').slice(0, 40) })
          if (finished) done.push(rec)
          else { persistFailed = true; left.push({ rec, why: '完成状态未能保存' }) }
        } else {
          // 记一次「这一轮没做成」：写到真实行上（pending() 返回的是拷贝）
          try {
            const row = this.get(rec.id)
            if (row) misses.push([row, row.miss])
          } catch {}
          left.push({ rec, why: String(v.why || '') })
        }
      } catch (e) {
        left.push({ rec, why: '判定异常：' + String(e.message).slice(0, 30) })
      }
    }
    for (const [row, value] of misses) row.miss = (Number(value) || 0) + 1
    if (!this.save()) {
      persistFailed = true
      for (const [row, value] of misses) {
        if (value === undefined) delete row.miss
        else row.miss = value
      }
    }
    if (persistFailed && sid) this._settledSessions.delete(sid)
    return { done, left }
  }

  /** 按 id 取一条（给「判完成」用，2026-11-02） */
  get(id) { return this.rows.find(r => r.id === id) || null }

  all() { return this.rows.slice() }
  count(){ return this.rows.length }
}
