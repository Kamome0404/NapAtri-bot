// Drive the real lane, permit, turn, last dispatch guard and receipt settlement
// with an in-memory clock and synthetic OneBot messages. No network transport.
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createLegacyLink } from '../../bot/lib/atori-runtime/legacy-link.mjs'
import { policy, bot, peer } from './fixtures.mjs'

export function conversation(adaptiveMode = 'full') {
  let t = 0, wall = Math.floor(Date.now() / 1000) * 1000, serial = 0
  let scheduled, output, rejectAt, beforeSend
  const revoked = new Set(), log = [], sent = [], calls = [], deliveries = []
  const link = createLegacyLink({
    adaptiveMode, clock: () => t, time: () => wall, policy: () => ({ ...policy }),
    setTimer(cb) { scheduled = cb; return cb }, clearTimer() { scheduled = null },
    stillInbound: (_, __, proof) => !revoked.has(proof.eventId), stillDelivered: id => !revoked.has(id),
    prepare() {
      return { baseSystem: '原样人设', complete: async req => {
        calls.push(req.messages)
        return { kind: 'final', text: output }
      }, fitsRequest: () => true, reserveCall: () => true,
      limits: { maxCalls: 1, maxReads: 0, outputTokens: 400, inputBytes: 20000 } }
    },
    authorize: () => true, claimInputs: () => true, confirmed: id => id,
    formatParts: text => text.split('||'), notify: (kind, row) => log.push({ kind, ...row }),
    dispatch: async (_, text, onSent, index) => {
      beforeSend?.(revoked)
      if (!onSent._pilotValidate()) return
      if (index === rejectAt) return onSent._pilotFailure(true)
      sent.push(text)
      onSent(text, String(50000 + sent.length))
    },
    onDelivery: row => deliveries.push(row),
  })
  async function turn(text, { answer = '嗯嗯', reply, reject, before, elapsed = 10000 } = {}) {
    wall += elapsed
    t += elapsed
    const id = String(20000 + ++serial)
    output = answer
    rejectAt = reject
    beforeSend = before
    const packet = { post_type: 'message', message_type: 'private', self_id: bot, user_id: peer,
      time: Math.floor(wall / 1000), message_id: id, message: [
        ...(reply ? [{ type: 'reply', data: { id: reply } }] : []), { type: 'text', data: { text } },
      ] }
    const start = log.length, n = calls.length
    link.observe(packet)
    assert.ok(link.admit(packet, { text, uid: peer, msgId: id, gid: 'private' }))
    t += 8000
    scheduled()
    await setImmediate()
    const events = log.slice(start)
    assert.equal(calls.length - n, 1, JSON.stringify(events))
    const messages = calls.at(-1)
    return { id, messages, header: messages[0].content, body: JSON.parse(messages.at(-1).content),
      states: events.filter(event => event.kind === 'bookmark').map(event => event.state), events }
  }
  return { turn, deliveries, sent, calls, revoked, log, link }
}
