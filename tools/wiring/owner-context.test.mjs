import test from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './fixtures.mjs'
import { packRuntimeParts } from '../../bot/lib/atori-runtime/reply-parts.mjs'
import { prepareAfterPluginWait } from '../../bot/lib/atori-runtime/native-wait-cohort.mjs'
import * as legacy from '../../bot/lib/atori-runtime/legacy-link.mjs'

const query = '还记得我上次海报的底色是什么吗？'
function prepare(f) { return f.context.ports.prepare(f.request) }
function lookup(f, result) {
  const frame = f.request.permit.frame, signal = new AbortController().signal
  const found = result.source.find(frame, { query: '海报' }, signal)
  assert.equal(found.status, 'ok')
  const ref = found.items[0].ref
  assert.equal(result.source.open(frame, ref, signal).excerpt, f.row.text)
  return ref
}

test('normal owner input keeps persona, ordinary voice and budget without loading history', () => {
  const f = setup('你好呀')
  const result = prepare(f)
  assert.match(result.baseSystem, /完整人设/)
  assert.match(result.baseSystem, /语气/)
  assert.equal(result.limits.maxCalls, 1)
  assert.equal(result.limits.maxReads, 0)
  assert.equal(result.limits.outputTokens, 600)
  assert.equal(result.contextExtras.find(item => item.key === 'expression').read().text.includes('私聊'), true)
  assert.equal(f.searches.length, 0)
  assert.equal(f.ports.model.remainingCalls(), f.calls)
})

test('explicit recall offers bounded reads, excludes recent IDs and reserves calls only when used', () => {
  const f = setup(query, { recentInputIds: ['20001'], calls: 3, social: true })
  const result = prepare(f)
  assert.equal(result.limits.maxCalls, 3)
  assert.equal(result.limits.maxReads, 2)
  assert.equal(result.effectTools, undefined)
  assert.equal(f.searches.length, 0)
  lookup(f, result)
  assert.deepEqual(new Set(f.searches[0].excludeEventIds), new Set(['20001', '90000']))
  assert.deepEqual(Array.from({ length: 4 }, () => result.reserveCall()), [true, true, true, false])
})

test('source proofs require scope, original version and current event, and are reset between turns', () => {
  for (const change of ['recalled', 'updated', 'reset', 'next']) {
    const f = setup(query), { readSource } = f.context.ports
    const ref = lookup(f, prepare(f))
    const read = () => readSource(ref.scopeKey, ref.source, ref.id)
    assert.equal(read().state, 'current')
    assert.equal(readSource('other', ref.source, ref.id), null)
    assert.equal(readSource(ref.scopeKey, 'other', ref.id), null)
    assert.deepEqual(f.context.ports.archiveDependencies(ref), [f.row.eventId, ...f.row.replyIds])
    if (change === 'recalled') f.recalled.add(f.row.replyIds[0])
    if (change === 'updated') f.row.digest = 'replaced'
    if (change === 'reset') f.context.clear()
    if (change === 'next') prepare(f)
    assert.equal(read(), null, change)
  }
})

test('no implicit search during opt-out, interrupted memory or a fresh-only turn', () => {
  for (const f of [setup('不要翻旧记录，之前海报的底色是什么？'), setup(query, { portableGap: true }), setup(query, { recallOnly: true })]) {
    const result = prepare(f)
    assert.equal(result.limits.maxReads, 0)
    assert.equal(result.baseSystem.includes(f.row.text), false)
    assert.equal(f.searches.length, 0)
  }
})

test('one-call fallback keeps verified references, and a follow-up never substitutes an old page', () => {
  const f = setup(query, { calls: 1 })
  const ordinary = prepare(f)
  assert.equal(ordinary.limits.maxReads, 0)
  assert.ok(ordinary.baseRefs.some(ref => ref.source === 'portable-owner'))
  const ref = ordinary.baseRefs.find(ref => ref.source === 'portable-owner')
  f.row.digest = 'changed'
  assert.equal(f.context.ports.readSource(ref.scopeKey, ref.source, ref.id), null)
  const later = prepare(setup('查一下海报后来怎么样了？', { calls: 1 }))
  assert.equal(later.laterUnavailable, true)
  assert.equal(later.baseRefs.some(ref => ref.source === 'portable-owner'), false)
})

test('social and emotion tools retain their individual budgets and share the three-call ceiling', () => {
  const social = prepare(setup('你好呀', { social: true }))
  assert.deepEqual(social.effectTools, ['qzone_post'])
  assert.equal(social.limits.maxCalls, 2)
  const emotion = prepare(setup('你的心情怎么样', { social: true }))
  assert.equal(typeof emotion.source.emotion, 'function')
  assert.equal(emotion.limits.maxReads, 1)
  assert.equal(emotion.limits.maxCalls, 3)
})

test('only a matching save during the same login validates a fresh work receipt', () => {
  const f = setup('最近有写什么吗？'), c = f.context
  const start = { authority: c.freshWorkAuthority(), since: f.now - 5000, session: 1 }
  const receipt = { ...f.work, at: f.now - 1000, sessionId: 'test:space-1', op: 'write', selfDirected: true }
  assert.equal(c.noteFreshWork({ ...receipt, selfDirected: false }, start), false)
  assert.equal(c.noteFreshWork({ ...receipt, digest: '0'.repeat(64) }, start), false)
  assert.equal(c.noteFreshWork(receipt, start), true)
  f.reconnect()
  assert.notEqual(c.freshWorkAuthority(), start.authority)
  assert.equal(c.noteFreshWork(receipt, start), false)
})

test('recovered receipts expire when their check fails or the session resets', () => {
  const f = setup('继续吧', { prior: ['做海报吧'] })
  const [row] = f.request.receiptHistory
  f.request.receiptHistory = []
  let valid = true
  f.request.recoveredGroups = [{ row, check: () => valid }]
  assert.deepEqual(prepare(f).recent, [row])
  const id = row.inputIds[0]
  assert.equal(f.context.recoveredCurrent(id), true)
  assert.equal(f.context.ports.readRecentEvent('other', id), false)
  valid = false
  assert.equal(f.context.recoveredCurrent(id), false)
  valid = true
  f.context.clear()
  assert.equal(f.context.recoveredCurrent(id), false)
})

test('legacy import paths still share the same packing and plugin handoff code', async () => {
  assert.equal(legacy.packRuntimeParts, packRuntimeParts)
  assert.equal(legacy.prepareAfterPluginWait, prepareAfterPluginWait)
  assert.deepEqual(packRuntimeParts(['1','2','3','4','5','6','7']), ['1','2','3','4','5','6 7'])
  assert.deepEqual(packRuntimeParts(['[CQ:at,qq=10001]']), [])
  const body = '云'.repeat(999) + '🌅' + '海'.repeat(30)
  const packed = packRuntimeParts([body])
  assert.equal(packed.join(''), body)
  assert.ok(packed.every(s => s.isWellFormed() && s.length <= 1000))
  let valid = true
  const wait = { current: () => valid, ticket: 't', tail: 'tail' }
  const base = { current: () => true, patch: { system: 's', before: [], after: ['a'] } }
  const next = await prepareAfterPluginWait(wait, options => { assert.equal(options.waitTicket, 't'); return base })({})
  assert.deepEqual(next.patch.after, ['a', 'tail'])
  assert.equal(next.current(), true)
  valid = false
  assert.equal(next.current(), false)
  assert.equal(await prepareAfterPluginWait(wait, () => base)({}), base)
})

test('a writing hint waits for admitted delivery and does not replace the emotion callback', () => {
  const f = setup('写点随笔挺好'), c = f.context
  const start = { authority: c.freshWorkAuthority(), since: f.now - 5000, session: 1 }
  assert.equal(c.noteFreshWork({ ...f.work, at: f.now - 1000, sessionId: 'test:space-1',
    op: 'write', selfDirected: true }, start), true)
  let consumed = 0
  Object.assign(f.ports.life.EMOTION_RUNTIME, {
    attentionBlock(_anchor, _mode, options) { if (options?.consume !== false) consumed++; return '情绪线索' },
    snapshotReference: () => ({ revision: 1, causeIds: ['40001'] }),
    state: { snapshot: () => ({ revision: 1 }) },
  })
  const share = result => result.contextExtras.find(item => item.key === 'share').read()
  const draft = prepare(f)
  assert.equal(share(draft).currentWritingFact, true)
  assert.equal(consumed, 0)
  const unselected = prepare(f)
  assert.equal(share(unselected).currentWritingFact, true)
  unselected.onConfirmedDelivery()
  assert.equal(consumed, 1)
  const sent = prepare(f)
  assert.equal(share(sent).currentWritingFact, true)
  sent.moduleTrace.p1.share = 'admitted'
  sent.onConfirmedDelivery()
  assert.equal(consumed, 2)
  assert.equal(share(prepare(f)).reason, 'unavailable')
})
