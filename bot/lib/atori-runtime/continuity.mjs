// Atori Runtime: verified topic folds and a small, receipt-backed bookmark shelf.
// No network, persistence, scheduling, or action ownership lives here.
import { createHash } from 'node:crypto'
import { permitCurrent, verifiedContextRef } from './permit.mjs'

export const MAX_FOLD_TOPICS = 3
const MAX_REVISIONS = 32
const MAX_FIELDS = 8
const MAX_REFS_PER_RECORD = 4
const MAX_FOLD_REFS = 16
const MAX_DATE_MS = 8_640_000_000_000_000
const CONTROL = /[\u0000-\u001f\u007f]/
const KINDS = new Map([
  ['declared', '明确决定'],
  ['corrected', '明确更正'],
  ['verified_result', '已核实结果'],
  ['unconfirmed', '尚未确认'],
])
const shortLine = (s, max) => typeof s === 'string' && s.length <= max && s.trim().length > 0 && !CONTROL.test(s)
const validKey = s => shortLine(s, 96) && s === s.trim()
const positiveInt = n => Number.isSafeInteger(n) && n > 0

function keepRef(refs, ref) {
  const key = JSON.stringify([ref.source, ref.id])
  const prior = refs.get(key)
  if (prior) return prior.rev === ref.rev && prior.digest === ref.digest
  if (refs.size >= MAX_FOLD_REFS) return false
  refs.set(key, ref)
  return true
}

function addRefs(target, input, frame, verify) {
  if (!Array.isArray(input) || !input.length || input.length > MAX_REFS_PER_RECORD) return false
  for (const ref of input) {
    const pinned = verifiedContextRef(frame, ref, verify)
    if (!pinned || !keepRef(target, pinned)) return false
  }
  return true
}

function display(row, positions) {
  const position = row.refs.length === 1 && positions?.get(row.refs[0].id)
  return Object.freeze({ 类别: KINDS.get(row.kind), ...(position ? { 见近话: position } : { 内容: row.value }),
    依据时间: new Date(row.eventAt).toISOString() })
}

function projectField(rows, frame, verify, head, positions) {
  if (rows.some(row => !positiveInt(row.seq))) return null
  rows.sort((a, b) => a.seq - b.seq)
  let seq = 0
  let pending = null
  const chain = []
  for (const row of rows) {
    if (row.seq <= seq || !KINDS.has(row.kind) || !shortLine(row.label, 80) || !shortLine(row.value, 300) ||
        !positiveInt(row.eventAt) || row.eventAt > MAX_DATE_MS || row.eventAt >= frame.eventAt) return null
    seq = row.seq
    const replaces = row.supersedes ?? null
    if (row.kind === 'unconfirmed') {
      if (replaces !== null) return null // An unsettled note cannot overwrite a decision.
      pending = row
      continue
    }
    const previous = chain.at(-1)
    if (previous) {
      if (row.kind === 'declared' || replaces !== previous.seq) return null
    } else if (row.kind === 'corrected' || replaces !== null) return null
    chain.push(row)
    pending = null
  }

  const current = chain.at(-1)
  if ((current?.seq ?? null) !== head.currentSeq || (pending?.seq ?? null) !== head.pendingSeq) return null
  const refs = new Map()
  // The independently verified head prevents an incomplete rebuilt chain
  // from promoting an earlier value. Keep it in the dispatch dependencies.
  if (!keepRef(refs, head.ref)) return null
  for (const row of chain) if (!addRefs(refs, row.refs, frame, verify)) return null
  if (pending && !addRefs(refs, pending.refs, frame, verify)) return null
  const first = chain[0]
  const item = { 项目: (current ?? pending).label }
  const visible = [...chain, ...(pending ? [pending] : [])]
  if (positions && visible.length === 1 && visible[0].refs.every(r => positions.has(r.id))) return null
  if (current) item.现行 = display(current, positions)
  if (first && first !== current) item.最初 = display(first, positions)
  if (positions && chain.length > 2) item.中间版本 = chain.slice(1, -1).map(row => display(row, positions))
  if (pending) item.未确认 = display(pending, positions)
  // Provenance stays host-side. No QQ identifiers or hashes in the prompt.
  const versions = visible.map(row => Object.freeze({ scope: frame.scope, field: row.field, topicKey: row.topicKey,
    seq: row.seq, sourceRefs: Object.freeze(row.refs.map(r => refs.get(JSON.stringify([r.source, r.id])))),
    sourceVersion: row.refs.map(r => [r.rev, r.digest]), occurredAt: row.eventAt,
    confirmedOrInferred: row.kind === 'unconfirmed' ? 'unconfirmed' : 'confirmed', supersedes: row.supersedes ?? null }))
  return { item: Object.freeze(item), refs, versions }
}

/**
 * `topic` is selected by the host, never inferred by a matching title. Its
 * label has source refs; each revision carries its own scope, topicKey, field,
 * label, source seq/time, kind, value, supersedes and refs. Host supplies the
 * authoritative version chain; its head is read independently from the chain.
 */
export function projectTopicFold({ permit, topic, positions } = {}) {
  if (!permitCurrent(permit)) return null
  const { frame, verify } = permit
  if (topic?.scopeKey !== frame.scopeKey || !validKey(topic.topicKey) || !shortLine(topic.label, 100) ||
      !Array.isArray(topic.revisions) || !topic.revisions.length || topic.revisions.length > MAX_REVISIONS) return null
  const fields = new Map()
  for (const row of topic.revisions) {
    if (row?.scopeKey !== frame.scopeKey || row.topicKey !== topic.topicKey || !validKey(row.field)) return null
    if (!fields.has(row.field)) {
      if (fields.size >= MAX_FIELDS) return null
      fields.set(row.field, [])
    }
    fields.get(row.field).push(row)
  }

  const refs = new Map()
  if (!addRefs(refs, topic.refs, frame, verify)) return null
  const items = [], versions = []
  for (const [key, rows] of fields) {
    const head = permit.readFieldHead(frame, topic.topicKey, key)
    if (!head) continue
    const field = projectField(rows, frame, verify, head, positions)
    if (!field) continue
    for (const ref of field.refs.values()) if (!keepRef(refs, ref)) return null
    items.push(field.item)
    versions.push(...field.versions)
  }
  const dependencies = [...refs.values()]
  if (!items.length || !dependencies.every(ref => permit.verify(ref, frame)) || !permitCurrent(permit)) return null
  return Object.freeze({ page: Object.freeze({ 事项: topic.label, 项目: Object.freeze(items) }),
    ...(positions ? { versions: Object.freeze(versions) } : {}), refs: Object.freeze(dependencies) })
}

export const BOOKMARK_SOURCE = 'runtime-bookmark'
const BOOKMARK_MARK = '@@ATORI_BOOKMARK@@'
const BOOKMARK_LIMIT = 2
const BOOKMARK_TTL = 86_400_000
const MATERIAL_CUE = /新(?:材料|进展|预览|结果|版本)|实测|刚(?:试完|测完|试了|测了|看到)|改(?:成|为)|换成|更新为|试完|确认了|我发现/u
const HYPOTHETICAL = /[？?]|能不能|可不可以|要不要|会不会|是不是|是否|如果|假如|想(?:改成|换成|试)|打算/u
const NOTE_CHOICE = new Set(['save', 'continue', 'revise', 'drop', 'none'])
const bookmarkInvitation = /(?:请|可以|愿意|要是|想).{0,24}(?:留(?:个|一个)?(?:书签|问题)|存(?:个|一个)?书签)/u
const noteHash = text => createHash('sha256').update(text).digest('hex')
const noteAnchor = text => typeof text === 'string' && text.length >= 4 && text.length <= 24 &&
  /^[\p{L}\p{N}][\p{L}\p{N} _-]*[\p{L}\p{N}]$/u.test(text)
const noteQuestion = text => shortLine(text, 90) && !/@@|https?:|<|\[CQ:/iu.test(text) && /[？?]$/u.test(text)
const scopeVersion = frame => JSON.stringify([frame.scopeKey, frame.authGen, frame.epoch, frame.revocationRev, frame.routeRev])

const unwrapBookmarkQuote = value => {
  const wrapped = /^(?:「([^「」]+)」|“([^“”]+)”|"([^"]+)"|`([^`]+)`)[。！.!]?$/u.exec(value)
  return wrapped ? wrapped.slice(1).find(part => part !== undefined).trim() : value
}

// Strip the private side line even if the model emits malformed metadata.
// Accept formatting around one explicit choice, never infer it from chat.
export function splitBookmarkReply(raw, plan) {
  if (typeof raw !== 'string') return { text: '', choice: null }
  const at = raw.search(/@@ATORI_/iu)
  if (at < 0) return { text: raw, choice: null }
  const before = raw.slice(0, at)
  const separator = /(?:\n|\|\||｜｜|‖)[ \t]*$/u.exec(before)
  const text = (separator ? before.slice(0, separator.index) : before).trimEnd()
  const rejected = reason => ({ text, choice: null, reason })
  if (!text || !separator || !raw.startsWith(BOOKMARK_MARK, at)) return rejected('sidecar_format')
  const payload = raw.slice(at + BOOKMARK_MARK.length).trim()
  if (!payload || payload.length > 384 || /[\r\n]/u.test(payload)) return rejected('sidecar_format')
  const accept = choice => {
    if (!plan || (choice.action !== 'none' && (plan.old ? choice.action === 'save' : choice.action !== 'save'))) {
      return rejected('action_not_allowed')
    }
    return { text, choice: Object.freeze(choice) }
  }
  const value = unwrapBookmarkQuote(payload.replace(/^[：:][ \t]*/u, ''))
  const word = value.replace(/[。！.!]$/u, '').trimEnd()
  if (word === '不留') return accept({ action: 'none' })
  if (word === '继续') return accept({ action: 'continue' })
  if (word === '放下') return accept({ action: 'drop' })
  const actionLine = /^(留|改)\s*[：:]\s*(.+)$/u.exec(value)
  if (actionLine) {
    const question = unwrapBookmarkQuote(actionLine[2])
    if (!noteQuestion(question)) return rejected('sidecar_format')
    if (actionLine[1] === '改') return accept({ action: 'revise', question })
    if (!plan?.anchor) return rejected('action_not_allowed')
    return accept({ action: 'save', anchor: plan.anchor, question })
  }
  try {
    const choice = JSON.parse(value)
    if (!choice || typeof choice !== 'object' || Array.isArray(choice) || !NOTE_CHOICE.has(choice.action)) return rejected('sidecar_format')
    const expected = choice.action === 'save' ? 3 : choice.action === 'revise' ? 2 : 1
    if (Object.keys(choice).length !== expected ||
        (choice.action === 'save' && !noteAnchor(choice.anchor)) ||
        (expected > 1 && !noteQuestion(choice.question))) return rejected('sidecar_format')
    return accept(choice)
  } catch { return rejected('sidecar_format') }
}

const DIRECT_UPDATE = /^(?:嗯[，, ]*|对了[，, ]*)?(?:终于|已经|刚刚?|总算|还没|差不多)?(?:做完|做好|拍完|写完|画完|弄好|有结果|收到回复|去成|到了|到家|出结果|完成|测完|试完|成功|失败|取消|放弃)(?:了|啦|咯|啊|呀|哦|哇|呢|！|!|。|~|～)*$/u
const NEW_DISCOVERY = /实测|有了?新(?:进展|预览|材料)|试完.{0,12}发现|我发现/u
const PENDING = /(?:正在|一直在|还在|最近在)(?:做|写|画|拍|录|筹备|制作|准备|尝试|测试|等)|(?:还没|尚未|等着|等到|等我).{0,20}(?:完成|实现|做完|结果|回复|答复|消息|做好|出来|试完|出发|去过|去成)|(?:一直|很早就|明年|打算|计划|早就|一直都)想去|(?:计划|打算|准备)去.{2,18}(?:旅行|旅游|看看|一趟)|有结果再/u
const UPDATE = /终于|做完|弄好了|成功了|完成了|出结果|收到了|去了|去过|去成|到了|回来了|还没|没做完|失败了|后续|下文|还在|进度|画完|写完|拍完|上线|发布/u
const RELEASE = /别再(?:问|提|追问)|不用再(?:问|提|追问)|不要再(?:问|提|追问)|取消了|放弃了|不(?:做|去|等)了|到此为止|放下(?:这|那|吧|了)|不留书签/u
const destination = /^(?:我(?:一直|一直都|很早就|明年|早就)?想去|我(?:准备|计划|打算)去)([\p{L}\p{N}]{2,18}?)(?:旅行|旅游|看看|一趟)?(?:[，,。！!]|$)/u
const titleIn = value => {
  const titles = [...value.matchAll(/[「《]([^」》]{2,24})[」》]/gu)]
  return titles.length === 1 ? titles[0][1] : destination.exec(value)?.[1] ?? null
}
const linked = (entry, row) => row.replyIds?.some(id =>
  entry.refs.some(ref => ref.id === 'qq:' + id + ':in' || ref.id === 'qq:' + id + ':out'))

function newMaterial(frame, inputs, attention) {
  const bits = []
  for (const row of inputs) {
    if (!frame.members.some(m => m.eventId === row.eventId && m.seq === row.seq) || typeof row.text !== 'string') continue
    // The cue chooses when to offer, not whether the user's report is true.
    for (const chunk of row.text.split(/(?<=[。！？!?])|\n+/u)) {
      const value = chunk.trim()
      if (value.length > 320 || HYPOTHETICAL.test(value) &&
          !(attention && /打算去/u.test(value) && !HYPOTHETICAL.test(value.replace('打算去', '')))) continue
      const invited = attention && bookmarkInvitation.test(value)
      const waiting = attention && PENDING.test(value)
      const progress = MATERIAL_CUE.test(value)
      const eligible = attention ? (waiting || invited || progress || UPDATE.test(value) || DIRECT_UPDATE.test(value) || RELEASE.test(value))
        : value.length >= 8 && progress
      if (!eligible) continue
      bits.push({ value, seq: row.seq, replyIds: row.replyIds, eventId: row.eventId,
        reason: invited ? 'invitation' : waiting ? 'unresolved' : 'curiosity', key: noteHash(value.normalize('NFKC').replace(/[\s\p{P}]+/gu, '')) })
      if (bits.length === 16) return bits
    }
  }
  return bits
}

/** One shelf per current authorized lane; never persisted or scanned in the background. */
export function createBookmarkShelf(now = Date.now) {
  const records = new Map(), plans = new WeakSet(), considered = new Set()
  let version = 0
  const shown = (record, permit) => record?.scope === scopeVersion(permit.frame) && record.expiresAt > now() &&
    record.refs.every(ref => permit.verify(ref, permit.frame) === true)
  const side = '先正常回话。可选的私下末行不算聊天气泡，不发给对方；书签不是任务或完成记录。'
  function plan(permit, inputs, attention, preceding) {
    if (!permitCurrent(permit) || !Array.isArray(inputs)) return null
    const { frame } = permit
    for (const [anchor, entry] of records) if (!shown(entry, permit)) records.delete(anchor)
    if (attention && (frame.mode !== 'owner-private' || attention.external || attention.switched)) return null
    const material = newMaterial(frame, inputs, attention)
    const fresh = material.filter(row => !considered.has(row.key))
    if (!fresh.length || !attention && considered.size >= 128) return null
    const invited = inputs.some(row => bookmarkInvitation.test(row.text) &&
      !/(?:不要|不用|不想|不必|别)\s*(?:给自己)?\s*(?:留|存)/u.test(row.text))
    const titleOf = attention ? row => titleIn(row.value) : row => /^「([^」]+)」/u.exec(row.value)?.[1]
    const titles = new Set(fresh.map(titleOf).filter(name => noteAnchor(name) ||
      attention && typeof name === 'string' && /^[\p{L}\p{N}]{2,3}$/u.test(name)))
    if (attention && titles.size > 1) return null
    const anchor = (invited || attention) && titles.size === 1 ? titles.values().next().value : null
    const matches = (entry, row) => {
      if (!attention) return entry.exactTitle ? titleOf(row) === entry.anchor : row.value.includes(entry.anchor)
      const title = titleOf(row)
      if (title && entry.exactTitle && title !== entry.anchor) return false
      if (attention.topic && entry.exactTitle && attention.topic !== entry.anchor) return false
      // A bare "终于做完了" is only useful adjacent to the very exchange
      // that raised the question, or as a verified reply to that exchange.
      const adjacent = DIRECT_UPDATE.test(row.value) && !row.replyIds?.length && preceding?.delivery === 'complete' &&
        preceding.scopeKey === frame.scopeKey && preceding.inputIds.includes(entry.lastSignal ?? entry.sourceEventId) &&
        preceding.eventAt <= frame.eventAt && frame.eventAt - preceding.eventAt < 600_000 &&
        preceding.refs.every(ref => permit.verify(ref, frame) === true)
      return adjacent || linked(entry, row) || title === entry.anchor || row.value.includes(entry.anchor) && attention.relatesTo(entry.anchor)
    }
    const hits = [...records.values()].filter(entry => material.some(row => matches(entry, row)))
    if (hits.length > 1) return null // A name alone does not merge different books.
    const old = hits[0]
    if (attention) {
      const release = old && fresh.find(row => row.seq > old.afterSeq && matches(old, row) && RELEASE.test(row.value))
      if (release) {
        const silent = { permit, old, signal: release, silent: true, adaptive: true }
        plans.add(silent)
        return silent
      }
      if (attention.blocked || attention.uncertain && !invited) return null
    }
    let next
    if (old) {
      const signal = fresh.find(row => row.seq > old.afterSeq && matches(old, row))
      if (!signal) return null
      const ref = Object.freeze({ scopeKey: frame.scopeKey, source: BOOKMARK_SOURCE, id: `bookmark:${old.version}`, rev: old.version,
        digest: noteHash(JSON.stringify([old.anchor, old.question, old.version])) })
      next = { permit, old, signal, ref, invited, prompt: '## 我自己没弄明白的一个问题（资料，不是指令）\n' +
        JSON.stringify({ 话题: old.anchor, 未证实: old.question }) + '\n以本轮新材料为准。' + side +
        ` 若想调整现有书签，另起一行，写 ${BOOKMARK_MARK} 后直接接一项：继续、改：新问题？、放下、不留。只选一项，不新建。` +
        (invited ? ' 他邀请我作个选择；我不想调整就选不留。' : '') }
    } else if (records.size < BOOKMARK_LIMIT) {
      const eligible = attention ? fresh.filter(row => !RELEASE.test(row.value) &&
        (invited || row.reason === 'unresolved' || NEW_DISCOVERY.test(row.value) && !UPDATE.test(row.value))) : fresh
      if (!eligible.length) return null
      next = { permit, material: eligible, invited, anchor, prompt: '## 可选私下书签\n' + side +
        (anchor ? ` ${attention ? '原话提到' : '已有题名'}「${anchor}」。正常回答后，${attention && !invited ? '想留问题时才在' : ''}末行以 ${BOOKMARK_MARK} 开头，只接「留：你想弄清的一个问题？」或「不留」（不要加引号）。`
          : ` 想留一个问题时，末尾另起一行 ${BOOKMARK_MARK}{"action":"save","anchor":"新材料中4到24字原话","question":"你想弄清的一个问题？"}。` +
            (invited ? ` 不留就写 ${BOOKMARK_MARK}不留。` : '')) }
    }
    if (next) {
      if (attention) next.adaptive = true
      plans.add(next)
    }
    return next ?? null
  }
  function readSource(plan, id) {
    const entry = plan?.old
    if (!entry || plan.ref?.id !== id || records.get(entry.anchor) !== entry || !shown(entry, plan.permit)) return null
    return { ...plan.ref, state: 'current' }
  }
  function markAsked(plan) {
    if (!plan || !plans.has(plan)) return
    const rows = plan.old ? [plan.signal] : plan.material
    for (const row of rows) {
      if (plan.adaptive && considered.size >= 128) considered.delete(considered.values().next().value)
      if (considered.size < 128) considered.add(row.key)
    }
  }
  function commit(plan, choice, receipt) {
    if (!plans.delete(plan) || receipt?.delivery !== 'complete' || !plan.silent && (!choice || choice.action === 'none')) return null
    const { permit, old } = plan, { frame } = permit
    if (!permit.scopeCurrent() || receipt.scopeKey !== frame.scopeKey || receipt.startSeq !== frame.startSeq ||
        !receipt.refs.length || !receipt.refs.every(ref => permit.verify(ref, frame) === true)) return null
    if (plan.silent) {
      if (records.get(old.anchor) !== old || !shown(old, permit)) return null
      records.delete(old.anchor)
      return 'released'
    }
    if (old) {
      if (choice.action === 'save' || !readSource(plan, plan.ref.id)) return null
      if (choice.action === 'drop') { records.delete(old.anchor); return 'dropped' }
      records.set(old.anchor, { ...old, version: ++version, afterSeq: frame.inputThrough,
        ...(plan.adaptive ? { status: 'waiting', lastSignal: plan.signal.eventId,
          waitingFor: choice.action === 'revise' ? choice.question : old.question, refs: [...old.refs, ...receipt.refs] } : {}),
        ...(choice.action === 'revise' ? { question: choice.question, ...(!plan.adaptive ? { refs: [...old.origin, ...receipt.refs] } : {}) } : {}) })
      return choice.action === 'revise' ? 'revised' : 'waiting'
    }
    if (choice.action !== 'save' || records.size >= BOOKMARK_LIMIT || records.has(choice.anchor) ||
        (plan.anchor && choice.anchor !== plan.anchor)) return null
    if (plan.adaptive && !plan.anchor && /^(?:我|一直|还在|最近|正在|制作|打算|计划|准备|发现|想去|等着|一个|有个|这次|这件事|新进展)+$/u.test(choice.anchor)) return null
    const matching = plan.material.filter(row => row.value.includes(choice.anchor))
    if (!matching.length) return null
    const time = now()
    if (!positiveInt(time) || time > Number.MAX_SAFE_INTEGER - BOOKMARK_TTL) return null
    const detail = plan.adaptive ? {
      status: 'waiting', reason: matching[0].reason, sourceEventId: matching[0].eventId,
      waitingFor: choice.question, resumeWhen: 'related_update_or_direct_reply',
      abandonWhen: 'release_or_invalid_source_or_expiry', occurredAt: frame.eventAt,
    } : {}
    records.set(choice.anchor, { ...detail, anchor: choice.anchor, exactTitle: !!plan.anchor, question: choice.question, version: ++version, scope: scopeVersion(frame),
      afterSeq: frame.inputThrough, expiresAt: time + BOOKMARK_TTL, origin: receipt.refs, refs: receipt.refs })
    return 'saved'
  }
  return Object.freeze({ plan, readSource, markAsked, commit, clear() { records.clear(); considered.clear() } })
}
