import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { buildContext, sdkConversationView, RUNTIME_RECEIPT_SOURCE } from '../../bot/lib/atori-runtime/context-view.mjs'
import { issuePermit } from '../../bot/lib/atori-runtime/permit.mjs'
import { createTurnLane } from '../../bot/lib/atori-runtime/turn-lane.mjs'
import { createContextValidity } from '../../bot/lib/atori-runtime/context-validity.mjs'
import { createNativeRuntimeLink } from '../../bot/lib/portable-astrbot-runtime.mjs'

const bot='18001', peer='18002', anchor='19001', input='19002', reply='19003'
const hash=s=>createHash('sha256').update(s,'utf8').digest('hex')
const scope=`private:${peer}`, scopeKey=JSON.stringify(['onebot',bot,scope]);
const messages=[{role:'user',content:'原来信'}, {role:'assistant',content:'原答复'}]

function viewFixture({partial=false, wrongDigest=false, plain=true}={}){
  const lane = createTurnLane(scopeKey), wall=Date.now(), mode='preview'
  const rev={scopeKey,authGen:0,epoch:0,projectionRev:0,revocationRev:0,routeRev:1}
  function begin(id,at){
    const {ticket}=lane.observe(id,at)
    assert.equal(lane.classify(ticket,'chat',9),true)
    return lane.begin(lane.pickBatch(at+8000),{...rev,inputThrough:ticket.seq})
  }
  const prior=begin(input,0)
  // The earlier turn is already released; the live source adapter below
  // supplies the fixture's confirmed receipt provenance.
  assert.ok(prior)
  lane.finish(prior);lane.releaseThrough(prior.throughTicket)
  const turn=begin(anchor,9000)
  assert.ok(turn);assert.equal(turn.startSeq,2)
  const text='新一轮'
  const refs=[{id:`qq:${input}:in`,digest:hash(messages[0].content)},
    {id:`qq:${reply}:out`,digest:hash(wrongDigest?'not the sent text':messages[1].content)}]
    .map(x=>({...x,source:RUNTIME_RECEIPT_SOURCE,scopeKey,rev:prior.startSeq}))
  let allowed=true
  const validity=createContextValidity({lane,readLive:()=>({...rev,inputThrough:turn.inputThrough,mode,consent:true}),
    readEvent:(_key,id)=>({ scopeKey,eventId:id,state:'current' }),
    readSource:(_key,source,id)=>allowed?{...refs.find(x=>x.id===id&&x.source===source),state:'current'}:null,
    readFieldHead:()=>null})
  const permit=issuePermit({account:'onebot',bot,peer,eventId:anchor,eventAt:wall,mode,lane,turn,wired:true,plainScoped:true},validity.forTurn(turn),()=>wall)
  assert.ok(permit)
  const row={scopeKey,startSeq:prior.startSeq,eventAt:wall-1000,delivery:partial?'partial':'complete',refs,inputIds:[input],replyIds:[reply],
    userText:JSON.stringify({当轮发言按到达顺序:[messages[0].content]}), deliveredText:messages[1].content,replyTexts:[messages[1].content],
    plainSources:plain?[input,reply]:null}
  const view=buildContext({permit,baseSystem:'这里的内部角色提示不会进入 SDK 会话',batch:{...turn,input:[{eventId:anchor,seq:turn.inputThrough,text}]},receiptHistory:[row]})
  assert.ok(view);assert.equal(view.refs.length,2)
  return {view,permit,revoke:()=>{allowed=false}}
}

test('ordinary SDK history contains only live original confirmed pairs already in the authorized view',()=>{
  const {view,permit,revoke}=viewFixture()
  const exposed=sdkConversationView(view,permit)
  assert.deepEqual(exposed?.history,messages)
  assert.deepEqual(exposed.address,{account:bot,actor:peer,group:''})
  assert.equal(typeof exposed.current,'function')
  revoke();assert.equal(exposed.current(),false);assert.equal(sdkConversationView(view,permit),null)
  for(const flags of [{partial:true},{wrongDigest:true},{plain:false}]){
    const candidate=viewFixture(flags)
    assert.equal(sdkConversationView(candidate.view,candidate.permit),null)
  }
})

class Socket extends EventEmitter {
  readyState=1
  send(value,done){const frame=JSON.parse(value);done();this.emit(frame.kind,frame)}
  close(){this.readyState=3;this.emit('close')}
  terminate(){this.close()}
  feed(frame){this.emit('message',JSON.stringify(frame),false)}
}

test('conversation read uses a dedicated short proof for the exact source and bytes',{timeout:3500},async t=>{
  const local=new Socket(), greeting=once(local,'hello'), qq={}
  const binding={instance:'a'.repeat(32),token:'b'.repeat(64),port:46321}
  const link=createNativeRuntimeLink({binding:()=>binding,identity:()=>({nativeRuntime:{protocol:'napatri-runtime-v1'}}),
    describe:()=>({account:bot,role:'fixture',model:'configured'}), currentOneBot:()=>qq, requestModel:()=>assert.fail('no model'),
    socketFactory(){setImmediate(()=>local.emit('open'));return local}})
  t.after(()=>link.close());link.setOneBot(qq);await greeting
  const stage=once(local,'onebot_state')
  local.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',ingressProtocol:'napatri-native-ingress-v1',
    scopedReadProtocol:'napatri-onebot-reads-v1',observerProtocol:'napatri-observer-retention-v1'})
  const [{lease}]=await stage;local.feed({kind:'onebot_ready',lease,ok:true})
  const packet={post_type:'message',message_type:'private',self_id:bot,user_id:peer,message_id:anchor,
    sender:{user_id:peer},message:[{type:'text',data:{text:'新一轮'}}]}
  const observed=once(local,'onebot_ingress');assert.equal(link.offerIngress(packet,qq,true,()=>true),true)
  const [seen]=await observed;local.feed({kind:'onebot_ingress_ack',id:seen.id,lease,accepted:true})
  let current=true
  const grant=link.openConversationGrant(binding.instance,packet,{address:{account:bot,actor:peer,group:''},current:()=>current,history:messages},()=>true)
  assert.ok(grant)
  const source=grant.payload.scope
  const witness=[seen.readScope,bot,peer,'',anchor,hash(JSON.stringify(messages))]
  const challenge=async (id,identity,purpose='conversation-view')=>{
    const response=once(local,'onebot_retention_result')
    local.feed({kind:'onebot_retention_probe',id:id.repeat(32),source,lease,purpose,conversationIdentity:identity})
    return (await response)[0].allowed
  }
  assert.equal(await challenge('7',witness,'waiting'),false)
  assert.equal(await challenge('8',[...witness.slice(0,-1),'wrong checksum']),false)
  assert.equal(await challenge('9',witness),true)
  assert.equal(await challenge('9',witness),false)
  current=false
  assert.equal(await challenge('a',witness),false)
  grant.close();assert.equal(await challenge('b',witness),false)
  const group='18004', groupPacket={...packet,message_type:'group',group_id:group,message_id:'19004'}
  const groupObserved=once(local,'onebot_ingress');assert.equal(link.offerIngress(groupPacket,qq,true,()=>true),true)
  const [groupSeen]=await groupObserved;local.feed({kind:'onebot_ingress_ack',id:groupSeen.id,lease,accepted:true})
  const view={address:{account:bot,actor:peer,group},current:()=>true,history:messages}
  assert.equal(link.openConversationGrant(binding.instance,groupPacket,{...view,address:{...view.address,group:'18005'}},()=>true),null)
  assert.equal(link.openConversationGrant(binding.instance,groupPacket,{...view,address:{...view.address,actor:'18003'}},()=>true),null)
  assert.equal(link.openConversationGrant(binding.instance,groupPacket,view,()=>true,true),null)
  const groupGrant=link.openConversationGrant(binding.instance,groupPacket,view,()=>true)
  assert.equal(groupGrant?.payload.bindGroup,true)
  const expect=[groupSeen.readScope,bot,peer,group,'19004',hash(JSON.stringify(messages))]
  const askGroup=async (id,identity)=>{
    const response=once(local,'onebot_retention_result')
    local.feed({kind:'onebot_retention_probe',id:id.repeat(32),source:groupGrant.payload.scope,lease,purpose:'conversation-view',conversationIdentity:identity})
    return (await response)[0].allowed
  }
  assert.equal(await askGroup('c',[...expect.slice(0,3),'18005',...expect.slice(4)]),false)
  assert.equal(await askGroup('d',expect),true)
  groupGrant.close()
  const old=link.openConversationGrant(binding.instance,packet,{...view,address:{account:bot,actor:peer,group:''}},()=>true,true)
  assert.ok(old)
  assert.equal(old.payload.bindGroup,undefined)
  old.close()
})
