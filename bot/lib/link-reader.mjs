// 链接只读读取：curl → readable.py；失败再走浏览器兜底。不执行页面、不存 cookie。
import { join } from 'node:path'

export function firstUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>（）()【】\[\]]+/i)
  return m ? m[0].replace(/[.,;!?]+$/, '') : ''
}

export function createLinkReader({
  cfg = {}, log = () => {}, execFileSync, here, uaImg,
  cacheFile, safeDel, isPrivateHost, isShortenedHost, fetchByBrowser,
} = {}) {
  function readLink(url) {
    const L = cfg.link || {}
    if (L.enabled === false) return ''
    if (isPrivateHost(url)) { log('[链接] 内网/本地地址，拒绝读取'); return '' }
    if (isShortenedHost(url)) { log('[链接] 短链，不跟过去'); return '（这是个短链接，我不知道它通向哪，不打开）' }
    const tmp = cacheFile('link', '.html')
    try {
      execFileSync('curl.exe', [
        '-sS', '-L', '--max-redirs', String(L.maxRedirects ?? 3),
        '--max-time', String(L.timeoutSec ?? 15),
        '--max-filesize', String(L.maxBytes ?? 400000),
        '-A', uaImg, '-o', tmp, url,
      ], { timeout: ((L.timeoutSec ?? 15) + 5) * 1000, windowsHide: true })

      const pyExe = cfg.vision?.pythonPath || 'python'
      const text = execFileSync(pyExe, [join(here, 'lib', 'readable.py'), tmp, String(L.maxChars ?? 1200)],
        { encoding: 'utf8', timeout: 20000, maxBuffer: 2 * 1024 * 1024, windowsHide: true })
      const t = String(text || '').trim()
      if (t) log(`读了链接（${t.length} 字）：${url.slice(0, 50)}`)
      return t
    } catch (e) {
      log('读链接失败（curl）：', String(e.message).slice(0, 50))
      if (cfg.link?.browserFallback !== false && cfg.sites?.browser?.enabled !== false) {
        try {
          const r = fetchByBrowser(url, 12000)
          if (r.ok && r.text) {
            const t = String(r.text).split('\n').map(x => x.trim()).filter(Boolean).join('\n').slice(0, cfg.link?.maxChars ?? 2000)
            log(`[浏览器] 读到 ${t.length} 字：${url.slice(0, 50)}`)
            return t
          }
          log('[浏览器] 也没读到：', String(r.error || r.title || '').slice(0, 40))
        } catch (e2) { log('[浏览器] 异常：', String(e2.message).slice(0, 40)) }
      }
      return ''
    } finally {
      safeDel(tmp)
    }
  }

  return { readLink }
}
