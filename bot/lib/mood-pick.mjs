// 灵活度：洗牌风格袋 + 定时换心情 + 温度/长度。只提供选择，不读写 MOOD 状态。
export function createMoodPick({ cfg = {}, log = () => {}, random = Math.random, now = Date.now } = {}) {
  let moodCache = { text: '', ts: 0 }
  let styleBag = []

  function pickOne(arr) { return arr && arr.length ? arr[Math.floor(random() * arr.length)] : '' }

  function pickStyle() {
    const list = (cfg.reply?.flex?.styles) || []
    if (!list.length) return ''
    if (!styleBag.length) {
      styleBag = [...list]
      for (let i = styleBag.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1))
        ;[styleBag[i], styleBag[j]] = [styleBag[j], styleBag[i]]
      }
    }
    return styleBag.pop()
  }

  function randBetween([a, b]) { return a + random() * (b - a) }

  function currentMood() {
    const F = cfg.reply?.flex || {}
    const ms = (F.moodMinutes ?? 40) * 60000
    if (now() - moodCache.ts > ms) {
      moodCache = { text: pickOne(F.moods), ts: now() }
      if (moodCache.text) log('状态切换：' + moodCache.text)
    }
    return moodCache.text
  }

  function pickFlex() {
    const F = cfg.reply?.flex || {}
    if (!F.enabled) return { style: '', mood: '', temperature: cfg.llm?.temperature ?? 1.0, maxTokens: cfg.llm?.maxTokens ?? 120 }
    return {
      style: pickStyle(),
      mood: currentMood(),
      temperature: randBetween(F.temperatureRange || [1.0, 1.15]),
      maxTokens: Math.round(randBetween(F.maxTokensRange || [70, 200])),
    }
  }

  return { pickOne, pickStyle, currentMood, pickFlex }
}
