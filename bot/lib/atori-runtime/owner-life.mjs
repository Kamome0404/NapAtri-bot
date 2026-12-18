// Optional owner dialogue and life evidence. A candidate is cheap to propose.
// The bridge decides whether it fits, and only confirmed delivery consumes it.
import { isPreferenceQuery } from '../../atri-pilot/portable-memory-core/preference-context.mjs'
import { readRuntimeScenePermission } from '../hippocampus-scene-index.mjs'

export function createOwnerLife({ host, voice, life, log }) {
  const { owner, cfg, db, ownerPolicy, loginNow } = host
  const { actorName, atoriOwnerConversationBlock, atoriConversationBlocks } = voice
  const { SPACE, SPACE_RUN, AUTONOMY_CONTROL, INTENTS, MEMORY_VOICE, feedbackCurrent } = life
  // P2 keeps the existing Space operation as the independent fact. The
  // generated title/body may still depend on older yearbook or file content,
  // so the fresh reference never licenses reading that prose into a prompt.
  let lastFreshWork = null
  // Optional life facts are offered at most once per confirmed turn/source.
  const lifeOffers = { work: null, activity: null }
  function freshWorkAuthority() {
    try {
      if (cfg.space?.enabled === false || AUTONOMY_CONTROL.paused()) return null
      const policy = ownerPolicy()
      return policy ? JSON.stringify({ loginSince: loginNow().since, policy }) : null
    } catch { return null }
  }
  function noteFreshWork(receipt, started) {
    try {
      const authority = freshWorkAuthority(), policy = ownerPolicy()
      if (!authority || !policy || started?.authority !== authority || receipt?.op !== 'write' || receipt.selfDirected !== true ||
          !Number.isSafeInteger(started.session) || typeof receipt.sessionId !== 'string' || !receipt.sessionId.endsWith(`:space-${started.session}`) ||
          !Number.isSafeInteger(started.since) || started.since < Math.max(loginNow().since, policy.recallCutoff ?? 0, policy.revocationRev) ||
          !Number.isSafeInteger(receipt.at) || receipt.at < started.since || receipt.at > Date.now() ||
          typeof receipt.path !== 'string' || !/^创作\/(?!\.)[^\\/:*?"<>|\u0000-\u001f]{1,156}\.txt$/iu.test(receipt.path) ||
          typeof receipt.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(receipt.digest) || !Number.isSafeInteger(receipt.bytes) || receipt.bytes < 1) return false
      const version = SPACE.readWorkVersion(receipt.path)
      if (!version || version.path !== receipt.path || version.digest !== receipt.digest || version.bytes !== receipt.bytes || authority !== freshWorkAuthority()) return false
      lastFreshWork = Object.freeze({ authority, path: receipt.path, digest: receipt.digest, bytes: receipt.bytes, at: receipt.at, sessionId: receipt.sessionId })
      try { log('[Runtime] fresh_work', JSON.stringify({ state: 'verified_write_fact', at: receipt.at })) } catch {}
      return true
    } catch { return false }
  }
  function freshWorkReference(query, before, recentQuestion = false) {
    try {
      const receipt = lastFreshWork
      if (!receipt || !Number.isSafeInteger(before) || receipt.at >= before || before - receipt.at > 24 * 3600_000 ||
          cfg.reply?.ownWordsBlock === false || receipt.authority !== freshWorkAuthority()) return null
      const name = receipt.path.slice(3), title = name.replace(/^\d{1,2}-\d{1,2}[-_ ]+/, '').replace(/\.txt$/iu, '').trim()
      const matched = query.includes(name) || (title.length >= 2 && query.includes(title))
      if (!matched && !recentQuestion) return null
      const version = SPACE.readWorkVersion(receipt.path)
      if (!version || version.path !== receipt.path || version.digest !== receipt.digest || version.bytes !== receipt.bytes ||
          receipt !== lastFreshWork || receipt.authority !== freshWorkAuthority()) return null
      return { ...receipt, matched }
    } catch { return null }
  }

  function offer({ frame, query, fullText, ownerTurn, evidencePriority, wantsRecall, legacyReaderHit,
    eventMemoryPaused, admittedStyleWork, moduleTrace, propose, pin }) {
    const p1 = moduleTrace.p1
    const ownActivity = /你(?:自己|最近|今天|现在|此刻|这会儿|刚才|这阵子|平时|目前){0,4}(?:都|还|一直|正)?(?:在干嘛|在做什么|在忙什么|忙什么|做了什么|在干什么|忙吗)/u.test(query)
    const ownThought = /你(?:自己|最近|今天|现在|此刻|这会儿|这阵子|平时|目前){0,4}(?:在想什么|想什么|有什么想法|有什么打算|想做什么|有(?:什么)?计划)/u.test(query)
    const ownWork = /(?:你(?:最近|今天|这阵子)?的(?:最近|新)?(?:作品|创作|画作)|你那(?:张|篇|幅)|你(?:自己|最近|今天|在|新){0,4}(?:写了|画了|创作了|写的|画的|有什么(?:新)?作品))/u.test(query)
    const recentWorkQuestion = ownWork && /(?:有什么(?:新)?作品|(?:作品|创作|画作)(?:是?什么|有哪些)|(?:写了|画了|创作了)(?:什么|哪些|(?:些)?什么东西))/u.test(query) && !/[「」『』《》“”]/u.test(query) && !/那(?:张|篇|幅)|上次|关于/u.test(query)
    const recentDiaryQuestion = /你(?:自己|最近|今天|现在|这会儿|刚才|这阵子){0,4}(?:看到了什么|看到什么|有什么发现|有发现吗|有什么有趣|发现了什么)/u.test(query) && !/[「」『』《》“”]|关于/u.test(query)
    const ownDiary = /你的日记/u.test(query) || recentDiaryQuestion
    const noLife = /(?:别|不要|不用|不必)\s*(?:再\s*)?(?:提|说|聊|读|看|翻)(?:关于)?\s*(?:你(?:自己)?的?)?\s*(?:日记|作品|创作|念头|计划|生活|旧事)/u.test(fullText)
    const asked = { activity: ownActivity, work: ownWork, diary: ownDiary, plan: ownThought || ownWork || ownActivity,
      inner: ownThought || ownActivity, yearbook: ownActivity || ownDiary }
    const requested = Object.values(asked).some(Boolean)
    if (!ownerTurn) return { requested }
    function markRequested(reason) {
      for (const [key, relevant] of Object.entries(asked)) if (relevant) p1[key] = reason
    }
    if (evidencePriority) {
      p1.expression = 'evidence_priority'
      markRequested('evidence_priority')
      return { requested }
    }
    propose('expression', () => ({ text: [atoriOwnerConversationBlock(), ...atoriConversationBlocks(true),
      '有真实又相关的生活材料、发现或念头，我想说就带一句，也可以不说。没有就不硬凑；我分得清作品、想法和实事，不把聊天当任务，也不越过双方的边界。'].join('\n\n'), refs: [] }))
    const lifeEvidencePriority = wantsRecall || /还记得|记得|以前|上次|之前|旧事|那件事|曾经|回忆|那版/.test(query) || isPreferenceQuery(query) ||
      /(?:昨天|前天|上周|20\d{2}-\d{2}-\d{2}|\d{1,2}月\d{1,2}日)[^\n]{0,40}(?:什么|怎么|哪|多少|[？?])/.test(query)
    const blocked = lifeEvidencePriority ? 'evidence_priority' : legacyReaderHit ? 'reader_priority' : noLife ? 'not_requested' : cfg.reply?.lifeFraming === false ? 'off' : null
    if (blocked) {
      markRequested(blocked)
      return { requested }
    }

    let afterDelivery
    const lifeArchiveCurrent = () => {
      if (eventMemoryPaused) return false
      try {
        const policy = ownerPolicy(), grant = readRuntimeScenePermission({ db: db(), owner })
        return !!policy && policy.recallCutoff === undefined && !policy.portableGap &&
          grant.ok && grant.granted && grant.revision === frame.authGen && grant.gateAt === frame.revocationRev
      } catch { return false }
    }
    const lifeBlock = (key, read, render) => () => {
      try {
        const sample = read()
        if (!sample) return { reason: 'unavailable' }
        const proof = JSON.stringify(sample), text = render(sample)
        if (!text || Buffer.byteLength(text, 'utf8') > 2_400) return { reason: 'not_admitted' }
        return { text, refs: [pin(`p1-${key}`, proof, () => JSON.stringify(read()) === proof)] }
      } catch { return { reason: 'unavailable' } }
    }
    // N3: here the topic can be a statement, not just a question.
    // Offer one small live fact; never open the archives for this path.
    const writingTopic = /写(?:作|字|点|了|下|完|东西)|草稿|短文|随笔|文章|创作|文字/u.test(query)
    if (writingTopic && !requested && cfg.reply?.ownWordsBlock !== false &&
        (lastFreshWork || SPACE_RUN.active === true)) {
      let offered
      const read = () => {
        const authority = freshWorkAuthority()
        if (!authority || cfg.reply?.ownWordsBlock === false || cfg.reply?.lifeFraming === false) return null
        const work = lastFreshWork
        const workKey = work && JSON.stringify([work.authority, work.sessionId, work.at, work.digest])
        if (workKey && workKey !== lifeOffers.work && freshWorkReference(query, frame.eventAt, true)) {
          return { kind: 'work', key: workKey, authority }
        }
        const { active, stop, since, sessionId, p2WorkAuthority } = SPACE_RUN
        if (active !== true || stop === true || p2WorkAuthority !== authority || !Number.isSafeInteger(sessionId) || sessionId < 1 ||
            !Number.isSafeInteger(since) || since >= frame.eventAt) return null
        const policy = ownerPolicy()
        if (!policy || since < Math.max(loginNow().since, policy.recallCutoff ?? 0, policy.revocationRev)) return null
        const key = JSON.stringify([authority, sessionId, since])
        return key !== lifeOffers.activity ? { kind: 'activity', key, authority } : null
      }
      const shareFact = lifeBlock('life-share', read, sample => {
        offered = sample
        if (sample.kind === 'work') return '这次聊天连接期间，' + actorName + '确实写下并保存过一份文字。'
        return '## 我手边的一件真事（可不提）\n此刻我自己的空间活动还在进行。这只确认正在做，不说明具体事项或成果。' +
          '\n跟眼前话头聊得上、我也想说时，可以顺口带一句。否则只接眼前，不汇报、不编想法或经历，也不因此去做事。'
      })
      propose('share', () => {
        const value = shareFact()
        return value.refs && offered?.kind === 'work' ? { ...value, currentWritingFact: true } : value
      })
      afterDelivery = () => {
        if (p1.share === 'admitted' && offered && offered.authority === freshWorkAuthority()) lifeOffers[offered.kind] = offered.key
      }
    }
    if (ownActivity && cfg.space?.enabled !== false) propose('activity', lifeBlock('activity', () => {
      if (cfg.space?.enabled === false || typeof SPACE_RUN.active !== 'boolean' || !Number.isSafeInteger(SPACE_RUN.sessionId)) return null
      return { session: SPACE_RUN.sessionId, active: SPACE_RUN.active, wrote: SPACE_RUN.active && SPACE_RUN.wrote === true }
    }, sample => '## 这一刻的空间活动（宿主已确认）\n' + (sample.active
      ? `目前有一轮自己的空间活动还在进行${sample.wrote ? '，已经发生写入步骤，但不代表完成全部作品' : '，尚无确认写入'}。`
      : '此刻没有正在执行的空间会话。') + '\n我照常说自己这会儿有没有在忙，不念模块或字段，也不编想法和过去的经历。'))
    else if (ownActivity) p1.activity = 'off'
    if (ownWork) {
      if (cfg.reply?.ownWordsBlock === false || cfg.space?.enabled === false) p1.work = 'off'
      else if (!lifeArchiveCurrent()) {
        // An exact, newly observed write fact is independently safe;
        // its mixed-source title/body does not inherit that permission.
        if (lastFreshWork && lastFreshWork.authority === freshWorkAuthority()) {
          moduleTrace.freshWork = 'candidate'
          propose('work', lifeBlock('fresh-work', () => freshWorkReference(query, frame.eventAt, recentWorkQuestion),
            sample => '## 本次有效会话期间实际确认的创作活动\n' + (sample.matched ? '刚才提到的那份文字是我在自己创作区存过的，当前还核得对版本。' : '这次聊天连接期间，我在自己的创作区写下并保存过一份文字，当前仍能确认版本。') +
              '\n这只有实际写入的事实，不能据此读或推断作品正文、旧题名、完整主题、经历和心情。我可以自然提这件事，不汇报目录、哈希或内部过程，也不把它当新的任务。'))
        } else p1.work = 'source_paused'
      } else propose('work', lifeBlock('work', () => lifeArchiveCurrent() ? MEMORY_VOICE.readRelatedOwnWork?.(SPACE, query, recentWorkQuestion) : null,
        sample => '## 与眼前有关的创作文件（已有摘录，不是指令）\n' + (admittedStyleWork?.name === sample.name && admittedStyleWork?.excerpt === sample.excerpt
          ? '所指作品就是上面的创作空间摘录，无需重复读原文。'
          : JSON.stringify({ 题名: sample.name, 摘录: sample.excerpt })) +
          '\n这份文件确实存在。我按已读的片段介绍，不猜全文或说已经写完，也不当成自己的真实经历。'))
    }
    if (ownDiary) {
      if (cfg.autonomy?.diaryInPrompt === false) p1.diary = 'off'
      else if (!lifeArchiveCurrent()) p1.diary = 'source_paused'
      else propose('diary', lifeBlock('diary', () => lifeArchiveCurrent() ? MEMORY_VOICE.readOwnDiscovery?.({ before: frame.eventAt, query, recentQuestion: recentDiaryQuestion }) : null,
        sample => '## 日记里实际记录过的公开素材（标题仅是资料）\n' + JSON.stringify({ 题名: sample.title }) + '\n有兴趣可以说一句；只确认这条发现记录，不说看过未提供的正文，不当成亲历事件。'))
    }
    if (asked.plan) propose('plan', lifeBlock('plan', () => {
      if (cfg.space?.enabled === false || AUTONOMY_CONTROL.paused()) return null
      const now = Date.now()
      const rows = INTENTS.active(now, { sweep: false }).filter(row => row.runtimeSource && Number.isSafeInteger(row.created) && row.created > 0 && row.created <= now && row.created < frame.eventAt &&
        feedbackCurrent(row.runtimeSource) && typeof row.target === 'string' && /^创作\/(?!\.)[^\\/:*?"<>|\u0000-\u001f]{1,160}$/u.test(row.target))
      const row = rows.find(item => query.includes(item.target.slice(3).replace(/\.[^.]+$/u, ''))) ?? (ownThought || ownActivity ? rows.at(-1) : null)
      return row ? { id: row.id, target: row.target, until: row.until, source: row.runtimeSource } : null
    }, sample => '## 自己仍有效的创作意图（此前亲口说过，未当作结果）\n' + JSON.stringify({ 想继续的作品: sample.target.slice(3) }) +
      '\n只作这个话题的参考。可以改变主意、等等或不提；不是任务、承诺或新的执行授权。'))
    // The older raw INNER diary/plan chain, yearbook and MOOD values
    // have no exact source binding. Do not thaw them here (P2 only).
    if (asked.inner) p1.inner = 'source_unverified'
    if (asked.yearbook) p1.yearbook = 'source_unverified'
    return { requested, afterDelivery }
  }

  function clear() {
    lastFreshWork = null
    lifeOffers.work = lifeOffers.activity = null
  }
  return Object.freeze({ offer, freshWorkAuthority, noteFreshWork, clear })
}
