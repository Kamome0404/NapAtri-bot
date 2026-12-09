import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAstrBotBridge } from '../../bot/lib/portable-astrbot.mjs'
import { createNativeRuntimeLink } from '../../bot/lib/portable-astrbot-runtime.mjs'
import { createChatCompletion, verifiedReplyToolset } from '../../bot/lib/atori-runtime/chat-completion.mjs'
import { prepareRuntimeText, runTurn, notifyPluginDelivered, notifyStructuredPluginDelivered, structuredPluginDraft } from '../../bot/lib/atori-runtime/turn.mjs'
import { planDecoratedResult } from '../../bot/lib/portable-astrbot-send.mjs'

const spec=[{type:'function',function:{name:'fixture_sdk_reader',description:'Look up the supplied topic',parameters:{type:'object',properties:{topic:{type:'string'}},required:['topic']}}}]
const called={type:'function',id:'sdk_fixture_call',function:{name:spec[0].function.name,arguments:'{"topic":"fixture"}'}}
const event={message_type:'private',self_id:'12345',user_id:'12346',message_id:'32345'}
const route={endpoint:'https://example.invalid/v1/chat/completions',model:'configured',key:'fixture-key',verifiedMode:'thinking-native-v1',routeRev:1}
const answer=(message,finish_reason)=>Response.json({model:route.model,choices:[{index:0,finish_reason,message:{role:'assistant',...message}}]})

function setup(t, provide, flags={}){
  let live=true
  const scope=prepareRuntimeText({account:'onebot',bot:event.self_id,peer:event.user_id,eventId:event.message_id,eventAt:Date.now(),
    isCurrent:()=>live,text:'original admitted message',baseSystem:'original persona',limits:{inputBytes:4000}})
  assert.ok(scope);t.after(scope.finish)
  const tools=verifiedReplyToolset(spec), wire=[], effects=[], receipts=[]
  const complete=createChatCompletion({route,maxRequestBytes:flags.bytes||16000,fetchImpl:async (url,{body})=>{
    assert.equal(url,route.endpoint)
    wire.push(JSON.parse(body));return provide(wire.length,wire.at(-1))
  }})
  const run=(invoke,extra={})=>runTurn({...scope,complete,fitsRequest:complete.fitsRequest,
    limits:{maxCalls:1,maxReads:0,outputTokens:160},reserveCall:()=>{effects.push('original');return true},
    reserveReplyToolCall:()=>{effects.push('continuation');return flags.budget!==false},
    allowStructuredResult:true,
    preparePluginRequest:({replyToolCurrent})=>{
      assert.equal(replyToolCurrent(),true)
      return {current:()=>live,patch:{system:'original SDK amendment',before:[],after:[]},
        registeredTools:{tools,invoke,close:()=>effects.push('closed')},
        confirmSent:result=>receipts.push(result),confirmDelivered:()=>assert.fail('multi-step trace must not pass as a plain terminal projection')}
    },...extra})
  return {scope,tools,wire,effects,receipts,run,revoke(){live=false}}
}

const proposed=()=>answer({content:null,tool_calls:[called],reasoning_content:'provider-native replay'},'tool_calls')

test('the original two requests carry only the explicit native tool and its real result',async t=>{
  const f=setup(t,(index)=>index===1?proposed():answer({content:'native completed answer'},'stop'))
  const draft=await f.run(async(call,signal)=>{
    assert.deepEqual(call,called);assert.equal(signal.aborted,false)
    assert.deepEqual(f.effects,['original','continuation'])
    return {content:'result returned by the registered tool'}
  })
  assert.equal(draft.text,'native completed answer');assert.equal(draft.calls,2)
  assert.deepEqual(f.effects,['original','continuation','closed'])
  assert.deepEqual(f.wire.map(x=>x.tool_choice),['auto','none'])
  assert.deepEqual(f.wire[0].tools,spec)
  assert.deepEqual(f.wire[0].messages,f.wire[1].messages.slice(0,-2))
  assert.equal(f.wire[1].messages.at(-2).reasoning_content,'provider-native replay')
  assert.deepEqual(f.wire[1].messages.at(-1),{role:'tool',tool_call_id:called.id,content:'result returned by the registered tool'})
  const parts=[{receiptId:'32346',at:Date.now(),text:draft.text}]
  assert.equal(notifyPluginDelivered(draft,parts,1,()=>true),true)
  assert.equal(notifyPluginDelivered(draft,parts,1,()=>true),false)
  assert.equal(f.receipts.length,1)
})

test('tool completion observes only the confirmed final model and rendered parts',async t=>{
  const observed=[]
  const f=setup(t,index=>index===1?proposed():answer({content:'unmodified final model reply'},'stop'))
  const draft=await f.run(()=>({content:'exact SDK tool output',confirmModel:value=>observed.push(value)}))
  assert.equal(draft.calls,2)
  assert.deepEqual(observed,[])
  assert.equal(notifyPluginDelivered(draft,[{receiptId:'32346',at:Date.now(),text:'proved rendered text'}],2,()=>true),false)
  assert.equal(notifyPluginDelivered(draft,[{receiptId:'32346',at:Date.now(),text:'proved rendered text'}],1,()=>false),false)
  const part={receiptId:'32346',at:Date.now(),text:'proved rendered text'}
  assert.equal(notifyPluginDelivered(draft,[part],1,()=>true),true)
  assert.equal(notifyPluginDelivered(draft,[part],1,()=>true),false)
  assert.deepEqual(observed,[{modelText:'unmodified final model reply',receipts:[{id:part.receiptId,at:part.at,text:part.text}]}])
  assert.deepEqual(f.receipts,[])
  const bad=setup(t,index=>index===1?proposed():new Response(null,{status:502}))
  const failed=await bad.run(()=>({content:'exact SDK tool output',confirmModel:()=>assert.fail('failed model continuation')}))
  assert.equal(failed.kind,'unavailable')
  assert.equal(notifyPluginDelivered(failed,[part],1,()=>true),false)
})

test('a native message result consumes the ordinary send lane instead of a second model answer',async t=>{
  const f=setup(t,index=>{assert.equal(index,1);return proposed()})
  const plan=planDecoratedResult([[{type:'text',data:{text:'original tool reply'}}]],event,{allowPlain:true})
  const acks=[]
  const draft=await f.run((_call,_signal,structured)=>{assert.equal(structured,true);return {plan,confirm:data=>acks.push(data)}})
  assert.equal(draft.calls,1);assert.equal(structuredPluginDraft(draft),plan)
  const receipts=[{receiptId:'32346',text:'original tool reply',kinds:['text'],at:Date.now()}]
  assert.equal(notifyStructuredPluginDelivered(draft,[],()=>true),false)
  assert.equal(notifyStructuredPluginDelivered(draft,receipts,()=>true),true)
  assert.equal(notifyStructuredPluginDelivered(draft,receipts,()=>true),false)
  assert.equal(acks[0].modelText,null)
})

test('no budget, lost authority or unrecognized selection never invokes or replays a tool',async t=>{
  const no=setup(t,()=>proposed(),{budget:false})
  assert.equal((await no.run(()=>assert.fail('no original reservation'))).reason,'budget_exhausted')
  assert.equal(no.wire.length,1)
  const revoked=setup(t,()=>proposed())
  const incomplete=await revoked.run(async()=>{revoked.revoke();return {content:'old scope output'}})
  assert.equal(incomplete.kind,'cancelled');assert.equal(revoked.wire.length,1)
  const wrong=setup(t,()=>answer({content:null,tool_calls:[{...called,function:{...called.function,name:'not_in_live_sdk_offer'}}],reasoning_content:'x'},'tool_calls'))
  assert.equal((await wrong.run(()=>assert.fail('not actually selected'))).protocolDetail,'tool_identity')
  const oversize=setup(t,(_n,req)=>{assert.equal(req.tools,undefined);return answer({content:'unchanged default answer'},'stop')},{bytes:4000})
  const regular=await oversize.run(()=>assert.fail('unbudgeted tool'),{preparePluginRequest:()=>({current:()=>true,
    registeredTools:{tools:verifiedReplyToolset([{...spec[0],function:{...spec[0].function,description:'x'.repeat(5000)}}]),invoke:()=>assert.fail('oversize')}})})
  assert.equal(regular.calls,1);assert.equal(regular.text,'unchanged default answer')
})

class Socket extends EventEmitter {
  readyState=1
  send(raw,done){const frame=JSON.parse(raw);done();this.emit(frame.kind,frame)}
  close(){this.readyState=3;this.emit('close')}
  terminate(){this.close()}
  feed(frame){this.emit('message',JSON.stringify(frame),false)}
}

test('platform proof is scoped to the exact original packet and does not survive cancellation',{timeout:3500},async t=>{
  const local=new Socket(), qq={}, hello=once(local,'hello')
  const binding={instance:'a'.repeat(32),token:'b'.repeat(64),port:46321}
  const link=createNativeRuntimeLink({binding:()=>binding,identity:()=>({nativeRuntime:{protocol:'napatri-runtime-v1'}}),
    describe:()=>({account:event.self_id,role:'fixture',model:'configured'}),currentOneBot:()=>qq,requestModel:()=>assert.fail('not in this regression'),
    socketFactory(){setImmediate(()=>local.emit('open'));return local}})
  t.after(()=>link.close());link.setOneBot(qq);await hello
  const connect=once(local,'onebot_state')
  local.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',ingressProtocol:'napatri-native-ingress-v1',
    scopedReadProtocol:'napatri-onebot-reads-v1',observerProtocol:'napatri-observer-retention-v1'})
  const [{lease}]=await connect;local.feed({kind:'onebot_ready',lease,ok:true})
  const packet={...event,post_type:'message',sender:{user_id:event.user_id},message:[{type:'text',data:{text:'original fixture'}}]}
  const observed=once(local,'onebot_ingress');assert.equal(link.offerIngress(packet,qq,true,()=>true),true)
  const [seen]=await observed;local.feed({kind:'onebot_ingress_ack',id:seen.id,lease,accepted:true})
  let current=true
  assert.equal(link.openPlainToolGrant(binding.instance,{...packet},()=>true),null)
  const grant=link.openPlainToolGrant(binding.instance,packet,()=>current)
  assert.ok(grant)
  const witness=[seen.readScope,'private',event.self_id,event.user_id,'',event.message_id]
  async function inspect(id,identity,purpose='reply-tools'){
    const reply=once(local,'onebot_retention_result')
    local.feed({kind:'onebot_retention_probe',id:id.repeat(32),source:grant.scope,lease,purpose,mediaIdentity:identity})
    return (await reply)[0].allowed
  }
  assert.equal(await inspect('1',witness,'reply-media'),false)
  assert.equal(await inspect('2',[...witness.slice(0,-1),'other']),false)
  assert.equal(await inspect('3',witness),true)
  assert.equal(await inspect('3',witness),false)
  current=false
  assert.equal(await inspect('4',witness),false)
  grant.close();current=true
  assert.equal(await inspect('5',witness),false)
})

test('bridge sends the opaque proof only with one fully settled SDK continuation',{timeout:4500},async t=>{
  const home=mkdtempSync(join(process.cwd(),'.plain-tool-terminal-')), dir=join(home,'data','astrbot-compat')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const binding={protocol:'napatri-astrbot-v1',version:'4.30.3',instance:'a'.repeat(32),token:'b'.repeat(64),port:43152,pid:process.pid}
  mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'endpoint.json'),JSON.stringify(binding))
  const local=new Socket(), hello=once(local,'hello'), qq={}, submissions=[]
  const ticket='c'.repeat(32), toolTicket='d'.repeat(32), proof='e'.repeat(32)
  const bridge=createAstrBotBridge(home,{fetcher:async(url,options)=>{
    const path=new URL(url).pathname, body=options.body&&JSON.parse(options.body)
    if(path==='/status')return Response.json({ok:true,...binding,commands:[],nativeRuntime:{protocol:'napatri-runtime-v1',
      plainRequest:{protocol:'napatri-plain-request-v1',registeredReplyTools:{protocol:'napatri-sdk-reply-tools-v1',terminalProtocol:'napatri-sdk-confirmed-tool-terminal-v1'}}}})
    if(path==='/runtime/plain-request'){
      assert.match(body.replyTools,/^[a-f0-9]{32}$/u)
      return Response.json({ok:true,nonce:body.nonce,state:'unchanged',deliveryTicket:ticket,toolTicket,tools:spec,delivery:true,sendOnly:true})
    }
    if(path==='/runtime/plain-tool'){
      assert.deepEqual(body.call,{id:called.id,name:called.function.name,arguments:called.function.arguments})
      assert.equal(body.ticket,toolTicket)
      return Response.json({ok:true,id:called.id,state:'text',content:'real SDK content',continuationProof:proof})
    }
    if(path==='/runtime/plain-delivered'){submissions.push(body);return Response.json({ok:true})}
    assert.fail(path)
  }})
  const link=bridge.connectRuntime({describe:()=>({role:'fixture',account:event.self_id,model:'configured'}),currentOneBot:()=>qq,
    requestModel:()=>assert.fail('must not call an independent model'),socketFactory(){setImmediate(()=>local.emit('open'));return local}})
  t.after(()=>link.close());link.setOneBot(qq);await hello
  const open=once(local,'onebot_state')
  local.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',ingressProtocol:'napatri-native-ingress-v1',
    scopedReadProtocol:'napatri-onebot-reads-v1',observerProtocol:'napatri-observer-retention-v1'})
  const [{lease}]=await open;local.feed({kind:'onebot_ready',lease,ok:true})
  const packet={...event,post_type:'message',sender:{user_id:event.user_id},message:[{type:'text',data:{text:'original'}}]}
  const observed=once(local,'onebot_ingress');assert.equal(link.offerIngress(packet,qq,true,()=>true),true)
  const [input]=await observed;local.feed({kind:'onebot_ingress_ack',id:input.id,lease,accepted:true})
  const result=await bridge.plainRequest({packet,texts:['original'],current:()=>true,replyToolCurrent:()=>true})
  const tool=await result.registeredTools.invoke(called,new AbortController().signal,true)
  result.registeredTools.close()
  assert.equal(tool.content,'real SDK content');assert.equal(tool.proof,undefined)
  assert.deepEqual(submissions,[])
  const evidence={modelText:'unmodified final',receipts:[{id:'42346',at:Date.now(),text:'decorated'}]}
  await tool.confirmModel(evidence)
  await result.confirmSent({receipts:evidence.receipts})
  assert.deepEqual(submissions,[{ticket,lease,anchor:event.message_id,...evidence,toolProof:proof}])
})
