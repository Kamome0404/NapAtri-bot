// Optional Tencent QR SDK is installed locally by choice, not bundled. The
// one-use, short-lived draft keeps returned AppSecret server-side until save.
import { randomUUID } from 'node:crypto'
import qrcode from 'qrcode-generator'
import { isOfficialAppId, validOfficialSecret } from './qq-access-config.mjs'
const TTL = 3 * 60_000
const sdkMissing = () => Error('未安装可选的腾讯扫码组件；可以直接手填 AppID / AppSecret。')
const allowedHosts = new Set(['q.qq.com','bot.q.qq.com','bot.qq.com'])
const checkUrl = value => {
  try {
    if (typeof value !== 'string' || value.length>1400) return ''
    const url = new URL(value)
    return url.protocol === 'https:' && allowedHosts.has(url.hostname) && !url.port && !url.username && !url.password ? url.href : ''
  } catch { return '' }
}
const qrImage = url => { const qr = qrcode(0,'M'); qr.addData(url); qr.make(); return qr.createDataURL(5,15) }

export function createOfficialQrDraft({ getSdk = () => import('@tencent-connect/qqbot-connector'), now = Date.now } = {}) {
  let current = null, pending = false
  const clear = (draft,state) => {
    if (!draft) return
    draft.state = state; draft.image = ''; draft.credentials = null
    clearTimeout(draft.timer)
    draft.controller.abort()
    try { draft.stop?.() } catch {}
  }
  const expire = () => { if (current && current.until <= now() && !['expired','cancelled','saved','error'].includes(current.state)) clear(current,'expired') }
  function describe(draft) { return { enrollment:draft.id,state:draft.state,image:draft.image || '',appId:draft.credentials?.appId || '' } }
  async function start() {
    expire()
    if (pending || current && ['creating','waiting','bound'].includes(current.state)) throw Error('已有一个官方绑定在进行。先保存或取消。')
    pending = true
    try {
      let sdk
      try { sdk = await getSdk() } catch { throw sdkMissing() }
      if (typeof sdk?.startQrConnect !== 'function') throw sdkMissing()
      const draft = {id:randomUUID(),state:'creating',until:now()+TTL,controller:new AbortController(),image:'',credentials:null}; current = draft
      draft.timer = setTimeout(expire,TTL); draft.timer.unref?.()
      const live = () => current === draft && ['creating','waiting'].includes(draft.state) && draft.until > now()
      try {
        draft.stop = sdk.startQrConnect({
          onQrDisplayed(url) {
            if (!live()) return
            try { const link = checkUrl(url); if (!link) throw Error('untrusted QR'); draft.image=qrImage(link); draft.state='waiting' }
            catch { clear(draft,'error') }
          },
          onQrExpired() { if (live()) { draft.image=''; draft.state='creating' } },
          onSuccess(offers) {
            if (!live()) return
            if (!Array.isArray(offers) || offers.length!==1 || !isOfficialAppId(offers[0]?.appId) || !validOfficialSecret(offers[0]?.appSecret)) { clear(draft,'error'); return }
            const {appId,appSecret}=offers[0]
            draft.image=''; draft.credentials={appId,appSecret}; draft.state='bound'
            draft.controller.abort()
          },
          onFailure() { if (live()) clear(draft,'error') },
        },{ displayQrCodeToConsole:false, signal:draft.controller.signal })
      } catch { clear(draft,'error') }
      return describe(draft)
    } finally {pending=false}
  }
  const get = id => { expire(); return current && current.id===id ? current : null }
  return {
    start, busy() { expire();return pending || !!current && ['creating','waiting','bound'].includes(current.state) },
    status(id) { const row=get(id);return row ? describe(row) : null },
    cancel(id) { const row=get(id);if(!row)return false;clear(row,'cancelled');return true },
    credentials(id) { const row=get(id);return row?.state==='bound' ? {...row.credentials} : null },
    consumed(id) { const row=get(id);if(row?.state==='bound')clear(row,'saved') },
  }
}
