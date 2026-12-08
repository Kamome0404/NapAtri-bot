// “这一轮值不值得整理情绪”
//
// 不是每句“嗯”“哈哈”“在吗”都需要一次评价。
// 这里只做粗筛：平淡的短句跳过；有情绪、有内容、有提问、明显在讲事才整理。
// 调用方也可以传自己的 shouldAppraise 覆盖。

const TRIVIAL_RE = /^(嗯+|啊+|哦+|噢+|唔+|好|好吧|行|可以|收到|谢谢|谢了|晚安|早安|早|午安|在吗|在不在|在干嘛|哈+|嘿+|ok|okay|好耶|没事|算了|[?？!！.。…~\s]+)$/i

const EMOTION_RE = /(累|难过|开心|高兴|烦|生气|委屈|害怕|担心|焦虑|失望|孤独|喜欢|讨厌|想哭|哭|笑|压力|加班|失眠|睡不着|分手|对不起|抱歉|想你|不想|难受|心疼|意外|惊喜|吓|气死|崩溃|烦死|委屈|孤单|寂寞)/

const CORRECTION_RE = /(你误会|误会了|我不是这个意思|我没那个意思|你想多了|不是这个意思|别多想|并没有那个意思|理解错了|你理解错|说反了)/

export function stripNoise (text) {
  return String(text || '').replace(/[\s\p{P}\p{S}]/gu, '')
}

/**
 * @param {object} input
 * @param {string} input.userText
 * @param {string} [input.replyText]
 * @param {boolean} [input.correction]
 * @returns {boolean} true = 值得整理
 */
export function isWorthAppraising ({ userText = '', replyText = '', correction = false } = {}) {
  const text = String(userText || '').trim()
  if (!text) return false
  if (correction || CORRECTION_RE.test(text)) return true

  const plain = stripNoise(text)
  if (!plain) return false
  const compact = plain.toLowerCase()
  if (TRIVIAL_RE.test(text.toLowerCase()) || TRIVIAL_RE.test(compact)) return false

  if (EMOTION_RE.test(text)) return true
  if (/[?？]/.test(text) && plain.length >= 3) return true
  if (plain.length >= 8) return true
  if (plain.length >= 5 && stripNoise(replyText).length >= 10) return true
  return false
}
