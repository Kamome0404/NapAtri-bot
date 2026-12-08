// portable 查询文本：最近 3 轮私聊 + 当前文本，截 1200 字。只读，不启动记忆。
export function portableQueryText(data, { loadConv } = {}) {
  try {
    const uid = String(data?.user_id || '')
    const current = Array.isArray(data?.message) ? data.message.map(x => x?.type === 'text' ? String(x?.data?.text || '') : '').join('').trim() : ''
    const recent = uid ? loadConv(uid, 3, 'private').map(r => `他：${String(r.them || '').slice(0, 120)}｜你：${String(r.me || '').slice(0, 120)}`).join('\n') : ''
    return [recent, current ? `他：${current}` : ''].filter(Boolean).join('\n').slice(0, 1200)
  } catch { return '' }
}
