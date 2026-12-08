// 防复读/重复检测：最近说过的话、bigram 相似度、动态口头禅、重写一次。
// 不碰调侃/比喻/职场腔。
export function createRepeatGuard({ cfg = {}, log = () => {}, model } = {}) {
  const recentSaid = []

  function gramsOf(t, n = 2) {
    const g = new Set()
    const s2 = String(t || '').replace(/[\s，。！？~～…|、,.!?]+/g, '')
    for (let i = 0; i < s2.length - n + 1; i++) g.add(s2.slice(i, i + n))
    return g
  }

  function tooSimilarReply(a, b) {
    const ga = gramsOf(a), gb = gramsOf(b)
    if (!ga.size || !gb.size) return false
    let hit = 0
    for (const g of ga) if (gb.has(g)) hit++
    const thr = Number((cfg?.reply?.dedupeThreshold ?? 0.8))
    return hit / Math.min(ga.size, gb.size) > thr
  }

  function rememberSaid(text) {
    const t = String(text || '').trim()
    if (!t) return
    recentSaid.push(t)
    if (recentSaid.length > 12) recentSaid.shift()
  }

  function dynamicFillerBans() {
    const bag = new Map()
    const texts = recentSaid.slice(-20)
    for (const t of texts) {
      const clean = String(t || '').replace(/[\s，。！？~～…|、,.!?]/g, '')
      const seen = new Set()
      for (let n = 3; n <= 5; n++) {
        for (let i = 0; i + n <= clean.length; i++) {
          const g = clean.slice(i, i + n)
          if (seen.has(g)) continue
          seen.add(g)
          bag.set(g, (bag.get(g) || 0) + 1)
        }
      }
    }
    const KEEP_RE = /(高性能|机器人|笨蛋|亚托莉|主人|开窍|唔|哼哼|欸嘿|嘿嘿|哼哼哼)/
    return [...bag.entries()].filter(([g, c]) => c >= 3 && !/^(亚托莉|主人)/.test(g) && !KEEP_RE.test(g))
      .sort((a, b) => b[1] - a[1]).slice(0, 6).map(([g]) => g)
  }

  async function antiRepeatReply(reply, target, sys, userContent, qTemp, qTokens, qModel) {
    try {
      if (cfg.reply?.antiRepeatReply === false) return reply
      const r = String(reply || '').trim()
      if (!r) return reply
      const hit = recentSaid.find(x => tooSimilarReply(x, r))
      if (!hit) { rememberSaid(r); return reply }
      log(`[防复读] 跟上一次太像：「${r.slice(0, 16)}」≈「${hit.slice(0, 16)}」，重写`)
      const out = await model([
        { role: 'system', content: sys },
        { role: 'user', content: userContent },
        { role: 'assistant', content: r },
        { role: 'user', content: `我刚才那句跟我说过的「${hit.slice(0, 30)}」几乎一样，听着像复读机。我换个完全不同的说法（意思可以一样，开头和用词都要变）。只输出新的回复。` },
      ], qTemp, Math.min(qTokens, 300), qModel)
      const fix = String(out || '').trim().slice(0, 200)
      if (fix && !tooSimilarReply(fix, hit)) { rememberSaid(fix); return fix }
      rememberSaid(r)
      return reply
    } catch { return reply }
  }

  return { recentSaid, gramsOf, tooSimilarReply, rememberSaid, dynamicFillerBans, antiRepeatReply }
}
