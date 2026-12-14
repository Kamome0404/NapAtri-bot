/**
 * NapAtri · 本地控制台
 * 启动：node bot/webui.mjs
 * 打开：http://127.0.0.1:3011
 * 只监听 127.0.0.1，不对外网开放
 */
import { createServer } from 'node:http'
import { appendFileSync, closeSync, readFileSync, writeFileSync, readdirSync, statSync, lstatSync, unlinkSync, openSync, readSync, fstatSync, renameSync, existsSync, mkdirSync, copyFileSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile, spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { sourceOf as diarySourceOf } from './lib/diarysource.mjs'
import { createInstallRoutes, directModelRequest } from './lib/install-web.mjs'
import { initInstall, installationKey, installStatePaths, modelBase, preparedRelease, releaseBootIssues, releaseMarker } from './lib/release-runtime.mjs'
import { capabilityCredentialAddressChanged } from './lib/model-api-route.mjs'
// 2026-12-05 诊断：与 main.mjs 共用 bot/data/boot-diagnostics.log
import { diag } from './lib/boot-diag.mjs'
import { readNapcatIdentity } from './lib/release-roster.mjs'
import { readQqRegistry } from './lib/qq-access-config.mjs'
import { inspectLauncher } from './lib/qq-launchers.mjs'
import { ensureNapCatOneBot } from './lib/napcat-onebot.mjs'
import { portableFeatureRoute, portableFeatureStamp } from './lib/release-feature-spec.mjs'
import { astrBotViewRequestKind, createAstrBotBridge } from './lib/portable-astrbot.mjs'
import { RELEASE_MEDIA_DOCTOR_PATH, releaseMediaDoctorReply } from './lib/release-media-doctor.mjs'
import { listTables, readEntry, writeEntry, createEntry, createTable, deleteEntry, registerCandidate, inspectEntry } from './lib/persona-editor.mjs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
// All subprocesses stay hidden; polling must not flash a console or block the HTTP loop.

const ENTRY = fileURLToPath(import.meta.url)
const HERE = dirname(ENTRY)
const ROOT = join(HERE, '..')
const CFG = join(HERE, 'config.json')
const installed = !!releaseMarker(HERE)
const installId = installed ? installationKey(HERE) : ''
if (installed && !process.argv.includes('--check-install')) initInstall(HERE)
const PERSONA = join(ROOT, '人设表')
const NODE = process.execPath
const MAIN = join(HERE, 'main.mjs')
const START = join(HERE, 'atri-pilot', 'atri-pilot-start.ps1')
const STOP = join(HERE, 'atri-pilot', 'atri-pilot-stop.mjs')
const readJSON = (p, d = {}) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
// P7/P8：NapCat 的二维码与日志都在它的安装目录里，路径取当前接入的启动器路径。
const napcatShell = () => {
  try {
    const c = readJSON(CFG)
    const list = Array.isArray(c?.qqAccess?.profiles) ? c.qqAccess.profiles : []
    const row = list.find(x => x.id === c?.qqAccess?.activeId) || list[0]
    if (row?.launcher !== 'napcat') return ''
    const dir = String(row?.launcherPath || '').trim()
    if (dir && existsSync(dir)) return dir
  } catch {}
  return ''
}
// 2026-12-08：NapCat 自己的 fileLog 不一定会落盘，日志面板回退到启动器输出。
function launcherLogLines(dir, max = 200) {
  for (const file of [join(dir, '..', 'napatri-launcher.log'), join(dir, 'napatri-launcher.log')]) {
    try {
      const raw = readFileSync(file, 'utf8').replace(/\u001b\[[0-9;]*m/gu, '')
      const lines = raw.split(/\r?\n/).map(line => line.replace(/\s+$/u, '')).filter(line => line.trim() && !/[▄█]/u.test(line)).slice(-max)
      if (lines.length) return lines
    } catch {}
  }
  return []
}
const ASTR_LIMITS = join(HERE, 'data', 'astrbot-compat', 'limits.json')
const ASTR_LIMIT_DEFAULTS = Object.freeze({ eventSend: false, backgroundSend: true, commandSend: true, noticeSend: true })
function readAstrLimits() {
  const raw = readJSON(ASTR_LIMITS, {})
  const out = {}
  for (const [key, fallback] of Object.entries(ASTR_LIMIT_DEFAULTS)) out[key] = typeof raw?.[key] === 'boolean' ? raw[key] : fallback
  return out
}
function writeAstrLimits(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('插件边界设置格式不正确。')
  const allowed = new Set(Object.keys(ASTR_LIMIT_DEFAULTS))
  for (const [key, value] of Object.entries(input)) {
    if (!allowed.has(key)) throw Error('未知的插件边界设置：' + key)
    if (typeof value !== 'boolean') throw Error('插件边界开关必须是布尔值。')
  }
  const next = { ...readAstrLimits(), ...input }
  mkdirSync(dirname(ASTR_LIMITS), { recursive: true })
  writeFileSync(ASTR_LIMITS, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  return next
}
const bootCfg = readJSON(CFG)
const localPort = (v, fallback) => Number.isInteger(v) && v >= 1024 && v <= 65535 ? v : fallback
const PORT = localPort(bootCfg.webui?.uiPort ?? bootCfg.webui?.port, 3011)
const URL_LOCAL = `http://127.0.0.1:${PORT}`
const API = 'http://127.0.0.1:' + localPort(bootCfg.webui?.apiPort, 3010)
const HEALTH = installed ? 'qq-framework-webui' : 'atori-local-webui'
const astrBotConsole = installed ? createAstrBotBridge(HERE) : null
const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`])
const allowedOrigins = new Set([URL_LOCAL, `http://localhost:${PORT}`])
const VOICE_OUT = join(ROOT, 'tools', 'tts', 'out')
const RVC_OUT = join(ROOT, '她唱的歌')
async function livePaths() {
  if (!installed) return null
  const st = await api('/api/status', {timeout:2500})
  if (!st.ok || st.install?.key !== installId || st.install?.connection?.kind === 'official' || !st.install?.botUid) throw Object.assign(Error('只有经过核验的 OneBot 实例可读取对应角色的本地记录。'), {statusCode:409})
  const cfg = configSnapshot().cfg
  if (st.install.profile !== cfg.installation.profile || (st.install.ownerUid || '') !== (cfg.installation.ownerUid || '')) {
    throw Object.assign(Error('配置与实际运行的角色或管理者不同。'), {statusCode:409})
  }
  return installStatePaths(HERE,{...cfg.installation,botUid:st.install.botUid})
}
const ASSETS = new Map([
  ['/assets/coast.css', ['coast.css', 'text/css; charset=utf-8']],
  ['/assets/coast.js', ['coast.js', 'text/javascript; charset=utf-8']],
  ...['bench','night','tabs','objects','whale0','whale1'].map(id => [`/assets/coast-${id}.png`, [`coast-${id}.png`, 'image/png']]),
  ['/assets/atri-rest.webp', ['atri-rest.webp', 'image/webp']],
  ['/assets/atri-rest-poster.webp', ['atri-rest-poster.webp', 'image/webp']],
  ['/assets/napatri-hero.gif', ['napatri-hero.gif', 'image/gif']],
  ['/assets/napatri-hero-still.png', ['napatri-hero-still.png', 'image/png']],
  ['/assets/napatri-mark.png', ['napatri-mark.png', 'image/png']],
  ['/assets/astrbot-console.js', ['astrbot-console.js', 'text/javascript; charset=utf-8']],
  ['/assets/napatri-intro-poses.webp', ['napatri-intro-poses.webp', 'image/webp']],
  ['/assets/full-features.js', ['full-features.js', 'text/javascript; charset=utf-8']],
  ['/assets/option-help-copy.js', ['option-help-copy.js', 'text/javascript; charset=utf-8']],
  ['/assets/option-help.js', ['option-help.js', 'text/javascript; charset=utf-8']],
  ['/assets/option-help.css', ['option-help.css', 'text/css; charset=utf-8']],
  ['/assets/operation-feedback.js', ['operation-feedback.js', 'text/javascript; charset=utf-8']],
  ['/assets/feedback-happy.webp', ['feedback-happy.webp', 'image/webp']],
  ['/assets/feedback-ohno.webp', ['feedback-ohno.webp', 'image/webp']],
  ['/assets/feedback-question.webp', ['feedback-question.webp', 'image/webp']],
])
const READ_CONTROLS = new Set(['/api/hippocampus/status', '/api/memory/stats', '/api/qzone/list', '/api/space', '/api/spacetask', '/api/rvc/jobs'])
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const object = v => !!v && typeof v === 'object' && !Array.isArray(v)
const unsafeKey = k => ['__proto__', 'prototype', 'constructor'].includes(k)
const secretKey = k => /^(qqaccess|appsecret|prompttext|apikey|accesskey|privatekey|secretkey|apisecret|token|accesstoken|refreshtoken|controltoken|secret|password|authorization|cookie)$/i.test(k.replace(/[-_]/g, ''))
function publicConfig(value) {
  if (Array.isArray(value)) return value.map(publicConfig)
  if (!object(value)) return value
  return Object.fromEntries(Object.entries(value).filter(([k]) => !secretKey(k) && !unsafeKey(k)).map(([k, v]) => [k, publicConfig(v)]))
}
const modelRevisionKey = randomBytes(32)
const modelVersion = cfg => createHmac('sha256', modelRevisionKey).update(JSON.stringify(cfg.llm ?? null)).digest('hex')
function configSnapshot() {
  let raw, cfg
  try { raw = readFileSync(CFG, 'utf8') }
  catch (error) { throw Object.assign(Error('无法读取本机配置。'), { code: error.code }) }
  try { cfg = JSON.parse(raw) } catch { throw Error('本机配置的 JSON 格式无效。') }
  if (!object(cfg)) throw Error('配置文件不是 JSON 对象')
  return { raw, cfg, version: sha(raw) }
}
function configView(snap) {
  const c = snap.cfg
  return { ok: true, cfg: publicConfig(c), version: snap.version, modelVersion: modelVersion(c), secrets: {
    llmKey: !!credentials(c), napcatToken: !!c.napcat?.token, controlToken: !!c.webui?.controlToken,
  } }
}
function patchIsAllowed(value, at = []) {
  if (Array.isArray(value)) return value.every(v => patchIsAllowed(v, [...at, '[]']))
  if (!object(value)) return true
  return Object.entries(value).every(([k, v]) => !unsafeKey(k) &&
    (!secretKey(k) || (at.length === 1 && at[0] === 'llm' && k === 'apiKey' && typeof v === 'string' && !!v.trim())) &&
    patchIsAllowed(v, [...at, k]))
}
// Status uses the same fingerprints as the original bot API. The config one only covers the documented subset.
let fileDigest = null
function mainDigest() {
  try {
    const st = statSync(MAIN), stamp = `${st.mtimeMs}:${st.size}`
    if (fileDigest?.stamp !== stamp) fileDigest = { stamp, value: sha(readFileSync(MAIN)).slice(0, 16) }
    return fileDigest.value
  } catch { return null }
}
const configDigest = cfg => sha(JSON.stringify({ sceneRecallV2: cfg.sceneRecallV2 || null, model: cfg.llm?.model || '',
  owners: cfg.owners || [], memory: cfg.hippocampusShadow || null })).slice(0, 16)
const readText = (p) => { try { return readFileSync(p, 'utf8') } catch { return '' } }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/* ---------------- 机器人进程管理 ---------------- */
let processProbe, processResult = null, processCheckedAt = 0
function botRunning(fresh = false) {
  if (!fresh && Date.now() - processCheckedAt < 4500) return Promise.resolve(processResult)
  if (processProbe) return processProbe
  const q = value => "'" + value.replace(/'/g, "''") + "'"
  const supervisor = join(HERE, 'atri-pilot', 'atri-pilot-supervisor.mjs')
  const script = `@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and ($_.CommandLine.Contains(${q(supervisor)}) -or $_.CommandLine.Contains(${q(MAIN)})) }).Count`
  processProbe = new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', timeout: 4200, windowsHide: true }, (error, stdout) => {
      processResult = error || !/^\d+$/.test(String(stdout).trim()) ? null : Number(String(stdout).trim()) > 0
      processCheckedAt = Date.now()
      resolve(processResult)
    })).finally(() => { processProbe = null })
  return processProbe
}
async function stopBot() {
  if (await botRunning(true) === false) return true
  if (installed) {
    const status = await api('/api/status', { timeout: 1800 })
    if (status.install?.key !== installId) return false
    const r = await post('/api/bot/quit', {}, { timeout: 11_000 })
    if (!r.ok) return false
    const end = Date.now() + 23000
    do { await delay(600); if (await botRunning(true) === false) return true } while (Date.now() < end)
    return false
  }
  try { await new Promise((resolve, reject) => execFile(NODE, [STOP], { timeout: 30000, windowsHide: true }, error => error ? reject(error) : resolve())) }
  catch { return false }
  return await botRunning(true) === false
}
async function startBot() {
  if (await botRunning(true) === true) return true
  if (installed) return new Promise(resolve => {
    const diagLog = join(HERE, 'data', 'boot-diagnostics.log')
    const append = (tag, text) => { try { appendFileSync(diagLog, `[${new Date().toISOString()}] [ui-spawn ${tag}] ${text}`) } catch {} }
    const child = spawn(NODE, [MAIN], { cwd: HERE, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    try {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', d => append('out', d))
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', d => append('err', d))
    } catch {}
    child.once('spawn', () => { child.unref(); resolve(true) })
    child.once('error', (e) => { append('error', (e?.stack || e?.message || String(e)) + '\n'); resolve(false) })
    child.once('exit', (code, sig) => append('exit', `code=${code} signal=${sig}\n`))
  })
  if (!existsSync(START)) return false
  // Preserve the existing supervised entry and its memory wiring. Quote arguments with spaces for Start-Process.
  const q = (v) => `'${String(v).replace(/'/g, "''")}'`
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', `"${START}"`, '-NodePath', `"${NODE}"`]
  const command = `Start-Process -FilePath 'powershell.exe' -ArgumentList @(${args.map(q).join(',')}) -WorkingDirectory ${q(HERE)} -WindowStyle Hidden`
  try {
    await new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-Command', command],
      { timeout: 20000, windowsHide: true }, error => error ? reject(error) : resolve()))
    return true
  } catch { return false }
}
async function ensureNapCatForward() {
  if (!installed) return { ok: true, changed: false }
  let active
  try { active = readQqRegistry(configSnapshot().cfg).active } catch { return { ok: true, changed: false } }
  if (!active || active.kind !== 'onebot' || active.direction !== 'forward' || active.launcher !== 'napcat' || !active.launcherPath) {
    return { ok: true, changed: false }
  }
  try {
    // An independent service owns its configuration. Never edit it from a saved legacy path.
    if(inspectLauncher('napcat',active.launcherPath)?.entry!=='NapCatQQ-Desktop.exe')return {ok:true,changed:false}
    const result = await ensureNapCatOneBot({ launcherPath: active.launcherPath, wsUrl: active.wsUrl, expectedBot: active.expectedBot, token: active.token })
    if (result.changed) diag('napcat onebot auto-fix', { ok: result.ok, account: result.account, msg: result.msg })
    return result
  } catch (error) {
    return { ok: false, changed: false, msg: '自动检查 NapCat OneBot 端口失败：' + String(error?.message || error).slice(0, 140) }
  }
}
let botAction = false
const installRoutes = createInstallRoutes({ home: HERE, configPath: CFG, installed, snapshot: configSnapshot,
  canChange: async () => !botAction && !existsSync(join(HERE,'data','bot.lock')) && await botRunning(true) === false &&
    !botAction && !existsSync(join(HERE,'data','bot.lock')),
  async probeOneBot(row) {
    const state = await api('/api/status',{timeout:900})
    if (state.install?.key === installId && state.install?.connection?.id === row.id && state.connected) return true
    if (row.direction !== 'forward') return false
    let id
    try { id = await readNapcatIdentity(row,{timeout:1800}) } catch { return false }
    if (row.expectedBot && id !== row.expectedBot) throw Error('该地址已登录另一个 QQ，未另行拉起登录器。')
    return !!id
  },
})

/* ---------------- 控制 API 代理 ---------------- */
function autonomyHeaders(extra = {}) {
  const headers = Object.assign({}, extra)
  const cfg = readJSON(CFG, {})
  const token = String(cfg?.webui?.controlToken || '')
  if (token) headers.authorization = 'Bearer ' + token
  return headers
}
async function api(path, opt = {}) {
  const { timeout = 200000, signal, ...init } = opt
  try {
    const headers = path.startsWith('/api/') ? autonomyHeaders(init.headers) : { ...init.headers }
    const timeoutSignal = AbortSignal.timeout(timeout)
    const r = await fetch(API + path, { ...init, headers, redirect:'error', signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal })
    const data = await r.json()
    return !r.ok && data.ok !== false ? { ...data, ok: false, status: r.status } : data
  } catch (e) { return { ok: false, msg: e.name === 'TimeoutError' ? '控制 API 响应超时' : '无法连接机器人控制 API' } }
}
const post = (path, body, opt) => api(path, { ...opt, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
function baseUrl(value) {
  const v = String(value || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '')
  try {
    const u = new URL(v)
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash
      ? u.href.replace(/\/+$/, '') : ''
  } catch { return '' }
}
function credentials(c) { return String(c.llm?.apiKey || (installed ? process.env.BOT_LLM_API_KEY : process.env.DEEPSEEK_API_KEY) || '').trim() }
async function modelRequest(route, b) {
  const { cfg } = configSnapshot()
  if (installed) return directModelRequest(route.endsWith('/models') ? 'models' : 'test', cfg, b)
  const configured = baseUrl(cfg.llm?.baseUrl)
  const target = b.baseUrl ? baseUrl(b.baseUrl) : configured
  if (!target) return { ok: false, msg: '请填写不含凭据或查询串的 HTTP(S) 接口地址' }
  let key = String(b.apiKey || '').trim()
  if (!key && target !== configured) return { ok: false, msg: '接口地址已更改。请输入该地址的新 Key；不会把已存密钥发给其他地址。' }
  if (!key) key = credentials(cfg)
  if (!key && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(target).hostname)) return { ok: false, msg: '未配置 API Key' }
  // The old bot API substitutes its boot-time secret for an empty key. Always pass a non-secret local placeholder instead.
  const r = await post(route, { baseUrl: target, model: String(b.model || cfg.llm?.model || ''), apiKey: key || 'local' })
  const redact = value => typeof value === 'string' && key ? value.replaceAll(key, '[已隐藏]') : value
  if (!r.ok) return { ok: false, msg: redact(r.msg || r.error || '模型接口不可用'), status: r.status }
  if (route.endsWith('/models')) {
    const models = Array.isArray(r.models) ? r.models.map(redact) : []
    return { ok: true, models, count: models.length }
  }
  return { ok: true, sample: redact(r.sample), ms: r.ms, model: redact(r.model) }
}
function secretEntries(value, at = [], found = new Map()) {
  if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) {
    if (secretKey(k)) found.set(JSON.stringify([...at, k]), JSON.stringify(v))
    else secretEntries(v, [...at, k], found)
  }
  return found
}
function planConfigWrite(body, current, options = {}) {
  const patch = body.cfg, modelOnly = Object.hasOwn(body, 'modelVersion')
  if (modelOnly && (!object(patch) || Object.keys(patch).length !== 1 || !object(patch.llm) ||
      Object.entries(patch.llm).some(([k,v]) => !['baseUrl','model','apiKey'].includes(k) || typeof v !== 'string'))) {
    return { code: 400, ok: false, msg: 'API 配置只能修改模型、接口地址和 Key。' }
  }
  if (modelOnly ? body.modelVersion !== modelVersion(current.cfg) : body.version !== current.version) {
    return modelOnly
      ? { code: 409, ok: false, error: 'model_config_changed', msg: '模型配置在别处发生了变化，没有覆盖；本页输入仍保留。' }
      : { code: 409, ok: false, msg: '配置已在别处修改，请重新读取后再保存。' }
  }
  if (!options.allowDedicated && installed && object(patch) && ['installation','owners','atoriRuntime','napcat','webui','qqAccess','media','space','qzone','proactiveV5','voice','ear'].some(key=>Object.hasOwn(patch,key))) {
    return { code: 400, ok: false, msg: '角色、QQ 范围及可选模块请在专用页面保存；不要通过高级 JSON 改写。' }
  }
  if (!object(patch) || !patchIsAllowed(patch)) return { code: 400, ok: false, msg: '配置格式错误；密钥只可从指定输入框更新。' }
  for (const key of ['llm', 'napcat', 'webui']) {
    if (Object.hasOwn(patch, key) && !object(patch[key])) return { code: 400, ok: false, msg: key + ' 必须是对象。' }
  }
  const next = deepMerge(current.cfg, patch)
  if (capabilityCredentialAddressChanged(current.cfg.llm, next.llm)) {
    return { code: 400, ok: false, msg: '更换工具或看图的地址时，请在本机配置文件中同时更换该地址的 Key。不会复用原密钥。' }
  }
  const secrets = secretEntries(next)
  for (const [key, value] of secretEntries(current.cfg)) {
    if (key !== '["llm","apiKey"]' && secrets.get(key) !== value) return { code: 400, ok: false, msg: '保存会覆盖受保护凭据，已取消。' }
  }
  if (Object.hasOwn(patch.llm || {}, 'baseUrl') && next.llm.baseUrl !== current.cfg.llm?.baseUrl) {
    if (!(installed ? modelBase(next.llm.baseUrl) : baseUrl(next.llm.baseUrl))) return { code: 400, ok: false, msg: '模型 API 地址无效。' }
    if (baseUrl(next.llm.baseUrl) !== baseUrl(current.cfg.llm?.baseUrl) && credentials(current.cfg) && !patch.llm.apiKey) {
      return { code: 400, ok: false, msg: '更换接口地址时请在 API 配置中同时填写新 Key。' }
    }
  }
  if (JSON.stringify(next) === JSON.stringify(current.cfg)) return { ...configView(current), msg: '未变更配置', changed: false }
  const output = JSON.stringify(next, null, 2) + '\n'
  return { next, output }
}

const configWriteBackoff = process.platform === 'win32' ? [60, 120, 240, 440, 680] : []
const configAccessBusy = error => process.platform === 'win32' && ['EBUSY', 'EPERM', 'EACCES'].includes(error?.code)

async function saveConfig(body, options = {}) {
  let staged, version
  function discard() {
    if (!staged) return
    try { unlinkSync(staged) } catch {}
    staged = undefined
  }
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        const current = configSnapshot()
        const change = planConfigWrite(body, current, options)
        const reloadOtherSettings = Object.hasOwn(body, 'modelVersion') && body.version !== current.version
        if (!change.output) return reloadOtherSettings && change.ok ? { ...change, reloadOtherSettings } : change
        if (!staged || current.version !== version) {
          discard()
          const tmp = join(HERE, `.config-webui-${randomUUID()}.tmp`)
          const fd = openSync(tmp, 'wx', 0o600)
          staged = tmp
          try {
            try { writeFileSync(fd, change.output, 'utf8') } finally { closeSync(fd) }
          } catch (error) { discard(); throw error }
          version = current.version
        }
        renameSync(staged, CFG)
        staged = undefined
        return { ...configView({ cfg: change.next, version: sha(change.output) }), msg: '已保存；变更在机器人下次启动时加载。', changed: true, reloadOtherSettings }
      } catch (error) {
        if (!configAccessBusy(error)) throw error
        if (attempt >= configWriteBackoff.length) return { code: 423, ok: false, error: 'config_busy', msg: '配置文件仍被占用或不允许写入，原文件没有改动。输入已保留，可直接重试保存。' }
        // Keep the complete temp file for a short sharing violation. Re-read
        // and re-check the appropriate revision after every asynchronous wait.
        await delay(configWriteBackoff[attempt])
      }
    }
  } finally { discard() }
}
const dateKey = d => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
async function readDiary(date = dateKey(new Date())) {
  const parsed = new Date(date + 'T12:00:00')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(+parsed) || dateKey(parsed) !== date) return null
  const DIARY_DIR = join((await livePaths())?.data || join(HERE,'data'), 'diary')
  const file = join(DIARY_DIR, `${date}.jsonl`)
  let rows = [], skipped = 0, truncated = false
  if (existsSync(file)) {
    if (!lstatSync(file).isFile()) return null
    const fd = openSync(file, 'r')
    try {
      const size = fstatSync(fd).size, limit = Math.min(size, 256 * 1024)
      const buf = Buffer.alloc(limit)
      const text = buf.subarray(0, readSync(fd, buf, 0, limit, size - limit)).toString('utf8')
      const lines = text.split('\n')
      if (limit < size) { truncated = true; lines.shift() }
      for (let i = lines.length - 1; i >= 0; --i) {
        if (!lines[i].trim()) continue
        if (rows.length === 120) { truncated = true; break }
        try {
          const row = JSON.parse(lines[i])
          if (row?.eval === true) continue
          if (typeof row?.text !== 'string') { skipped++; continue }
          rows.push({ t: Number.isSafeInteger(row.t) ? row.t : null, kind: String(row.kind || '未知').slice(0, 45),
            source: diarySourceOf(row), text: row.text.slice(0, 2400) })
        } catch { skipped++ }
      }
    } finally { closeSync(fd) }
  }
  const dates = existsSync(DIARY_DIR) ? readdirSync(DIARY_DIR, { withFileTypes: true })
    .filter(e => e.isFile() && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(e.name)).map(e => e.name.slice(0, -6)).sort().reverse().slice(0, 120) : []
  return { ok: true, date, dates, rows, skipped, truncated }
}

/* ---------------- HTTP ---------------- */
const json = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(obj))
}
const text = (res, code, body, type = 'text/plain; charset=utf-8') => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}

async function proxyInstalledFeature(req,res,u) {
  const route=portableFeatureRoute(u.pathname)
  if (!installed || !route) return json(res,404,{ok:false,error:'feature_route_unknown'})
  if (req.method!==route.method) return json(res,405,{ok:false,error:'method_not_allowed'})
  if (u.search.length>1200) return json(res,400,{ok:false,error:'invalid_feature_query'})
  const configured=configSnapshot().cfg, active=readQqRegistry(configured).active
  const runtime=await api('/api/status',{timeout:1800}), i=runtime.install
  if (active.kind!=='onebot' || !runtime.ok || i?.key!==installId || i.profile!==configured.installation?.profile || i.connection?.id!==active.id ||
      !i.botUid || (active.expectedBot && i.botUid!==active.expectedBot) || (i.ownerUid || '')!==(configured.installation?.ownerUid || '') || !runtime.boot?.pid) {
    return json(res,409,{ok:false,msg:'先启动并核验当前 OneBot，或检查是否打开了同一安装。'})
  }
  const binary=route.name==='artifact', ctrl=new AbortController(), timeout=route.name==='run'?240000:route.name==='tts-preview'||route.name==='drawing-run'?190000:route.name==='ollama-warm'?130000:15000
  const close=()=>ctrl.abort()
  res.once('close',close)
  try {
    const headers=autonomyHeaders({'x-napatri-scope':portableFeatureStamp(i,runtime.boot.pid)})
    const body=route.method==='POST'?JSON.stringify(await bodyOf(req,24_576)):undefined
    if (body) headers['content-type']='application/json'
    const r=await fetch(API+u.pathname+u.search,{method:route.method,headers,body,redirect:'error',signal:AbortSignal.any([ctrl.signal,AbortSignal.timeout(timeout)])})
    const type=String(r.headers.get('content-type') || ''), length=Number(r.headers.get('content-length') || 0)
    if (binary && r.ok) {
      if (!r.body || !['audio/wav','audio/mpeg'].includes(type) || !Number.isSafeInteger(length) || length<1 || length>64*1024*1024) {
        await r.body?.cancel();return json(res,502,{ok:false,error:'artifact_response_invalid'})
      }
      res.writeHead(200,{'content-type':type,'content-length':length,'cache-control':'no-store','x-content-type-options':'nosniff'})
      await pipeline(Readable.fromWeb(r.body),res);return
    }
    if (!r.body || !type.startsWith('application/json') || length>4_450_000) {
      await r.body?.cancel();return json(res,502,{ok:false,error:'feature_response_invalid'})
    }
    const parts=[];let total=0
    for await (const chunk of r.body) {
      total+=chunk.byteLength
      if (total>4_450_000) throw Error('feature response too large')
      parts.push(chunk)
    }
    return json(res,r.status,JSON.parse(Buffer.concat(parts).toString('utf8')))
  } catch(e) {
    if (res.destroyed) return
    if (res.headersSent) {res.destroy();return}
    return json(res,e.statusCode || 503,{ok:false,msg:e.statusCode?e.message:'操作结果未确认，请查看当前状态，不要重复提交。'})
  } finally { res.off('close',close) }
}

/* ---- 表情包管理：分组 + 标签/随机，只动本机目录，不经过 QQ ---- */
const STICKER_IMAGE_RE = /\.(png|jpe?g|gif|webp)$/i
const stickerImageName = n => typeof n === 'string' && STICKER_IMAGE_RE.test(n) && !n.startsWith('.') && !['manifest.json', 'meta.json'].includes(n)
function stickerPathsNow() {
  let data = ''
  try {
    const cfg = readJSON(CFG, {}), i = cfg.installation || {}
    const base = join(HERE, 'data', 'profiles', String(i.profile || ''))
    const accounts = existsSync(base)
      ? readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)
      : []
    const account = i.botUid
      ? `${i.botUid}-${i.ownerUid || 'unmanaged'}`
      : (accounts.find(a => i.ownerUid && a.endsWith('-' + i.ownerUid)) || accounts[0] || '')
    if (account) data = join(base, account, 'data', 'stickers')
    else data = join(installStatePaths(HERE, i).data, 'stickers')
  } catch {}
  return { data, packed: join(HERE, 'stickers', '新') }
}
function stickerImagesIn(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isFile() && stickerImageName(e.name)).map(e => e.name)
  } catch { return [] }
}
function stickerWritableBase() {
  const { data, packed } = stickerPathsNow()
  if (!data) throw Object.assign(Error('当前角色没有可写的表情目录'), { statusCode: 409 })
  if (!stickerImagesIn(data).length) {
    const names = stickerImagesIn(packed)
    if (names.length) {
      try {
        mkdirSync(data, { recursive: true })
        for (const n of names) if (!existsSync(join(data, n))) copyFileSync(join(packed, n), join(data, n))
      } catch {}
    }
  }
  mkdirSync(data, { recursive: true })
  return data
}
function stickerGroupName(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (name === '默认') return '默认'
  if (!name || name.length > 20 || !/^[\u4e00-\u9fa5A-Za-z0-9 _-]+$/u.test(name)) return ''
  return name
}
function stickerGroupState() {
  const { data, packed } = stickerPathsNow()
  for (const dir of [data, packed]) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, '.groups.json'), 'utf8'))
      if (raw && typeof raw === 'object') return raw
    } catch {}
  }
  return {}
}
function stickerActiveGroup() {
  return stickerGroupName(stickerGroupState().active) || '默认'
}
function stickerGroupNames() {
  const { data } = stickerPathsNow()
  const dirs = []
  try {
    for (const e of readdirSync(data, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'old-stickers' || !stickerGroupName(e.name)) continue
      dirs.push(e.name)
    }
  } catch {}
  return ['默认', ...dirs]
}
function stickerReadGroup(group) {
  const name = stickerGroupName(group) || stickerActiveGroup()
  const { data, packed } = stickerPathsNow()
  if (name !== '默认') return join(data, name)
  return stickerImagesIn(data).length ? data : (stickerImagesIn(packed).length ? packed : data)
}
function stickerWritableGroup(group) {
  const name = stickerGroupName(group) || stickerActiveGroup()
  const base = stickerWritableBase()
  const dir = name === '默认' ? base : join(base, name)
  mkdirSync(dir, { recursive: true })
  return dir
}
function writeStickerState(patch) {
  const base = stickerWritableBase()
  const next = { ...stickerGroupState(), ...patch }
  if (!stickerGroupName(next.active)) next.active = '默认'
  writeFileSync(join(base, '.groups.json'), JSON.stringify(next, null, 2) + '\n', 'utf8')
  return next
}
const stickerTagList = name => String(name).replace(/\.[^.]+$/, '').replace(/\s*\(\d+\)$/, '')
  .split(/[，,、;；/|\s]+/).map(x => x.trim().replace(/^[\d.]+/, '').replace(/\d+$/, ''))
  .filter(x => /^[\u4e00-\u9fa5]{1,8}$/.test(x) && !['表情', '图片', '动画表情', '其他'].includes(x))
function cleanStickerTags(tags) {
  const out = []
  for (const raw of Array.isArray(tags) ? tags : []) {
    const t = String(raw ?? '').trim()
    if (!/^[\u4e00-\u9fa5]{1,8}$/.test(t)) continue
    if (!out.includes(t)) out.push(t)
    if (out.length >= 6) break
  }
  return out
}
function stickerFileName(raw) {
  const base = basename(String(raw || '')).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '').replace(/\s+/g, ' ').trim()
  const m = base.match(/^(.*?)(\.(png|jpe?g|gif|webp))$/i)
  if (!m) return null
  const tags = stickerTagList(m[1] + '.png')
  if (!tags.length) return { stem: '未分类', ext: '.' + m[3].toLowerCase() }
  return { stem: tags.join('，'), ext: '.' + m[3].toLowerCase() }
}
function uniqueStickerName(dir, stem, ext) {
  let name = stem + ext, n = 2
  while (existsSync(join(dir, name))) name = stem + ' (' + (n++) + ')' + ext
  return name
}
const stickerMime = n => /\.png$/i.test(n) ? 'image/png' : /\.gif$/i.test(n) ? 'image/gif' : /\.webp$/i.test(n) ? 'image/webp' : 'image/jpeg'

// Native Views run in an opaque-origin iframe and call their registered API
// through the parent SDK. Only the page-token asset routes are readable by
// that opaque origin; all existing console origin/permission checks stay put.
async function serveAstrBotView(req,res,u,kind) {
  const method=req.method
  if(kind==='asset'?!['GET','HEAD'].includes(method):!['GET','POST','PUT','PATCH','DELETE'].includes(method))return text(res,405,'method not allowed')
  if(Number(req.headers['content-length']||0)>128*1024*1024)return text(res,413,'plugin upload too large')
  const controller=new AbortController(), abort=()=>controller.abort()
  res.once('close',abort)
  try {
    const response=await astrBotConsole.pageRequest(u,{method,headers:req.headers,
      ...(['GET','HEAD'].includes(method)?{}:{body:req}),signal:controller.signal})
    if(!response)return text(res,503,'AstrBot native view host is not ready')
    res.statusCode=response.status
    const names=['content-type','content-disposition']
    if(kind==='asset')names.push('content-security-policy','x-frame-options','cross-origin-resource-policy','access-control-allow-origin')
    for(const name of names){const value=response.headers.get(name);if(value)res.setHeader(name,value)}
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    if(kind==='api')res.setHeader('Content-Security-Policy',"sandbox; default-src 'none'; frame-ancestors 'none'")
    if(method==='HEAD'||!response.body)return res.end()
    await pipeline(Readable.fromWeb(response.body),res)
  }catch(error){
    if(!res.headersSent&&!res.destroyed)return text(res,502,'原插件页面或接口暂未返回，请重新打开页面。')
    if(!res.destroyed)res.destroy()
  }finally{res.off('close',abort)}
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  const p = u.pathname

  // Local-only webui: reject DNS-rebinding Hosts and cross-site Origins.
  const host = String(req.headers.host || '')
  if (!allowedHosts.has(host)) return text(res, 403, 'bad host')
  const origin = String(req.headers.origin || '')
  const viewKind=astrBotConsole?astrBotViewRequestKind(p):''
  if(viewKind==='asset'){
    // Assets carry an independent plugin+view token verified by AstrBot. Module
    // imports inside sandboxed frames legitimately present Origin: null.
    if(origin && origin!=='null' && !allowedOrigins.has(origin))return text(res,403,'bad origin')
    return await serveAstrBotView(req,res,u,viewKind)
  }
  if (origin && !allowedOrigins.has(origin)) return text(res, 403, 'bad origin')
  const fetchSite = String(req.headers['sec-fetch-site'] || '')
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return text(res, 403, 'bad fetch site')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')

  try {
    if (installed && p.startsWith('/api/stickers')) {
      const active = stickerActiveGroup()
      if (p === '/api/stickers' && req.method === 'GET') {
        const group = stickerGroupName(u.searchParams.get('group')) || active
        const dir = stickerReadGroup(group)
        const items = stickerImagesIn(dir).map(name => {
          const full = join(dir, name)
          let size = 0, mtime = 0
          try { const s = statSync(full); size = s.size; mtime = s.mtimeMs } catch {}
          return { name, tags: stickerTagList(name), size, mtime,
            url: '/api/stickers/file?group=' + encodeURIComponent(group) + '&name=' + encodeURIComponent(name) }
        }).sort((a, b) => a.name.localeCompare(b.name, 'zh'))
        return json(res, 200, { ok: true, groups: stickerGroupNames(), active, group,
          tagMatch: stickerGroupState().tagMatch !== false,
          dir, source: group === '默认' && dir !== stickerPathsNow().data ? 'package' : 'data', items })
      }
      if (p === '/api/stickers/file' && req.method === 'GET') {
        const group = stickerGroupName(u.searchParams.get('group')) || active
        const name = basename(String(u.searchParams.get('name') || ''))
        if (!stickerImageName(name)) return text(res, 400, 'bad sticker name')
        const file = join(stickerReadGroup(group), name)
        if (!existsSync(file)) return text(res, 404, 'sticker not found')
        const buf = readFileSync(file)
        res.writeHead(200, { 'content-type': stickerMime(name), 'content-length': buf.length, 'cache-control': 'private, max-age=60' })
        return res.end(buf)
      }
      if (p === '/api/stickers/groups' && req.method === 'POST') {
        const b = await bodyOf(req, 1024 * 1024)
        const action = String(b.action || '')
        const name = stickerGroupName(b.name)
        if (!name) return json(res, 400, { ok: false, error: 'bad_group_name', msg: '分组名需要 1–20 个字，只能用中文、字母、数字、空格、_ 或 -。' })
        if (action === 'select') {
          if (!stickerGroupNames().includes(name)) return json(res, 404, { ok: false, error: 'group_missing', msg: '这个分组已经不存在。' })
          writeStickerState({ active: name })
          return json(res, 200, { ok: true, active: name, groups: stickerGroupNames() })
        }
        if (action === 'create') {
          if (name === '默认') return json(res, 400, { ok: false, error: 'group_exists', msg: '「默认」分组已经存在。' })
          if (stickerGroupNames().includes(name)) return json(res, 409, { ok: false, error: 'group_exists', msg: '这个分组已经存在。' })
          const base = stickerWritableBase()
          mkdirSync(join(base, name), { recursive: true })
          writeStickerState({ active: name })
          return json(res, 200, { ok: true, active: name, groups: stickerGroupNames() })
        }
        return json(res, 400, { ok: false, error: 'bad_group_action', msg: '分组操作只支持 create / select。' })
      }
      if (p === '/api/stickers/settings' && req.method === 'POST') {
        const b = await bodyOf(req, 1024 * 1024)
        if (typeof b.tagMatch !== 'boolean') return json(res, 400, { ok: false, error: 'bad_tag_match', msg: '标签匹配开关需要 true 或 false。' })
        writeStickerState({ tagMatch: b.tagMatch })
        return json(res, 200, { ok: true, tagMatch: b.tagMatch })
      }
      if (p === '/api/stickers/tags' && req.method === 'POST') {
        const b = await bodyOf(req, 1024 * 1024)
        const group = stickerGroupName(b.group) || active
        const name = basename(String(b.name || ''))
        if (!stickerImageName(name)) return json(res, 400, { ok: false, error: 'bad_sticker_name', msg: '文件名不是可管理的表情图片。' })
        const tags = cleanStickerTags(b.tags)
        if (!tags.length) return json(res, 400, { ok: false, error: 'bad_sticker_tags', msg: '标签需要 1–6 个中文词，每个 1–8 个字。' })
        const dir = stickerWritableGroup(group), src = join(dir, name)
        if (!existsSync(src)) return json(res, 404, { ok: false, error: 'sticker_missing', msg: '这个表情已经不在当前分组。' })
        const ext = (name.match(/\.[^.]+$/) || [''])[0].toLowerCase()
        const destName = uniqueStickerName(dir, tags.join('，'), ext)
        if (destName !== name) renameSync(src, join(dir, destName))
        return json(res, 200, { ok: true, name: destName, tags, group })
      }
      if (p === '/api/stickers/remove' && req.method === 'POST') {
        const b = await bodyOf(req, 1024 * 1024)
        const group = stickerGroupName(b.group) || active
        const names = (Array.isArray(b.names) ? b.names : []).map(n => basename(String(n || ''))).filter(stickerImageName).slice(0, 100)
        if (!names.length) return json(res, 400, { ok: false, error: 'no_sticker_selected', msg: '没有选中要移除的表情。' })
        const dir = stickerWritableGroup(group)
        const oldDir = join(stickerWritableBase(), 'old-stickers', group === '默认' ? '默认' : group)
        mkdirSync(oldDir, { recursive: true })
        const removed = [], missing = []
        for (const name of names) {
          const src = join(dir, name)
          if (!existsSync(src)) { missing.push(name); continue }
          const ext = (name.match(/\.[^.]+$/) || [''])[0].toLowerCase()
          const stem = name.replace(/\.[^.]+$/, '')
          renameSync(src, join(oldDir, uniqueStickerName(oldDir, stem, ext)))
          removed.push(name)
        }
        return json(res, 200, { ok: removed.length > 0, removed, missing, group, msg: removed.length ? '已移到 old-stickers。' : '没有可移除的文件。' })
      }
      if (p === '/api/stickers/upload' && req.method === 'POST') {
        const b = await bodyOf(req, 96 * 1024 * 1024)
        const group = stickerGroupName(b.group) || active
        const rows = (Array.isArray(b.files) ? b.files : []).slice(0, 50)
        if (!rows.length) return json(res, 400, { ok: false, error: 'no_files', msg: '没有选择图片。' })
        const dir = stickerWritableGroup(group), added = [], errors = []
        for (const row of rows) {
          const meta = stickerFileName(row?.name)
          if (!meta) { errors.push(String(row?.name || '未命名') + '：文件名无法识别'); continue }
          let b64 = String(row?.data || '').replace(/^data:[^;]+;base64,/i, '')
          let buf
          try { buf = Buffer.from(b64, 'base64') } catch { errors.push(meta.stem + meta.ext + '：图片编码无效'); continue }
          if (!buf.length) { errors.push(meta.stem + meta.ext + '：文件为空'); continue }
          if (buf.length > 8 * 1024 * 1024) { errors.push(meta.stem + meta.ext + '：超过 8 MB'); continue }
          const name = uniqueStickerName(dir, meta.stem, meta.ext)
          writeFileSync(join(dir, name), buf, { mode: 0o600 })
          added.push(name)
        }
        return json(res, 200, { ok: added.length > 0, added, errors, group, msg: added.length ? '已添加 ' + added.length + ' 张。' : '没有添加成功。' })
      }
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/') {
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
      return text(res, 200, installed ? portablePage(u.searchParams.get('intro') === '1') : PAGE, 'text/html; charset=utf-8')
    }
    if (p === '/api/webui/health' && req.method === 'GET') return json(res, 200, { ok: true, app: HEALTH, brand: 'NapAtri', port: PORT, ...(installed ? { install: installId } : {}) })
    if (p === RELEASE_MEDIA_DOCTOR_PATH) {
      const result = releaseMediaDoctorReply({ installed, method:req.method, search:u.search, snapshot:configSnapshot })
      if (result.code === 405) res.setHeader('Allow','GET')
      return json(res,result.code,result.body)
    }
    if(viewKind==='api')return await serveAstrBotView(req,res,u,viewKind)
    if (p === '/api/astrbot/limits') {
      if (!installed) return json(res, 404, { ok: false, msg: '仅 NapAtri 便携版提供插件边界。' })
      if (req.method === 'GET') return json(res, 200, { ok: true, limits: readAstrLimits() })
      if (req.method !== 'POST') return json(res, 405, { ok: false, msg: '插件边界需要 GET 或 POST。' })
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { ok: false, msg: '请从本机插件页提交。' })
      try {
        const body = await bodyOf(req, 4096)
        return json(res, 200, { ok: true, limits: writeAstrLimits(body) })
      } catch (error) { return json(res, 400, { ok: false, msg: String(error?.message || error).slice(0, 160) }) }
    }
    if (p.startsWith('/api/astrbot/')) {
      if (!astrBotConsole) return json(res,404,{ok:false,msg:'仅 NapAtri 便携版提供插件组件。'})
      const action=p.slice('/api/astrbot/'.length)
      const reads=['status','plugins','market','view-entry'], writes=['start','stop','install','enable','config','retry-failed','restart-retry']
      if (!(reads.includes(action) || writes.includes(action))) return json(res,404,{ok:false,msg:'未知的插件入口。'})
      if (req.method !== (reads.includes(action)?'GET':'POST')) return json(res,405,{ok:false,msg:'请求方式不正确。'})
      if (req.method==='POST' && !String(req.headers['content-type']||'').startsWith('application/json'))
        return json(res,415,{ok:false,msg:'请从本机插件页提交。'})
      const body=req.method==='POST'?await bodyOf(req,128*1024):{}
      const result=await astrBotConsole.consoleRoute(action,{query:u.searchParams,body})
      return json(res,200,result)
    }
    if (p.startsWith('/api/features/')) return await proxyInstalledFeature(req,res,u)
    if (p.startsWith('/api/install/qq/snow-desk/') || ['/api/install/qq/health','/api/install/qq/nap-check'].includes(p)) {
      res.setHeader('Cache-Control','no-store')
      if(req.method!=='POST'|| !allowedOrigins.has(origin) || !/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,403,{ok:false,msg:'请从本机接入页操作。'})
    }
    if (p === '/api/install' || p.startsWith('/api/install/')) {
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once('close', abort)
      try {
        const result = await installRoutes.handle(p, { method: req.method, query: u.searchParams, body: req.method === 'POST' ? await bodyOf(req, ['/api/install/media','/api/install/space'].includes(p) ? 24_576 : undefined) : {}, signal: controller.signal })
        if (!res.destroyed) return json(res, result.code, result.body)
        return
      } finally { res.off('close', abort) }
    }
    if (installed && (p === '/api/rvc' || p.startsWith('/api/rvc/') || p.startsWith('/api/voice/') || p === '/rvc-audio' || p === '/voice-audio' || p === '/api/shutdown/all')) {
      return json(res, 404, { ok: false, msg: '请使用可选媒体页与本机试听入口。新版不使用旧目录控制口。' })
    }
    if (req.method === 'GET' && ASSETS.has(p)) {
      const [file, type] = ASSETS.get(p)
      const f = join(HERE, 'webui-assets', file)
      if (!existsSync(f)) return text(res, 404, 'asset not found')
      const image = readFileSync(f)
      res.writeHead(200, { 'content-type': type, 'content-length': image.length, 'cache-control': file.endsWith('.js') ? 'no-store' : 'private, max-age=3600' })
      return res.end(image)
    }
    if (req.method === 'GET' && READ_CONTROLS.has(p)) return json(res, 200, await api(p, { timeout: 10000 }))
    if (req.method === 'GET' && p === '/api/diary') {
      const result = await readDiary(u.searchParams.get('date') ?? undefined)
      return result ? json(res, 200, result) : json(res, 400, { ok: false, msg: '日期无效' })
    }

    /* ---- 自主性只读总览 ---- */
    if (p === '/api/autonomy/overview') {
      const r = await api('/api/autonomy/overview')
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/control') {
      if (req.method === 'GET') { const r = await api('/api/autonomy/control'); return json(res, 200, r) }
      if (req.method === 'POST') {
        const b = await bodyOf(req)
        const r = await api('/api/autonomy/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
        return json(res, 200, r)
      }
      return json(res, 405, { ok: false, msg: 'GET or POST' })
    }
    if (p === '/api/hippocampus/retract' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/hippocampus/retract', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/forget/preview' && req.method === 'GET') {
      const r = await api('/api/autonomy/forget/preview' + (u.search || ''))
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/forget/apply' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/autonomy/forget/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/timeline/later' && req.method === 'GET') {
      const r = await api('/api/autonomy/timeline/later' + (u.search || ''))
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/what-i-did' && req.method === 'GET') {
      const r = await api('/api/autonomy/what-i-did' + (u.search || ''))
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/space/handbook' && req.method === 'GET') {
      const r = await api('/api/autonomy/space/handbook')
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/space/resolve' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/autonomy/space/resolve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/space/cancel' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/autonomy/space/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/v5') {
      const r = await api('/api/autonomy/v5')
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/v5/cancel' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/autonomy/v5/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/autobio/pending') {
      const r = await api('/api/autobio/pending' + (u.search || ''))
      return json(res, 200, r)
    }
    if (p === '/api/autobio/review' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/autobio/review', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/send') {
      const r = await api('/api/autonomy/send')
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/send/grant' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/autonomy/send/grant', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/send/revoke' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/autonomy/send/revoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/plans') {
      const r = await api('/api/autonomy/plans')
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/memory') {
      const r = await api('/api/autonomy/memory' + (u.search || ''))
      return json(res, 200, r)
    }
    if (p === '/api/memory/correct' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/memory/correct', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/memory/restore' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/memory/restore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/timeline') {
      const r = await api('/api/autonomy/timeline' + (u.search || ''))
      return json(res, 200, r)
    }
    if (p === '/api/experience/judgments') {
      const r = await api('/api/experience/judgments' + (u.search || ''))
      return json(res, 200, r)
    }
    if (p === '/api/experience/review' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/experience/review', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/tasks') {
      const r = await api('/api/autonomy/tasks' + (u.search || ''))
      return json(res, 200, r)
    }
    if (p === '/api/autonomy/export') {
      const r = await fetch(API + '/api/autonomy/export' + (u.search || ''), { headers: autonomyHeaders() })
      const buf = Buffer.from(await r.arrayBuffer())
      const h = { 'content-type': r.headers.get('content-type') || 'application/octet-stream', 'cache-control': 'no-store' }
      const cd = r.headers.get('content-disposition'); if (cd) h['content-disposition'] = cd
      for (const k of ['x-autonomy-total', 'x-autonomy-truncated']) { const v = r.headers.get(k); if (v) h[k] = v }
      res.writeHead(r.status, h); return res.end(buf)
    }

    /* ---- 状态 ---- */
    if (p === '/api/state' && req.method === 'GET') {
      const st = await api('/api/status', { timeout: 3200 })
      const source = mainDigest()
      const c = readJSON(CFG)
      let compiled = c
      if (installed && st.install?.key === installId && st.install?.botUid) try { compiled = preparedRelease(HERE,c,process.env,st.install.botUid)?.cfg || c } catch {}
      if (!st.ok || installed && st.install?.key !== installId) return json(res, 200, { ok: true, running: await botRunning(), control: false,
        issue: st.error || st.msg, sourceMatch: null, configMatch: null })
      return json(res, 200, { ...st, running: true, control: true,
        sourceMatch: st.boot?.mainDigest && source ? st.boot.mainDigest === source : null,
        configMatch: st.boot?.configDigest && c.llm ? st.boot.configDigest === configDigest(compiled) : null,
      })
    }
    if (p === '/api/log' && req.method === 'GET') {
      const n = Math.max(1, Math.min(250, Math.trunc(Number(u.searchParams.get('n')) || 200)))
      return json(res, 200, await api('/api/log?n=' + n, { timeout: 4500 }))
    }
    /* ---- NapCat 二维码与日志（P7/P8） ---- */
    if (p === '/api/napcat/qr' && req.method === 'GET') {
      const dir = napcatShell()
      if (!dir) return json(res, 200, { ok: false, msg: '没找到 NapCat 目录：在「QQ 接入」里填写启动器路径' })
      try {
        const file = join(dir, 'cache', 'qrcode.png')
        const st = statSync(file)
        if (!st.isFile()) throw Error('not a file')
        const stale = Date.now() - st.mtimeMs > 5 * 60 * 1000
        return json(res, 200, { ok: !stale, stale, mtime: st.mtimeMs, msg: stale ? '二维码已超过 5 分钟，可能已过期' : '',
          image: 'data:image/png;base64,' + readFileSync(file).toString('base64') })
      } catch { return json(res, 200, { ok: false, msg: '还没有生成二维码（先启动 NapCat）' }) }
    }
    if (p === '/api/napcat/log' && req.method === 'GET') {
      const dir = napcatShell()
      if (!dir) return json(res, 200, { ok: false, lines: [], msg: '没找到 NapCat 目录' })
      const want = Math.max(20, Math.min(500, Math.trunc(Number(u.searchParams.get('lines')) || 200)))
      try {
        const logsDir = join(dir, 'logs')
        // 2026-12-08：原实现直接 readdirSync，目录还没建时把 Node 的 ENOENT 原文丢给页面。
        if (existsSync(logsDir)) {
          const newest = readdirSync(logsDir).filter(f => f.endsWith('.log')).sort().pop()
          if (newest) {
            const raw = readFileSync(join(logsDir, newest), 'utf8').replace(/\u001b\[[0-9;]*m/gu, '')
            const lines = raw.split(/\r?\n/).filter(l => l.trim() && !l.includes('[debug]')).slice(-want)
            return json(res, 200, { ok: true, file: newest, lines })
          }
        }
        const boot = launcherLogLines(dir, want)
        if (boot.length) return json(res, 200, { ok: true, file: '启动输出', lines: boot })
        return json(res, 200, { ok: false, lines: [], msg: '还没有日志（NapCat 启动后才会写）' })
      } catch (e) { return json(res, 200, { ok: false, lines: [], msg: '读取日志失败：' + String(e?.code || '未知错误') }) }
    }

    /* ---- 视觉模型切换 ---- */
    if (p === '/api/vision/voice-exclusive') {
      if (req.method === 'POST') {
        const body = await bodyOf(req)
        const r = await api('/api/vision/voice-exclusive', { method: 'POST', body: JSON.stringify(body) })
        return json(res, 200, r)
      }
      const r = await api('/api/vision/voice-exclusive')
      return json(res, 200, r)
    }
    if (p === '/api/vision/models') {
      const r = await api('/api/vision/models')
      return json(res, 200, r)
    }
    if (p === '/api/vision/use' && req.method === 'POST') {
      const body = await bodyOf(req)
      const r = await api('/api/vision/use', { method: 'POST', body: JSON.stringify(body) })
      return json(res, 200, r)
    }

    /* ---- 关闭全部 ---- */
    if (p === '/api/shutdown/all' && req.method === 'POST') {
      const body = await bodyOf(req)
      let r = { ok: true }
      try { r = await api('/api/shutdown/all', { method: 'POST', body: JSON.stringify(body) }) } catch {}
      return json(res, 200, r)
    }

    /* ---- 语音 ---- */
    if (p === '/voice-audio') {
      const name = u.searchParams.get('f') || ''
      const f = join(VOICE_OUT, basename(name))
      if (!existsSync(f)) { return text(res, 404, 'no') }
      const buf = readFileSync(f)
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': buf.length })
      return res.end(buf)
    }

    if (p === '/api/voice/stop' && req.method === 'POST') {
      const r = await api('/api/voice/stop', { method: 'POST' })
      return json(res, 200, r)
    }
    if (p === '/api/vision/stop' && req.method === 'POST') {
      const r = await api('/api/vision/stop', { method: 'POST' })
      return json(res, 200, r)
    }
    if (p === '/api/vision/load' && req.method === 'POST') {
      const r = await api('/api/vision/load', { method: 'POST' })
      return json(res, 200, r)
    }
    if (p === '/api/vram') {
      const r = await api('/api/vram')
      return json(res, 200, r)
    }
    if (p === '/api/voice/status') {
      const r = await api('/api/voice/status')
      return json(res, 200, r)
    }
    if (p === '/api/voice/init' && req.method === 'POST') {
      const r = await api('/api/voice/init', { method: 'POST' })
      return json(res, 200, r)
    }
    if (p === '/api/voice/say' && req.method === 'POST') {
      const body = await bodyOf(req)
      const r = await api('/api/voice/say', { method: 'POST', body: JSON.stringify(body) })
      return json(res, 200, r)
    }

    /* ---- RVC 翻唱 ---- */
    if (p === '/api/rvc/pick' && req.method === 'POST') return json(res, 200, await api('/api/rvc/pick', { method:'POST' }))
    if (p === '/api/rvc/models') return json(res, 200, await api('/api/rvc/models'))
    if (p === '/api/rvc' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/rvc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/rvc/status') {
      return json(res, 200, await api('/api/rvc/status?id=' + encodeURIComponent(u.searchParams.get('id') || '')))
    }
    if (p === '/api/rvc/list') return json(res, 200, await api('/api/rvc/list'))
    if (p === '/rvc-audio') {
      const name = basename(u.searchParams.get('f') || '')
      const file = join(RVC_OUT, name)
      if (!/\.(mp3|wav)$/i.test(name)) return text(res, 400, 'bad')
      if (!existsSync(file)) return text(res, 404, 'no')
      const buf = readFileSync(file)
      res.writeHead(200, {
        'content-type': name.toLowerCase().endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav',
        'content-length': buf.length, 'accept-ranges': 'none', 'cache-control': 'no-store',
      })
      return res.end(buf)
    }

    if (installed && ['/api/roster/action','/api/roster/features','/api/roster/broadcast'].includes(p) && req.method === 'POST') {
      return json(res, 200, await post(p, await bodyOf(req), {timeout:p.endsWith('/broadcast') ? 100000 : 13000}))
    }
    /* ---- 群管 / 好友（转发到机器人控制口） ---- */
    if (p === '/api/groups' || p === '/api/friends') {
      const r = await api(p)
      return json(res, 200, r)
    }
    if (['/api/llm/models', '/api/llm/test'].includes(p) && req.method === 'POST') {
      return json(res, 200, await modelRequest(p, await bodyOf(req)))
    }
    /* ---- Ollama 开关（转发到 3010） ---- */
    if (p === '/api/ollama/status') {
      const r = await api('/api/ollama/status')
      return json(res, 200, r)
    }
    if ((p === '/api/ollama/start' || p === '/api/ollama/stop') && req.method === 'POST') {
      const r = await api(p, { method: 'POST', body: '{}' })
      return json(res, 200, r)
    }
    if (p === '/api/toggle' && req.method === 'POST') {
      const body = await bodyOf(req)
      const r = await api('/api/toggle', { method: 'POST', body: JSON.stringify(body) })
      return json(res, 200, r)
    }
    if (p === '/api/memory/scene-grant' && req.method === 'POST') {
      return json(res, 409, { ok: false, error: 'use_event_memory_setting', msg: '此页面版本已过期。刷新后使用事件记忆开关；没有修改任何授权或历史。' })
    }
    if (p === '/api/memory/gap' && req.method === 'GET') {
      const r = await api('/api/portable/gap', { timeout: 4000 })
      return json(res, r.ok ? 200 : 409, r)
    }
    if (p === '/api/memory/gap/resume' && req.method === 'POST') {
      const r = await post('/api/portable/resume-gap', { reason: 'ui_manual', evidence: 'console' }, { timeout: 12000 })
      return json(res, r.ok ? 200 : 409, r)
    }

    if (installed && ((p === '/api/official/sessions' && req.method === 'GET') || (p === '/api/official/grant' && req.method === 'POST'))) {
      const state = await api('/api/status',{timeout:1800})
      if (state.install?.key !== installId || state.install?.connection?.kind !== 'official') return json(res,409,{ok:false,msg:'当前未运行本安装的官方机器人。'})
      const result = req.method === 'GET' ? await api(p,{timeout:4000}) : await post(p,await bodyOf(req),{timeout:6000})
      return json(res,result.ok?200:409,result)
    }

    /* ---- 进程控制 ---- */
    if (['/api/bot/start', '/api/bot/stop', '/api/bot/restart'].includes(p)) {
      if (req.method !== 'POST') return json(res, 405, { ok: false, msg: 'POST required' })
      diag('ui ' + p, { installed })
      if (botAction || installRoutes.guardMutation()) { diag('ui start blocked by botAction/guard', { botAction }); return json(res, 409, { ok: false, msg: '有一个进程或配置操作正在执行' }) }
      if (installed && p !== '/api/bot/stop') {
        const errors = releaseBootIssues(configSnapshot().cfg)
        if (errors.length) return json(res, 409, { ok: false, msg: errors.join('；') })
      }
      botAction = true
      let napcatFix = null
      try {
        if (installed && (p === '/api/bot/start' || p === '/api/bot/restart')) {
          napcatFix = await ensureNapCatForward()
          if (!napcatFix.ok) return json(res, 409, { ok: false, msg: napcatFix.msg, napcatFixed: napcatFix.changed === true })
        }
        if (p !== '/api/bot/start' && !await stopBot()) return json(res, 503, { ok: false, msg: '未确认原进程已经停止' })
        if (p === '/api/bot/stop') return json(res, 200, { ok: true, running: false, msg: '机器人已停止' })
        const startedAt = Date.now()
        if (!await startBot()) return json(res, 503, { ok: false, msg: '未能启动监督器' })
        for (let i = 0; i < 8; i++) {
          const st = await api('/api/status', { timeout: 1000 })
          if (st.ok && (!installed || st.install?.key === installId)) {
            if (st.connectionState === 'blocked') {
              const reason = typeof st.lastError === 'string' && st.lastError.trim() || '请检查所选接入与账号设置。'
              return json(res, 409, { ok: false, running: true, connected: false, reason, napcatFixed: napcatFix?.changed === true, msg: '启动被拒绝：' + reason })
            }
            return json(res, 200, { ok:true,running:true,connected:st.connected,napcatFixed:napcatFix?.changed === true,
              msg:st.connected?'当前接入账号已核验。':'接入进程已启动；以账号核验和连接状态为准。' })
          }
          await delay(800)
        }
        const running = await botRunning(true)
        let diagTail = ''
        try { diagTail = readFileSync(join(HERE, 'data', 'boot-diagnostics.log'), 'utf8').trim().split(/\r?\n/).slice(-6).join(' | ') } catch {}
        // P5/P6：把启动失败原因说清楚，堆栈只放进 detail，不塞进 toast。
        let bootError = null
        try { bootError = JSON.parse(readFileSync(join(HERE, 'data', 'boot-error.json'), 'utf8')) } catch {}
        // 只认本次启动写下的错误，避免上一次的旧原因被当成本次失败。
        if (bootError && !(Number(bootError.at) >= startedAt)) bootError = null
        const stalled = await api('/api/status', { timeout: 1200 })
        const reasonText = (stalled?.ok && stalled.lastError) ? String(stalled.lastError) : (bootError?.detail ? String(bootError.detail) : '')
        if (reasonText) return json(res, 409, { ok: false, running, reason: reasonText, code: bootError?.code || '', diag: diagTail, msg: '启动被拒绝：' + reasonText })
        return json(res, 503, { ok: false, running, diag: diagTail, msg: running ? '进程已出现，控制接口尚未就绪' : '未确认启动结果' })
      } finally { botAction = false }
    }

    /* ---- 配置 ---- */
    if (p === '/api/qzone/runtime-tool' && req.method === 'POST') {
      const b = await bodyOf(req)
      if (typeof b.enabled !== 'boolean') return json(res, 400, { ok: false, msg: '缺少 runtimeTool 开关值。' })
      const snap = configSnapshot()
      const result = await saveConfig({ cfg: { qzone: { runtimeTool: b.enabled } }, version: snap.version }, { allowDedicated: true })
      return json(res, result.code || 200, result)
    }
    if (p === '/api/autonomy/switches' && req.method === 'POST') {
      const b = await bodyOf(req)
      const patch = {}
      for (const [key, path] of [['agency', ['agency','enabled']], ['innerLife', ['innerlife','enabled']], ['privateAutonomy', ['privateAutonomy','enabled']], ['proactiveV5', ['proactiveV5','enabled']], ['autobio', ['autobio','autoPending']]]) {
        if (typeof b[key] !== 'boolean') continue
        patch[path[0]] = { ...(patch[path[0]] || {}), [path[1]]: b[key] }
      }
      if (!Object.keys(patch).length) return json(res, 400, { ok: false, msg: '没有可保存的自主性开关。' })
      const snap = configSnapshot()
      const result = await saveConfig({ cfg: patch, version: snap.version }, { allowDedicated: true })
      return json(res, result.code || 200, result)
    }
    if (p === '/api/config' && req.method === 'GET') return json(res, 200, configView(configSnapshot()))
    if (p === '/api/config' && req.method === 'POST') {
      const result = await saveConfig(await bodyOf(req))
      return json(res, result.code || 200, result)
    }

    /* ---- 人设表编辑器：只写本机「人设表」，保存后登记成候选人设 ---- */
    if (p === '/api/persona-editor' || p.startsWith('/api/persona-editor/')) {
      try {
        if (p === '/api/persona-editor' && req.method === 'GET') return json(res, 200, { ok: true, tables: listTables(PERSONA) })
        if (p === '/api/persona-editor/file' && req.method === 'GET') {
          return json(res, 200, { ok: true, ...readEntry(PERSONA, u.searchParams.get('table'), u.searchParams.get('name')) })
        }
        if (req.method !== 'POST') return json(res, 405, { ok: false, msg: '这个操作需要 POST。' })
        const b = await bodyOf(req)
        if (p === '/api/persona-editor/check') {
          return json(res, 200, { ok: true, issues: inspectEntry(String(b.content || '')) })
        }
        if (p === '/api/persona-editor/format') {
          const { cfg } = configSnapshot()
          const r = await directModelRequest('format', cfg, { text: String(b.content || '') }, { signal: AbortSignal.timeout(60000) })
          if (!r.ok) return json(res, 200, { ok: false, msg: r.msg })
          const text = String(r.sample || '').replace(/^```(?:markdown|md)?\s*/iu, '').replace(/```\s*$/u, '').trim()
          return json(res, 200, { ok: true, text, model: r.model || '', issues: inspectEntry(text) })
        }
        if (p === '/api/persona-editor/save') {
          const saved = writeEntry(PERSONA, b.table, b.name, b.content)
          let role = null, warn = ''
          if (installed) { try { role = registerCandidate(PERSONA, HERE, b.table) } catch (e) { warn = e.message } }
          return json(res, 200, { ok: true, ...saved, roleId: role?.id || '',
            msg: warn ? '已保存；但没能登记为候选人设：' + warn : installed ? '已保存，并已登记为候选人设' : '已保存' })
        }
        if (p === '/api/persona-editor/create-file') return json(res, 200, { ok: true, ...createEntry(PERSONA, b.table, b.name, typeof b.after === 'string' ? b.after : '') })
        if (p === '/api/persona-editor/create-table') return json(res, 200, { ok: true, ...createTable(PERSONA, b.name) })
        if (p === '/api/persona-editor/delete-file') return json(res, 200, { ok: true, ...deleteEntry(PERSONA, b.table, b.name) })
        if (p === '/api/persona-editor/register') return json(res, 200, { ok: true, ...registerCandidate(PERSONA, HERE, b.table) })
        return json(res, 404, { ok: false, msg: '没有这个人设表操作。' })
      } catch (e) {
        return json(res, e.statusCode || 400, { ok: false, msg: e.message || '人设表操作失败。' })
      }
    }

    /* ---- 人设 ---- */
    if (installed && (p === '/api/persona' || p === '/api/personas')) return json(res, 405, { ok: false, msg: '使用「角色资料」管理 NapAtri 的人设。' })
    if (p === '/api/personas' && req.method === 'GET') {
      const files = existsSync(PERSONA) ? readdirSync(PERSONA, { withFileTypes: true }) : []
      return json(res, 200, { ok: true, files: files.filter(f => f.isFile() && f.name.endsWith('.md')).map(f => ({
        name: f.name, size: statSync(join(PERSONA, f.name)).size,
      })).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')) })
    }
    if (p === '/api/persona' && ['GET', 'POST'].includes(req.method)) {
      const body = req.method === 'POST' ? await bodyOf(req) : null
      const name = body ? body.name : u.searchParams.get('name')
      if (typeof name !== 'string' || !/^(?!\.)[^\\/:*?"<>|\u0000-\u001f]+\.md$/iu.test(name)) return json(res, 400, { ok: false, msg: '无效的人设文件名' })
      const file = join(PERSONA, name)
      if (!existsSync(file) || !lstatSync(file).isFile()) return json(res, 404, { ok: false, msg: '没有这份人设文件' })
      if (!body) return json(res, 200, { ok: true, content: readFileSync(file, 'utf8') })
      if (typeof body.content !== 'string') return json(res, 400, { ok: false, msg: '缺少人设内容' })
      if (body.content === readFileSync(file, 'utf8')) return json(res, 200, { ok: true, msg: '未变更人设' })
      writeFileSync(file, body.content, 'utf8')
      const reload = await api('/api/reload', { timeout: 4500 })
      return json(res, 200, { ok: true, msg: reload.ok ? '已保存并刷新人设' : '已写盘；未确认机器人已刷新' })
    }

    /* ---- 数据 ---- */
    if (p === '/api/data') {
      const kind = u.searchParams.get('kind') || ''
      const paths = await livePaths(), data = paths?.data || join(HERE,'data')
      const map = {
        reply: join(data, 'replies.jsonl'),
        vision: join(data, 'vision-notes.jsonl'),
        learn: paths?.learn || join(ROOT, '学习.txt'),
        feedback: join(data, 'feedback.json'),
        affinity: join(data, 'affinity.json'),
        memory: join(data, 'memory.json'),
      }
      const f = Object.hasOwn(map, kind) ? map[kind] : null
      if (!f || !existsSync(f)) return json(res, 200, { ok: true, rows: [] })
      const raw = readText(f)
      let rows = []
      if (f.endsWith('.jsonl')) {
        rows = raw.trim().split('\n').filter(Boolean).slice(-200).map(l => { try { return JSON.parse(l) } catch { return { raw: l } } })
      } else if (f.endsWith('.json')) {
        rows = [JSON.parse(raw)]
      } else {
        rows = raw.split('\n').filter(l => l.trim()).slice(-200)
      }
      return json(res, 200, { ok: true, rows })
    }

    /* ---- 调试 ---- */
    if (p === '/api/say' && req.method === 'POST') {
      const b = await bodyOf(req)
      const comparison = u.searchParams.get('runtimeCompare') === '1'
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once('close', abort)
      try {
        const r = await post(comparison ? '/api/say?runtimeCompare=1' : '/api/say', b, { signal: controller.signal })
        if (!res.destroyed) return json(res, 200, r)
        return
      } finally { res.off('close', abort) }
    }
    if (p === '/api/send' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/ollama') {
      const r = await api('/api/ollama')
      return json(res, 200, r)
    }
    if (p === '/api/ollama/warm' && req.method === 'POST') {
      const r = await api('/api/ollama/warm', { method: 'POST' })
      return json(res, 200, r)
    }
    if (p === '/api/ollama/restart' && req.method === 'POST') {
      const r = await api('/api/ollama/restart', { method: 'POST' })
      return json(res, 200, r)
    }
    if (p === '/api/forget' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/forget', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/learn' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/learn', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }
    if (p === '/api/vision' && req.method === 'POST') {
      const b = await bodyOf(req)
      const r = await api('/api/vision', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      return json(res, 200, r)
    }

    return json(res, 404, { ok: false, msg: 'not found' })
  } catch (e) {
    if (!res.destroyed && !res.headersSent) return json(res, e.statusCode || 500, { ok: false, msg: String(e.message || e) })
    if (!res.destroyed) res.end()
  }
})

async function bodyOf(req, max = 2 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > max) throw Object.assign(Error('请求内容过大'), { statusCode: 413 })
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!object(body)) throw Error()
    return body
  } catch { throw Object.assign(Error('请求需要一个合法的 JSON 对象'), { statusCode: 400 }) }
}
function deepMerge(a, b) {
  if (Array.isArray(b)) return b
  if (typeof b !== 'object' || b === null) return b
  const out = { ...(a && typeof a === 'object' ? a : {}) }
  for (const k of Object.keys(b)) if (!unsafeKey(k)) out[k] = deepMerge(out[k], b[k])
  return out
}

/* ---------------- 页面 ---------------- */
function portablePage(withIntro = false) {
  const page = PAGE.replace('<body data-edition="source">', '<body data-edition="portable">')
    .replace('srcset="/assets/atri-rest-poster.webp"', 'srcset="/assets/napatri-hero-still.png"')
    .replace('src="/assets/atri-rest.webp" alt="" width="384" height="216"', 'src="/assets/napatri-hero.gif" alt="" width="720" height="720"')
    .replace('语音合成与 RVC 翻唱','可选外部识图与 OCR')
    .replace('</head>', '<link rel="stylesheet" href="/assets/option-help.css?v=atri-astrbot4"><link rel="stylesheet" href="/assets/coast.css?v=5"><script defer src="/assets/operation-feedback.js"></script><script defer src="/assets/astrbot-console.js"></script><script defer src="/assets/option-help-copy.js"></script><script defer src="/assets/option-help.js"></script><script defer src="/assets/coast.js?v=5"></script></head>')
  if (!withIntro) return page
  return page
    .replace('</head>', '<link rel="preload" as="image" href="/assets/napatri-intro-poses.webp" fetchpriority="high" media="(prefers-reduced-motion: no-preference)"></head>')
    .replace('<body data-edition="portable">', '<body data-edition="portable">' + STARTUP_SCENE)
}

const STARTUP_SCENE = String.raw`
<section id="napatri-startup" class="na-startup" aria-label="NapAtri 控制台入场" data-chapter="1" hidden>
  <button class="na-startup-skip" type="button" aria-label="跳过启动动画">跳过 <span aria-hidden="true">↗</span></button>
  <div class="na-startup-card">
    <header class="na-startup-head" aria-hidden="true">
      <b><i></i> NAPATRI <small>· 本机工作台</small></b>
      <span class="na-startup-folio"><span data-intro-folio>01</span> <i></i> 03</span>
    </header>
    <div class="na-startup-scene" aria-hidden="true">
      <div class="na-startup-orbit"></div><div class="na-startup-pose"></div>
      <span class="na-startup-star star-a">✦</span><span class="na-startup-star star-b">✧</span><span class="na-startup-star star-c">✦</span>
    </div>
    <div class="na-startup-caption">
      <h1>翻开控制台</h1>
      <div class="na-startup-track" role="progressbar" aria-label="控制台入场进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
        <span class="na-startup-fill"></span>
      </div>
      <div class="na-startup-foot"><span role="status" data-intro-line>翻开第一页</span><span class="na-startup-percent" aria-hidden="true" data-intro-percent>0%</span></div>
    </div>
  </div>
</section>
<script>
(() => {
  // The opt-in belongs to the launcher URL, never to a later refresh.
  const cover=document.getElementById('napatri-startup'), root=document.documentElement
  try {
    const url=new URL(location.href); url.searchParams.delete('intro')
    history.replaceState(history.state,'',url.pathname+url.search+url.hash)
  } catch {}
  const calm=window.matchMedia?.('(prefers-reduced-motion: reduce)')
  if(calm?.matches || document.hidden || (location.hash && location.hash!=='#overview')) {cover.remove();return}
  const bar=cover.querySelector('[role="progressbar"]'), skip=cover.querySelector('button')
  const line=cover.querySelector('[data-intro-line]'), folio=cover.querySelector('[data-intro-folio]'), readout=cover.querySelector('[data-intro-percent]')
  const chapters=['翻开第一页','看看目录…','找到啦，去总览！']
  const keyframes=[[0,0],[385,31],[465,31],[850,66],[930,66],[1360,100]]
  let app, openedAt, done=false, started=false, frame, chapter=-1, percent=-1, hold, watchdog
  function finish(focus=false){
    if(done)return
    done=true; clearTimeout(hold); clearTimeout(watchdog); cancelAnimationFrame(frame)
    document.removeEventListener('DOMContentLoaded',lock)
    document.removeEventListener('visibilitychange',visibility)
    document.removeEventListener('keydown',keys,true)
    calm?.removeEventListener?.('change',motion)
    app?.removeAttribute('inert'); root.removeAttribute('data-nap-intro'); cover.remove()
    if(focus)document.getElementById('main')?.focus({preventScroll:true})
  }
  function lock(){
    const shell=document.querySelector('.app')
    if(!done && shell && !shell.hasAttribute('inert')) { app=shell; app.setAttribute('inert','') }
  }
  function visibility(){if(document.hidden)finish()}
  function motion(){if(calm?.matches)finish()}
  function keys(event){if(event.key==='Escape'){event.preventDefault();finish(true)}}
  function tick(now){
    if(done)return
    openedAt ??= now
    const elapsed=now-openedAt
    const step=elapsed<465?0:elapsed<930?1:2
    if(step!==chapter){
      chapter=step; cover.dataset.chapter=String(step+1); folio.textContent='0'+(step+1); line.textContent=chapters[step]
    }
    let value=100
    for(let i=1;i<keyframes.length;i++){
      const [end,to]=keyframes[i]; if(elapsed>=end)continue
      const [start,from]=keyframes[i-1], t=(elapsed-start)/(end-start)
      value=from+(to-from)*(t*t*(3-2*t)); break
    }
    cover.style.setProperty('--intro-progress',value/100)
    const n=Math.floor(value)
    if(n!==percent){percent=n;readout.textContent=n+'%';bar.setAttribute('aria-valuenow',String(n))}
    if(elapsed>=1435 && cover.dataset.phase!=='exit')cover.dataset.phase='exit'
    if(elapsed>=1710){finish(document.activeElement===skip);return}
    frame=requestAnimationFrame(tick)
  }
  function begin(){
    if(done||started)return
    started=true; clearTimeout(hold)
    cover.dataset.phase='play'; frame=requestAnimationFrame(tick)
  }
  root.setAttribute('data-nap-intro',''); cover.hidden=false
  document.addEventListener('DOMContentLoaded',lock,{once:true})
  document.addEventListener('visibilitychange',visibility)
  document.addEventListener('keydown',keys,true)
  calm?.addEventListener?.('change',motion)
  skip.addEventListener('click',()=>finish(true))
  // The dashboard loads behind the cover. A slow or missing image cannot hold it up.
  watchdog=setTimeout(finish,1950)
  hold=setTimeout(begin,120)
  const art=new Image(); art.src='/assets/napatri-intro-poses.webp'
  if(typeof art.decode==='function')art.decode().then(begin,()=>finish())
  else {art.onload=begin;art.onerror=()=>finish()}
})()
</script>`

const PAGE = String.raw`<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>NapAtri</title>
<script defer src="/assets/full-features.js?v=space1"></script>
<link rel="icon" type="image/png" href="/assets/napatri-mark.png">
<style>
  :root{color-scheme:light;--bg:#f3f4ed;--paper:#fffefa;--panel:#fffefa;--subtle:#f1f4ef;--line:#dce4dc;--fg:#202f2c;--dim:#536660;--acc:#256259;--acc-dark:#184941;--soft:#e5f0ea;--ok:#236249;--warn:#8b4b13;--bad:#94382f;--nav-width:220px;--radius:15px}
  *{box-sizing:border-box} [hidden]{display:none!important}
  html{scrollbar-gutter:stable} body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.62 "Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif}
  a{color:inherit;text-decoration:none} button,input,textarea,select{font:inherit} button{cursor:pointer} button:disabled,fieldset:disabled button{cursor:not-allowed;opacity:.58}
  :focus-visible{outline:2px solid #378273;outline-offset:3px} .skip{position:fixed;left:12px;top:8px;transform:translateY(-180%);z-index:30;background:var(--paper);padding:8px 14px}.skip:focus{transform:none}
  .app{display:grid;grid-template-columns:var(--nav-width) minmax(0,1fr);min-height:100vh}
  .sidebar{position:sticky;top:0;height:100dvh;padding:23px 15px 14px;background:#fbfcf7;border-right:1px solid var(--line);display:flex;flex-direction:column;gap:26px;min-width:0;z-index:5}
  .brand{display:flex;align-items:center;gap:11px;padding:3px 7px}.brand-mark{display:grid;place-items:center;flex:none;width:37px;height:37px;border-radius:11px;background:var(--acc);color:#f6f9f4;font-size:21px;letter-spacing:0}.brand strong{display:block;font-size:16px;line-height:1.3}.brand small{color:var(--dim);font-size:11px;letter-spacing:.1em}
  .brand-mark img{display:block;width:100%;height:100%;min-width:0;object-fit:contain}
  .sidebar nav{display:grid;gap:5px}.side-label{font-size:11px;letter-spacing:.16em;color:var(--dim);padding:0 11px 5px}.nav-link{display:flex;align-items:center;gap:11px;min-height:43px;padding:8px 11px;border-radius:9px;font-weight:600;color:var(--dim);white-space:nowrap;border:1px solid transparent}
  .nav-link:hover{background:#f0f4ee;color:var(--fg)} .nav-link[data-current]{background:#e5eee7;color:var(--acc-dark);border-color:#dce7de}
  .nav-link svg{width:18px;height:18px;flex:none;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
  .local-note{margin-top:auto;padding:12px 9px 3px;border-top:1px solid var(--line);font-size:11.5px;color:var(--dim)}.local-note strong{display:block;color:var(--fg);font-size:12px}
  .workspace{min-width:0}.topbar{position:sticky;top:0;z-index:4;background:#fbfcf8;border-bottom:1px solid var(--line);min-height:59px}
  .topbar-inner{max-width:1320px;margin:auto;padding:10px clamp(16px,3vw,38px);display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:59px}.breadcrumb{display:flex;align-items:center;gap:8px;min-width:0;color:var(--dim);font-size:12px}.breadcrumb b{color:var(--fg);white-space:nowrap}.status-rail{display:flex;gap:6px;align-items:center;justify-content:flex-end;flex-wrap:wrap}
  .pill{display:inline-flex;align-items:center;gap:5px;min-height:23px;padding:2px 8px;border-radius:99px;font-size:11.5px;font-weight:600;line-height:1.35;border:1px solid var(--line);color:var(--dim);background:var(--subtle);white-space:nowrap}
  .pill.on{color:#1d6246;background:#e7f3e9;border-color:#d7e9dc}.pill.off{color:#8b4b22;background:#faf0e4;border-color:#efdfca}.pill.info{background:#e7efee;color:var(--acc-dark);border-color:#dbe8e4}.pill.quiet{background:transparent;font-weight:500}
  #st-run::before,#st-acc::before{content:'';display:block;width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.75}.refresh-button{display:grid;place-items:center;border:1px solid var(--line);border-radius:8px;color:var(--dim);background:var(--paper);height:29px;width:31px;padding:0;font-size:18px;line-height:1}.refresh-button:hover{color:var(--acc);border-color:#b7ccbf}
  .notice-wrap{position:relative;display:flex;align-items:center}
  .notice-button{position:relative;display:grid;place-items:center;width:30px;height:30px;border:1px solid var(--line);background:var(--paper);border-radius:50%;color:var(--dim);padding:0}
  .notice-button:hover{color:var(--fg);border-color:#c9d6cc}
  .notice-button svg{width:16px;height:16px;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
  .notice-badge{position:absolute;top:-4px;right:-4px;min-width:16px;height:16px;padding:0 4px;border-radius:9px;background:#b4453a;color:#fff;font-size:10px;line-height:16px;text-align:center;font-weight:700}
  .notice-panel{position:absolute;top:38px;right:0;z-index:45;width:min(390px,88vw);max-height:min(62vh,480px);overflow:auto;background:var(--paper);border:1px solid var(--line);border-radius:12px;box-shadow:0 18px 40px rgba(20,30,26,.2);padding:8px 12px 12px}
  .notice-head{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0 8px;border-bottom:1px solid var(--line);position:sticky;top:-8px;background:var(--paper);z-index:1}
  .notice-head .ghost{padding:2px 8px;font-size:12px}
  .notice-list{display:grid;gap:6px;padding-top:8px}
  .notice-item{padding:6px 8px;border-radius:8px;background:var(--subtle);border-left:3px solid var(--line)}
  .notice-item.error{border-left-color:#b4453a}.notice-item.warn{border-left-color:#b07b2c}.notice-item.info{border-left-color:#2f6f5f}
  .notice-item p{margin:2px 0 0;overflow-wrap:anywhere;font-size:12.5px;line-height:1.55}
  .notice-time{font-size:11px;color:var(--dim)}
  .notice-item.unread{background:#eef5ef}
  main{padding:22px clamp(16px,3vw,38px) 52px;max-width:1320px;margin:auto;min-width:0}.page-head{margin:0 0 20px}.page-head h1{font-size:clamp(26px,3vw,34px);line-height:1.18;letter-spacing:.015em;margin:4px 0 6px}.page-head p{margin:0;color:var(--dim)}.eyebrow{font-size:11px;letter-spacing:.16em;font-weight:700;color:var(--acc)}
  .subnav{display:flex;align-items:center;gap:4px 6px;flex-wrap:wrap;border-bottom:1px solid var(--line);padding:0 0 7px;margin:0 0 23px}.subnav a{padding:5px 10px;border-radius:7px;color:var(--dim);font-size:13px;white-space:nowrap}.subnav a:hover,.subnav a[aria-current="page"]{background:var(--soft);color:var(--acc-dark)}.subnav a[aria-current="page"]{font-weight:700}
  .pane:not([hidden]){animation:pane-in .16s cubic-bezier(.22,.78,.24,1) both}.pane{min-width:0}@keyframes pane-in{from{opacity:.84;transform:translateY(4px)}to{opacity:1;transform:none}}
  .hero{position:relative;display:flex;justify-content:space-between;align-items:center;gap:16px;overflow:hidden;isolation:isolate;background:radial-gradient(ellipse at 89% 80%,#eff4e5 0,transparent 47%),linear-gradient(115deg,#fcfcf5,#f5f8ec);border:1px solid #dce6d9;border-radius:19px;padding:23px 27px;margin-bottom:16px;min-height:160px}
  .hero-copy{position:relative;z-index:1;max-width:570px}.hero h1{font-size:clamp(29px,4vw,43px);letter-spacing:.02em;line-height:1.15;margin:6px 0 8px}.hero p{color:var(--dim);margin:0 0 14px}.hero .row{margin:0}
  .hero-art{flex:0 1 clamp(145px,28%,245px);height:auto;min-width:0;align-self:end;pointer-events:none;margin:-10px -4px -14px 0}.hero-art img{display:block;width:100%;height:auto;aspect-ratio:16/9;object-fit:contain;opacity:.87}
  .metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:0 0 22px}.metric{background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:10px 13px;min-width:0}.metric span,.metric small{display:block;color:var(--dim);font-size:11.5px}.metric strong{display:block;margin:2px 0 1px;font-size:16px;line-height:1.4;overflow-wrap:anywhere}
  .hub-label{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin:0 0 8px}.hub-label h2{font-size:16px;margin:0}.hub{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.hub-card{border:1px solid var(--line);border-radius:12px;background:var(--paper);padding:11px 13px;min-width:0;min-height:90px}.hub-card:hover{border-color:#a9c5b8;background:#f9fcf7}.hub-link{display:block;font-weight:750;color:var(--fg);line-height:1.35;margin-bottom:3px}.hub-card:hover .hub-link{color:var(--acc)}.hub-link span{float:right;color:var(--acc);font-size:15px}.hub-card small{display:block;color:var(--dim);line-height:1.5}
  .card{background:var(--paper);border:1px solid var(--line);border-radius:var(--radius);padding:clamp(13px,2vw,20px);margin-bottom:12px;min-width:0}.card h2{margin:0 0 10px;font-size:16px;font-weight:750;line-height:1.45}.card h3{font-size:13px;margin:12px 0 5px}.card p{margin:6px 0 11px}.card h2 .muted{font-weight:400}.card>p:first-of-type{max-width:75ch}
  .twocol{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,205px),1fr));gap:8px 16px}.kv{display:flex;justify-content:space-between;align-items:baseline;gap:10px;padding:5px 0;border-bottom:1px solid var(--line);min-width:0}.kv b{font-weight:650;text-align:right;overflow-wrap:anywhere}.kv span:first-child{color:var(--dim);flex:none}.field{display:grid;gap:4px;min-width:0}.field span{color:var(--dim);font-size:12px}.fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px 12px;margin-bottom:12px}.field-wide{grid-column:1/-1}
  .row{display:flex;gap:7px 9px;align-items:center;flex-wrap:wrap;margin:0 0 8px;min-width:0}.row:last-child{margin-bottom:0}.row.inline-box{padding:8px 10px;border:1px solid var(--line);border-radius:10px;background:var(--subtle)}.row label{color:var(--dim)}.note{padding:8px 11px;background:var(--subtle);border-left:3px solid #9ebdaf;border-radius:5px;color:var(--dim);font-size:12px;margin:8px 0 12px}.warning{background:#fcf3e8;border-left-color:#c59157;color:#774515}.section-label{margin-bottom:8px;display:flex;align-items:center;gap:7px}.feature-list{display:grid;gap:0;margin:8px 0 0}.feature-list>div{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:7px 0;border-bottom:1px solid var(--line)}.feature-list>div:last-child{border-bottom:0}.feature-list small{display:block;color:var(--dim);font-weight:400}.feature-list b{font-size:13px}
  input,textarea,select{background:#fcfdfa;border:1px solid #cddbd2;color:var(--fg);border-radius:8px;padding:7px 9px;width:100%;min-width:0;max-width:100%;font-size:13px}textarea{min-height:85px;resize:vertical;display:block;font-family:Consolas,monospace}input[type=checkbox]{width:auto;accent-color:var(--acc);margin:0 4px 0 0}input[type=checkbox].switch{appearance:none;flex:none;width:34px;height:19px;padding:0;border-radius:99px;background:#d9e1dc;position:relative;cursor:pointer;vertical-align:middle}input.switch::before{content:'';position:absolute;inset:2px auto 2px 2px;width:13px;border-radius:50%;background:#fff;transition:transform .14s}input.switch:checked{background:var(--acc);border-color:var(--acc)}input.switch:checked::before{transform:translateX(14px)}
  .check-row{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--fg);min-height:34px}.check-row small{color:var(--dim)}.field-set{border:0;padding:0;margin:0;min-width:0}.setting-result{min-height:1.2em;margin:5px 0;color:var(--dim)}
  .act,.ghost,.danger,.mini{display:inline-flex;align-items:center;justify-content:center;min-height:34px;gap:5px;border:1px solid transparent;border-radius:8px;padding:5px 11px;font-weight:650;line-height:1.4;white-space:normal;text-align:center}.act{background:var(--acc);color:#fff}.act:hover{background:var(--acc-dark)}.ghost,.mini{background:var(--subtle);color:var(--fg);border-color:var(--line)}.ghost:hover,.mini:hover{background:#e6efe8}.danger{background:#fbefeb;color:var(--bad);border-color:#ecd5cd}.danger:hover{background:#f8e3da}.mini{font-size:12px;min-height:29px}.tertiary{color:var(--acc-dark);font-weight:650;text-decoration:underline;text-underline-offset:3px}.muted{color:var(--dim);font-size:12.5px}
  pre{background:#f4f7f2;border:1px solid var(--line);border-radius:9px;padding:11px;overflow:auto;max-height:min(61vh,540px);margin:0;color:var(--fg);font:12.5px/1.6 Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}.list{max-height:420px;overflow:auto;border:1px solid var(--line);border-radius:9px}.item{padding:7px 9px;border:0;border-bottom:1px solid var(--line);background:none;text-align:left;color:inherit;font:inherit;width:100%;display:flex;align-items:baseline;justify-content:space-between;gap:8px;overflow-wrap:anywhere}.item:last-child{border-bottom:0}button.item:hover,.item.sel,.experience-record:hover,.experience-record.sel{background:var(--soft)}.tag{font-size:11px;color:var(--dim);border:1px solid var(--line);border-radius:5px;padding:0 5px;white-space:nowrap}
  .tbl-wrap{overflow-x:auto}.tbl{border-collapse:collapse;width:100%;text-align:left}.tbl th,.tbl td{padding:7px 5px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}.tbl th{color:var(--dim);font-size:12px}.tbl td:last-child,.tbl th:last-child{text-align:right;white-space:nowrap}
  .toast{position:fixed;right:18px;bottom:16px;z-index:12;max-width:min(440px,calc(100vw - 36px));background:#24483f;color:white;padding:8px 12px;border-radius:10px;opacity:0;transform:translateY(6px);transition:opacity .16s,transform .16s;pointer-events:none;overflow-wrap:anywhere}.toast.show{opacity:1;transform:none}
  .split,.experience-grid{display:grid;grid-template-columns:minmax(160px,.65fr) minmax(0,1.45fr);gap:12px}.experience-grid{margin-top:10px}.experience-records{max-height:60vh;overflow:auto;border:1px solid var(--line);border-radius:10px;padding:5px}.experience-record{padding:7px 9px;border-bottom:1px solid var(--line);cursor:pointer}.experience-record .id{font:11px Consolas,monospace;color:var(--dim);overflow-wrap:anywhere}.experience-record .meta{font-size:12px;margin:3px 0}.experience-form{display:grid;gap:7px}.experience-form label{font-size:12px;color:var(--dim)}
  .autonomy-scroll,.timeline-list{max-height:min(56vh,600px);overflow:auto;overscroll-behavior:contain;padding-right:4px;margin-top:7px}.timeline-list{display:grid;gap:7px}.timeline-item{background:var(--subtle);border:1px solid var(--line);border-radius:9px;padding:8px 10px;overflow-wrap:anywhere}.timeline-time,.timeline-evidence{font-size:11.5px;color:var(--dim)}.timeline-text{font-size:13.5px;line-height:1.65;white-space:pre-wrap}.timeline-warn{color:var(--warn);font-size:12px;margin-top:6px}.timeline-badge{display:inline-block;border:1px solid var(--line);border-radius:5px;padding:0 5px;margin-right:5px;font-size:11px;color:var(--dim)}
  details.card>summary{font-size:15px;font-weight:700;cursor:pointer}details.card[open]>summary{margin-bottom:10px}.log-view{min-height:230px}.answers{display:grid;gap:9px}.answers article{border:1px solid var(--line);border-radius:10px;background:var(--subtle);padding:8px 11px}.answers p{white-space:pre-wrap;overflow-wrap:anywhere}
  @media(max-width:1100px){:root{--nav-width:184px}.sidebar{padding-inline:11px}.hub{grid-template-columns:repeat(2,minmax(0,1fr))}}
  @media(max-width:850px){:root{--nav-width:156px}.nav-link{padding-inline:8px;gap:7px}.topbar-inner{padding-inline:14px}.twocol{grid-template-columns:1fr}.metric{padding:8px}.metric strong{font-size:14px}}
  @media(max-width:660px){html{scrollbar-gutter:auto}.app{display:block}.sidebar{position:static;height:auto;padding:9px 11px 6px;border-right:0;border-bottom:1px solid var(--line);gap:7px}.sidebar nav{grid-template-columns:repeat(3,minmax(0,1fr));gap:4px}.sidebar .brand{padding:0 2px}.brand-mark{width:29px;height:29px;font-size:16px}.brand strong{font-size:14px}.brand small,.side-label,.local-note{display:none}.nav-link{justify-content:center;min-height:34px;font-size:12px;padding:5px 3px}.nav-link svg{width:14px;height:14px}.topbar-inner{min-height:42px;padding:6px 11px}.topbar{min-height:42px}.breadcrumb{display:none}.status-rail{justify-content:flex-start;width:100%}.status-rail .refresh-button{margin-left:auto}#st-up,#st-tick{display:none}main{padding:13px 11px 40px}.hero{min-height:132px;padding:14px;margin-bottom:10px;gap:2px}.hero p{font-size:12.5px;margin-bottom:9px}.hero h1{font-size:27px}.hero-art{flex-basis:26%;margin:0 -8px -3px 0}.metrics{grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin-bottom:12px}.hub{gap:6px}.hub-card{padding:8px;min-height:75px}.fields,.split,.experience-grid{grid-template-columns:1fr}.field-wide{grid-column:auto}.subnav{gap:4px;margin-bottom:12px}.subnav a{padding:4px 7px}.row>input,.row>textarea,.row>select{min-width:min(100%,115px)!important}}
  body[data-edition="source"] [data-portable-only],body[data-edition="portable"] [data-source-only]{display:none!important}
  body[data-edition="portable"] .hero-art{flex:0 0 clamp(130px,21%,170px);margin:-10px 0 -15px}
  body[data-edition="portable"] .hero-art img{aspect-ratio:1;opacity:1}
  @media(max-width:660px){body[data-edition="portable"] .hero-art{flex-basis:clamp(80px,27%,105px);margin:0 -3px -5px 0}}
  .role-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-template-areas:'input draft' 'preview draft';grid-template-rows:auto 1fr;gap:12px;align-items:start}.role-grid>article{margin:0}.role-grid>article:first-child{grid-area:input}.role-grid>.role-form{grid-area:draft}.role-grid>.role-preview{grid-area:preview}
  .pe-dialog{border:0;border-radius:14px;padding:0;width:min(680px,92vw);box-shadow:0 18px 50px rgba(0,0,0,.3)}.pe-dialog::backdrop{background:rgba(20,30,26,.4)}.pe-dialog>div{padding:16px 20px 18px}.pe-dialog h2{margin:0 0 6px}.pe-check-list{margin:8px 0 12px;padding-left:20px;max-height:46vh;overflow:auto;line-height:1.75}
  @media(max-width:850px){.role-grid{grid-template-columns:minmax(0,1fr);grid-template-areas:'input' 'draft' 'preview';grid-template-rows:none}}
  .sources-list{list-style:none;padding:0;margin:6px 0}.sources-list li{white-space:normal;overflow-wrap:anywhere;margin:4px 0}
  .role-form textarea{min-height:66px}.role-caption{margin:4px 0!important}.role-status{min-height:1.6em;color:var(--dim);overflow-wrap:anywhere}
  @media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
</style></head>
<body data-edition="source">
<a class="skip" href="#main">跳到内容</a>
<div class="app">
  <aside class="sidebar">
    <a class="brand" data-go="overview" href="#overview"><span class="brand-mark" aria-hidden="true"><img src="/assets/napatri-mark.png" alt="" width="128" height="128"></span><span><strong>NapAtri</strong><small>机器人控制台</small></span></a>
    <button type="button" id="coast-find" data-portable-only hidden aria-haspopup="dialog" aria-keyshortcuts="Control+k Meta+k"><svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2"><circle cx="10.5" cy="10.5" r="7"/><path d="M16 16l5 5"/></svg>查找页面<kbd>Ctrl K</kbd></button>
    <nav aria-label="主导航">
      <div class="side-label">工作台</div>
      <a class="nav-link" data-area-link="runtime" data-go="overview" href="#overview" data-current aria-current="page"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l2.5-6 4 12L16 12h5"/><rect x="2.5" y="3.5" width="19" height="17" rx="3"/></svg><span>运行状态</span></a>
      <a class="nav-link" data-area-link="permissions" data-go="permissions" href="#permissions"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 5 6.5v5c0 4.2 2.9 7.4 7 9 4.1-1.6 7-4.8 7-9v-5L12 3.5Z"/><path d="m9.4 12 1.9 1.9 3.4-3.6"/></svg><span>权限</span></a>
      <a class="nav-link" data-area-link="persona" data-go="persona" href="#persona"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.2" r="3.6"/><path d="M4.6 20.4c1.2-4 4-6 7.4-6s6.2 2 7.4 6"/></svg><span>人设</span></a>
      <a class="nav-link" data-area-link="connectors" data-go="kit" href="#kit"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v4"/></svg><span>连接器</span></a>
      <a class="nav-link" data-area-link="logs" data-go="logs" href="#logs"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 6h14M5 12h14M5 18h9"/><circle cx="18.4" cy="18" r="1.6"/></svg><span>日志</span></a>
      <a class="nav-link" data-area-link="space" data-go="diary" href="#diary"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 10.3 12 3.4l8.5 6.9"/><path d="M5.6 9.4v11h12.8v-11"/><path d="M9.8 20.4v-5.2h4.4v5.2"/></svg><span>独立空间</span></a>
    </nav>
    <div class="local-note"><strong>本机工作区</strong>只监听回环地址 · 不对外开放</div>
  </aside>
  <div class="workspace">
    <header class="topbar"><div class="topbar-inner">
      <div class="breadcrumb"><span>控制台</span><span aria-hidden="true">/</span><b id="crumb">总览</b></div>
      <div class="status-rail" aria-label="连接状态">
        <div class="notice-wrap">
          <button type="button" class="notice-button" id="notice-btn" aria-haspopup="dialog" aria-expanded="false" aria-label="通知" title="通知" onclick="toggleNotices()"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 9a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6"/><path d="M10.3 20a2 2 0 0 0 3.4 0"/></svg><span class="notice-badge" id="notice-badge" hidden>0</span></button>
          <div class="notice-panel" id="notice-panel" role="dialog" aria-label="通知列表" hidden>
            <div class="notice-head"><strong>通知</strong><span class="row" style="gap:4px"><button type="button" class="ghost" onclick="markNoticesRead()">全部已读</button><button type="button" class="ghost" onclick="clearNotices()">清空</button></span></div>
            <div class="notice-list" id="notice-list"></div>
          </div>
        </div>
        <span id="st-run" class="pill">进程 · 查询中</span><span id="st-acc" class="pill">QQ · 查询中</span>
        <span id="st-up" class="pill quiet">运行时长 —</span><time class="pill quiet" id="st-tick" title="最近状态检查">--:--:--</time>
        <button class="refresh-button" type="button" onclick="refresh()" aria-label="刷新运行状态" title="刷新运行状态">⟳</button>
      </div>
    </div></header>
    <main id="main" tabindex="-1">
      <div class="page-head" id="page-head" hidden><span class="eyebrow" id="page-area"></span><h1 id="page-title" tabindex="-1"></h1><p id="page-desc"></p></div>
      <nav class="subnav" id="subnav" aria-label="当前分区导航" hidden></nav>
  <section class="pane" id="tab-overview" data-area="runtime" data-label="总览" data-desc="">
    <div class="hero">
      <div class="hero-copy"><span class="eyebrow">LOCAL WORKSPACE</span><h1>NapAtri 控制台</h1><p>群里，给她留个位置。</p>
        <div class="row"><a class="act" data-go="runtime" href="#runtime">查看运行状态</a><a class="ghost" data-go="diary" href="#diary">翻翻日记</a></div>
      </div>
      <div class="coast-scene" data-portable-only aria-hidden="true"><span class="coast-plush"></span></div>
      <picture class="hero-art" aria-hidden="true"><source media="(prefers-reduced-motion: reduce)" srcset="/assets/atri-rest-poster.webp"><img src="/assets/atri-rest.webp" alt="" width="384" height="216" decoding="async" fetchpriority="low"></picture>
    </div>
    <div class="metrics" aria-label="运行摘要">
      <div class="metric"><span>机器人控制 API</span><strong id="metric-control">查询中</strong><small>本机机器人后台</small></div>
      <div class="metric"><span>QQ 接入</span><strong id="metric-qq">查询中</strong><small id="metric-account">正在检查连接</small></div>
      <div class="metric"><span>群聊 Runtime</span><strong id="metric-runtime">查询中</strong><small>以当前实例回报为准</small></div>
      <div class="metric"><span>当前聊天模型</span><strong id="metric-model">—</strong><small id="metric-version">正在核对进程版本</small></div>
    </div>
    <article class="card" data-portable-only id="setup-home"><div class="row"><b>首次使用</b><button type="button" class="ghost" id="nap-first-help">第一次装？</button><a data-go="kit" href="#kit" class="ghost">填写 QQ 接入</a><a data-go="config" href="#config" class="ghost">配置模型</a><a data-go="roles" href="#roles" class="ghost">选择或创建角色</a></div><div id="setup-home-state" role="status" class="muted">正在检查配置…</div></article>
    <div class="hub-label"><h2>功能入口</h2><span class="muted">点击「?」查看说明，不会执行操作</span></div>
    <div class="hub">
        <a class="hub-card" data-go="runtime" href="#runtime"><strong class="hub-link">运行状态<span aria-hidden="true">↗</span></strong><small>进程心跳、QQ 连接、对话链路与当前加载的能力</small></a>
        <a class="hub-card" data-go="permissions" href="#permissions"><strong class="hub-link">权限<span aria-hidden="true">↗</span></strong><small>主动行为授权、记忆总闸、会话范围与静音</small></a>
        <a class="hub-card" data-go="persona" href="#persona"><strong class="hub-link">人设<span aria-hidden="true">↗</span></strong><small>人设表、角色资料与本地试聊</small></a>
        <a class="hub-card" data-go="kit" href="#kit"><strong class="hub-link">连接器<span aria-hidden="true">↗</span></strong><small>QQ 接入、模型接口、视觉与语音</small></a>
        <a class="hub-card" data-go="logs" href="#logs"><strong class="hub-link">日志<span aria-hidden="true">↗</span></strong><small>实时日志、回执诊断与错误行</small></a>
        <a class="hub-card" data-go="diary" href="#diary"><strong class="hub-link">独立空间<span aria-hidden="true">↗</span></strong><small>日记、时间线、自主活动、记忆与她的本机空间</small></a>
    </div>
  </section>
  <section class="pane" id="tab-chains" data-area="runtime" data-label="新链 / 旧链" data-desc="两条链的职责、正在运行的能力和它们能用的范围。" hidden>
    <div class="note" id="chain-note">状态取自原机器人；配置和实际已加载版本分开显示。这里不直接切换路由或扩大授权。</div>
    <div class="twocol">
      <article class="card"><div class="section-label"><span class="pill info">新链</span><span class="pill" id="chain-new-state">查询中</span></div>
        <h2>Runtime 对话链</h2><p class="muted" id="chain-scope">正在读取私聊与群聊的配置范围…</p>
        <div class="feature-list" id="chain-runtime"><div>正在查询群聊 Runtime 功能…</div></div>
        <h3>图像与回复</h3><p class="muted">Flash 先识别画面和文字，再结合上下文理解，最后生成回复。最多 4 张，保留图片顺序；近期图像可在原会话内追问。群聊和私聊使用相同的分段上限与独立回执。</p>
        <p class="muted">读人、情绪和记忆按需参与；群聊记忆另有授权。在线不代表每一轮都使用了这些功能。</p>
        <a class="tertiary" data-go="logs" href="#logs">看实际轮次与回执 ↗</a>
      </article>
      <article class="card"><div class="section-label"><span class="pill info">旧链</span><span class="pill quiet">现有路由保留</span></div>
        <h2>原对话链与专用功能</h2><p class="muted">旧链不是新链失败时的自动兜底。按既有路由处理专用请求，实际功能仍受配置与权限约束。</p>
        <div class="feature-list" id="chain-legacy"><div>正在读取已配置能力…</div></div>
        <div class="row" style="margin-top:12px"><a class="ghost" data-go="debug" href="#debug">打开试聊</a><a class="ghost" data-go="vision" href="#vision">媒体与视觉</a></div>
      </article>
    </div>
  </section>
  <section class="pane" id="tab-diary" data-area="space" data-label="她的日记" data-desc="日记原文、活动记录和年表分开看，不把想象当事实。" hidden>
    <div class="card">
      <h2>日记原文 <span class="muted">· 本地只读</span></h2>
      <div class="row"><label for="diary-date" class="muted">日期</label><input id="diary-date" aria-label="日记日期" type="date" style="max-width:158px" onchange="loadDiary(this.value)">
        <button type="button" class="ghost" onclick="openDiaryDay(0)">今天</button><button type="button" class="ghost" onclick="openDiaryDay(-1)">昨天</button>
        <select id="diary-recent" aria-label="有日记的日期" style="max-width:172px" onchange="if(this.value) loadDiary(this.value)"><option value="">有记录的日期…</option></select>
        <button type="button" class="ghost" onclick="loadDiary($('#diary-date').value)">刷新</button><span id="diary-meta" class="muted" aria-live="polite">待读取</span></div>
      <div id="diary-rows" class="timeline-list"></div>
    </div>
    <div class="twocol">
    <div class="card">
      <h2>今天我做了什么 <span class="muted">（她自己的记录）</span></h2>
      <div class="row">
        <button type="button" class="ghost" onclick="loadWhatIDid(0)">今天</button>
        <button type="button" class="ghost" onclick="loadWhatIDid(1)">昨天</button>
      </div>
      <div id="what-i-did" class="muted" style="white-space:pre-line;line-height:1.8;margin-top:8px">翻一翻…</div>
    </div>
    <div class="card">
      <h2>一路走来 <span class="muted">（她的日子）</span></h2>
      <div id="life-timeline" class="muted" style="white-space:pre-line;line-height:1.8">翻一翻…</div>
    </div>
    </div>
  </section>
  <section class="pane" id="tab-autonomy" data-area="space" data-label="自主与自传" data-desc="查看任务、计划、手记和记忆候选；变更会单独提示。" hidden>
    <div class="card">
      <h2>自主活动 · 任务与记忆</h2>
      <div class="row">
        <button type="button" class="ghost" onclick="loadAutonomy()">刷新</button>
        <a data-go="permissions" href="#permissions" class="ghost">主动行为权限</a>
        <span class="muted" id="autonomy-msg"></span>
      </div>
      <div class="row" style="margin-top:8px">
        <button type="button" class="ghost" onclick="loadAutonomyTasks()">查看任务</button>
        <button type="button" class="ghost" onclick="loadPlans()">计划状态</button>
        <button type="button" class="ghost" onclick="loadAutonomyMemory()">查看记忆</button>
        <button type="button" class="ghost" onclick="loadV5()">V5 状态</button>
        <input id="autonomy-memory-q" placeholder="搜索记忆关键词" style="width:180px;padding:4px 6px" />
        <button type="button" class="ghost" onclick="loadAutonomyMemory($('#autonomy-memory-q').value)">受控回忆</button>
        <button type="button" class="ghost" onclick="exportAutonomy('json')">导出 JSON</button>
        <button type="button" class="ghost" onclick="exportAutonomy('jsonl')">导出 JSONL（最多100）</button>
        <button type="button" class="ghost" onclick="loadAutobio()">查看自传候选</button>
      </div>
      <div class="autonomy-scroll">
        <div id="autonomy-body" class="muted" style="white-space:pre-line;line-height:1.7;margin-top:8px">还未读取。</div>
        <div id="autonomy-tasks" class="muted" style="white-space:pre-line;line-height:1.6;margin-top:6px">点“查看任务”读取，只读。</div>
        <div id="autonomy-plans" class="muted" style="white-space:pre-line;line-height:1.6;margin-top:6px"></div>
        <div id="autonomy-memory" class="muted" style="white-space:pre-line;line-height:1.6;margin-top:6px"></div>
        <div id="autonomy-v5" class="muted" style="white-space:pre-line;line-height:1.6;margin-top:6px"></div>
        <div id="autobio-list" class="muted" style="white-space:pre-line;line-height:1.6;margin-top:6px"></div>
      </div>
    </div>
    <article class="card">
      <h2>自主性开关</h2>
      <p class="note">这些开关控制她主动做事和主动联系。保存后要重启机器人；关闭只停止以后触发，不删已有记录。</p>
      <div class="fields">
        <label class="check-row"><input type="checkbox" class="switch" id="auto-agency"> 行动力 <small>自己找事做、排任务</small></label>
        <label class="check-row"><input type="checkbox" class="switch" id="auto-inner"> 内在计划 <small>长期念头、计划、自省</small></label>
        <label class="check-row"><input type="checkbox" class="switch" id="auto-private"> 私聊主动 <small>按规则主动私聊管理者</small></label>
        <label class="check-row"><input type="checkbox" class="switch" id="auto-proactive-v5"> 预约提醒 v5 <small>到点提醒，不会自己乱发</small></label>
        <label class="check-row"><input type="checkbox" class="switch" id="auto-autobio"> 自传候选自动生成 <small>从经历里生成待审候选</small></label>
      </div>
      <div class="row"><button type="button" class="act" id="auto-save" onclick="saveAutonomySwitches()">保存并重启机器人</button><span class="role-status" id="auto-msg" role="status"></span></div>
    </article>
    <div class="card">
      <h2>她的手记 <span class="muted">（她停在半路的事）</span></h2>
      <div id="handbook-list" class="muted" style="white-space:pre-line;line-height:1.7">翻一翻…</div>
    </div>
    <details class="card"><summary>创作空间、任务队列与说说归档</summary><div class="note">只读原服务的记录。不启动会话，也不发布内容。</div><div class="row"><button type="button" class="ghost" onclick="loadArchive('space')">空间目录</button><button type="button" class="ghost" onclick="loadArchive('spacetask')">创作队列</button><button type="button" class="ghost" onclick="loadArchive('qzone/list')">说说留档</button></div><pre id="archive-extra">选一项读取。</pre></details>
  </section>
  <section class="pane" id="tab-runtime" data-area="runtime" data-label="运行状态" data-desc="查看本机进程、控制接口、QQ 连接与当前加载版本。" hidden>
    <div class="card">
      <h2>运行状态</h2>
      <div class="row">
        <button type="button" class="act" data-bot onclick="bot('start')">启动机器人</button>
        <button type="button" class="ghost" data-bot onclick="bot('restart')">重启机器人</button>
        <button type="button" class="danger" data-bot onclick="bot('stop')">停止机器人</button>
      </div>
      <div class="grid" id="ov-grid"><p class="muted">正在查询原实例…</p></div><div id="bot-msg" class="setting-result" aria-live="polite"></div>
    </div>
    <div class="card">
      <h2>群 / 配额 / 焦点</h2>
      <pre id="ov-groups">—</pre>
    </div>
    <div class="card" data-source-only>
      <h2>停止全部服务</h2>
      <div class="row">
        <button type="button" class="danger" onclick="shutdownAll(false)">关闭全部（她停机）</button>
        <button type="button" class="danger" onclick="shutdownAll(true)">连 Ollama 一起关</button>
        <span class="muted" id="shutdown-msg"></span>
      </div>
      <div class="muted" style="font-size:12px;margin-top:6px">
        这不是关闭网页：会停止机器人、控制台、语音、NapCat 和守护进程。需要明确确认。
      </div>
    </div>
  </section>
  <section class="pane" id="tab-vision" data-order="3" data-area="connectors" data-label="视觉与本地模型" data-desc="Runtime 的 Flash 多图和旧链的 Ollama/OCR 是不同入口。" hidden>
    <div class="note"><b>Runtime Flash：</b>新链有两层图像理解与同会话证据复用，这里的 Ollama 控件不切换 Flash。<a class="tertiary" data-go="chains" href="#chains">查看新链 ↗</a></div>
    <div class="card">
      <h2>旧链视觉模型 · Ollama</h2>
      <div class="row"><span class="muted">运行状态：</span><span id="vision-live">读取中…</span></div>
      <div class="row inline-box" data-source-only>
        <span class="muted">语音/视觉资源：</span>
        <select id="vv-mode" aria-label="语音与视觉资源模式" style="max-width:300px">
          <option value="exclusive">互斥：一次只开一个</option>
          <option value="both">允许同时：显存够时都开</option>
        </select>
        <button type="button" class="act" onclick="saveVoiceVisionMode()" id="vv-save" disabled>应用</button>
        <span class="muted" id="vv-msg"></span>
      </div>
      <div class="row">
        <span class="muted">主模型：</span>
        <select id="vm-main" aria-label="主视觉模型" style="max-width:220px"></select>
        <span class="muted" style="margin-left:12px">图多用：</span>
        <select id="vm-fast" aria-label="多图快速模型" style="max-width:220px"></select>
        <button type="button" class="act" onclick="applyVisionModels()" id="vm-save" disabled>应用</button>
        <span class="muted" id="vm-msg"></span>
      </div>
      <div class="row inline-box">
        <span class="muted">Ollama 服务：</span>
        <b id="ollama-state" style="color:var(--dim)">查状态中…</b>
        <button type="button" class="act" data-source-only onclick="ollamaCtl('start')">开启</button>
        <button type="button" class="danger" data-source-only onclick="ollamaCtl('stop')">关闭（省内存）</button>
        <span class="muted">实际按本机配置运行</span>
      </div>
      <div class="row">
        <button type="button" class="act" onclick="warmVision()">预热模型</button>
        <button type="button" class="ghost" onclick="visionLoad()">加载到这里</button>
        <button type="button" class="danger" data-source-only onclick="visionStop()">停止（释放显存）</button>
        <button type="button" class="ghost" data-source-only onclick="restartOllama()">重启 Ollama</button>
        <button type="button" class="ghost" onclick="checkOllama()">检测</button>
        <span class="muted" id="ollama-msg"></span>
      </div>
      <div class="grid" id="ollama-grid"></div>
      <pre id="ollama-models" class="muted" style="margin-top:10px">—</pre>
    </div>
  </section>
  <section class="pane" data-source-only id="tab-voice" data-order="4" data-area="connectors" data-label="语音合成" data-desc="本地语音服务、显存状态与试听，不发送 QQ。" hidden>
    <div class="card">
      <h2>语音模型 <span class="muted">· GPT-SoVITS</span></h2>
      <div class="row">
        <span class="muted">状态：</span><span id="voice-state">读取中…</span>
        <span class="muted" style="margin-left:16px">显存：</span><span id="vram-line">读取中…</span>
      </div>
      <div class="row inline-box">
        <span class="muted">语音服务：</span>
        <b id="voice-mode" style="color:var(--dim)">查状态中…</b>
        <button type="button" class="act" onclick="voiceCtl('start')">开启</button>
        <button type="button" class="danger" onclick="voiceCtl('stop')">关闭（省内存）</button>
        <span class="muted">按需模式：开机不占内存，说话时才起，闲置 20 分钟自动关</span>
      </div>
      <div class="row">
        <button type="button" class="act" onclick="voiceInit()">一键初始化</button>
        <button type="button" class="ghost" onclick="voiceStatus()">刷新状态</button>
        <button type="button" class="danger" onclick="voiceStop()">停止（释放显存）</button>
        <input id="voice-text" placeholder="试听内容" aria-label="试听内容" style="max-width:280px">
        <button type="button" class="ghost" onclick="voiceSay()">试听</button>
        <span class="muted" id="voice-msg"></span>
      </div>
      <div id="voice-player"></div>
    </div>
  </section>
  <!-- 时间线 -->
  <section class="pane" id="tab-timeline" data-area="space" data-label="时间线" data-desc="来源、时间和覆盖范围分开显示。" hidden>
    <div class="card">
      <h2>时间线 <span class="muted">（只读 · 记忆来源可解释 · 不改变任何记忆）</span></h2>
      <div class="row">
        <label class="muted">显示条数：</label>
        <select id="timeline-limit" onchange="loadTimeline()" style="max-width:120px">
          <option value="10">10</option>
          <option value="20" selected>20</option>
          <option value="50">50</option>
        </select>
        <button type="button" class="ghost" onclick="loadTimeline()">刷新</button>
        <span class="muted" id="timeline-meta">读取中…</span>
      </div>
      <div id="timeline-warn" class="timeline-warn" hidden></div>
      <div id="timeline-list" class="timeline-list"></div>
    </div>
  </section>

  <!-- 经历 -->
  <section class="pane" id="tab-experience" data-area="space" data-label="经历审核" data-desc="查看已有判断；手动审核不会自动执行动作。" hidden>
    <div class="card">
      <h2>经历判断 <span class="muted">（只读记录 · 手动审核 · 不自动执行动作）</span></h2>
      <div class="muted" style="margin-top:4px">审核只记录判断；下一次只能核实动作类别，具体做法和顺序不保证。</div>
      <div class="muted" id="experience-plan-note" style="margin-top:4px"></div>
      <div class="row">
        <button type="button" class="ghost" onclick="loadExperience()">刷新</button>
        <span class="muted" id="experience-meta">读取中…</span>
      </div>
      <div class="experience-grid">
        <div class="experience-records" id="experience-records">读取中…</div>
        <div>
          <div id="experience-empty" class="muted">选左边一条记录，填写审核内容。</div>
          <form id="experience-form" class="experience-form" hidden onsubmit="submitExperienceReview(event)">
            <div class="muted" id="experience-selected"></div>
            <label>这次要审什么</label>
            <select id="exp-status"><option value="changed">她下次要换个做法</option><option value="kept">还是原来的做法</option></select>
            <label>以前怎么想</label>
            <textarea id="exp-before" rows="3" placeholder="例如：短回复就是不想聊"></textarea>
            <label>现在怎么想</label>
            <textarea id="exp-after" rows="3" placeholder="例如：也许在忙，先留一点解释空间"></textarea>
            <label>为什么变了</label>
            <input id="exp-reason" placeholder="例如：他说当时在赶车">
            <label>下次想怎么做</label>
            <input id="exp-next" placeholder="例如：先问一句是不是在忙">
            <label style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="exp-two-stage" style="width:auto"> 使用两阶段验证（先做 A，再做 B；系统会生成两个产物路径）</label>
            <label style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="exp-continue" style="width:auto"> B 要承接 A（要求先 read A，再写 B）</label>
            <div class="row"><button class="act" type="submit" id="exp-submit">提交审核</button><span class="muted" id="experience-form-msg"></span></div>
          </form>
        </div>
      </div>
    </div>
  </section>

  <!-- 调试 -->
  <section class="pane" id="tab-debug" data-order="3" data-area="persona" data-label="本地试聊" data-desc="旧链与 Runtime 试聊使用不同入口。真实 QQ 发送单独折叠。" hidden>
    <div class="twocol">
      <article class="card">
        <h2>旧链 · 原试聊</h2><div class="note">不发 QQ；使用原试聊接口，可能触发机器人内部状态变化。验证模型连通请优先用 API 页。</div>
        <form onsubmit="event.preventDefault(); doSay()">
          <div class="fields"><label class="field"><span>群上下文编号</span><input id="say-gid" inputmode="numeric" placeholder="填写群号" required></label>
          <label class="field"><span>发言名</span><input id="say-name" value="控制台测试"></label>
          <label class="field field-wide"><span>试聊文本</span><input id="say-text" placeholder="写一句试聊内容…" maxlength="1200" required></label></div>
          <div class="row"><button class="act" id="say-button" type="submit">让她回</button></div>
        </form><pre id="say-out" role="status">—</pre>
      </article>
      <article class="card">
        <h2>Runtime · 同材料对照</h2><p class="muted">直接答和允许查证据各生成一个草稿。不发 QQ、不读取旧记忆，只用你填写的样本；最多 4 次模型调用。</p>
        <form onsubmit="event.preventDefault(); runCompare()">
          <div class="fields"><label class="field field-wide"><span>试聊文本</span><input id="cmp-text" maxlength="1200" placeholder="写一句话，比较两种写法…" required></label>
          <label class="field"><span>样本标题（可选）</span><input id="cmp-title" maxlength="48"></label>
          <label class="field"><span>样本记录（可选）</span><input id="cmp-record" maxlength="360"></label></div>
          <div class="row"><button class="act" type="submit" id="cmp-run">生成试聊草稿</button><span class="muted" id="cmp-msg" aria-live="polite"></span></div>
        </form><div id="cmp-answers" class="answers"></div>
      </article>
    </div>
    <details class="card"><summary>旧链 · 看图测试</summary>
      <div class="row"><input id="vis-url" aria-label="图片直链" placeholder="图片直链" style="flex:1;min-width:200px"><input id="vis-ask" aria-label="看图问题" placeholder="问题（可选）" style="max-width:180px"><button type="button" class="ghost" onclick="doVision()">看图</button></div>
      <pre id="vis-out" role="status">—</pre>
    </details>
    <details class="card"><summary>真实发送 QQ · 需要确认</summary>
      <p class="note warning">这会联系真实 QQ 账号。不会自动填收件人；请确认目标、内容以及发送权限。</p>
      <form onsubmit="event.preventDefault(); doSend()">
        <div class="fields">
          <label class="field"><span>会话类型</span><select id="send-type"><option value="group">群聊</option><option value="private">私聊</option></select></label>
          <label class="field"><span>群号 / QQ 号</span><input id="send-id" inputmode="numeric" pattern="[0-9]{5,20}" required></label>
          <label class="field"><span>消息</span><input id="send-text"></label><label class="field"><span>表情标签（可选）</span><input id="send-sticker" placeholder="开心 / 害羞 / 无语"></label>
        </div><button type="submit" class="danger" id="send-button">确认 QQ 发送</button><span class="muted" id="send-result" aria-live="polite"></span>
      </form>
    </details>
  </section>

  <!-- 配置 -->
  <section class="pane" id="tab-config" data-order="2" data-area="connectors" data-label="API 配置" data-desc="本机保存配置；浏览器不回显已存密钥。" hidden>
    <div class="card">
      <h2>聊天模型 · OpenAI 兼容接口</h2>
      <p class="note">测试只验证当前输入，测试后可直接保存。密钥留空保留已存值；改用新地址须同时输入该地址的新 Key。保存不自动重启。</p>
      <form onsubmit="event.preventDefault(); llmSave()">
      <fieldset class="field-set" id="llm-fields" disabled>
        <div class="fields">
          <label class="field"><span>服务商预设（可选）</span><select id="llm-preset" onchange="llmPreset()"><option value="">不使用预设</option><option value="deepseek">DeepSeek</option><option value="kimi">Kimi（月之暗面）</option><option value="glm">智谱 GLM</option><option value="qwen">通义千问</option><option value="siliconflow">硅基流动</option><option value="openrouter">OpenRouter</option><option value="ollama">本地 Ollama</option><option value="custom">自定义</option></select></label>
          <label class="field"><span>模型名称</span><input id="llm-model" placeholder="deepseek-flash"></label>
          <label class="field"><span>接口地址（不含 /chat/completions）</span><input id="llm-base" type="url" placeholder="https://api.deepseek.com"></label>
          <label class="field"><span>模型 API Key</span><input id="llm-key" type="password" autocomplete="new-password" placeholder="读取配置后填写"></label>
          <label class="field" id="llm-models-field" hidden><span>模型列表</span><select id="llm-models" onchange="llmPickModel()"></select></label>
        </div>
        <div class="row"><button class="act" type="button" data-llm-probe onclick="llmTest()">测试连接</button><button class="ghost" type="button" data-llm-probe onclick="llmModels()">列出模型</button><button class="ghost" type="submit" id="llm-save">保存 API 配置</button></div>
      </fieldset>
      </form>
      <div id="llm-probe-state" class="setting-result" role="status" hidden></div>
      <div id="llm-msg" class="setting-result" role="status">测试使用当前输入，不写入配置，也不发 QQ。</div>
      <div class="grid" id="gateway-info"></div>
      <button type="button" class="ghost" onclick="reloadConfig()">重新读取配置</button>
    </div>
    <details class="card"><summary>常用参数 · 配额、视觉与回复习惯</summary>
      <fieldset class="field-set" id="quick-fields" disabled><div class="grid" id="cfg-quick"></div>
        <div class="row" style="margin-top:9px"><button type="button" class="act" onclick="saveQuick()">保存常用参数</button><span class="muted" id="quick-msg" aria-live="polite"></span></div>
      </fieldset>
    </details>
    <details class="card"><summary>高级配置 JSON（已隐藏凭据）</summary>
      <p class="note">只合并编辑内容。隐藏字段保留原值；不会因为没显示而清空密钥。</p>
      <fieldset class="field-set" id="json-fields" disabled><textarea id="cfg-full" aria-label="高级配置 JSON" spellcheck="false" style="min-height:245px"></textarea>
        <div class="row" style="margin-top:9px"><button type="button" class="act" onclick="saveFull()">保存 JSON</button><span class="muted" id="cfg-msg" aria-live="polite"></span></div>
      </fieldset>
    </details>
  </section>

  <section class="pane" id="tab-permissions" data-area="permissions" data-label="权限与开关" data-desc="主动行为授权与记忆选项。查看不会改动机器人。" hidden>
    <div class="twocol">
      <article class="card">
        <h2>对外主动行为</h2><p id="permission-pause" class="muted" aria-live="polite">待读取</p>
        <div class="row"><button type="button" class="ghost" onclick="loadPermissions()">刷新权限</button><button type="button" data-permission="pause" class="danger" onclick="setAutonomyPaused(true)" disabled>暂停对外主动</button><button type="button" data-permission="resume" class="ghost" onclick="setAutonomyPaused(false)" disabled>恢复对外主动</button></div>
        <div class="note">只改变现有的全局主动控制，不扩大群聊和私聊权限。操作前会确认。</div>
        <h3>D 自主发送授权</h3><p id="adv-d-status" class="muted" aria-live="polite">待读取</p>
        <div class="row"><button type="button" data-permission="grant" class="ghost" onclick="grantD()" disabled>授权 D</button><button type="button" data-permission="revoke" class="danger" onclick="revokeD()" disabled>撤销 D</button></div>
      </article>
      <article class="card">
        <h2>记忆与空间的配置开关</h2><p class="muted">显示本机配置，不自动更改选项。保存后下次启动生效。海马体总闸跟随「权限 → 记忆统一授权」；这里只控制主动回忆与时间感。</p>
        <fieldset class="field-set" id="advanced-fields" disabled>
          <label class="check-row"><input type="checkbox" class="switch" id="adv-auto-recall"> 自动回忆 <small>唯一批准命中</small></label>
          <label class="check-row"><input type="checkbox" class="switch" id="adv-hippo-recall"> 海马体主动回忆</label>
          <label class="check-row"><input type="checkbox" class="switch" id="adv-hippo-timeline"> 时间感上下文</label>
          <label class="check-row"><input type="checkbox" class="switch" id="adv-poke"> 拍一拍 <small>被拍后回拍，两边都开才生效</small></label>
          <label class="check-row"><input type="checkbox" class="switch" id="adv-group-at-only"> 群聊只回 @ <small>关掉后才会按接话率主动接话</small></label>
          <label class="check-row"><input type="checkbox" class="switch" id="adv-quota"> 回复配额 <small>10 分钟内最多回复条数；关掉后不限。条数在「常用参数 → 10 分钟配额」调</small></label>
          <label class="check-row"><input type="checkbox" class="switch" id="adv-stickers-enabled"> 启用表情包 <small>允许她按比例发或补表情；具体比例在「常用参数 → 纯表情包/补表情包比例」</small></label>
          <label class="check-row" data-source-only><input type="checkbox" class="switch" id="adv-space-recover"> 空间任务不确定时自动重排一次</label>
          <label class="check-row"><input type="checkbox" class="switch" id="adv-experience-plan"> 两阶段 A/B 审核计划</label>
          <div class="fields"><label class="field"><span>D 起始小时</span><input id="adv-d-from" type="number" min="0" max="23" step="1"></label>
          <label class="field"><span>D 截止小时</span><input id="adv-d-to" type="number" min="0" max="23" step="1"></label>
          <label class="field"><span>D 每日上限</span><input id="adv-d-cap" type="number" min="1" max="10" step="1"></label></div>
          <div class="row"><button type="button" class="act" onclick="saveAdvanced()">保存更改</button><button type="button" class="ghost" onclick="reloadConfig()">放弃草稿</button></div>
        </fieldset><div class="setting-result" id="adv-msg" role="status"></div>
      </article>
      <article class="card" data-portable-only id="scene-grant-card">
        <h2>记忆统一授权</h2>
        <p class="muted" id="scene-grant-state">读取中…</p>
        <div class="row"><button type="button" class="act" onclick="setEventMemoryEnabled(true)">开启事件记忆</button><button type="button" class="ghost" onclick="setEventMemoryEnabled(false)">关闭（保留历史）</button></div>
        <label class="check-row"><input type="checkbox" class="switch" id="scene-operator-consent" onchange="setOperatorConsent(this.checked)"> 统一授权：情绪、海马体、所有私聊事件记忆</label>
        <label class="check-row"><input type="checkbox" class="switch" id="scene-group-memory" onchange="setGroupMemory(this.checked)"> 群记忆（含海马体）：已允许的群按成员自动授权</label>
        <p class="muted">开启后由你这一次授权覆盖以上全部，不再逐个联系人询问；对方发「撤回事件记忆同意」可单独退出，退出后不会被自动恢复。关闭只暂停，不删除历史。</p>
        <h3>断档检查</h3>
        <p class="muted" id="scene-gap-state">断档检查：读取中…</p>
        <div class="row"><button type="button" class="ghost" onclick="loadSceneGap()">检查断档</button><button type="button" class="ghost" data-permission="resume-gap" onclick="resumeSceneGap()" disabled>手动恢复断档</button></div>
        <p class="muted">上次没正常关机（强杀、断电）会留下 gap，事件记忆会被保护、暂时不写入。这里能看到状态，也可以手动恢复；正常退出不会产生 gap。</p>
      </article>
    </div>
    <div class="card"><h2>会话范围</h2><p class="muted">群聊、私聊和群记忆遵守原许可。静音与解除静音在相应会话列表操作；普通开关不会授予新的范围。</p><div class="row"><a class="ghost" data-go="groups" href="#groups">群聊管理</a><a class="ghost" data-go="friends" href="#friends">好友管理</a><a class="ghost" data-go="chains" href="#chains">对话链状态</a></div></div>
    <article class="card" data-portable-only><h2>按当前账号授权的功能</h2><div class="note" id="roster-feature-note">登录后才可在这里改授权。授权功能不等于立即执行。</div>
      <div class="row"><button class="ghost" type="button" id="feature-broadcast" disabled onclick="changeReleaseFeature('groupBroadcast')">群发授权</button><button class="ghost" type="button" id="feature-local-code" disabled onclick="changeReleaseFeature('localCode')">本机代码授权</button><a class="ghost" data-go="groups" href="#groups">去群发入口</a></div>
      <p class="muted">主动私聊使用上方 D 授权，仅向已配置的管理者，受时段、每日上限和全局暂停约束。同一账号在原范围使用，不用反复授权。</p><div class="row"><a class="ghost" data-go="kit" href="#kit">事件记忆总开关</a><span class="muted" id="feature-memory-note">联系人本人只同意一次，随时可撤回。</span></div>
    </article>
  </section>
  <!-- RVC 翻唱 -->
  <section class="pane" data-source-only id="tab-rvc" data-order="5" data-area="connectors" data-label="RVC 翻唱" data-desc="查看转换环境、输出与任务。" hidden>
    <div class="card">
      <h2>RVC 翻唱 <span class="muted">（7 步流水线，一首几分钟；开跑前自动停语音腾显存，跑完自动恢复）</span></h2>
      <div class="row">
        <input id="rvc-song" placeholder="歌曲完整路径（mp3 / wav / flac）" style="flex:1;min-width:340px">
        <button type="button" class="ghost" onclick="rvcPickFile()">浏览文件…</button>
        <button type="button" class="ghost" onclick="rvcPickOriginal()">选列表里的原曲</button>
      </div>
      <div class="row">
        <span class="muted">模型</span><select id="rvc-model" style="max-width:250px"></select>
        <span class="muted" style="margin-left:8px">变调</span><input id="rvc-pitch" type="number" value="0" style="max-width:76px">
        <button type="button" class="act" onclick="rvcStart()">开始转换</button>
        <button type="button" class="ghost" onclick="rvcRefresh()">刷新环境</button><button type="button" class="ghost" onclick="loadRvcJobs()">查看转换任务</button>
        <span class="muted" id="rvc-msg">—</span>
      </div>
      <div class="row">
        <span class="muted">人声</span><input id="rvc-vocal" value="0.9" style="max-width:70px">
        <span class="muted">伴奏</span><input id="rvc-inst" value="0.95" style="max-width:70px">
        <span class="muted">index-rate</span><input id="rvc-rate" value="0.65" style="max-width:70px">
        <span class="muted">protect</span><input id="rvc-protect" value="0.33" style="max-width:70px">
        <span class="muted">f0</span><select id="rvc-method" style="max-width:110px"><option>rmvpe</option><option>harvest</option><option>pm</option></select>
      </div>
      <pre id="rvc-log" class="muted" style="max-height:280px">—</pre>
      <div id="rvc-player"></div><pre id="rvc-jobs" hidden></pre>
    </div>
    <div class="card">
      <h2>她唱过的 <span class="muted">（她唱的歌）</span></h2>
      <div class="row"><button type="button" class="ghost" onclick="loadRvcList()">刷新列表</button><span class="muted" id="rvc-list-msg"></span></div>
      <div class="list" id="rvc-list" style="max-height:360px"></div>
    </div>
  </section>

  <section class="pane" id="tab-roles" data-order="2" data-area="persona" data-label="角色资料" data-desc="选择完整版亚托莉，或导入角色卡、整套 Markdown 人设表。" hidden>
    <article class="card" data-portable-only>
      <h2>选择角色</h2><p class="muted" id="rp-active">待读取</p>
      <div class="row"><select id="rp-list" aria-label="角色库" style="max-width:230px" onchange="rolePick(this.value)"></select><button type="button" class="ghost" onclick="readSelectedRole()">查看所选角色</button>
        <button type="button" class="act" onclick="applySelectedRole()">选为当前角色</button></div>
      <p class="note">完整版亚托莉按原方案加载，自建目录也可按规则加载。切换随时可保存，重启机器人后生效；不会继承别的角色数据或授权。</p>
    </article>
    <p class="note" data-source-only>这里可以生成与试写 NapAtri 的角色草稿，不会替换现用亚托莉的人设。</p>
    <div class="role-grid">
      <article class="card">
        <h2>1 · 提供人设</h2>
        <div class="fields role-form"><label class="field field-wide"><span>人设卡或简短描述</span><textarea id="rp-input" maxlength="16000" placeholder="例如：角色名：远星；平时在一座虚构的航站观察天气，话不多但很耐心。"></textarea></label>
          <label class="field field-wide"><span>导入角色卡（JSON、Markdown 或 TXT）</span><input id="rp-file" type="file" accept=".json,.md,.txt" onchange="readRoleFile(this)"></label>
          <label class="field field-wide"><span>公开搜索线索（可选，只填可公开的作品或主题）</span><input id="rp-search" maxlength="72" placeholder="留空不联网搜索；这里不填 QQ 或个人资料"></label>
        </div>
        <div class="row"><button type="button" id="rp-compose" class="act" onclick="roleDraft(true)">补全缺项</button><button type="button" class="ghost" onclick="roleDraft(false)">只导入不调用模型</button><button type="button" class="ghost" onclick="clearRoleInputs()">清空输入</button></div>
        <div id="rp-progress" role="status" class="role-status">草稿不会写入运行配置。</div><ul class="sources-list muted" id="rp-sources"></ul>
        <details data-portable-only style="margin-top:12px">
          <summary class="ghost">导入一整套多文件人设表</summary>
          <p class="muted">选择一个放有人设稿的目录。只读顶层 Markdown 和可选的「角色方案.json」；需要有角色名、简介再保存。</p>
          <label class="field"><span>人设表目录</span><input id="rp-table-dir" type="file" webkitdirectory multiple onchange="readRoleFolder(this)"></label>
          <label class="field"><span>角色方案：常驻文件、关键词规则、模块与管理者可见</span><textarea id="rp-table-plan" spellcheck="false" maxlength="19000" style="min-height:135px" aria-label="多文件角色方案"></textarea></label>
          <div class="row"><button type="button" class="ghost" onclick="clearRoleFolder()">移除本次目录草稿</button><span class="muted" id="rp-table-status" role="status">未选择人设目录。</span></div>
        </details>
      </article>
      <article class="card role-form">
        <h2>2 · 确认草稿</h2>
        <div class="fields">
          <label class="field"><span>角色名</span><input id="rp-name" maxlength="32"></label><label class="field"><span>可被叫到的别名（逗号分隔、可空）</span><input id="rp-aliases" maxlength="170"></label>
          <label class="field field-wide"><span>简介</span><textarea id="rp-description" maxlength="900"></textarea></label>
          <label class="field field-wide"><span>背景</span><textarea id="rp-background" maxlength="1000"></textarea></label>
          <label class="field field-wide"><span>性格（每条一行）</span><textarea id="rp-traits" maxlength="540"></textarea></label>
          <label class="field field-wide"><span>说话方式</span><textarea id="rp-voice" maxlength="700"></textarea></label>
          <label class="field field-wide"><span>示例（每条一行）</span><textarea id="rp-examples" maxlength="940"></textarea></label>
        </div>
        <div class="row" data-portable-only><button type="button" class="act" onclick="saveRole(true)">保存并设为当前角色</button><button type="button" class="ghost" onclick="saveRole(false)">仅保存到角色库</button></div>
        <span class="muted" id="rp-save" role="status"></span>
      </article>
      <article class="card role-preview"><h2>3 · 听听它怎么说</h2>
      <form class="row" onsubmit="event.preventDefault(); previewRole()"><input id="rp-sample" maxlength="700" style="max-width:480px" placeholder="输入一句试聊的话，不发送到 QQ" aria-label="角色试写内容" required><button type="submit" class="ghost" id="rp-try">生成试写</button></form>
      <div class="row" data-portable-only><button type="button" class="ghost" onclick="previewRole(true)">按已保存的所选方案试写</button></div>
      <pre id="rp-reply" role="status">只生成草稿，不接触过往聊天。</pre>
      </article>
    </div>
  </section>
  <section class="pane" data-portable-only id="tab-kit" data-order="1" data-area="connectors" data-label="QQ 接入" data-desc="官方机器人和 OneBot 都可保存；一次只连接一个。" hidden>
    <article class="card"><h2>1 · 选择接入</h2>
      <p id="qq-current" class="role-status" role="status">正在读取已保存配置…</p>
      <div class="row"><select id="qq-saved" aria-label="已保存的接入配置" style="max-width:25rem" onchange="loadQqEditor()"></select>
        <button class="act" type="button" id="qq-select" onclick="chooseQqConnection()" disabled>设为当前接入</button>
        <button class="ghost" type="button" onclick="newQqProfile('official')">添加 QQ 官方机器人</button>
        <button class="ghost" type="button" onclick="newQqProfile('onebot')">添加 NapCat / LLOneBot</button>
        <button class="ghost" id="qq-new-snow" type="button" onclick="newQqProfile('snowluma')">添加 SnowLuma</button></div>
      <p class="note">切换或修改随时可保存，重启机器人后生效，不强关你的 QQ。官方应用的 OpenID 与 OneBot 的个人账号、群好友和记忆互不继承。</p>
      <div id="desktop-check" data-state="pending">
        <div class="desk-top"><details id="desk-info"><summary id="desk-summary" role="status">正在检查桌面 QQ…</summary><div id="desk-detail"></div><a id="desk-official" href="https://im.qq.com/pcqq/" target="_blank" rel="noopener noreferrer" hidden>腾讯 QQ 官网 ↗</a></details>
        <button type="button" class="ghost" id="desk-again" onclick="checkDesktop(true)">重新检查</button></div>
        <div id="desk-switch" hidden></div>
        <div id="desk-nap" hidden><button type="button" class="ghost" id="nap-test" onclick="testNapService()">测试 NapCat 连接</button><span id="nap-test-note" role="status"></span></div>
      </div>
      <fieldset class="field-set" id="qq-editor" disabled><div class="fields">
        <label class="field"><span>接入名称</span><input id="qq-label" maxlength="50"></label>
        <label class="field"><span>接入类型</span><select id="qq-kind" onchange="renderQqEditor()"><option value="onebot">OneBot v11</option><option value="official">QQ 官方机器人（出站 WebSocket）</option></select></label>
      </div>
      <div id="qq-official-fields" hidden><div class="fields">
        <label class="field"><span>AppID</span><input id="qq-app-id" inputmode="numeric" maxlength="24"></label>
        <label class="field"><span>AppSecret（已保存时留空保留）</span><input id="qq-secret" type="password" autocomplete="new-password" maxlength="300"></label>
      </div><div class="row"><button class="ghost" type="button" onclick="startQqQr()" id="qq-qr-start">扫码绑定官方机器人</button><button class="ghost" type="button" onclick="cancelQqQr()" id="qq-qr-cancel" hidden>取消扫码</button><span id="qq-qr-state" role="status" class="muted"></span></div>
      <img id="qq-qr-image" alt="QQ 官方绑定二维码" width="170" height="170" hidden>
      <p class="muted">扫码需要本机可选组件；也可以用已创建应用的 AppID / AppSecret，不需要 NapCat。</p></div>
      <div id="qq-onebot-fields">
        <div id="snow-card" hidden>
          <div class="row snow-title"><strong>SnowLuma</strong><span class="muted" id="snow-badge">选择安装位置</span></div>
          <div class="row snow-path"><input aria-label="SnowLuma 安装目录" id="snow-dir" placeholder="选择已解压的 SnowLuma 文件夹" autocomplete="off" maxlength="520"><button type="button" class="ghost" id="snow-browse" onclick="snowBrowse()">浏览目录</button></div>
          <label class="field" id="snow-pass-box" hidden><span>设置 SnowLuma 管理密码 · 仅首次</span><input type="password" id="snow-pass" placeholder="大小写字母和数字，至少 10 位" maxlength="128" autocomplete="new-password"></label>
          <div class="row snow-actions"><button type="button" class="ghost" id="snow-start" disabled onclick="snowAct('start')">启动 SnowLuma</button><button type="button" class="ghost" id="snow-qq" disabled onclick="snowAct('qq')">打开桌面 QQ</button><a class="ghost" id="snow-panel" target="_blank" rel="noopener noreferrer" hidden>打开接入面板 ↗</a><button type="button" class="ghost" id="snow-watch" disabled onclick="snowAct('watch')">识别账号</button><button type="button" class="ghost" id="snow-stop" hidden onclick="snowAct('stop')">停止服务</button></div>
          <p id="snow-note" class="muted" role="status"></p><div class="row" id="snow-list" hidden></div>
          <small class="muted">扫码请在桌面 QQ 完成。首次进入接入面板，在「访问令牌」处填管理密码，确认协议后选择要接入的 QQ。</small>
          <details id="snow-advanced"><summary>手动接入与连接测试</summary>
          <div class="row"><input id="snow-file" type="file" accept=".json" hidden onchange="importSnowFile(this)"><button type="button" class="ghost" id="snow-import" onclick="document.getElementById('snow-file').click()">导入账号配置</button>
          <button type="button" class="ghost" id="snow-check" onclick="checkSnowConnection()">测试连接</button><span id="snow-result" role="status" class="muted"></span></div>
          <small class="muted">可选择 config 里的 onebot_账号.json，或填写下方地址和令牌。若 3001 被占用，请先在协议端更换端口。</small></details>
        </div><div class="fields">
        <label class="field"><span>连接方向</span><select id="qq-direction" onchange="renderQqEditor()"><option value="forward">正向 · 亚托莉连接协议端</option><option value="reverse">反向 · 协议端连接亚托莉</option></select></label>
        <label class="field"><span>固定机器人 QQ（可选）</span><input id="qq-expected-bot" inputmode="numeric" maxlength="20" placeholder="留空识别登录账号"></label>
        <label class="field" id="qq-forward-url"><span>OneBot 正向地址</span><input id="qq-ws-url" placeholder="ws://127.0.0.1:3001"></label>
        <label class="field" id="qq-forward-token"><span>OneBot 正向令牌</span><input id="qq-token" type="password" autocomplete="new-password"></label>
        <label class="field" id="qq-reverse-port" hidden><span>本机反向端口 · 默认 3212</span><input id="qq-port" type="number" min="1024" max="65535" value="3212"></label>
        <label class="field"><span>登录器</span><select id="qq-launcher" onchange="renderQqEditor()"><option value="napcat">NapCat</option><option value="snowluma">SnowLuma</option><option value="llonebot">LLOneBot / LuckyLillia</option><option value="external">外部协议端（不拉起）</option></select></label>
        <label class="field field-wide" id="qq-launcher-dir"><span>可信本机安装目录（可选）</span><input id="qq-launcher-path" placeholder="选择已安装的登录器目录"></label>
      </div><div class="row" id="qq-find-launcher"><button type="button" class="ghost" onclick="detectQqLauncher()">查找本机已安装登录器</button><button type="button" class="ghost" id="qq-pick" onclick="pickQqFolder()">浏览目录</button></div><div class="row" id="qq-found"></div></div>
      <div class="row"><button type="button" class="ghost" id="qq-save-only" onclick="saveQqConnection(false)">仅保存配置</button><button type="button" class="act" id="qq-save-current" onclick="saveQqConnection(true)">保存并设为当前</button></div></fieldset>
      <p class="role-status" id="qq-edit-result" role="status"></p>
    </article>
    <article class="card"><h2>2 · 启动与连接</h2>
      <p id="qq-connect-state" class="role-status" role="status">尚未连接。</p>
      <div class="row"><button type="button" class="ghost" onclick="launchQqClient()" id="qq-launch" hidden>启动登录器</button>
      <button type="button" class="ghost" onclick="showQqReverse()" id="qq-reveal" hidden>查看反向地址与令牌</button>
      <button type="button" class="act" onclick="runQqConnection('start')" id="qq-start" disabled>连接机器人</button>
      <button type="button" class="ghost" onclick="runQqConnection('stop')" id="qq-stop" disabled>停止连接</button></div>
      <pre id="qq-reverse-detail" hidden></pre><p class="muted" id="qq-run-result" role="status"></p>
      <p id="kit-check" class="muted">待读取</p><div class="row"><a data-go="runtime" href="#runtime" class="ghost">运行状态</a><a data-go="config" href="#config" class="ghost">配置模型 API</a><a data-go="roles" href="#roles" class="ghost">选择角色</a></div>
    </article>
    <article class="card" id="qq-official-sessions" hidden><h2>3 · 官方应用会话授权</h2>
      <p class="note">官方连接只处理经你允许的群 @ 和私聊文字。先收到事件才会显示为候选；未授权前不会回复。这里不是个人 QQ 的好友或群列表。</p>
      <div class="row"><button type="button" class="ghost" onclick="loadQqOfficialSessions()">刷新已识别会话</button><span id="qq-session-msg" role="status" class="muted"></span></div><div class="list" id="qq-session-list"></div>
    </article>
    <article class="card" id="qq-onebot-settings"><h2>3 · OneBot 会话权限</h2>
      <fieldset class="field-set" id="setup-fields" disabled><div class="fields">
        <label class="field"><span>管理者 QQ（必填）</span><input id="kit-owner" inputmode="numeric" maxlength="20" placeholder="必填：情绪、记忆和授权都以这个号为准"><small class="muted">留空会直接导致启动被拒绝；填写机器人自己的号也会被拒绝。</small></label>
        <label class="field"><span>私聊范围</span><select id="kit-private"><option value="off">不处理私聊</option><option value="owner">仅管理者</option><option value="friends">机器人 QQ 好友及管理者</option></select></label>
        <div class="field"><span>名单和回复权限</span><div class="row"><a class="ghost" data-go="groups" href="#groups">群列表</a><a class="ghost" data-go="friends" href="#friends">好友列表</a></div></div>
      </div><label class="check-row"><input id="kit-event-memory" class="switch" type="checkbox" onchange="document.querySelector('#kit-memory').disabled = !this.checked">事件记忆总开关 <small>关闭不撤销同意、不删记录</small></label>
      <label class="check-row"><input id="kit-memory" class="switch" type="checkbox">同时启用管理者海马体入口 <small>不代替会话本人同意</small></label>
      <div class="row"><button type="button" class="act" onclick="saveKit()">保存 OneBot 权限设置</button></div></fieldset>
      <div class="role-status" id="kit-message" role="status"></div>
    </article>
    <article class="card" id="napcat-panel">
      <h2>NapCat 登录与日志 <span class="muted" id="napcat-status">待读取</span></h2>
      <p class="muted">这里显示当前接入目录下 NapCat 的二维码与运行日志（不读取聊天内容）。独立服务请先启用 OneBot，再点「测试 NapCat 连接」。</p>
      <div id="napcat-qr-box" hidden>
        <img id="napcat-qr" alt="NapCat 登录二维码" style="width:200px;image-rendering:pixelated;background:#fff;padding:6px;border:1px solid var(--line);border-radius:8px">
        <p class="muted" id="napcat-qr-tip">用手机 QQ 扫码登录</p>
      </div>
      <div class="row"><button type="button" class="ghost" onclick="refreshNapcat()">刷新二维码与日志</button></div>
      <p class="muted">重启会退出当前 NapCat 登录并生成新二维码，需要重新扫码；不会关闭普通 QQ。</p>
      <pre id="napcat-log" aria-label="NapCat 日志" style="max-height:280px;overflow:auto;font-size:12px;line-height:1.55;background:#f7f9f7;border:1px solid var(--line);padding:8px;border-radius:8px;white-space:pre-wrap;margin:8px 0 0"></pre>
    </article>
  </section>

  <!-- 人设 -->
  <section class="pane" id="tab-persona" data-order="1" data-area="persona" data-label="人设编辑器" data-desc="按编号编辑人设稿；保存后写进「人设表」文件夹，并登记成角色库里的候选人设。" hidden>
    <article class="card">
      <h2>人设集 <span class="muted">（安装目录下「人设表」的文件夹）</span></h2>
      <div class="row">
        <select id="pe-table" aria-label="人设集" style="max-width:260px" onchange="peOpenTable(this.value)"></select>
        <button type="button" class="ghost" id="pe-refresh" onclick="peRefresh()">刷新</button>
        <button type="button" class="ghost" id="pe-new-table" onclick="peNewTable()">新建人设集</button>
        <button type="button" class="act" id="pe-register" onclick="peRegister()">登记为候选人设</button>
        <span class="muted" id="pe-status" role="status">待读取</span>
      </div>
      <div class="note" id="pe-note">这个编辑器只写本机 Markdown，不切换当前角色、不重启机器人。保存后会自动登记进角色库；内置完整方案只读。</div>
    </article>
    <div class="split">
      <article class="card">
        <h2>条目 <span class="muted">（按编号排序）</span></h2>
        <div class="list" id="pe-files"><div class="muted">待读取…</div></div>
        <div class="row" style="margin-top:10px">
          <input id="pe-new" maxlength="70" placeholder="20-新条目" aria-label="新条目名">
          <button type="button" class="ghost" id="pe-create" onclick="peNewFile()">新建条目</button>
        </div>
        <p class="muted">只填名字会接在选中条目后面；那个编号被占了就排到最后。保存即写盘。</p>
      </article>
      <article class="card">
        <h2 id="pe-title" class="muted">未选择条目</h2>
        <textarea id="pe-body" spellcheck="false" style="min-height:420px" disabled aria-label="人设正文"></textarea>
        <div class="row"><button type="button" class="act" id="pe-save" onclick="peSave()" disabled>保存</button>
          <button type="button" class="danger" id="pe-del" onclick="peDelete()" disabled>删除条目</button>
          <label class="check-row" title="关掉后保存不再弹格式检查，直接写盘"><input type="checkbox" class="switch" id="pe-check-on" checked onchange="peRememberCheck()"> 保存前检查格式</label>
          <span class="muted" id="pe-msg" role="status"></span></div>
      </article>
    </div>
    <dialog id="pe-check" class="pe-dialog" aria-labelledby="pe-check-title">
      <div>
        <h2 id="pe-check-title">格式检查</h2>
        <p class="muted" id="pe-check-sum">…</p>
        <ul id="pe-check-list" class="pe-check-list"></ul>
        <div class="row">
          <button type="button" class="act" id="pe-fix" onclick="peChoose('fix')">让模型自动拟合修改</button>
          <button type="button" class="ghost" id="pe-force" onclick="peChoose('force')">仍然保存</button>
          <button type="button" class="ghost" id="pe-cancel" onclick="peChoose('cancel')">返回修改</button>
        </div>
      </div>
    </dialog>
  </section>

  <!-- 日志 -->
  <section class="pane" id="tab-logs" data-area="logs" data-label="实时日志" data-desc="只在本页刷新，可筛选 Runtime 模块、看图和回执。" hidden>
    <div class="card">
      <h2>实例日志 <span class="muted" id="log-state">待读取</span></h2>
      <div class="row">
        <button type="button" class="ghost" onclick="togglePause()" id="pause-btn">暂停自动刷新</button>
        <button type="button" class="ghost" onclick="pullLogs()">立即刷新</button>
        <select id="log-view" onchange="renderLogs()" aria-label="日志分类" style="max-width:170px"><option value="">所有日志</option><option value="runtime">Runtime</option><option value="vision">视觉 / OCR</option><option value="delivery">发送 / 回执</option><option value="memory">记忆 / 情绪</option></select>
        <input id="log-filter" aria-label="日志关键词" placeholder="过滤关键词" style="max-width:220px" oninput="renderLogs()">
      </div>
      <pre id="logs" class="log-view" tabindex="0">—</pre>
    </div>
  </section>

  <!-- 新旧链日志：Runtime 和旧链分开看 -->
  <section class="pane" id="tab-chain-logs" data-area="logs" data-label="新旧链日志" data-desc="左边是 Runtime 新链，右边是旧链和其余模块；同一份日志分栏显示，不额外写盘。" hidden>
    <div class="card">
      <h2>Runtime 与旧链 <span class="muted" id="chain-log-state">只在本页刷新</span></h2>
      <div class="row" style="margin:0 0 8px"><button type="button" class="ghost" id="chain-log-scroll" onclick="toggleChainScroll()">暂停滚动</button><span class="muted">进入时和每 5 秒自动回到最新</span></div>
      <p class="note">同一份进程日志按来源分栏：左边只显示 [Runtime]，右边是旧链和其余模块。没有匹配时先点「实时日志」刷新。</p>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px">
        <div><h3 style="margin:0 0 6px">Runtime 新链</h3><pre id="runtime-logs" class="log-view" tabindex="0" style="max-height:520px;overflow:auto">—</pre></div>
        <div><h3 style="margin:0 0 6px">旧链 / 其余模块</h3><pre id="legacy-logs" class="log-view" tabindex="0" style="max-height:520px;overflow:auto">—</pre></div>
      </div>
    </div>
  </section>

  <!-- NapCat 收发日志（P8）：和机器人自己的实例日志分开 -->
  <section class="pane" id="tab-napcat-log" data-area="logs" data-label="NapCat 日志" data-desc="NapCat 自己的连接、收发和错误日志；含聊天内容，别公开。" hidden>
    <div class="card">
      <h2>NapCat 收发与错误 <span class="muted" id="napcat-log-state">待读取</span></h2>
      <p class="note">这里看协议端有没有收到、发出、报错。日志里可能有 QQ 号和聊天内容，别把原文公开。</p>
      <div class="row"><button type="button" class="ghost" id="napcat-log-refresh" onclick="refreshNapcatLog()">刷新日志</button><button type="button" class="ghost" id="napcat-log-scroll" onclick="toggleNapcatScroll()">暂停滚动</button><span class="muted">每 5 秒自动刷新并回到最新</span></div>
      <pre id="napcat-log-page" aria-label="NapCat 日志" style="max-height:560px;overflow:auto;font-size:12px;line-height:1.55;background:#f7f9f7;border:1px solid var(--line);padding:10px;border-radius:8px;white-space:pre-wrap">—</pre>
    </div>
  </section>

  <!-- 教她 -->
  <section class="pane" id="tab-learn" data-area="space" data-label="学习库" data-desc="添加、查看现有知识；删除需要确认。" hidden>
    <div class="card">
      <h2>添加学习内容（写入 学习.txt / 记忆库）</h2>
      <div class="row">
        <select id="learn-kind" style="max-width:130px">
          <option>知识</option><option>金句</option><option>梗</option><option>说法</option><option>战术</option>
        </select>
        <input id="learn-tags" placeholder="标签（空格分隔，可空）" style="max-width:240px">
        <input id="learn-from" value="主人手把手" style="max-width:180px" placeholder="来源">
      </div>
      <textarea id="learn-text" placeholder="要教她的内容，一条一条写，每行一条…" style="min-height:200px"></textarea>
      <div class="row" style="margin-top:10px">
        <button type="button" class="act" onclick="doLearn()">教给她</button>
        <span class="muted" id="learn-msg" aria-live="polite"></span>
      </div>
    </div>
    <div class="card">
      <h2>最近学到的 <span class="muted">（点 ✕ 删除，立刻生效）</span></h2>
      <div class="row">
        <button type="button" class="ghost" onclick="loadLearnList()">刷新</button>
        <input id="learn-filter" placeholder="删除关键词（操作需确认）" style="max-width:260px">
        <button type="button" class="danger" onclick="forgetByKeyword()">按关键词删除</button>
      </div>
      <div class="list" id="learn-list" style="max-height:460px"></div>
    </div>
  </section>

  <!-- 群管 -->
  <section class="pane" id="tab-groups" data-area="permissions" data-label="群聊" data-desc="读取当前 OneBot 群列表、原许可范围及静音状态。" hidden>
    <div class="card">
      <h2>群聊管理 <span class="muted">（同步、回复、静音分别管理）</span></h2>
      <div class="row">
        <button type="button" class="act" onclick="loadGroups()">刷新群列表</button>
        <span class="muted" id="groups-msg"></span>
      </div>
      <div class="row" id="groups-grants" data-portable-only></div>
      <div class="note" data-portable-only>群列表同步只读取名单，不会自动开启回复；主动群发还需额外开启并逐次确认目标。</div>
      <div class="tbl-wrap"><table class="tbl" id="groups-tbl">
        <thead><tr><th>群号</th><th>群名</th><th>人数</th><th>允许范围</th><th>状态</th><th>操作</th></tr></thead>
        <tbody></tbody>
      </table></div>
    </div>
    <details class="card" id="group-broadcast" data-portable-only>
      <summary>群发纯文字 · 核对目标后单次提交</summary>
      <div class="note warning">先在权限页开启群发。在下面勾选已授权且未静音的群，每次最多 10 个。接口回执不可靠时停止，不重发。</div>
      <div class="row" id="broadcast-targets"></div>
      <label class="field"><span>正文（最多 1200 字，不接受 CQ 控制码）</span><textarea id="broadcast-text" maxlength="1200"></textarea></label>
      <div class="row" style="margin-top:10px"><button class="act" type="button" id="broadcast-submit" onclick="previewBroadcast()" disabled>预览目标与正文</button><a data-go="permissions" href="#permissions" class="ghost">去权限页</a></div>
      <div id="broadcast-result" class="muted" role="status" style="white-space:pre-line"></div>
    </details>
  </section>

  <!-- 好友 -->
  <section class="pane" id="tab-friends" data-area="permissions" data-label="好友" data-desc="读取当前 OneBot 好友列表与私聊静音状态。" hidden>
    <div class="card">
      <h2>好友管理 <span class="muted">（拉黑 = 她不理这个人）</span></h2>
      <div class="row">
        <button type="button" class="act" onclick="loadFriends()">刷新好友列表</button>
        <span class="muted" id="friends-msg"></span>
      </div>
      <div class="row" id="friends-grants" data-portable-only></div>
      <div class="note" data-portable-only>同步不会擅自授权私聊或记忆。可逐项授权回复；长期事件记忆由对应联系人明确同意。</div>
      <div class="tbl-wrap"><table class="tbl" id="friends-tbl">
        <thead><tr><th>QQ</th><th>备注 / 昵称</th><th data-portable-only>回复授权</th><th>状态</th><th>操作</th></tr></thead>
        <tbody></tbody>
      </table></div>
    </div>
  </section>

  <!-- 数据 -->
  <section class="pane" id="tab-data" data-area="space" data-label="原始记录" data-desc="回复、看图、学习、好感、意见和记忆，按需读取。" hidden>
    <div class="card">
      <h2>数据查看</h2>
      <div class="row">
        <button type="button" class="ghost" onclick="loadData('reply')">回复记录</button>
        <button type="button" class="ghost" onclick="loadData('vision')">看图档案</button>
        <button type="button" class="ghost" onclick="loadData('learn')">学习库</button>
        <button type="button" class="ghost" onclick="loadData('affinity')">好感度</button>
        <button type="button" class="ghost" onclick="loadData('feedback')">意见</button>
        <button type="button" class="ghost" onclick="loadData('memory')">记忆</button>
      </div>
      <div class="row"><button type="button" class="ghost" onclick="loadMemoryStats()">长期库 / 海马体状态</button></div><pre id="data-out" tabindex="0">选一项查看。</pre>
    </div>
  </section>
      <section class="pane" data-portable-only id="tab-workroom" data-area="space" data-label="她的本机空间" data-desc="浏览作品、管理任务和手记；本机创作不向 QQ 发表。" hidden>
    <article class="card"><h2>本机空间状态</h2><pre id="full-space-note" role="status">等待读取当前安装。</pre>
      <div class="row"><button type="button" class="ghost" onclick="NapAtriFull.enter.workroom()">刷新作品与队列</button>
      <button type="button" class="ghost" onclick="NapAtriFull.space('pause',{paused:true})">暂停本机创作</button>
      <button type="button" class="ghost" onclick="NapAtriFull.space('pause',{paused:false})">恢复本机创作</button></div>
      <div class="fields"><label class="check-row"><input type="checkbox" id="full-space-enabled" class="switch">启用本机空间</label>
      <label class="check-row"><input type="checkbox" id="full-space-bg" class="switch">允许后台本机创作</label>
      <label class="check-row"><input type="checkbox" id="full-space-reminders" class="switch">启用预约提醒入口（另需管理者本人同意）</label></div>
      <p class="note">设置在停止连接后保存，下一次启动加载。暂停/恢复本机创作不等于开启 QQ 主动发送。</p>
      <button type="button" id="full-space-save" class="act" onclick="NapAtriFull.saveSpace()" disabled>保存空间与提醒设置</button>
    </article>
    <article class="card"><h2>给她一件本机创作任务</h2><label class="field"><span>最多 300 字</span><textarea id="full-space-task" maxlength="300" placeholder="写一个保存在本机的创作任务"></textarea></label>
      <div class="row"><button type="button" class="act" onclick="NapAtriFull.space('submit')">存入本机队列</button>
      <button type="button" class="ghost" onclick="NapAtriFull.space('run',{mode:'next',confirm:true},'运行下一个本机任务？只写本机，不发 QQ。')">运行下一项</button>
      <button type="button" class="ghost" onclick="NapAtriFull.space('run',{mode:'free',confirm:true},'运行一轮自由创作？只写本机，不发 QQ。')">自由创作一轮</button></div>
      <p class="role-status" id="full-space-activity" role="status"></p><div id="full-space-queue" class="list"></div>
      <details><summary>手记与待续作</summary><div id="full-space-handbook" class="list"></div></details>
    </article>
    <article class="card"><h2>她写下的本机作品</h2><div id="full-space-works" class="row"></div><pre id="full-space-work" role="status">选中一个作品查看。SVG 按文本显示。</pre><img id="full-space-work-image" style="max-width:100%;max-height:420px" alt="本机作品图片" hidden></article>
  </section>
  <section class="pane" data-portable-only id="tab-stickers" data-area="space" data-label="表情包" data-desc="查看、改标签、批量上传或移除本机表情；不发 QQ。" hidden>
    <article class="card"><h2>本机表情目录</h2>
      <p class="note">这里管理她实际会用的表情：文件名里的中文就是标签，例如「开心，大笑.jpg」；没有中文标签的会先放进「未分类」，之后可以改。预览只读本机，不会发 QQ；移除会移到 old-stickers，不直接删除。</p>
      <p class="note">Runtime 模式：模型在回复里自己点名 <code>&lt;sticker:名称&gt;</code>；旧链的比例只在 Runtime 回复失败退回时兜底，不抢 Runtime 的决定。</p>
      <div class="row" style="align-items:end;gap:8px;flex-wrap:wrap">
        <label class="field" style="margin:0;min-width:200px;max-width:260px"><span>分组</span><select id="sticker-group" onchange="NapAtriFull.stickerSelectGroup(this.value)"></select></label>
        <button type="button" class="ghost" id="sticker-new-group" onclick="NapAtriFull.stickerNewGroup()">新建分组</button>
        <label class="check-row" style="margin:0 0 0 4px"><input type="checkbox" class="switch" id="sticker-tagmatch" onchange="NapAtriFull.stickerTagMatch(this.checked)"> 按标签匹配 <small>关掉后随机抽取</small></label>
      </div>
      <div class="row"><button type="button" class="ghost" id="sticker-refresh" onclick="NapAtriFull.stickers()">刷新表情</button>
        <label class="act" style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;background:var(--accent,#0f6b5c);color:#fff;padding:8px 14px;border-radius:8px;font-weight:600">批量上传<input type="file" id="sticker-upload" accept="image/png,image/jpeg,image/gif,image/webp" multiple style="display:none" onchange="NapAtriFull.stickersUpload(this.files)"></label>
        <button type="button" class="danger" id="sticker-remove" onclick="NapAtriFull.stickersRemove()">移除选中</button>
        <span class="role-status" id="sticker-msg" role="status"></span></div>
      <div id="sticker-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin-top:10px"></div>
    </article>
  </section>
  <section class="pane" data-portable-only id="tab-qzone" data-area="space" data-label="QQ 空间" data-desc="Runtime 自主模式：她想发时调用 qzone_post；也可以在这里手动发一条。预览不发送，确认才发。" hidden>
    <article class="card"><h2>一键授权</h2>
      <pre id="full-qzone-note" role="status">等待读取当前安装。</pre>
      <div class="row" style="align-items:end;gap:8px;flex-wrap:wrap">
        <label class="check-row" style="margin:0"><input type="checkbox" class="switch" id="full-qzone-enabled" onchange="NapAtriFull.qzoneSwitch(this.checked)"> 允许她发 QQ 空间</label>
        <label class="field" style="margin:0;min-width:160px"><span>谁可以看</span><select id="full-qzone-visibility" onchange="NapAtriFull.qzoneVisibility(this.value)"><option value="64">仅自己</option><option value="4">好友</option><option value="1">公开</option></select></label>
        <button type="button" class="ghost" id="full-qzone-refresh" onclick="NapAtriFull.enter.qzone()">刷新</button>
      </div>
      <div class="row" style="margin-top:8px;align-items:center;gap:8px;flex-wrap:wrap">
        <label class="check-row" style="margin:0"><input type="checkbox" class="switch" id="full-qzone-runtime-tool" onchange="NapAtriFull.qzoneRuntimeTool(this.checked)"> Runtime 自主发说说 <small>她想发时调用 qzone_post；重启后生效</small></label>
      </div>
      <p class="note">打开后：她可以自己挑时间发（每天最多 1 条），你也可以在下面手动发。关闭开关只会停止以后发，已经发出去的不会删。</p>
      <p class="note" id="full-qzone-runtime-note">Runtime 模式开启时，旧链定时器不掷骰子；关掉这一项才恢复旧链按概率定时发。</p>
      <p id="full-qzone-activity" class="role-status" role="status"></p>
    </article>
    <article class="card"><h2>手动发一条（可选）</h2><label class="field"><span>说说文字（最多 300 字）</span><textarea id="full-qzone-content" maxlength="300" placeholder="想让她现在发什么？"></textarea></label>
      <div class="row"><label class="field"><span>谁可以看</span><select id="full-qzone-right"><option value="">请选择</option><option value="64">仅自己</option><option value="4">好友</option><option value="1">公开</option></select></label>
        <button type="button" class="ghost" id="full-qzone-preview-action" onclick="NapAtriFull.previewQzone()" disabled>预览，不发送</button></div>
      <pre id="full-qzone-preview" role="status">还没有预览。</pre>
      <div class="row"><button type="button" class="danger" id="full-qzone-confirm" onclick="NapAtriFull.confirmQzone()" disabled>确认发到 QQ 空间</button></div>
    </article>
    <article class="card"><h2>发过的说说</h2><p class="note">这里只显示有回执的本地留档；结果不明时先去 QQ 核对，不要重发。</p>
      <button type="button" class="ghost" id="full-qzone-repair" onclick="NapAtriFull.repairQzone()" disabled>补本地记录（已发成功但没留档时用）</button>
      <div id="full-qzone-archive" class="list"></div>
    </article>
  </section>
  <section class="pane" data-portable-only id="tab-plugins" data-order="7" data-area="connectors" data-label="AstrBot 插件" data-desc="安装 AstrBot 原版社区包、打开原生插件页面；NapAtri 继续负责 QQ 连接。" hidden>
    <article class="card ast-host">
      <div class="ast-heading"><div><span class="eyebrow">EXTENSIONS · ASTRBOT</span><h2>插件工作台</h2></div><span class="pill" id="ast-host-state">正在检查</span></div>
      <p class="muted">使用 AstrBot 原版组件、原生页面与插件配置。已发现的文字指令沿原回复链转接；普通消息、模型钩子和平台接口仍以实际兼容进度为准，不把加载成功当作功能验收。</p>
      <label class="field" style="max-width:360px;margin:8px 0"><span>pip 下载源</span><select id="ast-pip-source" aria-label="pip 下载源"><option value="https://pypi.tuna.tsinghua.edu.cn/simple">清华镜像（推荐）</option><option value="https://repo.huaweicloud.com/repository/pypi/simple">华为云镜像</option><option value="https://pypi.org/simple">官方 PyPI（海外）</option></select><small class="muted">首次安装组件时使用；默认国内镜像更快。</small></label>
      <p class="muted" id="ast-space">首次安装约占 600 MB（依赖本体），安装期间另需几百 MB 临时文件；两者都写在 NapAtri 安装目录所在的盘，临时文件装完自动清理，不占系统盘（除非 NapAtri 就装在系统盘）。</p>
      <p id="ast-note" class="note" role="status" aria-live="polite"></p>
      <div class="ast-progress" id="ast-progress" hidden>
        <div class="ast-progress-track"><div class="ast-progress-bar"><div class="ast-progress-fill" id="ast-progress-fill"></div></div><span class="ast-progress-pct" id="ast-progress-pct"></span></div>
        <p class="ast-progress-text" id="ast-progress-text"></p>
      </div>
      <div class="ast-progress" id="ast-plugin-progress" hidden>
        <div class="ast-progress-track"><div class="ast-progress-bar"><div class="ast-progress-fill indeterminate" id="ast-plugin-progress-fill"></div></div><span class="ast-progress-pct" id="ast-plugin-progress-pct"></span></div>
        <p class="ast-progress-text" id="ast-plugin-progress-text"></p>
      </div>
      <div class="row"><button type="button" class="act" id="ast-start">启动或安装组件</button><button type="button" class="ghost" id="ast-stop" disabled>停止组件</button><button type="button" class="ghost" id="ast-refresh">刷新状态</button><a class="tertiary" href="https://cloud.astrbot.app/" rel="noreferrer" target="_blank">AstrBot 官方目录 ↗</a></div>
    </article>
    <article class="card"><div class="ast-heading"><h2>已安装</h2><span class="muted">启停只影响这一个插件</span></div><div id="ast-installed" class="ast-list" aria-live="polite"></div>
      <details id="ast-config" hidden><summary>插件配置</summary><label class="field"><span id="ast-config-name"></span><textarea id="ast-config-values" aria-label="插件配置 JSON" spellcheck="false" rows="8"></textarea></label>
        <div class="row"><button type="button" class="act" id="ast-config-save">保存配置</button><button type="button" class="ghost" id="ast-config-close">关闭配置</button></div>
      </details>
      <dialog id="ast-view" class="ast-view-dialog" aria-labelledby="ast-view-title">
        <header class="ast-view-heading"><div><span class="eyebrow">ASTRBOT · ORIGINAL VIEW</span><h2 id="ast-view-title">原生插件页面</h2></div><button type="button" class="ghost" id="ast-view-close">关闭</button></header>
        <p class="note ast-view-status" id="ast-view-status" role="status" aria-live="polite">正在打开原版页面…</p>
        <div class="ast-view-content" id="ast-view-content"></div>
      </dialog>
    </article>
    <article class="card" id="ast-limits-card">
      <div class="ast-heading"><h2>插件边界</h2><span class="muted">初始值等于当前行为</span></div>
      <p class="muted">这些开关只控制 AstrBot 插件通过本桥接发消息，不会扩大群/好友授权、静音、额度或全局暂停。关掉后 NapAtri 会明确拒绝，不会静默放行。</p>
      <label class="check-row"><input type="checkbox" class="switch" id="ast-limit-event" data-ast-limit> 处理消息时向当前会话发送 <small>默认关；只允许发回这条消息所在会话，不能借此跨群或私聊</small></label>
      <label class="check-row"><input type="checkbox" class="switch" id="ast-limit-background" data-ast-limit checked> 后台向已配置会话主动发送 <small>默认开；关掉后插件的定时/心跳主动消息会被拒绝</small></label>
      <label class="check-row"><input type="checkbox" class="switch" id="ast-limit-command" data-ast-limit checked> 插件指令回复 <small>默认开；关掉后 / 指令仍会执行，但回复会被拒绝</small></label>
      <label class="check-row"><input type="checkbox" class="switch" id="ast-limit-notice" data-ast-limit checked> 入群、撤回等通知回调回复 <small>默认开；只限原通知会话</small></label>
      <p id="ast-limits-msg" class="muted" role="status" aria-live="polite"></p>
      <details class="ast-direct"><summary>仍会强制的边界</summary>
        <ul class="muted">
          <li>群/好友回复授权：仍在 <a data-go="groups" href="#groups">群列表</a> 和 <a data-go="friends" href="#friends">好友列表</a> 单独授权。</li>
          <li>静音、全局自主暂停、每 10 分钟额度：仍由 <a data-go="runtime" href="#runtime">运行状态</a> 和 QQ 接入页控制。</li>
          <li>跨会话发送、未授权的历史/媒体读取、插件或会话未启用：仍按原 NapAtri 授权和 AstrBot 原配置拦截，这里不提供绕过开关。</li>
        </ul>
      </details>
    </article>
    <article class="card"><div class="ast-heading"><h2>社区市场</h2><span class="muted">AstrBot 官方收录 · 不代表已兼容</span></div>
      <form id="ast-search" class="row"><input id="ast-query" placeholder="名称、用途或作者" aria-label="搜索市场插件" maxlength="100"><button type="submit" class="act">搜索</button><button type="button" class="ghost" id="ast-market-refresh">更新目录</button></form>
      <p class="muted" id="ast-market-state" role="status" aria-live="polite"></p><div id="ast-market" class="ast-list" aria-live="polite"></div><div class="row" id="ast-paging" hidden><button type="button" class="ghost" id="ast-prev">上一页</button><span class="muted" id="ast-page"></span><button type="button" class="ghost" id="ast-next">下一页</button></div>
      <details class="ast-direct"><summary>从 GitHub 安装</summary><form id="ast-repo-form" class="row"><input id="ast-repo" type="url" placeholder="https://github.com/作者/仓库" aria-label="插件仓库" maxlength="220" required><button type="submit" class="ghost">安装原版插件</button></form></details>
    </article>
  </section>
  <section class="pane" data-portable-only id="tab-mediaSetup" data-order="6" data-area="connectors" data-label="可选媒体组件" data-desc="Ollama、ASR、TTS、RVC 分别绑定；不需要组件才能使用文字。" hidden>
    <article class="card"><h2>绑定与停用</h2><p class="note">在停机时保存，重启才载入。语音和翻唱的引擎、模型和参考音由你单独安装、合法使用。停用或解绑不会关闭外置进程，也不会删除已有产物。</p>
      <div id="full-media-bindings"></div><label><input type="checkbox" id="full-media-clear-prompt">明确清空已保存的参考音文字</label>
      <div class="row"><button type="button" class="act" id="full-media-save" onclick="NapAtriFull.saveMedia()" disabled>保存可选媒体绑定</button><button type="button" class="ghost" onclick="NapAtriFull.enter.mediaSetup()">重新读取绑定</button></div>
      <p class="role-status" id="full-media-save-note" role="status">正在读取当前安装。</p></article>
    <article class="card"><h2>安装检查与本机试听</h2>
      <p class="note">不用登录 QQ 即可检查已保存的绑定与指定文件是否存在；不读取参考音内容、不连接或启动引擎，也不验证模型加载或推理效果。</p>
      <pre id="full-media-doctor" role="status">等待读取已保存的本机绑定。</pre>
      <pre id="full-media-runtime" role="status" style="margin-top:8px">实际试听、预热、翻唱和读取产物仍须已核验的本 OneBot 实例。</pre>
      <div class="row"><button type="button" class="ghost" onclick="NapAtriFull.refreshMedia()">刷新安装检查与运行状态</button>
        <button type="button" class="ghost" onclick="NapAtriFull.media('tts-check')">只检查 TTS 绑定 · 不试听</button>
        <button type="button" class="ghost" data-media-runtime onclick="NapAtriFull.media('ollama-warm')" disabled>预热选定的旧链主模型</button></div>
      <label class="field"><span>本机 TTS 试听文字</span><input id="full-tts-text" maxlength="80" placeholder="不会发送 QQ"></label>
      <div class="row"><button type="button" class="act" data-media-runtime onclick="NapAtriFull.media('tts-preview')" disabled>生成本机语音并试听</button></div>
      <div class="fields"><label class="field"><span>已授权目录中的翻唱音源绝对路径</span><input id="full-rvc-song"></label>
        <label class="field"><span>当前绑定的 RVC 权重</span><select id="full-rvc-model" disabled><option value="">先刷新已核验实例的运行状态</option></select></label>
        <label class="field"><span>变调（-24～24）</span><input type="number" id="full-rvc-pitch" value="0" min="-24" max="24"></label>
        <label class="field"><span>F0 方法</span><select id="full-rvc-method" disabled><option value="">等待已核验实例的可用方法</option></select></label></div>
       <p class="note" id="full-rvc-method-note">未核验 RVC 运行状态，不预选方法或权重。</p>
       <div class="row"><button type="button" class="ghost" id="full-rvc-start" data-media-runtime onclick="NapAtriFull.media('rvc-start')" disabled>开始本机翻唱</button>
        <button type="button" class="ghost" data-media-runtime onclick="NapAtriFull.rvcJob()" disabled>刷新本次作业</button>
        <button type="button" class="ghost" data-media-runtime onclick="NapAtriFull.media('rvc-cancel')" disabled>取消本次作业</button></div>
      <p class="role-status" id="full-media-activity" role="status"></p><audio id="full-media-audio" controls preload="none" hidden></audio><div class="row" id="full-media-artifacts"></div>
    </article>
    <article class="card"><h2>本机作品 · 自画像 / 描线</h2>
      <p class="note">选好的后端不会因缺件而自动替换。ComfyUI 只用你绑定的本机 API 工作流；本机 Diffusers 是可选项；官方 NovelAI 向云端上传本次文字，可能消耗 Anlas。这里不发 QQ。</p>
      <div class="fields"><label class="field"><span>本次绘图提示词（不要填私人资料或本机路径）</span><input id="full-draw-text" maxlength="600"></label>
        <label class="field"><span>负面提示（可选）</span><input id="full-draw-negative" maxlength="600"></label>
        <label class="field"><span>宽（可选，256–1536，64 的倍数）</span><input id="full-draw-width" type="number" min="256" max="1536" step="64"></label>
        <label class="field"><span>高（可选，256–1536，64 的倍数）</span><input id="full-draw-height" type="number" min="256" max="1536" step="64"></label>
        <label class="field"><span>随机种子（可选）</span><input id="full-draw-seed" type="number" min="0" max="4294967295" step="1"></label>
        <label class="field"><span>描线：已授权输入目录中的文件名（不是路径）</span><input id="full-draw-name" maxlength="124" placeholder="例如 图片.png"></label></div>
      <label id="full-draw-cloud-label" hidden><input type="checkbox" id="full-draw-cloud">这一次把提示词发往官方 NovelAI，我了解可能消耗 Anlas</label>
      <div class="row"><button type="button" class="act" id="full-draw-portrait" onclick="NapAtriFull.drawing('portrait')" disabled>生成一张作品</button>
        <button type="button" class="ghost" id="full-draw-sketch" onclick="NapAtriFull.drawing('sketch')" disabled>描成线稿</button>
        <button type="button" class="ghost" id="full-draw-cancel" onclick="NapAtriFull.drawing('cancel')" disabled>请求停止本次等待／本机作业</button></div>
      <p id="full-draw-status" class="role-status" role="status">等待已核验的本 OneBot 实例；安装检查不需要登录。</p><p id="full-draw-activity" class="role-status" role="status"></p>
      <img id="full-draw-image" style="max-width:100%;max-height:420px" alt="已核验的本机绘图作品" hidden>
    </article>
  </section>
</main>
  </div>
</div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>

<script>
const $ = s => document.querySelector(s)
const nodes = s => [...document.querySelectorAll(s)]
const el = (tag, value, cls) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (value != null) n.textContent = String(value)
  return n
}
const get = (path, ms = 12000) => fetch(path, { signal: AbortSignal.timeout(ms) }).then(r => r.json())
async function uiPostJson(path, options, payload) {
  const feedback = window.NapAtriFeedback, kind = feedback?.kindOf(path,payload)
  let response, data
  try { response = await fetch(path,options); data = await response.json() }
  catch (error) {
    if (kind) { try { feedback.report(kind,'unknown','还没收到确认，请核对页面状态。') } catch {} }
    throw error
  }
  if (kind) { try { feedback.result(kind,data,response.status) } catch {} }
  return data
}
const send = (path, body, ms = 195000) => uiPostJson(path, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body), signal: AbortSignal.timeout(ms) },body)
const reason = r => r?.msg || r?.error || r?.reason || '接口没有确认结果'
const niceDate = t => new Date(t).toLocaleString('zh-CN', { hour12: false })
let STATE = null, LOGS = [], paused = false, curPersona = ''
let chainScrollPaused = false, napcatScrollPaused = false, chainScrollTimer = null, napcatScrollTimer = null
let toastTimer
function toast(msg){
  if (window.NapAtriFeedback) { window.NapAtriFeedback.announce(msg); return }
  const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600)
}
function reportUi(kind, outcome, detail){
  if (window.NapAtriFeedback) window.NapAtriFeedback.report(kind,outcome,detail)
  else toast(detail)
}
function confirmAction(message, labels){
  return window.NapAtriConfirm ? window.NapAtriConfirm.ask(message,labels) : Promise.resolve(window.confirm(message))
}
const PORTABLE_UI = document.body.dataset.edition === 'portable'
const panes = new Map(nodes('.pane').filter(n => !n.hasAttribute(PORTABLE_UI ? 'data-source-only' : 'data-portable-only')).map(n => [n.id.slice(4), n]))
const areas = new Map(nodes('[data-area-link]').map(a => [a.dataset.areaLink, a]))
const positions = new Map(), initialized = new Set()
let activePane = '', laneSwap = null, laneArrival = null
const laneOrder = [...areas.keys()]
const mainView = $('#main')
const sideNav = PORTABLE_UI ? $('.sidebar nav') : null
const laneMark = sideNav && el('span', null, 'na-lane-selection')
const reducedLaneMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true

function placeLaneSelection(area, glide = false){
  const link = areas.get(area)
  if (!laneMark || !link?.offsetWidth) return
  // Layout offsets stay accurate even while the link itself is springing back from a press.
  const style = getComputedStyle(link)
  laneMark.toggleAttribute('data-glide', glide && sideNav.hasAttribute('data-lane-ready'))
  laneMark.style.transform = 'translate(' + link.offsetLeft + 'px,' + link.offsetTop + 'px)'
  laneMark.style.width = link.offsetWidth + 'px'
  laneMark.style.height = link.offsetHeight + 'px'
  laneMark.style.backgroundColor = style.getPropertyValue('--lane-wash').trim()
  laneMark.style.borderColor = style.getPropertyValue('--lane-line').trim()
  sideNav.setAttribute('data-lane-ready','')
}
if (laneMark) {
  laneMark.setAttribute('aria-hidden','true')
  sideNav.append(laneMark)
  const realign = () => placeLaneSelection(panes.get(activePane)?.dataset.area)
  if (typeof ResizeObserver === 'function') new ResizeObserver(realign).observe(sideNav)
  else window.addEventListener('resize',realign)
}

function showPane(name, focus = false){
  if (!panes.has(name)) {
    // 栏名也当入口用（如侧栏「人设」= #persona）；若该页在本版本被隐藏，
    // 落到本栏第一个可见页，而不是退回总览。
    const first = areas.has(name)
      ? [...panes].filter(([, item]) => item.dataset.area === name)
          .sort((a, b) => (Number(a[1].dataset.order) || 0) - (Number(b[1].dataset.order) || 0))[0]?.[0]
      : ''
    name = first || 'overview'
  }
  if (laneSwap?.name === name) return
  if (laneSwap) {
    const previous = laneSwap
    laneSwap = null
    previous.view.skipTransition()
    delete document.documentElement.dataset.laneSwap
  }
  if (name === activePane) return
  laneArrival?.cancel()
  laneArrival = null
  const from = panes.get(activePane)?.dataset.area, to = panes.get(name).dataset.area
  const moving = !!(laneMark && from && from !== to && !reducedLaneMotion())
  const direction = laneOrder.indexOf(to) > laneOrder.indexOf(from) ? 1 : -1
  // At the top, the browser can hand the old page to the new one without
  // copying DOM or re-running navigation. Scrolled views keep their offsets.
  const sensitivePanelOpen = activePane === 'kit' && $('#qq-reverse-detail')?.hidden === false
  if (moving && typeof document.startViewTransition === 'function' && !sensitivePanelOpen &&
      window.scrollY < 1 && !positions.get(name) && !document.querySelector('dialog[open]')) {
    const turn = { name }
    const html = document.documentElement
    laneSwap = turn
    html.dataset.laneSwap = direction > 0 ? 'forward' : 'back'
    const clear = () => {
      if (laneSwap !== turn) return
      laneSwap = null
      delete html.dataset.laneSwap
    }
    try {
      turn.view = document.startViewTransition(() => {
        if (laneSwap === turn) revealPane(name, focus, true)
      })
      turn.view.ready.catch(() => {})
      turn.view.finished.then(clear, clear)
      return
    } catch { clear() }
  }
  revealPane(name, focus, moving)
  if (moving) laneArrival = mainView.animate?.([
    { opacity:.72, transform:'translateX(' + (direction * 9) + 'px)' },
    { opacity:1, transform:'none' }
  ], { duration:245, easing:'cubic-bezier(.22,.74,.25,1)' })
}
function revealPane(name, focus, moving){
  if (activePane === 'kit') { const field=$('#qq-reverse-detail'); field.hidden=true; field.textContent='' }
  if (activePane) positions.set(activePane, window.scrollY)
  activePane = name
  const pane = panes.get(name), area = pane.dataset.area, home = name === 'overview'
  // A cross-column arrival owns this reveal; do not replay the subpage fade after it lands.
  pane.toggleAttribute('data-lane-entrance', moving)
  for (const [key, item] of panes) item.hidden = key !== name
  for (const [key, link] of areas) {
    link.toggleAttribute('data-current', key === area)
    if (key === area) link.setAttribute('aria-current', key === name ? 'page' : 'true')
    else link.removeAttribute('aria-current')
  }
  placeLaneSelection(area, moving)
  $('#crumb').textContent = home ? '总览' : areas.get(area).textContent.trim()
  $('#page-head').hidden = home
  $('#page-head').dataset.area = area
  $('#page-area').textContent = areas.get(area).textContent.trim()
  $('#page-title').textContent = pane.dataset.label
  $('#page-desc').textContent = pane.dataset.desc
  const nav = $('#subnav'); nav.hidden = home
  if (!home) {
    const links = [...panes].filter(([, item]) => item.dataset.area === area).sort((a, b) => (Number(a[1].dataset.order) || 0) - (Number(b[1].dataset.order) || 0)).map(([key, item]) => {
      const a = el('a', item.dataset.label); a.href = '#' + key; a.dataset.go = key
      if (key === name) a.setAttribute('aria-current', 'page')
      return a
    })
    nav.replaceChildren(...links)
  }
  window.scrollTo({ top: positions.get(name) || 0, behavior: 'instant' })
  if (focus) $(home ? '#main' : '#page-title').focus({ preventScroll: true })
  document.title = home ? 'NapAtri' : pane.dataset.label + ' · NapAtri'
  // Reveal the pane immediately. Off-screen navigation never queues background reads.
  requestAnimationFrame(() => { if (activePane === name) enterPane(name) })
}
function followHash(){
  const hash = location.hash.slice(1)
  if (hash !== 'main') showPane(hash)
}
document.addEventListener('click', e => {
  const link = e.target.closest('[data-go]')
  if (!link || e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  e.preventDefault()
  if (location.hash !== '#' + link.dataset.go) history.pushState(null, '', '#' + link.dataset.go)
  showPane(link.dataset.go, true)
})
window.addEventListener('hashchange', followHash)
window.addEventListener('popstate', followHash)
if ('scrollRestoration' in history) history.scrollRestoration = 'manual'
function enterPane(name){
  const first = !initialized.has(name)
  initialized.add(name)
  const firstLoads = {
    diary: () => { loadDiary(); loadWhatIDid(0); loadLifeTimeline() },
    timeline: loadTimeline, experience: loadExperience,
    autonomy: () => { loadAutonomy(); loadHandbook() }, learn: loadLearnList, persona: peInit,
    groups: loadGroups, friends: loadFriends,
    vision: () => { loadVisionModels(); if (!PORTABLE_UI) loadVoiceVisionMode() }, rvc: () => { rvcRefresh(); loadRvcList() },
  }
  if (first && firstLoads[name]) firstLoads[name]()
  if (name === 'chains' || name === 'config' || name === 'permissions') loadCfg()
  if (name === 'permissions') { loadPermissions(); if (PORTABLE_UI) updateReleaseFeatures(); loadSceneGrant() }
  if (name === 'kit' && qqCurrent()?.launcher==='napcat') refreshNapcat()
  if (name === 'roles' || (PORTABLE_UI && ['overview','kit'].includes(name))) readInstall(first)
  if (name === 'logs') pullLogs()
  if (name !== 'chain-logs') stopChainScroll()
  if (name !== 'napcat-log') stopNapcatScroll()
  if (name === 'chain-logs') { pullLogs(); startChainScroll() }
  if (name === 'kit' && document.body.dataset.edition==='portable')void checkDesktop()
  if (name === 'napcat-log') startNapcatScroll()
  if (PORTABLE_UI) window.NapAtriFull?.enter[name]?.()
  if (name==='plugins') window.NapAtriAstrBot?.enter()
  if (name === 'vision' || name === 'voice') refreshMedia()
}

async function cancelSpaceTask(id){
  if (!await confirmAction('取消这个 Space 未开始任务？')) return
  try {
    const r = await (await fetch('/api/autonomy/space/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })).json()
    toast(r.ok ? '已取消' : '取消未完成：' + (r.error || r.status || 'unknown'))
    loadAutonomyTasks()
  } catch (e) { toast('取消失败：' + String(e.message || e)) }
}

async function loadTimeline(){
  const list = $('#timeline-list')
  const meta = $('#timeline-meta')
  const warn = $('#timeline-warn')
  if (!list || !meta) return
  list.textContent = '读取中…'
  meta.textContent = '读取中…'
  if (warn) warn.hidden = true
  try {
    const limit = Number($('#timeline-limit')?.value || 20)
    const r = await (await fetch('/api/autonomy/timeline?limit=' + encodeURIComponent(limit))).json()
    if (!r || r.ok === false) {
      list.textContent = '读取失败：' + (r?.error || r?.msg || '未知错误')
      meta.textContent = ''
      return
    }
    list.textContent = ''
    const items = Array.isArray(r.items) ? r.items : []
    const coverage = Array.isArray(r.coverage) ? r.coverage : []
    const statusText = coverage.map(c => c.source + ' / ' + c.status).join(' · ') || '无来源'
    meta.textContent = '显示 ' + items.length + ' 条' + (r.truncated ? '（已截断）' : '') + ' · 来源 ' + statusText + ' · ' + (r.claims?.canSayLast ? '覆盖完整' : '仅可确认部分')
    if (warn) {
      const bits = []
      if (r.partial) bits.push('这是有界视图：未显示的部分不代表不存在。')
      if (r.truncated) bits.push('结果已截断。')
      const bad = coverage.filter(c => c.status && c.status !== 'complete')
      if (bad.length) bits.push('部分来源：' + bad.map(c => c.source + '=' + c.status).join('、'))
      warn.textContent = bits.join(' ')
      warn.hidden = !bits.length
    }
    if (!items.length) {
      const unavailable = coverage.some(c => ['unavailable', 'unsupported', 'gap'].includes(c.status)) || (r.missing || []).length
      list.textContent = unavailable
        ? '当前来源不可用，不能据此说“没有发生过”。'
        : '没有可确认记录。'
      return
    }
    for (const item of items) {
      const card = document.createElement('div')
      card.className = 'timeline-item'
      const time = document.createElement('div')
      time.className = 'timeline-time'
      const label = item.time && item.time.available ? item.time.label : '时间未知'
      const absolute = item.time && item.time.available ? item.time.absolute : ''
      time.textContent = label + (absolute ? (item.dateOnly ? '' : ' · ' + absolute) : '') + (item.timeKind ? ' · ' + item.timeKind : '')
      const text = document.createElement('div')
      text.className = 'timeline-text'
      text.textContent = item.text || '（无正文）'
      const ev = document.createElement('div')
      ev.className = 'timeline-evidence'
      ev.textContent = (item.source || '?') + ' · ' + (item.eventId || item.sourceRecordId || '?') + (item.status && item.status !== 'current' ? ' · ' + item.status : '')
      card.appendChild(time); card.appendChild(text); card.appendChild(ev)
      list.appendChild(card)
    }
  } catch (e) {
    list.textContent = '读取失败：' + String(e.message || e)
    meta.textContent = ''
  }
}

let EXPERIENCE_ROWS = new Map()
let EXPERIENCE_SELECTED = null
let EXPERIENCE_TWO_STAGE_ENABLED = false
async function loadExperience(){
  const box = $('#experience-records')
  const meta = $('#experience-meta')
  if (!box) return
  box.textContent = '读取中…'
  meta.textContent = '读取中…'
  try {
    const r = await (await fetch('/api/experience/judgments?limit=50')).json()
    if (!r || !r.ok) { box.textContent = '读取失败：' + (r?.error || '未知错误'); meta.textContent = ''; return }
    const items = Array.isArray(r.items) ? r.items : []
    EXPERIENCE_ROWS = new Map(items.map(x => [x.id, x]))
    EXPERIENCE_TWO_STAGE_ENABLED = r.twoStageEnabled === true
    const note = $('#experience-plan-note')
    if (note) note.textContent = EXPERIENCE_TWO_STAGE_ENABLED
      ? '两阶段 A/B 实验已开启。'
      : '两阶段 A/B 实验默认关闭；可在「API 与权限 → 权限与开关」开启并重启。'
    meta.textContent = items.length + ' 条记录'
    box.textContent = ''
    if (!items.length) { box.textContent = '还没有经历记录。'; $('#experience-empty').hidden = false; $('#experience-form').hidden = true; return }
    for (const x of items) {
      const row = document.createElement('div')
      row.className = 'experience-record'
      row.dataset.id = x.id
      row.onclick = () => selectExperienceRecord(x.id)
      const id = document.createElement('div'); id.className = 'meta'; id.textContent = (x.goalText || experienceScenarioText(x.scenarioKey)) + ' · ' + experienceOutcomeText(x.outcome.status)
      const choiceText = x.choice?.status === 'verified' ? ' · 计划已采用' : x.choice?.status === 'abandoned' ? ' · 计划未采用' : ''
      const meta1 = document.createElement('div'); meta1.className = 'muted'; meta1.textContent = new Date(x.observedAt).toLocaleString() + ' · ' + experienceJudgmentText(x.judgment.status) + choiceText
      row.appendChild(id); row.appendChild(meta1); box.appendChild(row)
    }
    $('#experience-empty').hidden = false
    $('#experience-form').hidden = true
    EXPERIENCE_SELECTED = null
  } catch (e) { box.textContent = '读取失败：' + String(e.message || e); meta.textContent = '' }
}
function experienceScenarioText(k){
  return ({
    'space.write.creative_text': '写东西',
    'space.draw.image': '画画',
    'space.read.old_work': '翻旧稿',
    'space.edit.work': '改作品',
    'space.explore.unknown': '探索',
  })[k] || '做事'
}
function experienceOutcomeText(s){ return ({ observed: '已观察', succeeded: '完成', failed: '失败', outcome_unknown: '不确定' })[s] || String(s || '未知') }
function experienceJudgmentText(s){ return s === 'changed' ? '判断改变' : s === 'kept' ? '判断没变' : '未审' }
function selectExperienceRecord(id){
  const x = EXPERIENCE_ROWS.get(id)
  if (!x) return
  EXPERIENCE_SELECTED = x
  document.querySelectorAll('.experience-record').forEach(n => n.classList.toggle('sel', n.dataset.id === id))
  $('#experience-empty').hidden = true
  $('#experience-form').hidden = false
  $('#experience-selected').textContent = new Date(x.observedAt).toLocaleString() + ' · ' + (x.goalText || experienceScenarioText(x.scenarioKey)) + ' · ' + experienceOutcomeText(x.outcome.status)
  $('#exp-status').value = x.judgment.status || 'changed'
  $('#exp-before').value = x.judgment.before || ''
  $('#exp-after').value = x.judgment.after || ''
  $('#exp-reason').value = x.judgment.reason || ''
  $('#exp-next').value = x.choice.strategyId || ''
  $('#exp-two-stage').checked = false
  $('#exp-continue').checked = false
  $('#exp-two-stage').disabled = !EXPERIENCE_TWO_STAGE_ENABLED || x.scenarioKey !== 'space.write.creative_text'
  $('#exp-continue').disabled = !EXPERIENCE_TWO_STAGE_ENABLED || $('#exp-two-stage').disabled
  const reviewable = !(x.scenarioKey === 'space.explore.unknown' && !x.goalText)
  $('#exp-submit').disabled = !reviewable
  $('#experience-form-msg').textContent = reviewable ? '' : '这条没有明确目标，先不要审；等有明确目标的记录。'
}
async function submitExperienceReview(ev){
  ev.preventDefault()
  const x = EXPERIENCE_SELECTED
  if (!x) { toast('先选一条记录'); return }
  if (x.scenarioKey === 'space.explore.unknown' && !x.goalText) { toast('这条没有明确目标，不能形成可用建议'); return }
  const status = $('#exp-status').value
  const before = $('#exp-before').value.trim()
  const after = $('#exp-after').value.trim()
  const reason = $('#exp-reason').value.trim()
  const next = $('#exp-next').value.trim()
  if (!before || !after) { toast('“以前”和“现在”都要填'); return }
  if (status === 'changed' && (!reason || !next)) { toast('要换做法的话，原因和下次怎么做都要填'); return }
  const actionMap = {
    'space.write.creative_text': { operation: 'write', targetKind: 'creative_text' },
    'space.draw.image': { operation: 'code', targetKind: 'image' },
    'space.read.old_work': { operation: 'read', targetKind: 'old_work' },
    'space.edit.work': { operation: 'write', targetKind: 'work' },
    'space.explore.unknown': { operation: 'write', targetKind: 'creative_text' },
  }
  const expectedAction = actionMap[x.scenarioKey] || { operation: 'write', targetKind: 'creative_text' }
  const strategyId = next ? next.slice(0, 60) : (x.choice.strategyId || 'keep_current')
  const usePlan = $('#exp-two-stage').checked && !$('#exp-two-stage').disabled && status === 'changed'
  const continueA = $('#exp-continue').checked
  const plan = usePlan ? {
    version: 1, steps: [
      { id: 'A', operation: 'write', artifactSlot: 'intermediate', dependsOn: null },
      { id: 'B', operation: 'write', artifactSlot: 'final', dependsOn: 'A', requiresReadA: continueA === true },
    ],
  } : null
  const body = {
    recordId: x.id, expectedRevision: x.revision, expectedDigest: x.digest,
    status, before, after, reason,
    evidenceRefs: x.sourceRefs || [],
    strategyId: strategyId || (usePlan ? 'two_stage' : null),
    expectedAction: usePlan ? null : expectedAction,
    plan,
  }
  $('#experience-form-msg').textContent = '提交中…'
  try {
    const r = await uiPostJson('/api/experience/review', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },body)
    if (!r || !r.ok) { $('#experience-form-msg').textContent = '没通过：' + (r?.error || '未知错误'); return }
    toast('审核已记录')
    await loadExperience()
  } catch (e) { $('#experience-form-msg').textContent = '提交失败：' + String(e.message || e) }
}

async function loadTimelineLater(wrap, eventId, after){
  try {
    const r = await (await fetch('/api/autonomy/timeline/later?eventId=' + encodeURIComponent(eventId) + '&after=' + encodeURIComponent(after || 0))).json()
    let box = wrap.querySelector('.timeline-later')
    if (!box) { box = document.createElement('div'); box.className='timeline-later'; box.style.cssText='font-size:12.5px;color:var(--dim);margin-top:6px;white-space:pre-wrap'; wrap.appendChild(box) }
    if (!r.ok) { box.textContent = '再往后，我没找到记下来的东西。'; return }
    if (!r.items || !r.items.length) { box.textContent = '再往后，我没找到记下来的东西。'; return }
    box.textContent = r.items.map(x => x.when + ' · ' + x.source + '：' + x.text).join('\n')
  } catch { }
}

async function forgetTimelineItem(eventId){
  const choice = prompt('这段想怎么处理？\n1 不再提\n2 忘记这段\n3 彻底删掉')
  if (!choice) return
  const mode = choice.trim() === '1' ? 'mute' : choice.trim() === '2' ? 'forget' : choice.trim() === '3' ? 'purge' : ''
  if (!mode) { toast('没选，先不动。'); return }
  try {
    const p = await (await fetch('/api/autonomy/forget/preview?eventId=' + encodeURIComponent(eventId))).json()
    if (!p.ok) { toast('我没找到能确认的那段，没动东西。'); return }
    const msg = mode === 'mute'
      ? '原话留着，但从今以后不拿它接话，也不拿它主动找你。'
      : mode === 'forget'
        ? '我会把后来记下的关联清掉；原话留在这儿，只是不再拿它接话。'
        : '我手上能处理的原件和副本会一起清，包括本机私聊记录；清掉的不能还给你。备份不在这台机器手里的，我也删不到。'
    const scope = '\n\n这次会碰到：\n' +
      '本机私聊记录 ' + (p.localConvLines || 0) + ' 条\n' +
      '情景关联 ' + (p.v2Rows || 0) + ' 条\n' +
      '自传候选 ' + (p.autobioCandidates || 0) + ' 条\n' +
      '原事件：' + (p.source ? '在' : '已不在')
    if (!await confirmAction(msg + scope + '\n\n现在做吗？')) return
    const r = await (await fetch('/api/autonomy/forget/apply', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ eventId: eventId, mode: mode, confirm: true }) })).json()
    toast(r.ok ? '处理好了。' : '没处理完：' + (r.error || '未知'))
    loadLifeTimeline()
  } catch (e) { toast('没处理完：' + String(e.message || e)) }
}

async function loadLifeTimeline(offset){
  const box = $('#life-timeline')
  if (!box) return
  box.textContent = '翻一翻…'
  try {
    const r = await (await fetch('/api/autonomy/timeline?limit=12&offset=' + encodeURIComponent(offset || 0))).json()
    if (!r.ok) { box.textContent = '这一页没翻开，其他能看的还在。'; return }
    box.textContent = ''
    if (!r.items || !r.items.length) { box.textContent = '这段日子，我暂时只有空白。'; return }
    const label = function(src, kind){
      if (kind === 'thought') return '我那时想'
      if (kind === 'plan') return '后来我打算'
      if (src === 'innerlife-thread' || src === 'autobio') return '我那时想'
      if (src === 'plans') return '后来我打算'
      if (src === 'space-year') return '后来'
      return '那天发生了'
    }
    r.items.forEach(function(it){
      const wrap = document.createElement('div')
      wrap.style.cssText = 'padding:9px 0;border-bottom:1px dashed var(--line)'
      const top = document.createElement('div')
      top.style.cssText = 'font-size:11.5px;color:var(--dim);margin-bottom:3px'
      const when = it.time && it.time.absolute ? it.time.absolute : ''
      top.textContent = when + ' · ' + label(it.source, it.timeKind)
      const body = document.createElement('div')
      body.style.cssText = 'font-size:13.5px;color:var(--fg);line-height:1.65;white-space:pre-wrap;word-break:break-word'
      body.textContent = String(it.rawText || it.text || '').slice(0,1200)
      wrap.appendChild(top); wrap.appendChild(body)
      if (it.eventId) {
        const fb = document.createElement('button')
        fb.className = 'ghost'; fb.textContent = '这段要不要留下'
        fb.style.marginTop = '6px'
        fb.onclick = function(){ forgetTimelineItem(it.eventId) }
        wrap.appendChild(fb)
        const lb = document.createElement('button')
        lb.className = 'ghost'; lb.textContent = '后来呢'; lb.style.marginTop = '6px'; lb.style.marginLeft = '6px'
        lb.onclick = function(){ loadTimelineLater(wrap, it.eventId, it.at) }
        wrap.appendChild(lb)
      }
      box.appendChild(wrap)
    })
    if (r.partial) {
      const note = document.createElement('div')
      note.style.cssText = 'font-size:11.5px;color:var(--dim);margin-top:7px'
      note.textContent = '有些日子我没记全；没写到的，我不替它补。'
      box.appendChild(note)
    }
    if (r.nextOffset && r.truncated) {
      const more = document.createElement('button')
      more.className = 'ghost'; more.textContent = '再往前翻'; more.style.marginTop = '8px'
      more.onclick = function(){ loadLifeTimeline(r.nextOffset) }
      box.appendChild(more)
    }
  } catch (e) { box.textContent = '这一页没翻开，其他能看的还在。' }
}

async function loadWhatIDid(daysAgo){
  const box = $('#what-i-did')
  if (!box) return
  box.textContent = '翻一翻…'
  const d = new Date(Date.now() - Number(daysAgo || 0) * 86400000)
  const p = n => String(n).padStart(2, '0')
  const date = d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate())
  try {
    const r = await (await fetch('/api/autonomy/what-i-did?date=' + date)).json()
    if (!r.ok) { box.textContent = '这段我没记全。'; return }
    box.textContent = ''
    const lead = document.createElement('div')
    lead.textContent = r.summary || '今天我没有主动做什么。'
    box.appendChild(lead)
    if (r.hours && r.hours.length) {
      r.hours.forEach(function(h){
        const line = document.createElement('div')
        line.style.cssText = 'font-size:12.5px;color:var(--dim);margin-top:4px'
        const bits = []
        if (h.proactive) bits.push('主动找你 ' + h.proactive + ' 回')
        if (h.reminder) bits.push('按约定提醒 ' + h.reminder + ' 回')
        if (h.space) bits.push('进空间 ' + h.space + ' 次')
        if (h.qzone) bits.push('说说 ' + h.qzone + ' 条')
        line.textContent = h.label + ' · ' + bits.join('，')
        box.appendChild(line)
      })
    }
    if (r.cost && r.cost.available === false) {
      const c = document.createElement('div')
      c.style.cssText = 'font-size:12px;color:var(--dim);margin-top:6px'
      c.textContent = '花销：' + (r.cost.note || '这块没记账')
      box.appendChild(c)
    }
  } catch (e) { box.textContent = '这段我没记全。' }
}

async function loadHandbook(){
  const box = $('#handbook-list')
  if (!box) return
  box.textContent = '翻一翻…'
  try {
    const r = await (await fetch('/api/autonomy/space/handbook')).json()
    if (!r.ok) { box.textContent = '我现在翻不到那页，先不动它。'; return }
    box.textContent = ''
    if (!r.items || !r.items.length) { box.textContent = '没有哪件事搁在半路。'; return }
    r.items.forEach(function(item){
      const wrap = document.createElement('div')
      wrap.style.cssText = 'padding:10px 0;border-bottom:1px dashed var(--line)'
      const title = document.createElement('div')
      title.style.cssText = 'font-size:14px;color:var(--fg);margin-bottom:4px'
      title.textContent = String(item.text || '那件事').slice(0,80)
      const note = document.createElement('div')
      note.style.cssText = 'font-size:12.5px;color:var(--dim);margin-bottom:7px'
      note.textContent = item.status === 'parked'
        ? '先放在这儿了，回来还可以接着做。'
        : (item.lastNote ? '最后留下的一句：' + String(item.lastNote).slice(0,100) : '最后那一下有没有存住，我没看清。')
      const row = document.createElement('div')
      row.className = 'row'
      const b1 = document.createElement('button'); b1.className='act'; b1.textContent='接着做'; b1.onclick=function(){ resolveHandbook(item.id,'resume') }
      const b2 = document.createElement('button'); b2.className='ghost'; b2.textContent='先放着'; b2.onclick=function(){ resolveHandbook(item.id,'park') }
      const b3 = document.createElement('button'); b3.className='danger'; b3.textContent='这次算了'; b3.onclick=function(){ resolveHandbook(item.id,'drop') }
      row.appendChild(b1); row.appendChild(b2); row.appendChild(b3)
      wrap.appendChild(title); wrap.appendChild(note); wrap.appendChild(row); box.appendChild(wrap)
    })
  } catch (e) { box.textContent = '我现在翻不到那页，先不动它。' }
}

async function resolveHandbook(id, action){
  if (action === 'drop' && !await confirmAction('这件事就算了？')) return
  try {
    const r = await (await fetch('/api/autonomy/space/resolve', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ id: id, action: action }) })).json()
    const pending = !r.ok && (r.error === 'unsupported_state' || r.error === 'not_found')
    toast(r.ok ? (action === 'resume' ? '好，我接着试一回。' : action === 'park' ? '先放着。' : '好，这件事收起来。') : pending ? '这件事已经在手记里了，不用再点一次。' : '没动成：' + (r.error || '未知'))
    loadHandbook()
  } catch (e) { toast('没动成：' + String(e.message || e)) }
}

async function loadAutonomyTasks(){
  const box = $('#autonomy-tasks')
  if (!box) return
  box.textContent = '读取中…'
  try {
    const r = await (await fetch('/api/autonomy/tasks?limit=30')).json()
    if (!r.schema) { box.textContent = '读取失败：' + (r.error || r.msg || '未知错误'); return }
    box.textContent = ''
    if (!r.items.length) { box.textContent = '当前没有任务。'; return }
    r.items.forEach(function(x){
      const row = document.createElement('div')
      row.style.marginBottom = '4px'
      const label = document.createElement('span')
      label.textContent = '[' + x.source + '] ' + (x.status || '?') + ' · ' + (x.whatRedacted || '(无正文)') + (x.dueAtOrDate ? ' · ' + x.dueAtOrDate : '')
      row.appendChild(label)
      if (x.source === 'space' && x.capabilities && x.capabilities.cancel) {
        const b = document.createElement('button')
        b.className = 'danger'; b.textContent = '取消'
        b.onclick = function(){ cancelSpaceTask(x.id) }
        row.appendChild(b)
      }
      box.appendChild(row)
    })
    const tail = document.createElement('div')
    tail.textContent = '共 ' + r.total + ' 条' + (r.nextCursor ? '（还有更多，导出见全量）' : '')
    box.appendChild(tail)
  } catch (e) { box.textContent = '读取失败：' + String(e.message || e) }
}

async function loadV5(){
  const box = $('#autonomy-v5')
  if (!box) return
  box.textContent = '读取中…'
  try {
    const r = await (await fetch('/api/autonomy/v5')).json()
    if (!r.ok) { box.textContent = 'V5 读取失败：' + (r.error || '未知'); return }
    const s = r.status || {}
    const a = s.agenda
    box.textContent = '主动提醒：' + (s.consent?.allowed ? '已授权' : '未授权') + (a ? '；最近 job：' + a.state + ' · ' + a.text : '；没有 agenda')
    if (a && a.state === 'scheduled') {
      const b = document.createElement('button')
      b.className = 'danger'; b.textContent = '取消此 job'
      b.onclick = async function(){
        if (!await confirmAction('取消这个 V5 单 job？')) return
        try {
          const x = await (await fetch('/api/autonomy/v5/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: a.id }) })).json()
          toast(x.ok ? '已取消 job' : '取消未完成：' + (x.error || x.state || 'unknown'))
          loadV5()
        } catch (e) { toast('取消失败：' + String(e.message || e)) }
      }
      box.appendChild(b)
    }
  } catch (e) { box.textContent = 'V5 读取失败：' + String(e.message || e) }
}

async function exportAutonomy(fmt){
  try {
    const r = await fetch('/api/autonomy/export?format=' + encodeURIComponent(fmt))
    if (!r.ok) { toast('导出失败：' + r.status); return }
    const blob = await r.blob()
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'autonomy-tasks.' + (fmt === 'jsonl' ? 'jsonl' : 'json')
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(function(){ URL.revokeObjectURL(a.href) }, 2000)
    const tr = r.headers.get('x-autonomy-truncated')
    toast(tr === 'true' ? '导出完成（已截断到 100 条，JSON 格式可看 total）' : '导出完成')
  } catch (e) { toast('导出失败：' + String(e.message || e)) }
}

function setAutonomyPaused(paused){
  return changePermission('/api/autonomy/control', { paused, reason: paused ? 'owner 手动暂停' : 'owner 恢复' },
    paused ? '暂停现有对外主动行为？' : '恢复已授权的对外主动行为？', paused ? '已暂停对外主动' : '已恢复对外主动', '#permission-pause')
}

async function reviewAutobio(id, decision, digest){
  if (!await confirmAction((decision === 'approve' ? '批准' : '拒绝') + '这条自传候选？')) return
  try {
    const r = await (await fetch('/api/autobio/review', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, decision, expectedDigest: digest, reason: 'owner review' }) })).json()
    toast(r.ok ? '已处理' : '处理失败：' + (r.error || 'unknown'))
    loadAutobio()
  } catch (e) { toast('处理失败：' + String(e.message || e)) }
}

async function loadAutobio(){
  const box = $('#autobio-list')
  if (!box) return
  box.textContent = '读取中…'
  try {
    const r = await (await fetch('/api/autobio/pending?limit=50')).json()
    if (!r.ok) { box.textContent = '读取失败：' + (r.error || '未知'); toast('自传候选读取失败'); box.scrollIntoView({ block: 'center' }); return }
    box.textContent = ''
    if (!r.items.length) { box.textContent = '没有待审自传候选。'; toast('没有待审自传候选'); box.scrollIntoView({ block: 'center' }); return }
    r.items.forEach(function(x){
      const row = document.createElement('div')
      row.style.marginBottom = '8px'
      const t = document.createElement('div')
      t.textContent = '[' + (x.basis || '?') + '] ' + (x.text || '(空)')
      row.appendChild(t)
      const a = document.createElement('button'); a.className = 'act'; a.textContent = '批准'
      a.onclick = function(){ reviewAutobio(x.id, 'approve', x.content_digest) }
      const j = document.createElement('button'); j.className = 'danger'; j.textContent = '拒绝'
      j.onclick = function(){ reviewAutobio(x.id, 'reject', x.content_digest) }
      row.appendChild(a); row.appendChild(j)
      box.appendChild(row)
    })
    toast('找到 ' + r.items.length + ' 条待审自传候选，已滚到下方')
    box.scrollIntoView({ block: 'center' })
  } catch (e) { box.textContent = '读取失败：' + String(e.message || e) }
}

async function correctMemory(eventId, expectedRevision){
  try {
    const r = await (await fetch('/api/memory/correct', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ eventId, expectedRevision }) })).json()
    toast(r.ok ? '已记一次纠正（权重下调）' : '纠正失败：' + (r.error || r.result?.reason || 'unknown'))
    loadAutonomyMemory()
  } catch (e) { toast('纠正失败：' + String(e.message || e)) }
}

async function restoreMemory(eventId, expectedRevision){
  try {
    const r = await (await fetch('/api/memory/restore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ eventId, expectedRevision }) })).json()
    toast(r.ok ? '已恢复检索资格' : '恢复失败：' + (r.error || r.result?.reason || 'unknown'))
    loadAutonomyMemory()
  } catch (e) { toast('恢复失败：' + String(e.message || e)) }
}

async function retractMemory(eventId, replyId){
  if (!await confirmAction(replyId ? '撤回这条回复的记忆？' : '撤回整条事件记忆？')) return
  try {
    const body = replyId ? { eventId, replyId } : { eventId }
    const r = await (await fetch('/api/hippocampus/retract', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()
    toast(r.result && r.result.accepted ? '已撤回' : '撤回未完成：' + (r.error || r.result?.status || 'unknown'))
    loadAutonomyMemory()
  } catch (e) { toast('撤回失败：' + String(e.message || e)) }
}

async function loadPlans(){
  const box = $('#autonomy-plans')
  if (!box) return
  box.textContent = '读取中…'
  try {
    const r = await (await fetch('/api/autonomy/plans')).json()
    if (!r.ok) { box.textContent = '读取失败：' + (r.error || '未知'); return }
    const c = r.counts || {}
    box.textContent = '计划：想做 ' + (c.wanted || 0) + ' / 已排 ' + (c.scheduled || 0) + ' / running ' + (c.running || 0) + ' / unknown ' + (c.unknown || 0) + '；只读，不自动执行。'
  } catch (e) { box.textContent = '读取失败：' + String(e.message || e) }
}

async function loadAutonomyMemory(query){
  const box = $('#autonomy-memory')
  if (!box) return
  box.textContent = '读取中…'
  try {
    const q = String(query || '').trim()
    const r = await (await fetch('/api/autonomy/memory?limit=20' + (q ? '&q=' + encodeURIComponent(q) : ''))).json()
    if (!r.ok) { box.textContent = '读取失败：' + (r.error || '未知'); return }
    if (!r.items.length) { box.textContent = '影子记忆为空。'; return }
    box.textContent = ''
    r.items.forEach(function(x){
      const d = new Date(x.at || 0)
      const t = isNaN(d.getTime()) ? '' : d.toLocaleString()
      const row = document.createElement('div')
      row.style.marginBottom = '8px'
      const body = document.createElement('div')
      const ms = x.memoryState
      const usage = ms ? (' · ' + (ms.recallCount || 0) + ' 次想起 / ' + (ms.responseConfirmedCount || 0) + ' 次回复确认') : ''
      body.textContent = '[' + t + '] ' + (ms ? '（' + ms.state + usage + '）' : '') + x.text + (x.replies.length ? '\n  她：' + x.replies.join(' / ') : '')
      row.appendChild(body)
      const correct = document.createElement('button')
      correct.className = 'ghost'; correct.textContent = '记一次纠正'
      correct.onclick = function(){ correctMemory(x.eventId, x.memoryState?.revision || 0) }
      row.appendChild(correct)
      if (x.memoryState && x.memoryState.state !== 'active') {
        const restore = document.createElement('button')
        restore.className = 'ghost'; restore.textContent = '恢复检索'
        restore.onclick = function(){ restoreMemory(x.eventId, x.memoryState.revision || 0) }
        row.appendChild(restore)
      }
      const ev = document.createElement('button')
      ev.className = 'danger'; ev.textContent = '撤回整条'
      ev.onclick = function(){ retractMemory(x.eventId, '') }
      row.appendChild(ev)
      x.refs.filter(function(y){ return y.direction === 'out' }).forEach(function(y){
        const b = document.createElement('button')
        b.className = 'ghost'; b.textContent = '撤回回复'
        b.onclick = function(){ retractMemory(x.eventId, y.replyId) }
        row.appendChild(b)
      })
      box.appendChild(row)
    })
  } catch (e) { box.textContent = '读取失败：' + String(e.message || e) }
}

async function loadAutonomySwitches(){
  try {
    const r = await get('/api/config')
    if (!r?.cfg) return
    const dig = (o, p) => p.split('.').reduce((a, k) => a && a[k], o)
    $('#auto-agency').checked = dig(r.cfg, 'agency.enabled') !== false
    $('#auto-inner').checked = dig(r.cfg, 'innerLife.enabled') !== false
    $('#auto-private').checked = dig(r.cfg, 'privateAutonomy.enabled') !== false
    $('#auto-proactive-v5').checked = dig(r.cfg, 'proactiveV5.enabled') !== false
    $('#auto-autobio').checked = dig(r.cfg, 'autobio.autoPending') !== false
  } catch {}
}
async function saveAutonomySwitches(){
  const msg = $('#auto-msg')
  const patch = {
    agency: $('#auto-agency').checked,
    innerLife: $('#auto-inner').checked,
    privateAutonomy: $('#auto-private').checked,
    proactiveV5: $('#auto-proactive-v5').checked,
    autobio: $('#auto-autobio').checked,
  }
  if (msg) msg.textContent = '正在保存…'
  const r = await send('/api/autonomy/switches', patch, 15000)
  if (!r?.ok) { if (msg) msg.textContent = '未保存：' + (r?.msg || r?.error || '未知原因'); return }
  if (msg) msg.textContent = '已保存；重启后生效。'
  if (!await confirmAction('开关已保存。现在重启机器人让它们生效？')) return
  if (msg) msg.textContent = '正在重启机器人…'
  const b = await send('/api/bot/restart', {}, 65000)
  if (msg) msg.textContent = b?.ok ? '已重启，正在重新加载。' : ('重启未确认：' + (b?.msg || '请到运行状态查看'))
}
async function loadAutonomy(){
  const box = $('#autonomy-body')
  if (!box) return
  box.textContent = '读取中…'
  try {
    const r = await (await fetch('/api/autonomy/overview')).json()
    if (!r.schema) { box.textContent = '读取失败：' + (r.error || r.msg || '未知错误'); return }
    const s = r.sections || {}
    const lines = []
    lines.push('更新：' + new Date(r.generatedAt).toLocaleString('zh-CN') + '｜时区 ' + (r.serverTimezone || '—') + '｜' + ((r.missing || []).length ? '有缺失项' : '无缺失字段'))
    if (s.agency) lines.push('行动：' + (s.agency.enabled ? '开' : '关') + '；待办 ' + (s.agency.pending ?? '—') + '，完成 ' + (s.agency.done ?? '—'))
    if (s.inner) lines.push('计划：' + (s.inner.enabled ? '开' : '关') + '；未完成 ' + (s.inner.openPlans ?? '—') + '，今天到期 ' + (s.inner.dueToday ?? '—') + (s.inner.thread && s.inner.thread.topic ? '；念头：' + s.inner.thread.topic : ''))
    if (s.space) lines.push('空间：' + (s.space.can && s.space.can.ok ? '可进入' : '暂不可进入') + '（' + ((s.space.can && s.space.can.reason) || '—') + '）' + (s.space.queue ? '；队列 pending ' + s.space.queue.counts.pending + ' / unknown ' + s.space.queue.counts.unknown : ''))
    if (s.qzone) lines.push('说说：' + (s.qzone.runtimeTool ? 'Runtime 自主' : '旧链定时') + '；今天本地留档 ' + (s.qzone.todayCount ?? '—') + '/' + (s.qzone.maxPerDay ?? '—') + ' 条（' + (s.qzone.hourFrom ?? '—') + ':00~' + (s.qzone.hourTo ?? '—') + ':00）')
    if (s.privateAutonomy) lines.push('私聊主动：' + (s.privateAutonomy.enabled ? '开' : '关') + '，安静 ' + (s.privateAutonomy.quietStart ?? '—') + ':00~' + (s.privateAutonomy.quietEnd ?? '—') + ':00')
    if (s.proactiveV5 && s.proactiveV5.available === false) lines.push('主动联系 v5：暂无只读状态')
    if (s.proactiveV5 && s.proactiveV5.available === true) lines.push('主动联系 v5：计时器' + (s.proactiveV5.started ? '已启动' : '未启动') + '，预约提醒开关' + (s.proactiveV5.enabled ? '开' : '关'))
    if (s.control) lines.push('对外总开关：' + (s.control.paused ? '已暂停' : '运行中') + '（不等于各通道已开）' + (s.control.reason ? '（' + s.control.reason + '）' : ''))
    if (s.financialCost) lines.push('成本：真实模型账单未接入；行为债 ' + (s.financialCost.behaviorCost?.debt ?? '—') + ' 笔')
    if (s.qzone && s.qzone.lastAttempt) lines.push('说说上次：' + (s.qzone.lastAttempt.status || 'unknown') + (s.qzone.lastAttempt.recordPersisted === false ? '（留档失败）' : ''))
    try { const a = await (await fetch('/api/autobio/pending?limit=50')).json(); if (a.ok) lines.push('自传候选：' + (a.items || []).length + ' 条待审') } catch {}
    const missing = (r.missing || []).map(function(x){ return x.section + '.' + x.field }).join('、')
    if (missing) lines.push('缺字段：' + missing)
    box.textContent = lines.join('\n')
    loadAutonomySwitches()
  } catch (e) {
    box.textContent = '读取失败：' + String(e.message || e)
  }
}

function kvList(target, rows){
  const list = rows.map(([k, value]) => {
    const n = el('div', null, 'kv'); n.append(el('span', k), el('b', value ?? '—')); return n
  })
  $(target).replaceChildren(...list)
}
function pill(selector, text, kind = ''){
  const node = $(selector); node.textContent = text; node.className = 'pill ' + kind
}
function featureList(target, rows){
  $(target).replaceChildren(...rows.map(([name, detail, value, kind]) => {
    const row = el('div'), lead = el('span'); lead.append(el('b', name), el('small', detail))
    row.append(lead, el('span', value, 'pill ' + (kind || 'quiet'))); return row
  }))
}
function renderChains(){
  const g = STATE?.groupRuntime
  pill('#chain-new-state', !STATE?.control ? '实况未确认' : g?.online === true ? '群 Runtime 在线' : '群 Runtime 未就绪', g?.online ? 'on' : 'off')
  const onDisk = STATE?.sourceMatch === false
  $('#chain-note').textContent = onDisk ? '原机器人尚未加载磁盘上的最新主入口。绿色状态只代表当前进程报告的功能，不等于新代码已上线。' :
    '状态取自原机器人；配置和实际就绪分开显示。这里不切换路由或扩大授权。'
  const liveRt = STATE?.runtime
  const rtLabel = (kind) => {
    const pick = kind.startsWith('hippo') ? liveRt?.hippocampus : kind.startsWith('emotion') ? liveRt?.emotion : kind === 'eventMemory' ? liveRt?.eventMemory : liveRt?.reader
    const text = { ready: '运行中', context: '运行中', source_pending: '已开，等待授权', not_authorized: '未授权', protected: '已暂停', unavailable: '不可用', off: '未启用' }[pick]
    if (!text) return null
    return [text, pick === 'ready' || pick === 'context' ? 'on' : 'quiet']
  }
  featureList('#chain-runtime', [
    ['读人与对话判断', '对话中按需识别；明确范围内才接话', 'reader'],
    ['情绪观察', '观察记录和回复注入分开', 'emotionShadow'],
    ['情绪注意力', '只有当前轮需要时才使用', 'emotionAttention'],
    ['事件记忆', '有可验证来源，受群独立许可约束', 'eventMemory'],
    ['海马体记录', '支持真实回执与撤回', 'hippocampusCapture'],
    ['海马体回忆', '按需参考、验证范围和来源', 'hippocampusRecall'],
  ].map(([name, detail, k]) => {
    const real = rtLabel(k)
    if (real) return [name, detail, real[0], real[1]]
    return [name, detail, g?.[k] === true ? '可按需使用' : g?.[k] === false ? '未就绪' : '未确认', g?.[k] ? 'on' : 'quiet']
  }))
  const c = CFG_VIEW?.cfg
  if (!c) return
  const rt = c.atoriRuntime || {}, mode = rt.scopedText || {}
  const privateMode = PORTABLE_UI ? '按已授权私聊范围' : mode.privateChatMode === 'allowed-private' ? '原许可范围内的私聊' : mode.privateMode === 'current-text-only' ? '指定会话文本' : '未确认扩展范围'
  const groupMode = PORTABLE_UI ? '仅在群列表另行授权的群聊' : mode.groupMode === 'allowed-groups' ? '原许可范围内的群聊' : Array.isArray(mode.groups) && mode.groups.length ? '指定群聊' : '未确认扩展范围'
  $('#chain-scope').textContent = '磁盘配置：' + (rt.mode === 'owner-private' ? '已配置 Runtime' : (rt.mode || '未设置')) + ' · ' + privateMode + ' · ' + groupMode + (STATE?.ownerReplyPaused ? ' · 主人 Runtime 回复已暂停' : '')
  featureList('#chain-legacy', [
    ['原对话与人设', '旧链试聊、原知识库、话题节奏、表情和跟进', undefined, '保留'],
    ['视觉 / OCR', 'Ollama、本地 OCR、看图档案与旧链测试', c.vision?.enabled],
    ['语音与听写', '本地语音、QQ 语音段转写与试听', c.voice?.enabled || c.ear?.enabled],
    ['网页与 B 站', '网页搜索、链接阅读、站点内容和梗库', c.search?.enabled],
    ['学习、创作与文件', '学习库、空间、日记、文件查询与创作入口', c.space?.enabled],
    ['主动活动与说说', '私聊提醒、创作计划及本地说说留档', c.autonomy?.enabled],
  ].map(([name, detail, enabled, label]) => [name, detail, label || (enabled === true ? '配置开启' : enabled === false ? '配置关闭' : '按条件使用'), enabled === true ? 'on' : 'quiet']))
}
/* 通知中心：把断档、掉线、发送失败、启动/API 异常收进顶部铃铛 */
const NOTICE_STORE = 'napatri.notices.v1'
const NOTICE_SEEN = 'napatri.notice-logs.v1'
let noticeRows = [], noticeActive = Object.create(null), noticeLogSeen = new Set(), noticeTicks = 0, launcherCheckedAt = 0
try { noticeRows = (JSON.parse(localStorage.getItem(NOTICE_STORE) || '[]') || []).filter(row => row && typeof row.text === 'string').slice(-60) } catch {}
try { noticeLogSeen = new Set((JSON.parse(localStorage.getItem(NOTICE_SEEN) || '[]') || []).filter(value => typeof value === 'string')) } catch {}
for (const row of noticeRows) if (row.key && Date.now() - Number(row.at || 0) < 10 * 60 * 1000) noticeActive[row.key] = true
function noticeSave(){
  try { localStorage.setItem(NOTICE_STORE, JSON.stringify(noticeRows.slice(-60))) } catch {}
  try { localStorage.setItem(NOTICE_SEEN, JSON.stringify([...noticeLogSeen].slice(-200))) } catch {}
}
function renderNotices(){
  const badge = $('#notice-badge'), list = $('#notice-list')
  if (!badge || !list) return
  const unread = noticeRows.filter(row => !row.read).length
  badge.textContent = unread > 99 ? '99+' : String(unread)
  badge.hidden = unread === 0
  if (!noticeRows.length) { list.replaceChildren(el('p', '还没有通知。', 'muted')); return }
  list.replaceChildren(...[...noticeRows].slice(-40).reverse().map(row => {
    const item = el('div', '', 'notice-item ' + (row.level || 'info'))
    item.append(el('time', new Date(row.at).toLocaleTimeString('zh-CN', { hour12: false }), 'notice-time'), el('p', row.text))
    item.classList.toggle('unread', !row.read)
    return item
  }))
}
function noticePush(level, text, key){
  noticeRows.push({ at: Date.now(), level, text: String(text).slice(0, 300), key: key || '', read: false })
  if (noticeRows.length > 60) noticeRows = noticeRows.slice(-60)
  noticeSave(); renderNotices()
}
function notifyOnce(key, level, text){
  if (noticeActive[key]) return
  noticeActive[key] = true
  // 2026-12-08：同一个问题只保留最新一条，别在列表里叠一摞。
  noticeRows = noticeRows.filter(row => row.key !== key)
  noticePush(level, text, key)
}
function notifyClear(key){ noticeActive[key] = false }
// 2026-12-08：问题解决时把对应通知整条移除（原来只清内存标记，行会永远留着）。
function noticeResolve(key){
  if (!key) return
  const before = noticeRows.length
  noticeActive[key] = false
  noticeRows = noticeRows.filter(row => row.key !== key)
  if (noticeRows.length !== before) { noticeSave(); renderNotices() }
}
// 事件类（日志扫描）通知没有 key，按时间过期，避免无限积攒。
const NOTICE_EVENT_TTL = 30 * 60 * 1000
function noticeSweep(){
  const at = Date.now(), before = noticeRows.length
  noticeRows = noticeRows.filter(row => row.key || at - Number(row.at || 0) < NOTICE_EVENT_TTL)
  if (noticeRows.length !== before) { noticeSave(); renderNotices() }
}
function toggleNotices(force){
  const panel = $('#notice-panel'), button = $('#notice-btn')
  if (!panel) return
  const open = force === undefined ? panel.hidden : !!force
  panel.hidden = !open
  if (button) button.setAttribute('aria-expanded', String(open))
}
function markNoticesRead(){ noticeRows = noticeRows.map(row => ({ ...row, read: true })); noticeSave(); renderNotices() }
function clearNotices(){ noticeRows = []; noticeActive = Object.create(null); noticeSave(); renderNotices() }
function observeNotices(st){
  if (!st) return
  noticeSweep()
  if (st.running === false) notifyOnce('proc', 'error', '机器人进程没有运行：到「运行状态」启动，或查看日志里的启动错误。')
  else noticeResolve('proc')
  if (st.control === false) notifyOnce('control', 'warn', '控制 API 没有响应' + (st.issue ? '：' + st.issue : '') + '。')
  else noticeResolve('control')
  if (st.control && st.connected !== true) notifyOnce('qq', 'warn', 'QQ / OneBot 未连接' + (st.lastError ? '：' + st.lastError : '') + '。')
  else if (noticeActive.qq) { noticeResolve('qq'); noticePush('info', 'QQ / OneBot 已重新连接。', 'qq-ok') }
  const rt = st.runtime || {}
  if (rt.eventMemory === 'protected') notifyOnce('gap', 'warn', '检测到记忆断档（gap）：事件记忆被保护、暂不写入。到「权限 → 断档检查」手动恢复。')
  else if (rt.eventMemory === 'not_authorized') notifyOnce('gap', 'info', '事件记忆还没有授权：到「权限 → 记忆授权」开启。')
  else noticeResolve('gap')
  if (rt.emotion === 'unavailable' || rt.hippocampus === 'unavailable') notifyOnce('memory', 'error', '情绪线索或海马体不可用，检查模型接口和本机数据库。')
  else noticeResolve('memory')
  if (st.sourceMatch === false) notifyOnce('source', 'error', '机器人进程没有加载当前主入口（可能还在跑旧代码），重启后生效。')
  else noticeResolve('source')
  if (st.configMatch === false) notifyOnce('config', 'warn', '运行中的配置和磁盘不一致，重启后才会加载新配置。')
  else noticeResolve('config')
}
const NOTICE_LOG_RULES = /发送失败|发送超时|回执失败|发送未确认|\[错误\]|\[异常\]|异常：|失败：|断联|掉线|离线|ECONNREFUSED|ETIMEDOUT|EPIPE|TimeoutError|未连接|不可用/u
async function scanNoticeLogs(){
  try {
    const r = await get('/api/log?n=40', 6000)
    if (!r.ok || !Array.isArray(r.lines)) return
    let added = false
    for (const line of r.lines) {
      const text = String(line)
      if (!NOTICE_LOG_RULES.test(text)) continue
      if (/已连接|连接成功|已恢复|重连成功/u.test(text) && !/失败|错误|异常|断|掉线|超时/u.test(text)) continue
      // 2026-12-08：去掉时间戳和等级标签再算指纹，同一条错误不再反复堆。
      const hash = text.replace(/^\s*\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?\s*/u, '')
        .replace(/^(?:\[[^\]]{1,24}\]\s*)+/u, '').slice(0, 160)
      if (noticeLogSeen.has(hash)) continue
      noticeLogSeen.add(hash); added = true
      noticePush('error', '日志：' + text.slice(0, 200))
    }
    if (noticeLogSeen.size > 200) noticeLogSeen = new Set([...noticeLogSeen].slice(-150))
    if (added) noticeSave()
  } catch {}
}
async function checkLauncherNotice(){
  if (Date.now() - launcherCheckedAt < 30000) return
  launcherCheckedAt = Date.now()
  try {
    const r = await get('/api/install', 8000)
    const launcher = r?.qq?.launcher
    if (!r.ok) return
    if (!launcher?.available) return noticeResolve('launcher')
    if (launcher.running) noticeResolve('launcher')
    else notifyOnce('launcher', 'warn', 'NapCat 登录器没有在运行（' + (launcher.entry || 'NapCat') + '）。到「连接器 → QQ 接入」启动登录器。')
  } catch {}
}
window.addEventListener('error', event => { if (event?.message) notifyOnce('ui-' + String(event.message).slice(0, 50), 'error', '界面异常：' + event.message) })
window.addEventListener('unhandledrejection', event => { const msg = String(event?.reason?.message || event?.reason || '').slice(0, 120); if (msg) notifyOnce('ui-' + msg.slice(0, 50), 'error', '界面异常：' + msg) })
document.addEventListener('click', event => { const panel = $('#notice-panel'); if (panel && !panel.hidden && !event.target.closest('.notice-wrap')) toggleNotices(false) })

let statePending
function refresh(){
  return statePending ??= (async () => {
    try {
      const st = await get('/api/state', 9500)
      if (!st.ok) throw Error(reason(st))
      STATE = st
      observeNotices(st)
      if (++noticeTicks % 2 === 0) scanNoticeLogs()
      checkLauncherNotice()
      if (PORTABLE_UI) {
        window.NapAtriFull?.observeRuntime(st)
        renderReleaseFeatures()
        renderQqRuntime()
        if (['groups','friends'].includes(activePane)) {
          const kind=activePane, old=rosterViews[kind]?.roster, next=st.install?.roster?.[kind]
          if (old && (!!old.online !== !!st.connected || next?.lastSuccessAt !== old.status?.lastSuccessAt)) showReleaseContacts(kind)
        }
      }
      const processText = st.running === true ? '运行中' : st.running === false ? '已停止' : '状态未知'
      const connected = st.control && st.connected === true
      const qqText = connected ? '已连接' : st.control ? '未连接' : '未确认'
      const version = st.sourceMatch === true ? '已加载当前主入口' : st.sourceMatch === false ? '未加载当前主入口' : '进程版本未确认'
      pill('#st-run', '进程 · ' + processText, st.running ? 'on' : 'off')
      pill('#st-acc', 'QQ · ' + qqText, connected ? 'on' : 'off')
      $('#st-up').textContent = st.control ? '已运行 ' + (st.uptimeMin ?? '—') + ' 分钟' : '运行时长 —'
      $('#st-tick').textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      $('#metric-control').textContent = st.control ? '已响应' : '未就绪'
      $('#metric-qq').textContent = qqText
      $('#metric-account').textContent = connected && st.account?.name ? st.account.name : '当前 QQ 会话'
      const official = st.install?.connection?.kind === 'official'
      $('#metric-runtime').textContent = official ? '官方文字通道' : !st.control ? '未确认' : st.groupRuntime?.online ? '在线' : '未就绪'
      $('#metric-model').textContent = st.model || '—'
      $('#metric-version').textContent = version
      kvList('#ov-grid', [['进程', processText], ['控制 API', st.control ? '已响应' : (st.issue || '不可用')], [official ? 'QQ 官方' : 'QQ / OneBot', qqText],
        ['登录账号', st.account ? (st.account.name || '') + ' ' + st.account.uid : '—'], ['聊天模型', st.model], ['旧链视觉', st.visionModel],
        ['进程 PID', st.boot?.pid], ['主入口', version], ['配置指纹（仅模型、主人、情景与记忆）', st.configMatch === true ? '一致' : st.configMatch === false ? '与磁盘不一致' : '未确认']])
      $('#ov-groups').textContent = st.control ? JSON.stringify({ 群: st.groups, 配额: st.quota, 焦点: st.focus, 缓冲: st.buf }, null, 2) : '控制接口未就绪，不能确认群和缓冲状态。'
      renderChains()
    } catch (e) {
      STATE = null
      notifyOnce('control', 'warn', '控制 API 查询失败：' + String(e.message || e))
      if (PORTABLE_UI) { window.NapAtriFull?.observeRuntime(null);renderQqRuntime() }
      pill('#st-run','进程 · 查询失败','off'); pill('#st-acc','QQ · 未确认','off')
      $('#st-up').textContent = '运行时长 —'; $('#st-tick').textContent = '--:--:--'
      $('#metric-control').textContent = '查询失败'; $('#metric-qq').textContent = '未确认'; $('#metric-account').textContent = '当前 QQ 会话'
      $('#metric-runtime').textContent = '未确认'; $('#metric-model').textContent = '—'; $('#metric-version').textContent = '未确认'
      $('#ov-grid').textContent = '查询失败：' + e.message
      $('#ov-groups').textContent = '当前状态不可用。'; renderChains()
    }
  })().finally(() => { statePending = null })
}
async function bot(act){
  const action = { stop: '停止', restart: '重启', start: '启动' }[act]
  if (act !== 'start' && !await confirmAction('确定' + action + '原机器人进程？这会影响 QQ 连接。')) return
  const msg = $('#bot-msg'); msg.textContent = '正在' + action + '…'
  nodes('[data-bot]').forEach(b => b.disabled = true)
  try {
    const r = await send('/api/bot/' + act, {}, 65000)
    // P5/P6：失败时只显示一句人话，把长堆栈留在日志里，不糊满 toast。
    msg.textContent = r.ok ? r.msg : '未完成：' + String(reason(r)).slice(0, 160)
    if (!r.ok) noticePush('error', action + '失败：' + String(reason(r)).slice(0, 160))
    else if (act === 'stop') { noticeActive.proc = true; noticeActive.control = true; noticePush('info', '机器人已按操作停止。') }
    else noticePush('info', action + '完成：' + String(r.msg || '已执行').slice(0, 120))
    if (!r.ok && r.diag) console.warn('[bot start diag]', r.diag)
  }
  catch (e) { msg.textContent = '未确认结果：' + e.message }
  finally { nodes('[data-bot]').forEach(b => b.disabled = false); refresh() }
}
let diaryRead = 0
function openDiaryDay(offset){
  const d = new Date(); d.setDate(d.getDate() + offset)
  return loadDiary([d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-'))
}
async function loadDiary(date){
  const seq = ++diaryRead, meta = $('#diary-meta'), list = $('#diary-rows')
  if (date) $('#diary-date').value = date
  meta.textContent = '正在读取…'; list.replaceChildren()
  try {
    const r = await get('/api/diary' + (date ? '?date=' + encodeURIComponent(date) : ''))
    if (seq !== diaryRead) return
    if (!r.ok) throw Error(reason(r))
    $('#diary-date').value = r.date
    const days = $('#diary-recent')
    days.replaceChildren(new Option('有记录的日期…', ''), ...r.dates.map(d => new Option(d, d)))
    days.value = r.dates.includes(r.date) ? r.date : ''
    meta.textContent = r.rows.length + ' 条' + (r.truncated ? ' · 仅显示最近部分' : '') + (r.skipped ? ' · ' + r.skipped + ' 条未能解析' : '')
    const labels = { log: '活动记录', user_said: '对话引用', her_imagination: '想法 / 创作', unknown: '来源未标明' }
    list.replaceChildren(...r.rows.map(row => {
      const item = el('article', null, 'timeline-item')
      item.append(el('div', (row.t ? niceDate(row.t) : '时间未知') + ' · ' + (labels[row.source] || labels.unknown) + ' · ' + row.kind, 'timeline-time'), el('div', row.text, 'timeline-text'))
      return item
    }))
    if (!r.rows.length) list.append(el('p', '所选日期没有可显示的日记。', 'muted'))
  } catch (e) { if (seq === diaryRead) meta.textContent = '读取失败：' + e.message }
}
async function readExtra(path, output, map = r => r){
  const box = $(output); box.hidden = false; box.textContent = '正在读取…'
  try {
    const r = await get(path, 17000)
    if (!r.ok) throw Error(reason(r))
    const data = map(r); box.textContent = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
  } catch (e) { box.textContent = '读取失败：' + e.message }
}
function loadArchive(path){ return readExtra('/api/' + path, '#archive-extra', r => r.inv || r.rows || r.queue || r) }
function loadRvcJobs(){ return readExtra('/api/rvc/jobs', '#rvc-jobs', r => r.jobs || r) }
async function loadMemoryStats(){
  const box = $('#data-out'); box.textContent = '正在读取…'
  try {
    const [m,h] = await Promise.all([get('/api/memory/stats'),get('/api/hippocampus/status')])
    box.textContent = JSON.stringify({ 长期库: m.ok ? { 条数:m.total, 大小KB:m.sizeKB, 分类:m.byType } : reason(m), 海马体: h.ok ? { 配置启用:h.enabled, 实例就绪:h.ready, 状态:h.state } : reason(h) }, null, 2)
  } catch (e) { box.textContent = '读取失败：' + e.message }
}
async function doSay(){
  const gid = $('#say-gid').value.trim(), text = $('#say-text').value.trim()
  if (!/^\d{5,20}$/.test(gid) || !text) return toast('请填有效群号和试聊文本')
  const out = $('#say-out'), b = $('#say-button'); if (b.disabled) return
  b.disabled = true; out.textContent = '正在生成…'
  try { const r = await send('/api/say', {gid, name: $('#say-name').value.trim(), text}); out.textContent = r.ok ? r.reply || '本轮没有可显示的回复。' : '失败：' + reason(r) }
  catch (e) { out.textContent = '请求失败：' + e.message }
  finally { b.disabled = false }
}
async function runCompare(){
  const text = $('#cmp-text').value.trim(), title = $('#cmp-title').value.trim(), record = $('#cmp-record').value.trim()
  if (!text || !!title !== !!record) return toast('请输入试聊文本；可选标题与记录要一起填')
  const b = $('#cmp-run'), msg = $('#cmp-msg'), out = $('#cmp-answers'); if (b.disabled) return
  b.disabled = true; out.replaceChildren(); msg.textContent = '正在生成，两份草稿都不会发往 QQ…'
  try {
    const r = await send('/api/say?runtimeCompare=1', { text, records: title ? [{title, text:record}] : [], recent: [], approveCalls: 4 })
    msg.textContent = r.ok ? '已生成 · 未发送 QQ' : '未完成：' + (r.reason === 'runtime_unavailable' ? '当前 Runtime 未获准进行对照' : r.reason || (r.metrics ? '部分草稿不可用' : reason(r)))
    if (Array.isArray(r.answers)) for (const answer of r.answers) {
      const m = r.metrics?.find(row => row.label === answer.label), card = el('article')
      card.append(el('b', answer.label + ' · ' + (m?.arm === 'evidence' ? '允许查证据' : '直接答')), el('p', answer.text ?? ('没有可显示的回复 · ' + (m?.status || '未确认'))),
        el('small', '模型调用 ' + (m?.calls ?? '—') + ' 次 · 读证据 ' + (m?.reads ?? '—') + ' 次', 'muted'))
      out.append(card)
    }
  } catch (e) { msg.textContent = '请求失败：' + e.message }
  finally { b.disabled = false }
}
async function doSend(){
  const body = {type: $('#send-type').value, id: $('#send-id').value.trim(), text: $('#send-text').value.trim(), sticker: $('#send-sticker').value.trim()}
  if (!/^\d{5,20}$/.test(body.id) || !body.text && !body.sticker) return toast('请输入收件人和消息或表情')
  const where = (body.type === 'group' ? '群 ' : '私聊 ') + body.id
  if (!await confirmAction('确定向 ' + where + ' 提交真实 QQ 发送？')) return
  const b = $('#send-button'), result = $('#send-result'); b.disabled = true
  result.textContent = '正在提交…'
  try { const r = await send('/api/send', body); result.textContent = r.ok ? '请求已提交；该接口不返回 QQ 实际送达回执。' : '失败：' + reason(r) }
  catch (e) { result.textContent = '未确认结果：' + e.message }
  finally { b.disabled = false }
}
async function doVision(){
  const url = $('#vis-url').value.trim(), out = $('#vis-out')
  if (!url) return toast('请输入图片直链')
  out.textContent = '正在看图…'
  try { const r = await send('/api/vision', {url, ask: $('#vis-ask').value}); out.textContent = r.ok ? r.desc || '无视觉描述' : '失败：' + reason(r) }
  catch (e) { out.textContent = '失败：' + e.message }
}

/* 视觉模型状态 */
async function checkOllama(){
  try {
    const o = await get('/api/ollama', 11000)
    if (!o.ok) throw Error(reason(o))
    kvList('#ollama-grid', [['Ollama 服务',o.alive?'在线':'离线'],['当前模型',o.model],['模型已安装',o.modelInstalled?'是':'否'],['显存已加载',o.loaded?'是':'否'],['看图超时',o.timeoutSec + ' 秒'],['看图长边',o.maxSide + ' px']])
    $('#ollama-models').textContent = [...(o.models || []).map(m => m.name + ' · ' + m.sizeGB + ' GB'), ...(o.loadedList || []).map(m => '已加载 ' + m.name + ' · 显存 ' + m.vramGB + ' GB')].join('\n') || '（没有可显示的模型）'
  } catch(e) { $('#ollama-grid').textContent = '状态不可用：' + e.message }
}
async function warmVision(){
  $('#ollama-msg').textContent = '预热中…（可能要 10~30 秒）'
  const r = await (await fetch('/api/ollama/warm', {method:'POST'})).json()
  $('#ollama-msg').textContent = r.msg || (r.ok ? '完成' : '失败')
  checkOllama()
}
async function restartOllama(){
  // 2026-11-01：先停再起（原来的实现是调 3010 的接口，这里统一走 ollamaCtl）
  if (!await ollamaCtl('stop')) return
  await new Promise(r => setTimeout(r, 800))
  return ollamaCtl('start')
}
async function restartOllamaOld(){
  $('#ollama-msg').textContent = '正在重启 Ollama…'
  const r = await (await fetch('/api/ollama/restart', {method:'POST'})).json()
  $('#ollama-msg').textContent = r.msg || '完成'
  setTimeout(checkOllama, 4000)
}

/* 配置：只提交当前表单改了的字段；切换页面不重填草稿。 */
const QUICK = [
  ['reply.maxPer10Min','10 分钟配额','number'], ['reply.joinRate','群聊接话率','number'],
  ['reply.eqRate','高情商比例','number'], ['reply.topicRate','找话题比例','number'],
  ['reply.ellipsisRate','省略号比例','number'], ['reply.habitRate','自夸比例','number'],
  ['stickers.onlyRate','纯表情包比例','number'], ['stickers.appendRate','补表情包比例','number'],
  ['vision.model','旧链视觉模型','text'], ['vision.maxSide','看图长边','number'],
]
const ADVANCED = [
  ['auto-recall','autobio.autoRecall',false], ['space-recover','space.autoRecoverUnknown',false],
  ['hippo-recall','hippocampusShadow.recallEnabled',false], ['hippo-timeline','hippocampusShadow.timelineInjection',false],
  ['poke','poke.enabled',false], ['group-at-only','reply.groupOnlyAt',true], ['quota','reply.quotaEnabled',true], ['stickers-enabled','stickers.enabled',true],
  ['experience-plan','experiencePlan.enabled',false], ['d-from','autonomySend.hourFrom',10],
  ['d-to','autonomySend.hourTo',21], ['d-cap','autonomySend.dailyCap',1],
]
const dig = (obj, path) => path.split('.').reduce((base, key) => base?.[key], obj)
function put(obj, path, value){ const keys = path.split('.'), end = keys.pop(); for (const k of keys) obj = obj[k] ??= {}; obj[end] = value }
const settingForms = ['#llm-fields','#quick-fields','#json-fields','#advanced-fields']
let CFG_VIEW = null, configPending, configBusy = false, rawPreset = ''
const LLM_PRESETS = {
  deepseek:   { base: 'https://api.deepseek.com',                     model: 'deepseek-chat' },
  kimi:       { base: 'https://api.moonshot.cn/v1',                   model: 'moonshot-v1-8k' },
  glm:        { base: 'https://open.bigmodel.cn/api/paas/v4',         model: 'glm-4-flash' },
  qwen:       { base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  siliconflow:{ base: 'https://api.siliconflow.cn/v1',                model: 'Qwen/Qwen2.5-7B-Instruct' },
  openrouter: { base: 'https://openrouter.ai/api/v1',                 model: 'deepseek/deepseek-chat' },
  ollama:     { base: 'http://127.0.0.1:11434/v1',                    model: 'qwen2.5:7b' },
  custom:     { base: '',                                             model: '' },
}
function llmPreset(){
  const p = LLM_PRESETS[$('#llm-preset').value]
  if (!p) return
  $('#llm-base').value = p.base; $('#llm-model').value = p.model; $('#llm-key').value = ''
  $('#llm-models-field').hidden = true
  hideProbeResult()
  $('#llm-msg').textContent = '预设只改草稿。更换地址时请填该地址的 Key。'
}
function fieldValue(input){ return input.type === 'checkbox' ? String(input.checked) : input.value }
function rememberDraft(form){ nodes(form + ' input').forEach(input => { input.dataset.initial = fieldValue(input) }) }
function hasDraft(){
  return settingForms.some(form => nodes(form + ' input').some(input => input.dataset.initial != null && input.dataset.initial !== fieldValue(input))) || $('#cfg-full').value !== rawPreset
}
function applyConfig(r){
  const c = r.cfg
  $('#llm-base').value = c.llm?.baseUrl || ''; $('#llm-model').value = c.llm?.model || ''
  $('#llm-key').value = ''; $('#llm-preset').value = ''; $('#llm-models-field').hidden = true; hideProbeResult()
  $('#cfg-quick').replaceChildren(...QUICK.map(([path,label,type]) => {
    const node = el('label',null,'field'), input = el('input'); input.type = type; input.value = dig(c,path) ?? ''
    input.dataset.key = path; if (type === 'number') input.step = 'any'
    node.append(el('span',label),input); return node
  }))
  for (const [id,path,fallback] of ADVANCED) {
    const input = $('#adv-' + id), v = dig(c,path) ?? fallback
    if (input.type === 'checkbox') input.checked = v === true; else input.value = v
  }
  for (const f of settingForms) { rememberDraft(f); $(f).disabled = false }
  rawPreset = JSON.stringify(c,null,2); $('#cfg-full').value = rawPreset
  showGateway(r)
  $('#llm-msg').textContent = '配置已读取。填好后可测试连接，再直接保存。'
  $('#adv-msg').textContent = '配置已读取；操作开关不会立即写盘。'
  $('#quick-msg').textContent = ''; $('#cfg-msg').textContent = ''
}
function showGateway(r){
  $('#llm-key').placeholder = r.secrets.llmKey ? '已配置 · 留空保留' : '尚未配置 · 请输入'
  let ws = '未配置'
  try { ws = new URL(r.cfg.napcat?.wsUrl).origin } catch {}
  const selected=qqCurrent()
  if (selected?.launcher==='snowluma') return kvList('#gateway-info', [['SnowLuma 地址',selected.url],['OneBot 凭据',selected.configured?'已配置':'未配置'],['本地控制凭据',r.secrets.controlToken?'已配置':'未配置']])
  kvList('#gateway-info', [['NapCat 地址',ws],['NapCat 凭据',r.secrets.napcatToken ? '已配置' : '未配置'],['本地控制凭据',r.secrets.controlToken ? '已配置' : '未配置']])
}
function loadCfg(force = false){
  if (CFG_VIEW && !force) { renderChains(); return Promise.resolve(CFG_VIEW) }
  return configPending ??= (async () => {
    try { const r = await get('/api/config'); if (!r.ok) throw Error(reason(r)); CFG_VIEW = r; applyConfig(r); renderChains(); return r }
    catch (e) { for (const k of ['#llm-msg','#adv-msg']) $(k).textContent = '读取配置失败：' + e.message }
  })().finally(() => { configPending = null })
}
async function reloadConfig(){ if (!configBusy && (!hasDraft() || await confirmAction('放弃未保存的配置草稿并重新读取？'))) return loadCfg(true) }
let llmBusy = false
const llmDraft = () => ({ baseUrl:$('#llm-base').value.trim(), model:$('#llm-model').value.trim(), apiKey:$('#llm-key').value.trim() })
function hideProbeResult(){ if (!llmBusy) $('#llm-probe-state').hidden=true }
for (const id of ['#llm-base','#llm-model','#llm-key']) $(id).addEventListener('input',hideProbeResult)
async function runLlm(kind){
  if (llmBusy || !CFG_VIEW) return
  const msg = $('#llm-probe-state'), draft = llmDraft()
  llmBusy = true; nodes('[data-llm-probe]').forEach(button => button.disabled = true)
  msg.hidden = false
  msg.textContent = kind === 'test' ? '正在测试连接…（仍可保存）' : '正在读模型列表…'
  const current = () => {
    const next = llmDraft()
    return draft.baseUrl === next.baseUrl && draft.model === next.model && draft.apiKey === next.apiKey
  }
  try {
    const r = await send('/api/llm/' + kind, draft)
    if (!current()) { msg.textContent = '刚才的测试针对之前的输入。'; return }
    if (!r.ok) throw Error(reason(r))
    if (kind === 'test') msg.textContent = '连接通过 · ' + r.ms + ' ms' + (r.sample ? ' · 回显：' + r.sample : ' · 服务未返回可显示文本')
    else {
      $('#llm-models').replaceChildren(...r.models.map(m => new Option(m,m)))
      $('#llm-models-field').hidden = !r.models.length
      if (r.models.includes($('#llm-model').value)) $('#llm-models').value = $('#llm-model').value
      else $('#llm-models').selectedIndex = -1
      msg.textContent = '收到 ' + r.models.length + ' 个模型。选择后填入草稿。'
    }
  } catch (e) { msg.textContent = '未通过：' + e.message }
  finally { llmBusy = false; nodes('[data-llm-probe]').forEach(button => button.disabled = false) }
}
function llmTest(){ return runLlm('test') }
function llmModels(){ return runLlm('models') }
function llmPickModel(){ if ($('#llm-models').value) $('#llm-model').value = $('#llm-models').value }
async function configSave(cfg, form, out){
  const msg = $(out)
  if (!CFG_VIEW || configBusy || configPending) return
  if (!Object.keys(cfg).length) { msg.textContent = '没有更改，无需写盘。'; reportUi('save','unchanged',msg.textContent); return }
  const modelOnly = form === '#llm-fields'
  const precondition = { version:CFG_VIEW.version, ...(modelOnly ? {modelVersion:CFG_VIEW.modelVersion} : {}) }
  configBusy = true; $(form).disabled = true; msg.textContent = '正在保存…'
  try {
    const r = await send('/api/config', { cfg, ...precondition }, 10000)
    if (!r.ok) throw Error(reason(r))
    const refreshJson = !r.reloadOtherSettings && (form === '#json-fields' || $('#cfg-full').value === rawPreset)
    // A successful model-only save must not certify stale drafts in the other forms.
    CFG_VIEW = r.reloadOtherSettings ? { ...r, version:precondition.version } : r
    if (PORTABLE_UI) readInstall(false)
    if (form === '#json-fields') { applyConfig(r); renderChains() }
    else {
      if (form === '#llm-fields') $('#llm-key').value = ''
      rememberDraft(form)
      if (refreshJson) { rawPreset = JSON.stringify(r.cfg,null,2); $('#cfg-full').value = rawPreset }
      showGateway(r); renderChains()
    }
    msg.textContent = (r.msg || '已保存，待下次启动加载。') + (r.reloadOtherSettings ? ' 其他参数已在别处更新，编辑它们前请重新读取配置。' : '')
  } catch (e) { msg.textContent = '未保存：' + e.message }
  finally { configBusy = false; $(form).disabled = false }
}
function llmSave(){
  const { baseUrl, model, apiKey } = llmDraft()
  if (!baseUrl || !model || !$('#llm-base').checkValidity()) { const text='请填写有效的接口地址和模型名称。'; $('#llm-msg').textContent = text; reportUi('save','failure',text); return }
  const llm = {}
  if (baseUrl !== $('#llm-base').dataset.initial) llm.baseUrl = baseUrl
  if (model !== $('#llm-model').dataset.initial) llm.model = model
  if (apiKey) llm.apiKey = apiKey
  return configSave(Object.keys(llm).length ? { llm } : {}, '#llm-fields', '#llm-msg')
}
function saveQuick(){
  const cfg = {}
  for (const i of nodes('#cfg-quick input')) {
    if (i.value === i.dataset.initial) continue
    if (i.type === 'number' && (!i.value.trim() || !i.checkValidity())) { $('#quick-msg').textContent = '请填写有效数值。'; i.focus(); reportUi('save','failure','请填写有效数值。'); return }
    put(cfg,i.dataset.key,i.type === 'number' ? Number(i.value) : i.value)
  }
  return configSave(cfg, '#quick-fields', '#quick-msg')
}
async function saveAdvanced(){
  const cfg = {}
  for (const [id,path] of ADVANCED) {
    const i = $('#adv-' + id)
    if (fieldValue(i) === i.dataset.initial) continue
    if (i.type === 'number' && (!i.value || !i.checkValidity())) { $('#adv-msg').textContent = '请填写指定范围内的整数。'; i.focus(); return }
    put(cfg,path,i.type === 'checkbox' ? i.checked : Number(i.value))
  }
  // 拍一拍是一个开关两个字段：pokeBack 跟着 enabled 一起写，避免"开了但没回拍"。
  if (typeof cfg.poke?.enabled === 'boolean') cfg.poke.pokeBack = cfg.poke.enabled
  if (Object.keys(cfg).length && !await confirmAction('保存这些权限相关配置？下次启动机器人时加载。')) return
  return configSave(cfg, '#advanced-fields', '#adv-msg')
}
function configDelta(before, next){
  const isObj = o => o && typeof o === 'object' && !Array.isArray(o)
  if (!isObj(before) || !isObj(next)) throw Error('JSON 须是对象')
  const changes = Object.create(null)
  for (const k of Object.keys(before)) if (!Object.hasOwn(next,k)) throw Error('JSON 合并不支持删除字段：' + k)
  for (const [k,v] of Object.entries(next)) {
    if (JSON.stringify(v) === JSON.stringify(before[k])) continue
    changes[k] = isObj(v) && isObj(before[k]) ? configDelta(before[k],v) : v
  }
  return changes
}
function saveFull(){
  if (settingForms.filter(f => f !== '#json-fields').some(f => nodes(f + ' input').some(i => i.dataset.initial !== fieldValue(i)))) {
    $('#cfg-msg').textContent = '还有其他配置草稿。请先保存或放弃，再合并 JSON。'; reportUi('save','failure',$('#cfg-msg').textContent); return
  }
  try { return configSave(configDelta(JSON.parse(rawPreset),JSON.parse($('#cfg-full').value)), '#json-fields', '#cfg-msg') }
  catch (e) { $('#cfg-msg').textContent = '未保存：' + e.message; reportUi('save','failure',e.message) }
}
let permissionBusy = false, permissionsPending
function permissionButtons(values = {}){
  nodes('[data-permission]').forEach(b => b.disabled = values[b.dataset.permission] !== true)
}
function loadPermissions(){
  return permissionsPending ??= (async () => {
    try {
      const [a,d] = await Promise.allSettled([get('/api/autonomy/control'),get('/api/autonomy/send')])
      const r = a.value, s = d.value?.status, pause = r?.control?.paused, grant = s?.enabled === true && s?.granted === true
      $('#permission-pause').textContent = r?.ok && typeof pause === 'boolean' ? (pause ? '已暂停' : '未暂停 · 仍受各项授权约束') : '未确认：' + reason(r)
      $('#adv-d-status').textContent = d.value?.ok && s ? (grant ? '已授权' : '未授权') + ' · 今天已发 ' + (s.sent ?? '—') + ' 条' : '未确认：' + reason(d.value)
      permissionButtons({ pause: r?.ok && pause === false, resume: r?.ok && pause === true, grant: d.value?.ok && !grant, revoke: d.value?.ok && grant })
    } catch (e) { $('#permission-pause').textContent = '读取失败：' + e.message; permissionButtons() }
  })().finally(() => { permissionsPending = null })
}
async function changePermission(path, body, prompt, label, where){
  if (permissionBusy || !await confirmAction(prompt)) return
  permissionBusy = true; permissionButtons(); $(where).textContent = '正在提交…'
  try { const r = await send(path,body,14000); toast(r.ok ? label : '未完成：' + reason(r)) }
  catch (e) { toast('未确认结果：' + e.message) }
  finally { permissionBusy = false; await loadPermissions() }
}
function grantD(){ const binding = PORTABLE_UI ? { account:STATE?.install?.botUid, owner:STATE?.install?.ownerUid } : {}; return changePermission('/api/autonomy/send/grant', binding, '授予 D 自主发送？仍受当天上限、时段和全局暂停限制。', 'D 已授权', '#adv-d-status') }
function revokeD(){ return changePermission('/api/autonomy/send/revoke', {}, '撤销 D 自主发送授权？', 'D 已撤销', '#adv-d-status') }

/* 保存原有事件记忆开关；不代替任何 QQ 同意，不写记忆库。 */
let eventMemorySettingBusy = false
async function loadSceneGrant(){
  const line = $('#scene-grant-state')
  if (!line) return
  try {
    const [setting, st] = await Promise.all([get('/api/install', 9000), get('/api/state', 9000)])
    const rt = st?.runtime || {}
    const label = { ready: '就绪', source_pending: '来源未就绪', not_authorized: '未授权', protected: '受保护', unavailable: '不可用', off: '未启用' }
    const saved = !setting?.ok ? '未知' : setting.installation?.eventMemory === false ? '关闭' : '开启'
    const unified = !setting?.ok ? '未知' : setting.installation?.operatorConsent === false ? '关闭' : '开启'
    const groupMemory = !setting?.ok ? '未知' : setting.installation?.groupMemory === false ? '关闭' : '开启'
    const box = $('#scene-operator-consent')
    if (box && setting?.ok) box.checked = setting.installation?.operatorConsent !== false
    const groupBox = $('#scene-group-memory')
    if (groupBox && setting?.ok) groupBox.checked = setting.installation?.groupMemory !== false
    line.textContent = '已保存：事件记忆 ' + saved + ' · 统一授权 ' + unified + ' · 群记忆 ' + groupMemory + ' · 当前运行态：情绪 ' + (label[rt.emotion] || rt.emotion || '未知')
      + ' · 海马体 ' + (label[rt.hippocampus] || rt.hippocampus || '未知')
      + ' · 事件记忆 ' + (label[rt.eventMemory] || rt.eventMemory || '未知')
  } catch (e) { line.textContent = '读取失败：' + e.message }
  if ($('#scene-gap-state')) loadSceneGap()
}
async function setEventMemoryEnabled(on){
  const line = $('#scene-grant-state')
  if (eventMemorySettingBusy) return
  if (!await confirmAction((on ? '开启' : '关闭') + '事件记忆？保存后重启机器人时生效。不会删除历史或改变原有同意。')) return
  eventMemorySettingBusy = true
  line.textContent = '正在保存…'
  try {
    const setting = await get('/api/install', 9000)
    if (!setting.ok) throw Error(reason(setting))
    const r = await send('/api/install/event-memory', { version: setting.version, enabled: on }, 12000)
    if (!r.ok) throw Error(reason(r))
    if ($('#kit-event-memory')) $('#kit-event-memory').checked = r.installation.eventMemory === true
    toast('已保存为' + (on ? '开启' : '关闭') + '，下次启动生效。')
    await loadSceneGrant()
  } catch (e) { line.textContent = '未保存：' + e.message }
  finally { eventMemorySettingBusy = false }
}
async function setOperatorConsent(on){
  const line = $('#scene-grant-state'), box = $('#scene-operator-consent')
  if (!await confirmAction((on ? '开启' : '关闭') + '统一授权？' + (on
    ? '\n\n开启后：情绪、海马体、你和所有联系人的私聊事件记忆都由你这一次授权覆盖；联系人发「撤回事件记忆同意」可单独退出。'
    : '\n\n关闭后不再自动授权，已有记录保留。'))) { if (box) box.checked = !on; return }
  line.textContent = '正在保存统一授权…'
  try {
    const setting = await get('/api/install', 9000)
    if (!setting.ok) throw Error(reason(setting))
    const r = await send('/api/install/operator-consent', { version: setting.version, enabled: on }, 12000)
    if (!r.ok) throw Error(reason(r))
    toast('统一授权已保存，重启机器人后生效。')
    await loadSceneGrant()
  } catch (e) { line.textContent = '未保存：' + e.message; if (box) box.checked = !on }
}
async function setGroupMemory(on){
  const line = $('#scene-grant-state'), box = $('#scene-group-memory')
  if (!await confirmAction((on ? '开启' : '关闭') + '群记忆？' + (on
    ? '\n\n只对已允许回复、未静音的群生效；群成员第一次说话时自动按 (群, 成员) 授权，成员发「撤回群记忆同意」可单独退出且永久生效。'
    : '\n\n关闭后不再自动授权群记忆，已有记录保留。'))) { if (box) box.checked = !on; return }
  line.textContent = '正在保存群记忆开关…'
  try {
    const setting = await get('/api/install', 9000)
    if (!setting.ok) throw Error(reason(setting))
    const r = await send('/api/install/group-memory', { version: setting.version, enabled: on }, 12000)
    if (!r.ok) throw Error(reason(r))
    toast('群记忆开关已保存，重启机器人后生效。')
    await loadSceneGrant()
  } catch (e) { line.textContent = '未保存：' + e.message; if (box) box.checked = !on }
}

async function loadSceneGap(){
  const out = $('#scene-gap-state')
  if (!out) return
  const button = $('[data-permission="resume-gap"]')
  try {
    const r = await get('/api/memory/gap', 9000)
    if (!r.ok) throw Error(reason(r))
    if (!r.memory) {
      out.textContent = '断档检查：事件记忆还没启动（未连接或未授权），暂时没有可检查的断档标记。'
      if (button) button.disabled = true
      return
    }
    if (r.memory.gap) {
      out.textContent = r.memory.allowed ? '断档检查：事件记忆处于保护状态；可单独确认恢复。'
        : '断档检查：当前没有有效的记忆同意；不会用恢复断档重新授权。'
      if (button) button.disabled = r.memory.allowed !== true
    } else {
      out.textContent = '断档检查：没有未处理的 gap（generation ' + (r.memory.generation ?? '—') + '）。'
      if (button) button.disabled = true
    }
  } catch (e) {
    out.textContent = '断档检查失败：' + String(e.message || e)
    if (button) button.disabled = true
  }
}
async function resumeSceneGap(){
  const out = $('#scene-gap-state'), button = $('[data-permission="resume-gap"]')
  if (!await confirmAction('手动恢复断档？\n\n会把上次不完整中断留下的 gap 清掉，之后事件记忆继续写入。')) return
  out.textContent = '正在恢复断档…'
  if (button) button.disabled = true
  try {
    const r = await send('/api/memory/gap/resume', {}, 20000)
    if (!r.ok) throw Error(reason(r))
    out.textContent = '已恢复断档：' + JSON.stringify(r.result || {})
    toast('断档已恢复')
    await loadSceneGrant()
  } catch (e) { out.textContent = '恢复失败：' + String(e.message || e) }
  await loadSceneGap()
}

/* P7/P8：NapCat 二维码与日志直接显示在 QQ 接入页。 */
async function refreshNapcat(){
  const st = $('#napcat-status'), box = $('#napcat-qr-box'), log = $('#napcat-log')
  if (!st) return
  st.textContent = '正在读取…'
  try {
    const [qr, lg] = await Promise.all([get('/api/napcat/qr'), get('/api/napcat/log?lines=200')])
    if (qr.image) {
      $('#napcat-qr').src = qr.image
      box.hidden = false
      $('#napcat-qr-tip').textContent = (qr.stale ? '这张二维码可能已过期，刷新前先重新登录一次。更新于 ' : '二维码更新于 ')
        + new Date(qr.mtime).toLocaleTimeString('zh-CN', { hour12: false })
    } else box.hidden = true
    const rows = lg.lines || []
    log.textContent = rows.length ? rows.join('\n') : (lg.msg || '暂无日志')
    st.textContent = (qr.ok ? '二维码可用' : (qr.msg || '无二维码')) + ' · ' + (lg.ok ? rows.length + ' 行日志' : (lg.msg || '无日志'))
  } catch (e) { st.textContent = '读取失败：' + e.message }
}

function chainScrollLabel(){ const b = $('#chain-log-scroll'); if (b) b.textContent = chainScrollPaused ? '继续滚动' : '暂停滚动' }
function scrollChainLogs(){ if (chainScrollPaused) return; for (const id of ['runtime-logs','legacy-logs']) { const b = $('#' + id); if (b) b.scrollTop = b.scrollHeight } }
function stopChainScroll(){ if (chainScrollTimer !== null) { clearInterval(chainScrollTimer); chainScrollTimer = null } }
function startChainScroll(){
  stopChainScroll()
  chainScrollPaused = false
  chainScrollLabel()
  scrollChainLogs()
  chainScrollTimer = setInterval(() => {
    if (activePane !== 'chain-logs' || chainScrollPaused) return
    Promise.resolve(pullLogs()).finally(scrollChainLogs)
  }, 5000)
}
function toggleChainScroll(){
  chainScrollPaused = !chainScrollPaused
  chainScrollLabel()
  if (!chainScrollPaused) scrollChainLogs()
}
function napcatScrollLabel(){ const b = $('#napcat-log-scroll'); if (b) b.textContent = napcatScrollPaused ? '继续滚动' : '暂停滚动' }
function scrollNapcatLog(){ if (napcatScrollPaused) return; const b = $('#napcat-log-page'); if (b) b.scrollTop = b.scrollHeight }
function stopNapcatScroll(){ if (napcatScrollTimer !== null) { clearInterval(napcatScrollTimer); napcatScrollTimer = null } }
function startNapcatScroll(){
  stopNapcatScroll()
  napcatScrollPaused = false
  napcatScrollLabel()
  refreshNapcatLog().finally(scrollNapcatLog)
  napcatScrollTimer = setInterval(() => {
    if (activePane !== 'napcat-log' || napcatScrollPaused) return
    refreshNapcatLog().finally(scrollNapcatLog)
  }, 5000)
}
function toggleNapcatScroll(){
  napcatScrollPaused = !napcatScrollPaused
  napcatScrollLabel()
  if (!napcatScrollPaused) scrollNapcatLog()
}
async function refreshNapcatLog(){
  const st = $('#napcat-log-state'), box = $('#napcat-log-page')
  if (!st || !box) return
  st.textContent = '正在读取…'
  try {
    const lg = await get('/api/napcat/log?lines=300')
    const rows = lg.lines || []
    box.textContent = rows.length ? rows.join('\n') : (lg.msg || '暂无日志')
    if (!napcatScrollPaused) box.scrollTop = box.scrollHeight
    st.textContent = lg.ok ? rows.length + ' 行 · ' + (lg.file || '') : ('读取失败：' + (lg.msg || '未知原因'))
  } catch (e) { st.textContent = '读取失败：' + e.message }
}

let installView = null, installPending, roleBusy = false
const roleKeys = ['name','description','background','voice','traits','examples','aliases']
const roleItems = (value, sep) => value.split(sep).map(s => s.trim()).filter(Boolean)
function showCard(card){
  for (const k of roleKeys) $('#rp-' + k).value = Array.isArray(card[k]) ? card[k].join(k === 'aliases' ? '，' : '\n') : (card[k] || '')
}
function currentCard(){
  const card = {}
  for (const k of roleKeys) {
    const v = $('#rp-' + k).value.trim()
    if (k === 'aliases') card[k] = roleItems(v, /[,，、]/u)
    else if (k === 'traits' || k === 'examples') card[k] = roleItems(v, /\r?\n/u)
    else if (v) card[k] = v
  }
  return card
}
function setupView(r, fillInputs = false){
  installView = r
  if (!r.installed) return
  const i = r.installation, select = $('#rp-list'), keep = select.value
  select.replaceChildren(...r.cards.map(c => new Option(c.name + (c.fullAtori ? '（原机完整版）' : c.tableFiles ? '（多文件）' : c.builtin ? '（内置）' : ''),c.id)),
    new Option('自定义（清空表单）','__custom__'))
  select.value = keep === '__custom__' ? '__custom__' : (r.cards.some(c => c.id === keep) ? keep : i.profile)
  const active = r.cards.find(c => c.id === i.profile)
  $('#rp-active').textContent = '当前配置：' + (active?.name || '未确认') + (active?.tableFiles ? ' · '+active.tableFiles+' 份人设稿' : '') + ' · 在启动时加载'
  const need = r.issues.length ? '启动前还需：' + r.issues.join('；') : '设置齐备；连接与登录以启动后的运行状态为准。'
  $('#kit-check').textContent = $('#setup-home-state').textContent = need
  $('#setup-fields').disabled = false
  setupQqProfiles(r.qq,fillInputs)
  if (fillInputs) {
    $('#kit-owner').value = i.ownerUid || ''
    $('#kit-private').value = i.privateScope || 'friends'
    $('#kit-event-memory').checked = i.eventMemory === true || (i.eventMemory === undefined && !!i.ownerUid && i.ownerMemory === true)
    $('#kit-memory').checked = i.ownerMemory === true
    $('#kit-memory').disabled = !$('#kit-event-memory').checked
  }
}
function readInstall(repopulate = false){
  return installPending ??= (async () => {
    try { const r = await get('/api/install'); if (!r.ok) throw Error(reason(r)); setupView(r, repopulate); return r }
    catch(e) { $('#setup-home-state').textContent = '未能读取配置，请到「QQ 接入」检查安装信息。'; $('#kit-message').textContent = '安装信息读取失败：' + e.message; $('#rp-save').textContent = '角色库读取失败。' }
  })().finally(() => { installPending = null })
}
async function readRoleFile(input){
  const file = input.files?.[0]
  if (!file) return
  if (!/\.(json|md|txt)$/iu.test(file.name) || file.size > 64000) return toast('仅支持不超过 64 KB 的 JSON、Markdown、TXT。')
  try {
    const text = await file.text()
    if (text.length > 16000) throw Error('角色卡文字超过 16000 字。')
    $('#rp-input').value = text; $('#rp-progress').textContent = '已读入文本。点击补全或仅导入。'
  } catch (e) { toast(e.message) }
  finally { input.value = '' }
}
async function roleDraft(fill){
  if (roleBusy) return
  const text = $('#rp-input').value.trim(), hint = fill ? $('#rp-search').value.trim() : ''
  if (!text) return toast('先写一段人设或导入角色卡。')
  if (hint && !await confirmAction('只把这个公开主题送到搜索引擎：' + hint + '。不会把整张角色卡送到搜索引擎。继续？')) return
  const status = $('#rp-progress'), submit = $('#rp-compose'), sources = $('#rp-sources')
  submit.disabled = roleBusy = true
  sources.replaceChildren(); status.textContent = fill ? '正在检查缺项并生成草稿…' : '正在导入…'
  try {
    const r = await send('/api/install/draft', { text, fill, searchHint: hint }, 55000)
    if (!r.ok) throw Error(reason(r))
    const d = r.draft
    showCard(d.card); $('#rp-save').textContent = ''
    const label = { snippets:'已用公开搜索摘要，未读全文',unavailable:'搜索未拿到可用摘要，补全仅为虚构草稿',skipped:'未检索' }
    status.textContent = (d.issue ? d.issue.msg : d.filled.length ? '已补全 ' + d.filled.length + ' 个字段，请核对草稿。' : '已导入，没有改写已有内容。') + ' · ' + (label[d.research.status] || '未确认来源')
    sources.replaceChildren(...d.research.rows.map(row => {
      const li = el('li'), a = el('a',row.title,'tertiary'); a.href = row.url; a.target = '_blank'; a.rel = 'noopener noreferrer'
      li.append(a,document.createTextNode(' · ' + row.snippet)); return li
    }))
  } catch(e) { status.textContent = '没有改动草稿：' + e.message }
  finally { submit.disabled = roleBusy = false }
}
let folderDraft = []
// P23：一键清空输入 + 草稿 + 状态，方便连续试不同人设。
function clearRoleInputs(){
  for (const id of ['rp-input','rp-search','rp-name','rp-aliases','rp-description','rp-background','rp-traits','rp-voice','rp-examples']) {
    const node = $('#' + id); if (node) node.value = ''
  }
  const file = $('#rp-file'); if (file) file.value = ''
  const progress = $('#rp-progress'); if (progress) progress.textContent = '已清空输入。'
  const sources = $('#rp-sources'); if (sources) sources.replaceChildren()
  const saved = $('#rp-save'); if (saved) saved.textContent = ''
  toast('已清空')
}
function clearRoleFolder(){
  folderDraft = []; $('#rp-table-dir').value=''; $('#rp-table-plan').value=''
  $('#rp-table-status').textContent='未选择人设目录。'
}
async function readRoleFolder(input){
  const files=[...input.files], msg=$('#rp-table-status'), docs=files.filter(f=>/\.md$/iu.test(f.name) && f.webkitRelativePath.split('/').length<=2)
  if (!docs.length || docs.length>64 || docs.some(f=>f.size>32000) || docs.reduce((sum,f)=>sum+f.size,0)>256000) {
    msg.textContent='目录需要 1–64 个顶层 Markdown，每个不超过 32 KB，合计不超过 256 KB。'; folderDraft=[];return
  }
  try {
    const planFile=files.find(f=>f.name==='角色方案.json' && f.webkitRelativePath.split('/').length<=2)
    if (planFile && planFile.size>90000) throw Error('角色方案过大。')
    folderDraft=await Promise.all(docs.map(async f=>({name:f.name,text:await f.text()})))
    const core=docs.find(f=>/^00[-_.]/u.test(f.name))?.name || docs[0].name
    const fallback={schema:'qq-role-table-v1',core:[core],ownerOnly:[],rules:[],maxExtra:2,modules:{}}
    $('#rp-table-plan').value=planFile ? await planFile.text() : JSON.stringify(fallback,null,2)
    msg.textContent='已集齐 '+docs.length+' 份；未被规则或模块引用的文件仅保存在角色库，不自动进提示词。'
  } catch(e) {folderDraft=[];msg.textContent='无法读取目录：'+e.message}
}
async function previewRole(useSaved = false){
  const b = $('#rp-try'), out = $('#rp-reply'), card = currentCard(), text = $('#rp-sample').value.trim(), profileId = useSaved && $('#rp-list').value !== '__custom__' ? $('#rp-list').value : undefined
  if ((!profileId && (!card.name || !card.description)) || !text || b.disabled) return toast('先填写角色名、简介及试写文本。')
  b.disabled = true; out.textContent = '正在试写…'
  try { const r = await send('/api/install/preview',{card,text,profileId},38000); out.textContent = r.ok ? r.sample : '试写未完成：' + reason(r) }
  catch (e) { out.textContent = '试写未完成：' + e.message }
  finally { b.disabled = false }
}
async function readSelectedRole(){
  const id = $('#rp-list').value
  if (!id) return
  if (id === '__custom__') return toast('当前是自定义草稿，先点「仅保存到角色库」再查看。')
  try { const r = await get('/api/install/profile?id=' + encodeURIComponent(id)); if (!r.ok) throw Error(reason(r)); showCard(r.card); $('#rp-save').textContent = r.tableFiles ? '当前查看的方案含 '+r.tableFiles+' 份。点「按已保存的所选方案试写」查看实际公有核心，不会启用。' : '已读入角色草稿，未启用。' }
  catch (e) { $('#rp-save').textContent = e.message }
}
async function saveRole(activate){
  if (!installView?.installed) return false
  const msg = $('#rp-save'), card = currentCard()
  if (!card.name || !card.description) { msg.textContent = '至少需要角色名和简介。'; reportUi(activate?'apply':'save','failure',msg.textContent); return false }
  if (activate && !await confirmAction('保存这张角色卡并设为当前角色？\n\n注意：每个角色使用独立的数据目录。切换后，旧角色的记忆、事件和授权都不会带过来，需要重新授权；也不会启动机器人。')) return false
  try {
    let table
    if (folderDraft.length) {
      let manifest
      try { manifest=JSON.parse($('#rp-table-plan').value) } catch { reportUi(activate?'apply':'save','failure','角色方案 JSON 无法解析。'); throw Error('角色方案 JSON 无法解析。') }
      table={manifest,files:folderDraft}
    }
    const r=await send('/api/install/save',{card,activate,table,version:installView.version},11500)
    if (!r.ok) throw Error(reason(r))
    if (activate) setupView(r); else await readInstall()
    await loadCfg(true)
    const count = r.tableFiles || (activate && table ? folderDraft.length : 0)
    const extra = count ? ' 已保存 '+count+' 份人设表。' : ''
    msg.textContent = (activate ? '已设为当前角色；下次启动时使用。' : '角色已入库，未切换。') + extra + (r.unused?.length ? ' 暂未引用：'+r.unused.join('、') : '')
    if (table) clearRoleFolder()
    return true
  } catch (e) { msg.textContent = '未保存：' + e.message; return false }
}
function rolePick(value){
  if (value === '__custom__') roleCustom()
}
async function roleCustom(){
  const fields = ['rp-input','rp-search','rp-name','rp-aliases','rp-description','rp-background','rp-traits','rp-voice','rp-examples']
  const has = fields.some(id => String($('#' + id)?.value || '').trim()) || folderDraft.length > 0
  const select = $('#rp-list'), msg = $('#rp-save')
  if (!has) {
    clearRoleInputs(); clearRoleFolder()
    select.value = '__custom__'
    msg.textContent = '已切到自定义：可以开始写了。'
    return
  }
  const save = await confirmAction('当前页面已经填了内容。\n\n先保存到角色库再清空？', { accept:'先保存，再清空', cancel:'不保存，直接清空' })
  if (save === null) { select.value = installView?.installation?.profile || ''; return }
  if (save) {
    const ok = await saveRole(false)
    if (!ok) { select.value = installView?.installation?.profile || ''; return }
  }
  clearRoleInputs(); clearRoleFolder()
  select.value = '__custom__'
  msg.textContent = '已清空；可以写新的自定义角色。'
}
async function applySelectedRole(){
  const id = $('#rp-list').value, msg = $('#rp-save')
  if (id === '__custom__') return reportUi('apply','failure','自定义草稿要先保存到角色库，才能设为当前角色。')
  const version = installView?.version
  if (!id || !installView?.installed || !await confirmAction('把所选资料设为当前角色？\n\n注意：角色数据目录会跟着切换，旧角色的记忆、事件和授权不会带过来，需要重新授权；不会启动机器人。')) return
  try {
    const r = await send('/api/install/activate', { id, version }, 11500)
    if (!r.ok) throw Error(reason(r)); setupView(r); await loadCfg(true); msg.textContent = '已选择，下次启动生效。'
  } catch (e) { msg.textContent = '未切换：' + e.message }
}
let qqEditId = '', qqRunBusy = false, qqSaveBusy = false, qqDraft = null, qqPoll = null
const qqCurrent = () => installView?.qq?.profiles.find(p => p.id === installView.qq.activeId)
const qqModeName = row => row?.kind === 'official' ? 'QQ 官方 · 出站 WebSocket' : row?.launcher === 'snowluma' ? (/snowluma/i.test(row.label) ? '本机直连' : 'SnowLuma · 本机直连') : 'OneBot · ' + (row?.direction === 'reverse' ? '本机反向' : '正向')
const qqApi = '/api/install/qq/'
let deskBusy=false,deskChecked=0,napPending=false,napContext=''
async function checkDesktop(force=false){
  if(deskBusy || (!force && Date.now()-deskChecked<90000))return
  const box=$('#desktop-check'),button=$('#desk-again')
  deskBusy=true;button.disabled=true;button.textContent='检查中…'
  try{
    const r=await send(qqApi+'health',{},18500)
    if(!r.ok || !r.report)throw Error()
    const {state,summary,version,detail}=r.report
    box.dataset.state=state
    $('#desk-summary').textContent=summary
    $('#desk-detail').textContent=(version?'QQ '+version+' · ':'')+detail
    $('#desk-official').hidden=state==='verified'||state==='unknown'
    if(state!=='verified')$('#desk-info').open=true
  }catch{
    box.dataset.state='error';$('#desk-summary').textContent='未完成检查，请重试'
    $('#desk-detail').textContent='检查超时或控制台已重启，不影响已连接的服务。';$('#desk-official').hidden=true
  }finally{deskChecked=Date.now();deskBusy=false;button.disabled=false;button.textContent='重新检查'}
}
function refreshDeskContext(){
  const view=installView?.qq, p=qqCurrent(), edited=$('#qq-launcher').value, snowEdit=$('#qq-kind').value==='onebot' && edited==='snowluma'
  const context=String(installView?.version)+':'+p?.id
  if(context!==napContext){napContext=context;$('#nap-test-note').textContent=''}
  const notes=[]
  if(view?.launcher?.protectedMode && !snowEdit)notes.push('此 NapCat 仅连接独立服务，不运行旧启动脚本。')
  if(view?.snowManaged && !snowEdit && p?.launcher!=='snowluma')notes.push('SnowLuma 仍在运行。换用其他服务前，可在 SnowLuma 卡片停止它。')
  if(STATE?.running && STATE?.install?.connection?.id && STATE.install.connection.id!==p?.id)notes.push('当前机器人仍使用上一个接入。停止连接并重新启动后才切换。')
  $('#desk-switch').textContent=notes.join(' ');$('#desk-switch').hidden=!notes.length
  $('#desk-nap').hidden=p?.launcher!=='napcat'||p?.direction!=='forward'||snowEdit||$('#qq-saved').value!==p?.id||qqEditId!==p?.id
  $('#nap-test').disabled=napPending||qqRunBusy
}
async function testNapService(){
  if(napPending||qqRunBusy)return
  const out=$('#nap-test-note'),p=qqCurrent(),context=napContext
  napPending=true;$('#nap-test').disabled=true;out.textContent='正在核验已保存的地址和账号…'
  try{
    const r=await send(qqApi+'nap-check',{id:p.id,version:installView.version},8000)
    if(context===napContext)out.textContent=r.ok?'已确认 NapCat · QQ 尾号 '+r.suffix:reason(r)
  }catch{if(context===napContext)out.textContent='暂时无法连接，请稍后再试。'}
  finally{napPending=false;refreshDeskContext()}
}
function setupQqProfiles(registry, reset = false){
  if (!registry) return
  const select = $('#qq-saved'), before = select.value, active = qqCurrent()
  select.replaceChildren(...registry.profiles.map(p=>new Option(p.label+' · '+qqModeName(p)+(p.id===registry.activeId?'（当前）':''),p.id)))
  select.value = !reset && registry.profiles.some(p=>p.id===before) ? before : registry.activeId
  $('#qq-editor').disabled=false
  $('#qq-onebot-settings').hidden=active?.kind !== 'onebot'
  $('#qq-official-sessions').hidden=active?.kind !== 'official'
  $('#qq-current').textContent=active ? '当前接入：'+active.label+' · '+qqModeName(active) : '未选择接入'
  $('#napcat-panel').hidden=active?.launcher!=='napcat'
  if(!$('#tab-kit').hidden)void checkDesktop()
  if(CFG_VIEW) showGateway(CFG_VIEW)
  if (reset || !$('#qq-label').value.trim() && !qqDraft) loadQqEditor()
  renderQqRuntime()
}
function loadQqEditor(){
  const p = installView?.qq?.profiles.find(row=>row.id===$('#qq-saved').value)
  if (!p) return
  if (qqDraft) { toast('先保存或取消扫码。'); $('#qq-saved').value=qqEditId || installView.qq.activeId; return }
  initQqEditor(p)
}
// The account ticket holds only an opaque reference. The trusted directory's
// OneBot token never needs to enter this page.
let snowTicket='', snowEpoch=0, snowTimer, snowManaged=false, snowBusy=false
const snowPath=()=>$('#snow-dir').value.trim()
const snowNote=t=>{ $('#snow-note').textContent=t }
function snowForget(){
  if(snowTicket)$('#qq-token').placeholder='重新识别或填写令牌'
  snowTicket=''; $('#snow-list').replaceChildren();$('#snow-list').hidden=true
}
function snowCancel(){clearTimeout(snowTimer);snowEpoch++;snowForget();snowBusy=false}
function snowShow(info={}){
  const path=snowPath(), panel=$('#snow-panel'), visible=!!path
  snowManaged=!!info.managed
  $('#snow-pass-box').hidden=!info.fresh||snowManaged
  if($('#snow-pass-box').hidden)$('#snow-pass').value=''
  $('#snow-start').hidden=snowManaged
  $('#snow-start').disabled=!visible||snowBusy||!!info.other
  $('#snow-stop').hidden=!snowManaged
  $('#snow-stop').disabled=snowBusy
  $('#snow-qq').disabled=!visible||snowBusy
  $('#snow-watch').disabled=!visible||snowBusy
  $('#snow-browse').disabled=snowBusy
  $('#snow-dir').readOnly=snowBusy
  const target=info.panel || (!snowManaged && info.defaultPanel) || ''
  panel.hidden=!target
  if(target)panel.href=target;else panel.removeAttribute('href')
  panel.textContent=snowManaged?'打开接入面板 ↗':'打开本机面板 ↗'
  $('#snow-badge').textContent=snowManaged?(info.panel?'管理页已就绪':'进程已启动'):(info.path?'已识别 2.4.2':'选择安装位置')
}
function snowMirror(){
  $('#qq-launcher-path').value=snowPath()
  $('#qq-launcher-path').dispatchEvent(new Event('input',{bubbles:true}))
}
async function snowRequest(action,extra={}){
  const r=await send(qqApi+'snow-desk/'+action,{path:snowPath(),version:installView?.version,...extra},action==='qq'?17000:15500)
  if(!r.ok)throw Error(reason(r));return r
}
async function snowInspect(recover=false){
  const rev=snowEpoch
  if(!snowPath()&&!recover)return
  try{
    const r=await snowRequest('info')
    if(rev!==snowEpoch || $('#snow-card').hidden || snowBusy || !r.path)return
    if(!snowPath()&&recover){$('#snow-dir').value=r.path;snowMirror()}
    snowShow(r)
    snowNote(r.failed || (r.managed?'可打开桌面 QQ，完成登录后在接入面板选择对应账号。':r.other?'已有另一份 SnowLuma 正在运行，请先回到原目录停止。':r.fresh?'首次使用，请设置 SnowLuma 管理密码。它不是 QQ 密码。':'可直接启动；若已自行启动，请点「识别账号」。'))
  }catch(e){if(rev===snowEpoch&&!snowBusy)snowNote(e.message)}
}
function snowInit(p){
  snowCancel();$('#snow-dir').value=p.launcher==='snowluma'?p.launcherPath||'':'';$('#snow-pass').value=''
  $('#snow-advanced').open=false
  snowShow();snowNote('选择已解压的 SnowLuma 文件夹，下一步可在这里启动。')
  if(p.launcher==='snowluma')queueMicrotask(()=>snowInspect(!p.id))
}
function snowPathChanged(){
  snowCancel();snowMirror();$('#snow-pass').value='';snowShow();snowNote('选择含 launcher.bat 的安装目录。')
  snowTimer=setTimeout(()=>snowInspect(),450)
}
async function snowBrowse(){
  if(snowBusy)return
  const rev=snowEpoch, btn=$('#snow-browse');btn.disabled=true
  try{
    const r=await send(qqApi+'pick-folder',{kind:'snowluma'},95000)
    if(rev!==snowEpoch)return
    if(!r.ok)throw Error(reason(r))
    if(r.path){$('#snow-dir').value=r.path;snowPathChanged();clearTimeout(snowTimer);await snowInspect()}
  }catch(e){if(rev===snowEpoch)snowNote(e.message)}finally{if(rev===snowEpoch)btn.disabled=false}
}
function snowUse(row){
  const pinned=$('#qq-expected-bot').value.trim()
  if(pinned && pinned!==row.account)return snowNote('账号与固定 QQ 不符，请重新选择。')
  $('#qq-expected-bot').value=row.account;$('#qq-ws-url').value=row.url;$('#qq-token').value=''
  $('#qq-token').placeholder=row.saved?'同一地址留空保留':'已从本机读取，保存时写入';snowTicket=row.saved?'':row.id
  $('#qq-label').dispatchEvent(new Event('input',{bubbles:true}))
  $('#snow-list').hidden=true;$('#snow-list').replaceChildren()
  $('#snow-badge').textContent='账号已核验'
  const unchanged=row.saved&&qqCurrent()?.id===qqEditId&&$('#qq-label').value.trim()===qqCurrent()?.label
  snowNote('已确认 QQ '+row.account+'。'+(unchanged?'接入配置未变，无需重新保存。':'点击下方「保存并设为当前」即可。'))
}
function snowWait(){
  const rev=snowEpoch, until=Date.now()+180000
  clearTimeout(snowTimer)
  async function tick(){
    if(rev!==snowEpoch||$('#snow-card').hidden||qqSaveBusy)return
    if(Date.now()>until){snowNote('已暂停等候，登录后点「识别账号」即可继续。');return}
    try{
      const r=await snowRequest('poll',{editId:qqEditId,expected:$('#qq-expected-bot').value.trim()})
      if(rev!==snowEpoch||qqSaveBusy)return
      snowShow(r)
      if(r.failed)return snowNote(r.failed)
      if(r.found?.length===1)return snowUse(r.found[0])
      if(r.found?.length){
        const box=$('#snow-list');box.hidden=false;box.replaceChildren()
        snowNote('发现多个在线账号，请选择作为机器人的 QQ。')
        for(const row of r.found){const b=el('button','QQ '+row.account,'ghost');b.type='button';b.onclick=()=>snowUse(row);box.append(b)}
        return
      }
      snowNote((r.hint||'正在等候账号。')+' 登录后会自动识别。')
      snowTimer=setTimeout(tick,4500)
    }catch(e){if(rev===snowEpoch)snowNote(e.message)}
  }
  tick()
}
async function snowAct(action){
  if(snowBusy||!snowPath()||qqSaveBusy)return
  const path=snowPath(), rev=snowEpoch
  if(action==='start'){
    if(!$('#snow-pass-box').hidden&&!$('#snow-pass').value)return $('#snow-pass').focus()
    if(!await confirmAction('启动这份已安装的 SnowLuma，并识别该目录的本机 OneBot 账号？\n'+path+'\n请确认来源可信并已阅读其许可与隐私说明。不会代签协议或授予回复权限。'))return
  }
  if(action==='watch' && !snowManaged && !await confirmAction('只检查这个目录的本机 OneBot 服务，不启动程序。\n'+path))return
  if(action==='stop' && !await confirmAction('停止本控制台启动的 SnowLuma？会断开使用它的连接，不关闭桌面 QQ。'))return
  if(rev!==snowEpoch||path!==snowPath())return
  snowCancel();const active=snowEpoch;snowBusy=true
  const secret=action==='start'?$('#snow-pass').value:''
  const panel=$('#snow-panel'), previous={managed:snowManaged,panel:panel.hidden?'':panel.href,fresh:!$('#snow-pass-box').hidden}
  snowShow(previous);snowNote(action==='start'?'正在检查安装并启动…':action==='stop'?'正在停止…':action==='qq'?'正在打开桌面 QQ…':'正在识别…')
  try{
    const r=await snowRequest(action,{confirmed:true,...(secret?{password:secret}:{})})
    if(active!==snowEpoch)return
    snowBusy=false;$('#snow-pass').value='';snowShow(r)
    if(installView?.qq){installView.qq.snowManaged=!!r.managed;refreshDeskContext()}
    if(action==='stop'){snowNote('已停止 SnowLuma，未关闭 QQ。');await snowInspect();return}
    if(action==='qq'&&!r.managed){snowNote('请在腾讯窗口完成登录，已有服务可点「识别账号」。');return}
    snowNote('请在桌面 QQ 登录，然后从接入面板选择账号。');snowWait()
  }catch(e){
    if(active!==snowEpoch)return
    if(action==='qq')void checkDesktop(true)
    snowBusy=false;$('#snow-pass').value='';await snowInspect();if(active===snowEpoch)snowNote(e.message)
  }
}
function snowAdvanced(){
  const compact=!$('#snow-card').hidden&&!$('#snow-advanced').open
  for(const id of ['qq-expected-bot','qq-ws-url','qq-token'])$('#'+id).closest('label.field').hidden=compact || (id!=='qq-expected-bot'&&$('#qq-direction').value!=='forward')
}
$('#snow-panel')?.addEventListener('click',event=>{
  const panel=event.currentTarget
  if(!panel.hasAttribute('href') || event.metaKey || event.ctrlKey || event.shiftKey)return
  event.preventDefault()
  window.open(panel.href,'_blank','popup,width=1000,height=760,noopener,noreferrer')
})
$('#snow-dir')?.addEventListener('input',snowPathChanged)
$('#snow-advanced')?.addEventListener('toggle',snowAdvanced)
for(const id of ['qq-expected-bot','qq-ws-url','qq-token'])$('#'+id)?.addEventListener('input',()=>{
  if(!$('#snow-card').hidden){snowCancel();$('#snow-badge').textContent='手动接入';snowNote('已切换为手动设置，保存前可先测试连接。')}
})

let snowRevision = 0
function resetSnowCheck(){
  snowRevision++
  $('#snow-result').textContent=''
  $('#snow-check').disabled=false
}
function snowFields(){
  return {id:qqEditId || undefined, kind:'onebot',launcherPath:snowPath(),label:$('#qq-label').value.trim(),launcher:'snowluma', direction:'forward',
    expectedBot:$('#qq-expected-bot').value.trim(),wsUrl:$('#qq-ws-url').value.trim(),token:$('#qq-token').value.trim()}
}
async function importSnowFile(input){
  const file=input.files?.[0]; input.value=''
  if (!file || qqSaveBusy) return
  resetSnowCheck()
  const revision=snowRevision, out=$('#snow-result')
  try {
    const match=/^onebot(?:_([1-9]\d{4,19}))?\.json$/i.exec(file.name)
    if (!match || file.size>1048576) throw Error('请选择 SnowLuma 的 config 目录内的 onebot_账号.json 或 onebot.json。')
    let doc
    try { doc=JSON.parse((await file.text()).replace(/^\uFEFF/,'')) } catch { throw Error('配置文件不是有效的 JSON。') }
    if (revision!==snowRevision) return
    const servers=doc?.networks?.wsServers
    const rows=Array.isArray(servers)?servers.filter(x=>x && x.enabled!==false && (x.role??'Universal')==='Universal'):[]
    if (!rows.length) throw Error('没有启用的通用 WS 服务。请在 SnowLuma 开启 Universal，或手动填写。')
    if (rows.length>1) throw Error('有多个通用 WS 服务，请在下方手动填写要用的地址和令牌。')
    const {host,port,path='/',accessToken='',messageFormat='array'}=rows[0]
    if (!['localhost','127.0.0.1','0.0.0.0','::1','::','[::1]'].includes(host) || !Number.isInteger(port) || port<1 || port>65535 || typeof path!=='string' || !/^\/(?!\/)[^?#\\\s\p{Cc}]*$/u.test(path)) throw Error('请确认 WS 服务使用本机地址、合法端口与路径。')
    if (messageFormat!=='array') throw Error('请先在 SnowLuma 将消息格式设为 array，再重新导入。')
    if (typeof accessToken!=='string' || !/^[\x21-\x7e]{1,300}$/.test(accessToken)) throw Error('未读到有效的访问令牌，请在 SnowLuma 确认后手动填写。')
    const local=host.includes(':')?'[::1]':'127.0.0.1'
    const address=new URL('ws://'+local+':'+port+path)
    if (address.hostname!==local || address.pathname!==path) throw Error('路径需要手动确认，请核对后填写。')
    const pinned=$('#qq-expected-bot').value.trim()
    if (pinned && match[1] && pinned!==match[1]) throw Error('文件账号和已填写的 QQ 不同，请新增接入或先核对固定账号。')
    $('#qq-ws-url').value=address.href; $('#qq-token').value=accessToken
    if (match[1]) $('#qq-expected-bot').value=match[1]
    $('#qq-token').dispatchEvent(new Event('input',{bubbles:true}))
    out.textContent='已填入本机连接信息，尚未保存。可先测试连接。'
  }catch(e){ if(revision===snowRevision) out.textContent='未导入：'+e.message }
}
async function checkSnowConnection(){
  if (!installView?.qq || qqSaveBusy || qqDraft) return
  const revision=++snowRevision, out=$('#snow-result'), b=$('#snow-check')
  b.disabled=true; out.textContent='正在核对协议端和登录账号…'
  try {
    const r=await send(qqApi+'snow-check',{version:installView.version,profile:snowFields(),snowTicket},7500)
    if(revision!==snowRevision) return
    if(!r.ok) throw Error(reason(r))
    out.textContent='已确认 SnowLuma · QQ 尾号 '+r.suffix+'。测试不会启动机器人。'
  }catch(e){ if(revision===snowRevision) out.textContent='未通过：'+e.message }
  finally{ if(revision===snowRevision)b.disabled=false }
}
$('#qq-editor')?.addEventListener('input',resetSnowCheck)

function initQqEditor(p){
  resetSnowCheck()
  qqEditId = p.id || ''
  $('#qq-label').value=p.label || ''
  $('#qq-kind').value=p.kind || 'onebot'; $('#qq-kind').disabled=!!p.id
  $('#qq-app-id').value=p.appId || ''; $('#qq-secret').value=''
  $('#qq-secret').placeholder=p.kind==='official' && p.configured?'同一 AppID 留空保留':'填写腾讯提供的密钥'
  $('#qq-direction').value=p.direction || 'forward'
  $('#qq-ws-url').value=p.direction==='forward' ? p.url || 'ws://127.0.0.1:3001' : 'ws://127.0.0.1:3001'
  $('#qq-port').value=p.port || 3212
  $('#qq-token').value=''; $('#qq-token').placeholder=p.direction==='forward' && p.configured?'同一地址留空保留':'本机无令牌时可留空'
  $('#qq-expected-bot').value=p.expectedBot || ''
  $('#qq-launcher').value=p.launcher || 'napcat'; $('#qq-launcher-path').value=p.launcherPath || ''
  snowInit(p)
  $('#qq-edit-result').textContent=p.id?'正在查看已保存的接入；修改后需保存。':'新配置；保存不会直接登录或启动进程。'
  renderQqEditor()
}
function newQqProfile(kind){
  if (!installView?.qq || qqDraft) return toast('先读取配置，并处理当前扫码。')
  if (kind==='snowluma') return initQqEditor({kind:'onebot',launcher:'snowluma',direction:'forward',label:'我的 SnowLuma'})
  initQqEditor({kind,label:kind==='official'?'QQ 官方机器人':'OneBot 登录器'})
  $('#qq-label').focus()
}
function renderQqEditor(){
  const official=$('#qq-kind').value==='official', forward=$('#qq-direction').value==='forward'||$('#qq-launcher').value==='snowluma', external=['external','snowluma'].includes($('#qq-launcher').value)
  const snow=!official && $('#qq-launcher').value==='snowluma'
  $('#snow-card').hidden=!snow
  refreshDeskContext()
  $('#qq-find-launcher').hidden=snow
  $('#qq-found').hidden=snow
  $('#qq-launcher option[value=snowluma]').hidden=!snow
  $('#qq-launcher option[value=snowluma]').disabled=!snow
  for(const id of ['qq-kind','qq-direction','qq-launcher']) $('#'+id).closest('label.field').hidden=snow
  if(snow)$('#qq-direction').value='forward'
  $('#qq-official-fields').hidden=!official; $('#qq-onebot-fields').hidden=official
  $('#qq-forward-url').hidden=!forward; $('#qq-forward-token').hidden=!forward; $('#qq-reverse-port').hidden=forward
  snowAdvanced()
  $('#qq-launcher-dir').hidden=external; $('#qq-pick').hidden=external
  $('#qq-qr-start').disabled=!!qqDraft
  $('#qq-select').disabled=!installView?.qq || $('#qq-saved').value===installView.qq.activeId || !!qqDraft
}
function renderQqRuntime(){
  const active=qqCurrent(); if (!active) return
  const r=STATE, bound=r?.install?.connection?.id===active.id
  const hints={ snowluma_waiting:'正在等待 SnowLuma，请检查登录、WS 端口和令牌',waiting_peer:'正在本机监听：等待 OneBot 协议端回连',forward_waiting_login:'正在等待 OneBot 登录，会自动再核验',verifying:'正在核验账号或凭据',
    identity_verified:'已收到认证连接，正在加载原会话体系',connecting:'正在连接腾讯网关', reconnecting:'正在恢复连接',blocked:'连接被阻止，请看原因',
    stopped:'已停止',online:'账号已核验，连接在线' }
  const faults={ identity_mismatch:'连来的是另一账号或账号核验失败',token_refused:'反向令牌不一致',identity_timeout:'协议端未返回账号核验结果',
    reverse_port_busy:'反向端口被占用；停止接入后换一个端口',reverse_boot_failed:'检查本机端口、协议端身份及绑定账号',
    forward_identity_or_config_invalid:'登录账号与当前绑定或本机配置不符',
    official_connect_failed:'检查 AppID / AppSecret、IP 白名单、事件权限及网络',official_gateway_disconnected:'官方网关已断开',official_identity_or_policy_invalid:'官方身份或授权文件无法核验' }
  let message=bound && r?.connected===true ? '账号已核验：'+(r.account?.name || r.account?.uid || '') :
    r?.running && !bound ? '接入正在启动或尚未返回状态' : bound ? hints[r.connectionState] || '尚未核验账号' : '未启动所选接入'
  if (bound && r.lastError) message += ' · '+(faults[r.lastError] || (active.launcher==='snowluma' && r.connectionState==='blocked' ? '请确认端口属于 SnowLuma，固定 QQ 与登录账号一致' : '接入有待检查'))
  $('#qq-connect-state').textContent=message
  $('#qq-start').disabled=qqRunBusy || !!qqDraft || r?.running===true || !!installView.issues?.length
  $('#qq-stop').disabled=qqRunBusy || r?.running===false || !r
  const isLauncher=active.kind==='onebot' && !['external','snowluma'].includes(active.launcher)
  if (isLauncher && installView.qq.launcher?.running && !(bound && r?.connected===true)) $('#qq-connect-state').textContent += ' · 登录器已启动，等待登录完成'
  refreshDeskContext()
  $('#qq-launch').hidden=!isLauncher || !!installView.qq.launcher?.protectedMode; $('#qq-launch').disabled=qqRunBusy || !!qqDraft || (bound && r?.connected===true) || !installView.qq.launcher?.available
  $('#qq-reveal').hidden=!(active.kind==='onebot'&&active.direction==='reverse')
}
async function saveQqConnection(activate){
  if (!installView?.qq || qqSaveBusy) return
  if (qqDraft && qqDraft.state!=='bound') return toast('扫码还未完成。')
  const msg=$('#qq-edit-result'), kind=$('#qq-kind').value
  const base={id:qqEditId || undefined,label:$('#qq-label').value.trim(),kind}
  const profile=kind==='official' ? {...base,appId:$('#qq-app-id').value.trim(),appSecret:$('#qq-secret').value.trim()} :
    {...base,direction:$('#qq-direction').value,wsUrl:$('#qq-ws-url').value.trim(),token:$('#qq-token').value.trim(),port:Number($('#qq-port').value),
     expectedBot:$('#qq-expected-bot').value.trim(),launcher:$('#qq-launcher').value,launcherPath:$('#qq-launcher-path').value.trim()}
  if(profile.launcher==='snowluma' && snowBusy)return toast('请等当前启动操作结束。')
  if(profile.launcher==='snowluma' && !snowTicket && !profile.token && !qqEditId && !$('#snow-advanced').open)return snowNote('请先识别账号，或展开手动接入填写地址。')
  resetSnowCheck()
  qqSaveBusy=true; msg.textContent='正在保存接入配置…'
  try {
    const r=await send(qqApi+'save',{version:installView.version,profile,activate,snowTicket:profile.launcher==='snowluma'?snowTicket:undefined,enrollment:qqDraft?.enrollment},10000)
    if (!r.ok) throw Error(reason(r))
    clearQqQrView(); setupView(r,true)
    $('#qq-saved').value=r.applied; loadQqEditor(); $('#qq-edit-result').textContent=r.needsRestart?'已保存，重启机器人后生效。':activate?'已设为当前；还没有启动。':'已保存；不会改变当前接入。'
  } catch(e) { msg.textContent='未保存：'+e.message }
  finally { qqSaveBusy=false }
}
async function chooseQqConnection(){
  if (!installView?.qq || qqSaveBusy || qqDraft) return
  const id=$('#qq-saved').value, msg=$('#qq-edit-result')
  qqSaveBusy=true
  try {
    const r=await send(qqApi+'select',{version:installView.version,id},10000)
    if (!r.ok) throw Error(reason(r))
    $('#qq-reverse-detail').hidden=true; $('#qq-reverse-detail').textContent=''
    $('#qq-session-list').replaceChildren(); setupView(r,true); msg.textContent=r.needsRestart?'已切换，重启机器人后生效。':'已切换选择，未启动。'; refresh()
  } catch(e) { msg.textContent='没有切换：'+e.message }
  finally { qqSaveBusy=false }
}
async function detectQqLauncher(){
  const box=$('#qq-found'); box.textContent='正在检查常见安装目录…'
  try {
    const r=await get(qqApi+'detect'); if(!r.ok)throw Error(reason(r))
    box.replaceChildren()
    for (const p of r.launchers) {
      const b=el('button','添加 '+(p.kind==='napcat'?'NapCat':'LLOneBot')+' · '+p.entry,'ghost'); b.type='button'; b.title=p.path
      b.onclick=()=>initQqEditor({kind:'onebot',label:p.kind==='napcat'?'本机 NapCat':'本机 LLOneBot',launcher:p.kind,launcherPath:p.path,direction:'forward',url:'ws://127.0.0.1:3001'})
      box.append(b)
    }
    if (!r.launchers.length) box.textContent='未在常见位置找到。可以浏览或填写安装目录。'
  } catch(e) { box.textContent='未能检查：'+e.message }
}
async function pickQqFolder(){
  const b=$('#qq-pick'); b.disabled=true
  try { const r=await send(qqApi+'pick-folder',{},95000); if(!r.ok)throw Error(reason(r)); if(r.path)$('#qq-launcher-path').value=r.path }
  catch(e) { toast(e.message) } finally { b.disabled=false }
}
async function launchQqClient(){
  const p=qqCurrent(), msg=$('#qq-run-result')
  if (!p || qqRunBusy || !await confirmAction('启动你确认的本机登录器？不提权，也不会强关其他 QQ。\n'+p.launcherPath)) return
  qqRunBusy=true; renderQqRuntime(); msg.textContent='正在核验桌面环境…'
  try {
    const since=Date.now()-5000
    const r=await send(qqApi+'launch',{id:p.id,version:installView.version,confirmed:true},30000)
    if (!r.ok) throw Error(reason(r))
    if (r.status && qqCurrent()?.id===p.id) installView.qq.launcher = r.status
    msg.textContent=r.msg||'登录器已启动。'
    if(p.launcher==='napcat' && await waitNapcatQr(6,since))msg.textContent='登录器已启动，二维码已生成。'
  } catch(e) { msg.textContent='无法拉起：'+e.message }
  finally { qqRunBusy=false; await refresh(); renderQqRuntime() }
}
async function waitNapcatQr(tries=6, since=0){
  for (let i=0;i<tries;i++){
    await new Promise(r=>setTimeout(r,1400))
    try {
      const qr=await get('/api/napcat/qr')
      if (qr.image && Number(qr.mtime||0)>=since) { await refreshNapcat(); return true }
    } catch {}
  }
  await refreshNapcat()
  return false
}
async function showQqReverse(){
  const p=qqCurrent(), out=$('#qq-reverse-detail'); if(!p)return
  if (!out.hidden) { out.hidden=true; out.textContent=''; return }
  try {
    const r=await send(qqApi+'reverse-credentials',{id:p.id,version:installView.version},6000)
    if(!r.ok)throw Error(reason(r))
    out.textContent='类型：反向 WebSocket（通用 / Universal）\n地址：'+r.url+'\n访问令牌：'+r.token+'\n先连接机器人，再在登录器保存这组参数。请勿公开令牌。'; out.hidden=false
  } catch(e) { toast(e.message) }
}
async function runQqConnection(action){
  if (qqRunBusy || qqDraft) return
  const out=$('#qq-run-result'); qqRunBusy=true; renderQqRuntime(); out.textContent=action==='start'?'正在启动选中的接入…':'正在停止…'
  try {
    const r=await send('/api/bot/'+action,{},65000)
    if(!r.ok)throw Error(reason(r)+(r.napcatFixed?'（NapCat 的 OneBot 配置已自动改写，但端口仍未就绪）':''))
    out.textContent=(r.msg || '已提交。')+(r.napcatFixed?'（已自动开启 NapCat 的 OneBot 端口）':'')
  }
  catch(e) { out.textContent='未完成：'+e.message }
  finally { qqRunBusy=false; await refresh(); renderQqRuntime() }
}
function clearQqQrView(){
  clearTimeout(qqPoll); qqPoll=null; qqDraft=null
  const img=$('#qq-qr-image'); img.hidden=true; img.removeAttribute('src')
  $('#qq-qr-cancel').hidden=true; $('#qq-qr-state').textContent=''
  $('#qq-app-id').readOnly=false; renderQqEditor(); renderQqRuntime()
}
function showQqQr(d){
  qqDraft=d
  const img=$('#qq-qr-image'), cancel=$('#qq-qr-cancel')
  img.hidden=!d.image
  if(d.image)img.src=d.image;else img.removeAttribute('src')
  cancel.hidden=false
  const messages={creating:'等待腾讯二维码…',waiting:'用手机 QQ 扫码并确认绑定。',bound:'绑定成功。密钥留在后台；请保存此配置。'}
  if (!messages[d.state]) { clearQqQrView(); $('#qq-qr-state').textContent=d.state==='expired'?'二维码已过期。':'扫码已结束，未自动保存。';return }
  $('#qq-qr-state').textContent=messages[d.state]
  if (d.state==='bound') { $('#qq-app-id').value=d.appId; $('#qq-app-id').readOnly=true }
  else qqPoll=setTimeout(async()=>{
    if (qqDraft?.enrollment!==d.enrollment)return
    try {const r=await get(qqApi+'qr?enrollment='+encodeURIComponent(d.enrollment),6000); if(qqDraft?.enrollment!==d.enrollment)return; if(!r.ok)throw Error(reason(r));showQqQr(r)}
    catch(e) {$('#qq-qr-state').textContent='无法查询扫码：'+e.message}
  },1300)
  renderQqEditor(); renderQqRuntime()
}
async function startQqQr(){
  const version = installView?.version
  if (!installView?.qq || qqDraft || !await confirmAction('向 QQ 开放平台申请一个临时绑定二维码？扫码由你在手机 QQ 确认。')) return
  const b=$('#qq-qr-start'); b.disabled=true; $('#qq-qr-state').textContent='正在申请二维码…'
  try { const r=await send(qqApi+'qr-start',{version},14000); if(!r.ok)throw Error(reason(r)); showQqQr(r) }
  catch(e) { $('#qq-qr-state').textContent=e.message }
  finally { renderQqEditor() }
}
async function cancelQqQr(){
  if (!qqDraft)return
  try { await send(qqApi+'qr-cancel',{enrollment:qqDraft.enrollment},5000); clearQqQrView() }
  catch { $('#qq-qr-state').textContent='未确认取消；扫码任务只会保留到过期。' }
}
async function loadQqOfficialSessions(){
  const msg=$('#qq-session-msg'), list=$('#qq-session-list')
  try {
    const r=await get('/api/official/sessions',7500); if(!r.ok)throw Error(reason(r))
    const p=qqCurrent(); if(p?.id!==r.connectionId)return
    list.replaceChildren(...r.recipients.map(item=>{
      const row=el('div',null,'item'), label=(item.scope==='group'?'群':'私聊')+' · '+(item.name || item.id)
      const text=el('span',label,'muted'), button=el('button',item.allowed?'撤销回复许可':'允许回复','mini')
      text.title=item.id; button.type='button';button.disabled=!r.connected
      button.onclick=async()=>{
        if(!await confirmAction((item.allowed?'撤销':'授权')+'该官方会话的被动回复？'))return
        try { const result=await send('/api/official/grant',{connectionId:r.connectionId,identity:r.identity,scope:item.scope,id:item.id,allowed:!item.allowed},8000); if(!result.ok)throw Error(reason(result)); await loadQqOfficialSessions() }
        catch(e) { msg.textContent='未变更：'+e.message }
      }; row.append(text,button);return row
    }))
    msg.textContent=r.connected?'已有 '+r.recipients.length+' 个已识别或已授权会话。':'等待官方连接核验。'
  } catch(e) { list.replaceChildren();msg.textContent=e.message }
}
async function saveKit(){
  const msg = $('#kit-message')
  if (!installView?.installed) return
  const body = { version: installView.version, botUid:qqCurrent()?.expectedBot || '', ownerUid:$('#kit-owner').value.trim(),
    privateScope:$('#kit-private').value, wsUrl:installView.gateway?.url || 'ws://127.0.0.1:3001',
    ownerMemory:$('#kit-memory').checked, eventMemory:$('#kit-event-memory').checked }
  if (!await confirmAction('保存这些账号和会话范围？不会立刻启动或联系 QQ。')) return
  try {
    const r = await send('/api/install/gateway', body, 11500)
    if (!r.ok) throw Error(reason(r)); setupView(r,true); await loadCfg(true); msg.textContent = r.needsRestart ? '已保存；重启 NapAtri 后生效（当前连接不受影响）。' : '已保存；没有启动机器人。'
  } catch (e) { msg.textContent = '未保存：' + e.message }
}

/* 人设表编辑器：只写本机「人设表」里的 Markdown，保存后由服务端登记候选人设 */
let peTables = [], peTable = '', peFile = ''
let peRead = 0, peReady = -1, peListRead = 0, peSaving = false
const peEl = id => document.getElementById(id)
const peSelectionCurrent = ref => ref.read === peRead && ref.table === peTable && ref.name === peFile
function peDraft(){
  const body = peEl('pe-body')
  return peTable && peFile && peReady === peRead && !body.disabled
    ? { read: peRead, table: peTable, name: peFile, content: body.value } : null
}
const peDraftCurrent = ref => peSelectionCurrent(ref) && peReady === ref.read && peEl('pe-body').value === ref.content
const PE_CHECK_KEY = 'napatri.persona.check'
const peCheckOn = () => { const box = peEl('pe-check-on'); return !box || box.checked }
function peRememberCheck(){
  const box = peEl('pe-check-on')
  if (!box) return
  try { localStorage.setItem(PE_CHECK_KEY, box.checked ? '1' : '0') } catch {}
  const msg = peEl('pe-msg')
  if (msg) msg.textContent = box.checked ? '保存前会先检查格式' : '已关掉格式检查：保存会直接写盘'
}
async function peInit(){
  try { const saved = localStorage.getItem(PE_CHECK_KEY); const box = peEl('pe-check-on'); if (box) box.checked = saved !== '0' } catch {}
  await peRefresh()
}
async function peRefresh(){
  const status = peEl('pe-status'); if (!status) return
  const request = ++peListRead, selection = peRead, previousFile = peFile
  status.textContent = '读取中…'
  try {
    const r = await get('/api/persona-editor'); if (!r.ok) throw Error(reason(r))
    if (request !== peListRead || selection !== peRead) {
      if (request === peListRead) status.textContent = '保留当前选择'
      return
    }
    peTables = Array.isArray(r.tables) ? r.tables : []
    const sel = peEl('pe-table')
    sel.replaceChildren(...peTables.map(t => {
      const o = document.createElement('option'); o.value = t.name
      o.textContent = t.name + '（' + t.files.length + ' 条' + (t.builtin ? ' · 内置只读' : t.candidate ? ' · 已登记' : '') + '）'
      return o
    }))
    if (!peTables.length) { status.textContent = '还没有人设集，点「新建人设集」开始'; peOpenTable(''); return }
    const keep = peTables.some(t => t.name === peTable) ? peTable : (peTables.find(t => !t.builtin) || peTables[0]).name
    sel.value = keep; peOpenTable(keep, keep === peTable ? previousFile : '')
    status.textContent = peTables.length + ' 个人设集'
  } catch (e) { if (request === peListRead && selection === peRead) status.textContent = '读取失败：' + String(e.message || e) }
}
function peOpenTable(name, prefer = ''){
  peRead++; peReady = -1
  peTable = name || ''
  const list = peEl('pe-files'), t = peTables.find(x => x.name === name)
  list.replaceChildren(); peFile = ''
  peEl('pe-body').value = ''; peEl('pe-body').disabled = true
  peEl('pe-save').disabled = true; peEl('pe-del').disabled = true
  peEl('pe-title').textContent = '未选择条目'
  peEl('pe-new').disabled = !!t?.builtin
  peEl('pe-create').disabled = !!t?.builtin
  peEl('pe-register').disabled = !t || !!t.builtin
  peEl('pe-msg').textContent = t?.builtin ? '内置完整方案只读（有校验清单）' : ''
  if (!t) { list.append(el('div', '先选一个人设集，或新建。', 'muted')); return }
  if (!t.files.length) list.append(el('div', '这个目录还没有 .md 条目。', 'muted'))
  const active = t.files.find(f => f.name === prefer) || t.files[0]
  t.files.forEach(f => {
    const b = el('button', f.name + ' · ' + f.size + ' B', 'item'); b.type = 'button'
    b.onclick = () => peOpenFile(f.name, b); list.append(b)
    if (f === active) peOpenFile(f.name, b)
  })
}
async function peOpenFile(name, button){
  if (!button?.isConnected || !peEl('pe-files').contains(button)) return
  const selected = { read: ++peRead, table: peTable, name }
  peFile = name; peReady = -1
  nodes('#pe-files .item').forEach(n => n.classList.toggle('sel', n === button))
  peEl('pe-title').textContent = name
  const body = peEl('pe-body'), save = peEl('pe-save'), del = peEl('pe-del')
  body.value = ''
  body.disabled = true; save.disabled = true; del.disabled = true
  peEl('pe-msg').textContent = '读取中…'
  try {
    const r = await get('/api/persona-editor/file?table=' + encodeURIComponent(selected.table) + '&name=' + encodeURIComponent(name))
    if (!peSelectionCurrent(selected)) return
    if (!r.ok || r.name !== name || typeof r.content !== 'string') throw Error(reason(r))
    const ro = !!peTables.find(t => t.name === selected.table)?.builtin
    body.value = r.content
    peReady = selected.read
    body.disabled = ro; save.disabled = ro; del.disabled = ro
    peEl('pe-msg').textContent = ro ? '内置方案只读' : ''
  } catch (e) { if (peSelectionCurrent(selected)) peEl('pe-msg').textContent = '读取失败：' + String(e.message || e) }
}
function peChoose(choice){
  const dialog = peEl('pe-check')
  if (!dialog) return
  dialog.returnValue = choice
  if (dialog.open) dialog.close()
}
function peAskCheck(issues){
  return new Promise(resolve => {
    const dialog = peEl('pe-check')
    if (!dialog || typeof dialog.showModal !== 'function') return resolve('force')
    peEl('pe-check-sum').textContent = '这一段有 ' + issues.length + ' 处模型可能读不出来；你可以改，也可以直接保存。要让模型按格式重排吗？'
    peEl('pe-check-list').replaceChildren(...issues.map(item => {
      const li = document.createElement('li')
      li.textContent = (item.line ? '第 ' + item.line + ' 行：' : '全文：') + item.msg
      return li
    }))
    if (dialog.open) return resolve('cancel')
    dialog.returnValue = 'cancel'
    const done = () => { dialog.removeEventListener('close', done); resolve(dialog.returnValue || 'cancel') }
    dialog.addEventListener('close', done)
    dialog.showModal()
  })
}
async function peApplyFix(draft = peDraft()){
  if (!draft || !peDraftCurrent(draft)) return
  const { table, name, content } = draft, msg = peEl('pe-msg')
  msg.textContent = '让模型排版中…'
  try {
    const r = await send('/api/persona-editor/format', { table, name, content }, 65000)
    if (!peDraftCurrent(draft)) return
    if (!r.ok || typeof r.text !== 'string') throw Error(reason(r))
    peEl('pe-body').value = r.text
    msg.textContent = '已按模型建议重排；确认没问题再点「保存」'
    toast('已替换为排版稿，检查后再保存')
  } catch (e) { if (peDraftCurrent(draft)) msg.textContent = '自动排版失败：' + String(e.message || e) }
}
async function peSave(force = false){
  const draft = peDraft()
  if (!draft || peSaving) return
  const { table, name, content } = draft, msg = peEl('pe-msg')
  peSaving = true
  try {
    if (!force && peCheckOn()) {
      try {
        const c = await send('/api/persona-editor/check', { name, content }, 15000)
        if (!peDraftCurrent(draft)) return
        if (c.ok && Array.isArray(c.issues) && c.issues.length) {
          msg.textContent = '发现 ' + c.issues.length + ' 处格式问题'
          const choice = await peAskCheck(c.issues)
          if (!peDraftCurrent(draft)) return
          if (choice === 'fix') { await peApplyFix(draft); return }
          if (choice !== 'force') return
        }
      } catch (e) { if (peDraftCurrent(draft)) msg.textContent = '格式检查失败，直接保存：' + String(e.message || e) }
    }
    if (!peDraftCurrent(draft)) return
    msg.textContent = '保存中…'
    const r = await send('/api/persona-editor/save', { table, name, content }, 25000)
    if (!peSelectionCurrent(draft)) { if (r.ok) toast('已保存「' + name + '」'); return }
    msg.textContent = r.ok ? (r.msg || '已保存') + (peDraftCurrent(draft) ? '' : '；之后的修改还没保存') : '保存失败：' + reason(r)
    if (r.ok) {
      const t = peTables.find(row => row.name === table), f = t?.files.find(row => row.name === name)
      if (f && Number.isSafeInteger(r.size)) {
        f.size = r.size
        const selected = $('#pe-files .sel')
        if (selected) selected.textContent = name + ' · ' + f.size + ' B'
      }
      if (t && r.roleId) t.candidate = r.roleId
    }
    toast(msg.textContent)
  } catch (e) { if (peSelectionCurrent(draft)) msg.textContent = '保存失败：' + String(e.message || e) }
  finally { peSaving = false }
}
async function peNewFile(){
  if (!peTable) return
  const input = peEl('pe-new'), msg = peEl('pe-msg')
  try {
    const r = await send('/api/persona-editor/create-file', { table: peTable, name: input.value.trim(), after: peFile }, 15000)
    if (!r.ok) throw Error(reason(r))
    input.value = ''; msg.textContent = '已新建 ' + r.name
    await peRefresh()
    const b = [...nodes('#pe-files .item')].find(n => n.textContent.startsWith(r.name))
    if (b) peOpenFile(r.name, b)
  } catch (e) { msg.textContent = '新建失败：' + String(e.message || e) }
}
async function peNewTable(){
  const name = prompt('新人设集名字（会在「人设表」下新建同名文件夹）', '自建人设')
  if (name == null) return
  const msg = peEl('pe-msg'); msg.textContent = '创建中…'
  try {
    const r = await send('/api/persona-editor/create-table', { name: name.trim() }, 15000)
    if (!r.ok) throw Error(reason(r))
    peTable = r.name; msg.textContent = '已新建人设集 ' + r.name
    await peRefresh()
  } catch (e) { msg.textContent = '新建失败：' + String(e.message || e) }
}
async function peDelete(){
  const table = peTable, name = peFile
  if (!table || !name) return
  if (!await confirmAction('删除条目「' + name + '」？只删这个 .md 文件，不进回收站。')) return
  const msg = peEl('pe-msg'); msg.textContent = '删除中…'
  try {
    const r = await send('/api/persona-editor/delete-file', { table, name }, 15000)
    if (!r.ok) throw Error(reason(r))
    msg.textContent = '已删除 ' + name
    await peRefresh()
  } catch (e) { msg.textContent = '删除失败：' + String(e.message || e) }
}
async function peRegister(){
  if (!peTable) return
  const msg = peEl('pe-msg'); msg.textContent = '登记中…'
  try {
    const r = await send('/api/persona-editor/register', { table: peTable }, 25000)
    if (!r.ok) throw Error(reason(r))
    msg.textContent = '已登记候选人设：' + ((r.card && r.card.name) || peTable) + '（' + r.files + ' 个条目）'
    await peRefresh(); toast(msg.textContent)
  } catch (e) { msg.textContent = '登记失败：' + String(e.message || e) }
}

/* 日志 */
const RUNTIME_MODULE_LABELS = Object.freeze({
  persona: '人设', styleBlocks: '说话风格', lifeContext: '生活语境', familiarity: '熟悉度',
  ownVoice: '她自己的表达', reader: '读人模式', emotion: '情绪线索', timeline: '后续核对',
  eventMemory: '事件记忆', hippocampus: '海马体',
})
const RUNTIME_MODULE_STATES = Object.freeze({
  used: '已使用', available: '可按需使用', recent_available: '可查本次私聊', candidate_only: '仅找到候选',
  paused: '已暂停', closed: '读口关闭', off: '未启用', not_requested: '未请求', not_selected: '未选中',
  budget_skipped: '因预算跳过', unavailable: '暂不可用', filtered: '已过滤', no_hint: '无线索',
  reader_priority: '读人优先', none: '无', work: '来自作品', chat: '来自本次对话', catch: '先接住', reply: '直接答',
})
function formatRuntimeModules(line){
  const m = /^(\d{2}:\d{2}:\d{2} \[Runtime\] 模块) (\{.*\})$/.exec(line)
  if (!m) return line
  let info
  try { info = JSON.parse(m[2]) } catch { return line }
  if (!Number.isSafeInteger(info?.turn) || info.turn < 1) return line
  const count = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : '未记录'
  const rows = [m[1] + ' · 第 ' + info.turn + ' 轮 · 模型请求：' + count(info.calls) + ' 次']
  for (const [key, value] of Object.entries(info)) {
    if (key === 'turn' || key === 'calls' || key === 'historyAvailable' || key === 'historyUsed') continue
    const label = Object.hasOwn(RUNTIME_MODULE_LABELS, key) ? RUNTIME_MODULE_LABELS[key] : key
    const state = typeof value === 'boolean' ? (value ? '已纳入' : '未纳入')
      : key === 'styleBlocks' ? count(value) + ' 段'
        : typeof value === 'string' && Object.hasOwn(RUNTIME_MODULE_STATES, value) ? RUNTIME_MODULE_STATES[value] : JSON.stringify(value)
    rows.push('  ' + label + '：' + state)
  }
  if (Object.hasOwn(info, 'historyAvailable') || Object.hasOwn(info, 'historyUsed')) {
    rows.push('  近期对话：采用 ' + count(info.historyUsed) + ' / 可用 ' + count(info.historyAvailable) + ' 轮')
  }
  return rows.join('\n')
}
let logPending
function pullLogs(){
  return logPending ??= (async () => {
    const badge = $('#log-state')
    try {
      const r = await get('/api/log?n=250')
      if (!r.ok) throw Error(reason(r))
      LOGS = r.lines || []; renderLogs()
      badge.textContent = '· 最近 ' + LOGS.length + ' 行 · 仅本页自动刷新'
    } catch (e) { badge.textContent = '· 读取失败：' + e.message }
  })().finally(() => { logPending = null })
}
const LOG_FILTERS = { runtime:/\[Runtime\]/i, vision:/看图|图像|视觉|识图|OCR|Flash.*图/i, delivery:/发出|发送|回执|receipt/i, memory:/记忆|回忆|情绪|海马体/i }
function renderLogs(){
  const f = $('#log-filter').value.trim(), mode = LOG_FILTERS[$('#log-view').value]
  const box = $('#logs'), atBottom = box.scrollHeight - (box.scrollTop + box.clientHeight) < 20
  const rows = []
  for (const line of LOGS) {
    const shown = formatRuntimeModules(line)
    if ((!mode || mode.test(shown)) && (!f || line.includes(f) || shown.includes(f))) rows.push(shown)
  }
  const text = rows.join('\n') || '（暂无匹配日志）'
  if (box.textContent !== text) { box.textContent = text; if (!paused && atBottom) box.scrollTop = box.scrollHeight }
  const runtimeBox = $('#runtime-logs'), legacyBox = $('#legacy-logs')
  if (runtimeBox || legacyBox) {
    const runtime = [], legacy = []
    for (const line of LOGS) {
      if (/\[Runtime\]/i.test(line)) runtime.push(formatRuntimeModules(line))
      else legacy.push(line)
    }
    const update = (node, rows, empty) => {
      if (!node) return
      const next = rows.slice(-200).join('\n') || empty
      if (node.textContent !== next) { node.textContent = next; if (!chainScrollPaused) node.scrollTop = node.scrollHeight }
    }
    update(runtimeBox, runtime, '（暂无 Runtime 日志）')
    update(legacyBox, legacy, '（暂无旧链日志）')
    const state = $('#chain-log-state'); if (state) state.textContent = 'Runtime ' + runtime.length + ' 行 · 旧链 ' + legacy.length + ' 行'
  }
}
function togglePause(){
  paused = !paused; $('#pause-btn').textContent = paused ? '继续自动刷新' : '暂停自动刷新'
  if (!paused) pullLogs()
}

/* 教她 */
async function doLearn(){
  const raw = $('#learn-text').value.trim()
  if (!raw) return reportUi('add','failure','写点内容。')
  const lines = raw.split('\n').map(x => x.trim()).filter(x => x.length >= 4)
  if (!lines.length) return reportUi('add','failure','每行至少 4 个字。')
  const kind = $('#learn-kind').value
  const tags = $('#learn-tags').value.trim()
  const from = $('#learn-from').value.trim() || '控制台'
  let ok = 0, dup = 0
  $('#learn-msg').textContent = '提交中 0/' + lines.length + '…'
  try {
    for (let i = 0; i < lines.length; i++) {
      const r = await (await fetch('/api/learn', {method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({text: lines[i], kind, tags, from})})).json()
      if (r.ok) ok++; else dup++
      $('#learn-msg').textContent = '提交中 ' + (i+1) + '/' + lines.length + '…'
    }
  } catch (e) {
    const text = (ok ? '已确认添加 '+ok+' 条；' : '') + '其余结果未确认，请查看学习库。'
    $('#learn-msg').textContent = text; reportUi('add','unknown',text); return
  }
  $('#learn-msg').textContent = '完成：新增 ' + ok + ' 条' + (dup ? ('，跳过 ' + dup + ' 条') : '')
  reportUi('add',ok ? (dup ? 'partial' : 'success') : 'failure',$('#learn-msg').textContent)
  loadLearnList()
}

/* 学习列表（可删） */
async function loadLearnList(){
  const box = $('#learn-list'); box.textContent = '读取中…'
  try {
    const r = await get('/api/data?kind=learn'); if (!r.ok) throw Error(reason(r))
    const rows = r.rows.filter(x => typeof x === 'string' && x.startsWith('- [')).slice(-80).reverse()
    box.replaceChildren(...rows.map(line => {
      const item = el('div',null,'item'), b = el('button','删除','danger')
      b.onclick = () => forgetLine(line)
      item.append(el('span',line.replace(/^- \[[^\]]*\]\s*/, '').replace(/\s*←.*$/, '')), b); return item
    }))
    if (!rows.length) box.textContent = '暂无学习记录。'
  } catch (e) { box.textContent = '读取失败：' + e.message }
}
async function forgetLine(line){
  if (!await confirmAction('删除这一条学习记录？此操作写入原学习库。')) return
  try { const r = await send('/api/forget',{ line }); toast(r.ok ? r.msg : reason(r)); loadLearnList() }
  catch (e) { toast('未确认结果：' + e.message) }
}
async function forgetByKeyword(){
  const keyword = $('#learn-filter').value.trim()
  if (!keyword) return toast('请先填写关键词')
  if (!await confirmAction('确定从原学习库删除匹配「' + keyword + '」的条目？')) return
  try { const r = await send('/api/forget',{ keyword }); toast(r.ok ? r.msg : reason(r)); loadLearnList() }
  catch (e) { toast('未确认结果：' + e.message) }
}

/* 数据 */
async function loadData(kind){
  $('#data-out').textContent = '读取中…'
  const r = await (await fetch('/api/data?kind='+kind)).json()
  if (!r.ok) { $('#data-out').textContent = '失败'; return }
  $('#data-out').textContent = r.rows.map(x => typeof x === 'string' ? x : JSON.stringify(x, null, 2)).join('\n\n')
}

async function loadGroups(){ return fetchContacts('groups') }
async function loadFriends(){ return fetchContacts('friends') }
const rosterViews = {}, rosterBusy = new Set()
function rosterButton(label, fn, cls='ghost', enabled=true){
  const b=el('button',label,cls); b.type='button'; b.disabled=!enabled; b.onclick=fn; return b
}
async function rosterAction(kind, action, id){
  if (rosterBusy.has(kind)) return
  const metadata = rosterViews[kind]?.roster || {}, area = kind==='groups' ? '群' : '好友'
  if (!metadata.account) return toast('该机器人尚未核验 QQ 登录。')
  const prompts = {
    sync:'同意读取当前 QQ 的'+area+'名单，并在同一账号重连时刷新？只读取名单，不开启回复或记忆。',
    stop:'停止同步'+area+'名单？依赖此名单的回复也会暂停；保留原有选择，不删除任何记录。',
    'grant-visible':'授权这次看到的全部'+area+'被动回复？以后新增条目仍需要授权。',
    'revoke-all':'撤销这类名单的全部被动回复许可？同步本身继续保留。',
  }
  if (prompts[action] && !await confirmAction(prompts[action])) return
  rosterBusy.add(kind)
  try {
    const r = await send('/api/roster/action', { kind, action, id, account:metadata.account, snapshot:metadata.snapshot },16000)
    toast(r.ok?r.msg:'未完成：'+reason(r))
  } catch(e) { toast('名单操作未确认：'+e.message) }
  finally { rosterBusy.delete(kind); await showReleaseContacts(kind); refresh() }
}
async function releaseMute(kind,id,on){
  const account = rosterViews[kind]?.roster?.account
  if (!account || !await confirmAction(on?'对此会话静音？':'解除对此会话的静音？')) return
  try { const r=await send('/api/toggle',{kind:kind==='groups'?'group':'friend',id,field:'muted',on,account},12000); if(!r.ok)throw Error(reason(r)); await showReleaseContacts(kind) }
  catch(e) { toast('未完成：'+e.message) }
}
async function showReleaseContacts(kind){
  if (rosterBusy.has('read:'+kind)) return
  rosterBusy.add('read:'+kind)
  const group=kind==='groups', label=group?'群':'好友', msg=$('#'+kind+'-msg'), tools=$('#'+kind+'-grants'), table=$('#'+kind+'-tbl tbody')
  try {
    if (qqCurrent()?.kind==='official' || STATE?.install?.connection?.kind==='official') {
      delete rosterViews[kind]; tools.replaceChildren(); table.replaceChildren()
      if(group) $('#broadcast-submit').disabled=true
      msg.textContent='官方接入没有 OneBot 名单。请使用「QQ 接入 → 官方应用会话授权」。'; return
    }
    const r=await get('/api/'+kind,12500)
    if (!r.ok) throw Error(reason(r))
    rosterViews[kind]=r
    const meta=r.roster || {}, rows=r[kind] || []
    const ready=!!(meta.online && meta.synced)
    tools.replaceChildren(
      rosterButton(meta.sync?'刷新已授权名单':'授权同步'+label+'列表',()=>rosterAction(kind,'sync'),'act',!!meta.online),
      rosterButton('停止同步',()=>rosterAction(kind,'stop'),'ghost',!!(meta.online&&meta.sync)),
      rosterButton('授权本次名单回复',()=>rosterAction(kind,'grant-visible'),'ghost',ready&&rows.length>0),
      rosterButton('撤销全部回复许可',()=>rosterAction(kind,'revoke-all'),'ghost',ready))
    msg.textContent = !meta.online ? '未核验 QQ 登录' : !meta.sync ? '等候使用者授权同步 · 当前 QQ '+meta.account : !meta.synced ? '已授权，尚未取得有效名单' :
      '当前 QQ '+meta.account+' · 同步 '+rows.length+' 项 · 已授权回复 '+rows.filter(x=>x.allowed).length+' 项'+(meta.status?.state==='refreshing'?' · 后台正在重试刷新':'')
    table.replaceChildren(...rows.map(row=>{
      const id=group?row.gid:row.uid, tr=el('tr'), a=el('td'), m=el('td'), states=el('td')
      const b=rosterButton(row.allowed?'撤销回复':'授权回复',()=>rosterAction(kind,row.allowed?'revoke':'grant',id),'mini',ready)
      a.append(b,rosterButton(row.muted?'解除静音':'静音',()=>releaseMute(kind,id,!row.muted),'mini',ready))
      m.append(el('span',row.muted?'已静音':'未静音','pill '+(row.muted?'off':'quiet')))
      states.append(el('span',row.allowed?'已授权':'未授权','pill '+(row.allowed?'on':'quiet')))
      tr.append(el('td',id),el('td',row.nick&&row.nick!==row.name?row.name+' ('+row.nick+')':row.name))
      if (group) tr.append(el('td',row.count ?? '—'))
      tr.append(states,m,a); return tr
    }))
    if (group) {
      const out=$('#broadcast-targets'), chosen=new Set([...out.querySelectorAll('input:checked')].map(i=>i.value))
      out.replaceChildren(...rows.filter(x=>x.allowed&&!x.muted).map(x=>{
        const l=el('label',null,'check-row'), c=el('input');c.type='checkbox';c.value=x.gid;c.checked=chosen.has(x.gid)
        l.append(c,document.createTextNode(x.name+(x.name!==x.gid?'（'+x.gid+'）':'')));return l
      }))
      $('#broadcast-submit').disabled=!(ready&&meta.features?.groupBroadcast&&out.children.length)
    }
  } catch(e) {
    delete rosterViews[kind]; tools.replaceChildren(); table.replaceChildren(); msg.textContent='名单读取失败：'+e.message
    if(group) $('#broadcast-submit').disabled=true
  } finally { rosterBusy.delete('read:'+kind) }
}
let featureBusy = false
function renderReleaseFeatures(){
  const i=STATE?.install, official=i?.connection?.kind==='official' || qqCurrent()?.kind==='official'
  const online=STATE?.connected===true && !!i?.botUid && !official
  const feature=i?.features || {}
  const a=$('#feature-broadcast'), b=$('#feature-local-code')
  a.disabled=featureBusy||!online; b.disabled=featureBusy||!online||!i.ownerUid
  a.textContent=feature.groupBroadcast?'撤销群发授权':'开启群发授权'
  b.textContent=feature.localCode?'撤销本机代码授权':'开启本机代码授权'
  $('#roster-feature-note').textContent=official?'官方接入仅开放单独会话的被动文字回复；请到「QQ 接入」页授权。':online?'当前 QQ '+i.botUid+(i.ownerUid?' · 管理者 '+i.ownerUid:' · 未指定管理者，不能开启本机代码或主动私聊。'):'登录后才可在这里改授权。'
  $('#feature-memory-note').textContent=official?'官方接入不读取 OneBot 记忆或继承其授权。':i?.eventMemory===false?'当前事件记忆入口未开启；原同意和记录保留。':'联系人查看说明并同意一次即可，重连、重启不会反复询问；可随时撤回。'
}
async function updateReleaseFeatures(){ await refresh(); renderReleaseFeatures() }
async function changeReleaseFeature(key){
  const i=STATE?.install
  if (!i?.botUid || i.connection?.kind==='official' || !STATE.connected || featureBusy) return
  const enabled=!i.features?.[key]
  const notice=key==='localCode'?'本机代码仅供可信管理者调用。Python 静态检查不是系统沙箱，开启意味着信任该管理者。':'只开启控制台的手动群发入口；不会立即发送，也不会新增群回复授权。'
  if (!await confirmAction(enabled?notice+' 确认开启？':'确认撤销这个功能的授权？')) return
  featureBusy=true; renderReleaseFeatures()
  try {
    const r=await send('/api/roster/features',{account:i.botUid,key,enabled},12000)
    if(!r.ok) throw Error(reason(r)); if(STATE?.install?.botUid===i.botUid) STATE.install.features=r.features
    if(key==='groupBroadcast') delete rosterViews.groups
    toast(enabled?'功能已授权，未执行。':'已撤销。')
  } catch(e) {toast('未确认：'+e.message)} finally {featureBusy=false; renderReleaseFeatures(); refresh()}
}
let broadcastBusy = false
async function previewBroadcast(){
  const meta=rosterViews.groups?.roster, box=$('#broadcast-result'), button=$('#broadcast-submit')
  if (!meta?.account || broadcastBusy) return
  const groupIds=nodes('#broadcast-targets input:checked').map(x=>x.value), text=$('#broadcast-text').value.trim()
  if (!groupIds.length || groupIds.length>10 || !text) return toast('请选择 1–10 个群并填写正文。')
  broadcastBusy=true; button.disabled=true
  try {
    const draft=await send('/api/roster/broadcast',{account:meta.account,action:'preview',groupIds,text},11000)
    if(!draft.ok) throw Error(reason(draft))
    const recipients=draft.groups.map(g=>g.name+'（'+g.gid+'）').join('\n')
    if (!await confirmAction('仅发送到这些群：\n'+recipients+'\n\n正文：\n'+draft.text+'\n\n确认立即提交？')) { box.textContent='已取消，未发送。'; return }
    box.textContent='已提交本次目标，等待逐群回执。不要重复提交。'
    const r=await send('/api/roster/broadcast',{account:meta.account,action:'confirm',token:draft.token},102000)
    if(!r.ok) throw Error(reason(r))
    box.textContent=r.results.map(x=>x.gid+'：'+(x.status==='confirmed'?'收到送达回执 '+x.receipt:x.status==='unconfirmed'?'未确认，未自动重试':'权限变化，未发送')).join('\n')+
      (r.unattempted?'\n另有 '+r.unattempted+' 个未尝试':'')
  } catch(e) {box.textContent='未确认结果：'+e.message} finally { broadcastBusy=false; await showReleaseContacts('groups') }
}
async function fetchContacts(kind){
  if (PORTABLE_UI) return showReleaseContacts(kind)
  const group = kind === 'groups', msg = $('#' + kind + '-msg'), tbody = $('#' + kind + '-tbl tbody')
  msg.textContent = '读取中…'
  try {
    const r = await get('/api/' + kind, 28000)
    if (!r.ok) throw Error(reason(r))
    const rows = Array.isArray(r[kind]) ? r[kind] : []
    tbody.replaceChildren(...rows.map(row => {
      const id = group ? row.gid : row.uid, tr = el('tr')
      const label = row.name + (!group && row.nick && row.nick !== row.name ? ' (' + row.nick + ')' : '')
      tr.append(el('td',id),el('td',label))
      if (group) tr.append(el('td',row.count || '—'),el('td',row.allowed == null ? '未确认' : row.allowed ? '已许可' : '未许可'))
      const col = el('td'), actions = el('td')
      col.append(el('span',row.muted ? '已静音' : '未静音','pill ' + (row.muted ? 'off' : 'on')))
      const b = el('button',row.muted ? '解除静音' : '静音','mini'); b.type = 'button'
      b.onclick = async () => {
        if (!await confirmAction('确定' + b.textContent + ' ' + id + '？')) return
        b.disabled = true
        try { const x = await send('/api/toggle',{ kind:group?'group':'friend',id,field:'muted',on:!row.muted }); if (!x.ok) throw Error(reason(x)); await fetchContacts(kind) }
        catch (e) { msg.textContent = '未确认结果：' + e.message; b.disabled = false }
      }
      actions.append(b); tr.append(col,actions); return tr
    }))
    msg.textContent = rows.length ? ('读取到 ' + rows.length + (group ? ' 个群' : ' 位好友')) : '接口没有返回列表项'
  } catch (e) { msg.textContent = '读取失败：' + e.message }
}

async function ollamaStatus(){
  try {
    const r = await fetch('/api/ollama/status').then(x => x.json())
    const el = document.getElementById('ollama-state')
    if (!el) return
    if (r.ok === false) throw Error(reason(r))
    if (r.running) {
      el.textContent = '运行中（' + (r.model || '') + (r.lastUsedAgoSec != null ? '，上次使用 ' + r.lastUsedAgoSec + ' 秒前' : '') + '）'
      el.style.color = '#4ade80'
    } else {
      el.textContent = (r.manualOff ? '已手动关闭（不会自动拉起）' : '未运行（看图时会自动拉起）')
      el.style.color = '#94a3b8'
    }
  } catch (e) {
    const el = document.getElementById('ollama-state')
    if (el) { el.textContent = '查询失败'; el.style.color = '#f87171' }
  }
}
async function ollamaCtl(act){
  const el = document.getElementById('ollama-state')
  if (el) { el.textContent = act === 'start' ? '启动中…' : '关闭中…'; el.style.color = '#facc15' }
  try {
    const r = await fetch('/api/ollama/' + act, { method: 'POST' }).then(x => x.json())
    if (!r.ok) { if (el) { el.textContent = reason(r); el.style.color = 'var(--bad)' } return false }
    await new Promise(res => setTimeout(res, 800))
    await ollamaStatus(); return true
  } catch (e) { if (el) { el.textContent = '操作失败'; el.style.color = 'var(--bad)' } return false }
}
async function voiceStatus(){ return voiceModeStatus() }
async function voiceCtl(act){
  const el = document.getElementById('voice-mode')
  if (el) { el.textContent = act === 'start' ? '启动中…（要 20~30 秒）' : '关闭中…'; el.style.color = '#facc15' }
  try {
    const r = await send('/api/voice/' + (act === 'start' ? 'init' : 'stop'), {})
    if (!r.ok) { el.textContent = '未完成：' + reason(r); return r }
    await new Promise(res => setTimeout(res, 1500))
    voiceModeStatus()
    return r
  } catch (e) { if (el) { el.textContent = '操作失败'; el.style.color = '#f87171' } }
}
async function voiceModeStatus(){
  const mode = $('#voice-mode'), status = $('#voice-state')
  try {
    const r = await get('/api/voice/status'); if (r.ok === false) throw Error(reason(r))
    mode.textContent = r.alive ? '运行中' : '未运行 · 按配置按需启动'
    status.textContent = r.alive ? r.loaded ? '已就绪 ' + (r.version || '') : '模型未加载' : '服务未启动'
    if (r.lastError) $('#voice-msg').textContent = r.lastError.slice(0,100)
  } catch (e) { mode.textContent = status.textContent = '未确认：' + e.message }
}
async function voiceInit(){
  const m = document.getElementById('voice-msg')
  m.textContent = '正在初始化（首次约 15 秒）…'
  const r = await (await fetch('/api/voice/init', {method:'POST'})).json()
  m.textContent = r.ok ? '初始化完成' : ('失败：' + (r.msg || ''))
  voiceStatus()
}
async function voiceSay(){
  const m = document.getElementById('voice-msg')
  const text = document.getElementById('voice-text').value.trim()
  if (!text) return
  m.textContent = '合成中（约 10 秒）…'
  const r = await (await fetch('/api/voice/say', {method:'POST', headers:{'content-type':'application/json'},
    body: JSON.stringify({text})})).json()
  if (!r.ok) { m.textContent = '失败：' + (r.msg || ''); return }
  m.textContent = '好了：' + r.file
  document.getElementById('voice-player').innerHTML =
    '<audio controls style="width:100%;margin-top:8px" src="/voice-audio?f=' + encodeURIComponent(r.file) + '"></audio>'
}


async function voiceStop(){
  const m = document.getElementById('voice-msg')
  if (!await confirmAction('停止语音服务？显存会释放，下次要说话会自动重新加载（约 15 秒）')) return
  m.textContent = '正在停止…'
  const r = await (await fetch('/api/voice/stop', {method:'POST'})).json()
  m.textContent = r.ok ? '已停止，显存已释放' : ('失败：' + (r.msg || ''))
  setTimeout(voiceStatus, 1500)
}
async function visionStop(){
  // 2026-11-01：改成真的关掉 ollama 进程（不只是卸模型）
  return ollamaCtl('stop')
}
async function visionStopOld(){
  const m = document.getElementById('voice-msg')
  if (!await confirmAction('卸载识图模型？下次有人发图会自动重新加载')) return
  const r = await (await fetch('/api/vision/stop', {method:'POST'})).json()
  if (m) m.textContent = r.ok ? '识图模型已卸载' : ('失败：' + (r.msg || ''))
  if (typeof refresh === 'function') setTimeout(refresh, 1200)
}
async function visionLoad(){
  const m = document.getElementById('ollama-msg')
  const r = await (await fetch('/api/vision/load', {method:'POST'})).json()
  if (m) m.textContent = r.ok ? '识图模型已加载' : ('失败：' + (r.msg || ''))
  if (typeof refresh === 'function') setTimeout(refresh, 1200)
}


/* RVC 翻唱 */
let rvcTimer = null
async function rvcRefresh(){
  const r = await (await fetch('/api/rvc/models')).json()
  if (!r.ok) { $('#rvc-msg').textContent = '读不到 RVC 状态'; return }
  const sel = $('#rvc-model')
  const cur = sel.value
  sel.replaceChildren(...(r.models || []).map(m => new Option(m,m)))
  if (cur && (r.models || []).includes(cur)) sel.value = cur
  else if (r.defaults && r.defaults.model) sel.value = r.defaults.model
  const p = r.paths || {}
  $('#rvc-msg').textContent = (p.pyExists && p.indexExists ? '环境就绪' : '环境缺东西，看日志') + (r.busy ? ' · 有任务在跑' : '')
}
async function rvcPickFile(){
  try {
    const r = await (await fetch('/api/rvc/pick', { method:'POST' })).json()
    if (!r.ok) { if (!r.cancelled) toast('没选到文件'); return }
    $('#rvc-song').value = r.path
    toast('已选：' + r.file)
  } catch (e) { toast('打开文件选择器失败：' + String(e.message || e)) }
}

async function rvcPickOriginal(){
  const r = await (await fetch('/api/rvc/list')).json()
  const files = r.files || []
  const f = files.find(x => x.name.indexOf('原曲') === 0) || files[0]
  if (!f) return toast('列表是空的，先自己填路径')
  $('#rvc-song').value = f.path
  toast('已选：' + f.name)
}
async function rvcStart(){
  const body = {
    song: $('#rvc-song').value.trim(),
    model: $('#rvc-model').value,
    pitch: Number($('#rvc-pitch').value || 0),
    vocal: Number($('#rvc-vocal').value || 0.9),
    inst: Number($('#rvc-inst').value || 0.95),
    indexRate: Number($('#rvc-rate').value || 0.65),
    protect: Number($('#rvc-protect').value || 0.33),
    method: $('#rvc-method').value,
  }
  if (!body.song) return toast('先填歌曲路径')
  if (!await confirmAction('开始转换？会先停掉语音服务（约 15 秒后自动恢复），一首要几分钟。')) return
  $('#rvc-msg').textContent = '提交中…'
  const r = await (await fetch('/api/rvc', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body) })).json()
  if (!r.ok) { $('#rvc-msg').textContent = '没开始：' + r.msg; return toast(r.msg) }
  $('#rvc-msg').textContent = '已提交 ' + r.tag + '，语音已停，跑完自动恢复'
  $('#rvc-log').textContent = '排队中…'
  rvcPoll(r.id)
}
function rvcPoll(id){
  clearInterval(rvcTimer)
  const tick = async () => {
    const r = await (await fetch('/api/rvc/status?id=' + encodeURIComponent(id))).json()
    const j = r.job
    if (!j) return
    const elapsed = Math.round((Date.now() - (j.startedAt || Date.now())) / 1000)
    $('#rvc-log').textContent = j.log || ('（已经跑了 ' + elapsed + ' 秒，还在分离/切分阶段；这阶段 python 输出有缓冲，跑完会一次出来）')
    $('#rvc-log').scrollTop = $('#rvc-log').scrollHeight
    $('#rvc-msg').textContent = j.status === 'running' ? ('转换中… ' + elapsed + ' 秒')
      : j.status === 'done' ? ('完成，' + j.sec + ' 秒')
      : j.status === 'error' ? ('失败：' + (j.err || '')) : j.status
    if (j.status === 'done' || j.status === 'error') {
      clearInterval(rvcTimer)
      if (j.out) {
        const name = j.out.split('\\').pop()
        $('#rvc-player').innerHTML = '<audio controls style="width:100%;margin-top:8px" src="/rvc-audio?f=' + encodeURIComponent(name) + '"></audio>'
        $('#rvc-player').append(el('div', j.out, 'muted'))
      }
      loadRvcList()
      toast(j.status === 'done' ? '唱完了' : '失败了，看日志')
    }
  }
  tick()
  rvcTimer = setInterval(tick, 3000)
}
async function loadRvcList(){
  const r = await (await fetch('/api/rvc/list')).json()
  const box = $('#rvc-list')
  if (!r.ok) { box.innerHTML = '<div class="item muted">读取失败</div>'; return }
  const rows = r.files || []
  $('#rvc-list-msg').textContent = rows.length ? ('共 ' + rows.length + ' 个，目录：' + r.dir) : ('目录是空的：' + (r.dir || ''))
  if (!rows.length) { box.innerHTML = '<div class="item muted">还没有成品</div>'; return }
  box.replaceChildren(...rows.map(f => {
    const b = el('button', null, 'item'); b.type = 'button'; b.onclick = () => rvcPlay(f.name)
    b.append(el('span',f.name),el('span',(f.size/1024/1024).toFixed(1) + ' MB','tag')); return b
  }))
}
function rvcPlay(name){
  const audio = el('audio'); audio.controls = true; audio.src = '/rvc-audio?f=' + encodeURIComponent(name)
  $('#rvc-player').replaceChildren(audio,el('div',name,'muted'))
}

async function vramStatus(){
  try {
    const r = await get('/api/vram', 10000)
    const line = document.getElementById('vram-line')
    if (!r.ok) { line.textContent = $('#vision-live').textContent = '暂不可用：' + reason(r); return }
    if (line && r.ok) {
      const pct = Math.round(r.usedMB / r.totalMB * 100)
      const color = pct > 92 ? '#ff8a8a' : pct > 75 ? '#ffd166' : '#3ecf8e'
      line.innerHTML = '<span style="color:' + color + '">' + (r.usedMB/1024).toFixed(1) + ' / ' + (r.totalMB/1024).toFixed(1) + ' GB (' + pct + '%)</span>'
    }
    const v = document.getElementById('vision-live')
    if (v && r.ok) {
      const parts = []
      parts.push(r.visionLoaded ? '<span style="color:#3ecf8e">识图已加载</span>' : '<span style="color:#8a9bb3">识图未加载</span>')
      parts.push(r.voiceAlive
        ? (r.voiceLoaded ? '<span style="color:#3ecf8e">语音已就绪</span>' : '<span style="color:#ffd166">语音服务在/模型未加载</span>')
        : '<span style="color:#8a9bb3">语音未启动</span>')
      parts.push('<span class="muted">剩余 ' + (r.freeMB/1024).toFixed(1) + ' GB</span>')
      v.innerHTML = parts.join('　·　')
    }
  } catch(e) { $('#vram-line').textContent = $('#vision-live').textContent = '显存状态未确认' }
}


async function shutdownAll(withOllama){
  const msg = $('#shutdown-msg')
  if (!await confirmAction(withOllama ? '连 Ollama 一起关掉？' : '关闭机器人、控制台、语音、NapCat 和守护进程？')) return
  msg.textContent = '正在提交关闭请求…'
  try {
    const r = await send('/api/shutdown/all', { withOllama: !!withOllama }, 10000)
    msg.textContent = r.ok ? '服务已接受关闭请求。控制台随后可能断开；如需恢复，双击「打开控制台」。' : '未能提交：' + reason(r)
  } catch (e) { msg.textContent = '未确认是否关闭：' + e.message }
}

async function loadVisionModels(){
  try {
    const r = await (await fetch('/api/vision/models')).json()
    const main = document.getElementById('vm-main')
    const fast = document.getElementById('vm-fast')
    if (!main || !fast) return
    if (!r.ok) { $('#vm-msg').textContent = reason(r); return }
    const opts = (r.list || [])
    const fill = (sel, cur) => {
      sel.replaceChildren(...opts.map(m => new Option(m,m)))
      if (cur && !opts.includes(cur)) sel.prepend(new Option(cur + '（未安装）',cur))
      if (cur) sel.value = cur
    }
    fill(main, r.current)
    fill(fast, r.fast)
    $('#vm-save').disabled = !main.value || !fast.value
    const msg = document.getElementById('vm-msg')
    if (msg) msg.textContent = '当前：' + r.current + ' / ' + r.fast
  } catch(e) {}
}
async function applyVisionModels(){
  const main = document.getElementById('vm-main').value
  const fast = document.getElementById('vm-fast').value
  const msg = document.getElementById('vm-msg')
  if (!main || !fast) { msg.textContent = '未读取到可用模型。'; reportUi('apply','failure',msg.textContent); return }
  msg.textContent = '切换中…'
  let mainApplied = false
  try {
    const a = await send('/api/vision/use',{ which:'main',model:main })
    if (!a.ok) { reportUi('apply','failure',reason(a)); throw Error(reason(a)) }
    mainApplied = true
    const b = await send('/api/vision/use',{ which:'fast',model:fast })
    if (!b.ok) throw Error('主模型请求已成功，快速模型未确认：' + reason(b))
    msg.textContent = '已切换：' + main + ' / ' + fast
    reportUi('apply','success',msg.textContent)
    if (typeof vramStatus === 'function') setTimeout(vramStatus, 1200)
  } catch(e) {
    msg.textContent = '失败：' + e.message
    if (mainApplied) reportUi('apply','partial','主模型已确认，快速模型未完成。')
    else if (e instanceof TypeError || e.name==='TimeoutError' || e.name==='AbortError') reportUi('apply','unknown','请核对当前模型选择。')
  }
}

async function loadVoiceVisionMode(){
  try {
    const r = await (await fetch('/api/vision/voice-exclusive')).json()
    const sel = document.getElementById('vv-mode')
    if (sel && r.ok) { sel.value = r.exclusive ? 'exclusive' : 'both'; $('#vv-save').disabled = false }
    else $('#vv-msg').textContent = reason(r)
  } catch {}
}
async function saveVoiceVisionMode(){
  const sel = document.getElementById('vv-mode')
  const msg = document.getElementById('vv-msg')
  if (!sel || !msg) return
  msg.textContent = '保存中…'
  try {
    const r = await (await fetch('/api/vision/voice-exclusive', {method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({ exclusive: sel.value === 'exclusive' })})).json()
    msg.textContent = r.ok ? (r.exclusive ? '已设为互斥（立即生效）' : '已设为允许同时（立即生效）') : '保存失败'
  } catch(e) { msg.textContent = '保存出错：' + e.message }
}


const mediaPending = new Map(), lastMedia = new Map()
function refreshMedia(){
  const name = activePane
  if (mediaPending.has(name)) return mediaPending.get(name)
  const list = name === 'vision' ? [checkOllama, ollamaStatus, vramStatus] : name === 'voice' ? [voiceModeStatus, vramStatus] : []
  if (!list.length) return
  lastMedia.set(name, Date.now())
  const pending = Promise.allSettled(list.map(fn => fn())).finally(() => mediaPending.delete(name))
  mediaPending.set(name, pending)
  return pending
}
let lastStatus = Date.now()
renderNotices()
showPane(location.hash.slice(1))
refresh()
setInterval(() => {
  if (document.hidden) return
  const now = Date.now()
  if (now - lastStatus >= 7500) { lastStatus = now; refresh() }
  if (activePane === 'logs' && !paused) pullLogs()
  if (now - (lastMedia.get(activePane) || 0) >= 14000) refreshMedia()
}, 2000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh() })
// Older handlers are preserved; always show failures instead of silently stopping in an async click handler.
window.addEventListener('unhandledrejection', e => { e.preventDefault(); toast('操作未确认，请检查控制台连接。') })
</script>
</body></html>`

async function healthy() {
  try {
    const res = await fetch(URL_LOCAL + '/api/webui/health', { signal: AbortSignal.timeout(750), redirect: 'error' })
    const data = await res.json()
    return res.ok && data.app === HEALTH && data.port === PORT && (!installed || data.install === installId)
  } catch { return false }
}
async function openConsole() {
  if (!await healthy()) {
    const child = spawn(NODE, [ENTRY], { cwd: HERE, windowsHide: true, detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    const until = Date.now() + 8000
    while (Date.now() < until && !await healthy()) {
      if (child.exitCode !== null) break
      await delay(200)
    }
  }
  if (!await healthy()) throw Error(`NapAtri 控制台没有就绪。请确认端口 ${PORT} 未被旧控制台或其他程序占用。`)
  const browserURL = installed ? URL_LOCAL + '/?intro=1' : URL_LOCAL
  await new Promise((resolve, reject) => execFile('cmd.exe', ['/d', '/c', 'start', '""', browserURL],
    { windowsHide: true, timeout: 6000 }, error => error ? reject(error) : resolve()))
  console.log(browserURL)
}

if (process.argv.includes('--open')) {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || major === 22 && minor < 13) {
    console.error('Node.js 22.13+ is required.'); process.exitCode = 1
  } else {
    try { await openConsole() } catch (error) { console.error(error.message); process.exitCode = 1 }
  }
} else {
  server.on('error', error => { console.error(`控制台无法监听 ${URL_LOCAL}：${error.code || error.message}`); process.exitCode = 1 })
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`NapAtri 控制台已启动：${URL_LOCAL}（控制 API：${API}）`)
    void astrBotConsole?.resume().catch(()=>{})
  })
}