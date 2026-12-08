// 群聊寻址 key：gid:msgId。纯字符串，不 trim、不校验、不转义。
export function groupAddressKey(gid, msgId) {
  const g = String(gid || ''), id = String(msgId || '')
  return g && id ? `${g}:${id}` : ''
}
