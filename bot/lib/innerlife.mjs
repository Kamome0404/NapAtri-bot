/**
 * 连续的人生：明天要做的事 + 一直在想的事
 * ------------------------------------------------------------
 * 1) 计划（plans.jsonl）
 *    - 她日记里写"明天想…/等会儿想…" → 自动变成计划
 *    - 计划到期那天，会被塞进她"今天想做的事"里
 *    - 能做的（去看看/查一下）直接安排去执行；要跟人说的，等他说话时提醒她
 * 2) 念头线（thread.json）
 *    - 同一件事连着好几天想，而不是每天换一个
 *    - 每轮继续同一个话题（接着上次的想法往下写），想通了就收尾、换新的
 */
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const ymd = (d = new Date()) => {
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 被主人点名禁掉的生造词（鲸鲸 10-31 18:44 在聊天提示词里禁的，这里补齐到念头） */
const BAD_PHRASE = /(空白的间隙|呼吸的形状|蓉丝子|时间的样子|沉默的形状)/

/** 一句话里有没有生造词 */
function hasBadPhrase(text) {
  return BAD_PHRASE.test(String(text || ''))
}

export class InnerLife {
  constructor(ctx) {
    this.ctx = ctx                       // {cfg, log, model, dataDir}
    this.planFile = join(ctx.dataDir || '.', 'plans.jsonl')
    this.threadFile = join(ctx.dataDir || '.', 'thread.json')
    this.plans = this._loadPlans()
    this.thread = this._loadThread()
  }

  _loadPlans() {
    try {
      if (!existsSync(this.planFile)) return []
      const latest = new Map()
      for (const line of readFileSync(this.planFile, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const row = JSON.parse(line)
          if (row && row.id) latest.set(String(row.id), { ...(latest.get(String(row.id)) || {}), ...row })
        } catch {}
      }
      return [...latest.values()]
    } catch { return [] }
  }

  _savePlan(p) {
    try {
      mkdirSync(join(this.planFile, '..'), { recursive: true })
      appendFileSync(this.planFile, JSON.stringify(p) + '\n', 'utf8')
      this.plans.push(p)
      return true
    } catch (e) {
      try { this.ctx.log('[计划] 写入失败，未记为成功') } catch {}
      return false
    }
  }

  _loadThread() {
    try {
      if (existsSync(this.threadFile)) return JSON.parse(readFileSync(this.threadFile, 'utf8'))
    } catch {}
    return { topic: '', startedAt: 0, entries: [], closed: true }
  }

  _saveThread() {
    try {
      mkdirSync(join(this.threadFile, '..'), { recursive: true })
      writeFileSync(this.threadFile, JSON.stringify(this.thread, null, 2), 'utf8')
    } catch {}
  }

  // ---------------- 计划 ----------------
  /** 从一句"打算"里抽一件事，存成计划（默认明天） */
  async addPlanFromThought(text, kind = 'thought') {
    const C = this.ctx
    if (C.cfg.innerlife?.plans === false) return null
    const t = String(text || '').trim()
    if (!t || t.length < 6) return null
    if (!/(明天|等会儿|等会|晚点|待会|回头|后天|下次|等他|等她|回来|今晚|今天晚些)/.test(t)) return null
    if (this.plans.filter(p => p.status === 'open').length >= (C.cfg.innerlife?.maxPlans ?? 5)) return null
    try {
      const out = await C.model([
        { role: 'system', content: '你是计划抽取器，只输出 JSON 或 NONE。' },
        {
          role: 'user',
          content: `她的想法：「${t}」

里面有没有一件"她打算之后做的具体事"？
如果有：
{"what":"要做什么（≤20字）","when":"今天|明天|过几天","how":"talk|look"}
  · how=talk 表示要跟人说/问人
  · how=look 表示要自己去看看/查查
没有就输出 NONE。只输出一行。`,
        },
      ], 0.2, 80)
      const line = String(out || '').trim()
      if (!/^\{/.test(line)) return null
      const o = JSON.parse(line.match(/\{.*\}/)[0])
      if (!o.what) return null
      const due = o.when === '今天' ? ymd() : (o.when === '过几天' ? ymd(new Date(Date.now() + 3 * 86400000)) : ymd(new Date(Date.now() + 86400000)))
      if (this.plans.filter(p => p.status === 'open').length >= (C.cfg.innerlife?.maxPlans ?? 5)) return null
      const plan = {
        id: 'P' + randomUUID(),
        what: String(o.what).slice(0, 30),
        how: o.how === 'look' ? 'look' : 'talk',
        due, status: 'open', created: Date.now(), from: kind,
      }
      if (!this._savePlan(plan)) return null
      C.log(`[计划] 记下：${plan.what}（${plan.how === 'look' ? '自己去看' : '跟他说'}，到期 ${due}）`)
      return plan
    } catch { return null }
  }

  /** 今天（或已过期）该做的计划 */
  duePlans() {
    const today = ymd()
    return this.plans.filter(p => p.status === 'open' && String(p.due) <= today)
  }

  /** 给提示词用：今天想做的事 */
  dueBlock() {
    const due = this.duePlans()
    if (!due.length) return ''
    const lines = due.slice(0, 3).map(p => `- ${p.what}（${p.how === 'look' ? '自己去看看' : '想问问他'}）`)
    return '## 我之前说要做的事（还没做）\n' + lines.join('\n')
  }

  markPlanDone(id, result = '') {
    const p = this.plans.find(x => x.id === id && x.status === 'open')
    if (!p) return false
    const resultTxt = String(result || '').slice(0, 120)
    const doneAt = Date.now()
    try {
      appendFileSync(this.planFile, JSON.stringify({ id, status: 'done', resultTxt, doneAt }) + '\n', 'utf8')
    } catch {
      try { this.ctx.log('[计划] 完成事件写入失败，保持待办') } catch {}
      return false
    }
    p.status = 'done'
    p.resultTxt = resultTxt
    p.doneAt = doneAt
    this.ctx.log(`[计划] 完成：${p.what}`)
    return true
  }

  // ---------------- 念头线 ----------------
  get openThread() {
    return this.thread && !this.thread.closed && this.thread.topic ? this.thread : null
  }

  /** 继续同一个念头；想通了就收尾 */
  async continueThread(ctxLines = '') {
    const C = this.ctx
    if (C.cfg.innerlife?.thread === false) return null
    try {
      let cur = this.openThread
      // 不按条数强制轮换。只有真的想通了（CLOSE）或确实有新内容才动线。
      const prev = cur ? cur.entries.slice(-3).map(e => `- ${e.thought}`).join('\n') : ''
      const instruction = '我是亚托莉，这是我自己的内心。只输出一行，不要解释。'
      const out = await C.model([
        { role: 'system', content: C.voiceSystem?.(instruction, '我确实想写下的念头') ?? instruction },
        {
          role: 'user',
          content: cur
            ? `我最近一直在想的是：「${cur.topic}」（从 ${new Date(cur.startedAt).toLocaleDateString('zh-CN')} 开始）
之前想过的：
${prev}

最近的聊天：
${String(ctxLines || '（没什么人说话）').slice(0, 300)}

我现在有段安静的时间。我可以接着想「${cur.topic}」，也可以什么都不想。
有真的新想法，我才写一句（最多 90 字）；没有新增就只输出 NONE，不为了回应而编。
这件事我真的想通或放下了，才先输出 CLOSE，再换一行写新念头（如果确实有新的）。
**不许生造词**：「空白的间隙」「呼吸的形状」「蓉丝子」这种一律不要，用日常的词说日常的事。`
            : `最近聊天：
${String(ctxLines || '（没什么人说话）').slice(0, 300)}

我现在有段安静的时间。我可以有个念头，也可以什么都不想。
真有个念头自己冒出来（关于人、自己或某件事），我写一句（最多 90 字）；没有就只输出 NONE，不为了回应编。
**不许生造词**：「空白的间隙」「呼吸的形状」「蓉丝子」这种一律不要。
只输出这一句或 NONE。`,
        },
      ], 0.95, 120)
      const raw = String(out || '').trim()
      if (!raw) return null

      // 没有新增内容：不写 thread、不写日记、不更新 startedAt/entries、不换题。
      if (/^NONE$/i.test(raw)) {
        C.log('[念头] 这次没有新念头')
        return null
      }

      if (/^CLOSE/i.test(raw)) {
        // 收尾 + 开新念头
        if (cur) {
          cur.closed = true
          this.thread = cur
          this._saveThread()
          C.log(`[念头] 收尾：${cur.topic}（想了 ${cur.entries.length} 次）`)
          C.diaryAdd && C.diaryAdd('thread', `关于「${cur.topic}」，我想明白了。`, {})
        }
        const rest = raw.split('\n').slice(1).join(' ').trim().replace(/^["「]|["」]$/g, '')
        if (rest.length >= 6) this._startThread(rest)
        return rest || null
      }

      const line = raw.replace(/^["「]|["」]$/g, '').slice(0, 90)
      if (hasBadPhrase(line)) {
        C.log('[念头] 命中生造词，丢弃：' + line.slice(0, 30))
        return null
      }
      if (cur) {
        cur.entries.push({ t: Date.now(), thought: line })
        cur.entries = cur.entries.slice(-12)
        this.thread = cur
        this._saveThread()
        C.log(`[念头] 继续「${cur.topic}」：${line.slice(0, 34)}`)
        C.diaryAdd && C.diaryAdd('thread', line, { topic: cur.topic })
      } else {
        this._startThread(line)
        C.log(`[念头] 新念头：${line.slice(0, 34)}`)
      }
      return line
    } catch (e) {
      C.log('[念头] 失败：', String(e.message).slice(0, 30))
      return null
    }
  }

  _startThread(text) {
    const t = String(text || '').replace(/^["「]|["」]$/g, '').trim().slice(0, 60)
    if (t.length < 4) return
    if (hasBadPhrase(t)) { try { this.ctx.log('[念头] 生造词，不记：' + t.slice(0, 24)) } catch {} ; return }
    this.thread = { topic: t.slice(0, 24), startedAt: Date.now(), entries: [{ t: Date.now(), thought: t }], closed: false }
    this._saveThread()
    this.ctx.diaryAdd && this.ctx.diaryAdd('thread', t, { topic: this.thread.topic })
  }

  /** 给提示词用：一直在想的事 */
  threadBlock() {
    const cur = this.openThread
    if (!cur) return ''
    // 念头被污染（生造词）→ 宁可不带，也不让它漏进聊天
    if (hasBadPhrase(cur.topic) || (cur.entries || []).some(e => hasBadPhrase(e.thought))) {
      try { this.ctx.log('[念头] 这条念头含生造词，本轮不注入') } catch {}
      return ''
    }
    const last = cur.entries[cur.entries.length - 1]
    const days = Math.max(1, Math.round((Date.now() - cur.startedAt) / 86400000))
    return `## 我最近一直在想的事（想了 ${days} 天，${cur.entries.length} 次）
「${cur.topic}」
最近一次想到：${last?.thought || ''}
（聊天里合适我可以带一句，不生硬地念出来）`
  }

  start() {
    const C = this.ctx
    if (C.cfg.innerlife?.enabled === false) return
    const every = Math.max(30, C.cfg.innerlife?.everyMin ?? 90)
    const due = this.duePlans()
    C.log(`[内心] 已启动：念头每 ${every} 分钟推进一次；今天待做计划 ${due.length} 条；当前念头 ${this.openThread ? '「' + this.openThread.topic + '」' : '（无）'}`)
    const t = setInterval(() => { this.continueThread().catch(() => {}) }, every * 60000)
    if (t.unref) t.unref()
    this.timer = t
  }
}
