// 媒体缓存：目录、临时文件、TTL 清理。只做本地文件，不下载/不压缩。
import { mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export function createMediaCache({ cfg = {}, defaultDir, log = () => {}, now = Date.now, random = Math.random } = {}) {
  if (!defaultDir) throw new Error('media-cache: defaultDir required')
  const imgDir = (cfg.vision && cfg.vision.cacheDir) || defaultDir
  const stickerDir = join(imgDir, 'stickers')
  try { mkdirSync(imgDir, { recursive: true }) } catch {}
  try { mkdirSync(stickerDir, { recursive: true }) } catch {}

  const stickerTtlMs = () => (cfg.vision?.stickerTtlDays ?? 30) * 24 * 3600 * 1000
  const cacheTtlMs = () => (cfg.vision?.cacheTtlMin ?? 30) * 60000

  function cacheFile(prefix, ext) {
    const stamp = now() + '-' + random().toString(36).slice(2, 6)
    return join(imgDir, `${prefix}-${stamp}${ext}`)
  }

  function safeDel(...files) {
    for (const f of files) { try { unlinkSync(f) } catch {} }
  }

  function cleanupStickers() {
    try {
      const cutoff = now() - stickerTtlMs()
      let n = 0
      for (const f of readdirSync(stickerDir)) {
        const p = join(stickerDir, f)
        try {
          const st = statSync(p)
          if (st.isFile() && st.mtimeMs < cutoff) { unlinkSync(p); n++ }
        } catch {}
      }
      if (n) log(`[表情缓存] 清掉 ${n} 个超过 ${cfg.vision?.stickerTtlDays ?? 30} 天的`)
    } catch {}
  }

  function cleanupCache(maxAgeMin) {
    const mins = maxAgeMin ?? (cfg.vision?.cacheTtlMin ?? 30)
    try {
      const cutoff = now() - mins * 60000
      let n = 0
      for (const f of readdirSync(imgDir)) {
        const p = join(imgDir, f)
        try {
          const st = statSync(p)
          if (st.isFile() && st.mtimeMs < cutoff) { unlinkSync(p); n++ }
        } catch {}
      }
      if (n) log(`清理过期图片缓存 ${n} 个`)
      cleanupStickers()
    } catch {}
  }

  return { imgDir, stickerDir, stickerTtlMs, cacheTtlMs, cacheFile, safeDel, cleanupStickers, cleanupCache }
}
