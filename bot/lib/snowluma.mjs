// SnowLuma stays an external OneBot v11 server. Check both actions on the
// same socket: an open port or QQ login alone cannot distinguish NapCat.
import { randomUUID } from 'node:crypto'
import { napcatSocketUrl, verifiedNapcatId } from './release-roster.mjs'
import { oneBotSucceeded } from '../atri-pilot/portable-memory-core/onebot-receipt.mjs'

export function checkSnowLumaVersion(reply) {
  if (!oneBotSucceeded(reply) || reply.data?.app_name !== 'SnowLuma' || !/^v?11$/i.test(String(reply.data.protocol_version))) {
    throw Object.assign(Error('这个地址不是 SnowLuma OneBot v11。请检查端口是否被 NapCat 等程序占用。'), {code:'snowluma_wrong_service'})
  }
}

export function checkNapCatVersion(reply){
  const data=reply?.data
  if(!oneBotSucceeded(reply)||!/^NapCat(?:\.OneBot)?$/i.test(String(data?.app_name)) || (data.protocol_version!=null && !/^v?11$/i.test(String(data.protocol_version)))){
    throw Object.assign(Error('当前端口不是 NapCat OneBot v11，请检查所选接入和服务端口。'),{code:'napcat_wrong_service'})
  }
}
export const probeSnowLuma=row=>probe(row,'SnowLuma',checkSnowLumaVersion)
export const probeNapCat=row=>probe(row,'NapCat',checkNapCatVersion)
function probe(row,provider,checkVersion) {
  const url = napcatSocketUrl(row)
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    let action, echo, done = false
    const finish = (error, account) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { socket.close() } catch {}
      if (error) reject(error); else resolve(account)
    }
    const failed = () => finish(Error('未连通 '+provider+'。请确认已登录、WS 服务已启用，地址和令牌与该账号一致。'))
    const timer = setTimeout(failed, 5000)
    function request(name) {
      action = name; echo = randomUUID()
      try { socket.send(JSON.stringify({action, params:{}, echo})) } catch { failed() }
    }
    socket.addEventListener('error', failed, {once:true})
    socket.addEventListener('close', failed, {once:true})
    socket.addEventListener('open', () => { if (!done) request('get_version_info') }, {once:true})
    socket.addEventListener('message', ({data}) => {
      if (done || typeof data !== 'string' || data.length > 64000) return
      let reply
      try { reply = JSON.parse(data) } catch { return }
      if (!echo || reply?.echo !== echo) return
      if (action === 'get_version_info') {
        try { checkVersion(reply) } catch (e) { return finish(e) }
        return request('get_login_info')
      }
      const id = verifiedNapcatId(reply)
      if (!id) return finish(Error('已连接 '+provider+'，但尚未确认登录的 QQ。'))
      if (row.expectedBot && id !== row.expectedBot) return finish(Object.assign(Error('登录账号与固定机器人 QQ 不符，请切换账号或重新导入。'),{code:provider==='NapCat'?'napcat_wrong_account':'snowluma_wrong_account'}))
      finish(null, id)
    })
  })
}
