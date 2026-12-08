// 她自己的声音：日记、主人夸奖记录、她自己写过的东西。只读/追加本地文件。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function createMemoryVoice({ dataDir, spaceDir, cfg = {}, log = () => {}, diarySourceOf } = {}) {
  const DIARY_DIR = join(dataDir, 'diary')
  const PRAISE_FILE = join(dataDir, 'seen-praise.json')

  function diaryPath(d = new Date()) {
    const p = n => String(n).padStart(2, '0')
    return join(DIARY_DIR, `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.jsonl`)
  }

  function diaryAdd(kind, text, extra = {}) {
    try {
      mkdirSync(DIARY_DIR, { recursive: true })
      const source = String((extra && extra.source) || diarySourceOf({ kind }))
      appendFileSync(diaryPath(), JSON.stringify({ t: Date.now(), kind, text: String(text).slice(0, 300), source, ...extra }) + '\n', 'utf8')
      return true
    } catch { return false }
  }

  function diaryRecent(n = 3) {
    try {
      const rows = []
      for (const back of [0, 1]) {
        const d = new Date(Date.now() - back * 86400000)
        const f = diaryPath(d)
        if (!existsSync(f)) continue
        for (const line of readFileSync(f, 'utf8').trim().split('\n').reverse()) {
          try { rows.push(JSON.parse(line)) } catch {}
          if (rows.length >= n) break
        }
        if (rows.length >= n) break
      }
      return rows.slice(0, n)
    } catch { return [] }
  }

  function loadPraise() {
    try { const d = JSON.parse(readFileSync(PRAISE_FILE, 'utf8')); return Array.isArray(d) ? d : [] } catch { return [] }
  }

  function addPraise(kind, text) {
    try {
      const list = loadPraise()
      const line = String(text || '').slice(0, 80)
      if (list.some(x => x.text === line)) return
      list.push({ kind, text: line, t: Date.now() })
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(PRAISE_FILE, JSON.stringify(list.slice(-40), null, 2), 'utf8')
    } catch {}
  }

  function praiseBlock() {
    try {
      const list = loadPraise().slice(-5)
      if (!list.length) return ''
      const lines = list.map(x => '- ' + x.text)
      return '## 主人说过的话（关于你写的东西，是真的发生过，别忘了）\n' + lines.join('\n')
        + '\n（他要是问起，就照这个答；也别反复主动提这件事）'
    } catch { return '' }
  }

  const workExcerpt = (text, limit) => text.trim().split('\n').filter(line => !/李雷/.test(line)).join('\n').slice(0, limit)

  // Runtime borrows one existing text work through Space's exact read port.
  // A named read rechecks that source without selecting a different latest file.
  const validWorkName = value => typeof value === 'string' && value.length <= 160 &&
    /^(?!\.)[^\\/:*?"<>|\u0000-\u001f]+\.txt$/iu.test(value)

  function readOwnWorkSample(space, name) {
    if (cfg.reply?.ownWordsBlock === false || cfg.space?.enabled === false) return null
    try {
      const file = name === undefined
        ? space.recentFiles('创作', 12).find(row => !row.isDir && row.size > 0 && validWorkName(row.name))?.name
        : name
      if (!validWorkName(file)) return null
      const result = space.readExact(`创作/${file}`)
      if (result?.ok !== true || typeof result.text !== 'string') return null
      const excerpt = workExcerpt(result.text, 160).replace(/[\uD800-\uDBFF]$/u, '').trim()
      return excerpt ? Object.freeze({ name: file, excerpt }) : null
    } catch { return null }
  }

  // P1 reuses the same exact, bounded reader. A named/related work wins;
  // an unrelated latest file is only suitable for an explicit recent-work ask.
  function readRelatedOwnWork(space, query, recentQuestion = false) {
    if (cfg.reply?.ownWordsBlock === false || cfg.space?.enabled === false) return null
    try {
      const text = String(query || '').normalize('NFKC')
      const rows = space.recentFiles('创作', 12).filter(row => !row.isDir && row.size > 0 && validWorkName(row.name))
      const matching = rows.filter(row => {
        const title = row.name.replace(/^\d{1,2}-\d{1,2}[-_ ]+/, '').replace(/\.txt$/iu, '').normalize('NFKC').trim()
        return text.includes(row.name.normalize('NFKC')) || (title.length >= 2 && text.includes(title))
      })
      if (matching.length > 1) return null
      const file = matching[0]?.name ?? (recentQuestion ? rows[0]?.name : undefined)
      return file ? readOwnWorkSample(space, file) : null
    } catch { return null }
  }

  // Only the old explicit observed-public-discovery category is independently
  // identifiable here. User speech, inferred old thoughts and missing source
  // labels do not become fresh personal facts through a diary timestamp.
  function readOwnDiscovery({ before, query = '', recentQuestion = false } = {}) {
    if (cfg.autonomy?.diaryInPrompt === false || !Number.isSafeInteger(before)) return null
    const text = String(query).normalize('NFKC')
    for (const row of diaryRecent(6)) {
      if (row?.kind !== 'saw' || row.source !== 'log' || row.eval === true || !Number.isSafeInteger(row.t) || row.t <= 0 || row.t >= before ||
          typeof row.text !== 'string' || !row.text.trim() || row.text.length > 300) continue
      // Old saw rows are public-video selection receipts, not conversation logs.
      try {
        const url = new URL(row.url)
        if (url.protocol !== 'https:' || !['www.bilibili.com', 'bilibili.com', 'b23.tv'].includes(url.hostname)) continue
      } catch { continue }
      const title = row.text.replace(/（播放[^）]*）$/, '').trim().slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '')
      if (title && (recentQuestion || (title.length >= 2 && text.includes(title.normalize('NFKC'))))) return Object.freeze({ at: row.t, title, source: 'log', kind: 'saw' })
    }
    return null
  }

  function ownWordsBlock() {
    try {
      if (cfg.reply?.ownWordsBlock === false) return ''
      const root = spaceDir
      const out = []
      try {
        const dir = join(root, '创作')
        const files = readdirSync(dir).filter(f => f.endsWith('.txt'))
          .map(f => ({ f, t: statSync(join(dir, f)).mtimeMs }))
          .sort((a, b) => b.t - a.t)
        if (files.length) {
          const txt = workExcerpt(readFileSync(join(dir, files[0].f), 'utf8'), 300)
          out.push(`《${files[0].f.replace(/\.txt$/, '')}》\n${txt}`)
        }
      } catch {}
      if (cfg.reply?.ownWordsDiary === true) {
        try {
          const d = new Date()
          const pad = n => String(n).padStart(2, '0')
          const p = join(root, '日记', `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.txt`)
          if (existsSync(p)) {
            const t = readFileSync(p, 'utf8').trim()
            out.push(`今天的日记（最后一段）\n${t.slice(-300)}`)
          }
        } catch {}
      }
      if (!out.length) return ''
      return '## 我自己写过的东西（不是别人教的）\n' + out.join('\n\n')
        + '\n（我只参考自己的语气和在意的事。不引用原文，不说「我写过」「我日记里」，也不把它当作正在发生。）'
    } catch { return '' }
  }

  return { diaryDir: DIARY_DIR, diaryPath, diaryAdd, diaryRecent, loadPraise, addPraise, praiseBlock, ownWordsBlock, readOwnWorkSample, readRelatedOwnWork, readOwnDiscovery }
}
