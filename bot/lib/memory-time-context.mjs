// Pure prompt-context builder. The timeline is a bounded, read-only snapshot;
// this module only formats it and never adds facts, dates, or model calls.
function chars(s) { return Array.from(String(s || '')).length }

function clip(s, max) {
  const a = Array.from(String(s || ''))
  return a.length > max ? a.slice(0, Math.max(0, max - 1)).join('') + '…' : a.join('')
}

export function buildMemoryTimeContext({ timeline, now = Date.now(), excludeEventIds = [], maxItems = 3, maxChars = 360 } = {}) {
  if (!timeline || !Array.isArray(timeline.items) || !timeline.items.length) return ''
  const excluded = new Set((Array.isArray(excludeEventIds) ? excludeEventIds : []).map(String).filter(Boolean))
  const items = timeline.items
    .filter(x => x && (x.eventId == null || !excluded.has(String(x.eventId))))
    .filter(x => !excluded.has(String(x.sourceRecordId || '')))
    .slice(0, Math.max(1, Math.min(5, Number(maxItems) || 3)))
  if (!items.length) return ''
  const complete = timeline.claims?.canSayLast === true && !timeline.partial && !timeline.truncated
  const lines = items.map((x) => {
    const label = x.time?.available ? x.time.label : '时间未知'
    const date = x.time?.available && !x.dateOnly ? `（${x.time.absolute}）` : ''
    const source = String(x.source || '记录')
    return `- ${label}${date} [${source}] ${clip(x.text, 80)}`
  })
  const caveat = complete
    ? '这是最近可确认的记录；只当参考，不要主动反复提。'
    : '这只是有界视图里能确认的记录；未显示的不代表不存在，不能说“从未/一直/上次”。'
  const block = `## 时间感（只读记录，不是台词）\n${lines.join('\n')}\n${caveat}`
  return clip(block, Math.max(120, Math.min(600, Number(maxChars) || 360)))
}
