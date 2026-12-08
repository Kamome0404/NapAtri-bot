// Optional local AstrBot host. Verified OneBot commands use native events;
// the old v1 text route remains available with its original opaque identity.
import { spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createNativeRuntimeLink } from './portable-astrbot-runtime.mjs'
import { planDecoratedResult } from './portable-astrbot-send.mjs'

const PROTOCOL = 'napatri-astrbot-v1', VERSION = '4.30.3'
const PIP_INDEXES = Object.freeze(new Set([
  'https://pypi.tuna.tsinghua.edu.cn/simple',
  'https://repo.huaweicloud.com/repository/pypi/simple',
  'https://pypi.org/simple',
]))
const TOKEN = /^[a-f\d]{64}$/u, NONCE = /^[a-f\d]{32}$/u
const qq = v => /^[1-9]\d{4,19}$/u.test(v)
const mid = v => /^-?[1-9]\d{0,19}$/u.test(v)
const literal = s => typeof s === 'string' && !!s.trim() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(s)
const offline = () => ({ok:false, state:'offline', msg:'AstrBot 插件组件未运行。普通聊天不受影响。'})
const VIEW_JWT = '[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+'
const VIEW_ASSET = new RegExp('^/api/v1/plugins/[^/]+/views/[^/]+/_t/'+VIEW_JWT+'/')
const VIEW_API = new RegExp('^/api/astrbot/view-api/'+VIEW_JWT+'/.+')
// Only the official view asset namespace and the scoped plugin-relative API
// transport may carry a non-JSON response. No generic Dashboard proxy.
export function astrBotViewRequestKind(pathname){
  if(typeof pathname!=='string' || pathname.length>12000)return ''
  if(pathname==='/api/plugin/page/bridge-sdk.js'||VIEW_ASSET.test(pathname))return 'asset'
  if(VIEW_API.test(pathname))return 'api'
  return ''
}
/* 2026-12-07：首次安装的进度只靠文件系统估算。
   注意 pip 把 stdout 写进 component.log 时是块缓冲，装包阶段日志的 size/mtime 会一直冻结，
   所以这里不拿日志判断活性：总包数只从日志里解析一次，完成数看 site-packages 的 dist-info。 */
const LOG_READ_CAP = 1_000_000
const DIST_SUFFIX = '.dist-info'
const normalizeName = value => String(value).toLowerCase().replace(/[-.\s]+/gu, '_')
function readLogHead(file) {
  try {
    const size = statSync(file).size
    if (!size) return ''
    const want = Math.min(size, LOG_READ_CAP), buffer = Buffer.alloc(want), fd = openSync(file, 'r')
    let read = 0
    try { while (read < want) { const step = readSync(fd, buffer, read, want - read, read); if (!step) break; read += step } }
    finally { closeSync(fd) }
    return buffer.subarray(0, read).toString('utf8')
  } catch { return '' }
}
function packageNames(text) {
  let last = ''
  const scan = /Installing collected packages:[ \t]*(.+)$/gmu
  for (let hit; (hit = scan.exec(text));) last = hit[1]
  if (!last) return []
  const names = last.split(',').map(item => item.trim()).filter(item => item && item.length <= 120)
  return names.length >= 2 && names.length <= 4000 ? names : []
}
function installedNames(site) {
  const found = new Set()
  try {
    for (const entry of readdirSync(site)) {
      if (!entry.endsWith(DIST_SUFFIX)) continue
      const base = entry.slice(0, -DIST_SUFFIX.length).replace(/-\d[^-]*$/u, '')
      if (base) found.add(normalizeName(base))
    }
  } catch {}
  return found
}
const clockText = seconds => {
  const total = Math.max(0, Math.round(seconds))
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0')
}
export function createComponentProgress(root, { clock = Date.now, logFile = null, venvDir = null } = {}) {
  const pythonDir = venvDir || join(root, 'python')
  const siteDir = join(pythonDir, 'Lib', 'site-packages')
  const logPath = logFile || join(root, 'component.log')
  let packages = { names: [], labels: [], total: 0 }
  const watch = { samples: [], seen: new Set(), lastDone: -1, lastDoneAt: 0, recent: '' }
  function reset() {
    packages = { names: [], labels: [], total: 0 }
    watch.samples.length = 0; watch.seen = new Set(); watch.lastDone = -1; watch.lastDoneAt = 0; watch.recent = ''
  }
  function sample(startedAt = 0) {
    const at = clock(), elapsedSec = startedAt ? Math.max(0, Math.round((at - startedAt) / 1000)) : 0
    const base = { done: 0, total: 0, elapsedSec, etaSec: null, stalled: false }
    if (!existsSync(pythonDir)) return { ...base, phase: 'venv', percent: 2, text: '正在创建 Python 虚拟环境并引导 pip（不修改系统 Python）' }
    if (!packages.total) {
      const names = packageNames(readLogHead(logPath))
      if (names.length) packages = { labels: names, names: names.map(normalizeName), total: names.length }
    }
    const installed = installedNames(siteDir)
    const total = packages.total
    const done = total ? packages.names.reduce((acc, name) => acc + (installed.has(name) ? 1 : 0), 0) : 0
    let phase = 'venv', percent = 6, logText = ''
    if (total && existsSync(join(root, 'endpoint.json'))) { phase = 'host'; percent = 99 }
    else if (total && (done >= total || installed.has('astrbot'))) { phase = 'verify'; percent = 96 }
    else if (total) { phase = 'install'; percent = Math.min(95, 30 + 65 * (done / total)) }
    else {
      logText = readLogHead(logPath)
      if (/Collecting |Downloading |Looking in indexes/u.test(logText)) { phase = 'resolve'; percent = 15 }
    }
    if (phase === 'install') {
      const fresh = packages.labels.filter((label, index) => installed.has(packages.names[index]) && !watch.seen.has(packages.names[index]))
      for (const name of packages.names) if (installed.has(name)) watch.seen.add(name)
      if (fresh.length) watch.recent = fresh[fresh.length - 1]
      if (done !== watch.lastDone) { watch.lastDone = done; watch.lastDoneAt = at }
      watch.samples.push({ at, done })
      while (watch.samples.length > 40) watch.samples.shift()
      const older = watch.samples.find(item => at - item.at >= 20_000 && item.done <= done)
      const rate = older && at > older.at ? (done - older.done) / ((at - older.at) / 1000) : 0
      if (rate > 0 && done < total) {
        const etaSec = Math.max(5, Math.round((total - done) / rate))
        base.etaSec = etaSec
      }
    }
    let text
    if (phase === 'venv') text = '正在准备 Python 环境；还没开始写入依赖'
    else if (phase === 'resolve') text = '正在下载并解析依赖；pip 还没开始落盘'
    else if (phase === 'install') text = `正在安装依赖 ${done}/${total}` + (watch.recent ? ` · 刚装好 ${watch.recent}` : '')
    else if (phase === 'verify') text = '依赖已装完，正在做一致性检查'
    else text = '正在启动 AstrBot 组件'
    if (base.etaSec) text += ` · 约剩 ${base.etaSec >= 60 ? Math.round(base.etaSec / 60) + ' 分钟' : base.etaSec + ' 秒'}`
    if (elapsedSec) text += ` · 已用 ${clockText(elapsedSec)}`
    const stalled = phase === 'install' && total > done && watch.lastDoneAt > 0 && at - watch.lastDoneAt > 150_000
    if (stalled) text += ' · 已 2 分半没有新包完成，可能卡住了，可查看组件日志'
    return { ...base, done, total, phase, percent: Math.max(0, Math.min(99, Math.round(percent))), text, stalled }
  }
  return { reset, sample }
}

export function readAstrCommand(packet, bot){
  if (packet?.post_type !== 'message' || !['private','group'].includes(packet.message_type) ||
      !qq(bot) || String(packet.self_id ?? '') !== bot || !qq(String(packet.user_id ?? '')) || String(packet.user_id)===bot ||
      (packet.sender?.user_id != null && String(packet.sender.user_id)!==String(packet.user_id)) || !mid(String(packet.message_id ?? ''))) return ''
  const group = packet.message_type === 'group'
  if (group ? !qq(String(packet.group_id ?? '')) : packet.group_id != null) return ''
  if (!Array.isArray(packet.message) || packet.message.length>8) return ''
  let s='', mentions=0
  for(const p of packet.message){
    if(p?.type==='text' && typeof p.data?.text==='string') s+=p.data.text
    else if(group && p?.type==='at' && String(p.data?.qq)===bot && ++mentions===1) continue
    else return ''
  }
  s=s.trim()
  return s.length<=500 && /^\/[^/\s]/u.test(s) && literal(s) && !/[\r\n]/u.test(s) ? s : ''
}

export function createAstrBotBridge(home,{fetcher=fetch,now=Date.now,read=null}={}){
  const root=join(home,'data','astrbot-compat'), endpoint=join(root,'endpoint.json')
  const progress=createComponentProgress(root,{clock:now})
  let known, reading, starting, nativeLink
  const completed=new Map()
  function binding(){
    try {
      const dir=lstatSync(root), file=lstatSync(endpoint)
      if(!dir.isDirectory() || dir.isSymbolicLink() || !file.isFile() || file.isSymbolicLink() || file.size>2048) return null
      const v=read ? read() : JSON.parse(readFileSync(endpoint,'utf8'))
      if(v.protocol!==PROTOCOL || v.version!==VERSION || !TOKEN.test(v.token) || !NONCE.test(v.instance) ||
         !Number.isSafeInteger(v.port) || v.port<1024 || v.port>65535) return null
      return v
    } catch { return null }
  }
  async function request(bound,path,{method='GET',body,timeout=4500,signal}={}){
    const deadline=AbortSignal.timeout(timeout)
    const r=await fetcher('http://127.0.0.1:'+bound.port+path,{
      method,headers:{authorization:'Bearer '+bound.token,...(body===undefined?{}:{'content-type':'application/json'})},
      body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:signal?AbortSignal.any([signal,deadline]):deadline,
    })
    const chunks=[]; let bytes=0
    if(!r.headers.get('content-type')?.startsWith('application/json')) throw Error('unexpected host response')
    const typed=path==='/runtime/plain-decorating'&&body?.allowStructured===true||path==='/runtime/plain-request'&&body?.allowEntryResult===true
    const maxBytes=typed?12*1024*1024:2_000_000
    for await(const c of r.body){bytes+=c.length; if(bytes>maxBytes)throw Error('host response too large');chunks.push(c)}
    const data=JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if(!data || typeof data!=='object' || Array.isArray(data)) throw Error('invalid host response')
    if(!r.ok && data.ok!==false)throw Error('host request rejected')
    return data
  }
  async function identity(bound,{force=false}={}){
    if(!force && known?.instance===bound.instance && now()-known.at<1800) return known
    if(!force && reading?.instance===bound.instance) return reading.result
    const result=request(bound,'/status',{timeout:950}).then(v=>{
      if(v.ok!==true || v.protocol!==PROTOCOL || v.version!==VERSION || v.instance!==bound.instance || !Array.isArray(v.commands))return null
      return known={instance:bound.instance,at:now(),nativeViews:v.nativeViews===true,nativeRuntime:v.nativeRuntime?.protocol==='napatri-runtime-v1'?v.nativeRuntime:null,
        commandDiscovery:v.commandDiscovery==='napatri-sdk-command-discovery-v1'?v.commandDiscovery:null,
        sdkRegexCommands:Number.isSafeInteger(v.sdkRegexCommands)&&v.sdkRegexCommands>0?v.sdkRegexCommands:0,
        commands:v.commands.filter(s=>typeof s==='string'&&s.startsWith('/')&&s.length<=76).slice(0,4000)}
    },()=>null)
    reading={instance:bound.instance,result}
    try{return await result}finally{if(reading?.result===result)reading=null}
  }
  async function status(){
    const bound=binding(), state=bound && await identity(bound,{force:true})
    const phase=starting?.child ? 'starting' : (starting?.error || '')
    const detail=phase==='starting' ? progress.sample(starting?.at || 0) : null
    return state ? {ok:true,state:'ready',version:VERSION,nativeViews:state.nativeViews,nativeRuntime:state.nativeRuntime,commands:state.commands,
      commandDiscovery:state.commandDiscovery,sdkRegexCommands:state.sdkRegexCommands} :
      {...offline(),...(phase?{state:phase,msg:phase==='starting'?'正在准备本地插件组件；首次安装通常约 15–20 分钟，请勿重复点。':
        phase==='python_missing'?'找不到 Windows Python 3.12。安装后再点启动。':'插件组件未启动，详情见本机组件日志。'}:{}),version:VERSION,
      ...(detail?{progress:detail}:{})}
  }
  async function run({packet,text,role,bot,current,send,secret,deliverNative,canAtAll,canCrossGroup}){
    if(!text || current()!==true)return false
    const bound=binding()
    if(!bound)return false
    const context=await identity(bound)
    if(current()!==true)return true
    const command=text.replace(/\s+/gu,' ')
    const match=context?.commands.some(s=>command===s||command.startsWith(s+' '))
    if(!context||(!match&&(context.commandDiscovery!=='napatri-sdk-command-discovery-v1'||!context.sdkRegexCommands||
       !nativeLink?.nativeCommand(bound.instance,packet)||readAstrCommand(packet,bot)!==text)))return false
    const exact=String(packet.message_id), group=packet.message_type==='group', uid=String(packet.user_id)
    const conversation=group?String(packet.group_id):uid
    const eventKey=[role,bot,packet.message_type,conversation,uid,exact].join(':')
    const time=now()
    for(const [k,at] of completed){if(time-at<=15*60_000)break;completed.delete(k)}
    if(completed.has(eventKey) || completed.size>=4096)return true
    completed.set(eventKey,time)
    const opaque=(...parts)=>createHmac('sha256',secret).update(JSON.stringify([role,bot,...parts])).digest('hex').slice(0,32)
    const nonce=randomBytes(16).toString('hex')
    const native=nativeLink?.nativeCommand(bound.instance,packet)
    const stillCurrent=()=>current()===true&&binding()?.instance===bound.instance
    const writer=native?nativeLink.openCommandReply({instance:bound.instance,packet,current:stillCurrent,deliver:deliverNative,canAtAll,canCrossGroup}):null
    const body={text,kind:packet.message_type,nonce,...(!match?{discover:true}:{}),...(native?{native:writer?{...native,replyTicket:writer.ticket}:native}:{peer:opaque('peer',uid),scope:opaque(packet.message_type,conversation,uid)})}
    let data
    try{data=await request(bound,'/dispatch',{method:'POST',timeout:writer?30_000:6200,body}).catch(()=>null)}
    finally{writer?.close()}
    // A direct send might already have happened even when the final HTTP
    // reply is lost. Do not send fallback text or re-enter the language model.
    if(writer?.attempted()||writer&&!data)return true
    if(data?.ok===true && data.nonce===nonce && data.state==='no_match'){completed.delete(eventKey);return false}
    // Once owned by the plugin, never enter the model pipeline or retry on an ambiguous result.
    if(current()!==true || binding()?.instance!==bound.instance)return true
    if(data?.ok===true && data.nonce===nonce && data.state==='handled')return true
    const textResult=data?.ok===true && data.nonce===nonce && data.state==='reply' && literal(data.text) && data.text.length<=1600 ? data.text : ''
    const notice={conflict:'这条插件指令有重名，请在插件页核对。',argument_error:'插件指令的参数不对，请查看它的用法。',
      unsupported_result:'插件返回了这版还不能转发的内容。', busy:'插件组件正在处理另一项操作。',
      native_unavailable:'本次 OneBot 插件事件没有确认，请稍后重试。'}
    const message=textResult || (data?.nonce===nonce && Object.hasOwn(notice,data.state) ? notice[data.state] : '没有确认到这次插件结果。')
    // Sending permission and exact destination remain owned by NapAtri.
    await send(message)
    return true
  }
  async function plainWait({packets,current,signal,attachFollow}){
    if(!nativeLink||signal?.aborted||current()!==true||!Array.isArray(packets)||!packets.length||packets.length>8)return null
    const bound=binding(),members=bound&&packets.map(packet=>nativeLink.nativeEvent(bound.instance,packet))
    const kind=members?.[0]?.packet.message_type
    if(!members||!['private','group'].includes(kind)||members.some(row=>!row||!row.readScope||row.packet.message_type!==kind||row.lease!==members[0]?.lease))return null
    const lease=members[0].lease
    const stillCurrent=()=>!signal?.aborted&&current()===true&&binding()?.instance===bound.instance&&
      packets.every(packet=>nativeLink.nativeEvent(bound.instance,packet)?.lease===lease)
    const host=await identity(bound)
    const window=host?.nativeRuntime?.textWindow
    if(window?.protocol!=='napatri-plain-wait-v1'||kind==='group'&&!window.sourceKinds?.includes('group')||!stillCurrent())return null
    const grant=nativeLink.openWaitGrants(bound.instance,packets,stillCurrent)
    if(!grant)return null
    const nonce=randomBytes(16).toString('hex'), launchIds=members.map(row=>String(row.packet.message_id))
    const offered=[...launchIds]
    const liveFollowups=window.followupProtocol==='napatri-wait-followup-v1'&&typeof attachFollow==='function'
    let accepting=liveFollowups, result
    const cancel=()=>{
      if(liveFollowups&&binding()?.instance===bound.instance){
        void request(bound,'/runtime/plain-wait-cancel',{method:'POST',timeout:1500,body:{nonce,lease}}).catch(()=>null)
      }
    }
    signal?.addEventListener('abort',cancel,{once:true})
    try{
      const initial=request(bound,'/runtime/plain-wait',{method:'POST',timeout:83000,signal,body:{members:grant.members,nonce,liveFollowups}}).catch(()=>null)
      if(typeof attachFollow==='function')attachFollow(liveFollowups?async(packet,position)=>{
        if(!accepting||position!==offered.length||position>=8||!stillCurrent())return false
        const row=nativeLink.nativeEvent(bound.instance,packet), first=members[0].packet
        if(!row?.readScope||row.lease!==lease||row.packet.message_type!==kind||String(row.packet.user_id)!==String(first.user_id)||
          String(row.packet.group_id??'')!==String(first.group_id??''))return false
        const mid=String(row.packet.message_id)
        if(offered.includes(mid))return false
        const fresh=nativeLink.openWaitGrants(bound.instance,[packet],stillCurrent)
        if(!fresh)return false
        offered.push(mid)
        try{
          const joined=await request(bound,'/runtime/plain-wait-append',{method:'POST',timeout:2600,signal,
            body:{nonce,lease,position,member:fresh.members[0]}})
          return joined?.ok===true&&joined.id===mid&&joined.position===position&&stillCurrent()
        }catch{return false}finally{fresh.close()}
      }:null)
      result=await initial
    }catch{return null}finally{
      accepting=false
      signal?.removeEventListener('abort',cancel)
      grant.close()
    }
    if(result?.ok!==true||result.nonce!==nonce||!stillCurrent())return null
    const memberIds=Array.isArray(result.memberIds)?result.memberIds:liveFollowups?null:launchIds
    if(!memberIds||memberIds.length<launchIds.length||memberIds.length>offered.length||memberIds.some((id,i)=>id!==offered[i]))return null
    if(result.state==='stopped')return {stopped:true,current:stillCurrent,memberIds}
    if(result.state!=='ready'||typeof result.ticket!=='string'||!NONCE.test(result.ticket))return null
    let patch
    if(result.patch&&result.members===memberIds.length){
      const {system,before,after}=result.patch
      if(typeof system!=='string'||!Array.isArray(before)||!Array.isArray(after)||before.length>32||after.length>32||
        ![...before,...after].every(literal)||(system!==''&&!literal(system))||
        [system,...before,...after].reduce((sum,value)=>sum+Buffer.byteLength(value,'utf8'),0)>18000)return null
      patch={system,before,after}
    }else if(!liveFollowups&&literal(result.tail)&&Buffer.byteLength(result.tail,'utf8')<=18000&&result.followups===memberIds.length-1){
      patch={system:'',before:[],after:[result.tail]}
    }else return null
    let observed=false
    const afterModel=async(text,active)=>{
      if(observed||!stillCurrent()||active?.aborted)return null
      observed=true
      const reply=await request(bound,'/runtime/plain-wait-response',{method:'POST',timeout:2400,signal:active,
        body:{ticket:result.ticket,lease,text}}).catch(()=>null)
      return reply?.ok===true&&stillCurrent()?{stopped:reply.stopped===true}:null
    }
    return {patch,ticket:result.ticket,followups:result.followups,current:stillCurrent,afterModel,memberIds}
  }
  async function plainRequest({packet,texts,current,signal,waitTicket,structured=false,transient=false,allowEntryResult=false}){
    if(!nativeLink||current()!==true||signal?.aborted||!Array.isArray(texts)||!texts.length||texts.length>8||
      (structured?texts.length!==1||typeof texts[0]!=='string'||texts[0].includes('\0'):texts.some(t=>!literal(t))))return null
    const prompt=texts.join('\n')
    if(Buffer.byteLength(prompt,'utf8')>12000)return null
    const bound=binding(),source=bound&&nativeLink.nativeEvent(bound.instance,packet,{structured})
    if(!source)return null
    const state=await identity(bound)
    if(state?.nativeRuntime?.plainRequest?.protocol!=='napatri-plain-request-v1'||current()!==true||signal?.aborted||binding()?.instance!==bound.instance||
      structured&&state.nativeRuntime.plainRequest.structuredReplyProtocol!=='napatri-native-rich-reply-v1')return null
    const grant=structured?nativeLink.openReplyMediaGrant(bound.instance,packet,()=>!signal?.aborted&&current()===true):null
    if(structured&&!grant)return null
    const native=grant?.native??source,nonce=randomBytes(16).toString('hex')
    const directAllowed=allowEntryResult===true&&texts.length===1&&!structured&&
      state.nativeRuntime.plainRequest.entryResultProtocol==='napatri-sdk-entry-result-v1'
    let reply
    try{reply=await request(bound,'/runtime/plain-request',{method:'POST',timeout:structured?4000:3000,signal,
      body:{kind:packet.message_type,native,prompt,nonce,...(structured?{transient:transient===true}:{}),
        ...(directAllowed?{allowEntryResult:true}:{}),
        ...(typeof waitTicket==='string'&&NONCE.test(waitTicket)?{waitTicket}:{})}}).catch(()=>null)}
    finally{grant?.close()}
    const stillCurrent=()=>current()===true&&binding()?.instance===bound.instance&&nativeLink.nativeEvent(bound.instance,packet,{structured})?.lease===native.lease
    if(reply?.nonce!==nonce||reply.ok!==true||signal?.aborted||!stillCurrent())return null
    if(reply.state==='stopped')return {stopped:true,current:stillCurrent}
    const directPlan=directAllowed&&reply.state==='entry_result'?planDecoratedResult(reply.batches,packet,{allowPlain:true}):null
    const patch=reply.state==='additions'&&reply.patch&&typeof reply.patch==='object'?reply.patch:null
    if(!directPlan&&!patch&&reply.state!=='unchanged')return null
    const ticket=typeof reply.deliveryTicket==='string'&&NONCE.test(reply.deliveryTicket)?reply.deliveryTicket:''
    if(!patch&&!ticket&&!directPlan)return null
    let attempted=false
    const confirmDelivered=ticket&&reply.delivery!==false?async({modelText,receipts})=>{
      if(attempted||!stillCurrent())return
      attempted=true
      // Only consumes the ticket on the same private host/session. No retry
      // on an ambiguous RPC and no action that can send another QQ message.
      await request(bound,'/runtime/plain-delivered',{method:'POST',timeout:4500,body:{
        ticket,lease:native.lease,anchor:String(native.packet.message_id),modelText,receipts,
      }}).catch(()=>null)
    }:undefined
    if(directPlan)return {entryResult:directPlan,current:stillCurrent,confirmDelivered}
    let decorating=false
    const decorateResult=ticket&&reply.decorate===true?async(modelText,active,{allowStructured=false}={})=>{
      if(decorating||active?.aborted||!stillCurrent())return null
      decorating=true
      const typed=allowStructured===true&&state.nativeRuntime.plainRequest.resultComponentProtocol==='napatri-result-components-v1'
      const data=await request(bound,'/runtime/plain-decorating',{method:'POST',timeout:typed?3400:2400,signal:active,body:{
        ticket,lease:native.lease,anchor:String(native.packet.message_id),modelText,...(typed?{allowStructured:true}:{}),
      }}).catch(()=>null)
      if(data?.ok!==true||!stillCurrent())return null
      if(data.state==='stopped')return {stopped:true}
      if(typed&&data.state==='structured'){
        const plan=planDecoratedResult(data.batches,packet)
        return plan?{plan}:null
      }
      return data.state==='changed'&&literal(data.text)&&Buffer.byteLength(data.text,'utf8')<=16000?{text:data.text}:null
    }:undefined
    let observedResponse=false
    const observeResponse=ticket&&reply.observe===true?async(modelText,active,{useWaitContext=false}={})=>{
      if(observedResponse||active?.aborted||!stillCurrent())return null
      observedResponse=true
      const data=await request(bound,'/runtime/plain-response',{method:'POST',timeout:2450,signal:active,body:{
        ticket,lease:native.lease,anchor:String(native.packet.message_id),modelText,useWaitContext:useWaitContext===true,
      }}).catch(()=>null)
      if(data?.ok!==true||!stillCurrent())return null
      if(data.state==='stopped')return {stopped:true}
      return data.state==='changed'&&literal(data.text)&&Buffer.byteLength(data.text,'utf8')<=16000?{text:data.text}:null
    }:undefined
    return {patch,current:stillCurrent,confirmDelivered,decorateResult,observeResponse,independentResponse:!!observeResponse}
  }
  async function start(resume=false,indexUrl=''){
    const script=join(home,'..','tools','astrbot-compat','bootstrap.py')
    const entry=join(root,'python','Scripts','python.exe')
    if (resume) {
      try {
        const f=join(root,'resume.json'), st=lstatSync(f)
        if(!st.isFile() || st.isSymbolicLink() || st.size>200 || !existsSync(entry))return
        const state=JSON.parse(readFileSync(f,'utf8'))
        if(state.protocol!==PROTOCOL || state.version!==VERSION)return
      } catch {return}
    }
    if((await status()).ok)return {ok:true,msg:'AstrBot 插件组件已经在运行。'}
    if(starting?.child)return {ok:true,pending:true,msg:'插件组件正在启动。'}
    if(!existsSync(script))return {ok:false,msg:'此包没有可选 AstrBot 组件启动文件。'}
    mkdirSync(root,{recursive:true})
    if(lstatSync(root).isSymbolicLink())return {ok:false,msg:'组件数据目录不能是链接。'}
    const launch=existsSync(entry)?entry:'py.exe'
    const args=[...(launch==='py.exe'?['-3.12']:[]),'-I','-X','utf8',script,...(resume?['--resume']:[])]
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:path|pathext|systemroot|systemdrive|windir|comspec|programfiles(?:\(x86\))?|programdata|userprofile|localappdata|appdata|allusersprofile|home(?:drive|path)|number_of_processors|processor_architecture|https?_proxy|no_proxy|napatri_pip_index_url)$/iu.test(k)))
    if (PIP_INDEXES.has(indexUrl)) env.NAPTRI_PIP_INDEX_URL = indexUrl
    const log=openSync(join(root,'component.log'),'a',0o600)
    progress.reset()
    let child
    try { child=spawn(launch,args,{cwd:root,env,detached:true,windowsHide:true,stdio:['ignore',log,log]}) }
    finally { closeSync(log) }
    starting={child, at:now()}
    child.once('error',e=>{if(starting?.child===child)starting={error:e.code==='ENOENT'?'python_missing':'start_error'}})
    child.once('exit',code=>{if(starting?.child===child)starting=code===0?null:{error:'start_error'}})
    child.unref()
    return {ok:true,pending:true,msg:'已请求启动 AstrBot 插件组件。首次安装通常约 15–20 分钟，请稍等。'}
  }
  async function pageRequest(url,{method='GET',headers={},body,signal}={}){
    const kind=astrBotViewRequestKind(url?.pathname)
    if(!kind || (kind==='asset'?!['GET','HEAD'].includes(method):!['GET','POST','PUT','PATCH','DELETE'].includes(method)))return null
    const bound=binding(), state=bound && await identity(bound)
    if(!state?.nativeViews)return null
    const path=kind==='api'?url.pathname.replace(/^\/api\/astrbot\/view-api\//u,'/view-api/'):url.pathname
    const headerAbort=new AbortController()
    const timer=setTimeout(()=>headerAbort.abort(),kind==='asset'?15000:120000)
    try {
      return await fetcher('http://127.0.0.1:'+bound.port+path+url.search,{
        method,redirect:'error',headers:{authorization:'Bearer '+bound.token,
          ...(typeof headers['content-type']==='string'?{'content-type':headers['content-type']}:{}),
          ...(typeof headers.accept==='string'?{accept:headers.accept}:{})},
        ...(body===undefined?{}:{body,duplex:'half'}),
        signal:signal?AbortSignal.any([signal,headerAbort.signal]):headerAbort.signal,
      })
    } finally {clearTimeout(timer)}
  }
  async function consoleRoute(action,{query,body={}}={}){
    if(action==='status')return status()
    if(action==='start')return start(false, typeof body?.indexUrl==='string' ? body.indexUrl : '')
    const bound=binding()
    if(!bound || !await identity(bound))return offline()
    try {
      if(action==='plugins')return await request(bound,'/plugins',{timeout:12000})
      if(action==='view-entry'){
        const params=new URLSearchParams({id:String(query?.get('id')||'').slice(0,240),view:String(query?.get('view')||'').slice(0,240),theme:query?.get('theme')==='dark'?'dark':'light'})
        return await request(bound,'/view-entry?'+params,{timeout:12000})
      }
      if(action==='market'){
        const params=new URLSearchParams({q:String(query?.get('q')||'').slice(0,100),page:String(query?.get('page')||'0').slice(0,3),refresh:query?.get('refresh')==='1'?'1':'0'})
        return await request(bound,'/market?'+params,{timeout:19_000})
      }
      if(action==='stop'){
        const result=await request(bound,'/stop',{method:'POST',body:{}})
        // The old launcher may still be releasing its lease. A new launcher now waits for it.
        if(result.ok===true){starting=null;known=null}
        return result
      }
      if(['install','enable','config'].includes(action)){
        const result=await request(bound,'/manage/'+action,{method:'POST',body,timeout:action==='install'?180_000:30_000})
        known=null
        return result
      }
      return {ok:false,msg:'未知的插件操作。'}
    } catch { return {ok:false,state:'unconfirmed',msg:'尚未确认插件组件结果。先刷新状态，不要重复提交。'} }
  }
  return {run,plainWait,plainRequest,consoleRoute,pageRequest,resume:()=>start(true),
    connectRuntime:options=>(nativeLink??=createNativeRuntimeLink({binding,identity,...options}))}
}
