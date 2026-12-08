// 私聊关系时钟：记录上次用户/她说话、忙碌、未回和主动时间。
// 只读写 private-clock.json，不接提示词、不发消息。
import { readFileSync, writeFileSync } from 'node:fs'

export function createPrivateClock({ filePath, now = Date.now, log = () => {} } = {}) {
  if (!filePath) throw new Error('private-clock: filePath required')
  let data = {}
  try { data = JSON.parse(readFileSync(filePath, 'utf8')) || {} } catch { data = {} }

  function save() {
    try { writeFileSync(filePath, JSON.stringify(data), 'utf8'); return true } catch { return false }
  }

  function clockOf(uid) {
    const k = String(uid || '')
    if (!data[k]) data[k] = {}
    return data[k]
  }

  function noteUser(uid, text = '') {
    const c = clockOf(uid)
    c.lastUserAt = now()
    c.unanswered = false
    const t = String(text || '')
    if (/忙完了|有空了|不忙了|闲下来了/.test(t)) { c.busyNote = ''; c.busyUntil = 0; c.busyAt = 0 }
    else if (/最近没空|最近很忙|这周忙|这段时间忙|忙完再说|有空再说/.test(t)) {
      c.busyNote = t.slice(0, 40)
      c.busyAt = now()
      c.busyUntil = c.busyUntil || 0
    }
    save()
  }

  function noteBot(uid, confirmedAt) {
    const c = clockOf(uid)
    const at = confirmedAt === undefined ? now() : confirmedAt
    if (confirmedAt !== undefined && (!Number.isSafeInteger(at) || at <= 0 || at > now() || Number(c.lastBotAt || 0) > at)) return false
    c.lastBotAt = at
    c.unanswered = false
    return save()
  }

  function block(uid) {
    const c = data[String(uid || '')] || {}
    if (!c.lastUserAt && !c.lastBotAt && !c.busyNote) return ''
    const days = c.lastUserAt ? Math.floor((now() - Number(c.lastUserAt)) / 86400000) : null
    const hours = c.lastUserAt ? Math.floor((now() - Number(c.lastUserAt)) / 3600000) : null
    let line = '## 时间感\n'
    if (days != null && days >= 1) line += `距离上次他跟我说话：${days} 天。\n`
    else if (hours != null && hours >= 1) line += `距离上次他跟我说话：${hours} 小时。\n`
    if (c.lastProactiveAt) {
      const pd = Math.floor((now() - Number(c.lastProactiveAt)) / 86400000)
      line += `我上次主动找他：${pd >= 1 ? pd + ' 天前' : '今天'}，${c.unanswered ? '他没有回。' : '他回过我。'}\n`
    }
    if (c.busyNote) line += `他之前说过：${c.busyNote}。我不追问他什么时候有空。\n`
    line += '我只把这些当时间感，不拿来当台词。按当时的心情自然说，可以短，也可以不说。'
    try { log(`[时间感] uid=${String(uid || '')} days=${days ?? '-'} hours=${hours ?? '-'} busy=${c.busyNote ? 'yes' : 'no'} unanswered=${c.unanswered ? 'yes' : 'no'}`) } catch {}
    return line
  }

  return { clockOf, noteUser, noteBot, block, save }
}
