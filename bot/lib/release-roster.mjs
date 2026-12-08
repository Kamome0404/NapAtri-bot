// Release-only bootstrap and current-login roster. It does not send QQ
// messages, persist contacts, manage QQ processes or grant memory/administrator rights.
import { randomUUID } from 'node:crypto'
import { isQqId, gatewayUrl, gatewayNeedsToken } from './release-runtime.mjs'
import { oneBotSucceeded } from '../atri-pilot/portable-memory-core/onebot-receipt.mjs'

const KIND = Object.freeze({ groups: ['group_list','group_id'], friends: ['friend_list','user_id'] })
const endpointError = message => Object.assign(new Error(message), { code: 'napcat_unconfirmed' })
export function oneBotQq(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return ''
  return (typeof value === 'string' || typeof value === 'number') && isQqId(String(value)) ? String(value) : ''
}
export function napcatSocketUrl(settings) {
  const base = gatewayUrl(settings?.wsUrl)
  const token = typeof settings?.token === 'string' ? settings.token.trim() : ''
  if (!base || token.length > 300 || /[\x00-\x1f\x7f]/u.test(token) || (!token && gatewayNeedsToken(base))) throw endpointError('请确认 NapCat 地址与访问令牌。')
  const url = new URL(base)
  if (token) url.searchParams.set('access_token', token)
  return url.href
}
export function verifiedNapcatId(frame) {
  return oneBotSucceeded(frame) ? oneBotQq(frame?.data?.user_id) : ''
}
export function readNapcatIdentity(settings, { WebSocketImpl = globalThis.WebSocket, timeout = 5000 } = {}) {
  const url = napcatSocketUrl(settings)
  if (typeof WebSocketImpl !== 'function') throw endpointError('当前 Node.js 没有 WebSocket 支持。')
  return new Promise((resolve, reject) => {
    let socket
    try { socket = new WebSocketImpl(url) } catch { reject(endpointError('未能连接 NapCat，检查是否已登录并开启正向 WebSocket。')); return }
    const echo = 'release-login-' + randomUUID()
    let done = false
    const finish = (error, id) => {
      if (done) return
      done = true; clearTimeout(timer)
      try { socket.close() } catch {}
      if (error) reject(error); else resolve(id)
    }
    const unavailable = () => finish(endpointError('未确认 NapCat 已登录，或正向 WebSocket / 访问令牌不可用。'))
    const timer = setTimeout(unavailable, timeout)
    socket.addEventListener('open', () => {
      try { socket.send(JSON.stringify({ action:'get_login_info', params:{}, echo })) } catch { unavailable() }
    }, { once:true })
    socket.addEventListener('message', ev => {
      if (typeof ev.data !== 'string' || ev.data.length > 64_000) return
      let frame
      try { frame = JSON.parse(ev.data) } catch { return }
      if (frame?.echo !== echo) return
      const id = verifiedNapcatId(frame)
      if (!id) unavailable(); else finish(null,id)
    })
    socket.addEventListener('error', unavailable, { once:true })
    socket.addEventListener('close', unavailable, { once:true })
  })
}
const compact = value => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu,'').trim().slice(0,120) : ''
export function parseNapcatRoster(kind, response) {
  if (!Object.hasOwn(KIND,kind) || !oneBotSucceeded(response)) throw endpointError('OneBot 未确认名单查询成功。')
  const [snake,idKey] = KIND[kind], payload = response.data
  const rows = Array.isArray(payload) ? payload : payload?.[kind] ?? payload?.[snake]
  if (!Array.isArray(rows) || rows.length > 25000) throw endpointError('OneBot 返回的名单格式不可用。')
  const result = new Map()
  for (const raw of rows) {
    const id = oneBotQq(raw?.[idKey])
    if (!id || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw endpointError('拿到的名单中有无法核验的 QQ 标识。')
    const nick = compact(raw.nickname), remark = compact(raw.remark)
    const row = kind === 'groups' ? { gid:id, name:compact(raw.group_name) || id,
      count:Number.isSafeInteger(raw.member_count) && raw.member_count >= 0 ? raw.member_count : null } : { uid:id, name:remark || nick || id, nick }
    if (!result.has(id)) result.set(id,Object.freeze(row))
  }
  return result
}
const fresh = () => ({ groups:{rows:null,tryAt:0,okAt:0,error:'',revision:0,version:0}, friends:{rows:null,tryAt:0,okAt:0,error:'',revision:0,version:0} })
export function createNapcatRoster(expected, { now = Date.now } = {}) {
  if (!isQqId(expected)) throw Error('roster requires a verified account')
  let session = null, slots = fresh(), stamp = ''
  const isCurrent = key => !!session && key === session
  function attach(key,id) {
    if (!key || id !== expected) return false
    session = key; slots = fresh(); stamp = randomUUID(); return true
  }
  function detach(key) {
    if (isCurrent(key)) { session = null; slots = fresh(); stamp = '' }
  }
  function invalidate(key,kind,id) {
    if (!isCurrent(key) || !Object.hasOwn(KIND,kind)) return false
    const slot = slots[kind]
    ++slot.revision; ++slot.version // stale in-flight snapshots cannot resurrect removed membership
    if (id) slot.rows?.delete(id)
    return true
  }
  async function refresh(key,kind,request) {
    if (!isCurrent(key) || !Object.hasOwn(KIND,kind)) return false
    const slot = slots[kind], rev = ++slot.revision
    slot.tryAt = now()
    const current = () => isCurrent(key) && slot === slots[kind] && rev === slot.revision
    try {
      const data = parseNapcatRoster(kind, await request())
      if (!current()) return false
      slot.rows = data; slot.okAt = now(); slot.error = ''; ++slot.version; return true
    } catch {
      if (current()) slot.error = '名单查询未确认，将继续重试'
      return false
    }
  }
  function forget(kind,key) { if (!isCurrent(key) || !Object.hasOwn(KIND,kind)) return; slots[kind]={rows:null,tryAt:0,okAt:0,error:'',revision:0,version:0}; stamp = randomUUID() }
  const snapshot = kind => session && slots[kind]?.rows ? stamp + ':' + kind + ':' + slots[kind].version : ''
  const rows = kind => slots[kind]?.rows ? [...slots[kind].rows.values()] : null
  const has = (kind,id) => slots[kind]?.rows?.has(String(id)) === true
  function status() {
    return Object.fromEntries(Object.entries(slots).map(([kind,s]) => [kind, { state: !session ? 'offline' : !s.rows ? s.error ? 'retrying' : 'loading' : s.error ? 'refreshing' : 'ready',
      count: s.rows?.size ?? null, lastSuccessAt: s.okAt || null }]))
  }
  return { attach,detach,refresh,invalidate,has,rows,status,isCurrent,forget,snapshot }
}

export function rosterMayReply(policy, kind, id, present) {
  const key = kind === 'groups' ? 'allowGroups' : kind === 'friends' ? 'allowFriends' : ''
  return !!key && policy?.sync?.[kind] === true && present === true && isQqId(id) && (policy[key] || []).includes(id)
}
export function changeRosterGrant(policy, kind, op, target, known) {
  if (!Object.hasOwn(KIND,kind) || !['grant','revoke','grant-visible','revoke-all'].includes(op)) throw Error('会话授权参数无效。')
  if (!policy.sync[kind]) throw Error('先由使用者授权同步。')
  const field = kind === 'groups' ? 'allowGroups' : 'allowFriends', next = new Set(policy[field])
  if (op === 'revoke-all') return { ...policy, [field]:[] }
  if (op === 'grant-visible') {
    for (const id of known) if (isQqId(id)) next.add(id)
  } else {
    if (!isQqId(target) || (op === 'grant' && !known.includes(target))) throw Error('目标不在本次核验的名单。')
    if (op === 'grant') next.add(target); else next.delete(target)
  }
  return { ...policy, [field]:[...next] }
}

// Preview never submits. The one-use ticket is bound to the exact login and
// exact targets. An unknown receipt stops the remaining sends, with no retry.
export function createManualGroupBroadcast({ current, choose, transmit, now = Date.now, pause = ms => new Promise(r => setTimeout(r,ms)) }) {
  let pending = null, sending = false
  function preview(login, ids, text) {
    if (!current(login) || sending || !Array.isArray(ids) || !ids.length || ids.length > 10 ||
        new Set(ids).size !== ids.length || ids.some(x => !isQqId(x)) || typeof text !== 'string' || !text.trim() ||
        text.length > 1200 || /\[CQ:|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/iu.test(text)) throw Error('请填写 1–10 个已授权群和不超过 1200 字的纯文本。')
    const groups = ids.map(id => choose(login,id))
    if (groups.some(x => !x)) throw Error('所选群没有仍然有效的回复和群发许可。')
    const token = randomUUID()
    pending = { login, token, ids:[...ids], text:text.trim(), until:now()+90000 }
    return { token, groups, text:pending.text }
  }
  async function commit(login, token) {
    if (sending || !pending || pending.login !== login || token !== pending.token || now() >= pending.until || !current(login)) {
      throw Error('确认已过期或不再属于当前账号，请重新预览。')
    }
    const draft = pending; pending = null; sending = true
    const results = []
    try {
      for (const gid of draft.ids) {
        if (!current(login) || !choose(login,gid)) { results.push({gid,status:'no_permission'}); break }
        try {
          const receipt = await transmit(draft.text,gid,login)
          if (!receipt) { results.push({gid,status:'unconfirmed'}); break }
          results.push({gid,status:'confirmed',receipt})
        } catch { results.push({gid,status:'unconfirmed'}); break }
        if (results.length < draft.ids.length) await pause(450)
      }
      return { results, unattempted:draft.ids.length-results.length }
    } finally { sending = false }
  }
  return { preview,commit }
}
