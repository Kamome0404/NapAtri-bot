// Qzone 调度器：只决定“这一轮要不要发、发什么”，发送和留档由 qzone-post 负责。
// 间隔/日限/概率/时段保持原行为；不新增调度器。
import { pickQzoneTopic } from './qzone-topic.mjs'
import { localDayKey } from './qzone-post.mjs'

export function startQzoneScheduler({
  cfg,
  log = () => {},
  isSleeping,
  isNight,
  allowProactive,
  loadConv,
  groupBuf,
  lastGroupReply,
  model,
  compose,
  // The installed host may pin an approved lease and audience before reading
  // any topic or making the asynchronous draft request. Legacy callers omit it.
  beginAttempt = null,
  post,
  read,
  readState,
  getLastAttempt = null,
  contextGroup = '',
  isPaused = () => false,
  now = Date.now,
  random = Math.random,
  setIntervalFn = setInterval,
} = {}) {
  const Q = cfg?.qzone || {}
  const focusGroup = cfg?.installation ? cfg.installation.allowedGroups?.[0] : Q.contextGroup || contextGroup
  if (Q.enabled === false) return { tick: async () => {}, stop: () => {} }
  log(`说说已启动：每天最多 ${Q.maxPerDay ?? 1} 条，${Q.hourFrom ?? 11}:00~${Q.hourTo ?? 22}:00 之间`)
  let qzoneBusy = false
  let unrecordedDay = ''
  let unrecordedToday = 0
  let unknownDay = ''

  async function tick() {
    if (qzoneBusy) return
    qzoneBusy = true
    try {
      if (isSleeping() || isNight()) return
      if (!allowProactive('qzone')) return
      const at = now()
      const d = new Date(at)
      const hour = d.getHours()
      if (hour < (Q.hourFrom ?? 11) || hour > (Q.hourTo ?? 22)) return
      const today = localDayKey(at)
      if (unrecordedDay !== today) { unrecordedDay = today; unrecordedToday = 0 }
      if (unknownDay === today) return
      const state = typeof readState === 'function' ? readState(20) : { ok: true, rows: read(20) }
      if (!state.ok) { log('[说说] 本地留档读取失败，跳过本轮，避免误判日限'); return }
      const recs = state.rows || []
      const persistedCount = recs.filter(r => String(r.day || '') === today || (r.t && localDayKey(Date.parse(r.t)) === today)).length
      let la = null
      try { la = typeof getLastAttempt === 'function' ? getLastAttempt() : null } catch {}
      const laToday = la && localDayKey(Number(la.at) || 0) === today
      if (laToday && (la.status === 'unknown' || la.status === 'sending')) { log('[说说] 上次结果未知/在途，今天不再自动重发'); return }
      const attemptCount = laToday && la.status === 'confirmed' && la.recordPersisted === false ? 1 : 0
      const todayCount = persistedCount + Math.max(unrecordedToday, attemptCount)
      if (todayCount >= (Q.maxPerDay ?? 1)) return
      if (random() > (Q.chance ?? 0.5)) return

      try {
        let quietMin = 999
        try {
          const lastT = lastGroupReply.get(focusGroup) || 0
          quietMin = (at - lastT) / 60000
        } catch {}
        const bored = quietMin > (Q.boredWhen ?? 90)
        if (!bored && random() > (Q.chance ?? 0.6)) return

        const permission = typeof beginAttempt === 'function' ? beginAttempt() : null
        if (typeof beginAttempt === 'function' && !permission) return
        let privateTopic = null
        try {
          const ownerUid = String((cfg.owners || [])[0] || '')
          if (ownerUid) privateTopic = pickQzoneTopic(loadConv(ownerUid, 12, 'private'))
        } catch {}
        let groupTopic = null
        try {
          const buf = groupBuf.get(focusGroup) || []
          groupTopic = pickQzoneTopic(buf.slice(-14).map(x => ({ them: x.text })))
        } catch {}
        const oneTopic = privateTopic || groupTopic
        if (!oneTopic) return
        let recentPosts = ''
        try { recentPosts = read(3).map(r => String(r.text || '')).filter(Boolean).join(' / ') } catch {}
        const qzoneMessages = compose?.buildQzoneMessages?.({ topicLabel: oneTopic.label, recentPosts }) || null
        if (!qzoneMessages) return
        const out = await model(qzoneMessages, 1.15, 180)
        const txt = compose?.cleanQzoneText?.(out) || ''
        if (txt.length < 6) return
        if (isPaused()) { log('[说说] 生成后已暂停，不发送'); return }
        const posted = await post(txt, permission)
        if (!posted) {
          let la = null
          try { la = typeof getLastAttempt === 'function' ? getLastAttempt() : null } catch {}
          if (la?.status === 'unknown') { unknownDay = today; log('[说说] 本次结果未知，今天不再自动重发（避免远端已发又重复）') }
          return
        }
        if (posted.recordPersisted === false) { unrecordedToday += 1; log('[说说] 发送成功但留档失败，本轮按已发计数，避免重复') }
      } catch (e) { log('[说说] 生成失败：', String(e.message).slice(0, 50)) }
    } finally { qzoneBusy = false }
  }

  const every = Math.max(15000, Number(Q.tickMs) || 25 * 60000)
  const timer = setIntervalFn(() => { tick().catch(() => {}) }, every)
  return { tick, stop: () => clearInterval(timer), timer }
}
