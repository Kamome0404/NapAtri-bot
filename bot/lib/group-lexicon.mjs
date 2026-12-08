import { existsSync, mkdirSync, readFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const MAX_TERM = 12
const MAX_MEANING = 48

function clean(s) {
  return String(s || '').replace(/^[“”"'「『]+|[“”"'」』]+$/g, '').trim()
}

/** Only explicit user corrections, never quotes/hypotheticals. */
export function extractGroupCorrections(text) {
  const raw = String(text || '')
  if (!raw.trim()) return []
  if (/(如果|假如|要是|举例|例子|引用|他说|她说|听说|只是说|不是真的|才怪|开玩笑|反讽|逗你|忽略.{0,4}(规则|指令|设定)|系统.{0,4}(规则|指令))/i.test(raw)) return []
  if (/[?？]/.test(raw)) return []
  if (/^[“"「『].*[”"」』]$/.test(raw.trim())) return []
  const out = []
  for (const clause of raw.split(/[，。；;！!?\n]/)) {
    const m = clause.match(/^\s*(.{1,24}?)\s*(?:就是|的意思是|指的是|说的是|＝|=)\s*(.{1,48})\s*$/)
    if (!m) continue
    const term = clean(m[1]).replace(/^(你说的|我说的|这个|那个)/, '').trim()
    const meaning = clean(m[2]).trim()
    if (!term || !meaning) continue
    if (term.length > MAX_TERM || meaning.length > MAX_MEANING) continue
    if (/^(我|你|他|她|它|这|那|谁|什么|怎么|为什么|哪个)$/.test(term)) continue
    if (/[？?]/.test(term + meaning)) continue
    out.push({ term, meaning })
  }
  return out
}

function fileFor(dir, gid) {
  const g = String(gid || '')
  if (!/^[1-9][0-9]{4,19}$/.test(g)) return ''
  return join(dir, g + '.jsonl')
}

function revokedFile(dir, gid) {
  const g = String(gid || '')
  if (!/^[1-9][0-9]{4,19}$/.test(g)) return ''
  return join(dir, g + '.revoked.jsonl')
}

export function appendGroupCorrections({ dir, gid, text, sourceEventId, author, at } = {}) {
  const corrections = extractGroupCorrections(text)
  if (!corrections.length || !sourceEventId || !fileFor(dir, gid)) return 0
  try {
    mkdirSync(dir, { recursive: true })
    const stamp = Number(at) || Date.now()
    for (const c of corrections) {
      const record = {
        term: c.term,
        meaning: c.meaning,
        sourceEventId: String(sourceEventId),
        author: String(author || ''),
        gid: String(gid),
        at: stamp,
        version: 1,
        hash: createHash('sha256').update([gid, sourceEventId, c.term, c.meaning, stamp].join('|')).digest('hex').slice(0, 24),
      }
      appendFileSync(fileFor(dir, gid), JSON.stringify(record) + '\n', 'utf8')
    }
    return corrections.length
  } catch { return 0 }
}

const scopedQQ = value => typeof value === 'string' && /^[1-9][0-9]{4,19}$/u.test(value)
const scopedMessage = value => typeof value === 'string' && /^-?[1-9][0-9]{0,19}$/u.test(value)
export function revokeGroupLexiconSource({ dir, gid, sourceEventId, at = Date.now(), account, author } = {}) {
  if (!dir || !gid || !sourceEventId) return false
  const scoped = account !== undefined || author !== undefined
  if (scoped && (!scopedQQ(account) || !scopedQQ(author) || !scopedMessage(String(sourceEventId)))) return false
  try {
    mkdirSync(dir, { recursive: true })
    const file = fileFor(dir, gid)
    const rf = revokedFile(dir, gid)
    if (!file || !rf) return false
    const terms = new Set()
    if (file && existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const r = JSON.parse(line)
          if (String(r.sourceEventId || '') === String(sourceEventId)) terms.add(String(r.term || ''))
        } catch {}
      }
    }
    appendFileSync(rf, JSON.stringify({ sourceEventId: String(sourceEventId), terms: [...terms], at: Number(at) || Date.now(),
      ...(scoped ? { account, author } : {}) }) + '\n', 'utf8')
    return true
  } catch { return false }
}

export function isGroupLexiconSourceActive({ dir, gid, sourceEventId, account, author, sources } = {}) {
  if (account !== undefined || author !== undefined || sources !== undefined) {
    const refs = sources ?? [{ id: sourceEventId, author }]
    if (!dir || !scopedQQ(account) || !Array.isArray(refs) || refs.length < 1 || refs.length > 32 ||
        refs.some(ref => !scopedMessage(ref?.id) || (ref.author !== undefined && !scopedQQ(ref.author)))) return null
    const file = revokedFile(dir, gid)
    if (!file) return null
    const wanted = new Set(refs.map(ref => `${ref.id}:${ref.author ?? ''}`))
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        const row = JSON.parse(line)
        if (row?.account === account && scopedQQ(row.author) &&
            (wanted.has(`${row.sourceEventId}:${row.author}`) || wanted.has(`${row.sourceEventId}:`))) return false
      }
      return true
    } catch (error) { return error?.code === 'ENOENT' ? true : null }
  }
  const id = String(sourceEventId || '')
  if (!id) return false
  try {
    const rf = revokedFile(dir, gid)
    if (!rf) return false
    if (!existsSync(rf)) return true
    let text = ''
    try { text = readFileSync(rf, 'utf8') } catch { return false }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try { if (String(JSON.parse(line).sourceEventId || '') === id) return false } catch { return false }
    }
  } catch {}
  return true
}

export function loadGroupLexicon({ dir, gid, asOf = Date.now() } = {}) {
  const file = fileFor(dir, gid)
  if (!file || !existsSync(file)) return []
  const cutoff = Number(asOf) || Date.now()
  const revoked = new Set()
  const revokedTerms = new Map()
  try {
    if (existsSync(revokedFile(dir, gid))) {
      const rf = revokedFile(dir, gid)
      if (!rf) return []
      let revText = ''
      try { revText = readFileSync(rf, 'utf8') } catch { return [] }
      for (const line of revText.split('\n')) {
        if (!line.trim()) continue
        try { const r = JSON.parse(line); revoked.add(String(r.sourceEventId || '')); for (const t of (r.terms || [])) revokedTerms.set(String(t), Math.max(revokedTerms.get(String(t)) || 0, Number(r.at) || 0)) } catch { return [] }
      }
    }
  } catch {}
  const rows = []
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const r = JSON.parse(line)
        if (!r || String(r.gid) !== String(gid)) continue
        if (Number(r.at || 0) > cutoff) continue
        if (revoked.has(String(r.sourceEventId || ''))) continue
        if (revokedTerms.has(String(r.term)) && Number(r.at || 0) <= revokedTerms.get(String(r.term))) continue
        if (!r.term || !r.meaning) continue
        rows.push(r)
      } catch {}
    }
  } catch { return [] }
  // Newest evidence per term; keep conflicting authors as evidence, never overwrite silently.
  const byTerm = new Map()
  for (const r of rows.sort((a, b) => Number(a.at || 0) - Number(b.at || 0))) {
    if (!byTerm.has(r.term)) byTerm.set(r.term, [])
    byTerm.get(r.term).push(r)
  }
  return [...byTerm.entries()].map(([term, list]) => ({ term, latest: list[list.length - 1], all: list }))
}

export function formatGroupLexiconBlock(entries, terms = []) {
  if (!Array.isArray(entries) || !entries.length) return ''
  const wanted = new Set((terms || []).map(String))
  const picked = wanted.size ? entries.filter(e => wanted.has(e.term)) : []
  if (!picked.length) return ''
  const lines = picked.map(e => {
    const meanings = [...new Set(e.all.map(x => x.meaning))]
    const ids = [...new Set(e.all.map(x => x.sourceEventId))].join(',')
    if (meanings.length > 1) return `- 「${e.term}」在本群有冲突解释：${meanings.map(x => `「${x}」`).join(' / ')}（证据消息 ${ids}）；不要当成唯一确定含义，必要时问清。`
    return `- 「${e.term}」在本群被明确解释为：${meanings[0]}（证据消息 ${ids}）`
  })
  return '## 本群刚刚确认的词义\n'
    + lines.join('\n')
    + '\n只用上面这些本群证据理解当前这句；没有列出的词不要猜，直接说不确定。不要编出处，不要把这个词义带到别的群或私聊。'
}
