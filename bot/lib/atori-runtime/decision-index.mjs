// Per-lane index of positions in the existing receipt window. No second copy of
// conversation text, no model-written facts, no database. The index owns the
// version heads. The projection independently resolves each pinned original.
import { createHash } from 'node:crypto'
import { originalInputs } from './adaptive-attention.mjs'
import { permitCurrent } from './permit.mjs'

const hash = text => createHash('sha256').update(text).digest('hex')
const keyOf = title => 'attention:' + hash(title)
const keyPart = /^[\p{L}\p{N} _-]{1,32}$/u
const uncertain = /[?？]|(?:也许|或许|可能|暂未|还没|先试|暂定|打算|要不要|想改|想换|考虑|假如|如果|不确定|待确认|能否|能不能|的话)/u
const reported = /据说|听说|别人|朋友|同事|同学|建议|以为|据我猜|(?:他|她|你|有人)(?:们)?(?:的|说|觉得|想|提议|决定)/u

// Only unambiguous, single-clause first-person settings. A new declaration
// without an explicit replacement relation is NOT a revision. Everything
// else remains ordinary attributed speech for the model to interpret.
function setting(raw) {
  const text = raw.trim()
  if (text.length > 200 || reported.test(text) || /[\r\n；;“”"]/u.test(text)) return null
  // An explicit possessive subject also works without title brackets. Do
  // not create durable-looking identities from "这个", "我" or an ellipsis.
  const named = text.replace(/^(我(?:们)?(?:决定|确定)?|更正[：:]?)?(把)?([\p{L}\p{N}_-]{3,24}?)的/u,
    (whole, prefix, ba, name) => /^(?:他|她|你|它|这个|那个|之前|现在|今天|刚才|如果|也许|可能|不要|还没|考虑|想|要不|试试|别)/u.test(name)
      ? whole : (prefix || '') + (ba || '') + '「' + name + '」的')
  const match = /^(?:我(?:们)?(?:决定|确定)?|更正[：:]?)?(?:把)?\s*[「《]([^」》]{2,32})[」》]的?\s*(?:[（(]([^()（）]+)[）)]|在([^，,]+?)时[，,]?)?\s*([\p{L}\p{N} _-]{1,32}?)(?:要不要|也许|或许|可能|考虑|想)?(暂定为|定为|确定为|决定用|改成|改为|换成|更新为|改回)([^，,。；;！？!?「」《》“”"]{1,80})[。！？!?]?$/u.exec(named)
  if (!match) return null
  const [, name, bracket, when, part, operation, value] = match
  const title = name.trim(), condition = (bracket || when || '').trim(), field = part.trim()
  if (!keyPart.test(title) || !keyPart.test(field) || condition && !keyPart.test(condition) ||
      !value.trim() || /(?:别|不要|不再|请|建议|不要再|还没|不会|不想|没有|不|没|能|要|可以|想|还|从|试着|能否|先|再|应该|该|别再|禁止)$/u.test(field) ||
      /(?:(?<!要)不要|不再|并非|还没|不是|除非|或者|了没|吗|呢|还是|可不可以)/u.test(text)) return null
  const topicKey = keyOf(title)
  return { topicKey, title, field: JSON.stringify([field, condition]), label: field + (condition ? '（' + condition + '）' : ''),
    condition, kind: uncertain.test(text) ? 'unconfirmed'
      : /改成|改为|换成|更新为|改回/u.test(operation) ? 'corrected' : 'declared' }
}

function verifiedOriginal(row, index) {
  const text = originalInputs(row)[index]
  const ref = row.refs.find(r => r.source === 'runtime-receipt' && r.id === 'qq:' + row.inputIds[index] + ':in')
  if (!ref || ref.rev !== row.startSeq || !text || hash(text) !== ref.digest) return null
  return { text, ref }
}

export function createDecisionIndex(scopeKey) {
  const fields = new Map()
  let revision = 0
  const idOf = (topicKey, field) => JSON.stringify([topicKey, field])

  function observe(permit, receipt, window) {
    const frame = permit.frame
    if (frame.mode !== 'owner-private' || frame.scopeKey !== scopeKey || !permit.scopeCurrent() ||
        receipt?.scopeKey !== scopeKey || receipt.startSeq !== frame.startSeq || receipt.delivery !== 'complete' ||
        receipt.inputIds.length !== frame.members.length || receipt.inputIds.some((id, i) => frame.members[i].eventId !== id) ||
        !receipt.refs.every(ref => permit.verify(ref, frame) === true)) return
    const live = new Set(window.map(row => row.startSeq))
    for (const [key, entry] of fields) {
      if (entry.versions.some(v => !live.has(v.startSeq))) fields.delete(key)
    }
    for (const [index, member] of frame.members.entries()) {
      const source = verifiedOriginal(receipt, index)
      const item = source && setting(source.text)
      if (!item) {
        // A withdrawal is evidence against projecting an old head, never
        // positive evidence for a replacement. Invalidate only named fields.
        const raw = source?.text
        if (raw && !reported.test(raw) && !uncertain.test(raw) && /作废|取消|撤销|不再用|弃用|说错了|纠正/u.test(raw)) {
          for (const [key, head] of fields) {
            const [label, condition] = JSON.parse(head.field)
            if (!raw.includes(head.title) || !raw.includes(label) || condition && !raw.includes(condition)) continue
            if (!condition && [...fields.values()].some(sibling => sibling.topicKey === head.topicKey &&
                sibling.condition && raw.includes(sibling.condition))) continue
            fields.delete(key)
          }
        }
        continue
      }
      const { topicKey, field, kind } = item
      const id = idOf(topicKey, field)
      const old = fields.get(id)
      const current = old?.currentSeq ?? null
      if (old?.versions.at(-1).seq >= member.seq) continue
      if (kind === 'declared' && current || kind === 'corrected' && !current) {
        fields.delete(id) // No evidence of an ordered replacement.
        continue
      }
      const version = { startSeq: receipt.startSeq, seq: member.seq, index,
        supersedes: kind === 'corrected' ? current : null, refId: source.ref.id, digest: source.ref.digest }
      const versions = [...(old?.versions ?? []), version]
      if (versions.length > 12) { fields.delete(id); continue }
      fields.set(id, { topicKey, title: item.title, condition: item.condition, field, versions, rev: ++revision,
        currentSeq: kind === 'unconfirmed' ? current : member.seq,
        pendingSeq: kind === 'unconfirmed' ? member.seq : null })
    }
  }

  // A fold head adds no external data. Each supporting user message must
  // already have its own receipt ref on this exact draft. The bridge will
  // check each ordinary receipt's eligibility and transitive sources as usual.
  function coveredHead(ref, dependencies) {
    if (ref.source !== 'fold-head' || ref.scopeKey !== scopeKey) return false
    const head = fields.get(ref.id)
    return head?.rev === ref.rev && head.versions.every(version => dependencies.some(r =>
      r.source === 'runtime-receipt' && r.rev === version.startSeq && r.id === version.refId && r.digest === version.digest))
  }

  function readFieldHead(scope, key, field) {
    const head = fields.get(idOf(key, field))
    if (scope !== scopeKey || !head) return null
    const { topicKey, rev, currentSeq, pendingSeq } = head
    return { scopeKey, topicKey, field, rev, currentSeq, pendingSeq, state: 'current' }
  }

  function select(permit, plan, window) {
    if (!plan || plan.blocked || plan.switched || plan.external || plan.correcting ||
        !permitCurrent(permit) || permit.frame.scopeKey !== scopeKey || permit.frame.mode !== 'owner-private') return []
    const candidates = [...fields.values()].filter(head =>
      plan.topic ? head.title === plan.topic : head.title.length >= 3 && plan.names(head.title))
    if (new Set(candidates.map(head => head.topicKey)).size !== 1) return []
    const { topicKey, title } = candidates[0]
    const bySeq = new Map(window.map(row => [row.startSeq, row]))
    const selected = []
    for (const head of candidates) {
      const rows = []
      for (const version of head.versions) {
        const row = bySeq.get(version.startSeq)
        const origin = row?.scopeKey === scopeKey && row.delivery === 'complete' && verifiedOriginal(row, version.index)
        const item = origin && setting(origin.text)
        if (!item || version.digest !== origin.ref.digest || item.topicKey !== topicKey || item.field !== head.field ||
            !permit.verify(origin.ref, permit.frame)) break
        rows.push({ ...item, scopeKey, seq: version.seq, supersedes: version.supersedes,
          refs: [origin.ref], value: origin.text, eventAt: row.inputTimes?.[version.index] ?? row.eventAt })
      }
      if (rows.length === head.versions.length) selected.push(rows)
    }
    const revisions = []
    // Do not split a chain to meet a cap, or mix other settings into a narrow question.
    const named = selected.filter(rows => plan.names(JSON.parse(rows[0].field)[0]))
    if (!named.length && plan.specifiesField && selected.every(rows => !plan.names(rows[0].label))) return []
    const relevant = named.length ? named : selected
    const scoped = relevant.filter(rows => rows[0].condition && plan.names(rows[0].condition))
    for (const rows of (scoped.length ? scoped : relevant).sort((a, b) => b.at(-1).seq - a.at(-1).seq).slice(0, 3)) {
      if (revisions.length + rows.length <= 12) revisions.push(...rows)
    }
    return revisions.length ? [{ scopeKey, topicKey, label: title, refs: revisions[0].refs, revisions }] : []
  }
  return Object.freeze({ observe, readFieldHead, coveredHead, select, clear: () => fields.clear() })
}
