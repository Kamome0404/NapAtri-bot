import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter, once } from 'node:events'
import { createNativeRuntimeLink, projectNativeIngressPacket } from '../../bot/lib/portable-astrbot-runtime.mjs'
import { observedReadWitness, planScopedRead, projectScopedRead } from '../../bot/lib/portable-astrbot-reads.mjs'
import { COMMAND_FILE_PROTOCOL, planNativeCommandSend, planNativeFileUpload, confirmedNativeFileUpload,
  planConfiguredSessionSend, confirmedNativeSend, permittedCommandCrossGroup } from '../../bot/lib/portable-astrbot-send.mjs'
import { CONFIGURED_SESSION_PROTOCOL, createConfiguredSessionLane } from '../../bot/lib/portable-astrbot-bg-send.mjs'
import { OBSERVED_MEDIA_ACTION, qqAttachmentUrl, readObservedMedia } from '../../bot/lib/portable-astrbot-inbound.mjs'
import { createRichReplyStage } from '../../bot/lib/portable-astrbot-rich-reply.mjs'
import { prepareRuntimeText, runTurn, pluginDraftCurrent, notifyPluginDelivered } from '../../bot/lib/atori-runtime/turn.mjs'
import { createLegacyLink, prepareAfterPluginWait } from '../../bot/lib/atori-runtime/legacy-link.mjs'
import { createGroupLink } from '../../bot/lib/atori-runtime/group-link.mjs'
import { astrBotViewRequestKind, createAstrBotBridge, preservesNamedReply, readAstrCommand } from '../../bot/lib/portable-astrbot.mjs'

const here=dirname(fileURLToPath(import.meta.url))
const bot='10001', uid='10002', gid='12001'
const text=(s)=>({type:'text',data:{text:s}})
const packet=(id='101', parts=[text('/morse .-')])=>({post_type:'message',message_type:'private',self_id:bot,user_id:uid,message_id:id,sender:{user_id:uid},message:parts})
const capability={protocol:'napatri-astrbot-v1',version:'4.30.3',instance:'a'.repeat(32),token:'c'.repeat(64),port:46111}

function fixture(t, handler, {online=true}={}){
  const home=mkdtempSync(join(here,'.port-test-')), state=join(home,'data','astrbot-compat')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  if(online){mkdirSync(state,{recursive:true});writeFileSync(join(state,'endpoint.json'),JSON.stringify(capability))}
  const replies=[],requests=[]
  const bridge=createAstrBotBridge(home,{fetcher:async(url,opts)=>{
    assert.ok(url.startsWith('http://127.0.0.1:46111/'))
    const name=new URL(url).pathname, body=opts.body&&JSON.parse(opts.body)
    requests.push({name,body})
    if(name==='/status')return Response.json({ok:true,protocol:capability.protocol,version:capability.version,instance:capability.instance,commands:['/morse','/tool action']})
    return handler(body)
  }})
  const run=(p=packet(),current=()=>true)=>bridge.run({packet:p,text:readAstrCommand(p,bot),role:'atori',bot,secret:'test-controller-secret',current,send:async x=>{replies.push(x)}})
  return {run,replies,requests}
}

test('a proved group name call owns the original reply, not a new or unaddressed send',()=>{
  function member(id, reason, content){
    const proof={recipient:'bot',action:'reply',reasonCode:reason,evidenceIds:[id]}
    return {...packet(id,[text(content)]),message_type:'group',group_id:gid,
      _p3Claimed:true,_p3Decision:proof,_groupReaderDecision:proof}
  }
  const first=member('20011','direct_vocative','亚托莉，你在吗'), follow=member('20012','pending_followup','就问一句'),
    unaddressed=member('20013','no_anchor','平常说话')
  const live=()=>true
  const request={stopped:true,stopPhase:'request',current:live}
  const waiting={...request,stopPhase:'wait',memberIds:['20011','20012']}
  assert.equal(preservesNamedReply(request,[first],live),true)
  assert.equal(preservesNamedReply(waiting,[first,follow],live),true)
  for(const [result, packets, source] of [
    [request,[first],()=>false], [{...request,current:()=>false},[first],live],
    [{...request,stopPhase:'entry'},[first],live], [{...request,stopPhase:'response'},[first],live],
    [{...request,stopPhase:undefined},[first],live], [waiting,[first],live], [waiting,[follow,first],live],
    [request,[follow],live], [request,[unaddressed],live],
    [request,[{...first,_p3Claimed:false}],live],
    [request,[{...first,_groupReaderDecision:{...first._groupReaderDecision,recipient:'other'}}],live],
    [request,[{...first,_groupReaderDecision:{...first._groupReaderDecision,evidenceIds:['20014']}}],live],
    [request,[{...first,message:[{type:'at',data:{qq:bot}},...first.message]}],live],
    [request,[{...first,message:[text('/亚托莉你在吗')]}],live],
    [request,[first,{...follow,group_id:'12002'}],live], [request,[{...first,message_type:'private'}],live],
  ]) assert.equal(preservesNamedReply(result,packets,source),false)
})

test('only exact original text or text plus the bot mention is admitted',()=>{
  assert.equal(readAstrCommand(packet(),bot),'/morse .-')
  assert.equal(readAstrCommand(packet('102',[text('说到 /morse .-')]),bot),'')
  assert.equal(readAstrCommand(packet('103',[{type:'reply',data:{id:'100'}},text('/morse .-')]),bot),'')
  const group={...packet(),message_type:'group',group_id:gid,message:[{type:'at',data:{qq:bot}},text('/morse .-')]}
  assert.equal(readAstrCommand(group,bot),'/morse .-')
  assert.equal(readAstrCommand({...group,message:[{type:'at',data:{qq:uid}},text('/morse .-')]},bot),'')
  assert.equal(readAstrCommand({...packet(),sender:{user_id:'30001'}},bot),'')
})

test('component is optional; chat and unknown slash commands do not go to Python',async t=>{
  const absent=fixture(t,()=>assert.fail('not installed'),{online:false})
  assert.equal(await absent.run(),false); assert.deepEqual(absent.requests,[])
  const f=fixture(t,()=>assert.fail('unknown command must not reach Python'))
  assert.equal(await f.run(packet('109',[text('普通聊天')])),false);assert.deepEqual(f.requests,[])
  assert.equal(await f.run(packet('110',[text('/morsehelp')])),false)
  assert.deepEqual(f.requests.map(x=>x.name),['/status'])
})

test('matches a single command, returns literal result once, and replaces all QQ identities with opaque scope',async t=>{
  const f=fixture(t,b=>Response.json({ok:true,nonce:b.nonce,state:'reply',text:'[CQ:literal] || 结果: a'}))
  assert.equal(await f.run(),true);assert.equal(await f.run(),true)
  assert.deepEqual(f.replies,['[CQ:literal] || 结果: a'])
  const body=f.requests[1].body
  assert.deepEqual(Object.keys(body).sort(),['kind','nonce','peer','scope','text'])
  for(const k of ['peer','scope','nonce'])assert.match(body[k],/^[a-f0-9]{32}$/u)
  assert.notEqual(body.peer,body.scope)
  assert.ok(!JSON.stringify(body).includes('test-controller-secret'))
  assert.equal(f.requests.filter(x=>x.name==='/dispatch').length,1)
})

test('wrong nonce, failed bridge, or changed socket can never replay or use a forged destination',async t=>{
  const wrong=fixture(t,()=>Response.json({ok:true,nonce:'f'.repeat(32),state:'reply',text:'not this turn'}))
  assert.equal(await wrong.run(),true); assert.equal(await wrong.run(),true)
  assert.deepEqual(wrong.replies,['没有确认到这次插件结果。'])
  let live=true
  const expired=fixture(t,b=>{live=false;return Response.json({ok:true,nonce:b.nonce,state:'reply',text:'late'})})
  assert.equal(await expired.run(packet(),()=>live),true);assert.deepEqual(expired.replies,[])
  const stopped=fixture(t,b=>Response.json({ok:true,state:'no_match',nonce:b.nonce}))
  assert.equal(await stopped.run(),false);assert.deepEqual(stopped.replies,[])
})

test('native view transport handles only the scoped page assets and extension API',async t=>{
  const token='example.page.signature',asset='/api/v1/plugins/example/views/panel/_t/'+token+'/app.js'
  assert.equal(astrBotViewRequestKind(asset),'asset')
  assert.equal(astrBotViewRequestKind('/api/plugin/page/bridge-sdk.js'),'asset')
  assert.equal(astrBotViewRequestKind('/api/astrbot/view-api/'+token+'/status'),'api')
  for(const path of ['/api/astrbot/config','/api/v1/plugins/example/config','/api/v1/plugins/example/views/panel/app.js','/api/astrbot/view-api/not-a-token/status'])assert.equal(astrBotViewRequestKind(path),'')
  const home=mkdtempSync(join(here,'.port-test-')),state=join(home,'data','astrbot-compat')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  mkdirSync(state,{recursive:true});writeFileSync(join(state,'endpoint.json'),JSON.stringify(capability))
  let calls=0
  const bridge=createAstrBotBridge(home,{fetcher:async(url,options)=>{
    if(new URL(url).pathname==='/status')return Response.json({ok:true,protocol:capability.protocol,version:capability.version,instance:capability.instance,commands:[],nativeViews:true})
    calls++
    assert.equal(new URL(url).pathname,asset)
    assert.equal(options.headers.authorization,'Bearer '+capability.token)
    assert.equal(options.headers.cookie,undefined)
    return new Response('original asset',{headers:{'content-type':'text/javascript'}})
  }})
  const origin='http://127.0.0.1:3211'
  assert.equal(await bridge.pageRequest(new URL('/api/astrbot/config',origin)),null)
  assert.equal(await bridge.pageRequest(new URL(asset,origin),{method:'POST'}),null)
  const reply=await bridge.pageRequest(new URL(asset,origin),{headers:{cookie:'must not forward',authorization:'browser value'}})
  assert.equal(await reply.text(),'original asset');assert.equal(calls,1)
})

test('model bridge waits for the bound host, relays real response frames once, and cancels on close', { timeout: 4000 }, async t=>{
  class LocalSocket extends EventEmitter {
    readyState=1
    sent=[]
    send(text,done){const frame=JSON.parse(text);this.sent.push(frame);done();this.emit('outgoing',frame)}
    close(){this.readyState=3;this.emit('close')}
    terminate(){this.close()}
    feed(frame){this.emit('message',JSON.stringify(frame),false)}
  }
  const socket=new LocalSocket(), requested=[], sentHello=once(socket,'outgoing')
  const started=Promise.withResolvers(), aborted=Promise.withResolvers()
  const runtime=createNativeRuntimeLink({
    binding:()=>capability,identity:()=>({nativeRuntime:{protocol:'napatri-runtime-v1'}}),
    describe:()=>({role:'atori',account:bot,model:'configured-model'}),
    requestModel:async (body,signal)=>{
      requested.push(body)
      if(body.wait) return new Promise((_,reject)=>{
        signal.addEventListener('abort',()=>{aborted.resolve();reject(signal.reason)},{once:true});started.resolve()
      })
      return new Response('data: reply\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream','set-cookie':'not forwarded'}})
    },
    socketFactory(url,options){
      assert.equal(url,'ws://127.0.0.1:46111/runtime')
      assert.equal(options.headers.authorization,'Bearer '+capability.token)
      setImmediate(()=>socket.emit('open'));return socket
    },
  })
  t.after(()=>runtime.close())
  // Keep this one-shot regression alive while the link's first timer is unref'ed.
  const guard=setTimeout(()=>socket.emit('error',Error('no hello')),2500);t.after(()=>clearTimeout(guard))
  const [hello]=await sentHello;clearTimeout(guard)
  assert.equal(hello.kind,'hello');assert.equal(hello.model,'configured-model')
  assert.ok(!JSON.stringify(hello).includes(capability.token))
  const id='b'.repeat(32), request={kind:'model_request',id,body:{model:'configured-model',stream:true}}
  socket.feed(request);assert.equal(requested.length,0)
  socket.feed({kind:'ready',protocol:'napatri-runtime-v1'})
  assert.equal(runtime.ready(),true)
  const ended=Promise.withResolvers()
  socket.on('outgoing',frame=>{if(frame.kind==='model_end')ended.resolve()})
  socket.feed(request);socket.feed(request);await ended.promise
  assert.deepEqual(requested,[request.body])
  const response=socket.sent.filter(x=>x.id===id)
  assert.deepEqual(response.map(x=>x.kind),['model_start','model_chunk','model_end'])
  assert.deepEqual(response[0].headers,{'content-type':'text/event-stream'})
  assert.equal(Buffer.from(response[1].data,'base64').toString(),'data: reply\n\ndata: [DONE]\n\n')
  socket.feed({kind:'model_request',id:'d'.repeat(32),body:{wait:true}});await started.promise
  socket.close();await aborted.promise
  assert.equal(runtime.ready(),false)
})

test('native OneBot commands require the matching verified lease and cannot forward unrelated packet data', { timeout: 4000 }, async t=>{
  class LocalSocket extends EventEmitter {
    readyState=1
    send(text,done){const frame=JSON.parse(text);done();this.emit(frame.kind,frame)}
    close(){this.readyState=3;this.emit('close')}
    terminate(){this.close()}
    feed(frame){this.emit('message',JSON.stringify(frame),false)}
  }
  const socket=new LocalSocket(), hello=once(socket,'hello'), reads=[]
  const old={label:'old verified socket'}, replacement={label:'new verified socket'}
  let login=old
  const runtime=createNativeRuntimeLink({
    binding:()=>capability,identity:()=>({nativeRuntime:{protocol:'napatri-runtime-v1'}}),
    describe:()=>({role:'atori',account:bot,model:'configured-model'}),
    requestModel:()=>assert.fail('unexpected model request'),currentOneBot:()=>login,
    readOneBot:async(action,bound)=>{reads.push({action,bound});return {user_id:bot}},
    socketFactory(){setImmediate(()=>socket.emit('open'));return socket},
  })
  t.after(()=>runtime.close())
  const guard=setTimeout(()=>socket.emit('error',Error('no hello')),2500);t.after(()=>clearTimeout(guard))
  runtime.setOneBot(old);await hello;clearTimeout(guard)
  const initial=once(socket,'onebot_state')
  socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1'})
  const [lease]=await initial
  assert.match(lease.lease,/^[a-f0-9]{32}$/u)
  const original={...packet(),sender:{user_id:uid,nickname:'verified',role:'admin'},_localSecret:'do not transmit'}
  assert.equal(runtime.nativeCommand(capability.instance,original),null)
  const read=once(socket,'onebot_result')
  socket.feed({kind:'onebot_read',id:'b'.repeat(32),lease:lease.lease,action:'get_login_info'})
  assert.deepEqual((await read)[0].result,{ok:true,data:{user_id:bot}})
  const write=once(socket,'onebot_result')
  socket.feed({kind:'onebot_read',id:'d'.repeat(32),lease:lease.lease,action:'send_msg'})
  assert.deepEqual((await write)[0].result,{ok:false})
  assert.deepEqual(reads,[{action:'get_login_info',bound:old}])
  socket.feed({kind:'onebot_ready',lease:lease.lease,ok:true})
  assert.equal(runtime.nativeCommand('different component',original),null)
  const bound=runtime.nativeCommand(capability.instance,original)
  assert.equal(bound.lease,lease.lease);assert.equal(bound.packet.user_id,uid)
  assert.equal(bound.packet.sender.nickname,'verified');assert.equal(bound.packet._localSecret,undefined)
  assert.equal(bound.role,undefined)
  login=replacement;assert.equal(runtime.nativeCommand(capability.instance,original),null)
  const rebind=once(socket,'onebot_state');runtime.setOneBot(replacement)
  const [next]=await rebind;assert.notEqual(next.lease,lease.lease)
  socket.feed({kind:'onebot_ready',lease:lease.lease,ok:true})
  assert.equal(runtime.nativeCommand(capability.instance,original),null)
  socket.feed({kind:'onebot_ready',lease:next.lease,ok:true})
  assert.equal(runtime.nativeCommand(capability.instance,original)?.lease,next.lease)
})

test('regex dispatch is negotiated only for an existing admitted slash packet and cannot wake ordinary chat', {timeout:4000}, async t=>{
  class LocalSocket extends EventEmitter {
    readyState=1
    send(raw,done){const message=JSON.parse(raw);done();this.emit(message.kind,message)}
    close(){this.readyState=3;this.emit('close')}
    terminate(){this.close()}
    feed(message){this.emit('message',JSON.stringify(message),false)}
  }
  const home=mkdtempSync(join(here,'.port-test-')), state=join(home,'data','astrbot-compat')
  mkdirSync(state,{recursive:true});writeFileSync(join(state,'endpoint.json'),JSON.stringify(capability))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const socket=new LocalSocket(), login={}, called=[]
  const bridge=createAstrBotBridge(home,{fetcher:async(url,opts)=>{
    if(new URL(url).pathname==='/status')return Response.json({ok:true,...capability,commands:[],
      commandDiscovery:'napatri-sdk-command-discovery-v1',sdkRegexCommands:1,nativeRuntime:{protocol:'napatri-runtime-v1'}})
    const body=JSON.parse(opts.body);called.push(body)
    return Response.json({ok:true,nonce:body.nonce,state:'no_match'})
  }})
  const link=bridge.connectRuntime({describe:()=>({role:'atori',account:bot,model:'configured'}),currentOneBot:()=>login,
    requestModel:()=>assert.fail('no model'),socketFactory(){setImmediate(()=>socket.emit('open'));return socket}})
  t.after(()=>link.close())
  const opened=once(socket,'hello');link.setOneBot(login);await opened
  const pending=once(socket,'onebot_state');socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1'})
  const [{lease}]=await pending;socket.feed({kind:'onebot_ready',lease,ok:true})
  const send=()=>assert.fail('matching alone never sends')
  const run=(p,command)=>bridge.run({packet:p,text:command,role:'atori',bot,current:()=>true,secret:'fixture-secret',send})
  assert.equal(await run(packet('6860',[text('普通发言')]),'/pattern'),false)
  assert.equal(await run(packet('6861',[text('/pattern')]),'/pattern'),false)
  assert.equal(called.length,1);assert.equal(called[0].discover,true)
  assert.equal(called[0].native.packet.message_id,'6861')
})

test('native text request additions use the original budget, scope and single response lane', async t=>{
  const prepare=()=>prepareRuntimeText({account:'onebot',bot,peer:uid,eventId:'20001',eventAt:Date.now(),
    text:'当前原话',baseSystem:'原系统内容',isCurrent:()=>true})
  const patch={system:'补充系统内容',before:['临时记忆'],after:['认主补充']}
  let grant=true, requests=[],hookCalls=0, original
  const make=({limit=()=>true, revoke=false}={})=>{
    const turn=prepare();assert.ok(turn);t.after(turn.finish);original=turn.view.messages
    return runTurn({...turn,limits:{outputTokens:300,maxCalls:1,maxReads:0},reserveCall:()=>true,
      preparePluginRequest:async({permit,signal})=>{
        assert.equal(permit.frame.eventId,'20001');assert.equal(signal.aborted,false);hookCalls++
        return {patch,current:()=>grant}
      },
      fitsRequest:limit,complete:async request=>{
        requests.push(request.messages);if(revoke)grant=false
        return {kind:'final',text:'模型收到并仅回复一次'}
      },
    })
  }
  const withAddon=await make()
  assert.equal(withAddon.kind,'draft');assert.equal(withAddon.calls,1);assert.equal(hookCalls,1)
  assert.deepEqual(requests[0].map(x=>x.role),['system','user'])
  assert.match(requests[0][0].content,/原系统内容[\s\S]*补充系统内容/u)
  assert.match(requests[0][1].content,/临时记忆[\s\S]*当前原话[\s\S]*认主补充/u)
  assert.equal(pluginDraftCurrent(withAddon),true)
  grant=false;assert.equal(pluginDraftCurrent(withAddon),false)
  grant=true;requests=[]
  const plain=await make({limit:req=>!req.messages[0].content.includes('补充系统内容')})
  assert.equal(plain.kind,'draft');assert.equal(plain.calls,1);assert.deepEqual(requests[0],original)
  assert.equal(plain.pluginContextCurrent,undefined)
  const stale=await make({revoke:true})
  assert.equal(stale.kind,'cancelled');assert.equal(stale.reason,'context_changed')
})

test('native model-response hook can stop only the response that used the admitted overlay', async t=>{
  const responses=[]
  async function launch(allowAddon, revoke=false){
    let allowed=true
    const turn=prepareRuntimeText({account:'onebot',bot,peer:uid,eventId:'20006',eventAt:Date.now(),
      text:'用户原话',baseSystem:'原系统内容',isCurrent:()=>true})
    assert.ok(turn);t.after(turn.finish)
    return runTurn({...turn,limits:{outputTokens:300,maxCalls:1,maxReads:0},reserveCall:()=>true,
      preparePluginRequest:()=>({patch:{system:'',before:[],after:['同批原窗口补充']},current:()=>allowed,
        observeResponse:(text,signal)=>{responses.push(text);assert.equal(signal.aborted,false);return {stopped:true}}}),
      fitsRequest:request=>allowAddon||!request.messages.at(-1).content.includes('同批原窗口补充'),
      complete:async()=>{if(revoke)allowed=false;return {kind:'final',text:'模型只生成这一条'}},
    })
  }
  const stopped=await launch(true);assert.equal(stopped.reason,'plugin_stopped');assert.equal(stopped.calls,1)
  assert.deepEqual(responses,['模型只生成这一条'])
  assert.equal((await launch(false)).kind,'draft');assert.equal(responses.length,1)
  assert.equal((await launch(true,true)).reason,'context_changed');assert.equal(responses.length,1)
})

test('a newer private message prevents the stale waiting overlay from replacing the original batch', {timeout:4000}, async()=>{
  let clock=0, timer, began, finish, seen, completeCall
  const started=new Promise(resolve=>{began=resolve}), complete=new Promise(resolve=>{completeCall=resolve})
  const waits=[]
  const link=createLegacyLink({
    policy:()=>({mode:'preview',contact:true,account:'onebot',bot,peer:uid,consent:true,projectionRev:0,authGen:0,epoch:0,revocationRev:0,routeRev:1}),
    time:Date.now, clock:()=>clock,setTimer:fn=>{timer=fn;return {}},clearTimer(){},
    stillInbound:()=>true, stillDelivered:()=>true, scopeSourcesCurrent:()=>true,
    preparePluginWait:async(packets)=>{
      waits.push(packets.map(p=>p.message_id));began()
      return await new Promise(resolve=>{finish=()=>resolve({tail:'只能属于此前快照的句子',current:()=>true,afterModel:()=>assert.fail('stale model hook')})})
    },
    prepare:()=>({baseSystem:'原设置',limits:{outputTokens:120,maxCalls:1,maxReads:0},fitsRequest:()=>true,reserveCall:()=>true,
      complete:async request=>{seen=request.messages;completeCall();return {kind:'final',text:'只答当前一起发送的内容'}},
    }),dispatchContact:async()=>({receipts:[],parts:[]}),
  })
  const admit=(id,content)=>{
    const event={...packet(id,[text(content)]),time:Math.floor(Date.now()/1000)}
    link.observe(event);assert.equal(link.admit(event,{uid,gid:'private',msgId:id,text:content}),true)
  }
  admit('21001','第一句真实输入');clock=10000;timer();await started
  admit('21002','迟来的原文');clock=20000;finish();await complete
  assert.deepEqual(waits,[['21001']])
  assert.match(seen.at(-1).content,/第一句真实输入[\s\S]*迟来的原文/u)
  assert.ok(!seen.at(-1).content.includes('只能属于此前快照的句子'))
})

for(const sdkWaiter of [false,true])test('live wait keeps only the original follow-up proof and rejects forged membership: '+sdkWaiter, {timeout:4000}, async t=>{
  class LocalSocket extends EventEmitter {
    readyState=1
    send(text,done){const frame=JSON.parse(text);done();this.emit(frame.kind,frame)}
    close(){this.readyState=3;this.emit('close')}
    terminate(){this.close()}
    feed(frame){this.emit('message',JSON.stringify(frame),false)}
  }
  const home=mkdtempSync(join(here,'.port-test-')), data=join(home,'data','astrbot-compat')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  mkdirSync(data,{recursive:true});writeFileSync(join(data,'endpoint.json'),JSON.stringify(capability))
  const begins=Promise.withResolvers(), transportComplete=Promise.withResolvers(), joins=[]
  let open
  const bridge=createAstrBotBridge(home,{fetcher:async(url,options)=>{
    const path=new URL(url).pathname, body=options.body&&JSON.parse(options.body)
    if(path==='/status')return Response.json({ok:true,protocol:capability.protocol,version:capability.version,instance:capability.instance,commands:[],
      nativeRuntime:{protocol:'napatri-runtime-v1',textWindow:{protocol:'napatri-plain-wait-v1',followupProtocol:'napatri-wait-followup-v1',sourceKinds:['private','group'],
         ...(sdkWaiter?{sessionWaiterProtocol:'napatri-sdk-session-waiter-v1'}:{})}}})
    if(path==='/runtime/plain-wait'){begins.resolve(body);return transportComplete.promise}
    if(path==='/runtime/plain-wait-append'){
      joins.push(body)
      return Response.json({ok:true,id:String(body.member.packet.message_id),position:body.position})
    }
    return Response.json({ok:false},{status:404})
  }})
  const socket=new LocalSocket(), hello=once(socket,'hello'), qq={}
  const runtime=bridge.connectRuntime({describe:()=>({role:'atori',account:bot,model:'configured-model'}),currentOneBot:()=>qq,
    socketFactory(){setImmediate(()=>socket.emit('open'));return socket},requestModel:()=>assert.fail('not a model route')})
  t.after(()=>runtime.close())
  runtime.setOneBot(qq);await hello
  const bound=once(socket,'onebot_state')
  socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',
    ingressProtocol:'napatri-native-ingress-v1',scopedReadProtocol:'napatri-onebot-reads-v1',observerProtocol:'napatri-observer-retention-v1'})
  const [{lease}]=await bound;socket.feed({kind:'onebot_ready',lease,ok:true})
  function observed(mid,who=uid){
    const p={...packet(mid,[text('真实已准入字段')]),user_id:who,sender:{user_id:who}}
    assert.equal(runtime.offerIngress(p,qq,true,()=>true),true)
    return p
  }
  const first=observed('21011'), second=observed('21012'), unrelated=observed('21013','10009')
  const started=bridge.plainWait({packets:[first],current:()=>true,signal:new AbortController().signal,attachFollow:fn=>{open=fn}})
  const launch=await begins.promise
  assert.equal(launch.liveFollowups,true);assert.equal(typeof open,'function')
  assert.equal(launch.sdkSessionWaiter,sdkWaiter?true:undefined)
  assert.equal(await open(unrelated,1),false)
  assert.equal(await open(second,1),true)
  assert.equal(await open(second,2),false)
  assert.equal(joins.length,1);assert.equal(joins[0].nonce,launch.nonce)
  assert.equal(joins[0].member.packet.message_id,'21012')
  assert.notEqual(joins[0].member.waitScope,launch.members[0].waitScope)
  const later=joins[0].member,original=launch.members[0]
  const witness=row=>[row.readScope,...['message_type','self_id','user_id','group_id','message_id'].map(key=>String(row.packet[key]??''))]
  async function probe(id,scope,purpose,mediaIdentity){
    const reply=once(socket,'onebot_retention_result')
    socket.feed({kind:'onebot_retention_probe',lease,id:id.repeat(32),source:scope,purpose,mediaIdentity})
    return (await reply)[0].allowed
  }
  if(sdkWaiter){
    assert.notEqual(later.waiterScope,later.waitScope)
    assert.equal(await probe('1',original.waiterScope,'sdk-waiter',witness(original)),false) // never admitted
    assert.equal(await probe('2',later.waitScope,'waiting'),true)
    assert.equal(await probe('3',later.waiterScope,'waiting'),false)
    assert.equal(await probe('4',later.waiterScope,'sdk-waiter',witness(original)),false)
    assert.equal(await probe('5',later.waiterScope,'sdk-waiter',witness(later)),true)
    assert.equal(await probe('5',later.waiterScope,'sdk-waiter',witness(later)),false)
  }else assert.equal(later.waiterScope,undefined)
  transportComplete.resolve(Response.json({ok:true,nonce:launch.nonce,state:'ready',memberIds:['21011','21013'],members:2,
    ticket:'a'.repeat(32),patch:{system:'',before:[],after:['不属于本等待窗']},followups:1}))
  assert.equal(await started,null)
  if(sdkWaiter)assert.equal(await probe('7',later.waiterScope,'sdk-waiter',witness(later)),false)
})

test('plain decoration affects the send draft but not the source for confirmed terminal callbacks',async t=>{
  const delivered=[],decorating=[]
  let live=true
  const make=async(state)=>{
    const turn=prepareRuntimeText({account:'onebot',bot,peer:uid,eventId:'20008',eventAt:Date.now(),
      text:'已准入原话',baseSystem:'原系统内容',isCurrent:()=>true})
    assert.ok(turn);t.after(turn.finish)
    return runTurn({...turn,limits:{outputTokens:300,maxCalls:1,maxReads:0},reserveCall:()=>true,fitsRequest:()=>true,
      preparePluginRequest:()=>({patch:null,current:()=>live,confirmDelivered:row=>delivered.push(row),
        decorateResult:async(raw)=>{decorating.push(raw);if(state==='revoked')live=false
          return state==='stopped'?{stopped:true}:{text:'清洗后的文字'}}}),
      complete:async()=>({kind:'final',text:'**原始模型文字**'}),
    })
  }
  const decorated=await make('changed');assert.equal(decorated.text,'清洗后的文字')
  assert.equal(notifyPluginDelivered(decorated,[],1,()=>true),false)
  const receipt={receiptId:'30009',text:'清洗后的文字',at:Date.now()}
  assert.equal(notifyPluginDelivered(decorated,[receipt],1,()=>true),true)
  assert.deepEqual(delivered,[{modelText:'**原始模型文字**',receipts:[{id:receipt.receiptId,text:receipt.text,at:receipt.at}]}])
  assert.equal((await make('stopped')).reason,'plugin_stopped')
  const lost=await make('revoked');assert.equal(lost.text,'**原始模型文字**')
  assert.equal(notifyPluginDelivered(lost,[receipt],1,()=>true),false)
  assert.equal(decorating.length,3);assert.equal(delivered.length,1)
})

test('ordinary model response and waiting response share one dispatch, then decoration and a real-receipt contract',async t=>{
  const order=[],deliveries=[]
  const turn=prepareRuntimeText({account:'onebot',bot,peer:uid,eventId:'20023',eventAt:Date.now(),text:'同一轮原输入',
    baseSystem:'原配置人设',isCurrent:()=>true})
  assert.ok(turn);t.after(turn.finish)
  const current=()=>true
  const prepare=prepareAfterPluginWait({ticket:'window-proof',patch:{system:'',before:[],after:['原窗口补充']},current,
    afterModel:()=>assert.fail('waiting hook must not get a second model response')},options=>{
    assert.equal(options.waitTicket,'window-proof')
    return {current,patch:null,independentResponse:true,
      observeResponse:async(raw,_signal,flags)=>{order.push(['response',raw,flags.useWaitContext]);return {text:'响应钩子编辑'}},
      decorateResult:async(draft)=>{order.push(['decorate',draft]);return {text:'最终显示文字'}},
      confirmDelivered:data=>deliveries.push(data)}
  })
  const draft=await runTurn({...turn,limits:{outputTokens:120,maxCalls:1,maxReads:0},reserveCall:()=>true,fitsRequest:()=>true,
    preparePluginRequest:prepare,complete:async()=>({kind:'final',text:'未修改模型原稿'})})
  assert.equal(draft.text,'最终显示文字')
  assert.deepEqual(order,[['response','未修改模型原稿',true],['decorate','响应钩子编辑']])
  assert.equal(notifyPluginDelivered(draft,[],1,current),false)
  assert.equal(notifyPluginDelivered(draft,[{receiptId:'30211',text:draft.text,at:Date.now()}],1,current),true)
  assert.equal(deliveries[0].modelText,'未修改模型原稿')
  assert.equal(deliveries[0].receipts[0].text,'最终显示文字')
})

test('terminal plugin observation requires every actual text part and consumes the draft only once', async t=>{
  const events=[]
  let grant=true
  async function draft(patch=null,rejectAddon=false){
    const turn=prepareRuntimeText({account:'onebot',bot,peer:uid,eventId:'20002',eventAt:Date.now(),
      text:'已准入当前原话',baseSystem:'原系统内容',isCurrent:()=>true})
    assert.ok(turn);t.after(turn.finish)
    return runTurn({...turn,limits:{outputTokens:300,maxCalls:1,maxReads:0},reserveCall:()=>true,
      preparePluginRequest:()=>({patch,current:()=>grant,confirmDelivered:value=>events.push(value)}),
      fitsRequest:request=>!rejectAddon||!request.messages[0].content.includes('无法纳入预算'),
      complete:async()=>({kind:'final',text:'真实模型返回的文字'}),
    })
  }
  const ready=await draft();assert.equal(ready.kind,'draft')
  const part=(receiptId,text)=>({receiptId,text,at:Date.now()})
  const accepted=[part('30001','第一段'),part('30002','第二段')]
  const okay=()=>true
  assert.equal(notifyPluginDelivered(ready,[],2,okay),false)
  assert.equal(notifyPluginDelivered(ready,accepted.slice(0,1),2,okay),false)
  assert.equal(notifyPluginDelivered(ready,[accepted[0],accepted[0]],2,okay),false)
  assert.equal(notifyPluginDelivered(ready,[accepted[0],part('20002','不是回执')],2,okay),false)
  assert.equal(notifyPluginDelivered({...ready},accepted,2,okay),false)
  assert.equal(notifyPluginDelivered(ready,accepted,2,()=>false),false)
  grant=false;assert.equal(notifyPluginDelivered(ready,accepted,2,okay),false)
  grant=true;assert.equal(events.length,0)
  assert.equal(notifyPluginDelivered(ready,accepted,2,okay),true)
  assert.equal(notifyPluginDelivered(ready,accepted,2,okay),false)
  assert.deepEqual(events,[{modelText:'真实模型返回的文字',receipts:accepted.map(({receiptId,text,at})=>({id:receiptId,text,at}))}])
  const notUsed=await draft({system:'无法纳入预算',before:[],after:[]},true)
  assert.equal(notUsed.kind,'draft');assert.equal(notifyPluginDelivered(notUsed,[part('30003','已发')],1,okay),false)
})

test('a discarded model patch can report exact delivery to SDK sent hooks only',async t=>{
  const calls=[],sent=[],full=[]
  let granted=true
  const current=()=>granted
  const turn=prepareRuntimeText({account:'onebot',bot,peer:uid,eventId:'20051',eventAt:Date.now(),text:'原输入',
    baseSystem:'原本系统提示',isCurrent:()=>true})
  assert.ok(turn);t.after(turn.finish)
  const draft=await runTurn({...turn,limits:{outputTokens:100,maxCalls:1,maxReads:0},reserveCall:()=>true,
    preparePluginRequest:()=>({current,patch:{system:'超出原预算',before:[],after:[]},
      confirmDelivered:value=>full.push(value),confirmSent:value=>sent.push(value)}),
    fitsRequest:request=>!request.messages[0].content.includes('超出原预算'),
    complete:async request=>{calls.push(request.messages[0].content);return {kind:'final',text:'原模型原稿'}}})
  assert.equal(calls.length,1);assert.match(calls[0],/^原本系统提示/u);assert.ok(!calls[0].includes('超出原预算'));assert.equal(draft.kind,'draft')
  const part1={receiptId:'30151',text:'实际发送第一段',at:Date.now()},part2={receiptId:'30152',text:'实际发送第二段',at:Date.now()}
  assert.equal(notifyPluginDelivered(draft,[part1],2,()=>true),false)
  granted=false
  assert.equal(notifyPluginDelivered(draft,[part1,part2],2,()=>true),false)
  granted=true
  assert.equal(notifyPluginDelivered(draft,[part1,part2],2,()=>true),true)
  assert.equal(notifyPluginDelivered(draft,[part1,part2],2,()=>true),false)
  assert.deepEqual(full,[])
  assert.deepEqual(sent,[{receipts:[part1,part2].map(({receiptId,text,at})=>({id:receiptId,text,at}))}])
})

test('receipt-only transport does not replay, consume a revoked grant, or carry an unused model draft', {timeout:4000},async t=>{
  class LocalSocket extends EventEmitter {
    readyState=1
    send(value,done){const data=JSON.parse(value);done();this.emit(data.kind,data)}
    close(){this.readyState=3;this.emit('close')}
    terminate(){this.close()}
    feed(data){this.emit('message',JSON.stringify(data),false)}
  }
  const home=mkdtempSync(join(here,'.port-test-')), local=join(home,'data','astrbot-compat')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  mkdirSync(local,{recursive:true});writeFileSync(join(local,'endpoint.json'),JSON.stringify(capability))
  const submissions=[], token='d'.repeat(32)
  const bridge=createAstrBotBridge(home,{fetcher:async(url,options)=>{
    const name=new URL(url).pathname, body=options.body&&JSON.parse(options.body)
    if(name==='/status')return Response.json({ok:true,protocol:capability.protocol,version:capability.version,instance:capability.instance,
      commands:[],nativeRuntime:{protocol:'napatri-runtime-v1',plainRequest:{protocol:'napatri-plain-request-v1'}}})
    if(name==='/runtime/plain-request')return Response.json({ok:true,nonce:body.nonce,state:'unchanged',deliveryTicket:token,delivery:true,sendOnly:true})
    if(name==='/runtime/plain-delivered'){submissions.push(body);return Response.json({ok:true})}
    assert.fail(name)
  }})
  const socket=new LocalSocket(), ready=once(socket,'hello'), qq={}
  const runtime=bridge.connectRuntime({describe:()=>({role:'atori',account:bot,model:'configured-model'}),currentOneBot:()=>qq,
    socketFactory(){setImmediate(()=>socket.emit('open'));return socket},requestModel:()=>assert.fail('no independent model')})
  t.after(()=>runtime.close());runtime.setOneBot(qq);await ready
  const platform=once(socket,'onebot_state')
  socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1'})
  const [{lease}]=await platform;socket.feed({kind:'onebot_ready',lease,ok:true})
  const signal=new AbortController();let granted=true
  const prepare=id=>bridge.plainRequest({packet:packet(id,[text('真实来源')]),texts:['真实来源'],current:()=>granted,signal:signal.signal})
  const result=await prepare('30115'), second=await prepare('30116')
  assert.ok(result?.confirmSent&&second?.confirmSent)
  signal.abort('model timer expired after draft')
  const receipts=[{id:'30117',text:'只带实际发送文本',at:Date.now()}]
  granted=false;await second.confirmSent({receipts});assert.deepEqual(submissions,[])
  granted=true;await result.confirmSent({receipts});await result.confirmDelivered({modelText:'不要发送',receipts})
  assert.deepEqual(submissions,[{ticket:token,lease,anchor:'30115',modelText:null,receipts,sendOnly:true}])
})

test('eligible rich replies reuse the original model, and only all exact text receipts settle an allowed history',async()=>{
  for(const transient of [true,false]){
    let current=true,calls=0,received=[]
    const stage=createRichReplyStage({current:()=>current,anchor:'40038',transient,prepare:async()=>({current:()=>current,
      patch:{system:'官方插件补充',before:[],after:[]},observeResponse:async(text)=>({text:text+'改写'}),
      decorateResult:async(text)=>({text:text+'装饰'}),confirmDelivered:row=>received.push(row)})})
    const original=[{role:'system',content:'不可覆盖的角色'},{role:'user',content:'只有原模型才收到的媒体资料'}]
    const changed=await stage.model(original,async(messages)=>{
      calls++;assert.equal(messages[1],original[1]);assert.match(messages[0].content,/不可覆盖的角色\n\n官方插件补充/u)
      return '原稿'
    })
    assert.equal(calls,1);assert.equal(changed,'原稿改写装饰')
    const receipt=(id,text=changed)=>({receipt:{status:'ok',retcode:0,data:{...id&&{message_id:id}}},text,at:Date.now()})
    assert.equal(stage.settle([receipt('')],1),false)
    assert.equal(stage.settle([receipt('40038')],1),false)
    assert.equal(stage.settle([receipt('40039')],2),false)
    assert.equal(stage.settle([receipt('40039')],1),!transient)
    assert.equal(stage.settle([receipt('40039')],1),false)
    if(!transient){assert.equal(received[0].modelText,'原稿');assert.equal(received[0].receipts[0].text,changed)}
    else assert.deepEqual(received,[])
    current=false;assert.equal(stage.replyCurrent(),false)
  }
})

test('native ingress preserves normal event identifiers but does not carry local fields or other account data',()=>{
  const recall={post_type:'notice',notice_type:'group_recall',self_id:bot,user_id:uid,group_id:gid,operator_id:uid,message_id:'-301',time:100,body:'not a forwarded message'}
  assert.deepEqual(projectNativeIngressPacket(recall,bot),{
    post_type:'notice',self_id:bot,time:100,notice_type:'group_recall',user_id:uid,group_id:gid,operator_id:uid,message_id:'-301',
  })
  assert.equal(projectNativeIngressPacket({...recall,self_id:'99999'},bot),null)
  assert.equal(projectNativeIngressPacket({...recall,notice_type:'group_upload'},bot),null)
  assert.equal(projectNativeIngressPacket(packet('301',[{type:'image',data:{file:'not a text observer'}}]),bot),null)
  const sent=projectNativeIngressPacket({...packet('302',[text('普通消息')]),localAuthority:'keep local'},bot)
  assert.equal(sent.message[0].data.text,'普通消息');assert.equal(sent.localAuthority,undefined)
})

test('official media types share one exact source-bound projection without a filesystem or arbitrary URL',async()=>{
  const picture='0123456789abcdef0123456789abcdef.png', evil='http://127.0.0.1/credentials', local='C:\\Users\\secret.bin'
  const raw={...packet('304',[text('保留正文'),{type:'image',data:{file:picture,url:evil,path:local}},
    {type:'voice',data:{file:'same-name.amr',file_id:'authoritative_voice_id',url:local}},
    {type:'file',data:{file:'说明.txt',file_id:'qq_file_23',path:local,file_size:'20'}},
    {type:'reply',data:{id:'-202',text:'do not disclose quote'}},{type:'unknown_extension',data:{url:evil}}]),raw_message:'ignore raw CQ'}
  const wire=projectNativeIngressPacket(raw,bot,{rich:true})
  assert.deepEqual(wire.message,[text('保留正文'),{type:'image',data:{file_id:picture}},
    {type:'record',data:{file_id:'authoritative_voice_id'}},{type:'file',data:{name:'说明.txt',file_id:'qq_file_23',file_size:20}},
    {type:'reply',data:{id:'-202'}},{type:'unknown',data:{type:'unknown_extension'}}])
  assert.equal(wire.raw_message,undefined)
  const proof=observedReadWitness(wire,true,1000)
  assert.equal(planScopedRead(OBSERVED_MEDIA_ACTION,{index:2,file:local},proof,[proof],1000),null)
  assert.equal(planScopedRead(OBSERVED_MEDIA_ACTION,{index:0},proof,[proof],1000),null)
  assert.equal(planScopedRead(OBSERVED_MEDIA_ACTION,{index:2},observedReadWitness(wire,false,1000),[],1000),null)
  const selected=planScopedRead(OBSERVED_MEDIA_ACTION,{index:2},proof,[proof],1000)
  const calls=[];let current=true
  const sample=Buffer.alloc(48);sample.write('RIFF');sample.write('WAVE',8)
  const out=await readObservedMedia(selected.media,{current:()=>current,query:async(action,params)=>{
    calls.push([action,params]);return {base64:sample.toString('base64'),url:local}
  },fetchImpl:()=>assert.fail('not a real CDN url')})
  assert.equal(out.ext,'wav');assert.equal(out.size,48)
  assert.deepEqual(calls,[['get_record',{file_id:'authoritative_voice_id',out_format:'wav'}]])
  assert.equal(await readObservedMedia(selected.media,{current:()=>current,query:async()=>{current=false;return {base64:sample.toString('base64')}}}),null)
  assert.equal(qqAttachmentUrl(evil),'');assert.equal(qqAttachmentUrl('https://gchat.qpic.cn.example.invalid/a'),'')
  assert.ok(qqAttachmentUrl('https://multimedia.nt.qq.com.cn/a'))
})

test('onebot ingress only carries observation and a veto for the same living source packet', {timeout:4000}, async t=>{
  class LocalSocket extends EventEmitter {
    readyState=1;bufferedAmount=0
    send(text,done){const frame=JSON.parse(text);done();this.emit(frame.kind,frame)}
    close(){this.readyState=3;this.emit('close')}
    terminate(){this.close()}
    feed(frame){this.emit('message',JSON.stringify(frame),false)}
  }
  const socket=new LocalSocket(),hello=once(socket,'hello'),old={},next={}, reads=[]
  let qqConnection=old
  const runtime=createNativeRuntimeLink({
    binding:()=>capability,identity:()=>({nativeRuntime:{protocol:'napatri-runtime-v1'}}),
    describe:()=>({role:'atori',account:bot,model:'configured-model'}),currentOneBot:()=>qqConnection,
    requestModel:()=>assert.fail('observation must never issue a model request'),
    readOneBot:async(action,source,{plan,caller,current})=>{
      reads.push({action,source,params:plan.params,group:caller.group,live:current()})
      return {group_id:plan.params.group_id}
    },socketFactory(){setImmediate(()=>socket.emit('open'));return socket},
  })
  t.after(()=>runtime.close())
  const guard=setTimeout(()=>socket.emit('error',Error('no hello')),2500);t.after(()=>clearTimeout(guard))
  runtime.setOneBot(old);await hello;clearTimeout(guard)
  const state=once(socket,'onebot_state')
  socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',ingressProtocol:'napatri-native-ingress-v1',
    scopedReadProtocol:'napatri-onebot-reads-v1',observerProtocol:'napatri-observer-retention-v1',inboundComponentProtocol:'napatri-inbound-components-v1'})
  const [{lease}]=await state
  const event={...packet('420',[text('普通群消息')]),message_type:'group',group_id:gid}
  assert.equal(runtime.offerIngress(event,old),false)
  socket.feed({kind:'onebot_ready',lease,ok:true})
  assert.equal(runtime.offerIngress(event,next),false)
  let retain=true, checks=0
  const checkCurrent=()=>{checks++;return retain}
  const written=once(socket,'onebot_ingress');assert.equal(runtime.offerIngress(event,old,true,checkCurrent),true)
  const [wire]=await written;assert.equal(wire.canRetain,true);assert.equal(wire.packet.message_id,'420')
  assert.equal(wire.observerGrant,true)
  assert.equal(wire.readScope,wire.id)
  const readFrame={kind:'onebot_read',lease,id:'b'.repeat(32),action:'get_group_info',params:{group_id:13001}}
  const blocked=once(socket,'onebot_result');socket.feed({...readFrame,scope:'d'.repeat(32)})
  assert.deepEqual((await blocked)[0].result,{ok:false});assert.equal(reads.length,0)
  const delivered=once(socket,'onebot_result');socket.feed({...readFrame,scope:wire.readScope})
  assert.deepEqual((await delivered)[0].result,{ok:true,data:{group_id:13001}})
  assert.deepEqual(reads,[{action:'get_group_info',source:old,params:{group_id:13001},group:gid,live:true}])
  assert.equal(runtime.nativeEvent(capability.instance,event)?.readScope,wire.readScope)
  assert.equal(runtime.offerIngress(event,old,true),false)
  assert.equal(await runtime.ingressStopped({...event}),false)
  socket.feed({kind:'onebot_ingress_ack',lease:'0'.repeat(32),id:wire.id,accepted:true,stopped:true})
  socket.feed({kind:'onebot_ingress_ack',lease,id:wire.id,accepted:true,observing:true})
  let settled=false
  const pendingVeto=runtime.ingressStopped(event).then(v=>{settled=true;return v})
  socket.feed({kind:'onebot_ingress_observed',lease:'0'.repeat(32),id:wire.id,accepted:true,stopped:true})
  await Promise.resolve();assert.equal(settled,false)
  const probe=async (id, source=wire.id, live=lease, purpose='observation',mediaIdentity)=>{
    const output=once(socket,'onebot_retention_result');socket.feed({kind:'onebot_retention_probe',lease:live,id:id.repeat(32),source,purpose,mediaIdentity})
    return (await output)[0].allowed
  }
  assert.equal(await probe('1','0'.repeat(32)),false);assert.equal(checks,0)
  assert.equal(await probe('2'),true);assert.equal(checks,1)
  retain=false;assert.equal(await probe('3'),false);assert.equal(checks,2)
  retain=true;assert.equal(await probe('4'),false);assert.equal(checks,2)
  socket.feed({kind:'onebot_ingress_observed',lease,id:wire.id,accepted:true,stopped:false})
  assert.equal(await pendingVeto,false)
  const muted={...event,message_id:'421'},written2=once(socket,'onebot_ingress');assert.equal(runtime.offerIngress(muted,old,false,checkCurrent),true)
  const [guardOnly]=await written2;assert.equal(guardOnly.observerGrant,undefined)
  socket.feed({kind:'onebot_ingress_ack',lease,id:guardOnly.id,accepted:true,stopped:true})
  assert.equal(await probe('5',guardOnly.id),false);assert.equal(checks,2)
  const retainedAgain={...event,message_id:'422'},written3=once(socket,'onebot_ingress');assert.equal(runtime.offerIngress(retainedAgain,old,true,checkCurrent),true)
  const [oldGrant]=await written3;socket.feed({kind:'onebot_ingress_ack',lease,id:oldGrant.id,accepted:true,stopped:false});assert.equal(await probe('6',oldGrant.id),true)
  assert.equal(await runtime.ingressStopped(muted),true)
  // The observation grant can already be gone at the Runtime quiet edge.
  // Only the verified, now-selected private cohort gets a new short proof.
  const privateInput=packet('423',[text('已准入私聊窗口')]), writtenPrivate=once(socket,'onebot_ingress')
  assert.equal(runtime.offerIngress(privateInput,old,true),true)
  const [privateWire]=await writtenPrivate
  socket.feed({kind:'onebot_ingress_ack',lease,id:privateWire.id,accepted:true,stopped:false})
  assert.equal(privateWire.observerGrant,undefined);assert.equal(await probe('8',privateWire.id),false)
  assert.equal(runtime.openWaitGrants(capability.instance,[{...privateInput}],()=>true),null)
  const wait=runtime.openWaitGrants(capability.instance,[privateInput],()=>true)
  assert.ok(wait);assert.notEqual(wait.members[0].waitScope,privateWire.id)
  assert.equal(await probe('9',wait.members[0].waitScope),false) // Not an observation grant.
  assert.equal(await probe('9',wait.members[0].waitScope,lease,'waiting'),true)
  assert.equal(await probe('a',wait.members[0].waitScope,lease,'waiting'),false);wait.close()
  assert.equal(runtime.openWaitGrants(capability.instance,[privateInput,event],()=>true),null)
  assert.equal(runtime.openWaitGrants(capability.instance,[muted],()=>true),null)
  const otherRoom={...event,message_id:'424',group_id:'12098'}, outRoom=once(socket,'onebot_ingress')
  assert.equal(runtime.offerIngress(otherRoom,old,true),true);await outRoom
  assert.equal(runtime.openWaitGrants(capability.instance,[event,otherRoom],()=>true),null)
  const otherPeer={...event,message_id:'425',user_id:'10097',sender:{user_id:'10097'}}, outPeer=once(socket,'onebot_ingress')
  assert.equal(runtime.offerIngress(otherPeer,old,true),true);await outPeer
  assert.equal(runtime.openWaitGrants(capability.instance,[event,otherPeer],()=>true),null)
  let groupCurrent=true
  const groupWait=runtime.openWaitGrants(capability.instance,[event,retainedAgain],()=>groupCurrent)
  assert.ok(groupWait)
  assert.equal(await probe('b',groupWait.members[0].waitScope,lease,'waiting'),true)
  groupCurrent=false
  assert.equal(await probe('c',groupWait.members[1].waitScope,lease,'waiting'),false)
  groupWait.close()
  const media=packet('428',[{type:'image',data:{file:'0123456789abcdef0123456789abcdef.png'}}]), observation=once(socket,'onebot_ingress')
  assert.equal(runtime.offerIngress(media,old,true,()=>true),true)
  const [mediaInbox]=await observation
  assert.equal(runtime.nativeEvent(capability.instance,media),null) // Still not a command or pure wait event.
  assert.equal(runtime.nativeEvent(capability.instance,{...media},{structured:true}),null)
  let replyMedia=true
  const mediaGrant=runtime.openReplyMediaGrant(capability.instance,media,()=>replyMedia)
  assert.ok(mediaGrant)
  assert.equal(mediaGrant.native.readScope,mediaInbox.id)
  assert.equal(mediaGrant.native.packet.message[0].type,'image')
  const identity=[mediaInbox.id,'private',bot,uid,'','428']
  assert.equal(await probe('d',mediaGrant.native.mediaScope,lease,'observation',identity),false)
  assert.equal(await probe('d',mediaGrant.native.mediaScope,lease,'reply-media',[...identity.slice(0,-1),'429']),false)
  assert.equal(await probe('e',mediaGrant.native.mediaScope,lease,'reply-media',identity),true)
  assert.equal(await probe('f',mediaGrant.native.mediaScope,lease,'reply-media',identity),false)
  mediaGrant.close();replyMedia=false
  assert.equal(runtime.openReplyMediaGrant(capability.instance,media,()=>replyMedia),null)
  const swapped=once(socket,'onebot_state');qqConnection=next;runtime.setOneBot(next)
  const [fresh]=await swapped
  assert.equal(await runtime.ingressStopped(muted),false)
  socket.feed({kind:'onebot_ready',lease:fresh.lease,ok:true})
  const noReplay=once(socket,'onebot_result');socket.feed({...readFrame,lease:fresh.lease,scope:wire.readScope})
  assert.deepEqual((await noReplay)[0].result,{ok:false});assert.equal(reads.length,1)
  assert.equal(await probe('7',oldGrant.id,fresh.lease),false);assert.equal(checks,3)
})

test('normal scoped platform reads use verified source IDs and preserve approved cross-session history',()=>{
  const now=1234000, target='13001', other='13002', message='-301'
  const raw={...packet(message,[text('当前观察')]),message_type:'group',group_id:gid,time:100}
  const caller=observedReadWitness(raw,true,now), otherRecord={...raw,message_id:'-302',group_id:target}
  const witness=observedReadWitness(otherRecord,true,now)
  const revoked=new Set(), allow={groupAllowed:group=>[gid,target].includes(group),peerAllowed:peer=>peer===uid,recordAllowed:row=>!revoked.has(row.id)}
  assert.equal(planScopedRead('get_group_list',{},null,[caller],now),null)
  assert.equal(planScopedRead('send_group_msg',{group_id:target},caller,[caller],now),null)
  assert.equal(planScopedRead('get_msg',{message_id:-302},caller,[],now),null)
  assert.equal(planScopedRead('get_msg',{message_id:-302},caller,[observedReadWitness(otherRecord,false,now)],now),null)
  const plan=planScopedRead('get_msg',{message_id:-302},caller,[witness],now)
  assert.equal(plan.group,target);assert.deepEqual(plan.params,{message_id:-302})
  assert.ok(projectScopedRead(plan,otherRecord,allow))
  assert.equal(projectScopedRead(plan,{...otherRecord,group_id:other},allow),null)
  assert.equal(projectScopedRead(plan,{...otherRecord,group_id:undefined},allow),null)
  assert.equal(projectScopedRead(plan,{...otherRecord,time:101},allow),null)
  assert.equal(planScopedRead('get_msg',{message_id:-302},caller,[witness],caller.expires),null)
  assert.equal(planScopedRead('get_group_msg_history',{group_id:target,count:101},caller,[caller],now),null)
  const history=planScopedRead('get_group_msg_history',{group_id:target,count:3,message_seq:0},caller,[],now)
  const bad={...otherRecord,message_id:'-333',group_id:other}, removed={...otherRecord,message_id:'-334'};revoked.add(removed.message_id)
  assert.deepEqual(projectScopedRead(history,{messages:[otherRecord,bad,removed]},allow).messages.map(x=>x.message_id),['-302'])
  assert.equal(projectScopedRead(history,{messages:[otherRecord]}, {...allow,groupAllowed:group=>group===gid}),null)
  const roster=planScopedRead('get_group_list',{},caller,[],now)
  assert.deepEqual(projectScopedRead(roster,[{group_id:Number(gid),group_name:'A',token:'not a standard field'},{group_id:Number(other)}],allow),[{group_id:Number(gid),group_name:'A'}])
})

test('native reply components retain their types without opening arbitrary files, URLs or destinations',()=>{
  const group={...packet('-201'),message_type:'group',group_id:gid}
  const inline='base64://iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR8sAAAAASUVORK5CYII='
  const content=[{type:'reply',data:{id:'-201'}},{type:'at',data:{qq:uid}},text('literal [CQ:at,qq=all]'),
    {type:'face',data:{id:'14'}},{type:'image',data:{file:inline,path:'unused'}}]
  const ask={group_id:gid,user_id:uid,message:content}
  const planned=planNativeCommandSend('send_msg',ask,group)
  assert.equal(planned.message_type,'group');assert.equal(planned.group_id,gid)
  assert.deepEqual(planned.message,[...content.slice(0,3),{type:'face',data:{id:14}},{type:'image',data:{file:inline}}])
  for (const file of ['https://example.invalid/pic.jpg','file:///D:/file.png','base64://cGxhaW4gdGV4dCBmaWxl']) {
    assert.equal(planNativeCommandSend('send_msg',{...ask,message:[{type:'image',data:{file}}]},group),null)
  }
  assert.equal(planNativeCommandSend('send_msg',{...ask,group_id:'12002'},group),null)
  assert.equal(planNativeCommandSend('send_private_msg',{user_id:uid,message:[text('no')]},group),null)
  assert.equal(planNativeCommandSend('send_msg',{...ask,message:[{type:'reply',data:{id:'-202'}},text('no')]},group),null)
  const all={...ask,message:[{type:'at',data:{qq:'all'}},text('hello')]}
  assert.equal(planNativeCommandSend('send_msg',all,group),null)
  assert.ok(planNativeCommandSend('send_msg',all,group,{canAtAll:true}))
  assert.deepEqual(confirmedNativeSend({status:'ok',retcode:0,data:{message_id:-99}}),{message_id:-99})
  assert.equal(confirmedNativeSend({status:'ok',retcode:0}),null)
  assert.equal(confirmedNativeSend({status:'failed',retcode:100,data:{message_id:-99}}),null)
  assert.equal(confirmedNativeSend({status:'ok',retcode:0,data:{message_id:-99},message_id:99}),null)
})

test('native command replies require the admitted ticket and do not repeat or fall back after a send', {timeout:4000}, async t=>{
  class LocalSocket extends EventEmitter {
    readyState=1;bufferedAmount=0
    send(raw,done){const frame=JSON.parse(raw);done();this.emit(frame.kind,frame)}
    close(){this.readyState=3;this.emit('close')}
    terminate(){this.close()}
    feed(frame){this.emit('message',JSON.stringify(frame),false)}
  }
  const home=mkdtempSync(join(here,'.port-test-')), data=join(home,'data','astrbot-compat')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  mkdirSync(data,{recursive:true});writeFileSync(join(data,'endpoint.json'),JSON.stringify(capability))
  const socket=new LocalSocket(),hello=once(socket,'hello'),old={},newSocket={}
  let qqConnection=old, observed, confirmedChecks=false, transmitted=[], fallback=[]
  const resultFor=async frame=>{
    const received=once(socket,'onebot_command_result');socket.feed(frame);return (await received)[0].result
  }
  const bridge=createAstrBotBridge(home,{fetcher:async(url,options)=>{
    const endpoint=new URL(url).pathname
    if(endpoint==='/status')return Response.json({ok:true,protocol:capability.protocol,instance:capability.instance,
      version:capability.version,commands:['/morse'],nativeRuntime:{protocol:'napatri-runtime-v1'}})
    assert.equal(endpoint,'/dispatch');const body=JSON.parse(options.body)
    assert.match(body.native.replyTicket,/^[0-9a-f]{32}$/u)
    const req={kind:'onebot_command_send',id:'f'.repeat(32),ticket:body.native.replyTicket,lease:body.native.lease,
      sequence:1,action:'send_private_msg',params:{user_id:uid,message:[text('原作者回包')]}}
    observed=req
    assert.deepEqual(await resultFor({...req,ticket:'0'.repeat(32)}),{state:'denied'})
    assert.deepEqual(await resultFor(req),{state:'confirmed',data:{message_id:-10001}})
    assert.deepEqual(await resultFor(req),{state:'denied'})
    confirmedChecks=true
    // Final host response was lost after the real send.
    throw Error('dispatch result disconnected')
  }})
  const link=bridge.connectRuntime({describe:()=>({account:bot,role:'atori',model:'configured-model'}),
    requestModel:()=>assert.fail('unexpected model call'),currentOneBot:()=>qqConnection,
    socketFactory(){setImmediate(()=>socket.emit('open'));return socket}})
  t.after(()=>link.close());link.setOneBot(old)
  const guard=setTimeout(()=>socket.emit('error',Error('no hello')),2500);t.after(()=>clearTimeout(guard))
  await hello;clearTimeout(guard)
  const bound=once(socket,'onebot_state');socket.feed({kind:'ready',protocol:'napatri-runtime-v1',
    oneBotProtocol:'napatri-onebot-v1',commandReplyProtocol:'napatri-command-reply-v1'})
  const [{lease}]=await bound;socket.feed({kind:'onebot_ready',lease,ok:true})
  const p=packet(), raw=readAstrCommand(p,bot)
  const run=()=>bridge.run({packet:p,text:raw,role:'atori',bot,current:()=>qqConnection===old,secret:'fixture-control',
    send:async s=>fallback.push(s),deliverNative:async(payload,live)=>{
      assert.equal(live(),true);transmitted.push(payload);return {state:'confirmed',data:{message_id:-10001}}
    }})
  assert.equal(await run(),true);assert.equal(await run(),true)
  assert.equal(confirmedChecks,true)
  assert.deepEqual(transmitted,[{message_type:'private',user_id:uid,message:[text('原作者回包')]}]);assert.deepEqual(fallback,[])
  assert.deepEqual(await resultFor({...observed,sequence:2}),{state:'denied'})
  const rebound=once(socket,'onebot_state');qqConnection=newSocket;link.setOneBot(newSocket)
  const [fresh]=await rebound;socket.feed({kind:'onebot_ready',lease:fresh.lease,ok:true})
  assert.deepEqual(await resultFor({...observed,sequence:2,lease:fresh.lease}),{state:'denied'})
})

test('same-session file and forward keep their native envelopes and actual receipt handles',()=>{
  const msg={...packet('-701'),message_type:'group',group_id:gid}
  const file={type:'file',data:{name:'测试 说明.txt',file:'base64://5L2g5aW9Cg==',path:'does not leave the bridge'}}
  const fileReply=planNativeCommandSend('send_msg',{group_id:gid,message:[file]},msg)
  assert.deepEqual(fileReply.message,[{type:'file',data:{name:'测试 说明.txt',file:'base64://5L2g5aW9Cg=='}}])
  for(const data of [{...file.data,name:'../secret.txt'},{...file.data,name:'CON.txt'},
    {...file.data,file:'file:///E:/not-a-prepared-file.txt'},{...file.data,file:'https://example.invalid/not-a-local-artifact'}]){
    assert.equal(planNativeCommandSend('send_msg',{group_id:gid,message:[{type:'file',data}]},msg),null)
  }
  const stamp=Math.floor(Date.now()/1000)-120
  const node={type:'node',data:{uin:bot,name:'本机机器人',content:[text('导出说明'),file],time:stamp}}
  const ref={type:'node',data:{id:'-701'}}
  const params={group_id:gid,messages:[node,ref],source:'原版插件',news:[{text:'文件和原始引用'}],summary:'两段'}
  const combined=planNativeCommandSend('send_group_forward_msg',params,msg)
  assert.deepEqual(combined.message,[{type:'node',data:{user_id:bot,nickname:'本机机器人',
    content:[text('导出说明'),fileReply.message[0]],time:stamp}},ref])
  assert.deepEqual(combined.news,params.news);assert.equal(combined.summary,'两段')
  assert.deepEqual(confirmedNativeSend({status:'ok',retcode:0,data:{message_id:-277,res_id:'QQ_RES=123',forward_id:'QQ_RES=123'}}),
    {message_id:-277,res_id:'QQ_RES=123',forward_id:'QQ_RES=123'})
  assert.equal(confirmedNativeSend({status:'ok',retcode:0,data:{res_id:'QQ_RES=123'}}),null)
  assert.equal(planNativeCommandSend('send_group_forward_msg',{...params,group_id:'12002'},msg),null)
  assert.equal(planNativeCommandSend('send_group_forward_msg',{...params,messages:[{type:'node',data:{id:'-702'}}]},msg),null)
  assert.equal(planNativeCommandSend('send_group_forward_msg',{...params,messages:[{...node,data:{...node.data,uin:'12009'}}]},msg),null)
  assert.equal(planNativeCommandSend('send_group_forward_msg',{...params,messages:[{...node,data:{...node.data,content:[node,text('不能被丢掉')]}}]},msg),null)
  assert.ok(planNativeCommandSend('send_group_forward_msg',{...params,messages:[{...node,data:{...node.data,content:[node]}}]},msg))
})

test('OneBot upload projects only its exact original session and returns only a genuine file receipt',()=>{
  const privateSource=packet('-701'), groupSource={...privateSource,message_type:'group',group_id:gid}
  const file='base64://5L2g5aW9Cg=='
  const input={group_id:gid,file,name:'说明.txt'}
  assert.deepEqual(planNativeFileUpload('upload_group_file',{...input,folder:'/'},groupSource),
    {message_type:'group',...input,upload_file:true})
  assert.ok(planNativeFileUpload('upload_private_file',{user_id:uid,file,name:'说明.txt'},privateSource))
  assert.equal(planNativeFileUpload('upload_group_file',input,privateSource),null)
  for(const change of [{group_id:'19005'},{folder_id:'arbitrary'},{file:'E:/other.txt'},{file:'https://example.org/file'},{upload_file:false},{user_id:uid},{name:'../outside.txt'}]){
    assert.equal(planNativeFileUpload('upload_group_file',{...input,...change},groupSource),null)
  }
  const receipt={status:'ok',retcode:0,data:{file_id:'real-file_handle/1=',message_id:17}}
  assert.deepEqual(confirmedNativeFileUpload(receipt),{file_id:'real-file_handle/1='})
  for(const rejected of [{...receipt,retcode:100},{...receipt,file_id:'other'},{...receipt,data:{message_id:17}},
                         {...receipt,data:{file_id:null}},{...receipt,data:{file_id:'https://example.org/?forged'}}]){
    assert.equal(confirmedNativeFileUpload(rejected),null)
  }
  assert.equal(confirmedNativeSend({status:'ok',retcode:0,data:{file_id:'real-file_handle/1='}}),null)
})

test('optional native file transport keeps its ticket and cannot retry an uncertain upload',{timeout:4000},async t=>{
  class LocalSocket extends EventEmitter {
    readyState=1;bufferedAmount=0
    send(message,done){const frame=JSON.parse(message);done();this.emit(frame.kind,frame)}
    close(){this.readyState=3;this.emit('close')}
    terminate(){this.close()}
    feed(frame){this.emit('message',JSON.stringify(frame),false)}
  }
  const home=mkdtempSync(join(here,'.port-test-')), root=join(home,'data','astrbot-compat')
  mkdirSync(root,{recursive:true});writeFileSync(join(root,'endpoint.json'),JSON.stringify(capability))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const socket=new LocalSocket(),login={},calls=[]
  const resultFor=async frame=>{const response=once(socket,'onebot_command_result');socket.feed(frame);return (await response)[0].result}
  const bridge=createAstrBotBridge(home,{fetcher:async(url,opts)=>{
    if(new URL(url).pathname==='/status')return Response.json({ok:true,...capability,commands:['/morse'],nativeRuntime:{protocol:'napatri-runtime-v1'}})
    const body=JSON.parse(opts.body), req={kind:'onebot_command_send',id:'c'.repeat(32),ticket:body.native.replyTicket,
      lease:body.native.lease,sequence:1,action:'upload_private_file',params:{user_id:uid,file:'base64://aGk=',name:'file.txt'}}
    assert.deepEqual(await resultFor(req),{state:'confirmed',data:{file_id:'gateway-receipt-A'}})
    assert.deepEqual(await resultFor({...req,id:'e'.repeat(32),sequence:2}),{state:'unconfirmed'}) // different request, repeated file ID
    assert.deepEqual(await resultFor({...req,id:'d'.repeat(32),sequence:3}),{state:'denied'})
    return Response.json({ok:true,nonce:body.nonce,state:'handled'})
  }})
  const link=bridge.connectRuntime({describe:()=>({account:bot,role:'fixture',model:'configured'}),currentOneBot:()=>login,
    commandFileProtocol:COMMAND_FILE_PROTOCOL,requestModel:()=>assert.fail('Unexpected model call'),socketFactory(){setImmediate(()=>socket.emit('open'));return socket}})
  t.after(()=>link.close());const hello=once(socket,'hello'); link.setOneBot(login)
  assert.equal((await hello)[0].commandFileProtocol,COMMAND_FILE_PROTOCOL)
  const pending=once(socket,'onebot_state');socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',
    commandReplyProtocol:'napatri-command-reply-v1',commandFileProtocol:COMMAND_FILE_PROTOCOL})
  const [{lease}]=await pending;socket.feed({kind:'onebot_ready',lease,ok:true})
  const p=packet(), src=readAstrCommand(p,bot)
  assert.equal(await bridge.run({packet:p,text:src,role:'fixture',bot,current:()=>true,secret:'fixture',
    send:()=>assert.fail('No extra fallback on unknown delivery'),deliverNative:async(payload,live,action)=>{
      assert.equal(action,'upload_private_file');assert.equal(payload.user_id,uid);assert.equal(live(),true)
      calls.push(payload);return {state:'confirmed',data:{file_id:'gateway-receipt-A'}}
    }}),true)
  assert.equal(calls.length,2)
})

test('plugin asks for an existing authorized group without manual-broadcast confirmation',()=>{
  const source=packet('-901'), destination='12004'
  let online=true, approved=true, muted=false
  const grants={current:()=>online,groupAllowed:gid=>approved&&gid===destination,groupMuted:()=>muted,groupBroadcast:false}
  const canCrossGroup=gid=>permittedCommandCrossGroup(source,uid,gid,grants)
  const params={group_id:destination,message:[text('已有群许可的内容')]}
  assert.deepEqual(planNativeCommandSend('send_group_msg',params,source,{canCrossGroup}),
    {message_type:'group',group_id:destination,message:params.message})
  assert.equal(permittedCommandCrossGroup({...source,user_id:bot},uid,destination,grants),false)
  assert.equal(permittedCommandCrossGroup({...source,message_type:'group'},uid,destination,grants),false)
  assert.equal(planNativeCommandSend('send_group_msg',{...params,group_id:'12005'},source,{canCrossGroup}),null)
  assert.equal(planNativeCommandSend('send_private_msg',{user_id:'12005',message:params.message},source,{canCrossGroup}),null)
  assert.equal(planNativeCommandSend('send_group_msg',{...params,message:[{type:'reply',data:{id:source.message_id}},...params.message]},source,{canCrossGroup}),null)
  assert.equal(planNativeCommandSend('send_group_forward_msg',{group_id:destination,messages:[{type:'node',data:{id:source.message_id}}]},source,{canCrossGroup}),null)
  muted=true;assert.equal(planNativeCommandSend('send_group_msg',params,source,{canCrossGroup}),null)
  muted=false;approved=false;assert.equal(planNativeCommandSend('send_group_msg',params,source,{canCrossGroup}),null)
  approved=true;online=false;assert.equal(planNativeCommandSend('send_group_msg',params,source,{canCrossGroup}),null)
  assert.ok(planNativeCommandSend('send_private_msg',{user_id:uid,message:params.message},source,{canCrossGroup}))
})

const configuredBody=(peer=gid,type='group',batches=[[text('定时正文')]])=>({plugin:'a'.repeat(32),message_type:type,peer,batches})

test('scheduled SDK messages bind one typed session and never copy arbitrary raw references',()=>{
  const valid=planConfiguredSessionSend(configuredBody(),bot)
  assert.deepEqual(valid,{type:'group',peer:gid,packets:[{message_type:'group',group_id:gid,message:[text('定时正文')]}]})
  for(const request of [
    {...configuredBody(),action:'send_msg'}, {...configuredBody(),plugin:'browser'},
    configuredBody(bot,'private'), configuredBody(gid,'group',[[{type:'at',data:{qq:'all'}},text('bad')]]),
    configuredBody(gid,'group',[[{type:'node',data:{id:'-999'}}]]),
    configuredBody(gid,'group',[[{type:'reply',data:{id:'-999'}},text('同一周期')]]),
    configuredBody(gid,'group',[[{type:'image',data:{file:'https://example.invalid/image'}}]]),
  ])assert.equal(planConfiguredSessionSend(request,bot),null)
  assert.ok(planConfiguredSessionSend(configuredBody(gid,'group',[[{type:'node',data:{user_id:bot,nickname:'机器人',content:[text('说明')]}}]]),bot))
})

test('configured sends reuse live destination and private quota with no fallback resend',async()=>{
  const group=planConfiguredSessionSend(configuredBody(gid,'group',[[text('first')],[text('second')]]),bot)
  const friend=planConfiguredSessionSend(configuredBody(uid,'private'),bot)
  let allowed=true,current=true,quota=true,calls=0,marked=0
  const outcome=[]
  const lane=createConfiguredSessionLane({
    allowed:(type,peer)=>allowed&&(type==='group'&&peer===gid||type==='private'&&peer===uid),
    privateGate:()=>({acquire:()=>quota?'token':null,finish:(dest,token,state)=>{outcome.push([dest,token,state]);return true}}),
    async transmit(payload){
      calls++
      if(payload.message_type==='group'){
        allowed=false // real authorization withdrawal after the first transport ack
        return {status:'ok',retcode:0,data:{message_id:-102}}
      }
      return {status:'ok',retcode:0} // a transport status alone is not a receipt
    },
    noteGroupReceipt:()=>marked++,now:()=>1000,
  })
  assert.deepEqual(await lane(group,()=>current),{state:'partial',receipts:[{message_id:-102}]})
  assert.equal(marked,1);assert.equal(calls,1)
  allowed=true
  assert.deepEqual(await lane(group,()=>current),{state:'duplicate',receipts:[]})
  quota=false;assert.equal((await lane(friend,()=>current)).state,'denied');assert.deepEqual(outcome,[])
  quota=true;assert.equal((await lane(friend,()=>current)).state,'unconfirmed')
  assert.deepEqual(outcome,[[uid,'token','unknown']])
  assert.equal((await lane(friend,()=>current)).state,'duplicate')
  const reencoded=planConfiguredSessionSend(configuredBody(uid,'private',[[text('不同格式的兜底')]]),bot)
  assert.equal((await lane(reencoded,()=>current)).state,'duplicate')
  current=false;assert.equal((await lane(friend,()=>current)).state,'denied');assert.equal(calls,2)
})

test('a duplicate receipt cannot settle two SDK background sends or make an automatic retry',async()=>{
  let attempts=0
  const lane=createConfiguredSessionLane({allowed:()=>true,privateGate:()=>null,
    transmit:async()=>{attempts++;return {status:'ok',retcode:0,data:{message_id:80401}}}})
  const plan={type:'group',peer:gid,packets:[{message:[text('first')]},{message:[text('next')]}]}
  const a=await lane(plan,()=>true)
  assert.equal(a.state,'partial');assert.equal(a.receipts.length,1);assert.equal(attempts,2)
  assert.deepEqual(await lane(plan,()=>true),{state:'duplicate',receipts:[]})
  assert.equal(attempts,2)
})

test('configured native background port negotiates and rejects stale lease and duplicate frames', {timeout:4000}, async t=>{
  class LocalSocket extends EventEmitter {
    readyState=1;bufferedAmount=0
    send(raw,done){const frame=JSON.parse(raw);done();this.emit(frame.kind,frame)}
    close(){this.readyState=3;this.emit('close')}
    terminate(){this.close()}
    feed(frame){this.emit('message',JSON.stringify(frame),false)}
  }
  const socket=new LocalSocket(), hello=once(socket,'hello'), old={}, next={}
  let onebot=old, calls=0
  const link=createNativeRuntimeLink({binding:()=>capability,identity:()=>({nativeRuntime:{protocol:'napatri-runtime-v1'}}),
    describe:()=>({account:bot,role:'atori',model:'configured-model'}),currentOneBot:()=>onebot,requestModel:()=>assert.fail('unexpected model'),
    deliverConfiguredSession:async(plan,live)=>{
      assert.equal(live(),true);assert.equal(plan.peer,gid);calls++;return {state:'confirmed',receipts:[{message_id:-99}]}
    },socketFactory(){setImmediate(()=>socket.emit('open'));return socket}})
  t.after(()=>link.close());link.setOneBot(old)
  const [{configuredSessionProtocol}]=await hello
  assert.equal(configuredSessionProtocol,CONFIGURED_SESSION_PROTOCOL)
  const onceBound=once(socket,'onebot_state');socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',configuredSessionProtocol,
    ingressProtocol:'napatri-native-ingress-v1',scopedReadProtocol:'napatri-onebot-reads-v1',observerProtocol:'napatri-observer-retention-v1',
    inboundComponentProtocol:'napatri-inbound-components-v1',noticeSessionProtocol:'napatri-notice-session-v1'})
  const [{lease}]=await onceBound
  const request={kind:'onebot_configured_session_send',id:'b'.repeat(32),lease,sequence:1,body:configuredBody()}
  socket.feed(request);assert.equal(calls,0)
  socket.feed({kind:'onebot_ready',lease,ok:true})
  const receipt=once(socket,'onebot_configured_session_result');socket.feed(request)
  assert.deepEqual((await receipt)[0].result,{state:'confirmed',receipts:[{message_id:-99}]})
  socket.feed({...request,id:'c'.repeat(32)});assert.equal(calls,1)
  const rebound=once(socket,'onebot_state');onebot=next;link.setOneBot(next)
  const [fresh]=await rebound;socket.feed({kind:'onebot_ready',lease:fresh.lease,ok:true})
  socket.feed({...request,sequence:999,id:'d'.repeat(32)});assert.equal(calls,1)
  const denial=once(socket,'onebot_configured_session_result');socket.feed({...request,sequence:2,lease:fresh.lease,id:'e'.repeat(32),body:{...request.body,action:'send_msg'}})
  assert.deepEqual((await denial)[0].result,{state:'denied',receipts:[]});assert.equal(calls,1)
  const nextReceipt=once(socket,'onebot_configured_session_result');socket.feed({...request,sequence:3,lease:fresh.lease,id:'f'.repeat(32)})
  assert.equal((await nextReceipt)[0].result.state,'confirmed');assert.equal(calls,2)
  async function offerNotice(kind){
    const packet={post_type:'notice',notice_type:kind,group_id:gid,self_id:bot,user_id:uid,operator_id:uid,time:1234,
      ...(kind==='group_recall'?{message_id:'14500'}:{})}
    const queued=once(socket,'onebot_ingress');assert.equal(link.offerIngress(packet,next,true,()=>true),true)
    const [row]=await queued
    socket.feed({kind:'onebot_ingress_ack',lease:fresh.lease,id:row.id,accepted:true,observing:true})
    return row
  }
  const join=await offerNotice('group_increase'), recall=await offerNotice('group_recall')
  assert.equal(join.noticeSession,true);assert.equal(recall.noticeSession,undefined)
  async function effect(seq,noticeScope,peer=gid){
    const reply=once(socket,'onebot_configured_session_result')
    socket.feed({...request,lease:fresh.lease,sequence:seq,id:seq.toString(16).repeat(32),body:{...request.body,peer,noticeScope}})
    return (await reply)[0].result.state
  }
  assert.equal(await effect(4,join.id,'18900'),'denied')
  assert.equal(await effect(5,recall.id),'denied')
  assert.equal(await effect(6,join.id),'confirmed')
  assert.equal(await effect(7,join.id),'denied');assert.equal(calls,3)
  const closed=await offerNotice('group_decrease')
  socket.feed({kind:'onebot_ingress_observed',lease:fresh.lease,id:closed.id,accepted:true,stopped:false})
  assert.equal(await effect(8,closed.id),'denied');assert.equal(calls,3)
})
