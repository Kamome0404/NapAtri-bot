import test from 'node:test'
import assert from 'node:assert/strict'
import { observedReadWitness, planScopedRead, projectScopedRead } from '../../bot/lib/portable-astrbot-reads.mjs'
import { projectNativeIngressPacket } from '../../bot/lib/portable-astrbot-runtime.mjs'
import { readObservedMedia } from '../../bot/lib/portable-astrbot-inbound.mjs'

const bot='11001', peer='11002', gid='12003', file='recorded_asset_token', ref='some/qq+forward==', now=1700040000000
const text=s=>({type:'text',data:{text:s}})
const roles={groupAllowed:g=>g===gid,peerAllowed:p=>p===peer,recordAllowed:()=>true}
const origin=(message,id='-901',change={})=>({post_type:'message',message_type:'group',self_id:bot,user_id:peer,group_id:gid,
  message_id:id,time:1300,sender:{user_id:peer},message,...change})

test('standard forward lookup uses a live original message witness and preserves only inert nested content',()=>{
  const original=origin([text('原文'),{type:'forward',data:{id:ref}}]), projected=projectNativeIngressPacket(original,bot,{rich:true})
  assert.ok(projected)
  const source=observedReadWitness(projected,true,now)
  const absent=observedReadWitness({...original,message:[text('not a forward')]},true,now)
  const denied=observedReadWitness(projected,false,now)
  const plan=planScopedRead('get_forward_msg',{id:ref},source,[source],now)
  assert.ok(plan);assert.equal(plan.proof,source);assert.equal(plan.group,gid);assert.equal(plan.params.id,ref)
  assert.equal(planScopedRead('get_forward_msg',{message_id:-901},source,[],now)?.kind,'forward')
  assert.equal(planScopedRead('get_forward_msg',{id:ref},absent,[denied],now),null)
  assert.equal(planScopedRead('get_forward_msg',{id:ref},source,[source],now+120001),null)
  assert.equal(planScopedRead('get_forward_msg',{id:'https://host.invalid/forward'},source,[source],now),null)
  const node={type:'node',data:{nickname:'forwarded speaker',user_id:'13017',message:[text('current forwarded material'),
    {type:'image',data:{file:'C:\\not forwarded',url:'https://internal.invalid/path',path:'C:\\not forwarded'}}]}}
  assert.equal(projectScopedRead(plan,{messages:[node]}, {...roles,recordAllowed:()=>false}),null)
  const out=projectScopedRead(plan,{messages:[node]},roles)
  assert.equal(out.messages[0].data.nickname,'forwarded speaker')
  assert.deepEqual(out.messages[0].data.message,[text('current forwarded material'),{type:'image',data:{}}])
  assert.equal(projectScopedRead(plan,{messages:[{type:'node',data:{message:[]}}]},roles),null)
})

test('readable files and voice require the observed compatible token, never the supplied path',async()=>{
  const source=observedReadWitness(origin([{type:'record',data:{file_id:file}},{type:'file',data:{file_id:'known_qq_file',file:'说明.txt'}}]),true,now)
  const same=planScopedRead('get_record',{file,file_id:file,out_format:'mp3'},source,[],now)
  assert.equal(same.group,gid);assert.equal(same.recordFormat,'mp3')
  assert.equal(planScopedRead('get_record',{file:file,out_format:'exe'},source,[],now),null)
  assert.equal(planScopedRead('get_record',{file:'C:\\private.wav'},source,[],now),null)
  assert.equal(planScopedRead('get_image',{file},source,[],now),null)
  assert.equal(planScopedRead('get_private_file_url',{file_id:'known_qq_file'},source,[],now),null)
  const urlPlan=planScopedRead('get_group_file_url',{group_id:gid,file_id:'known_qq_file'},source,[],now)
  assert.deepEqual(urlPlan.params,{group_id:gid,file_id:'known_qq_file'})
  assert.equal(projectScopedRead(urlPlan,{url:'file:///C:/private'},roles),null)
  assert.deepEqual(projectScopedRead(urlPlan,{url:'https://gchat.qpic.cn/path'},roles),{url:'https://gchat.qpic.cn/path'})
  let sent=[]
  const result=await readObservedMedia(same.media,{group:gid,recordFormat:same.recordFormat,current:()=>true,
    query:async(action,args)=>{sent.push([action,args]);return {base64:Buffer.concat([Buffer.from('ID3'),Buffer.alloc(48)]).toString('base64'),url:'C:\\ignored'}}})
  assert.equal(result.ext,'mp3')
  assert.deepEqual(sent,[['get_record',{file_id:file,out_format:'mp3'}]])
  assert.equal(await readObservedMedia(same.media,{recordFormat:'ogg',current:()=>true,query:async()=>result}),null)
})

test('an ambiguous file identifier from another address cannot authorize an arbitrary extra lookup',()=>{
  const caller=observedReadWitness(origin([text('ordinary admitted input')],'-905'),true,now)
  const witness=observedReadWitness(origin([{type:'record',data:{file_id:file}}],'-906'),true,now)
  const different=observedReadWitness(origin([{type:'record',data:{file_id:file}}],'-907',{group_id:'12007'}),true,now)
  assert.equal(planScopedRead('get_file',{file},caller,[witness,different],now),null)
  assert.equal(planScopedRead('get_file',{file},caller,[witness],now)?.proof,witness)
  const read=planScopedRead('get_msg',{message_id:-906},caller,[witness],now)
  const raw=origin([{type:'record',data:{file_id:file,file:'C:\\raw-local',url:'file:///C:/raw-local'}}],'-906',{raw_message:'C:\\raw-local'})
  const result=projectScopedRead(read,raw,roles)
  assert.equal(result.raw_message,undefined)
  assert.deepEqual(result.message,[{type:'record',data:{file_id:file,file}}])
})
