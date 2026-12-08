// 搜索结果纯解析：只处理字符串，不发请求、不读配置。
export function cleanText(x) {
  return String(x || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 360/搜狗兼容块：class="res-list" */
export function parseSo360(html, limit) {
  const out = []
  const blocks = String(html || '').split(/class="res-list/).slice(1, limit + 4)
  for (const b of blocks) {
    const t = (b.match(/<h3[^>]*>([\s\S]*?)<\/h3>/) || [])[1]
    if (!t) continue
    const title = cleanText(t)
    if (!title || /其他人还搜了|浏览器版本过低/.test(title)) continue
    const p = (b.match(/class="res-desc"[^>]*>([\s\S]*?)<\/p>/) || b.match(/<p[^>]*>([\s\S]*?)<\/p>/) || [])[1]
    out.push({ title, snippet: cleanText(p || ''), url: '' })
    if (out.length >= limit) break
  }
  return out
}

export function parseSogou(html, limit) {
  const out = []
  const re = /<h3 class="vr-title"[^>]*>([\s\S]*?)<\/h3>/g
  let m
  while ((m = re.exec(html)) && out.length < limit + 3) {
    const a = m[1].match(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/)
    if (!a) continue
    const title = cleanText(a[2])
    if (!title) continue
    const after = html.slice(m.index + m[0].length, m.index + m[0].length + 2500)
    const sn = after.match(/id="cacheresult_summary_\d+"[^>]*>([\s\S]*?)<\/div>/)
    const snippet = sn ? cleanText(sn[1]).slice(0, 220) : ''
    out.push({ title, url: a[1].startsWith('http') ? a[1] : 'https://www.sogou.com' + a[1], snippet })
  }
  return out
}

/** 必应：li.b_algo 块 */
export function parseBing(html, limit) {
  const out = []
  for (const block of String(html || '').split(/<li class="b_algo"/).slice(1, limit + 1)) {
    const a = block.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/)
    if (!a) continue
    const title = cleanText(a[2])
    const sn = block.match(/<p[^>]*>([\s\S]*?)<\/p>/)
    out.push({ title, url: a[1], snippet: sn ? cleanText(sn[1]).slice(0, 220) : '' })
  }
  return out
}
