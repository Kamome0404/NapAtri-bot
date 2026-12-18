export const MAX_PARTS = 6
export const MAX_PART_CHARS = 1_000
export const UNSAFE_PART = /\[CQ:|<\/?[a-z]|https?:\/\/|(?:^|\n)```|\|\||｜｜|‖/iu

// This is transport packing, not a limit on sentences. Keep deliberate
// bubbles when they fit; never silently drop their tail to meet the cap.
export function packRuntimeParts(parts) {
  if (!Array.isArray(parts) || parts.some(p => typeof p !== 'string' || !p.trim() || UNSAFE_PART.test(p))) return []
  if (parts.length <= MAX_PARTS && parts.every(p => p.length <= MAX_PART_CHARS)) return parts
  const folded = [...parts.slice(0, MAX_PARTS - 1), parts.slice(MAX_PARTS - 1).join(' ')].filter(Boolean)
  if (folded.every(p => p.length <= MAX_PART_CHARS)) return folded
  // Use a space: the receipt view uses newlines between actual messages.
  const text = parts.join(' ')
  if (text.length > MAX_PARTS * MAX_PART_CHARS) return []
  const packed = []
  for (let start = 0; start < text.length;) {
    if (packed.length >= MAX_PARTS) return []
    let end = Math.min(start + MAX_PART_CHARS, text.length)
    if (end < text.length) {
      const min = Math.max(end - 150, text.length - (MAX_PARTS - 1 - packed.length) * MAX_PART_CHARS)
      for (let at = end; at >= min; at--) {
        if (/[。！？!?；;，, ]/u.test(text[at - 1]) && !/[。！？!?；;，,]/u.test(text[at])) { end = at; break }
      }
      if (/[\uD800-\uDBFF]/u.test(text[end - 1]) && /[\uDC00-\uDFFF]/u.test(text[end])) end--
    }
    const part = text.slice(start, end).trim()
    if (part) packed.push(part)
    start = end
  }
  return packed
}
