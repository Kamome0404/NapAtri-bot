// Owner-only history. The same checked records back automatic association,
// model-directed opening and the original one-call fallback. No delivery port.
import { isPreferenceQuery } from '../../atri-pilot/portable-memory-core/preference-context.mjs'
import { createHash } from 'node:crypto'
import { readRuntimeScenePermission, verifyRuntimeSceneInbound } from '../hippocampus-scene-index.mjs'
import { recallHippocampus } from '../hippocampus-recall-view.mjs'
import { memoryKey, validateMemoryState } from '../memory-state-contract.mjs'
import { selectMemoryInjection } from '../memory-injection-policy.mjs'
import { laterForEvent } from '../timeline-later.mjs'
import { relatedExchanges } from './adaptive-attention.mjs'
import { createBoundedEvidenceSource, evidenceSchemas } from './evidence-tools.mjs'

export function selectOwnerArchive(host, {
  permit, attention, lookupText, query, recentInputIds, nearSpeech, moduleTrace,
  eventMemoryPaused, hippocampusEnabled, recallOnly, automaticArchive, wantsLater,
  offer, makePage, injectPage, pin,
}) {
  const { owner, account, cfg, db, dbPath, portableOwnerFormal, portableService, EXPERIENCE_STORE,
    forgotten, recalledConvEvents } = host
  const { frame } = permit
  const autoPages = []
  let source, laterUnavailable = false
  const excluded = [...new Set([...frame.eventIds, ...recentInputIds])]
  let pm, memoryGrant
  try {
    if (portableOwnerFormal && !eventMemoryPaused) {
      pm = portableService()
      moduleTrace.eventMemory = pm ? 'not_selected' : 'unavailable'
    }
  } catch { moduleTrace.eventMemory = 'unavailable' }
  try {
    // The fresh-login exception may admit new text, never archived reads.
    if (hippocampusEnabled && !recallOnly) {
      memoryGrant = readRuntimeScenePermission({ db: db(), owner })
      moduleTrace.hippocampus = !memoryGrant?.ok ? 'unavailable' : memoryGrant.granted ? 'not_selected' : 'closed'
    }
  } catch { moduleTrace.hippocampus = 'unavailable' }
  const archiveOpen = memoryGrant?.ok === true && memoryGrant.granted === true
  // Capture the version and dependency IDs at selection, even if the adapter
  // later updates its own row objects in place. Revalidate against a live read.
  const portableProof = (items, generation, runtime = false) => {
    const snapshots = items.map(item => ({ eventId: item.eventId, digest: item.digest,
      ids: [item.eventId, ...item.replyIds, ...(item.sourceEventIds ?? [])] }))
    const check = () => snapshots.every(({ eventId, digest, ids }) => {
      if (ids.some(id => recalledConvEvents.has(id)) || forgotten(...ids)) return false
      const current = pm.projectConfirmedExchange({ uid: owner, eventId,
        ...(runtime ? { runtimeGeneration: generation } : {}) })
      return current?.tenant === owner && current.scope === `private:${owner}` &&
        current.generation === generation && current.snapshotDigest === digest
    })
    return { check, ids: [...new Set(snapshots.flatMap(item => item.ids))] }
  }
  const hippocampusCurrent = () => {
    if (!archiveOpen) return false
    const grant = readRuntimeScenePermission({ db: db(), owner })
    return grant.ok && grant.granted && grant.revision === memoryGrant.revision && grant.gateAt === memoryGrant.gateAt
  }
  const hippocampusPage = (hit, at) => {
    const eventId = /^qq:([1-9][0-9]{4,19}):in$/.exec(hit?.eventId)?.[1]
    if (!eventId || typeof hit.text !== 'string') return null
    const textDigest = createHash('sha256').update(hit.text.trim()).digest('hex')
    const lineage = hit.runtimeSources, dependencyIds = lineage?.sourceEventIds ?? [eventId]
    return makePage('hippocampus-owner', '原海马体', hit.text, at, () => {
      if (!hippocampusCurrent() || dependencyIds.some(id => recalledConvEvents.has(id)) || forgotten(...dependencyIds)) return false
      const row = db().prepare('SELECT text,at FROM events WHERE scope=? AND uid=? AND event_id=?').get(`private:${owner}`, owner, hit.eventId)
      if (row?.at !== at || row.text !== hit.text) return false
      const key = memoryKey({ source: 'hippocampus', scope: `private:${owner}`, uid: owner, sourceRecordId: hit.eventId })
      const saved = db().prepare('SELECT value FROM meta WHERE key=?').get(`memstate:${key}`)
      if (saved) {
        const state = JSON.parse(saved.value)
        if (validateMemoryState(state).length || state.sourceValidity !== 'current') return false
      }
      if (lineage) {
        const raw = db().prepare('SELECT value FROM meta WHERE key=?').get('shadow-runtime:private:' + owner + ':' + hit.eventId)?.value
        return raw === JSON.stringify(lineage) && lineage.members.every(member => verifyRuntimeSceneInbound({ db: db(), owner, account, ...member }))
      }
      return verifyRuntimeSceneInbound({ db: db(), owner, account, eventId, at, textDigest })
    }, eventId, dependencyIds)
  }
  const canSearchPortable = typeof pm?.findRuntimeExchanges === 'function'
  const note = wantsLater
    ? '## 可选的后续核对\n有需要就先用 context_find 找到同一件旧事，再用 timeline_later 看这个候选的后续。区分做过观察、留下观点和已确认完成；没有后续证据就直说。'
    : '## 可选的旧事核对\n先用已有近话接话；对方明确问到的事实确实缺失，才用 context_find 定关键词或日期，再用 context_open 打开候选。只查已授权的这段私聊；有明确日期就限定日期，当前更正优先，不猜，不把候选当事实。'
  if (wantsLater) moduleTrace.timeline = 'unavailable'
  const portablePage = row => {
    const { check, ids } = portableProof([row], row.generation, true)
    return makePage('portable-owner', '原事件记忆', row.text, row.at, check, row.eventId, ids)
  }
  const chooseHit = (candidates, now, queryKind) =>
    selectMemoryInjection({ candidates, queryKind, now, policy: cfg.hippocampusShadow.injection || {} }).selected
  if (automaticArchive) {
    // The old topical memory entry is advisory, never a tool request or an extra reply.
    const query = attention?.query || lookupText.trim().slice(0, 120)
    const related = body => !attention || attention.accepts(body, nearSpeech)
    const prior = new Set(excluded)
    try {
      const matches = canSearchPortable && pm.findRuntimeExchanges({ uid: owner, query, start: 1, end: frame.eventAt, excludeEventIds: excluded })
      if (Array.isArray(matches)) for (const row of relatedExchanges(attention, matches.filter(row =>
        row.tenant === owner && row.scope === 'private:' + owner && !prior.has(row.eventId)), nearSpeech)) {
        const page = portablePage(row)
        if (page) { autoPages.push(page); prior.add(row.eventId); break }
      }
    } catch { moduleTrace.eventMemory = 'unavailable' }
    try {
      if ((!attention || !autoPages.length) && archiveOpen && hippocampusCurrent()) {
        const now = Date.now()
        const hits = recallHippocampus({ dbPath, ownerUid: owner, query, limit: 5, now, runtimeWindow: { start: 1,
          end: frame.eventAt, excludeEventIds: [...prior].map(id => 'qq:' + id + ':in') } })
        const candidates = (hits ?? []).filter(row => related(row.text) && !prior.has(row.eventId.replace(/^qq:|:in$/g, '')) && row.matched?.some(term => term.length >= 2))
        const hit = chooseHit(candidates, now, 'ordinary')
        const page = hit && hippocampusPage(hit, hit.at)
        if (page) autoPages.push(page)
      }
    } catch { moduleTrace.hippocampus = 'unavailable' }
  } else if ((canSearchPortable || archiveOpen) && offer(note, wantsLater ? evidenceSchemas.later : evidenceSchemas.memory, 2)) {
    if (canSearchPortable) moduleTrace.eventMemory = 'available'
    if (archiveOpen) moduleTrace.hippocampus = 'available'
    if (wantsLater) moduleTrace.timeline = 'available'
    const later = wantsLater ? (page, signal) => {
      if (signal.aborted || !permit.current()) return { scopeKey: frame.scopeKey, status: 'revoked' }
      const read = () => laterForEvent({ eventId: page.eventId, afterAt: page.at,
        runtime: { ownerUid: owner, beforeAt: frame.eventAt, store: EXPERIENCE_STORE } })
      const follow = read()
      if (!follow.ok) return { scopeKey: frame.scopeKey, status: 'unavailable' }
      if (!follow.items.length) return { scopeKey: frame.scopeKey, status: 'no_evidence' }
      const proof = JSON.stringify(follow.items)
      const text = follow.items.map(item => `${item.when}｜${item.kind}：${item.text}`).join('\n')
      const ref = pin('timeline-later', proof, () => {
        const current = read()
        return current.ok && JSON.stringify(current.items) === proof
      }, page.eventId)
      return { scopeKey: frame.scopeKey, status: 'ok', kind: 'verified_excerpt', excerpt: text.slice(0, 360),
        truncated: text.length > 360, refs: [page.ref, ref] }
    } : undefined
    source = createBoundedEvidenceSource(frame, ({ query, start, end }, signal) => {
      if (signal.aborted || !permit.current()) return null
      const pages = [], skip = new Set(excluded)
      let searched = false
      if (canSearchPortable) {
        try {
          const rows = pm.findRuntimeExchanges({ uid: owner, query, start, end, excludeEventIds: excluded })
          if (Array.isArray(rows)) {
            searched = true
            for (const row of rows.slice(0, 2)) {
              if (!/^-?[1-9][0-9]{0,19}$/.test(row.eventId) || skip.has(row.eventId) || row.tenant !== owner || row.scope !== `private:${owner}` ||
                  !Number.isSafeInteger(row.at) || row.at < start || row.at >= end) continue
              const page = portablePage(row)
              if (page) { pages.push(page); skip.add(row.eventId) }
            }
          }
        } catch {}
      }
      if (archiveOpen && !signal.aborted) {
        try {
          if (hippocampusCurrent()) {
            const now = Date.now()
            const candidates = recallHippocampus({ dbPath, ownerUid: owner, query, limit: 5, now, explicitHistory: true,
              runtimeWindow: { start, end, excludeEventIds: [...skip].map(id => `qq:${id}:in`) } })
            if (Array.isArray(candidates)) {
              searched = true
              const remaining = candidates.filter(row => row.at >= start && row.at < end && !skip.has(row.eventId.replace(/^qq:|:in$/g, '')))
              while (remaining.length && pages.length < 3) {
                const hit = chooseHit(remaining, now, 'explicit_history')
                const index = remaining.indexOf(hit)
                if (index < 0) break
                remaining.splice(index, 1)
                const page = hippocampusPage(hit, hit.at)
                if (page) pages.push(page)
              }
            }
          }
        } catch {}
      }
      return searched ? pages : null
    }, { later })
  } else if (wantsLater) {
    // An unopened reader is not an empty search. Do not inject an old
    // excerpt as a substitute for the requested follow-up check.
    laterUnavailable = true
  } else {
    // Preserve the original one-call archive path when a continuation cannot fit.
    try {
      const old = pm?.readRuntimeReference?.({ uid: owner, query, before: frame.eventAt, excludeEventIds: excluded })
      if (old?.scope === `private:${owner}` && old.sources?.length &&
          old.sources.every(item => Number.isSafeInteger(item.at) && item.at > 0 && item.at < frame.eventAt)) {
        const { check, ids } = portableProof(old.sources, old.generation)
        const page = makePage('portable-owner', '原事件记忆', old.text, Math.max(...old.sources.map(item => item.at)),
          check, undefined, ids)
        if (page) { injectPage(page); excluded.push(...old.sources.map(item => item.eventId)) }
        else moduleTrace.eventMemory = 'filtered'
      }
    } catch { moduleTrace.eventMemory = 'unavailable' }
    try {
      if (archiveOpen) {
        const now = Date.now()
        const candidates = recallHippocampus({ dbPath, ownerUid: owner, query, limit: 5, now, explicitHistory: true })
          .filter(row => row.at < frame.eventAt && !excluded.includes(row.eventId.replace(/^qq:|:in$/g, '')))
        const hit = chooseHit(candidates, now, 'explicit_history')
        if (hit) injectPage(hippocampusPage(hit, hit.at))
      }
    } catch { moduleTrace.hippocampus = 'unavailable' }
  }
  return { autoPages, source, laterUnavailable }
}

export function recallIntent(fullText, query, attention) {
  // A nudge to keep talking isn't a request to look up old evidence.
  const quotedSpeech = /「[^」]*(?:」|$)|『[^』]*(?:』|$)|“[^”]*(?:”|$)|"[^"]*(?:"|$)/gu
  const lookupText = query.replace(quotedSpeech, ' ')
  const historyCue = /以前|上次|之前|旧事|旧记录|聊天记录|那件事|曾经|那版|昨天|前天|上周|20\d{2}-\d{2}-\d{2}|\d{1,2}月\d{1,2}日/u
  const followUp = /后来|后续/u.test(lookupText)
  const noFollowUpLookup = followUp && /(?:不要|别|不用|不必|不是让你)\s*(?:再\s*)?(?:查|核对|翻|找|提)\s*(?:后续|后来|旧|记忆|[了啦啊呀 ]*(?:[，,。！？!?；;\n]|$))/u.test(fullText.replace(quotedSpeech, ' '))
  const wantsLater = !attention?.blocked && followUp && !noFollowUpLookup && (
    /(?:查|核对|翻|找)(?![过了到])[^。！？!?；;]{0,24}(?:后续|后来|(?:本次|这次|这段|当前)私聊)/u.test(lookupText) ||
    (historyCue.test(lookupText) || /后续记录/u.test(lookupText)) &&
      /有没有后续|(?:后来|后续)[^。！？!?；;]{0,24}(?:怎么|咋|哪|了没|没有|[吗么])|后续(?:记录|结果|进展)[^。！？!?；;]{0,24}[？?]/u.test(lookupText))
  // For ordinary recall, require a request or a factual question, not a date/topic alone.
  const wantsRecall = !attention?.blocked && !noFollowUpLookup && (wantsLater || (lookupText.match(/[^。！？!?；;\n]+[？?]?/gu) ?? []).some(sentence => {
    const clauses = sentence.split(/[，,]/u).map(part => part.trim())
    if (clauses.some(part => historyCue.test(part) && /^(?:(?:你|请|帮我|替我|麻烦|能不能|可不可以)\s*){0,3}(?:核对|(?:查|翻|找)(?:一下|一眼|查|翻|找|(?=\s*(?:旧|之前|上次|聊天记录))))/u.test(part))) return true
    const question = clauses.at(-1)
    if (!/(?:[？?]|吗|么|来着[啊呀]?)$/u.test(question)) return false
    if (/^(?:你)?(?:还记得|记不记得|记得不记得|记得)/u.test(question)) return true
    const asksFact = /什么|啥|哪(?:里|儿|边|个|条|句|段|天|次|年|月|一)|几(?:个|号|天|点|次|年)|多少|多久|怎么(?:说|定|选|约|写|改|做|安排)/u.test(question)
    const pastTopic = historyCue.test(question) || (historyCue.test(sentence) &&
      !/^(?:(?:你|我|我们|咱们)\s*)?(?:现在|这会儿|今天|明天|下次)/u.test(question))
    return asksFact && (pastTopic || /^我(?:平时|通常|最|常|总|喜欢|爱|偏好)/u.test(question) && isPreferenceQuery(question))
  }))
  return { lookupText, followUp, wantsLater, wantsRecall }
}
