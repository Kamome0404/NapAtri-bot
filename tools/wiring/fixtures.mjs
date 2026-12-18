// Offline substitutes for storage, model and login. Permits and attention plans
// still go through the real owner lane fixture.
import { fixture, bot, peer, policy, hash } from '../attention/fixtures.mjs'
import { createOwnerContext } from '../../bot/lib/atori-runtime/owner-context.mjs'

export function setup(text, { prior = [], calls = 12, bytes = 24000, social = false, ...options } = {}) {
  const { permit, receiptHistory, attention, now } = fixture(text, prior)
  const request = { permit, anchor: { uid: peer }, texts: [text], attention, receiptHistory, ...options }
  const searches = [], recalled = new Set()
  const row = { tenant: peer, scope: 'private:' + peer, eventId: '41001', replyIds: ['41002'],
    text: '海报的底色定为深蓝色', at: now - 60000, generation: 3, digest: hash('first') }
  const memory = {
    findRuntimeExchanges(q) { searches.push(q); return [row] },
    projectConfirmedExchange: () => ({ ...row, snapshotDigest: row.digest }),
    readRuntimeReference: () => ({ ...row, sources: [row] }),
  }
  let login = { since: now - 120000 }, reserved = 0
  const cfg = { reply: {}, hippocampusShadow: {}, emotionState: { enabled: true, inject: true } }
  const host = { owner: peer, account: bot, cfg, ownerPolicy: () => ({ ...policy, recallCutoff: 1 }),
    loginNow: () => login, forgotten: () => false, recalledConvEvents: recalled, portableOwnerFormal: true,
    portableService: () => memory, readCrossConversationMemory: () => null }
  const voice = { actorName: '亚托莉', adaptVoice: s => s, loadPersona: (_, __, args) => args.coreOnly ? '核心人设' : '完整人设',
    atoriAffinityInfo: () => ({ score: 1, text: '关系' }), atoriConversationBlocks: () => ['对话'],
    atoriLifeBlock: () => '生活', atoriOwnerConversationBlock: () => '私聊', atoriSpeechBlocks: () => ['语气'] }
  const work = { path: '创作/海风.txt', digest: hash('夏'), bytes: 3 }
  const life = { SPACE: { readWorkVersion: () => work }, SPACE_RUN: { active: false, sessionId: 1 },
    AUTONOMY_CONTROL: { paused: () => false }, INTENTS: { active: () => [] }, MEMORY_VOICE: { readOwnWorkSample: () => null },
    EMOTION_RUNTIME: { attentionBlock: () => null, snapshotReference: () => null }, feedbackCurrent: () => false }
  const complete = Object.assign(async () => { throw Error('unexpected model call') },
    { messageBudget: () => bytes, fitsRequest: () => true })
  const model = { getCompletion: () => complete, outputBudget: () => 600, remainingCalls: () => calls - reserved,
    reserveCall: () => reserved < calls && ++reserved > 0,
    runtimeQzoneAction: () => social ? { prompt: '动态', tools: ['qzone_post'], invoke: () => {} } : null }
  const ports = { host, recovery: {}, voice, life, model, log: () => {} }
  const context = createOwnerContext(ports)
  return { request, context, ports, work, calls, now, row, searches, recalled, reconnect() { login = { since: now } } }
}
