// 她的状态：心情 / 体力 / 信任（2026-11-01 主人要"情感"，但只做能影响行为的那部分）
//
// 设计原则（写在代码里，防止以后又变成"演情绪"）：
//   1. 只存数字和事实，不存"她现在很难过"这种句子
//   2. 数字低 → 行为变（话短、不主动、不硬撑），而不是让她念出来
//   3. 慢变量：会随时间漂移，不是每轮重新生成
//   4. 有账：被说过、被夸过，都留在 events 里
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'

const clamp = (n, a = 0, b = 100) => Math.max(a, Math.min(b, n))

export class Mood {
  constructor({ file, log }) {
    this.file = file
    this.log = log || (() => {})
    this.s = {
      mood: 50,        // 心情 0~100
      energy: 70,      // 体力 0~100（说话多会掉，休息会回）
      trust: {},       // uid → 0~100
      want: 55,        // 想不想说话/做 0~100（这条能压过累）
      events: [],      // [{t, kind, uid, d}]
      lastAt: Date.now(),
      said: 0,         // 今天说了多少条
      day: new Date().toISOString().slice(0, 10),
    }
    this.loadFailed = false
    this.load()
    this.decay()
    // 2026-11-03：她连着说、对面一条没接——按会话计数（不进状态文件，重启清零可接受）
    this._streak = new Map()
  }

  load() {
    try {
      if (existsSync(this.file)) {
        const j = JSON.parse(readFileSync(this.file, 'utf8'))
        if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('invalid state')
        Object.assign(this.s, j)
      }
    } catch {
      this.loadFailed = true
      this.log('[状态] 读取失败，暂停写入以保护原始文件')
    }
  }

  save() {
    if (this.loadFailed) return false
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    let created = false
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(tmp, JSON.stringify(this.s, null, 1), { encoding: 'utf8', flag: 'wx' })
      created = true
      renameSync(tmp, this.file)
      return true
    } catch (e) {
      if (created) { try { unlinkSync(tmp) } catch {} }
      this.log('[状态] 存不下，原文件保留：' + String(e.message).slice(0, 40))
      return false
    }
  }

  /** 按时间漂移：心情回中间，体力慢慢回，跨天清零计数 */
  decay() {
    const mins = Math.max(0, (Date.now() - (this.s.lastAt || Date.now())) / 60000)
    if (mins > 1) {
      this.s.mood = clamp(this.s.mood + (50 - this.s.mood) * Math.min(0.5, mins / 360))
      this.s.energy = clamp(this.s.energy + mins * 0.5)   // 2026-11-02 鲸三：0.25→0.5，一天说 150 句也回得来
    this.s.want = clamp(this.s.want + (55 - this.s.want) * Math.min(0.4, mins / 240))
    }
    const today = new Date().toISOString().slice(0, 10)
    if (this.s.day !== today) {
      this.s.day = today
      this.s.said = 0
      // 2026-11-02 鲸三：跨天 = 睡了一觉，体力回满（原来只 +20，一天说 178 句根本回不来）
      this.s.energy = 85
    }
    this.s.lastAt = Date.now()
  }

  /** 她在这个会话又说了一句；连到 limit 条没人接 → 想说话 -8（2026-11-03 门禁复活）
   *  返回 { fired, n }：fired=true 表示这次触发了扣减 */
  noteHerMessage(gid = '', limit = 3) {
    const k = String(gid || 'private')
    const n = (this._streak.get(k) || 0) + 1
    if (n >= limit) {
      this._streak.set(k, 0)
      this.touch('wantDown', '', '连说三条没人接')
      return { fired: true, n }
    }
    this._streak.set(k, n)
    return { fired: false, n }
  }

  /** 有人接话了 → 这个会话的计数归零 */
  noteIncoming(gid = '') {
    this._streak.set(String(gid || 'private'), 0)
  }

  trustOf(uid) {
    const k = String(uid || '')
    if (this.s.trust[k] === undefined) this.s.trust[k] = 50
    return this.s.trust[k]
  }

  /** 记一件事，并按种类改数值 */
  touch(kind, uid, text = '') {
    this.decay()
    const u = String(uid || '')
    const d = { praise: +6, gentle: +2, neutral: 0, cold: -4, insult: -10, angry: -8 }[kind] ?? 0
    if (d) {
      this.s.mood = clamp(this.s.mood + d * 0.6)
      this.s.trust[u] = clamp(this.trustOf(u) + d)
    }
    if (kind === 'reply') {
      this.s.said += 1
      this.s.energy = clamp(this.s.energy - 1.2)
    }
    // 她真的想说话时，累也愿意说（2026-11-01 主人："愿意去做时，就算再累也愿意"）
    if (kind === 'want') this.s.want = clamp(this.s.want + 8)
    if (kind === 'wantDown') this.s.want = clamp(this.s.want - 8)
    this.s.events.push({ t: Date.now(), kind, uid: u, d, text: String(text).slice(0, 40) })
    if (this.s.events.length > 40) this.s.events = this.s.events.slice(-40)
    this.save()
  }

  /** 给他一句话的"事实"，不是形容词 */
  block(uid) {
    const trust = this.trustOf(uid)
    const m = Math.round(this.s.mood), e = Math.round(this.s.energy)
    const lines = [`## 你现在的状态（数字，不要说出口）`,
      `- 心情 ${m}/100　体力 ${e}/100　想说话的程度 ${Math.round(this.s.want)}/100　对这个人的信任 ${Math.round(trust)}/100`,
      `- 今天已经说了 ${this.s.said} 句`]
    const bad = this.s.events.filter(x => x.d < 0).slice(-2)
    if (bad.length) lines.push(`- 最近让你掉下去的事：${bad.map(x => x.kind + '（' + new Date(x.t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + '）').join('、')}`)
    lines.push('规则：**想说话的程度高的时候，累也照说**——愿意就说，不用管体力。')
    lines.push('只有当「想说话」也低的时候，才该话短、少主动。不许把数字说出来。')
    return lines.join('\n')
  }

  /** 行为开关：给她其他地方用 */
  caps(uid) {
    this.decay()
    const trust = this.trustOf(uid)
    const w = this.s.want
    // 想说话的时候，累也愿意说（体力/心情只在"不想说"时才算数）
    return {
      shortReply: w < 40 && (this.s.energy < 35 || this.s.mood < 30),
      noProactive: w < 50 && (this.s.mood < 35 || this.s.energy < 30 || trust < 40),
      terse: w < 20 && (this.s.mood < 20 || this.s.energy < 20),
    }
  }
}
