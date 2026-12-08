// Transport between the existing NapAtri main process and its optional
// AstrBot host. The model request is data for the *configured* model service;
// it is not an arbitrary HTTP or tool-execution gateway.
import WebSocket from 'ws'
import { randomBytes } from 'node:crypto'
import { SCOPED_READ_PROTOCOL, SCOPED_READS, observedReadWitness, planScopedRead } from './portable-astrbot-reads.mjs'
import { COMMAND_REPLY_PROTOCOL, COMMAND_SEND_LIMIT, planNativeCommandSend, planConfiguredSessionSend, nativeSendProof } from './portable-astrbot-send.mjs'
import { CONFIGURED_SESSION_PROTOCOL } from './portable-astrbot-bg-send.mjs'
import { INBOUND_COMPONENT_PROTOCOL, OBSERVED_MEDIA_ACTION, projectMessageSegment } from './portable-astrbot-inbound.mjs'

const PROTOCOL='napatri-runtime-v1'
const ONEBOT_PROTOCOL='napatri-onebot-v1'
const INGRESS_PROTOCOL='napatri-native-ingress-v1'
const OBSERVER_PROTOCOL='napatri-observer-retention-v1'
const NOTICE_SESSION_PROTOCOL='napatri-notice-session-v1'
const WRITABLE_NOTICES=new Set(['group_increase','group_decrease','group_admin','group_ban','friend_add','friend_decrease'])
const PLATFORM_READS=new Set(['get_login_info','get_status','get_version_info'])
const primitive=(row,key)=>typeof row?.[key]==='string'||Number.isSafeInteger(row?.[key]) ? row[key] : undefined
const select=(row,keys)=>Object.fromEntries(keys.map(key=>[key,primitive(row,key)]).filter(([,value])=>value!==undefined))
const REQUEST_ID=/^[a-f0-9]{32}$/u
const MAX_FRAME=34*1024*1024
const safeType=error=>String(error?.name||'Error').replace(/[^\w]/gu,'').slice(0,64)||'Error'

export function projectNativeIngressPacket(packet, account, {rich=false}={}){
  if(!packet||String(primitive(packet,'self_id')??'')!==account)return null
  const base=['post_type','self_id','time']
  if(packet.post_type==='meta_event')return ['heartbeat','lifecycle'].includes(packet.meta_event_type)
    ?select(packet,[...base,'meta_event_type','sub_type']):null
  if(packet.post_type==='notice'){
    const type=packet.notice_type
    if(!['group_recall','friend_recall'].includes(type)&&!(type==='notify'&&packet.sub_type==='poke')&&
      !(rich&&['group_increase','group_decrease','group_admin','group_ban','friend_add','friend_decrease'].includes(type)))return null
    return select(packet,[...base,'notice_type','sub_type','user_id','group_id','operator_id','target_id','message_id',...(rich?['duration']:[])])
  }
  if(packet.post_type!=='message'||!['private','group'].includes(packet.message_type)||!Array.isArray(packet.message)||
    !packet.message.length||packet.message.length>32)return null
  const source=select(packet,[...base,'message_type','sub_type','user_id','group_id','message_id','message_seq','font'])
  const sender=select(packet.sender,['user_id','nickname','card','sex','age','area','level','role','title'])
  sender.user_id??=source.user_id
  const message=packet.message.map(row=>projectMessageSegment(row,{rich}))
  if(message.some(row=>!row))return null
  const raw=message.every(row=>['text','at'].includes(row.type))&&typeof packet.raw_message==='string'&&packet.raw_message.length<=12000?{raw_message:packet.raw_message}:{}
  const result={...source,...raw,sender,message}
  return Buffer.byteLength(JSON.stringify(result),'utf8')<=40_000?result:null
}

export function createNativeRuntimeLink({binding,identity,describe,requestModel,currentOneBot=()=>null,readOneBot=async()=>null,
  deliverConfiguredSession,log=()=>{},socketFactory=(url,options)=>new WebSocket(url,options)}){
  let socket=null,connection=null,timer=null,closed=false,connecting=false,platformLease=null,mediaActive=0
  const observations=new WeakMap()
  const logState=text=>{try{log('[AstrBot Runtime] '+text)}catch{}}
  function schedule(ms=1600){
    if(closed||timer)return
    timer=setTimeout(()=>{timer=null;void connect()},ms);timer.unref?.()
  }
  function send(ws,value){
    return new Promise((resolve,reject)=>{
      if(ws!==socket||ws.readyState!==WebSocket.OPEN)return reject(Error('runtime channel disconnected'))
      try{ws.send(JSON.stringify(value),error=>error?reject(error):resolve())}catch(error){reject(error)}
    })
  }
  function finishEvent(state,id,stopped=false){
    const row=state.inbound.get(id)
    if(!row)return
    state.inbound.delete(id);clearTimeout(row.timer);row.resolve(stopped===true)
  }
  function releaseEvents(state){for(const id of state.inbound.keys())finishEvent(state,id)}
  function cancelRequests(state){
    for(const controller of state.requests.values())controller.abort()
    state.requests.clear();releaseEvents(state);state.readScopes.clear();state.commandReplies.clear();state.observerGrants.clear()
    clearTimeout(state.platformTimer);state.platformTimer=null
  }
  const livePlatform=()=>platformLease && platformLease.socket===currentOneBot()?platformLease:null
  function syncOneBot(state){
    if(connection!==state||!state.ready||!state.oneBotSupported)return
    clearTimeout(state.platformTimer);state.platformTimer=null
    releaseEvents(state);state.readScopes.clear();state.commandReplies.clear();state.observerGrants.clear();state.platformAck=null
    const lease=livePlatform()
    void send(state.socket,{kind:'onebot_state',lease:lease?.id??null}).catch(()=>{})
    // A temporary timeout is not a disable switch. Reannounce only the current
    // verified socket, never replay a message or grant a different account.
    if(lease){state.platformTimer=setTimeout(()=>syncOneBot(state),9000);state.platformTimer.unref?.()}
  }
  function setOneBot(knownSocket){
    if(closed)return
    const current=knownSocket&&knownSocket===currentOneBot()?knownSocket:null
    if((platformLease?.socket??null)===current)return
    platformLease=current?{socket:current,id:randomBytes(16).toString('hex')}:null
    if(connection)syncOneBot(connection)
  }
  function currentReadScope(state, token){
    if(typeof token!=='string'||!REQUEST_ID.test(token))return null
    const row=state.readScopes.get(token)
    if(row&&row.expires<=Date.now()){state.readScopes.delete(token);return null}
    return row??null
  }
  function rememberReadScope(state, token, witness){
    for(const [key,row] of state.readScopes){if(row.expires>Date.now())break;state.readScopes.delete(key)}
    if(state.readScopes.size>=512)state.readScopes.delete(state.readScopes.keys().next().value)
    state.readScopes.set(token,witness)
  }
  async function runOneBotRead(state,frame){
    const lease=livePlatform(), {id,action}=frame
    if(connection!==state||!lease||frame.lease!==lease.id||typeof id!=='string'||!REQUEST_ID.test(id)||state.reads.has(id))return
    state.reads.add(id)
    let result={ok:false}
    try{
      if(PLATFORM_READS.has(action)){
        const data=await readOneBot(action,lease.socket)
        if(data&&typeof data==='object'&&!Array.isArray(data))result={ok:true,data}
      }else if(state.scopedReadSupported&&(SCOPED_READS.has(action)||state.richIngressSupported&&action===OBSERVED_MEDIA_ACTION)&&state.platformAck===lease.id){
        const caller=currentReadScope(state,frame.scope), plan=planScopedRead(action,frame.params,caller,state.readScopes.values())
        const grant=action===OBSERVED_MEDIA_ACTION?state.observerGrants.get(frame.scope):null
        const current=()=>!!caller&&currentReadScope(state,frame.scope)===caller&&connection===state&&livePlatform()===lease&&state.platformAck===lease.id&&
          (!plan?.proof||currentReadScope(state,frame.scope)===plan.proof||[...state.readScopes.values()].includes(plan.proof)&&plan.proof.expires>Date.now())&&
          (action!==OBSERVED_MEDIA_ACTION||grant?.lease===lease&&grant.purpose==='observation'&&grant.acknowledged&&grant.until>Date.now()&&
             state.observerGrants.get(frame.scope)===grant&&grant.recheck()===true)
        const media=action===OBSERVED_MEDIA_ACTION||plan?.kind==='asset'||plan?.kind==='asset-url'||plan?.kind==='forward'
        if(plan&&current()&&(!media||mediaActive<4)){
          if(media)mediaActive++
          try{
            const data=await readOneBot(action,lease.socket,{plan,caller,current})
            if(data&&typeof data==='object'&&current())result={ok:true,data}
          }finally{if(media)mediaActive--}
        }
      }
    }catch{}
    finally{state.reads.delete(id)}
    if(connection===state && livePlatform()===lease)await send(state.socket,{kind:'onebot_result',id,lease:lease.id,result}).catch(()=>{})
  }
  async function probeRetention(state,frame){
    const lease=livePlatform(),{id,source}=frame
    if(connection!==state||!lease||state.platformAck!==lease.id||frame.lease!==lease.id||
      typeof id!=='string'||!REQUEST_ID.test(id)||typeof source!=='string'||!REQUEST_ID.test(source))return
    const row=state.observerGrants.get(source)
    let allowed=false
    const purpose=frame.purpose??'observation'
    if(row?.lease===lease&&row.purpose===purpose&&row.acknowledged&&row.until>Date.now()&&row.remaining>0&&!row.seen.has(id)&&
      (!row.mediaIdentity||Array.isArray(frame.mediaIdentity)&&frame.mediaIdentity.length===row.mediaIdentity.length&&
        row.mediaIdentity.every((value,index)=>value===frame.mediaIdentity[index]))){
      row.remaining--;row.seen.add(id)
      try{allowed=row.recheck()===true}catch{}
      if(!allowed)state.observerGrants.delete(source)
    }
    await send(state.socket,{kind:'onebot_retention_result',lease:lease.id,id,allowed}).catch(()=>{})
  }
  function offerIngress(packet,inputSocket,canRetain=false,recheckRetention){
    const lease=livePlatform(),state=connection
    if(!lease||lease.socket!==inputSocket||!state?.ingressSupported||state.platformAck!==lease.id||state.inbound.size>=64||
      state.socket.bufferedAmount>1024*1024)return false
    const rich=state.richIngressSupported&&canRetain===true&&typeof recheckRetention==='function'
    const projected=projectNativeIngressPacket(packet,describe().account,{rich})
    if(!projected||observations.has(packet))return false
    const id=randomBytes(16).toString('hex'), {promise,resolve}=Promise.withResolvers()
    const witness=state.scopedReadSupported?observedReadWitness(projected,canRetain):null
    if(witness)rememberReadScope(state,id,witness)
    const observeNotice=rich&&projected.post_type==='notice'
    // A recall only grants its control metadata; don't relay the withdrawn
    // body. NapAtri already owns the poke response and it must not be duplicated.
    const noticeRoute=observeNotice&&state.noticeSessionSupported&&witness&&WRITABLE_NOTICES.has(projected.notice_type)
      ?{kind:witness.kind,peer:witness.group||witness.peer}:null
    let observerGrant=false
    if(state.observerSupported&&(projected.post_type==='message'||observeNotice)&&canRetain===true&&typeof recheckRetention==='function'){
      const now=Date.now()
      for(const [key,expires] of state.observerGrants)if(expires.until<=now)state.observerGrants.delete(key)
      if(state.observerGrants.size<512){
        state.observerGrants.set(id,{lease,purpose:'observation',noticeRoute,noticeUsed:false,until:now+(noticeRoute?13000:8000),remaining:64,
          acknowledged:false,seen:new Set(),recheck:recheckRetention})
        observerGrant=true
      }
    }
    const structured=rich&&projected.post_type==='message'&&projected.message.some(part=>!['text','at'].includes(part.type))?projected:null
    const row={state,lease,resolve,promise,structured,readScope:witness?id:'',timer:setTimeout(()=>finishEvent(state,id),850)};row.timer.unref?.()
    state.inbound.set(id,row);observations.set(packet,row)
    void send(state.socket,{kind:'onebot_ingress',id,lease:lease.id,packet:projected,canRetain:canRetain===true,
      ...(witness?{readScope:id}:{}),...(observerGrant?{observerGrant:true}:{}),...(observeNotice&&observerGrant?{noticeObservation:true}:{}),
      ...(noticeRoute&&observerGrant?{noticeSession:true}:{})}).catch(()=>{
      state.readScopes.delete(id);state.observerGrants.delete(id);finishEvent(state,id)
    })
    return true
  }
  async function ingressStopped(packet){
    const row=observations.get(packet),live=()=>row&&row.state===connection&&row.lease===livePlatform()&&row.state.platformAck===row.lease.id
    return !!(live()&&await row.promise&&live())
  }
  function noteOneBotMeta(packet,inputSocket){
    const lease=livePlatform(),state=connection
    if(!lease||lease.socket!==inputSocket||state?.platformAck!==lease.id||packet?.post_type!=='meta_event'||
      !['heartbeat','lifecycle'].includes(packet.meta_event_type)||String(packet.self_id??'')!==String(describe().account))return
    if(state.ingressSupported){offerIngress(packet,inputSocket);return}
    void send(state.socket,{kind:'onebot_meta',lease:lease.id,event:packet.meta_event_type}).catch(()=>{})
  }
  function nativeEvent(instance,packet,{structured=false}={}){
    const state=connection,lease=livePlatform()
    if(!state||!lease||state.instance!==instance||state.platformAck!==lease.id)return null
    if(structured){
      const row=observations.get(packet), proof=row&&currentReadScope(state,row.readScope)
      if(!state.richIngressSupported||!row?.structured||row.state!==state||row.lease!==lease||!proof?.canRetain||
        proof.message!==String(packet?.message_id??'')||proof.actor!==String(packet?.user_id??'')||
        proof.account!==String(packet?.self_id??'')||proof.group!==String(packet?.group_id??''))return null
      return {lease:lease.id,packet:row.structured,readScope:row.readScope,structured:true}
    }
    const source=select(packet,['post_type','message_type','sub_type','self_id','user_id','message_id','group_id','time','font'])
    if(source.post_type!=='message'||!['group','private'].includes(source.message_type)||String(source.self_id??'')!==String(describe().account)||
      typeof source.user_id==='undefined'||typeof source.message_id==='undefined'||!Array.isArray(packet.message)||packet.message.length>8)return null
    const sender=select(packet.sender,['user_id','nickname','card','sex','age','area','level','role','title'])
    sender.user_id??=source.user_id
    if(packet.message.some(part=>!part||!['text','at'].includes(part.type)))return null
    const message=packet.message.map(part=>({type:part.type,data:select(part.data,part.type==='text'?['text']:['qq'])}))
    const original=typeof packet.raw_message==='string'&&packet.raw_message.length<=4096?{raw_message:packet.raw_message}:{}
    const observed=observations.get(packet), readScope=observed?.state===state&&observed.lease===lease&&currentReadScope(state,observed.readScope)?observed.readScope:''
    return {lease:lease.id,packet:{...source,...original,sender,message},...(readScope?{readScope}:{})}
  }
  function openReplyMediaGrant(instance,packet,current){
    const state=connection,lease=livePlatform(),native=nativeEvent(instance,packet,{structured:true})
    if(!native||typeof current!=='function'||current()!==true||state.observerGrants.size>=512)return null
    const scope=randomBytes(16).toString('hex'), mediaIdentity=[native.readScope,...['message_type','self_id','user_id','group_id','message_id'].map(key=>String(native.packet[key]??''))]
    state.observerGrants.set(scope,{lease,purpose:'reply-media',mediaIdentity,until:Date.now()+5000,remaining:1,acknowledged:true,seen:new Set(),
      recheck:()=>nativeEvent(instance,packet,{structured:true})?.readScope===native.readScope&&current()===true})
    return {native:{...native,mediaScope:scope},close:()=>state.observerGrants.delete(scope)}
  }
  function openWaitGrants(instance,packets,current){
    const state=connection,lease=livePlatform()
    if(!state?.observerSupported||!lease||state.instance!==instance||state.platformAck!==lease.id||
      typeof current!=='function'||current()!==true||!Array.isArray(packets)||!packets.length||packets.length>8)return null
    const members=packets.map(packet=>nativeEvent(instance,packet))
    const proofs=members.map(row=>row&&row.lease===lease.id?currentReadScope(state,row.readScope):null)
    const first=proofs[0]
    if(!first||!['private','group'].includes(first.kind)||new Set(proofs.map(p=>p?.message)).size!==members.length||
       proofs.some((p,i)=>!p?.canRetain||p.kind!==first.kind||p.account!==first.account||p.actor!==first.actor||p.peer!==first.peer||p.group!==first.group||
          p.message!==String(members[i].packet.message_id)||members[i].packet.message_type!==first.kind))return null
    const now=Date.now()
    for(const [key,grant] of state.observerGrants){if(grant.until>now)break;state.observerGrants.delete(key)}
    if(state.observerGrants.size+members.length>512)return null
    // The normal observation grant is deliberately brief. At the actual,
    // later Runtime selection point issue a different one-use proof for
    // each original admitted packet, with the original grant rechecked.
    const scoped=members.map(row=>{
      const waitScope=randomBytes(16).toString('hex')
      state.observerGrants.set(waitScope,{lease,purpose:'waiting',until:now+8000,remaining:1,acknowledged:true,seen:new Set(),
        recheck:()=>currentReadScope(state,row.readScope)?.canRetain===true&&current()===true})
      return {...row,waitScope}
    })
    return {members:scoped,close:()=>{for(const row of scoped)state.observerGrants.delete(row.waitScope)}}
  }
  function openCommandReply({instance,packet,current,deliver,canAtAll,canCrossGroup}){
    const state=connection,lease=livePlatform()
    // Only called by the original replyFlow after it accepts a command. Merely
    // observing a message does not grant this ticket or a platform write.
    if(!state?.commandReplySupported||!lease||state.instance!==instance||state.platformAck!==lease.id||
      state.commandReplies.size>=16||typeof deliver!=='function'||typeof current!=='function'||current()!==true)return null
    const ticket=randomBytes(16).toString('hex'),expires=Date.now()+31_000
    const row={source:select(packet,['message_type','self_id','user_id','group_id','message_id']),next:1,attempted:false,inFlight:false,uncertain:false,deliver,canAtAll,canCrossGroup}
    row.live=()=>{
      try{return Date.now()<expires&&connection===state&&livePlatform()===lease&&state.platformAck===lease.id&&state.commandReplies.get(ticket)===row&&current()===true}
      catch{return false}
    }
    state.commandReplies.set(ticket,row)
    return {ticket,attempted:()=>row.attempted,close:()=>state.commandReplies.delete(ticket)}
  }
  async function runCommandSend(state,frame){
    const lease=livePlatform(),{id,ticket,action,sequence}=frame
    if(connection!==state||!lease||frame.lease!==lease.id||state.platformAck!==lease.id||typeof id!=='string'||!REQUEST_ID.test(id)||
       typeof ticket!=='string'||!REQUEST_ID.test(ticket))return
    const row=state.commandReplies.get(ticket)
    let result={state:'denied'}
    if(row?.live()&&!row.inFlight&&!row.uncertain&&sequence===row.next&&sequence<=COMMAND_SEND_LIMIT){
      row.next++;row.inFlight=true
      try{
        const payload=planNativeCommandSend(action,frame.params,row.source,{
          canAtAll:row.canAtAll?.()===true,canCrossGroup:row.canCrossGroup,
        })
        if(payload&&row.live()){
          row.attempted=true
          const receipt=await row.deliver(payload,row.live)
          const proof=receipt?.state==='confirmed'?nativeSendProof(receipt.data):null
          result=proof?{state:'confirmed',data:proof}
            :receipt?.state==='rejected'?{state:'rejected'}:{state:'unconfirmed'}
          if(result.state==='unconfirmed')row.uncertain=true
        }
      }catch{if(row.attempted){row.uncertain=true;result={state:'unconfirmed'}}}
      finally{row.inFlight=false}
    }
    if(connection===state&&livePlatform()===lease)await send(state.socket,{kind:'onebot_command_result',id,lease:lease.id,result}).catch(()=>{})
  }
  async function runConfiguredSessionSend(state,frame){
    const lease=livePlatform(), {id,sequence}=frame
    const current=()=>!!lease&&connection===state&&lease===livePlatform()&&state.platformAck===lease.id&&binding()?.instance===state.instance
    if(!current()||frame.lease!==lease.id||typeof id!=='string'||!REQUEST_ID.test(id)||
       !Number.isSafeInteger(sequence)||sequence<=state.lastConfiguredSequence)return
    // The host sends monotonically ordered frames on this socket; retain a
    // high-water mark instead of a registry that eventually fills and stalls.
    state.lastConfiguredSequence=sequence
    let result={state:'denied',receipts:[]}
    try{
      const body=frame.body
      let plan=null,permit=current,notice=null
      if(body&&typeof body==='object'&&!Array.isArray(body)&&Object.hasOwn(body,'noticeScope')){
        const {noticeScope,...message}=body
        const grant=typeof noticeScope==='string'&&REQUEST_ID.test(noticeScope)&&state.observerGrants.get(noticeScope)
        const route=grant?.noticeRoute
        if(state.noticeSessionSupported&&route&&grant.lease===lease&&grant.acknowledged&&!grant.noticeUsed&&
          route.kind===message.message_type&&route.peer===message.peer){
          permit=()=>current()&&state.observerGrants.get(noticeScope)===grant&&grant.until>Date.now()&&grant.recheck()===true
          plan=planConfiguredSessionSend(message,describe().account)
          notice=grant
        }
      }else plan=planConfiguredSessionSend(body,describe().account)
      if(plan&&permit()){
        if(notice)notice.noticeUsed=true
        const sent=await deliverConfiguredSession(plan,permit)
        const receipts=Array.isArray(sent?.receipts)&&sent.receipts.length<=plan.packets.length?sent.receipts.map(nativeSendProof):[]
        if(receipts.some(x=>!x)||(sent?.state==='confirmed'&&receipts.length!==plan.packets.length))result={state:'unconfirmed',receipts:[]}
        else if(['confirmed','partial','unconfirmed','denied','rejected','duplicate'].includes(sent?.state))result={state:sent.state,receipts}
      }
    }catch{result={state:'unconfirmed',receipts:[]}}
    if(current())await send(state.socket,{kind:'onebot_configured_session_result',id,lease:lease.id,result}).catch(()=>{})
  }
  async function runModel(state,frame){
    const ws=state.socket,id=frame.id
    if(!REQUEST_ID.test(String(id||''))||state.seen.has(id)||state.requests.has(id))return
    state.seen.add(id)
    // Retain request IDs until this authenticated runtime session ends. A
    // legitimate reconnect has a new session and never replays an RPC.
    if(state.seen.size>32768){ws.close(1000,'runtime session rotation');return}
    const controller=new AbortController();state.requests.set(id,controller)
    try{
      let response
      if(state.requests.size>32){response=Response.json({error:{message:'NapAtri model service is busy',type:'rate_limit_error'}},{status:429})}
      else response=await requestModel(frame.body,controller.signal)
      if(controller.signal.aborted||ws!==socket)return
      const headers={}
      for(const key of ['content-type','x-request-id','request-id','retry-after']){
        const value=response.headers.get(key);if(value)headers[key]=value
      }
      await send(ws,{kind:'model_start',id,status:response.status,headers})
      if(response.body)for await(const part of response.body){
        if(controller.signal.aborted||ws!==socket)break
        const bytes=Buffer.from(part)
        for(let at=0;at<bytes.length;at+=65536)await send(ws,{kind:'model_chunk',id,data:bytes.subarray(at,at+65536).toString('base64')})
      }
      if(!controller.signal.aborted&&ws===socket)await send(ws,{kind:'model_end',id})
    }catch(error){
      if(!controller.signal.aborted&&ws===socket){
        await send(ws,{kind:'model_error',id,errorType:safeType(error)}).catch(()=>{})
      }
    }finally{state.requests.delete(id)}
  }
  async function connect(){
    if(closed||socket||connecting)return
    connecting=true
    try{
      const bound=binding(),host=bound&&await identity(bound)
      if(closed||!bound||!host?.nativeRuntime||binding()?.instance!==bound.instance){schedule();return}
      const ws=socketFactory('ws://127.0.0.1:'+bound.port+'/runtime',{
        headers:{authorization:'Bearer '+bound.token},handshakeTimeout:6000,maxPayload:MAX_FRAME,perMessageDeflate:false,
      })
      const state={socket:ws,instance:bound.instance,ready:false,requests:new Map(),reads:new Set(),seen:new Set(),handshake:null,
        inbound:new Map(),readScopes:new Map(),commandReplies:new Map(),observerGrants:new Map(),lastConfiguredSequence:0,ingressSupported:false,scopedReadSupported:false,
        commandReplySupported:false,observerSupported:false,richIngressSupported:false,configuredSessionSupported:false,noticeSessionSupported:false,oneBotSupported:false,platformAck:null,platformTimer:null}
      socket=ws;connection=state
      const disconnect=()=>{
        if(socket!==ws)return
        clearTimeout(state.handshake);cancelRequests(state);socket=null;connection=null
        if(state.ready)logState('宿主运行时连接已断开；等待同一安装重连')
        schedule()
      }
      ws.on('error',()=>{if(ws===socket)try{ws.terminate()}catch{}})
      ws.once('close',disconnect)
      ws.once('open',()=>{
        if(ws!==socket)return
        state.handshake=setTimeout(()=>{if(!state.ready)try{ws.terminate()}catch{}},9000);state.handshake.unref?.()
        try{void send(ws,{kind:'hello',protocol:PROTOCOL,...describe(),
          ...(typeof deliverConfiguredSession==='function'?{configuredSessionProtocol:CONFIGURED_SESSION_PROTOCOL}:{})}).catch(()=>ws.terminate())}catch{ws.terminate()}
      })
      ws.on('message',(data,isBinary)=>{
        if(ws!==socket||isBinary)return
        let frame;try{frame=JSON.parse(String(data))}catch{return}
        if(!frame||typeof frame!=='object')return
        if(frame.kind==='ready'&&frame.protocol===PROTOCOL){
          if(state.ready)return
          state.ready=true;clearTimeout(state.handshake);logState('原生模型 Provider 已连接')
          state.oneBotSupported=frame.oneBotProtocol===ONEBOT_PROTOCOL
          state.ingressSupported=state.oneBotSupported&&frame.ingressProtocol===INGRESS_PROTOCOL
          state.observerSupported=state.ingressSupported&&frame.observerProtocol===OBSERVER_PROTOCOL
          state.richIngressSupported=state.observerSupported&&frame.inboundComponentProtocol===INBOUND_COMPONENT_PROTOCOL
          state.scopedReadSupported=state.ingressSupported&&frame.scopedReadProtocol===SCOPED_READ_PROTOCOL
          state.commandReplySupported=state.oneBotSupported&&frame.commandReplyProtocol===COMMAND_REPLY_PROTOCOL
          state.configuredSessionSupported=state.oneBotSupported&&frame.configuredSessionProtocol===CONFIGURED_SESSION_PROTOCOL&&typeof deliverConfiguredSession==='function'
          state.noticeSessionSupported=state.configuredSessionSupported&&state.richIngressSupported&&frame.noticeSessionProtocol===NOTICE_SESSION_PROTOCOL
          syncOneBot(state)
        }else if(!state.ready)return
        else if(frame.kind==='onebot_ready'&&state.oneBotSupported){
          const lease=livePlatform()
          if(lease && frame.lease===lease.id && frame.ok===true){
            state.platformAck=lease.id;clearTimeout(state.platformTimer);state.platformTimer=null
            logState('OneBot 原生平台已核验（沿用本 QQ 连接）')
          }
        }else if(frame.kind==='onebot_ingress_ack'&&state.ingressSupported){
          if(frame.lease===state.platformAck&&state.platformAck&&frame.lease===livePlatform()?.id){
            const row=state.inbound.get(frame.id),grant=state.observerGrants.get(frame.id)
            if(frame.accepted!==true){state.readScopes.delete(frame.id);state.observerGrants.delete(frame.id)}
            else if(grant)grant.acknowledged=true
            if(row&&grant&&frame.accepted===true&&frame.observing===true){
              row.observing=true // Acknowledge the grant without settling the short veto window.
            }else if(!row?.observing)finishEvent(state,frame.id,frame.accepted===true&&frame.stopped===true)
          }
        }else if(frame.kind==='onebot_ingress_observed'&&state.observerSupported){
          if(frame.lease===state.platformAck&&frame.lease===livePlatform()?.id){
            const row=state.inbound.get(frame.id),grant=state.observerGrants.get(frame.id)
            if(grant?.purpose==='observation'&&grant.acknowledged)state.observerGrants.delete(frame.id)
            if(row?.observing)finishEvent(state,frame.id,frame.accepted===true&&frame.stopped===true)
          }
        }else if(frame.kind==='onebot_read'&&state.oneBotSupported)void runOneBotRead(state,frame)
        else if(frame.kind==='onebot_retention_probe'&&state.observerSupported)void probeRetention(state,frame)
        else if(frame.kind==='onebot_command_send'&&state.commandReplySupported)void runCommandSend(state,frame)
        else if(frame.kind==='onebot_configured_session_send'&&state.configuredSessionSupported)void runConfiguredSessionSend(state,frame)
        else if(frame.kind==='model_request')void runModel(state,frame)
        else if(frame.kind==='model_cancel')state.requests.get(frame.id)?.abort()
      })
    }catch{schedule()}
    finally{connecting=false;if(!socket&&!closed)schedule()}
  }
  function close(){
    closed=true;clearTimeout(timer);timer=null;platformLease=null
    if(connection){clearTimeout(connection.handshake);cancelRequests(connection)}
    const ws=socket;socket=null;connection=null
    if(ws)try{ws.close(1000,'NapAtri stopping')}catch{}
  }
  schedule(0)
  return {close,ready:()=>connection?.ready===true,setOneBot,noteOneBotMeta,offerIngress,ingressStopped,nativeEvent,nativeCommand:nativeEvent,openWaitGrants,openReplyMediaGrant,openCommandReply}
}
