// 分隔符处理（2026-11-02 鲸鲸三号）
//
// 背景 bug：她偶尔会把「||你这一声妈妈我先记下了」整条发出去，QQ 里就是两个竖线。
// 根因：老的 splitParts 在"过滤后只剩一条"时，返回的是**没过滤的原文**：
//   "||X".split(/\|\|/) → ["", "X"] → filter → ["X"]（长度 1）
//   → 走了 `return [raw.trim()]` 分支 → 把 "||X" 原样返回了。
//
// 这里的规则：
//   1) 分隔符：|| ｜｜ ‖ 换行
//   2) 每段都去掉首尾残留的分隔符与空白
//   3) 过滤空段；一段都不剩就返回 []（调用方自己决定怎么办）

const SEP = /\|\||｜｜|\u2016|\n+|\||｜/
const EDGE = /^[\s|｜\u2016]+|[\s|｜\u2016]+$/g

/** 去掉一段文字首尾的分隔符与空白 */
export function cleanSegment(s) {
  return String(s == null ? '' : s).replace(EDGE, '').trim()
}

// Only an opted-in, unsegmented plain reply is eligible for sentence fallback.
const NON_PLAIN = /[<>`"「」『』“”‘’()（）[\]【】{}《》]|:\/\/|\bwww\./iu
const SPOKEN = /[^\p{P}\s]/u

function splitUnmarkedSentences(text, max) {
  if (max <= 1 || NON_PLAIN.test(text)) return [text]
  const lastSpoken = text.search(/[^\p{P}\s][\p{P}\s]*$/u)
  const parts = []
  let start = 0
  for (const end of text.matchAll(/[。！？!?]+/gu)) {
    const next = end.index + end[0].length
    if (next > lastSpoken || parts.length >= max - 1) break
    const sentence = text.slice(start, next).trim()
    if (!SPOKEN.test(sentence)) continue
    parts.push(sentence)
    start = next
  }
  // Keep the rest in the last bubble rather than dropping it at the cap.
  return [...parts, text.slice(start).trim()]
}

/**
 * 把一段（可能含分隔符的）文本切成若干条消息。
 * @param {string} text
 * @param {number} maxParts 最多几条
 * @param {{sentenceFallback?: boolean}} options 普通文字只剩一段时，允许按句末兜底
 * @returns {string[]} 至少返回 []（不会返回带分隔符的整条）
 */
export function splitParts(text, maxParts = 3, { sentenceFallback = false } = {}) {
  const raw = String(text == null ? '' : text)
  const cleaned = raw.split(SEP).map(cleanSegment).filter(Boolean)
  if (!cleaned.length) {
    // 全文只有分隔符/空白 → 当空处理
    return []
  }
  const max = Math.max(1, Math.trunc(Number(maxParts) || 3))
  return sentenceFallback && cleaned.length === 1 ? splitUnmarkedSentences(cleaned[0], max) : cleaned.slice(0, max)
}

/** 判断一段文字里还有没有没处理掉的分隔符（给 sendTo 兜底用） */
export function hasSeparator(text) {
  return /(\|\||｜｜|\u2016|\||｜)/.test(String(text == null ? '' : text))
}
