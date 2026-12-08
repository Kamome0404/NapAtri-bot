// Web 搜索核心：门禁、配额、curl 抓取、引擎回退、浏览器兜底。
// 纯解析在 search-parse.mjs；本模块不做配置 UI。
export function createWebSearch({
  cfg = {}, log = () => {}, execFileSync,
  fetchByBrowser, gateAllows, parseSo360, parseSogou, parseBing,
} = {}) {
  if (!execFileSync) throw new Error('web-search: execFileSync required')
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
  const SEARCH_ALLOW = ['www.sogou.com', 'www.bing.com', 'cn.bing.com', 'www.so.com']
  const searchTimes = []

  function isBlockedQuery(text) {
    const S = cfg.search || {}
    const t = String(text || '').toLowerCase()
    return (S.blockWords || []).some(w => t.includes(String(w).toLowerCase()))
  }

  function isBlockedHit(hit) {
    const S = cfg.search || {}
    const blob = `${hit.title || ''} ${hit.snippet || ''}`.toLowerCase()
    return (S.blockWords || []).some(w => blob.includes(String(w).toLowerCase()))
  }

  function searchQuotaLeft() {
    const now = Date.now()
    const kept = searchTimes.filter(t => now - t < 10 * 60000)
    searchTimes.length = 0
    searchTimes.push(...kept)
    return (cfg.search?.maxPer10Min ?? 6) - kept.length
  }

  function fetchHtml(url, S) {
    return execFileSync('curl.exe', [
      '-sS', '-L', '--fail', '--max-time', String(Math.floor((S.timeoutMs ?? 20000) / 1000)),
      '-A', UA, '-H', 'Accept-Language: zh-CN,zh;q=0.9', '-o', '-', url
    ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: (S.timeoutMs ?? 20000) + 5000, windowsHide: true })
  }

  function browserSearch(kw) {
    if (cfg.search?.browserFallback === false) return []
    const q = encodeURIComponent(kw)
    const urls = [
      `https://www.bing.com/search?q=${q}`,
      `https://www.sogou.com/web?query=${q}`
    ]
    for (const u of urls) {
      try {
        const r = fetchByBrowser(u, 8000)
        if (!r.ok || !r.text) continue
        const text = String(r.text)
        const lines = text.split('\n').map(x => x.trim()).filter(x => x.length > 8 && x.length < 120)
        const hits = []
        for (const l of lines) {
          if (/^(网页|图片|视频|新闻|地图|更多|登录|搜索|About|Privacy)/i.test(l)) continue
          hits.push({ title: l.slice(0, 60), snippet: '' })
          if (hits.length >= 4) break
        }
        if (hits.length) { log(`[浏览器搜索] ${kw} → ${hits.length} 条`); return hits }
      } catch {}
    }
    return []
  }

  function webSearch(query) {
    const S = cfg.search || {}
    if (!S.enabled) return []
    const q = String(query).slice(0, 80)
    if (isBlockedQuery(q)) {
      log(`[搜索拦截] 命中不良词，拒绝查询：${q.slice(0, 30)}`)
      return []
    }
    const onDemand = /查一下|搜一下|百度一下|上网查|帮我查|查查/.test(q)
    if (!gateAllows('search') && !(cfg.timeGate?.bypassOnDemand !== false && onDemand)) {
      log('[时段] 当前不在允许时段，跳过联网查询')
      return []
    }
    if (searchQuotaLeft() <= 0) {
      log('[搜索] 10 分钟内已达上限，跳过')
      return []
    }
    searchTimes.push(Date.now())

    const limit = S.maxResults ?? 3
    const engines = S.engines || ['sogou', 'bing']
    for (const eng of engines) {
      try {
        let html, hits
        if (eng === 'so360') {
          if (!SEARCH_ALLOW.includes('www.so.com')) continue
          html = fetchHtml(`https://www.so.com/s?q=${encodeURIComponent(q)}`, S)
          hits = parseSo360(html, limit)
        } else if (eng === 'bing') {
          if (!SEARCH_ALLOW.includes('www.bing.com')) continue
          html = fetchHtml(`https://www.bing.com/search?q=${encodeURIComponent(q)}&count=10`, S)
          hits = parseBing(html, limit)
        } else {
          if (!SEARCH_ALLOW.includes('www.sogou.com')) continue
          html = fetchHtml(`https://www.sogou.com/web?query=${encodeURIComponent(q)}`, S)
          hits = parseSogou(html, limit)
        }
        const safe = hits.filter(h => !isBlockedHit(h))
        if (hits.length !== safe.length) log(`[搜索] 丢弃 ${hits.length - safe.length} 条含不良词的结果`)
        if (safe.length) {
          log(`搜到 ${safe.length} 条（${eng}）：${q}`)
          return safe.slice(0, limit)
        }
        log(`[搜索] ${eng} 没结果，换下一个引擎`)
      } catch (e) {
        log(`[搜索] ${eng} 失败：${String(e.message).slice(0, 60)}`)
      }
    }
    const bs = browserSearch(q)
    if (bs.length) {
      log(`[搜索] 用浏览器兜底拿到 ${bs.length} 条：${q.slice(0, 30)}`)
      return bs.slice(0, S.maxResults ?? 3)
    }
    log('[搜索] 所有引擎 + 浏览器都没结果')
    return []
  }

  return { isBlockedQuery, isBlockedHit, searchQuotaLeft, fetchHtml, browserSearch, webSearch }
}
