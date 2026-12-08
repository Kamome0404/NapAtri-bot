/**
 * 好感度 / 记仇 模块
 * - 每人一个分数 −20 ~ +20，0 为中性
 * - 被夸、被礼貌对待 → 加分；被骂、被冒犯、被使唤 → 减分
 * - 时间衰减：每 12 小时朝着 0 回退 1 分（气会消，但记得）
 * - 落盘：data/affinity.json；排行导出：data/affinity.md
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const MIN = -20
const MAX = 100
const DECAY_HOURS = 12

export class Affinity {
  constructor(dir, log = () => {}) {
    this.dir = dir
    this.file = join(dir, 'affinity.json')
    this.log = log
    try { mkdirSync(dir, { recursive: true }) } catch {}
    this.data = { version: 1, users: {} }
    this.loadFailed = false
    if (existsSync(this.file)) {
      try {
        const data = JSON.parse(readFileSync(this.file, 'utf8'))
        if (!data || typeof data !== 'object' || !data.users || typeof data.users !== 'object' || Array.isArray(data.users)) throw new Error('invalid affinity format')
        this.data = data
      } catch {
        this.loadFailed = true
        this.log('[好感度] 读取失败，暂停写入以保护原文件')
      }
    }
    this.decayAll()
  }

  decayAll() {
    const now = Date.now()
    let changed = false
    for (const id of Object.keys(this.data.users)) {
      const u = this.data.users[id]
      if (!u.score) continue
      const hours = (now - (u.last || now)) / 3600000
      const steps = Math.floor(hours / DECAY_HOURS)
      if (steps > 0) {
        const sign = Math.sign(u.score)
        u.score -= sign * Math.min(Math.abs(u.score), steps)
        u.last = now
        changed = true
      }
    }
    if (changed) this.save()
  }

  touch(uid, name) {
    const id = String(uid)
    if (!this.data.users[id]) {
      this.data.users[id] = { name: name || id, score: 0, last: Date.now(), note: '', events: 0 }
    }
    if (name) this.data.users[id].name = name
    return this.data.users[id]
  }

  get(uid) {
    return this.data.users[String(uid)]?.score ?? 0
  }

  adjust(uid, name, delta, note) {
    this.decayAll()
    const u = this.touch(uid, name)
    const before = u.score
    u.score = Math.max(MIN, Math.min(MAX, u.score + delta))
    u.last = Date.now()
    u.events = (u.events || 0) + 1
    if (note && delta < 0) u.note = note      // 只记住"怎么惹我的"
    if (this.save()) this.writeRanking()
    if (u.score !== before) {
      this.log(`好感度 ${u.name}: ${before} → ${u.score}${note ? ' (' + note + ')' : ''}`)
    }
    return u.score
  }

  /** 白名单保底，不会被记仇掉到负数 */
  boost(uid, name, floorValue) {
    const u = this.touch(uid, name)
    if (u.score < floorValue) {
      u.score = floorValue
      u.last = Date.now()
      if (this.save()) this.writeRanking()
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
    } catch {
      if (created) { try { unlinkSync(tmp) } catch {} }
      this.log('[好感度] 保存失败，保留原文件')
      return false
    }
  }

  ranking() {
    return Object.entries(this.data.users)
      .map(([id, u]) => ({ id, name: u.name || id, score: u.score, note: u.note || '' }))
      .sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)))
  }

  writeRanking() {
    const rows = this.ranking()
    const lines = ['# 好感度排行（自动生成）', '',
      `更新时间：${new Date().toLocaleString('zh-CN')}`, '',
      '| 名次 | 昵称 | QQ | 好感度 | 备注 |', '|---|---|---|---|---|']
    rows.forEach((r, i) => {
      lines.push(`| ${i + 1} | ${r.name} | ${r.id} | ${r.score} | ${r.note || ''} |`)
    })
    if (!rows.length) lines.push('| - | （还没有记录） | - | - | - |')
    try { writeFileSync(join(this.dir, 'affinity.md'), lines.join('\n') + '\n', 'utf8') } catch {}
  }

  /** 给提示词用：这个人现在什么待遇 */
  describe(uid) {
    const s = this.get(uid)
    const u = this.data.users[String(uid)]
    if (s >= 30) return { score: s, level: '特别亲近', text: '我挺喜欢这个人，语气会软，愿意主动搭话、多聊两句，偶尔撒娇也行。' }
    if (s >= 10) return { score: s, level: '好感', text: '我对这个人有好感，说话会软一点，也愿意多聊两句。' }
    if (s >= 5) return { score: s, level: '偏好', text: '我觉得这个人还行，愿意接话，语气放松一点。' }
    if (s >= 1) return { score: s, level: '顺眼', text: '印象还不错。' }
    if (s === 0) return { score: s, level: '中性', text: '' }
    if (s >= -4) return { score: s, level: '有点烦', text: '我对他有点烦，回得短，不太想接，也不主动搭话。' }
    const reason = u?.note ? `「${u.note}」` : '之前惹过我'
    return {
      score: s, level: '记仇',
      text: `我记着他${reason}，我现在还冷着：回短一点、不接梗、不主动，能不理就不理。他再犯我就直说。`
    }
  }
}
