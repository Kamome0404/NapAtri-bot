/**
 * 反馈学习：记录别人对她的建议/纠正，按来源加权
 * - 主人权重 0.8；其他人 0.2
 * - 两个不同的人提到同一条 → 立即生效
 * - 全部写成本地文件（json + 意见/ 文档），不消耗 token
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

export class Feedback {
  constructor(dir, log = () => {}, opts = {}) {
    this.file = join(dir, 'feedback.json')
    this.notesDir = opts.notesDir || join(dir, '..', '意见')
    this.log = log
    this.ownerId = String(opts.ownerId || '')
    this.ownerWeight = opts.ownerWeight ?? 0.8
    this.otherWeight = opts.otherWeight ?? 0.2
    this.activateAt = opts.activateAt ?? 0.6
    this.max = opts.max ?? 80
    try { mkdirSync(dir, { recursive: true }) } catch {}
    try { mkdirSync(this.notesDir, { recursive: true }) } catch {}
    this.data = { version: 1, items: [] }
    this.loadFailed = false
    if (existsSync(this.file)) {
      try {
        const data = JSON.parse(readFileSync(this.file, 'utf8'))
        if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw new Error('invalid feedback format')
        this.data = data
      } catch {
        this.loadFailed = true
        this.log('[意见] 读取失败，暂停写入以保护原文件')
      }
    }
  }

  save() {
    if (this.loadFailed) return false
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    let created = false
    try {
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: 'utf8', flag: 'wx' })
      created = true
      renameSync(tmp, this.file)
    } catch {
      if (created) { try { unlinkSync(tmp) } catch {} }
      this.log('[意见] 保存失败，保留原文件')
      return false
    }
    this.writeNotes()
    return true
  }

  /** 写成人能看的文档（本地文件，不花 token） */
  writeNotes() {
    const rows = this.data.items.slice()
      .sort((a, b) => b.weight - a.weight || (b.hits || 1) - (a.hits || 1))
    const now = new Date().toLocaleString('zh-CN')
    const lines = [
      '# 意见清单（自动生成，可手动改）',
      '',
      `更新时间：${now}`,
      '',
      `共 ${rows.length} 条，已生效 ${rows.filter(r => r.weight >= this.activateAt).length} 条`,
      '',
      '| 建议 | 权重 | 提及次数 | 谁提的 | 状态 | 最近 |',
      '|---|---|---|---|---|---|'
    ]
    for (const r of rows) {
      // 2026-11-03：文档里只显示名字，不显示 QQ 号（41 §9.2）
      const who = Array.isArray(r.byNames) && r.byNames.length ? r.byNames.join(',') : (r.by || '')
      const ts = r.ts ? new Date(r.ts).toLocaleString('zh-CN') : ''
      const txt = String(r.text).replace(/\|/g, '｜')
      lines.push(`| ${txt} | ${Number(r.weight).toFixed(2)} | ${r.hits || 1} | ${who} | ${r.weight >= this.activateAt ? '生效' : '待定'} | ${ts} |`)
    }
    if (!rows.length) lines.push('| （还没有人提意见） | - | - | - | - | - |')
    try {
      writeFileSync(join(this.notesDir, '建议清单.md'), lines.join('\n') + '\n', 'utf8')
    } catch (e) {
      this.log('写意见文档失败：', e.message)
    }

    // 每条一个文件，方便单独翻
    try {
      for (const r of rows) {
        const safe = String(r.text).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 30) || '未命名'
        const body = [
          `# ${r.text}`,
          '',
          `- 权重：${Number(r.weight).toFixed(2)}（${r.weight >= this.activateAt ? '生效中' : '还没生效'}）`,
          `- 提及次数：${r.hits || 1}`,
          `- 提过的人：${(r.byNames || []).join('、') || r.by || '未知'}`,
          `- 最近一次：${r.ts ? new Date(r.ts).toLocaleString('zh-CN') : '未知'}`,
          ''
        ].join('\n')
        writeFileSync(join(this.notesDir, `${safe}.md`), body, 'utf8')
      }
    } catch {}
  }

  add(text, fromUid, fromName = '', ownerOrder = false) {
    if (this.loadFailed) return false
    let t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    if (t.length < 3) return false
    // 2026-11-03 鲸三（41 §9）：
    // ① 记忆测试句不是建议（"你还记得昨天吗""不记得了"）——不记
    // ② 非主人说的话，只在像"建议"时才记；且不存原话，只留归一化的一句短的
    // 2026-11-03（GPT 48）："记得早点睡" 是建议，不该被挡；只拦"你还记得…吗/不记得了"这类测试
    const MEMTEST = /(你.{0,4}记得|记得.{0,8}(吗|嘛|么)|不记得|还记得|忘了吗|忘记了)/
    const IMPERATIVE = /^(别|不要|应该|可以|能不能|下次|最好|以后)/
    const SUGGEST = /(别|不要|应该|可以|能不能|下次|最好)/   // 非主人：只收像建议的
    if (MEMTEST.test(t) && !IMPERATIVE.test(t)) {
      try { this.log('[意见] 这句像记忆测试，不记：' + t.slice(0, 20)) } catch {}
      return false
    }
    if (String(fromUid) !== this.ownerId && !SUGGEST.test(t)) {
      try { this.log('[意见] 非主人的闲聊不记：' + t.slice(0, 20)) } catch {}
      return false
    }
    if (String(fromUid) !== this.ownerId) {
      t = t.replace(/["“”「」『』]/g, '').slice(0, 24)
    }
    const before = structuredClone(this.data)
    const w = String(fromUid) === this.ownerId ? this.ownerWeight : this.otherWeight
    const uid = String(fromUid)
    const hit = this.data.items.find(x => x.text === t)
    if (hit) {
      if (!Array.isArray(hit.who)) hit.who = []
      if (!Array.isArray(hit.byNames)) hit.byNames = []
      const fresh = !hit.who.includes(uid)
      hit.weight = Math.min(1.5, hit.weight + (fresh ? w : w * 0.3))
      hit.hits = (hit.hits || 1) + 1
      if (fresh) {
        hit.who.push(uid)
        if (fromName) hit.byNames.push(String(fromName).slice(0, 20))
      }
      if (hit.who.length >= 2 && hit.weight < this.activateAt) {
        hit.weight = Math.max(hit.weight, 1.0)
        this.log(`两人都在说，直接生效：${t.slice(0, 20)}`)
      }
      hit.ts = Date.now()
      if (ownerOrder) hit.ownerOrder = true
    } else {
      this.data.items.push({
        text: t, weight: w, hits: 1, by: String(fromName || fromUid).slice(0, 20),
        who: [uid], byNames: [String(fromName || '').slice(0, 20)], ts: Date.now(), ownerOrder
      })
    }
    this.data.items.sort((a, b) => b.weight - a.weight)
    if (!this.save()) { this.data = before; return false }
    this.log(`记下建议（权重 ${w}）：${t.slice(0, 24)}`)
    return true
  }

  active(limit = 4) {
    return this.data.items
      .filter(x => x.weight >= this.activateAt)
      .slice(0, limit)
      .map(x => `- ${x.text}`)
  }

  block(limit = 4) {
    const list = this.active(limit)
    if (!list.length) return ''
    return `## 别人给过你的建议（跟着改，别照念）\n${list.join('\n')}`
  }

  /** 本地查询，不调模型 */
  find(keyword = '') {
    const k = String(keyword || '').trim()
    if (!k) return this.data.items.slice()
    return this.data.items.filter(x => String(x.text).includes(k))
  }

  stats() {
    return {
      total: this.data.items.length,
      active: this.data.items.filter(x => x.weight >= this.activateAt).length
    }
  }
/** 主人下的即时指令：最近 3 条，永远注入 */
  orders(limit = 3) {
    return this.data.items
      // 2026-11-03（GPT 48 P0）：低权重的"闲聊式 ownerOrder"不许以"立刻照做"注入
      .filter(x => x.ownerOrder && (x.weight || 0) >= this.activateAt)
      .sort((a, b) => (b.ts || 0) - (a.ts || 0))
      .slice(0, limit)
      .map(x => `- ${x.text}`)
  }

  orderBlock(limit = 3) {
    const list = this.orders(limit)
    if (!list.length) return ''
    return `## 主人刚下的指令（最高优先，立刻照做）\n${list.join('\n')}`
  }
}

/** 解析主人显式指令（2026-11-03 鲸三，GPT 48 P0：否定词不能再被剥掉）
 *  "不许说秘密" → { head:'不许', rest:'说秘密', rule:'不许说秘密' }
 *  "以后多喝水" → { head:'以后', rest:'多喝水',   rule:'多喝水' }
 *  返回 null 表示不是显式指令 */
export function parseOwnerDirective(text) {
  const m = String(text || '').match(/^(改[：:]|改正[：:]|以后|不许|别再|不要再用)\s*(.{2,40})/)
  if (!m) return null
  const head = m[1]
  const rest = m[2].trim()
  const keepPolarity = /^(不许|别再|不要再用)/.test(head)
  return { head, rest, rule: keepPolarity ? head + rest : rest }
}
