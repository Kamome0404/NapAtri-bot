// URL 安全判断：短链 host 匹配、内网/本地地址。无网络请求。
export function isShortenedHost(u, blockedHosts = []) {
  try {
    const h = new URL(u).hostname.toLowerCase()
    return (blockedHosts || []).some(x => h === x || h.endsWith('.' + x))
  } catch { return false }
}

export function isPrivateHost(u) {
  try {
    const h = new URL(u).hostname.toLowerCase()
    if (!h) return true
    if (h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.internal')) return true
    if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
    if (/^0\./.test(h) || /^\[?::1\]?$/.test(h)) return true
    return false
  } catch { return true }
}
