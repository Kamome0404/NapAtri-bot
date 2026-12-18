import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createMemoryAdapter } from '../../bot/atri-pilot/portable-memory-core/adapter.mjs'
import { planAttention, relatedExchanges, historicalExcerpt } from '../../bot/lib/atori-runtime/adaptive-attention.mjs'
import { createGroupLink } from '../../bot/lib/atori-runtime/group-link.mjs'
import { bot, peer, groupId } from './fixtures.mjs'

test('authorized Portable Memory supplies originals, respects exclusions, revocation and withdrawal', t => {
  const root = mkdtempSync(join(tmpdir(), 'attention-fixture-'))
  const dbPath = join(root, 'synthetic.sqlite')
  const pm = createMemoryAdapter({ dbPath, users: [peer], enabled: true, autoEnroll: false })
  t.after(() => {
    pm.close()
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(dbPath + suffix, { force: true })
    rmdirSync(root)
  })
  const plan = planAttention({ texts: ['说回「晚风电台」'] })
  const query = { uid: peer, query: plan.query, start: 1, end: Date.now(), excludeEventIds: [] }
  assert.equal(pm.findRuntimeExchanges(query), null)
  assert.ok(pm.consent({ uid: peer, action: 'grant', authenticated: true, disclosed: true }))
  const generation = pm.status(peer).generation
  for (const [i, text] of ['「晚风电台」片头定为海浪', '「晚风电台」片头改成雨声'].entries()) {
    const eventId = String(41001 + i), receiptId = String(61001 + i)
    assert.ok(pm.captureRuntime({ uid: peer, generation, eventId, text, created: query.end - 5000 + i * 1000,
      receipts: [{ receiptId, text: '听见了' }], sourceEventIds: [eventId, receiptId] }))
  }
  const records = pm.findRuntimeExchanges(query)
  assert.equal(records.length, 2)
  const [page] = relatedExchanges(plan, records, [])
  assert.equal(page.eventId, '41002')
  assert.equal(JSON.parse(historicalExcerpt({ ...page, excerpt: page.text })).当时原话, page.text)
  assert.equal(relatedExchanges(plan, records, [page.text]).length, 1)
  assert.equal(pm.findRuntimeExchanges({ ...query, uid: '11111' }), null)
  assert.equal(pm.findRuntimeExchanges({ ...query, excludeEventIds: ['41001', '41002'] }).length, 0)
  const original = () => pm.projectConfirmedExchange({ uid: peer, eventId: page.eventId, runtimeGeneration: generation })
  assert.equal(original().snapshotDigest, page.digest)
  assert.ok(pm.notice({ uid: peer, kind: 'reply', messageId: '61002', authenticated: true }))
  assert.equal(original(), null)
  assert.ok(pm.consent({ uid: peer, action: 'withdraw', authenticated: true }))
  assert.equal(pm.findRuntimeExchanges(query), null)
})

test('group route retains its addressed speaker and original quote, and filters unrelated archives', async () => {
  let elapsed = 0, serial = 0
  const start = Math.floor(Date.now() / 1000) * 1000
  const timers = new Map(), calls = [], sent = [], reads = [], reports = []
  const session = { since: start - 1000 }
  const link = createGroupLink({ adaptiveMode: 'full', bot, groupEnabled: gid => gid === groupId, peerEnabled: () => true,
    live: s => s === session, clock: () => elapsed, now: () => start + elapsed,
    setTimer(fn, delay) { const id = {}; timers.set(id, { fn, at: elapsed + delay }); return id },
    clearTimer: id => timers.delete(id), report: event => reports.push(event),
    memory: { async open(identity, opts) {
      reads.push(opts.readHistory)
      const prior = { source: 'group-portable', bot, groupId, author: identity.peer, at: start - 1000 }
      return { current: () => true, commit: () => ({}), rows: [
        { ...prior, eventId: '79000', text: '其他电台有不同节目' },
        { ...prior, eventId: '79001', text: '「晚风电台」片头是雨声', author: '91022' },
        { ...prior, eventId: '79002', text: '「晚风电台」片头是海浪' },
      ] }
    } },
    prepare: () => ({ baseSystem: '群聊人设', outputTokens: 100, inputBytes: 12000, fitsRequest: () => true,
      reserveCall: () => true, complete: async req => { calls.push(req); return { kind: 'final', text: '嗯' } } }),
    canSend: () => true, format: text => ({ text, parts: [text] }), confirmed: r => r.data.message_id,
    onConfirmed() {}, dispatch: (packet, _, quote, sentFn) => sentFn._pilotSendTextParts(async (body, cb) => {
      if (!cb._pilotValidate()) return
      cb._pilotAttempt(body)
      sent.push([packet.message_id, quote.uid])
      cb(body, { status: 'ok', retcode: 0, data: { message_id: String(800100 + sent.length) } })
    }) })
  async function turn(text, replyId) {
    const id = String(71000 + ++serial)
    const packet = { post_type: 'message', message_type: 'group', self_id: bot, user_id: peer, sender: { user_id: peer },
      group_id: groupId, message_id: id, time: Math.floor((start + elapsed) / 1000),
      message: [...(replyId ? [{ type: 'reply', data: { id: replyId } }] : []),
        { type: 'at', data: { qq: bot } }, { type: 'text', data: { text } }] }
    link.observe(packet, session)
    link.notePublic(packet, serial - 1)
    assert.ok(link.admit(packet, { uid: peer, gid: groupId, msgId: id, text }, () => ({ epoch: serial,
      epochCurrent: () => true, reason: '@了我', evidenceIds: [], current: () => true })))
    link.finishIngress(packet)
    elapsed += 8500
    for (let i = 0; i < 20; i++) {
      await setImmediate()
      const ready = [...timers].find(([, row]) => row.at <= elapsed)
      if (!ready) break
      timers.delete(ready[0])
      ready[1].fn()
    }
    assert.equal(calls.length, serial, JSON.stringify(reports))
    return calls.at(-1).messages.at(-1).content
  }
  assert.doesNotMatch(await turn('打个招呼'), /电台/)
  const speech = await turn('说回「晚风电台」')
  assert.match(speech, /片头是海浪/)
  assert.doesNotMatch(speech, /片头是雨声|其他电台/)
  const cited = await turn('我说的是这句', '71001')
  assert.match(cited, /同群引用原文/)
  assert.doesNotMatch(cited, /片头是海浪/)
  assert.deepEqual(reads, [false, true, false])
  assert.deepEqual(sent, [['71001', peer], ['71002', peer], ['71003', peer]])
})
