// 情绪 shadow 接线：实例、启动恢复、真实回执后观察、撤回、注意力注入。
// shadow 内部规则仍在 emotion-shadow.mjs / emotion-state-shadow.mjs。
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createEmotionShadow } from './emotion-shadow.mjs'
import { createEmotionStateShadow } from './emotion-state-shadow.mjs'
import { createImpactClassifier } from './emotion-impact.mjs'

const SELF_REPORT_UNSAFE = /[「」『』“”"'`]|原文|原话|原句|复述|照抄|台词|假设|如果|要是|假装|模仿|举例|跟我读|照我说|按我说|说一遍|念一遍|你就说|你只要说|开玩笑的|骗你的/u
const directOwnStateQuestion = texts => Array.isArray(texts) && texts.length === 1 &&
  /^\s*你(?:自己|现在|此刻|这会儿|刚才|的){0,4}(?:心情|情绪|感受)(?:怎么样|如何|怎样|什么样)[啊呀呢吗]?[。？！!?\s]*$/u.test(texts[0])

// A fresh state reference is an actual own statement, not a guessed
// appraisal or an inherited numerical mood. Keep only a short, unambiguous
// own statement; no interpretation of quotes, roleplay or a recitation.
// Natural Chinese may omit the subject only when the one authenticated
// question already unambiguously asks this speaker about her own state.
export function explicitSelfState(texts, delivered) {
  const input = Array.isArray(texts) ? texts.join('\n') : String(texts || '')
  const output = String(delivered || '')
  if (!output.trim() || SELF_REPORT_UNSAFE.test(input + '\n' + output)) return null
  const grammar = /^(?:[嗯唔欸诶][，,、… ]*)?我(?:自己)?(?:(?:现在|这会儿|此刻|刚才|今天)(?:的心情|的情绪|心情|情绪|感觉)?|(?:的)?(?:心情|情绪|感觉))?(?:现在|这会儿|此刻|刚才)?(?:还挺|还算|很|挺|有点|有些|比较|蛮|不太)?(?:开心|高兴|平静|轻松|放松|快乐|难过|失落|委屈|有精神|累|疲惫|烦躁|紧张|不舒服|不错|很好|不太好|想安静一会儿|想歇一会儿)(?:的|呢|呀|啊|啦|了|一点|多了|一些)?$/u
  const clauses = output.split(/[\n。；！!]+/u).map(value => value.trim()).filter(Boolean)
  const directOwnQuestion = directOwnStateQuestion(texts)
  const quietTail = /^(?:没(?:有)?(?:什么|啥|太大|多少|太多)?(?:的)?(?:情绪)?(?:起伏|波动|波澜)|(?:情绪)?(?:起伏|波动|波澜)(?:不大|不多|很小))(?:呢|呀|啊|的)?$/u
  const directReply = value => {
    if (!directOwnQuestion) return false
    // Keep the ENTIRE short delivered statement, including a state-only
    // elaboration. Do not turn the first half of a mixed sentence into a fact.
    const parts = value.replace(/^[嗯唔欸诶][，,、… ]*/u, '').split(/[，,]/u).map(part => part.trim())
    return parts.length <= 2 && (grammar.test(parts[0]) || grammar.test('我' + parts[0])) &&
      (parts.length === 1 || quietTail.test(parts[1]))
  }
  const matches = clauses.filter(value => value.length <= 48 && (grammar.test(value) || directReply(value)))
  return matches.length === 1 ? matches[0] : null
}

// In an unambiguous direct own-state exchange, keep the complete short
// actual reply as an answer receipt, not as an emotion classification. This
// deliberately does not require a prescribed adjective or a first-person form.
export function freshSelfObservation(texts, delivered) {
  const stated = explicitSelfState(texts, delivered)
  if (stated) return { kind: 'confirmed_self_report', text: stated }
  if (!directOwnStateQuestion(texts)) return null
  const output = String(delivered || '').trim()
  if (!output || output.length > 120 || SELF_REPORT_UNSAFE.test(texts[0] + '\n' + output) ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|\[CQ:|@@ATORI_|https?:\/\/|```/iu.test(output) ||
      output.split('\n').some(part => !part.trim())) return null
  const head = output.replace(/^[嗯唔欸诶][，,、… ]*/u, '').trim()
  if (/^(?:你|他|她|别人|主人|对方|那人|某人)/u.test(head)) return null
  return { kind: 'confirmed_self_answer', text: output }
}

// Borrow only the actual complete, same-lane plain receipt history. A later
// timestamp, or even its last eight IDs, does not validate an old accumulator.
export function freshSelfStateReference({ frame, receiptHistory, cutoff, verify } = {}) {
  if (!frame || !Number.isSafeInteger(frame.eventAt) || !Number.isSafeInteger(cutoff) || cutoff <= 0 ||
      !Array.isArray(receiptHistory) || receiptHistory.length > 20 || typeof verify !== 'function') return null
  const isId = value => typeof value === 'string' && /^[1-9][0-9]{4,19}$/u.test(value)
  const recent = row => row?.scopeKey === frame.scopeKey && Number.isSafeInteger(row.startSeq) && row.startSeq < frame.startSeq &&
    Number.isSafeInteger(row.eventAt) && row.eventAt >= cutoff && row.eventAt < frame.eventAt &&
    Array.isArray(row.inputIds) && row.inputIds.length > 0 && row.inputIds.length <= 8 &&
    Array.isArray(row.inputTimes) && row.inputTimes.length === row.inputIds.length &&
    row.inputTimes.every(at => Number.isSafeInteger(at) && at >= cutoff && at <= row.eventAt) &&
    Array.isArray(row.replyIds) && row.replyIds.length > 0 && row.replyIds.length <= 6
  const idsOf = row => [...row.inputIds, ...row.replyIds]
  const plain = row => recent(row) && row.delivery === 'complete' && Array.isArray(row.plainSources) && row.plainSources.length <= 256 &&
    row.plainSources.every(isId) && new Set(row.plainSources).size === row.plainSources.length &&
    idsOf(row).every(id => isId(id) && row.plainSources.includes(id))
  const sources = new Map()
  try {
    for (const row of receiptHistory.filter(plain)) {
      const inbound = JSON.parse(row.userText)?.当轮发言按到达顺序
      const outbound = typeof row.deliveredText === 'string' ? row.deliveredText.split('\n') : null
      if (!Array.isArray(inbound) || inbound.length !== row.inputIds.length || !inbound.every(value => typeof value === 'string') ||
          !outbound || outbound.length !== row.replyIds.length) continue
      for (const [kind, ids, texts] of [['in', row.inputIds, inbound], ['out', row.replyIds, outbound]]) for (const [i, id] of ids.entries()) {
        const ref = Array.isArray(row.refs) && row.refs.find(r => r?.id === `qq:${id}:${kind}` && r.scopeKey === frame.scopeKey &&
          r.source === 'runtime-receipt' && r.rev === row.startSeq && r.digest === createHash('sha256').update(texts[i]).digest('hex'))
        if (!ref || sources.has(id)) return null
        sources.set(id, ref)
      }
    }
    for (const row of receiptHistory.slice().reverse()) {
      if (!recent(row)) continue
      const input = JSON.parse(row.userText)?.当轮发言按到达顺序
      if (!Array.isArray(input) || input.length !== row.inputIds.length || !input.every(value => typeof value === 'string')) continue
      const observed = freshSelfObservation(input, row.deliveredText)
      if (!observed) continue
      // A newer, unverified self-statement must not revive an older one.
      if (!plain(row) || frame.eventAt - row.eventAt > 30 * 60_000 || row.plainSources.some(id => frame.eventIds?.includes(id) || !sources.has(id) || verify(sources.get(id)) !== true)) return null
      const text = observed.kind === 'confirmed_self_report'
        ? '本次有效私聊里，你此前确实说过的自身感受：' + JSON.stringify(observed.text) + '。这是当时实际表达过的话，不是情绪推断，也不代表现在必然如此。'
        : '本次有效私聊里，之前明确问你自己感受时，你完整的实际答话：' + JSON.stringify(observed.text) + '。这只是原答资料，不是情绪分类。没有明确自身感受就仍然没有可确认心情，不把别人的话或反问当自述；也不代表此刻的状态。'
      return { kind: observed.kind, revision: row.startSeq, at: row.eventAt, text,
        causeIds: [...row.plainSources] }
    }
  } catch {}
  return null
}

export function createEmotionShadowRuntime({
  cfg = {}, dataDir, ask, log = () => {}, now = Date.now,
  shadowFactory = createEmotionShadow, stateFactory = createEmotionStateShadow, classifierFactory = createImpactClassifier,
} = {}) {
  const owner = String((cfg.owners || [])[0] || '')
  const shadow = shadowFactory({
    enabled: cfg.emotionShadow?.enabled === true,
    ownerUid: owner,
    dataDir: join(dataDir, 'emotion-shadow'),
    ...(cfg.emotionShadow?.pluginPath ? { pluginPath: cfg.emotionShadow.pluginPath } : {}),
    ask,
    log: m => { try { log(m) } catch {} },
  })
  if (shadow.enabled) {
    shadow.recover().then(r => {
      if (!r?.applied) try { log(`[情绪影子] 启动恢复未完成：${r?.reason || 'unknown'}`) } catch {}
    }).catch(() => {})
  }

  const classifier = classifierFactory({ ask: async prompt => ask(prompt, 0.1, 220) })
  const state = stateFactory({
    enabled: cfg.emotionState?.enabled === true,
    ownerUid: owner,
    stateFilePath: join(dataDir, 'emotion-state', 'owner.json'),
    classifier,
    log: m => { try { log(m) } catch {} },
  })

  // The host retains these cues only on its confirmed same-member group turn.
  // The private accumulator, episode names and chat text are never returned.
  const groupStamps = []
  let groupInFlight = 0
  const group = Object.freeze({
    enabled: () => cfg.emotionState?.enabled === true,
    inject: () => cfg.emotionState?.enabled === true && cfg.emotionState?.inject === true,
    async observe({ userText, replyText, stillCurrent } = {}) {
      if (!group.enabled() || typeof stillCurrent !== 'function' || typeof userText !== 'string' || !userText.trim() ||
          typeof replyText !== 'string' || !replyText.trim() || groupInFlight >= 3) return null
      try {
        if (stillCurrent() !== true) return null
        const at = now()
        while (groupStamps.length && at - groupStamps[0] >= 60 * 60_000) groupStamps.shift()
        if (groupStamps.length >= 60) return null
        groupStamps.push(at)
        groupInFlight++
        try {
          const cue = await classifier.classify({ userText, replyText, activeEpisodes: [] })
          if (!group.enabled() || stillCurrent() !== true || cue?.uncertain !== false || !['medium', 'high'].includes(cue.salience)) return null
          const direction = ({ soothe: '可以先接住眼前的话，不急着给建议', play: '刚才有点玩笑的余韵，合适再接',
            worry: '先听清眼前这件事，别替对方下判断', hurt: '刚才有点不舒服，可以平静说清，不迁怒',
            repair: '刚才有在把话说开，不必硬翻旧账', boundary: '留意刚才说清的边界，不反复盘问' })[cue.impact]
          return direction ? `同群这位成员的上一轮，亚托莉自己的情绪倾向（仅供接话参考，不是此刻的状态或对成员的情绪判断）：${direction}。以现在的对话为准，不播报情绪。` : null
        } finally { groupInFlight-- }
      } catch { return null }
    },
  })

  function observeTurn({ target, data, allTextPartsConfirmed, missingReplyId, shadowReplyIds, shadowReplyText, isOwner = false, allowModel = true, sourceIds, observedAt, stillCurrent } = {}) {
    try {
      const inputId = String(target?.msgId ?? '')
      if (!allTextPartsConfirmed || missingReplyId || !/^[1-9][0-9]{4,19}$/.test(inputId)) return
      if (!isOwner || data?.message_type !== 'private' || target?._providerFailure) return
      // The existing legacy caller keeps its behavior. Runtime feedback is
      // wired, but does not acquire a model budget merely from a QQ receipt.
      if (allowModel !== true) return { applied: false, reason: 'model_not_authorized' }
      if (shadow.enabled && sourceIds === undefined) {
        shadow.observe({
          scope: `private:${String(target.uid)}`,
          eventId: `qq:${inputId}`,
          confirmed: true,
          replyEventIds: shadowReplyIds,
          at: now(),
          userText: String(target.text || ''),
          replyText: shadowReplyText,
        }).then(r => {
          if (!r?.applied) try { log(`[情绪影子] 未记录：${r?.reason || 'unknown'}`) } catch {}
        }).catch(() => {})
      }
      if (state.enabled) {
        state.observe({
          eventId: `qq:${inputId}`,
          confirmed: true,
          userText: String(target.text || ''),
          replyText: shadowReplyText,
          ...(sourceIds ? { sourceIds: sourceIds.map(id => `qq:${id}`), observedAt, stillCurrent } : {}),
        }).then(r => {
          if (!r?.applied) try { log(`[情绪状态] 未记录：${r?.reason || 'unknown'}`) } catch {}
        }).catch(() => {})
      }
      if (sourceIds !== undefined) return { reason: state.enabled ? 'pending' : 'off' }
    } catch {}
  }

  function retractRecall({ d, selfId } = {}) {
    try {
      if (d?.post_type !== 'notice' || d.notice_type !== 'friend_recall' || d.group_id != null || String(d.self_id) !== String(selfId)) return false
      const uid = String(d.user_id) === String(selfId) ? String(d.target_id || '') : String(d.user_id || '')
      const messageId = String(d.message_id || '')
      if (uid !== owner || !/^[1-9][0-9]{4,19}$/.test(messageId)) return false
      const result = state.retract?.('qq:' + messageId)
      if (shadow.enabled) shadow.retract({
        scope: 'private:' + uid, eventId: 'qq:' + messageId, replyEventIds: ['qq:' + messageId],
      }).catch(() => {})
      return !state.enabled || result?.applied === true || result?.reason === 'not_found'
    } catch { return false }
  }

  function attentionBlock(target, readerMode, { consume = true } = {}) {
    try {
      if (cfg.emotionState?.inject !== true || !state.enabled) return ''
      if (!owner || String(target?.uid) !== owner || readerMode !== 'none') return ''
      return state.nextAttentionBlock(consume) || ''
    } catch { return '' }
  }

  // Read only the existing recorded stance, never chat text, mood prose or a diagnosis of the owner.
  function snapshotReference(target, readerMode, { fresh } = {}) {
    if (!owner || String(target?.uid) !== owner || readerMode !== 'none' ||
        cfg.emotionState?.inject !== true || !state.enabled) return null
    // In the newly admitted scope the old accumulator is not an alternative
    // source: failure to find a fresh observation stays a genuine empty read.
    if (fresh !== undefined) return freshSelfStateReference(fresh)
    try {
      const input = state.snapshot(), stance = {
        neutral: '平静', open: '愿意接近', playful: '想轻松接话', guarded: '有点防备',
        hurt: '还有点难受', quiet: '想安静一点', repair: '想把话说开',
      }[input?.stance]
      const ids = row => [row.eventId, ...(row.sourceIds ?? [])].map(value => /^qq:([1-9][0-9]{4,19})$/.exec(value)?.[1])
      const causes = input?.causes?.flatMap(ids)
      const residueIds = input?.residue ? ids(input.residue) : []
      const residueId = residueIds[0]
      if (!stance || input.scope !== `private:${owner}` || !Number.isSafeInteger(input.revision) || input.revision < 1 ||
          !Number.isSafeInteger(input.updatedAt) || input.updatedAt < 1 || !causes?.length || causes.some(id => !id) ||
          residueIds.some(id => !id)) return null
      const text = `上次有记录的倾向：${stance}。${residueId ? '仍有一点余韵。' : ''}${input.uncertain ? '这条记录不确定。' : ''}只供她选择怎么接话，不代表现在一定如此，更不是对主人的情绪判断。`
      return { revision: input.revision, at: input.updatedAt, text, causeIds: [...new Set([...causes, ...residueIds])] }
    } catch { return null }
  }

  return { shadow, state, group, observeTurn, retractRecall, attentionBlock, snapshotReference }
}
