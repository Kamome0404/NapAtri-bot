// 黑话/梗表（2026-11-03 鲸鲸三号）
// ------------------------------------------------------------
// 目的：他话里出现网络黑话时，给她一小段"这词是什么意思"，让她听得懂，
//       而不是装懂或解释梗本身。
//
// 设计（借鉴 surfcore 的 slang-learner，但先做静态表）：
//   · 数据在 bot\data\黑话表.json，一行一个词：{ term, meaning, use_when? }
//   · 只有"他说的话里真的出现这个词"才注入，最多 3 条，按词长倒序（破大防 优先于 破防）
//   · 注入块最后一句固定："懂了就自然用，别解释这个词"
//
// 不做（留以后）：从群里自动学新词（surfcore 那套 candidate → 管理员确认）

import { existsSync, readFileSync } from 'node:fs'

export class SlangBook {
  constructor({ file, log = () => {}, maxPerTurn = 3 } = {}) {
    this.file = file
    this.log = log
    this.maxPerTurn = Math.max(1, Number(maxPerTurn) || 3)
    this.rows = []
    this.load()
  }

  load() {
    try {
      if (!this.file || !existsSync(this.file)) { this.rows = []; return }
      const j = JSON.parse(readFileSync(this.file, 'utf8'))
      const list = Array.isArray(j) ? j : (j.entries || [])
      this.rows = list
        .map(x => ({ term: String(x.term || '').trim(), meaning: String(x.meaning || '').trim(), use_when: String(x.use_when || '').trim() }))
        .filter(x => x.term && x.meaning)
      // 词长的排前面，避免「破防」抢在「破大防」前面
      this.rows.sort((a, b) => b.term.length - a.term.length)
    } catch (e) {
      this.rows = []
      try { this.log('[黑话] 读不了：' + String(e.message).slice(0, 40)) } catch {}
    }
  }

  count() { return this.rows.length }

  /** 命中的词条（按词长倒序，最多 maxPerTurn） */
  match(text) {
    const t = String(text || '')
    if (!t) return []
    const out = []
    const used = new Set()
    for (const r of this.rows) {
      if (out.length >= this.maxPerTurn) break
      if (!t.includes(r.term)) continue
      if (r.term === '菜' && /(做饭|炒菜|吃菜|点菜|菜太|太咸|菜很|一道菜|哪来的菜|什么菜|这菜|那菜|菜市场|菜好吃|菜难吃)/.test(t)) continue
      if (used.has(r.term)) continue
      used.add(r.term)
      out.push(r)
    }
    return out
  }

  /** 注入块；没命中返回空串 */
  block(text) {
    const hits = this.match(text)
    if (!hits.length) return ''
    try { this.log('[黑话] 命中 ' + hits.length + ' 条：' + hits.map(h => h.term).join('/')) } catch {}
    const lines = hits.map(h => `- ${h.term}：${h.meaning}${h.use_when ? '（' + h.use_when + '）' : ''}`)
    return '## 他话里的黑话（懂了就自然接，别解释这个词）\n'
      + lines.join('\n') + '\n'
      + '· 不要复述解释、不要说"这是网络用语"；就像本来就知道一样。'
  }
}
