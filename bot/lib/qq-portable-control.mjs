// Portable instance owns one lease before *any* QQ login/listener. While a
// reverse peer is still missing we serve status/quit on the same control port
// the existing host will subsequently use, not a second runtime.
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createControlAuth } from './control-auth.mjs'
import { installationKey } from './release-runtime.mjs'

export function acquirePortableQqLease(home) {
  const file = join(home, 'data', 'bot.lock'), value = String(process.pid)
  mkdirSync(dirname(file), { recursive: true })
  // P2：残留锁要能自动识别。只有"锁里的 pid 仍活着"才算真的被占用。
  const stale = () => {
    try {
      const prior = Number(readFileSync(file, 'utf8').trim())
      if (!Number.isInteger(prior) || prior <= 0) return true
      try { process.kill(prior, 0); return false } catch (err) { return err?.code === 'ESRCH' }
    } catch { return true }
  }
  try { writeFileSync(file, value, { flag:'wx', mode:0o600 }) }
  catch (err) {
    if (err.code !== 'EEXIST') throw Error('无法建立 NapAtri 单实例锁。')
    if (!stale()) throw Error('同一安装已有接入在运行或留下了待核验的锁。请勿强行切换。')
    try { unlinkSync(file) } catch {}
    try { writeFileSync(file, value, { flag:'wx', mode:0o600 }) }
    catch { throw Error('同一安装已有接入在运行或留下了待核验的锁。请勿强行切换。') }
  }
  const release = () => { try { if (readFileSync(file, 'utf8') === value) unlinkSync(file) } catch {} }
  process.once('exit', release)
  return release
}

export async function readControlJson(req, limit = 8192) {
  let bytes = 0
  const chunks = []
  for await (const chunk of req) {
    bytes += chunk.byteLength
    if (bytes > limit) throw Error('请求正文过大。')
    chunks.push(chunk)
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('请求必须为 JSON 对象。')
  return value
}

export async function openPortableQqControl({ home, cfg, connection, boot, getState, onOther, onStop, logs = () => [] }) {
  const port = cfg.webui?.apiPort ?? 3210, uiPort = cfg.webui?.uiPort ?? cfg.webui?.port ?? 3211
  const auth = createControlAuth({ token:cfg.webui?.controlToken, host:`127.0.0.1:${port}`, origin:`http://127.0.0.1:${uiPort}` })
  const install = { key:installationKey(home), profile:cfg.installation.profile, mode:connection.kind === 'official' ? 'official-text' : 'waiting-onebot',
    connection:{ id:connection.id, kind:connection.kind, ...(connection.kind === 'onebot' ? { direction:connection.direction } : {}) } }
  let delegate, stopping = false
  const json = (res, code, data) => { if (!res.destroyed && !res.headersSent) res.writeHead(code, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'}).end(JSON.stringify(data)) }
  const server = createServer({ requestTimeout:10_000, maxHeaderSize:8192 }, async (req, res) => {
    if (delegate) { await delegate(req,res); return }
    const check = auth.check(req)
    if (!check.ok) return json(res,check.code,{ok:false,error:check.error})
    try {
      const url = new URL(req.url,'http://127.0.0.1'), path = url.pathname
      if (req.method === 'GET' && path === '/api/status') {
        const state = getState()
        return json(res,200,{ ok:true, connected:state.connected === true, account:state.account ?? null, connectionState:state.state,
          lastError:state.lastError || '', boot, groupRuntime:null, model:cfg.llm?.model, install })
      }
      if (req.method === 'GET' && path === '/api/log') return json(res,200,{ok:true,lines:logs().slice(-150)})
      if (req.method === 'POST' && path === '/api/bot/quit') {
        json(res,200,{ok:true,accepted:true})
        if (!stopping) { stopping = true; setImmediate(() => onStop()) }
        return
      }
      const result = await onOther?.(req, url)
      if (result) return json(res,result.status,result.body)
      return json(res,409,{ok:false,error:'connection_capability_unavailable',msg:'当前接入方式或阶段不支持该操作。'})
    } catch { json(res,400,{ok:false,msg:'请求不符合当前接入要求。'}) }
  })
  await new Promise((resolve,reject) => {
    server.once('error',reject)
    server.listen(port,'127.0.0.1',() => { server.off('error',reject); resolve() })
  })
  return {
    handoff(fn) { if (typeof fn !== 'function' || delegate || stopping) throw Error('控制接口不允许重复切换。'); delegate = fn },
    close() { return new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()) }) },
  }
}
