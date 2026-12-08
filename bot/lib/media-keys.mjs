// 媒体缓存键：URL → 稳定 file id；任意字符串 → 20 位 sha256。
import { createHash } from 'node:crypto'

export function fileIdFromUrl(u) {
  try {
    const x = new URL(String(u))
    const id = x.searchParams.get('fileid') || x.searchParams.get('fileId') || x.searchParams.get('md5')
    if (id) return x.host + ':' + id
    return x.host + x.pathname
  } catch { return String(u) }
}

export function imgKey(url) {
  return createHash('sha256').update(String(url)).digest('hex').slice(0, 20)
}
