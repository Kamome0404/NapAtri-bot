// 本地文件查找/资料匹配：只读；不建索引、不读文件内容。
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

export function createFileTools({ fileFind = {}, fileIndex = { paths: [] }, materialsDir, now = Date.now } = {}) {
  const skip = new Set((fileFind.skipDirs || []).map(x => String(x).toLowerCase()))
  const limit = fileFind.results ?? 5

  function walkFind(keyword, budgetMs = fileFind.budgetMs ?? 5000) {
    const kw = String(keyword || '').toLowerCase()
    if (!kw) return []
    const hits = []
    const t0 = now()
    const walk = (dir, depth) => {
      if (hits.length >= limit || depth > 8 || now() - t0 > budgetMs) return
      let items = []
      try { items = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const it of items) {
        if (hits.length >= limit || now() - t0 > budgetMs) return
        const full = join(dir, it.name)
        if (it.isDirectory()) {
          if (skip.has(it.name.toLowerCase())) continue
          walk(full, depth + 1)
        } else if (it.isFile() && it.name.toLowerCase().includes(kw)) {
          hits.push(full)
        }
      }
    }
    for (const root of (fileFind.roots || ['D:\\'])) { try { walk(root, 0) } catch {} }
    return hits
  }

  function searchFiles(keyword) {
    const kw = String(keyword || '').trim()
    if (kw.length < 2) return []
    if (Array.isArray(fileIndex.paths) && fileIndex.paths.length) {
      const hit = fileIndex.paths.filter(p => p.toLowerCase().includes(kw.toLowerCase())).slice(0, limit)
      if (hit.length) return hit
    }
    return walkFind(kw, fileFind.budgetMs ?? 5000).slice(0, limit)
  }

  function materialsList() {
    if (!materialsDir) return []
    try { return readdirSync(materialsDir).filter(f => !f.startsWith('.') && f !== 'README.md') } catch { return [] }
  }

  function matchMaterial(text) {
    const t = String(text || '')
    for (const f of materialsList()) {
      const stem = f.replace(/\.[^.]+$/, '')
      if (t.includes(f) || (stem.length >= 2 && t.includes(stem))) return f
    }
    return ''
  }

  return { walkFind, searchFiles, materialsList, matchMaterial }
}
