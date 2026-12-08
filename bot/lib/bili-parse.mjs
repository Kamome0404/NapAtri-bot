// B站纯解析：播放量字段、BV 号提取。无网络/配置/副作用。
export function parseViews(stat) {
  const m = String(stat || '').match(/(\d+(?:\.\d+)?)\s*(万|亿)?/)
  if (!m) return 0
  const n = parseFloat(m[1])
  if (m[2] === '亿') return n * 1e8
  if (m[2] === '万') return n * 1e4
  return n
}

export function bvFromUrl(u) {
  const m = String(u || '').match(/BV[0-9A-Za-z]{8,12}/)
  return m ? m[0] : ''
}
