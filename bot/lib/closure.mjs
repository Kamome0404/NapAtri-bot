// 收尾判断（2026-11-03 鲸三，思路取自 surfcore conversation-closure.js，MIT）
// ------------------------------------------------------------
// 只做「这一段聊完了没」的判定。**不注入提示词、不改行为**（影子模式先跑）。
//
// 为什么单独一层：她目前只会「这句回不回」，没有「这段该不该收」。
// 加一层纯函数判定，比在提示词里写"看情况"更可解释、可日志、可标定。
//
// 抄自 surfcore 的部分：五分类 + 硬闸 + 冷场阈值。
// **没有抄**：它的 minutesAgo / closurePromptBlock（会把"N 分钟前"和状态数字写进提示词，
// 正好违反我们 11-02 的 elapsed 四档 与 mood 的「不许把数字念出来」）。
//
// 硬闸（顺序不能反）：对方在问/求助且还没答 → 永远 continue。
// 这一条是 Claude 在 41 §3.7 自曝过的真 bug 的守卫：原来的 quietClose 分支排在硬闸前面，
// 会让"这段聊散了"变成"逃避回答"。这里硬闸放在所有软信号之前。

export const CLS_ENDING = 'ending'
export const CLS_QUESTION = 'question'
export const CLS_REQUEST = 'request'
export const CLS_ACK = 'ack'
export const CLS_SUBSTANTIVE = 'substantive'

const QUESTION_RE = /[?？]|(?:吗|么|呢)[。！!~～\s]*$/u
const STATUS_QUESTION_RE = /(?:记下|记住|记得|写下|记录|保存|存下|存好|看见|看清|听见|听清|收到|弄好|做好|办完)(?:来|去|好|过|到)?(?:了)?\s*没(?:有)?[吧啊呀嘛呢哦]?[。！!？?~～\s]*$/u
const REQUEST_RE = /(帮我|教我|推荐|查一下|看看这个|帮我看|能不能帮我|给我讲|你说说)/
const ACK_RE = /^(嗯+|哦+|噢|好|好的|行|可以|哈哈+|hhh|谢谢|收到|懂了|ok|OK|对|是)[。！!~～\s]*$/
const NIGHT = /^(?:晚安|好梦|做个好梦|(?:那)?(?:我|我们)?(?:先|准备)?(?:去)?睡(?:了|啦|觉))[啦呀啊哦喽]?$/u
const BYE = /^(?:拜拜|白白|再见|下次见|明天见|回头聊|改天聊|明天聊|下次聊|到此为止|bye|88+6?|(?:那)?(?:我|我们)?(?:(?:就)?先(?:这样|这么着|撤了?|走了?|去忙了?|不聊了)|就这样|去忙了?|不聊了|不聊啦|下(?:线)?了|溜了))[吧啦呀啊哦喽]?$/iu

export const isStatusQuestion = text => STATUS_QUESTION_RE.test(String(text || '').trim())

export function farewellKind(text) {
  const t = String(text || '').trim()
  if (!t || QUESTION_RE.test(t) || isStatusQuestion(t) || REQUEST_RE.test(t)) return ''
  const parts = t.split(/[。！!，,；;\n]/u).map(x => x.replace(/[\s~～…]+/gu, '')
    .replace(/^(?:亚托[莉利]|阿托莉|托莉|小托)|(?:亚托[莉利]|阿托莉|托莉|小托)$/gu, '')).filter(Boolean)
  if (parts.length > 1 && /^(?:那|嗯+|好(?:的|吧)?)$/u.test(parts[0])) parts.shift()
  if (!parts.length || parts.some(x => !NIGHT.test(x) && !BYE.test(x))) return ''
  return parts.some(x => NIGHT.test(x)) ? 'night' : 'bye'
}

/** 这条消息属于哪一类（纯字符串判定，不看上下文） */
export function classifyMessage(text) {
  const t = String(text || '').trim()
  if (!t) return CLS_ACK
  if (QUESTION_RE.test(t) || isStatusQuestion(t)) return CLS_QUESTION
  if (REQUEST_RE.test(t)) return CLS_REQUEST
  if (farewellKind(t)) return CLS_ENDING
  if (ACK_RE.test(t)) return CLS_ACK
  return CLS_SUBSTANTIVE
}

/**
 * 判定「这段聊完了没」
 *
 * @param {object} s
 * @param {string} s.incoming         当前收到的最后一句
 * @param {number} [s.lastReplyAt]    她上次回复的时间（ms）；0 = 还没回过
 * @param {number} [s.now]
 * @param {boolean} [s.answeredSince] 对方这次提问之后她是否已经答过（默认 false = 还没答）
 * @param {number} [s.quietCloseMs]   冷场多久算"聊散了"（默认 20 分钟；标定期可调）
 * @returns {{verdict:'close'|'linger'|'continue', cls:string, reasons:string[]}}
 */
export function assessClosure(s = {}) {
  const now = Number(s.now) || Date.now()
  const cls = classifyMessage(s.incoming)
  const raw = String(s.incoming || '').trim()
  const lastReplyAt = Number(s.lastReplyAt) || 0
  const gap = lastReplyAt ? now - lastReplyAt : 0
  const quietMs = Number(s.quietCloseMs) || 20 * 60 * 1000
  const answeredSince = s.answeredSince === true

  // ① 硬闸：对方在问/求助，且还没答 → 永不 close（放在最前面）
  if ((cls === CLS_QUESTION || cls === CLS_REQUEST) && !answeredSince) {
    const greeting = /^(?:晚安|拜拜|再见|(?:我)?先(?:这样|去忙))/u.test(raw)
    return { verdict: 'continue', cls, reasons: [greeting ? '道别里还夹着问题，先答' : '对方在问/求助，还没答'] }
  }
  // ② 道别 → close
  if (cls === CLS_ENDING) {
    return { verdict: 'close', cls, reasons: ['对方在道别'] }
  }
  // ③ 冷场 + 对方只是附和 → close
  if (cls === CLS_ACK && gap >= quietMs) {
    return { verdict: 'close', cls, reasons: ['只是附和，且已经冷了一会儿'] }
  }
  // ④ 附和 / 有实质内容 → 不断言
  if (cls === CLS_ACK) {
    return { verdict: 'linger', cls, reasons: ['对方只是附和，等她还想说什么'] }
  }
  if (cls === CLS_SUBSTANTIVE) {
    return { verdict: 'continue', cls, reasons: ['对方还有实质内容'] }
  }
  // ⑤ 提问/求助但已经答过 → 可以收
  if (cls === CLS_QUESTION || cls === CLS_REQUEST) {
    return { verdict: 'linger', cls, reasons: ['问题已经答过，看她还想不想补'] }
  }
  return { verdict: 'linger', cls, reasons: [] }
}

/** 回复时间戳 / 收尾判定用的 key：私聊统一 'private'，群聊用群号（读写必须同源） */
export function replyKeyOf(data) {
  const mt = String((data && data.message_type) || '')
  if (mt === 'private') return 'private'
  return String((data && data.group_id) || 'private')
}
