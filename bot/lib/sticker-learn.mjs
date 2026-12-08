// 表情学习：下载 URL、去重、限大小/数量、写 manifest。
// 不负责挑选/发送；目录固定 here/stickers。
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function createStickerLearn({ cfg = {}, here, log = () => {}, execFileSync, imgKey, fileIdFromUrl, cacheFile, safeDel, isBlockedQuery, uaImg } = {}) {
  if (!here || !execFileSync) throw new Error('sticker-learn: missing deps')

  function saveSticker(url, summary) {
    const S = cfg.stickers || {}
    if (S.learn === false || !url) return ''
    const dir = join(here, 'stickers')
    const manifestPath = join(dir, 'manifest.json')
    let manifest = {}
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch {}
    const key = imgKey(fileIdFromUrl(url))
    if (manifest[key]) return ''
    if (Object.keys(manifest).length >= (S.maxFiles ?? 80)) return ''
    if (isBlockedQuery(summary || '')) return ''

    const tmp = cacheFile('stk', '.img')
    try {
      execFileSync('curl.exe', ['-sS', '-L', '--fail', '--max-time', '20', '-A', uaImg, '-o', tmp, url],
        { timeout: 25000, windowsHide: true })
      const size = statSync(tmp).size
      if (size < 1024 || size > (S.maxKB ?? 2048) * 1024) return ''
      const base = String(summary || '').replace(/[\[\]【】\s]/g, '').replace(/[\\/:*?"<>|]/g, '')
      const name = base && base.length <= 8 ? base : '表情' + (Object.keys(manifest).length + 1)
      const ext = /\.gif/i.test(url) ? '.gif' : (/\.jpg|\.jpeg/i.test(url) ? '.jpg' : '.png')
      let file = name + ext
      let i = 1
      while (existsSync(join(dir, file))) { file = `${name}${++i}${ext}` }
      copyFileSync(tmp, join(dir, file))
      manifest[key] = file
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
      log(`收了个表情包：${file}（共 ${Object.keys(manifest).length} 个）`)
      return file
    } catch { return '' } finally { safeDel(tmp) }
  }

  return { saveSticker }
}
