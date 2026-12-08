// 媒体缓存下载/压缩：curl 下载、resize.py 缩图、本地原图/压缩入缓存。
// 不碰 OCR、Ollama、视觉描述。
import { copyFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function createMediaFetch({
  cfg = {},
  log = () => {},
  imgKey,
  fileIdFromUrl,
  mediaCache,
  dimCache,
  here,
  execFileSync,
  uaImg,
} = {}) {
  if (!mediaCache || !imgKey || !fileIdFromUrl || !here || !execFileSync) throw new Error('media-fetch: missing deps')

  function fetchAndCompress(url, tag, stableKey = '', kind = 'image') {
    const key = imgKey(stableKey || fileIdFromUrl(url))
    const isStk = kind === 'sticker'
    const hit = join(mediaCache.imgDir, `img-${key}.jpg`)
    const stkHit = join(mediaCache.stickerDir, `${key}.jpg`)

    try {
      const cachePath = isStk ? stkHit : hit
      if (existsSync(cachePath)) {
        const st = statSync(cachePath)
        if (Date.now() - st.mtimeMs < (isStk ? mediaCache.stickerTtlMs() : mediaCache.cacheTtlMs())) {
          log(isStk
            ? `[表情缓存] 命中 ${key}（${Math.round(st.size / 1024)}KB）`
            : `缓存命中 ${key}（${Math.round(st.size / 1024)}KB，跳过下载和推理准备）`)
          return { path: cachePath, beforeKB: null, afterKB: Math.round(st.size / 1024), hit: true }
        }
      }
    } catch {}

    const raw = mediaCache.cacheFile(tag + '-raw', '.img')
    const small = mediaCache.cacheFile(tag + '-small', '.jpg')
    execFileSync('curl.exe', ['-sS', '-L', '--fail', '--max-time', '20', '-A', uaImg, '-o', raw, url],
      { timeout: 25000, windowsHide: true })
    const before = statSync(raw).size
    const cap = cfg.vision?.maxBytes ?? 15728640
    if (before > cap) {
      log(`[视觉] 图片 ${(before / 1048576).toFixed(1)}MB 超过上限 ${(cap / 1048576).toFixed(0)}MB，跳过`)
      mediaCache.safeDel(raw)
      return { path: '', beforeKB: Math.round(before / 1024), afterKB: 0, hit: false, tooBig: true }
    }

    let out = raw, after = before
    try {
      const pyExe = cfg.vision?.pythonPath || 'python'
      const dimOut = execFileSync(pyExe, [join(here, 'lib', 'resize.py'), raw, small, String(cfg.vision?.maxSide ?? 2048)],
        { encoding: 'utf8', timeout: 30000, windowsHide: true })
      dimCache.set(key, String(dimOut || '').trim().split('\n').pop() || '')
      const dim = dimCache.get(key)
      if (dim) log(`[视觉] 送到模型的尺寸 ${dim}（原图 ${Math.round(before / 1024)}KB）`)
      if (existsSync(small)) { out = small; after = statSync(small).size }
    } catch (e) {
      log('缩图失败，用原图：', String(e.message).slice(0, 40))
    }

    const dstCache = isStk ? stkHit : hit
    try { copyFileSync(out, dstCache) } catch (e) { log('写缓存失败：', String(e.message).slice(0, 40)) }
    mediaCache.safeDel(raw, small)
    return { path: existsSync(dstCache) ? dstCache : out, beforeKB: Math.round(before / 1024), afterKB: Math.round(after / 1024), hit: false }
  }

  function keepOriginal(fileOrPath, key = '') {
    try {
      const k = imgKey(key || fileOrPath)
      const ext = (String(fileOrPath).match(/\.[a-zA-Z0-9]+$/) || ['.jpg'])[0].toLowerCase()
      const dst = join(mediaCache.imgDir, `orig-${k}${ext}`)
      if (existsSync(fileOrPath)) {
        copyFileSync(fileOrPath, dst)
        const kb = Math.round(statSync(dst).size / 1024)
        log(`[视觉] 原图已存入缓存 ${kb}KB → ${dst.split('\\').pop()}`)
        return dst
      }
      return ''
    } catch (e) {
      log('[视觉] 存原图失败：', String(e.message).slice(0, 40))
      return ''
    }
  }

  function compressLocal(srcPath, key = '') {
    const k = imgKey(key || srcPath)
    const hit = join(mediaCache.imgDir, `img-${k}.jpg`)
    try {
      if (existsSync(hit)) {
        const st = statSync(hit)
        if (Date.now() - st.mtimeMs < mediaCache.cacheTtlMs()) {
          return { path: hit, beforeKB: null, afterKB: Math.round(st.size / 1024), hit: true }
        }
      }
      const pyExe = cfg.vision?.pythonPath || 'python'
      const tmp = mediaCache.cacheFile('orig-small', '.jpg')
      const dimOut = execFileSync(pyExe, [join(here, 'lib', 'resize.py'), srcPath, tmp, String(cfg.vision?.maxSide ?? 2048)],
        { encoding: 'utf8', timeout: 60000, windowsHide: true })
      const dim = String(dimOut || '').trim().split('\n').pop()
      const before = statSync(srcPath).size
      const after = existsSync(tmp) ? statSync(tmp).size : before
      if (existsSync(tmp)) copyFileSync(tmp, hit)
      log(`[视觉] 原图 ${Math.round(before / 1024)}KB → ${Math.round(after / 1024)}KB，尺寸 ${dim}`)
      mediaCache.safeDel(tmp)
      return { path: existsSync(hit) ? hit : srcPath, beforeKB: Math.round(before / 1024), afterKB: Math.round(after / 1024), hit: false, dim }
    } catch (e) {
      log('[视觉] 本地压缩失败：', String(e.message).slice(0, 40))
      return { path: srcPath, beforeKB: 0, afterKB: 0, hit: false }
    }
  }

  return { fetchAndCompress, keepOriginal, compressLocal }
}
