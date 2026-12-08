// 注入块的硬预算：先放必须留的，再按顺序塞可选的，超了就给“省略”标记
//
// 为什么不能只限条数：
//   一条念头 200 字 ≈ 600 字节，十条证据就能到 3KB。
//   提示词预算是字节，不是条数，所以这里按 UTF-8 字节算。
export function byteLength (text) {
  return Buffer.byteLength(String(text || ''), 'utf8')
}

function truncateToBytes (text, maxBytes) {
  if (maxBytes <= 0) return ''
  let out = ''
  for (const ch of String(text || '')) {
    if (byteLength(out + ch) > maxBytes) break
    out += ch
  }
  return out
}

/**
 * @param {object} input
 * @param {string[]} input.head       必须留的头部（表头、心情/阶段）
 * @param {string[]} input.optional   可省略的中间段（标签、念头、依据、相处方式…）
 * @param {string[]} input.tail       必须留的尾部（规则/边界提醒）
 * @param {number} input.maxBytes     硬上限（UTF-8 字节）
 * @param {(n:number)=>string} [input.omittedNote]
 * @returns {string}
 */
export function composeBoundedBlock ({
  head = [],
  optional = [],
  tail = [],
  maxBytes = 1000,
  omittedNote,
} = {}) {
  const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : 1000
  const note = typeof omittedNote === 'function'
    ? omittedNote
    : (n) => `（省略了 ${n} 段，避免占满上下文）`

  const base = [...head, ...tail].filter(Boolean).join('\n')
  if (byteLength(base) > limit) {
    // 连必须留的都超了：只截断，不再拼可选项
    const marker = '（内容过长，已截断）'
    const room = Math.max(0, limit - byteLength('\n' + marker))
    return `${truncateToBytes(base, room)}\n${marker}`
  }

  const kept = []
  let omitted = 0
  // 给“省略标记”预留一点字节，免得到最后一行都塞不下
  const reserve = byteLength(note(1)) + 1
  for (const section of optional) {
    if (!section) continue
    const candidate = [...head, ...kept, section, ...tail].filter(Boolean).join('\n')
    if (byteLength(candidate) + reserve <= limit) kept.push(section)
    else omitted++
  }

  let out = [...head, ...kept, ...tail].filter(Boolean).join('\n')
  if (omitted) {
    for (const text of [note(omitted), `（省略 ${omitted} 段）`]) {
      if (byteLength(out + '\n' + text) <= limit) {
        out += '\n' + text
        break
      }
    }
  }
  return out
}
