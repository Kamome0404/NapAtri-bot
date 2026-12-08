// 私聊自主性：只决定“该不该轻轻找一次”，不发送。
// 这不是客服排班；是她隔一阵子真的想说话了，才允许一个候选。
const DAY = 86400000
const HOUR = 3600000

function withinQuiet(now) {
  const h = new Date(now).getHours()
  return h < 9 || h >= 24
}

export function planPrivateInitiation({
  now = Date.now(),
  clock = {},
  lastProactiveAt = 0,
  proactiveCount24h = 0,
  proactiveCount7d = 0,
  rng = Math.random,
  quietStart = 0,
  quietEnd = 9,
} = {}) {
  const hour = new Date(now).getHours()
  if (hour >= quietStart && hour < quietEnd) return { action: 'none', reason: 'quiet_hours' }
  if (proactiveCount24h >= 1) return { action: 'none', reason: 'daily_cap' }
  if (proactiveCount7d >= 3) return { action: 'none', reason: 'weekly_cap' }

  const lastUserAt = Number(clock.lastUserAt || 0)
  const busyAt = Number(clock.busyAt || 0)
  const unanswered = clock.unanswered === true
  const sinceLastProactive = lastProactiveAt ? now - Number(lastProactiveAt) : Infinity

  // 上一次主动没被回：退得很远，换一种语气再试，不连续追。
  if (unanswered) {
    const min = 14 * DAY + Math.floor(rng() * 7) * DAY
    if (sinceLastProactive < min) return { action: 'none', reason: 'unanswered_wait' }
    return { action: 'candidate', kind: 'after_long_silence', reason: 'unanswered_enough' }
  }

  // 最近说过忙：给一个 3～7 天的随机窗口，不按固定日子。
  if (clock.busyNote) {
    const base = busyAt || lastUserAt || now
    const wait = 3 * DAY + Math.floor(rng() * 5) * DAY
    if (now - base < wait) return { action: 'none', reason: 'busy_wait' }
    return { action: 'candidate', kind: 'busy_light', reason: 'busy_enough' }
  }

  // 普通情况：至少 3～7 天没有互动，才允许想他一次。
  const base = lastUserAt || now
  const wait = 3 * DAY + Math.floor(rng() * 5) * DAY
  if (now - base < wait) return { action: 'none', reason: 'too_soon' }
  if (sinceLastProactive < 24 * HOUR) return { action: 'none', reason: 'recent_proactive' }
  return { action: 'candidate', kind: 'light', reason: 'natural_gap' }
}
