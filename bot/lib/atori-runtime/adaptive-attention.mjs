// One short-lived read plan per already addressed turn. No store, timer, model
// port, send authority or mutation of the host's candidates.
import { tokenize } from '../../atri-pilot/portable-memory-core/retrieval.mjs'

export function attentionMode(value = process.env.NAPATRI_ATTENTION) {
  if (value == null || value === '' || value === 'full') return 'full'
  return value === 'read' ? 'read' : 'off'
}

const shift = /换(?:个|一个)?(?:话题|问题)|说点别的|先不聊|另一个问题|说回正事|聊点别的|不说这个/u
const boundary = /(?:别|不要|不想|不用|不必|别再|暂时不|先不|以后不)(?:再|去|跟我|和我|主动|继续|提起)*\s*(?:提|聊|说|查|追问|问|翻|回忆|想起|找旧|联想)|到此为止|忘了这件事|就当没说过/u
const returnTo = /再聊|回到|说回|当时|之前|以前|上(?:次|回|周)|那(?:件事|一版|个项目)|还记得|还记不记得|旧版|后来|后续|翻一下|聊过|原来定/u
const repair = /作废|取消|撤销|弃用|更正|纠正|改(?:成|为|回|一下)|换成|重新定|应该是|说错|记错|不是.{0,48}而是|补充|更新为|以.{1,32}为准/u
const maybe = /[?？]|要不要|能不能|可不可以|假如|如果|或许|也许|可能|考虑|还没定|不确定|要是|想(?:改|换|试)|是否|是不是/u
const follow = /^(?:好[吧的啊啦]?|行|嗯+|对|那|这|接着|再|继续|还有|然后|所以|它|刚才|刚刚|就这样|就按|可以了|我也是)/u
const progress = /我又|又开始|重新开始|再一次|去.{2,16}了|重做|正在|还在|终于|上回|做到|做完|做了|做好|完成|结果|进展|试了|试完|实测|测完|更新|做出|发版|出发|回来|到达|去过|取消|放弃|不做了|放下|不去了|决定|定了/u
const thirdParty = /(?:别人|朋友|同事|他|她|有人|同学)(?:的|说|想|在|正在|还在|一直|也|要|让|提到|已经|终于)|^据说/u
const generic = /(?:其实|今天|明天|现在|最近|什么|这次|那个|这个|事情|东西|怎么|觉得|有点|已经|还是|可以|一下|我们|你们|自己|刚才|真的|就是|之前|上次|后来|继续|想要|感觉|知道|一个|请问|的话|好了|关于|出来|我想|帮我|了吗|的是|的事|问题|还有|哈哈|谢谢|记得|项目|进展|结果|新版本|更新|确认|完成|决定|改成|换成|打算|终于|做了|还在|正在|做完|实测|新材料|新消息|再说|聊聊|原来)+/gu
const titlePattern = /[「《『]([^」》』\n]{2,48})[」》』]/gu
const titlesOf = s => [...s.matchAll(titlePattern)].map(m => m[1].trim()).filter(Boolean)
const plain = s => s.replace(/“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』|《[^》]*》/gu, ' ')
const normalized = s => s.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, '')
const fitsTitle = (text, title) => {
  const value = normalized(title)
  return !!value && normalized(text).includes(value)
}
const terms = text => {
  const body = text.slice(0, 900).normalize('NFKC').slice(0, 1800).replace(generic, ' ').trim()
  return new Set(body ? tokenize(body).filter(term => term.length >= 2 && !/^\d+$/u.test(term)) : [])
}

export function originalInputs(row) {
  try {
    const parts = JSON.parse(row.userText)?.当轮发言按到达顺序
    if (Array.isArray(parts) && parts.length === row.inputIds.length && parts.every(part => typeof part === 'string')) return parts
  } catch {}
  return [row.userText]
}

// Keep the host's exact serialized byte cap as the hard bound. This estimate
// is a second, softer limit for the dialogue portion across different models.
export function estimatedTokens(text) {
  let wide = 0, ascii = 0
  for (const ch of text) {
    const n = ch.codePointAt(0)
    if (n <= 127) ascii++
    else wide += n > 65535 ? 2 : 1
  }
  return wide + Math.ceil(ascii / 3)
}

export function planAttention({ texts, replyIds = [] }) {
  const text = texts.filter(x => typeof x === 'string' && !x.includes('\0')).join('\n').trim()
  const speech = plain(text)
  const quoted = new Set(replyIds.filter(Boolean))
  const titles = [...new Set(titlesOf(text))]
  const blocked = boundary.test(speech)
  const switched = shift.test(speech)
  const uncertain = maybe.test(speech)
  const revisit = returnTo.test(speech) || titles.length === 1 && /接着聊|继续聊/u.test(speech)
  const correcting = repair.test(speech) && !uncertain
  const intent = switched ? 'switch' : correcting ? 'correct' : revisit ? 'reopen'
    : quoted.size || follow.test(speech) ? 'continue' : 'open'
  const signal = progress.test(speech) || correcting || revisit
  const keys = terms(text)
  const topic = titles.length === 1 ? titles[0] : null
  const canRecall = titles.length <= 1 && !blocked && !switched && !thirdParty.test(speech) && !quoted.size && !!text
  // An explicit request still uses the existing model-directed evidence tools.
  // Automatic association needs a relationship to an experience, not a noun.
  const lookup = canRecall && (signal || !!topic && /[我咱]|还|又|接着/u.test(speech)) &&
    (keys.size >= 2 || !!topic || revisit && keys.size > 0)
  const query = (topic || text).slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '').trim()
  const relation = other => {
    if (!other) return 0
    const names = titlesOf(other)
    if (topic && names.length && !names.includes(topic)) return 0
    if (topic && (names.includes(topic) || topic.length >= 4 && fitsTitle(other, topic))) return 4
    if (names.some(name => fitsTitle(text, name))) return 3
    const prior = terms(other)
    let hits = 0
    for (const key of keys) if (prior.has(key)) hits++
    return hits >= 3 ? 3 : hits >= 2 ? 2 : hits ? 1 : 0
  }
  const accepts = (other, visible = []) => {
    if (!lookup || typeof other !== 'string' || !other.trim() || thirdParty.test(plain(other))) return false
    const candidate = normalized(other)
    if (!candidate || [text, ...visible].some(x => normalized(x).includes(candidate))) return false
    if (topic && topic.length < 4 && !titlesOf(other).includes(topic)) return false
    const score = relation(other)
    return score >= 3 || score === 2 && (revisit || progress.test(plain(other)))
  }
  return Object.freeze({ intent, blocked, switched, uncertain, revisit, correcting, topic, lookup, query, accepts, relation,
    messageTarget: blocked || switched ? 4 : revisit || quoted.size ? 20 : correcting ? 18 : 16,
    quoted: ids => ids.some(id => quoted.has(id)),
    specifiesField: /的[\p{L}\p{N}]{1,12}(?:[。？?！!]|$)/u.test(text),
    names: label => fitsTitle(text, label),
    relatesTo: anchor => fitsTitle(text, anchor) && (!topic || topic === anchor),
    external: thirdParty.test(speech) })
}

// All ranks are local to one permit. The caller admits atomic pairs and
// verifies their actual source IDs, then restores chronological order.
export function rankDesk(plan, rows, canAnchor = () => true) {
  // For an elliptical continuation a recent named subject may carry the
  // relationship. It only influences desk ordering, never an archive query.
  const inherit = !plan.topic && (plan.intent === 'continue' || plan.intent === 'correct')
  const anchor = inherit && [...rows].reverse().slice(0, 3).find(row =>
    (plan.quoted(row.ids) || titlesOf(row.inputs.join(' ')).length) && canAnchor(row))
  const subjects = anchor ? titlesOf(anchor.inputs.join(' ')) : []
  const ranked = rows.map((item, index) => {
    const { inputs, answers, ids } = item
    const age = rows.length - 1 - index
    const quote = plan.quoted(ids)
    const utterance = inputs.join('\n')
    const match = plan.switched || plan.blocked ? 0 :
      Math.max(plan.relation(utterance), Math.min(2, plan.relation(answers.join('\n'))),
        subjects.length === 1 && titlesOf(utterance).includes(subjects[0]) ? 2 : 0)
    const correction = match > 0 && repair.test(plain(utterance)) && !maybe.test(plain(utterance))
    const priority = quote ? 1000 : age === 0 ? 150 : 30 * match + (correction ? 55 : 0) + 25 / (age + 1)
    return { ...item, index, priority, quote, count: inputs.length + answers.length }
  })
  return ranked.sort((a, b) => b.priority - a.priority || b.index - a.index)
}

// Only time-stamped prior speech. This is never the authoritative head of
// a decision chain, even when it happens to be the newest search result.
export function historicalExcerpt(page) {
  return JSON.stringify({ 当时原话: page.excerpt, 时间: new Date(page.at).toISOString(),
    ...(page.truncated ? { 摘录: true } : {}), 性质: '历史发言，当前是否有效未核实' })
}

// Portable storage has already selected and scoped a very small result set.
// Keep the newest linked statement over an older lexical hit for the same
// subject, without declaring any of these search results to be current truth.
export function relatedExchanges(plan, candidates, visible) {
  if (!plan) return candidates
  return candidates.filter(row => plan.accepts(row?.text, visible))
    .sort((a, b) => plan.relation(b.text) - plan.relation(a.text) || b.at - a.at)
}
