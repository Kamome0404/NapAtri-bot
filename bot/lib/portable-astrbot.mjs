// Optional local AstrBot host. Verified OneBot commands use native events;
// the old v1 text route remains available with its original opaque identity.
import { spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { CONVERSATION_VIEW_PROTOCOL, createNativeRuntimeLink } from './portable-astrbot-runtime.mjs'
import { planDecoratedResult } from './portable-astrbot-send.mjs'
import { verifiedReplyToolset } from './atori-runtime/chat-completion.mjs'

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

// A standalone SDK pre-model stop on pure text doesn't describe an already
// proved NapAtri name call. Keep this policy local to the existing reply lane;
// never give a plugin, a packet, or a model a new destination or send right.
export function preservesNamedReply(result, packets, current) {
  if (result?.stopped !== true || !['wait','request'].includes(result.stopPhase) ||
      typeof current !== 'function' || current() !== true || result.current?.() !== true ||
      !Array.isArray(packets) || !packets.length || packets.length > 8) return false
  const first = packets[0], same = (a,b) => String(a??'') === String(b??'')
  const ids = packets.map(packet => String(packet?.message_id??''))
  if (new Set(ids).size !== packets.length || result.memberIds !== undefined &&
      (!Array.isArray(result.memberIds) || result.memberIds.length !== ids.length || ids.some((id,i)=>id!==result.memberIds[i]))) return false
  if (!packets.every((p,i)=>{
    if (p?.post_type!=='message' || p.message_type!=='group' || !mid(ids[i]) ||
        !['self_id','user_id','group_id'].every(key=>qq(p[key])&&same(p[key],first[key])) || same(p.self_id,p.user_id) ||
        p._p3Claimed!==true || p._p3Decision?.recipient!=='bot' || p._groupReaderDecision?.recipient!=='bot' ||
        p._groupReaderDecision.action!=='reply' || !Array.isArray(p.message) || !p.message.length ||
        !p.message.every(part=>part?.type==='text' && typeof part.data?.text==='string')) return false
    const text = p.message.map(part=>part.data.text).join('').trim()
    return literal(text) && !/^[\/#]/u.test(text)
  })) return false
  return packets.some((p,i)=>{
    const proof=p._groupReaderDecision
    return (proof.reasonCode??proof.reason)==='direct_vocative' &&
      Array.isArray(proof.evidenceIds) && proof.evidenceIds.length===1 && String(proof.evidenceIds[0])===ids[i]
  })
}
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

// Only the three projected SDK counts go to the existing response hooks.
function responseUsageBody(value){
  try{
    if(!value||typeof value!=='object'||Array.isArray(value)||Reflect.ownKeys(value).length!==3||
      !['input_other','input_cached','output'].every(key=>Object.hasOwn(value,key)))return {}
    const {input_other,input_cached,output}=value
    if(![input_other,input_cached,output].every(n=>Number.isSafeInteger(n)&&n>=0)||
      !Number.isSafeInteger(input_other+input_cached+output))return {}
    return {usage:{input_other,input_cached,output}}
  }catch{return {}}
}

export function createAstrBotBridge(home,{fetcher=fetch,now=Date.now,read=null}={}){
  const root=join(home,'data','astrbot-compat'), endpoint=join(root,'endpoint.json')
  const progress=createComponentProgress(root,{clock:now})
  let known, reading, starting, nativeLink
  const mixedWindows=new Map(),textWaits=new Map()
  const attachmentKinds=new Set(['image','record','voice','video','file','forward','face','mface'])
  const isAttachment=packet=>Array.isArray(packet?.message)&&packet.message.some(part=>attachmentKinds.has(part?.type))
  const actorKey=packet=>JSON.stringify([packet.message_type,packet.self_id,packet.group_id??'',packet.user_id].map(String))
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
    const typed=(path==='/runtime/plain-decorating'||path==='/runtime/plain-tool')&&body?.allowStructured===true||
      path==='/runtime/plain-request'&&body?.allowEntryResult===true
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
  async function run({packet,text,role,bot,current,send,secret,deliverNative,manageNative,forwardNative,canAtAll,canCrossGroup}){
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
    const writer=native?nativeLink.openCommandReply({instance:bound.instance,packet,current:stillCurrent,deliver:deliverNative,manage:manageNative,forward:forwardNative,canAtAll,canCrossGroup}):null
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
  async function plainWait({packets,current,signal,attachFollow,attachBoundary,attachmentCurrent}){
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
    const sdkWaiter=window.sessionWaiterProtocol==='napatri-sdk-session-waiter-v1'
    const grant=nativeLink.openWaitGrants(bound.instance,packets,stillCurrent,{sdkWaiter})
    if(!grant)return null
    const nonce=randomBytes(16).toString('hex'), launchIds=members.map(row=>String(row.packet.message_id))
    const offered=[...launchIds],heldGrants=new Set()
    const liveFollowups=window.followupProtocol==='napatri-wait-followup-v1'&&typeof attachFollow==='function'
    const key=actorKey(packets[0])
    const readAttachment=sdkWaiter&&liveFollowups&&typeof attachBoundary==='function'&&typeof attachmentCurrent==='function'&&
      window.attachmentFollowProtocol==='napatri-sdk-text-wait-attachment-v1'&&!textWaits.has(key)&&textWaits.size<16
    const io=readAttachment?new AbortController():null, interrupted=readAttachment?Promise.withResolvers():null
    const row=io?{bound,first:packets[0],last:packets.at(-1),nonce,lease,appending:false,offered:false,boundary:null,timer:null,
      current:()=>binding()?.instance===bound.instance&&attachmentCurrent()===true}:null
    let accepting=liveFollowups, result
    const clearRow=()=>{
      if(row&&textWaits.get(key)===row)textWaits.delete(key)
      clearTimeout(row?.timer)
    }
    const cancel=()=>{
      clearRow()
      io?.abort()
      if(liveFollowups&&binding()?.instance===bound.instance){
        void request(bound,'/runtime/plain-wait-cancel',{method:'POST',timeout:1500,body:{nonce,lease}}).catch(()=>null)
      }
    }
    const onAbort=()=>{
      interrupted?.resolve(null) // Retire the text result immediately, even if the read-only waiter is retained.
      if(!row?.boundary||signal?.reason!=='wait_attachment_boundary')cancel()
    }
    signal?.addEventListener('abort',onAbort,{once:true})
    try{
      if(row){
        textWaits.set(key,row)
        attachBoundary(packet=>{
          if(!isAttachment(packet)||actorKey(packet)!==key||row.offered||row.boundary||row.appending||!row.current())return false
          row.boundary=packet
          row.timer=setTimeout(cancel,4500);row.timer.unref?.()
          return true
        })
      }
      const initial=request(bound,'/runtime/plain-wait',{method:'POST',timeout:83000,signal:io?.signal??signal,
        body:{members:grant.members,nonce,liveFollowups,...(sdkWaiter?{sdkSessionWaiter:true}:{}),...(row?{attachmentFollow:true}:{})}}).catch(()=>null)
      if(row)void initial.then(clearRow)
      if(typeof attachFollow==='function')attachFollow(liveFollowups?async(packet,position)=>{
        if(!accepting||position!==offered.length||position>=8||!stillCurrent())return false
        const member=nativeLink.nativeEvent(bound.instance,packet), first=members[0].packet
        if(!member?.readScope||member.lease!==lease||member.packet.message_type!==kind||String(member.packet.user_id)!==String(first.user_id)||
          String(member.packet.group_id??'')!==String(first.group_id??''))return false
        const mid=String(member.packet.message_id)
        if(offered.includes(mid))return false
        const fresh=nativeLink.openWaitGrants(bound.instance,[packet],stillCurrent,{sdkWaiter})
        if(!fresh)return false
        offered.push(mid)
        // The original SDK callback can start after append returns. Keep
        // only its short second proof alive until the window settles.
        if(sdkWaiter)heldGrants.add(fresh)
        if(row)row.appending=true
        let keep=false
        try{
          const joined=await request(bound,'/runtime/plain-wait-append',{method:'POST',timeout:2600,signal,
            body:{nonce,lease,position,member:fresh.members[0]}})
          const accepted=joined?.ok===true&&joined.id===mid&&joined.position===position&&stillCurrent()
          keep=accepted&&sdkWaiter&&accepting
          if(row&&accepted)row.last=packet
          return accepted
        }catch{return false}finally{
          if(row)row.appending=false
          if(!keep){heldGrants.delete(fresh);fresh.close()}
        }
      }:null)
      result=await (interrupted?Promise.race([initial,interrupted.promise]):initial)
    }catch{cancel();return null}finally{
      accepting=false
      signal?.removeEventListener('abort',onAbort)
      for(const memberGrant of heldGrants)memberGrant.close()
      heldGrants.clear()
      grant.close()
    }
    if(row?.offered||result?.ok!==true||result.nonce!==nonce||!stillCurrent())return null
    const memberIds=Array.isArray(result.memberIds)?result.memberIds:liveFollowups?null:launchIds
    if(!memberIds||memberIds.length<launchIds.length||memberIds.length>offered.length||memberIds.some((id,i)=>id!==offered[i]))return null
    if(result.state==='stopped')return {stopped:true,stopPhase:result.stopPhase,current:stillCurrent,memberIds}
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
    const afterModel=async(text,active,{usage}={})=>{
      if(observed||!stillCurrent()||active?.aborted)return null
      observed=true
      const reply=await request(bound,'/runtime/plain-wait-response',{method:'POST',timeout:2400,signal:active,
        body:{ticket:result.ticket,lease,text,...responseUsageBody(usage)}}).catch(()=>null)
      return reply?.ok===true&&stillCurrent()?{stopped:reply.stopped===true}:null
    }
    return {patch,ticket:result.ticket,followups:result.followups,current:stillCurrent,afterModel,memberIds}
  }
  // Called only after the host admits this text to its own original lane.
  // The media waiter receives an observation; it never takes over that lane.
  async function offerMediaWaitText({packet,current}){
    if(!packet||typeof current!=='function')return false
    const key=actorKey(packet),row=mixedWindows.get(key)
    if(!row||row.offered)return false
    const valid=()=>{
      try{return mixedWindows.get(key)===row&&row.current()===true&&current()===true}catch{return false}
    }
    if(!valid())return false
    const grant=nativeLink.openMixedWaitGrant(row.bound.instance,packet,row.packet,row.window,valid)
    if(!grant)return false
    row.offered=true
    try{
      const r=await request(row.bound,'/runtime/media-wait-text',{method:'POST',timeout:1000,
        body:{native:grant.native,anchor:grant.anchor,window:row.window}})
      return r?.ok===true&&r.state==='followed'&&binding()?.instance===row.bound.instance
    }catch{return false}
    finally{grant.close()}
  }

  // This path doesn't append to the text batch, replace its result or send.
  async function offerTextWaitAttachment({packet,current}){
    if(!isAttachment(packet)||typeof current!=='function')return false
    const key=actorKey(packet),row=textWaits.get(key)
    if(!row||row.offered||row.appending||(row.boundary&&row.boundary!==packet))return false
    const valid=()=>{
      try{return textWaits.get(key)===row&&row.current()===true&&current()===true}catch{return false}
    }
    if(!valid())return false
    const grant=nativeLink.openMixedWaitGrant(row.bound.instance,packet,row.first,row.nonce,valid,{attachment:true,last:row.last})
    if(!grant)return false
    row.offered=true
    try{
      const r=await request(row.bound,'/runtime/plain-wait-attachment',{method:'POST',timeout:2350,
        body:{native:grant.native,anchor:grant.anchor,nonce:row.nonce}})
      return r?.ok===true&&r.state==='followed'&&binding()?.instance===row.bound.instance
    }catch{return false}
    finally{grant.close()}
  }

  async function plainRequest({packet,texts,current,signal,waitTicket,structured=false,transient=false,allowEntryResult=false,conversationView,replyToolCurrent,mediaWaitCurrent}){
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
    let native=grant?.native??source
    const nonce=randomBytes(16).toString('hex')
    let mixed=null,mixedKey=null
    if(structured&&!transient&&typeof mediaWaitCurrent==='function'&&mixedWindows.size<16&&
       state.nativeRuntime.plainRequest.mixedMediaFollowProtocol==='napatri-media-wait-text-v1'){
      mixedKey=actorKey(packet)
      if(!mixedWindows.has(mixedKey)){
        const window=randomBytes(16).toString('hex')
        mixed={bound,packet,window,offered:false,current:()=>!signal?.aborted&&binding()?.instance===bound.instance&&mediaWaitCurrent()===true}
        native={...native,mixedWindow:window}
        mixedWindows.set(mixedKey,mixed)
      }
    }
    const directAllowed=allowEntryResult===true&&texts.length===1&&!structured&&
      state.nativeRuntime.plainRequest.entryResultProtocol==='napatri-sdk-entry-result-v1'
    const cv=state.nativeRuntime.conversationView
    const conversationGrant=!structured&&conversationView&&cv?.protocol===CONVERSATION_VIEW_PROTOCOL&&
      (packet.message_type==='private'||cv.groupSameParticipant===true)
      ? nativeLink.openConversationGrant(bound.instance,packet,conversationView,()=>!signal?.aborted&&current()===true,cv.groupSameParticipant!==true) : null
    const toolGrant=!structured&&typeof replyToolCurrent==='function'&&
      state.nativeRuntime.plainRequest.registeredReplyTools?.protocol==='napatri-sdk-reply-tools-v1'
      ? nativeLink.openPlainToolGrant(bound.instance,packet,()=>!signal?.aborted&&current()===true&&replyToolCurrent()===true) : null
    let reply
    try{reply=await request(bound,'/runtime/plain-request',{method:'POST',timeout:structured?4000:toolGrant?3400:3000,signal,
      body:{kind:packet.message_type,native,prompt,nonce,...(structured?{transient:transient===true}:{}),
        ...(directAllowed?{allowEntryResult:true}:{}), ...(conversationGrant?{conversationView:conversationGrant.payload}:{}), ...(toolGrant?{replyTools:toolGrant.scope}:{}),
        ...(typeof waitTicket==='string'&&NONCE.test(waitTicket)?{waitTicket}:{})}}).catch(()=>null)}
    finally{
      if(mixed&&mixedWindows.get(mixedKey)===mixed)mixedWindows.delete(mixedKey)
      grant?.close();conversationGrant?.close()
    }
    const stillCurrent=()=>current()===true&&binding()?.instance===bound.instance&&nativeLink.nativeEvent(bound.instance,packet,{structured})?.lease===native.lease
    const abandon=()=>{toolGrant?.close();return null}
    if(reply?.nonce!==nonce||reply.ok!==true||signal?.aborted||!stillCurrent())return abandon()
    if(reply.state==='stopped'){abandon();return {stopped:true,stopPhase:reply.stopPhase,current:stillCurrent}}
    const directPlan=directAllowed&&reply.state==='entry_result'?planDecoratedResult(reply.batches,packet,{allowPlain:true}):null
    const patch=reply.state==='additions'&&reply.patch&&typeof reply.patch==='object'?reply.patch:null
    if(!directPlan&&!patch&&reply.state!=='unchanged')return abandon()
    const ticket=typeof reply.deliveryTicket==='string'&&NONCE.test(reply.deliveryTicket)?reply.deliveryTicket:''
    const toolTicket=toolGrant&&typeof reply.toolTicket==='string'&&NONCE.test(reply.toolTicket)?reply.toolTicket:''
    const tools=toolTicket?verifiedReplyToolset(reply.tools):null
    const ticketBody={ticket:toolTicket,lease:native.lease,anchor:String(native.packet.message_id)}
    let toolClosed=false,toolStarted=false,toolFinished=false
    const closeTools=()=>{
      if(toolClosed)return
      toolClosed=true;toolGrant?.close()
      if(toolTicket&&!toolFinished)void request(bound,'/runtime/plain-tool-cancel',{method:'POST',timeout:1800,body:ticketBody}).catch(()=>{})
    }
    if(!tools)closeTools()
    if(!patch&&!ticket&&!directPlan&&!tools)return null
    const invokeTool=tools?async(call,active,allowStructured)=>{
      if(toolClosed||toolStarted||active?.aborted||!stillCurrent()||replyToolCurrent()!==true)return null
      toolStarted=true
      const data=await request(bound,'/runtime/plain-tool',{method:'POST',timeout:5500,signal:active,
        body:{...ticketBody,call:{id:call.id,name:call.function.name,arguments:call.function.arguments},allowStructured}}).catch(()=>null)
      if(data?.ok!==true||data.id!==call.id||active?.aborted||!stillCurrent()||replyToolCurrent()!==true)return null
      toolFinished=true
      if(data.state==='stopped')return {stopped:true}
      if(data.state==='text'&&literal(data.content)&&Buffer.byteLength(data.content,'utf8')<=4096){
        const proof=typeof data.continuationProof==='string'&&NONCE.test(data.continuationProof)&&
          state.nativeRuntime.plainRequest.registeredReplyTools?.terminalProtocol==='napatri-sdk-confirmed-tool-terminal-v1'
          ? data.continuationProof : null
        return {content:data.content,...(proof&&settle?{confirmModel:result=>settle(result,false,proof)}:{})}
      }
      if(data.state==='result'&&allowStructured){
        const plan=planDecoratedResult(data.batches,packet,{allowPlain:true})
        if(!plan)return null
        let written=false
        const confirm=typeof data.deliveryTicket==='string'&&NONCE.test(data.deliveryTicket)?async({receipts})=>{
          if(written||!stillCurrent())return
          written=true
          await request(bound,'/runtime/plain-delivered',{method:'POST',timeout:4500,body:{...ticketBody,
            ticket:data.deliveryTicket,modelText:null,receipts}}).catch(()=>null)
        }:undefined
        return {plan,confirm}
      }
      return null
    }:undefined
    let attempted=false
    const settle=ticket&&reply.delivery!==false?async({modelText,receipts},sendOnly=false,toolProof=null)=>{
      if(attempted||!stillCurrent())return
      attempted=true
      // Same private receipt ticket, no re-send or replacement model call.
      await request(bound,'/runtime/plain-delivered',{method:'POST',timeout:4500,body:{
        ticket,lease:native.lease,anchor:String(native.packet.message_id),modelText,receipts,
        ...(sendOnly?{sendOnly:true}:toolProof?{toolProof}:{}),
      }}).catch(()=>null)
    }:undefined
    const confirmDelivered=settle?data=>settle(data):undefined
    const confirmSent=settle&&reply.sendOnly===true&&!structured?({receipts})=>settle({modelText:null,receipts},true):undefined
    if(directPlan){closeTools();return {entryResult:directPlan,current:stillCurrent,confirmDelivered}}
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
    const observeResponse=ticket&&reply.observe===true?async(modelText,active,{useWaitContext=false,usage}={})=>{
      if(observedResponse||active?.aborted||!stillCurrent())return null
      observedResponse=true
      const data=await request(bound,'/runtime/plain-response',{method:'POST',timeout:2450,signal:active,body:{
        ticket,lease:native.lease,anchor:String(native.packet.message_id),modelText,useWaitContext:useWaitContext===true,
        ...responseUsageBody(usage),
      }}).catch(()=>null)
      if(data?.ok!==true||!stillCurrent())return null
      if(data.state==='stopped')return {stopped:true}
      return data.state==='changed'&&literal(data.text)&&Buffer.byteLength(data.text,'utf8')<=16000?{text:data.text}:null
    }:undefined
    return {patch,current:stillCurrent,confirmDelivered,confirmSent,decorateResult,observeResponse,independentResponse:!!observeResponse,
      ...(tools?{registeredTools:{tools,invoke:invokeTool,close:closeTools}}:{})}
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
    // Windows DETACHED_PROCESS leaves the venv launcher without a console; its child can pop one up.
    // Use the hidden console from windowsHide instead. Keep log handles and unref below.
    try { child=spawn(launch,args,{cwd:root,env,detached:process.platform!=='win32',windowsHide:true,stdio:['ignore',log,log]}) }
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
      if(action==='restart-retry'){
        // 2026-12-08：同进程重试仍失败时，重启组件让插件重新导入。宿主退出可能要几秒，
        // 所以先等它真退，再反复尝试拉起，直到 status 回到 ready 或超时。
        await request(bound,'/stop',{method:'POST',body:{}}).catch(()=>null)
        starting=null; known=null
        for(let i=0;i<40;i++){
          await new Promise(r=>setTimeout(r,500))
          const st=await status()
          if(st.ok!==true) break
        }
        const deadline=Date.now()+45_000
        let last={ok:false}
        while(Date.now()<deadline){
          const st=await status()
          if(st.ok===true) return {...st,msg:'组件已重启，插件已重新加载。'}
          if(!starting?.child){
            try{ last=await start(false, typeof body?.indexUrl==='string'?body.indexUrl:'') }catch{}
          }
          await new Promise(r=>setTimeout(r,1200))
        }
        return {ok:false,msg:(last&&last.msg)||'组件没有在限定时间内恢复正常；请点「停止组件」，等 10 秒后再启动。'}
      }
      if(['install','enable','config','retry-failed'].includes(action)){
        const result=await request(bound,'/manage/'+action,{method:'POST',body,timeout:action==='install'?180_000:60_000})
        known=null
        return result
      }
      return {ok:false,msg:'未知的插件操作。'}
    } catch { return {ok:false,state:'unconfirmed',msg:'尚未确认插件组件结果。先刷新状态，不要重复提交。'} }
  }
  return {run,plainWait,plainRequest,offerMediaWaitText,offerTextWaitAttachment,consoleRoute,pageRequest,resume:()=>start(true),
    connectRuntime:options=>(nativeLink??=createNativeRuntimeLink({binding,identity,...options}))}
}
