// NapCat creates onebot11_<uin>.json on its first login with an empty network
// block. A successful QQ login therefore does not mean the OneBot WebSocket
// server exists. This module repairs that one local setting before NapAtri
// starts its forward connection. It only touches a NapCat directory the
// operator already selected, only for a loopback ws:// endpoint, and only
// adds/enables the matching WebSocket server.
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { connect } from 'node:net'

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const SERVER = {
  name: 'websocket-server', enable: true, host: '127.0.0.1', port: 0,
  messagePostFormat: 'array', reportSelfMessage: false, token: '',
  enableForcePushEvent: true, debug: false, heartInterval: 30000,
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const dict = value => !!value && typeof value === 'object' && !Array.isArray(value)
const readJson = (file, fallback = {}) => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback } }
const digest = text => createHash('sha256').update(text).digest('hex')

function localTarget(wsUrl) {
  try {
    const url = new URL(String(wsUrl || '').trim())
    if (url.protocol !== 'ws:' || !LOOPBACK.has(url.hostname) || url.username || url.password || url.search || url.hash) return null
    const port = Number(url.port || 80)
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? { host: '127.0.0.1', port } : null
  } catch { return null }
}

function portOpen(host, port, timeoutMs = 700) {
  return new Promise(resolve => {
    const socket = connect({ host, port })
    let settled = false
    const finish = value => { if (settled) return; settled = true; socket.destroy(); resolve(value) }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function waitPort(host, port, timeoutMs) {
  const end = Date.now() + Math.max(0, timeoutMs)
  do {
    if (await portOpen(host, port, 500)) return true
    await sleep(250)
  } while (Date.now() < end)
  return false
}

function ensureServer(config, target, token) {
  const cfg = dict(config) ? config : {}
  const network = dict(cfg.network) ? cfg.network : (cfg.network = {})
  const list = Array.isArray(network.websocketServers) ? network.websocketServers : (network.websocketServers = [])
  const row = list.find(item => dict(item) && Number(item.port) === target.port)
  if (!row) {
    list.push({ ...SERVER, port: target.port, token: String(token || '') })
    return { config: cfg, changed: true }
  }
  let changed = false
  const set = (key, value) => { if (row[key] !== value) { row[key] = value; changed = true } }
  set('enable', true)
  set('port', target.port)
  set('messagePostFormat', 'array')
  set('enableForcePushEvent', true)
  set('heartInterval', 30000)
  if (!row.host || !LOOPBACK.has(String(row.host))) set('host', '127.0.0.1')
  if (!row.name) set('name', 'websocket-server')
  // Keep an existing token; only a newly-created entry uses the selected one.
  if (!row.token && token) set('token', String(token))
  return { config: cfg, changed }
}

function accountConfig(configDir, expectedBot, webui) {
  const names = []
  const prefer = String(expectedBot || webui?.autoLoginAccount || '')
  if (/^[1-9][0-9]{4,19}$/u.test(prefer)) names.push(`onebot11_${prefer}.json`)
  try { names.push(...readdirSync(configDir).filter(name => /^onebot11_[1-9][0-9]{4,19}\.json$/u.test(name))) } catch {}
  const unique = [...new Set(names)].map(name => join(configDir, name))
  unique.sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs } catch { return 0 }
  })
  return unique[0] || ''
}

async function httpJson(base, path, body, token) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  const response = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body || {}), redirect: 'error', signal: AbortSignal.timeout(3500) })
  const text = await response.text()
  let value
  try { value = JSON.parse(text) } catch { throw Error('NapCat WebUI 返回了无法解析的内容') }
  if (!response.ok || value?.code !== 0) throw Error(String(value?.message || `NapCat WebUI HTTP ${response.status}`).slice(0, 160))
  return value.data
}

async function login(base, token) {
  if (!token) throw Error('NapCat WebUI 令牌为空')
  const data = await httpJson(base, '/api/auth/login', { hash: digest(token + '.napcat') })
  const credential = String(data?.Credential || '')
  if (!credential) throw Error('NapCat WebUI 没有返回登录凭据')
  return credential
}

function saveAccount(file, config) {
  const backup = file + '.napatri.bak'
  if (!existsSync(backup)) copyFileSync(file, backup)
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n', 'utf8')
}

export async function ensureNapCatOneBot({ launcherPath, wsUrl, expectedBot = '', token = '', timeoutMs = 7000 } = {}) {
  const target = localTarget(wsUrl)
  if (!target) return { ok: true, skipped: true, changed: false, msg: '' }
  if (await portOpen(target.host, target.port)) return { ok: true, already: true, changed: false, msg: '' }

  const shell = String(launcherPath || '').trim()
  if (!shell || !existsSync(shell)) {
    return { ok: false, changed: false, msg: `NapCat 目录不存在：${shell || '未填写'}。请先在「QQ 接入」选择正确的安装目录。` }
  }
  const configDir = join(shell, 'config')
  if (!existsSync(configDir)) {
    return { ok: false, changed: false, msg: '没有找到 NapCat 的 config 目录；请确认选中的是 NapCat.Shell 目录。' }
  }
  const webui = readJson(join(configDir, 'webui.json'), {})
  const file = accountConfig(configDir, expectedBot, webui)
  let fileChanged = false
  let account = ''
  if (file) {
    account = file.replace(/^.*onebot11_([0-9]+)\.json$/u, '$1')
    const config = readJson(file, {})
    const normalized = ensureServer(config, target, token)
    if (normalized.changed) {
      try { saveAccount(file, normalized.config); fileChanged = true }
      catch (error) { return { ok: false, changed: false, msg: '无法写入 NapCat 的 OneBot 配置：' + String(error?.message || error).slice(0, 120) } }
    }
  }

  const port = Number(webui?.port) || 6099
  const base = `http://127.0.0.1:${port}`
  try {
    const credential = await login(base, String(webui?.token || ''))
    const live = await httpJson(base, '/api/OB11Config/GetConfig', {}, credential)
    const normalized = ensureServer(live, target, token)
    // SetConfig is also the reload trigger. The port was closed when this
    // function started, so apply even when the live JSON already looked right.
    await httpJson(base, '/api/OB11Config/SetConfig', { config: JSON.stringify(normalized.config) }, credential)
    if (await waitPort(target.host, target.port, timeoutMs)) {
      return { ok: true, changed: true, account, msg: `已自动开启 NapCat 的 OneBot WebSocket：${target.host}:${target.port}` }
    }
    return { ok: false, changed: true, account, msg: `OneBot 配置已写入，但 ${target.host}:${target.port} 还没有监听。请重启 NapCat 后再试。` }
  } catch (error) {
    const reason = String(error?.message || error).slice(0, 160)
    if (fileChanged) {
      return { ok: false, changed: true, account, msg: `已写入 ${file ? 'onebot11_' + account + '.json' : 'NapCat 配置'}，但无法让运行中的 NapCat 立即加载（${reason}）。请重启 NapCat 后再试。` }
    }
    return { ok: false, changed: false, account, msg: `NapCat 已登录，但 ${target.host}:${target.port} 没有监听，且自动开启失败（${reason}）。请打开 NapCat WebUI → 网络配置，添加 WebSocket 服务器 ${target.host}:${target.port}。` }
  }
}
