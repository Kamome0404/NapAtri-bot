import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createTurnLane } from '../../bot/lib/atori-runtime/turn-lane.mjs'
import { createContextValidity } from '../../bot/lib/atori-runtime/context-validity.mjs'
import { issuePermit } from '../../bot/lib/atori-runtime/permit.mjs'
import { buildContext } from '../../bot/lib/atori-runtime/context-view.mjs'
import { planAttention } from '../../bot/lib/atori-runtime/adaptive-attention.mjs'

export const bot = '10001', peer = '10002', groupId = '10003'
export const hash = s => createHash('sha256').update(s).digest('hex')
export const scopeKey = JSON.stringify(['onebot', bot, 'private:' + peer])
export const policy = { account: 'onebot', bot, peer, mode: 'owner-private', consent: true, maySend: true,
  replayProtected: true, authGen: 1, epoch: 1, projectionRev: 0, revocationRev: 1, routeRev: 1 }
export function fixture(text, prior = [], { replyIds = [], readFieldHead = () => null } = {}) {
  const live = new Map(), lane = createTurnLane(scopeKey), now = Date.now()
  function begin(id, msg, n) {
    const { ticket } = lane.observe(id, n * 10000)
    assert.ok(lane.classify(ticket, 'chat', Buffer.byteLength(msg)))
    const turn = lane.begin(lane.pickBatch(n * 10000 + 9000), { ...policy, scopeKey, inputThrough: ticket.seq })
    assert.ok(turn)
    return turn
  }
  const ref = (source, id, rev, body) => {
    const r = { source, id, rev, scopeKey, digest: hash(body) }
    live.set(id, { ...r })
    return r
  }
  const receiptHistory = prior.map((speech, i) => {
    const id = String(20001 + i), reply = String(30001 + i), msg = '已实发' + i
    const turn = begin(id, speech, i)
    lane.finish(turn)
    lane.releaseThrough(turn.throughTicket)
    const rev = turn.startSeq
    return { scopeKey, startSeq: rev, eventAt: now - 1000 * (prior.length - i), inputIds: [id], replyIds: [reply],
      userText: JSON.stringify({ 当轮发言按到达顺序: [speech] }), deliveredText: msg, replyTexts: [msg], delivery: 'complete',
      refs: [ref('runtime-receipt', 'qq:' + id + ':in', rev, speech), ref('runtime-receipt', 'qq:' + reply + ':out', rev, msg)] }
  })
  const eventId = '90000', turn = begin(eventId, text, prior.length)
  const validity = createContextValidity({ lane, readLive: () => ({ ...policy, scopeKey, inputThrough: turn.inputThrough }),
    readEvent: (_, id) => ({ scopeKey, eventId: id, state: 'current' }),
    readSource: (_, source, id) => ({ ...live.get(id), state: 'current' }), readFieldHead })
  const permit = issuePermit({ ...policy, lane, turn, eventId, eventAt: now, wired: true, plainOwner: true },
    validity.forTurn(turn), () => now)
  assert.ok(permit)
  const input = [{ text, eventId, seq: turn.inputThrough, replyIds }]
  const attention = planAttention({ texts: [text], replyIds })
  const build = overrides => buildContext({ permit, baseSystem: '原样人设', batch: { ...turn, input }, receiptHistory, attention, ...overrides })
  return { permit, input, now, ref, live, receiptHistory, attention, build }
}
