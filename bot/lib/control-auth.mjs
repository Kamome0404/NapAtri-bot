// 本地控制认证：Bearer token + Host/Origin 校验。只用于新增敏感路由。
import { timingSafeEqual } from 'node:crypto'

export function createControlAuth({ token = '', host = '', origin = '' } = {}) {
  function check(req) {
    if (!token || token.length < 32) return { ok: false, code: 503, error: 'owner_auth_required' }
    const auth = String(req?.headers?.authorization || '')
    if (!/^Bearer\s+/i.test(auth)) return { ok: false, code: 401, error: 'owner_auth_required' }
    const given = auth.replace(/^Bearer\s+/i, '').trim()
    const a = Buffer.from(token), b = Buffer.from(given)
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, code: 401, error: 'invalid_token' }
    if (host && String(req?.headers?.host || '') !== host) return { ok: false, code: 403, error: 'invalid_host' }
    const org = String(req?.headers?.origin || '')
    if (org && org !== origin) return { ok: false, code: 403, error: 'invalid_origin' }
    return { ok: true }
  }
  return { check }
}
