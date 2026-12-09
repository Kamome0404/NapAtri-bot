import test from 'node:test'
import assert from 'node:assert/strict'
import { createGroupLink } from '../../bot/lib/atori-runtime/group-link.mjs'

const bot='10001', peer='10002', group='12001', eventAt=1796652000000
const mention={type:'at',data:{qq:bot}}
const text=body=>({type:'text',data:{text:body}})

function fixture(preparePluginWait, observeRequest){
  const session={since:eventAt-1_000}
  const actors=new Set([peer,'10003'])
  let elapsed=0
  const epochs=new Map()
  const timers=new Map(), calls=[], sends=[], reports=[], waitRequests=[]
  const link=createGroupLink({bot,groupEnabled:gid=>gid===group,peerEnabled:(_,uid)=>actors.has(uid),live:current=>current===session,
    now:()=>eventAt+elapsed,clock:()=>elapsed,
    setTimer(fn,delay){const id={};timers.set(id,{fn,due:elapsed+delay});return id},clearTimer:id=>timers.delete(id),
    preparePluginWait,
    prepare(anchor){return {baseSystem:'原本群聊人设',outputTokens:80,inputBytes:12000,fitsRequest:()=>true,reserveCall:()=>true,
      async complete(req){calls.push(req);return {kind:'final',text:'收到'}},
      preparePluginRequest(options){waitRequests.push({anchor:anchor.source.id,ticket:options.waitTicket});return observeRequest?.(options,anchor)??null}}},
    canSend:()=>true,format:body=>({text:body,parts:[body]}),
    dispatch(packet,_,_quote,sent){return sent._pilotSendTextParts(async(body,callback)=>{
      assert.equal(callback._pilotValidate(),true)
      assert.equal(callback._pilotValidate(),false)
      callback._pilotAttempt(body);sends.push({id:packet.message_id,body})
      callback(body,{status:'ok',retcode:0,data:{message_id:String(800101+sends.length)}})
    })},
    confirmed:r=>r.data.message_id,onConfirmed(){},report:row=>reports.push(row),
  })
  function input(id,body,who=peer){
    const fresh={post_type:'message',message_type:'group',self_id:bot,user_id:who,group_id:group,message_id:id,
      time:Math.floor((eventAt+elapsed)/1_000),sender:{user_id:who},message:[mention,text(body)]}
    link.observe(fresh,session)
    const epoch=epochs.get(who)??0
    link.notePublic(fresh,epoch)
    const decision=epoch+1
    epochs.set(who,decision)
    assert.equal(link.admit(fresh,{uid:who,gid:group,msgId:id,text:body},()=>({epoch:decision,
      epochCurrent:()=>decision===epochs.get(who),reason:'@了我',evidenceIds:[],current:()=>true})),true)
    link.finishIngress(fresh)
  }
  async function at(value){
    assert.ok(value>=elapsed);elapsed=value
    for(let step=0;step<24;step++){
      await new Promise(resolve=>setImmediate(resolve))
      const next=[...timers].find(([,row])=>row.due<=elapsed)
      if(!next)break
      timers.delete(next[0]);next[1].fn()
    }
    assert.equal(reports.some(row=>row.reason==='port_error'),false)
  }
  return {link,session,input,at,calls,sends,waitRequests,reports}
}

test('an admitted group batch uses native wait before the original permit and returns one confirmed reply',async()=>{
  const arrivals=[]
  let f
  f=fixture(async(packets,{current})=>{
    assert.equal(f.calls.length,0)
    assert.equal(current(),true)
    arrivals.push(packets.map(p=>p.message_id))
    return {current,ticket:'native-window',patch:{system:'本批公共补充',before:[],after:[]}}
  })
  f.input('70001','同群第一句');await f.at(1000);f.input('70002','同群后一句');await f.at(9000)
  assert.deepEqual(arrivals,[['70001','70002']])
  assert.equal(f.calls.length,1)
  assert.match(f.calls[0].messages[0].content,/本批公共补充/u)
  assert.deepEqual(f.waitRequests,[{anchor:'70002',ticket:'native-window'}])
  assert.deepEqual(f.sends,[{id:'70002',body:'收到'}])
  assert.equal(f.reports.some(row=>row.confirmedParts===1&&row.members===2),true)
})

test('the scoped advisory stop leaves one original reply and does not replay SDK requests',async()=>{
  const f=fixture(async(packets,{current})=>({current,advisoryStop:true,memberIds:packets.map(p=>p.message_id)}))
  f.input('70017','一条已获得原回复许可的消息');await f.at(8000)
  assert.equal(f.calls.length,1)
  assert.deepEqual(f.waitRequests,[])
  assert.deepEqual(f.sends,[{id:'70017',body:'收到'}])
  assert.equal(f.reports.some(row=>row.confirmedParts===1),true)
  const g=fixture(async(packets,{current})=>({current,stopped:true,memberIds:packets.map(p=>p.message_id)}))
  g.input('70018','确有停止的消息');await g.at(8000)
  assert.equal(g.calls.length,0);assert.equal(g.sends.length,0)
  assert.equal(g.reports.some(row=>row.reason==='plugin_stopped'&&row.phase==='waiting'),true)
})

test('an already open group window accepts the new admitted source and still waits for the original quiet gate',async()=>{
  const joined=[]
  let first,finish
  const paused=new Promise(resolve=>{finish=resolve})
  const f=fixture(async(packets,{signal,current,attachFollow})=>{
    first=signal
    const ids=packets.map(packet=>packet.message_id)
    attachFollow(async(packet,position)=>{
      assert.equal(position,1);assert.equal(current(),true)
      joined.push(packet.message_id);ids.push(packet.message_id)
      return true
    })
    await paused
    return {current,memberIds:ids,ticket:'live-group-batch',patch:{system:'合规后话已经加入',before:[],after:[]}}
  })
  f.input('70021','已经打开窗口的第一句');await f.at(8000)
  assert.ok(first)
  f.input('70022','刚准入的新一句');await f.at(8001)
  assert.deepEqual(joined,['70022']);assert.equal(first.aborted,false)
  finish();await f.at(8010);assert.equal(f.calls.length,0)
  await f.at(16000)
  assert.equal(f.calls.length,1)
  assert.match(f.calls[0].messages[0].content,/合规后话已经加入/u)
  assert.deepEqual(f.waitRequests,[{anchor:'70022',ticket:'live-group-batch'}])
  assert.deepEqual(f.sends,[{id:'70022',body:'收到'}])
})

test('group SDK conversation borrows only confirmed turns with the same member',async()=>{
  const seen=new Map()
  const f=fixture(undefined,(options,anchor)=>{
    seen.set(anchor.source.id,options.conversationView?.history??null)
  })
  f.input('70031','本成员已回答的原话');await f.at(8000)
  assert.equal(seen.get('70031'),null)
  f.input('70032','来自另一个群成员','10003');await f.at(16000)
  assert.equal(seen.get('70032'),null)
  f.input('70033','本成员的后续');await f.at(24000)
  assert.deepEqual(seen.get('70033'),[{role:'user',content:'本成员已回答的原话'},{role:'assistant',content:'收到'}])
})

test('a group SDK loan is invalidated while its exact prior receipt is recalled',async()=>{
  let aborted=false, loan, finish, experienced
  const paused=new Promise(resolve=>{finish=resolve})
  const f=fixture(undefined,async(options,anchor)=>{
    if(anchor.source.id!=='70035')return null
    loan=options.conversationView
    await paused
    experienced=loan?.current()
    aborted=options.signal.aborted
    return null
  })
  f.input('70034','将被撤回的来源');await f.at(8000)
  await f.at(9000);f.input('70035','这一轮已准入');await f.at(17000)
  assert.equal(loan?.current(),true)
  assert.equal(f.link.notice({groupId:group,author:bot,id:'800102'},f.session),true)
  assert.equal(loan.current(),false)
  finish();await f.at(17000)
  assert.equal(experienced,false)
  assert.equal(aborted,true)
  assert.deepEqual(f.sends,[{id:'70034',body:'收到'}])
})

test('a group withdrawal or a replacement cohort cannot use an obsolete wait patch',async()=>{
  for(const recalled of [true,false]){
    let finish,firstSignal,firstCurrent
    const pause=new Promise(resolve=>{finish=resolve})
    const f=fixture(async(packets,{signal,current,attachFollow})=>{
      if(packets.at(-1).message_id!=='70011')return null
      attachFollow(null) // Legacy host explicitly lacks live additions.
      firstSignal=signal;firstCurrent=current
      await pause
      return {current:()=>true,ticket:'expired',patch:{system:'旧补充禁止外发',before:[],after:[]}}
    })
    f.input('70011','最初的消息');await f.at(8000)
    assert.equal(firstCurrent(),true);assert.equal(f.calls.length,0)
    if(recalled)assert.equal(f.link.notice({groupId:group,author:peer,id:'70011'},f.session),true)
    else f.input('70012','刚到的合规消息')
    assert.equal(firstSignal.aborted,true);assert.equal(firstCurrent(),false)
    finish();await f.at(8000);await f.at(16000)
    assert.equal(f.calls.length,recalled?0:1)
    assert.equal(f.sends.length,recalled?0:1)
    if(!recalled){
      assert.equal(f.sends[0].id,'70012')
      assert.doesNotMatch(f.calls[0].messages[0].content,/旧补充禁止外发/u)
      assert.equal(f.waitRequests[0].ticket,undefined)
    }
  }
})
