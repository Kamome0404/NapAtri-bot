// Atori Runtime 08: two read-only tools over a trusted, bounded host source.
// Only `value` goes to the model. `refs` are private dispatch dependencies.
import { randomUUID } from 'node:crypto'
import { DAY, parseExplicitTimeCue } from '../memory-time-cue.mjs'
import { parseQqRefId } from './context-validity.mjs'
import { permitCurrent, verifiedContextRef } from './permit.mjs'

const MAX_ARGUMENT_BYTES = 1024
const MAX_CANDIDATES = 3
const MAX_DISTINCT_SEARCHES = 2 // Bounds handle storage; 09 owns the total turn budget.
const MAX_CANDIDATE_REFS = 4
const MAX_OPEN_REFS = 8
const READ_TIMEOUT_MS = 4_000
const HANDLE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const CONTROL = /[\u0000-\u001f\u007f]/u
const COVERAGE = new Set(['bounded', 'indexed_interval'])
const SOURCE_FAILURES = new Set(['ambiguous', 'unavailable', 'revoked', 'timeout'])
const EXCERPT_KINDS = new Set(['quote', 'verified_excerpt'])

function tool(name, description, properties, required) {
  for (const property of Object.values(properties)) Object.freeze(property)
  return Object.freeze({ type: 'function', function: Object.freeze({ name, description,
    parameters: Object.freeze({ type: 'object', properties: Object.freeze(properties),
      required: Object.freeze(required), additionalProperties: false }) }) })
}

export const schemas = Object.freeze([
  tool('context_find', '需要核对旧事时才查，一次只调用一个工具。结果仅是候选；需要正文时，下一步只打开一个候选。',
    { query: { type: 'string', minLength: 2, maxLength: 120, description: '想查的关键词；若只按日期查可省略' },
      timeHint: { type: 'string', minLength: 1, maxLength: 40, description: '上海时间：今天、昨天、前天、YYYY-MM-DD 或明确的 YYYY年M月D日；YYYY-MM-DD..YYYY-MM-DD 含首尾，最多31天' } }, []),
  tool('context_open', '只打开本轮查到的一个候选，不要同时打开多条。用候选给出的 ref，内容仅作参考。',
    { ref: { type: 'string', minLength: 36, maxLength: 36 } }, ['ref']),
])

export const qzonePostTool = tool('qzone_post',
  '只有真的想发一条QQ空间时才调用。这条会直接发布，不能撤回；不调用就是不发。一次只发一条，内容用她自己的话，6到300字。',
  { content: { type: 'string', minLength: 6, maxLength: 300, description: '想发到QQ空间的正文；一两句就够，不要写标题、日期、括号说明或“已发布”' } }, ['content'])

export const actionSchemas = Object.freeze([qzonePostTool])

// Fixed tool sets keep ordinary R1 unchanged and never offer an unwired reader.
export const evidenceSchemas = Object.freeze({
  memory: schemas,
  emotion: Object.freeze([tool('emotion_snapshot', '需要时看自己已有记录的情绪倾向，不判断主人的心情；只读，不必调用。', {}, [])]),
  later: Object.freeze([schemas[0], tool('timeline_later', '按本轮 context_find 返回的 ref 查看同一件事的后续。只读一个候选；原想法、复盘和实际结果不能混为一谈。',
    { ref: { type: 'string', minLength: 36, maxLength: 36 } }, ['ref'])]),
})
export function schemasForEvidence(source) {
  if (typeof source?.find === 'function' && typeof source.later === 'function') return evidenceSchemas.later
  if (typeof source?.find === 'function' && typeof source.open === 'function') return schemas
  if (typeof source?.emotion === 'function') return evidenceSchemas.emotion
  return undefined
}

const short = (text, max) => typeof text === 'string' && text.length <= max && text.trim().length > 0
const line = (text, max) => short(text, max) && !CONTROL.test(text)
const refKey = ref => JSON.stringify([ref.source, ref.id])
const sameVersion = (a, b) => a.rev === b.rev && a.digest === b.digest
const resultOf = (value, refs = []) => Object.freeze({ value: Object.freeze(value), refs: Object.freeze(refs) })
const outcome = status => resultOf({ status })

function shanghaiDay(date) {
  const cn = /^(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日$/u.exec(date)
  if (cn) date = `${cn[1]}-${cn[2].padStart(2, '0')}-${cn[3].padStart(2, '0')}`
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(date)) return null
  const start = Date.parse(`${date}T00:00:00+08:00`)
  return Number.isFinite(start) && new Date(start + 8 * 3600000).toISOString().slice(0, 10) === date ? start : null
}

function evidenceRange(hint, before) {
  if (/^(?:今天|今日|昨天|昨日|前天|前日)$/.test(hint)) return parseExplicitTimeCue(hint, before)
  const days = hint.split(/\s*\.\.\s*/)
  if (days.length > 2) return null
  const start = shanghaiDay(days[0]), last = shanghaiDay(days.at(-1))
  if (start === null || last === null || last < start || last - start >= 31 * DAY) return null
  return { start, end: last + DAY }
}

// Search the host's authorized reader only after a tool call. Retain at most
// the two searches' candidates; context_open cannot read a naked event ID.
export function createBoundedEvidenceSource(frame, search, { later } = {}) {
  const snapshots = new Map()
  const empty = { scopeKey: frame.scopeKey, coverage: 'bounded', status: 'no_evidence', items: [] }
  const denied = { scopeKey: frame.scopeKey, status: 'unavailable' }
  return Object.freeze({
    find(current, criteria, signal) {
      if (current !== frame || signal.aborted) return denied
      const { range } = criteria
      const start = range?.start ?? 1, end = Math.min(frame.eventAt, range?.end ?? frame.eventAt)
      if (start >= end) return empty
      const found = search({ query: criteria.query, start, end }, signal)
      if (!Array.isArray(found) || found.length > MAX_CANDIDATES || signal.aborted) return denied
      const items = []
      for (const page of found) {
        if (page?.ref?.scopeKey !== frame.scopeKey || !line(page.label, 48) || !short(page.excerpt, 360) ||
            !Number.isSafeInteger(page.at) || page.at < start || page.at >= end) return denied
        const key = refKey(page.ref)
        if (!snapshots.has(key) && snapshots.size >= MAX_CANDIDATES * MAX_DISTINCT_SEARCHES) return denied
        snapshots.set(key, { ref: page.ref, excerpt: page.excerpt, truncated: page.truncated === true, eventId: page.eventId, at: page.at })
        items.push({ ref: page.ref, label: page.label, at: page.at })
      }
      return items.length ? { ...empty, status: 'ok', items } : empty
    },
    open(current, ref, signal) {
      if (current !== frame || signal.aborted || ref?.scopeKey !== frame.scopeKey) return denied
      const page = snapshots.get(refKey(ref))
      return page && sameVersion(page.ref, ref) ? { scopeKey: frame.scopeKey, status: 'ok', kind: 'verified_excerpt',
        excerpt: page.excerpt, truncated: page.truncated === true, refs: [page.ref] } : denied
    },
    ...(typeof later === 'function' ? { later(current, ref, signal) {
      if (current !== frame || signal.aborted || ref?.scopeKey !== frame.scopeKey) return denied
      const page = snapshots.get(refKey(ref))
      return page?.eventId && sameVersion(page.ref, ref) ? later(page, signal) : denied
    } } : {}),
  })
}

function argumentsOf(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_ARGUMENT_BYTES ||
      Buffer.byteLength(raw, 'utf8') > MAX_ARGUMENT_BYTES) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch { return null }
}

function searchText(text, max) {
  if (!line(text, max)) return null
  const normalized = text.normalize('NFKC').trim().replace(/ +/g, ' ')
  return line(normalized, max) ? normalized : null
}

function mergeRefs(groups) {
  const refs = new Map()
  for (const group of groups) for (const ref of group) {
    const key = refKey(ref)
    const previous = refs.get(key)
    if (previous && !sameVersion(previous, ref)) return null
    refs.set(key, ref)
  }
  return [...refs.values()]
}

/**
 * Create once per permit. The host owns the same-scope source and its scan bound.
 * Query and timeHint are text only, never paths, selectors, or instructions.
 * The source must supply provenance for every displayed label, hint and excerpt.
 */
export function createEvidenceTools({ permit, source } = {}) {
  const { find, open, later, emotion } = source ?? {}
  const selected = schemasForEvidence(source)
  if (!selected) throw new TypeError('evidence-tools: a read-only source is required')
  const allowed = new Set(selected.map(spec => spec.function.name))
  const frame = permit?.frame
  const handles = new Map()
  const searched = new Set()
  const opened = new Set()
  let reading = false

  const stopped = signal => !permitCurrent(permit) ? 'revoked'
    : signal?.aborted ? (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError' ? 'timeout' : 'cancelled')
      : null
  const failure = value => SOURCE_FAILURES.has(value?.status) ? outcome(value.status) : outcome('unavailable')
  const allCurrent = refs => refs.every(ref => permit.verify(ref, frame) === true)
  function pin(list, max) {
    if (!Array.isArray(list) || list.length < 1 || list.length > max) return null
    const refs = []
    for (const ref of list) {
      const pinned = verifiedContextRef(frame, ref, permit.verify)
      if (!pinned || frame.eventIds.includes(parseQqRefId(pinned.id)?.[1])) return null
      refs.push(pinned)
    }
    return refs
  }

  async function readOnce(outer, work, project) {
    const deadline = performance.now() + READ_TIMEOUT_MS
    const timeout = AbortSignal.timeout(READ_TIMEOUT_MS)
    const combined = AbortSignal.any(outer ? [permit.signal, outer, timeout] : [permit.signal, timeout])
    const stop = () => stopped(outer) ??
      (timeout.aborted || performance.now() >= deadline ? 'timeout' : combined.aborted ? 'cancelled' : null)
    let onAbort
    const aborted = new Promise(resolve => {
      onAbort = () => resolve(null)
      combined.addEventListener('abort', onAbort, { once: true })
      if (combined.aborted) onAbort()
    })
    reading = true
    const read = Promise.resolve().then(() => stop() ? null : work(combined))
      .then(value => ({ value }), () => null)
    try {
      const result = await Promise.race([read, aborted])
      const status = stop()
      if (status) return outcome(status)
      return result ? project(result.value, stop) : outcome('unavailable')
    } catch { return outcome(stop() ?? 'unavailable') }
    finally {
      combined.removeEventListener('abort', onAbort)
      // If the adapter ignores abort, do not start another read until it settles.
      void read.then(() => { reading = false })
    }
  }

  function projectFind(result, stop) {
    if (result?.scopeKey !== frame.scopeKey) return outcome('unavailable')
    if (result.status !== 'ok' && result.status !== 'no_evidence') return failure(result)
    const { coverage } = result
    const items = result.status === 'no_evidence' && result.items === undefined ? [] : result.items
    if (!COVERAGE.has(coverage) || !Array.isArray(items) || items.length > MAX_CANDIDATES ||
        (result.status === 'no_evidence' && items.length)) return outcome('unavailable')
    if (!items.length) return resultOf({ status: 'no_evidence', coverage })

    const visible = []
    const staged = new Map()
    const anchors = new Set()
    for (const item of items) {
      const { ref, refs: extra = [], label, at, why } = item ?? {}
      if (!line(label, 48) || !Number.isSafeInteger(at) || at <= 0 || at >= frame.eventAt ||
          (why !== undefined && !line(why, 80)) || !Array.isArray(extra) || extra.length >= MAX_CANDIDATE_REFS) {
        return outcome('unavailable')
      }
      const pinned = pin([ref, ...extra], MAX_CANDIDATE_REFS)
      if (!pinned) return outcome('unavailable')
      const [anchor] = pinned
      const key = refKey(anchor)
      if (anchors.has(key)) return outcome('unavailable')
      anchors.add(key)
      const handle = randomUUID()
      if (handles.has(handle) || staged.has(handle)) return outcome('unavailable')
      staged.set(handle, { anchor, refs: pinned, at })
      visible.push(Object.freeze({ ref: handle, label, at, ...(why === undefined ? {} : { why }) }))
    }
    const refs = mergeRefs([...staged.values()].map(candidate => candidate.refs))
    if (!refs) return outcome('unavailable')
    if (!allCurrent(refs)) return outcome('revoked')
    const status = stop()
    if (status) return outcome(status)
    for (const [handle, candidate] of staged) handles.set(handle, candidate)
    return resultOf({ status: 'ok', coverage, items: Object.freeze(visible) }, refs)
  }

  function projectOpen(candidate, result, stop) {
    if (!allCurrent(candidate.refs)) return outcome('revoked')
    if (result?.scopeKey !== frame.scopeKey) return outcome('unavailable')
    if (result.status === 'no_evidence') return resultOf({ status: 'no_evidence', coverage: 'bounded' })
    if (result.status !== 'ok') return failure(result)
    const { excerpt, kind, truncated } = result
    if (!short(excerpt, 360) || !EXCERPT_KINDS.has(kind) ||
        (truncated !== undefined && typeof truncated !== 'boolean')) return outcome('unavailable')
    const pinned = pin(result.refs, MAX_OPEN_REFS)
    const key = refKey(candidate.anchor)
    if (!pinned?.some(ref => refKey(ref) === key && sameVersion(ref, candidate.anchor))) return outcome('unavailable')
    const refs = mergeRefs([candidate.refs, pinned])
    if (!refs) return outcome('unavailable')
    if (!allCurrent(refs)) return outcome('revoked')
    const status = stop()
    return status ? outcome(status) : resultOf({ status: 'ok', kind, excerpt, at: candidate.at, truncated: truncated === true }, refs)
  }

  function projectEmotion(result, stop) {
    if (result?.scopeKey !== frame.scopeKey) return outcome('unavailable')
    if (result.status === 'no_evidence') return resultOf({ status: 'no_evidence', coverage: 'bounded' })
    if (result.status !== 'ok') return failure(result)
    if (!short(result.excerpt, 360) || !Number.isSafeInteger(result.at) || result.at <= 0 || result.at >= frame.eventAt) return outcome('unavailable')
    const refs = pin(result.refs, 1)
    if (!refs || !allCurrent(refs)) return outcome('revoked')
    const status = stop()
    return status ? outcome(status) : resultOf({ status: 'ok', kind: 'recorded_stance', excerpt: result.excerpt, at: result.at }, refs)
  }

  return async function invoke(call, signal) {
    if (signal != null && !(signal instanceof AbortSignal)) return outcome('invalid_arguments')
    const status = stopped(signal)
    if (status) return outcome(status)
    if (reading) return outcome('unavailable')
    if (call?.type !== undefined && call.type !== 'function') return outcome('invalid_arguments')
    const name = call?.function?.name
    if (!allowed.has(name)) return outcome('unknown_tool')
    const args = argumentsOf(call.function.arguments)
    if (!args) return outcome('invalid_arguments')
    const keys = Object.keys(args)
    if (name === 'emotion_snapshot') {
      if (keys.length) return outcome('invalid_arguments')
      return readOnce(signal, active => emotion.call(source, frame, active), projectEmotion)
    }

    if (name === 'context_find') {
      if (keys.some(key => key !== 'query' && key !== 'timeHint')) return outcome('invalid_arguments')
      const query = Object.hasOwn(args, 'query') ? searchText(args.query, 120) : ''
      const timeHint = Object.hasOwn(args, 'timeHint') ? searchText(args.timeHint, 40) : undefined
      const range = timeHint ? evidenceRange(timeHint, frame.eventAt) : null
      if (query === null || (query && [...query].length < 2) || timeHint === null || (timeHint && !range) ||
          (!query && !range)) return outcome('invalid_arguments')
      const signature = JSON.stringify([query, range?.start ?? null, range?.end ?? null])
      if (searched.has(signature)) return outcome('duplicate_query')
      if (searched.size >= MAX_DISTINCT_SEARCHES) return outcome('budget_exhausted')
      searched.add(signature)
      const criteria = Object.freeze({ query, ...(range ? { range: Object.freeze(range) } : {}) })
      return readOnce(signal, active => find.call(source, frame, criteria, active), projectFind)
    }

    const handle = args.ref
    if (keys.length !== 1 || !Object.hasOwn(args, 'ref') || typeof handle !== 'string' || handle.length !== 36 || !HANDLE.test(handle)) {
      return outcome('invalid_arguments')
    }
    const candidate = handles.get(handle)
    if (!candidate) return outcome('unavailable')
    const key = refKey(candidate.anchor)
    if (opened.has(key)) return outcome('duplicate_query')
    opened.add(key)
    const openCandidate = name === 'timeline_later' ? later : open
    return readOnce(signal, active => allCurrent(candidate.refs)
      ? openCandidate.call(source, frame, candidate.anchor, active) : { scopeKey: frame.scopeKey, status: 'revoked' },
    (result, stop) => projectOpen(candidate, result, stop))
  }
}
