import test from 'node:test'
import assert from 'node:assert/strict'
import { executeDecoratedReply, planDecoratedResult } from '../../bot/lib/portable-astrbot-send.mjs'
import { runTurn, structuredPluginDraft, notifyPluginDelivered, notifyStructuredPluginDelivered } from '../../bot/lib/atori-runtime/turn.mjs'
import { createTurnLane } from '../../bot/lib/atori-runtime/turn-lane.mjs'
import { createContextValidity } from '../../bot/lib/atori-runtime/context-validity.mjs'
import { issuePermit } from '../../bot/lib/atori-runtime/permit.mjs'
import { buildContext } from '../../bot/lib/atori-runtime/context-view.mjs'
import { sendRuntimeDraft } from '../../bot/lib/atori-runtime/legacy-link.mjs'

const source={message_type:'private',self_id:'12001',user_id:'12002',message_id:'43112'}
const file=(name,text)=>({type:'file',data:{name,file:'base64://'+Buffer.from(text).toString('base64')}})
const text=(value)=>({type:'text',data:{text:value}})
const image={type:'image',data:{file:'base64://iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR0IAAAAASUVORK5CYII='}}
const ack=(id)=>({status:'ok',retcode:0,data:{message_id:id}})

test('SDK decoration preserves bytes and exact target and refuses unsupported output shapes',()=>{
  const plan=planDecoratedResult([[text('caption'),image],[file('output.txt','fixture')]],source)
  assert.ok(plan)
  assert.deepEqual(plan.parts.map(part=>part.kinds),[['text','image'],['file']])
  assert.ok(plan.parts.every(part=>part.payload.user_id===source.user_id&&part.payload.group_id===undefined))
  assert.equal(planDecoratedResult([[text('not media')]],source),null)
  assert.equal(planDecoratedResult([[{type:'image',data:{file:'https://example.invalid/image.png'}}]],source),null)
  assert.equal(planDecoratedResult([[image,{type:'reply',data:{id:'43113'}}]],source),null)
  assert.equal(planDecoratedResult([[image,{type:'at',data:{qq:'all'}}]],{...source,message_type:'group',group_id:'12100'}),null)
})

test('typed results do not replay an ambiguous suffix or claim every part from a duplicated QQ ID',async()=>{
  const plan=planDecoratedResult([[image],[file('output.txt','fixture')]],source)
  let tries=0
  const port={current:()=>true,transmit:async()=>{tries++;return ack('43113')}}
  const receipts=await executeDecoratedReply(plan,port)
  assert.equal(tries,2);assert.equal(receipts.length,1)
  assert.deepEqual(receipts[0].kinds,['image']);assert.equal(receipts[0].text,'')
  assert.deepEqual(await executeDecoratedReply(plan,port),[]);assert.equal(tries,2)
})

test('an admitted SDK entry result can use the original send claim without running a model',async t=>{
  const account='onebot',bot=source.self_id,peer=source.user_id,eventId=source.message_id,input='one admitted message'
  const scopeKey=JSON.stringify([account,bot,`private:${peer}`]),lane=createTurnLane(scopeKey)
  const {ticket}=lane.observe(eventId,0)
  assert.equal(lane.classify(ticket,'chat',Buffer.byteLength(input)),true)
  const stamp={scopeKey,inputThrough:ticket.seq,routeRev:1,epoch:0,authGen:0,revocationRev:0,projectionRev:0}
  const turn=lane.begin(lane.pickBatch(8000),stamp)
  const validity=createContextValidity({lane,readLive:()=>({...stamp,mode:'owner-private',consent:true,maySend:true}),
    readEvent:()=>({scopeKey,eventId,state:'current'}),readSource:()=>null,readFieldHead:()=>null})
  const permit=issuePermit({wired:true,plainOwner:true,account,bot,peer,eventId,eventAt:Date.now(),mode:'owner-private',lane,turn},validity.forTurn(turn))
  assert.ok(permit);t.after(()=>lane.finish(turn))
  const view=buildContext({permit,baseSystem:'existing persona',batch:{...turn,input:[{eventId,seq:ticket.seq,text:input}]}})
  const planned=planDecoratedResult([[text('original native result')]],source,{allowPlain:true}),done=[],receipts=[]
  const draft=await runTurn({permit,view,allowStructuredResult:true,limits:{outputTokens:180,maxCalls:1,maxReads:0},
    reserveCall:()=>assert.fail('no model reservation'),fitsRequest:()=>true,complete:()=>assert.fail('no model call'),
    preparePluginRequest:({allowEntryResult})=>{assert.equal(allowEntryResult,true);return {entryResult:planned,current:()=>true,confirmDelivered:row=>done.push(row)}}})
  assert.equal(draft.calls,0);assert.equal(structuredPluginDraft(draft),planned)
  assert.equal(notifyStructuredPluginDelivered(draft,[],()=>true),false)
  assert.equal(await sendRuntimeDraft({lane,turn,permit,draft,parts:planned.parts,authorize:()=>true,claimInputs:()=>true,
    confirmed:r=>String(r.data.message_id),onConfirmed:r=>receipts.push(r),sendPart:async(part,callback)=>{
      assert.equal(callback._pilotValidate(),true);callback(part,ack('43171'))
    }}),1)
  assert.equal(notifyStructuredPluginDelivered(draft,receipts,()=>true),true)
  assert.equal(done[0].modelText,null)
  assert.deepEqual(done[0].receipts.map(r=>[r.kinds,r.text]),[[['text'],'original native result']])
})

test('structured result borrows the actual original draft claim and not a parallel text send',async t=>{
  const account='onebot',bot=source.self_id,peer=source.user_id,eventId=source.message_id,input='original input'
  const scopeKey=JSON.stringify([account,bot,`private:${peer}`]), lane=createTurnLane(scopeKey)
  const {ticket}=lane.observe(eventId,0)
  assert.equal(lane.classify(ticket,'chat',Buffer.byteLength(input)),true)
  const snapshot={scopeKey,inputThrough:ticket.seq,routeRev:1,epoch:0,authGen:0,revocationRev:0,projectionRev:0}
  const turn=lane.begin(lane.pickBatch(8000),snapshot)
  const validity=createContextValidity({lane,readLive:()=>({...snapshot,mode:'owner-private',consent:true,maySend:true}),
    readEvent:()=>({scopeKey,eventId,state:'current'}),readSource:()=>null,readFieldHead:()=>null})
  const permit=issuePermit({wired:true,plainOwner:true,account,bot,peer,eventId,eventAt:Date.now(),mode:'owner-private',lane,turn},validity.forTurn(turn))
  assert.ok(permit);t.after(()=>lane.finish(turn))
  const view=buildContext({permit,baseSystem:'original system',batch:{...turn,input:[{eventId,seq:ticket.seq,text:input}]}})
  assert.ok(view)
  const shared={lane,turn,permit,view}
  const plan=planDecoratedResult([[image],[file('result.txt','payload')]],source)
  const forwarded=[]
  const draft=await runTurn({...shared,allowStructuredResult:true,limits:{outputTokens:180,maxCalls:1,maxReads:0},reserveCall:()=>true,fitsRequest:()=>true,
    preparePluginRequest:()=>({current:()=>true,confirmDelivered:data=>forwarded.push(data),decorateResult:(_raw,_signal,options)=>{
      assert.equal(options.allowStructured,true);return {plan}
    }}),complete:()=>({kind:'final',text:'unmodified raw completion'})})
  assert.equal(structuredPluginDraft(draft),plan)
  const attempted=[] ,receipts=[]
  const options={...shared,draft,authorize:()=>true,claimInputs:()=>true,confirmed:r=>String(r.data.message_id),onConfirmed:r=>receipts.push(r),
    sendPart:async(part,callback,index)=>{
      assert.equal(callback._pilotValidate(),true);assert.equal(callback._pilotValidate(),false)
      attempted.push(part.payload.message[0].type);callback(part,ack(String(43114+index)))
    }}
  assert.equal(await sendRuntimeDraft({...options,parts:['attempted textual fallback']}),0)
  assert.equal(await sendRuntimeDraft({...options,parts:plan.parts}),2)
  assert.deepEqual(attempted,['image','file'])
  assert.equal(notifyPluginDelivered(draft,receipts,2,()=>true),false)
  assert.equal(notifyStructuredPluginDelivered(draft,receipts.slice(0,1),()=>true),false)
  assert.equal(notifyStructuredPluginDelivered(draft,receipts,()=>true),true)
  assert.equal(notifyStructuredPluginDelivered(draft,receipts,()=>true),false)
  assert.equal(forwarded[0].modelText,'unmodified raw completion')
  assert.deepEqual(forwarded[0].receipts.map(r=>[r.kinds,r.text]),[[['image'],''],[['file'],'']])
})
