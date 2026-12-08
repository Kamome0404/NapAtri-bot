// Loopback OneBot v11 reverse Universal socket. Keep this separate from the
// WebUI and its bearer. Never accept a replacement while a peer is connected.
import { createServer } from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { REVERSE_PATH } from './qq-access-config.mjs'
import { verifiedNapcatId } from './release-roster.mjs'
const OPEN = 1
const SECRET = /^[A-Za-z0-9_-]{32,128}$/u
const validQq = /^[1-9]\d{4,19}$/u
const limit = 8 * 1024 * 1024
function equal(given, expected) {
  if (typeof given !== 'string' || !SECRET.test(given)) return false
  const a = Buffer.from(given), b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function startOneBotReverse({ port, token, expectedBot = '' }, { handshakeMs = 5_000 } = {}) {
  // Port 0 is only useful for a programmatic test; the install validator never
  // persists it. This server has no handlers for private files or control APIs.
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !SECRET.test(token ?? '') || (expectedBot && !validQq.test(expectedBot))) {
    throw Error('OneBot 反向参数无效。')
  }
  const http = createServer({ requestTimeout: 8_000, headersTimeout: 6_000, maxHeaderSize: 8192 }, (_req, res) => {
    res.writeHead(404, { 'content-type':'text/plain', 'cache-control':'no-store', connection:'close' }).end('OneBot reverse only')
  })
  const wss = new WebSocketServer({ noServer: true, maxPayload: limit, perMessageDeflate: false })
  let socket, proof, stopped = false, lastError = '', pinned = expectedBot
  const subscribers = new Set()
  const deliver = fn => {
    if (proof && socket?.readyState === OPEN && !stopped) {
      try { fn(socket, proof) } catch { socket.close(1011, 'host rejected') }
    }
  }
  function identify(ws, suppliedSelf) {
    socket = ws; proof = null; lastError = ''
    const echo = 'reverse-identity-' + randomUUID()
    const fail = code => { lastError = code; ws.close(1008, 'identity refused') }
    const timer = setTimeout(() => { fail('identity_timeout'); ws.terminate() }, handshakeMs)
    timer.unref?.()
    const input = (raw, binary) => {
      let reply
      if (binary || raw.length > 64_000) return
      try { reply = JSON.parse(raw.toString('utf8')) } catch { return }
      if (reply?.echo !== echo) return
      const account = verifiedNapcatId(reply)
      if (!account || suppliedSelf && suppliedSelf !== account || pinned && pinned !== account) { fail('identity_mismatch'); return }
      if (ws !== socket || stopped || ws.readyState !== OPEN) return
      clearTimeout(timer); ws.off('message', input)
      pinned = account
      proof = Object.freeze({ account })
      for (const fn of [...subscribers]) deliver(fn)
    }
    ws.on('error', () => { if (!stopped) lastError ||= 'socket_error' })
    ws.once('close', () => { clearTimeout(timer); if (ws === socket) { socket = null; proof = null } })
    ws.on('message', input)
    ws.send(JSON.stringify({ action:'get_login_info', params:{}, echo }), err => { if (err) { lastError = 'identity_request_failed'; ws.terminate() } })
  }
  http.on('upgrade', (req, stream, head) => {
    const deny = code => { if (!stream.destroyed) stream.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`) }
    // No browser Origin or query token. Host is validated independently of the
    // token so a remotely initiated browser handshake stays out of this port.
    stream.on('error', () => {})
    const p = http.address()?.port
    if (stopped || req.method !== 'GET' || req.url !== REVERSE_PATH || req.headers.origin !== undefined ||
        !['127.0.0.1:' + p, 'localhost:' + p].includes(req.headers.host) || req.socket.remoteAddress !== '127.0.0.1') {
      return deny('403 Forbidden')
    }
    if (socket) return deny('409 Conflict')
    const authorization = req.headers.authorization
    if (typeof authorization !== 'string' || !/^Bearer /i.test(authorization) || !equal(authorization.slice(7), token)) {
      lastError = 'token_refused'; return deny('401 Unauthorized')
    }
    const role = req.headers['x-client-role'], suppliedSelf = req.headers['x-self-id']
    if (role != null && (typeof role !== 'string' || role.toLowerCase() !== 'universal') ||
        suppliedSelf != null && (typeof suppliedSelf !== 'string' || !validQq.test(suppliedSelf))) return deny('400 Bad Request')
    if (pinned && suppliedSelf && pinned !== suppliedSelf) { lastError = 'identity_mismatch'; return deny('403 Forbidden') }
    wss.handleUpgrade(req, stream, head, ws => identify(ws, suppliedSelf))
  })
  try {
    await new Promise((resolve, reject) => {
      const fail = err => reject(err)
      http.once('error', fail)
      http.listen(port, '127.0.0.1', () => { http.off('error', fail); resolve() })
    })
  } catch (err) { wss.close(); throw err }
  http.on('error', () => { lastError = 'listener_error' })
  function subscribe(fn) {
    if (stopped) return () => {}
    subscribers.add(fn); deliver(fn)
    return () => subscribers.delete(fn)
  }
  function waitForIdentity() {
    if (proof && socket?.readyState === OPEN) return Promise.resolve(proof)
    return new Promise(resolve => {
      const got = (_ws, identity) => { subscribers.delete(got); resolve(identity) }
      subscribers.add(got)
    })
  }
  async function close() {
    if (stopped) return
    stopped = true; proof = null; subscribers.clear()
    socket?.terminate(); wss.close()
    await new Promise(resolve => http.close(() => resolve()))
  }
  return { subscribe, waitForIdentity, close, status: () => ({
    state: stopped ? 'stopped' : proof ? 'identity_verified' : socket ? 'verifying' : 'waiting_peer', lastError,
    port: http.address()?.port || port,
  }) }
}
