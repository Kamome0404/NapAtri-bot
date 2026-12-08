// 表情文件名 → 情绪标签。纯解析，无 IO/配置/发送。
export function stickerTags(file) {
  const base = String(file).replace(/\.[^.]+$/, '').replace(/\s*\(\d+\)$/, '')
  const raw = base.split(/[，,、;；/|\s]+/).map(x => x.trim()).filter(Boolean)
  const tags = []
  for (const r of raw) {
    const clean = r.replace(/^[\d.]+/, '').replace(/\d+$/, '')
    if (!/^[\u4e00-\u9fa5]{1,8}$/.test(clean)) continue
    if (['表情', '图片', '动画表情', '其他'].includes(clean)) continue
    if (!tags.includes(clean)) tags.push(clean)
  }
  return tags
}
