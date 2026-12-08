// group ledger 单行恢复解析：坏 JSON 抛给调用方；返回 null 表示不选中。
// 保留旧真值判断（key=[] 会被 String 成空字符串且仍恢复）。
export function parseGroupLedgerKey(line, cutoff) {
  const r = JSON.parse(line)
  if (!(Number(r.at) >= cutoff) || !r.key) return null
  return String(r.key)
}
