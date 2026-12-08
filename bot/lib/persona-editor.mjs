// 人设表编辑器：只读写安装目录「人设表」里的 Markdown，本身不授予任何权限。
// 保存后可以把整个目录登记成角色库里的候选人设（不自动切换当前角色）。
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { randomBytes } from 'node:crypto'
import { checkCustomRoleTable } from './role-tables.mjs'
import { releaseMarker } from './release-runtime.mjs'
import { savedCard } from './persona-card.mjs'

export const BUILTIN_TABLE = '亚托莉完整方案'
const TABLE = /^(?!\.)[\p{L}\p{N} _().·-]{1,40}$/u
const ENTRY = /^(?!\.)\d{2,3}-[^\\/:*?"<>|\u0000-\u001f]{1,60}\.md$/u
const MAX_BYTES = 32_000
const MAP_FILE = '.candidates.json'
const ROLE_ID = /^role-[a-f0-9]{24}$/u
const fail = (msg, code = 400) => Object.assign(Error(msg), { statusCode: code })
const isDir = p => { try { const s = lstatSync(p); return s.isDirectory() && !s.isSymbolicLink() } catch { return false } }
const isFile = p => { try { const s = lstatSync(p); return s.isFile() && !s.isSymbolicLink() } catch { return false } }
const number = name => { const m = /^(\d{2,3})-/u.exec(name); return m ? Number(m[1]) : Number.POSITIVE_INFINITY }
const stem = name => name.replace(/^\d{2,3}-/u, '').replace(/\.md$/iu, '').trim()
export const sortEntries = names => [...names].sort((a, b) => {
  const na = number(a), nb = number(b)
  return na === nb ? a.localeCompare(b, 'zh-CN') : na - nb
})
function atomic(file, text) {
  const tmp = file + '.' + randomBytes(4).toString('hex') + '.tmp'
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}
function tableDir(root, table, { create = false, write = false } = {}) {
  if (typeof table !== 'string' || !TABLE.test(table)) throw fail('人设集名称不合法：1–40 个字符，不能以点开头，也不能带路径符号。')
  if (write && table === BUILTIN_TABLE) throw fail('内置完整方案是只读的（有校验清单，改动会让角色加载失败）。', 403)
  const base = resolve(root), dir = resolve(base, table)
  if (dir === base || !dir.startsWith(base + sep)) throw fail('人设集路径越界。')
  if (!existsSync(dir) && create) mkdirSync(dir, { recursive: false })
  if (!isDir(dir)) throw fail('人设集不存在，先新建一个。', 404)
  return dir
}
function entryPath(root, table, name, opts = {}) {
  if (typeof name !== 'string' || !ENTRY.test(name)) throw fail('条目名不合法：用「00-名字.md」，2–3 位编号开头。')
  const dir = tableDir(root, table, opts)
  const file = join(dir, name)
  if (!file.startsWith(dir + sep)) throw fail('条目路径越界。')
  return { dir, file }
}
function readMap(root) {
  try {
    const value = JSON.parse(readFileSync(join(resolve(root), MAP_FILE), 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch { return {} }
}
function cardName(table) {
  let name = String(table).normalize('NFC').replace(/[^\p{L}\p{N} _·-]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 32)
  if (name && !/^[\p{L}\p{N}]/u.test(name)) name = '角色 ' + name
  name = name.slice(0, 32).trim()
  if (!name || !/\p{L}/u.test(name) || /^(?:bot|qq|机器人|你|我|他|她|大家|各位|主人)$/iu.test(name)) name = '自建人设'
  return name
}
function cardDescription(files) {
  const text = String(files[0]?.text || '').replace(/^#.*$/gmu, '').replace(/\s+/gu, ' ').trim()
  return (text || ('本机人设表：' + (files[0]?.name || ''))).slice(0, 900)
}
export function listTables(root) {
  const base = resolve(root)
  if (!isDir(base)) return []
  const mapping = readMap(root)
  const out = []
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const dir = join(base, entry.name)
    if (!isDir(dir)) continue
    let names = []
    try { names = readdirSync(dir).filter(name => /\.md$/iu.test(name) && isFile(join(dir, name))) } catch { continue }
    const builtin = entry.name === BUILTIN_TABLE
    // 只认人设集：至少有一个「00-名字.md」式编号条目，避免把 bot/runtime/意见 当成人设集。
    if (!builtin && !names.some(name => number(name) !== Number.POSITIVE_INFINITY)) continue
    out.push({
      name: entry.name, builtin,
      candidate: !builtin && ROLE_ID.test(String(mapping[entry.name] || '')) ? mapping[entry.name] : '',
      files: sortEntries(names).map(name => ({ name, size: lstatSync(join(dir, name)).size })),
    })
  }
  return out.sort((a, b) => a.builtin === b.builtin ? a.name.localeCompare(b.name, 'zh-CN') : (a.builtin ? 1 : -1))
}
export function readEntry(root, table, name) {
  const { file } = entryPath(root, table, name)
  if (!isFile(file)) throw fail('没有这个条目。', 404)
  return { name, content: readFileSync(file, 'utf8') }
}
export function writeEntry(root, table, name, content) {
  const { file } = entryPath(root, table, name, { write: true })
  if (!isFile(file)) throw fail('没有这个条目，先新建。', 404)
  if (typeof content !== 'string') throw fail('缺少正文内容。')
  const text = content.replace(/\r\n/gu, '\n')
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw fail('单个条目最多 32 KB（角色表也是这个上限）。')
  atomic(file, text)
  return { name, size: Buffer.byteLength(text, 'utf8') }
}
export function createTable(root, name) {
  const dir = tableDir(root, name, { create: true, write: true })
  const core = join(dir, '00-核心.md')
  if (!existsSync(core)) atomic(core, '# 00-核心\n\n')
  return { name, files: sortEntries(readdirSync(dir).filter(n => /\.md$/iu.test(n) && isFile(join(dir, n)))) }
}
function nextNumber(dir) {
  const numbers = readdirSync(dir).map(number).filter(Number.isFinite)
  return numbers.length ? Math.min(Math.max(...numbers) + 1, 999) : 0
}
export function createEntry(root, table, rawName, after = '') {
  const dir = tableDir(root, table, { write: true })
  let name = String(rawName || '').trim()
  if (!name) name = '新条目'
  if (/^\d{1,3}$/u.test(name)) name += '-新条目'
  name = name.replace(/^(\d{1,2})-/u, (_, digits) => digits.padStart(2, '0') + '-')
  if (!/^\d{2,3}-/u.test(name)) {
    // 有选中条目就先接在它后面；那个编号被占了才排到末尾。
    const used = new Set(readdirSync(dir).map(number).filter(Number.isFinite))
    const afterNumber = after ? number(after) : Number.POSITIVE_INFINITY
    let next = Number.isFinite(afterNumber) ? afterNumber + 1 : null
    if (next === null || used.has(next)) next = used.size ? Math.max(...used) + 1 : 0
    name = String(Math.min(next, 999)).padStart(2, '0') + '-' + name
  }
  if (!/\.md$/iu.test(name)) name += '.md'
  if (!ENTRY.test(name)) throw fail('条目名不合法：2–3 位编号 + 名称，最多 60 个字符，不能带路径符号。')
  const file = join(dir, name)
  if (!file.startsWith(dir + sep)) throw fail('条目路径越界。')
  if (existsSync(file)) throw fail('已经有同名条目。')
  const used = readdirSync(dir).filter(existing => number(existing) === number(name) && existing !== name)
  if (used.length) throw fail('编号 ' + String(number(name)).padStart(2, '0') + ' 已经被「' + used[0] + '」用了，换一个编号。')
  atomic(file, '# ' + stem(name) + '\n\n')
  return { name }
}
export function deleteEntry(root, table, name) {
  const { file } = entryPath(root, table, name, { write: true })
  if (!isFile(file)) throw fail('没有这个条目。', 404)
  unlinkSync(file)
  return { name }
}
export function registerCandidate(root, home, table) {
  if (!releaseMarker(home)) throw fail('只有 NapAtri 安装目录能登记候选人设。', 409)
  const dir = tableDir(root, table, { write: true })
  const names = sortEntries(readdirSync(dir).filter(name => /\.md$/iu.test(name) && isFile(join(dir, name))))
  if (!names.length) throw fail('这个目录还没有 .md 条目。')
  const files = names.map(name => ({ name, text: readFileSync(join(dir, name), 'utf8') }))
  let value = null
  const plan = join(dir, '角色方案.json')
  if (isFile(plan)) {
    try {
      const raw = readFileSync(plan, 'utf8')
      if (Buffer.byteLength(raw, 'utf8') <= 400_000) {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.schema === 'qq-role-table-v1') value = { manifest: parsed, files }
      }
    } catch {}
  }
  if (!value) {
    const core = names.slice(0, 16)
    value = {
      manifest: {
        schema: 'qq-role-table-v1', core, ownerOnly: [], maxExtra: 2, modules: {},
        rules: names.slice(16).map(name => ({ keywords: [stem(name).slice(0, 45) || name.slice(0, 45)], files: [name] })),
      },
      files,
    }
  }
  let compiled
  try { compiled = checkCustomRoleTable(value) } catch (error) { throw fail('登记失败：' + error.message) }
  const mapping = readMap(root)
  const id = ROLE_ID.test(String(mapping[table] || '')) ? mapping[table] : 'role-' + randomBytes(12).toString('hex')
  let card
  try { card = savedCard({ name: cardName(table), description: cardDescription(files) }) }
  catch { card = savedCard({ name: cardName(table), description: '本机人设表：' + table }) }
  const roleDir = join(home, 'role-tables'), cardDir = join(home, 'profiles')
  mkdirSync(roleDir, { recursive: true })
  mkdirSync(cardDir, { recursive: true })
  atomic(join(roleDir, id + '.json'), JSON.stringify({ manifest: compiled.metadata, files }) + '\n')
  atomic(join(cardDir, id + '.json'), JSON.stringify(card, null, 2) + '\n')
  mapping[table] = id
  atomic(join(resolve(root), MAP_FILE), JSON.stringify(mapping, null, 2) + '\n')
  return { id, files: files.length, card }
}

// 离线格式检查：只标出「模型可能读不出来」的地方，不替用户改写。
const BAD_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u
export function inspectEntry(content) {
  const issues = []
  const push = (line, msg) => issues.push({ line, msg })
  if (typeof content !== 'string' || !content.trim()) { push(0, '文件是空的。'); return issues }
  const lines = content.replace(/\r\n/gu, '\n').split('\n')
  lines.forEach((raw, index) => {
    const line = index + 1
    if (BAD_CHARS.test(raw)) push(line, '含控制字符，多半是复制时带进来的不可见字符。')
    if (/\t/u.test(raw)) push(line, '含制表符，建议改成空格。')
    if (/[ \u3000]+$/u.test(raw)) push(line, '行尾有多余空格。')
    if (/^\s+/u.test(raw) && raw.trim()) push(line, '行首有空格，Markdown 可能把它当成代码块。')
    if (/([，。！？、；：])\1+/u.test(raw)) push(line, '有连续标点（比如「。。」「，，」）。')
    if (/[。！？]\s*[，、；：]/u.test(raw)) push(line, '标点顺序不对：句号后面又接了逗号或顿号。')
    if (/@/u.test(raw)) push(line, '含「@」这类多余符号。')
    if (/^[。，、；：！？.…]+$/u.test(raw.trim())) push(line, '整行只有标点。')
    const text = raw.replace(/^#+\s*/u, '').replace(/^[-*+]\s+/u, '').replace(/^\d+[.)]\s+/u, '').trim()
    if (text && text.length > 40 && !/[。！？…；：]$/u.test(text) && !/[，,]/u.test(text)) push(line, '长句没有断句，模型可能读成一整段。')
    if (text && text.length > 12 && /[，,]/u.test(text) && !/[。！？…；：]$/u.test(text) && !/^[#\-*+>]/u.test(raw.trim())) push(line, '这句话没写完就结束了（缺句号）。')
    const opens = (raw.match(/[（【《「]/gu) || []).length
    const closes = (raw.match(/[）】》」]/gu) || []).length
    if (opens !== closes) push(line, '括号或引号不成对。')
  })
  const first = lines.find(line => line.trim())
  if (first && !/^#\s/u.test(first.trim())) push(0, '第一个非空行建议用「# 标题」开头。')
  if (first && /^#\s*\d+\s*$/u.test(first.trim())) push(0, '标题只有编号，没有名字。')
  return issues.slice(0, 20)
}
