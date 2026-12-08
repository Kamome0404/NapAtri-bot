// Shared by the original sender and the independently authorized group stores.
// Successful transport status alone does not prove a send: require its real ID.
export function oneBotSucceeded(response) {
  if (!response || typeof response !== 'object') return false
  if (response.retcode != null) return response.retcode === 0 && (response.status == null || response.status === 'ok')
  return response.status === 'ok'
}

export function oneBotMessageId(receipt) {
  const value = receipt?.message_id ?? receipt?.data?.message_id ?? receipt?.messageId
  const id = String(value ?? '')
  return /^[1-9][0-9]{4,19}$/.test(id) ? id : ''
}
