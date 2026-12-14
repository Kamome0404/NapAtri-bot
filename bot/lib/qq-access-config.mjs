// Portable installation registry. The selector is a single ID, never a list of
// enabled services. Older installations keep their existing outbound OneBot path.
import { randomBytes, randomUUID } from 'node:crypto'

export const DEFAULT_QQ_CONNECTION = 'onebot-default'
export const REVERSE_PATH = '/onebot/v11/ws'
const PROFILE = /^(?:onebot-default|qq-[a-f0-9-]{36})$/u
const QQ_ID = /^[1-9]\d{4,19}$/u
const APP_ID = /^[1-9]\d{4,23}$/u
const SECRET = /^[\x21-\x7e]{1,300}$/u
const REVERSE_SECRET = /^[A-Za-z0-9_-]{32,128}$/u
const TYPES = ['official', 'onebot']
const LAUNCHERS = ['napcat', 'llonebot', 'snowluma', 'external']
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])
const dict = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const field = (value, max) => typeof value === 'string' && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value) ? value.trim() : null
const bad = message => Object.assign(Error(message), { code: 'qq_config_invalid' })
export const isOfficialAppId = value => typeof value === 'string' && APP_ID.test(value)
export const validOfficialSecret = value => typeof value === 'string' && SECRET.test(value)

export function qqForwardUrl(value) {
  try {
    const url = new URL(String(value || '').trim())
    if (!((url.protocol === 'ws:' && LOOPBACK.has(url.hostname)) || url.protocol === 'wss:') ||
        url.username || url.password || url.search || url.hash) return ''
    return url.href
  } catch { return '' }
}

export function readQqRegistry(cfg) {
  if (cfg.qqAccess === undefined) {
    const row = {
      id: DEFAULT_QQ_CONNECTION, label: '原有 NapCat', kind: 'onebot', direction: 'forward', launcher: 'napcat',
      wsUrl: typeof cfg.napcat?.wsUrl === 'string' ? cfg.napcat.wsUrl : '', token: typeof cfg.napcat?.token === 'string' ? cfg.napcat.token : '',
      expectedBot: cfg.installation?.botUid || '', launcherPath: '',
    }
    return { activeId: row.id, profiles: [row], active: row, legacy: true }
  }
  const { activeId, profiles } = cfg.qqAccess ?? {}
  if (!Array.isArray(profiles) || profiles.length < 1 || profiles.length > 12 || typeof activeId !== 'string') throw bad('QQ 接入配置损坏。')
  const normalized = profiles.map(row => {
    if (!dict(row) || !PROFILE.test(row.id ?? '') || !TYPES.includes(row.kind)) throw bad('QQ 接入配置类型或 ID 无效。')
    return normalize(row, row, { id: row.id, fromDisk: true })
  })
  const active = normalized.find(row => row.id === activeId)
  if (!active || new Set(normalized.map(row => row.id)).size !== normalized.length) throw bad('只允许唯一、有效的当前接入配置。')
  return { activeId, profiles: normalized, active, legacy: false }
}

function normalize(input, previous, { id, fromDisk = false } = {}) {
  const label = field(input.label, 50)
  if (!label || !TYPES.includes(input.kind)) throw bad('请填写接入名称和有效类型。')
  if (previous && previous.kind !== input.kind) throw bad('更换接入类型请新增配置，不可替换原身份。')
  if (input.kind === 'official') {
    if (!isOfficialAppId(input.appId)) throw bad('AppID 无效。')
    const given = field(input.appSecret ?? '', 300)
    const appSecret = given || (input.appId === previous?.appId ? previous?.appSecret : '')
    if (given === null || !validOfficialSecret(appSecret)) throw bad('请填写该 AppID 对应的 AppSecret。')
    return { id, label, kind: 'official', appId: input.appId, appSecret }
  }
  const expectedBot = field(input.expectedBot ?? '', 30), launcherPath = field(input.launcherPath ?? '', 520)
  if (expectedBot === null || (expectedBot && !QQ_ID.test(expectedBot)) || launcherPath === null || !LAUNCHERS.includes(input.launcher)) {
    throw bad('OneBot 账号或启动器设置无效。')
  }
  if (previous && (previous.launcher === 'snowluma') !== (input.launcher === 'snowluma')) throw bad('请新增独立的接入，避免覆盖原有账号及凭据。')
  if (input.launcher === 'snowluma' && (input.direction !== 'forward' || (launcherPath && (!/^[a-z]:[\\/]/i.test(launcherPath)||/[<>|*?:"]/u.test(launcherPath.slice(2)))))) throw bad('SnowLuma 需要本机正向 WS 服务和有效的本机安装目录。')
  const base = { id, label, kind: 'onebot', direction: input.direction, launcher: input.launcher, launcherPath, expectedBot }
  if (input.direction === 'reverse') {
    const { port } = input
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw bad('反向端口应为 1024–65535 的整数。')
    const token = previous?.direction === 'reverse' ? previous.token : fromDisk ? input.token : randomBytes(32).toString('hex')
    if (!REVERSE_SECRET.test(token ?? '')) throw bad('反向令牌无效。')
    return { ...base, port, token }
  }
  if (input.direction !== 'forward') throw bad('请选择 OneBot 正向或反向 WebSocket。')
  const wsUrl = qqForwardUrl(input.wsUrl)
  if (!wsUrl) throw bad('正向地址须为本机 ws:// 或受保护的 wss://，不要带查询串或凭据。')
  if (input.launcher === 'snowluma' && !LOOPBACK.has(new URL(wsUrl).hostname)) throw bad('SnowLuma 快速接入只连接本机 WS 服务。')
  const given = field(input.token ?? '', 300)
  const token = given || (previous?.direction === 'forward' && qqForwardUrl(previous.wsUrl) === wsUrl ? previous.token || '' : '')
  if (given === null || (token && !SECRET.test(token)) || (!LOOPBACK.has(new URL(wsUrl).hostname) && !token)) throw bad('正向令牌无效；非本机网关需要访问令牌。')
  return { ...base, wsUrl, token }
}

export function saveQqProfile(cfg, input, { activate = false } = {}) {
  if (!dict(input) || (input.id != null && typeof input.id !== 'string')) throw bad('缺少 QQ 接入资料。')
  const { activeId, profiles } = readQqRegistry(cfg)
  const previous = input.id ? profiles.find(row => row.id === input.id) : null
  if (input.id && !previous) throw bad('该接入配置不存在。')
  if (!previous && profiles.length >= 12) throw bad('最多保存 12 个接入配置。')
  // The implicit pre-registry row remains an available default when another
  // provider is added; it has the shipped loopback endpoint on a clean install.
  const row = normalize(input, previous, { id: previous?.id ?? 'qq-' + randomUUID() })
  const next = profiles.map(item => item.id === row.id ? row : item)
  if (!previous) next.push(row)
  const access = { activeId: activate ? row.id : activeId, profiles: next }
  readQqRegistry({ qqAccess: access })
  return { access, id: row.id }
}

export function selectQqProfile(cfg, id) {
  const { profiles } = readQqRegistry(cfg)
  if (!profiles.some(row => row.id === id)) throw bad('该接入配置不存在。')
  return { activeId: id, profiles }
}

export function describeQqProfile(row) {
  const common = { id: row.id, label: row.label, kind: row.kind }
  if (row.kind === 'official') return { ...common, appId: row.appId, configured: !!row.appSecret }
  const reverse = row.direction === 'reverse'
  return { ...common, direction: row.direction, launcher: row.launcher, launcherPath: row.launcherPath,
    expectedBot: row.expectedBot, port: reverse ? row.port : null, configured: !!row.token,
    url: reverse ? `ws://127.0.0.1:${row.port}${REVERSE_PATH}` : qqForwardUrl(row.wsUrl) }
}

export function oneBotBootConfig(cfg, row) {
  if (row.kind !== 'onebot') throw bad('当前选择的不是 OneBot 连接。')
  return { ...cfg, napcat: { ...cfg.napcat, wsUrl: row.direction === 'forward' ? row.wsUrl : undefined, token: row.token },
    installation: { ...cfg.installation, botUid: row.expectedBot } }
}
