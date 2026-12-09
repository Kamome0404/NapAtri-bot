import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAstrBotBridge } from '../../bot/lib/portable-astrbot.mjs'
import { COMMAND_MANAGEMENT_PROTOCOL, executeGroupManagement, groupManagementReceipt, planNativeGroupManagement } from '../../bot/lib/portable-astrbot-management.mjs'

const here=dirname(fileURLToPath(import.meta.url))
const account='11001', actor='11002', group='11004', other='11006', mid='11005'
const source={post_type:'message',message_type:'group',self_id:account,user_id:actor,group_id:group,message_id:mid,
  sender:{user_id:actor,role:'owner'},message:[{type:'text',data:{text:'/mod'}}]}
const args={group_id:group,user_id:other}
const accepted={status:'ok',retcode:0,data:null}
const roles={ [account]:'admin',[actor]:'admin',[other]:'member' }
const member=(groupId,user,role)=>({status:'ok',retcode:0,data:{group_id:groupId,user_id:user,role}})

test('group actions enforce the original scope and both real group roles, not an incoming role label',async()=>{
  const plan=planNativeGroupManagement('set_group_ban',{...args,duration:0},source)
  assert.ok(plan)
  assert.deepEqual(plan.params,{...args,duration:0})
  assert.equal(planNativeGroupManagement('set_group_ban',{...args,duration:false},source),null)
  assert.equal(planNativeGroupManagement('set_group_kick',{...args,user_id:account},source),null)
  assert.equal(planNativeGroupManagement('set_group_kick',{...args,group_id:'11007'},source,()=>true),null)
  const privateSource={...source,message_type:'private',group_id:undefined}
  assert.equal(planNativeGroupManagement('set_group_kick',args,privateSource),null)
  assert.ok(planNativeGroupManagement('set_group_kick',args,privateSource,g=>g===group))
  assert.deepEqual(planNativeGroupManagement('set_group_whole_ban',{group_id:group,enable:false},source).params,{group_id:group,enable:false})
  for(const failure of [actor,account,other,'wrong-group','revocation']){
    let active=true
    assert.deepEqual(await executeGroupManagement(plan,{current:()=>active,onAttempt:()=>assert.fail('no mutation'),
      memberInfo:async(g,u)=>{
        if(failure==='revocation')active=false
        return member(failure==='wrong-group'?'11007':g,u,failure===u?(u===other?'admin':'member'):roles[u])
      },transmit:()=>assert.fail('no outgoing request')}),{state:'denied'})
  }
  let attempts=0
  const result=await executeGroupManagement(plan,{current:()=>true,onAttempt:()=>attempts++,
    memberInfo:async(g,u)=>member(g,u,roles[u]),transmit:async(action,params)=>{
      assert.equal(action,'set_group_ban');assert.deepEqual(params,{...args,duration:0});assert.equal(attempts,1);return accepted
    }})
  assert.deepEqual(result,{state:'confirmed',data:{action:'set_group_ban',retcode:0,result:null}})
  assert.equal(result.data.message_id,undefined)
})

test('queued and contradictory responses are neither action confirmations nor safe retries',()=>{
  for(const data of [{status:'async',retcode:1,data:null},{status:'ok',retcode:2,data:null},
                     {status:'ok',retcode:0,data:{message_id:333}},{retcode:0,data:{}},null])
    assert.deepEqual(groupManagementReceipt('set_group_kick',data),{state:'unconfirmed'})
  assert.deepEqual(groupManagementReceipt('set_group_kick',{status:'failed',retcode:1404,data:null}),{state:'rejected',retcode:1404})
})

test('management uses the existing command ticket and a duplicate or uncertain sequence is never replayed',{timeout:5000},async t=>{
  class LocalSocket extends EventEmitter {
    readyState=1
    send(text,done){const frame=JSON.parse(text);done();this.emit(frame.kind,frame)}
    close(){this.readyState=3;this.emit('close')}
    terminate(){this.close()}
    feed(frame){this.emit('message',JSON.stringify(frame),false)}
  }
  const home=mkdtempSync(join(here,'.port-test-')),root=join(home,'data','astrbot-compat')
  const host={protocol:'napatri-astrbot-v1',version:'4.30.3',instance:'a'.repeat(32),token:'b'.repeat(64),port:46322}
  mkdirSync(root,{recursive:true});writeFileSync(join(root,'endpoint.json'),JSON.stringify(host))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const socket=new LocalSocket(), hello=once(socket,'hello'), qq={}
  const attempted=[],fallback=[]
  let dispatchFinished=false
  const execute=async frame=>{const response=once(socket,'onebot_command_result');socket.feed(frame);return (await response)[0].result}
  const bridge=createAstrBotBridge(home,{fetcher:async(url,opts)=>{
    if(new URL(url).pathname==='/status')return Response.json({ok:true,...host,commands:['/mod'],nativeRuntime:{protocol:'napatri-runtime-v1'}})
    const body=JSON.parse(opts.body), req={kind:'onebot_command_send',id:'c'.repeat(32),ticket:body.native.replyTicket,lease:body.native.lease,
      sequence:1,action:'set_group_kick',params:args}
    assert.deepEqual(await execute({...req,ticket:'d'.repeat(32)}),{state:'denied'})
    assert.deepEqual(await execute(req),{state:'confirmed',data:{action:'set_group_kick',retcode:0,result:null}})
    assert.deepEqual(await execute(req),{state:'denied'})
    assert.deepEqual(await execute({...req,sequence:2,action:'set_group_ban'}),{state:'unconfirmed'})
    assert.deepEqual(await execute({...req,sequence:3,action:'send_group_msg',params:{group_id:group,message:'no replay'}}),{state:'denied'})
    dispatchFinished=true
    throw Error('command HTTP response was lost after real gateway acknowledgement')
  }})
  const link=bridge.connectRuntime({describe:()=>({account,role:'atori',model:'configured-model'}),currentOneBot:()=>qq,
    commandManagementProtocol:COMMAND_MANAGEMENT_PROTOCOL,requestModel:()=>assert.fail('model did not own this'),
    socketFactory(){setImmediate(()=>socket.emit('open'));return socket}})
  t.after(()=>link.close());link.setOneBot(qq)
  assert.equal((await hello)[0].commandManagementProtocol,COMMAND_MANAGEMENT_PROTOCOL)
  const ready=once(socket,'onebot_state');socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',
    commandReplyProtocol:'napatri-command-reply-v1',commandManagementProtocol:COMMAND_MANAGEMENT_PROTOCOL})
  const [{lease}]=await ready;socket.feed({kind:'onebot_ready',lease,ok:true})
  const opts={packet:source,text:'/mod',role:'atori',bot:account,current:()=>true,secret:'fixture',
    send:async value=>fallback.push(value),deliverNative:()=>assert.fail('message path must be separate'),
    manageNative:(plan,live,start)=>executeGroupManagement(plan,{current:live,onAttempt:start,memberInfo:async(g,u)=>member(g,u,roles[u]),
      transmit:async(action,params)=>{attempted.push([action,params]);return action==='set_group_kick'?accepted:{status:'async',retcode:1,data:null}}})}
  assert.equal(await bridge.run(opts),true)
  assert.equal(await bridge.run(opts),true)
  assert.equal(dispatchFinished,true)
  assert.deepEqual(attempted,[['set_group_kick',{...args,reject_add_request:false}],['set_group_ban',{...args,duration:1800}]])
  assert.deepEqual(fallback,[])
})
