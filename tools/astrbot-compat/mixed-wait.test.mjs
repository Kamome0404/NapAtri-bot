import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAstrBotBridge } from '../../bot/lib/portable-astrbot.mjs'
import { createLegacyLink } from '../../bot/lib/atori-runtime/legacy-link.mjs'
import { INBOUND_COMPONENT_PROTOCOL } from '../../bot/lib/portable-astrbot-inbound.mjs'

class Socket extends EventEmitter {
  readyState=1
  send(raw,done){const frame=JSON.parse(raw);done();this.emit(frame.kind,frame)}
  close(){this.readyState=3;this.emit('close')}
  terminate(){this.close()}
  feed(frame){this.emit('message',JSON.stringify(frame),false)}
}

const bot='12345', sender='12346'
const bind={protocol:'napatri-astrbot-v1',version:'4.30.3',instance:'a'.repeat(32),token:'b'.repeat(64),port:43152,pid:process.pid}
const packet=(mid,parts,who=sender)=>({post_type:'message',message_type:'private',self_id:bot,user_id:who,sender:{user_id:who},message_id:mid,time:Math.floor(Date.now()/1000),message:parts})
const text=[{type:'text',data:{text:'原回复队列已准入的后话'}}]
const image=[{type:'image',data:{file:'0123456789abcdef0123456789abcdef.png'}}]

for(const revoked of [false,true])test('a valid current text can reach a media waiter without resurrecting its old reply, revoked='+revoked,{timeout:5000},async t=>{
  const home=mkdtempSync(join(process.cwd(),'.mixed-wait-test-')),dir=join(home,'data','astrbot-compat')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'endpoint.json'),JSON.stringify(bind))
  const socket=new Socket(),qq={},hello=once(socket,'hello'), opened=Promise.withResolvers(), finish=Promise.withResolvers(), requests=[]
  let latest=true,consent=true,scope,mediaOpen
  const witness=(native,tail=[])=>[native.readScope,...['message_type','self_id','user_id','group_id','message_id'].map(key=>String(native.packet[key]??'')),...tail]
  async function proof(id,source,purpose,mediaIdentity){
    const reply=once(socket,'onebot_retention_result')
    socket.feed({kind:'onebot_retention_probe',id:id.repeat(32),source,lease:scope,purpose,mediaIdentity})
    return (await reply)[0].allowed
  }
  const bridge=createAstrBotBridge(home,{fetcher:async(url,options)=>{
    const path=new URL(url).pathname,body=options.body&&JSON.parse(options.body)
    if(path==='/status')return Response.json({ok:true,...bind,commands:[],nativeRuntime:{protocol:'napatri-runtime-v1',
      plainRequest:{protocol:'napatri-plain-request-v1',structuredReplyProtocol:'napatri-native-rich-reply-v1',mixedMediaFollowProtocol:'napatri-media-wait-text-v1'}}})
    if(path==='/runtime/plain-request'){
      mediaOpen=body
      assert.equal(await proof('1',body.native.mediaScope,'reply-media',witness(body.native)),true)
      assert.match(body.native.mixedWindow,/^[a-f0-9]{32}$/u)
      opened.resolve(body)
      return finish.promise
    }
    if(path==='/runtime/media-wait-text'){
      requests.push(body)
      assert.equal(body.anchor,'23002');assert.equal(body.window,mediaOpen.native.mixedWindow)
      if(revoked)consent=false
      const fields=witness(body.native,[body.anchor,body.window])
      assert.equal(await proof('2',body.native.mixedTextScope,'media-wait-text',[...fields.slice(0,-1),'wrong']),false)
      const allowed=await proof('3',body.native.mixedTextScope,'media-wait-text',fields)
      assert.equal(allowed,!revoked)
      return Response.json(allowed?{ok:true,state:'followed'}:{ok:false,state:'not_available'},{status:allowed?200:409})
    }
    assert.fail(path)
  }})
  const runtime=bridge.connectRuntime({describe:()=>({role:'fixture',account:bot,model:'configured'}),currentOneBot:()=>qq,
    socketFactory(){setImmediate(()=>socket.emit('open'));return socket},requestModel:()=>assert.fail('no independent model')})
  t.after(()=>runtime.close());runtime.setOneBot(qq);await hello
  const listen=once(socket,'onebot_state')
  socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',ingressProtocol:'napatri-native-ingress-v1',
    scopedReadProtocol:'napatri-onebot-reads-v1',observerProtocol:'napatri-observer-retention-v1',inboundComponentProtocol:INBOUND_COMPONENT_PROTOCOL})
  const [{lease}]=await listen;scope=lease;socket.feed({kind:'onebot_ready',lease,ok:true})
  const older=packet('23001',text),media=packet('23002',image),later=packet('23003',text),foreign=packet('23004',text,'12348')
  for(const frame of [older,media,later,foreign])assert.equal(runtime.offerIngress(frame,qq,true,()=>true),true)
  const stage=bridge.plainRequest({packet:media,texts:[''],structured:true,current:()=>latest,mediaWaitCurrent:()=>consent})
  const ready=await opened.promise
  const offer=(p,current=()=>true)=>bridge.offerMediaWaitText({packet:p,current})
  latest=false
  assert.equal(await offer(older),false)
  assert.equal(await offer(foreign),false)
  assert.equal(await offer(later,()=>false),false)
  let admissions=0, handoff
  const originalQueue=createLegacyLink({
    policy:()=>({mode:'preview',contact:true,account:'onebot',bot,peer:sender,consent:true,projectionRev:0,authGen:0,epoch:0,revocationRev:0,routeRev:1}),
    stillInbound:()=>true,stillDelivered:()=>true,time:Date.now,clock:()=>0,setTimer:()=>({}),clearTimer(){},
    onAdmittedText:(p,_target,current)=>{admissions++;handoff=offer(p,current)},
    dispatchContact:()=>assert.fail('non-dispatch observation'),
  })
  originalQueue.observe(later)
  assert.equal(admissions,0)
  const target={uid:sender,gid:'private',msgId:later.message_id,text:text[0].data.text}
  assert.equal(originalQueue.admit(later,{...target,text:'changed'}),false)
  assert.equal(admissions,0)
  assert.equal(originalQueue.admit(later,target),true)
  assert.equal(admissions,1)
  assert.equal(await handoff,!revoked)
  assert.equal(originalQueue.admit(later,target),true)
  assert.equal(admissions,1)
  assert.equal(await offer(later),false)
  assert.equal(requests.length,1)
  finish.resolve(Response.json({ok:true,nonce:ready.nonce,state:'additions',patch:{system:'old draft must not return',before:[],after:[]}}))
  assert.equal(await stage,null)
  assert.equal(await offer(later),false)
})

test('the real private text barrier cancels the patch but can loan its one exact admitted attachment', {timeout:5000},async t=>{
  const prefix=join(process.cwd(),'.mixed-attachment-'), home=mkdtempSync(prefix), dir=join(home,'data','astrbot-compat')
  assert.ok(home.startsWith(prefix)&&home.length>prefix.length)
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'endpoint.json'),JSON.stringify(bind))
  const socket=new Socket(), qq={}, hello=once(socket,'hello'), opened=Promise.withResolvers(), finish=Promise.withResolvers()
  const sent=[]
  let declared,lease,clock=0,runTimer,prepareEnded
  const textExited=Promise.withResolvers()
  async function inspect(id,source,purpose,mediaIdentity){
    const reply=once(socket,'onebot_retention_result')
    socket.feed({kind:'onebot_retention_probe',lease,id:id.repeat(32),source,purpose,mediaIdentity})
    return (await reply)[0].allowed
  }
  const bridge=createAstrBotBridge(home,{fetcher:async(url,options)=>{
    const path=new URL(url).pathname,body=options.body&&JSON.parse(options.body)
    if(path==='/status')return Response.json({ok:true,...bind,commands:[],nativeRuntime:{protocol:'napatri-runtime-v1',
      textWindow:{protocol:'napatri-plain-wait-v1',sessionWaiterProtocol:'napatri-sdk-session-waiter-v1',
        followupProtocol:'napatri-wait-followup-v1',attachmentFollowProtocol:'napatri-sdk-text-wait-attachment-v1'}}})
    if(path==='/runtime/plain-wait'){
      assert.equal(body.attachmentFollow,true)
      declared=body
      assert.equal(await inspect('1',body.members[0].waitScope,'waiting'),true)
      opened.resolve()
      return finish.promise
    }
    if(path==='/runtime/plain-wait-attachment'){
      sent.push(body)
      assert.deepEqual([body.anchor,body.native.packet.message_id,body.nonce],['23010','23011',declared.nonce])
      const witness=[body.native.readScope,'private',bot,sender,'','23011','23010',body.nonce]
      assert.equal(await inspect('2',body.native.waiterScope,'sdk-waiter',[...witness.slice(0,-1),'wrong']),false)
      assert.equal(await inspect('3',body.native.waiterScope,'sdk-waiter',witness),true)
      assert.equal(await inspect('3',body.native.waiterScope,'sdk-waiter',witness),false)
      finish.resolve(Response.json({ok:true,nonce:declared.nonce,state:'ready',memberIds:['23010'],members:1,
        ticket:'f'.repeat(32),patch:{system:'must not leak into the old reply',before:[],after:[]}}))
      return Response.json({ok:true,state:'followed'})
    }
    if(path==='/runtime/plain-wait-cancel')return Response.json({ok:true})
    assert.fail(path)
  }})
  const runtime=bridge.connectRuntime({describe:()=>({role:'fixture',account:bot,model:'configured'}),currentOneBot:()=>qq,
    socketFactory(){setImmediate(()=>socket.emit('open'));return socket},requestModel:()=>assert.fail('no independent model')})
  t.after(()=>runtime.close());runtime.setOneBot(qq);await hello
  const ready=once(socket,'onebot_state')
  socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',ingressProtocol:'napatri-native-ingress-v1',
    scopedReadProtocol:'napatri-onebot-reads-v1',observerProtocol:'napatri-observer-retention-v1',inboundComponentProtocol:INBOUND_COMPONENT_PROTOCOL})
  ;[{lease}]=await ready;socket.feed({kind:'onebot_ready',lease,ok:true})
  const first=packet('23010',text), attachment=packet('23011',image), wrong=packet('23012',image)
  const queue=createLegacyLink({
    policy:()=>({mode:'preview',contact:true,account:'onebot',bot,peer:sender,consent:true,projectionRev:0,authGen:0,epoch:0,revocationRev:0,routeRev:1}),
    stillInbound:()=>true,stillDelivered:()=>true,time:Date.now,clock:()=>clock,setTimer:fn=>{runTimer=fn;return {}},clearTimer(){},
    async preparePluginWait(packets,options){
      prepareEnded=await bridge.plainWait({packets,...options,attachmentCurrent:()=>true})
      textExited.resolve()
      return prepareEnded
    },
    prepare:()=>null,
    dispatchContact:()=>assert.fail('fixture never sends'),
  })
  assert.equal(runtime.offerIngress(first,qq,true,()=>true),true)
  queue.observe(first)
  assert.equal(queue.admit(first,{uid:sender,gid:'private',msgId:first.message_id,text:text[0].data.text}),true)
  clock=10000;runTimer();await opened.promise
  queue.observe(attachment) // Original barrier occurs before its legacy media admission.
  await textExited.promise
  assert.equal(prepareEnded,null)
  assert.equal(runtime.offerIngress(attachment,qq,true,()=>true),true)
  assert.equal(runtime.offerIngress(wrong,qq,true,()=>true),true)
  assert.equal(await bridge.offerTextWaitAttachment({packet:wrong,current:()=>true}),false)
  assert.equal(await bridge.offerTextWaitAttachment({packet:attachment,current:()=>false}),false)
  assert.equal(await bridge.offerTextWaitAttachment({packet:attachment,current:()=>true}),true)
  assert.equal(await bridge.offerTextWaitAttachment({packet:attachment,current:()=>true}),false)
  assert.equal(sent.length,1)
})
