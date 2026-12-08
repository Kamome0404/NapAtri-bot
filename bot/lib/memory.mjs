/**
 * 本地长期记忆：纯文件 + 检索打分，不调模型、不花 token
 *
 * v2 改动（2026-10-28）：
 *  - 加 profile()：不管问什么都把「这个人的关键档案」塞进提示词
 *  - 检索阈值可配置，主人放宽（memory.recallLimit / threshold）
 *  - 打分加权：命中关键词、新近度、命中次数、weight
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const STOP = new Set(['这个', '那个', '什么', '怎么', '可以', '我们', '你们', '他们', '就是', '不是', '没有', '一个', '现在', '感觉', '真的', '一下', '还是', '因为', '所以', '但是', '如果', '然后', '时候', '知道', '觉得', '今天', '明天', '昨天', '我要', '你去'])
const KEYS = ['住', '叫', '名字', '喜欢', '讨厌', '受不了', '养', '岁', '工作', '上班', '上学', '考试', '面试', '生日', '猫', '狗', '游戏', '主人', '主人是谁']

/** 主人/亲密关系相关的关键事实：无论问什么都常驻 */
const ALWAYS = /主人|叫我|称呼|名字|生日|住在|城市|工作是|上学|学的|专业|喜欢|讨厌|受不了|忌口|不能吃|过敏|习惯|作息|睡觉|起床|养了|猫|狗|女朋友|男朋友|老婆|老公/

export class Memory {
  constructor(dir, log = () => {}, opts = {}) {
    this.file = join(dir, 'memory.json')
    this.log = log
    this.max = opts.max ?? 3000
    this.threshold = opts.threshold ?? 0.28
    try { mkdirSync(dir, { recursive: true }) } catch {}
    this.data = { version: 1, items: [] }
    this.loadFailed = false
    if (existsSync(this.file)) {
      try {
        const data = JSON.parse(readFileSync(this.file, 'utf8'))
        if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw new Error('invalid memory format')
        this.data = data
      } catch (e) {
        this.loadFailed = true
        this.log('[记忆] 文件读取失败，已暂停写入以保护原文件')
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
      return true
    } catch (e) {
      if (created) { try { unlinkSync(tmp) } catch {} }
      this.log('[记忆] 保存失败，保留原文件')
      return false
    }
  }

  add(uid, name, fact, kind = 'fact', weight = 0.5, scope = '') {
    const text = String(fact || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    if (text.length < 2) return false
    const key = String(uid || '')
    const domain = typeof scope === 'string' && /^(private|group):[^:]+$/.test(scope) ? scope : ''
    if (this.loadFailed) return false
    const hit = this.data.items.find(x => x.uid === key && x.text === text && (x.scope || '') === domain)
    if (hit) {
      const before = { ...hit }
      hit.ts = Date.now()
      hit.hits = (hit.hits || 1) + 1
      hit.weight = Math.max(hit.weight || 0, weight)
      if (!this.save()) Object.assign(hit, before)
      return false
    }
    const item = { uid: key, name: String(name || '').slice(0, 20), text, kind, ts: Date.now(), hits: 1, weight, ...(domain ? { scope: domain } : {}) }
    this.data.items.push(item)
    if (!this.save()) { this.data.items.pop(); return false }
    this.log(`[记忆] ${name || key}: ${text.slice(0, 24)}`)
    return true
  }

  bigrams(s) {
    const out = new Set()
    const t = String(s || '')
    for (let i = 0; i < t.length - 1; i++) {
      const g = t.slice(i, i + 2)
      if (!STOP.has(g) && /[\u4e00-\u9fa5a-zA-Z0-9]/.test(g)) out.add(g)
    }
    return out
  }

  score(text, q) {
    const a = this.bigrams(q), b = this.bigrams(text)
    let s = 0
    if (a.size && b.size) {
      let hit = 0
      for (const g of a) if (b.has(g)) hit++
      s = hit / Math.max(4, a.size)          // 分母从 5 降到 4：短问句更容易命中
    }
    // 关键词加成
    for (const k of KEYS) {
      if (String(q).includes(k) && String(text).includes(k)) s += 0.35
    }
    return s
  }

  /** 综合排序键：文本相关 + 是否同一人 + 权重 + 命中次数 + 新近度 */
  rank(x, uid, q) {
    const base = this.score(x.text, q)
    const same = x.uid === String(uid) ? 0.22 : 0
    const w = (x.weight ?? 0.5)
    const hitBoost = Math.min(0.15, ((x.hits || 1) - 1) * 0.03)
    const ageDays = (Date.now() - (x.ts || 0)) / 86400000
    const fresh = Math.max(0, 0.12 - ageDays * 0.004)
    return (base + same + hitBoost + fresh) * (0.6 + w * 0.8)
  }

  recall(uid, query, limit = 3, scope = '') {
    const q = String(query || '')
    const domain = typeof scope === 'string' && /^(private|group):[^:]+$/.test(scope) ? scope : ''
    if (q.length < 2 || !domain) return []
    return this.data.items
      .filter(x => x.scope === domain && x.uid === String(uid))
      .map(x => ({ x, s: this.rank(x, uid, q) }))
      .filter(r => r.s >= this.threshold)
      .sort((a, b) => b.s - a.s)
      .slice(0, limit)
      .map(r => r.x)
  }

  /** 这个人的关键档案：权重最高 + 关系类事实，最多 limit 条 */
  profile(uid, limit = 6, scope = '') {
    const domain = typeof scope === 'string' && /^(private|group):[^:]+$/.test(scope) ? scope : ''
    const mine = this.data.items.filter(x => x.uid === String(uid) && x.scope === domain
      && !/^群里(有个|有人|的)/.test(x.text)
      && x.kind !== 'style'
      && !/\?{3,}/.test(x.text)
      && !/^(说话方式|句子|语气)/.test(x.text))
    if (!mine.length) return []
    const scored = mine.map(x => {
      const key = ALWAYS.test(x.text) ? 1 : 0
      return { x, s: key * 2 + (x.weight ?? 0.5) * 2 + Math.min(1, ((x.hits || 1) - 1) * 0.1) }
    })
    return scored.sort((a, b) => b.s - a.s).slice(0, limit).map(r => r.x)
  }

  block(uid, name, query) {
    const rows = this.recall(uid, query, 3)
    if (!rows.length) return ''
    const lines = rows.map(r => `- ${r.uid === String(uid) ? '他' : (r.name || '群里某人')}：${r.text}`)
    return `## 你记得的事（本地记忆，别直接复述）\n${lines.join('\n')}`
  }

  /** 给提示词用：档案（常驻）+ 相关记忆（按话题） */
  fullBlock(uid, name, query, opts = {}) {
    const isOwner = !!opts.owner
    const scope = String(opts.scope || '')
    const prof = this.profile(uid, isOwner ? 8 : 4, scope)
    const rel = this.recall(uid, query, isOwner ? 4 : 2, scope)
      .filter(r => !prof.some(p => p === r))
    const parts = []
    if (prof.length) {
      parts.push('## 关于' + (isOwner ? '主人' : '这个人') + '的旧记忆（可能不完整或过时；对方纠正时以新信息为准）\n' +
        prof.map(r => `- ${r.text}`).join('\n'))
    }
    if (rel.length) {
      parts.push('## 跟这次话题相关的旧记忆（用得上就自然带一句，别硬套）\n' +
        rel.map(r => `- ${r.uid === String(uid) ? '他' : (r.name || '某人')}：${r.text}`).join('\n'))
    }
    return parts.join('\n\n')
  }

  /** 不允许无用户和会话范围的批量删除，避免误删其他人的记忆。 */
  forget() { return 0 }

  stats() {
    return { total: this.data.items.length, people: new Set(this.data.items.map(x => x.uid)).size }
  }
}

/** 规则抽取：不调模型 */
export function extractFacts(text) {
  const t = String(text || '').trim()
  if (t.length < 2 || t.length > 120) return []
  // A direct question about the speaker's preference is not a preference.
  if (/^(?:我|本人)(?:很|超|特别|非常|最)?(?:喜欢|不喜欢|爱)(?:吃|喝|听|看)?(?:什么|啥)[？?。！!]*$/.test(t)) return []
  const out = []

  // 「记住 xxx」优先，直接存原话
  const mem = t.match(/(?:记住|记一下|别忘了|记着)[：:，,\s]*(.{2,60})/)
  if (mem) return [mem[1].trim()]

  const pats = [
    // 关系类：最重要
    [/我(?:是你的|是你)?主人/, () => '他就是我的主人'],
    [/(?:叫我|喊我|称呼我)([\u4e00-\u9fa5A-Za-z0-9_]{1,10})/, m => `叫他「${m[1]}」`],
    [/我(?:的名字)?叫([\u4e00-\u9fa5A-Za-z0-9_]{1,12})/, m => `叫${m[1]}`],
    [/我(?:住在|住)([\u4e00-\u9fa5]{2,12})/, m => `住在${m[1]}`],
    [/(?:我|本人)(?:很|超|特别|非常|最)?(?:喜欢|爱)([\u4e00-\u9fa5A-Za-z0-9]{1,14})/, m => `喜欢${m[1]}`],
    [/(?:我|本人)(?:很|超|特别|非常|最)?(讨厌|不喜欢|受不了)([\u4e00-\u9fa5A-Za-z0-9]{1,14})/, m => `${m[1]}${m[2]}`],
    [/(?:我|本人)(?:养了|养着|养)(?:只|了一只|一个|了一只猫)?([\u4e00-\u9fa5]{1,8})/, m => `养了${m[1]}`],
    [/(?:我|本人)(\d{1,2})岁/, m => `${m[1]}岁`],
    [/(?:我|本人)的生日是?\s*(\d{1,2})\s*月\s*(\d{1,2})/, m => `生日 ${m[1]}月${m[2]}日`],
    [/我在([\u4e00-\u9fa5]{2,12})(?:工作|上班|读书|上学|读研)/, m => `在${m[1]}`],
    [/(?:我|本人)(?:是做|是|做)([\u4e00-\u9fa5]{2,10})(?:的|工作|专业|行业)/, m => `做${m[1]}的`],
    [/(\u4e0b\u5468|\u8fd9\u5468|\u4e0b\u4e2a\u6708|\u8fd9\u4e2a\u6708|\u660e\u5929|\u540e\u5929|\u4eca\u5929)[^\n]{0,10}?(面试|考试|出差|生日|结婚|答辩|体检)/, m => `${m[1]}${m[2]}`],
    [/(?:我|本人)(不能吃|忌口|过敏)([\u4e00-\u9fa5]{1,10})/, m => `${m[1]}${m[2]}`],
    [/(?:我|本人)(?:在|常)([\u4e00-\u9fa5]{2,10})(?:上班|工作|上学)/, m => `在${m[1]}`],
    [/([\u4e00-\u9fa5]{1,6})是我(?:的)?(?:猫|狗|宠物)/, m => `养了${m[1]}`],
  ]
  for (const [re, fmt] of pats) {
    const m = t.match(re)
    if (m) {
      const v = fmt(m)
      if (v && !v.includes('m.')) { out.push(v); break }
    }
  }
  return out
}
