// One directory of human-authored Markdown, used by both the bundled complete
// role and local custom roles. Rules only choose text; they grant no permissions.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const TABLE_SCHEMA = 'qq-role-table-v1'
export const ATORI_TABLE_PATH = '人设表/亚托莉完整方案'
const SAFE_NAME = /^(?![. ])(?!.*\.\.)[\p{L}\p{N} _().·-]{1,75}\.md$/iu
const CUSTOM_ID = /^role-[a-f0-9]{24}$/u
const H = /^[a-f0-9]{64}$/u
const MAX_FILES = 64, MAX_TEXT = 32_000, MAX_TOTAL = 256_000
const MODULES = new Set(['voice','private','ownerWarm','topic','eq','notation','privilege','review','chatStyle','proactive','space','qzone','innerlife'])
const FIELDS = new Set(['schema','core','ownerOnly','rules','maxExtra','pairThreshold','modules','fallback','fileHashes','preset'])
const obj = x => !!x && typeof x === 'object' && !Array.isArray(x)
const own = (x,k) => Object.hasOwn(x,k)
const sha = buffer => createHash('sha256').update(buffer).digest('hex')
const quote = s => s.replace(/[.*+?^${}()|[\]\\]/gu,'\\$&')
const bad = msg => Object.assign(Error(msg),{code:'invalid_role_table'})
const utf8 = input => Buffer.byteLength(input, 'utf8')
const minmax = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi
export const validTableFileName = name => typeof name === 'string' && SAFE_NAME.test(name) &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)
function regular(path, cap) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > cap) throw bad('需要普通且大小受限的角色文件。')
  return readFileSync(path)
}
function directory(path) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw bad('角色目录不得为链接。')
}
function stripPrivate(text) {
  if (/<!--\s*OWNER_ONLY\s*-->/u.test(text.slice(0,200))) return ''
  let limit = Infinity
  const lines = []
  for (const line of text.split('\n')) {
    const h = /^(#{1,6})\s/u.exec(line)
    if (h && h[1].length <= limit) {
      limit = /【仅主人】|\[仅主人\]|仅主人可见|仅限主人/u.test(line) ? h[1].length : Infinity
    }
    if (limit === Infinity) lines.push(line)
  }
  return lines.join('\n').trim()
}
export function compileRoleTable(manifest, documents, { bundled = false } = {}) {
  if (!obj(manifest) || manifest.schema !== TABLE_SCHEMA || Object.keys(manifest).some(k => !FIELDS.has(k))) {
    throw bad('角色方案不符合版本，或包含不允许的配置字段。')
  }
  if ((!bundled && (own(manifest,'preset') || own(manifest,'fileHashes') || own(manifest,'pairThreshold'))) ||
      !Array.isArray(documents) || !documents.length || documents.length > MAX_FILES) throw bad('目录需要 1–64 个 Markdown；自建角色不接受运行配置。')
  const all = new Map(), names = new Set()
  let bytes = 0
  for (const d of documents) {
    const { name, text } = d || {}
    if (!validTableFileName(name) || names.has(name.normalize('NFC').toLowerCase()) || typeof text !== 'string' || !text.trim() ||
        utf8(text) > MAX_TEXT || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) throw bad('角色表包含重名、非法名称、空件或过大的文件。')
    bytes += utf8(text)
    if (bytes > MAX_TOTAL) throw bad('角色表合计不能超过 256 KB。')
    all.set(name, text); names.add(name.normalize('NFC').toLowerCase())
  }
  const namesFrom = (values, label, max = MAX_FILES) => {
    if (!Array.isArray(values) || values.length > max || new Set(values).size !== values.length || values.some(x => !all.has(x))) {
      throw bad(label+'引用了不存在或重复的 Markdown。')
    }
    return [...values]
  }
  const core = namesFrom(manifest.core, '常驻文件', 16)
  if (!core.length) throw bad('至少选一个常驻文件。')
  const ownerOnly = namesFrom(manifest.ownerOnly ?? [], '仅管理者文件')
  const maxExtra = manifest.maxExtra ?? 2
  if (!minmax(maxExtra,0,6)) throw bad('每轮附加文件数须为 0–6。')
  const modules = {}
  if (!obj(manifest.modules ?? {}) || Object.keys(manifest.modules ?? {}).some(k => !MODULES.has(k))) throw bad('模块名不受支持。')
  for (const [key, name] of Object.entries(manifest.modules || {})) modules[key] = namesFrom([name],'模块 '+key)[0]
  const fallback = manifest.fallback === undefined ? core[0] : namesFrom([manifest.fallback],'入口稿')[0]
  const inputRules = manifest.rules ?? []
  if (!Array.isArray(inputRules) || inputRules.length > 60) throw bad('按需规则最多 60 条。')
  const rules = inputRules.map(rule => {
    if (!obj(rule) || Object.keys(rule).some(k => !['keywords','match','files','requireFight'].includes(k)) ||
        (rule.requireFight !== undefined && typeof rule.requireFight !== 'boolean')) throw bad('按需规则格式无效。')
    const files = namesFrom(rule.files,'按需文件',12)
    if (!files.length) throw bad('每条规则至少选择一个文件。')
    if (bundled) {
      if (typeof rule.match !== 'string' || !rule.match || rule.match.length > 800) throw bad('内置匹配规则无效。')
      try { new RegExp(rule.match) } catch { throw bad('内置规则表达式无效。') }
      return { match:rule.match, files, ...(rule.requireFight !== undefined ? { requireFight:rule.requireFight } : {}) }
    }
    if (own(rule,'match') || !Array.isArray(rule.keywords) || !rule.keywords.length || rule.keywords.length > 32 ||
        rule.keywords.some(x => typeof x !== 'string' || !x.trim() || x.length > 45)) throw bad('自建规则用 keywords 文字列表；不要输入正则表达式。')
    return { keywords:rule.keywords.map(x=>x.trim()), files }
  })
  if (bundled && (!obj(manifest.fileHashes) || Object.keys(manifest.fileHashes).length !== all.size || !obj(manifest.preset))) throw bad('内置角色方案缺少校验清单或设置。')
  if (bundled) for (const [name,text] of all) if (!H.test(manifest.fileHashes[name] || '') || sha(text) !== manifest.fileHashes[name]) {
    throw bad('完整人设源件校验失败：'+name)
  }
  const metadata = { schema:TABLE_SCHEMA, core, ownerOnly, rules, maxExtra, modules, fallback,
    ...(bundled ? { pairThreshold:manifest.pairThreshold, fileHashes:manifest.fileHashes, preset:manifest.preset } : {}) }
  const used = new Set([...core,...rules.flatMap(r=>r.files),...Object.values(modules),fallback])
  function content(name) { return all.get(name) || '' }
  function publicContent(name) { return ownerOnly.includes(name) ? '' : stripPrivate(content(name)) }
  const routing = { enabled:true, core, ownerOnly, maxExtra, pairThreshold:bundled ? manifest.pairThreshold : undefined,
    rules:rules.map(rule => ({ files:rule.files, match:bundled ? rule.match : rule.keywords.map(quote).join('|'),
      ...(rule.requireFight !== undefined ? { requireFight:rule.requireFight } : {}) })) }
  return Object.freeze({ bundled, metadata, routing, content, publicContent, modules, count:all.size,
    unused:[...all.keys()].filter(n=>!used.has(n)), publicCoreText:core.map(publicContent).filter(Boolean).join('\n\n') })
}
function readObject(file, cap) {
  const raw = regular(file,cap)
  let value
  try { value = JSON.parse(raw.toString('utf8')) } catch { throw bad('角色方案 JSON 格式错误。') }
  if (!obj(value)) throw bad('角色方案 JSON 需要一个对象。')
  return { raw, value }
}
export function readRoleTable(home, roleId, release = {}) {
  if (roleId === 'atori' && own(release,'atoriTableSha256')) {
    if (!H.test(release.atoriTableSha256)) throw bad('完整版角色标记无效。')
    const folder = resolve(home,'..',ATORI_TABLE_PATH)
    directory(folder)
    const { raw, value } = readObject(join(folder,'角色方案.json'), 512_000)
    if (sha(raw) !== release.atoriTableSha256 || !obj(value.fileHashes)) throw bad('完整版亚托莉角色方案没有通过校验。')
    const names = Object.keys(value.fileHashes)
    if (!names.length || names.length > MAX_FILES || names.some(n=>!validTableFileName(n))) throw bad('完整版角色文件清单无效。')
    const files = names.map(name=>({name,text:regular(join(folder,name),MAX_TEXT).toString('utf8')}))
    return compileRoleTable(value,files,{bundled:true})
  }
  if (!CUSTOM_ID.test(roleId || '')) return null
  const d = join(home,'role-tables'), file = join(d,roleId+'.json')
  if (!existsSync(file)) return null
  directory(d)
  const { value } = readObject(file, 400_000)
  return compileRoleTable(value.manifest,value.files)
}
export function checkCustomRoleTable(value) {
  if (!obj(value)) throw bad('多文件角色缺少方案和文件。')
  return compileRoleTable(value.manifest,value.files)
}
export function saveCustomRoleTable(home, id, value) {
  if (!CUSTOM_ID.test(id)) throw bad('本机多文件角色 ID 无效。')
  const t = checkCustomRoleTable(value)
  const dir = join(home,'role-tables')
  mkdirSync(dir,{recursive:true}); directory(dir)
  writeFileSync(join(dir,id+'.json'),JSON.stringify({manifest:t.metadata,files:value.files.map(({name,text})=>({name,text}))})+'\n',{flag:'wx',mode:0o600})
  return t
}
