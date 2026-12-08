// 文件索引 + 只读读取：本地文件，不联网。
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function buildFileIndex({ index, cfg = {}, log = () => {}, now = Date.now } = {}) {
  const F = cfg.fileFind || {}
  if (!index || F.enabled === false || index.scanning) return
  if (now() - index.builtAt < (F.refreshMin ?? 60) * 60000 && index.paths.length) return
  index.scanning = true
  const out = []
  const skip = new Set((F.skipDirs || []).map(x => String(x).toLowerCase()))
  const maxFiles = F.maxFiles ?? 150000
  const t0 = now()
  let truncated = false
  const walk = (dir, depth) => {
    if (truncated || depth > 8 || now() - t0 > 20000) { truncated = true; return }
    let items = []
    try { items = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const it of items) {
      const full = join(dir, it.name)
      if (it.isDirectory()) {
        if (skip.has(it.name.toLowerCase())) continue
        walk(full, depth + 1)
      } else if (it.isFile()) {
        out.push(full)
        if (out.length >= maxFiles) { truncated = true; return }
      }
    }
  }
  for (const root of (F.roots || ['D:\\'])) { try { walk(root, 0) } catch {} }
  index.paths = out
  index.builtAt = now()
  index.complete = !truncated
  index.scanning = false
  log(`[找文件] 索引 ${out.length} 个文件${truncated ? '（截断，查找时现场补）' : ''}，用时 ${Math.round((now() - t0) / 1000)} 秒`)
}

export function readLocalSafe(p, { cfg = {} } = {}) {
  const F = cfg.fileRead || {}
  if (F.enabled === false) return { ok: false, text: '本地文件读取是关着的' }
  let real
  try { real = realpathSync(p) } catch { return { ok: false, text: '这个路径不存在' } }

  const norm = x => String(x).toLowerCase().replace(/[\\/]+$/, '')
  const allow = (F.allowDirs || []).map(norm)
  const inAllow = [real, p].filter(Boolean).map(norm).some(low =>
    allow.some(d => low === d || low.startsWith(d + '\\')))
  if (!inAllow) return { ok: false, text: '这个目录不在允许范围里' }

  const name = real.split(/[\\/]/).pop().toLowerCase()
  if ((F.blockNames || []).some(b => name === String(b).toLowerCase())) return { ok: false, text: '这个文件不给看' }
  if ((F.blockExt || []).some(e => name.endsWith(String(e).toLowerCase()))) return { ok: false, text: '这类文件不给看' }
  if (/secret|credential|password|token|apikey|api_key/i.test(name)) return { ok: false, text: '这个名字的文件不给看' }

  try {
    const st = statSync(real)
    if (st.isDirectory()) {
      const items = readdirSync(real).slice(0, 40)
      return { ok: true, kind: 'dir', text: `目录里有：${items.join('、')}` }
    }
    if (st.size > (F.maxKB ?? 256) * 1024) return { ok: false, text: '文件太大了，不读' }
    const buf = readFileSync(real)
    if (buf.includes(0)) return { ok: false, text: '这是二进制文件，读不了' }
    const txt = buf.toString('utf8').slice(0, F.maxChars ?? 1500)
    return { ok: true, kind: 'file', text: txt }
  } catch { return { ok: false, text: '读的时候出错了' } }
}
