import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createNativeRuntimeLink } from '../../bot/lib/portable-astrbot-runtime.mjs'
import * as reads from '../../bot/lib/portable-astrbot-reads.mjs'
import * as port from '../../bot/lib/portable-astrbot-send.mjs'

const now=Date.now(), clock=Math.floor(now/1000), account='12345', actor='12346', group='12347'
const anchor={post_type:'message',message_type:'group',self_id:account,user_id:actor,group_id:group,message_id:'34561',time:clock,
  sender:{user_id:actor},message:[{type:'text',data:{text:'/fixture'}}]}
const action='forward_group_single_msg',one='-44511'
const message={...anchor,user_id:'12348',sender:{user_id:'12348'},message_id:one,time:clock-2,message:[{type:'text',data:{text:'observed word'}}]}
const witness=(p,order,retain=true)=>Object.freeze({...reads.observedReadWitness(p,retain,now),order})
const caller=witness(anchor,6), record=witness(message,5), params={group_id:group,message_id:one}
const plan=(body=params,proofs=[record],from=anchor,scope=caller,op=action)=>reads.planScopedSingleForward?.(op,body,from,scope,proofs,now)??null

test('single forwarding borrows the same verified thread and a recent actual source, not an arbitrary ID',()=>{
  const p=plan();assert.ok(p)
  assert.equal(p.command,anchor.message_id);assert.equal(p.forwarded,one);assert.equal(p.caller,caller);assert.equal(p.read.proof,record)
  assert.deepEqual(p.params,{group_id:Number(group),message_id:Number(one)})
  const opaque={...message,message:[{type:'gateway-private-card',data:{}}]}
  assert.equal(reads.matchesSingleForwardSource(p,opaque),true)
  assert.equal(reads.matchesSingleForwardSource(p,{...opaque,group_id:'13448'}),false)
  assert.equal(reads.matchesSingleForwardSource(p,{...opaque,time:clock-3}),false)
  assert.equal(reads.matchesSingleForwardSource(p,{...opaque,sender:{user_id:'13448'}}),false)
  assert.equal(plan({...params,group_id:'13448'}),null)
  assert.equal(plan({...params,message_id:'43432'}),null)
  assert.equal(plan({...params,message:message.message}),null)
  assert.equal(plan(params,[{...record,expires:now-1}]),null)
  assert.equal(plan(params,[{...record,order:7}]),null)
  assert.equal(plan(params,[{...record,time:clock-121}]),null)
  assert.equal(plan(params,[{...record,canRetain:false}]),null)
  assert.equal(plan(params,[record,{...record,actor:'13448'}]),null)
  assert.equal(plan(params,[record],anchor,{...caller,actor:'13448'}),null)
  const dm={...anchor,message_type:'private',group_id:undefined}
  const peerProof=witness({...dm,message_id:one,time:clock-1},3)
  const peerScope=witness(dm,6),op='forward_friend_single_msg'
  assert.deepEqual(plan({user_id:actor,message_id:one},[peerProof],dm,peerScope,op).params,{user_id:Number(actor),message_id:Number(one)})
  assert.equal(plan({user_id:actor,message_id:one},[record],dm,peerScope,op),null)
})

test('a real no-payload action ack is independent of a newly delivered message ID',()=>{
  const p=plan();assert.ok(p)
  const finished={status:'ok',retcode:0,data:{message_id:53201}}
  assert.deepEqual(port.singleForwardReceipt(finished,p),{state:'confirmed',data:{message_id:53201}})
  assert.deepEqual(port.singleForwardReceipt({...finished,data:null},p),{state:'acknowledged'})
  assert.deepEqual(port.singleForwardReceipt({status:'failed',retcode:113,data:null},p),{state:'rejected',retcode:113})
  for(const ack of [{...finished,status:'async',retcode:1},{...finished,data:{message_id:one}},
    {...finished,data:{message_id:anchor.message_id}},{...finished,data:{message_id:53201,group_id:55555}},
    {...finished,data:{message_id:null}},{...finished,message_id:55551},{...finished,status:'failed',retcode:9},
    {...finished,data:{res_id:'not-a-message'}}])
    assert.deepEqual(port.singleForwardReceipt(ack,p),{state:'unconfirmed'})
})

class Socket extends EventEmitter {
  readyState=1
  send(raw,done){const frame=JSON.parse(raw);done();this.emit(frame.kind,frame)}
  close(){this.readyState=3;this.emit('close')}
  terminate(){this.close()}
  feed(frame){this.emit('message',JSON.stringify(frame),false)}
}

test('native command transport uses observed IDs once and never resumes uncertain delivery',{timeout:4000},async t=>{
  const socket=new Socket(), qq={}, hello=once(socket,'hello'), calls=[], outbound=[]
  const binding={instance:'a'.repeat(32),token:'b'.repeat(64),port:41245}
  const link=createNativeRuntimeLink({binding:()=>binding,identity:()=>({nativeRuntime:{protocol:'napatri-runtime-v1'}}),
    describe:()=>({role:'fixture',account,model:'configured'}),currentOneBot:()=>qq,singleForwardProtocol:port.SINGLE_FORWARD_PROTOCOL,
    socketFactory(){setImmediate(()=>socket.emit('open'));return socket},requestModel:()=>assert.fail('no independent model')})
  t.after(()=>link.close());link.setOneBot(qq)
  assert.equal((await hello)[0].singleForwardProtocol,port.SINGLE_FORWARD_PROTOCOL)
  const connected=once(socket,'onebot_state')
  socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',ingressProtocol:'napatri-native-ingress-v1',
    scopedReadProtocol:'napatri-onebot-reads-v1',commandReplyProtocol:'napatri-command-reply-v1',singleForwardProtocol:port.SINGLE_FORWARD_PROTOCOL})
  const [{lease}]=await connected;socket.feed({kind:'onebot_ready',lease,ok:true})
  const other={...message,message_id:'-44512'}, newer={...message,message_id:'-44513'}
  for(const p of [message,other,anchor,newer])assert.equal(link.offerIngress(p,qq,true,()=>true),true)
  let sourceRetained=false
  const lane=link.openCommandReply({instance:binding.instance,packet:anchor,current:()=>true,deliver:()=>assert.fail('not a plain send'),
    async forward(checked,live,begin){
      assert.equal(live(),true)
      calls.push(checked.forwarded)
      if(!sourceRetained)return {state:'denied'}
      begin();outbound.push(checked.params.message_id)
      return checked.forwarded===one?{state:'acknowledged'}:{state:'unconfirmed'}
    }})
  assert.ok(lane)
  async function submit(sequence,mid){
    const done=once(socket,'onebot_command_result')
    socket.feed({kind:'onebot_command_send',id:String(sequence).repeat(32),lease,action,ticket:lane.ticket,sequence,params:{group_id:group,message_id:mid}})
    return (await done)[0].result
  }
  assert.deepEqual(await submit(1,newer.message_id),{state:'denied'})
  assert.deepEqual(await submit(2,one),{state:'denied'})
  assert.equal(lane.attempted(),false)
  sourceRetained=true
  assert.deepEqual(await submit(3,one),{state:'acknowledged'})
  assert.deepEqual(await submit(4,one),{state:'denied'})
  assert.deepEqual(await submit(5,other.message_id),{state:'unconfirmed'})
  assert.deepEqual(await submit(6,other.message_id),{state:'denied'})
  assert.deepEqual(calls,[one,one,other.message_id])
  assert.deepEqual(outbound,[Number(one),Number(other.message_id)])
  lane.close()
})
